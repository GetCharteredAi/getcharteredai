/**
 * scripts/test-redis-connection.mjs
 *
 * Upstash Redis connectivity and usage-limit integration test.
 * Tests the redis-client.js checkAndReserveCredit / refundCredit implementation
 * against a live Upstash REST endpoint using disposable, namespaced keys.
 *
 * Run from the project root in Terminal:
 *   node scripts/test-redis-connection.mjs
 *
 * Prompts for Upstash credentials interactively with echo suppressed.
 * Values are never printed, logged, written to files or passed as arguments.
 *
 * All test keys are prefixed test:gcai-ml:conn:<timestamp> and deleted in a
 * finally block regardless of test outcome.
 */

import { createRequire } from 'module';
import { strict as assert } from 'assert';
import path from 'path';
import { fileURLToPath } from 'url';
import readline from 'readline';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require   = createRequire(import.meta.url);

// ── Silent credential prompt ──────────────────────────────────────────────────
// readline in terminal mode handles its own echoing via _writeToOutput.
// Overriding it to only emit the prompt suppresses all character echo.

function readSecret(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s === prompt) process.stdout.write(s); };
    rl.question(prompt, (val) => {
      process.stdout.write('\n');
      rl.close();
      resolve(val);
    });
  });
}

// ── Credential acquisition ────────────────────────────────────────────────────

let url   = process.env.UPSTASH_REDIS_REST_URL;
let token = process.env.UPSTASH_REDIS_REST_TOKEN;

if (!url || !token) {
  if (!process.stdin.isTTY) {
    console.error('No TTY and no credentials in environment. Run interactively or pre-set env vars.');
    process.exit(1);
  }
  console.log('Credentials not found in environment — prompting (input will not be echoed).\n');
  url   = await readSecret('Upstash REST URL:   ');
  token = await readSecret('Upstash REST token: ');
}

// Whitespace normalisation — trim silently and warn if anything was stripped.
const trimmedUrl   = url.trim();
const trimmedToken = token.trim();
if (trimmedUrl !== url) {
  console.warn('Warning: leading/trailing whitespace stripped from UPSTASH_REDIS_REST_URL.');
}
if (trimmedToken !== token) {
  console.warn('Warning: leading/trailing whitespace stripped from UPSTASH_REDIS_REST_TOKEN.');
}
url   = trimmedUrl;
token = trimmedToken;

