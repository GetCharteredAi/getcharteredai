/**
 * scripts/test-m1-e2e-live.mjs
 *
 * End-to-end live test for M1 "Giving Constructive Feedback" on gcai-ml-test.
 *
 * Tests:
 *   Group 1 — M1 topic loading (get-manager-lesson)
 *   Group 2 — Practice session: Michael as Jordan (ai-manager-coach, mode=practice)
 *   Group 3 — Debrief and reflect (endPractice=true, mode=coach)
 *   Group 4 — Redis credit enforcement and failed-request safety
 *
 * Required env vars (all passed by run-m1-e2e.mjs; never read from .env directly):
 *   JWT_SECRET               — must match the value in Netlify env for gcai-ml-test
 *   MGR_AI_MONTHLY_ALLOWANCE — monthly credit limit (fetched from Netlify env by runner)
 *   NETLIFY_AUTH_TOKEN       — personal access token with Blobs write access
 *   NETLIFY_SITE_ID          — must equal 84a86f7f-ebfd-4543-b94a-16cbb4d4c62e
 *   UPSTASH_REDIS_REST_URL   — Upstash REST endpoint (for direct counter verification)
 *   UPSTASH_REDIS_REST_TOKEN — Upstash REST token
 *
 * Optional env vars:
 *   P1_BASE_URL              — deploy preview URL (prompted if absent)
 *   NETLIFY_SITE_PASSWORD    — site password (prompted if absent)
 *   P1_STORE_PREFIX          — blob store prefix (must match Netlify env)
 *
 * Usage:
 *   node --env-file=.env scripts/run-m1-e2e.mjs
 *
 * Credentials are never printed or logged.
 */

import { getStore } from '@netlify/blobs';
import { Redis }    from '@upstash/redis';
import crypto       from 'crypto';
import readline     from 'readline';

// ── Constants ─────────────────────────────────────────────────────────────────

const GCAI_ML_TEST_SITE_ID = '84a86f7f-ebfd-4543-b94a-16cbb4d4c62e';
const TOPIC_ID             = 'topic-m1-constructive-feedback';
const PRACTICE_SECTION     = 2;   // section index for "Practise with Michael"
const REFLECT_SECTION      = 4;   // section index for "Reflect with Michael"

// ── Environment ───────────────────────────────────────────────────────────────

const JWT_SECRET             = process.env.JWT_SECRET;
const MGR_AI_MONTHLY_ALLOW   = parseInt(process.env.MGR_AI_MONTHLY_ALLOWANCE, 10);
const NETLIFY_AUTH_TOKEN     = process.env.NETLIFY_AUTH_TOKEN;
const NETLIFY_SITE_ID        = process.env.NETLIFY_SITE_ID;
const SITE_PASSWORD          = process.env.NETLIFY_SITE_PASSWORD || '';
const PREFIX                 = process.env.P1_STORE_PREFIX ? `${process.env.P1_STORE_PREFIX}-` : '';
const UPSTASH_URL            = process.env.UPSTASH_REDIS_REST_URL;
const UPSTASH_TOKEN          = process.env.UPSTASH_REDIS_REST_TOKEN;

// ── Guard 1: site ID must match gcai-ml-test ──────────────────────────────────

if (!NETLIFY_SITE_ID || NETLIFY_SITE_ID.trim() !== GCAI_ML_TEST_SITE_ID) {
  console.error(`Safety: NETLIFY_SITE_ID does not match gcai-ml-test (${GCAI_ML_TEST_SITE_ID}).`);
  console.error('This script must only run against gcai-ml-test. Check .env.');
  process.exit(1);
}

// ── Guard 2: required credentials ────────────────────────────────────────────

if (!JWT_SECRET || !NETLIFY_AUTH_TOKEN) {
  console.error('Missing required env vars: JWT_SECRET, NETLIFY_AUTH_TOKEN');
  console.error('Run via: node --env-file=.env scripts/run-m1-e2e.mjs');
  process.exit(1);
}

if (!Number.isInteger(MGR_AI_MONTHLY_ALLOW) || MGR_AI_MONTHLY_ALLOW <= 0) {
  console.error('MGR_AI_MONTHLY_ALLOWANCE must be a positive integer. Check runner script.');
  process.exit(1);
}

if (!UPSTASH_URL || !UPSTASH_TOKEN) {
  console.error('Missing UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN.');
  console.error('These are needed for direct Redis counter verification.');
  process.exit(1);
}

// ── Resolve deploy preview URL ────────────────────────────────────────────────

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

// ── Guard 3: verify P1_BASE_URL belongs to gcai-ml-test ──────────────────────

