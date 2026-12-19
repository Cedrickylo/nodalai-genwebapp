// api/compliance/guardian-approve.js
// GET /api/compliance/guardian-approve?token=...&verifyOnly=1 — Public read-only token preview (scanner-safe).
// POST /api/compliance/guardian-approve — Public CSRF-protected atomic approval endpoint.

import {
    applyCors,
    checkRateLimit as defaultCheckRateLimit,
    getClientIp,
    logSecurityEvent,
    validateCsrf
} from '../_security.js';
import {
    commitFirestoreWrites as defaultCommitFirestoreWrites,
    getAuthUser as defaultGetAuthUser,
    getFirestoreDoc as defaultGetFirestoreDoc,
    getFirestoreDocWithMeta as defaultGetFirestoreDocWithMeta,
    isFirebaseServerConfigured as defaultIsFirebaseServerConfigured,
    patchFirestoreDoc as defaultPatchFirestoreDoc,
    setCustomUserClaims as defaultSetCustomUserClaims,
    toFirestoreValue
} from '../_firebaseServer.js';
import {
    CONSENT_VERSION,
    GUARDIAN_APPROVALS_COLLECTION,
    VALID_TOKEN_REGEX,
    ageVerificationDocPath,
    hashTokenSha256,
    maskEmail,
    mergeCustomUserClaims,
    parseJsonBody,
    resolveMinorDisplayName
} from '../_compliance.js';

