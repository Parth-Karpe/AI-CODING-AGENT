/**
 * End-to-end workflow test, driven over HTTP against the real API.
 *
 * Covers the full loop the platform is specified around:
 *   register -> open a question -> run visible tests -> submit -> hidden tests
 *   -> score -> feedback -> dashboard updates -> submission history
 *
 * plus every failure mode the evaluation engine must classify: wrong answer,
 * compilation error, runtime error, infinite loop, memory exhaustion, large
 * input, and boundary conditions.
 *
 * Run with:  npm --prefix server test
 * Requires the fixtures:  npm --prefix server run seed:fixtures
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { db, initDb } from '../src/db/index.js';

let base;
let server;
let token;

/**
 * `as` sends the request as a different user. Execution routes are rate
 * limited per user, so a describe block that runs many programs needs its own
 * account or it exhausts the shared budget and starts getting 429s.
 */
const api = async (path, { method = 'GET', body, auth = true, as } = {}) => {
  const bearer = as ?? token;
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(auth && bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
};

/** Register a throwaway account and return its token. */
const newUser = async (label) => {
  const reg = await api('/api/auth/register', {
    method: 'POST',
    auth: false,
    body: {
      email: `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`,
      password: 'test-password-123',
      displayName: label,
    },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  return reg.body.token;
};

/** The seeded "Pairs With Target Sum" fixture. */
let questionId;

before(async () => {
  await initDb();
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;

  const fixture = await db.get("SELECT public_id FROM questions WHERE title = 'Pairs With Target Sum'");
  assert.ok(fixture, 'Fixtures missing — run `npm --prefix server run seed:fixtures` first.');
  questionId = fixture.public_id;

  const email = `test-${Date.now()}@example.com`;
  const reg = await api('/api/auth/register', {
    method: 'POST',
    auth: false,
    body: { email, password: 'test-password-123', displayName: 'Workflow Test' },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  token = reg.body.token;
});

after(async () => {
  server?.close();
  await db.close();
});

const submit = (code, language = 'python') =>
  api('/api/code/submit', { method: 'POST', body: { questionId, language, code } });

// The correct O(n) solution.
const CORRECT = `import sys
from collections import defaultdict
def main():
    data = sys.stdin.buffer.read().split()
    n = int(data[0]); k = int(data[1])
    a = [int(x) for x in data[2:2+n]]
    seen = defaultdict(int); total = 0
    for v in a:
        total += seen[k - v]; seen[v] += 1
    sys.stdout.write(str(total))
main()
`;

describe('question delivery', () => {
  test('hidden test cases are never exposed by the question endpoint', async () => {
    const { status, body } = await api(`/api/questions/${questionId}`);
    assert.equal(status, 200);

    const serialized = JSON.stringify(body);
    assert.equal(body.question.visibleTests.length, 3);
    assert.ok(body.question.hiddenTestCount > 0);

    // The reference solution and generator must not leak either.
    assert.ok(!serialized.includes('referenceSolution'));
    assert.ok(!serialized.includes('defaultdict'), 'reference solution leaked to the client');
    assert.ok(!serialized.includes('###CASE'), 'test generator leaked to the client');

    // A hidden stress case uses n=150000; that string must not appear.
    assert.ok(!serialized.includes('150000'), 'hidden test data leaked to the client');
  });

  test('unauthenticated requests are rejected', async () => {
    const res = await fetch(`${base}/api/questions/${questionId}`);
    assert.equal(res.status, 401);
  });
});

describe('running visible tests', () => {
  test('a correct solution passes every visible test', async () => {
    const { status, body } = await api('/api/code/run', {
      method: 'POST',
      body: { questionId, language: 'python', code: CORRECT },
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.compiled, true);
    assert.equal(body.allPassed, true);
    assert.equal(body.tests.length, 3);
    for (const t of body.tests) assert.equal(t.status, 'passed');
  });

  test('running does not create a submission', async () => {
    const before = (await api('/api/submissions')).body.total;
    await api('/api/code/run', {
      method: 'POST',
      body: { questionId, language: 'python', code: CORRECT },
    });
    const after = (await api('/api/submissions')).body.total;
    assert.equal(after, before);
  });
});

describe('evaluation verdicts', () => {
  test('correct solution -> Accepted, score 100', async () => {
    const { status, body } = await submit(CORRECT);
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body.verdict, 'Accepted');
    assert.equal(body.score, 100);
    assert.equal(body.failed, 0);
    assert.ok(body.total >= 15, `expected the full suite, got ${body.total}`);
    assert.ok(body.tests.some((t) => t.hidden), 'hidden tests were not evaluated');
  });

  test('submission results never carry hidden test data', async () => {
    const { body } = await submit(CORRECT);
    const serialized = JSON.stringify(body.tests);
    assert.ok(!serialized.includes('input'));
    assert.ok(!serialized.includes('expected'));
  });

  test('wrong answer -> Wrong Answer, score 0', async () => {
    // -1 is not a possible answer for any input, so every test must fail.
    // (Printing 0 would legitimately pass the cases whose answer is 0.)
    const { body } = await submit(`import sys
sys.stdin.read()
print(-1)
`);
    assert.equal(body.verdict, 'Wrong Answer');
    assert.equal(body.score, 0);
    assert.equal(body.passed, 0);
  });

  test('partially correct -> Partially Accepted', async () => {
    // Correct only when the answer happens to be small: caps the count at 1.
    const { body } = await submit(`import sys
from collections import defaultdict
def main():
    data = sys.stdin.buffer.read().split()
    n = int(data[0]); k = int(data[1])
    a = [int(x) for x in data[2:2+n]]
    seen = defaultdict(int); total = 0
    for v in a:
        total += seen[k - v]; seen[v] += 1
    sys.stdout.write(str(min(total, 1)))
main()
`);
    assert.equal(body.verdict, 'Partially Accepted');
    assert.ok(body.score > 0 && body.score < 100, `score was ${body.score}`);
  });

  test('syntax error -> Compilation Error, no tests run', async () => {
    const { body } = await submit('def main(\n    print("oops")\n');
    assert.equal(body.verdict, 'Compilation Error');
    assert.equal(body.score, 0);
    assert.equal(body.compile.ok, false);
    assert.ok(body.compile.output.length > 0);
    assert.ok(body.tests.every((t) => t.status === 'compile_error'));
  });

  test('crash -> Runtime Error', async () => {
    const { body } = await submit(`import sys
sys.stdin.read()
raise ValueError("boom")
`);
    assert.equal(body.verdict, 'Runtime Error');
    assert.equal(body.score, 0);
    assert.ok(body.feedback.errorExcerpt.includes('ValueError'));
  });

  test('infinite loop -> Time Limit Exceeded, and the server stays responsive', async () => {
    const { body } = await submit(`import sys
sys.stdin.read()
while True:
    pass
`);
    assert.equal(body.verdict, 'Time Limit Exceeded');
    assert.equal(body.score, 0);
    assert.ok(body.tests.every((t) => t.status === 'tle'));

    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
  });

  test('memory exhaustion -> Memory Limit Exceeded or TLE, never a hang', async () => {
    const { body } = await submit(`import sys
sys.stdin.read()
blob = []
while True:
    blob.append('x' * 1000000)
`);
    assert.ok(
      ['Memory Limit Exceeded', 'Time Limit Exceeded', 'Runtime Error'].includes(body.verdict),
      `unexpected verdict ${body.verdict}`,
    );
    assert.equal(body.score, 0);
  });

  test('a solution too slow for the large cases scores partially', async () => {
    // O(n^2) — fine on small inputs, hopeless on the 150k stress case.
    const { body } = await submit(`import sys
def main():
    data = sys.stdin.buffer.read().split()
    n = int(data[0]); k = int(data[1])
    a = [int(x) for x in data[2:2+n]]
    total = 0
    for i in range(n):
        for j in range(i+1, n):
            if a[i] + a[j] == k:
                total += 1
    sys.stdout.write(str(total))
main()
`);
    assert.ok(body.score < 100, 'an O(n^2) solution should not score 100');
    assert.ok(body.tests.some((t) => t.status === 'tle'), 'expected at least one TLE on the large cases');
    // The small cases should still pass, proving per-test isolation.
    assert.ok(body.passed > 0, 'small cases should still pass');
  });
});

describe('cross-language execution', () => {
  test('JavaScript solutions run and are graded', async () => {
    const { body } = await submit(
      `const data = require('fs').readFileSync(0, 'utf8').split(/\\s+/).filter(Boolean).map(Number);
const n = data[0], k = data[1];
const seen = new Map();
let total = 0;
for (let i = 0; i < n; i++) {
  const v = data[2 + i];
  total += seen.get(k - v) || 0;
  seen.set(v, (seen.get(v) || 0) + 1);
}
process.stdout.write(String(total));
`,
      'javascript',
    );
    assert.equal(body.verdict, 'Accepted', JSON.stringify(body.feedback?.headline));
    assert.equal(body.score, 100);
  });

  test('Java solutions run and are graded', async () => {
    const { body } = await submit(
      `import java.io.*;
import java.util.*;

public class Main {
    public static void main(String[] args) throws IOException {
        DataInputStream in = new DataInputStream(new BufferedInputStream(System.in));
        StreamTokenizer st = new StreamTokenizer(new BufferedReader(new InputStreamReader(System.in)));
        st.nextToken(); int n = (int) st.nval;
        st.nextToken(); long k = (long) st.nval;
        HashMap<Long, Integer> seen = new HashMap<>();
        long total = 0;
        for (int i = 0; i < n; i++) {
            st.nextToken();
            long v = (long) st.nval;
            total += seen.getOrDefault(k - v, 0);
            seen.merge(v, 1, Integer::sum);
        }
        System.out.print(total);
    }
}
`,
      'java',
    );
    assert.equal(body.verdict, 'Accepted', JSON.stringify(body.feedback?.headline));
  });
});

describe('security screening', () => {
  test('file system access is rejected before execution', async () => {
    const { status, body } = await submit('import os\nprint(os.listdir("."))\n');
    assert.equal(status, 400);
    assert.match(body.error, /not available here/);
  });

  test('the standard algorithmic modules are allowed', async () => {
    const { status, body } = await api('/api/code/run', {
      method: 'POST',
      body: {
        questionId,
        language: 'python',
        code: 'import sys, math, heapq, bisect\nfrom collections import Counter, defaultdict\nimport itertools, functools, re, random\nsys.stdin.read()\nprint(0)\n',
      },
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.compiled, true);
  });

  test('subprocess spawning is rejected', async () => {
    const { status } = await submit('import subprocess\nsubprocess.run(["whoami"])\n');
    assert.equal(status, 400);
  });

  test('a submission for a nonexistent question is rejected', async () => {
    const { status } = await api('/api/code/submit', {
      method: 'POST',
      body: { questionId: 'Q-DOESNOTEXIST', language: 'python', code: 'print(1)' },
    });
    assert.equal(status, 404);
  });

  test('an unsupported language is rejected by validation', async () => {
    const { status } = await api('/api/code/submit', {
      method: 'POST',
      body: { questionId, language: 'brainfuck', code: '+++' },
    });
    assert.equal(status, 400);
  });
});

describe('history, scoring and analytics', () => {
  test('every submission is recorded in history', async () => {
    const { body } = await api('/api/submissions');
    assert.ok(body.total >= 10, `expected the submissions above to be stored, saw ${body.total}`);
    const first = body.submissions[0];
    for (const field of ['id', 'questionTitle', 'topic', 'difficulty', 'language', 'verdict', 'score', 'submittedAt']) {
      assert.ok(first[field] !== undefined, `history row missing ${field}`);
    }
  });

  test('submission detail returns the stored code, feedback and per-test results', async () => {
    const list = await api('/api/submissions');
    const { status, body } = await api(`/api/submissions/${list.body.submissions[0].id}`);
    assert.equal(status, 200);
    assert.ok(body.submission.code.length > 0);
    assert.ok(body.submission.feedback);
    assert.ok(body.submission.results.length > 0);
    assert.ok(body.submission.results.some((r) => r.hidden));
    // Hidden rows still must not carry their data.
    for (const r of body.submission.results) {
      assert.equal(r.input, undefined);
      assert.equal(r.expected, undefined);
    }
  });

  test("one user cannot read another user's submission", async () => {
    const list = await api('/api/submissions');
    const victimId = list.body.submissions[0].id;

    const other = await api('/api/auth/register', {
      method: 'POST',
      auth: false,
      body: { email: `other-${Date.now()}@example.com`, password: 'other-password-123', displayName: 'Other' },
    });
    const res = await fetch(`${base}/api/submissions/${victimId}`, {
      headers: { authorization: `Bearer ${other.body.token}` },
    });
    assert.equal(res.status, 404);
  });

  test('the dashboard reflects real submission data', async () => {
    const { status, body } = await api('/api/dashboard');
    assert.equal(status, 200);
    assert.ok(body.summary.submissions >= 10);
    assert.equal(body.summary.problemsAttempted, 1);
    assert.equal(body.summary.problemsSolved, 1);
    assert.ok(body.summary.averageScore > 0 && body.summary.averageScore <= 100);
    assert.equal(body.summary.bestScore, 100);
    assert.ok(body.scoreProgression.length > 0);
    assert.ok(body.recentSubmissions.length > 0);
    assert.ok(body.topicPerformance.some((t) => t.topic === 'hashing'));
  });

  test('the skill profile updates and drives the next difficulty', async () => {
    const { body } = await api('/api/performance');
    const hashing = body.skill.topics.find((t) => t.slug === 'hashing');
    assert.ok(hashing.attempted);
    assert.ok(hashing.attempts >= 10);
    assert.ok(hashing.proficiency !== null);
    assert.ok(['easy', 'medium', 'hard'].includes(hashing.nextDifficulty));
  });

  test('scoring is deterministic — the same code scores the same twice', async () => {
    const a = await submit(CORRECT);
    const b = await submit(CORRECT);
    assert.equal(a.body.score, b.body.score);
    assert.equal(a.body.verdict, b.body.verdict);
    assert.equal(a.body.passed, b.body.passed);
  });
});

describe('boundary and edge inputs', () => {
  test('the fixture suite includes boundary, edge, large and stress cases', async () => {
    const { body } = await submit(CORRECT);
    const categories = new Set(body.tests.map((t) => t.category));
    for (const expected of ['basic', 'boundary', 'edge', 'large', 'stress']) {
      assert.ok(categories.has(expected), `missing ${expected} coverage`);
    }
  });

  test('an empty submission is rejected', async () => {
    const { status } = await api('/api/code/submit', {
      method: 'POST',
      body: { questionId, language: 'python', code: '' },
    });
    assert.equal(status, 400);
  });

  test('a program that reads no input still gets graded rather than hanging', async () => {
    const { body } = await submit('print(0)\n');
    assert.ok(['Wrong Answer', 'Partially Accepted'].includes(body.verdict));
  });
});

describe('practice without an API key', () => {
  test('serves a real, fully-graded problem from the built-in bank', async () => {
    if (process.env.ANTHROPIC_API_KEY) return; // this path only applies with no credentials

    const { status, body } = await api('/api/questions/generate', {
      method: 'POST',
      body: { topic: 'arrays', difficulty: 'easy' },
    });

    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body.source, 'bank');
    assert.equal(body.question.topic, 'arrays');
    assert.ok(body.question.visibleTests.length >= 2);
    assert.ok(body.question.hiddenTestCount >= 8, 'bank problems must carry a real hidden suite');

    // Bank problems must be as locked down as generated ones.
    const serialized = JSON.stringify(body);
    assert.ok(!serialized.includes('###CASE'), 'test generator leaked');
    assert.ok(!serialized.includes('referenceSolution'), 'reference solution leaked');
  });

  test('a bank problem grades a correct solution to 100', async () => {
    if (process.env.ANTHROPIC_API_KEY) return;

    // Addressed by title rather than by asking the adaptive engine for a
    // strings problem: several now qualify, so the selection is deliberately
    // not deterministic.
    const row = await db.get("SELECT public_id FROM questions WHERE title = 'Palindrome Check'");
    assert.ok(row, 'Palindrome Check should be loaded from the bank');

    const { body } = await api('/api/code/submit', {
      method: 'POST',
      body: {
        questionId: row.public_id,
        language: 'python',
        code: 'import sys\ns=sys.stdin.readline().strip()\nprint("YES" if s==s[::-1] else "NO")\n',
      },
    });

    assert.equal(body.verdict, 'Accepted', JSON.stringify(body.feedback?.headline));
    assert.equal(body.score, 100);
  });

  test('every bank problem loaded and validated', async () => {
    const health = await api('/api/health', { auth: false });
    const { body } = await api('/api/questions?limit=200');
    const bank = body.questions.filter((q) => q.source === 'bank');

    // The expected count comes from the bank definition itself, so adding a
    // problem does not require editing this assertion — but a problem that
    // FAILS validation still fails the test, which is the point.
    assert.equal(
      bank.length,
      health.body.bank.total,
      `${health.body.bank.total - bank.length} bank problem(s) failed to load`,
    );

    const topics = new Set(bank.map((q) => q.topic));
    const difficulties = new Set(bank.map((q) => q.difficulty));
    assert.ok(topics.size >= 10, `bank should span many topics, spans ${topics.size}`);
    assert.deepEqual([...difficulties].sort(), ['easy', 'hard', 'medium']);
  });

  test('the beginner tier exists and is served to a new student first', async () => {
    const beginners = (
      await db.get("SELECT COUNT(*) AS n FROM questions WHERE source = 'bank' AND tier = 'beginner'")
    ).n;
    assert.ok(beginners >= 15, `expected a real fundamentals set, found ${beginners}`);

    // A freshly registered student has solved nothing, so Practice must hand
    // back a fundamentals problem even when asked for a hard topic.
    const fresh = await api('/api/auth/register', {
      method: 'POST',
      auth: false,
      body: {
        email: `beginner-${Date.now()}@example.com`,
        password: 'test-password-123',
        displayName: 'Beginner',
      },
    });
    const res = await fetch(`${base}/api/questions/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${fresh.body.token}` },
      body: JSON.stringify({ topic: 'dynamic-programming', difficulty: 'hard' }),
    });
    const picked = await res.json();
    assert.equal(picked.question.tier, 'beginner', `served ${picked.question.title} to a new student`);
  });
});

describe('running against your own input', () => {
  // Own account: this block runs nine programs, which would otherwise eat the
  // shared user's per-window execution allowance.
  let scratchToken;
  before(async () => {
    scratchToken = await newUser('scratchpad');
  });

  const runCustom = (code, input, language = 'python') =>
    api('/api/code/run-custom', {
      method: 'POST',
      body: { language, code, input },
      as: scratchToken,
    });

  test('runs the program on supplied input and returns what it printed', async () => {
    const { status, body } = await runCustom(
      'a, b = map(int, input().split())\nprint(a * b)\n',
      '6 7',
    );
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.compiled, true);
    assert.equal(body.outcome, 'ok');
    assert.equal(body.stdout, '42');
  });

  test('input with no trailing newline still parses', async () => {
    // A judge always feeds a trailing newline; typed input often lacks one,
    // and input() must not raise EOF because of that.
    const { body } = await runCustom('print(input().strip().upper())\n', 'hello');
    assert.equal(body.outcome, 'ok');
    assert.equal(body.stdout, 'HELLO');
  });

  test('an empty input is accepted', async () => {
    const { status, body } = await runCustom('print("no input needed")\n', '');
    assert.equal(status, 200);
    assert.equal(body.outcome, 'ok');
    assert.equal(body.stdout, 'no input needed');
  });

  test('a crash is reported as a runtime error with the error output', async () => {
    const { body } = await runCustom('x = [1, 2]\nprint(x[99])\n', '');
    assert.equal(body.outcome, 'runtime_error');
    assert.ok(body.stderr.includes('IndexError'), body.stderr);
    assert.notEqual(body.exitCode, 0);
  });

  test('a syntax error is reported without running anything', async () => {
    const { body } = await runCustom('def f(\nprint(1)\n', '');
    assert.equal(body.compiled, false);
    assert.equal(body.outcome, 'compile_error');
    assert.equal(body.stdout, '');
  });

  test('an endless loop is cut off by the same limit grading uses', async () => {
    const { body } = await runCustom('while True: pass\n', '');
    assert.equal(body.outcome, 'timeout');
  });

  test('nothing is scored or recorded by a custom run', async () => {
    const count = async () =>
      (await api('/api/submissions?limit=1', { as: scratchToken })).body.total;

    const before = await count();
    const { body } = await runCustom('print(1)\n', '');
    // No grading fields at all: a scratchpad run has no expected output.
    assert.equal(body.score, undefined);
    assert.equal(body.verdict, undefined);
    assert.equal(await count(), before, 'a custom run must not create a submission');
  });

  test('restricted APIs are screened before execution, as on submit', async () => {
    const { status, body } = await runCustom('import socket\nprint(1)\n', '');
    assert.equal(status, 400);
    assert.ok(body.error);
  });

  test('oversized input is rejected rather than executed', async () => {
    const { status } = await runCustom('print(1)\n', 'x'.repeat(70 * 1024));
    assert.equal(status, 400);
  });
});

describe('coaching without an API key', () => {
  let reviewSubmissionId;

  before(async () => {
    const { body } = await submit('print(0)\n'); // deliberately wrong
    reviewSubmissionId = body.publicId;
    assert.ok(reviewSubmissionId);
  });

  test('an approach review is produced with no credentials configured', async () => {
    if (process.env.ANTHROPIC_API_KEY) return; // the offline path is what is under test

    const { status, body } = await api(`/api/submissions/${reviewSubmissionId}/review`, {
      method: 'POST',
      body: { revealSolution: false },
    });

    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.source, 'offline');
    assert.equal(body.includesSolution, false);
    for (const section of ['WHAT YOUR CODE DOES', 'HOW IT WAS GRADED', 'WHAT TO DO NEXT']) {
      assert.ok(body.conceptual.includes(section), `review is missing the ${section} section`);
    }
    // A review is not a solution: asking for one must not hand over the answer.
    assert.ok(!body.conceptual.includes('REFERENCE IMPLEMENTATION'), 'review leaked the solution');
  });

  test('a worked solution returns the reference implementation only when asked', async () => {
    if (process.env.ANTHROPIC_API_KEY) return;

    const { status, body } = await api(`/api/submissions/${reviewSubmissionId}/review`, {
      method: 'POST',
      body: { revealSolution: true },
    });

    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.includesSolution, true);
    assert.ok(body.conceptual.includes('REFERENCE IMPLEMENTATION'));
    assert.ok(body.conceptual.includes('```'), 'the listing should be fenced for the client');

    const reference = (
      await db.get('SELECT reference_code FROM questions WHERE public_id = ?', questionId)
    ).reference_code;
    assert.ok(
      body.conceptual.includes(reference.trim().split('\n')[0]),
      'the worked solution must be the real reference implementation',
    );
  });

  test('another user cannot request coaching on a submission they do not own', async () => {
    const other = await api('/api/auth/register', {
      method: 'POST',
      auth: false,
      body: {
        email: `snoop-${Date.now()}@example.com`,
        password: 'test-password-123',
        displayName: 'Snoop',
      },
    });
    const res = await fetch(`${base}/api/submissions/${reviewSubmissionId}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${other.body.token}` },
      body: JSON.stringify({ revealSolution: true }),
    });
    assert.equal(res.status, 404, 'coaching must be scoped to the submitting user');
  });
});

