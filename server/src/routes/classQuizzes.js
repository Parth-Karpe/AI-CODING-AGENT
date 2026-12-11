import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { db, logActivity, TOPICS, topicName, transaction } from '../db/index.js';
import { requireAuth } from '../auth/index.js';
import { isMember } from '../analytics/cohort.js';
import { validate } from './validate.js';

/**
 * Class MCQ quizzes.
 *
 * A faculty member writes a multiple-choice quiz under one DSA topic for one
 * of their classes. Every member of that class can answer it, once. Scoring is
 * done here on the server; the correct option is never sent to a student
 * until the quiz is closed (by the faculty member or by its due time), so
 * answers cannot be passed around while classmates are still taking it.
 *
 *   GET    /api/classes/:id/quizzes                     owner: all, with stats; member: open + closed
 *   POST   /api/classes/:id/quizzes                     owner: create
 *   GET    /api/classes/:id/quizzes/:quizId             owner: full + results; member: questions
 *   PUT    /api/classes/:id/quizzes/:quizId             owner: replace (only before anyone answers)
 *   PATCH  /api/classes/:id/quizzes/:quizId             owner: status / due date / title
 *   DELETE /api/classes/:id/quizzes/:quizId             owner
 *   GET    /api/classes/:id/quizzes/:quizId/results.csv owner
 *   POST   /api/classes/:id/quizzes/:quizId/start       member: start the clock (timed quizzes)
 *   POST   /api/classes/:id/quizzes/:quizId/submit      member: hand in answers
 *   GET    /api/class-quizzes/mine                      member: every quiz across their classes
 */
export const classQuizzesRouter = Router();

/** Submissions this close after a deadline still count, so an auto-submit at 00:00 is never lost in transit. */
const GRACE_MS = 2 * 60 * 1000;

const TOPIC_SLUGS = TOPICS.map((t) => t.slug);

const questionSchema = z.object({
  prompt: z.string().trim().min(1).max(2000),
  codeSnippet: z.string().max(4000).optional().nullable(),
  options: z.array(z.string().trim().min(1).max(500)).min(2).max(6),
  correctIndex: z.number().int().min(0),
  explanation: z.string().max(2000).optional().default(''),
  points: z.number().int().min(1).max(10).optional().default(1),
}).refine((q) => q.correctIndex < q.options.length, { message: 'correctIndex must point at one of the options', path: ['correctIndex'] })
  .refine((q) => new Set(q.options.map((o) => o.toLowerCase())).size === q.options.length, { message: 'options must be different from each other', path: ['options'] });

const isoDateTime = z
  .string()
  .refine((v) => !Number.isNaN(Date.parse(v)), 'must be a valid date/time')
  .optional()
  .nullable();

const quizSchema = z.object({
  topic: z.enum(TOPIC_SLUGS),
  title: z.string().trim().min(1).max(120),
  description: z.string().max(2000).optional().default(''),
  status: z.enum(['draft', 'open']).optional().default('draft'),
  dueAt: isoDateTime,
  timeLimitMinutes: z.number().int().min(1).max(300).optional().nullable(),
  questions: z.array(questionSchema).min(1).max(100),
});

const patchSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(2000).optional(),
  status: z.enum(['draft', 'open', 'closed']).optional(),
  dueAt: isoDateTime,
  timeLimitMinutes: z.number().int().min(1).max(300).optional().nullable(),
});

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

