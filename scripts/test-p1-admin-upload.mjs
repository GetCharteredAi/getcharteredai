/**
 * Regression tests for netlify/functions/p1-admin-upload.js
 * No real Blobs, no real email (RESEND_API_KEY unset → logs only).
 * No changes to the upload endpoint itself.
 */

import { createRequire } from 'module';
import path   from 'path';
import { fileURLToPath } from 'url';
import assert from 'assert';
import crypto from 'crypto';

const __dirname  = path.dirname(fileURLToPath(import.meta.url));
const require    = createRequire(import.meta.url);

const FUNC_PATH  = path.resolve(__dirname, '../netlify/functions/p1-admin-upload.js');
const BLOBS_PATH = require.resolve('@netlify/blobs');

// ── Mock store factory ─────────────────────────────────────────────────────────

function createMockBlobs(storage) {
  return {
    getStore: (nameOrOpts) => {
      const name = typeof nameOrOpts === 'string' ? nameOrOpts : nameOrOpts.name;
      return {
        setJSON: async (key, val) => {
          storage[`${name}::${key}`] = JSON.parse(JSON.stringify(val));
          return { modified: true };
        },
        get: async (key) => {
          const k = `${name}::${key}`;
          return k in storage ? JSON.parse(JSON.stringify(storage[k])) : null;
        }
      };
    }
  };
}

function loadHandler(storage) {
  delete require.cache[FUNC_PATH];
  require.cache[BLOBS_PATH] = {
    id: BLOBS_PATH, filename: BLOBS_PATH, loaded: true,
    exports: createMockBlobs(storage)
  };
  process.env.JWT_SECRET            = 'test-secret';
  process.env.P1_ADMIN_SECRET       = 'admin-secret-local';
  process.env.P1_STORE_PREFIX       = '';
  process.env.NETLIFY_BLOBS_CONTEXT = 'dummy';
  delete process.env.RESEND_API_KEY;  // ensure no real emails
  return require(FUNC_PATH).handler;
}

function post(storage, body) {
  return loadHandler(storage)({ httpMethod: 'POST', body: JSON.stringify(body) });
}

// ── CSV helpers ────────────────────────────────────────────────────────────────

const VALID_CSV_SINGLE = [
  'candidateemail,manageremail,employeremail,employmenttype,discipline,employmentstartdate,firmname',
  'candidate@test.local,manager@test.local,employer@test.local,graduate,Building Surveying,2023-01-15,Test Firm Ltd'
].join('\n');

const VALID_CSV_MULTI = [
  'candidateemail,manageremail,employeremail,employmenttype,discipline,employmentstartdate,firmname',
  'candidate1@test.local,manager@test.local,employer@test.local,graduate,Building Surveying,2023-01-15,Test Firm Ltd',
  'candidate2@test.local,manager@test.local,employer@test.local,apprentice,Quantity Surveying,2022-06-01,Test Firm Ltd'
].join('\n');

const SECRET = 'admin-secret-local';

// ── Test runner ────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

function test(name, fn) {
  const result = fn();
  if (result && typeof result.then === 'function') {
    return result
      .then(() => { console.log(`  PASS  ${name}`); passed++; })
      .catch(e  => { console.error(`  FAIL  ${name}`); console.error(`        ${e.message}`); failed++; });
  }
  console.log(`  PASS  ${name}`);
  passed++;
  return Promise.resolve();
}

// ── Method and input validation ────────────────────────────────────────────────

console.log('\nMethod and input validation');

await test('T01 OPTIONS → 200', async () => {
  const storage = {};
  const res = await loadHandler(storage)({ httpMethod: 'OPTIONS', body: '' });
  assert.strictEqual(res.statusCode, 200);
});

await test('T02 GET → 405', async () => {
  const storage = {};
  const res = await loadHandler(storage)({ httpMethod: 'GET', body: '' });
  assert.strictEqual(res.statusCode, 405);
});

await test('T03 invalid JSON body → 400', async () => {
  const storage = {};
  const res = await loadHandler(storage)({ httpMethod: 'POST', body: 'not-json' });
  assert.strictEqual(res.statusCode, 400);
});

await test('T04 wrong adminSecret → 403', async () => {
  const res = await post({}, { adminSecret: 'wrong', csvContent: VALID_CSV_SINGLE });
  assert.strictEqual(res.statusCode, 403);
});

await test('T05 missing csvContent → 400', async () => {
  const res = await post({}, { adminSecret: SECRET });
  assert.strictEqual(res.statusCode, 400);
});

// ── CSV parsing and validation ─────────────────────────────────────────────────

console.log('\nCSV parsing and validation');

await test('T06 CSV missing required column → 400', async () => {
  const csv = 'candidateemail,manageremail\nfoo@bar.com,mgr@bar.com';
  const res = await post({}, { adminSecret: SECRET, csvContent: csv });
  assert.strictEqual(res.statusCode, 400);
  assert.ok(JSON.parse(res.body).error.includes('Missing required column'));
});

await test('T07 CSV with invalid candidate email → 422', async () => {
  const csv = [
    'candidateemail,manageremail,employeremail,employmenttype,discipline,employmentstartdate,firmname',
    'not-an-email,manager@test.local,employer@test.local,graduate,Building Surveying,2023-01-15,Test Firm'
  ].join('\n');
  const res = await post({}, { adminSecret: SECRET, csvContent: csv });
  assert.strictEqual(res.statusCode, 422);
  const body = JSON.parse(res.body);
  assert.ok(Array.isArray(body.errors));
  assert.ok(body.errors[0].errors.some(e => e.includes('candidateEmail')));
});

