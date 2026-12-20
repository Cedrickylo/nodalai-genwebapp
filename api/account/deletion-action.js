// api/account/deletion-action.js
// POST /api/account/deletion-action — Token-authenticated cancel or expedite action for scheduled account deletion.
// Security invariant: NEVER mutates account state on GET (protects against email link scanners/pre-fetchers).

import {
    applyCors,
    checkDistributedRateLimit as defaultCheckDistributedRateLimit,
    getClientIp,
    logSecurityEvent,
    validateCsrf
} from '../_security.js';
import { isFirebaseServerConfigured as defaultIsFirebaseServerConfigured } from '../_firebaseServer.js';
import { hashClientIp } from '../_quotas.js';
import { executeAccountDeletionEmailAction as defaultExecuteAction } from '../_accountDeletion.js';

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

export async function handleAccountDeletionAction(req, res, deps = {}) {
    if (!applyCors(req, res)) {
        return res.status(403).json({ error: 'Forbidden: Origin not permitted.' });
    }
    if (req.method === 'OPTIONS') {
        return res.status(204).end();
    }
    if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return res.status(405).json({ error: 'Method Not Allowed. Email actions must be submitted via POST.' });
    }
    if (!validateCsrf(req)) {
        logSecurityEvent('CSRF_REJECTED', { ip: getClientIp(req), route: 'account/deletion-action' });
        return res.status(403).json({ error: 'Forbidden: Missing or invalid CSRF authentication.' });
    }

    const env = deps.env || req.env || null;
    const clientIp = getClientIp(req);
    const checkRateLimitFn = deps.checkRateLimit || ((k, m, w) => defaultCheckDistributedRateLimit(k, m, w, { env }));
    const rate = await checkRateLimitFn(`del_action_${clientIp}`, 15, 15 * 60 * 1000);
    if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        return res.status(429).json({
            error: 'Too many requests. Please wait before trying again.',
            retryAfterSeconds: rate.retryAfterSeconds
        });
    }

    const isConfiguredFn = deps.isFirebaseServerConfigured || defaultIsFirebaseServerConfigured;
    if (!isConfiguredFn(env)) {
        return res.status(503).json({ error: 'Account deletion service is not configured on this environment.' });
    }

    const body = parseBody(req.body);
    const action = String(body.action || '').trim().toLowerCase();
    const token = String(body.token || '').trim();
    const verifyOnly = Boolean(body.verifyOnly);

    try {
        const shortIpHash = (await hashClientIp(clientIp)).slice(0, 16);
        const executeActionFn = deps.executeAccountDeletionEmailAction || defaultExecuteAction;
        const result = await executeActionFn(
            env,
            { action, token, verifyOnly },
            {
                ipHash: shortIpHash,
                appOrigin: req.headers?.origin || null,
                deps
            }
        );
        return res.status(result.status).json(result.body);
    } catch (err) {
        console.error('[api/account/deletion-action] Error:', err);
        return res.status(500).json({ error: 'Failed to process deletion action.' });
    }
}

export default async function handler(req, res) {
    return handleAccountDeletionAction(req, res);
}
