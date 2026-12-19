// api/compliance/resend-guardian.js
// POST /api/compliance/resend-guardian — Resends parent/guardian approval email with 60s cooldown.

import {
    applyCors,
    checkRateLimit as defaultCheckRateLimit,
    getClientIp,
    logSecurityEvent,
    validateCsrf
} from '../_security.js';
import {
    deleteFirestoreDoc as defaultDeleteFirestoreDoc,
    getAuthUser as defaultGetAuthUser,
    getFirestoreDoc as defaultGetFirestoreDoc,
    isFirebaseServerConfigured as defaultIsFirebaseServerConfigured,
    patchFirestoreDoc as defaultPatchFirestoreDoc,
    queryFirestoreCollection as defaultQueryFirestoreCollection,
    setFirestoreDoc as defaultSetFirestoreDoc,
    verifyIdToken as defaultVerifyIdToken
} from '../_firebaseServer.js';
import { buildEmailErrorResponsePayload, isResendEmailErrorCode } from '../_resend.js';
import {
    GUARDIAN_APPROVALS_COLLECTION,
    GUARDIAN_APPROVAL_TTL_MS,
    RESEND_COOLDOWN_MS,
    ageVerificationDocPath,
    buildGuardianApprovalEmail,
    generateComplianceToken,
    hashTokenSha256,
    invalidatePendingGuardianTokens,
    isAnonymousDecodedToken,
    isValidEmail,
    maskEmail,
    parseJsonBody,
    resolveAppOrigin,
    resolveMinorDisplayName,
    sanitizePlainText,
    sendResendEmail as defaultSendResendEmail
} from '../_compliance.js';

export async function handleResendGuardian(req, res, deps = {}) {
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
        logSecurityEvent('CSRF_REJECTED', { ip: getClientIp(req), route: 'compliance/resend-guardian' });
        return res.status(403).json({ error: 'Forbidden: Missing or invalid CSRF authentication.' });
    }

    const env = deps.env || req.env || null;
    const clientIp = getClientIp(req);
    const checkRateLimitFn = deps.checkRateLimit || defaultCheckRateLimit;
    const ipRate = checkRateLimitFn(`compliance_resend_ip_${clientIp}`, 10, 15 * 60 * 1000);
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
    const deleteFirestoreDocFn = deps.deleteFirestoreDoc || defaultDeleteFirestoreDoc;
    const queryFirestoreCollectionFn = deps.queryFirestoreCollection || defaultQueryFirestoreCollection;
    const getAuthUserFn = deps.getAuthUser || defaultGetAuthUser;
    const sendEmailFn = deps.sendResendEmail || defaultSendResendEmail;

    const docPath = ageVerificationDocPath(uid);
    const existing = await getFirestoreDocFn(docPath, env).catch(() => null);
    if (!existing || existing.status !== 'pending_guardian') {
        return res.status(409).json({
            ok: false,
            code: 'NOT_PENDING_GUARDIAN',
            error: 'This account is not awaiting guardian approval.'
        });
    }

    const now = Date.now();
    const lastSentAt = Number(existing.lastSentAt || 0);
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
    let previousApproval = null;
    if (existing.activeTokenHash) {
        previousApproval = await getFirestoreDocFn(
            `${GUARDIAN_APPROVALS_COLLECTION}/${existing.activeTokenHash}`,
            env
        ).catch(() => null);
    }
    if (!previousApproval) {
        const priorDocs = await queryFirestoreCollectionFn(
            GUARDIAN_APPROVALS_COLLECTION,
            { where: [{ field: 'uid', op: 'EQUAL', value: uid }], limit: 10 },
            env
        ).catch(() => []);
        previousApproval = (priorDocs || []).sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))[0] || null;
    }

    const rawGuardianEmail = body.guardianEmail !== undefined && String(body.guardianEmail).trim() !== ''
        ? body.guardianEmail
        : previousApproval?.guardianEmail;
    const rawGuardianName = body.guardianName !== undefined && String(body.guardianName).trim() !== ''
        ? body.guardianName
        : previousApproval?.guardianName;

    const guardianEmail = String(rawGuardianEmail || '').trim().toLowerCase();
    const guardianName = sanitizePlainText(rawGuardianName, 120);

    if (!guardianName || guardianName.length < 2) {
        return res.status(400).json({
            ok: false,
            code: 'GUARDIAN_NAME_REQUIRED',
            error: 'A valid parent or guardian name is required.'
        });
    }
    if (!isValidEmail(guardianEmail)) {
        return res.status(400).json({
            ok: false,
            code: 'GUARDIAN_EMAIL_INVALID',
            error: 'A valid parent or guardian email address is required.'
        });
    }

    let userEmail = String(decoded?.email || '').trim().toLowerCase();
    if (!userEmail) {
        const authUser = await getAuthUserFn(uid, env).catch(() => null);
        userEmail = String(authUser?.email || '').trim().toLowerCase();
    }
    if (userEmail && guardianEmail === userEmail) {
        return res.status(400).json({
            ok: false,
            code: 'GUARDIAN_EMAIL_SELF_MATCH',
            error: 'Guardian email cannot be the same as your own account email.'
        });
    }

    try {
        // Invalidate previous unused tokens before minting a new one
        await invalidatePendingGuardianTokens(
            uid,
            env,
            { queryFirestoreCollection: queryFirestoreCollectionFn, patchFirestoreDoc: patchFirestoreDocFn },
            now
        );

        const rawToken = generateComplianceToken();
        const newTokenHash = await hashTokenSha256(rawToken);
        const expiresAt = now + GUARDIAN_APPROVAL_TTL_MS;
        const guardianEmailMasked = maskEmail(guardianEmail);

        await setFirestoreDocFn(
            `${GUARDIAN_APPROVALS_COLLECTION}/${newTokenHash}`,
            {
                uid,
                guardianEmail,
                guardianName,
                birthYear: existing.birthYear,
                createdAt: now,
                expiresAt,
                used: false
            },
            env
        );

        await patchFirestoreDocFn(
            docPath,
            {
                guardianEmailMasked,
                lastSentAt: now,
                activeTokenHash: newTokenHash
            },
            env
        );

        const appOrigin = resolveAppOrigin(env);
        const approvalUrl = `${appOrigin}/?guardianApprovalToken=${encodeURIComponent(rawToken)}`;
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
            await Promise.all([
                deleteFirestoreDocFn(`${GUARDIAN_APPROVALS_COLLECTION}/${newTokenHash}`, env).catch(() => null),
                patchFirestoreDocFn(docPath, { lastSentAt, activeTokenHash: null }, env).catch(() => null)
            ]);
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
        console.error('[api/compliance/resend-guardian] Error:', err?.message || 'unknown');
        return res.status(status).json({
            ok: false,
            error: status < 500 ? err.message : 'Failed to resend guardian approval email.'
        });
    }
}

export default async function handler(req, res) {
    return handleResendGuardian(req, res);
}
