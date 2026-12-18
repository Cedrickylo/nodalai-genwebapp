// api/admin/audit-logs.js
// GET /api/admin/audit-logs — Returns filterable, searchable system-wide & admin audit entries.

import { guardAdminRequest } from './_adminGuard.js';
import { listFirestoreCollection as defaultListFirestoreCollection } from '../_firebaseServer.js';
import { inferAdminActionSeverity } from '../_audit.js';

const RANGE_WINDOWS_MS = Object.freeze({
    '1h': 60 * 60 * 1000,
    '24h': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
    '30d': 30 * 24 * 60 * 60 * 1000
});

const ACTION_TYPE_GROUPS = Object.freeze({
    deletions: new Set([
        'delete_user',
        'account_deleted',
        'account_permanently_deleted',
        'account_deletion_scheduled',
        'account_deletion_cancelled',
        'account_deletion_expedite_requested',
        'admin_cancel_deletion',
        'data_deletion_requested',
        'approve_deletion_request',
        'complete_deletion_request',
        'reject_deletion_request',
        'quiz_deleted',
        'quiz_takes_deleted',
        'live_report_deleted',
        'live_joined_deleted',
        'delete_room',
        'history_cleared'
    ]),
    account_changes: new Set([
        'disable_user',
        'enable_user',
        'revoke_sessions',
        'set_role',
        'cli_set_role',
        'cli_create_admin',
        'reset_cooldown',
        'user_signup',
        'username_changed',
        'display_name_changed',
        'email_change_requested',
        'email_changed',
        'password_changed',
        'password_added',
        'oauth_linked',
        'oauth_unlinked',
        'puter_migration_completed',
        'consent_updated'
    ]),
    tier_changes: new Set([
        'set_plan',
        'set_quota',
        'storage_quota_exceeded',
        'gemini_quota_exceeded'
    ])
});

export function normalizeAuditLogDoc(doc = {}, { legacyAdmin = false } = {}) {
    const rawMs = Number(doc?.createdAtMs) || Date.parse(doc?.timestamp || '') || 0;
    const action = String(doc?.action || '').trim();
    const category = String(doc?.category || (legacyAdmin ? 'admin' : 'data')).trim().toLowerCase() || 'data';
    const actorType = String(doc?.actorType || (legacyAdmin ? 'admin' : (doc?.actorUid ? 'user' : 'guest'))).trim().toLowerCase();
    const severity = String(
        doc?.severity || (legacyAdmin ? inferAdminActionSeverity(action) : 'info')
    ).trim().toLowerCase();

    return {
        id: doc?._id || doc?.id || null,
        category,
        action,
        severity,
        actorType,
        actorUid: doc?.actorUid || (legacyAdmin ? 'unknown' : null),
        actorEmail: doc?.actorEmail || null,
        actorUsername: doc?.actorUsername || null,
        targetUid: doc?.targetUid || null,
        targetId: doc?.targetId || null,
        summary: doc?.summary || action.replace(/_/g, ' '),
        details: (doc?.details && typeof doc.details === 'object') ? doc.details : {},
        source: doc?.source || (legacyAdmin ? 'server' : 'server'),
        ipHash: doc?.ipHash || null,
        timestamp: doc?.timestamp || (rawMs ? new Date(rawMs).toISOString() : null),
        createdAtMs: rawMs || null
    };
}

