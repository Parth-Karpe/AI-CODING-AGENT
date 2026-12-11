import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { requireAuth } from '../auth/index.js';
import { requirePermission } from '../auth/permissions.js';
import { validate } from './validate.js';
import { awardBadges } from '../engagement/index.js';

/**
 * Peer review of anonymised solutions.
 *
 * Gate: you can only review other people's solutions to a problem you have
 * already solved yourself, so this never hands out an answer to someone still
 * working on it. The reviewer sees code, never the author; the author sees
 * ratings and comments, never the reviewer.
 */
export const peerRouter = Router();
peerRouter.use(requireAuth, requirePermission('peer_review'));

const hasSolved = async (userId, questionId) =>
  Boolean(await db.get("SELECT 1 FROM submissions WHERE user_id = ? AND question_id = ? AND verdict = 'Accepted'", userId, questionId));

/** Latest accepted submission per other user for this question, not yet reviewed by me. */
const candidates = (userId, questionId) =>
  db.all(
    `SELECT s.id, s.public_id, s.language, s.code, q.title
     FROM submissions s JOIN questions q ON q.id = s.question_id
     WHERE s.question_id = ? AND s.verdict = 'Accepted' AND s.user_id != ?
       AND s.id = (SELECT MAX(id) FROM submissions x WHERE x.user_id = s.user_id AND x.question_id = s.question_id AND x.verdict = 'Accepted')
       AND NOT EXISTS (SELECT 1 FROM peer_reviews r WHERE r.reviewer_id = ? AND r.submission_id = s.id)`,
    questionId,
    userId,
    userId,
  );

/**
 * GET /api/peer-review/available — what I can review, and why I cannot.
 *
 * Peer review needs TWO people to have solved the same problem: you, so the
 * answer is no longer a spoiler, and somebody else, so there is something to
 * read. Returning only the ready ones left an empty page with no explanation
 * for a student who had just solved several problems, so the problems that are
 * waiting on a second solver come back too, and the page says so.
 */
peerRouter.get('/available', async (req, res, next) => {
  try {
    const solved = await db.all(
      `SELECT q.id, q.public_id, q.title
       FROM submissions s JOIN questions q ON q.id = s.question_id
       WHERE s.user_id = ? AND s.verdict = 'Accepted'
       GROUP BY q.id, q.public_id, q.title
       ORDER BY LOWER(q.title)`,
      req.user.id,
    );

    const all = await Promise.all(
      solved.map(async (q) => ({
        questionId: q.public_id,
        title: q.title,
        reviewable: (await candidates(req.user.id, q.id)).length,
        otherSolvers: (
          await db.get(
            `SELECT COUNT(DISTINCT s.user_id) AS n FROM submissions s
             WHERE s.question_id = ? AND s.verdict = 'Accepted' AND s.user_id != ?`,
            q.id,
            req.user.id,
          )
        ).n,
      })),
    );

    res.json({
      problems: all.filter((q) => q.reviewable > 0),
      solvedCount: all.length,
      // Solved by me, but still waiting for a classmate to solve the same one.
      waiting: all.filter((q) => q.reviewable === 0 && q.otherSolvers === 0).map((q) => q.title),
      // Solved by both of us, but I have already reviewed every one of them.
      reviewedAll: all.filter((q) => q.reviewable === 0 && q.otherSolvers > 0).length,
    });
  } catch (err) {
    next(err);
  }
});

/** GET /api/peer-review/next?questionId= — one anonymised solution to review. */
peerRouter.get('/next', async (req, res, next) => {
  try {
    const q = await db.get('SELECT id, title FROM questions WHERE public_id = ?', String(req.query.questionId ?? ''));
    if (!q) return res.status(404).json({ error: 'Question not found.' });
    if (!(await hasSolved(req.user.id, q.id))) {
      return res.status(403).json({ error: 'Solve this problem yourself first, then you can review other solutions to it.' });
    }
    const list = await candidates(req.user.id, q.id);
    if (list.length === 0) return res.json({ submission: null });
    const pick = list[Math.floor(Math.random() * list.length)];
    res.json({ submission: { id: pick.public_id, questionTitle: pick.title, language: pick.language, code: pick.code } });
  } catch (err) {
    next(err);
  }
});

/** POST /api/peer-review/:submissionId — rate and comment. */
peerRouter.post(
  '/:submissionId',
  validate(z.object({ rating: z.number().int().min(1).max(5), comment: z.string().trim().max(1000).default('') })),
  async (req, res, next) => {
    try {
      const sub = await db.get(
        "SELECT id, user_id, question_id FROM submissions WHERE public_id = ? AND verdict = 'Accepted'",
        req.params.submissionId,
      );
      if (!sub) return res.status(404).json({ error: 'Submission not found.' });
      if (sub.user_id === req.user.id) return res.status(403).json({ error: 'You cannot review your own solution.' });
      if (!(await hasSolved(req.user.id, sub.question_id))) {
        return res.status(403).json({ error: 'Solve this problem yourself first, then you can review other solutions to it.' });
      }
      try {
        await db.run(
          'INSERT INTO peer_reviews (reviewer_id, submission_id, rating, comment) VALUES (?, ?, ?, ?)',
          req.user.id,
          sub.id,
          req.body.rating,
          req.body.comment,
        );
      } catch (err) {
        if (err.code === '23505' || String(err.message).includes('UNIQUE')) {
          return res.status(409).json({ error: 'You have already reviewed this solution.' });
        }
        throw err;
      }
      res.status(201).json({ ok: true, newBadges: await awardBadges(req.user.id) });
    } catch (err) {
      next(err);
    }
  },
);

/** GET /api/peer-review/received — reviews of my solutions, reviewer identity withheld. */
peerRouter.get('/received', async (req, res, next) => {
  try {
    const rows = await db.all(
      `SELECT r.rating, r.comment, r.created_at, s.public_id AS submission_id, q.title
       FROM peer_reviews r JOIN submissions s ON s.id = r.submission_id JOIN questions q ON q.id = s.question_id
       WHERE s.user_id = ? ORDER BY r.id DESC LIMIT 100`,
      req.user.id,
    );
    res.json({
      reviews: rows.map((r) => ({ submissionId: r.submission_id, questionTitle: r.title, rating: r.rating, comment: r.comment, createdAt: r.created_at })),
    });
  } catch (err) {
    next(err);
  }
});
