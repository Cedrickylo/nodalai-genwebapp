// scripts/adapters/firebaseAdapter.js
// Adapter backed by Firebase Auth + Cloud Firestore (+ Anonymous Auth for Stage 3 guests).

import {
    FIREBASE_SDK_VERSION,
    isFirebaseConfigured,
    loadFirebaseConfig,
    getFirebaseConfig,
    getFirebaseAuth,
    getFirebaseFirestore,
    getFirebaseFirestoreModule
} from '../firebaseConfig.js';
import { state } from '../state.js';
import {
    isAppOnline,
    reportNetworkFailure,
    reportR2Status,
    isLikelyNetworkError,
    LAZY_LOAD_TIMEOUT_MS
} from '../networkStatus.js';

function createOfflineError(opName = 'firestore') {
    const err = new Error(`Offline: skipped ${opName} while servers are unreachable.`);
    err.code = 'unavailable';
    err.isOffline = true;
    return err;
}

function assertOnlineForCloud(opName = 'firestore') {
    if (!isAppOnline()) {
        throw createOfflineError(opName);
    }
}

function decodeJwtPayloadClaimsSafe(tokenStr) {
    try {
        if (!tokenStr || typeof tokenStr !== 'string') return null;
        const parts = tokenStr.split('.');
        if (parts.length < 2) return null;
        const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
        const decoded = atob(padded);
        const parsed = JSON.parse(decoded);
        return (parsed && typeof parsed === 'object') ? parsed : null;
    } catch {
        return null;
    }
}

function applyServerQuotaPayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.storage !== undefined || payload.generation !== undefined) {
        state.serverQuota = {
            ...(state.serverQuota && typeof state.serverQuota === 'object' ? state.serverQuota : {}),
            ...(payload.tier ? { tier: payload.tier } : {}),
            ...(payload.label ? { label: payload.label } : {}),
            ...(typeof payload.hasCloudStorage === 'boolean' ? { hasCloudStorage: payload.hasCloudStorage } : {}),
            ...(payload.storage !== undefined ? { storage: payload.storage } : {}),
            ...(payload.generation !== undefined ? { generation: payload.generation } : {}),
            updatedAt: Date.now()
        };
    }
}

let pendingUserOtpPromise = null;

async function ensureUserOtpSession(adapter) {
    if (pendingUserOtpPromise) return pendingUserOtpPromise;
    pendingUserOtpPromise = (async () => {
        const user = adapter.getCurrentUserSync?.();
        const email = user?.email || '';
        if (!email) {
            throw Object.assign(new Error('Email OTP verification is required to continue.'), {
                status: 403,
                code: 'USER_OTP_REQUIRED'
            });
        }
        const { promptOtpVerification } = await import('../authOtp.js');
        await promptOtpVerification({
            email,
            securityAction: 'login',
            getIdToken: () => adapter.getIdToken(true)
        });
    })().finally(() => {
        pendingUserOtpPromise = null;
    });
    return pendingUserOtpPromise;
}

async function callCloudSyncApi(adapter, method = 'POST', body = null, { requireAuth = true, query = '', timeoutMs = LAZY_LOAD_TIMEOUT_MS, reportFailure = true, _otpRetried = false } = {}) {
    assertOnlineForCloud('cloud-sync');
    const token = await adapter.getIdToken().catch(() => null);
    if (requireAuth && !token) {
        throw Object.assign(new Error('Valid Firebase session required for cloud storage sync.'), {
            status: 401,
            code: 'unauthenticated'
        });
    }
    const headers = {
        'Content-Type': 'application/json',
        'x-csrf-token': 'nodal-cloud-sync'
    };
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }
    const url = `/api/cloud-sync${query || ''}`;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const opts = {
        method,
        credentials: 'same-origin',
        headers,
        ...(controller ? { signal: controller.signal } : {})
    };
    if (body !== null && method !== 'GET') {
        opts.body = JSON.stringify(body);
    }
    let response;
    try {
        response = await fetch(url, opts);
    } catch (fetchErr) {
        if (fetchErr?.name === 'AbortError') {
            const timeoutErr = new Error(`Cloud sync request timed out after ${timeoutMs}ms.`);
            timeoutErr.isTimeout = true;
            if (reportFailure) {
                reportNetworkFailure('firebase', 'timeout');
            }
            throw timeoutErr;
        }
        if (reportFailure && isLikelyNetworkError(fetchErr)) {
            reportNetworkFailure('firebase', 'request_failed');
        }
        throw fetchErr;
    } finally {
        if (timer !== null) clearTimeout(timer);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        if (response.status === 403 && data?.code === 'USER_OTP_REQUIRED' && !_otpRetried && typeof document !== 'undefined') {
            await ensureUserOtpSession(adapter);
            return callCloudSyncApi(adapter, method, body, {
                requireAuth,
                query,
                timeoutMs,
                reportFailure,
                _otpRetried: true
            });
        }
        const err = new Error(data?.message || data?.error || `Cloud sync failed (${response.status})`);
        err.status = response.status;
        if (data?.code) err.code = data.code;
        if (data?.tier) err.tier = data.tier;
        if (data?.label) err.label = data.label;
        if (data?.usedBytes !== undefined) err.usedBytes = data.usedBytes;
        if (data?.projectedBytes !== undefined) err.projectedBytes = data.projectedBytes;
        if (data?.maxBytes !== undefined) err.maxBytes = data.maxBytes;
        if (data?.maxStorageLabel !== undefined) err.maxStorageLabel = data.maxStorageLabel;
        if (data?.retryAfter !== undefined) err.retryAfter = data.retryAfter;
        if (response.status === 413 || data?.code === 'STORAGE_QUOTA_EXCEEDED') {
            applyServerQuotaPayload({
                tier: data?.tier,
                label: data?.label,
                hasCloudStorage: true,
                storage: {
                    tier: data?.tier || 'free',
                    label: data?.label || 'Free',
                    hasCloudStorage: true,
                    usedBytes: Number(data?.usedBytes) || 0,
                    maxBytes: Number(data?.maxBytes) || (50 * 1024 * 1024),
                    maxStorageLabel: data?.maxStorageLabel || '50 MB',
                    remainingBytes: Math.max(0, (Number(data?.maxBytes) || (50 * 1024 * 1024)) - (Number(data?.usedBytes) || 0)),
                    percentUsed: data?.maxBytes ? Math.min(100, Math.round(((Number(data?.usedBytes) || 0) / Number(data.maxBytes)) * 100)) : 100
                }
            });
        }
        throw err;
    }
    applyServerQuotaPayload(data);
    return data;
}

export const USERNAME_REGEX = /^[a-z0-9][a-z0-9_]{2,23}$/;
const RESERVED_USERNAMES = new Set([
    'admin', 'nodal', 'nodalai', 'support', 'system', 'root', 'staff', 'moderator', 'official', 'guest'
]);

export function normalizeUsername(raw) {
    return String(raw ?? '').trim().replace(/^@+/, '').toLowerCase();
}

export function validateUsername(raw) {
    const normalized = normalizeUsername(raw);
    if (!normalized) {
        return { valid: false, normalized: '', error: 'Username cannot be empty.' };
    }
    if (!USERNAME_REGEX.test(normalized)) {
        return {
            valid: false,
            normalized,
            error: 'Username must be 3–24 characters, start with a letter or number, and contain only lowercase letters, numbers, or underscores.'
        };
    }
    if (RESERVED_USERNAMES.has(normalized)) {
        return { valid: false, normalized, error: 'This username is reserved. Please choose another.' };
    }
    return { valid: true, normalized };
}

export function validateChangePasswordInputs(oldPassword, newPassword, confirmPassword) {
    const oldVal = String(oldPassword ?? '');
    const newVal = String(newPassword ?? '');
    const confirmVal = String(confirmPassword ?? '');

    if (!oldVal) {
        return {
            valid: false,
            field: 'old',
            title: 'Current Password Required',
            error: 'Please enter your current password.'
        };
    }
    if (!newVal) {
        return {
            valid: false,
            field: 'new',
            title: 'New Password Required',
            error: 'Please enter a new password.'
        };
    }
    if (newVal.length < 8) {
        return {
            valid: false,
            field: 'new',
            title: 'Weak Password',
            error: 'New password must be at least 8 characters long.'
        };
    }
    if (!confirmVal) {
        return {
            valid: false,
            field: 'confirm',
            title: 'Confirmation Required',
            error: 'Please confirm your new password.'
        };
    }
    if (newVal !== confirmVal) {
        return {
            valid: false,
            field: 'confirm',
            title: 'Passwords Do Not Match',
            error: 'New password and confirmation do not match.'
        };
    }
    if (newVal === oldVal) {
        return {
            valid: false,
            field: 'new',
            title: 'Choose a Different Password',
            error: 'New password must be different from your current password.'
        };
    }
    return { valid: true };
}

export function validateAddPasswordInputs(newPassword, confirmPassword) {
    const newVal = String(newPassword ?? '');
    const confirmVal = String(confirmPassword ?? '');

    if (!newVal) {
        return {
            valid: false,
            field: 'new',
            title: 'Password Required',
            error: 'Please enter a password.'
        };
    }
    if (newVal.length < 8) {
        return {
            valid: false,
            field: 'new',
            title: 'Weak Password',
            error: 'Password must be at least 8 characters long.'
        };
    }
    if (!confirmVal) {
        return {
            valid: false,
            field: 'confirm',
            title: 'Confirmation Required',
            error: 'Please confirm your password.'
        };
    }
    if (newVal !== confirmVal) {
        return {
            valid: false,
            field: 'confirm',
            title: 'Passwords Do Not Match',
            error: 'Password and confirmation do not match.'
        };
    }
    return { valid: true };
}

function decodeFirestoreRestValue(fv) {
    if (!fv || typeof fv !== 'object') return null;
    if ('nullValue' in fv) return null;
    if ('booleanValue' in fv) return Boolean(fv.booleanValue);
    if ('integerValue' in fv) return Number(fv.integerValue);
    if ('doubleValue' in fv) return Number(fv.doubleValue);
    if ('stringValue' in fv) return fv.stringValue;
    if ('timestampValue' in fv) return fv.timestampValue;
    if ('arrayValue' in fv) {
        return (fv.arrayValue?.values || []).map((v) => decodeFirestoreRestValue(v));
    }
    if ('mapValue' in fv) {
        const obj = {};
        const fields = fv.mapValue?.fields || {};
        for (const [k, v] of Object.entries(fields)) {
            obj[k] = decodeFirestoreRestValue(v);
        }
        return obj;
    }
    return null;
}

let cachedAuthModule = null;
let cachedFirestoreModule = null;
let currentFirebaseUser = null;
let firebaseAuthStateResolved = false;
let cachedClaims = { role: 'user', plan: 'free' };
let cachedProfile = { username: null, displayName: null };
const FIREBASE_PROFILE_CACHE_KEY = 'nodal_firebase_profile_cache_v1';

function readCachedFirebaseProfile(uid = null) {
    if (typeof localStorage === 'undefined') return null;
    try {
        const raw = localStorage.getItem(FIREBASE_PROFILE_CACHE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed && parsed.uid && (!uid || parsed.uid === uid)) {
            return {
                uid: parsed.uid,
                email: parsed.email || null,
                username: parsed.username || null,
                displayName: parsed.displayName || null
            };
        }
    } catch {}
    return null;
}

function writeCachedFirebaseProfile(uid, profile) {
    if (!uid || typeof localStorage === 'undefined') return;
    try {
        localStorage.setItem(FIREBASE_PROFILE_CACHE_KEY, JSON.stringify({
            uid,
            email: profile?.email || currentFirebaseUser?.email || null,
            username: profile?.username || null,
            displayName: profile?.displayName || null,
            updatedAt: Date.now()
        }));
    } catch {}
}

function readPersistedFirebaseAuthUser() {
    if (typeof localStorage === 'undefined') return null;
    try {
        const cfg = getFirebaseConfig?.();
        const preferredKey = cfg?.apiKey ? `firebase:authUser:${cfg.apiKey}:[DEFAULT]` : null;
        let raw = preferredKey ? localStorage.getItem(preferredKey) : null;
        if (!raw) {
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && k.startsWith('firebase:authUser:') && k.endsWith(':[DEFAULT]')) {
                    raw = localStorage.getItem(k);
                    if (raw) break;
                }
            }
        }
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.uid && !parsed.isAnonymous) {
                return {
                    uid: parsed.uid,
                    email: parsed.email || null,
                    displayName: parsed.displayName || null,
                    emailVerified: Boolean(parsed.emailVerified),
                    providerData: Array.isArray(parsed.providerData) ? parsed.providerData : [],
                    isAnonymous: false
                };
            }
        }
        // Fallback if Firebase used indexedDB persistence and CDN modules aren't cached offline
        const prof = readCachedFirebaseProfile(null);
        if (prof && prof.uid) {
            return {
                uid: prof.uid,
                email: prof.email || null,
                displayName: prof.displayName || prof.username || null,
                emailVerified: true,
                providerData: [],
                isAnonymous: false
            };
        }
    } catch {}
    return null;
}

