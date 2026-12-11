/**
 * Role-based access control: a matrix of endpoints x roles, plus the faculty
 * experience (dashboard and students, scoped strictly to their own classes).
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db, initDb } from '../src/db/index.js';
import { PERMISSIONS, can } from '../src/auth/permissions.js';

let base;
let server;
const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

const call = async (p, { method = 'GET', body, token } = {}) => {
  const res = await fetch(`${base}${p}`, {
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
  const email = `${label}-${stamp}@example.com`;
  const r = await call('/api/auth/register', { method: 'POST', body: { email, password: 'test-password-123', displayName: label } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (role) await db.run('UPDATE users SET role = ? WHERE id = ?', role, r.body.user.id);
  return { token: r.body.token, id: r.body.user.id, email };
};

const addSub = async (userId, verdict, score, at = 'NOW()') => {
  const q = await db.get("SELECT id, title, topic_slug, difficulty FROM questions WHERE source = 'bank' ORDER BY id LIMIT 1");
  await db.run(
    `INSERT INTO submissions (public_id, user_id, question_id, question_title, topic_slug, difficulty, language, code,
                              submitted_at, verdict, score, passed_count, failed_count, total_count)
     VALUES (?, ?, ?, ?, ?, ?, 'python', 'x', ${at}, ?, ?, 1, 0, 1)`,
    `rb-${Math.random().toString(36).slice(2, 10)}`, userId, q.id, q.title, q.topic_slug, q.difficulty, verdict, score,
  );
};

let student; let teacher; let teacher2; let admin; let mine; let theirs; let s1; let s2; let s3; let stranger;

before(async () => {
  await initDb();
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;

  student = await register('rb-student');
  teacher = await register('rb-teacher', 'instructor');
  teacher2 = await register('rb-teacher2', 'instructor');
  admin = await register('rb-admin', 'admin');

  s1 = await register('rb-s1'); s2 = await register('rb-s2'); s3 = await register('rb-s3'); stranger = await register('rb-stranger');
  mine = (await call('/api/classes', { method: 'POST', token: teacher.token, body: { name: `Mine ${stamp}` } })).body.class;
  theirs = (await call('/api/classes', { method: 'POST', token: teacher2.token, body: { name: `Theirs ${stamp}` } })).body.class;
  for (const u of [s1, s2, s3]) await call('/api/classes/join', { method: 'POST', token: u.token, body: { code: mine.joinCode } });
  await call('/api/classes/join', { method: 'POST', token: stranger.token, body: { code: theirs.joinCode } });
  await addSub(s1.id, 'Accepted', 100);
  await addSub(s2.id, 'Wrong Answer', 10, "NOW() - INTERVAL '30 days'");
  for (let i = 0; i < 2; i += 1) await addSub(s2.id, 'Wrong Answer', 10, "NOW() - INTERVAL '30 days'");
  // s3 never submits
});
after(async () => {
  server.close();
  await db.close();
});

describe('permission table', () => {
  test('student tools are not part of the faculty or admin roles, and the admin outranks faculty', () => {
    for (const p of PERMISSIONS.student) {
      assert.equal(can('instructor', p), false, `faculty must not have ${p}`);
      assert.equal(can('admin', p), false, `admin must not have ${p}`);
    }
    for (const p of PERMISSIONS.instructor) assert.equal(can('admin', p), true, `admin has faculty permission ${p}`);
    for (const p of ['manage_users', 'view_all_progress', 'platform_settings']) {
      assert.equal(can('instructor', p), false);
      assert.equal(can('student', p), false);
    }
    assert.equal(can('nobody', 'practice'), false);
  });

  test('every user payload carries the caller\'s permission list', async () => {
    const me = async (u) => (await call('/api/auth/me', { token: u.token })).body.user;
    assert.deepEqual((await me(student)).permissions, PERMISSIONS.student);
    assert.deepEqual((await me(teacher)).permissions, PERMISSIONS.instructor);
    assert.deepEqual((await me(admin)).permissions, PERMISSIONS.admin);
  });
});

describe('endpoint x role matrix', () => {
  // [method, path, who is allowed]; everyone else must get 403 (or 404 where existence is hidden)
  const S = 'student'; const F = 'faculty'; const A = 'admin';
  const matrix = () => [
    // student experience
    ['GET', '/api/engagement/achievements', [S]],
    ['GET', '/api/engagement/study-plan', [S]],
    ['GET', '/api/engagement/my-classes', [S]],
    ['PATCH', '/api/engagement/settings', [S], { leaderboardOptIn: false }],
    ['GET', '/api/peer-review/available', [S]],
    ['GET', '/api/peer-review/received', [S]],
    // faculty experience
    ['GET', '/api/faculty/dashboard', [F, A]],
    ['GET', '/api/faculty/students', [F, A]],
    ['GET', '/api/questions/authored', [F, A]],
    ['GET', `/api/classes/${mine.id}`, [F, A]],
    // admin experience
    ['GET', '/api/admin/dashboard', [A]],
    ['GET', '/api/admin/students', [A]],
    ['GET', '/api/admin/classes', [A]],
    ['GET', '/api/admin/problems', [A]],
    ['GET', '/api/admin/users', [A]],
    ['GET', '/api/admin/health', [A]],
    ['GET', '/api/admin/backups', [A]],
    ['GET', '/api/admin/activity', [A]],
    ['GET', '/api/admin/settings', [A]],
  ];

  test('each endpoint is open to exactly the intended roles', async () => {
    const who = { [S]: student, [F]: teacher, [A]: admin };
    const failures = [];
    for (const [method, path, allowed, body] of matrix()) {
      for (const [role, user] of Object.entries(who)) {
        const r = await call(path, { method, body, token: user.token });
        const ok = r.status >= 200 && r.status < 300;
        if (allowed.includes(role) !== ok) failures.push(`${role} ${method} ${path} -> ${r.status} (expected ${allowed.includes(role) ? 'allowed' : 'denied'})`);
        if (!allowed.includes(role) && ![401, 403, 404].includes(r.status)) failures.push(`${role} ${method} ${path} -> ${r.status} is not a denial`);
      }
      const anon = await call(path, { method, body });
      if (anon.status !== 401) failures.push(`anonymous ${method} ${path} -> ${anon.status}`);
    }
    assert.deepEqual(failures, []);
  });

  test('denials say who the area is for', async () => {
    const r = await call('/api/engagement/achievements', { token: teacher.token });
    assert.equal(r.status, 403);
    assert.match(r.body.error, /students/);
    assert.match((await call('/api/admin/dashboard', { token: teacher.token })).body.error, /administrator|admin/i);
  });

  test('role cannot be self-assigned through the profile or registration', async () => {
    const reg = await call('/api/auth/register', { method: 'POST', body: { email: `sneaky-${stamp}@example.com`, password: 'test-password-123', displayName: 'S', role: 'admin' } });
    assert.equal(reg.status, 201);
    assert.equal(reg.body.user.role, 'student');
    const patch = await call('/api/profile', { method: 'PATCH', token: student.token, body: { role: 'admin', displayName: 'x' } });
    assert.ok([200, 400].includes(patch.status));
    assert.equal((await call('/api/auth/me', { token: student.token })).body.user.role, 'student');
  });
});

describe('faculty dashboard and students are scoped to the faculty member\'s own classes', () => {
  test('dashboard summarises my classes, flags who needs help, and ignores other faculty', async () => {
    const r = await call('/api/faculty/dashboard', { token: teacher.token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const d = r.body;
    assert.equal(d.totals.classes, 1);
    assert.equal(d.totals.students, 3);
    assert.equal(d.totals.activeThisWeek, 1);
    assert.equal(d.totals.needAttention, 2, 's2 (low + quiet) and s3 (never started)');
    assert.equal(d.classes[0].id, mine.id);
    assert.equal(d.classes[0].members, 3);
    const names = d.attention.map((a) => a.name);
    assert.ok(names.includes('rb-s2') && names.includes('rb-s3'));
    assert.ok(!names.includes('rb-s1'), 'a student doing well is not flagged');
    assert.ok(!JSON.stringify(d).includes('rb-stranger'), "another faculty member's student never appears");
    assert.ok(d.recent.every((x) => ['rb-s1', 'rb-s2'].includes(x.name)));

    const other = (await call('/api/faculty/dashboard', { token: teacher2.token })).body;
    assert.equal(other.totals.students, 1);
    assert.ok(JSON.stringify(other).includes('rb-stranger') && !JSON.stringify(other).includes('rb-s1'));
  });

  test('students list is limited to my students and supports filters and export', async () => {
    const all = await call('/api/faculty/students', { token: teacher.token });
    assert.equal(all.body.total, 3);
    assert.deepEqual(all.body.students.map((s) => s.name).sort(), ['rb-s1', 'rb-s2', 'rb-s3']);
    assert.equal((await call('/api/faculty/students?status=never', { token: teacher.token })).body.students[0].name, 'rb-s3');
    assert.equal((await call('/api/faculty/students?q=stranger', { token: teacher.token })).body.total, 0, 'search cannot reach outside my classes');
    const csv = await call('/api/faculty/students/export.csv', { token: teacher.token });
    assert.equal(csv.status, 200);
    assert.match(csv.text, /rb-s1/);
    assert.doesNotMatch(csv.text, /rb-stranger/);
  });

  test('a student\'s progress is visible only to the faculty member who teaches them', async () => {
    const ok = await call(`/api/faculty/students/${s1.id}/progress`, { token: teacher.token });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.user.email, s1.email);
    assert.equal(ok.body.classes.length, 1);
    assert.equal((await call(`/api/faculty/students/${stranger.id}/progress`, { token: teacher.token })).status, 404);
    assert.equal((await call(`/api/faculty/students/${s1.id}/progress`, { token: teacher2.token })).status, 404);
    assert.equal((await call(`/api/faculty/students/${s1.id}/progress`, { token: student.token })).status, 403);
  });
});
