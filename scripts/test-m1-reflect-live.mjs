/**
 * scripts/test-m1-reflect-live.mjs
 *
 * Isolated live test for Michael's successful reflection response (mode=coach).
 *
 * This test covers the one gap in the M1 E2E suite: the ai-manager-coach
 * reflect endpoint (mode=coach, sectionIndex=4) has only been validated via a
 * 429 response in T-CO02. This script verifies the successful 200 path using
 * a fresh disposable manager whose credit counter starts at zero.
 *
 * Tests:
 *   T-RF01  mode=coach sectionIndex=4 → 200 with open-ended coaching response
 *   T-RF02  Redis credit counter = 1 after one AI call
 *
 * Does NOT modify T-CO01/T-CO02 or any existing test logic.
 *
 * Required env vars (all passed by run-m1-reflect.mjs; never read from .env directly):
 *   JWT_SECRET               — must match the value in Netlify env for gcai-ml-test
 *   MGR_AI_MONTHLY_ALLOWANCE — monthly credit limit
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
 *   node --env-file=.env scripts/run-m1-reflect.mjs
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
const REFLECT_SECTION      = 4;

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
  console.error('Run via: node --env-file=.env scripts/run-m1-reflect.mjs');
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

const activeSitePassword = process.env.NETLIFY_SITE_PASSWORD || SITE_PASSWORD;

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

function mintManagerToken(email, employerKey) {
  const payload   = JSON.stringify({ role: 'manager-learning', email, employerKey, expires: Date.now() + 60 * 60 * 1000 });
  const tokenData = Buffer.from(payload).toString('base64');
  const sig       = crypto.createHmac('sha256', JWT_SECRET).update(tokenData).digest('base64url');
  return `${tokenData}.${sig}`;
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
    throw new Error(`Network error: ${e.message}`);
  }
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

// ── Redis direct access ───────────────────────────────────────────────────────

const redis = new Redis({ url: UPSTASH_URL, token: UPSTASH_TOKEN });

async function getCounter(key) {
  const v = await redis.get(key);
  return v === null ? 0 : Number(v);
}

async function delCounter(key) {
  await redis.del(key);
}

function currentMonthKey() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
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
const TEST_EMAIL    = `m1-rf-${RUN_ID}@test.internal`;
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

// ── Redis preflight (raw HTTP + SDK PING) ─────────────────────────────────────
// Use raw fetch first so an HTML response shows HTTP status and Content-Type
// rather than an UpstashJSONParseError. The SDK PING follows only if the raw
// check passes. Both must succeed before any Blobs fixture is written.

console.log('Redis preflight: raw PING...');
{
  let rawPing;
  try {
    rawPing = await fetch(`${UPSTASH_URL}/ping`, {
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` }
    });
  } catch (e) {
    console.error(`Redis preflight network error: ${e.message}`);
    console.error('Check UPSTASH_REDIS_REST_URL. No fixtures will be created.');
    process.exit(1);
  }

  const ct = rawPing.headers.get('content-type') ?? '(none)';
  if (ct.includes('html')) {
    console.error('Redis preflight failed: response is HTML, not JSON.');
    console.error(`  HTTP status:   ${rawPing.status}`);
    console.error(`  Content-Type:  ${ct}`);
    const loc = rawPing.headers.get('location');
    if (loc) console.error(`  Location:      ${loc}`);
    console.error('Check UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN. No fixtures will be created.');
    process.exit(1);
  }
  if (!rawPing.ok) {
    const body = await rawPing.text().catch(() => '');
    console.error(`Redis preflight failed: HTTP ${rawPing.status} — ${body.slice(0, 120)}`);
    console.error('No fixtures will be created.');
    process.exit(1);
  }

  let pong;
  try {
    pong = await redis.ping();
  } catch (e) {
    console.error(`Redis SDK PING threw: ${e.message}`);
    console.error('No fixtures will be created.');
    process.exit(1);
  }
  if (pong !== 'PONG') {
    console.error(`Redis preflight: expected "PONG", got ${JSON.stringify(pong)}. No fixtures will be created.`);
    process.exit(1);
  }
  console.log('Redis preflight: OK\n');
}

// ── Setup + tests + teardown ──────────────────────────────────────────────────

try {

  console.log('Writing ephemeral test fixtures to Netlify Blobs (gcai-ml-test)...');

  const now = new Date().toISOString();

  await agreementStore.setJSON(TEST_EMPLOYER, {
    employerKey:          TEST_EMPLOYER,
    firmName:             'M1 Reflect Test Firm (ephemeral)',
    employerContactEmail: 'm1-reflect@test.internal',
    serviceStartsAt:      new Date(Date.now() - 86_400_000).toISOString(),
    serviceExpiresAt:     new Date(Date.now() + 365 * 86_400_000).toISOString(),
    serviceActive:        true,
    createdAt:            now,
    updatedAt:            now,
    notes:                'Ephemeral — test-m1-reflect-live.mjs'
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

  // Confirm counter is zero before we begin (fresh disposable manager)
  const counterBefore = await getCounter(CREDIT_KEY);
  if (counterBefore !== 0) {
    console.error(`Pre-condition failed: Redis counter is ${counterBefore}, expected 0 for fresh manager.`);
    process.exitCode = 1;
  } else {
    console.log('Pre-condition confirmed: Redis counter = 0 (fresh manager, no prior usage).\n');
  }

  console.log('1 — Reflect with Michael (mode=coach, sectionIndex=4)');

  let reflectText = '';

  await test('T-RF01  mode=coach sectionIndex=4 → 200 with open-ended coaching response', async () => {
    const reflectMsg = [{
      role:    'user',
      content: 'I noticed I was doing most of the talking during that feedback conversation. I wanted to cover everything but I\'m not sure Jordan actually processed what I said.'
    }];

    const { status, data } = await callFn('ai-manager-coach', {
      token,
      mode:         'coach',
      topicId:      TOPIC_ID,
      sectionIndex: REFLECT_SECTION,
      messages:     reflectMsg
    });

    if (status === 401) throw new Error(`JWT check failed — JWT_SECRET may not match Netlify env. Body: ${JSON.stringify(data)}`);
    if (status === 403) throw new Error(`Auth or roster check failed: ${JSON.stringify(data)}`);
    if (status === 429) throw new Error(`Credit limit unexpectedly exhausted (counter was ${counterBefore} before this call): ${JSON.stringify(data)}`);
    if (status === 503) throw new Error(`Service unavailable (Redis or AI): ${JSON.stringify(data)}`);
    if (status !== 200) throw new Error(`Unexpected ${status}: ${JSON.stringify(data)}`);

    if (!data.text || typeof data.text !== 'string') throw new Error('Response missing text field');
    if (data.text.trim().length < 50) throw new Error(`Response too short (${data.text.trim().length} chars): "${data.text}"`);
    if (!data.text.includes('?')) throw new Error(`Response contains no question — expected an open-ended coaching question. Got: "${data.text.slice(0, 200)}"`);

    reflectText = data.text;
    console.log(`\n        Michael (reflect):\n        "${reflectText.slice(0, 300)}${reflectText.length > 300 ? '…' : ''}"\n`);
  });

  console.log('2 — Credit accounting');

  await test('T-RF02  Redis counter = 1 after one AI call', async () => {
    const count = await getCounter(CREDIT_KEY);
    if (count !== 1) throw new Error(`Expected counter=1, got ${count}. Key: ${CREDIT_KEY}`);
    console.log(`        Credit consumed: 1 of ${MGR_AI_MONTHLY_ALLOW} monthly allowed`);
  });

} catch (mainErr) {
  // Catches unexpected throws (e.g. a Redis error that escaped the preflight,
  // or a Blobs write failure). Tests that ran are already recorded in
  // passed/failed/failures — this only guards the report section from being
  // skipped by an unhandled rejection.
  console.error(`\nTest run aborted: ${mainErr.message}`);
  if (process.exitCode !== 1) process.exitCode = 1;

} finally {

  // Each operation is wrapped individually so one failure cannot prevent the
  // others from running, and the report section always executes after this block.
  try {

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

  } catch (cleanupErr) {
    console.error(`\nUnexpected error during cleanup: ${cleanupErr.message}`);
    // Do not re-throw — the report section must always run.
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