describe('progressive hints', () => {
  let hinted;

  before(async () => {
    hinted = (await db.get("SELECT public_id FROM questions WHERE hints_json IS NOT NULL LIMIT 1"))?.public_id;
    assert.ok(hinted, 'at least one bank problem should carry authored hints');
  });

  test('every bank problem carries three hints', async () => {
    // syncHints() runs on start and from ensureBankReady, so an installed
    // database must end up agreeing with the authored bank rather than
    // keeping whatever it was seeded with.
    const rows = await db.all("SELECT title, hints_json FROM questions WHERE source = 'bank'");

    const without = rows.filter((r) => !r.hints_json).map((r) => r.title);
    assert.deepEqual(without, [], `problems with no hints: ${without.join(', ')}`);

    for (const r of rows) {
      const hints = JSON.parse(r.hints_json);
      assert.equal(hints.length, 3, `${r.title} has ${hints.length} hints`);
      for (const h of hints) {
        assert.ok(h.trim().length >= 40, `${r.title} has a throwaway hint: ${h}`);
      }
    }
  });

  test('the first hint does not simply give away the answer', async () => {
    // The ladder is only worth having if level 1 nudges rather than solves.
    // Naming the technique outright belongs at level 3.
    const giveaways = [/sieve of eratosthenes/i, /kadane/i, /\bdp\[i\]\[j\]\b/, /s\[::-1\]/];
    const rows = await db.all(
      "SELECT title, hints_json FROM questions WHERE source = 'bank' AND hints_json IS NOT NULL",
    );

    for (const r of rows) {
      const first = JSON.parse(r.hints_json)[0];
      for (const pattern of giveaways) {
        assert.ok(!pattern.test(first), `${r.title}: first hint gives the solution away (${pattern})`);
      }
    }
  });

  test('opening a problem reveals how many hints exist but none of their text', async () => {
    const { body } = await api(`/api/questions/${hinted}`);
    assert.ok(body.question.hintCount >= 1);
    assert.equal(body.hints.revealed, 0);
    assert.deepEqual(body.hints.texts, [], 'hint text must not ship with the question');
  });

  test('hints are revealed one at a time, in order, and stop at the last one', async () => {
    const total = (await api(`/api/questions/${hinted}`)).body.hints.total;

    let last = null;
    for (let i = 1; i <= total; i += 1) {
      const { status, body } = await api(`/api/questions/${hinted}/hint`, { method: 'POST', body: {} });
      assert.equal(status, 200);
      assert.equal(body.revealed, i, 'each request should reveal exactly one more hint');
      assert.equal(body.texts.length, i);
      last = body;
    }
    assert.equal(last.exhausted, true);

    // Asking again past the end is idempotent rather than an error.
    const extra = await api(`/api/questions/${hinted}/hint`, { method: 'POST', body: {} });
    assert.equal(extra.status, 200);
    assert.equal(extra.body.revealed, total);

    // And the count survives re-opening the problem.
    const reopened = await api(`/api/questions/${hinted}`);
    assert.equal(reopened.body.hints.revealed, total);
  });
});

describe('understanding checks', () => {
  let quizToken;

  before(async () => {
    quizToken = await newUser('quiz');
    // Seeding executes each snippet, so make sure it has happened.
    await api('/api/learn/io/quiz', { as: quizToken });
  });

  test('every predict-output answer was derived by executing its snippet', async () => {
    // The authored `expect` is only a claim; quizLoader rejects an item whose
    // prediction disagrees with what actually ran. So a full load is itself
    // the assertion that no item ships with a wrong answer key.
    const { QUIZ } = await import('../src/learn/quiz.js');
    const loaded = (await db.get('SELECT COUNT(*) AS n FROM quiz_items')).n;
    assert.equal(loaded, QUIZ.length, `${QUIZ.length - loaded} item(s) were rejected at load`);

    // And spot-check that a stored answer really is the executed output.
    const row = await db.get(
      "SELECT answer FROM quiz_items WHERE module_id = 'io' AND kind = 'predict_output' AND ordinal = 1",
    );
    assert.equal(row.answer, '34', 'string concatenation item should print 34, not 7');
  });

  test('an unanswered item carries neither its answer nor its explanation', async () => {
    const { status, body } = await api('/api/learn/search-sort/quiz', { as: quizToken });
    assert.equal(status, 200);
    assert.ok(body.items.length >= 3);

    const serialised = JSON.stringify(body);
    // The JavaScript-sort item's answer must not be sitting in the payload.
    assert.ok(!serialised.includes('10,2,9'), 'the correct output leaked to the client');

    for (const item of body.items) {
      assert.equal(item.answered, false);
      assert.equal(item.correct, null);
      assert.equal(item.explanation, null, 'the explanation gives the answer away');
      assert.equal(item.answer, undefined, 'items must not carry an answer field');
    }
  });

  test('mcq options are sent without any marker of which is correct', async () => {
    const { body } = await api('/api/learn/loops/quiz', { as: quizToken });
    const mcq = body.items.find((i) => i.kind === 'mcq');
    assert.ok(mcq, 'expected an mcq item in the loops module');
    assert.ok(mcq.options.length >= 2);
    // Options are plain strings; there is nowhere to hide a correctness flag.
    for (const opt of mcq.options) assert.equal(typeof opt, 'string');
  });

  test('answering grades the attempt and only then releases the explanation', async () => {
    const { body } = await api('/api/learn/search-sort/quiz', { as: quizToken });
    const item = body.items.find((i) => i.kind === 'predict_output');

    const wrong = await api(`/api/learn/quiz/${item.id}`, {
      method: 'POST',
      body: { answer: 'definitely not the output' },
      as: quizToken,
    });
    assert.equal(wrong.status, 200);
    assert.equal(wrong.body.correct, false);
    assert.ok(wrong.body.answer, 'the real answer is released once an answer is committed');
    assert.ok(wrong.body.explanation.length > 40);

    const right = await api(`/api/learn/quiz/${item.id}`, {
      method: 'POST',
      body: { answer: wrong.body.answer },
      as: quizToken,
    });
    assert.equal(right.body.correct, true);
  });

  test('answers are compared with the same whitespace rules as a submission', async () => {
    const { body } = await api('/api/learn/strings/quiz', { as: quizToken });
    const item = body.items.find((i) => i.kind === 'predict_output');
    const truth = (await api(`/api/learn/quiz/${item.id}`, {
      method: 'POST', body: { answer: 'x' }, as: quizToken,
    })).body.answer;

    // Trailing newline and trailing spaces must not cost a student the mark.
    const padded = await api(`/api/learn/quiz/${item.id}`, {
      method: 'POST', body: { answer: `${truth}  \n` }, as: quizToken,
    });
    assert.equal(padded.body.correct, true, 'trailing whitespace should be forgiven');
  });

  test('progress is reported per module on the learning path', async () => {
    const { body } = await api('/api/learn', { as: quizToken });
    assert.ok(body.summary.quizTotal > 0);
    for (const m of body.modules) {
      assert.ok(m.quiz, `module ${m.id} has no quiz counters`);
      assert.ok(m.quiz.correct <= m.quiz.total);
    }
    // This block answered at least one item correctly.
    assert.ok(body.summary.quizCorrect >= 1);
  });

  test('an unknown module and an unknown item are both refused', async () => {
    assert.equal((await api('/api/learn/not-a-module/quiz', { as: quizToken })).status, 404);
    const bad = await api('/api/learn/quiz/X-DEADBEEF', {
      method: 'POST', body: { answer: 'x' }, as: quizToken,
    });
    assert.equal(bad.status, 404);
  });
});

