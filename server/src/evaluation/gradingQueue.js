import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { findQuestionByPublicId } from '../questions/generator.js';
import { awardBadges } from '../engagement/index.js';
import { submitSolution } from './evaluate.js';

/**
 * Queued grading for POST /api/code/submit.
 *
 * A submit used to be graded inside the request. When a whole class submits
 * at once, the code runner's few slots fill up and the rest of the requests
 * failed with "busy". Now the request only records a job and answers
 * straight away; the job is graded
 *   - in the background of the submit request itself (Vercel's waitUntil, or
 *     a plain promise on a normal Node server), and
 *   - by the student's own status polls, if it is still waiting,
 * whichever claims it first. Claiming is one atomic UPDATE, so a job is never
 * graded twice at once. A job whose grader died (function killed) has an
 * expired lease and is claimed again by the next poll.
 *
 * No worker process is needed, which keeps this working on serverless hosts.
 */

const LEASE_SECONDS = 170;
const MAX_ATTEMPTS = 3;

/** Run a promise past the response where the host allows it (Vercel), else just let it run. */
function inBackground(promise) {
  const guarded = promise.catch((err) => console.error('[grading] background job failed:', err));
  const ctx = globalThis[Symbol.for('@vercel/request-context')]?.get?.();
  if (typeof ctx?.waitUntil === 'function') ctx.waitUntil(guarded);
}

export async function enqueueSubmission({ userId, questionPublicId, language, code, confidence }) {
  const publicId = `G-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  await db.run(
    `INSERT INTO grading_jobs (public_id, user_id, question_public_id, language, code, confidence)
     VALUES (?, ?, ?, ?, ?, ?)`,
    publicId,
    userId,
    questionPublicId,
    language,
    code,
    confidence ?? null,
  );
  inBackground(processJob(publicId));
  // Housekeeping: finished jobs are only needed until the student has seen
  // the result. Done now and then rather than by a scheduled task.
  if (Math.random() < 0.02) {
    db.run("DELETE FROM grading_jobs WHERE finished_at < NOW() - INTERVAL '2 days'").catch(() => {});
  }
  return publicId;
}

/** Claim a job if nobody is grading it. Returns the row, or undefined. */
async function claim(publicId) {
  return db.get(
    `UPDATE grading_jobs
        SET status = 'running', attempts = attempts + 1,
            lease_until = NOW() + (? || ' seconds')::interval,
            started_at = COALESCE(started_at, NOW())
      WHERE public_id = ?
        AND (status = 'queued' OR (status = 'running' AND lease_until < NOW()))
      RETURNING *`,
    String(LEASE_SECONDS),
    publicId,
  );
}

/**
 * Grade a job if it is free. Safe to call any number of times, from anywhere.
 * Never throws: failures are recorded on the job.
 */
export async function processJob(publicId) {
  const job = await claim(publicId);
  if (!job) return;
  try {
    const [user, question] = await Promise.all([
      db.get('SELECT * FROM users WHERE id = ?', job.user_id),
      findQuestionByPublicId(job.question_public_id),
    ]);
    if (!user || !question) throw Object.assign(new Error('Question not found.'), { status: 404 });

    const result = await submitSolution({
      user,
      question,
      language: job.language,
      code: job.code,
      confidence: job.confidence ?? undefined,
    });
    let newBadges = [];
    try { newBadges = await awardBadges(user.id); } catch { /* non-critical */ }

    await db.run(
      `UPDATE grading_jobs SET status = 'done', result_json = ?, finished_at = NOW(), lease_until = NULL
        WHERE id = ?`,
      JSON.stringify({ ...result, newBadges }),
      job.id,
    );
  } catch (err) {
    // Runner busy for longer than a slot wait: put it back in line rather
    // than fail the student. The next poll picks it up again.
    if (err?.status === 503 && job.attempts < MAX_ATTEMPTS) {
      await db
        .run("UPDATE grading_jobs SET status = 'queued', lease_until = NULL WHERE id = ?", job.id)
        .catch(() => {});
      return;
    }
    const status = err?.status && err.status < 500 ? err.status : 500;
    if (status >= 500) console.error('[grading] job failed:', err);
    await db
      .run(
        `UPDATE grading_jobs SET status = 'error', error = ?, error_status = ?, finished_at = NOW(), lease_until = NULL
          WHERE id = ?`,
        status < 500 ? err.message : 'Grading failed. Please submit again.',
        status,
        job.id,
      )
      .catch(() => {});
  }
}

/** A job as the student may see it. Undefined if it is not theirs. */
export async function getJobForUser(publicId, userId) {
  const job = await db.get(
    'SELECT * FROM grading_jobs WHERE public_id = ? AND user_id = ?',
    publicId,
    userId,
  );
  if (!job) return undefined;
  const out = { jobId: job.public_id, status: job.status };
  if (job.status === 'done') Object.assign(out, JSON.parse(job.result_json));
  if (job.status === 'error') Object.assign(out, { error: job.error, errorStatus: job.error_status });
  if (job.status === 'queued' || job.status === 'running') {
    const ahead = await db.get(
      "SELECT COUNT(*) AS n FROM grading_jobs WHERE status IN ('queued', 'running') AND id < ?",
      job.id,
    );
    out.ahead = ahead?.n ?? 0;
  }
  return out;
}

/** True when a poll should try to grade the job itself. */
export async function jobNeedsGrader(publicId) {
  const row = await db.get(
    `SELECT 1 AS yes FROM grading_jobs
      WHERE public_id = ?
        AND (status = 'queued' OR (status = 'running' AND lease_until < NOW()))`,
    publicId,
  );
  return Boolean(row);
}
