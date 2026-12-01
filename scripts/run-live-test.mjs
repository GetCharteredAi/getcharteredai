/**
 * scripts/run-live-test.mjs
 *
 * Fetches JWT_SECRET for gcai-ml-test from the Netlify API at runtime and
 * launches test-ai-manager-coach-live.mjs with the correct secret as a
 * temporary environment variable.
 *
 * The secret is never printed, never embedded in source, never written to a
 * file, and never read from .env. It is passed only as a transient process
 * environment variable to the child. The local .env JWT_SECRET cannot
 * interfere because the child is spawned without --env-file.
 *
 * Usage (from the getcharteredai directory):
 *   node --env-file=.env scripts/run-live-test.mjs
 *
 * Prompts interactively for NETLIFY_SITE_PASSWORD and P1_BASE_URL if absent.
 * Run in your own Terminal so you can enter the site password privately.
 */

import { spawn }         from 'child_process';
import readline          from 'readline';
import path              from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SITE_ID   = '84a86f7f-ebfd-4543-b94a-16cbb4d4c62e';

// ── Require NETLIFY_AUTH_TOKEN (loaded from .env by --env-file on this process)

const AUTH_TOKEN = process.env.NETLIFY_AUTH_TOKEN;
if (!AUTH_TOKEN) {
  console.error('Missing NETLIFY_AUTH_TOKEN.');
  console.error('Run: node --env-file=.env scripts/run-live-test.mjs');
  process.exit(1);
}

// ── Fetch site info to obtain account_id ──────────────────────────────────────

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

// ── Retrieve JWT_SECRET from the Netlify env vars API ─────────────────────────
// Site-level variable takes precedence over account-level; context priority is
// "all" → "production" → first available, matching how Netlify functions resolve
// environment variables at deploy time.

const envRes = await fetch(
  `https://api.netlify.com/api/v1/accounts/${accountId}/env/JWT_SECRET?site_id=${SITE_ID}`,
  { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } }
);
if (!envRes.ok) {
  const body = await envRes.text().catch(() => '');
  console.error(`Netlify API error fetching JWT_SECRET (${envRes.status}): ${body}`);
  process.exit(1);
}
const envData = await envRes.json();
const values  = Array.isArray(envData.values) ? envData.values : [];

const secretEntry =
  values.find(v => v.context === 'all')        ||
  values.find(v => v.context === 'production') ||
  values[0];

if (!secretEntry?.value) {
  console.error('JWT_SECRET has no value in the Netlify environment for gcai-ml-test.');
  console.error(`Contexts available: ${values.map(v => v.context).join(', ') || 'none'}`);
  process.exit(1);
}

// Secret retrieved. Context is confirmed here but the value is never printed.
console.log(`JWT_SECRET retrieved (context: ${secretEntry.context}, not printed).`);

// ── Interactive prompt helper ─────────────────────────────────────────────────

function prompt(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, ans => { rl.close(); resolve(ans.trim()); });
  });
}

function requireTTY(label) {
  if (!process.stdin.isTTY) {
    console.error(`${label} not set and no TTY available for interactive prompt.`);
    process.exit(1);
  }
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
// Start from the current process environment (which already has NETLIFY_AUTH_TOKEN
// and any other .env vars loaded by --env-file on this runner process).
// Override JWT_SECRET and NETLIFY_SITE_ID so the child always targets gcai-ml-test.
// The child is launched WITHOUT --env-file, so the .env file cannot re-overwrite
// these values.

const childEnv = {
  ...process.env,
  JWT_SECRET:            secretEntry.value,
  NETLIFY_SITE_ID:       SITE_ID,
  NETLIFY_SITE_PASSWORD: sitePassword,
  P1_BASE_URL:           baseUrl,
};

console.log('\nLaunching test-ai-manager-coach-live.mjs...\n');

const child = spawn(
  process.execPath,
  [path.join(__dirname, 'test-ai-manager-coach-live.mjs')],
  { env: childEnv, stdio: 'inherit' }
);

child.on('close', code => { process.exitCode = code ?? 0; });