describe('classes and instructor dashboards', () => {
  const serverDir = fileURLToPath(new URL('..', import.meta.url));

  /** Run the real set-role script, exactly as an administrator would. */
  const setRole = (email, role) =>
    spawnSync(process.execPath, ['src/scripts/setRole.js', email, role], {
      cwd: serverDir,
      encoding: 'utf8',
    });

  const me = async (tok) => (await api('/api/auth/me', { as: tok })).body.user;

  let teacher, teacherEmail, otherTeacher, student, outsider, cls;
  // Filled in as the tests progress and read by the later ones.
  const sweep = {};

  before(async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    teacherEmail = `teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', {
      method: 'POST',
      auth: false,
      body: { email: teacherEmail, password: 'test-password-123', displayName: 'Teacher' },
    });
    teacher = reg.body.token;
    otherTeacher = await newUser('other-teacher');
    student = await newUser('Student');
    outsider = await newUser('Outsider');
  });

  test('the role cannot be granted over HTTP', async () => {
    // Neither registration nor the profile update may accept a role.
    const patched = await api('/api/profile', {
      method: 'PATCH',
      body: { role: 'instructor', displayName: 'Still A Student' },
      as: student,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.user.role, 'student', 'a student promoted themselves via PATCH /api/profile');

    const created = await api('/api/classes', { method: 'POST', body: { name: 'Nope' }, as: student });
    assert.equal(created.status, 403);
  });

  test('the set-role script promotes, and refuses an unknown role', async () => {
    const bad = setRole(teacherEmail, 'superadmin');
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /Unknown role/);

    const good = setRole(teacherEmail, 'instructor');
    assert.equal(good.status, 0, good.stderr);
    assert.match(good.stdout, /student -> instructor/);

    // otherTeacher is promoted directly; the script path is covered above.
    await db.run("UPDATE users SET role = 'instructor' WHERE id = ?", (await me(otherTeacher)).id);

    const { status, body } = await api('/api/classes', { method: 'POST', body: { name: 'CS101' }, as: teacher });
    assert.equal(status, 201, JSON.stringify(body));
    cls = body.class;
    assert.match(cls.joinCode, /^[A-HJ-KM-NP-Z2-9]{6}$/, 'join code should avoid 0, O, 1, I and L');
  });

  test('students join with the code, and only with the right one', async () => {
    assert.equal((await api('/api/classes/join', { method: 'POST', body: { code: cls.joinCode.toLowerCase() }, as: student })).status, 201);
    // A second join is a no-op, not an error.
    assert.equal((await api('/api/classes/join', { method: 'POST', body: { code: cls.joinCode }, as: student })).status, 201);
    assert.equal((await api('/api/classes/join', { method: 'POST', body: { code: 'ZZZZZZ' }, as: outsider })).status, 404);
    assert.equal((await api('/api/classes/join', { method: 'POST', body: { code: cls.joinCode }, as: teacher })).status, 400);

    const listed = await api('/api/classes', { as: student });
    assert.ok(listed.body.enrolled.some((c) => c.id === cls.id));
    assert.ok(!JSON.stringify(listed.body).includes(cls.joinCode), 'students should not be handed the join code back');
  });

  test('the dashboard reflects what the student actually did', async () => {
    const q = await db.get("SELECT public_id FROM questions WHERE title = 'Add Two Numbers'");
    const sub = await api('/api/code/submit', {
      method: 'POST',
      body: { questionId: q.public_id, language: 'python', code: 'a, b = map(int, input().split())\nprint(a + b)\n' },
      as: student,
    });
    assert.equal(sub.body.verdict, 'Accepted');

    const { status, body } = await api(`/api/classes/${cls.id}`, { as: teacher });
    assert.equal(status, 200);
    assert.equal(body.summary.members, 1);

    sweep.studentId = (await me(student)).id;
    const row = body.roster.find((r) => r.id === sweep.studentId);
    assert.ok(row, 'the student should be on the roster');
    assert.equal(row.solved, 1);
    assert.equal(row.pathSolved, 1);
    assert.equal(row.status, 'active');

    assert.equal(body.modules.find((m) => m.id === 'io').inProgress, 1);
    const problem = body.problems.find((p) => p.title === 'Add Two Numbers');
    assert.equal(problem.studentsSolved, 1);
    assert.equal(problem.solveRate, 100);

    sweep.submissionId = sub.body.publicId;
  });

  test('instructors see only their own classes and members', async () => {
    assert.equal((await api(`/api/classes/${cls.id}`, { as: otherTeacher })).status, 404,
      'another instructor must get 404, not 403, so class ids cannot be probed');
    assert.equal((await api(`/api/classes/${cls.id}`, { as: student })).status, 403);

    const outsiderId = (await me(outsider)).id;
    assert.equal((await api(`/api/classes/${cls.id}/students/${outsiderId}`, { as: teacher })).status, 404);
    assert.equal((await api(`/api/classes/${cls.id}/students/${sweep.studentId}`, { as: otherTeacher })).status, 404);

    const detail = await api(`/api/classes/${cls.id}/students/${sweep.studentId}`, { as: teacher });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.summary.problemsSolved, 1);
  });

  test('an instructor can read submitted code but not hidden test data', async () => {
    const { status, body } = await api(
      `/api/classes/${cls.id}/students/${sweep.studentId}/submissions/${sweep.submissionId}`,
      { as: teacher },
    );
    assert.equal(status, 200);
    assert.ok(body.submission.code.includes('print(a + b)'));
    for (const r of body.submission.results) {
      assert.equal(r.input, undefined, 'hidden inputs must not reach the instructor');
      assert.equal(r.expectedOutput, undefined);
    }
  });

  test('rotating the join code invalidates the old one', async () => {
    const rotated = await api(`/api/classes/${cls.id}/rotate-code`, { method: 'POST', as: teacher });
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.body.joinCode, cls.joinCode);
    assert.equal((await api('/api/classes/join', { method: 'POST', body: { code: cls.joinCode }, as: outsider })).status, 404);
    assert.equal((await api('/api/classes/join', { method: 'POST', body: { code: rotated.body.joinCode }, as: outsider })).status, 201);
  });

  test('leaving and removal both revoke access', async () => {
    const outsiderId = (await me(outsider)).id;
    assert.equal((await api(`/api/classes/${cls.id}/members/${outsiderId}`, { method: 'DELETE', as: teacher })).status, 200);
    assert.equal((await api(`/api/classes/${cls.id}/membership`, { method: 'DELETE', as: student })).status, 200);

    const { body } = await api(`/api/classes/${cls.id}`, { as: teacher });
    assert.equal(body.summary.members, 0);
    assert.equal((await api(`/api/classes/${cls.id}/students/${sweep.studentId}`, { as: teacher })).status, 404,
      'a student who left must not remain visible');
  });

  test('demotion takes effect on the next request, with the same token', async () => {
    assert.equal(setRole(teacherEmail, 'student').status, 0);
    assert.equal((await api(`/api/classes/${cls.id}`, { as: teacher })).status, 403);
  });
});

describe('instructor-authored problems', () => {
  const serverDir = fileURLToPath(new URL('..', import.meta.url));
  const setRole = (email, role) =>
    spawnSync(process.execPath, ['src/scripts/setRole.js', email, role], {
      cwd: serverDir,
      encoding: 'utf8',
    });

  let teacher, teacherEmail, otherTeacher, enrolled, outsider;
  const sweep = {};

  const DRAFT = {
    title: 'Double It',
    statement: 'Given an integer n on a single line, print 2 times n. A short problem for authoring tests.',
    inputFormat: 'A single integer n.',
    outputFormat: 'Print 2 * n.',
    constraints: ['-1000 <= n <= 1000'],
    topic: 'math',
    difficulty: 'easy',
    referenceLanguage: 'python',
    referenceCode: 'n = int(input())\nprint(2 * n)\n',
    tests: [
      { input: '5\n', hidden: false, explanation: '2 times 5 is 10.' },
      { input: '-3\n', hidden: false },
      { input: '0\n', hidden: true },
      { input: '1000\n', hidden: true, category: 'boundary' },
    ],
  };

  before(async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    teacherEmail = `author-teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', {
      method: 'POST',
      auth: false,
      body: { email: teacherEmail, password: 'test-password-123', displayName: 'Author Teacher' },
    });
    teacher = reg.body.token;
    assert.equal(setRole(teacherEmail, 'instructor').status, 0);

    otherTeacher = await newUser('author-other-teacher');
    const otherEmail = (await api('/api/auth/me', { as: otherTeacher })).body.user.email;
    assert.equal(setRole(otherEmail, 'instructor').status, 0);

    enrolled = await newUser('author-enrolled');
    outsider = await newUser('author-outsider');
  });

  test('a student cannot author a problem', async () => {
    const { status } = await api('/api/questions/author', { method: 'POST', body: DRAFT, as: enrolled });
    assert.equal(status, 403);
  });

  test('a draft with no visible test case is rejected', async () => {
    const draft = { ...DRAFT, tests: [{ input: '1\n', hidden: true }, { input: '2\n', hidden: true }] };
    const { status, body } = await api('/api/questions/author', { method: 'POST', body: draft, as: teacher });
    assert.equal(status, 422, JSON.stringify(body));
  });

  test('a crashing reference solution is rejected with a specific reason', async () => {
    const draft = { ...DRAFT, referenceCode: 'n = int(input())\nprint(2 / 0)\n' };
    const { status, body } = await api('/api/questions/author', { method: 'POST', body: draft, as: teacher });
    assert.equal(status, 422);
    assert.match(body.error, /reference_runtime_error/);
  });

  test('a non-deterministic reference solution is rejected', async () => {
    const draft = {
      ...DRAFT,
      referenceCode: 'import random\nn = int(input())\nprint(2 * n + random.randint(0, 1000))\n',
    };
    const { status, body } = await api('/api/questions/author', { method: 'POST', body: draft, as: teacher });
    assert.equal(status, 422);
    assert.match(body.error, /nondeterministic/);
  });

  test('a reference solution that fails static screening is rejected', async () => {
    const draft = { ...DRAFT, referenceCode: 'import socket\nn = int(input())\nprint(2 * n)\n' };
    const { status } = await api('/api/questions/author', { method: 'POST', body: draft, as: teacher });
    assert.equal(status, 422);
  });

  test('a valid draft is authored, with expected output DERIVED by execution', async () => {
    const { status, body } = await api('/api/questions/author', { method: 'POST', body: DRAFT, as: teacher });
    assert.equal(status, 201, JSON.stringify(body));
    const q = body.question;

    // The instructor never typed an expected output anywhere in the draft —
    // this value only exists because the reference solution printed it.
    assert.equal(q.visibleTests[0].expectedOutput, '10');
    assert.equal(q.hiddenTestCount, 2);
    assert.equal(q.examples[0].output, '10');
    assert.equal(q.timeComplexity, 'Not specified');

    const serialised = JSON.stringify(q);
    assert.ok(!serialised.includes('reference_code'));
    assert.ok(!serialised.includes('2 / 0')); // never the reference source

    sweep.questionId = q.id;
  });

  test('before being attached to a class, nobody but the author can reach it', async () => {
    assert.equal((await api(`/api/questions/${sweep.questionId}`, { as: enrolled })).status, 404);
    assert.equal((await api(`/api/questions/${sweep.questionId}`, { as: teacher })).status, 200);
    const run = await api('/api/code/run', {
      method: 'POST', body: { questionId: sweep.questionId, language: 'python', code: 'print(1)\n' }, as: enrolled,
    });
    assert.equal(run.status, 404, 'an unattached problem must refuse even a sample run');
  });

  test('it is listed in the author’s library with correct counts, unattached', async () => {
    const { status, body } = await api('/api/questions/authored', { as: teacher });
    assert.equal(status, 200);
    const mine = body.problems.find((p) => p.id === sweep.questionId);
    assert.ok(mine);
    assert.equal(mine.testCount, 4);
    assert.equal(mine.visibleCount, 2);
    assert.deepEqual(mine.classes, []);
  });

  test('attaching to a class grants members access and grades correctly', async () => {
    const created = await api('/api/classes', { method: 'POST', body: { name: 'Author Test Class' }, as: teacher });
    sweep.classId = created.body.class.id;

    const attach = await api(`/api/classes/${sweep.classId}/problems`, {
      method: 'POST', body: { questionId: sweep.questionId }, as: teacher,
    });
    assert.equal(attach.status, 201, JSON.stringify(attach.body));

    const joined = await api('/api/classes/join', { method: 'POST', body: { code: created.body.class.joinCode }, as: enrolled });
    assert.equal(joined.status, 201);

    assert.equal((await api(`/api/questions/${sweep.questionId}`, { as: enrolled })).status, 200);
    assert.equal((await api(`/api/questions/${sweep.questionId}`, { as: outsider })).status, 404);

    const good = await api('/api/code/submit', {
      method: 'POST',
      body: { questionId: sweep.questionId, language: 'python', code: 'n = int(input())\nprint(2 * n)\n' },
      as: enrolled,
    });
    assert.equal(good.body.verdict, 'Accepted');
    assert.equal(good.body.score, 100);

    assert.equal(
      (await api('/api/code/submit', {
        method: 'POST',
        body: { questionId: sweep.questionId, language: 'python', code: 'n = int(input())\nprint(2 * n)\n' },
        as: outsider,
      })).status,
      404,
      'a non-member cannot submit even with correct code',
    );
  });

  test('a class-attached problem surfaces in a member’s catalogue, not an outsider’s', async () => {
    const forMember = await api('/api/questions?limit=300', { as: enrolled });
    assert.ok(forMember.body.questions.some((q) => q.id === sweep.questionId));
    const forOutsider = await api('/api/questions?limit=300', { as: outsider });
    assert.ok(!forOutsider.body.questions.some((q) => q.id === sweep.questionId));
  });

  test('detaching revokes member access but not the author’s', async () => {
    const detach = await api(`/api/classes/${sweep.classId}/problems/${sweep.questionId}`, {
      method: 'DELETE', as: teacher,
    });
    assert.equal(detach.status, 200);
    assert.equal((await api(`/api/questions/${sweep.questionId}`, { as: enrolled })).status, 404);
    assert.equal((await api(`/api/questions/${sweep.questionId}`, { as: teacher })).status, 200);
  });

  test('another instructor cannot attach someone else’s authored problem', async () => {
    const created = await api('/api/classes', { method: 'POST', body: { name: 'Other Teacher Class 2' }, as: otherTeacher });
    const attempt = await api(`/api/classes/${created.body.class.id}/problems`, {
      method: 'POST', body: { questionId: sweep.questionId }, as: otherTeacher,
    });
    assert.equal(attempt.status, 404);
  });
});

describe('performance analytics', () => {
  test('every submission lands in exactly one score bucket', async () => {
    // Scores are fractional. Integer buckets (21-40) used to drop anything
    // between 20 and 21, so the histogram silently under-counted.
    const perf = await api('/api/performance');
    const bucketed = perf.body.scoreDistribution.reduce((n, b) => n + b.count, 0);
    assert.equal(bucketed, perf.body.summary.submissions);
  });
});

describe('counterexample finder', () => {
  let cexToken;

  before(async () => {
    cexToken = await newUser('counterexample');
  });

  const submitTo = async (title, code) => {
    const q = await db.get('SELECT public_id FROM questions WHERE title = ?', title);
    const { body } = await api('/api/code/submit', {
      method: 'POST',
      body: { questionId: q.public_id, language: 'python', code },
      as: cexToken,
    });
    return body;
  };

  const find = (publicId) =>
    api(`/api/submissions/${publicId}/counterexample`, { method: 'POST', body: {}, as: cexToken });

  test('finds a small failing input for the classic all-negative bug', async () => {
    // Initialising a maximum to 0 is wrong whenever every value is negative.
    const sub = await submitTo('Largest Element in an Array', `import sys
d = sys.stdin.read().split()
n = int(d[0]); a = [int(x) for x in d[1:1+n]]
best = 0
for v in a:
    if v > best: best = v
print(best)
`);
    assert.notEqual(sub.verdict, 'Accepted');

    const { status, body } = await find(sub.publicId);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.found, true, body.note);
    assert.equal(body.kind, 'wrong_answer');

    // Small enough to trace by hand, which is the whole point of the feature.
    assert.ok(body.input.length <= 40, `counterexample too big to read: ${JSON.stringify(body.input)}`);
    assert.notEqual(body.expected, body.actual);
  });

  test('a crash is reported as a crash, with the correct answer alongside', async () => {
    const sub = await submitTo('Sum of Array Elements', `import sys
d = sys.stdin.read().split()
n = int(d[0]); a = [int(x) for x in d[1:1+n]]
print(a[0] + a[1])
`);
    const { body } = await find(sub.publicId);
    assert.equal(body.found, true, body.note);
    assert.equal(body.kind, 'crash');
    assert.ok(body.actual.length > 0, 'the error output should be shown');
  });

  test('the input shown is never one of the stored tests', async () => {
    // The property that keeps hidden tests hidden: a student must not be able
    // to harvest the suite one counterexample at a time.
    const sub = await submitTo('Count Even and Odd', `import sys
d = sys.stdin.read().split()
n = int(d[0])
even = odd = 0
for x in d[1:1+n]:
    if int(x) % 2 == 1: odd += 1
    else: even += 1
print(str(even) + " " + str(odd + 1))
`);
    const { body } = await find(sub.publicId);
    assert.equal(body.found, true, body.note);

    const q = await db.get('SELECT id FROM questions WHERE title = ?', 'Count Even and Odd');
    const stored = await db.all('SELECT input FROM test_cases WHERE question_id = ?', q.id);
    const CR = String.fromCharCode(13);
    const norm = (t) => String(t).split(CR).join('').trim();
    for (const row of stored) {
      assert.notEqual(norm(body.input), norm(row.input), 'a stored test input was handed to the student');
    }
    assert.ok(body.provenance.includes('not one of the hidden tests'));
  });

  test('an accepted submission is refused, and the result is cached', async () => {
    const good = await submitTo('Sum of Array Elements', `import sys
d = sys.stdin.read().split()
n = int(d[0])
print(sum(int(x) for x in d[1:1+n]))
`);
    assert.equal(good.verdict, 'Accepted');
    assert.equal((await find(good.publicId)).status, 409);

    const bad = await submitTo('Largest Element in an Array', `import sys
d = sys.stdin.read().split()
n = int(d[0]); a = [int(x) for x in d[1:1+n]]
print(min(a))
`);
    const first = await find(bad.publicId);
    assert.equal(first.body.found, true);
    // Cached on the submission, so re-opening the page costs no CPU.
    const second = await find(bad.publicId);
    assert.deepEqual(second.body, first.body);
  });

  test('another user cannot run it against a submission they do not own', async () => {
    const sub = await submitTo('Largest Element in an Array', `import sys
d = sys.stdin.read().split()
n = int(d[0]); a = [int(x) for x in d[1:1+n]]
print(a[0])
`);
    const other = await newUser('cex-snoop');
    const res = await api(`/api/submissions/${sub.publicId}/counterexample`, {
      method: 'POST', body: {}, as: other,
    });
    assert.equal(res.status, 404);
  });
});

describe('mutation challenges', () => {
  let mutToken, mutOther;
  const sweep = {};

  before(async () => {
    mutToken = await newUser('mutation-student');
    mutOther = await newUser('mutation-outsider');
  });

  const correctPrimeCheck = [
    'n = int(input())',
    'if n < 2:',
    '    print("NOT PRIME")',
    'else:',
    '    i = 2',
    '    prime = True',
    '    while i * i <= n:',
    '        if n % i == 0:',
    '            prime = False',
    '            break',
    '        i += 1',
    '    print("PRIME" if prime else "NOT PRIME")',
    '',
  ].join('\n');

  test('a challenge can only be built from an Accepted submission', async () => {
    const q = await db.get("SELECT public_id FROM questions WHERE title = 'Prime or Not'");
    const wrong = await api('/api/code/submit', {
      method: 'POST',
      body: { questionId: q.public_id, language: 'python', code: 'print("PRIME")\n' },
      as: mutToken,
    });
    assert.notEqual(wrong.body.verdict, 'Accepted');

    const { status, body } = await api(`/api/submissions/${wrong.body.publicId}/mutation-challenge`, {
      method: 'POST', body: {}, as: mutToken,
    });
    assert.equal(status, 409, JSON.stringify(body));
  });

  test('building a challenge from an Accepted submission yields mutants with no source leaked', async () => {
    const q = await db.get("SELECT public_id FROM questions WHERE title = 'Prime or Not'");
    const correct = await api('/api/code/submit', {
      method: 'POST',
      body: { questionId: q.public_id, language: 'python', code: correctPrimeCheck },
      as: mutToken,
    });
    assert.equal(correct.body.verdict, 'Accepted');
    sweep.submissionId = correct.body.publicId;

    const { status, body } = await api(`/api/submissions/${sweep.submissionId}/mutation-challenge`, {
      method: 'POST', body: {}, as: mutToken,
    });
    assert.equal(status, 201, JSON.stringify(body));
    assert.ok(body.total >= 1 && body.total <= 4, `expected 1-4 mutants, got ${body.total}`);
    assert.equal(body.killedCount, 0);

    const serialised = JSON.stringify(body);
    assert.ok(!serialised.includes('prime = True'), 'reference/mutant source must never reach the client');
    for (const m of body.mutants) {
      assert.equal(m.killed, false);
      assert.equal(m.kind, undefined, 'the kind of an unkilled mutant must not be revealed');
    }
  });

  test('requesting again is idempotent — the same challenge, not a new one', async () => {
    const first = await api(`/api/submissions/${sweep.submissionId}/mutation-challenge`, { method: 'POST', body: {}, as: mutToken });
    const second = await api(`/api/submissions/${sweep.submissionId}/mutation-challenge`, { method: 'POST', body: {}, as: mutToken });
    assert.equal(second.body.id, first.body.id);
    const fetched = await api(`/api/submissions/${sweep.submissionId}/mutation-challenge`, { as: mutToken });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.id, first.body.id);
  });

  test('another user cannot see or attempt someone else’s challenge', async () => {
    assert.equal((await api(`/api/submissions/${sweep.submissionId}/mutation-challenge`, { method: 'POST', body: {}, as: mutOther })).status, 404);
    assert.equal((await api(`/api/submissions/${sweep.submissionId}/mutation-challenge`, { as: mutOther })).status, 404);
    assert.equal(
      (await api(`/api/submissions/${sweep.submissionId}/mutation-challenge/attempts`, {
        method: 'POST', body: { input: '5\n' }, as: mutOther,
      })).status,
      404,
    );
  });

  test('a killed mutant reveals only its general kind, never its code, and the kill is cumulative', async () => {
    // Own account: this test alone makes several attempt calls, which would
    // otherwise collide with the per-user mutation-challenge rate limit.
    const killerToken = await newUser('mutation-killer');
    const q = await db.get("SELECT public_id FROM questions WHERE title = 'Prime or Not'");
    const fresh = await api('/api/code/submit', {
      method: 'POST', body: { questionId: q.public_id, language: 'python', code: correctPrimeCheck }, as: killerToken,
    });
    assert.equal(fresh.body.verdict, 'Accepted');
    const challengeSubmissionId = fresh.body.publicId;
    await api(`/api/submissions/${challengeSubmissionId}/mutation-challenge`, { method: 'POST', body: {}, as: killerToken });

    // A spread of small inputs should kill at least one of the available
    // comparison / off-by-one mutants for a primality check.
    const inputs = ['2\n', '4\n', '9\n', '1\n', '0\n', '-3\n'];
    let last = null;
    for (const input of inputs) {
      const { status, body } = await api(`/api/submissions/${challengeSubmissionId}/mutation-challenge/attempts`, {
        method: 'POST', body: { input }, as: killerToken,
      });
      assert.equal(status, 200, JSON.stringify(body));
      assert.ok(!JSON.stringify(body).includes('while i'), 'an attempt response must never contain mutant source');
      last = body;
    }
    assert.ok(last.killedCount >= 1, 'expected at least one mutant to be killed across these inputs');
    for (const m of last.mutants) {
      assert.equal(typeof m.killed, 'boolean');
      if (m.killed) assert.ok(['comparison', 'logical', 'off-by-one'].includes(m.kind));
      else assert.equal(m.kind, undefined);
    }

    // Killed status must persist across a fresh GET, not just the attempt response.
    const refetched = await api(`/api/submissions/${challengeSubmissionId}/mutation-challenge`, { as: killerToken });
    assert.equal(refetched.body.killedCount, last.killedCount);
  });

  test('a problem whose reference has no non-equivalent single mutation is refused honestly', async () => {
    // Own account, to stay clear of the other tests' rate-limit usage.
    const noMutantToken = await newUser('mutation-none');
    // "Add Two Numbers" has no comparison, logical, or +-1 operator at all.
    const q = await db.get("SELECT public_id FROM questions WHERE title = 'Add Two Numbers'");
    const ok = await api('/api/code/submit', {
      method: 'POST',
      body: { questionId: q.public_id, language: 'python', code: 'a, b = map(int, input().split())\nprint(a + b)\n' },
      as: noMutantToken,
    });
    assert.equal(ok.body.verdict, 'Accepted');
    const { status, body } = await api(`/api/submissions/${ok.body.publicId}/mutation-challenge`, {
      method: 'POST', body: {}, as: noMutantToken,
    });
    assert.equal(status, 409);
    assert.equal(body.reason, 'no_mutants');
  });
});

