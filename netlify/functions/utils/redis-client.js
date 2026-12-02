// netlify/functions/utils/redis-client.js
// Upstash Redis wrapper for atomic per-manager allowance tracking.
// Uses Lua scripts to avoid INCR/DECR races when checking and reserving credits.
//
// Injected via require.cache in tests — no live Redis calls are made in test suites.

'use strict';

// RESERVE_LUA: atomically checks the allowance and reserves one credit.
//   Returns the new counter value (integer >= 1) on success.
//   Returns -1 (integer) if the counter is already at or over the limit.
//   Sets EXPIREAT only on first creation so a pre-existing TTL is never extended.
//
// KEYS[1] : counter key
// ARGV[1] : allowed limit (string integer)
// ARGV[2] : EXPIREAT value in Unix seconds
const RESERVE_LUA = `
local current = redis.call('GET', KEYS[1])
local allowed = tonumber(ARGV[1])
if current == false then
  redis.call('SET', KEYS[1], 1)
  redis.call('EXPIREAT', KEYS[1], tonumber(ARGV[2]))
  return 1
end
local n = tonumber(current)
if n >= allowed then
  return -1
end
local newval = redis.call('INCR', KEYS[1])
return newval
`.trim();

// REFUND_LUA: safely decrements a counter by one.
//   Returns the new value, or 0 if the key is absent or already zero.
//   Called when an AI or transcription request fails after a credit was reserved.
//
// KEYS[1] : counter key
const REFUND_LUA = `
local current = redis.call('GET', KEYS[1])
if current == false or tonumber(current) <= 0 then
  return 0
end
return redis.call('DECR', KEYS[1])
`.trim();

function getRedis() {
  const { Redis } = require('@upstash/redis');
  return new Redis({
    url:   process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN
  });
}

/**
 * Atomically checks the allowance for `key` and reserves one credit.
 * @param {string}  key      Redis counter key
 * @param {number}  allowed  Monthly or daily limit
 * @param {number}  expireAt Unix timestamp (seconds) when the counter should expire
 * @returns {Promise<number>} New counter value (>= 1) on success; -1 if limit reached
 */
async function checkAndReserveCredit(key, allowed, expireAt) {
  const redis = getRedis();
  const result = await redis.eval(RESERVE_LUA, [key], [String(allowed), String(expireAt)]);
  const n = Number(result);
  // Lua contract: returns -1 (limit reached) or a positive integer (new counter value).
  // Zero is never a valid return. Reject anything outside that set so an unexpected SDK
  // response fails closed rather than silently granting a credit.
  if (!Number.isInteger(n) || (n !== -1 && n < 1)) {
    throw new Error(`checkAndReserveCredit: unexpected result from Redis eval (expected -1 or ≥1, got ${result})`);
  }
  return n;
}

/**
 * Refunds one credit after a failed AI or transcription request.
 * Safe to call even if the key has already expired or does not exist.
 * @param {string} key Redis counter key
 */
async function refundCredit(key) {
  const redis = getRedis();
  await redis.eval(REFUND_LUA, [key], []);
}

// MERGE_SECTION_LUA: atomically merges new fields into one section of a progress record.
// Never overwrites already-set timestamp fields. Never clears other sections.
// No TTL is set — progress records are permanent.
//
// KEYS[1] : progress key
// ARGV[1] : section index as string (e.g. "2")
// ARGV[2] : JSON new section fields e.g. {"completedAt":"2026-..."}
// ARGV[3] : JSON top-level meta {topicId, email, employerKey, updatedAt}
// Returns : JSON of the updated record
const MERGE_SECTION_LUA = `
local raw = redis.call('GET', KEYS[1])
local record = {}
if raw ~= false then
  record = cjson.decode(raw)
end
if not record.sections then record.sections = {} end
local existing = record.sections[ARGV[1]]
if existing == nil then existing = {} end
local newFields = cjson.decode(ARGV[2])
for k, v in pairs(newFields) do
  if type(existing[k]) ~= 'string' then existing[k] = v end
end
record.sections[ARGV[1]] = existing
local meta = cjson.decode(ARGV[3])
if not record.topicId then record.topicId = meta.topicId end
if not record.email then record.email = meta.email end
if not record.employerKey then record.employerKey = meta.employerKey end
if not record.startedAt then record.startedAt = meta.updatedAt end
record.updatedAt = meta.updatedAt
local encoded = cjson.encode(record)
redis.call('SET', KEYS[1], encoded)
return encoded
`.trim();

// SET_MODULE_COMPLETE_LUA: atomically sets moduleCompletedAt and reflect completedAt.
// Only writes if moduleCompletedAt is not already a string — handles stored null correctly.
// No TTL is set — progress records are permanent.
//
// KEYS[1] : progress key
// ARGV[1] : reflect section index as string
// ARGV[2] : ISO timestamp for moduleCompletedAt and reflect completedAt
// Returns : JSON of the updated record (existing if already complete)
const SET_MODULE_COMPLETE_LUA = `
local raw = redis.call('GET', KEYS[1])
local record = {}
if raw ~= false then
  record = cjson.decode(raw)
end
if type(record.moduleCompletedAt) == 'string' then
  if raw ~= false then return raw end
  return cjson.encode(record)
end
if not record.sections then record.sections = {} end
local existing = record.sections[ARGV[1]]
if existing == nil then existing = {} end
if type(existing.completedAt) ~= 'string' then existing.completedAt = ARGV[2] end
record.sections[ARGV[1]] = existing
record.moduleCompletedAt = ARGV[2]
record.updatedAt = ARGV[2]
local encoded = cjson.encode(record)
redis.call('SET', KEYS[1], encoded)
return encoded
`.trim();

async function getProgress(key) {
  return getRedis().get(key);
}

async function setProgress(key, record) {
  await getRedis().set(key, record);
}

async function scanProgressKeys(pattern) {
  const redis = getRedis();
  const keys  = [];
  let cursor  = 0;
  do {
    const [next, found] = await redis.scan(cursor, { match: pattern, count: 100 });
    keys.push(...found);
    cursor = Number(next);
  } while (cursor !== 0);
  return keys;
}

// Atomically merges new fields into one section without overwriting existing timestamps.
async function mergeSectionProgress(key, sectionIndex, newFields, meta) {
  const redis  = getRedis();
  const result = await redis.eval(MERGE_SECTION_LUA, [key], [
    String(sectionIndex),
    JSON.stringify(newFields),
    JSON.stringify(meta)
  ]);
  return typeof result === 'string' ? JSON.parse(result) : result;
}

// Atomically sets moduleCompletedAt and reflect section completedAt.
// Returns the final record (existing if already complete, updated if just set).
async function setModuleComplete(key, reflectSectionIndex, now) {
  const redis  = getRedis();
  const result = await redis.eval(SET_MODULE_COMPLETE_LUA, [key], [
    String(reflectSectionIndex),
    now
  ]);
  return typeof result === 'string' ? JSON.parse(result) : result;
}

module.exports = {
  checkAndReserveCredit,
  refundCredit,
  getProgress,
  setProgress,
  scanProgressKeys,
  mergeSectionProgress,
  setModuleComplete
};
