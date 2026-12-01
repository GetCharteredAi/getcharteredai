// One-shot Redis connectivity check — runs during Netlify build on gcai-ml-test.
// Logs [Redis] PASS or [Redis] FAIL to build output. Always exits 0 (never blocks deploy).
// Remove this file and the netlify.toml build command once the check passes.

import { Redis } from '@upstash/redis';

const url   = process.env.UPSTASH_REDIS_REST_URL;
const token = process.env.UPSTASH_REDIS_REST_TOKEN;

if (!url || !token) {
  console.log('[Redis] SKIP — UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN not set on this site');
  process.exit(0);
}

try {
  const redis   = new Redis({ url, token });
  const ping    = await redis.ping();
  const testKey = `gcai-build-check-${Date.now()}`;
  await redis.set(testKey, 'ok', { ex: 60 });
  const readBack = await redis.get(testKey);
  await redis.del(testKey);

  if (ping === 'PONG' && readBack === 'ok') {
    console.log(`[Redis] PASS — ping:${ping} readWrite:ok`);
  } else {
    console.log(`[Redis] FAIL — unexpected values: ping=${ping} readBack=${readBack}`);
  }
} catch (e) {
  console.log(`[Redis] FAIL — ${e.message}`);
}
