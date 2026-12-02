// netlify/functions/manager-mark-progress.js
// Records section and module completion for manager learning.
//
// Operations:
//   content section — { token, topicId, sectionIndex }
//   module complete — { token, topicId, sectionIndex, markModuleComplete: true }
//
// Server-side rules enforced:
//   • topicId must be a published topic; sectionIndex must exist in that topic
//   • Content sections (sectionType:'content'): idempotent write; never clears
//     other sections on a concurrent read-modify-write
//   • Practice sections (sectionType:'practice'): rejected — completion is
//     written by ai-manager-coach on a confirmed successful debrief
//   • Module completion: all sections must meet their type-based condition
//       content  → completedAt set (this function)
//       practice → completedAt set (ai-manager-coach on debrief)
//       reflect  → firstExchangeAt set (ai-manager-coach on first coaching exchange)
//     The reflect section itself receives completedAt and moduleCompletedAt when
//     markModuleComplete:true is accepted
//   • Already-completed stages are never overwritten

'use strict';

const { getStore, connectLambda } = require('@netlify/blobs');
const crypto = require('crypto');
const { loadPublishedTopics } = require('./utils/lessons-loader');

const PREFIX = process.env.P1_STORE_PREFIX ? `${process.env.P1_STORE_PREFIX}-` : '';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const HEADERS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type':                 'application/json'
};

// Published topics loaded at module startup; test suites inject via require.cache.
let publishedTopics = [];
let topicsLoadError = null;
try {
  publishedTopics = loadPublishedTopics();
} catch (e) {
  topicsLoadError = e;
  console.error('[manager-mark-progress] Failed to load lesson data:', e.message);
}

// ── Store helpers ─────────────────────────────────────────────────────────────

function getProgressStore() {
  return process.env.NETLIFY_BLOBS_CONTEXT
    ? getStore(`${PREFIX}p1-mgr-progress`, { consistency: 'strong' })
    : getStore({ name: `${PREFIX}p1-mgr-progress`, siteID: process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_AUTH_TOKEN });
}

function getAgreementStore() {
  return process.env.NETLIFY_BLOBS_CONTEXT
    ? getStore(`${PREFIX}p1-employer-agreements`)
    : getStore({ name: `${PREFIX}p1-employer-agreements`, siteID: process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_AUTH_TOKEN });
}

