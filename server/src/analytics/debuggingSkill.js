import { db } from '../db/index.js';
import { VERDICT } from '../evaluation/scoring.js';

/**
 * Debugging skill, tracked separately from solving skill.
 *
 * "Writes correct code" (skill_profiles / proficiency) and "finds bugs in
 * code that isn't yours" are genuinely different abilities that interview
 * prep never separates. Two independent, honestly-labelled signals, each
 * gated behind its own minimum sample size rather than blended into one
 * invented score:
 *
 *   - Bug-finding: the mutation-challenge kill rate. A mutant is a small,
 *     deliberately-broken variant of the REFERENCE solution; killing one
 *     means supplying an input where the mutant and the reference disagree
 *     -- finding someone else's bug, not fixing your own.
 *   - Self-debugging: average submissions needed to go from a problem's
 *     first attempt to its first Accepted. Lower is more efficient at
 *     diagnosing and fixing your own mistakes.
 *
 * No cross-student percentile is computed here: with no reliable, privacy-
 * safe population to compare against locally, a manufactured "40th
 * percentile" would be a confident-sounding guess, which is exactly what
 * this platform avoids everywhere else.
 */

const MIN_MUTANTS = 3;
const MIN_SOLVED = 3;
const round1 = (n) => Math.round(Number(n) * 10) / 10;

async function bugFindingSkill(userId) {
  const challenges = await db.all('SELECT mutants_json, killed_json FROM mutation_challenges WHERE user_id = ?', userId);
  let totalMutants = 0;
  let totalKilled = 0;
  for (const c of challenges) {
    totalMutants += JSON.parse(c.mutants_json).length;
    totalKilled += JSON.parse(c.killed_json).length;
  }
  if (totalMutants < MIN_MUTANTS) {
    return { available: false, attempted: totalMutants, note: `Try a few mutation challenges (at least ${MIN_MUTANTS} mutants) to see this.` };
  }
  const killRate = round1((totalKilled / totalMutants) * 100);
  const band = killRate >= 75 ? 'strong' : killRate >= 40 ? 'developing' : 'early';
  return { available: true, killRate, totalMutants, totalKilled, challenges: challenges.length, band };
}

async function selfDebuggingSkill(userId) {
  const solvedQuestionIds = (
    await db.all(
      'SELECT DISTINCT question_id FROM submissions WHERE user_id = ? AND verdict = ?',
      userId,
      VERDICT.ACCEPTED,
    )
  ).map((r) => r.question_id);

  if (solvedQuestionIds.length < MIN_SOLVED) {
    return { available: false, solved: solvedQuestionIds.length, note: `Solve at least ${MIN_SOLVED} problems to see this.` };
  }

  let totalAttempts = 0;
  for (const qid of solvedQuestionIds) {
    const firstId = (
      await db.get(
        'SELECT MIN(id) AS id FROM submissions WHERE user_id = ? AND question_id = ? AND verdict = ?',
        userId,
        qid,
        VERDICT.ACCEPTED,
      )
    ).id;
    const row = await db.get(
      'SELECT COUNT(*) AS n FROM submissions WHERE user_id = ? AND question_id = ? AND id <= ?',
      userId,
      qid,
      firstId,
    );
    totalAttempts += row.n;
  }

  const avgAttemptsToSolve = round1(totalAttempts / solvedQuestionIds.length);
  const band = avgAttemptsToSolve <= 2 ? 'efficient' : avgAttemptsToSolve <= 4 ? 'typical' : 'many attempts';
  return { available: true, avgAttemptsToSolve, solved: solvedQuestionIds.length, band };
}

export async function debuggingSkillFor(userId) {
  return {
    bugFinding: await bugFindingSkill(userId),
    selfDebugging: await selfDebuggingSkill(userId),
  };
}