console.log('\nVerifying target URL belongs to gcai-ml-test...');

let siteName;
try {
  const res = await fetch(`https://api.netlify.com/api/v1/sites/${GCAI_ML_TEST_SITE_ID}`, {
    headers: { Authorization: `Bearer ${NETLIFY_AUTH_TOKEN}` }
  });
  if (!res.ok) {
    console.error(`Cannot verify target site: Netlify API returned ${res.status}.`);
    process.exit(1);
  }
  siteName = (await res.json()).name;
} catch (e) {
  console.error(`Cannot verify target site: ${e.message}`);
  process.exit(1);
}

let targetHostname;
try { targetHostname = new URL(BASE_URL).hostname; }
catch { console.error(`P1_BASE_URL is not a valid URL: "${BASE_URL}"`); process.exit(1); }

if (!targetHostname.endsWith('.netlify.app') || !targetHostname.includes(siteName)) {
  console.error(`Safety: "${BASE_URL}" does not appear to belong to site "${siteName}".`);
  process.exit(1);
}

console.log(`Verified: ${targetHostname} → site "${siteName}"`);

// ── Site password exchange ────────────────────────────────────────────────────

let NETLIFY_COOKIE = '';

if (!SITE_PASSWORD && process.stdin.isTTY) {
  const pw = await new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('gcai-ml-test site password (Enter to skip): ', p => { rl.close(); resolve(p.trim()); });
  });
  if (pw) process.env.NETLIFY_SITE_PASSWORD = pw;
}

const activeSitePassword = process.env.NETLIFY_SITE_PASSWORD || '';

