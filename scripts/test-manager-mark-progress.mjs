/**
 * scripts/test-manager-mark-progress.mjs
 *
 * Focused live tests for the manager-mark-progress endpoint.
 *
 * Tests:
 *   Group 1 — Content section completion
 *   Group 2 — Idempotency
 *   Group 3 — Section type enforcement (practice/reflect rejection)
 *   Group 4 — Module completion conditions and enforcement
 *   Group 5 — Cross-employer isolation
 *   Group 6 — Auth and input validation
 *
 * Required env vars:
 *   JWT_SECRET           — must match Netlify env for target site
 *   NETLIFY_AUTH_TOKEN   — personal access token with Blobs access
 *   NETLIFY_SITE_ID      — must equal 84a86f7f-ebfd-4543-b94a-16cbb4d4c62e
 *
 * Optional:
 *   P1_BASE_URL           — deploy preview URL (prompted if absent)
 *   NETLIFY_SITE_PASSWORD — site password (prompted if absent)
 *   P1_STORE_PREFIX       — blob store prefix (must match Netlify env)
 *
 * Usage:
 *   node --env-file=.env scripts/test-manager-mark-progress.mjs
 */

import { getStore } from '@netlify/blobs';
import { Redis }    from '@upstash/redis';
import crypto       from 'crypto';
import readline     from 'readline';

const GCAI_ML_TEST_SITE_ID = '84a86f7f-ebfd-4543-b94a-16cbb4d4c62e';
const TOPIC_ID             = 'topic-m1-constructive-feedback';

// M1 section indices
const C0 = 0;  // content: Understand
const C1 = 1;  // content: Recognise
const P2 = 2;  // practice: Practise with Michael
const C3 = 3;  // content: Apply
const R4 = 4;  // reflect: Reflect with Michael

// ── Environment ───────────────────────────────────────────────────────────────

const JWT_SECRET         = process.env.JWT_SECRET;
const NETLIFY_AUTH_TOKEN = process.env.NETLIFY_AUTH_TOKEN;
const NETLIFY_SITE_ID    = process.env.NETLIFY_SITE_ID;
const PREFIX             = process.env.P1_STORE_PREFIX ? `${process.env.P1_STORE_PREFIX}-` : '';

const redis = new Redis({
  url:   process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN
});

// ── Guards ────────────────────────────────────────────────────────────────────

if (!NETLIFY_SITE_ID || NETLIFY_SITE_ID.trim() !== GCAI_ML_TEST_SITE_ID) {
  console.error(`Safety: NETLIFY_SITE_ID must equal ${GCAI_ML_TEST_SITE_ID}.`);
  console.error('This script must only run against gcai-ml-test.');
  process.exit(1);
}

if (!JWT_SECRET || !NETLIFY_AUTH_TOKEN) {
  console.error('Missing required env vars: JWT_SECRET, NETLIFY_AUTH_TOKEN');
  process.exit(1);
}

if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
  console.error('Missing required env vars: UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN');
  process.exit(1);
}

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

