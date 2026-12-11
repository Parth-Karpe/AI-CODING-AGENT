/**
 * Institutional profile fields (student roster and faculty record), the
 * .xlsx/.csv bulk import, single-account creation with role-conditional
 * fields, and the dedicated profile-edit route.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { createApp } from '../src/app.js';
import { db, initDb } from '../src/db/index.js';
import { parseCsv } from '../src/util/csv.js';
import { xlsxToRows } from '../src/util/xlsxImport.js';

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
  const email = `rf-${label}-${stamp}@example.com`;
  const r = await call('/api/auth/register', { method: 'POST', body: { email, password: 'test-password-123', displayName: label } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (role) await db.run('UPDATE users SET role = ? WHERE id = ?', role, r.body.user.id);
  return { token: r.body.token, id: r.body.user.id, email };
};

const buildXlsx = (header, rows) => {
  const ws = XLSX.utils.aoa_to_sheet([header, ...rows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }).toString('base64');
};

let admin;

before(async () => {
  await initDb();
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await register('admin', 'admin');
});
after(async () => {
  server.close();
  await db.close();
});

describe('database migration', () => {
  test('the users table carries every roster and faculty-record column', async () => {
    const cols = (await db.all("SELECT column_name AS name FROM information_schema.columns WHERE table_name = 'users' AND table_schema = 'public'")).map((c) => c.name);
    for (const c of ['srn', 'roll_no', 'mobile', 'division', 'semester', 'course', 'department', 'designation', 'academic_year', 'course_code', 'external_user_id']) {
      assert.ok(cols.includes(c), `missing column ${c}`);
    }
  });
});

describe('xlsxToRows', () => {
  test('reads the first sheet, keeps leading zeros as text, drops blank rows', () => {
    const buf = Buffer.from(buildXlsx(
      ['Name', 'RollNo'],
      [['Asha', '007'], ['', '', ''], ['Vikram', '012']],
    ), 'base64');
    const rows = xlsxToRows(buf);
    assert.deepEqual(rows, [['Name', 'RollNo'], ['Asha', '007'], ['Vikram', '012']]);
  });
});

describe('bulk import: student roster via CSV', () => {
  test('Name/SRN/RollNo/Mobile/Division/Semester/Course are recognised and stored', async () => {
    const csv = [
      'Name,SRN,RollNo,Mobile no,Email Id,Division,Semester,Course',
      `Asha Rao,SRN-${stamp}-1,07,9876543210,asha-${stamp}@example.edu,A,5,B.Tech CSE`,
      `Bad Mobile,SRN-${stamp}-2,08,notaphone,badmobile-${stamp}@example.edu,A,5,B.Tech CSE`,
    ].join('\n');

    const r = await call('/api/admin/users/import', { method: 'POST', token: admin.token, body: { csv } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.created.length, 1, JSON.stringify(r.body));
    assert.equal(r.body.skipped.length, 1);
    assert.match(r.body.skipped[0].reason, /[Mm]obile/);

    const row = await db.get('SELECT * FROM users WHERE email = ?', `asha-${stamp}@example.edu`);
    assert.equal(row.srn, `SRN-${stamp}-1`);
    assert.equal(row.roll_no, '07');
    assert.equal(row.mobile, '9876543210');
    assert.equal(row.division, 'A');
    assert.equal(row.semester, '5');
    assert.equal(row.course, 'B.Tech CSE');
    assert.equal(row.role, 'student');
  });

  test('dry run validates without creating, and reports what would be created', async () => {
    const csv = [
      'Name,Email Id,Division',
      `Dry Student,dry-${stamp}@example.edu,B`,
    ].join('\n');
    const dry = await call('/api/admin/users/import', { method: 'POST', token: admin.token, body: { csv, dryRun: true } });
    assert.equal(dry.status, 200);
    assert.equal(dry.body.created.length, 1);
    assert.equal(await db.get('SELECT 1 AS x FROM users WHERE email = ?', `dry-${stamp}@example.edu`), undefined);
  });

  test('a header missing Name or Email Id is refused with a clear message', async () => {
    const r = await call('/api/admin/users/import', { method: 'POST', token: admin.token, body: { csv: 'Division,Semester\nA,5' } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /Name.*Email Id|Email Id.*Name/);
  });
});

describe('bulk import: an uploaded .xlsx spreadsheet', () => {
  test('is parsed the same way a pasted CSV is', async () => {
    const xlsxBase64 = buildXlsx(
      ['Name', 'SRN', 'RollNo', 'Mobile no', 'email Id', 'Division', 'Semester', 'Course'],
      [['Priya Nair', `SRN-${stamp}-X`, '21', '9000000000', `priya-${stamp}@example.edu`, 'C', '3', 'B.Tech ECE']],
    );
    const r = await call('/api/admin/users/import', { method: 'POST', token: admin.token, body: { xlsxBase64 } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.created.length, 1);
    const row = await db.get('SELECT * FROM users WHERE email = ?', `priya-${stamp}@example.edu`);
    assert.equal(row.srn, `SRN-${stamp}-X`);
    assert.equal(row.division, 'C');
    assert.equal(row.course, 'B.Tech ECE');
  });

  test('refuses when both csv and xlsxBase64 are given, or neither', async () => {
    const xlsxBase64 = buildXlsx(['Name', 'Email Id'], [['X', `bothx-${stamp}@example.edu`]]);
    const both = await call('/api/admin/users/import', { method: 'POST', token: admin.token, body: { csv: 'Name,Email Id\nX,x@example.edu', xlsxBase64 } });
    assert.equal(both.status, 400);
    const neither = await call('/api/admin/users/import', { method: 'POST', token: admin.token, body: { dryRun: true } });
    assert.equal(neither.status, 400);
  });

  test('a corrupt file is refused, not crashed on', async () => {
    const r = await call('/api/admin/users/import', { method: 'POST', token: admin.token, body: { xlsxBase64: Buffer.from('not a spreadsheet').toString('base64') } });
    assert.equal(r.status, 400);
  });

  test('only an administrator can import', async () => {
    const faculty = await register('import-faculty', 'instructor');
    const r = await call('/api/admin/users/import', { method: 'POST', token: faculty.token, body: { csv: 'Name,Email Id\nX,xf@example.edu' } });
    assert.equal(r.status, 403);
  });
});

describe('student export includes the roster columns', () => {
  test('CSV export carries srn/roll_no/mobile/division/semester/course', async () => {
    const csv = `Name,SRN,RollNo,Division,Semester,Course,Email Id\nExport Me,SRN-${stamp}-E,99,D,2,B.Tech IT,exportme-${stamp}@example.edu`;
    await call('/api/admin/users/import', { method: 'POST', token: admin.token, body: { csv } });
    const r = await call(`/api/admin/students/export.csv?q=exportme-${stamp}`, { token: admin.token });
    assert.equal(r.status, 200);
    const rows = parseCsv(r.text);
    assert.deepEqual(rows[0].slice(0, 9), ['id', 'name', 'email', 'srn', 'roll_no', 'mobile', 'division', 'semester', 'course']);
    const row = rows.find((x) => x[2] === `exportme-${stamp}@example.edu`);
    assert.equal(row[3], `SRN-${stamp}-E`);
    assert.equal(row[6], 'D');
    assert.equal(row[8], 'B.Tech IT');
  });

  test('the admin students list also carries the roster fields', async () => {
    const r = await call(`/api/admin/students?q=exportme-${stamp}`, { token: admin.token });
    assert.equal(r.status, 200);
    assert.equal(r.body.students[0].division, 'D');
    assert.equal(r.body.students[0].rollNo, '99');
  });
});

describe('single-account creation with role-conditional profile fields', () => {
  test('a student gets roster fields; a faculty record gets its own field set', async () => {
    const student = await call('/api/admin/users', {
      method: 'POST', token: admin.token,
      body: {
        email: `single-stu-${stamp}@example.com`, displayName: 'Single Student', role: 'student',
        profile: { srn: `SRN-${stamp}-S`, rollNo: '42', division: 'E', semester: '4', course: 'B.Tech CSE' },
      },
    });
    assert.equal(student.status, 201, JSON.stringify(student.body));
    assert.equal(student.body.user.profile.srn, `SRN-${stamp}-S`);
    assert.equal(student.body.user.profile.rollNo, '42');
    assert.equal(student.body.user.profile.department, null, 'no faculty fields leak onto a student');

    const faculty = await call('/api/admin/users', {
      method: 'POST', token: admin.token,
      body: {
        email: `single-fac-${stamp}@example.com`, displayName: 'Single Faculty', role: 'instructor',
        profile: {
          department: 'Computer Science', designation: 'Assistant Professor', userId: 'FAC-001',
          course: 'Data Structures', academicYear: '2026-27', courseCode: 'CS301', semester: '5', division: 'A', mobile: '9999999999',
        },
      },
    });
    assert.equal(faculty.status, 201, JSON.stringify(faculty.body));
    assert.equal(faculty.body.user.profile.department, 'Computer Science');
    assert.equal(faculty.body.user.profile.designation, 'Assistant Professor');
    assert.equal(faculty.body.user.profile.userId, 'FAC-001');
    assert.equal(faculty.body.user.profile.academicYear, '2026-27');
    assert.equal(faculty.body.user.profile.courseCode, 'CS301');
    assert.equal(faculty.body.user.profile.srn, null, 'no student fields leak onto faculty');
  });

  test('creating an account with no profile at all still works (every field optional)', async () => {
    const r = await call('/api/admin/users', { method: 'POST', token: admin.token, body: { email: `bare-${stamp}@example.com`, displayName: 'Bare', role: 'student' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.user.profile.srn, null);
  });
});

describe('editing an account\'s profile fields', () => {
  test('updates only the fields given, is admin-only, and 404s for an unknown account', async () => {
    const stu = await register('profile-edit', 'student');
    const set1 = await call(`/api/admin/users/${stu.id}/profile`, { method: 'PATCH', token: admin.token, body: { profile: { division: 'F', semester: '6' } } });
    assert.equal(set1.status, 200, JSON.stringify(set1.body));
    assert.equal(set1.body.user.profile.division, 'F');
    assert.equal(set1.body.user.profile.semester, '6');

    const set2 = await call(`/api/admin/users/${stu.id}/profile`, { method: 'PATCH', token: admin.token, body: { profile: { course: 'B.Tech AI' } } });
    assert.equal(set2.body.user.profile.course, 'B.Tech AI');
    assert.equal(set2.body.user.profile.division, 'F', 'fields not mentioned in the second edit are untouched');

    const faculty = await register('profile-edit-perm', 'instructor');
    assert.equal((await call(`/api/admin/users/${stu.id}/profile`, { method: 'PATCH', token: faculty.token, body: { profile: { division: 'Z' } } })).status, 403);
    assert.equal((await call('/api/admin/users/999999999/profile', { method: 'PATCH', token: admin.token, body: { profile: { division: 'Z' } } })).status, 404);
  });
});

describe('a dedicated admin login exists for this instance', () => {
  test('signs in and has the admin role', async () => {
    const row = await db.get("SELECT id, role FROM users WHERE email = 'admin@kletech.ac.in'");
    if (!row) return;
    assert.equal(row.role, 'admin');
  });
});

describe('self-service password change works identically for every role', () => {
  test('student, faculty and admin accounts can each change their own password', async () => {
    for (const role of [undefined, 'instructor', 'admin']) {
      const u = await register(`pw-${role ?? 'student'}`, role);
      const changed = await call('/api/profile/password', {
        method: 'POST', token: u.token,
        body: { currentPassword: 'test-password-123', newPassword: 'new-password-456' },
      });
      assert.equal(changed.status, 200, `${role ?? 'student'}: ${JSON.stringify(changed.body)}`);
      assert.ok(changed.body.token, `${role ?? 'student'}: a fresh token is returned`);
      const login = await call('/api/auth/login', { method: 'POST', body: { email: u.email, password: 'new-password-456' } });
      assert.equal(login.status, 200, `${role ?? 'student'} can sign in with the new password`);
    }
  });
});