const newPublicId = () => `QZ-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

const ms = (iso) => (iso ? new Date(iso).getTime() : null);

/** draft | open | closed, with a passed due time counting as closed. */
function effectiveStatus(quiz, now = Date.now()) {
  if (quiz.status === 'open' && quiz.due_at && now > ms(quiz.due_at)) return 'closed';
  return quiz.status;
}

/** The moment this attempt must be handed in by, or null for no limit. */
function attemptDeadline(quiz, attempt) {
  const limits = [];
  if (quiz.due_at) limits.push(ms(quiz.due_at));
  if (quiz.time_limit_minutes && attempt?.started_at) limits.push(ms(attempt.started_at) + quiz.time_limit_minutes * 60_000);
  return limits.length ? new Date(Math.min(...limits)).toISOString() : null;
}

/**
 * Resolve :id to a class the caller may see, and say in which capacity.
 * Anyone else gets the same 404 a missing class gets.
 */
async function withClass(req, res, next) {
  try {
    const cls = await db.get('SELECT * FROM classes WHERE public_id = ?', req.params.id);
    if (!cls) return res.status(404).json({ error: 'Class not found.' });
    const isOwner = req.user.role === 'admin' || (req.user.role === 'instructor' && cls.instructor_id === req.user.id);
    const member = !isOwner && (await isMember(cls.id, req.user.id));
    if (!isOwner && !member) return res.status(404).json({ error: 'Class not found.' });
    req.class = cls;
    req.isOwner = isOwner;
    return next();
  } catch (err) {
    return next(err);
  }
}

function ownerOnly(req, res, next) {
  if (!req.isOwner) return res.status(403).json({ error: 'Only the faculty member who runs this class can do that.' });
  return next();
}

/** Resolve :quizId inside req.class. Drafts do not exist as far as students are concerned. */
async function withQuiz(req, res, next) {
  try {
    const quiz = await db.get('SELECT * FROM class_quizzes WHERE public_id = ? AND class_id = ?', req.params.quizId, req.class.id);
    if (!quiz || (!req.isOwner && quiz.status === 'draft')) return res.status(404).json({ error: 'Quiz not found.' });
    req.quiz = quiz;
    return next();
  } catch (err) {
    return next(err);
  }
}

const questionsOf = (quizId) =>
  db.all('SELECT * FROM class_quiz_questions WHERE quiz_id = ? ORDER BY ordinal', quizId);

const memberCount = async (classId) =>
  (await db.get('SELECT COUNT(*) AS n FROM class_members WHERE class_id = ?', classId)).n;

function quizSummary(q) {
  return {
    id: q.public_id,
    topic: q.topic_slug,
    topicName: topicName(q.topic_slug),
    title: q.title,
    description: q.description,
    status: effectiveStatus(q),
    storedStatus: q.status,
    dueAt: q.due_at,
    timeLimitMinutes: q.time_limit_minutes,
    createdAt: q.created_at,
    updatedAt: q.updated_at,
  };
}

async function insertQuestions(quizId, questions) {
  for (const [i, q] of questions.entries()) {
    await db.run(
      `INSERT INTO class_quiz_questions (quiz_id, ordinal, prompt, code_snippet, options_json, correct_index, explanation, points)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      quizId, i + 1, q.prompt, q.codeSnippet?.trim() ? q.codeSnippet : null,
      JSON.stringify(q.options), q.correctIndex, q.explanation ?? '', q.points ?? 1,
    );
  }
}

/** Every member of the class with their attempt (or none), for the faculty results view. */
async function resultsFor(quiz, questions) {
  const rows = await db.all(
    `SELECT u.id, u.display_name, u.email, u.roll_no, a.started_at, a.submitted_at, a.answers_json, a.score, a.max_score
     FROM class_members m
     JOIN users u ON u.id = m.user_id
     LEFT JOIN class_quiz_attempts a ON a.user_id = u.id AND a.quiz_id = ?
     WHERE m.class_id = ?
     ORDER BY LOWER(u.display_name)`,
    quiz.id,
    quiz.class_id,
  );
  const maxScore = questions.reduce((s, q) => s + q.points, 0);
  const students = rows.map((r) => ({
    id: r.id,
    name: r.display_name,
    email: r.email,
    rollNo: r.roll_no,
    status: r.submitted_at ? 'submitted' : r.started_at ? 'in_progress' : 'not_started',
    startedAt: r.started_at,
    submittedAt: r.submitted_at,
    score: r.score,
    maxScore: r.max_score ?? maxScore,
    percent: r.submitted_at && r.max_score ? Math.round((r.score / r.max_score) * 100) : null,
    answers: r.answers_json ? JSON.parse(r.answers_json) : null,
  }));

  const submitted = students.filter((s) => s.status === 'submitted');
  const perQuestion = questions.map((q, i) => {
    const options = JSON.parse(q.options_json);
    const counts = options.map(() => 0);
    let skipped = 0;
    for (const s of submitted) {
      const a = s.answers?.[i];
      if (a == null || a < 0 || a >= options.length) skipped += 1;
      else counts[a] += 1;
    }
    return {
      ordinal: q.ordinal,
      correctCount: counts[q.correct_index],
      percentCorrect: submitted.length ? Math.round((counts[q.correct_index] / submitted.length) * 100) : null,
      optionCounts: counts,
      skipped,
    };
  });

  const avg = submitted.length
    ? Math.round((submitted.reduce((s, x) => s + (x.percent ?? 0), 0) / submitted.length) * 10) / 10
    : null;

  return {
    summary: {
      members: students.length,
      submitted: submitted.length,
      inProgress: students.filter((s) => s.status === 'in_progress').length,
      notStarted: students.filter((s) => s.status === 'not_started').length,
      averagePercent: avg,
      maxScore,
    },
    students,
    perQuestion,
  };
}