if (activeSitePassword) {
  console.log('\nExchanging site password for session cookie...');
  try {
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
    console.log('Session cookie obtained.');
  } catch (e) {
    console.error(`Site password exchange failed: ${e.message}`);
    process.exit(1);
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeStore(name) {
  return getStore({ name: `${PREFIX}${name}`, siteID: GCAI_ML_TEST_SITE_ID, token: NETLIFY_AUTH_TOKEN });
}

function mintManagerToken(email, employerKey, overrides = {}) {
  const payload = JSON.stringify({
    role: 'manager-learning', email, employerKey,
    expires: Date.now() + 60 * 60 * 1000,
    ...overrides
  });
  const tokenData = Buffer.from(payload).toString('base64');
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(tokenData).digest('base64url');
  return `${tokenData}.${sig}`;
}

function headers() {
  const h = { 'Content-Type': 'application/json' };
  if (NETLIFY_COOKIE) h['Cookie'] = NETLIFY_COOKIE;
  return h;
}

async function callFn(path, body) {
  let res;
  try {
    res = await fetch(`${BASE_URL}/.netlify/functions/${path}`, {
      method: 'POST', headers: headers(), body: JSON.stringify(body)
    });
  } catch (e) {
    throw new Error(`Network error: ${e.message}`);
  }
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

// ── Redis direct access (for counter verification and seeding) ────────────────

const redis = new Redis({ url: UPSTASH_URL, token: UPSTASH_TOKEN });

async function getCounter(key) {
  const v = await redis.get(key);
  return v === null ? 0 : Number(v);
}

async function setCounter(key, value, expireAt) {
  await redis.set(key, String(value));
  if (expireAt) await redis.expireat(key, expireAt);
}

async function delCounter(key) {
  await redis.del(key);
}

function currentMonthKey() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function endOfMonthUnix() {
  const d    = new Date();
  const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
  return Math.floor(next.getTime() / 1000);
}

// ── Test runner ───────────────────────────────────────────────────────────────

let passed = 0, failed = 0;
const failures = [];

async function test(label, fn) {
  try {
    await fn();
    console.log(`  PASS  ${label}`);
    passed++;
  } catch (e) {
    console.log(`  FAIL  ${label}`);
    console.log(`        ${e.message}`);
    failures.push({ label, message: e.message });
    failed++;
  }
}

// ── Unique, disposable fixture identifiers ────────────────────────────────────

const RUN_ID        = Date.now();
const TEST_EMAIL    = `m1-e2e-${RUN_ID}@test.internal`;
const TEST_EMPLOYER = crypto.randomUUID();
const EMAIL_B64     = Buffer.from(TEST_EMAIL).toString('base64url');
const ROSTER_KEY    = `${TEST_EMPLOYER}/${EMAIL_B64}`;
const CREDIT_KEY    = `mgr:usage:${TEST_EMPLOYER}:${EMAIL_B64}:${currentMonthKey()}`;

const agreementStore = makeStore('p1-employer-agreements');
const rosterStore    = makeStore('p1-manager-roster');

console.log(`\nTest run: ${RUN_ID}`);
console.log(`Employer: ${TEST_EMPLOYER}`);
console.log(`Manager:  ${TEST_EMAIL}`);
console.log(`Credit key: ${CREDIT_KEY}\n`);

// ── Cleanup tracking ──────────────────────────────────────────────────────────

let agreementWritten = false;
let rosterWritten    = false;
let agreementDeleted = false;
let rosterDeleted    = false;
let redisDeleted     = false;

// ── Setup + tests + teardown ──────────────────────────────────────────────────

try {

  console.log('Writing ephemeral test fixtures to Netlify Blobs (gcai-ml-test)...');

  const now = new Date().toISOString();

  await agreementStore.setJSON(TEST_EMPLOYER, {
    employerKey:          TEST_EMPLOYER,
    firmName:             'M1 E2E Test Firm (ephemeral)',
    employerContactEmail: 'm1-e2e@test.internal',
    serviceStartsAt:      new Date(Date.now() - 86_400_000).toISOString(),
    serviceExpiresAt:     new Date(Date.now() + 365 * 86_400_000).toISOString(),
    serviceActive:        true,
    createdAt:            now,
    updatedAt:            now,
    notes:                'Ephemeral — test-m1-e2e-live.mjs'
  });
  agreementWritten = true;

  await rosterStore.setJSON(ROSTER_KEY, {
    email:       TEST_EMAIL,
    employerKey: TEST_EMPLOYER,
    active:      true,
    addedAt:     now,
    updatedAt:   now,
    claimedAt:   now
  });
  rosterWritten = true;

  console.log('Fixtures written.\n');

  const token = mintManagerToken(TEST_EMAIL, TEST_EMPLOYER);

  // ── Group 1: M1 topic loading ──────────────────────────────────────────────

  console.log('1 — M1 topic loading (get-manager-lesson)');

  let m1Topic;

  await test('T-LD01  get-manager-lesson → 200 with topic-m1-constructive-feedback', async () => {
    const { status, data } = await callFn('get-manager-lesson', { token });
    if (status === 401) throw new Error(`JWT check failed — JWT_SECRET may not match Netlify env. Body: ${JSON.stringify(data)}`);
    if (status === 403) throw new Error(`Blobs auth check failed: ${JSON.stringify(data)}`);
    if (status === 503) throw new Error(`Service unavailable — Blobs or loader error: ${JSON.stringify(data)}`);
    if (status !== 200) throw new Error(`Unexpected ${status}: ${JSON.stringify(data)}`);
    if (!data.authorized) throw new Error('authorized flag missing from 200 response');
    const topic = (data.topics || []).find(t => t.id === TOPIC_ID);
    if (!topic) throw new Error(`Topic "${TOPIC_ID}" not found in response. Topics returned: ${JSON.stringify((data.topics||[]).map(t=>t.id))}`);
    m1Topic = topic;
  });

  await test('T-LD02  M1 has exactly 5 sections in correct stage order', async () => {
    if (!m1Topic) throw new Error('Topic not loaded (T-LD01 failed)');
    if (!Array.isArray(m1Topic.sections) || m1Topic.sections.length !== 5) {
      throw new Error(`Expected 5 sections, got ${m1Topic.sections?.length ?? 'none'}`);
    }
    const types = m1Topic.sections.map(s => s.sectionType);
    const expected = ['content', 'content', 'practice', 'content', 'reflect'];
    if (JSON.stringify(types) !== JSON.stringify(expected)) {
      throw new Error(`Section order mismatch. Expected ${JSON.stringify(expected)}, got ${JSON.stringify(types)}`);
    }
  });

  await test('T-LD03  practiceCharacter is absent from client response (server-only field stripped)', async () => {
    if (!m1Topic) throw new Error('Topic not loaded (T-LD01 failed)');
    const practiceSection = m1Topic.sections[PRACTICE_SECTION];
    if ('practiceCharacter' in practiceSection) {
      throw new Error('practiceCharacter present in client response — server-only field leaked');
    }
  });

  await test('T-LD04  practicePrompt mentions advance notice (content integrity check)', async () => {
    if (!m1Topic) throw new Error('Topic not loaded (T-LD01 failed)');
    const prompt = m1Topic.sections[PRACTICE_SECTION].practicePrompt || '';
    if (!prompt.includes('yesterday')) {
      throw new Error(`practicePrompt does not reflect advance-notice revision. Got: "${prompt.slice(0, 120)}…"`);
    }
  });

  // ── Group 2: Practice session (Michael as Jordan) ──────────────────────────

  console.log('\n2 — Practice session (Michael as Jordan)');

  const practiceHistory = [];

  await test('T-PR01  practice turn 1: manager opens with SBI → Jordan responds in character', async () => {
    const userMsg = "I wanted to talk through something with you about your reports. In the last four you've submitted, the action points were buried in the body text rather than clearly signposted — that's the pattern I noticed. The client uses those sections to plan their next steps, so when the structure makes it harder to find them, it creates extra work on their end. Can you talk me through how you've been approaching those sections?";
    practiceHistory.push({ role: 'user', content: userMsg });

    const { status, data } = await callFn('ai-manager-coach', {
      token,
      mode:         'practice',
      topicId:      TOPIC_ID,
      sectionIndex: PRACTICE_SECTION,
      messages:     practiceHistory
    });

    if (status === 429) throw new Error(`Credit limit hit unexpectedly on first call: ${JSON.stringify(data)}`);
    if (status === 503) throw new Error(`Service unavailable (Redis or AI): ${JSON.stringify(data)}`);
    if (status !== 200) throw new Error(`Unexpected ${status}: ${JSON.stringify(data)}`);
    if (!data.text || data.text.trim().length === 0) throw new Error('Empty response text from practice turn 1');

    practiceHistory.push({ role: 'assistant', content: data.text });
    console.log(`        Jordan: "${data.text.slice(0, 120)}…"`);
  });

  await test('T-PR02  practice turn 2: manager follow-up → Jordan continues in character', async () => {
    const userMsg = "I appreciate that. What would have helped you understand what we were looking for earlier?";
    practiceHistory.push({ role: 'user', content: userMsg });

    const { status, data } = await callFn('ai-manager-coach', {
      token,
      mode:         'practice',
      topicId:      TOPIC_ID,
      sectionIndex: PRACTICE_SECTION,
      messages:     practiceHistory
    });

    if (status !== 200) throw new Error(`Unexpected ${status}: ${JSON.stringify(data)}`);
    if (!data.text || data.text.trim().length === 0) throw new Error('Empty response text from practice turn 2');

    practiceHistory.push({ role: 'assistant', content: data.text });
    console.log(`        Jordan: "${data.text.slice(0, 120)}…"`);
  });

  // ── Group 3: Debrief and reflect ───────────────────────────────────────────

  console.log('\n3 — Debrief and reflect (Michael as coach)');

  await test('T-CO01  debrief (endPractice=true) → Michael gives feedback on the practice', async () => {
    const debriefMsg = [...practiceHistory, { role: 'user', content: 'Please give me feedback on how that went.' }];

    const { status, data } = await callFn('ai-manager-coach', {
      token,
      mode:         'practice',
      endPractice:  true,
      topicId:      TOPIC_ID,
      sectionIndex: PRACTICE_SECTION,
      messages:     debriefMsg
    });

    if (status !== 200) throw new Error(`Unexpected ${status}: ${JSON.stringify(data)}`);
    if (!data.text || data.text.trim().length < 50) throw new Error('Debrief response too short or empty');

    console.log(`        Michael (debrief): "${data.text.slice(0, 150)}…"`);
  });

  await test('T-CO02  reflect turn (mode=coach) → 429 when 3-credit allowance exhausted after PR01+PR02+CO01', async () => {
    const reflectMsg = [{ role: 'user', content: 'I found it hard to know when to stop talking and let Jordan respond. I kept wanting to jump in with suggestions.' }];

    const { status, data } = await callFn('ai-manager-coach', {
      token,
      mode:         'coach',
      topicId:      TOPIC_ID,
      sectionIndex: REFLECT_SECTION,
      messages:     reflectMsg
    });

    if (status !== 429) throw new Error(`Expected 429 (credits exhausted after 3 AI calls), got ${status}: ${JSON.stringify(data)}`);
    if (data.error !== 'monthly-allowance-exhausted') {
      throw new Error(`Expected error "monthly-allowance-exhausted", got "${data.error}"`);
    }
    console.log(`        429 at reflect endpoint: monthlyAllowed=${data.monthlyAllowed} (enforcement confirmed)`);
  });

  // ── Group 4: Redis credit enforcement ─────────────────────────────────────

  console.log('\n4 — Redis credit enforcement');

  // 3 AI calls completed: PR01, PR02, CO01 — CO02 hit the 3-credit limit (correctly returned 429)

  await test('T-RE01  Redis counter equals 3 after three AI calls (CO02 was rate-limited)', async () => {
    const count = await getCounter(CREDIT_KEY);
    if (count !== 3) {
      throw new Error(`Expected counter=3 after 3 AI calls, got ${count}. Key: ${CREDIT_KEY}`);
    }
  });

  await test('T-RE02  validation 400 (sectionIndex wrong type) does not increment counter', async () => {
    const before = await getCounter(CREDIT_KEY);

    const { status } = await callFn('ai-manager-coach', {
      token,
      mode:         'coach',
      topicId:      TOPIC_ID,
      sectionIndex: 'not-a-number',   // invalid — rejected before Redis
      messages:     [{ role: 'user', content: 'Test.' }]
    });

    if (status !== 400) throw new Error(`Expected 400, got ${status}`);

    const after = await getCounter(CREDIT_KEY);
    if (after !== before) {
      throw new Error(`Counter changed from ${before} to ${after} on a 400 validation error — credit consumed incorrectly`);
    }
  });

  await test('T-RE03  pre-seeded counter at monthly limit → 429 monthly-allowance-exhausted', async () => {
    // Set counter to the monthly limit so the next AI call is refused.
    await setCounter(CREDIT_KEY, MGR_AI_MONTHLY_ALLOW, endOfMonthUnix());

    const { status, data } = await callFn('ai-manager-coach', {
      token,
      mode:         'coach',
      topicId:      TOPIC_ID,
      sectionIndex: REFLECT_SECTION,
      messages:     [{ role: 'user', content: 'One more thought.' }]
    });

    if (status !== 429) throw new Error(`Expected 429, got ${status}: ${JSON.stringify(data)}`);
    if (data.error !== 'monthly-allowance-exhausted') {
      throw new Error(`Expected error "monthly-allowance-exhausted", got "${data.error}"`);
    }
    if (typeof data.monthlyAllowed !== 'number') throw new Error('monthlyAllowed missing from 429 response');
    if (typeof data.periodEnd !== 'string')      throw new Error('periodEnd missing from 429 response');

    console.log(`        429 body: monthlyAllowed=${data.monthlyAllowed}, periodEnd=${data.periodEnd}`);
  });

  await test('T-RE04  counter unchanged after 429 (limit is not double-counted)', async () => {
    const count = await getCounter(CREDIT_KEY);
    if (count !== MGR_AI_MONTHLY_ALLOW) {
      throw new Error(`Expected counter to remain at ${MGR_AI_MONTHLY_ALLOW} after 429, got ${count}`);
    }
  });

} finally {

  // Cleanup — each step is independent so a failure on one does not block others.
  console.log('\nCleaning up test fixtures...');

  if (agreementWritten) {
    try {
      await agreementStore.delete(TEST_EMPLOYER);
      agreementDeleted = true;
      console.log('  deleted  employer agreement (Blobs)');
    } catch (e) {
      console.error(`  CLEANUP FAIL  employer agreement: ${e.message}`);
      console.error(`  Remaining: store="${PREFIX}p1-employer-agreements"  key="${TEST_EMPLOYER}"`);
    }
  } else {
    agreementDeleted = true;
  }

  if (rosterWritten) {
    try {
      await rosterStore.delete(ROSTER_KEY);
      rosterDeleted = true;
      console.log('  deleted  roster entry (Blobs)');
    } catch (e) {
      console.error(`  CLEANUP FAIL  roster entry: ${e.message}`);
      console.error(`  Remaining: store="${PREFIX}p1-manager-roster"  key="${ROSTER_KEY}"`);
    }
  } else {
    rosterDeleted = true;
  }

  try {
    await delCounter(CREDIT_KEY);
    redisDeleted = true;
    console.log('  deleted  Redis credit counter');
  } catch (e) {
    console.error(`  CLEANUP FAIL  Redis key: ${e.message}`);
    console.error(`  Remaining Redis key: "${CREDIT_KEY}"`);
  }

}

// ── Report ────────────────────────────────────────────────────────────────────

const total     = passed + failed;
const cleanupOk = agreementDeleted && rosterDeleted && redisDeleted;

console.log(`\n${'─'.repeat(60)}`);
console.log(`Tests:   ${passed}/${total} passed`);
console.log(`Cleanup: ${cleanupOk ? 'all fixtures deleted' : 'INCOMPLETE — see above'}`);

if (failures.length > 0) {
  console.log('\nFailures:');
  for (const f of failures) console.log(`  ${f.label}: ${f.message}`);
}

if (!cleanupOk) {
  console.error('\nSTOP: cleanup incomplete. Manual removal required (see above).');
  process.exitCode = 1;
} else if (failed > 0) {
  process.exitCode = 1;
}
