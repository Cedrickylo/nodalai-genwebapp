// api/admin/pending-deletions.js
// GET /api/admin/pending-deletions — Admin-only listing of scheduled 30-day account deletions.
// Never returns cancelTokenHash or expediteTokenHash.

import { guardAdminRequest } from './_adminGuard.js';
import { listPendingAccountDeletions as defaultListPendingAccountDeletions } from '../_accountDeletion.js';

export async function handleAdminPendingDeletions(req, res, deps = {}) {
    const guard = await guardAdminRequest(req, res, {
        allowedMethod: 'GET',
        requireCsrf: false,
        requireServiceAccount: true,
        rateKey: 'admin_pending_deletions',
        maxPerMin: 60,
        deps
    });
    if (!guard.ok) return;

    const env = deps.env || req.env || null;
    const listPendingFn = deps.listPendingAccountDeletions || defaultListPendingAccountDeletions;

    try {
        const pendingDeletions = await listPendingFn(env, { deps });
        const expeditedCount = pendingDeletions.filter((item) => item.expeditedRequested).length;
        return res.status(200).json({
            ok: true,
            pendingDeletions,
            total: pendingDeletions.length,
            expeditedCount
        });
    } catch (err) {
        console.error('[api/admin/pending-deletions] GET error:', err);
        return res.status(500).json({ error: 'Failed to load pending account deletions.' });
    }
}

export default async function handler(req, res) {
    return handleAdminPendingDeletions(req, res);
}
