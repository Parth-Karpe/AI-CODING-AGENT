/**
 * Fixes for the items in the "AI CODING AGENT Testing Report":
 *   - a student belongs to at most one class at a time
 *   - a student can see which problems their faculty member assigned
 *   - an admin can create classes and author problems
 *   - the Learn cards distinguish path progress from overall progress
 *   - "Generate a question" from Problems stays in Problems
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
  const email = `trf-${label}-${stamp}@example.com`;
  const r = await call('/api/auth/register', { method: 'POST', body: { email, password: 'test-password-123', displayName: label } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (role) await db.run('UPDATE users SET role = ? WHERE id = ?', role, r.body.user.id);
  return { token: r.body.token, id: r.body.user.id, email };
};

const clientSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'client', 'src');
const read = (rel) => fs.readFileSync(path.join(clientSrc, rel), 'utf8');

let teacher;
let teacher2;

before(async () => {
  await initDb();
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  teacher = await register('teacher', 'instructor');
  teacher2 = await register('teacher2', 'instructor');
});
after(async () => {
  server.close();
  await db.close();
});

const makeClass = async (owner, name) =>
  (await call('/api/classes', { method: 'POST', token: owner.token, body: { name } })).body.class;

describe('a student belongs to at most one class at a time', () => {
  test('joining a second class by code is refused, naming the class they are already in', async () => {
    const a = await makeClass(teacher, `One A ${stamp}`);
    const b = await makeClass(teacher2, `One B ${stamp}`);
    const student = await register('one-class');

    const first = await call('/api/classes/join', { method: 'POST', token: student.token, body: { code: a.joinCode } });
    assert.equal(first.status, 201, JSON.stringify(first.body));

    const second = await call('/api/classes/join', { method: 'POST', token: student.token, body: { code: b.joinCode } });
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.match(second.body.error, /already in/i);
    assert.equal(second.body.currentClass.name, `One A ${stamp}`);

    // Still in exactly one class.
    const mine = (await call('/api/classes', { token: student.token })).body.enrolled;
    assert.equal(mine.length, 1);
    assert.equal(mine[0].name, `One A ${stamp}`);
  });

  test('the one-click Join button is refused the same way', async () => {
    const a = await makeClass(teacher, `One C ${stamp}`);
    const b = await makeClass(teacher2, `One D ${stamp}`);
    const student = await register('one-class-btn');
    assert.equal((await call(`/api/classes/${a.id}/join`, { method: 'POST', token: student.token, body: {} })).status, 201);
    const second = await call(`/api/classes/${b.id}/join`, { method: 'POST', token: student.token, body: {} });
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.match(second.body.error, /only one class at a time/i);
  });

  test('re-joining the class you are already in stays a harmless no-op', async () => {
    const a = await makeClass(teacher, `One E ${stamp}`);
    const student = await register('one-class-rejoin');
    assert.equal((await call('/api/classes/join', { method: 'POST', token: student.token, body: { code: a.joinCode } })).status, 201);
    const again = await call('/api/classes/join', { method: 'POST', token: student.token, body: { code: a.joinCode } });
    assert.equal(again.status, 201, JSON.stringify(again.body));
  });

  test('leaving frees them to join another class', async () => {
    const a = await makeClass(teacher, `One F ${stamp}`);
    const b = await makeClass(teacher2, `One G ${stamp}`);
    const student = await register('one-class-leave');
    await call('/api/classes/join', { method: 'POST', token: student.token, body: { code: a.joinCode } });
    assert.equal((await call(`/api/classes/${a.id}/membership`, { method: 'DELETE', token: student.token })).status, 200);
    const moved = await call('/api/classes/join', { method: 'POST', token: student.token, body: { code: b.joinCode } });
    assert.equal(moved.status, 201, JSON.stringify(moved.body));
  });
});

describe('a student can see what was assigned to them', () => {
  test('assigned problems are listed with class, due date and their own progress', async () => {
    const cls = await makeClass(teacher, `Assigned ${stamp}`);
    const authored = await call('/api/questions/author', {
      method: 'POST', token: teacher.token,
      body: {
        title: `Assigned Sum ${stamp}`,
        statement: 'Given two integers a and b, print their sum. Used to test assignment visibility.',
        inputFormat: 'Two integers a and b.', outputFormat: 'Print a + b.', constraints: ['-1000 <= a, b <= 1000'],
        topic: 'math', difficulty: 'easy', referenceLanguage: 'python', referenceCode: PY_SUM,
        tests: [{ input: '2 3\n', hidden: false }, { input: '0 0\n', hidden: true }],
      },
    });
    assert.equal(authored.status, 201, JSON.stringify(authored.body));
    await call(`/api/classes/${cls.id}/problems`, { method: 'POST', token: teacher.token, body: { questionId: authored.body.question.id } });

    const student = await register('assigned');
    await call('/api/classes/join', { method: 'POST', token: student.token, body: { code: cls.joinCode } });

    const r = await call('/api/classes/assignments', { token: student.token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const a = r.body.assignments.find((x) => x.title === `Assigned Sum ${stamp}`);
    assert.ok(a, 'the assigned problem is listed');
    assert.equal(a.className, `Assigned ${stamp}`);
    assert.equal(a.instructor, 'teacher');
    assert.equal(a.solved, false);

    // Solving it flips the status, so a finished assignment stops nagging.
    const sub = await call('/api/code/submit', {
      method: 'POST', token: student.token,
      body: { questionId: authored.body.question.id, language: 'python', code: PY_SUM },
    });
    assert.equal(sub.body.verdict, 'Accepted', JSON.stringify(sub.body).slice(0, 200));
    const after = await call('/api/classes/assignments', { token: student.token });
    assert.equal(after.body.assignments.find((x) => x.title === `Assigned Sum ${stamp}`).solved, true);
  });

  test('it only ever shows the student their own classes, and is a student endpoint', async () => {
    const outsider = await register('assigned-outsider');
    const r = await call('/api/classes/assignments', { token: outsider.token });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.assignments, [], 'a student in no class sees nothing');
    assert.equal((await call('/api/classes/assignments', { token: teacher.token })).status, 403);
    assert.equal((await call('/api/classes/assignments')).status, 401);
  });

  test('the student dashboard renders the assigned list', () => {
    const dash = read('pages/Dashboard.jsx');
    assert.match(dash, /\/classes\/assignments/);
    assert.match(dash, /Assigned to you/);
  });
});

describe('an admin can create classes and author problems', () => {
  test('creating a class works, and the admin sees it as one they teach', async () => {
    const admin = await register('admin-create', 'admin');
    const created = await call('/api/classes', { method: 'POST', token: admin.token, body: { name: `Admin Made ${stamp}` } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.ok(created.body.class.joinCode);

    // Previously `teaching` was hardcoded to instructors only, so an admin's
    // own class was invisible to them and had nothing to attach problems to.
    const list = await call('/api/classes', { token: admin.token });
    assert.ok(list.body.teaching.some((c) => c.name === `Admin Made ${stamp}`), JSON.stringify(list.body.teaching));
  });

  test('authoring a problem works, and it can be attached to their class', async () => {
    const admin = await register('admin-author', 'admin');
    const cls = (await call('/api/classes', { method: 'POST', token: admin.token, body: { name: `Admin Author ${stamp}` } })).body.class;
    const authored = await call('/api/questions/author', {
      method: 'POST', token: admin.token,
      body: {
        title: `Admin Authored ${stamp}`,
        statement: 'Given two integers a and b, print their sum. Authored by an administrator.',
        inputFormat: 'Two integers a and b.', outputFormat: 'Print a + b.', constraints: ['-1000 <= a, b <= 1000'],
        topic: 'math', difficulty: 'easy', referenceLanguage: 'python', referenceCode: PY_SUM,
        tests: [{ input: '2 3\n', hidden: false }, { input: '0 0\n', hidden: true }],
      },
    });
    assert.equal(authored.status, 201, JSON.stringify(authored.body));
    const attach = await call(`/api/classes/${cls.id}/problems`, { method: 'POST', token: admin.token, body: { questionId: authored.body.question.id } });
    assert.equal(attach.status, 201, JSON.stringify(attach.body));
  });

  test('the admin workspace mounts the authoring route and a class-creation form', () => {
    const app = read('App.jsx');
    const adminBlock = app.slice(app.indexOf('admin: {'));
    assert.match(adminBlock, /\['\/author', <AuthorProblem \/>\]/);
    assert.match(adminBlock, /to: '\/author'/);
    assert.match(read('pages/AdminClasses.jsx'), /Create a class/);
  });
});

describe('Learn progress is distinguishable from overall progress', () => {
  test('the summary reports overall solved alongside path solved', async () => {
    const student = await register('learn');
    const bank = await db.get("SELECT public_id FROM questions WHERE source = 'bank' LIMIT 1");
    await call('/api/code/submit', {
      method: 'POST', token: student.token,
      body: { questionId: bank.public_id, language: 'python', code: 'print(0)\n' },
    });
    const r = await call('/api/learn', { token: student.token });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
    assert.equal(typeof r.body.summary.overallSolved, 'number');
    // The card says which of the two it is counting, so a student practising
    // off-path problems does not read a legitimately-flat counter as broken.
    assert.match(read('pages/Learn.jsx'), /Path problems solved/);
    assert.match(read('pages/Learn.jsx'), /overallSolved/);
  });
});

describe('generating a question from Problems stays in Problems', () => {
  test('the links point at the Problems-scoped generator, which is mounted', () => {
    const problems = read('pages/Problems.jsx');
    assert.match(problems, /to="\/problems\/new"/);
    assert.doesNotMatch(problems, /to="\/practice">Generate/);
    const app = read('App.jsx');
    assert.match(app, /\['\/problems\/new', <Practice scope="problems" \/>\]/);
    assert.match(read('pages/Practice.jsx'), /scope === 'problems' \? '\/problems' : '\/practice'/);
  });
});
