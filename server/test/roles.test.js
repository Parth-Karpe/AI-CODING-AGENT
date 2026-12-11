/**
 * Role verification: faculty (instructor) can review student performance,
 * and admin acts as platform administrator. Students get neither.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db, initDb } from '../src/db/index.js';

let base;
let server;
const stamp = Date.now();
const PY_SUM = 'a, b = map(int, input().split())\nprint(a + b)\n';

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

// The role is read from the database on every request, so promoting the row
// is enough for the same token to act with the new role.
const register = async (label, role) => {
  const email = `${label}-${stamp}-${Math.random().toString(36).slice(2, 7)}@example.com`;
  const r = await call('/api/auth/register', { method: 'POST', body: { email, password: 'test-password-123', displayName: label } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (role) await db.run('UPDATE users SET role = ? WHERE id = ?', role, r.body.user.id);
  return { token: r.body.token, id: r.body.user.id, email };
};

let faculty;
let otherFaculty;
let admin;
let student;
let cls;

before(async () => {
  await initDb();
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;

  faculty = await register('role-faculty', 'instructor');
  otherFaculty = await register('role-faculty2', 'instructor');
  admin = await register('role-admin', 'admin');
  student = await register('role-student');

  cls = (await call('/api/classes', { method: 'POST', token: faculty.token, body: { name: `Roles Class ${stamp}` } })).body.class;
  const q = await db.get("SELECT public_id FROM questions WHERE title = 'Pairs With Target Sum'");
  await call(`/api/classes/${cls.id}/problems`, { method: 'POST', token: faculty.token, body: { questionId: q.public_id } });
  assert.equal((await call('/api/classes/join', { method: 'POST', token: student.token, body: { code: cls.joinCode } })).status, 201);
  const sub = await call('/api/code/submit', { method: 'POST', token: student.token, body: { questionId: q.public_id, language: 'python', code: PY_SUM } });
  assert.equal(sub.status, 201, JSON.stringify(sub.body));
});
after(async () => {
  server.close();
  await db.close();
});

describe('faculty can review student performance', () => {
  test('cohort dashboard lists the student', async () => {
    const r = await call(`/api/classes/${cls.id}`, { token: faculty.token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(JSON.stringify(r.body), /role-student/);
  });

  test('individual student progress and submission history are visible', async () => {
    const r = await call(`/api/classes/${cls.id}/students/${student.id}`, { token: faculty.token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.student.displayName, 'role-student');
    assert.ok(r.body.summary);
    assert.match(JSON.stringify(r.body), /submissions/i);
  });

  test('gradebook and topic matrix are available', async () => {
    const g = await call(`/api/classes/${cls.id}/gradebook.csv`, { token: faculty.token });
    assert.equal(g.status, 200);
    assert.match(g.text, /role-student/);
    assert.equal((await call(`/api/classes/${cls.id}/topic-matrix`, { token: faculty.token })).status, 200);
  });

  test('another faculty member cannot see this class or its students', async () => {
    assert.equal((await call(`/api/classes/${cls.id}`, { token: otherFaculty.token })).status, 404);
    assert.equal((await call(`/api/classes/${cls.id}/students/${student.id}`, { token: otherFaculty.token })).status, 404);
  });

  test('faculty cannot use the admin area', async () => {
    assert.equal((await call('/api/admin/overview', { token: faculty.token })).status, 403);
    assert.equal((await call('/api/admin/users', { token: faculty.token })).status, 403);
  });
});

describe('students are not given either role', () => {
  test('a student cannot open the cohort dashboard, student detail, or admin area', async () => {
    assert.equal((await call(`/api/classes/${cls.id}`, { token: student.token })).status, 403);
    assert.equal((await call(`/api/classes/${cls.id}/students/${student.id}`, { token: student.token })).status, 403);
    assert.equal((await call('/api/admin/overview', { token: student.token })).status, 403);
  });
});

describe('admin acts as platform administrator', () => {
  test('overview, user list, activity log', async () => {
    const o = await call('/api/admin/overview', { token: admin.token });
    assert.equal(o.status, 200, JSON.stringify(o.body));
    assert.ok(o.body.users.total >= 4);
    const u = await call(`/api/admin/users?q=role-student-${stamp}`, { token: admin.token });
    assert.equal(u.status, 200);
    assert.ok(u.body.users.some((x) => x.id === student.id));
    assert.equal((await call('/api/admin/activity', { token: admin.token })).status, 200);
  });

  test('admin can change roles, reset a password, and suspend / reactivate', async () => {
    const victim = await register('role-victim');
    const promoted = await call(`/api/admin/users/${victim.id}`, { method: 'PATCH', token: admin.token, body: { role: 'instructor' } });
    assert.equal(promoted.status, 200, JSON.stringify(promoted.body));
    assert.equal(promoted.body.user.role, 'instructor');

    const reset = await call(`/api/admin/users/${victim.id}/password`, { method: 'PATCH', token: admin.token, body: { newPassword: 'reset-password-789' } });
    assert.equal(reset.status, 200);
    assert.equal((await call('/api/auth/me', { token: victim.token })).status, 401, 'reset ends old sessions');
    const login = await call('/api/auth/login', { method: 'POST', body: { email: victim.email, password: 'reset-password-789' } });
    assert.equal(login.status, 200);

    assert.equal((await call(`/api/admin/users/${victim.id}`, { method: 'PATCH', token: admin.token, body: { suspended: true } })).status, 200);
    assert.equal((await call('/api/auth/me', { token: login.body.token })).status, 403, 'suspended user is locked out');
    assert.equal((await call(`/api/admin/users/${victim.id}`, { method: 'PATCH', token: admin.token, body: { suspended: false } })).status, 200);
  });

  test('admin can manage the sign-up approval setting, then restore it', async () => {
    const was = (await call('/api/admin/settings', { token: admin.token })).body.requireSignupApproval;
    assert.equal((await call('/api/admin/settings', { method: 'PATCH', token: admin.token, body: { requireSignupApproval: !was } })).status, 200);
    assert.equal((await call('/api/admin/settings', { method: 'PATCH', token: admin.token, body: { requireSignupApproval: was } })).status, 200);
  });
});