function clearCachedFirebaseProfile() {
    if (typeof localStorage === 'undefined') return;
    try {
        localStorage.removeItem(FIREBASE_PROFILE_CACHE_KEY);
    } catch {}
}

export function encodeFirestoreDocId(key) {
    return encodeURIComponent(String(key ?? '')).replace(/\./g, '%2E');
}

export function decodeFirestoreDocId(id) {
    try {
        return decodeURIComponent(String(id ?? '').replace(/%2E/gi, '.'));
    } catch {
        return String(id ?? '');
    }
}

export function sanitizeForFirestore(value) {
    if (value === undefined) return null;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return null;
    }
}

const PROTO_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const STRIPPED_IMPORT_META_KEYS = new Set(['id', 'role', 'plan', 'tier', 'isAdmin', 'admin', 'authToken', 'idToken', 'token', 'password', 'otp']);

function sanitizeLiveImportValue(value, depth = 0) {
    if (depth > 16 || value === undefined || value === null) return null;
    const t = typeof value;
    if (t === 'string' || t === 'boolean') return value;
    if (t === 'number') return Number.isFinite(value) ? value : null;
    if (Array.isArray(value)) {
        return value.slice(0, 500).map((item) => sanitizeLiveImportValue(item, depth + 1));
    }
    if (t === 'object') {
        const out = {};
        for (const key of Object.keys(value)) {
            if (PROTO_POLLUTION_KEYS.has(key)) continue;
            const child = value[key];
            if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue;
            out[key] = sanitizeLiveImportValue(child, depth + 1);
        }
        return out;
    }
    return null;
}

export function chunkArray(arr, size = 400) {
    if (!Array.isArray(arr) || arr.length === 0) return [];
    const safeSize = Math.max(1, Number(size) || 400);
    const chunks = [];
    for (let i = 0; i < arr.length; i += safeSize) {
        chunks.push(arr.slice(i, i + safeSize));
    }
    return chunks;
}

const SYNC_VOLATILE_KEYS = new Set(['syncedAt', 'updatedAt', '_quizKey']);

function normalizeForSyncSignature(value) {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map((item) => (item === undefined ? null : normalizeForSyncSignature(item)));
    }
    const sorted = {};
    const keys = Object.keys(value).sort();
    for (const key of keys) {
        if (SYNC_VOLATILE_KEYS.has(key)) continue;
        const val = value[key];
        if (val === undefined) continue;
        sorted[key] = normalizeForSyncSignature(val);
    }
    return sorted;
}

export function canonicalSyncSignature(value) {
    if (value === undefined) return '';
    try {
        return JSON.stringify(normalizeForSyncSignature(value));
    } catch {
        return '';
    }
}

export function computeFirebaseSyncDiff({
    cloudItems = {},
    cloudTakes = {},
    cloudDeletedMap = {},
    mergedItems = {},
    mergedTakes = {},
    localDeletedMap = {}
} = {}) {
    const safeCloudItems = cloudItems && typeof cloudItems === 'object' ? cloudItems : {};
    const safeCloudTakes = cloudTakes && typeof cloudTakes === 'object' ? cloudTakes : {};
    const safeCloudDeleted = cloudDeletedMap && typeof cloudDeletedMap === 'object' ? cloudDeletedMap : {};
    const safeMergedItems = mergedItems && typeof mergedItems === 'object' ? mergedItems : {};
    const safeMergedTakes = mergedTakes && typeof mergedTakes === 'object' ? mergedTakes : {};
    const safeLocalDeleted = localDeletedMap && typeof localDeletedMap === 'object' ? localDeletedMap : {};

    const dirtyItems = {};
    for (const [key, item] of Object.entries(safeMergedItems)) {
        if (!item || typeof item !== 'object') continue;
        const cloudEntry = safeCloudItems[key];
        if (!cloudEntry || canonicalSyncSignature(item) !== canonicalSyncSignature(cloudEntry)) {
            dirtyItems[key] = item;
        }
    }

    const dirtyTakes = {};
    for (const [key, takesArr] of Object.entries(safeMergedTakes)) {
        if (!Array.isArray(takesArr) || takesArr.length === 0) continue;
        const cloudArr = Array.isArray(safeCloudTakes[key]) ? safeCloudTakes[key] : null;
        if (!cloudArr || canonicalSyncSignature(takesArr) !== canonicalSyncSignature(cloudArr)) {
            dirtyTakes[key] = takesArr;
        }
    }

    const deletedKeysChanged = canonicalSyncSignature(safeLocalDeleted) !== canonicalSyncSignature(safeCloudDeleted);

    const deleteKeys = [];
    for (const delKey of Object.keys(safeLocalDeleted)) {
        if (delKey in safeMergedItems) continue;
        if ((delKey in safeCloudItems) || (delKey in safeCloudTakes)) {
            deleteKeys.push(delKey);
        }
    }

    const hasChanges = (
        Object.keys(dirtyItems).length > 0 ||
        Object.keys(dirtyTakes).length > 0 ||
        deletedKeysChanged ||
        deleteKeys.length > 0
    );

    return {
        dirtyItems,
        dirtyTakes,
        deletedKeysChanged,
        deleteKeys,
        hasChanges
    };
}

export function mergeTakeArraysIdempotent(existingTakes = [], incomingTakes = []) {
    const byKey = new Map();
    const ingest = (list) => {
        if (!Array.isArray(list)) return;
        for (const item of list) {
            if (!item || typeof item !== 'object') continue;
            const dedupKey = item.attemptId
                || item.id
                || (item.timestamp !== undefined
                    ? `ts:${item.timestamp}:${item.score ?? ''}:${item.total ?? item.totalQuestions ?? ''}`
                    : JSON.stringify(item));
            if (!byKey.has(dedupKey)) {
                byKey.set(dedupKey, item);
            }
        }
    };
    ingest(existingTakes);
    ingest(incomingTakes);
    return Array.from(byKey.values()).sort((a, b) => (a?.timestamp || 0) - (b?.timestamp || 0));
}

export function formatFirebaseAuthError(err) {
    const code = err?.code || '';
    switch (code) {
        case 'firebase/not-configured':
            return 'Nodal Account sign-in is not configured on this environment yet.';
        case 'auth/invalid-credential':
        case 'auth/wrong-password':
        case 'auth/user-not-found':
            return 'Incorrect email or password. Please check your credentials and try again.';
        case 'auth/email-already-in-use':
            return 'An account with this email already exists. Try signing in instead.';
        case 'auth/weak-password':
            return 'Password must be at least 8 characters long.';
        case 'auth/invalid-email':
            return 'Please enter a valid email address.';
        case 'auth/popup-closed-by-user':
        case 'auth/cancelled-popup-request':
            return 'Sign-in window was closed before completing.';
        case 'auth/popup-blocked':
            return 'Sign-in popup was blocked by your browser. Please allow popups and retry.';
        case 'auth/too-many-requests':
            return 'Too many failed attempts. Please wait a moment and try again.';
        case 'auth/network-request-failed':
            return 'Network error while reaching authentication servers. Please check your connection.';
        case 'auth/user-disabled':
            return 'This account is currently disabled (or scheduled for deletion). If you requested deletion, check your email for the link to cancel the 30-day countdown.';
        case 'auth/requires-recent-login':
            return 'For security, please verify your identity or sign in again before completing this change.';
        case 'auth/provider-already-linked':
            return 'This sign-in method is already linked to your account.';
        case 'auth/credential-already-in-use':
            return 'This sign-in account is already linked to another Nodal Account.';
        case 'auth/cannot-unlink-only-provider':
            return 'Add a password or link another sign-in method first before unlinking your only sign-in provider.';
        case 'auth/no-such-provider':
            return 'That sign-in method is not currently linked to this account.';
        case 'auth/account-exists-with-different-credential':
            return 'An account already exists with this email using a different sign-in method. Sign in with your existing method first, then link this provider from your Account page.';
        case 'auth/user-token-expired':
            return 'Your session expired after an account update. Please sign in again with your new email.';
        case 'auth/operation-not-allowed':
            return 'This email action is currently unavailable.';
        case 'auth/email-change-needs-verification':
            return 'Please verify your new email address using the link sent to your inbox.';
        case 'username/already-taken':
            return 'That username is already taken. Please choose a different one.';
        case 'username/invalid':
            return 'Username must be 3–24 characters using letters, numbers, or underscores.';
        default:
            return err?.message || 'Authentication failed. Please try again.';
    }
}

function formatByteSize(bytes) {
    if (!bytes || bytes <= 0) return '0 KB';
    const kb = bytes / 1024;
    if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
    return `${(kb / 1024).toFixed(2)} MB`;
}

