// netlify/functions/get-mgr-progress.js
// Returns employer-isolated manager learning progress records.
// No conversation content, coaching notes or transcripts are included.
//
// Auth: employer JWT → agreement active → not expired
// Actions:
//   list — all managers under this employer
//   get  — one named manager (email required)

'use strict';

const { getStore, connectLambda } = require('@netlify/blobs');
const crypto = require('crypto');
const { loadPublishedTopics } = require('./utils/lessons-loader');

const PREFIX = process.env.P1_STORE_PREFIX ? `${process.env.P1_STORE_PREFIX}-` : '';
const UUID_RE  = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const HEADERS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type':                 'application/json'
};

// Topic title lookup for readable employer responses
let topicTitles = {};
try {
  const topics = loadPublishedTopics();
  for (const t of topics) topicTitles[t.id] = t.title;
} catch (e) {
  console.error('[get-mgr-progress] Could not load topic titles:', e.message);
}

// ── Store helpers ─────────────────────────────────────────────────────────────

function getProgressStore() {
  return process.env.NETLIFY_BLOBS_CONTEXT
    ? getStore(`${PREFIX}p1-mgr-progress`)
    : getStore({ name: `${PREFIX}p1-mgr-progress`, siteID: process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_AUTH_TOKEN });
}

function getAgreementStore() {
  return process.env.NETLIFY_BLOBS_CONTEXT
    ? getStore(`${PREFIX}p1-employer-agreements`)
    : getStore({ name: `${PREFIX}p1-employer-agreements`, siteID: process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_AUTH_TOKEN });
}

// ── Auth ──────────────────────────────────────────────────────────────────────

function verifyToken(token) {
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) throw new Error('JWT_SECRET not configured');
  const lastDot   = token.lastIndexOf('.');
  if (lastDot === -1) return null;
  const tokenData = token.slice(0, lastDot);
  const sig       = token.slice(lastDot + 1);
  const hmacSig   = crypto.createHmac('sha256', jwtSecret).update(tokenData).digest('base64url');
  // No legacy-sig support: only tokens issued by p1-employer-agreement-write
  // action:'issue-token' are accepted here. Those tokens are HMAC-only.
  if (sig !== hmacSig) return null;
  try {
    const payload = JSON.parse(Buffer.from(tokenData, 'base64').toString('utf8'));
    if (typeof payload.expires !== 'number' || !isFinite(payload.expires) || Date.now() >= payload.expires) return null;
    return payload;
  } catch { return null; }
}

// ── Pagination helper ─────────────────────────────────────────────────────────

async function listAllBlobsForPrefix(store, prefix) {
  const all = [];
  let cursor;
  do {
    const result = cursor
      ? await store.list({ prefix, cursor })
      : await store.list({ prefix });
    all.push(...result.blobs);
    cursor = result.cursor;
  } while (cursor);
  return all;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function err(statusCode, message) {
  return { statusCode, headers: HEADERS, body: JSON.stringify({ error: message }) };
}

// Builds the safe module summary for one progress record.
// Explicitly excludes firstExchangeAt, coaching content and any future server fields.
function toModuleSummary(record) {
  const sections = record.sections || {};
  const sectionsComplete = Object.values(sections).filter(s => s?.completedAt).length;
  return {
    topicId:           record.topicId,
    title:             topicTitles[record.topicId] || record.topicId,
    startedAt:         record.startedAt     || null,
    moduleCompletedAt: record.moduleCompletedAt || null,
    sectionsComplete,
    totalSections:     Object.keys(sections).length
  };
}

// ── Handler ───────────────────────────────────────────────────────────────────

exports.handler = async (event) => {
  if (event.blobs) connectLambda(event);
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: HEADERS, body: '' };
  if (event.httpMethod !== 'POST') return err(405, 'Method not allowed');

  let body;
  try { body = JSON.parse(event.body); }
  catch { return err(400, 'Invalid JSON body'); }

  const { token, action, email } = body;

  if (!token || typeof token !== 'string') return err(401, 'token is required');

  // Verify employer JWT
  let payload;
  try { payload = verifyToken(token); }
  catch { return err(500, 'Server configuration error'); }
  if (!payload) return err(401, 'Invalid or expired token');
  if (payload.role !== 'employer') return err(403, 'Forbidden: employer token required');

  const { employerKey } = payload;
  if (!employerKey || !UUID_RE.test(employerKey)) {
    return err(403, 'Token does not contain a valid employerKey');
  }

  // Verify agreement
  const agreementStore = getAgreementStore();
  const agreement = await agreementStore.get(employerKey, { type: 'json' });
  if (!agreement)               return err(404, 'Employer agreement not found');
  if (!agreement.serviceActive) return err(403, 'Employer agreement is not active');
  if (new Date(agreement.serviceExpiresAt) <= new Date()) return err(403, 'Employer agreement has expired');

  const progressStore = getProgressStore();

  // ── get: single manager ───────────────────────────────────────────────────────

  if (action === 'get') {
    if (!email || typeof email !== 'string') return err(400, 'email is required for action get');
    const normalised = email.trim().toLowerCase();
    if (!EMAIL_RE.test(normalised)) return err(400, 'Invalid email address');

    const email64  = Buffer.from(normalised).toString('base64url');
    const prefix   = `${employerKey}/${email64}/`;
    const blobs    = await listAllBlobsForPrefix(progressStore, prefix);

    const modules = [];
    for (const { key } of blobs) {
      const record = await progressStore.get(key, { type: 'json' });
      if (record) modules.push(toModuleSummary(record));
    }

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({ managers: [{ email: normalised, modules }] })
    };
  }

  // ── list: all managers under this employer ────────────────────────────────────

  if (action === 'list') {
    const blobs = await listAllBlobsForPrefix(progressStore, `${employerKey}/`);

    // Group by email (decoded from the key's second path segment)
    const byEmail = new Map();
    for (const { key } of blobs) {
      const record = await progressStore.get(key, { type: 'json' });
      if (!record) continue;
      const managerEmail = record.email;
      if (!byEmail.has(managerEmail)) byEmail.set(managerEmail, []);
      byEmail.get(managerEmail).push(toModuleSummary(record));
    }

    const managers = Array.from(byEmail.entries()).map(([managerEmail, modules]) => ({
      email: managerEmail,
      modules
    }));

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({ managers })
    };
  }

  return err(400, "action must be 'list' or 'get'");
};