export async function handleGuardianApprove(req, res, deps = {}) {
    if (!applyCors(req, res)) {
        return res.status(403).json({ error: 'Forbidden: Origin not permitted.' });
    }
    if (req.method === 'OPTIONS') {
        return res.status(204).end();
    }

    const env = deps.env || req.env || null;
    const clientIp = getClientIp(req);
    const checkRateLimitFn = deps.checkRateLimit || defaultCheckRateLimit;
    const rate = checkRateLimitFn(`guardian_approve_${clientIp}`, 20, 15 * 60 * 1000);
    if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        return res.status(429).json({
            ok: false,
            error: 'Too many requests. Please wait before trying again.',
            retryAfterSeconds: rate.retryAfterSeconds
        });
    }

    const isConfiguredFn = deps.isFirebaseServerConfigured || defaultIsFirebaseServerConfigured;
    if (!isConfiguredFn(env)) {
        return res.status(503).json({ error: 'Compliance service is not configured on this environment.' });
    }

    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    const getFirestoreDocWithMetaFn = deps.getFirestoreDocWithMeta || defaultGetFirestoreDocWithMeta;
    const commitFirestoreWritesFn = deps.commitFirestoreWrites || defaultCommitFirestoreWrites;
    const patchFirestoreDocFn = deps.patchFirestoreDoc || defaultPatchFirestoreDoc;
    const getAuthUserFn = deps.getAuthUser || defaultGetAuthUser;
    const setCustomUserClaimsFn = deps.setCustomUserClaims || defaultSetCustomUserClaims;

    // GET: strictly read-only verifyOnly pre-check (never mutates state)
    if (req.method === 'GET') {
        if (String(req.query?.verifyOnly || '') !== '1') {
            return res.status(400).json({
                ok: false,
                code: 'VERIFY_ONLY_REQUIRED',
                error: 'GET requests are read-only and require verifyOnly=1. Submit approvals via POST.'
            });
        }
        const rawToken = String(req.query?.token || '').trim();
        if (!VALID_TOKEN_REGEX.test(rawToken)) {
            return res.status(400).json({
                ok: false,
                code: 'TOKEN_INVALID',
                error: 'Invalid or malformed approval token.'
            });
        }

        try {
            const tokenHash = await hashTokenSha256(rawToken);
            const doc = await getFirestoreDocFn(`${GUARDIAN_APPROVALS_COLLECTION}/${tokenHash}`, env);
            if (!doc) {
                return res.status(410).json({
                    ok: false,
                    code: 'TOKEN_INVALID',
                    error: 'This approval link is invalid or no longer available.'
                });
            }
            if (doc.used === true) {
                return res.status(410).json({
                    ok: false,
                    code: 'TOKEN_ALREADY_USED',
                    error: 'This approval link has already been used.'
                });
            }
            const now = Date.now();
            const expiresAt = Number(doc.expiresAt || 0);
            if (!expiresAt || now >= expiresAt) {
                return res.status(410).json({
                    ok: false,
                    code: 'TOKEN_EXPIRED',
                    error: 'This approval link has expired.'
                });
            }

            const minorDisplayName = await resolveMinorDisplayName(doc.uid, env, {
                getFirestoreDoc: getFirestoreDocFn,
                getAuthUser: getAuthUserFn
            });

            return res.status(200).json({
                ok: true,
                minorDisplayName,
                maskedEmail: maskEmail(doc.guardianEmail),
                expiresAt
            });
        } catch (err) {
            console.error('[api/compliance/guardian-approve] GET error:', err?.message || 'unknown');
            return res.status(500).json({ ok: false, error: 'Failed to verify approval token.' });
        }
    }

    // POST: CSRF-protected atomic single-use approval
    if (req.method !== 'POST') {
        res.setHeader('Allow', 'GET, POST');
        return res.status(405).json({ error: 'Method Not Allowed.' });
    }
    if (!validateCsrf(req)) {
        logSecurityEvent('CSRF_REJECTED', { ip: clientIp, route: 'compliance/guardian-approve' });
        return res.status(403).json({ error: 'Forbidden: Missing or invalid CSRF authentication.' });
    }

    const body = parseJsonBody(req.body);
    const rawToken = String(body.token || '').trim();
    if (!VALID_TOKEN_REGEX.test(rawToken)) {
        return res.status(400).json({
            ok: false,
            code: 'TOKEN_INVALID',
            error: 'Invalid or malformed approval token.'
        });
    }
    if (body.guardianConfirmed !== true) {
        return res.status(400).json({
            ok: false,
            code: 'GUARDIAN_CONFIRMATION_REQUIRED',
            error: 'Explicit guardian confirmation is required.'
        });
    }

    try {
        const tokenHash = await hashTokenSha256(rawToken);
        const approvalPath = `${GUARDIAN_APPROVALS_COLLECTION}/${tokenHash}`;
        const meta = await getFirestoreDocWithMetaFn(approvalPath, env);
        if (!meta || !meta.data) {
            return res.status(410).json({
                ok: false,
                code: 'TOKEN_INVALID',
                error: 'This approval link is invalid or no longer available.'
            });
        }

        const doc = meta.data;
        if (doc.used === true) {
            return res.status(410).json({
                ok: false,
                code: 'TOKEN_ALREADY_USED',
                error: 'This approval link has already been used.'
            });
        }

        const now = Date.now();
        const expiresAt = Number(doc.expiresAt || 0);
        if (!expiresAt || now >= expiresAt) {
            return res.status(410).json({
                ok: false,
                code: 'TOKEN_EXPIRED',
                error: 'This approval link has expired.'
            });
        }

        // Atomic mark-as-used using Firestore updateTime optimistic concurrency precondition
        try {
            await commitFirestoreWritesFn(
                [
                    {
                        update: {
                            name: approvalPath,
                            fields: {
                                used: toFirestoreValue(true),
                                usedAt: toFirestoreValue(now)
                            }
                        },
                        updateMask: { fieldPaths: ['used', 'usedAt'] },
                        ...(meta.updateTime ? { currentDocument: { updateTime: meta.updateTime } } : {})
                    }
                ],
                env
            );
        } catch (commitErr) {
            if (commitErr?.code === 'FAILED_PRECONDITION' || commitErr?.status === 409) {
                return res.status(410).json({
                    ok: false,
                    code: 'TOKEN_ALREADY_USED',
                    error: 'This approval link has already been used.'
                });
            }
            throw commitErr;
        }

        const uid = String(doc.uid || '').trim();
        await patchFirestoreDocFn(
            ageVerificationDocPath(uid),
            {
                status: 'verified',
                ageBracket: 'minor_consented',
                guardianApprovedAt: now,
                consentVersion: CONSENT_VERSION,
                activeTokenHash: null
            },
            env
        );

        await mergeCustomUserClaims(
            uid,
            { ageVerified: true, ageBracket: 'minor_consented', consentVersion: CONSENT_VERSION },
            env,
            { getAuthUser: getAuthUserFn, setCustomUserClaims: setCustomUserClaimsFn }
        );

        return res.status(200).json({
            ok: true,
            status: 'verified',
            ageBracket: 'minor_consented',
            guardianApprovedAt: now,
            consentVersion: CONSENT_VERSION
        });
    } catch (err) {
        console.error('[api/compliance/guardian-approve] POST error:', err?.message || 'unknown');
        return res.status(500).json({ ok: false, error: 'Failed to process guardian approval.' });
    }
}

export default async function handler(req, res) {
    return handleGuardianApprove(req, res);
}
