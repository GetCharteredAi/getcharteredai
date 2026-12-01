// netlify/functions/p1-redis-ping.js
// TEMPORARY — Redis connectivity test. Delete this file after the test passes.
// Requires P1_ADMIN_SECRET in the POST body. Never exposes Upstash credentials.
// POST { adminSecret } → { ok, ping, readWrite, urlDomain } or { ok: false, error }

'use strict';

const { Redis } = require('@upstash/redis');

const HEADERS = { 'Content-Type': 'application/json' };

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: HEADERS, body: JSON.stringify({ error: 'POST required' }) };
  }

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  const adminSecret = process.env.P1_ADMIN_SECRET;
  if (!adminSecret || body.adminSecret !== adminSecret) {
    return { statusCode: 403, headers: HEADERS, body: JSON.stringify({ error: 'Forbidden' }) };
  }

  const url   = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;

  if (!url || !token) {
    return { statusCode: 500, headers: HEADERS, body: JSON.stringify({
      ok: false, error: 'UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN not configured on this site'
    }) };
  }

  try {
    const redis = new Redis({ url, token });

    // Test 1: PING
    const ping = await redis.ping();

    // Test 2: SET → GET → DEL (60s TTL so it auto-expires if DEL is missed)
    const testKey = `gcai-ml-ping-${Date.now()}`;
    await redis.set(testKey, 'ok', { ex: 60 });
    const readBack = await redis.get(testKey);
    await redis.del(testKey);

    // Confirm which Upstash instance is responding (hostname only, not the full URL)
    let urlDomain;
    try { urlDomain = new URL(url).hostname; } catch { urlDomain = '(unparseable)'; }

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        ok:        true,
        ping,
        readWrite: readBack === 'ok',
        urlDomain
      })
    };
  } catch (e) {
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ ok: false, error: e.message })
    };
  }
};
