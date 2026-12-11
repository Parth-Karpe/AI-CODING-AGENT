/**
 * Fixes for the items raised in the coding-platform meeting report:
 *   - Problems opens a problem without appearing to redirect into Practice
 *   - the Goals weekly count honours the goal's own difficulty
 *   - the efficiency graph does not plot memory the host never sampled
 *   - hints are withheld during a live timed assignment
 *   - the level-up thresholds are business rules, and are no longer 3/8/15
 *   - an identical resubmission is accepted without being counted again
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { db, initDb } from '../src/db/index.js';
import { config } from '../src/config.js';
import { studyPlanFor, weekStart } from '../src/engagement/index.js';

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
  const email = `mf-${label}-${stamp}@example.com`;
  const r = await call('/api/auth/register', { method: 'POST', body: { email, password: 'test-password-123', displayName: label } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (role) await db.run('UPDATE users SET role = ? WHERE id = ?', role, r.body.user.id);
  return { token: r.body.token, id: r.body.user.id, email };
};

const clientSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'client', 'src');
const read = (rel) => fs.readFileSync(path.join(clientSrc, rel), 'utf8');

/** An accepted submission for one question, dated now, with memory unsampled. */
const addSolved = (userId, q) => db.run(
  `INSERT INTO submissions (public_id, user_id, question_id, question_title, topic_slug, difficulty, language, code,
                            submitted_at, verdict, score, passed_count, failed_count, total_count, max_memory_kb)
   VALUES (?, ?, ?, ?, ?, ?, 'python', 'x', NOW(), 'Accepted', 100, 1, 0, 1, 0)`,
  `mf-${Math.random().toString(36).slice(2, 10)}`, userId, q.id, q.title, q.topic_slug, q.difficulty,
);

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

describe('Problems no longer appears to redirect into Practice', () => {
  test('the list links to /problems/:id, which is a mounted student route', () => {
    const problems = read('pages/Problems.jsx');
    assert.match(problems, /<Link to=\{`\/problems\/\$\{q\.id\}`\}/);
    assert.doesNotMatch(problems, /<Link to=\{`\/practice\/\$\{q\.id\}`\}/);
    const app = read('App.jsx');
    // The scope prop keeps the generator returning into Problems; the route
    // being mounted at all is what this guards.
    assert.match(app, /\['\/problems\/:questionId', <Practice[^\]]*\/>\]/);
    // Still reachable the old way, so Practice itself and existing links work.
    assert.match(app, /\['\/practice\/:questionId', <Practice[^\]]*\/>\]/);
  });
});

describe('Goals: the weekly count matches the goal it is counting', () => {
  test('a solve of the wrong difficulty does not tick off the goal', async (t) => {
    const u = await register('goals');
    const topic = 'arrays';
    const easy = await db.get("SELECT id, title, topic_slug, difficulty FROM questions WHERE topic_slug = ? AND difficulty = 'easy' LIMIT 1", topic);
    const hard = await db.get("SELECT id, title, topic_slug, difficulty FROM questions WHERE topic_slug = ? AND difficulty = 'hard' LIMIT 1", topic);
    if (!easy || !hard) return t.skip('no easy+hard pair in this topic');

    // Aim the plan at this topic, so its goal reads "solve 2 easy ... problems".
    await db.run("INSERT INTO skill_profiles (user_id, topic_slug, proficiency, attempts, solved, last_score, next_difficulty) VALUES (?, ?, 5, 3, 0, 5, 'easy')",
      u.id, topic);

    await addSolved(u.id, hard);
    let goal = (await studyPlanFor(u.id)).goals.find((g) => g.topicSlug === topic);
    assert.ok(goal, 'the weak topic is in the plan');
    assert.equal(goal.difficulty, 'easy');
    assert.equal(goal.done, 0, 'a hard solve must not count toward an easy goal');

    await addSolved(u.id, easy);
    goal = (await studyPlanFor(u.id)).goals.find((g) => g.topicSlug === topic);
    assert.equal(goal.done, 1, 'an easy solve does count');
    assert.equal(weekStart(new Date('2026-10-30T10:00:00Z')), '2026-10-26');
  });
});

describe('the efficiency graph does not invent memory figures', () => {
  test('unsampled memory is reported as unsampled, not as zero MB', async () => {
    const u = await register('mem');
    const q = await db.get("SELECT id, title, topic_slug, difficulty FROM questions WHERE source = 'bank' LIMIT 1");
    await addSolved(u.id, q); // max_memory_kb = 0, i.e. never sampled

    const r = await call('/api/performance', { token: u.token });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
    const point = r.body.efficiency.find((e) => e.memoryKb === 0);
    assert.ok(point, 'a submission with no memory sample is present');
    assert.equal(point.memorySampled, false, 'and is flagged as unsampled');

    // The chart drops the memory axis when nothing was sampled, so it agrees
    // with the submission page, which already says "not measured".
    const perf = read('pages/Performance.jsx');
    assert.match(perf, /const memoryMeasured = efficiency\.some\(\(e\) => e\.memorySampled\)/);
    assert.match(perf, /memoryMeasured \? 'memoryMb' : 'score'/);
    assert.match(perf, /could not sample peak memory/);
    assert.match(read('ui.jsx'), /if \(!kb \|\| !sampled\) return 'not measured'/);
  });
});

