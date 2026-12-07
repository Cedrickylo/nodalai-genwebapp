// api/data-deletion-request.js
// POST /api/data-deletion-request — Stores user GDPR/CCPA data deletion requests for Admin review.

import { applyCors, checkRateLimit as defaultCheckRateLimit, getClientIp, validateCsrf, logSecurityEvent } from './_security.js';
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
    const checkRateLimitFn = deps.checkRateLimit || defaultCheckRateLimit;
    const rateCheck = checkRateLimitFn(`data_del_${clientIp}`, 5, 60 * 60 * 1000);
    if (!rateCheck.allowed) {
        res.setHeader('Retry-After', String(rateCheck.retryAfterSeconds));
        return res.status(429).json({ error: 'Too many deletion requests. Please wait before submitting again.' });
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
            const decoded = await verifyIdTokenFn(req);
            if (decoded?.uid && !decoded?.isAnonymous) {
                verifiedUid = decoded.uid;
                verifiedEmail = String(decoded.email || '').trim();
            }
        } catch {}
    }

    const body = parseBody(req.body);
    const email = String(body.email || verifiedEmail || '').trim().slice(0, 180);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'A valid account email address is required.' });
    }

    const username = body.username ? String(body.username).trim().replace(/^@+/, '').slice(0, 48) : null;
    const reason = String(body.reason || '').trim().slice(0, 1000);
    const rawReceipt = String(body.receiptId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    const receiptId = rawReceipt && rawReceipt.startsWith('REQ-DEL-')
        ? rawReceipt.slice(0, 48)
        : `REQ-DEL-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;

    const nowIso = new Date().toISOString();
    const record = {
        receiptId,
        uid: verifiedUid || null,
        email,
        username,
        reason,
        status: 'pending',
        createdAt: nowIso,
        updatedAt: nowIso
    };

    try {
        await createFirestoreDocFn('dataDeletionRequests', record, receiptId);
        logSecurityEvent('DATA_DELETION_REQUESTED', { receiptId, uid: verifiedUid || 'anonymous', email });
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
            details: { receiptId, email, username },
            source: 'server'
        }).catch(() => {});
        return res.status(201).json({ ok: true, receiptId, status: 'pending' });
    } catch (err) {
        console.error('[api/data-deletion-request] Error:', err);
        return res.status(500).json({ error: err?.message || 'Failed to record deletion request.' });
    }
}

export default async function handler(req, res) {
    return handleDataDeletionRequest(req, res);
}
