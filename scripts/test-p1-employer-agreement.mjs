/**
 * Unit tests for p1-employer-agreement-write.js
 *
 * Uses in-memory Blobs mock — no production connections, no Netlify credentials required.
 *
 * Run: node scripts/test-p1-employer-agreement.mjs
 */

import assert from 'assert/strict';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require   = createRequire(import.meta.url);

// ── In-memory Blobs mock ──────────────────────────────────────────────────────

function createMockStore(storage = {}) {
  return (nameOrOpts) => {
    const name = typeof nameOrOpts === 'string' ? nameOrOpts : nameOrOpts.name;
    return {
      get: async (key, opts) => {
        const raw = storage[`${name}::${key}`];
        if (raw === undefined) return null;
        return opts?.type === 'json' ? JSON.parse(raw) : raw;
      },
      setJSON: async (key, value, opts) => {
        const k = `${name}::${key}`;
        if (opts?.onlyIfNew && k in storage) return { modified: false, etag: '' };
        storage[k] = JSON.stringify(value);
        return { modified: true, etag: `etag-${Date.now()}` };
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

// ── Handler factory ───────────────────────────────────────────────────────────
// Clears and re-injects the mock before each handler load so test state never leaks.

const FUNC_PATH  = path.resolve(__dirname, '../netlify/functions/p1-employer-agreement-write.js');
const BLOBS_PATH = require.resolve('@netlify/blobs');

function loadHandler(storage = {}) {
  // Fresh module on every call.
  delete require.cache[FUNC_PATH];
  require.cache[BLOBS_PATH] = {
    id: BLOBS_PATH, filename: BLOBS_PATH, loaded: true,
    exports: { getStore: createMockStore(storage) }
  };
  process.env.NETLIFY_BLOBS_CONTEXT = '1';
  return require(FUNC_PATH).handler;
}

function post(body) {
  return { httpMethod: 'POST', body: JSON.stringify(body) };
}

// ── Test runner ───────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ ok: true, name });
    passed++;
  } catch (e) {
    results.push({ ok: false, name, message: e.message });
    failed++;
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const VALID_SECRET = 'test-admin-secret-123';

function withSecret(overrides = {}) {
  return {
    adminSecret: VALID_SECRET,
    action: 'create',
    firmName: 'Test Firm Ltd',
    employerContactEmail: 'admin@testfirm.com',
    serviceStartsAt: '2026-01-01',
    serviceExpiresAt: '2027-01-01',
    ...overrides
  };
}

// ── Group 1: Admin secret validation ─────────────────────────────────────────

await test('T01 — 500 when P1_ADMIN_SECRET is not set', async () => {
  delete process.env.P1_ADMIN_SECRET;
  const handler = loadHandler();
  const res = await handler(post(withSecret()));
  assert.equal(res.statusCode, 500);
  assert.match(JSON.parse(res.body).error, /configuration/i);
});

await test('T02 — 500 when P1_ADMIN_SECRET is whitespace only', async () => {
  process.env.P1_ADMIN_SECRET = '   ';
  const handler = loadHandler();
  const res = await handler(post(withSecret({ adminSecret: '   ' })));
  assert.equal(res.statusCode, 500);
});

await test('T03 — 403 when adminSecret is missing from request', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const { adminSecret: _, ...body } = withSecret();
  const res = await handler(post(body));
  assert.equal(res.statusCode, 403);
});

await test('T04 — 403 when adminSecret is incorrect', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post(withSecret({ adminSecret: 'wrong-secret' })));
  assert.equal(res.statusCode, 403);
});

await test('T05 — 403 when adminSecret is whitespace only', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post(withSecret({ adminSecret: '   ' })));
  assert.equal(res.statusCode, 403);
});

// ── Group 2: Create — input validation ───────────────────────────────────────

await test('T06 — 400 when required fields are missing', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post({ adminSecret: VALID_SECRET, action: 'create' }));
  assert.equal(res.statusCode, 400);
  const body = JSON.parse(res.body);
  assert.match(body.error, /missing required fields/i);
  // Should name the missing fields
  assert.match(body.error, /firmName/);
});

await test('T07 — 400 when firmName is not a string', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post(withSecret({ firmName: 42 })));
  assert.equal(res.statusCode, 400);
  assert.match(JSON.parse(res.body).error, /firmName must be a string/);
});

await test('T08 — 400 when employerContactEmail is not a string', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post(withSecret({ employerContactEmail: ['a@b.com'] })));
  assert.equal(res.statusCode, 400);
  assert.match(JSON.parse(res.body).error, /employerContactEmail must be a string/);
});

await test('T09 — 400 when employerContactEmail is invalid format', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post(withSecret({ employerContactEmail: 'not-an-email' })));
  assert.equal(res.statusCode, 400);
  assert.match(JSON.parse(res.body).error, /invalid employercontactemail/i);
});

await test('T10 — 400 when serviceStartsAt is not a string', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post(withSecret({ serviceStartsAt: 1735689600000 })));
  assert.equal(res.statusCode, 400);
  assert.match(JSON.parse(res.body).error, /serviceStartsAt must be a string/);
});

