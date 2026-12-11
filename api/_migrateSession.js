import { applyCors, validateCsrf, checkRateLimit, getClientIp } from './_security.js';
import {
    verifyIdToken,
    getFirestoreDoc,
    setFirestoreDoc,
    deleteFirestoreDoc,
    createCustomToken
} from './_firebaseServer.js';

const CODE_TTL_MS = 5 * 60 * 1000;

export async function handleMigrateSession(req, res) {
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
            decoded = await verifyIdToken(req, null, { checkRevoked: true });
        } catch (err) {
            return res.status(err?.status || 401).json({ error: err?.message || 'Unauthorized' });
        }

        if (!decoded?.uid || decoded?.firebase?.sign_in_provider === 'anonymous') {
            return res.status(401).json({ error: 'Authentication required' });
        }

        const uidRate = checkRateLimit(`migrate-create:${decoded.uid}`, 5, 15 * 60 * 1000);
        if (!uidRate.allowed) {
            res.setHeader('Retry-After', String(uidRate.retryAfterSeconds));
            return res.status(429).json({ error: 'Too many requests' });
        }

        const code = globalThis.crypto.randomUUID();
        await setFirestoreDoc(`migrationCodes/${code}`, {
            uid: decoded.uid,
            expiresAt: Date.now() + CODE_TTL_MS
        });

        return res.status(200).json({ code });
    }

    if (action === 'exchange') {
        const ip = getClientIp(req);
        const rate = checkRateLimit(`migrate-exchange:${ip}`, 10, 60 * 1000);
        if (!rate.allowed) {
            res.setHeader('Retry-After', String(rate.retryAfterSeconds));
            return res.status(429).json({ error: 'Too many requests' });
        }

        const code = typeof body.code === 'string' ? body.code.trim() : '';
        if (!code || code.includes('/')) {
            return res.status(400).json({ error: 'Valid migration code is required' });
        }

        const docPath = `migrationCodes/${code}`;
        const record = await getFirestoreDoc(docPath);
        if (!record) {
            return res.status(401).json({ error: 'Invalid or expired migration code' });
        }

        await deleteFirestoreDoc(docPath);

        if (!record.uid || typeof record.expiresAt !== 'number' || record.expiresAt <= Date.now()) {
            return res.status(401).json({ error: 'Invalid or expired migration code' });
        }

        const customToken = await createCustomToken(record.uid);
        return res.status(200).json({ customToken });
    }

    return res.status(400).json({ error: 'Invalid action' });
}
