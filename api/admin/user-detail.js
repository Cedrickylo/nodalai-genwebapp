// api/admin/user-detail.js
// GET /api/admin/user-detail?uid=... — Full profile snapshot, quiz count, R2 storage usage, providers, and recent audit logs.

import { guardAdminRequest } from './_adminGuard.js';
import {
    getAuthUser as defaultGetAuthUser,
    getFirestoreDoc as defaultGetFirestoreDoc,
    listFirestoreCollection as defaultListFirestoreCollection,
    queryFirestoreCollection as defaultQueryFirestoreCollection
} from '../_firebaseServer.js';
import { resolveR2Bucket } from '../_r2Storage.js';
import { TIER_LIMITS, applyQuotaOverrides, normalizeQuotaOverrides } from '../_quotas.js';
import { normalizeAuditLogDoc } from './audit-logs.js';
import { DELETION_COLLECTION } from '../_accountDeletion.js';

function normalizeTimestampMs(raw) {
    if (!raw) return null;
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string') {
        if (/^\d+$/.test(raw.trim())) {
            const num = Number(raw.trim());
            return Number.isFinite(num) ? num : null;
        }
        const parsed = Date.parse(raw);
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
}

function parseClaimsJson(rawAttrs) {
    if (!rawAttrs) return {};
    if (typeof rawAttrs === 'object') return rawAttrs;
    try {
        return JSON.parse(rawAttrs) || {};
    } catch {
        return {};
    }
}

async function measureR2PrefixUsage(bucket, prefix, maxPages = 5) {
    if (!bucket || typeof bucket.list !== 'function') {
        return { bytes: 0, objectCount: 0 };
    }
    let cursor = undefined;
    let bytes = 0;
    let objectCount = 0;
    let pages = 0;
    do {
        const listed = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) }).catch(() => null);
        if (!listed) break;
        const objects = Array.isArray(listed.objects) ? listed.objects : [];
        for (const obj of objects) {
            objectCount += 1;
            bytes += Number(obj?.size) || 0;
        }
        cursor = listed.truncated && listed.cursor ? listed.cursor : undefined;
        pages += 1;
    } while (cursor && pages < maxPages);
    return { bytes, objectCount };
}

async function countUserQuizzes(listFn, uid, env) {
    let total = 0;
    let pageToken = '';
    let pages = 0;
    do {
        const page = await listFn(`users/${uid}/quizzes`, { pageSize: 250, pageToken }, env).catch(() => null);
        if (!page || !Array.isArray(page.docs)) break;
        total += page.docs.length;
        pageToken = page.nextPageToken || '';
        pages += 1;
    } while (pageToken && pages < 4);
    return total;
}