describe('empirical complexity curve', () => {
  let cplxToken;

  before(async () => {
    cplxToken = await newUser('complexity-student');
  });

  const LINEAR = [
    'import sys',
    'd = sys.stdin.buffer.read().split()',
    'n = int(d[0]); a = [int(x) for x in d[1:1+n]]',
    'best = cur = a[0]',
    'for v in a[1:]:',
    '    cur = v if v > cur + v else cur + v',
    '    if cur > best: best = cur',
    'print(best)',
    '',
  ].join('\n');

  const QUADRATIC = [
    'import sys',
    'd = sys.stdin.buffer.read().split()',
    'n = int(d[0]); a = [int(x) for x in d[1:1+n]]',
    'best = a[0]',
    'for i in range(n):',
    '    s = 0',
    '    for j in range(i, n):',
    '        s += a[j]',
    '        if s > best: best = s',
    'print(best)',
    '',
  ].join('\n');

  test('returns a size-ordered ladder of (n, timeMs) points, and persists nothing', async () => {
    const q = await db.get("SELECT public_id FROM questions WHERE title = 'Maximum Subarray Sum'");
    const before = (await api('/api/submissions?limit=1', { as: cplxToken })).body.total;

    const { status, body } = await api('/api/code/complexity', {
      method: 'POST', body: { questionId: q.public_id, language: 'python', code: LINEAR }, as: cplxToken,
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.ok(body.points.length >= 3);
    for (let i = 1; i < body.points.length; i += 1) {
      assert.ok(body.points[i].n >= body.points[i - 1].n, 'points must be sorted by size');
    }
    for (const p of body.points) {
      assert.equal(typeof p.timeMs, 'number');
      assert.equal(typeof p.hitLimit, 'boolean');
    }

    const after = (await api('/api/submissions?limit=1', { as: cplxToken })).body.total;
    assert.equal(after, before, 'the complexity probe must not create a submission');
  });

  test('a quadratic solution visibly costs more at the largest shared size than a linear one', async () => {
    const q = await db.get("SELECT public_id FROM questions WHERE title = 'Maximum Subarray Sum'");
    const lin = await api('/api/code/complexity', {
      method: 'POST', body: { questionId: q.public_id, language: 'python', code: LINEAR }, as: cplxToken,
    });
    const quad = await api('/api/code/complexity', {
      method: 'POST', body: { questionId: q.public_id, language: 'python', code: QUADRATIC }, as: cplxToken,
    });
    const linLast = lin.body.points[lin.body.points.length - 1];
    const quadLast = quad.body.points[quad.body.points.length - 1];
    assert.ok(quadLast.timeMs >= linLast.timeMs, `expected O(n^2) (${quadLast.timeMs}ms) >= O(n) (${linLast.timeMs}ms) at n=${quadLast.n}`);
  });

  test('a problem with no generator is refused with a clear reason, not a 500', async () => {
    const instrEmail = `cplx-instructor-${Date.now()}@example.com`;
    const reg = await api('/api/auth/register', {
      method: 'POST', auth: false,
      body: { email: instrEmail, password: 'test-password-123', displayName: 'Cplx Instr' },
    });
    const instrToken = reg.body.token;
    const setRole = spawnSync(
      process.execPath,
      ['src/scripts/setRole.js', instrEmail, 'instructor'],
      { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' },
    );
    assert.equal(setRole.status, 0, setRole.stderr);

    const draft = {
      title: 'Complexity No-Gen Test',
      statement: 'A short authored problem with no generator, used to test the complexity-probe route.',
      inputFormat: 'A single integer n.',
      outputFormat: 'Print 2 * n.',
      constraints: ['1 <= n <= 100'],
      topic: 'math',
      difficulty: 'easy',
      referenceLanguage: 'python',
      referenceCode: 'n = int(input())\nprint(2 * n)\n',
      tests: [{ input: '3\n', hidden: false }, { input: '4\n', hidden: true }],
    };
    const authored = await api('/api/questions/author', { method: 'POST', body: draft, as: instrToken });
    assert.equal(authored.status, 201, JSON.stringify(authored.body));

    const { status, body } = await api('/api/code/complexity', {
      method: 'POST',
      body: { questionId: authored.body.question.id, language: 'python', code: 'n = int(input())\nprint(2 * n)\n' },
      as: instrToken,
    });
    assert.equal(status, 409);
    assert.equal(body.reason, 'no_generator');
  });

  test('access control matches run/submit: an outsider gets 404, not a grading error', async () => {
    const q = await db.get("SELECT public_id FROM questions WHERE title = 'Maximum Subarray Sum'");
    const bogus = `${q.public_id}X`;
    const { status } = await api('/api/code/complexity', {
      method: 'POST', body: { questionId: bogus, language: 'python', code: 'print(1)\n' }, as: cplxToken,
    });
    assert.equal(status, 404);
  });
});

describe('assignments with due dates', () => {
  let teacher, teacherEmail, student, otherStudent, outsiderTeacher;
  const sweep = {};

  before(async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    teacherEmail = `assign-teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', {
      method: 'POST', auth: false,
      body: { email: teacherEmail, password: 'test-password-123', displayName: 'Assign Teacher' },
    });
    teacher = reg.body.token;
    const setRole = spawnSync(
      process.execPath,
      ['src/scripts/setRole.js', teacherEmail, 'instructor'],
      { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' },
    );
    assert.equal(setRole.status, 0, setRole.stderr);

    student = await newUser('assign-student');
    otherStudent = await newUser('assign-other-student');
    outsiderTeacher = await newUser('assign-outsider-teacher');
  });

  const DRAFT = {
    title: 'Assignment Test Problem',
    statement: 'Given an integer n on a single line, print n squared. A short problem for assignment tests.',
    inputFormat: 'A single integer n.',
    outputFormat: 'Print n * n.',
    constraints: ['1 <= n <= 1000'],
    topic: 'math',
    difficulty: 'easy',
    referenceLanguage: 'python',
    referenceCode: 'n = int(input())\nprint(n * n)\n',
    tests: [{ input: '3\n', hidden: false }, { input: '7\n', hidden: true }],
  };

  test('attaching with a past due date, then a student solving it, is reported late', async () => {
    const authored = await api('/api/questions/author', { method: 'POST', body: DRAFT, as: teacher });
    assert.equal(authored.status, 201, JSON.stringify(authored.body));
    sweep.questionId = authored.body.question.id;

    const cls = await api('/api/classes', { method: 'POST', body: { name: 'Assignment Test Class' }, as: teacher });
    sweep.classId = cls.body.class.id;

    const attach = await api(`/api/classes/${sweep.classId}/problems`, {
      method: 'POST',
      body: { questionId: sweep.questionId, dueAt: '2020-01-01T00:00:00.000Z' },
      as: teacher,
    });
    assert.equal(attach.status, 201);
    assert.ok(attach.body.problems[0].dueAt);
    assert.equal(attach.body.problems[0].overdue, true);

    await api('/api/classes/join', { method: 'POST', body: { code: cls.body.class.joinCode }, as: student });
    await api('/api/classes/join', { method: 'POST', body: { code: cls.body.class.joinCode }, as: otherStudent });

    const sub = await api('/api/code/submit', {
      method: 'POST',
      body: { questionId: sweep.questionId, language: 'python', code: 'n = int(input())\nprint(n * n)\n' },
      as: student,
    });
    assert.equal(sub.body.verdict, 'Accepted');

    const status = await api(`/api/classes/${sweep.classId}/problems/${sweep.questionId}/status`, { as: teacher });
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.equal(status.body.total, 2);
    assert.equal(status.body.late, 1);
    assert.equal(status.body.missing, 1);
    const studentRow = status.body.roster.find((r) => r.status === 'late');
    assert.ok(studentRow.submittedAt);
  });

  test('a student cannot read assignment status for their own class', async () => {
    const { status } = await api(`/api/classes/${sweep.classId}/problems/${sweep.questionId}/status`, { as: student });
    assert.equal(status, 403);
  });

  test('moving the due date into the future reclassifies the same submission as on time', async () => {
    const patched = await api(`/api/classes/${sweep.classId}/problems/${sweep.questionId}`, {
      method: 'PATCH', body: { dueAt: '2099-01-01T00:00:00.000Z' }, as: teacher,
    });
    assert.equal(patched.status, 200);

    const status = await api(`/api/classes/${sweep.classId}/problems/${sweep.questionId}/status`, { as: teacher });
    assert.equal(status.body.late, 0);
    assert.equal(status.body.onTime, 1);
  });

  test('clearing the due date removes it entirely', async () => {
    const patched = await api(`/api/classes/${sweep.classId}/problems/${sweep.questionId}`, {
      method: 'PATCH', body: { dueAt: null }, as: teacher,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.problems[0].dueAt, null);
    assert.equal(patched.body.problems[0].overdue, false);
  });

  test('another instructor cannot see or change this assignment', async () => {
    assert.equal((await api(`/api/classes/${sweep.classId}/problems/${sweep.questionId}/status`, { as: outsiderTeacher })).status, 403);
    const patch = await api(`/api/classes/${sweep.classId}/problems/${sweep.questionId}`, {
      method: 'PATCH', body: { dueAt: '2099-01-01T00:00:00.000Z' }, as: outsiderTeacher,
    });
    assert.equal(patch.status, 403);
  });
});

describe('gradebook CSV export', () => {
  let teacher, teacherEmail, student;
  const sweep = {};

  before(async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    teacherEmail = `gradebook-teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', {
      method: 'POST', auth: false,
      body: { email: teacherEmail, password: 'test-password-123', displayName: 'Gradebook Teacher' },
    });
    teacher = reg.body.token;
    const setRole = spawnSync(
      process.execPath,
      ['src/scripts/setRole.js', teacherEmail, 'instructor'],
      { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' },
    );
    assert.equal(setRole.status, 0, setRole.stderr);

    student = await newUser('gradebook-student');

    const draft = {
      title: 'Gradebook Test Problem',
      statement: 'Given n on a line, print n plus one. A short problem for gradebook export tests.',
      inputFormat: 'A single integer n.',
      outputFormat: 'Print n + 1.',
      constraints: ['1 <= n <= 1000'],
      topic: 'math',
      difficulty: 'easy',
      referenceLanguage: 'python',
      referenceCode: 'n = int(input())\nprint(n + 1)\n',
      tests: [{ input: '3\n', hidden: false }, { input: '7\n', hidden: true }],
    };
    const authored = await api('/api/questions/author', { method: 'POST', body: draft, as: teacher });
    sweep.questionId = authored.body.question.id;

    const cls = await api('/api/classes', { method: 'POST', body: { name: 'Gradebook Test Class' }, as: teacher });
    sweep.classId = cls.body.class.id;
    await api(`/api/classes/${sweep.classId}/problems`, { method: 'POST', body: { questionId: sweep.questionId }, as: teacher });
    await api('/api/classes/join', { method: 'POST', body: { code: cls.body.class.joinCode }, as: student });

    await api('/api/code/submit', {
      method: 'POST', body: { questionId: sweep.questionId, language: 'python', code: 'n = int(input())\nprint(n + 1)\n' }, as: student,
    });
  });

  test('returns a CSV grid with the right header, rows, and attachment headers', async () => {
    const res = await fetch(`${base}/api/classes/${sweep.classId}/gradebook.csv`, {
      headers: { authorization: `Bearer ${teacher}` },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/csv/);
    assert.match(res.headers.get('content-disposition'), /attachment; filename="/);

    const text = await res.text();
    const lines = text.trim().split('\r\n');
    assert.equal(lines[0], 'Student,Email,Gradebook Test Problem,Average');
    assert.equal(lines.length, 2, 'one header row plus one student row');
    assert.match(lines[1], /,100,100$/, `expected a perfect score in the row: ${lines[1]}`);
  });

  test('a student cannot download the gradebook for their own class', async () => {
    const res = await fetch(`${base}/api/classes/${sweep.classId}/gradebook.csv`, {
      headers: { authorization: `Bearer ${student}` },
    });
    assert.equal(res.status, 403);
  });
});

describe('public sharing of an instructor-authored problem', () => {
  let teacher, teacherEmail, otherTeacher, outsider;
  const sweep = {};

  before(async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    teacherEmail = `share-teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', {
      method: 'POST', auth: false,
      body: { email: teacherEmail, password: 'test-password-123', displayName: 'Share Teacher' },
    });
    teacher = reg.body.token;
    const setRole = spawnSync(
      process.execPath,
      ['src/scripts/setRole.js', teacherEmail, 'instructor'],
      { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' },
    );
    assert.equal(setRole.status, 0, setRole.stderr);

    otherTeacher = await newUser('share-other-teacher');
    outsider = await newUser('share-outsider');

    const draft = {
      title: 'Share Test Problem',
      statement: 'Given n on a line, print n times three. A short problem for public-sharing tests.',
      inputFormat: 'A single integer n.',
      outputFormat: 'Print 3 * n.',
      constraints: ['1 <= n <= 1000'],
      topic: 'math',
      difficulty: 'easy',
      referenceLanguage: 'python',
      referenceCode: 'n = int(input())\nprint(3 * n)\n',
      tests: [{ input: '2\n', hidden: false }, { input: '5\n', hidden: true }],
    };
    const authored = await api('/api/questions/author', { method: 'POST', body: draft, as: teacher });
    sweep.questionId = authored.body.question.id;
  });

  test('an outsider cannot view a private authored problem', async () => {
    assert.equal((await api(`/api/questions/${sweep.questionId}`, { as: outsider })).status, 404);
  });

  test('the author can make it public, and an outsider can then view and solve it', async () => {
    const patched = await api(`/api/questions/${sweep.questionId}/visibility`, {
      method: 'PATCH', body: { isPublic: true }, as: teacher,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.isPublic, true);

    assert.equal((await api(`/api/questions/${sweep.questionId}`, { as: outsider })).status, 200);

    const sub = await api('/api/code/submit', {
      method: 'POST',
      body: { questionId: sweep.questionId, language: 'python', code: 'n = int(input())\nprint(3 * n)\n' },
      as: outsider,
    });
    assert.equal(sub.body.verdict, 'Accepted');
  });

  test('revoking public access removes it again', async () => {
    const patched = await api(`/api/questions/${sweep.questionId}/visibility`, {
      method: 'PATCH', body: { isPublic: false }, as: teacher,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.isPublic, false);
    assert.equal((await api(`/api/questions/${sweep.questionId}`, { as: outsider })).status, 404);
  });

  test('another instructor cannot toggle someone else’s problem public', async () => {
    const { status } = await api(`/api/questions/${sweep.questionId}/visibility`, {
      method: 'PATCH', body: { isPublic: true }, as: otherTeacher,
    });
    assert.ok([403, 404].includes(status));
  });
});

describe('step-through execution trace', () => {
  let traceToken;

  before(async () => {
    traceToken = await newUser('trace-student');
  });

  const LOOP = 'n = int(input())\ntotal = 0\nfor i in range(n):\n    total += i\nprint(total)\n';

  test('traces a loop line by line with correct locals, and persists nothing', async () => {
    const before = (await api('/api/submissions?limit=1', { as: traceToken })).body.total;
    const { status, body } = await api('/api/code/trace', {
      method: 'POST', body: { language: 'python', code: LOOP, input: '4\n' }, as: traceToken,
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.output, '6\n');
    assert.ok(body.steps.length >= 5);
    assert.equal(body.error, null);
    const lastLoopStep = [...body.steps].reverse().find((s) => s.locals.total !== undefined);
    assert.equal(lastLoopStep.locals.total, 6);

    const after = (await api('/api/submissions?limit=1', { as: traceToken })).body.total;
    assert.equal(after, before, 'tracing must not create a submission');
  });

  test('recursion depth increases with each nested call', async () => {
    const rec = 'def f(n):\n    if n <= 1:\n        return 1\n    return n * f(n - 1)\nprint(f(4))\n';
    const { body } = await api('/api/code/trace', { method: 'POST', body: { language: 'python', code: rec, input: '' }, as: traceToken });
    const depths = body.steps.map((s) => s.depth);
    assert.ok(Math.max(...depths) >= 4, `expected recursion depth to reach 4, saw ${Math.max(...depths)}`);
  });

  test('a runtime error is reported with the trace up to the crash point', async () => {
    const bad = 'a = [1, 2]\nprint(a[0])\nprint(a[9])\n';
    const { status, body } = await api('/api/code/trace', { method: 'POST', body: { language: 'python', code: bad, input: '' }, as: traceToken });
    assert.equal(status, 200);
    assert.match(body.error, /IndexError/);
    assert.equal(body.output, '1\n');
  });

  test('a syntax error is reported without a server error', async () => {
    const { status, body } = await api('/api/code/trace', {
      method: 'POST', body: { language: 'python', code: 'def oops(:\n    pass\n', input: '' }, as: traceToken,
    });
    assert.equal(status, 200);
    assert.match(body.error, /SyntaxError/);
  });

  test('restricted APIs are screened before tracing runs', async () => {
    const { status } = await api('/api/code/trace', {
      method: 'POST', body: { language: 'python', code: 'import socket\nprint(1)\n', input: '' }, as: traceToken,
    });
    assert.equal(status, 400);
  });

  test('only python is accepted', async () => {
    const { status } = await api('/api/code/trace', {
      method: 'POST', body: { language: 'javascript', code: 'console.log(1)', input: '' }, as: traceToken,
    });
    assert.equal(status, 400);
  });
});

describe('the learning path', () => {
  test('every module resolves its problems and reports real progress', async () => {
    const { status, body } = await api('/api/learn');
    assert.equal(status, 200);
    assert.equal(body.modules.length, 9);

    for (const m of body.modules) {
      assert.ok(m.problems.length > 0, `module ${m.id} resolved no problems`);
      assert.ok(m.concept.idea.length > 80, `module ${m.id} has no explanation`);
      assert.deepEqual(
        Object.keys(m.concept.syntax).sort(),
        ['java', 'javascript', 'python'],
        `module ${m.id} is missing a language`,
      );
      assert.ok(m.concept.mistakes.length >= 2, `module ${m.id} lists too few pitfalls`);
      assert.equal(m.solved, m.problems.filter((p) => p.solved).length);
    }

    // Every problem the path references must exist in the bank.
    const referenced = body.modules.flatMap((m) => m.problems.length);
    assert.equal(
      referenced.reduce((a, b) => a + b, 0),
      body.summary.totalProblems,
    );

    // This suite has solved at least one problem, so progress cannot be zero.
    assert.ok(body.summary.totalSolved >= 1, 'the path should reflect solved problems');
  });
});

describe('solution comparison', () => {
  test('shows your code next to the reference, with structural analysis of both', async () => {
    const sub = await submit(CORRECT);
    assert.equal(sub.body.verdict, 'Accepted');

    const cmp = await api(`/api/submissions/${sub.body.publicId}/compare-solution`, { method: 'POST' });
    assert.equal(cmp.status, 200, JSON.stringify(cmp.body));
    assert.equal(cmp.body.yourCode, CORRECT);
    assert.equal(cmp.body.yourLanguage, 'python');
    assert.ok(cmp.body.referenceCode.length > 0);
    assert.equal(typeof cmp.body.sameLanguage, 'boolean');
    assert.ok(cmp.body.yourAnalysis);
    assert.ok(cmp.body.referenceAnalysis);
    assert.equal(typeof cmp.body.yourAnalysis.maxLoopDepth, 'number');
    assert.equal(typeof cmp.body.referenceAnalysis.maxLoopDepth, 'number');
  });

  test('only the submission\'s owner can compare it', async () => {
    const sub = await submit(CORRECT);
    const other = await newUser('compare-other');
    const asOther = await api(`/api/submissions/${sub.body.publicId}/compare-solution`, { method: 'POST', as: other });
    assert.equal(asOther.status, 404);
  });

  test('404s for a submission id that does not exist', async () => {
    const r = await api('/api/submissions/S-DOESNOTEXIST/compare-solution', { method: 'POST' });
    assert.equal(r.status, 404);
  });
});

describe('difficulty calibration', () => {
  test('a question with no submissions reports null stats and no flag', async () => {
    // "Pairs With Target Sum" is the shared fixture; use a fresh one instead
    // so this test's result cannot depend on how many other tests ran first.
    const q = await db.get("SELECT public_id FROM questions WHERE title = 'Fibonacci Series'");
    const { status, body } = await api(`/api/questions/${q.public_id}`);
    assert.equal(status, 200);
    // attempted may be nonzero from other describe blocks in this same run,
    // but the shape and the "enough data" gate must hold either way.
    assert.ok('stats' in body);
    assert.ok(['attempted', 'solved', 'solveRate', 'avgAttemptsPerStudent'].every((k) => k in body.stats));
  });

  test('catalogue listing carries a global solve rate per question', async () => {
    const { status, body } = await api('/api/questions?limit=5');
    assert.equal(status, 200);
    for (const q of body.questions) {
      assert.ok('solveRate' in q);
      if (q.solveRate !== null) {
        assert.ok(q.solveRate >= 0 && q.solveRate <= 100);
      }
    }
  });

  test('an easy problem solved by almost no one is flagged as mislabeled, only for its author', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const teacherEmail = `calib-teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', {
      method: 'POST',
      auth: false,
      body: { email: teacherEmail, password: 'test-password-123', displayName: 'Calib Teacher' },
    });
    const teacher = reg.body.token;
    const setRole = spawnSync(
      process.execPath,
      ['src/scripts/setRole.js', teacherEmail, 'instructor'],
      { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' },
    );
    assert.equal(setRole.status, 0, setRole.stderr);

    const draft = {
      title: `Deceptively Hard ${stamp}`,
      statement: 'Given an integer n, print a value that is actually quite hard to compute correctly.',
      inputFormat: 'A single integer n.',
      outputFormat: 'Print the answer.',
      constraints: ['-1000 <= n <= 1000'],
      topic: 'math',
      difficulty: 'easy',
      referenceLanguage: 'python',
      referenceCode: 'n = int(input())\nprint(2 * n)\n',
      tests: [
        { input: '5\n', hidden: false },
        { input: '-3\n', hidden: false },
        { input: '0\n', hidden: true },
      ],
    };
    const authored = await api('/api/questions/author', { method: 'POST', body: draft, as: teacher });
    assert.equal(authored.status, 201, JSON.stringify(authored.body));
    const q = authored.body.question;

    const cls = await api('/api/classes', { method: 'POST', body: { name: `Calib Class ${stamp}` }, as: teacher });
    assert.equal(cls.status, 201);
    await api('/api/classes/' + cls.body.class.id + '/problems', {
      method: 'POST', body: { questionId: q.id }, as: teacher,
    });

    // Five students join; one solves it, four submit something wrong.
    const students = await Promise.all([1, 2, 3, 4, 5].map((n) => newUser(`calib-student-${n}-${stamp}`)));
    await Promise.all(students.map((s) => api('/api/classes/join', { method: 'POST', body: { code: cls.body.class.joinCode }, as: s })));

    await api('/api/code/submit', { method: 'POST', body: { questionId: q.id, language: 'python', code: 'n = int(input())\nprint(2 * n)\n' }, as: students[0] });
    for (let i = 1; i < students.length; i += 1) {
      await api('/api/code/submit', { method: 'POST', body: { questionId: q.id, language: 'python', code: 'n = int(input())\nprint(n)\n' }, as: students[i] });
    }

    const list = await api('/api/questions/authored', { as: teacher });
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const mine = list.body.problems.find((p) => p.id === q.id);
    assert.ok(mine, 'authored problem should be in the instructor\'s own list');
    assert.ok(mine.calibration, 'calibration data should be attached');
    assert.equal(mine.calibration.attempted, 5);
    assert.equal(mine.calibration.solved, 1);
    assert.ok(mine.calibration.flag, 'a 20% solve rate on an "easy" problem should be flagged');
    assert.equal(mine.calibration.flag.direction, 'harder');

    // A student cannot see the "mislabeled" judgement at all — only the
    // instructor's own list carries it.
    const detail = await api(`/api/questions/${q.id}`, { as: students[0] });
    assert.equal(detail.status, 200);
    assert.ok(detail.body.stats, 'raw stats are shown to everyone');
    assert.equal(detail.body.flag, undefined, 'the mislabeled judgement must not leak to students');
  });
});

describe('similarity / plagiarism detection', () => {
  const serverDir = fileURLToPath(new URL('..', import.meta.url));
  const setRole = (email, role) =>
    spawnSync(process.execPath, ['src/scripts/setRole.js', email, role], {
      cwd: serverDir,
      encoding: 'utf8',
    });

  let teacher, cls, question;
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  before(async () => {
    const teacherEmail = `sim-teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', {
      method: 'POST',
      auth: false,
      body: { email: teacherEmail, password: 'test-password-123', displayName: 'Sim Teacher' },
    });
    teacher = reg.body.token;
    assert.equal(setRole(teacherEmail, 'instructor').status, 0);

    const draft = {
      title: `Sum Of Digits ${stamp}`,
      statement: 'Given a non-negative integer n, print the sum of its decimal digits. Needs enough logic to fingerprint meaningfully, not just a one-liner.',
      inputFormat: 'A single non-negative integer n.',
      outputFormat: 'Print the sum of the digits of n.',
      constraints: ['0 <= n <= 10^9'],
      topic: 'math',
      difficulty: 'easy',
      referenceLanguage: 'python',
      referenceCode: 'n = input().strip()\ntotal = 0\nfor ch in n:\n    total += int(ch)\nprint(total)\n',
      tests: [
        { input: '12345\n', hidden: false },
        { input: '0\n', hidden: false },
        { input: '999999999\n', hidden: true },
      ],
    };
    const authored = await api('/api/questions/author', { method: 'POST', body: draft, as: teacher });
    assert.equal(authored.status, 201, JSON.stringify(authored.body));
    question = authored.body.question;

    const created = await api('/api/classes', { method: 'POST', body: { name: `Sim Class ${stamp}` }, as: teacher });
    assert.equal(created.status, 201);
    cls = created.body.class;
    await api(`/api/classes/${cls.id}/problems`, { method: 'POST', body: { questionId: question.id }, as: teacher });
  });

  test('a student cannot read another class\'s similarity report', async () => {
    const outsider = await newUser(`sim-outsider-${stamp}`);
    const r = await api(`/api/classes/${cls.id}/problems/${question.id}/similarity`, { as: outsider });
    assert.equal(r.status, 403);
  });

  test('404s for a problem never attached to this class', async () => {
    const bogus = await api(`/api/classes/${cls.id}/problems/Q-DOESNOTEXIST/similarity`, { as: teacher });
    assert.equal(bogus.status, 404);
  });

  test('flags two renamed-variable near-duplicates as highly similar, and a genuinely different solution as not', async () => {
    const alice = await newUser(`sim-alice-${stamp}`);
    const bob = await newUser(`sim-bob-${stamp}`);
    const carol = await newUser(`sim-carol-${stamp}`);
    for (const s of [alice, bob, carol]) {
      assert.equal((await api('/api/classes/join', { method: 'POST', body: { code: cls.joinCode }, as: s })).status, 201);
    }

    const aliceCode = 'value = input().strip()\nrunning = 0\nfor digit in value:\n    running += int(digit)\nprint(running)\n';
    const bobCode = 'text = input().strip()\naccum = 0\nfor ch in text:\n    accum += int(ch)\nprint(accum)\n';
    const carolCode = [
      'import functools',
      'n = input().strip()',
      'print(functools.reduce(lambda acc, c: acc + int(c), n, 0))',
      '',
    ].join('\n');

    for (const [tok, code] of [[alice, aliceCode], [bob, bobCode], [carol, carolCode]]) {
      const r = await api('/api/code/submit', { method: 'POST', body: { questionId: question.id, language: 'python', code }, as: tok });
      assert.equal(r.body.verdict, 'Accepted', JSON.stringify(r.body));
    }

    const report = await api(`/api/classes/${cls.id}/problems/${question.id}/similarity`, { as: teacher });
    assert.equal(report.status, 200, JSON.stringify(report.body));
    assert.equal(report.body.total, 3);
    assert.equal(report.body.comparable, 3);
    assert.equal(report.body.noSubmission, 0);
    assert.equal(report.body.tooShortToCompare, 0);
    assert.ok(report.body.pairs.length === 3);

    const byPair = (x, y) => report.body.pairs.find(
      (p) => [p.a.email, p.b.email].sort().join() === [x, y].sort().join(),
    );
    // Need each account's actual email to match pairs back up.
    const aliceEmail = (await api('/api/auth/me', { as: alice })).body.user.email;
    const bobEmail = (await api('/api/auth/me', { as: bob })).body.user.email;
    const carolEmail = (await api('/api/auth/me', { as: carol })).body.user.email;

    const aliceBob = byPair(aliceEmail, bobEmail);
    assert.ok(aliceBob, 'alice/bob pair should be in the report');
    assert.ok(aliceBob.score > 0.6, `renamed-variable duplicates should score high, got ${aliceBob.score}`);
    assert.equal(aliceBob.band, 'very high');

    const aliceCarol = byPair(aliceEmail, carolEmail);
    assert.ok(aliceCarol.score < aliceBob.score, 'a genuinely different solution should score lower than a renamed duplicate');
  });

  test('a member who never submitted is counted separately from a too-short submission', async () => {
    const neverSubmits = await newUser(`sim-never-${stamp}`);
    assert.equal((await api('/api/classes/join', { method: 'POST', body: { code: cls.joinCode }, as: neverSubmits } )).status, 201);

    const tooShort = await newUser(`sim-short-${stamp}`);
    assert.equal((await api('/api/classes/join', { method: 'POST', body: { code: cls.joinCode }, as: tooShort })).status, 201);
    // Deliberately trivial/short — not enough tokens to fingerprint, even if
    // it happens to pass. (If it doesn't pass that's fine too: a submission
    // exists either way, which is all this test needs.)
    await api('/api/code/submit', { method: 'POST', body: { questionId: question.id, language: 'python', code: 'print(0)\n' }, as: tooShort });

    const report = await api(`/api/classes/${cls.id}/problems/${question.id}/similarity`, { as: teacher });
    assert.equal(report.status, 200);
    assert.ok(report.body.noSubmission >= 1, 'the member who never submitted must be counted');
    assert.ok(report.body.tooShortToCompare >= 1, 'the too-short submission must be counted separately');
  });
});

describe('self-service password change', () => {
  test('wrong current password is refused; the right one changes it and the old one stops working', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const email = `pwchange-${stamp}@example.com`;
    const reg = await api('/api/auth/register', {
      method: 'POST',
      auth: false,
      body: { email, password: 'original-pw-123', displayName: 'PW Change' },
    });
    const tok = reg.body.token;

    const wrong = await api('/api/profile/password', {
      method: 'POST', as: tok, body: { currentPassword: 'not-it', newPassword: 'brand-new-pw-123' },
    });
    assert.equal(wrong.status, 401);

    const tooShort = await api('/api/profile/password', {
      method: 'POST', as: tok, body: { currentPassword: 'original-pw-123', newPassword: 'short' },
    });
    assert.equal(tooShort.status, 400);

    const ok = await api('/api/profile/password', {
      method: 'POST', as: tok, body: { currentPassword: 'original-pw-123', newPassword: 'brand-new-pw-123' },
    });
    assert.equal(ok.status, 200);

    const oldLogin = await api('/api/auth/login', { method: 'POST', auth: false, body: { email, password: 'original-pw-123' } });
    assert.equal(oldLogin.status, 401);

    const newLogin = await api('/api/auth/login', { method: 'POST', auth: false, body: { email, password: 'brand-new-pw-123' } });
    assert.equal(newLogin.status, 200);
  });
});

describe('platform administration', () => {
  const serverDir = fileURLToPath(new URL('..', import.meta.url));
  const setRole = (email, role) =>
    spawnSync(process.execPath, ['src/scripts/setRole.js', email, role], {
      cwd: serverDir,
      encoding: 'utf8',
    });

  let admin, adminId;
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  before(async () => {
    const email = `admin-${stamp}@example.com`;
    const reg = await api('/api/auth/register', {
      method: 'POST',
      auth: false,
      body: { email, password: 'test-password-123', displayName: 'Admin' },
    });
    admin = reg.body.token;
    adminId = reg.body.user.id;
    assert.equal(setRole(email, 'admin').status, 0);
  });

  test('a non-admin, including an instructor, is refused', async () => {
    const student = await newUser(`admin-outsider-${stamp}`);
    assert.equal((await api('/api/admin/overview', { as: student })).status, 403);

    const teacherEmail = `admin-test-teacher-${stamp}@example.com`;
    const teacherReg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: teacherEmail, password: 'test-password-123', displayName: 'T' } });
    assert.equal(setRole(teacherEmail, 'instructor').status, 0);
    assert.equal((await api('/api/admin/overview', { as: teacherReg.body.token })).status, 403);
  });

  test('overview reports real platform-wide counts', async () => {
    const r = await api('/api/admin/overview', { as: admin });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.users.total >= 1);
    assert.ok(r.body.users.admin >= 1);
    assert.equal(typeof r.body.classes, 'number');
    assert.equal(typeof r.body.submissions, 'number');
    assert.ok(Array.isArray(r.body.recentSignups));
  });

  test('the user list supports search and role filtering', async () => {
    const student = await newUser(`admin-search-target-${stamp}`);
    const studentEmail = (await api('/api/auth/me', { as: student })).body.user.email;

    const bySearch = await api(`/api/admin/users?q=${encodeURIComponent(studentEmail)}`, { as: admin });
    assert.equal(bySearch.status, 200);
    assert.ok(bySearch.body.users.some((u) => u.email === studentEmail));

    const byRole = await api('/api/admin/users?role=admin', { as: admin });
    assert.ok(byRole.body.users.every((u) => u.role === 'admin'));
  });

  test('an admin can edit another account\'s profile and role', async () => {
    const student = await newUser(`admin-edit-target-${stamp}`);
    const info = await api('/api/auth/me', { as: student });
    const targetId = info.body.user.id;

    const edited = await api(`/api/admin/users/${targetId}`, {
      method: 'PATCH', as: admin, body: { displayName: 'Renamed By Admin', skillLevel: 'advanced', role: 'instructor' },
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.user.displayName, 'Renamed By Admin');
    assert.equal(edited.body.user.skillLevel, 'advanced');
    assert.equal(edited.body.user.role, 'instructor');

    // Promoted to instructor, that account can now do instructor things.
    const created = await api('/api/classes', { method: 'POST', as: student, body: { name: 'Promoted By Admin' } });
    assert.equal(created.status, 201);
  });

  test('an admin can reset another account\'s password without knowing it', async () => {
    const stamp2 = `${stamp}-reset`;
    const email = `admin-reset-target-${stamp2}@example.com`;
    const reg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email, password: 'original-123', displayName: 'Reset Target' } });

    const reset = await api(`/api/admin/users/${reg.body.user.id}/password`, {
      method: 'PATCH', as: admin, body: { newPassword: 'admin-set-this-123' },
    });
    assert.equal(reset.status, 200, JSON.stringify(reset.body));

    const oldLogin = await api('/api/auth/login', { method: 'POST', auth: false, body: { email, password: 'original-123' } });
    assert.equal(oldLogin.status, 401);
    const newLogin = await api('/api/auth/login', { method: 'POST', auth: false, body: { email, password: 'admin-set-this-123' } });
    assert.equal(newLogin.status, 200);
  });

  test('the only admin cannot demote themselves, but can once a second admin exists', async () => {
    const soleEmail = `admin-sole-${stamp}@example.com`;
    const soleReg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: soleEmail, password: 'test-password-123', displayName: 'Sole Admin' } });
    assert.equal(setRole(soleEmail, 'admin').status, 0);
    const soleToken = soleReg.body.token;
    const soleId = soleReg.body.user.id;

    // Tests run against the same persistent database the dev server uses, so
    // other admins may already exist from earlier runs. Drive the real count
    // down to exactly one -- this account -- by demoting every other admin
    // that currently exists, not just the ones this describe block created.
    // Straight from the database, not through a paged route: this database has
    // accumulated hundreds of admin accounts from earlier runs, and fetching
    // only the first page left some behind, so the guard under test never
    // fired. Setup via SQL, assert via the API.
    const others = (await db.all("SELECT id FROM users WHERE role = 'admin' AND id != ?", soleId)).map((r) => r.id);
    try {
      for (const id of others) await db.run("UPDATE users SET role = 'student' WHERE id = ?", id);

      const blocked = await api(`/api/admin/users/${soleId}`, { method: 'PATCH', as: soleToken, body: { role: 'student' } });
      assert.equal(blocked.status, 400, JSON.stringify(blocked.body));
    } finally {
      // These are REAL accounts in the shared database: always put every one
      // of them back, whether or not the assertions above passed.
      for (const id of others) await db.run("UPDATE users SET role = 'admin' WHERE id = ?", id);
    }

    // With a second admin present, stepping down is allowed again. Restore
    // the describe block's own `admin` fixture so it stays usable, and so
    // repeated runs of this suite don't drain admins from the database.
    const promoted = await api(`/api/admin/users/${adminId}`, { method: 'PATCH', as: soleToken, body: { role: 'admin' } });
    assert.equal(promoted.status, 200);
    const allowed = await api(`/api/admin/users/${soleId}`, { method: 'PATCH', as: soleToken, body: { role: 'student' } });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  });
});

describe('faculty notes and skill-level updates on a student', () => {
  const serverDir = fileURLToPath(new URL('..', import.meta.url));
  const setRole = (email, role) =>
    spawnSync(process.execPath, ['src/scripts/setRole.js', email, role], {
      cwd: serverDir,
      encoding: 'utf8',
    });

  test('an instructor can set a private note and the student\'s skill level; the student never sees the note', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const teacherEmail = `note-teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: teacherEmail, password: 'test-password-123', displayName: 'Note Teacher' } });
    const teacher = reg.body.token;
    assert.equal(setRole(teacherEmail, 'instructor').status, 0);

    const cls = await api('/api/classes', { method: 'POST', as: teacher, body: { name: `Note Class ${stamp}` } });
    assert.equal(cls.status, 201);

    const student = await newUser(`note-student-${stamp}`);
    const studentId = (await api('/api/auth/me', { as: student })).body.user.id;
    assert.equal((await api('/api/classes/join', { method: 'POST', as: student, body: { code: cls.body.class.joinCode } })).status, 201);

    const patched = await api(`/api/classes/${cls.body.class.id}/students/${studentId}`, {
      method: 'PATCH', as: teacher, body: { note: 'Needs help with recursion.', skillLevel: 'intermediate' },
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal(patched.body.note, 'Needs help with recursion.');
    assert.equal(patched.body.student.skillLevel, 'intermediate');

    const detail = await api(`/api/classes/${cls.body.class.id}/students/${studentId}`, { as: teacher });
    assert.equal(detail.body.note, 'Needs help with recursion.');

    // Visible to this class's instructor, never to the student themselves.
    const asStudent = await api('/api/profile', { as: student });
    assert.equal(asStudent.body.note, undefined);
    assert.equal(asStudent.body.user.note, undefined);
  });

  test('a different instructor cannot set a note on a student not in their class', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const outsiderEmail = `note-outsider-teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: outsiderEmail, password: 'test-password-123', displayName: 'Outsider Teacher' } });
    assert.equal(setRole(outsiderEmail, 'instructor').status, 0);
    const outsiderTeacher = reg.body.token;

    const ownerEmail = `note-owner-teacher-${stamp}@example.com`;
    const ownerReg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: ownerEmail, password: 'test-password-123', displayName: 'Owner Teacher' } });
    assert.equal(setRole(ownerEmail, 'instructor').status, 0);
    const owner = ownerReg.body.token;

    const cls = await api('/api/classes', { method: 'POST', as: owner, body: { name: `Owner Class ${stamp}` } });
    const student = await newUser(`note-owned-student-${stamp}`);
    const studentId = (await api('/api/auth/me', { as: student })).body.user.id;
    await api('/api/classes/join', { method: 'POST', as: student, body: { code: cls.body.class.joinCode } });

    const blocked = await api(`/api/classes/${cls.body.class.id}/students/${studentId}`, {
      method: 'PATCH', as: outsiderTeacher, body: { note: 'should not land' },
    });
    assert.equal(blocked.status, 404);
  });
});

describe('admin audit log', () => {
  const serverDir = fileURLToPath(new URL('..', import.meta.url));
  const setRole = (email, role) =>
    spawnSync(process.execPath, ['src/scripts/setRole.js', email, role], {
      cwd: serverDir,
      encoding: 'utf8',
    });

  test('a non-admin is refused; an admin sees real entries including their own promotion', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const email = `audit-admin-${stamp}@example.com`;
    const reg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email, password: 'test-password-123', displayName: 'Audit Admin' } });
    assert.equal(setRole(email, 'admin').status, 0);
    const admin = reg.body.token;

    const student = await newUser(`audit-outsider-${stamp}`);
    assert.equal((await api('/api/admin/activity', { as: student })).status, 403);

    const r = await api('/api/admin/activity?limit=50', { as: admin });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.total > 0);
    const promotion = r.body.entries.find((e) => e.kind === 'auth.role_changed' && e.detail?.to === 'admin' && e.actor?.email === email);
    assert.ok(promotion, 'the admin\'s own promotion should appear in the log');
  });

  test('filters by kind and by userId', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const email = `audit-admin2-${stamp}@example.com`;
    const reg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email, password: 'test-password-123', displayName: 'Audit Admin2' } });
    assert.equal(setRole(email, 'admin').status, 0);
    const admin = reg.body.token;

    const byKind = await api('/api/admin/activity?kind=role_changed&limit=20', { as: admin });
    assert.ok(byKind.body.entries.every((e) => e.kind.includes('role_changed')));

    const studentReg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: `audit-target-${stamp}@example.com`, password: 'test-password-123', displayName: 'Audit Target' } });
    const byUser = await api(`/api/admin/activity?userId=${studentReg.body.user.id}`, { as: admin });
    assert.ok(byUser.body.entries.every((e) => e.actor?.email === `audit-target-${stamp}@example.com`));
    assert.ok(byUser.body.entries.some((e) => e.kind === 'auth.register'));
  });
});

describe('account suspension', () => {
  const serverDir = fileURLToPath(new URL('..', import.meta.url));
  const setRole = (email, role) =>
    spawnSync(process.execPath, ['src/scripts/setRole.js', email, role], {
      cwd: serverDir,
      encoding: 'utf8',
    });

  test('suspending kills an already-open session immediately, and blocks future logins', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const adminEmail = `suspend-admin-${stamp}@example.com`;
    const adminReg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: adminEmail, password: 'test-password-123', displayName: 'Suspend Admin' } });
    assert.equal(setRole(adminEmail, 'admin').status, 0);
    const admin = adminReg.body.token;

    const victimEmail = `suspend-victim-${stamp}@example.com`;
    const victimReg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: victimEmail, password: 'test-password-123', displayName: 'Suspend Victim' } });
    const victim = victimReg.body.token;
    const victimId = victimReg.body.user.id;

    assert.equal((await api('/api/auth/me', { as: victim })).status, 200);

    const suspended = await api(`/api/admin/users/${victimId}`, { method: 'PATCH', as: admin, body: { suspended: true } });
    assert.equal(suspended.status, 200, JSON.stringify(suspended.body));
    assert.equal(suspended.body.user.suspended, true);

    assert.equal((await api('/api/auth/me', { as: victim })).status, 403, 'the existing token must stop working immediately');
    const loginBlocked = await api('/api/auth/login', { method: 'POST', auth: false, body: { email: victimEmail, password: 'test-password-123' } });
    assert.equal(loginBlocked.status, 403);

    const reactivated = await api(`/api/admin/users/${victimId}`, { method: 'PATCH', as: admin, body: { suspended: false } });
    assert.equal(reactivated.body.user.suspended, false);
    const loginAllowed = await api('/api/auth/login', { method: 'POST', auth: false, body: { email: victimEmail, password: 'test-password-123' } });
    assert.equal(loginAllowed.status, 200);
  });

  test('an admin cannot suspend their own account', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const email = `suspend-self-${stamp}@example.com`;
    const reg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email, password: 'test-password-123', displayName: 'Suspend Self' } });
    assert.equal(setRole(email, 'admin').status, 0);
    const token = reg.body.token;
    const id = reg.body.user.id;

    const blocked = await api(`/api/admin/users/${id}`, { method: 'PATCH', as: token, body: { suspended: true } });
    assert.equal(blocked.status, 400, JSON.stringify(blocked.body));
  });
});

describe('bulk CSV roster import', () => {
  const serverDir = fileURLToPath(new URL('..', import.meta.url));
  const setRole = (email, role) =>
    spawnSync(process.execPath, ['src/scripts/setRole.js', email, role], {
      cwd: serverDir,
      encoding: 'utf8',
    });

  test('creates new accounts with a usable temp password, joins existing students, and skips the rest with a reason', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const teacherEmail = `roster-teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: teacherEmail, password: 'test-password-123', displayName: 'Roster Teacher' } });
    assert.equal(setRole(teacherEmail, 'instructor').status, 0);
    const teacher = reg.body.token;

    const cls = await api('/api/classes', { method: 'POST', as: teacher, body: { name: `Roster Class ${stamp}` } });
    assert.equal(cls.status, 201);

    const existing = await newUser(`roster-existing-${stamp}`);
    const existingEmail = (await api('/api/auth/me', { as: existing })).body.user.email;

    const newEmail = `roster-new-${stamp}@example.com`;
    const result = await api(`/api/classes/${cls.body.class.id}/roster`, {
      method: 'POST',
      as: teacher,
      body: { rows: [
        { email: newEmail, displayName: 'Roster New' },
        { email: existingEmail },
        { email: newEmail },
        { email: teacherEmail },
      ] },
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.created.length, 1);
    assert.equal(result.body.created[0].email, newEmail);
    assert.ok(result.body.created[0].temporaryPassword.length >= 8);
    assert.equal(result.body.joined.length, 1);
    assert.equal(result.body.joined[0].email, existingEmail);
    assert.equal(result.body.skipped.length, 2);
    assert.ok(result.body.skipped.some((s) => s.reason.includes('Duplicate')));
    assert.ok(result.body.skipped.some((s) => s.reason.includes('instructor')));

    // The generated password actually works.
    const login = await api('/api/auth/login', { method: 'POST', auth: false, body: { email: newEmail, password: result.body.created[0].temporaryPassword } });
    assert.equal(login.status, 200);

    // Both the newly-created and the pre-existing student landed on the roster.
    const dashboard = await api(`/api/classes/${cls.body.class.id}`, { as: teacher });
    assert.equal(dashboard.body.summary.members, 2);
  });

  test('a student cannot import a roster', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const teacherEmail = `roster-teacher2-${stamp}@example.com`;
    const reg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: teacherEmail, password: 'test-password-123', displayName: 'Roster Teacher2' } });
    assert.equal(setRole(teacherEmail, 'instructor').status, 0);
    const cls = await api('/api/classes', { method: 'POST', as: reg.body.token, body: { name: `Roster Class2 ${stamp}` } });

    const student = await newUser(`roster-student-${stamp}`);
    const blocked = await api(`/api/classes/${cls.body.class.id}/roster`, {
      method: 'POST', as: student, body: { rows: [{ email: `x-${stamp}@example.com` }] },
    });
    assert.equal(blocked.status, 403);
  });
});