await test('T08 CSV with invalid employment type → 422', async () => {
  const csv = [
    'candidateemail,manageremail,employeremail,employmenttype,discipline,employmentstartdate,firmname',
    'c@test.local,m@test.local,e@test.local,consultant,Building Surveying,2023-01-15,Test Firm'
  ].join('\n');
  const res = await post({}, { adminSecret: SECRET, csvContent: csv });
  assert.strictEqual(res.statusCode, 422);
  const body = JSON.parse(res.body);
  assert.ok(body.errors[0].errors.some(e => e.includes('employmentType')));
});

await test('T09 CSV with invalid start date → 422', async () => {
  const csv = [
    'candidateemail,manageremail,employeremail,employmenttype,discipline,employmentstartdate,firmname',
    'c@test.local,m@test.local,e@test.local,graduate,Building Surveying,not-a-date,Test Firm'
  ].join('\n');
  const res = await post({}, { adminSecret: SECRET, csvContent: csv });
  assert.strictEqual(res.statusCode, 422);
  const body = JSON.parse(res.body);
  assert.ok(body.errors[0].errors.some(e => e.includes('employmentStartDate')));
});

// ── Valid upload ───────────────────────────────────────────────────────────────

console.log('\nValid upload');

const uploadStorage = {};
const uploadRes = await post(uploadStorage, { adminSecret: SECRET, csvContent: VALID_CSV_SINGLE });

await test('T10 valid upload → 200', async () => {
  assert.strictEqual(uploadRes.statusCode, 200);
});

await test('T11 response includes success, cohortId, employerKey, firmName, sessionsCreated', async () => {
  const body = JSON.parse(uploadRes.body);
  assert.strictEqual(body.success,        true);
  assert.ok(/^[0-9a-f-]{36}$/.test(body.cohortId),    'cohortId must be a UUID');
  assert.ok(/^[0-9a-f-]{36}$/.test(body.employerKey), 'employerKey must be a UUID');
  assert.strictEqual(body.firmName,       'Test Firm Ltd');
  assert.strictEqual(body.sessionsCreated, 1);
});

await test('T12 session metadata written to p1-sessions store', async () => {
  const sessionKeys = Object.keys(uploadStorage).filter(k => k.startsWith('p1-sessions::'));
  assert.strictEqual(sessionKeys.length, 1, 'one session metadata record expected');
  const meta = uploadStorage[sessionKeys[0]];
  assert.strictEqual(meta.candidateEmail, 'candidate@test.local');
  assert.strictEqual(meta.status,         'invited');
  assert.ok(/^[0-9a-f-]{36}$/.test(meta.sessionId));
});

await test('T13 candidate invite token written to p1-invites store', async () => {
  const inviteKeys = Object.keys(uploadStorage).filter(k => k.startsWith('p1-invites::'));
  const candidateInvite = inviteKeys
    .map(k => uploadStorage[k])
    .find(v => v.role === 'candidate');
  assert.ok(candidateInvite, 'candidate invite record missing');
  assert.strictEqual(candidateInvite.role, 'candidate');
  assert.ok(typeof candidateInvite.expiresAt === 'number', 'expiresAt missing');
});

await test('T14 employer invite token written to p1-invites store', async () => {
  const inviteKeys = Object.keys(uploadStorage).filter(k => k.startsWith('p1-invites::'));
  const employerInvite = inviteKeys
    .map(k => uploadStorage[k])
    .find(v => v.role === 'employer');
  assert.ok(employerInvite, 'employer invite record missing');
  assert.strictEqual(employerInvite.role, 'employer');
  assert.ok(typeof employerInvite.expiresAt === 'number', 'expiresAt missing');
});

await test('T15 cohort index updated in p1-cohorts store', async () => {
  const index = uploadStorage['p1-cohorts::index'];
  assert.ok(Array.isArray(index), 'cohort index must be an array');
  assert.strictEqual(index.length, 1);
  assert.strictEqual(index[0].firmName, 'Test Firm Ltd');
  assert.ok(/^[0-9a-f-]{36}$/.test(index[0].cohortId));
});

// ── Supplied employerKey ───────────────────────────────────────────────────────

console.log('\nSupplied employerKey');

await test('T16 supplied valid employerKey is used in response', async () => {
  const fixedKey = crypto.randomUUID();
  const storage  = {};
  const res = await post(storage, { adminSecret: SECRET, csvContent: VALID_CSV_SINGLE, employerKey: fixedKey });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(JSON.parse(res.body).employerKey, fixedKey);
});

await test('T17 invalid supplied employerKey (non-UUID) → 400', async () => {
  const res = await post({}, { adminSecret: SECRET, csvContent: VALID_CSV_SINGLE, employerKey: 'not-a-uuid' });
  assert.strictEqual(res.statusCode, 400);
  assert.ok(JSON.parse(res.body).error.includes('employerKey'));
});

// ── Multiple candidates ────────────────────────────────────────────────────────

console.log('\nMultiple candidates');

await test('T18 two-row CSV → sessionsCreated:2', async () => {
  const storage = {};
  const res  = await post(storage, { adminSecret: SECRET, csvContent: VALID_CSV_MULTI });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(JSON.parse(res.body).sessionsCreated, 2);
  const sessionKeys = Object.keys(storage).filter(k => k.startsWith('p1-sessions::'));
  assert.strictEqual(sessionKeys.length, 2, 'two session records expected');
});

// ── Summary ────────────────────────────────────────────────────────────────────

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