/** The quiz as a student sees it: answers only once it is closed and they have handed in. */
function studentView(quiz, questions, attempt) {
  const status = effectiveStatus(quiz);
  const submitted = Boolean(attempt?.submitted_at);
  const reveal = submitted && status === 'closed';
  // A timed quiz's questions stay hidden until the student starts the clock.
  const showQuestions = submitted || !quiz.time_limit_minutes || Boolean(attempt?.started_at);
  const answers = attempt?.answers_json ? JSON.parse(attempt.answers_json) : null;

  return {
    quiz: { ...quizSummary(quiz), questionCount: questions.length, maxScore: questions.reduce((s, q) => s + q.points, 0) },
    attempt: attempt
      ? {
          startedAt: attempt.started_at,
          submittedAt: attempt.submitted_at,
          deadline: submitted ? null : attemptDeadline(quiz, attempt),
          score: attempt.score,
          maxScore: attempt.max_score,
          answers,
        }
      : null,
    answersRevealed: reveal,
    questions: showQuestions
      ? questions.map((q, i) => ({
          ordinal: q.ordinal,
          prompt: q.prompt,
          codeSnippet: q.code_snippet,
          options: JSON.parse(q.options_json),
          points: q.points,
          ...(reveal
            ? { correctIndex: q.correct_index, explanation: q.explanation, yourAnswer: answers?.[i] ?? null, correct: answers?.[i] === q.correct_index }
            : {}),
        }))
      : null,
  };
}