export function filterAuditLogs(logs = [], filters = {}) {
    const category = String(filters.category || 'all').trim().toLowerCase();
    const actorType = String(filters.actorType || 'all').trim().toLowerCase();
    const severity = String(filters.severity || 'all').trim().toLowerCase();
    const actionFilter = String(filters.action || '').trim().toLowerCase();
    const actionType = String(filters.actionType || 'all').trim().toLowerCase();
    const range = String(filters.range || 'all').trim().toLowerCase();
    const search = String(filters.search || '').trim().toLowerCase();
    const rawBeforeMs = Number(filters.beforeMs);
    const beforeMs = Number.isFinite(rawBeforeMs) && rawBeforeMs > 0 ? rawBeforeMs : null;
    const nowMs = Number(filters.nowMs) || Date.now();
    const rangeWindow = RANGE_WINDOWS_MS[range] || 0;
    const minMs = rangeWindow > 0 ? (nowMs - rangeWindow) : 0;

    return (Array.isArray(logs) ? logs : []).filter((entry) => {
        if (!entry) return false;
        const ts = Number(entry.createdAtMs) || 0;
        if (beforeMs !== null && ts >= beforeMs) return false;
        if (minMs > 0 && ts < minMs) return false;
        if (category && category !== 'all' && String(entry.category || '').toLowerCase() !== category) return false;
        if (actorType && actorType !== 'all' && String(entry.actorType || '').toLowerCase() !== actorType) return false;
        if (severity && severity !== 'all' && String(entry.severity || '').toLowerCase() !== severity) return false;
        if (actionFilter && actionFilter !== 'all' && String(entry.action || '').toLowerCase() !== actionFilter) return false;
        if (actionType && actionType !== 'all') {
            const act = String(entry.action || '').toLowerCase();
            if (actionType === 'admin_actions') {
                if (String(entry.actorType || '').toLowerCase() !== 'admin' && String(entry.category || '').toLowerCase() !== 'admin') {
                    return false;
                }
            } else if (ACTION_TYPE_GROUPS[actionType]) {
                if (!ACTION_TYPE_GROUPS[actionType].has(act)) return false;
            }
        }

        if (search) {
            let detailsStr = '';
            try {
                detailsStr = entry.details ? JSON.stringify(entry.details) : '';
            } catch {}
            const haystack = [
                entry.action,
                entry.summary,
                entry.category,
                entry.actorType,
                entry.severity,
                entry.actorUid,
                entry.actorEmail,
                entry.actorUsername,
                entry.targetUid,
                entry.targetId,
                detailsStr
            ]
                .filter(Boolean)
                .join(' ')
                .toLowerCase();
            if (!haystack.includes(search)) return false;
        }
        return true;
    });
}

async function fetchRecentCollectionDocs(listFn, colName, maxDocs = 500) {
    const firstPageSize = Math.min(250, maxDocs);
    let page1;
    let ordered = true;
    try {
        page1 = await listFn(colName, { pageSize: firstPageSize, orderBy: 'createdAtMs desc' });
    } catch {
        ordered = false;
        page1 = await listFn(colName, { pageSize: Math.min(250, maxDocs) });
    }

    const docs = [...(page1?.docs || [])];
    if (ordered && page1?.nextPageToken && docs.length < maxDocs) {
        const remaining = maxDocs - docs.length;
        const page2 = await listFn(colName, {
            pageSize: Math.min(250, remaining),
            pageToken: page1.nextPageToken,
            orderBy: 'createdAtMs desc'
        }).catch(() => ({ docs: [] }));
        if (Array.isArray(page2?.docs)) {
            docs.push(...page2.docs);
        }
    }
    return docs;
}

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
    const query = req.query || {};
    const rawLimit = Number(query.limit);
    const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.floor(rawLimit))) : 50;

    try {
        const [sysDocs, legacyAdminDocs] = await Promise.all([
            fetchRecentCollectionDocs(listFirestoreCollectionFn, 'systemAuditLogs', 500).catch(() => []),
            fetchRecentCollectionDocs(listFirestoreCollectionFn, 'adminAuditLogs', 200).catch(() => [])
        ]);

        const seenIds = new Set();
        const combined = [];

        for (const doc of sysDocs) {
            const norm = normalizeAuditLogDoc(doc, { legacyAdmin: false });
            if (norm.id) seenIds.add(norm.id);
            combined.push(norm);
        }
        for (const doc of legacyAdminDocs) {
            const norm = normalizeAuditLogDoc(doc, { legacyAdmin: true });
            if (norm.id && seenIds.has(norm.id)) continue;
            if (norm.id) seenIds.add(norm.id);
            combined.push(norm);
        }

        combined.sort((a, b) => (Number(b.createdAtMs) || 0) - (Number(a.createdAtMs) || 0));

        const filtered = filterAuditLogs(combined, {
            category: query.category,
            actorType: query.actorType,
            severity: query.severity,
            action: query.action,
            actionType: query.actionType,
            range: query.range,
            search: query.search,
            beforeMs: query.beforeMs,
            nowMs: deps.nowMs
        });

        const pageLogs = filtered.slice(0, limit);
        const hasMore = filtered.length > limit;
        const nextBeforeMs = hasMore && pageLogs.length
            ? pageLogs[pageLogs.length - 1].createdAtMs
            : null;

        res.status(200).json({
            logs: pageLogs,
            hasMore,
            nextBeforeMs,
            totalMatched: filtered.length
        });
    } catch (err) {
        console.error('[api/admin/audit-logs] Error:', err);
        res.status(500).json({ error: 'Failed to load audit logs.' });
    }
}

export default function handler(req, res) {
    return handleAdminAuditLogs(req, res);
}
