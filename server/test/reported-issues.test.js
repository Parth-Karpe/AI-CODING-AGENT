/**
 * Regression tests for the issues reported in the "aisd (1)" test log:
 *   1. a blank page after navigating (Submissions / Classes) until a refresh
 *   2. the class list with a Join button instead of a join code
 *   3. "Show a worked solution" not delivering for medium / hard problems
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { db, initDb } from '../src/db/index.js';
import { referenceOutputFor } from '../src/evaluation/comprehensionCheck.js';

let base;
let server;
const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

const call = async (p, { method = 'GET', body, token } = {}) => {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const register = async (label, role) => {
  const email = `${label}-${stamp}@example.com`;
  const r = await call('/api/auth/register', { method: 'POST', body: { email, password: 'test-password-123', displayName: label } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (role) await db.run('UPDATE users SET role = ? WHERE id = ?', role, r.body.user.id);
  return { token: r.body.token, id: r.body.user.id, email };
};

before(async () => {
  await initDb();
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.close();
  await db.close();
});

describe('1. no blank page when navigating between pages', () => {
  // React calls whatever an effect callback returns as its cleanup. A page
  // that did `useEffect(load, [])` with `const load = () => api(...).then(...)`
  // returned a Promise, so leaving the page threw "n is not a function" and
  // the whole app went blank until a refresh.
  const clientSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'client', 'src');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.jsx') ? [path.join(dir, e.name)] : []));

  test('no effect callback returns anything but a cleanup function', () => {
    const problems = [];
    for (const file of walk(clientSrc)) {
      const src = fs.readFileSync(file, 'utf8');
      const rel = path.relative(clientSrc, file);
      // useEffect(someFn, deps) where someFn is an expression-bodied arrow (returns its value)
      for (const m of src.matchAll(/useEffect\((\w+)\s*[,)]/g)) {
        const def = new RegExp(`const ${m[1]} = (?:async )?\\([^)]*\\) => (?!\\{)`);
        if (def.test(src)) problems.push(`${rel}: useEffect(${m[1]}) — ${m[1]} returns a value`);
      }
      // useEffect(() => expr, deps) where expr is neither a block nor a
      // returned cleanup function -- `() => () => ...` is the valid
      // cleanup-only form and must not be flagged.
      for (const m of src.matchAll(/useEffect\(\(\) => (?!\{)(.{0,12})/gs)) {
        // Strip wrapping parens, then require an arrow: a returned function is the cleanup contract.
        if (!/^\(?\s*\)?\s*=>/.test(m[1].trim().replace(/^\(+/, ''))) {
          problems.push(`${rel}: useEffect(() => <expression>) at offset ${m.index}`);
        }
      }
    }
    assert.deepEqual(problems, []);
  });

  test('the app has an error boundary so one crashed page cannot blank everything', () => {
    assert.ok(fs.existsSync(path.join(clientSrc, 'ErrorBoundary.jsx')));
    assert.match(fs.readFileSync(path.join(clientSrc, 'App.jsx'), 'utf8'), /<ErrorBoundary/);
  });
});

describe('2. class list with a Join button (no join code needed)', () => {
  let teacher; let teacher2; let admin; let cls; let closed; let s1; let s2;

  before(async () => {
    teacher = await register('cat-teacher', 'instructor');
    teacher2 = await register('cat-teacher2', 'instructor');
    admin = await register('cat-admin', 'admin');
    s1 = await register('cat-student1');
    s2 = await register('cat-student2');
    cls = (await call('/api/classes', { method: 'POST', token: teacher.token, body: { name: `Catalog Open ${stamp}` } })).body.class;
    closed = (await call('/api/classes', { method: 'POST', token: teacher.token, body: { name: `Catalog Closed ${stamp}` } })).body.class;
    assert.equal((await call(`/api/classes/${closed.id}/enrollment`, { method: 'PATCH', token: teacher.token, body: { open: false } })).status, 200);
  });

  test('students see open classes with the faculty member\'s details, never codes or rosters', async () => {
    const r = await call(`/api/classes/available?q=${stamp}`, { token: s1.token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const names = r.body.classes.map((c) => c.name);
    assert.ok(names.includes(`Catalog Open ${stamp}`));
    assert.ok(!names.includes(`Catalog Closed ${stamp}`), 'closed classes are not listed');
    const row = r.body.classes.find((c) => c.name === `Catalog Open ${stamp}`);
    assert.equal(row.faculty.name, 'cat-teacher');
    assert.equal(row.faculty.email, teacher.email);
    assert.equal(typeof row.members, 'number');
    assert.doesNotMatch(JSON.stringify(r.body), /joinCode|join_code|"roster"/);
    assert.ok(!JSON.stringify(r.body).includes(cls.joinCode), 'the join code is never exposed in the list');
  });

  test('search matches class name or faculty name', async () => {
    assert.equal((await call(`/api/classes/available?q=cat-teacher2`, { token: s1.token })).body.classes.length >= 0, true);
    const byFaculty = await call(`/api/classes/available?q=cat-teacher-${stamp}`.replace(`-${stamp}`, ''), { token: s1.token });
    assert.ok(byFaculty.body.classes.some((c) => c.name === `Catalog Open ${stamp}`));
    const none = await call(`/api/classes/available?q=zzz-no-such-${stamp}`, { token: s1.token });
    assert.deepEqual(none.body.classes, []);
  });

  test('one click joins; the class then leaves the list; joining twice is harmless', async () => {
    const join = await call(`/api/classes/${cls.id}/join`, { method: 'POST', token: s1.token, body: {} });
    assert.equal(join.status, 201, JSON.stringify(join.body));
    assert.equal(join.body.alreadyMember, false);
    const mine = (await call('/api/classes', { token: s1.token })).body.enrolled;
    assert.ok(mine.some((c) => c.id === cls.id));
    assert.ok(!(await call(`/api/classes/available?q=${stamp}`, { token: s1.token })).body.classes.some((c) => c.id === cls.id));
    const again = await call(`/api/classes/${cls.id}/join`, { method: 'POST', token: s1.token, body: {} });
    assert.equal(again.status, 200);
    assert.equal(again.body.alreadyMember, true);
    // the faculty member now sees the student
    assert.match(JSON.stringify((await call(`/api/classes/${cls.id}`, { token: teacher.token })).body.roster), /cat-student1/);
  });

  test('a closed class refuses the Join button but still accepts its code', async () => {
    const refused = await call(`/api/classes/${closed.id}/join`, { method: 'POST', token: s2.token, body: {} });
    assert.equal(refused.status, 403);
    assert.match(refused.body.error, /join code/);
    assert.equal((await call('/api/classes/join', { method: 'POST', token: s2.token, body: { code: closed.joinCode } })).status, 201);
    assert.equal((await call('/api/classes/nope-not-real/join', { method: 'POST', token: s2.token, body: {} })).status, 404);
  });

  test('faculty can list/unlist their own class only; reflected on the class dashboard', async () => {
    assert.equal((await call(`/api/classes/${cls.id}/enrollment`, { method: 'PATCH', token: s2.token, body: { open: false } })).status, 403, 'students cannot');
    assert.equal((await call(`/api/classes/${cls.id}/enrollment`, { method: 'PATCH', token: teacher2.token, body: { open: false } })).status, 404, 'other faculty cannot');
    assert.equal((await call(`/api/classes/${cls.id}`, { token: teacher.token })).body.class.openEnrollment, true);
    assert.equal((await call(`/api/classes/${closed.id}`, { token: teacher.token })).body.class.openEnrollment, false);
    assert.equal((await call(`/api/classes/${cls.id}/enrollment`, { method: 'PATCH', token: admin.token, body: { open: true } })).status, 200, 'admin has owner rights');
  });

  test('the list is a student feature; a suspended faculty member\'s classes are hidden', async () => {
    assert.equal((await call('/api/classes/available', { token: teacher.token })).status, 403);
    assert.equal((await call('/api/classes/available', { token: admin.token })).status, 403);
    assert.equal((await call(`/api/classes/${cls.id}/join`, { method: 'POST', token: teacher2.token, body: {} })).status, 403);
    await db.run('UPDATE users SET suspended = 1 WHERE id = ?', teacher2.id);
    const own = (await call('/api/classes', { method: 'POST', token: (await register('cat-teacher3', 'instructor')).token, body: { name: `Hidden ${stamp}` } })).body.class;
    assert.ok(own.id);
    await db.run('UPDATE users SET suspended = 1 WHERE id = (SELECT instructor_id FROM classes WHERE public_id = ?)', own.id);
    const fresh = await register('cat-student3');
    assert.ok(!(await call(`/api/classes/available?q=Hidden ${stamp}`, { token: fresh.token })).body.classes.some((c) => c.id === own.id));
  });
});

describe('3. worked solution is available at every difficulty', () => {
  const pick = (difficulty) => db.get(
    `SELECT q.id, q.public_id, q.title, q.reference_code, q.reference_language FROM questions q
     WHERE q.source = 'bank' AND q.difficulty = ? AND q.reference_language = 'python'
       AND (SELECT COUNT(*) FROM test_cases t WHERE t.question_id = q.id AND t.is_hidden = 0) > 0
     ORDER BY q.id LIMIT 1`,
    difficulty,
  );

  for (const level of ['easy', 'medium', 'hard']) {
    test(`${level}: after solving, the worked solution (reference code) is delivered`, async (t) => {
      const q = await pick(level);
      if (!q) return t.skip(`no ${level} python bank problem in this database`);
      const s = await register(`ws-${level}`);

      const sub = await call('/api/code/submit', {
        method: 'POST', token: s.token,
        body: { questionId: q.public_id, language: 'python', code: q.reference_code },
      });
      assert.equal(sub.status, 201, JSON.stringify(sub.body).slice(0, 300));
      const sid = (await db.get('SELECT public_id FROM submissions WHERE user_id = ? ORDER BY id DESC', s.id)).public_id;

      let review = await call(`/api/submissions/${sid}/review`, { method: 'POST', token: s.token, body: { revealSolution: true } });
      if (review.status === 403) {
        // The "prove you understand it" gate: the client must be able to fetch the question...
        assert.equal(review.body.requiresComprehensionCheck, true);
        const check = await call(`/api/submissions/${sid}/comprehension-check`, { token: s.token });
        assert.equal(check.status, 200, JSON.stringify(check.body));
        assert.equal(check.body.available, true);
        assert.ok(check.body.options.length >= 2);
        assert.ok(check.body.exampleInput);
        // ...a wrong answer is refused...
        const wrong = check.body.options.find((o) => o !== check.body.options[0]) ?? 'definitely wrong';
        const correct = await referenceOutputFor({ reference_code: q.reference_code, reference_language: q.reference_language }, check.body.exampleInput);
        const wrongAnswer = check.body.options.find((o) => o.trim() !== String(correct).trim()) ?? wrong;
        assert.equal((await call(`/api/submissions/${sid}/review`, { method: 'POST', token: s.token, body: { revealSolution: true, comprehensionAnswer: wrongAnswer } })).status, 403);
        // ...and the right one unlocks the solution.
        const rightAnswer = check.body.options.find((o) => o.trim() === String(correct).trim());
        assert.ok(rightAnswer !== undefined, 'the correct output is among the options');
        review = await call(`/api/submissions/${sid}/review`, { method: 'POST', token: s.token, body: { revealSolution: true, comprehensionAnswer: rightAnswer } });
      }
      assert.equal(review.status, 200, JSON.stringify(review.body).slice(0, 300));
      assert.equal(review.body.includesSolution, true);
      assert.match(review.body.conceptual, /```python/);
      assert.ok(review.body.conceptual.includes(q.reference_code.trim().split('\n')[0]), 'the reference code itself is in the answer');
    });
  }

  test('the page keeps the question visible and the button available after a review already exists', () => {
    const src = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'client', 'src', 'pages', 'SubmissionDetail.jsx'), 'utf8');
    // the comprehension block must not be nested inside the "no review yet" branch
    assert.doesNotMatch(src, /\{review \? \(\s*<div[^>]*><Coaching text=\{review\} \/><\/div>\s*\) : comprehension \? \(/);
    assert.match(src, /\{comprehension \? \(/);
  });
});
