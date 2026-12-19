// api/compliance/upgrade-guest.js
// POST /api/compliance/upgrade-guest — Handles compliance transition when a guest upgrades to a permanent account.
// Adult guests stay verified (30d TTL removed); minor_guest_consented guests are downgraded to minor_pending
// so guest attestation cannot bypass full guardian email consent on permanent accounts.

import {
    applyCors,
    checkRateLimit as defaultCheckRateLimit,
    getClientIp,
    logSecurityEvent,
    validateCsrf
} from '../_security.js';
import {
    getAuthUser as defaultGetAuthUser,
    getFirestoreDoc as defaultGetFirestoreDoc,
    isFirebaseServerConfigured as defaultIsFirebaseServerConfigured,
    setCustomUserClaims as defaultSetCustomUserClaims,
    setFirestoreDoc as defaultSetFirestoreDoc,
    verifyIdToken as defaultVerifyIdToken
} from '../_firebaseServer.js';
import {
    CONSENT_VERSION,
    ageDocPath,
    isAnonymousDecodedToken,
    mergeCustomUserClaims
} from '../_compliance.js';

export async function handleUpgradeGuestCompliance(req, res, deps = {}) {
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
        logSecurityEvent('CSRF_REJECTED', { ip: getClientIp(req), route: 'compliance/upgrade-guest' });
        return res.status(403).json({ error: 'Forbidden: Missing or invalid CSRF authentication.' });
    }

    const env = deps.env || req.env || null;
    const clientIp = getClientIp(req);
    const checkRateLimitFn = deps.checkRateLimit || defaultCheckRateLimit;
    const ipRate = checkRateLimitFn(`compliance_upgrade_ip_${clientIp}`, 15, 15 * 60 * 1000);
    if (!ipRate.allowed) {
        res.setHeader('Retry-After', String(ipRate.retryAfterSeconds));
        return res.status(429).json({
            ok: false,
            error: 'Too many requests. Please try again later.',
            retryAfterSeconds: ipRate.retryAfterSeconds
        });
    }

    const isConfiguredFn = deps.isFirebaseServerConfigured || defaultIsFirebaseServerConfigured;
    if (!isConfiguredFn(env)) {
        return res.status(503).json({ error: 'Compliance service is not configured on this environment.' });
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

    const uid = String(decoded?.uid || '').trim();
    if (!uid || isAnonymousDecodedToken(decoded)) {
        return res.status(403).json({
            ok: false,
            error: 'A permanent (non-anonymous) account is required to complete guest upgrade.'
        });
    }

    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    const setFirestoreDocFn = deps.setFirestoreDoc || defaultSetFirestoreDoc;
    const getAuthUserFn = deps.getAuthUser || defaultGetAuthUser;
    const setCustomUserClaimsFn = deps.setCustomUserClaims || defaultSetCustomUserClaims;
    const claimDeps = { getAuthUser: getAuthUserFn, setCustomUserClaims: setCustomUserClaimsFn };

    try {
        const docPath = ageDocPath(uid);
        const existing = await getFirestoreDocFn(docPath, env).catch(() => null);
        if (!existing) {
            return res.status(404).json({
                ok: false,
                code: 'COMPLIANCE_NOT_FOUND',
                error: 'No existing age verification record found. Please verify your age.'
            });
        }

        const now = Date.now();

        if (existing.ageBracket === 'adult' && existing.status === 'verified') {
            const consentVersion = Number(existing.consentVersion) || CONSENT_VERSION;
            // Rewrite document without the 30-day expiresAt TTL field
            const updatedRecord = {
                status: 'verified',
                ageBracket: 'adult',
                birthYear: existing.birthYear,
                isGuest: false,
                consentVersion,
                verifiedAt: existing.verifiedAt || now
            };
            await setFirestoreDocFn(docPath, updatedRecord, env);
            await mergeCustomUserClaims(
                uid,
                { ageVerified: true, ageBracket: 'adult', consentVersion },
                env,
                claimDeps
            );
            return res.status(200).json({
                ok: true,
                status: 'verified',
                ageBracket: 'adult',
                isGuest: false,
                consentVersion,
                requiresGuardianApproval: false
            });
        }

        if (existing.ageBracket === 'minor_guest_consented') {
            // Downgrade so guest attestation cannot bypass parent email consent on permanent accounts
            const downgradedRecord = {
                status: 'pending_guardian',
                ageBracket: 'minor_pending',
                birthYear: existing.birthYear,
                isGuest: false,
                upgradedFromGuestAt: now,
                requestedAt: now,
                lastSentAt: 0,
                guardianEmailMasked: null,
                activeTokenHash: null
            };
            await setFirestoreDocFn(docPath, downgradedRecord, env);
            await mergeCustomUserClaims(
                uid,
                { ageVerified: false, ageBracket: 'minor_pending' },
                env,
                claimDeps
            );
            return res.status(200).json({
                ok: true,
                status: 'pending_guardian',
                ageBracket: 'minor_pending',
                isGuest: false,
                requiresGuardianApproval: true
            });
        }

        return res.status(200).json({
            ok: true,
            status: existing.status || null,
            ageBracket: existing.ageBracket || null,
            requiresGuardianApproval: existing.status !== 'verified'
        });
    } catch (err) {
        console.error('[api/compliance/upgrade-guest] Error:', err?.message || 'unknown');
        return res.status(500).json({ ok: false, error: 'Failed to upgrade guest compliance record.' });
    }
}

export default async function handler(req, res) {
    return handleUpgradeGuestCompliance(req, res);
}
