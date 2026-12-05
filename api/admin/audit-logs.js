// api/admin/audit-logs.js
// GET /api/admin/audit-logs — Returns recent immutable admin audit entries.

import { guardAdminRequest } from './_adminGuard.js';
import { listFirestoreCollection as defaultListFirestoreCollection } from '../_firebaseServer.js';

export async function handleAdminAuditLogs(req, res, deps = {}) {
    const guard = await guardAdminRequest(req, res, {
        allowedMethod: 'GET',
        requireCsrf: false,
        requireServiceAccount: true,
        rateKey: 'admin_audit',
        maxPerMin: 60,
        deps
    });
    if (!guard.ok) return;

    const listFirestoreCollectionFn = deps.listFirestoreCollection || defaultListFirestoreCollection;
    const rawLimit = Number(req.query?.limit);
    const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.floor(rawLimit))) : 30;

    try {
        let page;
        try {
            page = await listFirestoreCollectionFn('adminAuditLogs', {
                pageSize: limit,
                orderBy: 'createdAtMs desc'
            });
        } catch {
            page = await listFirestoreCollectionFn('adminAuditLogs', {
                pageSize: Math.min(100, limit * 2)
            });
        }

        const sortedLogs = [...(page?.docs || [])]
            .sort((a, b) => {
                const aMs = Number(a?.createdAtMs) || Date.parse(a?.timestamp || '') || 0;
                const bMs = Number(b?.createdAtMs) || Date.parse(b?.timestamp || '') || 0;
                return bMs - aMs;
            })
            .slice(0, limit)
            .map((doc) => ({
                id: doc._id || null,
                actorUid: doc.actorUid || 'unknown',
                actorEmail: doc.actorEmail || null,
                action: doc.action || '',
                targetUid: doc.targetUid || null,
                details: doc.details || {},
                timestamp: doc.timestamp || null,
                createdAtMs: Number(doc.createdAtMs) || Date.parse(doc.timestamp || '') || null
            }));

        res.status(200).json({ logs: sortedLogs });
    } catch (err) {
        console.error('[api/admin/audit-logs] Error:', err);
        res.status(500).json({ error: err?.message || 'Failed to load admin audit logs.' });
    }
}

export default function handler(req, res) {
    return handleAdminAuditLogs(req, res);
}