await test('T11 — 400 when serviceExpiresAt is not a string', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post(withSecret({ serviceExpiresAt: true })));
  assert.equal(res.statusCode, 400);
  assert.match(JSON.parse(res.body).error, /serviceExpiresAt must be a string/);
});

await test('T12 — 400 when serviceStartsAt is not a recognisable date', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post(withSecret({ serviceStartsAt: 'not-a-date' })));
  assert.equal(res.statusCode, 400);
  assert.match(JSON.parse(res.body).error, /serviceStartsAt/);
});

await test('T13 — 400 when serviceExpiresAt is before serviceStartsAt', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post(withSecret({ serviceStartsAt: '2027-01-01', serviceExpiresAt: '2026-01-01' })));
  assert.equal(res.statusCode, 400);
  assert.match(JSON.parse(res.body).error, /serviceExpiresAt must be after serviceStartsAt/);
});

await test('T14 — 400 when serviceExpiresAt equals serviceStartsAt', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post(withSecret({ serviceStartsAt: '2026-06-01', serviceExpiresAt: '2026-06-01' })));
  assert.equal(res.statusCode, 400);
});

// ── Group 3: Create — success ─────────────────────────────────────────────────

await test('T15 — 200 on valid create; returns employerKey and firmName', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post(withSecret()));
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.ok(body.employerKey, 'employerKey missing');
  assert.equal(body.firmName, 'Test Firm Ltd');
  // employerKey should be a UUID
  assert.match(body.employerKey, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

await test('T16 — created record has all expected fields with correct values', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const storage = {};
  const handler = loadHandler(storage);

  const createRes = await handler(post(withSecret({ notes: 'initial contract' })));
  assert.equal(createRes.statusCode, 200);
  const { employerKey } = JSON.parse(createRes.body);

  // Retrieve and inspect the stored record via get action
  const getRes = await handler(post({ adminSecret: VALID_SECRET, action: 'get', employerKey }));
  assert.equal(getRes.statusCode, 200);
  const record = JSON.parse(getRes.body);

  assert.equal(record.employerKey, employerKey);
  assert.equal(record.firmName, 'Test Firm Ltd');
  assert.equal(record.employerContactEmail, 'admin@testfirm.com');
  assert.equal(record.serviceActive, true);
  assert.equal(record.notes, 'initial contract');
  assert.ok(record.serviceStartsAt, 'serviceStartsAt missing');
  assert.ok(record.serviceExpiresAt, 'serviceExpiresAt missing');
  assert.ok(record.createdAt, 'createdAt missing');
  assert.ok(record.updatedAt, 'updatedAt missing');
  // Dates should be stored as ISO 8601
  assert.ok(!isNaN(new Date(record.serviceStartsAt).getTime()));
  assert.ok(!isNaN(new Date(record.serviceExpiresAt).getTime()));
  // contact email normalised to lowercase
  assert.equal(record.employerContactEmail, record.employerContactEmail.toLowerCase());
});

// ── Group 4: Get ──────────────────────────────────────────────────────────────

await test('T17 — 404 on get for unknown employerKey', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post({ adminSecret: VALID_SECRET, action: 'get', employerKey: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }));
  assert.equal(res.statusCode, 404);
});

await test('T18 — 400 on get with invalid UUID format', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post({ adminSecret: VALID_SECRET, action: 'get', employerKey: 'not-a-uuid' }));
  assert.equal(res.statusCode, 400);
});

await test('T19 — 400 on get with no employerKey', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post({ adminSecret: VALID_SECRET, action: 'get' }));
  assert.equal(res.statusCode, 400);
});

// ── Group 5: Update ───────────────────────────────────────────────────────────

async function createTestAgreement(handler) {
  const res = await handler(post(withSecret()));
  assert.equal(res.statusCode, 200);
  return JSON.parse(res.body).employerKey;
}

await test('T20 — 404 on update for unknown employerKey', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post({ adminSecret: VALID_SECRET, action: 'update', employerKey: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', serviceActive: false }));
  assert.equal(res.statusCode, 404);
});

await test('T21 — 400 on update with invalid UUID', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post({ adminSecret: VALID_SECRET, action: 'update', employerKey: 'bad', serviceActive: false }));
  assert.equal(res.statusCode, 400);
});

await test('T22 — 400 when update serviceExpiresAt is before existing serviceStartsAt', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const storage = {};
  const handler = loadHandler(storage);
  const key = await createTestAgreement(handler);

  // serviceStartsAt was set to 2026-01-01; try to set expiresAt to before that
  const res = await handler(post({ adminSecret: VALID_SECRET, action: 'update', employerKey: key, serviceExpiresAt: '2025-06-01' }));
  assert.equal(res.statusCode, 400);
  assert.match(JSON.parse(res.body).error, /serviceExpiresAt must be after the existing serviceStartsAt/);
});

await test('T23 — 400 when update serviceExpiresAt is not a string', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const storage = {};
  const handler = loadHandler(storage);
  const key = await createTestAgreement(handler);
  const res = await handler(post({ adminSecret: VALID_SECRET, action: 'update', employerKey: key, serviceExpiresAt: 1800000000000 }));
  assert.equal(res.statusCode, 400);
  assert.match(JSON.parse(res.body).error, /serviceExpiresAt must be a string/);
});