export async function handleAdminUserDetail(req, res, deps = {}) {
    const guard = await guardAdminRequest(req, res, {
        allowedMethod: 'GET',
        requireCsrf: false,
        requireServiceAccount: true,
        rateKey: 'admin_user_detail',
        maxPerMin: 60,
        deps
    });
    if (!guard.ok) return;

    const uid = String(req.query?.uid || '').trim();
    if (!/^[a-zA-Z0-9:_-]{1,128}$/.test(uid)) {
        return res.status(400).json({ error: 'Valid uid query parameter is required.' });
    }

    const env = deps.env || req.env || null;
    const getAuthUserFn = deps.getAuthUser || defaultGetAuthUser;
    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    const listFirestoreCollectionFn = deps.listFirestoreCollection || defaultListFirestoreCollection;
    const r2Bucket = resolveR2Bucket(deps.r2Bucket || req.r2Bucket || env || (typeof process !== 'undefined' ? process.env : null));

    const queryFirestoreCollectionFn = deps.queryFirestoreCollection || defaultQueryFirestoreCollection;

    const fetchUserSystemAuditLogs = async () => {
        try {
            const [byActor, byTarget] = await Promise.all([
                queryFirestoreCollectionFn('systemAuditLogs', {
                    where: [{ field: 'actorUid', op: 'EQUAL', value: uid }],
                    orderBy: { field: 'createdAtMs', direction: 'DESCENDING' },
                    limit: 20
                }, env),
                queryFirestoreCollectionFn('systemAuditLogs', {
                    where: [{ field: 'targetUid', op: 'EQUAL', value: uid }],
                    orderBy: { field: 'createdAtMs', direction: 'DESCENDING' },
                    limit: 20
                }, env)
            ]);
            if (Array.isArray(byActor) || Array.isArray(byTarget)) {
                return { docs: [...(byActor || []), ...(byTarget || [])] };
            }
        } catch {
            // Fall back to recent list scan if composite index is still building
        }
        return listFirestoreCollectionFn('systemAuditLogs', { pageSize: 250, orderBy: 'createdAtMs desc' }, env).catch(() =>
            listFirestoreCollectionFn('systemAuditLogs', { pageSize: 250 }, env).catch(() => ({ docs: [] }))
        );
    };

    try {
        const [authUser, fsUser, pendingDoc, quizCount, r2UserStats, r2StatsPrefix, sysAuditPage, legacyAdminPage] = await Promise.all([
            getAuthUserFn(uid, env).catch(() => null),
            getFirestoreDocFn(`users/${uid}`, env).catch(() => null),
            getFirestoreDocFn(`${DELETION_COLLECTION}/${uid}`, env).catch(() => null),
            countUserQuizzes(listFirestoreCollectionFn, uid, env),
            measureR2PrefixUsage(r2Bucket, `users/${encodeURIComponent(uid)}/`),
            measureR2PrefixUsage(r2Bucket, `stats/quiz/${encodeURIComponent(uid)}/`),
            fetchUserSystemAuditLogs(),
            listFirestoreCollectionFn('adminAuditLogs', { pageSize: 100, orderBy: 'createdAtMs desc' }, env).catch(() =>
                listFirestoreCollectionFn('adminAuditLogs', { pageSize: 100 }, env).catch(() => ({ docs: [] }))
            )
        ]);

        if (!authUser && !fsUser) {
            return res.status(404).json({ error: 'User account not found.' });
        }

        const fs = fsUser || {};
        const au = authUser || {};
        const claims = parseClaimsJson(au.customAttributes);
        const pendingActive = Boolean(pendingDoc && pendingDoc.status === 'pending');
        const pendingDeletionFlag = pendingActive || fs.accountStatus === 'pending_deletion';
        const disabled = Boolean(au.disabled) || fs.status === 'disabled' || pendingDeletionFlag;
        const status = pendingDeletionFlag ? 'pending_deletion' : (disabled ? 'disabled' : 'active');
        const plan = (claims.plan || fs.subscription?.plan || 'free').toLowerCase();
        const role = (claims.role || fs.role || 'user').toLowerCase();

        const baseTier = TIER_LIMITS[plan === 'pro' ? 'pro' : 'free'];
        const quotaOverrides = normalizeQuotaOverrides(fs.quotaOverrides);
        const effTier = applyQuotaOverrides(baseTier, quotaOverrides);
        const effectiveQuota = {
            maxStorageMb: Math.round((effTier.maxStorageBytes / (1024 * 1024)) * 10) / 10,
            maxStorageLabel: effTier.maxStorageLabel,
            maxGenerationsPerWindow: effTier.maxGenerationsPerWindow,
            shortTermMax: effTier.shortTermMax,
            isCustom: Boolean(effTier.hasCustomQuota)
        };

        const providerIds = Array.isArray(au.providerUserInfo)
            ? [...new Set(au.providerUserInfo.map((p) => p?.providerId).filter(Boolean))]
            : [];

        const lastOnlineAtMs = normalizeTimestampMs(fs.lastOnlineAtMs || fs.lastOnlineAt);

        const seenAuditIds = new Set();
        const combinedAudit = [];
        for (const doc of sysAuditPage?.docs || []) {
            const norm = normalizeAuditLogDoc(doc, { legacyAdmin: false });
            if (norm.id) seenAuditIds.add(norm.id);
            combinedAudit.push(norm);
        }
        for (const doc of legacyAdminPage?.docs || []) {
            const norm = normalizeAuditLogDoc(doc, { legacyAdmin: true });
            if (norm.id && seenAuditIds.has(norm.id)) continue;
            if (norm.id) seenAuditIds.add(norm.id);
            combinedAudit.push(norm);
        }

        const recentAuditLogs = combinedAudit
            .filter((entry) => entry && (entry.actorUid === uid || entry.targetUid === uid || entry.targetId === uid))
            .sort((a, b) => (Number(b.createdAtMs) || 0) - (Number(a.createdAtMs) || 0))
            .slice(0, 15);

        return res.status(200).json({
            ok: true,
            user: {
                uid,
                email: au.email || fs.email || null,
                username: fs.username || null,
                displayName: fs.displayName || au.displayName || fs.username || null,
                role,
                status,
                disabled,
                pendingDeletion: pendingDeletionFlag,
                disabledReason: fs.disabledReason || null,
                emailVerified: Boolean(au.emailVerified),
                plan,
                subscriptionStatus: fs.subscription?.status || (plan === 'pro' ? 'active' : 'none'),
                quotaOverrides,
                effectiveQuota,
                migratedFromPuter: fs.migration?.from === 'puter',
                importedQuizCount: Number(fs.migration?.importedQuizCount) || 0,
                createdAt: normalizeTimestampMs(au.createdAt) || normalizeTimestampMs(fs.createdAt),
                lastSignInAt: normalizeTimestampMs(au.lastLoginAt),
                lastActiveAt: normalizeTimestampMs(fs.lastActiveAt),
                lastOnlineAt: lastOnlineAtMs ? new Date(lastOnlineAtMs).toISOString() : null,
                lastOnlineAtMs,
                providerIds
            },
            storage: {
                r2Configured: Boolean(r2Bucket),
                r2Bytes: r2UserStats.bytes + r2StatsPrefix.bytes,
                r2ObjectCount: r2UserStats.objectCount + r2StatsPrefix.objectCount,
                firestoreQuizCount: quizCount
            },
            pendingDeletion: pendingActive ? {
                requestedAt: Number(pendingDoc.requestedAt || 0) || null,
                scheduledDeleteAt: Number(pendingDoc.scheduledDeleteAt || 0) || null,
                expeditedRequested: Boolean(pendingDoc.expeditedRequested),
                expeditedAt: pendingDoc.expeditedAt ? Number(pendingDoc.expeditedAt) : null
            } : null,
            recentAuditLogs
        });
    } catch (err) {
        console.error('[api/admin/user-detail] Error:', err);
        return res.status(500).json({ error: 'Failed to load user details.' });
    }
}

export default async function handler(req, res) {
    return handleAdminUserDetail(req, res);
}
