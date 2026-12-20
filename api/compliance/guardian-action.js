// api/compliance/guardian-action.js
// POST /api/compliance/guardian-action — Token-only (no user Bearer required) parent/guardian decision endpoint.
// Security invariants:
//   - NEVER mutates state on GET (POST-only).
//   - SHA-256 token hash lookup + constant-time hash comparison.
//   - verifyOnly: true performs a strictly read-only pre-check.
//   - Burns pendingGuardianConsents/{uid} on approve or decline.

import {
    applyCors,
    checkDistributedRateLimit as defaultCheckDistributedRateLimit,
    verifyBotProtection as defaultVerifyBotProtection,
    getClientIp,
    logSecurityEvent,
    validateCsrf
} from '../_security.js';
import {
    commitFirestoreWrites as defaultCommitFirestoreWrites,
    deleteFirestoreDoc as defaultDeleteFirestoreDoc,
    getAuthUser as defaultGetAuthUser,
    getFirestoreDoc as defaultGetFirestoreDoc,
    getFirestoreDocWithMeta as defaultGetFirestoreDocWithMeta,
    isFirebaseServerConfigured as defaultIsFirebaseServerConfigured,
    patchFirestoreDoc as defaultPatchFirestoreDoc,
    queryFirestoreCollection as defaultQueryFirestoreCollection,
    setCustomUserClaims as defaultSetCustomUserClaims
} from '../_firebaseServer.js';
import {
    CONSENT_VERSION,
    PENDING_GUARDIAN_CONSENTS_COLLECTION,
    VALID_TOKEN_REGEX,
    ageDocPath,
    constantTimeEqual,
    hashTokenSha256,
    maskEmail,
    mergeCustomUserClaims,
    parseJsonBody,
    pendingGuardianConsentDocPath,
    resolveMinorDisplayName
} from '../_compliance.js';

function invalidOrExpiredResponse(res) {
    return res.status(410).json({
        ok: false,
        code: 'LINK_INVALID_OR_EXPIRED',
        error: 'This approval link is invalid, expired, or has already been used.'
    });
}

