/**
 * scripts/run-m1-e2e.mjs
 *
 * Runner for test-m1-e2e-live.mjs.
 *
 * Fetches JWT_SECRET and MGR_AI_MONTHLY_ALLOWANCE for gcai-ml-test from the
 * Netlify API at runtime. UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN
 * are accepted from the environment (.env) or via silent interactive prompts —
 * the Netlify Env Vars API returns masked values for is_secret=true variables.
 *
 * No credential is printed, logged, or written to disk. The child process
 * receives all four values as transient environment variables only.
 *
 * Usage:
 *   node --env-file=.env scripts/run-m1-e2e.mjs
 */

import { spawn }         from 'child_process';
import readline          from 'readline';
import path              from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SITE_ID   = '84a86f7f-ebfd-4543-b94a-16cbb4d4c62e';

// ── Require NETLIFY_AUTH_TOKEN ────────────────────────────────────────────────

const AUTH_TOKEN = process.env.NETLIFY_AUTH_TOKEN;
if (!AUTH_TOKEN) {
  console.error('Missing NETLIFY_AUTH_TOKEN.');
  console.error('Run: node --env-file=.env scripts/run-m1-e2e.mjs');
  process.exit(1);
}

// ── Fetch site info ───────────────────────────────────────────────────────────

console.log('Fetching gcai-ml-test site info from Netlify API...');
const siteRes = await fetch(`https://api.netlify.com/api/v1/sites/${SITE_ID}`, {
  headers: { Authorization: `Bearer ${AUTH_TOKEN}` }
});
if (!siteRes.ok) {
  console.error(`Netlify API error fetching site (${siteRes.status}). Check NETLIFY_AUTH_TOKEN.`);
  process.exit(1);
}
const { account_id: accountId, name: siteName } = await siteRes.json();
console.log(`Site confirmed: ${siteName}`);

// ── Fetch env var helper ──────────────────────────────────────────────────────

async function fetchNetlifyEnv(varName) {
  const res = await fetch(
    `https://api.netlify.com/api/v1/accounts/${accountId}/env/${varName}?site_id=${SITE_ID}`,
    { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } }
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    console.error(`Netlify API error fetching ${varName} (${res.status}): ${body}`);
    process.exit(1);
  }
  const envData = await res.json();
  const values  = Array.isArray(envData.values) ? envData.values : [];
  const entry   = values.find(v => v.context === 'all')
                || values.find(v => v.context === 'production')
                || values[0];
  if (!entry?.value) {
    console.error(`${varName} has no value in the Netlify environment for gcai-ml-test.`);
    console.error(`Contexts available: ${values.map(v => v.context).join(', ') || 'none'}`);
    process.exit(1);
  }
  return { value: entry.value, context: entry.context };
}

// ── Retrieve secrets from Netlify ─────────────────────────────────────────────

const jwtEntry   = await fetchNetlifyEnv('JWT_SECRET');
const allowEntry = await fetchNetlifyEnv('MGR_AI_MONTHLY_ALLOWANCE');

// Values retrieved. Contexts logged; values never printed.
console.log(`JWT_SECRET retrieved (context: ${jwtEntry.context}, not printed).`);
console.log(`MGR_AI_MONTHLY_ALLOWANCE retrieved (context: ${allowEntry.context}, not printed).`);

// ── Prompt helpers ────────────────────────────────────────────────────────────

function requireTTY(label) {
  if (!process.stdin.isTTY) {
    console.error(`${label} not set and no TTY available.`);
    process.exit(1);
  }
}

function prompt(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, ans => { rl.close(); resolve(ans.trim()); });
  });
}

// readline in terminal mode handles echoing via _writeToOutput; overriding it
// to emit only the prompt label suppresses all character echo.
function readSecret(label) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = s => { if (s === label) process.stdout.write(s); };
    rl.question(label, val => { process.stdout.write('\n'); rl.close(); resolve(val); });
  });
}

// ── Collect Upstash credentials ───────────────────────────────────────────────
// The Netlify Env Vars API returns masked values for is_secret=true variables;
// UPSTASH_REDIS_REST_URL and _TOKEN are both secret-typed, so they must come
// from the caller's environment (.env) or a silent interactive prompt.

let upstashRestUrl   = (process.env.UPSTASH_REDIS_REST_URL   ?? '').trim();
let upstashRestToken = (process.env.UPSTASH_REDIS_REST_TOKEN ?? '').trim();

if (!upstashRestUrl || !upstashRestToken) {
  requireTTY('Upstash credentials');
  console.log('\nUpstash credentials not in environment — prompting (input will not be echoed).');
  if (!upstashRestUrl)   upstashRestUrl   = (await readSecret('Upstash REST URL:   ')).trim();
  if (!upstashRestToken) upstashRestToken = (await readSecret('Upstash REST token: ')).trim();
}

{
  let parsed;
  try {
    parsed = new URL(upstashRestUrl);
  } catch {
    console.error('UPSTASH_REDIS_REST_URL is not a valid URL — check the value.');
    process.exit(1);
  }
  if (parsed.protocol !== 'https:') {
    console.error(`UPSTASH_REDIS_REST_URL protocol is "${parsed.protocol}" — https: required.`);
    process.exit(1);
  }
  if (!parsed.hostname) {
    console.error('UPSTASH_REDIS_REST_URL has no hostname — check the value.');
    process.exit(1);
  }
  console.log('UPSTASH_REDIS_REST_URL validated (https:, hostname present).');
}

if (upstashRestToken.length < 50) {
  console.error(`UPSTASH_REDIS_REST_TOKEN appears too short (length ${upstashRestToken.length}).`);
  process.exit(1);
}

// ── Collect NETLIFY_SITE_PASSWORD ─────────────────────────────────────────────

let sitePassword = process.env.NETLIFY_SITE_PASSWORD ?? '';
if (!sitePassword) {
  requireTTY('NETLIFY_SITE_PASSWORD');
  sitePassword = await prompt('gcai-ml-test site password: ');
  if (!sitePassword) {
    console.error('Site password is required. Aborting.');
    process.exit(1);
  }
}

// ── Collect P1_BASE_URL ───────────────────────────────────────────────────────

let baseUrl = (process.env.P1_BASE_URL ?? '').replace(/\/$/, '');
if (!baseUrl) {
  requireTTY('P1_BASE_URL');
  baseUrl = (await prompt('Deploy preview URL for gcai-ml-test branch: ')).replace(/\/$/, '');
  if (!baseUrl) {
    console.error('Deploy preview URL is required. Aborting.');
    process.exit(1);
  }
}

// ── Build child environment ───────────────────────────────────────────────────

const childEnv = {
  ...process.env,
  JWT_SECRET:                jwtEntry.value,
  MGR_AI_MONTHLY_ALLOWANCE:  allowEntry.value,
  UPSTASH_REDIS_REST_URL:    upstashRestUrl,
  UPSTASH_REDIS_REST_TOKEN:  upstashRestToken,
  NETLIFY_SITE_ID:           SITE_ID,
  NETLIFY_SITE_PASSWORD:     sitePassword,
  P1_BASE_URL:               baseUrl,
};

console.log('\nLaunching test-m1-e2e-live.mjs...\n');

const child = spawn(
  process.execPath,
  [path.join(__dirname, 'test-m1-e2e-live.mjs')],
  { env: childEnv, stdio: 'inherit' }
);

child.on('close', code => { process.exitCode = code ?? 0; });
