// api/admin/users.js
// GET /api/admin/users — Paginated, searchable list of Nodal Accounts merged with Auth state.

import { guardAdminRequest } from './_adminGuard.js';
import {
    listAuthUsers as defaultListAuthUsers,
    listFirestoreCollection as defaultListFirestoreCollection,
    getFirestoreDoc as defaultGetFirestoreDoc,
    batchGetFirestoreDocs as defaultBatchGetFirestoreDocs
} from '../_firebaseServer.js';
import {
    TIER_LIMITS,
    applyQuotaOverrides,
    normalizeQuotaOverrides
} from '../_quotas.js';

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

export function mergeAndFilterAdminUsers(authUsers = [], firestoreDocs = [], filters = {}) {
    const fsByUid = new Map();
    for (const doc of firestoreDocs || []) {
        const uid = doc?._id || doc?.uid;
        if (uid) fsByUid.set(uid, doc);
    }

    const pendingByUid = new Map();
    for (const pDoc of filters.pendingDeletions || []) {
        if (!pDoc || pDoc.status !== 'pending') continue;
        const pUid = pDoc.uid || pDoc._id;
        if (pUid) pendingByUid.set(pUid, pDoc);
    }

    const search = String(filters.search || '').trim().toLowerCase();
    const planFilter = String(filters.plan || 'all').trim().toLowerCase();
    const migrationFilter = String(filters.migration || 'all').trim().toLowerCase();
    const statusFilter = String(filters.status || 'all').trim().toLowerCase();
    const roleFilter = String(filters.role || 'all').trim().toLowerCase();

    const merged = [];
    for (const au of authUsers || []) {
        const uid = au?.localId || au?.uid;
        if (!uid) continue;
        const fs = fsByUid.get(uid) || {};
        const pending = pendingByUid.get(uid) || null;
        const claims = parseClaimsJson(au.customAttributes);
        const pendingDeletion = Boolean(pending) || fs.accountStatus === 'pending_deletion';
        const disabled = Boolean(au.disabled) || fs.status === 'disabled' || pendingDeletion;
        const status = pendingDeletion ? 'pending_deletion' : (disabled ? 'disabled' : 'active');
        const plan = (claims.plan || fs.subscription?.plan || 'free').toLowerCase();
        const role = (claims.role || fs.role || 'user').toLowerCase();
        const migratedFromPuter = fs.migration?.from === 'puter';

        const providerIds = Array.isArray(au.providerUserInfo)
            ? au.providerUserInfo.map((p) => p?.providerId).filter(Boolean)
            : [];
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

        const lastOnlineAtMs = normalizeTimestampMs(fs.lastOnlineAtMs || fs.lastOnlineAt);
        const scheduledDeleteAt = Number(pending?.scheduledDeleteAt || fs.scheduledDeleteAt || 0) || null;
        const record = {
            uid,
            email: au.email || fs.email || null,
            username: fs.username || null,
            displayName: fs.displayName || au.displayName || fs.username || null,
            role,
            status,
            disabled,
            pendingDeletion,
            scheduledDeleteAt,
            expeditedDeletion: Boolean(pending?.expeditedRequested),
            disabledReason: fs.disabledReason || null,
            emailVerified: Boolean(au.emailVerified),
            plan,
            subscriptionStatus: fs.subscription?.status || (plan === 'pro' ? 'active' : 'none'),
            quotaOverrides,
            effectiveQuota,
            migratedFromPuter,
            importedQuizCount: Number(fs.migration?.importedQuizCount) || 0,
            createdAt: normalizeTimestampMs(au.createdAt) || normalizeTimestampMs(fs.createdAt),
            lastSignInAt: normalizeTimestampMs(au.lastLoginAt),
            lastActiveAt: normalizeTimestampMs(fs.lastActiveAt),
            lastOnlineAt: lastOnlineAtMs ? new Date(lastOnlineAtMs).toISOString() : null,
            lastOnlineAtMs,
            providerIds
        };

        if (planFilter !== 'all' && record.plan !== planFilter) continue;
        if (roleFilter !== 'all' && record.role !== roleFilter) continue;
        if (migrationFilter === 'puter' && !record.migratedFromPuter) continue;
        if (migrationFilter === 'native' && record.migratedFromPuter) continue;
        if (statusFilter === 'active' && (record.disabled || record.pendingDeletion)) continue;
        if (statusFilter === 'disabled' && !record.disabled) continue;
        if (statusFilter === 'pending_deletion' && !record.pendingDeletion) continue;

        if (search) {
            const haystack = [
                record.uid,
                record.email,
                record.username,
                record.displayName
            ]
                .filter(Boolean)
                .join(' ')
                .toLowerCase();
            if (!haystack.includes(search)) continue;
        }

        merged.push(record);
    }

    return merged;
}

