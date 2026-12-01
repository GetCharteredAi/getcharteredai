// netlify/functions/p1-manager-learning-claim.js
// Redeems a single-use manager invite token and issues a 30-day manager-learning JWT.
// POST { claimToken }

const { getStore, connectLambda } = require('@netlify/blobs');
const crypto = require('crypto');
const PREFIX = process.env.P1_STORE_PREFIX ? `${process.env.P1_STORE_PREFIX}-` : '';

const MGR_LEARNING_TTL_MS = 30 * 24 * 60 * 60 * 1000;  // 30 days

const HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json'
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ── Store helpers ─────────────────────────────────────────────────────────────

function getMgrInviteStore() {
  return process.env.NETLIFY_BLOBS_CONTEXT
    ? getStore(`${PREFIX}p1-mgr-invites`)
    : getStore({ name: `${PREFIX}p1-mgr-invites`, siteID: process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_AUTH_TOKEN });
}

function getClaimMarkerStore() {
  return process.env.NETLIFY_BLOBS_CONTEXT
    ? getStore(`${PREFIX}p1-mgr-claimed`)
    : getStore({ name: `${PREFIX}p1-mgr-claimed`, siteID: process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_AUTH_TOKEN });
}

function getRosterStore() {
  return process.env.NETLIFY_BLOBS_CONTEXT
    ? getStore(`${PREFIX}p1-manager-roster`)
    : getStore({ name: `${PREFIX}p1-manager-roster`, siteID: process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_AUTH_TOKEN });
}

function getAgreementStore() {
  return process.env.NETLIFY_BLOBS_CONTEXT
    ? getStore(`${PREFIX}p1-employer-agreements`)
    : getStore({ name: `${PREFIX}p1-employer-agreements`, siteID: process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_AUTH_TOKEN });
}

// ── Crypto helpers ────────────────────────────────────────────────────────────

function verifyToken(token) {
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) throw new Error('JWT_SECRET not configured');
  const lastDot = token.lastIndexOf('.');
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

function generateToken(payload) {
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) throw new Error('JWT_SECRET not configured');
  const tokenData = Buffer.from(JSON.stringify(payload)).toString('base64');
  const sig = crypto.createHmac('sha256', jwtSecret).update(tokenData).digest('base64url');
  return `${tokenData}.${sig}`;
}

// ── Error helper ──────────────────────────────────────────────────────────────

function err(statusCode, message) {
  return { statusCode, headers: HEADERS, body: JSON.stringify({ error: message }) };
}

// ── Handler ───────────────────────────────────────────────────────────────────

exports.handler = async (event) => {
  if (event.blobs) connectLambda(event);
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: HEADERS, body: '' };
  if (event.httpMethod !== 'POST') return err(405, 'Method not allowed');

  let body;
  try { body = JSON.parse(event.body); }
  catch { return err(400, 'Invalid JSON body'); }

  const { claimToken } = body;
  if (!claimToken || typeof claimToken !== 'string') return err(400, 'claimToken is required');

  // Verify the invite token signature and expiry
  let invitePayload;
  try { invitePayload = verifyToken(claimToken); }
  catch { return err(500, 'Server configuration error'); }
  if (!invitePayload) return err(401, 'Invalid or expired claim token');
  if (invitePayload.role !== 'manager-invite') return err(401, 'Invalid token type');

  const { tokenUuid, email, employerKey } = invitePayload;
  if (!tokenUuid || !UUID_RE.test(tokenUuid)) return err(401, 'Malformed claim token');
  if (!employerKey || !UUID_RE.test(employerKey)) return err(401, 'Malformed claim token');

  // All reads first — confirm the invite is present and all gates are open.
  const mgrInviteStore = getMgrInviteStore();
  const inviteRecord   = await mgrInviteStore.get(tokenUuid, { type: 'json' });
  if (!inviteRecord) return err(409, 'This invitation has already been used');

  const agreementStore = getAgreementStore();
  const agreement      = await agreementStore.get(employerKey, { type: 'json' });
  if (!agreement)               return err(403, 'Employer agreement not found');
  if (!agreement.serviceActive) return err(403, 'Employer agreement is not active');
  if (new Date(agreement.serviceExpiresAt) <= new Date()) return err(403, 'Employer agreement has expired');

  const rosterStore = getRosterStore();
  const rosterKey   = `${employerKey}/${Buffer.from(email).toString('base64url')}`;
  const rosterEntry = await rosterStore.get(rosterKey, { type: 'json' });
  if (!rosterEntry || !rosterEntry.active) return err(403, 'Manager is not on the active roster');

  // Atomic single-use claim — written only after all checks pass.
  // Concurrent requests that also passed the checks above will lose this race and get 409.
  const claimStore  = getClaimMarkerStore();
  const claimResult = await claimStore.setJSON(tokenUuid, {
    claimedAt:         new Date().toISOString(),
    safeToDeleteAfter: new Date(invitePayload.expires).toISOString()
  }, { onlyIfNew: true });
  if (!claimResult.modified) return err(409, 'This invitation has already been used');

  // Update roster — on failure, roll back the claim marker so the manager can retry.
  try {
    await rosterStore.setJSON(rosterKey, { ...rosterEntry, claimedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  } catch (e) {
    console.error('[p1-mgr-claim] Roster update failed — rolling back claim marker:', e.message);
    try { await claimStore.delete(tokenUuid); } catch (e2) {
      console.error('[p1-mgr-claim] Claim marker rollback failed:', e2.message);
    }
    return err(500, 'Server error — your invitation is still valid, please try again');
  }

  // Issue the token before deleting the invite. This ensures the manager receives
  // their token even if the invite deletion subsequently fails at the network level
  // (phantom delete: server completes the delete but the response is lost). The claim
  // marker written above prevents the invite from ever being reused regardless.
  const learningPayload = {
    role:        'manager-learning',
    email,
    employerKey,
    expires:     Date.now() + MGR_LEARNING_TTL_MS
  };
  let learningToken;
  try { learningToken = generateToken(learningPayload); }
  catch { return err(500, 'Server configuration error'); }

  // Delete the invite record — best-effort cleanup. If this fails, the orphaned invite
  // cannot be re-used because the claim marker above already occupies the tokenUuid slot.
  try {
    await mgrInviteStore.delete(tokenUuid);
  } catch (e) {
    console.error('[p1-mgr-claim] Invite deletion failed — orphaned invite will not be re-usable:', e.message);
  }

  console.log(`[p1-mgr-claim] Issued manager-learning token for ${email} under ${employerKey}`);

  return {
    statusCode: 200,
    headers: HEADERS,
    body: JSON.stringify({ learningToken })
  };
};
