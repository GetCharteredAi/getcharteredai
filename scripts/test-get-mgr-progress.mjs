/**
 * scripts/test-get-mgr-progress.mjs
 *
 * Focused live tests for the get-mgr-progress endpoint and the
 * p1-employer-agreement-write action:'issue-token' path.
 *
 * Tests:
 *   Group 1 — action:get — single manager progress
 *   Group 2 — action:list — all managers under employer
 *   Group 3 — Cross-employer isolation
 *   Group 4 — Auth and validation
 *   Group 5 — issue-token (employer JWT issuance via agreement-write)
 *
 * Required env vars:
 *   JWT_SECRET               — must match Netlify env for target site
 *   P1_ADMIN_SECRET          — admin secret for p1-employer-agreement-write
 *   NETLIFY_AUTH_TOKEN       — personal access token with Blobs access
 *   NETLIFY_SITE_ID          — must equal 84a86f7f-ebfd-4543-b94a-16cbb4d4c62e
 *   UPSTASH_REDIS_REST_URL   — Upstash Redis URL for gcai-ml-test
 *   UPSTASH_REDIS_REST_TOKEN — Upstash Redis token for gcai-ml-test
 *
 * Optional:
 *   P1_BASE_URL           — deploy preview URL (prompted if absent)
 *   NETLIFY_SITE_PASSWORD — site password (prompted if absent)
 *   P1_STORE_PREFIX       — blob store prefix (must match Netlify env)
 *
 * Usage:
 *   node --env-file=.env scripts/test-get-mgr-progress.mjs
 */

import { getStore } from '@netlify/blobs';
import { Redis }    from '@upstash/redis';
import crypto       from 'crypto';
import readline     from 'readline';

const GCAI_ML_TEST_SITE_ID = '84a86f7f-ebfd-4543-b94a-16cbb4d4c62e';
const TOPIC_ID             = 'topic-m1-constructive-feedback';

// ── Environment ───────────────────────────────────────────────────────────────

const JWT_SECRET         = process.env.JWT_SECRET;
const P1_ADMIN_SECRET    = process.env.P1_ADMIN_SECRET;
const NETLIFY_AUTH_TOKEN = process.env.NETLIFY_AUTH_TOKEN;
const NETLIFY_SITE_ID    = process.env.NETLIFY_SITE_ID;
const PREFIX             = process.env.P1_STORE_PREFIX ? `${process.env.P1_STORE_PREFIX}-` : '';

// ── Guards ────────────────────────────────────────────────────────────────────

if (!NETLIFY_SITE_ID || NETLIFY_SITE_ID.trim() !== GCAI_ML_TEST_SITE_ID) {
  console.error(`Safety: NETLIFY_SITE_ID must equal ${GCAI_ML_TEST_SITE_ID}.`);
  console.error('This script must only run against gcai-ml-test.');
  process.exit(1);
}

if (!JWT_SECRET || !NETLIFY_AUTH_TOKEN || !P1_ADMIN_SECRET) {
  console.error('Missing required env vars: JWT_SECRET, NETLIFY_AUTH_TOKEN, P1_ADMIN_SECRET');
  process.exit(1);
}

if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
  console.error('Missing required env vars: UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN');
  process.exit(1);
}

const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });

// ── Resolve URL ───────────────────────────────────────────────────────────────

let BASE_URL = (process.env.P1_BASE_URL || '').trim().replace(/\/$/, '');

if (!BASE_URL) {
  if (!process.stdin.isTTY) {
    console.error('P1_BASE_URL is not set and no TTY is available for interactive prompt.');
    process.exit(1);
  }
  BASE_URL = await new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('Deploy preview URL: ', url => { rl.close(); resolve(url.trim().replace(/\/$/, '')); });
  });
}

// ── Site password ─────────────────────────────────────────────────────────────

let NETLIFY_COOKIE = '';
const activeSitePassword = process.env.NETLIFY_SITE_PASSWORD || '';

