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
export const IN_FLIGHT_LOCK_MS = 120_000;
export const CANCEL_ABUSE_WINDOW_MS = 10 * 60 * 1000;
export const CANCEL_ABUSE_MAX = 3;

const localInFlightLocks = new Map();
const localCancelTimestamps = new Map();

export function acquireLocalInFlightLock(key, now = Date.now(), ttlMs = IN_FLIGHT_LOCK_MS) {
    if (!key) return { acquired: true, inFlightUntil: 0 };
    const existing = Number(localInFlightLocks.get(key) || 0);
    if (existing > now) {
        return {
            acquired: false,
            inFlightUntil: existing,
            retryAfterSeconds: Math.max(1, Math.ceil((existing - now) / 1000))
        };
    }
    const inFlightUntil = now + ttlMs;
    localInFlightLocks.set(key, inFlightUntil);
    return { acquired: true, inFlightUntil };
}

export function releaseLocalInFlightLock(key) {
    if (!key) return;
    localInFlightLocks.delete(key);
}

export function evaluateCancelTimestamps(rawList, now = Date.now(), windowMs = CANCEL_ABUSE_WINDOW_MS, maxCancels = CANCEL_ABUSE_MAX) {
    const pruned = pruneWindowTimestamps(rawList, windowMs, now);
    const blocked = pruned.length >= maxCancels;
    const nextMs = blocked ? Math.max(0, (pruned[0] + windowMs) - now) : 0;
    return {
        cancelTimestamps: pruned,
        count: pruned.length,
        maxCancels,
        blocked,
        retryAfterSeconds: nextMs > 0 ? Math.max(1, Math.ceil(nextMs / 1000)) : 0
    };
}

export function evaluateLocalCancelTimestamps(key, now = Date.now()) {
    const raw = key ? (localCancelTimestamps.get(key) || []) : [];
    const res = evaluateCancelTimestamps(raw, now);
    if (key) {
        if (res.cancelTimestamps.length > 0) {
            localCancelTimestamps.set(key, res.cancelTimestamps);
        } else {
            localCancelTimestamps.delete(key);
        }
    }
    return res;
}

export function recordLocalCancelTimestamp(key, now = Date.now()) {
    if (!key) return [];
    const existing = localCancelTimestamps.get(key) || [];
    const pruned = pruneWindowTimestamps([...existing, now], CANCEL_ABUSE_WINDOW_MS, now);
    localCancelTimestamps.set(key, pruned);
    return pruned;
}

