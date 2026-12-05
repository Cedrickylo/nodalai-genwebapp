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

let loadedRemoteConfig = null;
let inFlightConfigLoad = null;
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
 * Fetches Firebase Web config from `/api/firebase-config` (or optional local override on localhost).
 * Safe & non-throwing if unconfigured or when running on a static dev server without `/api/`.
 */
export async function loadFirebaseConfig({ force = false } = {}) {
    if (!force && isFirebaseConfigured()) {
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
                    if (data?.configured && data?.config && typeof data.config === 'object') {
                        loadedRemoteConfig = data.config;
                    }
                }
            }
        } catch {
            // Live /api/firebase-config unavailable; local XAMPP fallback handles localhost below.
        } finally {
            if (timer !== null) clearTimeout(timer);
        }

        if (!isFirebaseConfigured() && typeof window !== 'undefined') {
            const host = window.location.hostname;
            if (host === 'localhost' || host === '127.0.0.1') {
                try {
                    const localMod = await import('./firebaseConfig.local.js');
                    const localCfg = localMod?.default || localMod?.FIREBASE_LOCAL_CONFIG;
                    if (localCfg && typeof localCfg === 'object') {
                        loadedRemoteConfig = localCfg;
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
    const { initializeApp, getApps, getApp } = await import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-app.js`);
    const cfg = getFirebaseConfig();
    cachedApp = getApps().length ? getApp() : initializeApp(cfg);
    return cachedApp;
}

export async function getFirebaseAuth() {
    if (cachedAuth) return cachedAuth;
    const app = await getFirebaseApp();
    const { getAuth } = await import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-auth.js`);
    cachedAuth = getAuth(app);
    return cachedAuth;
}

export async function getFirebaseFirestore() {
    if (cachedDb) return cachedDb;
    const app = await getFirebaseApp();
    const {
        initializeFirestore,
        getFirestore,
        persistentLocalCache,
        persistentMultipleTabManager
    } = await import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-firestore.js`);
    try {
        cachedDb = initializeFirestore(app, {
            experimentalAutoDetectLongPolling: true,
            localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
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
