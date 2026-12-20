// api/data-deletion-request.js
// POST /api/data-deletion-request — Stores user GDPR/CCPA data deletion requests for Admin review.

import {
    applyCors,
    checkDistributedRateLimit as defaultCheckDistributedRateLimit,
    verifyBotProtection as defaultVerifyBotProtection,
    getClientIp,
    validateCsrf,
    logSecurityEvent
} from './_security.js';
import {
    verifyIdToken as defaultVerifyIdToken,
    isFirebaseServerConfigured as defaultIsFirebaseServerConfigured,
    createFirestoreDoc as defaultCreateFirestoreDoc,
    writeSystemAuditLog as defaultWriteSystemAuditLog
} from './_firebaseServer.js';

function parseBody(rawBody) {
    if (!rawBody) return {};
    if (typeof rawBody === 'string') {
        try {
            return JSON.parse(rawBody);
        } catch {
            return {};
        }
    }
    return typeof rawBody === 'object' ? rawBody : {};
}

export async function handleDataDeletionRequest(req, res, deps = {}) {
    const corsAllowed = applyCors(req, res);
    if (!corsAllowed) {
        return res.status(403).json({ error: 'Forbidden: Origin not permitted.' });
    }
    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method Not Allowed' });
    }
    if (!validateCsrf(req)) {
        return res.status(403).json({ error: 'Forbidden: Missing or invalid CSRF authentication.' });
    }

    const clientIp = getClientIp(req);
    const checkRateLimitFn = deps.checkRateLimit || ((k, m, w) => defaultCheckDistributedRateLimit(k, m, w, { env: req.env || null }));
    const rateCheck = await checkRateLimitFn(`data_del_${clientIp}`, 5, 60 * 60 * 1000);
    if (!rateCheck.allowed) {
        res.setHeader('Retry-After', String(rateCheck.retryAfterSeconds));
        return res.status(429).json({ error: 'Too many deletion requests. Please wait before submitting again.' });
    }

    const body = parseBody(req.body);
    const botCheck = await (deps.verifyBotProtection || defaultVerifyBotProtection)(req, body, { env: req.env || null });
    if (!botCheck.allowed) {
        return res.status(botCheck.status || 403).json({ error: botCheck.error, code: botCheck.code });
    }

    const isConfiguredFn = deps.isFirebaseServerConfigured || defaultIsFirebaseServerConfigured;
    if (!isConfiguredFn()) {
        return res.status(503).json({ error: 'Data deletion request queue is not configured on this environment.' });
    }

    const verifyIdTokenFn = deps.verifyIdToken || defaultVerifyIdToken;
    const createFirestoreDocFn = deps.createFirestoreDoc || defaultCreateFirestoreDoc;
    const writeSystemAuditLogFn = deps.writeSystemAuditLog || defaultWriteSystemAuditLog;

    let verifiedUid = null;
    let verifiedEmail = '';
    const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
    if (String(authHeader).toLowerCase().startsWith('bearer ')) {
        try {
            const decoded = await verifyIdTokenFn(req, null, { checkRevoked: true });
            if (decoded?.uid && !decoded?.isAnonymous) {
                verifiedUid = decoded.uid;
                verifiedEmail = String(decoded.email || '').trim().slice(0, 180);
            }
        } catch (authErr) {
            if (authErr?.revoked) {
                return res.status(401).json({ error: 'Unauthorized: Session has been revoked or disabled.' });
            }
        }
    }

    // Authenticated callers are strictly bound to their verified token email
    const email = verifiedUid
        ? verifiedEmail
        : String(body.email || '').trim().slice(0, 180);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'A valid account email address is required.' });
    }

    const username = body.username ? String(body.username).trim().replace(/^@+/, '').slice(0, 48) : null;
    const reason = String(body.reason || '').trim().slice(0, 1000);
    const randomSuffix = typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()
        : Math.random().toString(36).slice(2, 10).toUpperCase();
    const receiptId = `REQ-DEL-${Date.now().toString(36).toUpperCase()}-${randomSuffix}`;

    const nowIso = new Date().toISOString();
    const record = {
        receiptId,
        uid: verifiedUid || null,
        identityVerified: Boolean(verifiedUid),
        email,
        username,
        reason,
        status: 'pending',
        createdAt: nowIso,
        updatedAt: nowIso
    };

    try {
        await createFirestoreDocFn('dataDeletionRequests', record, receiptId);
        logSecurityEvent('DATA_DELETION_REQUESTED', { receiptId, uid: verifiedUid || 'anonymous', identityVerified: Boolean(verifiedUid), email });
        writeSystemAuditLogFn({
            category: 'data',
            action: 'data_deletion_requested',
            severity: 'warning',
            actorType: verifiedUid ? 'user' : 'guest',
            actorUid: verifiedUid || null,
            actorEmail: email,
            actorUsername: username,
            targetUid: verifiedUid || null,
            targetId: receiptId,
            summary: `Submitted GDPR/CCPA data deletion request ${receiptId}`,
            details: { receiptId, email, username, identityVerified: Boolean(verifiedUid) },
            source: 'server'
        }).catch(() => {});
        return res.status(201).json({ ok: true, receiptId, status: 'pending', identityVerified: Boolean(verifiedUid) });
    } catch (err) {
        console.error('[api/data-deletion-request] Error:', err);
        return res.status(500).json({ error: 'Failed to record deletion request.' });
    }
}

export default async function handler(req, res) {
    return handleDataDeletionRequest(req, res);
}