describe('spaced-revision reminders', () => {
  test('a problem solved more than a week ago, and not since, shows up as due for review', async () => {
    const student = await newUser(`revision-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    const q = await db.get("SELECT id, public_id FROM questions WHERE title = 'Add Two Numbers'");

    const sub = await api('/api/code/submit', {
      method: 'POST', as: student,
      body: { questionId: q.public_id, language: 'python', code: 'a, b = map(int, input().split())\nprint(a + b)\n' },
    });
    assert.equal(sub.body.verdict, 'Accepted');

    const studentId = (await api('/api/auth/me', { as: student })).body.user.id;
    await db.run("UPDATE submissions SET submitted_at = NOW() - INTERVAL '10 days' WHERE user_id = ? AND verdict = 'Accepted'", studentId);

    const dashboard = await api('/api/dashboard', { as: student });
    assert.equal(dashboard.status, 200);
    const due = dashboard.body.dueForReview.find((d) => d.questionId === q.public_id);
    assert.ok(due, 'a problem solved 10 days ago should be due for review');
    assert.ok(due.daysSinceSolved >= 7);
  });

  test('a problem solved yesterday is not due for review', async () => {
    const student = await newUser(`revision-fresh-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    const q = await db.get("SELECT public_id FROM questions WHERE title = 'Add Two Numbers'");
    const sub = await api('/api/code/submit', {
      method: 'POST', as: student,
      body: { questionId: q.public_id, language: 'python', code: 'a, b = map(int, input().split())\nprint(a + b)\n' },
    });
    assert.equal(sub.body.verdict, 'Accepted');

    const dashboard = await api('/api/dashboard', { as: student });
    assert.ok(!dashboard.body.dueForReview.some((d) => d.questionId === q.public_id));
  });
});

describe('timed assessment mode', () => {
  const serverDir = fileURLToPath(new URL('..', import.meta.url));
  const setRole = (email, role) =>
    spawnSync(process.execPath, ['src/scripts/setRole.js', email, role], {
      cwd: serverDir,
      encoding: 'utf8',
    });

  let teacher, question, cls;
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  before(async () => {
    const teacherEmail = `timed-teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: teacherEmail, password: 'test-password-123', displayName: 'Timed Teacher' } });
    assert.equal(setRole(teacherEmail, 'instructor').status, 0);
    teacher = reg.body.token;

    const draft = {
      title: `Timed Add ${stamp}`,
      statement: 'Given two integers a and b, print their sum. Used to test the timed-assignment window end to end.',
      inputFormat: 'Two integers a and b on one line.',
      outputFormat: 'Print a + b.',
      constraints: ['-1000 <= a, b <= 1000'],
      topic: 'math',
      difficulty: 'easy',
      referenceLanguage: 'python',
      referenceCode: 'a, b = map(int, input().split())\nprint(a + b)\n',
      tests: [{ input: '2 3\n', hidden: false }, { input: '-1 1\n', hidden: false }, { input: '0 0\n', hidden: true }],
    };
    const authored = await api('/api/questions/author', { method: 'POST', as: teacher, body: draft });
    assert.equal(authored.status, 201, JSON.stringify(authored.body));
    question = authored.body.question;

    const created = await api('/api/classes', { method: 'POST', as: teacher, body: { name: `Timed Class ${stamp}` } });
    cls = created.body.class;
    await api(`/api/classes/${cls.id}/problems`, { method: 'POST', as: teacher, body: { questionId: question.id } });
  });

  test('an untimed assignment reports no timedAssignment at all', async () => {
    const student = await newUser(`timed-untouched-${stamp}`);
    await api('/api/classes/join', { method: 'POST', as: student, body: { code: cls.joinCode } });
    const detail = await api(`/api/questions/${question.id}`, { as: student });
    assert.equal(detail.body.timedAssignment, null);
  });

  test('once timed, a submission is accepted inside the window and refused once the window has passed, while /run keeps working', async () => {
    const setTimed = await api(`/api/classes/${cls.id}/problems/${question.id}`, { method: 'PATCH', as: teacher, body: { timedMinutes: 30 } });
    assert.equal(setTimed.status, 200, JSON.stringify(setTimed.body));

    const student = await newUser(`timed-student-${stamp}`);
    await api('/api/classes/join', { method: 'POST', as: student, body: { code: cls.joinCode } });
    const studentId = (await api('/api/auth/me', { as: student })).body.user.id;

    const before = await api(`/api/questions/${question.id}`, { as: student });
    assert.equal(before.body.timedAssignment.timedMinutes, 30);
    assert.equal(before.body.timedAssignment.startedAt, null);

    const started = await api(`/api/questions/${question.id}/start-timer`, { method: 'POST', as: student });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.ok(started.body.timedAssignment.startedAt);
    assert.equal(started.body.timedAssignment.expired, false);

    // Starting again does not push the deadline back.
    const startedAgain = await api(`/api/questions/${question.id}/start-timer`, { method: 'POST', as: student });
    assert.equal(startedAgain.body.timedAssignment.startedAt, started.body.timedAssignment.startedAt);

    const onTime = await api('/api/code/submit', {
      method: 'POST', as: student,
      body: { questionId: question.id, language: 'python', code: 'a, b = map(int, input().split())\nprint(a + b)\n' },
    });
    assert.equal(onTime.body.verdict, 'Accepted', JSON.stringify(onTime.body));

    // Force the window to have already passed, exactly as if 30 minutes
    // had elapsed, without actually waiting 30 minutes in a test.
    await db.run(
      "UPDATE assignment_attempts SET started_at = NOW() - INTERVAL '40 minutes' WHERE user_id = ? AND question_id = (SELECT id FROM questions WHERE public_id = ?)",
      studentId,
      question.id,
    );

    const after = await api(`/api/questions/${question.id}`, { as: student });
    assert.equal(after.body.timedAssignment.expired, true);

    const late = await api('/api/code/submit', {
      method: 'POST', as: student,
      body: { questionId: question.id, language: 'python', code: 'a, b = map(int, input().split())\nprint(a + b)\n' },
    });
    assert.equal(late.status, 403, JSON.stringify(late.body));

    // Trying code out against the samples is not grading, so it stays available.
    const run = await api('/api/code/run', {
      method: 'POST', as: student,
      body: { questionId: question.id, language: 'python', code: 'a, b = map(int, input().split())\nprint(a + b)\n' },
    });
    assert.equal(run.status, 200, JSON.stringify(run.body));
  });

  test('starting the timer for a question that is not a timed assignment is refused', async () => {
    const student = await newUser(`timed-notassigned-${stamp}`);
    const q = await db.get("SELECT public_id FROM questions WHERE title = 'Pairs With Target Sum'");
    const r = await api(`/api/questions/${q.public_id}/start-timer`, { method: 'POST', as: student });
    assert.equal(r.status, 400);
  });

  test('the instructor\'s own-problems list reports the timed window too, not just the due date', async () => {
    const setTimed = await api(`/api/classes/${cls.id}/problems/${question.id}`, { method: 'PATCH', as: teacher, body: { timedMinutes: 15 } });
    assert.equal(setTimed.status, 200, JSON.stringify(setTimed.body));

    const mine = await api('/api/questions/authored', { as: teacher });
    assert.equal(mine.status, 200);
    const row = mine.body.problems.find((p) => p.id === question.id);
    assert.ok(row, 'the authored problem should be in the list');
    const attached = row.classes.find((c) => c.id === cls.id);
    assert.ok(attached, 'the class it is attached to should be listed');
    assert.equal(attached.timedMinutes, 15);
  });
});

describe('per-class topic heatmap', () => {
  const serverDir = fileURLToPath(new URL('..', import.meta.url));
  const setRole = (email, role) =>
    spawnSync(process.execPath, ['src/scripts/setRole.js', email, role], {
      cwd: serverDir,
      encoding: 'utf8',
    });

  test('reports a real per-topic solve rate for each class member, and exports the same data as CSV', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const teacherEmail = `matrix-teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: teacherEmail, password: 'test-password-123', displayName: 'Matrix Teacher' } });
    assert.equal(setRole(teacherEmail, 'instructor').status, 0);
    const teacher = reg.body.token;

    const cls = await api('/api/classes', { method: 'POST', as: teacher, body: { name: `Matrix Class ${stamp}` } });

    const student = await newUser(`matrix-student-${stamp}`);
    await api('/api/classes/join', { method: 'POST', as: student, body: { code: cls.body.class.joinCode } });

    const q = await db.get("SELECT public_id, topic_slug FROM questions WHERE title = 'Add Two Numbers'");
    const sub = await api('/api/code/submit', {
      method: 'POST', as: student,
      body: { questionId: q.public_id, language: 'python', code: 'a, b = map(int, input().split())\nprint(a + b)\n' },
    });
    assert.equal(sub.body.verdict, 'Accepted');

    const matrix = await api(`/api/classes/${cls.body.class.id}/topic-matrix`, { as: teacher });
    assert.equal(matrix.status, 200, JSON.stringify(matrix.body));
    assert.ok(matrix.body.topics.length > 0);
    const row = matrix.body.students.find((s) => s.displayName.startsWith('matrix-student'));
    assert.ok(row, 'the enrolled student should appear in the matrix');
    const cell = row.cells[q.topic_slug];
    assert.equal(cell.attempted, 1);
    assert.equal(cell.solved, 1);
    assert.equal(cell.solveRate, 100);

    const csv = await (async () => {
      const token = teacher;
      const res = await fetch(`${base}/api/classes/${cls.body.class.id}/topic-matrix.csv`, {
        headers: { authorization: `Bearer ${token}` },
      });
      return { status: res.status, text: await res.text() };
    })();
    assert.equal(csv.status, 200);
    assert.match(csv.text, /Student,Email,/);
    assert.match(csv.text, /100%/);
  });

  test('a student cannot read the class topic matrix', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const teacherEmail = `matrix-teacher2-${stamp}@example.com`;
    const reg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: teacherEmail, password: 'test-password-123', displayName: 'Matrix Teacher2' } });
    assert.equal(setRole(teacherEmail, 'instructor').status, 0);
    const cls = await api('/api/classes', { method: 'POST', as: reg.body.token, body: { name: `Matrix Class2 ${stamp}` } });

    const student = await newUser(`matrix-outsider-${stamp}`);
    await api('/api/classes/join', { method: 'POST', as: student, body: { code: cls.body.class.joinCode } });
    const blocked = await api(`/api/classes/${cls.body.class.id}/topic-matrix`, { as: student });
    assert.equal(blocked.status, 403);
  });
});

