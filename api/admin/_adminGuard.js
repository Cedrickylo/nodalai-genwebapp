// api/admin/_adminGuard.js
// Shared security, CORS, CSRF, rate-limit, and Admin token verification middleware.

import {
    applyCors,
    validateCsrf,
    checkRateLimit,
    getClientIp,
    logSecurityEvent
} from '../_security.js';
import {
    requireAdmin as defaultRequireAdmin,
    isFirebaseServerConfigured as defaultIsFirebaseServerConfigured,
    writeSystemAuditLog as defaultWriteSystemAuditLog
} from '../_firebaseServer.js';
import { hashClientIp } from '../_quotas.js';

export async function guardAdminRequest(
    req,
    res,
    {
        allowedMethod = 'GET',
        requireCsrf = false,
        requireServiceAccount = true,
        rateKey = 'admin',
        maxPerMin = 60,
        deps = {}
    } = {}
) {
    const requireAdminFn = deps.requireAdmin || defaultRequireAdmin;
    const isServerConfiguredFn = deps.isFirebaseServerConfigured || defaultIsFirebaseServerConfigured;
    const writeSystemAuditLogFn = deps.writeSystemAuditLog || defaultWriteSystemAuditLog;

    const corsAllowed = applyCors(req, res);
    if (!corsAllowed) {
        logSecurityEvent('ADMIN_CORS_BLOCKED', {
            origin: req.headers?.origin || null,
            path: req.url || null
        });
        res.status(403).json({ error: 'Forbidden: Origin not permitted.' });
        return { ok: false };
    }

    if (req.method === 'OPTIONS') {
        res.status(204).end();
        return { ok: false };
    }

    if (req.method !== allowedMethod) {
        res.setHeader('Allow', allowedMethod);
        res.status(405).json({ error: `Method Not Allowed. Expected ${allowedMethod}.` });
        return { ok: false };
    }

    if (requireCsrf && !validateCsrf(req)) {
        logSecurityEvent('ADMIN_CSRF_REJECTED', { ip: getClientIp(req), path: req.url || null });
        res.status(403).json({ error: 'Forbidden: Missing or invalid CSRF header.' });
        return { ok: false };
    }

    const ip = getClientIp(req);
    const rate = checkRateLimit(`${rateKey}:${ip}`, maxPerMin, 60_000);
    if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        res.status(429).json({
            error: `Too many admin requests. Please retry in ${rate.retryAfterSeconds}s.`
        });
        return { ok: false };
    }

    let admin;
    try {
        admin = await requireAdminFn(req);
    } catch (err) {
        const status = Number(err?.status) || 401;
        logSecurityEvent('ADMIN_ACCESS_DENIED', {
            ip,
            status,
            path: req.url || null,
            reason: err?.message || 'Unauthorized'
        });
        if (isServerConfiguredFn()) {
            const shortIpHash = (await hashClientIp(ip).catch(() => '')).slice(0, 16) || null;
            writeSystemAuditLogFn({
                category: 'security',
                action: 'admin_access_denied',
                severity: 'warning',
                actorType: 'guest',
                summary: `Unauthorized admin API access denied (${status})`,
                details: { path: req.url || null, status, reason: err?.message || 'Unauthorized' },
                source: 'server',
                ipHash: shortIpHash
            }).catch(() => {});
        }
        res.status(status).json({ error: err?.message || (status === 403 ? 'Forbidden' : 'Unauthorized') });
        return { ok: false };
    }

    if (requireServiceAccount && !isServerConfiguredFn()) {
        res.status(503).json({
            error: 'Admin server credentials are not configured on this environment yet.'
        });
        return { ok: false };
    }

    return { ok: true, admin };
}
