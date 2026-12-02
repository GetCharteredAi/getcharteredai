/**
 * Local unit tests for netlify/functions/manager-mark-progress.js
 *
 * Uses require.cache injection for @netlify/blobs and lessons-loader.
 * No network calls, no production Blobs, no deployment needed.
 *
 * Run: node scripts/test-local-manager-mark-progress.mjs
 */

import assert        from 'assert/strict';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path          from 'path';
import crypto        from 'crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require   = createRequire(import.meta.url);

const HANDLER_PATH       = path.resolve(__dirname, '../netlify/functions/manager-mark-progress.js');
const BLOBS_PATH         = require.resolve('@netlify/blobs');
const LESSONS_LOADER_PATH = require.resolve('../netlify/functions/utils/lessons-loader.js');

const TEST_SECRET = 'test-mark-progress-secret-xK9';
const EMP_A = crypto.randomUUID();
const EMP_B = crypto.randomUUID();
const EMAIL = 'mgr@testfirm.local';
const TOPIC_ID = 'topic-m1-constructive-feedback';

// 5-section M1 structure: content/content/practice/content/reflect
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

function validLearningToken(overrides = {}) {
  return makeToken({
    role: 'manager-learning',
    email: EMAIL,
    employerKey: EMP_A,
    expires: Date.now() + 86400000,
    ...overrides
  });
}

function email64(e = EMAIL) {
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

function loadHandler(storage = {}, { noSecret = false, noTopics = false } = {}) {
  delete require.cache[HANDLER_PATH];
  require.cache[LESSONS_LOADER_PATH] = {
    id: LESSONS_LOADER_PATH, filename: LESSONS_LOADER_PATH, loaded: true,
    exports: { loadPublishedTopics: noTopics ? () => { throw new Error('no topics'); } : () => TEST_TOPICS }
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

function seedRoster(storage, email, empKey, active = true) {
  storage[`p1-manager-roster::${empKey}/${email64(email)}`] = JSON.stringify({
    email: email.toLowerCase(), employerKey: empKey, active,
    addedAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  });
}

function seedProgress(storage, empKey, email, topicId, record) {
  storage[`p1-mgr-progress::${empKey}/${email64(email)}/${topicId}`] = JSON.stringify(record);
}

function fullProgressFixture(overrides = {}) {
  const now = new Date().toISOString();
  return {
    topicId: TOPIC_ID, email: EMAIL, employerKey: EMP_A,
    sections: {
      '0': { completedAt: now },
      '1': { completedAt: now },
      '2': { completedAt: now },
      '3': { completedAt: now },
      '4': { firstExchangeAt: now }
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
  const r = await h(post({ topicId: TOPIC_ID, sectionIndex: 0 }));
  assert.strictEqual(r.statusCode, 401);
});

await test('A02  invalid HMAC → 401', async () => {
  const storage = {};
  const h = loadHandler(storage);
  const r = await h(post({ token: 'bad.token', topicId: TOPIC_ID, sectionIndex: 0 }));
  assert.strictEqual(r.statusCode, 401);
});

await test('A03  expired token → 401', async () => {
  const storage = {};
  const h = loadHandler(storage);
  const token = makeToken({ role: 'manager-learning', email: EMAIL, employerKey: EMP_A, expires: Date.now() - 1000 });
  const r = await h(post({ token, topicId: TOPIC_ID, sectionIndex: 0 }));
  assert.strictEqual(r.statusCode, 401);
});

await test('A04  employer token (wrong role) → 403', async () => {
  const storage = {};
  const h = loadHandler(storage);
  const token = makeToken({ role: 'employer', employerKey: EMP_A, expires: Date.now() + 86400000 });
  const r = await h(post({ token, topicId: TOPIC_ID, sectionIndex: 0 }));
  assert.strictEqual(r.statusCode, 403);
});

await test('A05  JWT_SECRET missing → 500', async () => {
  const storage = {};
  const h = loadHandler(storage, { noSecret: true });
  const r = await h(post({ token: 'any.token', topicId: TOPIC_ID, sectionIndex: 0 }));
  assert.strictEqual(r.statusCode, 500);
});

await test('A06  inactive agreement → 403', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A, { serviceActive: false });
  seedRoster(storage, EMAIL, EMP_A);
  const h = loadHandler(storage);
  const r = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 0 }));
  assert.strictEqual(r.statusCode, 403);
});

await test('A07  expired agreement → 403', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A, { serviceExpiresAt: new Date(Date.now() - 1000).toISOString() });
  seedRoster(storage, EMAIL, EMP_A);
  const h = loadHandler(storage);
  const r = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 0 }));
  assert.strictEqual(r.statusCode, 403);
});

await test('A08  inactive roster entry → 403', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A, false);
  const h = loadHandler(storage);
  const r = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 0 }));
  assert.strictEqual(r.statusCode, 403);
});

await test('A09  topics load failure → 503', async () => {
  const storage = {};
  const h = loadHandler(storage, { noTopics: true });
  const r = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 0 }));
  assert.strictEqual(r.statusCode, 503);
});

// ── B: Topic and section validation ──────────────────────────────────────────