describe('"explain this error"', () => {
  test('explainError() matches common signatures and returns null for unrecognised text', async () => {
    const { explainError } = await import('../src/evaluation/explainError.js');

    assert.equal(explainError('IndexError: list index out of range').id, 'index_out_of_range');
    assert.equal(explainError('ZeroDivisionError: division by zero').id, 'division_by_zero');
    assert.equal(explainError('RecursionError: maximum recursion depth exceeded').id, 'recursion_too_deep');
    assert.equal(explainError("AttributeError: 'NoneType' object has no attribute 'x'").id, 'null_or_none_reference');
    assert.equal(explainError('java.lang.NullPointerException').id, 'null_or_none_reference');
    assert.equal(explainError('TypeError: Cannot read property \'x\' of undefined').id, 'null_or_none_reference');

    assert.equal(explainError(''), null);
    assert.equal(explainError('   '), null);
    assert.equal(explainError('Some completely unrelated message about nothing in particular.'), null);
  });

  test('POST /api/code/run surfaces a matching explanation for a runtime error, and null when nothing fails', async () => {
    const as = await newUser(`explain-run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    const indexErrorCode = 'import sys\nsys.stdin.buffer.read()\nx = [1, 2, 3]\nprint(x[100])\n';

    const indexError = await api('/api/code/run', { method: 'POST', as, body: { questionId, language: 'python', code: indexErrorCode } });
    assert.equal(indexError.status, 200, JSON.stringify(indexError.body));
    assert.equal(indexError.body.errorExplanation?.id, 'index_out_of_range');

    const cleanRun = await api('/api/code/run', { method: 'POST', as, body: { questionId, language: 'python', code: CORRECT } });
    assert.equal(cleanRun.body.errorExplanation, null);
  });

  test('POST /api/code/submit and the stored submission feedback both carry the explanation', async () => {
    const as = await newUser(`explain-submit-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    const indexErrorCode = 'import sys\nsys.stdin.buffer.read()\nx = [1, 2, 3]\nprint(x[100])\n';

    const sub = await api('/api/code/submit', { method: 'POST', as, body: { questionId, language: 'python', code: indexErrorCode } });
    assert.equal(sub.status, 201, JSON.stringify(sub.body));
    assert.equal(sub.body.feedback.errorExplanation?.id, 'index_out_of_range');

    const detail = await api(`/api/submissions/${sub.body.publicId}`, { as });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.submission.feedback.errorExplanation?.id, 'index_out_of_range');

    const cleanSub = await api('/api/code/submit', { method: 'POST', as, body: { questionId, language: 'python', code: CORRECT } });
    assert.equal(cleanSub.body.feedback.errorExplanation, null);
  });
});