async function authMod() {
    if (!cachedAuthModule) {
        cachedAuthModule = await import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-auth.js`);
    }
    return cachedAuthModule;
}

const hydratedR2LiveReportCache = new Map();
const hydratedR2LiveJoinedCache = new Map();
const hydratedR2SoloQuizCache = new Map();
const hydratedR2SoloTakesCache = new Map();

function setBoundedMapEntry(map, key, value, maxSize = 200) {
    map.set(key, value);
    if (map.size > maxSize) {
        const firstKey = map.keys().next().value;
        if (firstKey !== undefined) map.delete(firstKey);
    }
}

async function fsMod() {
    if (!cachedFirestoreModule) {
        cachedFirestoreModule = await getFirebaseFirestoreModule();
    }
    return cachedFirestoreModule;
}

const OAUTH_PROVIDER_MAP = {
    google: { id: 'google.com', label: 'Google' },
    github: { id: 'github.com', label: 'GitHub' },
    microsoft: { id: 'microsoft.com', label: 'Microsoft' }
};

function buildOAuthProviderInstance(providerKey, authExports, loginHintEmail = '') {
    const key = String(providerKey || '').trim().toLowerCase();
    const meta = OAUTH_PROVIDER_MAP[key];
    if (!meta) {
        throw Object.assign(new Error(`Unsupported sign-in provider: ${providerKey}`), { code: 'auth/operation-not-allowed' });
    }
    let provider = null;
    if (key === 'google') {
        const { GoogleAuthProvider } = authExports;
        provider = new GoogleAuthProvider();
        provider.setCustomParameters({
            prompt: 'select_account',
            ...(loginHintEmail ? { login_hint: loginHintEmail } : {})
        });
    } else if (key === 'github') {
        const { GithubAuthProvider } = authExports;
        provider = new GithubAuthProvider();
        provider.addScope('user:email');
    } else if (key === 'microsoft') {
        const { OAuthProvider } = authExports;
        provider = new OAuthProvider('microsoft.com');
        provider.setCustomParameters({
            prompt: 'select_account',
            ...(loginHintEmail ? { login_hint: loginHintEmail } : {})
        });
    }
    return { providerId: meta.id, label: meta.label, provider };
}

function normalizeFirebaseUser(user, claims = cachedClaims, profile = cachedProfile) {
    if (!user) return null;
    const providerList = Array.isArray(user.providerData) ? user.providerData : [];
    const providerIds = providerList.map((p) => p?.providerId).filter(Boolean);
    const googleProviderData = providerList.find((p) => p?.providerId === 'google.com') || null;
    const githubProviderData = providerList.find((p) => p?.providerId === 'github.com') || null;
    const microsoftProviderData = providerList.find((p) => p?.providerId === 'microsoft.com') || null;
    const fallbackName = user.email ? user.email.split('@')[0] : 'Nodal User';
    return {
        uid: user.uid,
        email: user.email || null,
        username: profile?.username || null,
        displayName: profile?.displayName || user.displayName || profile?.username || fallbackName,
        provider: 'firebase',
        emailVerified: Boolean(user.emailVerified),
        isAnonymous: Boolean(user.isAnonymous),
        providerIds,
        hasPasswordProvider: providerIds.includes('password'),
        hasGoogleProvider: Boolean(googleProviderData),
        googleEmail: googleProviderData?.email || null,
        hasGithubProvider: Boolean(githubProviderData),
        githubEmail: githubProviderData?.email || null,
        hasMicrosoftProvider: Boolean(microsoftProviderData),
        microsoftEmail: microsoftProviderData?.email || null,
        hasAnyOAuthProvider: Boolean(googleProviderData || githubProviderData || microsoftProviderData),
        role: claims?.role || 'user',
        plan: claims?.plan || 'free',
        raw: user
    };
}

function buildBaseUsername(user) {
    const raw = (user?.email ? user.email.split('@')[0] : '') || user?.displayName || 'nodaluser';
    let cleaned = raw.toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
    if (!cleaned || !/^[a-z0-9]/.test(cleaned)) {
        cleaned = `u${cleaned}`;
    }
    cleaned = cleaned.slice(0, 18).replace(/_+$/g, '');
    while (cleaned.length < 3) {
        cleaned += '0';
    }
    if (RESERVED_USERNAMES.has(cleaned)) {
        cleaned = `${cleaned}_u`;
    }
    return cleaned;
}

export const firebaseAdapter = {
    provider: 'firebase',

    isAvailable() {
        return isFirebaseConfigured();
    },

    isSignedIn() {
        if (!isFirebaseConfigured()) return false;
        if (currentFirebaseUser) {
            return !currentFirebaseUser.isAnonymous;
        }
        if (firebaseAuthStateResolved) {
            return false;
        }
        return Boolean(readPersistedFirebaseAuthUser());
    },

    getCurrentUserSync() {
        if (currentFirebaseUser && !currentFirebaseUser.isAnonymous) {
            return normalizeFirebaseUser(currentFirebaseUser, cachedClaims, cachedProfile);
        }
        if (!firebaseAuthStateResolved && isFirebaseConfigured()) {
            const persisted = readPersistedFirebaseAuthUser();
            if (persisted && !persisted.isAnonymous) {
                const localProf = readCachedFirebaseProfile(persisted.uid) || cachedProfile;
                return normalizeFirebaseUser(persisted, cachedClaims, localProf);
            }
        }
        return null;
    },

    async waitForAuthReady() {
        if (!isFirebaseConfigured()) return null;
        try {
            const auth = await getFirebaseAuth();
            if (typeof auth.authStateReady === 'function') {
                await auth.authStateReady();
            }
            firebaseAuthStateResolved = true;
            currentFirebaseUser = auth.currentUser;
            return currentFirebaseUser;
        } catch (err) {
            // Offline cold refresh without cached SDK CDN: preserve persisted session detection
            return readPersistedFirebaseAuthUser();
        }
    },

    async getCurrentUser(forceRefresh = false) {
        if (!isFirebaseConfigured()) return null;
        let auth = null;
        try {
            auth = await getFirebaseAuth();
            if (!auth.currentUser && typeof auth.authStateReady === 'function') {
                await auth.authStateReady();
            }
            firebaseAuthStateResolved = true;
            currentFirebaseUser = auth.currentUser;
        } catch {
            const persisted = readPersistedFirebaseAuthUser();
            if (persisted && !persisted.isAnonymous) {
                const localProf = readCachedFirebaseProfile(persisted.uid) || cachedProfile;
                return normalizeFirebaseUser(persisted, cachedClaims, localProf);
            }
            return null;
        }
        if (!currentFirebaseUser) {
            cachedProfile = { username: null, displayName: null };
            return null;
        }
        const online = isAppOnline();
        if (online) {
            try {
                const tokenRes = await currentFirebaseUser.getIdTokenResult(Boolean(forceRefresh));
                cachedClaims = {
                    role: tokenRes?.claims?.role || 'user',
                    plan: tokenRes?.claims?.plan || 'free'
                };
            } catch {
                const jwtClaims = decodeJwtPayloadClaimsSafe(currentFirebaseUser?.stsTokenManager?.accessToken);
                cachedClaims = {
                    role: jwtClaims?.role || cachedClaims?.role || 'user',
                    plan: jwtClaims?.plan || cachedClaims?.plan || 'free'
                };
            }
        } else {
            const jwtClaims = decodeJwtPayloadClaimsSafe(currentFirebaseUser?.stsTokenManager?.accessToken);
            if (jwtClaims) {
                cachedClaims = {
                    role: jwtClaims.role || cachedClaims?.role || 'user',
                    plan: jwtClaims.plan || cachedClaims?.plan || 'free'
                };
            }
        }
        if (!currentFirebaseUser.isAnonymous && (!cachedProfile.username || !cachedProfile.displayName)) {
            const localCached = readCachedFirebaseProfile(currentFirebaseUser.uid);
            if (localCached) {
                cachedProfile = {
                    username: cachedProfile.username || localCached.username || null,
                    displayName: cachedProfile.displayName || localCached.displayName || currentFirebaseUser.displayName || null
                };
            }
        }
        if (!currentFirebaseUser.isAnonymous && online && (!cachedProfile.username || !cachedProfile.displayName)) {
            try {
                const [db, { doc, getDoc }] = await Promise.all([getFirebaseFirestore(), fsMod()]);
                const snap = await Promise.race([
                    getDoc(doc(db, 'users', currentFirebaseUser.uid)),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('profile_timeout')), 2000))
                ]);
                if (snap && snap.exists()) {
                    const data = snap.data() || {};
                    cachedProfile = {
                        username: data.username || cachedProfile.username || null,
                        displayName: data.displayName || currentFirebaseUser.displayName || cachedProfile.displayName || null
                    };
                    writeCachedFirebaseProfile(currentFirebaseUser.uid, cachedProfile);
                }
            } catch {
                // Non-fatal if offline, timed out, or permissions not yet ready
            }
        } else if (!currentFirebaseUser.isAnonymous && (cachedProfile.username || cachedProfile.displayName)) {
            writeCachedFirebaseProfile(currentFirebaseUser.uid, cachedProfile);
        }
        return normalizeFirebaseUser(currentFirebaseUser, cachedClaims, cachedProfile);
    },

    async getIdToken(forceRefresh = false) {
        if (!isFirebaseConfigured() || !isAppOnline()) return null;
        const auth = await getFirebaseAuth();
        if (!auth.currentUser) return null;
        return auth.currentUser.getIdToken(forceRefresh);
    },

    async onAuthStateChange(callback) {
        if (!isFirebaseConfigured()) return () => {};
        const [auth, { onAuthStateChanged }] = await Promise.all([getFirebaseAuth(), authMod()]);
        return onAuthStateChanged(auth, async (user) => {
            if (state.pendingLoginOtp) {
                return;
            }
            firebaseAuthStateResolved = true;
            currentFirebaseUser = user || null;
            if (!user || user.isAnonymous) {
                cachedClaims = { role: 'user', plan: 'free' };
                cachedProfile = { username: null, displayName: null };
                callback(null);
                return;
            }
            const normalized = await this.getCurrentUser();
            callback(normalized);
        });
    },

    async isUsernameAvailable(rawUsername) {
        const validation = validateUsername(rawUsername);
        if (!validation.valid) {
            return { available: false, normalized: validation.normalized, error: validation.error };
        }
        const [db, { doc, getDoc }] = await Promise.all([getFirebaseFirestore(), fsMod()]);
        const snap = await getDoc(doc(db, 'usernames', validation.normalized));
        return {
            available: !snap.exists(),
            normalized: validation.normalized
        };
    },

    async claimUsernameAtomic(uid, desiredUsername, oldUsername = null) {
        const validation = validateUsername(desiredUsername);
        if (!validation.valid) {
            throw Object.assign(new Error(validation.error), { code: 'username/invalid' });
        }
        const normalized = validation.normalized;
        const [db, { doc, runTransaction, serverTimestamp }] = await Promise.all([
            getFirebaseFirestore(),
            fsMod()
        ]);

        await runTransaction(db, async (tx) => {
            const userRef = doc(db, 'users', uid);
            const usernameRef = doc(db, 'usernames', normalized);
            const [userSnap, usernameSnap] = await Promise.all([tx.get(userRef), tx.get(usernameRef)]);

            if (usernameSnap.exists()) {
                const ownerUid = usernameSnap.data()?.uid;
                if (ownerUid && ownerUid !== uid) {
                    throw Object.assign(new Error('That username is already taken. Please choose a different one.'), {
                        code: 'username/already-taken'
                    });
                }
            }

            const prevUsername = oldUsername || (userSnap.exists() ? userSnap.data()?.username : null);
            if (prevUsername && prevUsername !== normalized) {
                tx.delete(doc(db, 'usernames', prevUsername));
            }

            tx.set(usernameRef, {
                uid,
                username: normalized,
                updatedAt: serverTimestamp()
            });

            tx.set(
                userRef,
                {
                    username: normalized,
                    usernameLower: normalized,
                    lastActiveAt: serverTimestamp()
                },
                { merge: true }
            );
        });

        cachedProfile = { ...cachedProfile, username: normalized };
        writeCachedFirebaseProfile(uid, cachedProfile);
        return normalized;
    },

    async ensureUserProfileDoc(user, preferredUsername = '') {
        if (!user || user.isAnonymous || !isFirebaseConfigured()) return;
        const [db, { doc, getDoc, setDoc, serverTimestamp }] = await Promise.all([
            getFirebaseFirestore(),
            fsMod()
        ]);
        const ref = doc(db, 'users', user.uid);
        const snap = await getDoc(ref);
        let existingUsername = null;
        let existingDisplayName = null;

        if (!snap.exists()) {
            const fallbackDisplay = user.displayName || (user.email ? user.email.split('@')[0] : 'Nodal User');
            await setDoc(ref, {
                email: user.email || null,
                username: null,
                displayName: fallbackDisplay,
                authProvider: 'firebase',
                role: 'user',
                status: 'active',
                subscription: {
                    plan: 'free',
                    status: 'none',
                    provider: null,
                    customerId: null,
                    currentPeriodEnd: null
                },
                migration: {
                    from: null,
                    completedAt: null,
                    importedQuizCount: 0
                },
                createdAt: serverTimestamp(),
                lastActiveAt: serverTimestamp()
            });
            existingDisplayName = fallbackDisplay;
        } else {
            const data = snap.data() || {};
            existingUsername = data.username || null;
            existingDisplayName = data.displayName || user.displayName || null;
            const updates = {
                email: user.email || null,
                lastActiveAt: serverTimestamp()
            };
            if (!data.displayName && user.displayName) {
                updates.displayName = user.displayName;
                existingDisplayName = user.displayName;
            }
            await setDoc(ref, updates, { merge: true });
        }

        let resolvedUsername = existingUsername;
        if (!resolvedUsername) {
            if (preferredUsername) {
                const check = validateUsername(preferredUsername);
                if (check.valid) {
                    try {
                        resolvedUsername = await this.claimUsernameAtomic(user.uid, check.normalized);
                    } catch (claimErr) {
                        if (claimErr?.code !== 'username/already-taken') throw claimErr;
                    }
                }
            }
            if (!resolvedUsername) {
                const seed = buildBaseUsername(user);
                for (let attempt = 0; attempt < 6; attempt++) {
                    const candidate = attempt === 0
                        ? seed
                        : `${seed.slice(0, 18)}_${Math.floor(1000 + Math.random() * 9000)}`;
                    try {
                        resolvedUsername = await this.claimUsernameAtomic(user.uid, candidate);
                        break;
                    } catch (claimErr) {
                        if (claimErr?.code !== 'username/already-taken') {
                            console.warn('[Auth] Auto-username assignment deferred:', claimErr);
                            break;
                        }
                    }
                }
            }
        }

        cachedProfile = {
            username: resolvedUsername || cachedProfile.username || null,
            displayName: existingDisplayName || user.displayName || cachedProfile.displayName || null
        };
        writeCachedFirebaseProfile(user.uid, cachedProfile);
    },

    async changeUsername(newRawUsername) {
        const validation = validateUsername(newRawUsername);
        if (!validation.valid) {
            throw Object.assign(new Error(validation.error), { code: 'username/invalid' });
        }
        const auth = await getFirebaseAuth();
        if (!auth.currentUser) throw new Error('Not signed in to Firebase.');
        await this.claimUsernameAtomic(auth.currentUser.uid, validation.normalized, cachedProfile.username);
        currentFirebaseUser = auth.currentUser;
        return this.getCurrentUser();
    },

    async updateDisplayName(displayName) {
        const cleanName = String(displayName || '').trim();
        if (!cleanName) return null;
        const [auth, db, { updateProfile }, { doc, setDoc, serverTimestamp }] = await Promise.all([
            getFirebaseAuth(),
            getFirebaseFirestore(),
            authMod(),
            fsMod()
        ]);
        if (!auth.currentUser) throw new Error('Not signed in to Firebase.');
        await updateProfile(auth.currentUser, { displayName: cleanName });
        await setDoc(
            doc(db, 'users', auth.currentUser.uid),
            { displayName: cleanName, lastActiveAt: serverTimestamp() },
            { merge: true }
        );
        cachedProfile = { ...cachedProfile, displayName: cleanName };
        writeCachedFirebaseProfile(auth.currentUser.uid, cachedProfile);
        currentFirebaseUser = auth.currentUser;
        return this.getCurrentUser();
    },

    async signInWithEmail(email, password) {
        const [auth, { signInWithEmailAndPassword, setPersistence, browserLocalPersistence }] = await Promise.all([
            getFirebaseAuth(),
            authMod()
        ]);
        await setPersistence(auth, browserLocalPersistence).catch(() => {});
        const cred = await signInWithEmailAndPassword(auth, email, password);
        currentFirebaseUser = cred.user;
        await this.ensureUserProfileDoc(cred.user);
        return this.getCurrentUser();
    },

    async signInWithCustomToken(customToken) {
        const [auth, { signInWithCustomToken, setPersistence, browserLocalPersistence }] = await Promise.all([
            getFirebaseAuth(),
            authMod()
        ]);
        await setPersistence(auth, browserLocalPersistence).catch(() => {});
        const cred = await signInWithCustomToken(auth, customToken);
        currentFirebaseUser = cred.user;
        await this.ensureUserProfileDoc(cred.user);
        return this.getCurrentUser();
    },

    async signUpWithEmail(email, password, displayName = '', username = '') {
        const [auth, { createUserWithEmailAndPassword, updateProfile, sendEmailVerification, setPersistence, browserLocalPersistence }] = await Promise.all([
            getFirebaseAuth(),
            authMod()
        ]);
        await setPersistence(auth, browserLocalPersistence).catch(() => {});
        const cred = await createUserWithEmailAndPassword(auth, email, password);
        if (displayName && displayName.trim()) {
            await updateProfile(cred.user, { displayName: displayName.trim() });
        }
        await sendEmailVerification(cred.user, {
            url: window.location.origin,
            handleCodeInApp: false
        });
        currentFirebaseUser = cred.user;
        try {
            await this.ensureUserProfileDoc(cred.user, username);
        } catch (profileErr) {
            console.warn('[Auth] Initial profile doc write deferred:', profileErr);
        }
        return this.getCurrentUser();
    },

    async sendVerificationEmail() {
        const [auth, { sendEmailVerification }] = await Promise.all([getFirebaseAuth(), authMod()]);
        if (!auth.currentUser) {
            throw Object.assign(new Error('No active user session found.'), { code: 'auth/user-not-found' });
        }
        await sendEmailVerification(auth.currentUser, {
            url: window.location.origin,
            handleCodeInApp: false
        });
    },

    async reloadCurrentUser() {
        const auth = await getFirebaseAuth();
        if (!auth.currentUser) {
            currentFirebaseUser = null;
            return null;
        }
        await auth.currentUser.reload();
        await auth.currentUser.getIdToken(true);
        currentFirebaseUser = auth.currentUser;
        return this.getCurrentUser();
    },

    async deleteUnverifiedCurrentUser() {
        if (!isFirebaseConfigured()) return { deleted: false };
        const [auth, { deleteUser }] = await Promise.all([getFirebaseAuth(), authMod()]);
        if (!auth.currentUser || auth.currentUser.emailVerified) {
            return { deleted: false };
        }
        await deleteUser(auth.currentUser);
        currentFirebaseUser = null;
        cachedClaims = { role: 'user', plan: 'free' };
        cachedProfile = { username: null, displayName: null };
        return { deleted: true };
    },

    async reauthenticateWithPassword(currentPassword) {
        const [auth, { EmailAuthProvider, reauthenticateWithCredential }] = await Promise.all([
            getFirebaseAuth(),
            authMod()
        ]);
        if (!auth.currentUser || !auth.currentUser.email) {
            throw Object.assign(new Error('No signed-in email/password user found.'), { code: 'auth/user-not-found' });
        }
        const credential = EmailAuthProvider.credential(auth.currentUser.email, currentPassword);
        await reauthenticateWithCredential(auth.currentUser, credential);
    },

    async changePassword(currentPassword, newPassword, { skipReauth = false } = {}) {
        const [auth, { EmailAuthProvider, reauthenticateWithCredential, updatePassword }] = await Promise.all([
            getFirebaseAuth(),
            authMod()
        ]);
        if (!auth.currentUser || !auth.currentUser.email) {
            throw Object.assign(new Error('No signed-in email/password user found.'), { code: 'auth/user-not-found' });
        }
        if (!skipReauth) {
            const credential = EmailAuthProvider.credential(auth.currentUser.email, currentPassword);
            await reauthenticateWithCredential(auth.currentUser, credential);
        }
        await updatePassword(auth.currentUser, newPassword);
    },

    async addPasswordToOAuthAccount(newPassword) {
        const [auth, mod] = await Promise.all([
            getFirebaseAuth(),
            authMod()
        ]);
        const { EmailAuthProvider, linkWithCredential, reauthenticateWithPopup } = mod;
        if (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.email) {
            throw Object.assign(new Error('No signed-in account with an email address found.'), { code: 'auth/user-not-found' });
        }
        const providerIds = Array.isArray(auth.currentUser.providerData)
            ? auth.currentUser.providerData.map((p) => p?.providerId).filter(Boolean)
            : [];
        if (providerIds.includes('password')) {
            throw Object.assign(new Error('Password is already linked to this account.'), { code: 'auth/provider-already-linked' });
        }
        const credential = EmailAuthProvider.credential(auth.currentUser.email, newPassword);
        try {
            await linkWithCredential(auth.currentUser, credential);
        } catch (err) {
            if (err?.code === 'auth/requires-recent-login') {
                const activeOAuthKey = providerIds.includes('google.com')
                    ? 'google'
                    : (providerIds.includes('github.com')
                        ? 'github'
                        : (providerIds.includes('microsoft.com') ? 'microsoft' : null));
                if (!activeOAuthKey) throw err;
                const { provider } = buildOAuthProviderInstance(activeOAuthKey, mod, auth.currentUser.email);
                await reauthenticateWithPopup(auth.currentUser, provider);
                await linkWithCredential(auth.currentUser, credential);
            } else {
                throw err;
            }
        }
        await auth.currentUser.reload();
        currentFirebaseUser = auth.currentUser;
        return this.getCurrentUser();
    },

    async addPasswordToGoogleAccount(newPassword) {
        return this.addPasswordToOAuthAccount(newPassword);
    },

    async linkOAuthProvider(providerKey) {
        const [auth, mod] = await Promise.all([
            getFirebaseAuth(),
            authMod()
        ]);
        const { linkWithPopup } = mod;
        if (!auth.currentUser || auth.currentUser.isAnonymous) {
            throw Object.assign(new Error('No active user session found.'), { code: 'auth/user-not-found' });
        }
        const { providerId, label, provider } = buildOAuthProviderInstance(providerKey, mod, auth.currentUser.email || '');
        const alreadyLinked = Array.isArray(auth.currentUser.providerData) &&
            auth.currentUser.providerData.some((p) => p?.providerId === providerId);
        if (alreadyLinked) {
            throw Object.assign(new Error(`${label} is already linked to this account.`), { code: 'auth/provider-already-linked' });
        }
        await linkWithPopup(auth.currentUser, provider);
        await auth.currentUser.reload();
        currentFirebaseUser = auth.currentUser;
        return this.getCurrentUser();
    },

    async unlinkOAuthProvider(providerKey) {
        const [auth, mod] = await Promise.all([
            getFirebaseAuth(),
            authMod()
        ]);
        const { unlink } = mod;
        if (!auth.currentUser || auth.currentUser.isAnonymous) {
            throw Object.assign(new Error('No active user session found.'), { code: 'auth/user-not-found' });
        }
        const { providerId, label } = buildOAuthProviderInstance(providerKey, mod, auth.currentUser.email || '');
        const providerIds = Array.isArray(auth.currentUser.providerData)
            ? auth.currentUser.providerData.map((p) => p?.providerId).filter(Boolean)
            : [];
        if (!providerIds.includes(providerId)) {
            throw Object.assign(new Error(`${label} is not linked to this account.`), { code: 'auth/no-such-provider' });
        }
        if (providerIds.length <= 1) {
            throw Object.assign(
                new Error(`Add a password or link another sign-in method first before unlinking ${label}.`),
                { code: 'auth/cannot-unlink-only-provider' }
            );
        }
        await unlink(auth.currentUser, providerId);
        await auth.currentUser.reload();
        currentFirebaseUser = auth.currentUser;
        return this.getCurrentUser();
    },

    async linkGoogleAccount() {
        return this.linkOAuthProvider('google');
    },

    async unlinkGoogleAccount() {
        return this.unlinkOAuthProvider('google');
    },

    async linkGithubAccount() {
        return this.linkOAuthProvider('github');
    },

    async unlinkGithubAccount() {
        return this.unlinkOAuthProvider('github');
    },

    async linkMicrosoftAccount() {
        return this.linkOAuthProvider('microsoft');
    },

    async unlinkMicrosoftAccount() {
        return this.unlinkOAuthProvider('microsoft');
    },

    async requestEmailChange(newEmail) {
        const [auth, { verifyBeforeUpdateEmail }] = await Promise.all([
            getFirebaseAuth(),
            authMod()
        ]);
        if (!auth.currentUser) {
            throw Object.assign(new Error('No active user session found.'), { code: 'auth/user-not-found' });
        }
        await verifyBeforeUpdateEmail(auth.currentUser, newEmail, {
            url: window.location.origin,
            handleCodeInApp: false
        });
    },

    async signInWithOAuthProvider(providerKey) {
        const [auth, mod] = await Promise.all([
            getFirebaseAuth(),
            authMod()
        ]);
        const { signInWithPopup, setPersistence, browserLocalPersistence } = mod;
        await setPersistence(auth, browserLocalPersistence).catch(() => {});
        const { provider } = buildOAuthProviderInstance(providerKey, mod);
        const cred = await signInWithPopup(auth, provider);
        currentFirebaseUser = cred.user;
        await this.ensureUserProfileDoc(cred.user);
        return this.getCurrentUser();
    },

    async signInWithGoogle() {
        return this.signInWithOAuthProvider('google');
    },

    async signInWithGithub() {
        return this.signInWithOAuthProvider('github');
    },

    async signInWithMicrosoft() {
        return this.signInWithOAuthProvider('microsoft');
    },

    async signInAnonymouslyForGuest() {
        const [auth, { signInAnonymously }] = await Promise.all([getFirebaseAuth(), authMod()]);
        if (auth.currentUser) {
            currentFirebaseUser = auth.currentUser;
            return this.getCurrentUser();
        }
        const cred = await signInAnonymously(auth);
        currentFirebaseUser = cred.user;
        return normalizeFirebaseUser(cred.user, { role: 'guest', plan: 'free' });
    },

    async sendPasswordReset(email) {
        const [auth, { sendPasswordResetEmail }] = await Promise.all([getFirebaseAuth(), authMod()]);
        await sendPasswordResetEmail(auth, email);
    },

    async signOut() {
        firebaseAuthStateResolved = true;
        currentFirebaseUser = null;
        cachedClaims = { role: 'user', plan: 'free' };
        cachedProfile = { username: null, displayName: null };
        hydratedR2LiveReportCache.clear();
        clearCachedFirebaseProfile();
        if (typeof fetch === 'function') {
            fetch('/api/otp', {
                method: 'POST',
                credentials: 'same-origin',
                headers: {
                    'Content-Type': 'application/json',
                    'x-csrf-token': 'nodal-auth-logout'
                },
                body: JSON.stringify({ operation: 'logout_user' })
            }).catch(() => {});
        }
        if (!isFirebaseConfigured()) return;
        const [auth, { signOut }] = await Promise.all([getFirebaseAuth(), authMod()]);
        await signOut(auth);
    },

    async getUserLibraryCount(uid) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid || !isAppOnline()) return null;
        try {
            const [db, mod] = await Promise.all([getFirebaseFirestore(), fsMod()]);
            const { collection, getDocs } = mod;
            const countFn = mod.getCount || mod.getCountFromServer;
            const colRef = collection(db, 'users', targetUid, 'quizzes');
            if (typeof countFn === 'function') {
                const snap = await countFn(colRef);
                const count = snap?.data?.()?.count;
                if (typeof count === 'number' && Number.isFinite(count)) {
                    return count;
                }
            }
            const snap = await getDocs(colRef);
            return snap.size;
        } catch (err) {
            if (isLikelyNetworkError(err)) {
                reportNetworkFailure('firebase', 'library_count_failed');
            }
            return null;
        }
    },

    async loadUserLibraryPage(uid, { pageSize = 10, cursor = null } = {}) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) {
            return { items: {}, orderedKeys: [], nextCursor: null, hasMore: false };
        }
        assertOnlineForCloud('loadUserLibraryPage');
        const safePageSize = Math.max(1, Math.min(50, Number(pageSize) || 10));
        const [db, { collection, getDocs, query, orderBy, limit, startAfter }] = await Promise.all([
            getFirebaseFirestore(),
            fsMod()
        ]);
        const colRef = collection(db, 'users', targetUid, 'quizzes');

        if (typeof cursor !== 'number') {
            try {
                const constraints = [orderBy('timestamp', 'desc')];
                if (cursor) constraints.push(startAfter(cursor));
                constraints.push(limit(safePageSize + 1));
                const snap = await getDocs(query(colRef, ...constraints));
                const hasMore = snap.docs.length > safePageSize;
                const pageDocs = snap.docs.slice(0, safePageSize);
                const items = {};
                const orderedKeys = [];
                pageDocs.forEach((docSnap) => {
                    const raw = docSnap.data() || {};
                    const key = raw._quizKey || decodeFirestoreDocId(docSnap.id);
                    const clean = { ...raw };
                    delete clean._quizKey;
                    delete clean.updatedAt;
                    items[key] = clean;
                    orderedKeys.push(key);
                });
                return {
                    items,
                    orderedKeys,
                    nextCursor: hasMore ? pageDocs[pageDocs.length - 1] : null,
                    hasMore
                };
            } catch (err) {
                const isIndexOrSchemaErr = err?.code === 'failed-precondition' || err?.code === 'invalid-argument';
                if (!isIndexOrSchemaErr) {
                    if (isLikelyNetworkError(err)) {
                        reportNetworkFailure('firebase', 'library_page_failed');
                    }
                    throw err;
                }
                // Fallback for legacy documents missing numeric timestamp ordering index
            }
        }

        const allLib = await this.loadUserLibrary(targetUid);
        const sortedEntries = Object.entries(allLib)
            .sort(([, a], [, b]) => (Number(b?.timestamp) || 0) - (Number(a?.timestamp) || 0));
        const offset = typeof cursor === 'number' && cursor >= 0 ? cursor : 0;
        const sliceEntries = sortedEntries.slice(offset, offset + safePageSize);
        const items = {};
        const orderedKeys = [];
        sliceEntries.forEach(([key, clean]) => {
            items[key] = clean;
            orderedKeys.push(key);
        });
        const nextOffset = offset + sliceEntries.length;
        const hasMore = nextOffset < sortedEntries.length;
        return {
            items,
            orderedKeys,
            nextCursor: hasMore ? nextOffset : null,
            hasMore
        };
    },

    async loadQuizzesByKeys(uid, quizKeys = []) {
        const targetUid = uid || currentFirebaseUser?.uid;
        const keys = Array.isArray(quizKeys) ? Array.from(new Set(quizKeys.filter(Boolean))) : [];
        if (!targetUid || keys.length === 0 || !isAppOnline()) return { items: {}, missingKeys: [] };
        const [db, { collection, query, where, documentId, getDocs, doc, getDoc }] = await Promise.all([getFirebaseFirestore(), fsMod()]);
        const items = {};
        const foundKeySet = new Set();

        const encodedToOrig = new Map();
        const encodedIds = [];
        for (const k of keys) {
            const enc = encodeFirestoreDocId(k);
            encodedToOrig.set(enc, k);
            encodedIds.push(enc);
        }

        // Batch fetches via Firestore `in` queries (chunks of 30) instead of N individual getDoc calls
        const colRef = collection(db, 'users', targetUid, 'quizzes');
        const chunks = [];
        for (let i = 0; i < encodedIds.length; i += 30) {
            chunks.push(encodedIds.slice(i, i + 30));
        }

        await Promise.all(chunks.map(async (chunkIds) => {
            try {
                const snap = await getDocs(query(colRef, where(documentId(), 'in', chunkIds)));
                snap.forEach((docSnap) => {
                    const raw = docSnap.data() || {};
                    const clean = { ...raw };
                    delete clean._quizKey;
                    delete clean.updatedAt;
                    const origKey = encodedToOrig.get(docSnap.id) || raw._quizKey || decodeFirestoreDocId(docSnap.id);
                    items[raw._quizKey || origKey] = clean;
                    foundKeySet.add(origKey);
                });
            } catch {
                // Fallback to per-doc fetch if documentId() query fails
                await Promise.all(chunkIds.map(async (encId) => {
                    try {
                        const snap = await getDoc(doc(db, 'users', targetUid, 'quizzes', encId));
                        if (snap.exists()) {
                            const raw = snap.data() || {};
                            const clean = { ...raw };
                            delete clean._quizKey;
                            delete clean.updatedAt;
                            const origKey = encodedToOrig.get(encId) || raw._quizKey || decodeFirestoreDocId(encId);
                            items[raw._quizKey || origKey] = clean;
                            foundKeySet.add(origKey);
                        }
                    } catch {}
                }));
            }
        }));

        const missingKeys = keys.filter((k) => !foundKeySet.has(k));
        return { items, missingKeys };
    },

    async loadTakesForKeys(uid, quizKeys = []) {
        const targetUid = uid || currentFirebaseUser?.uid;
        const keys = Array.isArray(quizKeys) ? Array.from(new Set(quizKeys.filter(Boolean))) : [];
        if (!targetUid || keys.length === 0 || !isAppOnline()) return {};
        const [db, { collection, query, where, documentId, getDocs, doc, getDoc }] = await Promise.all([getFirebaseFirestore(), fsMod()]);
        const takes = {};

        const encodedToOrig = new Map();
        const encodedIds = [];
        for (const k of keys) {
            const enc = encodeFirestoreDocId(k);
            encodedToOrig.set(enc, k);
            encodedIds.push(enc);
        }

        const colRef = collection(db, 'users', targetUid, 'takes');
        const chunks = [];
        for (let i = 0; i < encodedIds.length; i += 30) {
            chunks.push(encodedIds.slice(i, i + 30));
        }

        await Promise.all(chunks.map(async (chunkIds) => {
            try {
                const snap = await getDocs(query(colRef, where(documentId(), 'in', chunkIds)));
                snap.forEach((docSnap) => {
                    const raw = docSnap.data() || {};
                    const origKey = encodedToOrig.get(docSnap.id) || decodeFirestoreDocId(docSnap.id);
                    const resolvedKey = raw._quizKey || origKey;
                    takes[resolvedKey] = Array.isArray(raw.items) ? raw.items : [];
                });
            } catch {
                await Promise.all(chunkIds.map(async (encId) => {
                    try {
                        const snap = await getDoc(doc(db, 'users', targetUid, 'takes', encId));
                        if (snap.exists()) {
                            const raw = snap.data() || {};
                            const origKey = encodedToOrig.get(encId) || decodeFirestoreDocId(encId);
                            const resolvedKey = raw._quizKey || origKey;
                            takes[resolvedKey] = Array.isArray(raw.items) ? raw.items : [];
                        }
                    } catch {}
                }));
            }
        }));
        return takes;
    },

    async loadUserLibrary(uid) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) return {};
        assertOnlineForCloud('loadUserLibrary');
        const [db, { collection, getDocs }] = await Promise.all([getFirebaseFirestore(), fsMod()]);
        const snap = await getDocs(collection(db, 'users', targetUid, 'quizzes'));
        const result = {};
        snap.forEach((docSnap) => {
            const raw = docSnap.data() || {};
            const key = raw._quizKey || decodeFirestoreDocId(docSnap.id);
            const clean = { ...raw };
            delete clean._quizKey;
            delete clean.updatedAt;
            result[key] = clean;
        });
        return result;
    },

    async fetchServerQuota(reconcile = false) {
        return callCloudSyncApi(this, 'GET', null, {
            requireAuth: false,
            query: reconcile ? '?reconcile=1' : ''
        });
    },

    async fetchStorageBreakdown() {
        return callCloudSyncApi(this, 'GET', null, {
            requireAuth: true,
            query: '?breakdown=1'
        });
    },

    async saveQuiz(uid, quizId, quizData) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) throw new Error('No Firebase UID available');
        const cleanData = sanitizeForFirestore(quizData) || {};
        await callCloudSyncApi(this, 'POST', {
            action: 'saveQuiz',
            quizId: String(quizId),
            quizData: cleanData
        });
        return true;
    },

    async deleteQuiz(uid, quizId, { docId = null } = {}) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) return false;
        return callCloudSyncApi(this, 'POST', {
            action: 'deleteQuiz',
            quizId: quizId ? String(quizId) : '',
            ...(docId ? { docId: String(docId) } : {})
        });
    },

    async deleteTakes(uid, { quizId = '', docId = null } = {}) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) return false;
        return callCloudSyncApi(this, 'POST', {
            action: 'deleteTakes',
            quizId: quizId ? String(quizId) : '',
            ...(docId ? { docId: String(docId) } : {})
        });
    },

    async loadTakes(uid) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) return {};
        assertOnlineForCloud('loadTakes');
        const [db, { collection, getDocs }] = await Promise.all([getFirebaseFirestore(), fsMod()]);
        const snap = await getDocs(collection(db, 'users', targetUid, 'takes'));
        const takes = {};
        snap.forEach((docSnap) => {
            const raw = docSnap.data() || {};
            const key = raw._quizKey || decodeFirestoreDocId(docSnap.id);
            takes[key] = Array.isArray(raw.items) ? raw.items : [];
        });
        return takes;
    },

    async saveTakes(uid, quizId, takesArray) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) throw new Error('No Firebase UID available');
        const cleanItems = sanitizeForFirestore(Array.isArray(takesArray) ? takesArray : []) || [];
        await callCloudSyncApi(this, 'POST', {
            action: 'saveTakes',
            quizId: String(quizId),
            takesArray: cleanItems
        });
        return true;
    },

    async loadMeta(uid, docName) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) return null;
        assertOnlineForCloud(`loadMeta:${docName}`);
        const [db, { doc, getDoc }] = await Promise.all([getFirebaseFirestore(), fsMod()]);
        const snap = await getDoc(doc(db, 'users', targetUid, 'meta', String(docName)));
        if (!snap.exists()) return null;
        const data = { ...snap.data() };
        delete data.updatedAt;
        return data;
    },

    async saveMeta(uid, docName, data) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) throw new Error('No Firebase UID available');
        const safeDocName = String(docName);
        if (!['consent', 'tutorial', 'liveActiveRooms'].includes(safeDocName)) {
            return false;
        }
        assertOnlineForCloud(`saveMeta:${safeDocName}`);
        const [db, { doc, setDoc, serverTimestamp }] = await Promise.all([getFirebaseFirestore(), fsMod()]);
        const cleanData = sanitizeForFirestore(data) || {};
        await setDoc(
            doc(db, 'users', targetUid, 'meta', safeDocName),
            { ...cleanData, updatedAt: serverTimestamp() },
            { merge: true }
        );
        return true;
    },

    async syncFullState(uid, {
        items = {},
        takes = {},
        deletedKeys = {},
        writeDeletedMeta = true,
        deleteKeys = null
    } = {}) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) throw new Error('No Firebase UID available');

        const itemEntries = Object.entries(items || {})
            .map(([k, v]) => [k, sanitizeForFirestore(v)])
            .filter(([, v]) => v && typeof v === 'object');
        const takeEntries = Object.entries(takes || {})
            .filter(([, arr]) => Array.isArray(arr) && arr.length > 0)
            .map(([k, arr]) => [k, sanitizeForFirestore(arr) || []]);
        const cleanDeleted = sanitizeForFirestore(deletedKeys || {}) || {};
        const keysToDelete = Array.isArray(deleteKeys) ? deleteKeys : Object.keys(cleanDeleted);

        if (itemEntries.length === 0 && takeEntries.length === 0 && keysToDelete.length === 0 && writeDeletedMeta === false) {
            return true;
        }

        const MAX_CHUNK_BYTES = 1400000;
        const chunks = [];
        let curItems = {};
        let curTakes = {};
        let curBytes = 0;

        const flushChunk = () => {
            if (Object.keys(curItems).length > 0 || Object.keys(curTakes).length > 0) {
                chunks.push({ items: curItems, takes: curTakes });
                curItems = {};
                curTakes = {};
                curBytes = 0;
            }
        };

        for (const [k, v] of itemEntries) {
            const est = JSON.stringify(v).length + k.length + 32;
            if (curBytes > 0 && curBytes + est > MAX_CHUNK_BYTES) {
                flushChunk();
            }
            curItems[k] = v;
            curBytes += est;
        }

        for (const [k, arr] of takeEntries) {
            const est = JSON.stringify(arr).length + k.length + 32;
            if (curBytes > 0 && curBytes + est > MAX_CHUNK_BYTES) {
                flushChunk();
            }
            curTakes[k] = arr;
            curBytes += est;
        }
        flushChunk();

        if (chunks.length === 0) {
            await callCloudSyncApi(this, 'POST', {
                action: 'sync',
                items: {},
                takes: {},
                deletedKeys: cleanDeleted,
                writeDeletedMeta: writeDeletedMeta !== false,
                deleteKeys: keysToDelete
            }, { timeoutMs: 15000 });
            return true;
        }

        for (let i = 0; i < chunks.length; i++) {
            const isLast = i === chunks.length - 1;
            await callCloudSyncApi(this, 'POST', {
                action: 'sync',
                items: chunks[i].items,
                takes: chunks[i].takes,
                deletedKeys: isLast ? cleanDeleted : {},
                writeDeletedMeta: isLast ? (writeDeletedMeta !== false) : false,
                deleteKeys: isLast ? keysToDelete : []
            }, { timeoutMs: 15000 });
        }
        return true;
    },

    estimateStorageUsage(items = {}, takes = {}) {
        try {
            const jsonStr = JSON.stringify({ items: items || {}, takes: takes || {} });
            const totalBytes = typeof Blob !== 'undefined' ? new Blob([jsonStr]).size : jsonStr.length;
            const quizCount = items && typeof items === 'object' ? Object.keys(items).length : 0;
            return {
                totalBytes,
                formatted: formatByteSize(totalBytes),
                fileCount: quizCount,
                isOffline: false
            };
        } catch {
            return { totalBytes: 0, formatted: '0 KB', fileCount: 0, isOffline: false };
        }
    },

    async deleteCurrentAuthUser() {
        if (!isFirebaseConfigured()) return { deleted: false };
        const [auth, { deleteUser }] = await Promise.all([getFirebaseAuth(), authMod()]);
        if (!auth.currentUser) return { deleted: false };
        try {
            await deleteUser(auth.currentUser);
            currentFirebaseUser = null;
            cachedClaims = { role: 'user', plan: 'free' };
            cachedProfile = { username: null, displayName: null };
            return { deleted: true, requiresRecentLogin: false };
        } catch (err) {
            if (err?.code === 'auth/requires-recent-login') {
                return { deleted: false, requiresRecentLogin: true };
            }
            throw err;
        }
    },

    async deleteRemoteAccountData(uid) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) return;
        await callCloudSyncApi(this, 'POST', { action: 'deleteAccountData' });
    },

    async createSharedQuiz(shareId, payload) {
        const auth = await getFirebaseAuth();
        if (!auth.currentUser) {
            throw Object.assign(new Error('Must be signed in to share via Firebase.'), { code: 'auth/user-not-found' });
        }
        const [db, { doc, setDoc, serverTimestamp, Timestamp }] = await Promise.all([
            getFirebaseFirestore(),
            fsMod()
        ]);
        const clean = sanitizeForFirestore(payload) || {};
        const expiryMs = Number(clean.expiryTimestamp);
        const docPayload = {
            ...clean,
            shareId: String(shareId),
            ownerUid: auth.currentUser.uid,
            ownerUsername: cachedProfile.username || null,
            ownerDisplayName: cachedProfile.displayName || auth.currentUser.displayName || null,
            createdAt: serverTimestamp()
        };
        if (Number.isFinite(expiryMs) && expiryMs > 0) {
            docPayload.expireAt = Timestamp.fromMillis(expiryMs);
        }
        await setDoc(doc(db, 'sharedQuizzes', String(shareId)), docPayload);
        return String(shareId);
    },

    async getSharedQuiz(shareId) {
        const cleanId = String(shareId || '').trim();
        if (!/^[a-zA-Z0-9_-]{6,32}$/.test(cleanId)) return null;

        try {
            const apiRes = await fetch(`/api/cloud-sync?sharedId=${encodeURIComponent(cleanId)}`, {
                method: 'GET',
                headers: { Accept: 'application/json' }
            });
            if (apiRes.status === 200) {
                return await apiRes.json();
            }
            if (apiRes.status === 404 || apiRes.status === 400) {
                return null;
            }
            if (apiRes.status === 410) {
                return { shareId: cleanId, expiryTimestamp: 1, expired: true };
            }
            if (apiRes.status !== 503 && apiRes.status !== 405 && apiRes.status !== 404) {
                // Other unexpected API failure falls through to Firestore REST check below
            }
        } catch {
            // Fall through to direct Firestore REST read if API endpoint is unreachable
        }

        await loadFirebaseConfig();
        const cfg = getFirebaseConfig();
        if (!cfg?.projectId) {
            throw new Error('Firebase project configuration is unavailable.');
        }
        const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/(default)/documents/sharedQuizzes/${encodeURIComponent(cleanId)}`;
        const res = await fetch(url, { method: 'GET', headers: { Accept: 'application/json' } });
        if (res.status === 404 || res.status === 403) return null;
        if (!res.ok) {
            throw new Error(`Failed to fetch shared quiz (${res.status}).`);
        }
        const docJson = await res.json();
        const fields = docJson?.fields;
        if (!fields || typeof fields !== 'object') return null;
        const decoded = {};
        for (const [k, v] of Object.entries(fields)) {
            decoded[k] = decodeFirestoreRestValue(v);
        }
        return decoded;
    },

    async deleteSharedQuiz(shareId) {
        if (!shareId || !isFirebaseConfigured()) return false;
        const [db, { doc, deleteDoc }] = await Promise.all([getFirebaseFirestore(), fsMod()]);
        await deleteDoc(doc(db, 'sharedQuizzes', String(shareId)));
        return true;
    },

    async importMigrationSnapshot(uid, snapshot, onProgress = null) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) throw new Error('Target Firebase user is not signed in.');
        const report = (pct, text) => {
            if (typeof onProgress === 'function') {
                onProgress(pct, text);
            }
        };

        report(12, 'Inspecting existing Nodal Account data...');
        const [db, { doc, getDoc, setDoc, writeBatch, serverTimestamp }] = await Promise.all([
            getFirebaseFirestore(),
            fsMod()
        ]);

        const [existingQuizzes, existingTakes, existingDeletedMeta, existingCooldownMeta, userSnap] = await Promise.all([
            this.loadUserLibrary(targetUid).catch(() => ({})),
            this.loadTakes(targetUid).catch(() => ({})),
            this.loadMeta(targetUid, 'deletedKeys').catch(() => null),
            this.loadMeta(targetUid, 'cooldown').catch(() => null),
            getDoc(doc(db, 'users', targetUid)).catch(() => null)
        ]);

        report(28, 'Preparing idempotent batch operations...');
        const incomingQuizzes = snapshot?.quizzes && typeof snapshot.quizzes === 'object' ? snapshot.quizzes : {};
        const incomingTakes = snapshot?.takes && typeof snapshot.takes === 'object' ? snapshot.takes : {};
        const incomingDeleted = snapshot?.deletedKeys && typeof snapshot.deletedKeys === 'object' ? snapshot.deletedKeys : {};
        const incomingCooldown = Array.isArray(snapshot?.cooldown) ? snapshot.cooldown : [];

        const mergedQuizzes = { ...existingQuizzes };
        const uploadQuizzes = {};

        for (const [quizKey, quizObj] of Object.entries(incomingQuizzes)) {
            const cleanQuiz = sanitizeForFirestore(quizObj);
            if (!cleanQuiz || typeof cleanQuiz !== 'object') continue;
            const prevQuiz = existingQuizzes[quizKey];
            const incomingTime = Math.max(cleanQuiz.timestamp || 0, cleanQuiz.lastModified || 0, cleanQuiz.config?.lastModified || 0);
            const prevTime = Math.max(prevQuiz?.timestamp || 0, prevQuiz?.lastModified || 0, prevQuiz?.config?.lastModified || 0);
            const chosenQuiz = (!prevQuiz || incomingTime >= prevTime) ? cleanQuiz : prevQuiz;
            mergedQuizzes[quizKey] = chosenQuiz;
            uploadQuizzes[quizKey] = chosenQuiz;
        }

        const mergedTakes = { ...existingTakes };
        const uploadTakes = {};
        for (const [quizKey, takeArr] of Object.entries(incomingTakes)) {
            if (!Array.isArray(takeArr) || takeArr.length === 0) continue;
            const mergedArr = mergeTakeArraysIdempotent(existingTakes[quizKey], takeArr);
            mergedTakes[quizKey] = mergedArr;
            uploadTakes[quizKey] = mergedArr;
        }

        const mergedDeleted = { ...(existingDeletedMeta?.map || {}) };
        for (const [dk, dt] of Object.entries(incomingDeleted)) {
            if (!mergedDeleted[dk] || dt > mergedDeleted[dk]) {
                mergedDeleted[dk] = dt;
            }
        }

        const existingCooldownTs = Array.isArray(existingCooldownMeta?.timestamps) ? existingCooldownMeta.timestamps : [];
        const mergedCooldown = [...new Set([...existingCooldownTs, ...incomingCooldown])]
            .filter((t) => typeof t === 'number' && Number.isFinite(t))
            .sort((a, b) => a - b);

        if (snapshot?.consent && typeof snapshot.consent === 'object') {
            await setDoc(
                doc(db, 'users', targetUid, 'meta', 'consent'),
                { ...(sanitizeForFirestore(snapshot.consent) || {}), updatedAt: serverTimestamp() },
                { merge: true }
            ).catch(() => {});
        }

        report(45, 'Uploading quizzes & takes under server quota...');
        await this.syncFullState(targetUid, {
            items: uploadQuizzes,
            takes: uploadTakes,
            deletedKeys: mergedDeleted,
            writeDeletedMeta: true,
            deleteKeys: Object.keys(mergedDeleted)
        });
        report(78, 'Uploaded migrated library to Nodal Cloud...');

        report(82, 'Verifying migrated data in Nodal Cloud...');
        const [verifiedLib, verifiedTakesMap] = await Promise.all([
            this.loadUserLibrary(targetUid),
            this.loadTakes(targetUid)
        ]);

        const expectedQuizKeys = Object.keys(incomingQuizzes);
        const missingQuizKeys = expectedQuizKeys.filter((k) => !(k in verifiedLib));
        const verifiedQuizCount = expectedQuizKeys.length - missingQuizKeys.length;
        const verifiedTakeCount = Object.values(verifiedTakesMap).reduce(
            (sum, arr) => sum + (Array.isArray(arr) ? arr.length : 0),
            0
        );
        const importedTakeCount = Object.values(incomingTakes).reduce(
            (sum, arr) => sum + (Array.isArray(arr) ? arr.length : 0),
            0
        );

        report(94, 'Recording migration metadata...');
        const userDocData = userSnap && userSnap.exists() ? userSnap.data() : {};
        const userUpdates = {
            migration: {
                from: 'puter',
                completedAt: serverTimestamp(),
                importedQuizCount: expectedQuizKeys.length,
                importedTakeCount,
                verifiedQuizCount,
                sourcePuterUser: snapshot?.sourcePuterUser?.username || snapshot?.sourcePuterUser?.uid || null
            },
            lastActiveAt: serverTimestamp()
        };
        if (snapshot?.displayName && (!userDocData?.displayName || userDocData.displayName === 'Nodal User')) {
            userUpdates.displayName = snapshot.displayName;
            cachedProfile = { ...cachedProfile, displayName: snapshot.displayName };
        }
        await setDoc(doc(db, 'users', targetUid), userUpdates, { merge: true });

        report(100, 'Migration verified and complete!');
        return {
            importedQuizCount: expectedQuizKeys.length,
            importedTakeCount,
            verifiedQuizCount,
            verifiedTakeCount,
            missingQuizKeys,
            mergedQuizzes: verifiedLib,
            mergedTakes: verifiedTakesMap,
            mergedDeleted,
            mergedCooldown
        };
    },

    async saveLiveReport(uid, reportData) {
        if (!uid || !reportData) return null;
        const cleanReport = sanitizeForFirestore(reportData) || {};
        const res = await callCloudSyncApi(this, 'POST', {
            action: 'saveLiveReport',
            reportData: cleanReport
        });
        return res?.sessionId || encodeFirestoreDocId(
            reportData.sessionId || `${reportData.roomCode || 'room'}_${Date.now()}`
        );
    },

    async _loadPaginatedLiveCollectionPage(uid, subcollectionName, { pageSize = 10, cursor = null, hostUidFilter = null } = {}) {
        if (!uid || !subcollectionName) {
            return { items: [], nextCursor: null, hasMore: false };
        }
        assertOnlineForCloud(`livePage:${subcollectionName}`);
        const safePageSize = Math.max(1, Math.min(50, Number(pageSize) || 10));
        const [db, { collection, getDocs, query, where, orderBy, limit, startAfter }] = await Promise.all([
            getFirebaseFirestore(),
            fsMod()
        ]);
        const colRef = collection(db, 'users', uid, subcollectionName);
        const buildItemsAndCursor = (snap, filterHostUid = null) => {
            const hasMore = snap.docs.length > safePageSize;
            const pageDocs = snap.docs.slice(0, safePageSize);
            const seenDocIds = new Set();
            const items = [];
            for (const d of pageDocs) {
                if (!d?.id || seenDocIds.has(d.id)) continue;
                const data = d.data() || {};
                if (filterHostUid && data.hostUid && String(data.hostUid) !== String(filterHostUid)) {
                    continue;
                }
                seenDocIds.add(d.id);
                items.push({ id: d.id, ...data });
            }
            return {
                items,
                nextCursor: hasMore && pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null,
                hasMore
            };
        };

        try {
            const constraints = [];
            if (hostUidFilter) {
                constraints.push(where('hostUid', '==', String(hostUidFilter)));
            }
            constraints.push(orderBy('endedAt', 'desc'));
            if (cursor && typeof cursor !== 'number') {
                constraints.push(startAfter(cursor));
            }
            constraints.push(limit(safePageSize + 1));
            const snap = await getDocs(query(colRef, ...constraints));
            return buildItemsAndCursor(snap);
        } catch (err) {
            if (isLikelyNetworkError(err)) {
                reportNetworkFailure('firebase', `live_page_${subcollectionName}_failed`);
                throw err;
            }
            const isMissingIndex = err?.code === 'failed-precondition'
                || String(err?.message || '').toLowerCase().includes('index');
            if (isMissingIndex) {
                console.warn(
                    `[FirebaseAdapter] Missing Firestore index for ${subcollectionName} (failed-precondition). ` +
                    'Deploy firestore.indexes.json to enable indexed pagination.',
                    err
                );
            } else {
                console.warn(`[FirebaseAdapter] Paginated query failed for ${subcollectionName}:`, err);
            }

            // If composite index (hostUid + endedAt) is not yet deployed, fall back ONLY to a bounded
            // single-field user-subcollection query (never a full-collection scan).
            if (hostUidFilter && isMissingIndex) {
                try {
                    const fallbackConstraints = [orderBy('endedAt', 'desc')];
                    if (cursor && typeof cursor !== 'number') {
                        fallbackConstraints.push(startAfter(cursor));
                    }
                    fallbackConstraints.push(limit(safePageSize + 1));
                    const fallbackSnap = await getDocs(query(colRef, ...fallbackConstraints));
                    return buildItemsAndCursor(fallbackSnap, hostUidFilter);
                } catch (fallbackErr) {
                    if (isLikelyNetworkError(fallbackErr)) {
                        reportNetworkFailure('firebase', `live_page_${subcollectionName}_fallback_failed`);
                        throw fallbackErr;
                    }
                    console.warn(`[FirebaseAdapter] Bounded fallback query failed for ${subcollectionName}:`, fallbackErr);
                }
            }
            return { items: [], nextCursor: null, hasMore: false };
        }
    },

    _applyCachedR2LiveReports(items = []) {
        if (!Array.isArray(items) || items.length === 0) return items;
        return items.map((item) => {
            if (!item || typeof item !== 'object') return item;
            const sid = String(item.sessionId || item.id || '').trim();
            if (!sid) return item;
            const cached = hydratedR2LiveReportCache.get(sid);
            if (!cached) return item;
            return {
                ...item,
                ...cached,
                id: item.id,
                sessionId: cached.sessionId || item.sessionId || item.id
            };
        });
    },

    async _hydrateR2LiveReports(items = [], { concurrency = 4, onProgress = null } = {}) {
        if (!Array.isArray(items) || items.length === 0) return items;
        const result = items.slice();
        const pendingIndices = [];

        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (!item || typeof item !== 'object') continue;
            const needsHydration = Boolean(item.archivedToR2 || item.r2Key)
                && (!Array.isArray(item.topLeaderboard) || !Array.isArray(item.questionBreakdown));
            if (!needsHydration) continue;
            const sid = String(item.sessionId || item.id || '').trim();
            if (!sid) continue;
            const cached = hydratedR2LiveReportCache.get(sid);
            if (cached) {
                result[i] = {
                    ...item,
                    ...cached,
                    id: item.id,
                    sessionId: cached.sessionId || item.sessionId || item.id
                };
                continue;
            }
            if (isAppOnline()) {
                pendingIndices.push(i);
            }
        }

        const totalToFetch = pendingIndices.length;
        if (totalToFetch === 0) {
            if (typeof onProgress === 'function') onProgress(0, 0);
            return result;
        }

        let completed = 0;
        let cursor = 0;
        const workerCount = Math.max(1, Math.min(Number(concurrency) || 4, totalToFetch));

        const runWorker = async () => {
            while (cursor < totalToFetch) {
                const idx = pendingIndices[cursor++];
                const item = result[idx];
                const sid = String(item?.sessionId || item?.id || '').trim();
                if (sid && isAppOnline()) {
                    try {
                        const res = await callCloudSyncApi(this, 'GET', null, {
                            query: `?liveStats=1&sessionId=${encodeURIComponent(sid)}`,
                            timeoutMs: LAZY_LOAD_TIMEOUT_MS,
                            reportFailure: false
                        });
                        if (res?.ok && res?.stats && typeof res.stats === 'object') {
                            reportR2Status(true);
                            hydratedR2LiveReportCache.set(sid, res.stats);
                            if (hydratedR2LiveReportCache.size > 200) {
                                const firstKey = hydratedR2LiveReportCache.keys().next().value;
                                if (firstKey !== undefined) hydratedR2LiveReportCache.delete(firstKey);
                            }
                            result[idx] = {
                                ...item,
                                ...res.stats,
                                id: item.id,
                                sessionId: res.stats.sessionId || item.sessionId || item.id
                            };
                        }
                    } catch (err) {
                        const status = Number(err?.status || 0);
                        if (status === 503 || status === 502 || status === 504 || isLikelyNetworkError(err)) {
                            reportR2Status(false, status ? `http_${status}` : 'r2_network_error');
                            result[idx] = { ...item, _r2HydrationFailed: true, _r2HydrationFailedAt: Date.now() };
                        }
                    }
                }
                completed++;
                if (typeof onProgress === 'function') {
                    try {
                        onProgress(completed, totalToFetch);
                    } catch {}
                }
            }
        };

        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        return result;
    },

    async hydrateLiveReports(items = [], options = {}) {
        return this._hydrateR2LiveReports(items, options);
    },

    async hydrateLiveJoinedRecord(record) {
        if (!record || typeof record !== 'object') return record;
        const hasReview = Array.isArray(record.answerReview) && record.answerReview.length > 0;
        const needsHydration = Boolean(record.archivedToR2 || record.r2Key) && !hasReview;
        if (!needsHydration) return record;
        const sid = String(record.sessionId || record.id || '').trim();
        if (!sid) return record;
        const cached = hydratedR2LiveJoinedCache.get(sid);
        if (cached) {
            return {
                ...record,
                ...cached,
                id: record.id,
                sessionId: cached.sessionId || record.sessionId || record.id,
                _r2HydrationFailed: false
            };
        }
        if (!isAppOnline()) return record;
        try {
            const res = await callCloudSyncApi(this, 'GET', null, {
                query: `?liveJoined=1&sessionId=${encodeURIComponent(sid)}`,
                timeoutMs: LAZY_LOAD_TIMEOUT_MS,
                reportFailure: false
            });
            if (res?.ok && res?.record && typeof res.record === 'object') {
                reportR2Status(true);
                setBoundedMapEntry(hydratedR2LiveJoinedCache, sid, res.record, 200);
                return {
                    ...record,
                    ...res.record,
                    id: record.id,
                    sessionId: res.record.sessionId || record.sessionId || record.id,
                    _r2HydrationFailed: false
                };
            }
        } catch (err) {
            const status = Number(err?.status || 0);
            if (status === 503 || status === 502 || status === 504 || isLikelyNetworkError(err)) {
                reportR2Status(false, status ? `http_${status}` : 'r2_network_error');
                return { ...record, _r2HydrationFailed: true };
            }
        }
        return record;
    },

    async hydrateArchivedSoloQuiz(quizId) {
        const cleanId = String(quizId || '').trim();
        if (!cleanId) return null;
        const cached = hydratedR2SoloQuizCache.get(cleanId);
        if (cached) return cached;
        if (!isAppOnline()) return null;
        try {
            const res = await callCloudSyncApi(this, 'GET', null, {
                query: `?quizId=${encodeURIComponent(cleanId)}`,
                timeoutMs: LAZY_LOAD_TIMEOUT_MS,
                reportFailure: false
            });
            if (res?.ok && res?.quiz && typeof res.quiz === 'object') {
                if (res.source === 'r2') reportR2Status(true);
                setBoundedMapEntry(hydratedR2SoloQuizCache, cleanId, res.quiz, 100);
                return res.quiz;
            }
        } catch (err) {
            const status = Number(err?.status || 0);
            if (status === 503 || status === 502 || status === 504 || isLikelyNetworkError(err)) {
                reportR2Status(false, status ? `http_${status}` : 'r2_network_error');
            }
            throw err;
        }
        return null;
    },

    async hydrateArchivedSoloTakes(quizId, { r2Key = null, attemptId = null } = {}) {
        const cleanId = String(quizId || '').trim();
        if (!cleanId) return null;
        const cacheKey = `${cleanId}|${r2Key || ''}|${attemptId || ''}`;
        const cached = hydratedR2SoloTakesCache.get(cacheKey);
        if (cached) return cached;
        if (!isAppOnline()) return null;
        try {
            const qs = new URLSearchParams({ quizTakes: '1', quizId: cleanId });
            if (r2Key) qs.set('r2Key', String(r2Key));
            if (attemptId) qs.set('attemptId', String(attemptId));
            const res = await callCloudSyncApi(this, 'GET', null, {
                query: `?${qs.toString()}`,
                timeoutMs: LAZY_LOAD_TIMEOUT_MS,
                reportFailure: false
            });
            if (res?.ok && Array.isArray(res?.items)) {
                if (res.source === 'r2') reportR2Status(true);
                setBoundedMapEntry(hydratedR2SoloTakesCache, cacheKey, res.items, 150);
                return res.items;
            }
        } catch (err) {
            const status = Number(err?.status || 0);
            if (status === 503 || status === 502 || status === 504 || isLikelyNetworkError(err)) {
                reportR2Status(false, status ? `http_${status}` : 'r2_network_error');
            }
            throw err;
        }
        return null;
    },

    async fetchHostedLiveSeriesTakes(uid = null, { seriesKey = null, sourceQuizKey = null } = {}) {
        const targetUid = uid || currentFirebaseUser?.uid || null;
        if (!targetUid || !isAppOnline()) return [];
        const cleanSeries = seriesKey ? String(seriesKey).trim() : '';
        const cleanQuizKey = sourceQuizKey ? String(sourceQuizKey).trim() : '';
        if (!cleanSeries && !cleanQuizKey) return [];

        const [db, { collection, query, where, getDocs }] = await Promise.all([
            getFirebaseFirestore(),
            fsMod()
        ]);
        const colRef = collection(db, 'users', targetUid, 'liveReports');
        const snaps = [];
        // Run a single primary query first (liveSeriesKey); only fall back to sourceQuizKey for legacy records
        if (cleanSeries) {
            const primarySnap = await getDocs(query(colRef, where('liveSeriesKey', '==', cleanSeries))).catch(() => null);
            if (primarySnap) snaps.push(primarySnap);
            if ((!primarySnap || primarySnap.empty) && cleanQuizKey) {
                const legacySnap = await getDocs(query(colRef, where('sourceQuizKey', '==', cleanQuizKey))).catch(() => null);
                if (legacySnap) snaps.push(legacySnap);
            }
        } else if (cleanQuizKey) {
            const quizSnap = await getDocs(query(colRef, where('sourceQuizKey', '==', cleanQuizKey))).catch(() => null);
            if (quizSnap) snaps.push(quizSnap);
        }

        const byId = new Map();
        for (const snap of snaps) {
            if (!snap) continue;
            for (const d of snap.docs) {
                const data = d.data() || {};
                if (data.hostUid && String(data.hostUid) !== String(targetUid)) continue;
                const sid = String(data.sessionId || d.id || '');
                if (!sid) continue;
                const prev = byId.get(sid);
                if (!prev || (Number(data.endedAt) || 0) >= (Number(prev.endedAt) || 0)) {
                    byId.set(sid, { id: d.id, ...data, sessionId: sid });
                }
            }
        }
        const merged = Array.from(byId.values())
            .sort((a, b) => (Number(b.endedAt) || Number(b.createdAt) || 0) - (Number(a.endedAt) || Number(a.createdAt) || 0));
        return this._applyCachedR2LiveReports(merged);
    },

    async fetchTakenLiveSeriesTakes(uid = null, { seriesKey = null, sourceQuizKey = null } = {}) {
        const targetUid = uid || currentFirebaseUser?.uid || null;
        if (!targetUid || !isAppOnline()) return [];
        const cleanSeries = seriesKey ? String(seriesKey).trim() : '';
        const cleanQuizKey = sourceQuizKey ? String(sourceQuizKey).trim() : '';
        if (!cleanSeries && !cleanQuizKey) return [];

        const [db, { collection, query, where, getDocs }] = await Promise.all([
            getFirebaseFirestore(),
            fsMod()
        ]);
        const colRef = collection(db, 'users', targetUid, 'liveJoinedHistory');
        const snaps = [];
        // Run a single primary query first (liveSeriesKey); only fall back to sourceQuizKey for legacy records
        if (cleanSeries) {
            const primarySnap = await getDocs(query(colRef, where('liveSeriesKey', '==', cleanSeries))).catch(() => null);
            if (primarySnap) snaps.push(primarySnap);
            if ((!primarySnap || primarySnap.empty) && cleanQuizKey) {
                const legacySnap = await getDocs(query(colRef, where('sourceQuizKey', '==', cleanQuizKey))).catch(() => null);
                if (legacySnap) snaps.push(legacySnap);
            }
        } else if (cleanQuizKey) {
            const quizSnap = await getDocs(query(colRef, where('sourceQuizKey', '==', cleanQuizKey))).catch(() => null);
            if (quizSnap) snaps.push(quizSnap);
        }

        const byId = new Map();
        for (const snap of snaps) {
            if (!snap) continue;
            for (const d of snap.docs) {
                const data = d.data() || {};
                if (data.didParticipate === false) continue;
                if (data.participantUid && String(data.participantUid) !== String(targetUid)) continue;
                const sid = String(data.sessionId || d.id || '');
                if (!sid) continue;
                const prev = byId.get(sid);
                if (!prev || (Number(data.endedAt) || 0) >= (Number(prev.endedAt) || 0)) {
                    byId.set(sid, { id: d.id, ...data, sessionId: sid });
                }
            }
        }
        return Array.from(byId.values())
            .sort((a, b) => (Number(b.endedAt) || Number(b.createdAt) || 0) - (Number(a.endedAt) || Number(a.createdAt) || 0));
    },

    async fetchHostedRoomsForReuse(uid = null, { quizKey = null, maxDocs = 200 } = {}) {
        const targetUid = uid || currentFirebaseUser?.uid || null;
        if (!targetUid || !isAppOnline()) return [];
        const cleanQuizKey = quizKey ? String(quizKey).trim() : '';

        const [db, { collection, query, where, orderBy, limit, getDocs }] = await Promise.all([
            getFirebaseFirestore(),
            fsMod()
        ]);
        const colRef = collection(db, 'users', targetUid, 'liveReports');
        let snap = null;
        if (cleanQuizKey) {
            snap = await getDocs(query(colRef, where('sourceQuizKey', '==', cleanQuizKey))).catch(() => null);
        } else {
            snap = await getDocs(query(colRef, orderBy('endedAt', 'desc'), limit(Math.max(20, Math.min(250, Number(maxDocs) || 200))))).catch(async () => {
                return getDocs(query(colRef, limit(Math.max(20, Math.min(250, Number(maxDocs) || 200))))).catch(() => null);
            });
        }
        if (!snap) return [];
        const items = [];
        for (const d of snap.docs) {
            const data = d.data() || {};
            if (data.hostUid && String(data.hostUid) !== String(targetUid)) continue;
            items.push({ id: d.id, ...data, sessionId: String(data.sessionId || d.id || '') });
        }
        items.sort((a, b) => (Number(b.endedAt) || Number(b.createdAt) || 0) - (Number(a.endedAt) || Number(a.createdAt) || 0));
        return items;
    },

    async fetchLiveHostedPage({ uid = null, limitCount = 10, pageSize = null, cursor = null, hydrateR2 = false } = {}) {
        const targetUid = uid || currentFirebaseUser?.uid || null;
        if (!targetUid) {
            return { items: [], nextCursor: null, hasMore: false };
        }
        const effectiveLimit = pageSize ?? limitCount ?? 10;
        const res = await this._loadPaginatedLiveCollectionPage(targetUid, 'liveReports', {
            pageSize: effectiveLimit,
            cursor,
            hostUidFilter: targetUid
        });
        return {
            ...res,
            items: hydrateR2
                ? await this._hydrateR2LiveReports(res.items)
                : this._applyCachedR2LiveReports(res.items)
        };
    },

    async loadLiveReportsPage(uid, options = {}) {
        return this.fetchLiveHostedPage({
            uid,
            limitCount: options?.limitCount ?? options?.pageSize ?? 10,
            cursor: options?.cursor ?? null
        });
    },

    async loadLiveReports(uid, limitCount = 10) {
        const res = await this.fetchLiveHostedPage({ uid, limitCount, cursor: null });
        return res.items;
    },

    async deleteLiveReports(uid, { sessionIds = [], docIds = [] } = {}) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) return false;
        return callCloudSyncApi(this, 'POST', {
            action: 'deleteLiveReports',
            sessionIds: Array.isArray(sessionIds) ? sessionIds.map((s) => String(s)) : [],
            docIds: Array.isArray(docIds) ? docIds.map((d) => String(d)) : []
        });
    },

    async saveJoinedLiveRecord(uid, recordData) {
        if (!uid || !recordData) return null;
        const cleanRecord = sanitizeForFirestore(recordData) || {};
        const res = await callCloudSyncApi(this, 'POST', {
            action: 'saveJoinedLiveRecord',
            recordData: cleanRecord
        });
        return res?.sessionId || encodeFirestoreDocId(
            recordData.sessionId || `${recordData.roomCode || 'room'}_${Date.now()}`
        );
    },

    async fetchLiveTakenPage({ uid = null, limitCount = 10, pageSize = null, cursor = null } = {}) {
        const targetUid = uid || currentFirebaseUser?.uid || null;
        if (!targetUid) {
            return { items: [], nextCursor: null, hasMore: false };
        }
        const effectiveLimit = pageSize ?? limitCount ?? 10;
        return this._loadPaginatedLiveCollectionPage(targetUid, 'liveJoinedHistory', {
            pageSize: effectiveLimit,
            cursor
        });
    },

    async loadJoinedLiveRecordsPage(uid, options = {}) {
        return this.fetchLiveTakenPage({
            uid,
            limitCount: options?.limitCount ?? options?.pageSize ?? 10,
            cursor: options?.cursor ?? null
        });
    },

    async loadJoinedLiveRecords(uid, limitCount = 10) {
        const res = await this.fetchLiveTakenPage({ uid, limitCount, cursor: null });
        return res.items;
    },

    async deleteLiveJoinedRecords(uid, { sessionIds = [], docIds = [] } = {}) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) return false;
        return callCloudSyncApi(this, 'POST', {
            action: 'deleteLiveJoinedRecords',
            sessionIds: Array.isArray(sessionIds) ? sessionIds.map((s) => String(s)) : [],
            docIds: Array.isArray(docIds) ? docIds.map((d) => String(d)) : []
        });
    },

    async saveActiveLiveRooms(uid, roomsMap = {}) {
        if (!uid || !isAppOnline()) return;
        const [db, { doc, setDoc, serverTimestamp }] = await Promise.all([
            getFirebaseFirestore(),
            fsMod()
        ]);
        await setDoc(doc(db, 'users', uid, 'meta', 'liveActiveRooms'), {
            rooms: sanitizeForFirestore(roomsMap || {}),
            updatedAt: serverTimestamp()
        });
    },

    async loadActiveLiveRooms(uid) {
        if (!uid) return {};
        assertOnlineForCloud('loadActiveLiveRooms');
        const [db, { doc, getDoc }] = await Promise.all([
            getFirebaseFirestore(),
            fsMod()
        ]);
        const snap = await getDoc(doc(db, 'users', uid, 'meta', 'liveActiveRooms'));
        if (!snap.exists()) return {};
        const data = snap.data() || {};
        return (data.rooms && typeof data.rooms === 'object') ? data.rooms : {};
    },

    async deleteActiveLiveRoom(roomCode) {
        const cleanCode = String(roomCode || '').trim().toUpperCase();
        if (!cleanCode) return { ok: false };
        return callCloudSyncApi(this, 'POST', {
            action: 'deleteActiveLiveRoom',
            roomCode: cleanCode
        });
    },

    async _importLiveCollectionRecords(uid, subcollectionName, records = [], { kind = 'taken', onProgress = null } = {}) {
        const targetUid = uid || currentFirebaseUser?.uid || null;
        if (!targetUid) {
            throw Object.assign(new Error('Target Firebase user is not signed in.'), { code: 'unauthenticated' });
        }
        if (!Array.isArray(records) || records.length === 0) {
            return { importedCount: 0, skippedCount: 0, totalCount: 0 };
        }

        const MAX_RECORDS = 2000;
        const cappedRecords = records.slice(0, MAX_RECORDS);
        const [db, { collection, doc, getDocs, writeBatch }] = await Promise.all([
            getFirebaseFirestore(),
            fsMod()
        ]);

        const colRef = collection(db, 'users', targetUid, subcollectionName);
        const existingKeys = new Set();
        try {
            const existingSnap = await getDocs(colRef);
            existingSnap.forEach((docSnap) => {
                if (docSnap.id) existingKeys.add(docSnap.id);
                const data = docSnap.data() || {};
                if (data.sessionId) existingKeys.add(String(data.sessionId));
                if (data.roomCode && data.createdAt) {
                    existingKeys.add(`${String(data.roomCode).trim().toUpperCase()}_${Number(data.createdAt)}_${Number(data.rematchCount) || 0}`);
                }
            });
        } catch (readErr) {
            console.warn(`[FirebaseAdapter] Existing ${subcollectionName} dedup scan warning:`, readErr);
        }

        const seenBatchKeys = new Set();
        const ops = [];
        let skippedCount = 0;

        for (let i = 0; i < cappedRecords.length; i++) {
            const raw = cappedRecords[i];
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
                skippedCount++;
                continue;
            }
            const clean = sanitizeLiveImportValue(raw);
            if (!clean || typeof clean !== 'object' || Array.isArray(clean)) {
                skippedCount++;
                continue;
            }
            if (!clean.roomCode && !clean.sessionId && !clean.id && !clean.quizTitle) {
                skippedCount++;
                continue;
            }

            const cleanRoomCode = String(clean.roomCode || 'LIVE').trim().toUpperCase().slice(0, 24) || 'LIVE';
            const rematchCount = Math.max(0, Number(clean.rematchCount) || 0);
            const endedAt = Number(clean.endedAt) || Number(clean.createdAt) || Date.now();
            const createdAt = Number(clean.createdAt) || endedAt;
            const rawSessionId = String(clean.sessionId || clean.id || '').trim()
                || `${cleanRoomCode}_${createdAt}${rematchCount > 0 ? `_r${rematchCount}` : ''}`;
            const docId = encodeFirestoreDocId(rawSessionId).slice(0, 180)
                || encodeFirestoreDocId(`live_${createdAt}_${i}`);
            const compositeKey = `${cleanRoomCode}_${createdAt}_${rematchCount}`;

            if (
                existingKeys.has(docId) ||
                existingKeys.has(rawSessionId) ||
                existingKeys.has(compositeKey) ||
                seenBatchKeys.has(docId) ||
                seenBatchKeys.has(rawSessionId) ||
                seenBatchKeys.has(compositeKey)
            ) {
                skippedCount++;
                continue;
            }

            seenBatchKeys.add(docId);
            seenBatchKeys.add(rawSessionId);
            seenBatchKeys.add(compositeKey);

            for (const strippedKey of STRIPPED_IMPORT_META_KEYS) {
                delete clean[strippedKey];
            }

            clean.sessionId = rawSessionId;
            clean.roomCode = cleanRoomCode;
            clean.rematchCount = rematchCount;
            clean.createdAt = createdAt;
            clean.endedAt = endedAt;
            clean.importedAt = Date.now();

            if (kind === 'hosted') {
                clean.hostUid = String(targetUid);
                clean.uid = String(targetUid);
                if (clean.sourceQuizKey && (!clean.liveSeriesKey || String(clean.liveSeriesKey).startsWith('quiz:'))) {
                    clean.liveSeriesKey = `quiz:${targetUid}:${String(clean.sourceQuizKey).trim()}`;
                }
                if (clean.hostPersonalStats && typeof clean.hostPersonalStats === 'object' && !Array.isArray(clean.hostPersonalStats)) {
                    clean.hostPersonalStats.uid = String(targetUid);
                    clean.hostPersonalStats.participantUid = String(targetUid);
                }
                if (Array.isArray(clean.topLeaderboard) && Array.isArray(clean.questionBreakdown)) {
                    delete clean.r2Key;
                    clean.archivedToR2 = false;
                }
            } else {
                clean.uid = String(targetUid);
                clean.participantUid = String(targetUid);
                clean.didParticipate = clean.didParticipate !== false;
            }

            const finalPayload = sanitizeForFirestore(clean);
            if (!finalPayload || typeof finalPayload !== 'object') {
                skippedCount++;
                continue;
            }
            ops.push({ docId, payload: finalPayload });
        }

        if (ops.length === 0) {
            if (typeof onProgress === 'function') onProgress(0, 0);
            return { importedCount: 0, skippedCount, totalCount: cappedRecords.length };
        }

        const chunks = chunkArray(ops, 400);
        let writtenCount = 0;
        for (const chunk of chunks) {
            const batch = writeBatch(db);
            for (const op of chunk) {
                batch.set(doc(db, 'users', targetUid, subcollectionName, op.docId), op.payload, { merge: true });
            }
            await batch.commit();
            writtenCount += chunk.length;
            if (typeof onProgress === 'function') {
                onProgress(writtenCount, ops.length);
            }
        }

        return {
            importedCount: writtenCount,
            skippedCount,
            totalCount: cappedRecords.length
        };
    },

    async importLiveTakenRecords(uid, records = [], options = {}) {
        return this._importLiveCollectionRecords(uid, 'liveJoinedHistory', records, {
            ...options,
            kind: 'taken'
        });
    },

    async importLiveHostedReports(uid, records = [], options = {}) {
        return this._importLiveCollectionRecords(uid, 'liveReports', records, {
            ...options,
            kind: 'hosted'
        });
    }
};

export const fetchLiveTakenPage = (options = {}) => firebaseAdapter.fetchLiveTakenPage(options);
export const fetchLiveHostedPage = (options = {}) => firebaseAdapter.fetchLiveHostedPage(options);
export const importLiveTakenRecords = (uid, records = [], options = {}) => firebaseAdapter.importLiveTakenRecords(uid, records, options);
export const importLiveHostedReports = (uid, records = [], options = {}) => firebaseAdapter.importLiveHostedReports(uid, records, options);
