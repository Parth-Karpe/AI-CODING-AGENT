/**
 * Academic-integrity gates for a live timed assignment, verified independently
 * of the proctoring UI (full screen / clipboard lockdown / watermark). Those
 * are a deterrent layer in the browser; THESE are the server-side checks that
 * actually decide what a student can get during an exam, and they must hold
 * no matter what the client does or skips.
 *
 * Covers a real hole found by manual testing: the worked-solution reveal had
 * no gate at all for a question too simple to generate a "prove you
 * understand it" comprehension question for (e.g. "print a + b") -- a student
 * could submit anything wrong during a live test and immediately pull the
 * full reference solution.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db, initDb } from '../src/db/index.js';

let base;
let server;
const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const PY_SUM = 'a, b = map(int, input().split())\nprint(a + b)\n';

const call = async (p, { method = 'GET', body, token } = {}) => {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const register = async (label, role) => {
  const email = `pi-${label}-${stamp}@example.com`;
  const r = await call('/api/auth/register', { method: 'POST', body: { email, password: 'test-password-123', displayName: label } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (role) await db.run('UPDATE users SET role = ? WHERE id = ?', role, r.body.user.id);
  return { token: r.body.token, id: r.body.user.id, email };
};

let teacher; let student; let question; let cls;

before(async () => {
  await initDb();
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;

  teacher = await register('teacher', 'instructor');
  student = await register('student');

  // Deliberately a TRIVIAL problem: this is exactly the shape that defeated
  // the comprehension-check gate, because no distinguishing wrong output
  // exists for a plain "a + b" reference solution.
  const authored = await call('/api/questions/author', {
    method: 'POST', token: teacher.token,
    body: {
      title: `Integrity Sum ${stamp}`,
      statement: 'Given two integers a and b, print their sum. Deliberately trivial.',
      inputFormat: 'Two integers a and b.', outputFormat: 'Print a + b.', constraints: ['-1000 <= a, b <= 1000'],
      topic: 'math', difficulty: 'easy', referenceLanguage: 'python', referenceCode: PY_SUM,
      tests: [{ input: '2 3\n', hidden: false }, { input: '0 0\n', hidden: true }],
    },
  });
  assert.equal(authored.status, 201, JSON.stringify(authored.body));
  question = authored.body.question;

  cls = (await call('/api/classes', { method: 'POST', token: teacher.token, body: { name: `Integrity Class ${stamp}` } })).body.class;
  await call(`/api/classes/${cls.id}/problems`, { method: 'POST', token: teacher.token, body: { questionId: question.id } });
  await call(`/api/classes/${cls.id}/problems/${question.id}`, { method: 'PATCH', token: teacher.token, body: { timedMinutes: 30 } });
  await call('/api/classes/join', { method: 'POST', token: student.token, body: { code: cls.joinCode } });
});
after(async () => {
  server.close();
  await db.close();
});

const submit = (code) => call('/api/code/submit', {
  method: 'POST', token: student.token, body: { questionId: question.id, language: 'python', code },
});
const reveal = (publicId) => call(`/api/submissions/${publicId}/review`, {
  method: 'POST', token: student.token, body: { revealSolution: true },
});

describe('worked-solution reveal during a live timed test', () => {
  test('is refused for a wrong submission, even on a question too simple for a comprehension check', async () => {
    await call(`/api/questions/${question.id}/start-timer`, { method: 'POST', token: student.token });

    const wrong = await submit('print(999)\n');
    assert.equal(wrong.status, 201, JSON.stringify(wrong.body));
    assert.equal(wrong.body.verdict, 'Wrong Answer');

    const blocked = await reveal(wrong.body.publicId);
    assert.equal(blocked.status, 403, JSON.stringify(blocked.body));
    assert.match(blocked.body.error, /hidden until/);

    // The offline tutor must not have cached a solution on the submission row either.
    const row = await db.get('SELECT feedback_json FROM submissions WHERE public_id = ?', wrong.body.publicId);
    const cached = JSON.parse(row.feedback_json);
    assert.notEqual(cached.conceptualIncludesSolution, true, 'nothing was quietly cached as revealed');
  });

  test('is allowed once the student has solved it correctly, same test still live', async () => {
    const right = await submit(PY_SUM);
    assert.equal(right.status, 201, JSON.stringify(right.body));
    assert.equal(right.body.verdict, 'Accepted');

    const allowed = await reveal(right.body.publicId);
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.includesSolution, true);
  });

  test('is allowed again, for the earlier wrong submission, once the window has expired', async () => {
    const wrong2 = await submit('print(-1)\n');
    assert.equal(wrong2.status, 201);

    await db.run(
      "UPDATE assignment_attempts SET started_at = NOW() - INTERVAL '40 minutes' WHERE user_id = ? AND question_id = (SELECT id FROM questions WHERE public_id = ?)",
      student.id, question.id,
    );

    const afterExpiry = await reveal(wrong2.body.publicId);
    assert.equal(afterExpiry.status, 200, JSON.stringify(afterExpiry.body));
  });

  test('a plain (non-timed) practice submission is never gated by this check', async () => {
    const other = await register('practice-student');
    const bank = await db.get("SELECT public_id FROM questions WHERE title = 'Pairs With Target Sum'");
    const sub = await call('/api/code/submit', { method: 'POST', token: other.token, body: { questionId: bank.public_id, language: 'python', code: 'print(0)\n' } });
    assert.equal(sub.status, 201);
    const review = await call(`/api/submissions/${sub.body.publicId}/review`, { method: 'POST', token: other.token, body: { revealSolution: true } });
    assert.equal(review.status, 200, JSON.stringify(review.body));
  });
});