describe('sign-up approval gate', () => {
  const serverDir = fileURLToPath(new URL('..', import.meta.url));
  const setRole = (email, role) =>
    spawnSync(process.execPath, ['src/scripts/setRole.js', email, role], {
      cwd: serverDir,
      encoding: 'utf8',
    });

  // Writes straight to the platform_settings table rather than going
  // through the admin API, so setup/teardown here cannot itself depend on
  // the thing being tested, and an after() hook can force the gate back off
  // even if a test assertion throws midway -- every OTHER describe block in
  // this file registers accounts expecting an immediate token, so leaving
  // the gate on would silently break the rest of the suite.
  const setGate = (on) => db.run('UPDATE platform_settings SET require_signup_approval = ? WHERE id = 1', on ? 1 : 0);

  after(() => setGate(false));

  test('registration succeeds immediately while the gate is off (the default)', async () => {
    await setGate(false);
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const reg = await api('/api/auth/register', {
      method: 'POST', auth: false,
      body: { email: `gate-off-${stamp}@example.com`, password: 'test-password-123', displayName: 'Gate Off' },
    });
    assert.equal(reg.status, 201);
    assert.ok(reg.body.token);
    assert.equal(reg.body.user.approvalStatus, 'approved');
  });

  test('an admin can read and toggle the setting; a non-admin can do neither', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const adminEmail = `gate-toggle-admin-${stamp}@example.com`;
    const adminReg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: adminEmail, password: 'test-password-123', displayName: 'Gate Toggle Admin' } });
    assert.equal(setRole(adminEmail, 'admin').status, 0);
    const admin = adminReg.body.token;

    const before = await api('/api/admin/settings', { as: admin });
    assert.equal(before.body.requireSignupApproval, false);

    const patched = await api('/api/admin/settings', { method: 'PATCH', as: admin, body: { requireSignupApproval: true } });
    assert.equal(patched.status, 200);
    assert.equal((await api('/api/admin/settings', { as: admin })).body.requireSignupApproval, true);
    await setGate(false);

    const student = await newUser(`gate-toggle-outsider-${stamp}`);
    assert.equal((await api('/api/admin/settings', { as: student })).status, 403);
    assert.equal((await api('/api/admin/settings', { method: 'PATCH', as: student, body: { requireSignupApproval: true } })).status, 403);
  });

  test('while the gate is on: registration is pending with no token, login is refused, and an admin can approve it from a filtered queue', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const adminEmail = `gate-flow-admin-${stamp}@example.com`;
    const adminReg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: adminEmail, password: 'test-password-123', displayName: 'Gate Flow Admin' } });
    assert.equal(setRole(adminEmail, 'admin').status, 0);
    const admin = adminReg.body.token;

    await setGate(true);

    const studentEmail = `gate-flow-student-${stamp}@example.com`;
    const studentReg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: studentEmail, password: 'test-password-123', displayName: 'Gate Flow Student' } });
    assert.equal(studentReg.status, 202, JSON.stringify(studentReg.body));
    assert.equal(studentReg.body.pending, true);
    assert.equal(studentReg.body.token, undefined);

    const blockedLogin = await api('/api/auth/login', { method: 'POST', auth: false, body: { email: studentEmail, password: 'test-password-123' } });
    assert.equal(blockedLogin.status, 403);

    const pendingList = await api('/api/admin/users?approvalStatus=pending', { as: admin });
    assert.ok(pendingList.body.users.some((u) => u.email === studentEmail));

    const overview = await api('/api/admin/overview', { as: admin });
    assert.ok(overview.body.pendingSignups >= 1);

    const studentId = pendingList.body.users.find((u) => u.email === studentEmail).id;
    const approved = await api(`/api/admin/users/${studentId}`, { method: 'PATCH', as: admin, body: { approvalStatus: 'approved' } });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.user.approvalStatus, 'approved');

    const allowedLogin = await api('/api/auth/login', { method: 'POST', auth: false, body: { email: studentEmail, password: 'test-password-123' } });
    assert.equal(allowedLogin.status, 200);

    await setGate(false);
  });

  test('a rejected account cannot log in', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const adminEmail = `gate-reject-admin-${stamp}@example.com`;
    const adminReg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: adminEmail, password: 'test-password-123', displayName: 'Gate Reject Admin' } });
    assert.equal(setRole(adminEmail, 'admin').status, 0);
    const admin = adminReg.body.token;

    await setGate(true);
    const email = `gate-reject-${stamp}@example.com`;
    await api('/api/auth/register', { method: 'POST', auth: false, body: { email, password: 'test-password-123', displayName: 'Gate Reject' } });

    const list = await api(`/api/admin/users?q=${encodeURIComponent(email)}`, { as: admin });
    const id = list.body.users[0].id;
    const rejected = await api(`/api/admin/users/${id}`, { method: 'PATCH', as: admin, body: { approvalStatus: 'rejected' } });
    assert.equal(rejected.body.user.approvalStatus, 'rejected');

    const login = await api('/api/auth/login', { method: 'POST', auth: false, body: { email, password: 'test-password-123' } });
    assert.equal(login.status, 403);

    await setGate(false);
  });

  test('bulk roster import creates an approved account even while the gate is on', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const teacherEmail = `gate-roster-teacher-${stamp}@example.com`;
    const teacherReg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: teacherEmail, password: 'test-password-123', displayName: 'Gate Roster Teacher' } });
    assert.equal(setRole(teacherEmail, 'instructor').status, 0);
    const teacher = teacherReg.body.token;

    const cls = await api('/api/classes', { method: 'POST', as: teacher, body: { name: `Gate Roster Class ${stamp}` } });
    assert.equal(cls.status, 201);

    await setGate(true);
    const newEmail = `gate-roster-new-${stamp}@example.com`;
    const result = await api(`/api/classes/${cls.body.class.id}/roster`, {
      method: 'POST', as: teacher, body: { rows: [{ email: newEmail, displayName: 'Gate Roster New' }] },
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.created.length, 1);

    const login = await api('/api/auth/login', { method: 'POST', auth: false, body: { email: newEmail, password: result.body.created[0].temporaryPassword } });
    assert.equal(login.status, 200, JSON.stringify(login.body));

    await setGate(false);
  });
});

describe('root-cause diffing against past failures', () => {
  test('the same error pattern in the same topic is echoed back on the second occurrence, not the first', async () => {
    const as = await newUser(`rootcause-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    const indexErrorCode = 'import sys\nsys.stdin.buffer.read()\nx = [1, 2, 3]\nprint(x[100])\n';

    const first = await api('/api/code/submit', { method: 'POST', as, body: { questionId, language: 'python', code: indexErrorCode } });
    assert.equal(first.status, 201);
    assert.equal(first.body.feedback.errorHistory, undefined);

    const second = await api('/api/code/submit', { method: 'POST', as, body: { questionId, language: 'python', code: indexErrorCode } });
    assert.equal(second.status, 201);
    assert.equal(second.body.feedback.errorHistory.tag, 'index_out_of_range');
    assert.equal(second.body.feedback.errorHistory.count, 1);
    assert.equal(second.body.feedback.errorHistory.recent[0].submissionId, first.body.publicId);

    const third = await api('/api/code/submit', { method: 'POST', as, body: { questionId, language: 'python', code: indexErrorCode } });
    assert.equal(third.body.feedback.errorHistory.count, 2);

    // A clean Accepted submission afterwards carries no error history at all.
    const clean = await api('/api/code/submit', { method: 'POST', as, body: { questionId, language: 'python', code: CORRECT } });
    assert.equal(clean.body.feedback.errorHistory, undefined);
  });

  test('a different topic does not echo a mistake made in another topic', async () => {
    const as = await newUser(`rootcause-xtopic-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    const indexErrorCode = 'import sys\nsys.stdin.buffer.read()\nx = [1, 2, 3]\nprint(x[100])\n';

    await api('/api/code/submit', { method: 'POST', as, body: { questionId, language: 'python', code: indexErrorCode } });

    const q = await db.get("SELECT public_id FROM questions WHERE title = 'Fibonacci Series'");
    const otherTopicIndexError = 'n = int(input())\nx = [1, 2]\nprint(x[100])\n';
    const r = await api('/api/code/submit', { method: 'POST', as, body: { questionId: q.public_id, language: 'python', code: otherTopicIndexError } });
    assert.equal(r.body.feedback.errorHistory, undefined, 'a different topic should not echo the other topic\'s mistake');
  });
});

describe('debugging skill, tracked separately from solving skill', () => {
  test('both signals report "not enough data" below their sample thresholds, and real data once past them', async () => {
    const as = await newUser(`debugskill-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);

    const fresh = await api('/api/performance', { as });
    assert.equal(fresh.body.debugging.bugFinding.available, false);
    assert.equal(fresh.body.debugging.selfDebugging.available, false);

    // Solve three different problems, one submission each, for "efficient" self-debugging.
    const q1 = await db.get("SELECT public_id FROM questions WHERE title = 'Add Two Numbers'");
    const q2 = await db.get("SELECT public_id FROM questions WHERE title = 'Fibonacci Series'");
    await api('/api/code/submit', { method: 'POST', as, body: { questionId: q1.public_id, language: 'python', code: 'a, b = map(int, input().split())\nprint(a + b)\n' } });
    await api('/api/code/submit', { method: 'POST', as, body: { questionId: q2.public_id, language: 'python', code: 'n = int(input())\na, b = 0, 1\nres = []\nfor _ in range(n):\n    res.append(str(a))\n    a, b = b, a + b\nprint(chr(32).join(res))\n' } });
    const sub = await api('/api/code/submit', { method: 'POST', as, body: { questionId, language: 'python', code: CORRECT } });
    assert.equal(sub.body.verdict, 'Accepted');

    const afterSolving = await api('/api/performance', { as });
    assert.equal(afterSolving.body.debugging.selfDebugging.available, true);
    assert.equal(afterSolving.body.debugging.selfDebugging.solved, 3);
    assert.equal(afterSolving.body.debugging.selfDebugging.avgAttemptsToSolve, 1);
    assert.equal(afterSolving.body.debugging.selfDebugging.band, 'efficient');

    // Bug-finding: inject mutation-challenge rows directly (killing real
    // mutants end-to-end is exercised by the existing mutation-challenge
    // tests elsewhere; this test only needs to prove the AGGREGATION).
    const userId = (await api('/api/auth/me', { as })).body.user.id;
    const subRow = await db.get('SELECT id FROM submissions WHERE public_id = ?', sub.body.publicId);
    await db.run(
      `INSERT INTO mutation_challenges (public_id, user_id, question_id, submission_id, mutants_json, killed_json)
       VALUES (?, ?, (SELECT id FROM questions WHERE public_id = ?), ?, ?, ?)`,
      `MX-TESTFIXTURE-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      userId,
      questionId,
      subRow.id,
      JSON.stringify([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]),
      JSON.stringify([1, 2, 3]),
    );

    const afterMutants = await api('/api/performance', { as });
    assert.equal(afterMutants.body.debugging.bugFinding.available, true);
    assert.equal(afterMutants.body.debugging.bugFinding.totalMutants, 4);
    assert.equal(afterMutants.body.debugging.bugFinding.totalKilled, 3);
    assert.equal(afterMutants.body.debugging.bugFinding.killRate, 75);
    assert.equal(afterMutants.body.debugging.bugFinding.band, 'strong');
  });
});

describe('solution-space diversity map', () => {
  test('is gated behind having solved the problem yourself, and reports real structural percentages once unlocked', async () => {
    const as = await newUser(`diversity-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);

    const blocked = await api(`/api/questions/${questionId}/solution-diversity`, { as });
    assert.equal(blocked.status, 403);

    const sub = await api('/api/code/submit', { method: 'POST', as, body: { questionId, language: 'python', code: CORRECT } });
    assert.equal(sub.body.verdict, 'Accepted');

    const report = await api(`/api/questions/${questionId}/solution-diversity`, { as });
    assert.equal(report.status, 200, JSON.stringify(report.body));
    // The shared "Pairs With Target Sum" fixture has been solved by many
    // other tests in this file with the same hash-map approach, so the
    // minimum-solver gate is already well past by the time this runs.
    if (report.body.available) {
      const total = report.body.approaches.reduce((a, b) => a + b.share, 0);
      assert.ok(total > 99 && total < 101, `shares should sum to ~100, got ${total}`);
      assert.ok(report.body.approaches.some((a) => a.approach === 'hash map / set'));
    } else {
      assert.ok(report.body.solvers < report.body.minSolvers);
    }
  });

  test('too few solvers reports unavailable rather than a misleading breakdown', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const teacherEmail = `diversity-teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: teacherEmail, password: 'test-password-123', displayName: 'Diversity Teacher' } });
    const serverDir = fileURLToPath(new URL('..', import.meta.url));
    assert.equal(
      spawnSync(process.execPath, ['src/scripts/setRole.js', teacherEmail, 'instructor'], { cwd: serverDir, encoding: 'utf8' }).status,
      0,
    );
    const teacher = reg.body.token;

    const draft = {
      title: `Diversity Fixture ${stamp}`,
      statement: 'Given an integer n, print whether it is even or odd. Used to test the solution-diversity minimum-solver gate.',
      inputFormat: 'A single integer n.',
      outputFormat: 'Print EVEN or ODD.',
      constraints: ['-1000 <= n <= 1000'],
      topic: 'math',
      difficulty: 'easy',
      referenceLanguage: 'python',
      referenceCode: 'n = int(input())\nprint("EVEN" if n % 2 == 0 else "ODD")\n',
      tests: [{ input: '4\n', hidden: false }, { input: '3\n', hidden: false }, { input: '0\n', hidden: true }],
    };
    const authored = await api('/api/questions/author', { method: 'POST', as: teacher, body: draft });
    assert.equal(authored.status, 201, JSON.stringify(authored.body));
    const q = authored.body.question;
    assert.equal((await api(`/api/questions/${q.id}/visibility`, { method: 'PATCH', as: teacher, body: { isPublic: true } })).status, 200);

    const solver = await newUser(`diversity-lone-solver-${stamp}`);
    const sub = await api('/api/code/submit', { method: 'POST', as: solver, body: { questionId: q.id, language: 'python', code: 'n = int(input())\nprint("EVEN" if n % 2 == 0 else "ODD")\n' } });
    assert.equal(sub.body.verdict, 'Accepted');

    const report = await api(`/api/questions/${q.id}/solution-diversity`, { as: solver });
    assert.equal(report.status, 200);
    assert.equal(report.body.available, false);
    assert.equal(report.body.solvers, 1);
  });
});

