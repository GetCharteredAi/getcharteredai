/**
 * Local unit tests for netlify/functions/get-mgr-progress.js
 *
 * Uses require.cache injection for @netlify/blobs and lessons-loader.
 * No network calls, no production Blobs, no deployment needed.
 *
 * Run: node scripts/test-local-get-mgr-progress.mjs
 */

import assert        from 'assert/strict';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path          from 'path';
import crypto        from 'crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require   = createRequire(import.meta.url);

const HANDLER_PATH        = path.resolve(__dirname, '../netlify/functions/get-mgr-progress.js');
const BLOBS_PATH          = require.resolve('@netlify/blobs');
const LESSONS_LOADER_PATH = require.resolve('../netlify/functions/utils/lessons-loader.js');

const TEST_SECRET = 'test-get-progress-secret-xK9';
const EMP_A = crypto.randomUUID();
const EMP_B = crypto.randomUUID();
const EMAIL_1 = 'alice@testfirm.local';
const EMAIL_2 = 'bob@testfirm.local';
const TOPIC_ID = 'topic-m1-constructive-feedback';

const TEST_TOPICS = [{
  id: TOPIC_ID,
  title: 'Giving Constructive Feedback',
  published: true,
  sections: [
    { sectionType: 'content' },
    { sectionType: 'content' },
    { sectionType: 'practice' },
    { sectionType: 'content' },
    { sectionType: 'reflect' }
  ]
}];

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeToken(payload, secret = TEST_SECRET) {
  const tokenData = Buffer.from(JSON.stringify(payload)).toString('base64');
  const sig = crypto.createHmac('sha256', secret).update(tokenData).digest('base64url');
  return `${tokenData}.${sig}`;
}

function validEmployerToken(empKey = EMP_A) {
  return makeToken({ role: 'employer', employerKey: empKey, expires: Date.now() + 86400000 });
}

function email64(e) {
  return Buffer.from(e.trim().toLowerCase()).toString('base64url');
}

function createMockStore(storage = {}) {
  return (nameOrOpts) => {
    const name = typeof nameOrOpts === 'string' ? nameOrOpts : nameOrOpts.name;
    return {
      get: async (key, opts) => {
        const raw = storage[`${name}::${key}`];
        if (raw === undefined) return null;
        return opts?.type === 'json' ? JSON.parse(raw) : raw;
      },
      setJSON: async (key, value) => {
        storage[`${name}::${key}`] = JSON.stringify(value);
        return { modified: true };
      },
      delete: async (key) => { delete storage[`${name}::${key}`]; },
      list: async (opts = {}) => {
        const prefix = opts.prefix || '';
        const blobs = Object.keys(storage)
          .filter(k => k.startsWith(`${name}::${prefix}`))
          .map(k => ({ key: k.slice(name.length + 2) }));
        return { blobs, directories: [] };
      }
    };
  };
}

function loadHandler(storage = {}, { noSecret = false } = {}) {
  delete require.cache[HANDLER_PATH];
  require.cache[LESSONS_LOADER_PATH] = {
    id: LESSONS_LOADER_PATH, filename: LESSONS_LOADER_PATH, loaded: true,
    exports: { loadPublishedTopics: () => TEST_TOPICS }
  };
  require.cache[BLOBS_PATH] = {
    id: BLOBS_PATH, filename: BLOBS_PATH, loaded: true,
    exports: { getStore: createMockStore(storage), connectLambda: () => {} }
  };
  process.env.NETLIFY_BLOBS_CONTEXT = '1';
  if (noSecret) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = TEST_SECRET;
  return require(HANDLER_PATH).handler;
}

function post(body) {
  return { httpMethod: 'POST', body: JSON.stringify(body) };
}

function seedAgreement(storage, empKey, overrides = {}) {
  storage[`p1-employer-agreements::${empKey}`] = JSON.stringify({
    employerKey: empKey, firmName: 'Test Firm',
    serviceActive: true,
    serviceExpiresAt: new Date(Date.now() + 365 * 86400000).toISOString(),
    ...overrides
  });
}

function seedProgress(storage, empKey, email, topicId, record) {
  storage[`p1-mgr-progress::${empKey}/${email64(email)}/${topicId}`] = JSON.stringify(record);
}

function makeProgressRecord(email, empKey, overrides = {}) {
  const now = new Date().toISOString();
  return {
    topicId: TOPIC_ID, email: email.toLowerCase(), employerKey: empKey,
    sections: {
      '0': { completedAt: now },
      '1': { completedAt: now },
      '2': { completedAt: now, firstExchangeAt: now },
      '3': { completedAt: now },
      '4': { completedAt: now, firstExchangeAt: now }
    },
    moduleCompletedAt: null,
    startedAt: now, updatedAt: now,
    ...overrides
  };
}

// ── Test runner ───────────────────────────────────────────────────────────────

