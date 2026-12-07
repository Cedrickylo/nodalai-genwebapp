// api/_quotas.js
// Server-authoritative quota constants, caller tier resolution, generation cooldown evaluation,
// and Firestore cloud storage ledger enforcement.

import {
    verifyIdToken as defaultVerifyIdToken,
    isFirebaseServerConfigured as defaultIsFirebaseServerConfigured,
    getFirestoreDoc as defaultGetFirestoreDoc,
    setFirestoreDoc as defaultSetFirestoreDoc,
    listFirestoreCollection as defaultListFirestoreCollection
} from './_firebaseServer.js';

export const GENERATION_WINDOW_MS = 3 * 60 * 60 * 1000;
export const SHORT_TERM_COOLDOWN_MS = 3 * 60 * 1000;
export const SHORT_TERM_LIMIT = 1;

export const TIER_LIMITS = {
    guest: {
        tier: 'guest',
        label: 'Guest',
        maxGenerationsPerWindow: 1,
        windowMs: GENERATION_WINDOW_MS,
        shortTermMax: 1,
        shortTermMs: SHORT_TERM_COOLDOWN_MS,
        hasCloudStorage: false,
        maxStorageBytes: null,
        maxStorageLabel: null
    },
    free: {
        tier: 'free',
        label: 'Free',
        maxGenerationsPerWindow: 5,
        windowMs: GENERATION_WINDOW_MS,
        shortTermMax: SHORT_TERM_LIMIT,
        shortTermMs: SHORT_TERM_COOLDOWN_MS,
        hasCloudStorage: true,
        maxStorageBytes: 50 * 1024 * 1024,
        maxStorageLabel: '50 MB'
    },
    pro: {
        tier: 'pro',
        label: 'Pro',
        maxGenerationsPerWindow: 25,
        windowMs: GENERATION_WINDOW_MS,
        shortTermMax: SHORT_TERM_LIMIT,
        shortTermMs: SHORT_TERM_COOLDOWN_MS,
        hasCloudStorage: true,
        maxStorageBytes: 250 * 1024 * 1024,
        maxStorageLabel: '250 MB'
    }
};

export const STORAGE_COLLECTIONS = ['quizzes', 'takes', 'liveReports', 'liveJoinedHistory'];

export function formatStorageLimitLabel(mb) {
    const val = Number(mb);
    if (!Number.isFinite(val) || val <= 0) return '0 MB';
    if (val >= 1024) {
        const gb = Math.round((val / 1024) * 100) / 100;
        return `${gb} GB`;
    }
    const clean = Math.round(val * 10) / 10;
    return `${clean} MB`;
}

export function normalizeQuotaOverrides(raw) {
    if (!raw || typeof raw !== 'object') return null;

    let maxStorageMb = null;
    if (raw.maxStorageMb !== undefined && raw.maxStorageMb !== null && raw.maxStorageMb !== '') {
        const num = Number(raw.maxStorageMb);
        if (Number.isFinite(num) && num >= 1 && num <= 10240) {
            maxStorageMb = Math.round(num * 10) / 10;
        }
    }

    let maxGenerationsPerWindow = null;
    if (raw.maxGenerationsPerWindow !== undefined && raw.maxGenerationsPerWindow !== null && raw.maxGenerationsPerWindow !== '') {
        const num = Number(raw.maxGenerationsPerWindow);
        if (Number.isFinite(num) && num >= 1 && num <= 1000) {
            maxGenerationsPerWindow = Math.floor(num);
        }
    }

    let shortTermMax = null;
    if (raw.shortTermMax !== undefined && raw.shortTermMax !== null && raw.shortTermMax !== '') {
        const num = Number(raw.shortTermMax);
        if (Number.isFinite(num) && num >= 1 && num <= 100) {
            shortTermMax = Math.floor(num);
        }
    }

    if (maxStorageMb === null && maxGenerationsPerWindow === null && shortTermMax === null) {
        return null;
    }

    const normalized = {
        maxStorageMb,
        maxGenerationsPerWindow,
        shortTermMax
    };
    if (raw.updatedAt) normalized.updatedAt = raw.updatedAt;
    if (raw.updatedBy) normalized.updatedBy = raw.updatedBy;
    return normalized;
}