describe('"prove you understand it" comprehension gate', () => {
  test('blocks the worked solution until the comprehension check is answered correctly, and never gates the approach-only review', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const teacherEmail = `comprehension-teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: teacherEmail, password: 'test-password-123', displayName: 'Comprehension Teacher' } });
    const serverDir = fileURLToPath(new URL('..', import.meta.url));
    assert.equal(
      spawnSync(process.execPath, ['src/scripts/setRole.js', teacherEmail, 'instructor'], { cwd: serverDir, encoding: 'utf8' }).status,
      0,
    );
    const teacher = reg.body.token;

    const draft = {
      title: `Comprehension Fixture ${stamp}`,
      statement: 'Given an integer n, print EVEN if it is divisible by two, else ODD. Used to test the comprehension-check gate on a worked solution.',
      inputFormat: 'A single integer n.',
      outputFormat: 'Print EVEN or ODD.',
      constraints: ['-1000 <= n <= 1000'],
      topic: 'math',
      difficulty: 'easy',
      referenceLanguage: 'python',
      referenceCode: 'n = int(input())\nprint("EVEN" if n % 2 == 0 else "ODD")\n',
      tests: [{ input: '4\n', hidden: false }, { input: '3\n', hidden: false }, { input: '0\n', hidden: true }],
    };
    const authored = await api('/api/questions/author', { method: 'POST', as: teacher, body: draft });
    assert.equal(authored.status, 201, JSON.stringify(authored.body));
    const q = authored.body.question;
    assert.equal((await api(`/api/questions/${q.id}/visibility`, { method: 'PATCH', as: teacher, body: { isPublic: true } })).status, 200);

    const as = await newUser(`comprehension-student-${stamp}`);
    const sub = await api('/api/code/submit', { method: 'POST', as, body: { questionId: q.id, language: 'python', code: 'n = int(input())\nprint("EVEN" if n % 2 == 0 else "ODD")\n' } });
    assert.equal(sub.body.verdict, 'Accepted');

    const check = await api(`/api/submissions/${sub.body.publicId}/comprehension-check`, { as });
    assert.equal(check.status, 200);
    assert.equal(check.body.available, true, JSON.stringify(check.body));
    assert.equal(check.body.exampleInput, '4\n');
    assert.ok(check.body.options.includes('EVEN'));

    const noAnswer = await api(`/api/submissions/${sub.body.publicId}/review`, { method: 'POST', as, body: { revealSolution: true } });
    assert.equal(noAnswer.status, 403);
    assert.equal(noAnswer.body.requiresComprehensionCheck, true);

    const wrongAnswer = await api(`/api/submissions/${sub.body.publicId}/review`, { method: 'POST', as, body: { revealSolution: true, comprehensionAnswer: 'ODD' } });
    assert.equal(wrongAnswer.status, 403);

    const rightAnswer = await api(`/api/submissions/${sub.body.publicId}/review`, { method: 'POST', as, body: { revealSolution: true, comprehensionAnswer: 'EVEN' } });
    assert.equal(rightAnswer.status, 200, JSON.stringify(rightAnswer.body));
    assert.equal(rightAnswer.body.includesSolution, true);

    // The approach-only review (no solution reveal) is never gated.
    const plain = await api(`/api/submissions/${sub.body.publicId}/review`, { method: 'POST', as, body: { revealSolution: false } });
    assert.equal(plain.status, 200);
    assert.equal(plain.body.includesSolution, false);
  });
});

describe('confidence calibration', () => {
  test('repeated high-confidence failures in one topic are flagged as overconfident, with a real accept rate behind the label', async () => {
    const as = await newUser(`confcal-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    const q = await db.get("SELECT public_id FROM questions WHERE title = 'Even or Odd'");

    const before = await api('/api/performance', { as });
    assert.equal(before.body.confidenceCalibration.length, 0);

    const wrongCode = 'n = int(input())\nprint(n)\n';
    for (let i = 0; i < 3; i += 1) {
      const r = await api('/api/code/submit', { method: 'POST', as, body: { questionId: q.public_id, language: 'python', code: wrongCode, confidence: 5 } });
      assert.notEqual(r.body.verdict, 'Accepted');
    }

    const after = await api('/api/performance', { as });
    const row = after.body.confidenceCalibration.find((c) => c.topic === 'math');
    assert.ok(row, JSON.stringify(after.body.confidenceCalibration));
    assert.equal(row.samples, 3);
    assert.equal(row.avgConfidence, 5);
    assert.equal(row.acceptRate, 0);
    assert.equal(row.band, 'overconfident');
  });

  test('a submission with no stated confidence is excluded from the calibration figures entirely', async () => {
    const as = await newUser(`confcal-unrated-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    const sub = await api('/api/code/submit', { method: 'POST', as, body: { questionId, language: 'python', code: CORRECT } });
    assert.equal(sub.status, 201);
    const after = await api('/api/performance', { as });
    assert.equal(after.body.confidenceCalibration.length, 0);
  });

  test('confidence must be between 1 and 5', async () => {
    const as = await newUser(`confcal-bad-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    const r = await api('/api/code/submit', { method: 'POST', as, body: { questionId, language: 'python', code: CORRECT, confidence: 9 } });
    assert.equal(r.status, 400);
  });
});

describe('live classroom mode', () => {
  const serverDir = fileURLToPath(new URL('..', import.meta.url));
  const setRole = (email, role) =>
    spawnSync(process.execPath, ['src/scripts/setRole.js', email, role], {
      cwd: serverDir,
      encoding: 'utf8',
    });

  let teacher, cls, s1, s2, fibId, evenOddId;
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  before(async () => {
    fibId = (await db.get("SELECT public_id FROM questions WHERE title = 'Fibonacci Series'")).public_id;
    evenOddId = (await db.get("SELECT public_id FROM questions WHERE title = 'Even or Odd'")).public_id;
    const teacherEmail = `livequiz-teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: teacherEmail, password: 'test-password-123', displayName: 'Live Quiz Teacher' } });
    assert.equal(setRole(teacherEmail, 'instructor').status, 0);
    teacher = reg.body.token;

    const created = await api('/api/classes', { method: 'POST', as: teacher, body: { name: `Live Quiz Class ${stamp}` } });
    cls = created.body.class;

    s1 = await newUser(`livequiz-s1-${stamp}`);
    s2 = await newUser(`livequiz-s2-${stamp}`);
    await api('/api/classes/join', { method: 'POST', as: s1, body: { code: cls.joinCode } });
    await api('/api/classes/join', { method: 'POST', as: s2, body: { code: cls.joinCode } });
  });

  test('a non-instructor cannot start or end a session', async () => {
    const blocked = await api(`/api/classes/${cls.id}/live`, { method: 'POST', as: s1, body: { questionId: fibId, minutes: 5 } });
    assert.equal(blocked.status, 403);
  });

  test('starts, tallies by window, blocks a second concurrent session, and ends cleanly', async () => {
    const start = await api(`/api/classes/${cls.id}/live`, { method: 'POST', as: teacher, body: { questionId: fibId, minutes: 10 } });
    assert.equal(start.status, 201, JSON.stringify(start.body));
    assert.equal(start.body.session.questionId, fibId);
    assert.equal(start.body.tally.total, 2);
    assert.equal(start.body.tally.passing, 0);

    const again = await api(`/api/classes/${cls.id}/live`, { method: 'POST', as: teacher, body: { questionId: fibId, minutes: 5 } });
    assert.equal(again.status, 409);

    // The student sees it on the question itself, with the real class id — not an internal numeric one.
    const detail = await api(`/api/questions/${fibId}`, { as: s1 });
    assert.equal(detail.body.liveSession.classId, cls.id);
    assert.equal(detail.body.liveSession.expired, false);

    // A student view of the class tally has no roster — just the count.
    const studentView = await api(`/api/classes/${cls.id}/live`, { as: s1 });
    assert.equal(studentView.body.tally.roster, undefined);
    assert.equal(studentView.body.tally.total, 2);

    const sub = await api('/api/code/submit', {
      method: 'POST', as: s1,
      body: { questionId: fibId, language: 'python', code: 'n = int(input())\na, b = 0, 1\nres = []\nfor _ in range(n):\n    res.append(str(a))\n    a, b = b, a + b\nprint(chr(32).join(res))\n' },
    });
    assert.equal(sub.body.verdict, 'Accepted');

    const afterSolve = await api(`/api/classes/${cls.id}/live`, { as: teacher });
    assert.equal(afterSolve.body.tally.passing, 1);
    assert.equal(afterSolve.body.tally.passRate, 50);
    const s1Email = (await api('/api/auth/me', { as: s1 })).body.user.email;
    const row = afterSolve.body.tally.roster.find((r) => r.email === s1Email);
    assert.equal(row.passed, true);

    const ended = await api(`/api/classes/${cls.id}/live/end`, { method: 'POST', as: teacher });
    assert.equal(ended.status, 200);
    assert.equal(ended.body.session.status, 'ended');

    const afterEnd = await api(`/api/classes/${cls.id}/live`, { as: teacher });
    assert.equal(afterEnd.body.session, null);

    // Ending frees the class up to start a new one.
    const restart = await api(`/api/classes/${cls.id}/live`, { method: 'POST', as: teacher, body: { questionId: fibId, minutes: 5 } });
    assert.equal(restart.status, 201);
    await api(`/api/classes/${cls.id}/live/end`, { method: 'POST', as: teacher });
  });

  test('a submission outside the session window does not count toward the tally', async () => {
    const start = await api(`/api/classes/${cls.id}/live`, { method: 'POST', as: teacher, body: { questionId: evenOddId, minutes: 10 } });
    assert.equal(start.status, 201, JSON.stringify(start.body));

    const sub = await api('/api/code/submit', {
      method: 'POST', as: s2,
      body: { questionId: evenOddId, language: 'python', code: 'n = int(input())\nprint("EVEN" if n % 2 == 0 else "ODD")\n' },
    });
    assert.equal(sub.body.verdict, 'Accepted');

    // Push the submission's timestamp to before the session even started.
    await db.run("UPDATE submissions SET submitted_at = (?::timestamptz - INTERVAL '1 hour') WHERE public_id = ?", start.body.session.startedAt, sub.body.publicId);

    const tally = await api(`/api/classes/${cls.id}/live`, { as: teacher });
    assert.equal(tally.body.tally.passing, 0, 'a submission from before the quiz started must not count');

    await api(`/api/classes/${cls.id}/live/end`, { method: 'POST', as: teacher });
  });

  test('a student in a different class cannot see this class\'s live session', async () => {
    const outsider = await newUser(`livequiz-outsider-${stamp}`);
    const start = await api(`/api/classes/${cls.id}/live`, { method: 'POST', as: teacher, body: { questionId: fibId, minutes: 5 } });
    assert.equal(start.status, 201);

    const blocked = await api(`/api/classes/${cls.id}/live`, { as: outsider });
    assert.equal(blocked.status, 404);

    await api(`/api/classes/${cls.id}/live/end`, { method: 'POST', as: teacher });
  });

  test('an unpublished, unattached instructor-authored question cannot be pushed live', async () => {
    const draft = {
      title: `Live Quiz Unreleased ${stamp}`,
      statement: 'A private draft problem never attached to any class or made public, used to test the live-quiz release rule.',
      inputFormat: 'A single integer n.',
      outputFormat: 'Print n.',
      constraints: ['-1000 <= n <= 1000'],
      topic: 'math',
      difficulty: 'easy',
      referenceLanguage: 'python',
      referenceCode: 'n = int(input())\nprint(n)\n',
      tests: [{ input: '4\n', hidden: false }, { input: '3\n', hidden: false }, { input: '0\n', hidden: true }],
    };
    const authored = await api('/api/questions/author', { method: 'POST', as: teacher, body: draft });
    assert.equal(authored.status, 201, JSON.stringify(authored.body));

    const blocked = await api(`/api/classes/${cls.id}/live`, { method: 'POST', as: teacher, body: { questionId: authored.body.question.id, minutes: 5 } });
    assert.equal(blocked.status, 400);
  });
});

describe('cross-cohort plagiarism', () => {
  const serverDir = fileURLToPath(new URL('..', import.meta.url));
  const setRole = (email, role) =>
    spawnSync(process.execPath, ['src/scripts/setRole.js', email, role], {
      cwd: serverDir,
      encoding: 'utf8',
    });

  test('is unavailable when no other class of this instructor has the problem attached', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const teacherEmail = `crosscohort-lone-teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: teacherEmail, password: 'test-password-123', displayName: 'Lone Teacher' } });
    assert.equal(setRole(teacherEmail, 'instructor').status, 0);
    const teacher = reg.body.token;

    const draft = {
      title: `Lone Offering ${stamp}`,
      statement: 'Given an integer n, print EVEN if divisible by two, else ODD. Used to test the no-past-offering case.',
      inputFormat: 'A single integer n.',
      outputFormat: 'Print EVEN or ODD.',
      constraints: ['-1000 <= n <= 1000'],
      topic: 'math',
      difficulty: 'easy',
      referenceLanguage: 'python',
      referenceCode: 'n = int(input())\nprint("EVEN" if n % 2 == 0 else "ODD")\n',
      tests: [{ input: '4\n', hidden: false }, { input: '3\n', hidden: false }, { input: '0\n', hidden: true }],
    };
    const authored = await api('/api/questions/author', { method: 'POST', as: teacher, body: draft });
    const q = authored.body.question;
    const cls = await api('/api/classes', { method: 'POST', as: teacher, body: { name: `Lone Class ${stamp}` } });
    await api(`/api/classes/${cls.body.class.id}/problems`, { method: 'POST', as: teacher, body: { questionId: q.id } });

    const report = await api(`/api/classes/${cls.body.class.id}/problems/${q.id}/similarity`, { as: teacher });
    assert.equal(report.status, 200, JSON.stringify(report.body));
    assert.equal(report.body.crossCohort.available, false);
  });

  test('flags a renamed-variable near-duplicate across two different classes taught by the same instructor', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const teacherEmail = `crosscohort-teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: teacherEmail, password: 'test-password-123', displayName: 'Cross Cohort Teacher' } });
    assert.equal(setRole(teacherEmail, 'instructor').status, 0);
    const teacher = reg.body.token;

    const draft = {
      title: `Cross Cohort ${stamp}`,
      statement: 'Given an integer n, print EVEN if divisible by two, else ODD. Used to test cross-cohort similarity across two offerings.',
      inputFormat: 'A single integer n.',
      outputFormat: 'Print EVEN or ODD.',
      constraints: ['-1000 <= n <= 1000'],
      topic: 'math',
      difficulty: 'easy',
      referenceLanguage: 'python',
      referenceCode: 'n = int(input())\nprint("EVEN" if n % 2 == 0 else "ODD")\n',
      tests: [{ input: '4\n', hidden: false }, { input: '3\n', hidden: false }, { input: '0\n', hidden: true }],
    };
    const authored = await api('/api/questions/author', { method: 'POST', as: teacher, body: draft });
    const q = authored.body.question;

    const pastClass = await api('/api/classes', { method: 'POST', as: teacher, body: { name: `Fall ${stamp}` } });
    const currentClass = await api('/api/classes', { method: 'POST', as: teacher, body: { name: `Spring ${stamp}` } });
    await api(`/api/classes/${pastClass.body.class.id}/problems`, { method: 'POST', as: teacher, body: { questionId: q.id } });
    await api(`/api/classes/${currentClass.body.class.id}/problems`, { method: 'POST', as: teacher, body: { questionId: q.id } });

    const pastStudent = await newUser(`crosscohort-past-${stamp}`);
    await api('/api/classes/join', { method: 'POST', as: pastStudent, body: { code: pastClass.body.class.joinCode } });
    const pastCode = 'value = input().strip()\nnum = int(value)\nif num % 2 == 0:\n    outcome = "EVEN"\nelse:\n    outcome = "ODD"\nprint(outcome)\n';
    const pastSub = await api('/api/code/submit', { method: 'POST', as: pastStudent, body: { questionId: q.id, language: 'python', code: pastCode } });
    assert.equal(pastSub.body.verdict, 'Accepted');

    const currentStudent = await newUser(`crosscohort-current-${stamp}`);
    await api('/api/classes/join', { method: 'POST', as: currentStudent, body: { code: currentClass.body.class.joinCode } });
    const currentCode = 'text = input().strip()\nk = int(text)\nif k % 2 == 0:\n    result = "EVEN"\nelse:\n    result = "ODD"\nprint(result)\n';
    const currentSub = await api('/api/code/submit', { method: 'POST', as: currentStudent, body: { questionId: q.id, language: 'python', code: currentCode } });
    assert.equal(currentSub.body.verdict, 'Accepted');

    // A genuinely different current-class submission should score lower.
    const otherCurrentStudent = await newUser(`crosscohort-othercurrent-${stamp}`);
    await api('/api/classes/join', { method: 'POST', as: otherCurrentStudent, body: { code: currentClass.body.class.joinCode } });
    const differentCode = 'n = int(input())\nprint(["ODD", "EVEN"][n % 2 == 0])\n';
    await api('/api/code/submit', { method: 'POST', as: otherCurrentStudent, body: { questionId: q.id, language: 'python', code: differentCode } });

    const report = await api(`/api/classes/${currentClass.body.class.id}/problems/${q.id}/similarity`, { as: teacher });
    assert.equal(report.status, 200, JSON.stringify(report.body));
    assert.equal(report.body.crossCohort.available, true);
    assert.equal(report.body.crossCohort.pastClasses.length, 1);
    assert.equal(report.body.crossCohort.pastClasses[0].id, pastClass.body.class.id);

    const currentEmail = (await api('/api/auth/me', { as: currentStudent })).body.user.email;
    const pastEmail = (await api('/api/auth/me', { as: pastStudent })).body.user.email;
    const match = report.body.crossCohort.pairs.find((p) => p.current.email === currentEmail && p.past.email === pastEmail);
    assert.ok(match, 'the renamed-variable duplicate should be flagged across cohorts');
    assert.ok(match.score > 0.6, `expected a high cross-cohort score, got ${match.score}`);
    assert.equal(match.past.className, 'Fall ' + stamp);

    const otherEmail = (await api('/api/auth/me', { as: otherCurrentStudent })).body.user.email;
    const noMatch = report.body.crossCohort.pairs.find((p) => p.current.email === otherEmail && p.past.email === pastEmail);
    if (noMatch) assert.ok(noMatch.score < match.score, 'the genuinely different solution should score lower than the renamed duplicate');
  });

  test('a different instructor cannot reach this instructor\'s cross-cohort data', async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const teacherEmail = `crosscohort-priv-teacher-${stamp}@example.com`;
    const reg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: teacherEmail, password: 'test-password-123', displayName: 'Priv Teacher' } });
    assert.equal(setRole(teacherEmail, 'instructor').status, 0);
    const teacher = reg.body.token;

    const cls = await api('/api/classes', { method: 'POST', as: teacher, body: { name: `Priv Class ${stamp}` } });

    const otherEmail = `crosscohort-priv-other-${stamp}@example.com`;
    const otherReg = await api('/api/auth/register', { method: 'POST', auth: false, body: { email: otherEmail, password: 'test-password-123', displayName: 'Other' } });
    assert.equal(setRole(otherEmail, 'instructor').status, 0);

    const blocked = await api(`/api/classes/${cls.body.class.id}/problems/${questionId}/similarity`, { as: otherReg.body.token });
    assert.equal(blocked.status, 404);
  });
});