function csvField(v) {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/* ------------------------------------------------------------------ *
 * Routes
 * ------------------------------------------------------------------ */

/** GET /api/class-quizzes/mine — every quiz a student can take, across their classes. */
classQuizzesRouter.get('/class-quizzes/mine', requireAuth, async (req, res, next) => {
  try {
    const rows = await db.all(
      `SELECT q.*, c.public_id AS class_public_id, c.name AS class_name,
              a.started_at, a.submitted_at, a.score, a.max_score,
              (SELECT COUNT(*) FROM class_quiz_questions qq WHERE qq.quiz_id = q.id) AS question_count
       FROM class_members m
       JOIN classes c ON c.id = m.class_id
       JOIN class_quizzes q ON q.class_id = c.id AND q.status <> 'draft'
       LEFT JOIN class_quiz_attempts a ON a.quiz_id = q.id AND a.user_id = m.user_id
       WHERE m.user_id = ?
       ORDER BY q.created_at DESC`,
      req.user.id,
    );
    res.json({
      quizzes: rows.map((r) => ({
        ...quizSummary(r),
        classId: r.class_public_id,
        className: r.class_name,
        questionCount: r.question_count,
        attempt: r.started_at
          ? { startedAt: r.started_at, submittedAt: r.submitted_at, score: r.score, maxScore: r.max_score }
          : null,
      })),
    });
  } catch (err) {
    next(err);
  }
});

/** GET /api/classes/:id/quizzes */
classQuizzesRouter.get('/classes/:id/quizzes', requireAuth, withClass, async (req, res, next) => {
  try {
    if (req.isOwner) {
      const members = await memberCount(req.class.id);
      const rows = await db.all(
        `SELECT q.*,
                (SELECT COUNT(*) FROM class_quiz_questions qq WHERE qq.quiz_id = q.id) AS question_count,
                (SELECT COUNT(*) FROM class_quiz_attempts a WHERE a.quiz_id = q.id AND a.submitted_at IS NOT NULL) AS submitted,
                (SELECT AVG(a.score::float / NULLIF(a.max_score, 0)) FROM class_quiz_attempts a
                  WHERE a.quiz_id = q.id AND a.submitted_at IS NOT NULL) AS avg_ratio
         FROM class_quizzes q WHERE q.class_id = ? ORDER BY q.topic_slug, q.created_at`,
        req.class.id,
      );
      return res.json({
        role: 'owner',
        topics: TOPICS,
        members,
        quizzes: rows.map((r) => ({
          ...quizSummary(r),
          questionCount: r.question_count,
          submitted: r.submitted,
          averagePercent: r.avg_ratio == null ? null : Math.round(r.avg_ratio * 1000) / 10,
        })),
      });
    }

    const rows = await db.all(
      `SELECT q.*, a.started_at, a.submitted_at, a.score, a.max_score,
              (SELECT COUNT(*) FROM class_quiz_questions qq WHERE qq.quiz_id = q.id) AS question_count
       FROM class_quizzes q
       LEFT JOIN class_quiz_attempts a ON a.quiz_id = q.id AND a.user_id = ?
       WHERE q.class_id = ? AND q.status <> 'draft'
       ORDER BY q.topic_slug, q.created_at`,
      req.user.id,
      req.class.id,
    );
    return res.json({
      role: 'member',
      topics: TOPICS,
      quizzes: rows.map((r) => ({
        ...quizSummary(r),
        questionCount: r.question_count,
        attempt: r.started_at
          ? { startedAt: r.started_at, submittedAt: r.submitted_at, score: r.score, maxScore: r.max_score }
          : null,
      })),
    });
  } catch (err) {
    return next(err);
  }
});

/** POST /api/classes/:id/quizzes — create a quiz under one topic. */
classQuizzesRouter.post(
  '/classes/:id/quizzes',
  requireAuth,
  withClass,
  ownerOnly,
  validate(quizSchema),
  async (req, res, next) => {
    try {
      const b = req.body;
      const quiz = await transaction(async () => {
        const row = await db.get(
          `INSERT INTO class_quizzes (public_id, class_id, topic_slug, title, description, status, due_at, time_limit_minutes, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          newPublicId(), req.class.id, b.topic, b.title, b.description ?? '', b.status,
          b.dueAt ? new Date(b.dueAt).toISOString() : null, b.timeLimitMinutes ?? null, req.user.id,
        );
        await insertQuestions(row.id, b.questions);
        return row;
      });
      await logActivity(req.user.id, 'class.quiz_created', { class: req.class.public_id, quiz: quiz.public_id, topic: b.topic });
      res.status(201).json({ quiz: { ...quizSummary(quiz), questionCount: b.questions.length } });
    } catch (err) {
      next(err);
    }
  },
);

/** GET /api/classes/:id/quizzes/:quizId */
classQuizzesRouter.get('/classes/:id/quizzes/:quizId', requireAuth, withClass, withQuiz, async (req, res, next) => {
  try {
    const questions = await questionsOf(req.quiz.id);
    if (req.isOwner) {
      return res.json({
        role: 'owner',
        class: { id: req.class.public_id, name: req.class.name },
        quiz: quizSummary(req.quiz),
        questions: questions.map((q) => ({
          ordinal: q.ordinal,
          prompt: q.prompt,
          codeSnippet: q.code_snippet,
          options: JSON.parse(q.options_json),
          correctIndex: q.correct_index,
          explanation: q.explanation,
          points: q.points,
        })),
        results: await resultsFor(req.quiz, questions),
      });
    }
    const attempt = await db.get('SELECT * FROM class_quiz_attempts WHERE quiz_id = ? AND user_id = ?', req.quiz.id, req.user.id);
    return res.json({ role: 'member', class: { id: req.class.public_id, name: req.class.name }, ...studentView(req.quiz, questions, attempt) });
  } catch (err) {
    return next(err);
  }
});

/** PUT /api/classes/:id/quizzes/:quizId — replace the whole quiz, allowed only until someone starts it. */
classQuizzesRouter.put(
  '/classes/:id/quizzes/:quizId',
  requireAuth,
  withClass,
  ownerOnly,
  withQuiz,
  validate(quizSchema),
  async (req, res, next) => {
    try {
      const b = req.body;
      const updated = await transaction(async () => {
        // Locked so a student starting the quiz at this instant cannot slip in between the check and the rewrite.
        await db.get('SELECT id FROM class_quizzes WHERE id = ? FOR UPDATE', req.quiz.id);
        const taken = await db.get('SELECT 1 FROM class_quiz_attempts WHERE quiz_id = ? LIMIT 1', req.quiz.id);
        if (taken) return null;
        const row = await db.get(
          `UPDATE class_quizzes SET topic_slug = ?, title = ?, description = ?, status = ?, due_at = ?, time_limit_minutes = ?, updated_at = NOW()
           WHERE id = ? RETURNING *`,
          b.topic, b.title, b.description ?? '', b.status,
          b.dueAt ? new Date(b.dueAt).toISOString() : null, b.timeLimitMinutes ?? null, req.quiz.id,
        );
        await db.run('DELETE FROM class_quiz_questions WHERE quiz_id = ?', req.quiz.id);
        await insertQuestions(req.quiz.id, b.questions);
        return row;
      });
      if (!updated) {
        return res.status(409).json({
          error: 'Students have already started this quiz, so its questions can no longer change. You can still change its title, due date or status, or close it.',
        });
      }
      await logActivity(req.user.id, 'class.quiz_updated', { class: req.class.public_id, quiz: req.quiz.public_id });
      return res.json({ quiz: { ...quizSummary(updated), questionCount: b.questions.length } });
    } catch (err) {
      return next(err);
    }
  },
);

/** PATCH /api/classes/:id/quizzes/:quizId — open, close, reopen, move the due date, rename. */
classQuizzesRouter.patch(
  '/classes/:id/quizzes/:quizId',
  requireAuth,
  withClass,
  ownerOnly,
  withQuiz,
  validate(patchSchema),
  async (req, res, next) => {
    try {
      const b = req.body;
      if (b.status === 'draft' && req.quiz.status !== 'draft') {
        const taken = await db.get('SELECT 1 FROM class_quiz_attempts WHERE quiz_id = ? LIMIT 1', req.quiz.id);
        if (taken) return res.status(409).json({ error: 'Students have already started this quiz, so it cannot go back to draft. Close it instead.' });
      }
      const sets = [];
      const params = [];
      if (b.title !== undefined) { sets.push('title = ?'); params.push(b.title); }
      if (b.description !== undefined) { sets.push('description = ?'); params.push(b.description); }
      if (b.status !== undefined) { sets.push('status = ?'); params.push(b.status); }
      if (b.dueAt !== undefined) { sets.push('due_at = ?'); params.push(b.dueAt ? new Date(b.dueAt).toISOString() : null); }
      if (b.timeLimitMinutes !== undefined) { sets.push('time_limit_minutes = ?'); params.push(b.timeLimitMinutes); }
      if (sets.length === 0) return res.status(400).json({ error: 'Nothing to change.' });

      const row = await db.get(
        `UPDATE class_quizzes SET ${sets.join(', ')}, updated_at = NOW() WHERE id = ? RETURNING *`,
        ...params,
        req.quiz.id,
      );
      await logActivity(req.user.id, 'class.quiz_changed', { class: req.class.public_id, quiz: req.quiz.public_id, ...b });
      return res.json({ quiz: quizSummary(row) });
    } catch (err) {
      return next(err);
    }
  },
);

/** DELETE /api/classes/:id/quizzes/:quizId — removes the quiz and every answer to it. */
classQuizzesRouter.delete('/classes/:id/quizzes/:quizId', requireAuth, withClass, ownerOnly, withQuiz, async (req, res, next) => {
  try {
    await db.run('DELETE FROM class_quizzes WHERE id = ?', req.quiz.id);
    await logActivity(req.user.id, 'class.quiz_deleted', { class: req.class.public_id, quiz: req.quiz.public_id });
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

/** GET /api/classes/:id/quizzes/:quizId/results.csv — one row per student. */
classQuizzesRouter.get('/classes/:id/quizzes/:quizId/results.csv', requireAuth, withClass, ownerOnly, withQuiz, async (req, res, next) => {
  try {
    const questions = await questionsOf(req.quiz.id);
    const { students } = await resultsFor(req.quiz, questions);
    const header = ['Student', 'Email', 'Roll no', 'Status', 'Score', 'Out of', 'Percent', 'Submitted at',
      ...questions.map((q) => `Q${q.ordinal}`)];
    const lines = [header.map(csvField).join(',')];
    for (const s of students) {
      const perQ = questions.map((q, i) => {
        if (!s.answers) return '';
        const a = s.answers[i];
        if (a == null) return 'skipped';
        return a === q.correct_index ? 'correct' : 'wrong';
      });
      lines.push([
        s.name, s.email, s.rollNo ?? '', s.status.replace('_', ' '),
        s.submittedAt ? s.score : '', s.maxScore, s.percent ?? '', s.submittedAt ?? '', ...perQ,
      ].map(csvField).join(','));
    }
    const base = `${req.class.name}-${req.quiz.title}`.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'quiz';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${base}.csv"`);
    await logActivity(req.user.id, 'class.quiz_results_exported', { class: req.class.public_id, quiz: req.quiz.public_id });
    res.send(lines.join('\r\n') + '\r\n');
  } catch (err) {
    next(err);
  }
});

/** Members only: the faculty member previews from their own view, not by taking it. */
function memberOnly(req, res, next) {
  if (req.isOwner) return res.status(403).json({ error: 'Only students in this class answer its quizzes.' });
  return next();
}

/** POST /api/classes/:id/quizzes/:quizId/start — open an attempt; for a timed quiz this starts the clock. */
classQuizzesRouter.post('/classes/:id/quizzes/:quizId/start', requireAuth, withClass, withQuiz, memberOnly, async (req, res, next) => {
  try {
    if (effectiveStatus(req.quiz) !== 'open') {
      return res.status(409).json({ error: 'This quiz is closed.' });
    }
    await db.run(
      'INSERT INTO class_quiz_attempts (quiz_id, user_id) VALUES (?, ?) ON CONFLICT (quiz_id, user_id) DO NOTHING',
      req.quiz.id,
      req.user.id,
    );
    const attempt = await db.get('SELECT * FROM class_quiz_attempts WHERE quiz_id = ? AND user_id = ?', req.quiz.id, req.user.id);
    const questions = await questionsOf(req.quiz.id);
    res.json(studentView(req.quiz, questions, attempt));
  } catch (err) {
    next(err);
  }
});

/** POST /api/classes/:id/quizzes/:quizId/submit — { answers: [optionIndex | null, ...] }, once. */
classQuizzesRouter.post(
  '/classes/:id/quizzes/:quizId/submit',
  requireAuth,
  withClass,
  withQuiz,
  memberOnly,
  validate(z.object({ answers: z.array(z.number().int().min(0).max(5).nullable()).max(100) })),
  async (req, res, next) => {
    try {
      const questions = await questionsOf(req.quiz.id);
      if (req.body.answers.length !== questions.length) {
        return res.status(400).json({ error: `Expected ${questions.length} answers (use null for a skipped question).` });
      }

      const result = await transaction(async () => {
        const now = Date.now();
        let attempt = await db.get(
          'SELECT * FROM class_quiz_attempts WHERE quiz_id = ? AND user_id = ? FOR UPDATE',
          req.quiz.id,
          req.user.id,
        );
        if (attempt?.submitted_at) return { error: 409, message: 'You have already submitted this quiz.' };

        if (!attempt) {
          // An untimed quiz can be answered without a separate start step.
          if (req.quiz.time_limit_minutes) return { error: 409, message: 'Start the quiz before submitting it.' };
          if (effectiveStatus(req.quiz, now) !== 'open') return { error: 409, message: 'This quiz is closed.' };
          attempt = await db.get(
            'INSERT INTO class_quiz_attempts (quiz_id, user_id) VALUES (?, ?) RETURNING *',
            req.quiz.id,
            req.user.id,
          );
        }

        // A quiz the faculty member closed by hand takes no more answers; a due
        // time or time limit allows a short grace for an auto-submit in flight.
        if (req.quiz.status !== 'open') return { error: 409, message: 'This quiz is closed.' };
        const deadline = attemptDeadline(req.quiz, attempt);
        if (deadline && now > ms(deadline) + GRACE_MS) return { error: 409, message: 'Time is up for this quiz.' };

        let score = 0;
        let maxScore = 0;
        questions.forEach((q, i) => {
          maxScore += q.points;
          if (req.body.answers[i] === q.correct_index) score += q.points;
        });
        const row = await db.get(
          `UPDATE class_quiz_attempts SET submitted_at = NOW(), answers_json = ?, score = ?, max_score = ?
           WHERE id = ? RETURNING *`,
          JSON.stringify(req.body.answers),
          score,
          maxScore,
          attempt.id,
        );
        return { attempt: row };
      });

      if (result.error) return res.status(result.error).json({ error: result.message });
      await logActivity(req.user.id, 'class.quiz_submitted', {
        class: req.class.public_id, quiz: req.quiz.public_id, score: result.attempt.score, maxScore: result.attempt.max_score,
      });
      return res.json(studentView(req.quiz, questions, result.attempt));
    } catch (err) {
      return next(err);
    }
  },
);
