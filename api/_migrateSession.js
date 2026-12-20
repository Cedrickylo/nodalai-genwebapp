import {
    applyCors,
    validateCsrf,
    checkDistributedRateLimit as defaultCheckDistributedRateLimit,
    getClientIp
} from './_security.js';
import {
    verifyIdToken as defaultVerifyIdToken,
    getAuthUser as defaultGetAuthUser,
    getFirestoreDocWithMeta as defaultGetFirestoreDocWithMeta,
    setFirestoreDoc as defaultSetFirestoreDoc,
    commitFirestoreWrites as defaultCommitFirestoreWrites,
    createCustomToken as defaultCreateCustomToken
} from './_firebaseServer.js';
import {
    checkUserOtpRequirement as defaultCheckUserOtpRequirement
} from './_otp.js';

const CODE_TTL_MS = 5 * 60 * 1000;

export async function handleMigrateSession(req, res, deps = {}) {
    const corsAllowed = applyCors(req, res);
    if (req.method === 'OPTIONS') {
        return res.status(corsAllowed ? 204 : 403).end();
    }
    if (!corsAllowed) {
        return res.status(403).json({ error: 'Origin not allowed' });
    }
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }
    if (!validateCsrf(req)) {
        return res.status(403).json({ error: 'Invalid CSRF token' });
    }

    const env = deps.env || req.env || null;
    const checkRateLimitFn = deps.checkRateLimit || ((k, m, w) => defaultCheckDistributedRateLimit(k, m, w, { env }));
    const verifyIdTokenFn = deps.verifyIdToken || defaultVerifyIdToken;
    const getAuthUserFn = deps.getAuthUser || defaultGetAuthUser;
    const getFirestoreDocWithMetaFn = deps.getFirestoreDocWithMeta || defaultGetFirestoreDocWithMeta;
    const setFirestoreDocFn = deps.setFirestoreDoc || defaultSetFirestoreDoc;
    const commitFirestoreWritesFn = deps.commitFirestoreWrites || defaultCommitFirestoreWrites;
    const createCustomTokenFn = deps.createCustomToken || defaultCreateCustomToken;
    const checkUserOtpFn = deps.checkUserOtpRequirement || defaultCheckUserOtpRequirement;

    let body;
    try {
        body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    } catch {
        return res.status(400).json({ error: 'Invalid JSON body' });
    }
    const { action } = body;

    if (action === 'create') {
        let decoded;
        try {
            decoded = await verifyIdTokenFn(req, env, { checkRevoked: true });
        } catch (err) {
            return res.status(err?.status || 401).json({ error: err?.message || 'Unauthorized' });
        }

        if (!decoded?.uid || decoded?.firebase?.sign_in_provider === 'anonymous') {
            return res.status(401).json({ error: 'Authentication required' });
        }

        const otpCheck = await checkUserOtpFn(req, decoded, env, deps);
        if (!otpCheck.ok) {
            return res.status(otpCheck.status || 403).json(otpCheck.body);
        }

        const uidRate = await checkRateLimitFn(`migrate-create:${decoded.uid}`, 5, 15 * 60 * 1000);
        if (!uidRate.allowed) {
            res.setHeader('Retry-After', String(uidRate.retryAfterSeconds));
            return res.status(429).json({ error: 'Too many requests' });
        }

        const nowMs = Date.now();
        const code = globalThis.crypto.randomUUID();
        await setFirestoreDocFn(`migrationCodes/${code}`, {
            uid: decoded.uid,
            createdAt: nowMs,
            authTimeSec: Math.floor(Number(decoded.auth_time || 0)) || Math.floor(nowMs / 1000),
            expiresAt: nowMs + CODE_TTL_MS
        }, env);

        return res.status(200).json({ code });
    }

    if (action === 'exchange') {
        const ip = getClientIp(req);
        const rate = await checkRateLimitFn(`migrate-exchange:${ip}`, 10, 60 * 1000);
        if (!rate.allowed) {
            res.setHeader('Retry-After', String(rate.retryAfterSeconds));
            return res.status(429).json({ error: 'Too many requests' });
        }

        const code = typeof body.code === 'string' ? body.code.trim() : '';
        if (!code || code.includes('/') || code.includes('..')) {
            return res.status(400).json({ error: 'Valid migration code is required' });
        }

        const docPath = `migrationCodes/${code}`;
        const meta = await getFirestoreDocWithMetaFn(docPath, env).catch(() => null);
        const record = meta?.data || null;
        if (!record || !meta?.updateTime) {
            return res.status(401).json({ error: 'Invalid or expired migration code' });
        }

        // Atomic single-use burn: fails with 409/FAILED_PRECONDITION if another request already consumed this code
        try {
            await commitFirestoreWritesFn(
                [
                    {
                        delete: docPath,
                        currentDocument: { updateTime: meta.updateTime }
                    }
                ],
                env
            );
        } catch {
            return res.status(401).json({ error: 'Invalid or expired migration code' });
        }

        if (!record.uid || typeof record.expiresAt !== 'number' || record.expiresAt <= Date.now()) {
            return res.status(401).json({ error: 'Invalid or expired migration code' });
        }

        const authUser = await getAuthUserFn(record.uid, env).catch(() => null);
        if (!authUser || authUser.disabled) {
            return res.status(401).json({ error: 'Account is disabled or no longer available' });
        }
        const validSinceSec = Number(authUser.validSince || 0);
        const issuedAuthSec = Number(record.authTimeSec || 0) || Math.floor((Number(record.createdAt) || 0) / 1000);
        if (validSinceSec > 0 && issuedAuthSec > 0 && validSinceSec > issuedAuthSec) {
            return res.status(401).json({ error: 'Session was revoked before migration completed' });
        }

        const customToken = await createCustomTokenFn(record.uid, undefined, env);
        return res.status(200).json({ customToken });
    }

    return res.status(400).json({ error: 'Invalid action' });
}
