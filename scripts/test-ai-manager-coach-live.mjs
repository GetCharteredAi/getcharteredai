/**
 * scripts/test-ai-manager-coach-live.mjs
 *
 * Live auth-chain integration test for ai-manager-coach on gcai-ml-test only.
 *
 * Verifies the JWT → Blobs (employer agreement + roster) authentication path.
 * Redis and Anthropic sit behind the published-topic gate and are not exercised
 * here — they are tested separately via test-redis-connection.mjs and
 * test-p1-live-ai.mjs.
 *
 * T01 success condition: HTTP 400 "Topic not found or not published". That
 * response is only reachable after JWT verification, employer-agreement read,
 * and roster read all succeed. 401/403 means auth failed; 503 means Blobs is
 * unreachable.
 *
 * Required env vars (all present in .env):
 *   JWT_SECRET            — must match the value set in the Netlify environment
 *   NETLIFY_AUTH_TOKEN    — personal access token with Blobs write access
 *   NETLIFY_SITE_ID       — must equal 84a86f7f-ebfd-4543-b94a-16cbb4d4c62e
 *
 * Optional env vars:
 *   P1_BASE_URL           — deploy preview URL (prompted if absent)
 *   NETLIFY_SITE_PASSWORD — if the deploy preview has site password protection
 *   P1_STORE_PREFIX       — blob store prefix (must match Netlify env, default: none)
 *
 * Usage:
 *   node --env-file=.env scripts/test-ai-manager-coach-live.mjs
 *
 * Credentials are never printed or logged.
 */

import { getStore } from '@netlify/blobs';
import crypto       from 'crypto';
import readline     from 'readline';

// ── Constants ─────────────────────────────────────────────────────────────────

const GCAI_ML_TEST_SITE_ID = '84a86f7f-ebfd-4543-b94a-16cbb4d4c62e';

// ── Environment ───────────────────────────────────────────────────────────────

const JWT_SECRET         = process.env.JWT_SECRET;
const NETLIFY_AUTH_TOKEN = process.env.NETLIFY_AUTH_TOKEN;
const NETLIFY_SITE_ID    = process.env.NETLIFY_SITE_ID;
const SITE_PASSWORD      = process.env.NETLIFY_SITE_PASSWORD || '';
const PREFIX             = process.env.P1_STORE_PREFIX ? `${process.env.P1_STORE_PREFIX}-` : '';

// ── Guard 1: site ID must match gcai-ml-test ──────────────────────────────────

if (!NETLIFY_SITE_ID || NETLIFY_SITE_ID.trim() !== GCAI_ML_TEST_SITE_ID) {
  console.error(`Safety: NETLIFY_SITE_ID does not match gcai-ml-test (${GCAI_ML_TEST_SITE_ID}).`);
  console.error('This script must only run against gcai-ml-test. Check .env.');
  process.exit(1);
}

// ── Guard 2: required credentials present ─────────────────────────────────────