export const TIER_LIMITS = {
    guest: {
        tier: 'guest',
        label: 'Guest',
        maxGenerationsPerWindow: 1,
        maxQuestionsPerGeneration: 10,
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
        maxQuestionsPerGeneration: 50,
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
        maxQuestionsPerGeneration: 100,
        windowMs: GENERATION_WINDOW_MS,
        shortTermMax: 5,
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

export function decodeFirestoreDocId(docId) {
    try {
        return decodeURIComponent(String(docId ?? ''));
    } catch {
        return String(docId ?? '');
    }
}

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function stripUnsafeKeys(val, depth = 0) {
    if (depth > 32 || val === null || typeof val !== 'object') return val;
    if (Array.isArray(val)) {
        return val.map((item) => stripUnsafeKeys(item, depth + 1));
    }
    const clean = {};
    for (const [k, v] of Object.entries(val)) {
        if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
        clean[k] = stripUnsafeKeys(v, depth + 1);
    }
    return clean;
}

export function sanitizeForServerFirestore(value) {
    if (value === undefined) return null;
    try {
        return stripUnsafeKeys(JSON.parse(JSON.stringify(value)));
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

export function measureEffectiveDocBytes(doc) {
    if (!doc || typeof doc !== 'object') return 0;
    const clean = { ...doc };
    delete clean._id;
    const firestoreBytes = measureUtf8Bytes(clean);
    if (doc.archivedToR2 === true) {
        const archivedBytes = Number(doc.sizeBytes);
        if (Number.isFinite(archivedBytes) && archivedBytes > 0) {
            return Math.max(firestoreBytes, Math.round(archivedBytes));
        }
    }
    return firestoreBytes;
}

let ephemeralIpHashSecret = null;

function getIpHashSecret() {
    const cfEnv = typeof globalThis !== 'undefined' ? globalThis.__CF_ENV__ : null;
    const procEnv = typeof process !== 'undefined' ? process?.env : null;
    const configured = String(
        cfEnv?.IP_HASH_SECRET ||
        procEnv?.IP_HASH_SECRET ||
        cfEnv?.OTP_SECRET ||
        procEnv?.OTP_SECRET ||
        cfEnv?.ADMIN_OTP_SECRET ||
        procEnv?.ADMIN_OTP_SECRET ||
        cfEnv?.CRON_SECRET ||
        procEnv?.CRON_SECRET ||
        ''
    ).trim();
    if (configured) return configured;

    if (!ephemeralIpHashSecret) {
        const rand = new Uint8Array(32);
        globalThis.crypto.getRandomValues(rand);
        ephemeralIpHashSecret = Array.from(rand, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    return ephemeralIpHashSecret;
}

export async function hashClientIp(ip) {
    const raw = String(ip || 'unknown').trim() || 'unknown';
    const bytes = new TextEncoder().encode(raw);
    const secret = getIpHashSecret();
    const keyBytes = new TextEncoder().encode(secret);
    const cryptoKey = await globalThis.crypto.subtle.importKey(
        'raw',
        keyBytes,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const digest = await globalThis.crypto.subtle.sign('HMAC', cryptoKey, bytes);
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

// Short-lived per-isolate TTL cache for rarely-changing user plan/quotaOverrides docs (45s)
const USER_TIER_CACHE_TTL_MS = 45 * 1000;
const USER_TIER_CACHE_MAX = 500;
const userTierProfileCache = new Map();

export function invalidateUserTierCache(uid = null) {
    if (!uid) {
        userTierProfileCache.clear();
        return;
    }
    userTierProfileCache.delete(String(uid));
}

/**
 * Resolves the caller's verified identity & plan tier from Authorization Bearer token and Firestore.
 * Accepts optional pre-verified `deps.decoded` to avoid duplicate Identity Toolkit lookups.
 */
export async function resolveCallerQuotaTier(req, deps = {}) {
    const verifyIdTokenFn = deps.verifyIdToken || defaultVerifyIdToken;
    const isFirebaseServerConfiguredFn = deps.isFirebaseServerConfigured || defaultIsFirebaseServerConfigured;
    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    const useTierCache = !deps.getFirestoreDoc && deps.bypassCache !== true;

    const authHeader = getHeaderValue(req, 'authorization');
    if (!deps.decoded && !String(authHeader).toLowerCase().startsWith('bearer ')) {
        return {
            uid: null,
            tier: 'guest',
            tierInfo: TIER_LIMITS.guest,
            role: 'guest',
            decoded: null
        };
    }

    try {
        const decoded = deps.decoded || await verifyIdTokenFn(req, null, { checkRevoked: true });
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
            const now = Date.now();
            const cached = useTierCache ? userTierProfileCache.get(decoded.uid) : null;
            if (cached && cached.expiresAt > now) {
                userDoc = cached.doc;
            } else {
                userDoc = await getFirestoreDocFn(`users/${decoded.uid}`).catch(() => null);
                if (useTierCache) {
                    if (userTierProfileCache.size >= USER_TIER_CACHE_MAX) {
                        const firstKey = userTierProfileCache.keys().next().value;
                        if (firstKey) userTierProfileCache.delete(firstKey);
                    }
                    userTierProfileCache.set(decoded.uid, { doc: userDoc, expiresAt: now + USER_TIER_CACHE_TTL_MS });
                }
            }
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
    const colPages = await Promise.all(
        STORAGE_COLLECTIONS.map(async (col) => {
            const docs = [];
            let pageToken = '';
            do {
                const page = await listFirestoreCollectionFn(`users/${uid}/${col}`, {
                    pageSize: 100,
                    pageToken
                });
                if (Array.isArray(page?.docs)) docs.push(...page.docs);
                pageToken = page?.nextPageToken || '';
            } while (pageToken);
            return { col, docs };
        })
    );
    for (const { col, docs } of colPages) {
        for (const doc of docs) {
            if (!doc?._id) continue;
            docBytes[`${col}/${doc._id}`] = measureEffectiveDocBytes(doc);
        }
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

/**
 * Recomputes authoritative Firestore storage usage and returns a per-file breakdown
 * sorted from largest to smallest, totaling identically to `ledger.totalBytes`.
 */
export async function buildUserStorageBreakdown(uid, deps = {}) {
    const listFirestoreCollectionFn = deps.listFirestoreCollection || defaultListFirestoreCollection;
    const setFirestoreDocFn = deps.setFirestoreDoc || defaultSetFirestoreDoc;

    const docBytes = {};
    const items = [];
    const quizTitleByDocId = new Map();

    // Fetch all 4 storage collections concurrently instead of sequentially
    const colResults = await Promise.all(
        STORAGE_COLLECTIONS.map(async (col) => {
            const docs = [];
            let pageToken = '';
            do {
                const page = await listFirestoreCollectionFn(`users/${uid}/${col}`, {
                    pageSize: 100,
                    pageToken
                });
                if (Array.isArray(page?.docs)) docs.push(...page.docs);
                pageToken = page?.nextPageToken || '';
            } while (pageToken);
            return { col, docs };
        })
    );
    colResults.sort((a, b) => STORAGE_COLLECTIONS.indexOf(a.col) - STORAGE_COLLECTIONS.indexOf(b.col));

    for (const { col, docs } of colResults) {
        for (const doc of docs) {
                if (!doc?._id) continue;
                const bytes = measureEffectiveDocBytes(doc);
                if (!Number.isFinite(bytes) || bytes <= 0) continue;

                const entryKey = `${col}/${doc._id}`;
                docBytes[entryKey] = bytes;

                const decodedId = decodeFirestoreDocId(doc._id);
                if (col === 'quizzes') {
                    const quizKey = String(doc._quizKey || decodedId);
                    const title = String(doc.fileName || doc.title || doc._quizKey || decodedId);
                    quizTitleByDocId.set(doc._id, title);
                    const qCount = Array.isArray(doc.questions) ? doc.questions.length : null;
                    items.push({
                        id: entryKey,
                        collection: col,
                        docId: doc._id,
                        category: 'quiz',
                        categoryLabel: 'Quiz',
                        quizKey,
                        name: title,
                        subtitle: qCount !== null ? `${qCount} question${qCount === 1 ? '' : 's'}` : 'Saved quiz',
                        updatedAt: doc.updatedAt || doc.timestamp || null,
                        bytes
                    });
                } else if (col === 'takes') {
                    const quizKey = String(doc._quizKey || decodedId);
                    const baseTitle = quizTitleByDocId.get(doc._id) || String(doc._quizKey || decodedId);
                    const takeCount = Array.isArray(doc.items) ? doc.items.length : 0;
                    items.push({
                        id: entryKey,
                        collection: col,
                        docId: doc._id,
                        category: 'takes',
                        categoryLabel: 'Retake History',
                        quizKey,
                        name: `${baseTitle} — Retake History`,
                        subtitle: `${takeCount} recorded take${takeCount === 1 ? '' : 's'}`,
                        updatedAt: doc.updatedAt || null,
                        bytes
                    });
                } else if (col === 'liveReports') {
                    const name = String(doc.quizTitle || doc.fileName || (doc.roomCode ? `Live Room ${doc.roomCode}` : decodedId));
                    const parts = [
                        doc.roomCode ? `Room ${doc.roomCode}` : '',
                        typeof doc.playerCount === 'number' ? `${doc.playerCount} player${doc.playerCount === 1 ? '' : 's'}` : ''
                    ].filter(Boolean);
                    items.push({
                        id: entryKey,
                        collection: col,
                        docId: doc._id,
                        category: 'liveReport',
                        categoryLabel: 'Hosted Live Report',
                        name,
                        subtitle: parts.length > 0 ? parts.join(' • ') : 'Hosted live quiz report',
                        updatedAt: doc.archivedAt || doc.endedAt || doc.createdAt || null,
                        bytes
                    });
                } else if (col === 'liveJoinedHistory') {
                    const name = String(doc.quizTitle || doc.fileName || (doc.roomCode ? `Live Room ${doc.roomCode}` : decodedId));
                    const parts = [
                        doc.roomCode ? `Room ${doc.roomCode}` : '',
                        typeof doc.totalQuestions === 'number' && doc.totalQuestions > 0
                            ? `${doc.totalQuestions} question${doc.totalQuestions === 1 ? '' : 's'}`
                            : ''
                    ].filter(Boolean);
                    items.push({
                        id: entryKey,
                        collection: col,
                        docId: doc._id,
                        category: 'liveJoined',
                        categoryLabel: 'Joined Live Quiz',
                        name,
                        subtitle: parts.length > 0 ? parts.join(' • ') : 'Joined live quiz record',
                        updatedAt: doc.savedAt || doc.endedAt || doc.createdAt || null,
                        bytes
                    });
                }
        }
    }

    items.sort((a, b) => (b.bytes - a.bytes) || a.name.localeCompare(b.name));

    const { totalBytes, quizCount } = sumLedgerFromDocBytes(docBytes);
    const ledger = {
        totalBytes,
        quizCount,
        docBytes,
        reconciledAt: Date.now(),
        updatedAt: new Date().toISOString()
    };
    await setFirestoreDocFn(`users/${uid}/meta/storageQuota`, ledger).catch(() => null);
    return { ledger, items };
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