export async function handleGuardianAction(req, res, deps = {}) {
    if (!applyCors(req, res)) {
        return res.status(403).json({ error: 'Forbidden: Origin not permitted.' });
    }
    if (req.method === 'OPTIONS') {
        return res.status(204).end();
    }
    if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return res.status(405).json({ error: 'Method Not Allowed. Guardian actions must be submitted via POST.' });
    }
    if (!validateCsrf(req)) {
        logSecurityEvent('CSRF_REJECTED', { ip: getClientIp(req), route: 'compliance/guardian-action' });
        return res.status(403).json({ error: 'Forbidden: Missing or invalid CSRF authentication.' });
    }

    const env = deps.env || req.env || null;
    const clientIp = getClientIp(req);
    const checkRateLimitFn = deps.checkRateLimit || ((k, m, w) => defaultCheckDistributedRateLimit(k, m, w, { env }));
    const rate = await checkRateLimitFn(`guardian_action_${clientIp}`, 20, 15 * 60 * 1000);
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

    const body = parseJsonBody(req.body);
    const botCheck = await (deps.verifyBotProtection || defaultVerifyBotProtection)(req, body, { env });
    if (!botCheck.allowed) {
        return res.status(botCheck.status || 403).json({
            ok: false,
            code: botCheck.code,
            error: botCheck.error
        });
    }
    const rawToken = String(body.token || '').trim();
    const verifyOnly = body.verifyOnly === true;
    const action = String(body.action || '').trim().toLowerCase();

    if (!VALID_TOKEN_REGEX.test(rawToken)) {
        return invalidOrExpiredResponse(res);
    }
    if (!verifyOnly && action !== 'approve' && action !== 'decline') {
        return res.status(400).json({
            ok: false,
            code: 'INVALID_ACTION',
            error: 'Invalid action. Expected "approve" or "decline".'
        });
    }

    const queryFirestoreCollectionFn = deps.queryFirestoreCollection || defaultQueryFirestoreCollection;
    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    const getFirestoreDocWithMetaFn = deps.getFirestoreDocWithMeta || defaultGetFirestoreDocWithMeta;
    const commitFirestoreWritesFn = deps.commitFirestoreWrites || defaultCommitFirestoreWrites;
    const patchFirestoreDocFn = deps.patchFirestoreDoc || defaultPatchFirestoreDoc;
    const deleteFirestoreDocFn = deps.deleteFirestoreDoc || defaultDeleteFirestoreDoc;
    const getAuthUserFn = deps.getAuthUser || defaultGetAuthUser;
    const setCustomUserClaimsFn = deps.setCustomUserClaims || defaultSetCustomUserClaims;

    try {
        const tokenHash = await hashTokenSha256(rawToken);
        const matches = await queryFirestoreCollectionFn(
            PENDING_GUARDIAN_CONSENTS_COLLECTION,
            {
                where: [{ field: 'tokenHash', op: 'EQUAL', value: tokenHash }],
                limit: 5
            },
            env
        );

        const matchedDoc = (matches || []).find((doc) => {
            const storedHash = typeof doc?.tokenHash === 'string' ? doc.tokenHash : '';
            return storedHash.length === tokenHash.length && constantTimeEqual(storedHash, tokenHash);
        });

        if (!matchedDoc) {
            return invalidOrExpiredResponse(res);
        }

        const now = Number.isFinite(Number(deps.now)) ? Number(deps.now) : Date.now();
        const expiresAt = Number(matchedDoc.expiresAt || 0);
        if (matchedDoc.status !== 'pending' || !expiresAt || now >= expiresAt) {
            return invalidOrExpiredResponse(res);
        }

        const minorUid = String(matchedDoc.minorUid || matchedDoc._id || '').trim();
        if (!minorUid) {
            return invalidOrExpiredResponse(res);
        }

        // Read-only pre-check: ZERO mutations
        if (verifyOnly) {
            const minorDisplayHint = matchedDoc.minorEmail
                ? maskEmail(matchedDoc.minorEmail)
                : await resolveMinorDisplayName(minorUid, env, {
                    getFirestoreDoc: getFirestoreDocFn,
                    getAuthUser: getAuthUserFn
                });
            return res.status(200).json({
                ok: true,
                valid: true,
                minorDisplayHint,
                guardianEmail: matchedDoc.guardianEmail ? maskEmail(matchedDoc.guardianEmail) : null,
                expiresAt
            });
        }

        const pendingPath = pendingGuardianConsentDocPath(minorUid);
        const compliancePath = ageDocPath(minorUid);

        // Burn pending token atomically (precondition on updateTime when available)
        const meta = await getFirestoreDocWithMetaFn(pendingPath, env).catch(() => null);
        if (meta && meta.updateTime) {
            const currentHash = typeof meta.data?.tokenHash === 'string' ? meta.data.tokenHash : '';
            if (
                meta.data?.status !== 'pending' ||
                currentHash.length !== tokenHash.length ||
                !constantTimeEqual(currentHash, tokenHash)
            ) {
                return invalidOrExpiredResponse(res);
            }
            try {
                await commitFirestoreWritesFn(
                    [
                        {
                            delete: pendingPath,
                            currentDocument: { updateTime: meta.updateTime }
                        }
                    ],
                    env
                );
            } catch (commitErr) {
                if (commitErr?.code === 'FAILED_PRECONDITION' || commitErr?.status === 409) {
                    return invalidOrExpiredResponse(res);
                }
                throw commitErr;
            }
        } else {
            await deleteFirestoreDocFn(pendingPath, env);
        }

        const claimDeps = { getAuthUser: getAuthUserFn, setCustomUserClaims: setCustomUserClaimsFn };

        if (action === 'approve') {
            await patchFirestoreDocFn(
                compliancePath,
                {
                    status: 'verified',
                    ageBracket: 'minor_parent_approved',
                    verifiedAt: now,
                    updatedAt: now,
                    consentVersion: CONSENT_VERSION
                },
                env
            );
            await mergeCustomUserClaims(
                minorUid,
                { ageVerified: true, ageBracket: 'minor_parent_approved', consentVersion: CONSENT_VERSION },
                env,
                claimDeps
            );
            return res.status(200).json({
                ok: true,
                action: 'approve',
                status: 'verified',
                ageBracket: 'minor_parent_approved',
                verifiedAt: now,
                consentVersion: CONSENT_VERSION
            });
        }

        // action === 'decline'
        await patchFirestoreDocFn(
            compliancePath,
            {
                status: 'guardian_declined',
                updatedAt: now
            },
            env
        );
        await mergeCustomUserClaims(
            minorUid,
            { ageVerified: false },
            env,
            claimDeps
        );
        return res.status(200).json({
            ok: true,
            action: 'decline',
            status: 'guardian_declined'
        });
    } catch (err) {
        console.error('[api/compliance/guardian-action] Error:', err?.message || 'unknown');
        return res.status(500).json({
            ok: false,
            error: 'Failed to process guardian action.'
        });
    }
}

export default async function handler(req, res) {
    return handleGuardianAction(req, res);
}