console.log('\nB  Topic and section validation');

await test('B01  unknown topicId → 400', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A);
  const h = loadHandler(storage);
  const r = await h(post({ token: validLearningToken(), topicId: 'topic-unknown', sectionIndex: 0 }));
  assert.strictEqual(r.statusCode, 400);
});

await test('B02  sectionIndex out of range → 400', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A);
  const h = loadHandler(storage);
  const r = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 99 }));
  assert.strictEqual(r.statusCode, 400);
});

await test('B03  fractional sectionIndex → 400', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A);
  const h = loadHandler(storage);
  const r = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 0.5 }));
  assert.strictEqual(r.statusCode, 400);
});

// ── C: Content section completion ────────────────────────────────────────────

console.log('\nC  Content section completion');

await test('C01  content section — first completion returns completedAt', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A);
  const h = loadHandler(storage);
  const r = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 0 }));
  assert.strictEqual(r.statusCode, 200);
  const d = JSON.parse(r.body);
  assert.ok(d.completedAt, 'completedAt present');
  assert.strictEqual(d.alreadyComplete, undefined);
});

await test('C02  content section — idempotent: second call returns alreadyComplete:true with original timestamp', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A);
  const h = loadHandler(storage);
  const r1 = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 0 }));
  const { completedAt: first } = JSON.parse(r1.body);
  const r2 = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 0 }));
  assert.strictEqual(r2.statusCode, 200);
  const d2 = JSON.parse(r2.body);
  assert.strictEqual(d2.completedAt, first, 'timestamp unchanged');
  assert.strictEqual(d2.alreadyComplete, true);
});

await test('C03  content completion does not clear adjacent section progress', async () => {
  const now = new Date().toISOString();
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A);
  seedProgress(storage, EMP_A, EMAIL, TOPIC_ID, {
    topicId: TOPIC_ID, email: EMAIL, employerKey: EMP_A,
    sections: { '1': { completedAt: now } },
    moduleCompletedAt: null, startedAt: now, updatedAt: now
  });
  const h = loadHandler(storage);
  await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 0 }));
  const stored = JSON.parse(storage[`p1-mgr-progress::${EMP_A}/${email64()}/${TOPIC_ID}`]);
  assert.strictEqual(stored.sections['1'].completedAt, now, 'section 1 timestamp preserved');
  assert.ok(stored.sections['0'].completedAt, 'section 0 now marked');
});

await test('C04  sectionsComplete count reflects all completed sections', async () => {
  const now = new Date().toISOString();
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A);
  seedProgress(storage, EMP_A, EMAIL, TOPIC_ID, {
    topicId: TOPIC_ID, email: EMAIL, employerKey: EMP_A,
    sections: { '1': { completedAt: now }, '3': { completedAt: now } },
    moduleCompletedAt: null, startedAt: now, updatedAt: now
  });
  const h = loadHandler(storage);
  const r = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 0 }));
  const d = JSON.parse(r.body);
  assert.strictEqual(d.sectionsComplete, 3, 'counts pre-existing + new completion');
});

// ── D: Practice and reflect section rejection ─────────────────────────────────

console.log('\nD  Practice and reflect section rejection');

await test('D01  practice section → 400', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A);
  const h = loadHandler(storage);
  const r = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 2 }));
  assert.strictEqual(r.statusCode, 400);
});

await test('D02  reflect section without markModuleComplete → 400', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A);
  const h = loadHandler(storage);
  const r = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 4 }));
  assert.strictEqual(r.statusCode, 400);
});

// ── E: Module completion enforcement ─────────────────────────────────────────

console.log('\nE  Module completion enforcement');

await test('E01  markModuleComplete without reflect sectionIndex → 400', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A);
  const h = loadHandler(storage);
  const r = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 0, markModuleComplete: true }));
  assert.strictEqual(r.statusCode, 400);
});

await test('E02  markModuleComplete with no progress → 409 with all sections in missingSections', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A);
  const h = loadHandler(storage);
  const r = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 4, markModuleComplete: true }));
  assert.strictEqual(r.statusCode, 409);
  const d = JSON.parse(r.body);
  assert.ok(Array.isArray(d.missingSections) && d.missingSections.length === 5, 'all 5 sections missing');
});

await test('E03  markModuleComplete with practice incomplete → 409 with practice reason', async () => {
  const now = new Date().toISOString();
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A);
  seedProgress(storage, EMP_A, EMAIL, TOPIC_ID, {
    topicId: TOPIC_ID, email: EMAIL, employerKey: EMP_A,
    sections: {
      '0': { completedAt: now },
      '1': { completedAt: now },
      '3': { completedAt: now },
      '4': { firstExchangeAt: now }
    },
    moduleCompletedAt: null, startedAt: now, updatedAt: now
  });
  const h = loadHandler(storage);
  const r = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 4, markModuleComplete: true }));
  assert.strictEqual(r.statusCode, 409);
  const d = JSON.parse(r.body);
  const practiceEntry = d.missingSections.find(s => s.sectionIndex === 2);
  assert.ok(practiceEntry, 'practice section in missingSections');
  assert.strictEqual(practiceEntry.reason, 'practice-not-complete');
});