function getRosterStore() {
  return process.env.NETLIFY_BLOBS_CONTEXT
    ? getStore(`${PREFIX}p1-manager-roster`)
    : getStore({ name: `${PREFIX}p1-manager-roster`, siteID: process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_AUTH_TOKEN });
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
  if (sig !== hmacSig) return null;
  try {
    const payload = JSON.parse(Buffer.from(tokenData, 'base64').toString('utf8'));
    if (typeof payload.expires !== 'number' || !isFinite(payload.expires) || Date.now() >= payload.expires) return null;
    return payload;
  } catch { return null; }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function err(statusCode, message, extra = {}) {
  return { statusCode, headers: HEADERS, body: JSON.stringify({ error: message, ...extra }) };
}

// Counts sections with a completedAt timestamp.
function countComplete(sections) {
  return Object.values(sections || {}).filter(s => s?.completedAt).length;
}

// ── Handler ───────────────────────────────────────────────────────────────────

exports.handler = async (event) => {
  if (event.blobs) connectLambda(event);
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: HEADERS, body: '' };
  if (event.httpMethod !== 'POST') return err(405, 'Method not allowed');

  if (topicsLoadError) return err(503, 'Learning content is temporarily unavailable');

  let body;
  try { body = JSON.parse(event.body); }
  catch { return err(400, 'Invalid JSON body'); }

  const { token, topicId, sectionIndex, markModuleComplete } = body;

  if (!token || typeof token !== 'string') return err(401, 'token is required');

  // Verify manager-learning JWT
  let payload;
  try { payload = verifyToken(token); }
  catch { return err(500, 'Server configuration error'); }
  if (!payload) return err(401, 'Invalid or expired token');
  if (payload.role !== 'manager-learning') return err(403, 'Forbidden: manager-learning token required');

  const { email, employerKey } = payload;
  if (!employerKey || !UUID_RE.test(employerKey)) return err(403, 'Malformed token');

  // Verify employer agreement
  const agreementStore = getAgreementStore();
  const agreement = await agreementStore.get(employerKey, { type: 'json' });
  if (!agreement)               return err(403, 'Employer agreement not found');
  if (!agreement.serviceActive) return err(403, 'Employer agreement is not active');
  if (new Date(agreement.serviceExpiresAt) <= new Date()) return err(403, 'Employer agreement has expired');

  // Verify active roster entry
  const rosterStore  = getRosterStore();
  const rosterKey    = `${employerKey}/${Buffer.from(email).toString('base64url')}`;
  const rosterEntry  = await rosterStore.get(rosterKey, { type: 'json' });
  if (!rosterEntry || !rosterEntry.active) return err(403, 'Manager is not on the active roster');

  // Validate topicId against published topics
  if (!topicId || typeof topicId !== 'string') return err(400, 'topicId is required');
  const topic = publishedTopics.find(t => t.id === topicId);
  if (!topic) return err(400, 'Topic not found or not published');

  // Validate sectionIndex
  if (typeof sectionIndex !== 'number' || !Number.isInteger(sectionIndex) || sectionIndex < 0) {
    return err(400, 'sectionIndex must be a non-negative integer');
  }
  if (sectionIndex >= topic.sections.length) {
    return err(400, 'sectionIndex out of range for this topic');
  }

  const section      = topic.sections[sectionIndex];
  const totalSections = topic.sections.length;
  const email64      = Buffer.from(email).toString('base64url');
  const progressKey  = `${employerKey}/${email64}/${topicId}`;
  const progressStore = getProgressStore();
  const now          = new Date().toISOString();

  // ── Module completion ─────────────────────────────────────────────────────────

  if (markModuleComplete === true) {
    if (section.sectionType !== 'reflect') {
      return err(400, 'markModuleComplete requires a reflect section');
    }

    const record = await progressStore.get(progressKey, { type: 'json' });

    // Idempotent: already complete
    if (record?.moduleCompletedAt) {
      return {
        statusCode: 200,
        headers: HEADERS,
        body: JSON.stringify({
          moduleCompletedAt: record.moduleCompletedAt,
          sectionsComplete:  countComplete(record.sections),
          totalSections,
          alreadyComplete:   true
        })
      };
    }

    // Enforce all section conditions by type
    const missing = [];
    for (let i = 0; i < totalSections; i++) {
      const s    = topic.sections[i];
      const data = record?.sections?.[String(i)];
      if (s.sectionType === 'reflect') {
        if (!data?.firstExchangeAt) missing.push({ sectionIndex: i, reason: 'no-reflection-exchange' });
      } else if (s.sectionType === 'practice') {
        if (!data?.completedAt) missing.push({ sectionIndex: i, reason: 'practice-not-complete' });
      } else {
        if (!data?.completedAt) missing.push({ sectionIndex: i, reason: 'not-marked-complete' });
      }
    }

    if (missing.length > 0) {
      return err(409, 'module-requirements-not-met', { missingSections: missing });
    }

    // Write completion — never overwrite an already-set completedAt on any section
    const updatedRecord = {
      topicId,
      email,
      employerKey,
      sections: { ...(record?.sections || {}) },
      moduleCompletedAt: now,
      startedAt:  record?.startedAt || now,
      updatedAt:  now
    };
    // Reflect section gets its completedAt here (at module close)
    const existing4 = record?.sections?.[String(sectionIndex)] || {};
    updatedRecord.sections[String(sectionIndex)] = {
      ...existing4,
      completedAt: existing4.completedAt || now
    };

    await progressStore.setJSON(progressKey, updatedRecord);

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        moduleCompletedAt: now,
        sectionsComplete:  countComplete(updatedRecord.sections),
        totalSections
      })
    };
  }

  // ── Content section completion ────────────────────────────────────────────────

  // Practice completion is managed exclusively by ai-manager-coach to ensure a
  // successful debrief was actually delivered. Reflect is closed by markModuleComplete.
  if (section.sectionType === 'practice') {
    return err(400, 'Practice section completion is recorded automatically after a successful debrief');
  }
  if (section.sectionType === 'reflect') {
    return err(400, 'Use markModuleComplete:true to close the reflect section');
  }
  // sectionType must be 'content'
  if (section.sectionType !== 'content') {
    return err(400, `Unsupported sectionType: ${section.sectionType}`);
  }

  const record = await progressStore.get(progressKey, { type: 'json' });

  // Idempotent — do not overwrite an already-completed section
  const existingSection = record?.sections?.[String(sectionIndex)];
  if (existingSection?.completedAt) {
    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        completedAt:    existingSection.completedAt,
        sectionsComplete: countComplete(record.sections),
        totalSections,
        alreadyComplete: true
      })
    };
  }

  // Merge — preserve all other section states; never clear a completed stage
  const updatedRecord = {
    topicId,
    email,
    employerKey,
    sections: {
      ...(record?.sections || {}),
      [String(sectionIndex)]: { completedAt: now }
    },
    moduleCompletedAt: record?.moduleCompletedAt || null,
    startedAt:  record?.startedAt || now,
    updatedAt:  now
  };

  await progressStore.setJSON(progressKey, updatedRecord);

  return {
    statusCode: 200,
    headers: HEADERS,
    body: JSON.stringify({
      completedAt:      now,
      sectionsComplete: countComplete(updatedRecord.sections),
      totalSections
    })
  };
};
