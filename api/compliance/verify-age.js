// api/compliance/verify-age.js
// POST /api/compliance/verify-age — Option A COPPA & Minor Protection age verification.
// Data Minimization: birthMonth is used strictly in-memory for UTC age calculation and never stored or logged.

import {
    applyCors,
    checkDistributedRateLimit as defaultCheckDistributedRateLimit,
    verifyBotProtection as defaultVerifyBotProtection,
    getClientIp,
    logSecurityEvent,
    validateCsrf
} from '../_security.js';
import {
    deleteFirestoreDoc as defaultDeleteFirestoreDoc,
    getAuthUser as defaultGetAuthUser,
    getFirestoreDoc as defaultGetFirestoreDoc,
    isFirebaseServerConfigured as defaultIsFirebaseServerConfigured,
    setCustomUserClaims as defaultSetCustomUserClaims,
    setFirestoreDoc as defaultSetFirestoreDoc,
    verifyIdToken as defaultVerifyIdToken
} from '../_firebaseServer.js';
import { buildEmailErrorResponsePayload, isResendEmailErrorCode } from '../_resend.js';
import {
    CONSENT_VERSION,
    GUARDIAN_CONSENT_TTL_MS,
    GUEST_COMPLIANCE_TTL_MS,
    ageDocPath,
    buildGuardianApprovalEmail,
    evaluateBirthDateUtc,
    generateComplianceToken,
    hashTokenSha256,
    isAnonymousDecodedToken,
    isValidEmail,
    maskEmail,
    mergeCustomUserClaims,
    parseJsonBody,
    pendingGuardianConsentDocPath,
    resolveAppOrigin,
    resolveMinorDisplayName,
    sanitizePlainText,
    sendResendEmail as defaultSendResendEmail
} from '../_compliance.js';

