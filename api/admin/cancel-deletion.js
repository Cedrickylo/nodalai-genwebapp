// api/admin/cancel-deletion.js
// POST /api/admin/cancel-deletion — Admin override to cancel a pending 30-day account deletion and restore Auth.

import { guardAdminRequest } from './_adminGuard.js';
import { getClientIp } from '../_security.js';
import { hashClientIp } from '../_quotas.js';
import { adminCancelPendingDeletion as defaultAdminCancelPendingDeletion } from '../_accountDeletion.js';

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

export async function handleAdminCancelDeletion(req, res, deps = {}) {
    const guard = await guardAdminRequest(req, res, {
        allowedMethod: 'POST',
        requireCsrf: true,
        requireServiceAccount: true,
        rateKey: 'admin_cancel_deletion',
        maxPerMin: 30,
        deps
    });
    if (!guard.ok) return;

    const admin = guard.admin;
    const env = deps.env || req.env || null;
    const body = parseBody(req.body);
    const uid = String(body.uid || '').trim();
    const reason = String(body.reason || '').trim();

    if (!/^[a-zA-Z0-9:_-]{1,128}$/.test(uid)) {
        return res.status(400).json({ error: 'Valid uid is required.' });
    }

    const cancelFn = deps.adminCancelPendingDeletion || defaultAdminCancelPendingDeletion;
    const shortIpHash = (await hashClientIp(getClientIp(req)).catch(() => '')).slice(0, 16) || null;

    try {
        const result = await cancelFn(env, uid, {
            actorUid: admin.uid,
            actorEmail: admin.email || null,
            reason,
            ipHash: shortIpHash,
            deps
        });
        return res.status(200).json(result);
    } catch (err) {
        const status = Number(err?.status) || 500;
        if (status >= 400 && status < 500) {
            return res.status(status).json({ error: err.message });
        }
        console.error('[api/admin/cancel-deletion] POST error:', err);
        return res.status(500).json({ error: 'Failed to cancel scheduled account deletion.' });
    }
}

export default async function handler(req, res) {
    return handleAdminCancelDeletion(req, res);
}