let passed = 0, failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (e) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${e.message}`);
    failed++;
  }
}

// ── A: Auth validation ────────────────────────────────────────────────────────

console.log('\nA  Auth validation');

await test('A01  missing token → 401', async () => {
  const storage = {};
  const h = loadHandler(storage);
  const r = await h(post({ action: 'list' }));
  assert.strictEqual(r.statusCode, 401);
});

await test('A02  invalid HMAC → 401', async () => {
  const storage = {};
  const h = loadHandler(storage);
  const r = await h(post({ token: 'bad.token', action: 'list' }));
  assert.strictEqual(r.statusCode, 401);
});

await test('A03  manager-learning token (wrong role) → 403', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  const h = loadHandler(storage);
  const token = makeToken({ role: 'manager-learning', email: EMAIL_1, employerKey: EMP_A, expires: Date.now() + 86400000 });
  const r = await h(post({ token, action: 'list' }));
  assert.strictEqual(r.statusCode, 403);
});

await test('A04  inactive agreement → 403', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A, { serviceActive: false });
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(), action: 'list' }));
  assert.strictEqual(r.statusCode, 403);
});

await test('A05  expired agreement → 403', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A, { serviceExpiresAt: new Date(Date.now() - 1000).toISOString() });
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(), action: 'list' }));
  assert.strictEqual(r.statusCode, 403);
});

await test('A06  agreement not found → 404', async () => {
  const storage = {};
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(), action: 'list' }));
  assert.strictEqual(r.statusCode, 404);
});

// ── B: action:get — single manager ───────────────────────────────────────────

console.log('\nB  action:get — single manager');

await test('B01  get with no progress returns empty modules array', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(), action: 'get', email: EMAIL_1 }));
  assert.strictEqual(r.statusCode, 200);
  const d = JSON.parse(r.body);
  assert.ok(Array.isArray(d.managers), 'managers array present');
  assert.strictEqual(d.managers[0].email, EMAIL_1.toLowerCase());
  assert.deepStrictEqual(d.managers[0].modules, []);
});

await test('B02  get returns toModuleSummary fields: topicId title startedAt moduleCompletedAt sectionsComplete totalSections', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  const rec = makeProgressRecord(EMAIL_1, EMP_A);
  seedProgress(storage, EMP_A, EMAIL_1, TOPIC_ID, rec);
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(), action: 'get', email: EMAIL_1 }));
  assert.strictEqual(r.statusCode, 200);
  const { managers } = JSON.parse(r.body);
  const mod = managers[0].modules[0];
  assert.strictEqual(mod.topicId, TOPIC_ID);
  assert.strictEqual(mod.title, 'Giving Constructive Feedback');
  assert.ok(mod.startedAt, 'startedAt present');
  assert.ok('moduleCompletedAt' in mod, 'moduleCompletedAt field present');
  assert.ok(typeof mod.sectionsComplete === 'number', 'sectionsComplete is number');
  assert.ok(typeof mod.totalSections   === 'number', 'totalSections is number');
});

await test('B03  get does not expose firstExchangeAt in module summary', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  const rec = makeProgressRecord(EMAIL_1, EMP_A);
  seedProgress(storage, EMP_A, EMAIL_1, TOPIC_ID, rec);
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(), action: 'get', email: EMAIL_1 }));
  const body = r.body;
  assert.ok(!body.includes('firstExchangeAt'), 'firstExchangeAt not in response body');
});

await test('B04  get does not expose individual section completedAt timestamps', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedProgress(storage, EMP_A, EMAIL_1, TOPIC_ID, makeProgressRecord(EMAIL_1, EMP_A));
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(), action: 'get', email: EMAIL_1 }));
  const { managers } = JSON.parse(r.body);
  const mod = managers[0].modules[0];
  assert.ok(!mod.sections, 'sections object not exposed');
});

await test('B05  get normalises email (trims, lowercases)', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedProgress(storage, EMP_A, EMAIL_1, TOPIC_ID, makeProgressRecord(EMAIL_1, EMP_A));
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(), action: 'get', email: '  ALICE@TestFirm.local  ' }));
  assert.strictEqual(r.statusCode, 200);
  const { managers } = JSON.parse(r.body);
  assert.strictEqual(managers[0].email, 'alice@testfirm.local');
});

await test('B06  get with missing email → 400', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(), action: 'get' }));
  assert.strictEqual(r.statusCode, 400);
});

await test('B07  sectionsComplete counts only sections with completedAt', async () => {
  const now = new Date().toISOString();
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedProgress(storage, EMP_A, EMAIL_1, TOPIC_ID, {
    topicId: TOPIC_ID, email: EMAIL_1, employerKey: EMP_A,
    sections: {
      '0': { completedAt: now },
      '1': { completedAt: now },
      '4': { firstExchangeAt: now }   // no completedAt
    },
    moduleCompletedAt: null, startedAt: now, updatedAt: now
  });
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(), action: 'get', email: EMAIL_1 }));
  const { managers } = JSON.parse(r.body);
  const mod = managers[0].modules[0];
  assert.strictEqual(mod.sectionsComplete, 2, 'only 2 sections have completedAt');
  assert.strictEqual(mod.totalSections, 3, 'totalSections reflects sections object length');
});

// ── C: action:list — all managers ────────────────────────────────────────────

console.log('\nC  action:list — all managers');

await test('C01  list with no progress returns empty managers array', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(), action: 'list' }));
  assert.strictEqual(r.statusCode, 200);
  const d = JSON.parse(r.body);
  assert.deepStrictEqual(d.managers, []);
});

await test('C02  list groups multiple topics under the same manager', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedProgress(storage, EMP_A, EMAIL_1, TOPIC_ID, makeProgressRecord(EMAIL_1, EMP_A));
  seedProgress(storage, EMP_A, EMAIL_1, 'topic-m2-another', makeProgressRecord(EMAIL_1, EMP_A, { topicId: 'topic-m2-another' }));
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(), action: 'list' }));
  const { managers } = JSON.parse(r.body);
  assert.strictEqual(managers.length, 1, 'one manager');
  assert.strictEqual(managers[0].modules.length, 2, 'two modules');
});

await test('C03  list returns all distinct managers', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedProgress(storage, EMP_A, EMAIL_1, TOPIC_ID, makeProgressRecord(EMAIL_1, EMP_A));
  seedProgress(storage, EMP_A, EMAIL_2, TOPIC_ID, makeProgressRecord(EMAIL_2, EMP_A));
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(), action: 'list' }));
  const { managers } = JSON.parse(r.body);
  assert.strictEqual(managers.length, 2, 'two distinct managers');
});

await test('C04  list does not expose firstExchangeAt', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedProgress(storage, EMP_A, EMAIL_1, TOPIC_ID, makeProgressRecord(EMAIL_1, EMP_A));
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(), action: 'list' }));
  assert.ok(!r.body.includes('firstExchangeAt'), 'firstExchangeAt not in list response');
});

// ── D: Employer isolation ─────────────────────────────────────────────────────

console.log('\nD  Employer isolation');

await test('D01  employer A list does not include employer B managers', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedAgreement(storage, EMP_B);
  seedProgress(storage, EMP_A, EMAIL_1, TOPIC_ID, makeProgressRecord(EMAIL_1, EMP_A));
  seedProgress(storage, EMP_B, EMAIL_2, TOPIC_ID, makeProgressRecord(EMAIL_2, EMP_B));
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(EMP_A), action: 'list' }));
  const { managers } = JSON.parse(r.body);
  assert.strictEqual(managers.length, 1);
  assert.strictEqual(managers[0].email, EMAIL_1.toLowerCase());
  assert.ok(!managers.some(m => m.email === EMAIL_2.toLowerCase()), 'EMP_B manager not present');
});

await test('D02  employer A get does not return employer B manager progress', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedAgreement(storage, EMP_B);
  seedProgress(storage, EMP_B, EMAIL_1, TOPIC_ID, makeProgressRecord(EMAIL_1, EMP_B));
  // No progress for EMP_A
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(EMP_A), action: 'get', email: EMAIL_1 }));
  const { managers } = JSON.parse(r.body);
  assert.deepStrictEqual(managers[0].modules, [], 'no modules visible under EMP_A for this manager');
});

// ── E: Edge cases ─────────────────────────────────────────────────────────────

console.log('\nE  Edge cases');

await test('E01  unknown action → 400', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(), action: 'unknown' }));
  assert.strictEqual(r.statusCode, 400);
});

await test('E02  OPTIONS returns 200', async () => {
  const storage = {};
  const h = loadHandler(storage);
  const r = await h({ httpMethod: 'OPTIONS' });
  assert.strictEqual(r.statusCode, 200);
});

await test('E03  GET method → 405', async () => {
  const storage = {};
  const h = loadHandler(storage);
  const r = await h({ httpMethod: 'GET', body: '{}' });
  assert.strictEqual(r.statusCode, 405);
});

await test('E04  moduleCompletedAt is null when module not yet completed', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  const rec = makeProgressRecord(EMAIL_1, EMP_A);
  rec.moduleCompletedAt = null;
  seedProgress(storage, EMP_A, EMAIL_1, TOPIC_ID, rec);
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(), action: 'get', email: EMAIL_1 }));
  const mod = JSON.parse(r.body).managers[0].modules[0];
  assert.strictEqual(mod.moduleCompletedAt, null);
});

await test('E05  moduleCompletedAt populated when module complete', async () => {
  const now = new Date().toISOString();
  const storage = {};
  seedAgreement(storage, EMP_A);
  const rec = makeProgressRecord(EMAIL_1, EMP_A, { moduleCompletedAt: now });
  seedProgress(storage, EMP_A, EMAIL_1, TOPIC_ID, rec);
  const h = loadHandler(storage);
  const r = await h(post({ token: validEmployerToken(), action: 'get', email: EMAIL_1 }));
  const mod = JSON.parse(r.body).managers[0].modules[0];
  assert.strictEqual(mod.moduleCompletedAt, now);
});

// ── Summary ───────────────────────────────────────────────────────────────────

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
