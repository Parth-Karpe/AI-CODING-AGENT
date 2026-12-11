/**
 * Class MCQ quizzes: faculty write a quiz under a DSA topic for a class, and
 * every member of that class can answer it once, marked on the server.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db, initDb } from '../src/db/index.js';

let base;
let server;
const stamp = Date.now();

const call = async (path, { method = 'GET', body, token } = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, body: json, text };
};

const register = async (label, role) => {
  const email = `${label}-${stamp}-${Math.random().toString(36).slice(2, 7)}@example.com`;
  const r = await call('/api/auth/register', { method: 'POST', body: { email, password: 'test-password-123', displayName: label } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (role) await db.run('UPDATE users SET role = ? WHERE id = ?', role, r.body.user.id);
  return { token: r.body.token, id: r.body.user.id };
};

const QUIZ = {
  topic: 'arrays',
  title: 'Arrays quiz 1',
  description: 'Ten minutes.',
  status: 'open',
  questions: [
    { prompt: 'Index of the first element?', options: ['0', '1', '-1'], correctIndex: 0, explanation: 'Zero-based.' },
    { prompt: 'Access arr[i] costs?', options: ['O(1)', 'O(n)', 'O(log n)', 'O(n^2)'], correctIndex: 0, points: 2 },
    { prompt: 'Binary search needs the array to be?', codeSnippet: 'lo, hi = 0, n - 1', options: ['sorted', 'unique', 'small'], correctIndex: 0 },
  ],
};

let faculty;
let otherFaculty;
let s1;
let s2;
let outsider;
let cls;

before(async () => {
  await initDb();
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;

  faculty = await register('quiz-faculty', 'instructor');
  otherFaculty = await register('quiz-faculty2', 'instructor');
  s1 = await register('quiz-s1');
  s2 = await register('quiz-s2');
  outsider = await register('quiz-outsider');

  cls = (await call('/api/classes', { method: 'POST', token: faculty.token, body: { name: `Quiz Class ${stamp}` } })).body.class;
  for (const s of [s1, s2]) {
    assert.equal((await call('/api/classes/join', { method: 'POST', token: s.token, body: { code: cls.joinCode } })).status, 201);
  }
});
after(async () => {
  server.close();
  await db.close();
});

describe('class MCQ quizzes', () => {
  let quizId;

  test('a student cannot create a quiz, nor can another faculty member', async () => {
    assert.equal((await call(`/api/classes/${cls.id}/quizzes`, { method: 'POST', token: s1.token, body: QUIZ })).status, 403);
    assert.equal((await call(`/api/classes/${cls.id}/quizzes`, { method: 'POST', token: otherFaculty.token, body: QUIZ })).status, 404);
  });

  test('validation rejects a bad topic and a correctIndex outside the options', async () => {
    const bad1 = await call(`/api/classes/${cls.id}/quizzes`, { method: 'POST', token: faculty.token, body: { ...QUIZ, topic: 'cooking' } });
    assert.equal(bad1.status, 400);
    const bad2 = await call(`/api/classes/${cls.id}/quizzes`, {
      method: 'POST', token: faculty.token,
      body: { ...QUIZ, questions: [{ prompt: 'x', options: ['a', 'b'], correctIndex: 2 }] },
    });
    assert.equal(bad2.status, 400);
  });

  test('a draft is invisible to students', async () => {
    const r = await call(`/api/classes/${cls.id}/quizzes`, { method: 'POST', token: faculty.token, body: { ...QUIZ, status: 'draft', title: 'Draft' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const list = await call(`/api/classes/${cls.id}/quizzes`, { token: s1.token });
    assert.equal(list.status, 200);
    assert.ok(!list.body.quizzes.some((q) => q.id === r.body.quiz.id));
    assert.equal((await call(`/api/classes/${cls.id}/quizzes/${r.body.quiz.id}`, { token: s1.token })).status, 404);
  });

  test('faculty creates an open quiz under a topic', async () => {
    const r = await call(`/api/classes/${cls.id}/quizzes`, { method: 'POST', token: faculty.token, body: QUIZ });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    quizId = r.body.quiz.id;
    assert.equal(r.body.quiz.topic, 'arrays');
    assert.equal(r.body.quiz.status, 'open');
  });

  test('members see the quiz without the answers; outsiders cannot see it', async () => {
    const mine = await call('/api/class-quizzes/mine', { token: s1.token });
    assert.ok(mine.body.quizzes.some((q) => q.id === quizId));

    const r = await call(`/api/classes/${cls.id}/quizzes/${quizId}`, { token: s1.token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.questions.length, 3);
    assert.ok(!JSON.stringify(r.body.questions).includes('correctIndex'));
    assert.ok(!JSON.stringify(r.body.questions).includes('Zero-based'));

    assert.equal((await call(`/api/classes/${cls.id}/quizzes/${quizId}`, { token: outsider.token })).status, 404);
    assert.equal((await call('/api/class-quizzes/mine', { token: outsider.token })).body.quizzes.length, 0);
  });

  test('a student submits once and is marked on the server', async () => {
    const bad = await call(`/api/classes/${cls.id}/quizzes/${quizId}/submit`, { method: 'POST', token: s1.token, body: { answers: [0] } });
    assert.equal(bad.status, 400);

    // Q1 right (1), Q2 right (2 marks), Q3 wrong.
    const r = await call(`/api/classes/${cls.id}/quizzes/${quizId}/submit`, { method: 'POST', token: s1.token, body: { answers: [0, 0, 1] } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.attempt.score, 3);
    assert.equal(r.body.attempt.maxScore, 4);
    // Still open, so answers stay hidden.
    assert.equal(r.body.answersRevealed, false);
    assert.ok(!JSON.stringify(r.body.questions).includes('correctIndex'));

    const again = await call(`/api/classes/${cls.id}/quizzes/${quizId}/submit`, { method: 'POST', token: s1.token, body: { answers: [0, 0, 0] } });
    assert.equal(again.status, 409);
  });

  test('once started, the questions are locked but the quiz can still be closed', async () => {
    const put = await call(`/api/classes/${cls.id}/quizzes/${quizId}`, { method: 'PUT', token: faculty.token, body: QUIZ });
    assert.equal(put.status, 409);
    const back = await call(`/api/classes/${cls.id}/quizzes/${quizId}`, { method: 'PATCH', token: faculty.token, body: { status: 'draft' } });
    assert.equal(back.status, 409);
  });

  test('faculty sees every member with marks and a per-question breakdown', async () => {
    const r = await call(`/api/classes/${cls.id}/quizzes/${quizId}`, { token: faculty.token });
    assert.equal(r.status, 200);
    const { summary, students, perQuestion } = r.body.results;
    assert.equal(summary.members, 2);
    assert.equal(summary.submitted, 1);
    assert.equal(summary.notStarted, 1);
    assert.equal(summary.averagePercent, 75);
    assert.equal(students.find((s) => s.id === s1.id).score, 3);
    assert.equal(perQuestion[2].percentCorrect, 0);
    assert.deepEqual(perQuestion[2].optionCounts, [0, 1, 0]);

    const list = await call(`/api/classes/${cls.id}/quizzes`, { token: faculty.token });
    const row = list.body.quizzes.find((q) => q.id === quizId);
    assert.equal(row.submitted, 1);
    assert.equal(row.averagePercent, 75);

    const csv = await call(`/api/classes/${cls.id}/quizzes/${quizId}/results.csv`, { token: faculty.token });
    assert.equal(csv.status, 200);
    assert.match(csv.text, /quiz-s1.*,3,4,75,/);
    assert.match(csv.text, /quiz-s2.*not started/);
  });

  test('faculty cannot take the quiz; another faculty member cannot see results', async () => {
    assert.equal((await call(`/api/classes/${cls.id}/quizzes/${quizId}/submit`, { method: 'POST', token: faculty.token, body: { answers: [0, 0, 0] } })).status, 403);
    assert.equal((await call(`/api/classes/${cls.id}/quizzes/${quizId}`, { token: otherFaculty.token })).status, 404);
  });

  test('after closing, no more submissions, and the answers are revealed to students who took it', async () => {
    const close = await call(`/api/classes/${cls.id}/quizzes/${quizId}`, { method: 'PATCH', token: faculty.token, body: { status: 'closed' } });
    assert.equal(close.status, 200);

    const late = await call(`/api/classes/${cls.id}/quizzes/${quizId}/submit`, { method: 'POST', token: s2.token, body: { answers: [0, 0, 0] } });
    assert.equal(late.status, 409);

    const r = await call(`/api/classes/${cls.id}/quizzes/${quizId}`, { token: s1.token });
    assert.equal(r.body.answersRevealed, true);
    assert.equal(r.body.questions[0].correctIndex, 0);
    assert.equal(r.body.questions[0].explanation, 'Zero-based.');
    assert.equal(r.body.questions[2].correct, false);
  });

  test('a passed due date closes the quiz', async () => {
    const r = await call(`/api/classes/${cls.id}/quizzes`, {
      method: 'POST', token: faculty.token,
      body: { ...QUIZ, title: 'Overdue', dueAt: new Date(Date.now() - 60 * 60_000).toISOString() },
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.quiz.status, 'closed');
    const sub = await call(`/api/classes/${cls.id}/quizzes/${r.body.quiz.id}/submit`, { method: 'POST', token: s2.token, body: { answers: [0, 0, 0] } });
    assert.equal(sub.status, 409);
  });

  test('a timed quiz hides its questions until started and enforces the limit', async () => {
    const r = await call(`/api/classes/${cls.id}/quizzes`, { method: 'POST', token: faculty.token, body: { ...QUIZ, title: 'Timed', timeLimitMinutes: 5 } });
    const id = r.body.quiz.id;

    const before = await call(`/api/classes/${cls.id}/quizzes/${id}`, { token: s2.token });
    assert.equal(before.body.questions, null);
    const noStart = await call(`/api/classes/${cls.id}/quizzes/${id}/submit`, { method: 'POST', token: s2.token, body: { answers: [0, 0, 0] } });
    assert.equal(noStart.status, 409);

    const start = await call(`/api/classes/${cls.id}/quizzes/${id}/start`, { method: 'POST', token: s2.token, body: {} });
    assert.equal(start.status, 200);
    assert.equal(start.body.questions.length, 3);
    assert.ok(start.body.attempt.deadline);

    // Move the start back past limit + grace.
    await db.run(
      "UPDATE class_quiz_attempts SET started_at = NOW() - INTERVAL '10 minutes' WHERE user_id = ? AND quiz_id = (SELECT id FROM class_quizzes WHERE public_id = ?)",
      s2.id, id,
    );
    const late = await call(`/api/classes/${cls.id}/quizzes/${id}/submit`, { method: 'POST', token: s2.token, body: { answers: [0, 0, 0] } });
    assert.equal(late.status, 409);
    assert.match(late.body.error, /Time is up/);
  });

  test('an unstarted quiz can be edited, and deleting removes it', async () => {
    const r = await call(`/api/classes/${cls.id}/quizzes`, { method: 'POST', token: faculty.token, body: { ...QUIZ, title: 'Editable', status: 'draft' } });
    const id = r.body.quiz.id;
    const put = await call(`/api/classes/${cls.id}/quizzes/${id}`, {
      method: 'PUT', token: faculty.token, body: { ...QUIZ, topic: 'graphs', title: 'Graphs quiz', questions: QUIZ.questions.slice(0, 1) },
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.quiz.topic, 'graphs');
    const full = await call(`/api/classes/${cls.id}/quizzes/${id}`, { token: faculty.token });
    assert.equal(full.body.questions.length, 1);

    assert.equal((await call(`/api/classes/${cls.id}/quizzes/${id}`, { method: 'DELETE', token: faculty.token })).status, 200);
    assert.equal((await call(`/api/classes/${cls.id}/quizzes/${id}`, { token: faculty.token })).status, 404);
  });
});