await test('T24 — 400 when update firmName is not a string', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const storage = {};
  const handler = loadHandler(storage);
  const key = await createTestAgreement(handler);
  const res = await handler(post({ adminSecret: VALID_SECRET, action: 'update', employerKey: key, firmName: 99 }));
  assert.equal(res.statusCode, 400);
  assert.match(JSON.parse(res.body).error, /firmName must be a string/);
});

await test('T25 — 400 when update firmName is empty string', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const storage = {};
  const handler = loadHandler(storage);
  const key = await createTestAgreement(handler);
  const res = await handler(post({ adminSecret: VALID_SECRET, action: 'update', employerKey: key, firmName: '   ' }));
  assert.equal(res.statusCode, 400);
});

await test('T26 — 400 when update serviceActive is not a boolean', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const storage = {};
  const handler = loadHandler(storage);
  const key = await createTestAgreement(handler);
  const res = await handler(post({ adminSecret: VALID_SECRET, action: 'update', employerKey: key, serviceActive: 'false' }));
  assert.equal(res.statusCode, 400);
});

await test('T27 — successful update of serviceActive to false', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const storage = {};
  const handler = loadHandler(storage);
  const key = await createTestAgreement(handler);
  const res = await handler(post({ adminSecret: VALID_SECRET, action: 'update', employerKey: key, serviceActive: false }));
  assert.equal(res.statusCode, 200);
  const record = JSON.parse(res.body);
  assert.equal(record.serviceActive, false);
});

await test('T28 — successful update of serviceExpiresAt to later date', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const storage = {};
  const handler = loadHandler(storage);
  const key = await createTestAgreement(handler);
  const res = await handler(post({ adminSecret: VALID_SECRET, action: 'update', employerKey: key, serviceExpiresAt: '2028-06-01' }));
  assert.equal(res.statusCode, 200);
  const record = JSON.parse(res.body);
  assert.ok(new Date(record.serviceExpiresAt) >= new Date('2028-06-01'));
});

await test('T29 — successful update of firmName', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const storage = {};
  const handler = loadHandler(storage);
  const key = await createTestAgreement(handler);
  const res = await handler(post({ adminSecret: VALID_SECRET, action: 'update', employerKey: key, firmName: 'Renamed Firm Ltd' }));
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).firmName, 'Renamed Firm Ltd');
});

await test('T30 — update preserves all untouched fields', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const storage = {};
  const handler = loadHandler(storage);
  const key = await createTestAgreement(handler);

  // Fetch original
  const originalRes = await handler(post({ adminSecret: VALID_SECRET, action: 'get', employerKey: key }));
  const original = JSON.parse(originalRes.body);

  // Small delay so updatedAt timestamp differs from original
  await new Promise(r => setTimeout(r, 5));

  // Update only serviceActive
  await handler(post({ adminSecret: VALID_SECRET, action: 'update', employerKey: key, serviceActive: false }));

  // Fetch updated
  const updatedRes = await handler(post({ adminSecret: VALID_SECRET, action: 'get', employerKey: key }));
  const updated = JSON.parse(updatedRes.body);

  // All non-updated fields must be identical
  assert.equal(updated.employerKey,          original.employerKey);
  assert.equal(updated.firmName,             original.firmName);
  assert.equal(updated.employerContactEmail, original.employerContactEmail);
  assert.equal(updated.serviceStartsAt,      original.serviceStartsAt);
  assert.equal(updated.createdAt,            original.createdAt);
  // Only serviceActive and updatedAt should change
  assert.equal(updated.serviceActive, false);
  assert.notEqual(updated.updatedAt, original.updatedAt);
});

// ── Group 6: Edge cases ───────────────────────────────────────────────────────

await test('T31 — 400 for unknown action', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post({ adminSecret: VALID_SECRET, action: 'delete' }));
  assert.equal(res.statusCode, 400);
  assert.match(JSON.parse(res.body).error, /action must be/);
});

await test('T32 — 405 for non-POST method', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler({ httpMethod: 'GET', body: '' });
  assert.equal(res.statusCode, 405);
});

await test('T33 — 400 for malformed JSON body', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler({ httpMethod: 'POST', body: 'not json' });
  assert.equal(res.statusCode, 400);
});

await test('T34 — no CORS wildcard in response headers', async () => {
  process.env.P1_ADMIN_SECRET = VALID_SECRET;
  const handler = loadHandler();
  const res = await handler(post(withSecret()));
  assert.ok(!res.headers['Access-Control-Allow-Origin'], 'Should not expose CORS wildcard');
});

// ── Results ───────────────────────────────────────────────────────────────────

console.log('\n── p1-employer-agreement-write tests ─────────────────────────────\n');
for (const r of results) {
  if (r.ok) {
    console.log(`  ✓  ${r.name}`);
  } else {
    console.error(`  ✗  ${r.name}`);
    console.error(`       ${r.message}`);
  }
}
console.log(`\n  ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