export function applyQuotaOverrides(baseTierInfo = TIER_LIMITS.free, rawOverrides = null) {
    const base = baseTierInfo || TIER_LIMITS.free;
    const overrides = normalizeQuotaOverrides(rawOverrides);
    if (!overrides || !base.hasCloudStorage) {
        return {
            ...base,
            hasCustomQuota: false,
            customOverrides: null
        };
    }

    const maxStorageBytes = overrides.maxStorageMb !== null
        ? Math.round(overrides.maxStorageMb * 1024 * 1024)
        : base.maxStorageBytes;
    const maxStorageLabel = overrides.maxStorageMb !== null
        ? formatStorageLimitLabel(overrides.maxStorageMb)
        : base.maxStorageLabel;
    const maxGenerationsPerWindow = overrides.maxGenerationsPerWindow !== null
        ? overrides.maxGenerationsPerWindow
        : base.maxGenerationsPerWindow;
    const shortTermMax = overrides.shortTermMax !== null
        ? overrides.shortTermMax
        : base.shortTermMax;

    return {
        ...base,
        maxStorageBytes,
        maxStorageLabel,
        maxGenerationsPerWindow,
        shortTermMax,
        hasCustomQuota: true,
        customOverrides: overrides
    };
}

export function encodeFirestoreDocId(key) {
    return encodeURIComponent(String(key ?? '')).replace(/\./g, '%2E');
}

export function sanitizeForServerFirestore(value) {
    if (value === undefined) return null;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return null;
    }
}

export function measureUtf8Bytes(val) {
    if (val === null || val === undefined) return 0;
    try {
        const str = typeof val === 'string' ? val : JSON.stringify(val);
        return new TextEncoder().encode(str).length;
    } catch {
        return 0;
    }
}

export async function hashClientIp(ip) {
    const raw = String(ip || 'unknown').trim() || 'unknown';
    const bytes = new TextEncoder().encode(raw);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
        .slice(0, 40);
}

export function getHeaderValue(req, name) {
    if (!req?.headers) return '';
    if (typeof req.headers.get === 'function') {
        return req.headers.get(name) || req.headers.get(name.toLowerCase()) || '';
    }
    return req.headers[name] || req.headers[name.toLowerCase()] || '';
}

/**
 * Resolves the caller's verified identity & plan tier from Authorization Bearer token and Firestore.
 */
export async function resolveCallerQuotaTier(req, deps = {}) {
    const verifyIdTokenFn = deps.verifyIdToken || defaultVerifyIdToken;
    const isFirebaseServerConfiguredFn = deps.isFirebaseServerConfigured || defaultIsFirebaseServerConfigured;
    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;

    const authHeader = getHeaderValue(req, 'authorization');
    if (!String(authHeader).toLowerCase().startsWith('bearer ')) {
        return {
            uid: null,
            tier: 'guest',
            tierInfo: TIER_LIMITS.guest,
            role: 'guest',
            decoded: null
        };
    }

    try {
        const decoded = await verifyIdTokenFn(req, null, { checkRevoked: true });
        const signInProv = String(decoded?.firebase?.sign_in_provider || '').toLowerCase();
        if (!decoded?.uid || signInProv === 'anonymous' || decoded?.isAnonymous) {
            return {
                uid: null,
                tier: 'guest',
                tierInfo: TIER_LIMITS.guest,
                role: 'guest',
                decoded: null
            };
        }

        let plan = String(decoded?.claims?.plan || decoded?.plan || 'free').trim().toLowerCase();
        let userDoc = null;
        if (isFirebaseServerConfiguredFn()) {
            userDoc = await getFirestoreDocFn(`users/${decoded.uid}`).catch(() => null);
            if (plan !== 'pro') {
                const subPlan = String(userDoc?.subscription?.plan || '').trim().toLowerCase();
                if (subPlan === 'pro') plan = 'pro';
            }
        }
        const tier = plan === 'pro' ? 'pro' : 'free';
        const effectiveTierInfo = applyQuotaOverrides(TIER_LIMITS[tier], userDoc?.quotaOverrides);
        return {
            uid: decoded.uid,
            tier,
            tierInfo: effectiveTierInfo,
            role: decoded.role || 'user',
            decoded
        };
    } catch (err) {
        if (err?.revoked === true) {
            throw err;
        }
        return {
            uid: null,
            tier: 'guest',
            tierInfo: TIER_LIMITS.guest,
            role: 'guest',
            decoded: null
        };
    }
}

export function pruneWindowTimestamps(rawList, windowMs = GENERATION_WINDOW_MS, now = Date.now()) {
    if (!Array.isArray(rawList)) return [];
    return rawList
        .map((n) => Number(n))
        .filter((ts) => Number.isFinite(ts) && ts > 0 && (now - ts) < windowMs)
        .sort((a, b) => a - b);
}

