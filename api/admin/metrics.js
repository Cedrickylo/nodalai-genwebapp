// api/admin/metrics.js
// GET /api/admin/metrics — Aggregated platform counts for the Admin Dashboard.

import { guardAdminRequest } from './_adminGuard.js';
import {
    listAuthUsers as defaultListAuthUsers,
    listFirestoreCollection as defaultListFirestoreCollection,
    countRtdbChildren as defaultCountRtdbChildren
} from '../_firebaseServer.js';

function parseClaims(rawAttrs) {
    if (!rawAttrs) return {};
    if (typeof rawAttrs === 'object') return rawAttrs;
    try {
        return JSON.parse(rawAttrs) || {};
    } catch {
        return {};
    }
}

const METRICS_CACHE_TTL_MS = 30 * 1000;
let metricsSnapshotCache = { data: null, expiresAt: 0 };

export function invalidateAdminMetricsCache() {
    metricsSnapshotCache = { data: null, expiresAt: 0 };
}

export async function handleAdminMetrics(req, res, deps = {}) {
    const guard = await guardAdminRequest(req, res, {
        allowedMethod: 'GET',
        requireCsrf: false,
        requireServiceAccount: true,
        rateKey: 'admin_metrics',
        maxPerMin: 60,
        deps
    });
    if (!guard.ok) return;

    const useCache = !deps.listAuthUsers && !deps.listFirestoreCollection && !deps.countRtdbChildren;
    const forceRefresh = String(req.query?.refresh || '') === '1';
    if (useCache && !forceRefresh && metricsSnapshotCache.data && Date.now() < metricsSnapshotCache.expiresAt) {
        res.setHeader('Cache-Control', 'private, max-age=30');
        return res.status(200).json({ ...metricsSnapshotCache.data, cached: true });
    }

    const listAuthUsersFn = deps.listAuthUsers || defaultListAuthUsers;
    const listFirestoreCollectionFn = deps.listFirestoreCollection || defaultListFirestoreCollection;
    const countRtdbChildrenFn = deps.countRtdbChildren || defaultCountRtdbChildren;

    try {
        const [allAuthUsers, allFsUsers] = await Promise.all([
            (async () => {
                const list = [];
                let authPageToken = '';
                for (let pageIdx = 0; pageIdx < 10; pageIdx++) {
                    const page = await listAuthUsersFn({ maxResults: 100, nextPageToken: authPageToken });
                    if (Array.isArray(page?.users)) list.push(...page.users);
                    if (!page?.nextPageToken) break;
                    authPageToken = page.nextPageToken;
                }
                return list;
            })(),
            (async () => {
                const list = [];
                let fsPageToken = '';
                for (let pageIdx = 0; pageIdx < 10; pageIdx++) {
                    const page = await listFirestoreCollectionFn('users', { pageSize: 100, pageToken: fsPageToken }).catch(() => ({ docs: [] }));
                    if (Array.isArray(page?.docs)) list.push(...page.docs);
                    if (!page?.nextPageToken) break;
                    fsPageToken = page.nextPageToken;
                }
                return list;
            })()
        ]);

        const fsByUid = new Map();
        allFsUsers.forEach((doc) => {
            const uid = doc?._id || doc?.uid;
            if (uid) fsByUid.set(uid, doc);
        });

        let activeUsers = 0;
        let disabledUsers = 0;
        let verifiedUsers = 0;
        let proSubscribers = 0;
        let completedMigrations = 0;
        let adminCount = 0;

        for (const au of allAuthUsers) {
            const uid = au?.localId || au?.uid;
            if (!uid) continue;
            const fs = fsByUid.get(uid) || {};
            const claims = parseClaims(au.customAttributes);

            const isDisabled = Boolean(au.disabled) || fs.status === 'disabled';
            if (isDisabled) disabledUsers++;
            else activeUsers++;

            if (au.emailVerified) verifiedUsers++;

            const plan = (claims.plan || fs.subscription?.plan || 'free').toLowerCase();
            if (plan === 'pro') proSubscribers++;

            const role = (claims.role || fs.role || 'user').toLowerCase();
            if (role === 'admin') adminCount++;

            if (fs.migration?.from === 'puter') completedMigrations++;
        }

        const [activeMultiplayerRooms, deletionPage, pendingDelPage, recentSysLogsPage] = await Promise.all([
            countRtdbChildrenFn('liveSessions').catch(() => 0),
            listFirestoreCollectionFn('dataDeletionRequests', { pageSize: 100 }).catch(() => ({ docs: [] })),
            listFirestoreCollectionFn('pendingAccountDeletions', { pageSize: 250 }).catch(() => ({ docs: [] })),
            listFirestoreCollectionFn('systemAuditLogs', { pageSize: 250, orderBy: 'createdAtMs desc' }).catch(() =>
                listFirestoreCollectionFn('systemAuditLogs', { pageSize: 250 }).catch(() => ({ docs: [] }))
            )
        ]);
        const pendingDeletionRequests = Array.isArray(deletionPage?.docs)
            ? deletionPage.docs.filter((d) => d?.status === 'pending').length
            : 0;

        const nowMs = Date.now();
        const pendingAccountDeletions = Array.isArray(pendingDelPage?.docs)
            ? pendingDelPage.docs.filter((d) => d?.status === 'pending')
            : [];
        const pendingAccountDeletionsCount = pendingAccountDeletions.length;
        const overdueDeletionsCount = pendingAccountDeletions.filter((d) => {
            const ts = Number(d?.scheduledDeleteAt || 0);
            return Number.isFinite(ts) && ts > 0 && ts <= nowMs;
        }).length;

        const dayAgoMs = nowMs - (24 * 60 * 60 * 1000);
        const recentErrorEventsCount = Array.isArray(recentSysLogsPage?.docs)
            ? recentSysLogsPage.docs.filter((d) => {
                const ts = Number(d?.createdAtMs) || Date.parse(d?.timestamp || '') || 0;
                if (!ts || ts < dayAgoMs) return false;
                const sev = String(d?.severity || '').toLowerCase();
                const act = String(d?.action || '').toLowerCase();
                return sev === 'error' || sev === 'critical' || act.endsWith('_failed') || act.endsWith('_denied') || act.endsWith('_blocked');
            }).length
            : 0;

        const payload = {
            totalUsers: allAuthUsers.length,
            activeUsers,
            disabledUsers,
            verifiedUsers,
            proSubscribers,
            completedMigrations,
            activeMultiplayerRooms: Number(activeMultiplayerRooms) || 0,
            pendingDeletionRequests,
            pendingAccountDeletionsCount,
            overdueDeletionsCount,
            recentErrorEventsCount,
            adminCount,
            generatedAt: new Date().toISOString()
        };
        if (useCache) {
            metricsSnapshotCache = { data: payload, expiresAt: Date.now() + METRICS_CACHE_TTL_MS };
        }
        res.setHeader('Cache-Control', 'private, max-age=30');
        res.status(200).json(payload);
    } catch (err) {
        console.error('[api/admin/metrics] Error:', err);
        res.status(500).json({ error: 'Failed to compute admin metrics.' });
    }
}

export default function handler(req, res) {
    return handleAdminMetrics(req, res);
}