describe('hints are a practice aid, not a test aid', () => {
  let teacher;
  let student;
  let question;
  let cls;

  before(async () => {
    teacher = await register('hint-teacher', 'instructor');
    student = await register('hint-student');
    // A bank problem, because those are the ones that carry authored hints.
    question = await db.get("SELECT public_id FROM questions WHERE source = 'bank' AND hints_json IS NOT NULL LIMIT 1");
    cls = (await call('/api/classes', { method: 'POST', token: teacher.token, body: { name: `Hint Class ${stamp}` } })).body.class;
    await call('/api/classes/join', { method: 'POST', token: student.token, body: { code: cls.joinCode } });
  });

  test('available while untimed, refused once a timed window runs, back afterwards', async (t) => {
    const qid = question.public_id;
    const detail = () => call(`/api/questions/${qid}`, { token: student.token });
    const hint = () => call(`/api/questions/${qid}/hint`, { method: 'POST', token: student.token, body: {} });

    const first = await detail();
    if (first.body.question.hintCount === 0) return t.skip('no hints stored for this problem');
    assert.equal(first.body.hints.lockedForTest, false);
    assert.equal((await hint()).status, 200, 'hints work in ordinary practice');

    // Make it a timed assignment of this class and start the clock.
    const row = await db.get('SELECT id FROM questions WHERE public_id = ?', qid);
    const classRow = await db.get('SELECT id FROM classes WHERE public_id = ?', cls.id);
    await db.run('INSERT INTO class_problems (class_id, question_id) VALUES (?, ?) ON CONFLICT DO NOTHING', classRow.id, row.id);
    await db.run('UPDATE class_problems SET timed_minutes = 30 WHERE class_id = ? AND question_id = ?', classRow.id, row.id);
    assert.equal((await call(`/api/questions/${qid}/start-timer`, { method: 'POST', token: student.token })).status, 200);

    const blocked = await hint();
    assert.equal(blocked.status, 403, JSON.stringify(blocked.body));
    assert.equal(blocked.body.code, 'hints_locked_during_test');
    const during = await detail();
    assert.equal(during.body.hints.lockedForTest, true);
    assert.deepEqual(during.body.hints.texts, [], 'already-revealed hints are withheld too');

    // Once the window closes they are a learning aid again.
    await db.run("UPDATE assignment_attempts SET started_at = NOW() - INTERVAL '40 minutes' WHERE user_id = ? AND question_id = (SELECT id FROM questions WHERE public_id = ?)",
      student.id, qid);
    const after = await detail();
    assert.equal(after.body.hints.lockedForTest, false);
    assert.equal((await hint()).status, 200);
  });
});

describe('level-up thresholds are business rules', () => {
  test('configurable, and no longer reached after a handful of easy problems', () => {
    assert.ok(config.skill.intermediate.solved >= 20, `intermediate at ${config.skill.intermediate.solved} solved`);
    assert.ok(config.skill.advanced.solved > config.skill.intermediate.solved);
    assert.ok(config.skill.expert.solved > config.skill.advanced.solved);
    const skill = fs.readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'analytics', 'skill.js'),
      'utf8',
    );
    assert.match(skill, /config\.skill/);
    assert.doesNotMatch(skill, /attempts >= 3 &&/, 'the old 3/8/15 ladder is gone');
  });
});

describe('an identical resubmission is accepted but not counted again', () => {
  test('the repeat is recorded but excluded from the count and the distribution', async () => {
    const u = await register('dupe');
    const q = await db.get("SELECT public_id FROM questions WHERE title = 'Pairs With Target Sum'");
    const code = 'import sys\nprint(0)\n';
    const submit = (body) => call('/api/code/submit', {
      method: 'POST', token: u.token, body: { questionId: q.public_id, language: 'python', code, ...body },
    });

    const first = await submit();
    assert.equal(first.status, 201, JSON.stringify(first.body).slice(0, 200));
    assert.equal(first.body.countedAsNewSubmission, true);
    assert.equal(first.body.duplicateOf, null);

    const second = await submit();
    assert.equal(second.status, 201, JSON.stringify(second.body).slice(0, 200));
    assert.equal(second.body.countedAsNewSubmission, false);
    assert.equal(second.body.duplicateOf, first.body.publicId);

    // The row is kept -- the error-history and calibration features read the
    // submission stream, and a repeated wrong answer is real behaviour.
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM submissions WHERE user_id = ?', u.id)).n, 2);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM submissions WHERE user_id = ? AND is_repeat = 1', u.id)).n, 1);

    // ...but it does not count.
    const dash = await call('/api/dashboard', { token: u.token });
    assert.equal(dash.status, 200, JSON.stringify(dash.body).slice(0, 200));
    assert.equal(dash.body.summary.submissions, 1, 'the repeat is not in the submission total');

    const perf = await call('/api/performance', { token: u.token });
    const plotted = perf.body.scoreDistribution.reduce((a, b) => a + b.count, 0);
    assert.equal(plotted, 1, 'nor in the score distribution');

    // Changed code counts again.
    const changed = await submit({ code: `${code}# different\n` });
    assert.equal(changed.body.countedAsNewSubmission, true);
    const dash2 = await call('/api/dashboard', { token: u.token });
    assert.equal(dash2.body.summary.submissions, 2);
  });
});