export function evaluateGenerationTimestamps(rawList, tierInfo = TIER_LIMITS.guest, now = Date.now()) {
    const windowMs = tierInfo.windowMs || GENERATION_WINDOW_MS;
    const shortTermMs = tierInfo.shortTermMs || SHORT_TERM_COOLDOWN_MS;
    const maxLongTerm = tierInfo.maxGenerationsPerWindow || 1;
    const maxShortTerm = tierInfo.shortTermMax || 1;

    const pruned = pruneWindowTimestamps(rawList, windowMs, now);
    const used = pruned.length;
    const remaining = Math.max(0, maxLongTerm - used);

    const longTermActive = used >= maxLongTerm;
    const longTermNextMs = longTermActive ? Math.max(0, (pruned[0] + windowMs) - now) : 0;

    const recentShort = pruned.filter((ts) => (now - ts) < shortTermMs);
    const shortTermActive = maxLongTerm > maxShortTerm && recentShort.length >= maxShortTerm;
    const shortTermNextMs = shortTermActive ? Math.max(0, (recentShort[0] + shortTermMs) - now) : 0;

    const nextAvailableInMs = Math.max(shortTermNextMs, longTermNextMs);
    const isAllowed = !shortTermActive && !longTermActive;

    return {
        tier: tierInfo.tier,
        label: tierInfo.label,
        timestamps: pruned,
        used,
        remaining,
        maxGenerationsPerWindow: maxLongTerm,
        shortTermMax: maxShortTerm,
        shortTermActive,
        longTermActive,
        isAllowed,
        nextAvailableInMs,
        retryAfterSeconds: nextAvailableInMs > 0 ? Math.max(1, Math.ceil(nextAvailableInMs / 1000)) : 0
    };
}

export function sumLedgerFromDocBytes(docBytes = {}) {
    let totalBytes = 0;
    let quizCount = 0;
    for (const [entryKey, rawVal] of Object.entries(docBytes || {})) {
        const bytes = Number(rawVal);
        if (!Number.isFinite(bytes) || bytes <= 0) continue;
        totalBytes += bytes;
        if (entryKey.startsWith('quizzes/')) {
            quizCount++;
        }
    }
    return { totalBytes, quizCount };
}

/**
 * Recomputes authoritative Firestore storage usage by scanning the user's cloud collections
 * and persisting the result to server-managed `users/{uid}/meta/storageQuota`.
 */
export async function reconcileUserStorageLedger(uid, deps = {}) {
    const listFirestoreCollectionFn = deps.listFirestoreCollection || defaultListFirestoreCollection;
    const setFirestoreDocFn = deps.setFirestoreDoc || defaultSetFirestoreDoc;

    const docBytes = {};
    for (const col of STORAGE_COLLECTIONS) {
        let pageToken = '';
        do {
            const page = await listFirestoreCollectionFn(`users/${uid}/${col}`, {
                pageSize: 100,
                pageToken
            });
            for (const doc of page?.docs || []) {
                if (!doc?._id) continue;
                const clean = { ...doc };
                delete clean._id;
                docBytes[`${col}/${doc._id}`] = measureUtf8Bytes(clean);
            }
            pageToken = page?.nextPageToken || '';
        } while (pageToken);
    }

    const { totalBytes, quizCount } = sumLedgerFromDocBytes(docBytes);
    const ledger = {
        totalBytes,
        quizCount,
        docBytes,
        reconciledAt: Date.now(),
        updatedAt: new Date().toISOString()
    };
    await setFirestoreDocFn(`users/${uid}/meta/storageQuota`, ledger).catch(() => null);
    return ledger;
}

export async function getOrReconcileUserStorageLedger(uid, deps = {}, { forceReconcile = false } = {}) {
    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    if (!forceReconcile) {
        const existing = await getFirestoreDocFn(`users/${uid}/meta/storageQuota`).catch(() => null);
        if (
            existing &&
            typeof existing.totalBytes === 'number' &&
            existing.docBytes &&
            typeof existing.docBytes === 'object'
        ) {
            return {
                totalBytes: Number(existing.totalBytes) || 0,
                quizCount: Number(existing.quizCount) || 0,
                docBytes: { ...existing.docBytes },
                reconciledAt: Number(existing.reconciledAt) || 0
            };
        }
    }
    return reconcileUserStorageLedger(uid, deps);
}

export function formatStorageStatus(ledger = {}, tierInfo = TIER_LIMITS.free) {
    if (!tierInfo.hasCloudStorage || !tierInfo.maxStorageBytes) {
        return null;
    }
    const usedBytes = Math.max(0, Number(ledger?.totalBytes) || 0);
    const maxBytes = tierInfo.maxStorageBytes;
    const quizCount = Math.max(0, Number(ledger?.quizCount) || 0);
    return {
        tier: tierInfo.tier,
        label: tierInfo.label,
        hasCloudStorage: true,
        usedBytes,
        maxBytes,
        maxStorageLabel: tierInfo.maxStorageLabel,
        remainingBytes: Math.max(0, maxBytes - usedBytes),
        percentUsed: maxBytes > 0 ? Math.min(100, Math.round((usedBytes / maxBytes) * 100)) : 100,
        quizCount
    };
}