if (!JWT_SECRET || !NETLIFY_AUTH_TOKEN) {
  console.error('Missing required env vars: JWT_SECRET, NETLIFY_AUTH_TOKEN');
  console.error('Run: node --env-file=.env scripts/test-ai-manager-coach-live.mjs');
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

// ── Guard 3: verify P1_BASE_URL belongs to gcai-ml-test via Netlify API ───────

console.log('\nVerifying target URL belongs to gcai-ml-test...');

let siteName;
try {
  const res = await fetch(`https://api.netlify.com/api/v1/sites/${GCAI_ML_TEST_SITE_ID}`, {
    headers: { Authorization: `Bearer ${NETLIFY_AUTH_TOKEN}` }
  });
  if (!res.ok) {
    console.error(`Cannot verify target site: Netlify API returned ${res.status}. Check NETLIFY_AUTH_TOKEN.`);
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

// Deploy previews and branch deploys both embed the site name in the hostname:
// deploy-preview-N--{siteName}.netlify.app  /  {branch}--{siteName}.netlify.app
if (!targetHostname.endsWith('.netlify.app') || !targetHostname.includes(siteName)) {
  console.error(`Safety: "${BASE_URL}" does not appear to belong to site "${siteName}" (${GCAI_ML_TEST_SITE_ID}).`);
  console.error('Check P1_BASE_URL in .env.');
  process.exit(1);
}

console.log(`Verified: ${targetHostname} → site "${siteName}"`);

// ── Blobs store factory (always targets gcai-ml-test explicitly) ──────────────

function makeStore(name) {
  return getStore({ name: `${PREFIX}${name}`, siteID: GCAI_ML_TEST_SITE_ID, token: NETLIFY_AUTH_TOKEN });
}

// ── Token generation ──────────────────────────────────────────────────────────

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

// ── Netlify site-password cookie exchange ─────────────────────────────────────
// Netlify's site-password gate uses a cookie mechanism, not HTTP Basic Auth.
// When SITE_PASSWORD is set, exchange it for a session cookie before tests run.

let NETLIFY_COOKIE = '';

if (SITE_PASSWORD) {
  console.log('\nExchanging site password for Netlify session cookie...');
  try {
    const r = await fetch(`${BASE_URL}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: SITE_PASSWORD }),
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

// ── Function call helper ──────────────────────────────────────────────────────

async function callCoach(body) {
  const headers = { 'Content-Type': 'application/json' };
  if (NETLIFY_COOKIE) {
    headers['Cookie'] = NETLIFY_COOKIE;
  }
  let res;
  try {
    res = await fetch(`${BASE_URL}/.netlify/functions/ai-manager-coach`, {
      method: 'POST', headers, body: JSON.stringify(body)
    });
  } catch (e) {
    throw new Error(`Network error: ${e.message}`);
  }
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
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

const RUN_ID           = Date.now();
const TEST_EMAIL       = `mgr-e2e-${RUN_ID}@test.internal`;
const TEST_EMPLOYER    = crypto.randomUUID();
const EMAIL_B64        = Buffer.from(TEST_EMAIL).toString('base64url');
const ROSTER_KEY       = `${TEST_EMPLOYER}/${EMAIL_B64}`;
const UNKNOWN_EMPLOYER = crypto.randomUUID();

const agreementStore = makeStore('p1-employer-agreements');
const rosterStore    = makeStore('p1-manager-roster');

console.log(`\nTest employer: ${TEST_EMPLOYER}`);
console.log(`Test manager:  ${TEST_EMAIL}\n`);

// ── Cleanup tracking (declared outside try/finally for summary access) ─────────

let agreementWritten = false;
let rosterWritten    = false;
let agreementDeleted = false;
let rosterDeleted    = false;

// ── Setup + tests + teardown ──────────────────────────────────────────────────

try {

  // Setup — flags set only after each write succeeds so cleanup knows exactly
  // which records exist and must be deleted.
  console.log('Writing ephemeral test fixtures to Netlify Blobs (gcai-ml-test)...');

  const now = new Date().toISOString();

  await agreementStore.setJSON(TEST_EMPLOYER, {
    employerKey:          TEST_EMPLOYER,
    firmName:             'E2E Test Firm (ephemeral)',
    employerContactEmail: 'e2e@test.internal',
    serviceStartsAt:      new Date(Date.now() - 86_400_000).toISOString(),
    serviceExpiresAt:     new Date(Date.now() + 365 * 86_400_000).toISOString(),
    serviceActive:        true,
    createdAt:            now,
    updatedAt:            now,
    notes:                'Ephemeral — test-ai-manager-coach-live.mjs'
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

  // ── 1. Auth chain ────────────────────────────────────────────────────────────

  console.log('1 — Auth chain (JWT + Blobs employer agreement + Blobs roster)');

  await test('T01  valid JWT + live Blobs → auth passes → 400 "Topic not found or not published"', async () => {
    const token = mintManagerToken(TEST_EMAIL, TEST_EMPLOYER);
    const { status, data } = await callCoach({
      token, mode: 'coach', topicId: 'any-topic', sectionIndex: 0,
      messages: [{ role: 'user', content: 'Test.' }]
    });
    if (status === 401) throw new Error(`JWT check failed — JWT_SECRET may not match Netlify env. Body: ${JSON.stringify(data)}`);
    if (status === 403) throw new Error(`Blobs auth check failed: ${JSON.stringify(data)}`);
    if (status === 503) throw new Error(`Service unavailable — Blobs may be unreachable: ${JSON.stringify(data)}`);
    if (status !== 400) throw new Error(`Unexpected ${status}: ${JSON.stringify(data)}`);
    if (data.error !== 'Topic not found or not published') {
      throw new Error(`Auth passed but unexpected 400 body: "${data.error}"`);
    }
  });

  // ── 2. JWT rejection ─────────────────────────────────────────────────────────

  console.log('\n2 — JWT rejection');

  await test('T02  tampered signature → 401 "Invalid or expired token"', async () => {
    const tampered = mintManagerToken(TEST_EMAIL, TEST_EMPLOYER).slice(0, -6) + 'XXXXXX';
    const { status, data } = await callCoach({
      token: tampered, mode: 'coach', topicId: 'any-topic', sectionIndex: 0,
      messages: [{ role: 'user', content: 'Test.' }]
    });
    if (status !== 401) throw new Error(`Expected 401, got ${status}: ${JSON.stringify(data)}`);
    if (data.error !== 'Invalid or expired token') {
      throw new Error(`Expected "Invalid or expired token", got: "${data.error}"`);
    }
  });

  await test('T03  expired token → 401 "Invalid or expired token"', async () => {
    const token = mintManagerToken(TEST_EMAIL, TEST_EMPLOYER, { expires: Date.now() - 1000 });
    const { status, data } = await callCoach({
      token, mode: 'coach', topicId: 'any-topic', sectionIndex: 0,
      messages: [{ role: 'user', content: 'Test.' }]
    });
    if (status !== 401) throw new Error(`Expected 401, got ${status}: ${JSON.stringify(data)}`);
    if (data.error !== 'Invalid or expired token') {
      throw new Error(`Expected "Invalid or expired token", got: "${data.error}"`);
    }
  });

  // ── 3. Blobs access control ───────────────────────────────────────────────────

  console.log('\n3 — Blobs access control');

  await test('T04  manager not on roster → 403 "Manager is not on the active roster"', async () => {
    const token = mintManagerToken(`nobody-${RUN_ID}@test.internal`, TEST_EMPLOYER);
    const { status, data } = await callCoach({
      token, mode: 'coach', topicId: 'any-topic', sectionIndex: 0,
      messages: [{ role: 'user', content: 'Test.' }]
    });
    if (status !== 403) throw new Error(`Expected 403, got ${status}: ${JSON.stringify(data)}`);
    if (data.error !== 'Manager is not on the active roster') {
      throw new Error(`Expected "Manager is not on the active roster", got: "${data.error}"`);
    }
  });

  await test('T05  no employer agreement → 403 "Employer agreement not found"', async () => {
    const token = mintManagerToken(TEST_EMAIL, UNKNOWN_EMPLOYER);
    const { status, data } = await callCoach({
      token, mode: 'coach', topicId: 'any-topic', sectionIndex: 0,
      messages: [{ role: 'user', content: 'Test.' }]
    });
    if (status !== 403) throw new Error(`Expected 403, got ${status}: ${JSON.stringify(data)}`);
    if (data.error !== 'Employer agreement not found') {
      throw new Error(`Expected "Employer agreement not found", got: "${data.error}"`);
    }
  });

} finally {

  // Cleanup — each deletion is attempted independently so a failure on one
  // does not prevent the other from running.
  console.log('\nDeleting test fixtures from Netlify Blobs (gcai-ml-test)...');

  if (agreementWritten) {
    try {
      await agreementStore.delete(TEST_EMPLOYER);
      agreementDeleted = true;
      console.log('  deleted  employer agreement');
    } catch (e) {
      console.error(`  CLEANUP FAIL  employer agreement: ${e.message}`);
      console.error(`  Remaining record — store: "${PREFIX}p1-employer-agreements"  key: "${TEST_EMPLOYER}"`);
    }
  } else {
    agreementDeleted = true; // never written
  }

  if (rosterWritten) {
    try {
      await rosterStore.delete(ROSTER_KEY);
      rosterDeleted = true;
      console.log('  deleted  roster entry');
    } catch (e) {
      console.error(`  CLEANUP FAIL  roster entry: ${e.message}`);
      console.error(`  Remaining record — store: "${PREFIX}p1-manager-roster"  key: "${ROSTER_KEY}"`);
    }
  } else {
    rosterDeleted = true; // never written
  }

}

// ── Report ────────────────────────────────────────────────────────────────────

const total      = passed + failed;
const cleanupOk  = agreementDeleted && rosterDeleted;

console.log(`\n${'─'.repeat(60)}`);
console.log(`Tests:   ${passed}/${total} passed`);
console.log(`Cleanup: ${cleanupOk ? 'both records deleted' : 'INCOMPLETE — see above'}`);

if (failures.length > 0) {
  console.log('\nFailures:');
  for (const f of failures) console.log(`  ${f.label}: ${f.message}`);
}

if (!cleanupOk) {
  console.error('\nSTOP: cleanup incomplete. Remaining records reported above.');
  process.exitCode = 1;
} else if (failed > 0) {
  process.exitCode = 1;
}