// Reject duplicated-paste: URL contains more than one https:// occurrence.
// This catches the common mistake of pasting the full URL twice in a single prompt.
const httpsCount = (url.match(/https?:\/\//g) || []).length;
if (httpsCount > 1) {
  console.error(
    `UPSTASH_REDIS_REST_URL appears to have been pasted twice — it contains ${httpsCount} ` +
    `'https://' prefixes. Paste only the URL once and retry.`
  );
  process.exit(1);
}

// Plausibility check — real Upstash REST URL: 30+ chars; REST token: 50+ chars.
// Catches Netlify's 20-char masked placeholder values without printing them.
if (url.length < 30) {
  console.error(`UPSTASH_REDIS_REST_URL appears masked or truncated (length ${url.length}). Cannot proceed.`);
  process.exit(1);
}
if (token.length < 50) {
  console.error(`UPSTASH_REDIS_REST_TOKEN appears masked or truncated (length ${token.length}). Cannot proceed.`);
  process.exit(1);
}

// Make credentials available to redis-client.js (reads process.env internally).
// This only affects the current Node process — it does not propagate to the shell.
process.env.UPSTASH_REDIS_REST_URL   = url;
process.env.UPSTASH_REDIS_REST_TOKEN = token;

console.log(`\nCredentials present — URL length: ${url.length}, token length: ${token.length}`);

// ── Imports ───────────────────────────────────────────────────────────────────

const REDIS_CLIENT_PATH = path.resolve(__dirname, '../netlify/functions/utils/redis-client.js');
const { checkAndReserveCredit, refundCredit } = require(REDIS_CLIENT_PATH);

const { Redis } = require('@upstash/redis');
const redis = new Redis({ url, token });

// ── Test keys ─────────────────────────────────────────────────────────────────

const RUN_ID     = Date.now();
const PREFIX     = `test:gcai-ml:conn:${RUN_ID}`;
const keysToClean = new Set();

function key(label) {
  const k = `${PREFIX}:${label}`;
  keysToClean.add(k);
  return k;
}

// End-of-day expiry — same pattern as ai-manager-coach.js endOfDayUnix()
function endOfDayUnix() {
  const d        = new Date();
  const tomorrow = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
  return Math.floor(tomorrow.getTime() / 1000);
}

const EXPIRY = endOfDayUnix();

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

// ── Tests ─────────────────────────────────────────────────────────────────────

try {

  // ── 1. Connectivity ─────────────────────────────────────────────────────────

  console.log('\n1 — Connectivity');

  await test('T01  PING returns PONG', async () => {
    const pong = await redis.ping();
    assert.strictEqual(pong, 'PONG');
  });

  // ── 2. First reservation — key absent code path ──────────────────────────────

  console.log('\n2 — First reservation (key absent)');

  const KEY_A = key('counter-a');
  const LIMIT = 3;

  await test('T02  first checkAndReserveCredit returns 1', async () => {
    const result = await checkAndReserveCredit(KEY_A, LIMIT, EXPIRY);
    assert.strictEqual(result, 1, `expected 1, got ${result}`);
  });

  await test('T03  counter key exists in Redis after first reservation', async () => {
    const val = await redis.get(KEY_A);
    assert.strictEqual(String(val), '1', `expected '1', got '${val}'`);
  });

  await test('T04  key has a positive TTL (EXPIREAT was applied)', async () => {
    const ttl = await redis.ttl(KEY_A);
    assert.ok(ttl > 0,     `expected positive TTL, got ${ttl}`);
    assert.ok(ttl <= 86400, `TTL unreasonably large: ${ttl}s`);
  });

  // ── 3. Sequential increments ─────────────────────────────────────────────────

  console.log('\n3 — Sequential increments');

  await test('T05  second reservation returns 2', async () => {
    const result = await checkAndReserveCredit(KEY_A, LIMIT, EXPIRY);
    assert.strictEqual(result, 2, `expected 2, got ${result}`);
  });

  await test('T06  third reservation returns 3 (at limit)', async () => {
    const result = await checkAndReserveCredit(KEY_A, LIMIT, EXPIRY);
    assert.strictEqual(result, 3, `expected 3, got ${result}`);
  });

  // ── 4. Limit enforcement ─────────────────────────────────────────────────────

  console.log('\n4 — Limit enforcement');

  await test('T07  reservation at limit returns -1', async () => {
    const result = await checkAndReserveCredit(KEY_A, LIMIT, EXPIRY);
    assert.strictEqual(result, -1, `expected -1, got ${result}`);
  });

  await test('T08  counter does not increment beyond limit', async () => {
    const val = await redis.get(KEY_A);
    assert.strictEqual(String(val), '3', `expected counter=3, got '${val}'`);
  });

  await test('T09  repeated over-limit calls all return -1 and counter stays frozen', async () => {
    for (let i = 0; i < 3; i++) {
      const r = await checkAndReserveCredit(KEY_A, LIMIT, EXPIRY);
      assert.strictEqual(r, -1, `call ${i + 1}: expected -1, got ${r}`);
    }
    const val = await redis.get(KEY_A);
    assert.strictEqual(String(val), '3', `counter crept: expected 3, got '${val}'`);
  });

  // ── 5. Refund (credit return on upstream failure) ────────────────────────────

  console.log('\n5 — Refund operations');

  await test('T10  refundCredit decrements counter from 3 to 2', async () => {
    await refundCredit(KEY_A);
    const val = await redis.get(KEY_A);
    assert.strictEqual(String(val), '2', `expected '2', got '${val}'`);
  });

  await test('T11  reservation succeeds again after refund (returns 3)', async () => {
    const result = await checkAndReserveCredit(KEY_A, LIMIT, EXPIRY);
    assert.strictEqual(result, 3, `expected 3, got ${result}`);
  });

  await test('T12  refund on absent key is safe — returns without error', async () => {
    const ABSENT = key('absent');
    await refundCredit(ABSENT); // must not throw
    const val = await redis.get(ABSENT);
    // Key must not have been created by the refund
    assert.strictEqual(val, null, `expected null for absent key, got '${val}'`);
  });

  await test('T13  multiple refunds do not drive counter below zero', async () => {
    const KEY_B = key('counter-b');
    await checkAndReserveCredit(KEY_B, 5, EXPIRY); // counter → 1
    await refundCredit(KEY_B);                      // counter → 0
    await refundCredit(KEY_B);                      // already 0 — must not go negative
    const val = await redis.get(KEY_B);
    assert.strictEqual(Number(String(val)), 0, `expected counter=0 after refund floor, got: ${val}`);
  });

  // ── 6. EXPIREAT must not be extended on subsequent reservations ──────────────

  console.log('\n6 — TTL non-extension');

  await test('T14  TTL is not reset by a second checkAndReserveCredit call', async () => {
    const KEY_C = key('counter-c');
    await checkAndReserveCredit(KEY_C, 5, EXPIRY);
    const ttl1 = await redis.ttl(KEY_C);
    await new Promise(r => setTimeout(r, 1100)); // let one second pass
    await checkAndReserveCredit(KEY_C, 5, EXPIRY);
    const ttl2 = await redis.ttl(KEY_C);
    assert.ok(ttl2 <= ttl1,
      `TTL was extended by a second reservation: before=${ttl1}s after=${ttl2}s`);
  });

  // ── 7. Concurrency — Lua atomic guarantee ────────────────────────────────────

  console.log('\n7 — Concurrency (10 parallel requests, limit=5)');

  await test('T15  exactly 5 successes and 5 rejections with no double-counting', async () => {
    const KEY_D   = key('counter-d');
    const results = await Promise.all(
      Array.from({ length: 10 }, () => checkAndReserveCredit(KEY_D, 5, EXPIRY))
    );

    const successes  = results.filter(r => r  >  0);
    const rejections = results.filter(r => r === -1);

    assert.strictEqual(successes.length,  5,
      `expected 5 successes, got ${successes.length}: ${JSON.stringify(results)}`);
    assert.strictEqual(rejections.length, 5,
      `expected 5 rejections, got ${rejections.length}: ${JSON.stringify(results)}`);

    // Successful slots must be exactly the integers 1–5 (no gaps, no repeats)
    const slots = successes.slice().sort((a, b) => a - b);
    assert.deepStrictEqual(slots, [1, 2, 3, 4, 5],
      `unexpected slot values: ${JSON.stringify(slots)}`);

    // Final counter must be exactly 5
    const final = await redis.get(KEY_D);
    assert.strictEqual(String(final), '5',
      `expected final counter=5, got '${final}'`);
  });

} finally {

  // ── Cleanup — always runs ────────────────────────────────────────────────────

  console.log('\n── Cleanup ──────────────────────────────────────────────────────────────');
  let cleanupErrors = 0;
  for (const k of keysToClean) {
    try {
      await redis.del(k);
      console.log(`  deleted  ${k.replace(PREFIX, '<prefix>')}`);
    } catch (e) {
      console.log(`  WARN     failed to delete ${k.replace(PREFIX, '<prefix>')}: ${e.message}`);
      cleanupErrors++;
    }
  }
  if (cleanupErrors > 0) {
    console.log(`  ${cleanupErrors} key(s) could not be deleted — may expire naturally at end of day`);
  }

}

// ── Summary ───────────────────────────────────────────────────────────────────

const total = passed + failed;
console.log(`\n${passed}/${total} passed`);

if (failures.length > 0) {
  console.log('\nFailures:');
  for (const f of failures) console.log(`  ${f.label}: ${f.message}`);
  process.exitCode = 1;
}