export async function handleVerifyAge(req, res, deps = {}) {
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
        logSecurityEvent('CSRF_REJECTED', { ip: getClientIp(req), route: 'compliance/verify-age' });
        return res.status(403).json({ error: 'Forbidden: Missing or invalid CSRF authentication.' });
    }

    const env = deps.env || req.env || null;
    const clientIp = getClientIp(req);
    const checkRateLimitFn = deps.checkRateLimit || ((k, m, w) => defaultCheckDistributedRateLimit(k, m, w, { env }));
    const ipRate = await checkRateLimitFn(`compliance_verify_ip_${clientIp}`, 15, 15 * 60 * 1000);
    if (!ipRate.allowed) {
        res.setHeader('Retry-After', String(ipRate.retryAfterSeconds));
        return res.status(429).json({
            ok: false,
            error: 'Too many requests. Please try again later.',
            retryAfterSeconds: ipRate.retryAfterSeconds
        });
    }

    const botCheck = await (deps.verifyBotProtection || defaultVerifyBotProtection)(req, req.body, { env });
    if (!botCheck.allowed) {
        return res.status(botCheck.status || 403).json({
            ok: false,
            code: botCheck.code,
            error: botCheck.error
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
    if (!uid) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    const uidRate = await checkRateLimitFn(`compliance_verify_uid_${uid}`, 10, 15 * 60 * 1000);
    if (!uidRate.allowed) {
        res.setHeader('Retry-After', String(uidRate.retryAfterSeconds));
        return res.status(429).json({
            ok: false,
            error: 'Too many verification attempts. Please try again later.',
            retryAfterSeconds: uidRate.retryAfterSeconds
        });
    }

    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    const setFirestoreDocFn = deps.setFirestoreDoc || defaultSetFirestoreDoc;
    const deleteFirestoreDocFn = deps.deleteFirestoreDoc || defaultDeleteFirestoreDoc;
    const getAuthUserFn = deps.getAuthUser || defaultGetAuthUser;
    const setCustomUserClaimsFn = deps.setCustomUserClaims || defaultSetCustomUserClaims;
    const sendEmailFn = deps.sendResendEmail || defaultSendResendEmail;

    const claimDeps = { getAuthUser: getAuthUserFn, setCustomUserClaims: setCustomUserClaimsFn };
    const compliancePath = ageDocPath(uid);
    const pendingPath = pendingGuardianConsentDocPath(uid);

    // Reject 409 if already permanently verified (or declined); allow re-submission ONLY if pending_guardian
    const existing = await getFirestoreDocFn(compliancePath, env).catch(() => null);
    if (existing?.status === 'verified' || (existing?.status && existing.status !== 'pending_guardian')) {
        return res.status(409).json({
            ok: false,
            code: 'COMPLIANCE_LOCKED',
            error: 'Age verification is already locked for this account.'
        });
    }

    const isPendingResubmit = existing?.status === 'pending_guardian';
    const body = parseJsonBody(req.body);
    const now = Number.isFinite(Number(deps.now)) ? Number(deps.now) : Date.now();

    // Compute exact UTC age in memory and immediately discard birthMonth
    const birthCheck = evaluateBirthDateUtc(body.birthMonth, body.birthYear, now);
    if (!birthCheck.valid) {
        return res.status(400).json({
            ok: false,
            code: 'INVALID_BIRTH_DATE',
            error: birthCheck.error
        });
    }

    const { age, birthYear } = birthCheck;

    // Under-13: reject immediately with ZERO Firestore writes, ZERO claims, ZERO logs
    if (age < 13) {
        return res.status(403).json({
            ok: false,
            code: 'UNDER_13_BLOCKED',
            error: 'You are not eligible to use Nodal AI.'
        });
    }

    // Prevent pending_guardian accounts from self-upgrading to adult or guest on resubmission
    if (isPendingResubmit && age >= 18) {
        return res.status(409).json({
            ok: false,
            code: 'COMPLIANCE_LOCKED',
            error: 'Pending guardian accounts can only update the guardian email address.'
        });
    }

    const isGuest = isAnonymousDecodedToken(decoded);

    try {
        // Adult (18+), full account OR anonymous guest
        if (age >= 18) {
            const expiresAtMs = now + GUEST_COMPLIANCE_TTL_MS;
            const record = {
                status: 'verified',
                ageBracket: 'adult',
                birthYear,
                isGuest,
                consentVersion: CONSENT_VERSION,
                verifiedAt: now,
                updatedAt: now,
                ...(isGuest ? { expiresAt: new Date(expiresAtMs) } : {})
            };
            await setFirestoreDocFn(compliancePath, record, env);
            await mergeCustomUserClaims(
                uid,
                { ageVerified: true, ageBracket: 'adult', consentVersion: CONSENT_VERSION },
                env,
                claimDeps
            );
            return res.status(200).json({
                ok: true,
                status: 'verified',
                ageBracket: 'adult',
                isGuest,
                consentVersion: CONSENT_VERSION,
                verifiedAt: now,
                updatedAt: now,
                ...(isGuest ? { expiresAt: expiresAtMs } : {})
            });
        }

        // Minor 13–17, Anonymous Guest (0 Resend emails sent)
        if (isGuest) {
            if (body.guardianAttestation !== true) {
                return res.status(400).json({
                    ok: false,
                    code: 'GUARDIAN_ATTESTATION_REQUIRED',
                    error: 'Parent or guardian attestation is required for guest minor access.'
                });
            }
            const guardianName = sanitizePlainText(body.guardianName, 120) || null;
            const expiresAtMs = now + GUEST_COMPLIANCE_TTL_MS;
            const record = {
                status: 'verified',
                ageBracket: 'minor_guest_consented',
                birthYear,
                isGuest: true,
                guardianName,
                guardianAttestedAt: now,
                consentVersion: CONSENT_VERSION,
                verifiedAt: now,
                expiresAt: new Date(expiresAtMs)
            };
            await setFirestoreDocFn(compliancePath, record, env);
            await mergeCustomUserClaims(
                uid,
                { ageVerified: true, ageBracket: 'minor_guest_consented', consentVersion: CONSENT_VERSION },
                env,
                claimDeps
            );
            return res.status(200).json({
                ok: true,
                status: 'verified',
                ageBracket: 'minor_guest_consented',
                isGuest: true,
                consentVersion: CONSENT_VERSION,
                verifiedAt: now,
                expiresAt: expiresAtMs
            });
        }

        // Minor 13–17, Full (non-anonymous) Account
        const guardianEmail = String(body.guardianEmail || '').trim().toLowerCase();
        const guardianName = sanitizePlainText(body.guardianName, 120) || null;

        if (!isValidEmail(guardianEmail)) {
            return res.status(400).json({
                ok: false,
                code: 'GUARDIAN_EMAIL_INVALID',
                error: 'A valid parent or guardian email address is required.'
            });
        }

        const authUser = await getAuthUserFn(uid, env).catch(() => null);
        const userEmail = String(authUser?.email || decoded?.email || '').trim().toLowerCase();
        if (userEmail && guardianEmail === userEmail) {
            return res.status(400).json({
                ok: false,
                code: 'GUARDIAN_EMAIL_SELF_MATCH',
                error: 'Guardian email cannot be the same as your own account email.'
            });
        }

        const previousPending = isPendingResubmit
            ? await getFirestoreDocFn(pendingPath, env).catch(() => null)
            : null;

        const approvalToken = generateComplianceToken();
        const tokenHash = await hashTokenSha256(approvalToken);
        const expiresAt = now + GUARDIAN_CONSENT_TTL_MS;
        const lockedBirthYear = isPendingResubmit && existing?.birthYear !== undefined
            ? existing.birthYear
            : birthYear;
        const requestedAt = isPendingResubmit && existing?.requestedAt ? existing.requestedAt : now;

        const pendingRecord = {
            tokenHash,
            expiresAt,
            status: 'pending',
            guardianEmail,
            ...(guardianName ? { guardianName } : {}),
            minorUid: uid,
            minorEmail: userEmail || null,
            birthYear: lockedBirthYear,
            lastSentAt: now
        };

        const ageRecord = {
            status: 'pending_guardian',
            ageBracket: 'minor_pending',
            birthYear: lockedBirthYear,
            isGuest: false,
            guardianEmail,
            requestedAt,
            consentVersion: CONSENT_VERSION
        };

        await setFirestoreDocFn(pendingPath, pendingRecord, env);
        await setFirestoreDocFn(compliancePath, ageRecord, env);

        await mergeCustomUserClaims(
            uid,
            { ageVerified: false, ageBracket: 'minor_pending', consentVersion: CONSENT_VERSION },
            env,
            claimDeps
        );

        const appOrigin = resolveAppOrigin(env);
        const approvalUrl = `${appOrigin}/#guardian-consent?token=${encodeURIComponent(approvalToken)}`;
        const minorDisplayName = decoded?.name
            ? sanitizePlainText(decoded.name, 80)
            : await resolveMinorDisplayName(uid, env, { getFirestoreDoc: getFirestoreDocFn, getAuthUser: getAuthUserFn });

        const emailPayload = buildGuardianApprovalEmail({
            guardianName,
            minorDisplayName,
            approvalUrl,
            expiresAt
        });

        try {
            await sendEmailFn(
                {
                    to: guardianEmail,
                    ...emailPayload,
                    idempotencyKey: `guardian-consent-${tokenHash.slice(0, 24)}`
                },
                env
            );
        } catch (emailErr) {
            if (previousPending) {
                const { _id, ...restorePending } = previousPending;
                await Promise.all([
                    setFirestoreDocFn(pendingPath, restorePending, env).catch(() => null),
                    setFirestoreDocFn(compliancePath, existing, env).catch(() => null)
                ]);
            } else {
                await deleteFirestoreDocFn(pendingPath, env).catch(() => null);
            }
            throw emailErr;
        }

        return res.status(200).json({
            ok: true,
            status: 'pending_guardian',
            ageBracket: 'minor_pending',
            guardianEmailMasked: maskEmail(guardianEmail),
            requestedAt,
            expiresAt
        });
    } catch (err) {
        const status = Number(err?.status) || 500;
        if (isResendEmailErrorCode(err?.code)) {
            if (err.retryAfterSeconds) {
                res.setHeader('Retry-After', String(err.retryAfterSeconds));
            }
            return res.status(status).json(buildEmailErrorResponsePayload(err));
        }
        console.error('[api/compliance/verify-age] Error:', err?.message || 'unknown');
        return res.status(status).json({
            ok: false,
            error: status < 500 ? err.message : 'Failed to process age verification.'
        });
    }
}

export default async function handler(req, res) {
    return handleVerifyAge(req, res);
}
