// scripts/firebaseConfig.js
// Loads public Firebase Web SDK configuration from Vercel Env Vars (/api/firebase-config)
// so this open-source repository stays free of project-specific keys.
// For local static dev without Vercel CLI, create a gitignored `scripts/firebaseConfig.local.js`
// or set `window.__NODAL_FIREBASE_CONFIG__`.

export const FIREBASE_SDK_VERSION = '11.6.0';

export const FIREBASE_WEB_CONFIG = {
    apiKey: '',
    authDomain: '',
    projectId: '',
    databaseURL: '',
    storageBucket: '',
    messagingSenderId: '',
    appId: ''
};

const FIREBASE_CONFIG_CACHE_KEY = 'nodal_firebase_web_config_v1';

function isValidFirebaseConfigObject(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    const required = [cfg.apiKey, cfg.authDomain, cfg.projectId, cfg.appId];
    return required.every((v) => Boolean(v && typeof v === 'string' && !v.includes('YOUR_')));
}

function readCachedFirebaseConfig() {
    try {
        if (typeof localStorage === 'undefined') return null;
        const raw = localStorage.getItem(FIREBASE_CONFIG_CACHE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return isValidFirebaseConfigObject(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

function writeCachedFirebaseConfig(cfg) {
    try {
        if (typeof localStorage === 'undefined' || !isValidFirebaseConfigObject(cfg)) return;
        localStorage.setItem(FIREBASE_CONFIG_CACHE_KEY, JSON.stringify(cfg));
    } catch {
        // Ignore quota / private-mode storage failures
    }
}

let loadedRemoteConfig = readCachedFirebaseConfig();
let hasRefreshedRemoteConfig = false;
let inFlightConfigLoad = null;
let inFlightAppInit = null;
let inFlightAuthInit = null;
let inFlightDbInit = null;
let cachedApp = null;
let cachedAuth = null;
let cachedDb = null;
let cachedRtdb = null;
let cachedFirestoreMod = null;
let cachedRtdbMod = null;
let desiredFirestoreOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
let currentFirestoreOnline = null;
let desiredRtdbOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
let currentRtdbOnline = null;

/**
 * Returns the merged Firebase Web App config (defaults < /api/firebase-config < runtime override).
 */
export function getFirebaseConfig() {
    const runtimeOverride = (
        typeof window !== 'undefined' &&
        window.__NODAL_FIREBASE_CONFIG__ &&
        typeof window.__NODAL_FIREBASE_CONFIG__ === 'object'
    )
        ? window.__NODAL_FIREBASE_CONFIG__
        : null;

    return {
        ...FIREBASE_WEB_CONFIG,
        ...(loadedRemoteConfig || {}),
        ...(runtimeOverride || {})
    };
}

/**
 * Returns true once valid non-placeholder Firebase Web App config values are available.
 */
export function isFirebaseConfigured() {
    const cfg = getFirebaseConfig();
    if (!cfg || !cfg.apiKey || !cfg.authDomain || !cfg.projectId || !cfg.appId) return false;
    const required = [cfg.apiKey, cfg.authDomain, cfg.projectId, cfg.appId];
    return required.every((v) => Boolean(v && typeof v === 'string' && !v.includes('YOUR_')));
}

/**
 * Fetches Firebase Web config from `/api/firebase-config` (or optional local override on localhost).
 * Safe & non-throwing if unconfigured or when running on a static dev server without `/api/`.
 */
export async function loadFirebaseConfig({ force = false } = {}) {
    if (!force && isFirebaseConfigured()) {
        if (!hasRefreshedRemoteConfig && typeof fetch === 'function' && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
            hasRefreshedRemoteConfig = true;
            // Refresh cached public config silently in the background without blocking startup
            fetch('/api/firebase-config', {
                method: 'GET',
                headers: { Accept: 'application/json' }
            })
                .then((res) => (res.ok ? res.json().catch(() => null) : null))
                .then((data) => {
                    if (data?.configured && isValidFirebaseConfigObject(data?.config)) {
                        loadedRemoteConfig = data.config;
                        writeCachedFirebaseConfig(data.config);
                    }
                })
                .catch(() => {});
        }
        return getFirebaseConfig();
    }

    if (inFlightConfigLoad && !force) {
        return inFlightConfigLoad;
    }

    inFlightConfigLoad = (async () => {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 4000) : null;

        try {
            if (typeof fetch === 'function') {
                const res = await fetch('/api/firebase-config', {
                    method: 'GET',
                    headers: { Accept: 'application/json' },
                    signal: controller ? controller.signal : undefined
                });
                if (res.ok) {
                    const data = await res.json().catch(() => null);
                    if (data?.configured && isValidFirebaseConfigObject(data?.config)) {
                        loadedRemoteConfig = data.config;
                        writeCachedFirebaseConfig(data.config);
                        hasRefreshedRemoteConfig = true;
                    }
                }
            }
        } catch {
            // Live /api/firebase-config unavailable; local override fallback handles localhost below.
        } finally {
            if (timer !== null) clearTimeout(timer);
        }

        if (!isFirebaseConfigured() && typeof window !== 'undefined') {
            const host = window.location.hostname;
            if (host === 'localhost' || host === '127.0.0.1') {
                try {
                    const localMod = await import('./firebaseConfig.local.js');
                    const localCfg = localMod?.default || localMod?.FIREBASE_LOCAL_CONFIG;
                    if (isValidFirebaseConfigObject(localCfg)) {
                        loadedRemoteConfig = localCfg;
                        writeCachedFirebaseConfig(localCfg);
                    }
                } catch {
                    // Optional gitignored local override file is absent; stay safely unconfigured.
                }
            }
        }

        return getFirebaseConfig();
    })().finally(() => {
        inFlightConfigLoad = null;
    });

    return inFlightConfigLoad;
}

function assertConfigured() {
    if (!isFirebaseConfigured()) {
        const err = new Error('Firebase is not configured yet. Set FIREBASE_* env vars in Vercel or scripts/firebaseConfig.local.js.');
        err.code = 'firebase/not-configured';
        throw err;
    }
}

export async function getFirebaseApp() {
    await loadFirebaseConfig();
    assertConfigured();
    if (cachedApp) return cachedApp;
    if (inFlightAppInit) return inFlightAppInit;

    inFlightAppInit = (async () => {
        const { initializeApp, getApps, getApp } = await import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-app.js`);
        const cfg = getFirebaseConfig();
        cachedApp = getApps().length ? getApp() : initializeApp(cfg);
        return cachedApp;
    })().finally(() => {
        inFlightAppInit = null;
    });

    return inFlightAppInit;
}

export async function getFirebaseAuth() {
    if (cachedAuth) return cachedAuth;
    if (inFlightAuthInit) return inFlightAuthInit;

    inFlightAuthInit = (async () => {
        const app = await getFirebaseApp();
        const {
            initializeAuth,
            getAuth,
            indexedDBLocalPersistence,
            browserLocalPersistence,
            browserPopupRedirectResolver,
            setPersistence
        } = await import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-auth.js`);
        try {
            // Prioritize synchronous localStorage (browserLocalPersistence) so sessions flush immediately
            // and survive abrupt browser/PWA closes on production hosts.
            cachedAuth = initializeAuth(app, {
                persistence: [browserLocalPersistence, indexedDBLocalPersistence],
                popupRedirectResolver: browserPopupRedirectResolver
            });
        } catch {
            cachedAuth = getAuth(app);
            await setPersistence(cachedAuth, browserLocalPersistence)
                .catch(() => setPersistence(cachedAuth, indexedDBLocalPersistence))
                .catch(() => {});
        }
        return cachedAuth;
    })().finally(() => {
        inFlightAuthInit = null;
    });

    return inFlightAuthInit;
}

export async function getFirebaseFirestore() {
    if (cachedDb) return cachedDb;
    if (inFlightDbInit) return inFlightDbInit;

    inFlightDbInit = (async () => {
        const app = await getFirebaseApp();
        const mod = await import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-firestore.js`);
        cachedFirestoreMod = mod;
        const {
            initializeFirestore,
            getFirestore,
            memoryLocalCache,
            setLogLevel,
            disableNetwork
        } = mod;
        try {
            if (typeof setLogLevel === 'function') {
                setLogLevel('error');
            }
        } catch {}
        try {
            cachedDb = initializeFirestore(app, {
                experimentalAutoDetectLongPolling: true,
                localCache: memoryLocalCache()
            });
        } catch {
            try {
                cachedDb = initializeFirestore(app, {
                    experimentalAutoDetectLongPolling: true
                });
            } catch {
                cachedDb = getFirestore(app);
            }
        }
        if (!desiredFirestoreOnline && typeof disableNetwork === 'function') {
            currentFirestoreOnline = false;
            await disableNetwork(cachedDb).catch(() => {});
        } else {
            currentFirestoreOnline = true;
        }
        return cachedDb;
    })().finally(() => {
        inFlightDbInit = null;
    });

    return inFlightDbInit;
}

export async function setFirestoreNetworkEnabled(enabled) {
    const next = Boolean(enabled);
    desiredFirestoreOnline = next;
    if (!cachedDb || !cachedFirestoreMod) return;
    if (currentFirestoreOnline === next) return;
    currentFirestoreOnline = next;
    try {
        if (next && typeof cachedFirestoreMod.enableNetwork === 'function') {
            await cachedFirestoreMod.enableNetwork(cachedDb);
        } else if (!next && typeof cachedFirestoreMod.disableNetwork === 'function') {
            await cachedFirestoreMod.disableNetwork(cachedDb);
        }
    } catch {
        // Ignore transient SDK toggle errors during shutdown/offline transitions
    }
}

export function isFirestoreNetworkEnabled() {
    return desiredFirestoreOnline;
}

export async function getFirebaseRealtimeDb() {
    if (cachedRtdb) return cachedRtdb;
    const app = await getFirebaseApp();
    const mod = await import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-database.js`);
    cachedRtdbMod = mod;
    cachedRtdb = mod.getDatabase(app);
    if (!desiredRtdbOnline && typeof mod.goOffline === 'function') {
        currentRtdbOnline = false;
        try { mod.goOffline(cachedRtdb); } catch {}
    } else {
        currentRtdbOnline = true;
    }
    return cachedRtdb;
}

export function setRealtimeDbNetworkEnabled(enabled) {
    const next = Boolean(enabled);
    desiredRtdbOnline = next;
    if (!cachedRtdb || !cachedRtdbMod) return;
    if (currentRtdbOnline === next) return;
    currentRtdbOnline = next;
    try {
        if (next && typeof cachedRtdbMod.goOnline === 'function') {
            cachedRtdbMod.goOnline(cachedRtdb);
        } else if (!next && typeof cachedRtdbMod.goOffline === 'function') {
            cachedRtdbMod.goOffline(cachedRtdb);
        }
    } catch {
        // Ignore transient RTDB toggle errors
    }
}
