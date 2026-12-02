/**
 * One-time cleanup: delete the leftover M1 E2E test credit key.
 * Run: node scripts/delete-m1-e2e-credit-key.mjs
 * Credentials accepted from env vars or via silent non-echoing prompts.
 * Never prints or saves credentials.
 */
import { Redis } from '@upstash/redis';
import readline  from 'readline';

const KEY = 'mgr:usage:19714a4a-3b67-4f19-9812-b004d525e7fe:bTEtcmYtMTc5NjE2NzMzMjk5N0B0ZXN0LmludGVybmFs:2026-12';

function readSecret(label) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = s => { if (s === label) process.stdout.write(s); };
    rl.question(label, val => { process.stdout.write('\n'); rl.close(); resolve(val.trim()); });
  });
}

let url   = (process.env.UPSTASH_REDIS_REST_URL   ?? '').trim();
let token = (process.env.UPSTASH_REDIS_REST_TOKEN ?? '').trim();

if (!url || !token) {
  if (!process.stdin.isTTY) {
    console.error('No credentials in environment and no TTY. Run interactively.');
    process.exit(1);
  }
  console.log('Prompting for credentials (input will not be echoed).\n');
  if (!url)   url   = await readSecret('Upstash REST URL:   ');
  if (!token) token = await readSecret('Upstash REST token: ');
}

let parsed;
try { parsed = new URL(url); } catch { console.error('URL is not valid.'); process.exit(1); }
if (parsed.protocol !== 'https:') { console.error(`URL protocol must be https:.`); process.exit(1); }
if (token.length < 50) { console.error(`Token too short (length ${token.length}) — may be a masked placeholder.`); process.exit(1); }
console.log(`URL validated (https://${parsed.hostname})`);

// Raw HTTP check so an HTML response reports status and Content-Type rather than a parse error.
console.log('\n1. PING...');
const rawRes = await fetch(`${url}/ping`, { headers: { Authorization: `Bearer ${token}` } });
const contentType = rawRes.headers.get('content-type') ?? '(none)';
if (contentType.includes('html')) {
  console.error('Connection returned HTML — cannot proceed.');
  console.error(`  HTTP status:   ${rawRes.status}`);
  console.error(`  Content-Type:  ${contentType}`);
  const loc = rawRes.headers.get('location');
  if (loc) console.error(`  Location:      ${loc}`);
  process.exit(1);
}
if (!rawRes.ok) {
  console.error(`PING failed: HTTP ${rawRes.status}, Content-Type: ${contentType}`);
  process.exit(1);
}

const redis = new Redis({ url, token });
const pong  = await redis.ping();
if (pong !== 'PONG') { console.error(`Expected PONG, got: ${pong}`); process.exit(1); }
console.log('   PONG ✓');

console.log('\n2. Read key before deletion...');
const before = await redis.get(KEY);
if (before === null) {
  console.log('   Key already absent — nothing to delete.');
  process.exit(0);
}
console.log(`   Key exists. Value: ${before}`);

console.log('\n3. Deleting exact key...');
await redis.del(KEY);
console.log('   DEL issued.');

console.log('\n4. Read-back verification...');
const after = await redis.get(KEY);
if (after === null) {
  console.log('   Key is absent. Cleanup: VERIFIED');
} else {
  console.error(`   Key still present (value: ${after}). Cleanup: BLOCKED`);
  process.exitCode = 1;
}