function mintManagerToken(email, employerKey, overrides = {}) {
  return mintToken({
    role: 'manager-learning', email, employerKey,
    expires: Date.now() + 60 * 60 * 1000,
    ...overrides
  });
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

// ── Setup: two isolated test employer fixtures ────────────────────────────────

const agreementStore = makeStore('p1-employer-agreements');
const rosterStore    = makeStore('p1-manager-roster');

const EMP1_KEY   = crypto.randomUUID();
const EMP2_KEY   = crypto.randomUUID();
const EMAIL1     = `test-mmp-${Date.now()}@example.com`;
const EMAIL2     = `test-mmp2-${Date.now()}@example.com`;
const EMAIL1_B64 = Buffer.from(EMAIL1).toString('base64url');
const EMAIL2_B64 = Buffer.from(EMAIL2).toString('base64url');
const NOW        = new Date().toISOString();

async function createFixture(employerKey, email) {
  await agreementStore.setJSON(employerKey, {
    employerKey, firmName: 'Test Firm', employerContactEmail: 'admin@test.invalid',
    serviceStartsAt:  new Date(Date.now() - 86400000).toISOString(),
    serviceExpiresAt: new Date(Date.now() + 365 * 86400000).toISOString(),
    serviceActive: true, createdAt: NOW, updatedAt: NOW
  });
  const rosterKey = `${employerKey}/${Buffer.from(email).toString('base64url')}`;
  await rosterStore.setJSON(rosterKey, {
    email, employerKey, active: true, addedAt: NOW, updatedAt: NOW, claimedAt: NOW
  });
}

console.log('Creating test fixtures...');
await createFixture(EMP1_KEY, EMAIL1);
await createFixture(EMP2_KEY, EMAIL2);

const TOKEN1 = mintManagerToken(EMAIL1, EMP1_KEY);
const TOKEN2 = mintManagerToken(EMAIL2, EMP2_KEY);

console.log(`  Employer 1: ${EMP1_KEY} / ${EMAIL1}`);
console.log(`  Employer 2: ${EMP2_KEY} / ${EMAIL2}\n`);

// ── Group 1: Content section completion ──────────────────────────────────────

console.log('── Group 1: Content section completion ─────────────────────────────────────\n');

{
  const r = await callFn('manager-mark-progress', { token: TOKEN1, topicId: TOPIC_ID, sectionIndex: C0 });
  assert('T-MMP-01 content section 0 → 200', r.status === 200, `got ${r.status}`);
  assert('T-MMP-02 completedAt present', typeof r.data.completedAt === 'string');
  assert('T-MMP-03 sectionsComplete === 1', r.data.sectionsComplete === 1, `got ${r.data.sectionsComplete}`);
}

{
  const r = await callFn('manager-mark-progress', { token: TOKEN1, topicId: TOPIC_ID, sectionIndex: C1 });
  assert('T-MMP-04 content section 1 → 200', r.status === 200, `got ${r.status}`);
  assert('T-MMP-05 sectionsComplete === 2', r.data.sectionsComplete === 2, `got ${r.data.sectionsComplete}`);
}

{
  const r = await callFn('manager-mark-progress', { token: TOKEN1, topicId: TOPIC_ID, sectionIndex: C3 });
  assert('T-MMP-06 content section 3 → 200', r.status === 200, `got ${r.status}`);
  assert('T-MMP-07 sectionsComplete === 3', r.data.sectionsComplete === 3, `got ${r.data.sectionsComplete}`);
}

// ── Group 2: Idempotency ──────────────────────────────────────────────────────

console.log('\n── Group 2: Idempotency ─────────────────────────────────────────────────────\n');

{
  const r = await callFn('manager-mark-progress', { token: TOKEN1, topicId: TOPIC_ID, sectionIndex: C0 });
  assert('T-MMP-08 repeat content section → 200', r.status === 200, `got ${r.status}`);
  assert('T-MMP-09 alreadyComplete flag set', r.data.alreadyComplete === true, `got ${r.data.alreadyComplete}`);
  assert('T-MMP-10 sectionsComplete unchanged at 3', r.data.sectionsComplete === 3, `got ${r.data.sectionsComplete}`);
}

// ── Group 3: Section type enforcement ────────────────────────────────────────

console.log('\n── Group 3: Section type enforcement ───────────────────────────────────────\n');

{
  const r = await callFn('manager-mark-progress', { token: TOKEN1, topicId: TOPIC_ID, sectionIndex: P2 });
  assert('T-MMP-11 practice section rejected → 400', r.status === 400, `got ${r.status}`);
  assert('T-MMP-12 error mentions debrief', typeof r.data.error === 'string' && r.data.error.includes('debrief'));
}

{
  const r = await callFn('manager-mark-progress', { token: TOKEN1, topicId: TOPIC_ID, sectionIndex: R4 });
  assert('T-MMP-13 reflect without flag rejected → 400', r.status === 400, `got ${r.status}`);
  assert('T-MMP-14 error mentions markModuleComplete', typeof r.data.error === 'string' && r.data.error.includes('markModuleComplete'));
}

// ── Group 4: Module completion enforcement ────────────────────────────────────

console.log('\n── Group 4: Module completion enforcement ──────────────────────────────────\n');

{
  // All content sections done but practice/reflect not done — should fail with 409
  const r = await callFn('manager-mark-progress', { token: TOKEN1, topicId: TOPIC_ID, sectionIndex: R4, markModuleComplete: true });
  assert('T-MMP-15 module complete before practice → 409', r.status === 409, `got ${r.status}`);
  assert('T-MMP-16 missingSections array present', Array.isArray(r.data.missingSections), `got ${JSON.stringify(r.data.missingSections)}`);
  const missedP2 = Array.isArray(r.data.missingSections) && r.data.missingSections.find(s => s.sectionIndex === P2);
  const missedR4 = Array.isArray(r.data.missingSections) && r.data.missingSections.find(s => s.sectionIndex === R4);
  assert('T-MMP-17 practice listed in missingSections', !!missedP2, `missing: ${JSON.stringify(r.data.missingSections)}`);
  assert('T-MMP-18 reflect listed in missingSections', !!missedR4, `missing: ${JSON.stringify(r.data.missingSections)}`);
}

// Directly write practice completedAt and reflect firstExchangeAt (simulating ai-manager-coach writes)
const progressKey1 = `mgr:progress:${EMP1_KEY}:${EMAIL1_B64}:${TOPIC_ID}`;
const progressKey2 = `mgr:progress:${EMP2_KEY}:${EMAIL2_B64}:${TOPIC_ID}`;
const existing1 = await redis.get(progressKey1);
await redis.set(progressKey1, {
  ...existing1,
  sections: {
    ...(existing1 ? existing1.sections : {}),
    [String(P2)]: { completedAt: NOW },
    [String(R4)]: { firstExchangeAt: NOW }
  },
  updatedAt: NOW
});

{
  // All conditions now met
  const r = await callFn('manager-mark-progress', { token: TOKEN1, topicId: TOPIC_ID, sectionIndex: R4, markModuleComplete: true });
  assert('T-MMP-19 module complete with all conditions met → 200', r.status === 200, `got ${r.status} — ${JSON.stringify(r.data)}`);
  assert('T-MMP-20 moduleCompletedAt present', typeof r.data.moduleCompletedAt === 'string');
  assert('T-MMP-21 sectionsComplete === 5', r.data.sectionsComplete === 5, `got ${r.data.sectionsComplete}`);
}

{
  // Idempotent module completion
  const r = await callFn('manager-mark-progress', { token: TOKEN1, topicId: TOPIC_ID, sectionIndex: R4, markModuleComplete: true });
  assert('T-MMP-22 repeat module complete → 200', r.status === 200, `got ${r.status}`);
  assert('T-MMP-23 alreadyComplete flag set on repeat', r.data.alreadyComplete === true, `got ${r.data.alreadyComplete}`);
}

// Verify stored record is correct
const stored1 = await redis.get(progressKey1);
assert('T-MMP-24 stored record has 5 sections', stored1 && Object.keys(stored1.sections || {}).length === 5, `got ${stored1 && Object.keys(stored1.sections || {}).length}`);
assert('T-MMP-25 moduleCompletedAt in stored record', stored1 && typeof stored1.moduleCompletedAt === 'string');
assert('T-MMP-26 reflect firstExchangeAt preserved in stored record', stored1 && stored1.sections && stored1.sections[String(R4)] && typeof stored1.sections[String(R4)].firstExchangeAt === 'string');

// ── Group 5: Cross-employer isolation ────────────────────────────────────────

console.log('\n── Group 5: Cross-employer isolation ───────────────────────────────────────\n');

{
  // EMP2 starts fresh — should not inherit EMP1's progress
  const r = await callFn('manager-mark-progress', { token: TOKEN2, topicId: TOPIC_ID, sectionIndex: C0 });
  assert('T-MMP-27 emp2 content section → 200', r.status === 200, `got ${r.status}`);
  assert('T-MMP-28 emp2 sectionsComplete starts at 1 (not carried from emp1)', r.data.sectionsComplete === 1, `got ${r.data.sectionsComplete}`);
}

{
  // Cross-employer token: EMAIL2 email but EMP1 key — roster check must fail
  const crossToken = mintManagerToken(EMAIL2, EMP1_KEY);
  const r = await callFn('manager-mark-progress', { token: crossToken, topicId: TOPIC_ID, sectionIndex: C0 });
  assert('T-MMP-29 cross-employer token rejected → 403', r.status === 403, `got ${r.status}`);
}

// ── Group 6: Auth and input validation ───────────────────────────────────────

console.log('\n── Group 6: Auth and input validation ──────────────────────────────────────\n');

{
  const r = await callFn('manager-mark-progress', { token: 'not.a.valid.token', topicId: TOPIC_ID, sectionIndex: C0 });
  assert('T-MMP-30 invalid token → 401', r.status === 401, `got ${r.status}`);
}

{
  const expiredToken = mintManagerToken(EMAIL1, EMP1_KEY, { expires: Date.now() - 1000 });
  const r = await callFn('manager-mark-progress', { token: expiredToken, topicId: TOPIC_ID, sectionIndex: C0 });
  assert('T-MMP-31 expired token → 401', r.status === 401, `got ${r.status}`);
}

{
  const r = await callFn('manager-mark-progress', { token: TOKEN1, topicId: 'nonexistent-topic-id', sectionIndex: C0 });
  assert('T-MMP-32 unknown topicId → 400', r.status === 400, `got ${r.status}`);
}

{
  const r = await callFn('manager-mark-progress', { token: TOKEN1, topicId: TOPIC_ID, sectionIndex: 999 });
  assert('T-MMP-33 out-of-range sectionIndex → 400', r.status === 400, `got ${r.status}`);
}

{
  const r = await callFn('manager-mark-progress', { token: TOKEN1, topicId: TOPIC_ID, sectionIndex: 'not-a-number' });
  assert('T-MMP-34 non-integer sectionIndex → 400', r.status === 400, `got ${r.status}`);
}

// ── Teardown ──────────────────────────────────────────────────────────────────

console.log('\nCleaning up test fixtures...');
await Promise.allSettled([
  agreementStore.delete(EMP1_KEY),
  agreementStore.delete(EMP2_KEY),
  rosterStore.delete(`${EMP1_KEY}/${EMAIL1_B64}`),
  rosterStore.delete(`${EMP2_KEY}/${EMAIL2_B64}`),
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
