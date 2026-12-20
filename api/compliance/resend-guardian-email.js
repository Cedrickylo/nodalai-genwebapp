// api/compliance/resend-guardian-email.js
// POST /api/compliance/resend-guardian-email — Resends parent/guardian approval email with 60s cooldown.
// Overwrites pendingGuardianConsents/{uid}.tokenHash with a fresh 32-byte CSPRNG token hash so prior links die.

import {
    applyCors,
    checkDistributedRateLimit as defaultCheckDistributedRateLimit,
    getClientIp,
    logSecurityEvent,
    validateCsrf
} from '../_security.js';
import {
    getAuthUser as defaultGetAuthUser,
    getFirestoreDoc as defaultGetFirestoreDoc,
    isFirebaseServerConfigured as defaultIsFirebaseServerConfigured,
    patchFirestoreDoc as defaultPatchFirestoreDoc,
    setFirestoreDoc as defaultSetFirestoreDoc,
    verifyIdToken as defaultVerifyIdToken
} from '../_firebaseServer.js';
import { buildEmailErrorResponsePayload, isResendEmailErrorCode } from '../_resend.js';
import {
    GUARDIAN_CONSENT_TTL_MS,
    RESEND_COOLDOWN_MS,
    ageDocPath,
    buildGuardianApprovalEmail,
    generateComplianceToken,
    hashTokenSha256,
    isAnonymousDecodedToken,
    isValidEmail,
    maskEmail,
    parseJsonBody,
    pendingGuardianConsentDocPath,
    resolveAppOrigin,
    resolveMinorDisplayName,
    sanitizePlainText,
    sendResendEmail as defaultSendResendEmail
} from '../_compliance.js';

export async function handleResendGuardianEmail(req, res, deps = {}) {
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
        logSecurityEvent('CSRF_REJECTED', { ip: getClientIp(req), route: 'compliance/resend-guardian-email' });
        return res.status(403).json({ error: 'Forbidden: Missing or invalid CSRF authentication.' });
    }

    const env = deps.env || req.env || null;
    const clientIp = getClientIp(req);
    const checkRateLimitFn = deps.checkRateLimit || ((k, m, w) => defaultCheckDistributedRateLimit(k, m, w, { env }));
    const ipRate = await checkRateLimitFn(`compliance_resend_ip_${clientIp}`, 10, 15 * 60 * 1000);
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
            error: 'Only permanent accounts pending guardian approval can resend approval emails.'
        });
    }

    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    const setFirestoreDocFn = deps.setFirestoreDoc || defaultSetFirestoreDoc;
    const patchFirestoreDocFn = deps.patchFirestoreDoc || defaultPatchFirestoreDoc;
    const getAuthUserFn = deps.getAuthUser || defaultGetAuthUser;
    const sendEmailFn = deps.sendResendEmail || defaultSendResendEmail;

    const compliancePath = ageDocPath(uid);
    const pendingPath = pendingGuardianConsentDocPath(uid);

    const [existingAge, existingPending] = await Promise.all([
        getFirestoreDocFn(compliancePath, env).catch(() => null),
        getFirestoreDocFn(pendingPath, env).catch(() => null)
    ]);

    if (!existingAge || existingAge.status !== 'pending_guardian') {
        return res.status(409).json({
            ok: false,
            code: 'NOT_PENDING_GUARDIAN',
            error: 'This account is not awaiting guardian approval.'
        });
    }

    const now = Number.isFinite(Number(deps.now)) ? Number(deps.now) : Date.now();
    const lastSentAt = Number(existingPending?.lastSentAt || 0);
    if (lastSentAt > 0 && (now - lastSentAt) < RESEND_COOLDOWN_MS) {
        const retryAfterSeconds = Math.max(1, Math.ceil((RESEND_COOLDOWN_MS - (now - lastSentAt)) / 1000));
        res.setHeader('Retry-After', String(retryAfterSeconds));
        return res.status(429).json({
            ok: false,
            code: 'RESEND_COOLDOWN',
            error: `Please wait ${retryAfterSeconds}s before resending the approval email.`,
            retryAfterSeconds
        });
    }

    const body = parseJsonBody(req.body);
    const rawGuardianEmail = body.guardianEmail !== undefined && String(body.guardianEmail).trim() !== ''
        ? body.guardianEmail
        : (existingPending?.guardianEmail || existingAge.guardianEmail);
    const guardianEmail = String(rawGuardianEmail || '').trim().toLowerCase();
    const guardianName = sanitizePlainText(
        body.guardianName !== undefined && String(body.guardianName).trim() !== ''
            ? body.guardianName
            : existingPending?.guardianName,
        120
    ) || null;

    if (!isValidEmail(guardianEmail)) {
        return res.status(400).json({
            ok: false,
            code: 'GUARDIAN_EMAIL_INVALID',
            error: 'A valid parent or guardian email address is required.'
        });
    }

    const authUser = await getAuthUserFn(uid, env).catch(() => null);
    const userEmail = String(authUser?.email || decoded?.email || existingPending?.minorEmail || '').trim().toLowerCase();
    if (userEmail && guardianEmail === userEmail) {
        return res.status(400).json({
            ok: false,
            code: 'GUARDIAN_EMAIL_SELF_MATCH',
            error: 'Guardian email cannot be the same as your own account email.'
        });
    }

    try {
        const approvalToken = generateComplianceToken();
        const newTokenHash = await hashTokenSha256(approvalToken);
        const expiresAt = now + GUARDIAN_CONSENT_TTL_MS;
        const guardianEmailMasked = maskEmail(guardianEmail);

        const nextPendingRecord = {
            tokenHash: newTokenHash,
            expiresAt,
            status: 'pending',
            guardianEmail,
            ...(guardianName ? { guardianName } : {}),
            minorUid: uid,
            minorEmail: userEmail || null,
            birthYear: existingAge.birthYear ?? existingPending?.birthYear ?? null,
            lastSentAt: now
        };

        await setFirestoreDocFn(pendingPath, nextPendingRecord, env);

        if (guardianEmail !== String(existingAge.guardianEmail || '').trim().toLowerCase()) {
            await patchFirestoreDocFn(compliancePath, { guardianEmail }, env);
        }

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
                    idempotencyKey: `guardian-resend-${newTokenHash.slice(0, 24)}`
                },
                env
            );
        } catch (emailErr) {
            if (existingPending) {
                const { _id, ...restorePending } = existingPending;
                await setFirestoreDocFn(pendingPath, restorePending, env).catch(() => null);
            }
            if (guardianEmail !== String(existingAge.guardianEmail || '').trim().toLowerCase()) {
                await patchFirestoreDocFn(compliancePath, { guardianEmail: existingAge.guardianEmail || null }, env).catch(() => null);
            }
            throw emailErr;
        }

        return res.status(200).json({
            ok: true,
            status: 'pending_guardian',
            ageBracket: 'minor_pending',
            guardianEmailMasked,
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
        console.error('[api/compliance/resend-guardian-email] Error:', err?.message || 'unknown');
        return res.status(status).json({
            ok: false,
            error: status < 500 ? err.message : 'Failed to resend guardian approval email.'
        });
    }
}

export default async function handler(req, res) {
    return handleResendGuardianEmail(req, res);
}
