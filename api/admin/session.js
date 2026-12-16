// api/admin/session.js
// GET /api/admin/session — Verifies both Firebase admin token and signed HttpOnly admin OTP cookie.

import { guardAdminRequest } from './_adminGuard.js';

export async function handleAdminSession(req, res, deps = {}) {
    const guard = await guardAdminRequest(req, res, {
        allowedMethod: 'GET',
        requireCsrf: false,
        requireServiceAccount: true,
        rateKey: 'admin_session',
        maxPerMin: 60,
        deps
    });
    if (!guard.ok) return;

    return res.status(200).json({
        ok: true,
        authenticated: true,
        uid: guard.admin.uid,
        email: guard.admin.email || null,
        authTime: Number(guard.admin.auth_time || 0) || null
    });
}

export default function handler(req, res) {
    return handleAdminSession(req, res);
}
