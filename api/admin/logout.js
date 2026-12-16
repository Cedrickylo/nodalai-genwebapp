// api/admin/logout.js
// POST /api/admin/logout — Clears the HttpOnly admin OTP verification cookie.

import {
    applyCors,
    checkRateLimit,
    getClientIp,
    logSecurityEvent,
    validateCsrf
} from '../_security.js';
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

    const ip = getClientIp(req);
    const rate = checkRateLimit(`admin_logout:${ip}`, 30, 60_000);
    if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        return res.status(429).json({
            error: `Too many admin logout requests. Please retry in ${rate.retryAfterSeconds}s.`
        });
    }

    try {
        res.setHeader('Set-Cookie', buildClearAdminOtpCookieHeader(req));
    } catch {
        // Fallback: never fail logout cookie clearing
        res.setHeader('Set-Cookie', 'nodal_admin_otp=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    }
    logSecurityEvent('ADMIN_OTP_COOKIE_CLEARED', { ip });
    return res.status(200).json({ ok: true, cleared: true });
}

export default function handler(req, res) {
    return handleAdminLogout(req, res);
}
