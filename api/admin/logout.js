// api/admin/logout.js
// POST /api/admin/logout — Clears the HttpOnly admin OTP verification cookie.

import {
    applyCors,
    checkDistributedRateLimit,
    getClientIp,
    logSecurityEvent,
    validateCsrf
} from '../_security.js';
import {
    isFirebaseServerConfigured,
    requireAdmin,
    revokeAuthUserSessions
} from '../_firebaseServer.js';
import { buildClearAdminOtpCookieHeader } from '../_otp.js';

export async function handleAdminLogout(req, res) {
    const corsAllowed = applyCors(req, res);
    if (!corsAllowed) {
        return res.status(403).json({ error: 'Forbidden: Origin not permitted.' });
    }

    if (req.method === 'OPTIONS') {
        return res.status(204).end();
    }

    if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return res.status(405).json({ error: 'Method Not Allowed. Expected POST.' });
    }

    if (!validateCsrf(req)) {
        logSecurityEvent('ADMIN_CSRF_REJECTED', { ip: getClientIp(req), path: req.url || null });
        return res.status(403).json({ error: 'Forbidden: Missing or invalid CSRF header.' });
    }

    const env = req.env || null;
    const ip = getClientIp(req);
    const rate = await checkDistributedRateLimit(`admin_logout:${ip}`, 30, 60_000, { env });
    if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        return res.status(429).json({
            error: `Too many admin logout requests. Please retry in ${rate.retryAfterSeconds}s.`
        });
    }

    // Best-effort server-side session revocation so any copied admin OTP cookie bound to auth_time is invalidated
    let revokedUid = null;
    const authHeader = String(req.headers?.authorization || req.headers?.Authorization || '');
    if (authHeader.toLowerCase().startsWith('bearer ') && isFirebaseServerConfigured(env)) {
        try {
            const admin = await requireAdmin(req, env);
            if (admin?.uid) {
                await revokeAuthUserSessions(admin.uid, env);
                revokedUid = admin.uid;
            }
        } catch {
            // Never block clearing the browser cookie if token is already expired/revoked
        }
    }

    try {
        res.setHeader('Set-Cookie', buildClearAdminOtpCookieHeader(req));
    } catch {
        // Fallback: never fail logout cookie clearing
        res.setHeader('Set-Cookie', 'nodal_admin_otp=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    }
    logSecurityEvent('ADMIN_OTP_COOKIE_CLEARED', { ip, uid: revokedUid });
    return res.status(200).json({ ok: true, cleared: true, sessionsRevoked: Boolean(revokedUid) });
}

export default function handler(req, res) {
    return handleAdminLogout(req, res);
}
