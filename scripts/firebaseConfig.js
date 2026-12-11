// scripts/firebaseConfig.js
// Loads public Firebase Web SDK configuration from Vercel Env Vars (/api/firebase-config)
// with fallback to the production domain (nodal.cedrickylo.cc) so the stripped legacy portal
// never fails when local env vars are absent.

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

const CONFIG_ENDPOINTS = [
    'https://nodal.cedrickylo.cc/api/firebase-config',
    '/api/firebase-config'
];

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

async function fetchConfigFromEndpoints(signal) {
    for (const url of CONFIG_ENDPOINTS) {
        try {
            const res = await fetch(url, {
                method: 'GET',
                headers: { Accept: 'application/json' },
                cache: 'no-store',
                signal
            });
            if (!res.ok) continue;
            const data = await res.json().catch(() => null);
            const candidate = data?.config || data?.firebaseConfig || data;
            if (isValidFirebaseConfigObject(candidate)) {
                return candidate;
            }
        } catch {
            // Try next endpoint
        }
    }
    return null;
}

let loadedRemoteConfig = readCachedFirebaseConfig();
let hasRefreshedRemoteConfig = false;
let inFlightConfigLoad = null;
let inFlightAppInit = null;
let inFlightAuthInit = null;
let cachedApp = null;
let cachedAuth = null;
let cachedDb = null;
let cachedRtdb = null;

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
 * Fetches Firebase Web config from `/api/firebase-config` or `https://nodal.cedrickylo.cc/api/firebase-config`
 * (or optional local override on localhost).
 */
export async function loadFirebaseConfig({ force = false } = {}) {
    if (!force && isFirebaseConfigured()) {
        if (!hasRefreshedRemoteConfig && typeof fetch === 'function') {
            hasRefreshedRemoteConfig = true;
            fetchConfigFromEndpoints()
                .then((cfg) => {
                    if (cfg) {
                        loadedRemoteConfig = cfg;
                        writeCachedFirebaseConfig(cfg);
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
        const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;

        try {
            if (typeof fetch === 'function') {
                const cfg = await fetchConfigFromEndpoints(controller ? controller.signal : undefined);
                if (cfg) {
                    loadedRemoteConfig = cfg;
                    writeCachedFirebaseConfig(cfg);
                    hasRefreshedRemoteConfig = true;
                }
            }
        } catch {
            // Fallback to local override below if available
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
                    // Optional gitignored local override file is absent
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
    const app = await getFirebaseApp();
    const {
        initializeFirestore,
        getFirestore,
        memoryLocalCache
    } = await import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-firestore.js`);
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
    return cachedDb;
}

export async function getFirebaseRealtimeDb() {
    if (cachedRtdb) return cachedRtdb;
    const app = await getFirebaseApp();
    const { getDatabase } = await import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-database.js`);
    cachedRtdb = getDatabase(app);
    return cachedRtdb;
}