if (activeSitePassword) {
  const r = await fetch(`${BASE_URL}/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password: activeSitePassword }),
    redirect: 'manual'
  });
  const raw = r.headers.get('set-cookie') || '';
  NETLIFY_COOKIE = raw.split(';')[0];
  if (!NETLIFY_COOKIE) {
    console.error('Site password exchange returned no cookie — wrong password or gate not active.');
    process.exit(1);
  }
  console.log('Site password accepted.\n');
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeStore(name) {
  return getStore({ name: `${PREFIX}${name}`, siteID: GCAI_ML_TEST_SITE_ID, token: NETLIFY_AUTH_TOKEN });
}

function mintToken(payload) {
  const tokenData = Buffer.from(JSON.stringify(payload)).toString('base64');
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(tokenData).digest('base64url');
  return `${tokenData}.${sig}`;
}

function mintEmployerToken(employerKey, overrides = {}) {
  return mintToken({ role: 'employer', employerKey, expires: Date.now() + 60 * 60 * 1000, ...overrides });
}

function mintManagerToken(email, employerKey) {
  return mintToken({ role: 'manager-learning', email, employerKey, expires: Date.now() + 60 * 60 * 1000 });
}

function reqHeaders() {
  const h = { 'Content-Type': 'application/json' };
  if (NETLIFY_COOKIE) h['Cookie'] = NETLIFY_COOKIE;
  return h;
}

async function callFn(path, body) {
  let res;
  try {
    res = await fetch(`${BASE_URL}/.netlify/functions/${path}`, {
      method: 'POST', headers: reqHeaders(), body: JSON.stringify(body)
    });
  } catch (e) {
    throw new Error(`Network error calling ${path}: ${e.message}`);
  }
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

// ── Assertion helpers ─────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
const failures = [];

function assert(label, condition, detail = '') {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    const msg = detail ? `  ✗ ${label}: ${detail}` : `  ✗ ${label}`;
    console.log(msg);
    failed++;
    failures.push(label);
  }
}

// ── Setup ─────────────────────────────────────────────────────────────────────

const agreementStore = makeStore('p1-employer-agreements');

const EMP1_KEY   = crypto.randomUUID();
const EMP2_KEY   = crypto.randomUUID();
const EMAIL1     = `test-gmp-${Date.now()}@example.com`;
const EMAIL2     = `test-gmp2-${Date.now()}@example.com`;
const EMAIL1_B64 = Buffer.from(EMAIL1).toString('base64url');
const EMAIL2_B64 = Buffer.from(EMAIL2).toString('base64url');
const NOW        = new Date().toISOString();

async function createAgreement(employerKey) {
  await agreementStore.setJSON(employerKey, {
    employerKey, firmName: 'Test Firm', employerContactEmail: 'admin@test.invalid',
    serviceStartsAt:  new Date(Date.now() - 86400000).toISOString(),
    serviceExpiresAt: new Date(Date.now() + 365 * 86400000).toISOString(),
    serviceActive: true, createdAt: NOW, updatedAt: NOW
  });
}

console.log('Creating test fixtures...');
await createAgreement(EMP1_KEY);
await createAgreement(EMP2_KEY);

// EMP1 EMAIL1: complete module with firstExchangeAt included to verify it is never exposed
const progressKey1 = `mgr:progress:${EMP1_KEY}:${EMAIL1_B64}:${TOPIC_ID}`;
await redis.set(progressKey1, {
  topicId: TOPIC_ID, email: EMAIL1, employerKey: EMP1_KEY,
  sections: {
    '0': { completedAt: NOW },
    '1': { completedAt: NOW },
    '2': { completedAt: NOW },
    '3': { completedAt: NOW },
    '4': { firstExchangeAt: NOW, completedAt: NOW }
  },
  moduleCompletedAt: NOW,
  startedAt:         NOW,
  updatedAt:         NOW
});

// EMP2 EMAIL2: in-progress (1 section complete, no module completion)
const progressKey2 = `mgr:progress:${EMP2_KEY}:${EMAIL2_B64}:${TOPIC_ID}`;
await redis.set(progressKey2, {
  topicId: TOPIC_ID, email: EMAIL2, employerKey: EMP2_KEY,
  sections: { '0': { completedAt: NOW } },
  moduleCompletedAt: null,
  startedAt:         NOW,
  updatedAt:         NOW
});

const EMP1_TOKEN = mintEmployerToken(EMP1_KEY);
const EMP2_TOKEN = mintEmployerToken(EMP2_KEY);

console.log(`  Employer 1: ${EMP1_KEY} / ${EMAIL1}`);
console.log(`  Employer 2: ${EMP2_KEY} / ${EMAIL2}\n`);

// ── Group 1: action:get — single manager ──────────────────────────────────────

console.log('── Group 1: action:get — single manager ────────────────────────────────────\n');

{
  const r = await callFn('get-mgr-progress', { token: EMP1_TOKEN, action: 'get', email: EMAIL1 });
  assert('T-GMP-01 action:get → 200', r.status === 200, `got ${r.status}`);
  assert('T-GMP-02 managers array present', Array.isArray(r.data.managers), `got ${JSON.stringify(r.data)}`);
  assert('T-GMP-03 one manager entry', Array.isArray(r.data.managers) && r.data.managers.length === 1, `got ${r.data.managers && r.data.managers.length}`);

  const mgr = r.data.managers && r.data.managers[0];
  assert('T-GMP-04 email matches', mgr && mgr.email === EMAIL1, `got ${mgr && mgr.email}`);
  assert('T-GMP-05 modules array present', mgr && Array.isArray(mgr.modules));

  const mod = mgr && mgr.modules && mgr.modules[0];
  assert('T-GMP-06 topicId present and correct', mod && mod.topicId === TOPIC_ID, `got ${mod && mod.topicId}`);
  assert('T-GMP-07 title present', mod && typeof mod.title === 'string' && mod.title.length > 0);
  assert('T-GMP-08 moduleCompletedAt present', mod && typeof mod.moduleCompletedAt === 'string');
  assert('T-GMP-09 startedAt present', mod && typeof mod.startedAt === 'string');
  assert('T-GMP-10 sectionsComplete === 5', mod && mod.sectionsComplete === 5, `got ${mod && mod.sectionsComplete}`);
  assert('T-GMP-11 totalSections present', mod && typeof mod.totalSections === 'number');

  // Privacy: server fields must not leak to employer response
  assert('T-GMP-12 firstExchangeAt NOT in module summary', mod && !('firstExchangeAt' in mod));
  assert('T-GMP-13 no messages/transcript in response', mod && !mod.messages && !mod.transcript && !mod.conversation);

  // Sections object is NOT included in employer summary (toModuleSummary strips it)
  assert('T-GMP-14 sections detail NOT exposed to employer', mod && !mod.sections);
}

console.log('\n── Group 2: action:list — all managers ─────────────────────────────────────\n');

{
  const r = await callFn('get-mgr-progress', { token: EMP1_TOKEN, action: 'list' });
  assert('T-GMP-15 action:list → 200', r.status === 200, `got ${r.status}`);
  assert('T-GMP-16 managers array present', Array.isArray(r.data.managers));
  assert('T-GMP-17 exactly 1 manager under emp1', Array.isArray(r.data.managers) && r.data.managers.length === 1, `got ${r.data.managers && r.data.managers.length}`);

  const mgr = r.data.managers && r.data.managers[0];
  assert('T-GMP-18 list entry has email', mgr && typeof mgr.email === 'string');
  assert('T-GMP-19 list entry has modules array', mgr && Array.isArray(mgr.modules));
}

console.log('\n── Group 3: Cross-employer isolation ───────────────────────────────────────\n');

{
  // EMP2 token queries EMAIL1 — progress exists under EMP1, not EMP2 → empty modules
  const r = await callFn('get-mgr-progress', { token: EMP2_TOKEN, action: 'get', email: EMAIL1 });
  assert('T-GMP-20 emp2 token cannot see emp1 manager → 200', r.status === 200, `got ${r.status}`);
  const mgr = r.data.managers && r.data.managers[0];
  assert('T-GMP-21 cross-employer query returns empty modules', mgr && Array.isArray(mgr.modules) && mgr.modules.length === 0, `got ${mgr && mgr.modules && mgr.modules.length}`);
}

{
  // EMP2 list must only show EMP2 managers
  const r = await callFn('get-mgr-progress', { token: EMP2_TOKEN, action: 'list' });
  assert('T-GMP-22 emp2 list only shows emp2 managers', r.status === 200 && Array.isArray(r.data.managers) && r.data.managers.length === 1, `got ${r.data.managers && r.data.managers.length}`);
  const mgr = r.data.managers && r.data.managers[0];
  assert('T-GMP-23 emp2 list email matches emp2 email', mgr && mgr.email === EMAIL2, `got ${mgr && mgr.email}`);
}

console.log('\n── Group 4: Auth and validation ────────────────────────────────────────────\n');

{
  const r = await callFn('get-mgr-progress', { token: 'not.a.valid.token', action: 'list' });
  assert('T-GMP-24 invalid token → 401', r.status === 401, `got ${r.status}`);
}

{
  // Manager-learning token must be rejected (wrong role)
  const mgrToken = mintManagerToken(EMAIL1, EMP1_KEY);
  const r = await callFn('get-mgr-progress', { token: mgrToken, action: 'list' });
  assert('T-GMP-25 manager-learning token rejected → 403', r.status === 403, `got ${r.status}`);
}

{
  const expiredToken = mintEmployerToken(EMP1_KEY, { expires: Date.now() - 1000 });
  const r = await callFn('get-mgr-progress', { token: expiredToken, action: 'list' });
  assert('T-GMP-26 expired employer token → 401', r.status === 401, `got ${r.status}`);
}

{
  const r = await callFn('get-mgr-progress', { token: EMP1_TOKEN, action: 'invalid-action' });
  assert('T-GMP-27 unknown action → 400', r.status === 400, `got ${r.status}`);
}

{
  // action:get without email
  const r = await callFn('get-mgr-progress', { token: EMP1_TOKEN, action: 'get' });
  assert('T-GMP-28 action:get without email → 400', r.status === 400, `got ${r.status}`);
}

console.log('\n── Group 5: issue-token (p1-employer-agreement-write) ──────────────────────\n');

{
  const r = await callFn('p1-employer-agreement-write', {
    adminSecret: P1_ADMIN_SECRET, action: 'issue-token', employerKey: EMP1_KEY
  });
  assert('T-GMP-29 issue-token default TTL → 200', r.status === 200, `got ${r.status}`);
  assert('T-GMP-30 token string returned', typeof r.data.token === 'string' && r.data.token.length > 0);
  assert('T-GMP-31 expiresAt ISO string returned', typeof r.data.expiresAt === 'string');

  if (typeof r.data.token === 'string') {
    // The issued token must work for get-mgr-progress
    const r2 = await callFn('get-mgr-progress', { token: r.data.token, action: 'list' });
    assert('T-GMP-32 issued token works for get-mgr-progress', r2.status === 200, `got ${r2.status}`);
  }
}

{
  // Custom TTL within limit
  const r = await callFn('p1-employer-agreement-write', {
    adminSecret: P1_ADMIN_SECRET, action: 'issue-token', employerKey: EMP1_KEY, ttlDays: 1
  });
  assert('T-GMP-33 issue-token ttlDays:1 → 200', r.status === 200, `got ${r.status}`);
}

{
  // TTL exceeds max
  const r = await callFn('p1-employer-agreement-write', {
    adminSecret: P1_ADMIN_SECRET, action: 'issue-token', employerKey: EMP1_KEY, ttlDays: 31
  });
  assert('T-GMP-34 ttlDays > 30 → 400', r.status === 400, `got ${r.status}`);
}

{
  // TTL below min
  const r = await callFn('p1-employer-agreement-write', {
    adminSecret: P1_ADMIN_SECRET, action: 'issue-token', employerKey: EMP1_KEY, ttlDays: 0
  });
  assert('T-GMP-35 ttlDays = 0 → 400', r.status === 400, `got ${r.status}`);
}

{
  // Wrong admin secret
  const r = await callFn('p1-employer-agreement-write', {
    adminSecret: 'wrong-secret', action: 'issue-token', employerKey: EMP1_KEY
  });
  assert('T-GMP-36 wrong admin secret → 403', r.status === 403, `got ${r.status}`);
}

{
  // Unknown employer key
  const r = await callFn('p1-employer-agreement-write', {
    adminSecret: P1_ADMIN_SECRET, action: 'issue-token', employerKey: crypto.randomUUID()
  });
  assert('T-GMP-37 unknown employerKey → 404', r.status === 404, `got ${r.status}`);
}

// ── Teardown ──────────────────────────────────────────────────────────────────

console.log('\nCleaning up test fixtures...');
await Promise.allSettled([
  agreementStore.delete(EMP1_KEY),
  agreementStore.delete(EMP2_KEY),
  redis.del(progressKey1),
  redis.del(progressKey2)
]);
console.log('Cleanup complete.\n');

// ── Results ───────────────────────────────────────────────────────────────────

console.log(`── Results: ${passed} passed, ${failed} failed ────────────────────────────────\n`);
if (failures.length) {
  console.log('Failed tests:');
  failures.forEach(f => console.log(`  ✗ ${f}`));
  console.log('');
}
process.exit(failed > 0 ? 1 : 0);