await test('E04  markModuleComplete with reflect missing firstExchangeAt → 409 with reflect reason', async () => {
  const now = new Date().toISOString();
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A);
  seedProgress(storage, EMP_A, EMAIL, TOPIC_ID, {
    topicId: TOPIC_ID, email: EMAIL, employerKey: EMP_A,
    sections: {
      '0': { completedAt: now },
      '1': { completedAt: now },
      '2': { completedAt: now },
      '3': { completedAt: now }
    },
    moduleCompletedAt: null, startedAt: now, updatedAt: now
  });
  const h = loadHandler(storage);
  const r = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 4, markModuleComplete: true }));
  assert.strictEqual(r.statusCode, 409);
  const d = JSON.parse(r.body);
  const reflectEntry = d.missingSections.find(s => s.sectionIndex === 4);
  assert.ok(reflectEntry, 'reflect section in missingSections');
  assert.strictEqual(reflectEntry.reason, 'no-reflection-exchange');
});

await test('E05  markModuleComplete with all conditions met → 200 with moduleCompletedAt', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A);
  seedProgress(storage, EMP_A, EMAIL, TOPIC_ID, fullProgressFixture());
  const h = loadHandler(storage);
  const r = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 4, markModuleComplete: true }));
  assert.strictEqual(r.statusCode, 200);
  const d = JSON.parse(r.body);
  assert.ok(d.moduleCompletedAt, 'moduleCompletedAt present');
  assert.strictEqual(d.alreadyComplete, undefined);
});

await test('E06  markModuleComplete idempotent — second call returns alreadyComplete:true', async () => {
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A);
  seedProgress(storage, EMP_A, EMAIL, TOPIC_ID, fullProgressFixture());
  const h = loadHandler(storage);
  await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 4, markModuleComplete: true }));
  const r2 = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 4, markModuleComplete: true }));
  assert.strictEqual(r2.statusCode, 200);
  assert.strictEqual(JSON.parse(r2.body).alreadyComplete, true);
});

await test('E07  markModuleComplete does not overwrite existing section completedAt timestamps', async () => {
  const earlierTime = new Date(Date.now() - 3600000).toISOString();
  const fixture = fullProgressFixture();
  fixture.sections['0'].completedAt = earlierTime;
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A);
  seedProgress(storage, EMP_A, EMAIL, TOPIC_ID, fixture);
  const h = loadHandler(storage);
  await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 4, markModuleComplete: true }));
  const stored = JSON.parse(storage[`p1-mgr-progress::${EMP_A}/${email64()}/${TOPIC_ID}`]);
  assert.strictEqual(stored.sections['0'].completedAt, earlierTime, 'original timestamp preserved');
});

// ── F: Cross-employer isolation ───────────────────────────────────────────────

console.log('\nF  Cross-employer isolation');

await test('F01  employer B progress is not visible to employer A', async () => {
  const now = new Date().toISOString();
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedAgreement(storage, EMP_B);
  seedRoster(storage, EMAIL, EMP_A);
  seedRoster(storage, EMAIL, EMP_B);
  // Seed completed progress for EMP_B
  seedProgress(storage, EMP_B, EMAIL, TOPIC_ID, fullProgressFixture().sections);
  const h = loadHandler(storage);
  const r = await h(post({ token: validLearningToken(), topicId: TOPIC_ID, sectionIndex: 0 }));
  assert.strictEqual(r.statusCode, 200);
  const stored = JSON.parse(storage[`p1-mgr-progress::${EMP_A}/${email64()}/${TOPIC_ID}`]);
  assert.ok(stored, 'EMP_A record created');
  assert.ok(storage[`p1-mgr-progress::${EMP_B}/${email64()}/${TOPIC_ID}`], 'EMP_B record untouched');
});

await test('F02  token for EMP_A cannot read EMP_B progress store key', async () => {
  const now = new Date().toISOString();
  const storage = {};
  seedAgreement(storage, EMP_A);
  seedRoster(storage, EMAIL, EMP_A);
  const tokenA = makeToken({ role: 'manager-learning', email: EMAIL, employerKey: EMP_A, expires: Date.now() + 86400000 });
  seedProgress(storage, EMP_B, EMAIL, TOPIC_ID, fullProgressFixture());
  const h = loadHandler(storage);
  // EMP_A token requests EMP_A key — should not touch EMP_B data
  await h(post({ token: tokenA, topicId: TOPIC_ID, sectionIndex: 0 }));
  // EMP_B key must be unchanged
  const empBRecord = JSON.parse(storage[`p1-mgr-progress::${EMP_B}/${email64()}/${TOPIC_ID}`]);
  assert.strictEqual(empBRecord.email, EMAIL, 'EMP_B record not modified by EMP_A request');
  // EMP_A key must only contain what was just written (no moduleCompletedAt)
  const empARecord = JSON.parse(storage[`p1-mgr-progress::${EMP_A}/${email64()}/${TOPIC_ID}`]);
  assert.strictEqual(empARecord.moduleCompletedAt, null);
});

// ── Summary ───────────────────────────────────────────────────────────────────

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
