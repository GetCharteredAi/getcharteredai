/**
 * scripts/run-get-mgr-progress.mjs
 *
 * Runner for test-get-mgr-progress.mjs (37 live completion-tracking tests).
 *
 * Fetches JWT_SECRET for gcai-ml-test from the Netlify API at runtime.
 * P1_ADMIN_SECRET, UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN and
 * NETLIFY_SITE_PASSWORD are accepted from the environment (.env) or via
 * silent no-echo prompts — the Netlify Env Vars API returns masked values
 * for is_secret=true variables.
 * No credential is printed, logged, or written to disk.
 *
 * Target: gcai-ml-test (84a86f7f-ebfd-4543-b94a-16cbb4d4c62e)
 * Default URL: https://gcai-ml-test.netlify.app
 *
 * Usage:
 *   node --env-file=.env scripts/run-get-mgr-progress.mjs
 */

import { spawn }         from 'child_process';
import readline          from 'readline';
import path              from 'path';
import { fileURLToPath } from 'url';

const __dirname   = path.dirname(fileURLToPath(import.meta.url));
const SITE_ID     = '84a86f7f-ebfd-4543-b94a-16cbb4d4c62e';
const DEFAULT_URL   = 'https://gcai-ml-test.netlify.app';
const BROKEN_URL    = 'https://test-ml-integration--gcai-ml-test.netlify.app';

// ── Require NETLIFY_AUTH_TOKEN ────────────────────────────────────────────────

const AUTH_TOKEN = process.env.NETLIFY_AUTH_TOKEN;
if (!AUTH_TOKEN) {
  console.error('Missing NETLIFY_AUTH_TOKEN.');
  console.error('Run: node --env-file=.env scripts/run-get-mgr-progress.mjs');
  process.exit(1);
}

// ── Confirm target site ───────────────────────────────────────────────────────

console.log('Fetching gcai-ml-test site info from Netlify API...');
const siteRes = await fetch(`https://api.netlify.com/api/v1/sites/${SITE_ID}`, {
  headers: { Authorization: `Bearer ${AUTH_TOKEN}` }
});
if (!siteRes.ok) {
  console.error(`Netlify API error fetching site (${siteRes.status}). Check NETLIFY_AUTH_TOKEN.`);
  process.exit(1);
}
const { account_id: accountId, name: siteName } = await siteRes.json();
console.log(`Site confirmed: ${siteName} (${SITE_ID})`);

// ── Fetch env var from Netlify API ────────────────────────────────────────────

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

// ── Retrieve JWT_SECRET from Netlify ──────────────────────────────────────────

const jwtEntry = await fetchNetlifyEnv('JWT_SECRET');
console.log(`JWT_SECRET retrieved (context: ${jwtEntry.context}, not printed).`);

// UPSTASH credentials are is_secret:true in Netlify; API returns masked values.
const redisUrl   = await resolveSecret('UPSTASH_REDIS_REST_URL',   v => v.startsWith('https://'));
console.log('UPSTASH_REDIS_REST_URL ready (not printed).');
const redisToken = await resolveSecret('UPSTASH_REDIS_REST_TOKEN', v => v.length > 20);
console.log('UPSTASH_REDIS_REST_TOKEN ready (not printed).');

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

function readSecret(label) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = s => { if (s === label) process.stdout.write(s); };
    rl.question(label, val => { process.stdout.write('\n'); rl.close(); resolve(val); });
  });
}

// Checks process.env first (shell export), then prompts silently via TTY.
// Values never reach stdout, disk, or any log.
async function resolveSecret(varName, validator) {
  const fromEnv = (process.env[varName] || '').trim();
  if (fromEnv && validator(fromEnv)) return fromEnv;
  requireTTY(varName);
  const val = (await readSecret(`${varName}: `)).trim();
  if (!validator(val)) {
    console.error(`Invalid value for ${varName}. Aborting.`);
    process.exit(1);
  }
  return val;
}

// ── Collect P1_ADMIN_SECRET ───────────────────────────────────────────────────
// P1_ADMIN_SECRET is secret-typed in Netlify (masked by API); it must come from
// the caller's environment (.env) or a silent interactive prompt.

let adminSecret = (process.env.P1_ADMIN_SECRET ?? '').trim();
if (!adminSecret) {
  requireTTY('P1_ADMIN_SECRET');
  console.log('\nP1_ADMIN_SECRET not in environment — prompting (input will not be echoed).');
  adminSecret = await readSecret('P1_ADMIN_SECRET: ');
  if (!adminSecret) {
    console.error('P1_ADMIN_SECRET is required. Aborting.');
    process.exit(1);
  }
}

// ── Collect NETLIFY_SITE_PASSWORD ─────────────────────────────────────────────

let sitePassword = (process.env.NETLIFY_SITE_PASSWORD ?? '').trim();
if (!sitePassword) {
  requireTTY('NETLIFY_SITE_PASSWORD');
  sitePassword = await prompt('gcai-ml-test site password: ');
  if (!sitePassword) {
    console.error('Site password is required. Aborting.');
    process.exit(1);
  }
}

// ── Resolve P1_BASE_URL ───────────────────────────────────────────────────────

const baseUrl = (process.env.P1_BASE_URL ?? DEFAULT_URL).trim().replace(/\/$/, '');
if (baseUrl === BROKEN_URL) {
  console.error(`P1_BASE_URL is set to the old branch URL that returns "Site not found".`);
  console.error(`Remove P1_BASE_URL from your environment or .env — the correct URL is ${DEFAULT_URL}`);
  process.exit(1);
}
console.log(`\nTarget URL: ${baseUrl}`);

// ── Build child environment ───────────────────────────────────────────────────

const childEnv = {
  ...process.env,
  JWT_SECRET:                jwtEntry.value,
  P1_ADMIN_SECRET:           adminSecret,
  UPSTASH_REDIS_REST_URL:    redisUrl,
  UPSTASH_REDIS_REST_TOKEN:  redisToken,
  NETLIFY_SITE_ID:           SITE_ID,
  NETLIFY_SITE_PASSWORD:     sitePassword,
  P1_BASE_URL:               baseUrl,
};

console.log('Launching test-get-mgr-progress.mjs...\n');

const child = spawn(
  process.execPath,
  [path.join(__dirname, 'test-get-mgr-progress.mjs')],
  { env: childEnv, stdio: 'inherit' }
);

child.on('close', code => { process.exitCode = code ?? 0; });
