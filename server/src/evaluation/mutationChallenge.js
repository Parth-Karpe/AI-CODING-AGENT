import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { config } from '../config.js';
import { runProgram } from '../execution/runner.js';
import { outputsMatch, normaliseOutput } from './compare.js';
import { generateMutants } from './mutate.js';

/**
 * Mutation challenges.
 *
 * Software engineers call this mutation testing: introduce a small bug into
 * correct code, then ask whether your test suite notices. Turned into an
 * exercise, it teaches the thing a "3 hidden tests failed" message never
 * does — how to tell whether YOUR OWN test cases are strong enough to catch
 * a real mistake. No judge platform I'm aware of does this.
 *
 * Mutant source is never sent to a client. Revealing it would just be
 * revealing a near-copy of the reference solution with one token changed —
 * strictly worse than the existing "show a worked solution" feature, which
 * at least requires an explicit, logged request. What the student gets back
 * is only ever: how many mutants survived, and — per mutant, once killed —
 * which general kind of change it was (a comparison, a logical operator, an
 * off-by-one). That is enough to reason about without reading the diff.
 */

const MAX_MUTANTS = 4;
const MAX_CANDIDATES_TO_TRY = 60;

const TIMEOUT = config.exec.trustedTimeoutMs;
const MEMORY_MB = Math.max(config.exec.memoryMb, 512);
const MAX_STDOUT = config.exec.trustedMaxStdoutBytes;

const runOne = (language, code, cases) =>
  runProgram({ language, code, cases, timeoutMs: TIMEOUT, memoryMb: MEMORY_MB, maxStdoutBytes: MAX_STDOUT });

/**
 * Build a challenge for one Accepted submission: generate candidate mutants
 * of the reference solution, keep only the ones that are provably NOT
 * equivalent (they differ from the reference on at least one of the
 * problem's own stored test cases), and persist up to MAX_MUTANTS of them.
 */
export async function buildMutationChallenge({ question, userId, submissionId }) {
  const cases = await db.all(
    'SELECT input, expected_output FROM test_cases WHERE question_id = ? ORDER BY is_hidden, ordinal',
    question.id,
  );

  if (cases.length === 0) {
    return { ok: false, reason: 'no_test_cases' };
  }

  const candidates = generateMutants(question.reference_code, question.reference_language, {
    limit: MAX_CANDIDATES_TO_TRY,
  });
  if (candidates.length === 0) {
    return { ok: false, reason: 'no_mutants', detail: 'No safe single-token mutation site was found in this reference solution.' };
  }

  const surviving = [];
  const seen = new Set();

  for (const candidate of candidates) {
    if (surviving.length >= MAX_MUTANTS) break;
    if (seen.has(candidate.code)) continue; // two sites producing an identical mutant
    seen.add(candidate.code);

    const run = await runOne(
      question.reference_language,
      candidate.code,
      cases.map((c) => ({ input: c.input })),
    );
    if (!run.compile.ok) continue; // not a syntactically valid mutant — skip

    const differsSomewhere = cases.some((c, i) => {
      const r = run.results[i];
      if (!r) return false;
      if (r.status !== 'ok' || r.exitCode !== 0) return true; // crashing where the reference did not is a real difference
      return !outputsMatch(r.stdout, c.expected_output);
    });
    if (!differsSomewhere) continue; // equivalent mutant: undetectable, not a fair challenge

    surviving.push({ id: surviving.length + 1, kind: candidate.kind, code: candidate.code });
  }

  if (surviving.length === 0) {
    return { ok: false, reason: 'all_equivalent', detail: 'Every candidate mutation behaved identically to the reference solution on this problem’s own tests.' };
  }

  const publicId = `MX-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const res = await db.run(
    `INSERT INTO mutation_challenges (public_id, user_id, question_id, submission_id, mutants_json, killed_json)
     VALUES (?, ?, ?, ?, ?, '[]')
     RETURNING *`,
    publicId,
    userId,
    question.id,
    submissionId,
    JSON.stringify(surviving),
  );

  return { ok: true, challenge: res.rows[0] };
}

/** Public shape of a challenge: progress only, never mutant source. */
export function publicChallenge(row) {
  const mutants = JSON.parse(row.mutants_json);
  const killed = new Set(JSON.parse(row.killed_json));
  return {
    id: row.public_id,
    total: mutants.length,
    killedCount: killed.size,
    allKilled: killed.size === mutants.length,
    mutants: mutants.map((m) => ({
      id: m.id,
      killed: killed.has(m.id),
      kind: killed.has(m.id) ? m.kind : undefined, // the general nature of the change, revealed only once caught
    })),
  };
}

/**
 * Try one candidate input against every mutant and the reference, updating
 * the challenge's cumulative killed set. A mutant "killed" status is sticky
 * across attempts — the goal is to build up a small suite of inputs that,
 * taken together, catches everything, which is the honest version of what a
 * real test suite has to do.
 */
export async function attemptMutationChallenge({ challengeRow, question, input }) {
  const mutants = JSON.parse(challengeRow.mutants_json);
  const alreadyKilled = new Set(JSON.parse(challengeRow.killed_json));

  const refRun = await runOne(question.reference_language, question.reference_code, [{ input }]);
  if (!refRun.compile.ok) {
    return { ok: false, reason: 'reference_failed' };
  }
  const ref = refRun.results[0];
  const refOutcome = ref.status === 'ok' && ref.exitCode === 0 ? normaliseOutput(ref.stdout) : null;

  const killedThisAttempt = [];
  for (const mutant of mutants) {
    if (alreadyKilled.has(mutant.id)) continue;
    const run = await runOne(question.reference_language, mutant.code, [{ input }]);
    if (!run.compile.ok) continue;
    const r = run.results[0];

    const differs =
      refOutcome === null
        ? !(r.status === 'ok' && r.exitCode !== 0 && ref.exitCode !== 0) // both crashing isn't informative either way; treat as not-killed
        : !(r.status === 'ok' && r.exitCode === 0 && outputsMatch(r.stdout, ref.stdout));

    if (differs) killedThisAttempt.push(mutant.id);
  }

  const union = new Set([...alreadyKilled, ...killedThisAttempt]);
  await db.run(
    'UPDATE mutation_challenges SET killed_json = ? WHERE id = ?',
    JSON.stringify([...union]),
    challengeRow.id,
  );
  await db.run(
    'INSERT INTO mutation_attempts (challenge_id, input, killed_json) VALUES (?, ?, ?)',
    challengeRow.id,
    input,
    JSON.stringify(killedThisAttempt),
  );

  return {
    ok: true,
    killedThisAttempt,
    totalKilled: union.size,
    totalMutants: mutants.length,
    allKilled: union.size === mutants.length,
  };
}
