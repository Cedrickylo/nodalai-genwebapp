// api/account/request-deletion.js
// POST /api/account/request-deletion — Schedules 30-day account deletion, disables account immediately,
// revokes active sessions, and emails cancel/expedite action links via Resend.

import {
    applyCors,
    checkDistributedRateLimit as defaultCheckDistributedRateLimit,
    getClientIp,
    logSecurityEvent,
    validateCsrf
} from '../_security.js';
import {
    isFirebaseServerConfigured as defaultIsFirebaseServerConfigured,
    verifyIdToken as defaultVerifyIdToken
} from '../_firebaseServer.js';
import { hashClientIp } from '../_quotas.js';
import { requestAccountDeletion as defaultRequestAccountDeletion } from '../_accountDeletion.js';
import { checkUserOtpRequirement as defaultCheckUserOtpRequirement } from '../_otp.js';
import { buildEmailErrorResponsePayload, isResendEmailErrorCode } from '../_resend.js';

export async function handleRequestAccountDeletion(req, res, deps = {}) {
    if (!applyCors(req, res)) {
        return res.status(403).json({ error: 'Forbidden: Origin not permitted.' });
    }
    if (req.method === 'OPTIONS') {
        return res.status(204).end();
    }
    if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return res.status(405).json({ error: 'Method Not Allowed. Use POST.' });
    }
    if (!validateCsrf(req)) {
        logSecurityEvent('CSRF_REJECTED', { ip: getClientIp(req), route: 'account/request-deletion' });
        return res.status(403).json({ error: 'Forbidden: Missing or invalid CSRF authentication.' });
    }

    const env = deps.env || req.env || null;
    const clientIp = getClientIp(req);
    const checkRateLimitFn = deps.checkRateLimit || ((k, m, w) => defaultCheckDistributedRateLimit(k, m, w, { env }));
    const ipRate = await checkRateLimitFn(`req_del_ip_${clientIp}`, 5, 15 * 60 * 1000);
    if (!ipRate.allowed) {
        res.setHeader('Retry-After', String(ipRate.retryAfterSeconds));
        return res.status(429).json({
            error: 'Too many deletion requests. Please try again later.',
            retryAfterSeconds: ipRate.retryAfterSeconds
        });
    }

    const isConfiguredFn = deps.isFirebaseServerConfigured || defaultIsFirebaseServerConfigured;
    if (!isConfiguredFn(env)) {
        return res.status(503).json({ error: 'Account deletion service is not configured on this environment.' });
    }

    const verifyIdTokenFn = deps.verifyIdToken || defaultVerifyIdToken;
    let decoded;
    try {
        decoded = await verifyIdTokenFn(req, env, { checkRevoked: true });
    } catch (authErr) {
        return res.status(Number(authErr?.status) || 401).json({
            error: 'Unauthorized',
            message: authErr?.message || 'Valid Firebase authentication token required.'
        });
    }

    const signInProv = String(decoded?.firebase?.sign_in_provider || '').toLowerCase();
    if (!decoded?.uid || signInProv === 'anonymous' || decoded?.isAnonymous) {
        return res.status(401).json({
            error: 'Unauthorized',
            message: 'Guest sessions cannot request account deletion.'
        });
    }

    if (decoded.role === 'admin') {
        return res.status(403).json({
            error: 'Forbidden',
            message: 'Admin accounts cannot self-delete. Demote the admin account first.'
        });
    }

    const userOtpCheck = await (deps.checkUserOtpRequirement || defaultCheckUserOtpRequirement)(req, decoded, env, deps);
    if (!userOtpCheck.ok) {
        logSecurityEvent('USER_OTP_REQUIRED', { ip: clientIp, uid: decoded.uid, route: 'account/request-deletion', reason: userOtpCheck.reason });
        return res.status(userOtpCheck.status || 403).json(userOtpCheck.body);
    }

    const uidRate = await checkRateLimitFn(`req_del_uid_${decoded.uid}`, 3, 15 * 60 * 1000);
    if (!uidRate.allowed) {
        res.setHeader('Retry-After', String(uidRate.retryAfterSeconds));
        return res.status(429).json({
            error: 'Too many deletion requests for this account. Please try again later.',
            retryAfterSeconds: uidRate.retryAfterSeconds
        });
    }

    try {
        const shortIpHash = (await hashClientIp(clientIp)).slice(0, 16);
        const requestDeletionFn = deps.requestAccountDeletion || defaultRequestAccountDeletion;
        const result = await requestDeletionFn(env, decoded.uid, {
            email: decoded.email || null,
            displayName: decoded.name || null,
            ipHash: shortIpHash,
            appOrigin: req.headers?.origin || null,
            deps
        });
        logSecurityEvent('ACCOUNT_DELETION_SCHEDULED', {
            uid: decoded.uid,
            scheduledDeleteAt: result.scheduledDeleteAt
        });
        return res.status(200).json(result);
    } catch (err) {
        const status = Number(err?.status) || 500;
        console.error('[api/account/request-deletion] Error:', err);
        if (isResendEmailErrorCode(err?.code)) {
            if (err.retryAfterSeconds) {
                res.setHeader('Retry-After', String(err.retryAfterSeconds));
            }
            return res.status(status).json(buildEmailErrorResponsePayload(err));
        }
        return res.status(status).json({
            ok: false,
            error: status < 500 ? err.message : 'Failed to schedule account deletion.'
        });
    }
}

export default async function handler(req, res) {
    return handleRequestAccountDeletion(req, res);
}