export async function handleAdminUsers(req, res, deps = {}) {
    const guard = await guardAdminRequest(req, res, {
        allowedMethod: 'GET',
        requireCsrf: false,
        requireServiceAccount: true,
        rateKey: 'admin_users',
        maxPerMin: 60,
        deps
    });
    if (!guard.ok) return;

    const listAuthUsersFn = deps.listAuthUsers || defaultListAuthUsers;
    const listFirestoreCollectionFn = deps.listFirestoreCollection || defaultListFirestoreCollection;
    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;

    const query = req.query || {};
    const rawPageSize = Number(query.pageSize);
    const pageSize = Number.isFinite(rawPageSize) ? Math.min(100, Math.max(1, Math.floor(rawPageSize))) : 50;
    const pageToken = String(query.pageToken || '').trim();
    const searchStr = String(query.search || '').trim();
    const planFilter = String(query.plan || 'all').trim().toLowerCase();
    const migrationFilter = String(query.migration || 'all').trim().toLowerCase();
    const statusFilter = String(query.status || 'all').trim().toLowerCase();
    const roleFilter = String(query.role || 'all').trim().toLowerCase();
    const hasActiveFilter = Boolean(
        searchStr ||
        (planFilter && planFilter !== 'all') ||
        (migrationFilter && migrationFilter !== 'all') ||
        (statusFilter && statusFilter !== 'all') ||
        (roleFilter && roleFilter !== 'all')
    );

    try {
        const fetchUsersDocs = async () => {
            const page1 = await listFirestoreCollectionFn('users', { pageSize: 250 }).catch(() => ({ docs: [] }));
            const docs = [...(page1?.docs || [])];
            if (page1?.nextPageToken) {
                const page2 = await listFirestoreCollectionFn('users', {
                    pageSize: 250,
                    pageToken: page1.nextPageToken
                }).catch(() => ({ docs: [] }));
                if (Array.isArray(page2?.docs)) docs.push(...page2.docs);
            }
            return docs;
        };

        const fetchPendingDeletions = async () => {
            const page = await listFirestoreCollectionFn('pendingAccountDeletions', { pageSize: 250 }).catch(() => ({ docs: [] }));
            return Array.isArray(page?.docs) ? page.docs : [];
        };

        let authUsers = [];
        let lastNextPageToken = null;
        let fsDocs = [];
        let pendingDocs = [];

        if (hasActiveFilter && !pageToken) {
            const [, pDocs, firstAuthPage] = await Promise.all([
                fetchUsersDocs().then((docs) => { fsDocs = docs; }),
                fetchPendingDeletions(),
                listAuthUsersFn({ maxResults: 100, nextPageToken: '' })
            ]);
            pendingDocs = pDocs;
            authUsers = Array.isArray(firstAuthPage?.users) ? [...firstAuthPage.users] : [];
            lastNextPageToken = firstAuthPage?.nextPageToken || null;

            let pagesScanned = 1;
            while (lastNextPageToken && pagesScanned < 5 && authUsers.length < 500) {
                const nextAuth = await listAuthUsersFn({
                    maxResults: 100,
                    nextPageToken: lastNextPageToken
                }).catch(() => null);
                if (!nextAuth || !Array.isArray(nextAuth.users) || nextAuth.users.length === 0) break;
                authUsers.push(...nextAuth.users);
                lastNextPageToken = nextAuth.nextPageToken || null;
                pagesScanned += 1;
            }
        } else {
            const [authPage, docs, pDocs] = await Promise.all([
                listAuthUsersFn({ maxResults: pageSize, nextPageToken: pageToken }),
                fetchUsersDocs(),
                fetchPendingDeletions()
            ]);
            authUsers = Array.isArray(authPage?.users) ? authPage.users : [];
            lastNextPageToken = authPage?.nextPageToken || null;
            fsDocs = docs;
            pendingDocs = pDocs;
        }

        const knownIds = new Set(fsDocs.map((d) => d?._id || d?.uid).filter(Boolean));

        const missingUids = authUsers
            .map((u) => u?.localId || u?.uid)
            .filter((uid) => uid && !knownIds.has(uid));

        if (missingUids.length > 0) {
            const batchGetFn = deps.batchGetFirestoreDocs || (!deps.getFirestoreDoc ? defaultBatchGetFirestoreDocs : null);
            if (batchGetFn) {
                const extraDocs = await batchGetFn(missingUids.map((uid) => `users/${uid}`)).catch(() => []);
                extraDocs.forEach((doc) => {
                    if (doc) fsDocs.push(doc);
                });
            } else {
                const extraDocs = await Promise.all(
                    missingUids.slice(0, 100).map((uid) => getFirestoreDocFn(`users/${uid}`).catch(() => null))
                );
                extraDocs.forEach((doc) => {
                    if (doc) fsDocs.push(doc);
                });
            }
        }

        const users = mergeAndFilterAdminUsers(authUsers, fsDocs, {
            search: searchStr,
            plan: planFilter,
            migration: migrationFilter,
            status: statusFilter,
            role: roleFilter,
            pendingDeletions: pendingDocs
        });

        res.status(200).json({
            users,
            nextPageToken: lastNextPageToken,
            totalReturned: users.length
        });
    } catch (err) {
        console.error('[api/admin/users] Error:', err);
        res.status(500).json({ error: 'Failed to load admin user directory.' });
    }
}

export default function handler(req, res) {
    return handleAdminUsers(req, res);
}
