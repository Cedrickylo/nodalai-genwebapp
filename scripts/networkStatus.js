import { state } from './state.js';
import {
    isFirebaseConfigured,
    setFirestoreNetworkEnabled,
    setRealtimeDbNetworkEnabled
} from './firebaseConfig.js';

export const LAZY_LOAD_TIMEOUT_MS = 10000;
const PROBE_TIMEOUT_MS = 4000;
const PROBE_RETRY_DELAY_MS = 350;
const MIN_PROBE_INTERVAL_MS = 4000;
const OFFLINE_RETRY_INTERVAL_MS = 20000;
const ONLINE_HEARTBEAT_INTERVAL_MS = 60000;

function isFirebaseSignedIn() {
    return state.authProvider === 'firebase' && Boolean(state.currentUser?.uid);
}

const connectivityListeners = new Set();
const r2StatusListeners = new Set();
let inFlightProbe = null;
let initialProbePromise = null;
let monitorInitialized = false;
let heartbeatTimerId = null;
let lastVisibilityProbeAt = 0;

/**
 * Returns true if the initial startup connectivity probe has completed at least once.
 * @returns {boolean}
 */
export function isInitialConnectivityChecked() {
    return Boolean(state.networkStatus?.lastCheckedAt > 0);
}

/**
 * Waits for the initial startup connectivity probe (bounded by maxWaitMs) so startup
 * cloud hydration doesn't fire doomed Firestore requests on a dead network.
 * @param {number} [maxWaitMs=3000]
 * @returns {Promise<boolean>}
 */
export async function waitForInitialConnectivityCheck(maxWaitMs = 3000) {
    if (isInitialConnectivityChecked()) {
        return isAppOnline();
    }
    const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    if (!browserOnline) {
        return false;
    }
    const pending = initialProbePromise || checkServerReachability({ force: true, silent: true });
    let timerId = null;
    try {
        const result = await Promise.race([
            pending.catch(() => false),
            new Promise((resolve) => {
                timerId = setTimeout(() => resolve(null), maxWaitMs);
            })
        ]);
        if (result === null) {
            return isAppOnline();
        }
        return Boolean(result);
    } finally {
        if (timerId !== null) clearTimeout(timerId);
    }
}

/**
 * Detects whether an error is a network/connectivity/offline timeout error.
 * @param {any} err
 * @returns {boolean}
 */
export function isLikelyNetworkError(err) {
    if (!err) return false;
    if (err.isTimeout || err.isOffline) return true;
    const code = String(err.code || '').toLowerCase();
    if (
        code === 'unavailable' ||
        code === 'deadline-exceeded' ||
        code === 'auth/network-request-failed' ||
        code === 'network-offline'
    ) {
        return true;
    }
    if (err.name === 'AbortError' || err instanceof TypeError) {
        return true;
    }
    const msg = String(err.message || err || '').toLowerCase();
    return (
        msg.includes('failed to fetch') ||
        msg.includes('networkerror') ||
        msg.includes('network request failed') ||
        msg.includes('err_name_not_resolved') ||
        msg.includes('err_internet_disconnected') ||
        msg.includes('client is offline') ||
        msg.includes('could not reach cloud firestore') ||
        msg.includes('timed out')
    );
}

/**
 * Returns true only when the browser reports network connectivity AND
 * Nodal AI backend / Firebase services are reachable.
 * @returns {boolean}
 */
export function isAppOnline() {
    const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    return Boolean(browserOnline && state.isServerReachable);
}

/**
 * Returns true when the Nodal AI / Gemini serverless API is reachable.
 * @returns {boolean}
 */
export function isApiReachable() {
    const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    return Boolean(browserOnline && state.networkStatus?.apiReachable);
}

/**
 * Returns true when Firebase services are reachable.
 * @returns {boolean}
 */
export function isFirebaseReachable() {
    const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    return Boolean(browserOnline && state.networkStatus?.firebaseReachable);
}

/**
 * Returns true when Firebase is reachable (app is online) but R2 cold archive storage
 * failed or is currently unreachable (degraded mode — Firestore stubs still work).
 * @returns {boolean}
 */
export function isR2Degraded() {
    return Boolean(isAppOnline() && state.networkStatus?.r2Reachable === false);
}

/**
 * Records R2 archive reachability without forcing the app into Offline Mode.
 * @param {boolean} reachable
 * @param {string} [reason='']
 */
export function reportR2Status(reachable, reason = '') {
    const nextReachable = Boolean(reachable);
    const prevReachable = state.networkStatus?.r2Reachable !== false;
    if (state.networkStatus) {
        state.networkStatus.r2Reachable = nextReachable;
        state.networkStatus.r2Reason = nextReachable ? '' : String(reason || 'r2_unreachable');
        state.networkStatus.r2UpdatedAt = Date.now();
    }
    if (prevReachable !== nextReachable) {
        const info = {
            reachable: nextReachable,
            degraded: Boolean(isAppOnline() && !nextReachable),
            reason: nextReachable ? '' : String(reason || 'r2_unreachable')
        };
        r2StatusListeners.forEach((cb) => {
            try {
                cb(info);
            } catch (err) {
                console.warn('[NetworkMonitor] R2 status listener error:', err);
            }
        });
    }
}

/**
 * Subscribes a callback to R2 archive reachability transitions.
 * @param {(info: { reachable: boolean, degraded: boolean, reason: string }) => void} callback
 * @returns {() => void}
 */
export function onR2StatusChange(callback) {
    if (typeof callback !== 'function') return () => {};
    r2StatusListeners.add(callback);
    return () => r2StatusListeners.delete(callback);
}

/**
 * Subscribes a callback to connectivity transitions:
 * cb({ online, previousOnline, browserOnline, reason, status, silent })
 * @param {(info: object) => void} callback
 * @returns {() => void} unsubscribe function
 */
export function onConnectivityChange(callback) {
    if (typeof callback !== 'function') return () => {};
    connectivityListeners.add(callback);
    return () => connectivityListeners.delete(callback);
}

function emitConnectivityChange({ online, previousOnline, reason, silent = false }) {
    const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    const payload = {
        online,
        previousOnline,
        browserOnline,
        reason,
        silent,
        status: { ...state.networkStatus }
    };
    connectivityListeners.forEach((cb) => {
        try {
            cb(payload);
        } catch (err) {
            console.warn('[NetworkMonitor] Connectivity listener error:', err);
        }
    });
}

function applyReachabilityState({
    apiReachable,
    firebaseReachable = state.networkStatus?.firebaseReachable ?? true,
    reason = '',
    silent = false
}) {
    const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    const previousOnline = Boolean(state.isServerReachable);
    let nextOnline = false;
    if (browserOnline) {
        if (isFirebaseSignedIn()) {
            nextOnline = Boolean(firebaseReachable);
        } else {
            nextOnline = Boolean(apiReachable || firebaseReachable);
        }
    }

    state.networkStatus = {
        ...(state.networkStatus || {}),
        apiReachable: Boolean(browserOnline && apiReachable),
        firebaseReachable: Boolean(browserOnline && firebaseReachable),
        r2Reachable: nextOnline ? (state.networkStatus?.r2Reachable ?? true) : false,
        lastCheckedAt: Date.now(),
        reason
    };
    state.isServerReachable = nextOnline;

    // Immediately pause or resume Firebase persistent streams so Firestore/RTDB never
    // keep retrying WebChannel streams in the background when offline/unreachable.
    setFirestoreNetworkEnabled(nextOnline).catch(() => {});
    setRealtimeDbNetworkEnabled(nextOnline);

    if (previousOnline !== nextOnline) {
        emitConnectivityChange({
            online: nextOnline,
            previousOnline,
            reason,
            silent
        });
        scheduleHeartbeat();
    }

    return nextOnline;
}

/**
 * Races an async operation against a timeout so blocked/stalled connections
 * fail fast and switch the app into Offline Mode instead of hanging.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} [ms=LAZY_LOAD_TIMEOUT_MS]
 * @param {string} [source='network']
 * @param {{ reportFailure?: boolean }} [options]
 * @returns {Promise<T>}
 */
export function withTimeout(promise, ms = LAZY_LOAD_TIMEOUT_MS, source = 'network', { reportFailure = true } = {}) {
    let timerId = null;
    let settled = false;
    const safePromise = Promise.resolve(promise);
    // Attach a quiet rejection sink when timeout wins so late Firestore rejections never become unhandled
    safePromise.catch(() => {});

    const timeoutPromise = new Promise((_, reject) => {
        timerId = setTimeout(() => {
            if (settled) return;
            settled = true;
            if (reportFailure) {
                reportNetworkFailure(source, 'timeout');
            }
            const err = new Error(`Network request timed out after ${ms}ms (${source})`);
            err.isTimeout = true;
            reject(err);
        }, ms);
    });

    return Promise.race([
        safePromise.then(
            (val) => {
                settled = true;
                return val;
            },
            (err) => {
                settled = true;
                throw err;
            }
        ),
        timeoutPromise
    ]).finally(() => {
        if (timerId !== null) clearTimeout(timerId);
    });
}

async function probeApiServer(timeoutMs = PROBE_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch('/api/generate-quiz', {
            method: 'GET',
            cache: 'no-store',
            headers: { Accept: 'application/json' },
            signal: controller.signal
        });

        const host = typeof window !== 'undefined' ? window.location.hostname : '';
        const isLocalDev = host === 'localhost' || host === '127.0.0.1';
        if (isLocalDev && res.status === 404) {
            return true;
        }

        if (!res.ok) return false;
        const data = await res.json().catch(() => null);
        return Boolean(data && data.status === 'ok');
    } catch (err) {
        return false;
    } finally {
        clearTimeout(timer);
    }
}

async function probeFirebaseServer(timeoutMs = PROBE_TIMEOUT_MS) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return false;
    }
    if (!isFirebaseConfigured()) {
        return true;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(`https://www.gstatic.com/generate_204?t=${Date.now()}`, {
            method: 'GET',
            mode: 'no-cors',
            cache: 'no-store',
            signal: controller.signal
        });
        // Real cross-origin no-cors 204 returns an opaque response (status 0).
        // A synthetic 503 from an older Service Worker or proxy returns non-opaque with res.ok === false.
        return res.type === 'opaque' || res.ok;
    } catch (err) {
        return false;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Probes only the Quiz Generation AI endpoint (/api/generate-quiz) and updates
 * `state.networkStatus.apiReachable` without switching the website into Offline Mode.
 * @param {number} [timeoutMs=PROBE_TIMEOUT_MS]
 * @returns {Promise<boolean>}
 */
export async function checkApiReachability(timeoutMs = PROBE_TIMEOUT_MS) {
    const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    if (!browserOnline) {
        if (state.networkStatus) {
            state.networkStatus.apiReachable = false;
            state.networkStatus.reason = 'browser_offline';
        }
        return false;
    }

    const ok = await probeApiServer(timeoutMs);
    if (state.networkStatus) {
        state.networkStatus.apiReachable = ok;
        state.networkStatus.lastCheckedAt = Date.now();
        if (!ok) {
            state.networkStatus.reason = 'api_unreachable';
        }
    }
    return ok;
}

/**
 * Probes Nodal AI backend (/api/generate-quiz) and Firebase connectivity to confirm
 * live server reachability even when navigator.onLine is true.
 * @param {{ force?: boolean, silent?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
export async function checkServerReachability({ force = false, silent = false } = {}) {
    const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    if (!browserOnline) {
        return applyReachabilityState({
            apiReachable: false,
            firebaseReachable: false,
            reason: 'browser_offline',
            silent
        });
    }

    const now = Date.now();
    if (!force && state.networkStatus?.lastCheckedAt && (now - state.networkStatus.lastCheckedAt < MIN_PROBE_INTERVAL_MS)) {
        return Boolean(state.isServerReachable);
    }

    if (inFlightProbe) {
        return inFlightProbe;
    }

    inFlightProbe = (async () => {
        try {
            const firebaseActive = isFirebaseSignedIn();

            let apiOk = false;
            let firebaseOk = false;

            if (firebaseActive) {
                [apiOk, firebaseOk] = await Promise.all([
                    probeApiServer(PROBE_TIMEOUT_MS),
                    probeFirebaseServer(PROBE_TIMEOUT_MS)
                ]);
                if (!firebaseOk && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
                    await new Promise((resolve) => setTimeout(resolve, PROBE_RETRY_DELAY_MS));
                    firebaseOk = await probeFirebaseServer(PROBE_TIMEOUT_MS);
                }
            } else {
                // Signed-out guest: probe own API first; only probe Firebase if API failed
                apiOk = await probeApiServer(PROBE_TIMEOUT_MS);
                if (!apiOk) {
                    firebaseOk = isFirebaseConfigured() ? await probeFirebaseServer(PROBE_TIMEOUT_MS) : false;

                    if (!firebaseOk && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
                        await new Promise((resolve) => setTimeout(resolve, PROBE_RETRY_DELAY_MS));
                        [apiOk, firebaseOk] = await Promise.all([
                            probeApiServer(PROBE_TIMEOUT_MS),
                            isFirebaseConfigured() ? probeFirebaseServer(PROBE_TIMEOUT_MS) : Promise.resolve(false)
                        ]);
                    }
                }
            }

            let reason = 'ok';
            if (firebaseActive) {
                reason = firebaseOk ? (apiOk ? 'ok' : 'api_unreachable') : 'firebase_unreachable';
            } else if (!apiOk && !firebaseOk) {
                reason = 'servers_unreachable';
            } else if (!apiOk) {
                reason = 'api_unreachable';
            }

            return applyReachabilityState({
                apiReachable: apiOk,
                firebaseReachable: firebaseOk,
                reason,
                silent
            });
        } finally {
            inFlightProbe = null;
        }
    })();

    return inFlightProbe;
}

/**
 * Passive tripwire called when an API/Firebase request fails due to network block or timeout.
 * API failures only mark the generation endpoint unavailable without switching to Offline Mode.
 * @param {'api'|'firebase'|'network'} [source='network']
 * @param {string} [detail='request_failed']
 */
export function reportNetworkFailure(source = 'network', detail = 'request_failed') {
    const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    if (source === 'api') {
        if (state.networkStatus) {
            state.networkStatus.apiReachable = false;
            state.networkStatus.lastCheckedAt = Date.now();
            state.networkStatus.reason = `api_${detail}`;
        }
        return;
    }

    if (!browserOnline) {
        applyReachabilityState({
            apiReachable: false,
            firebaseReachable: false,
            reason: 'browser_offline',
            silent: false
        });
        return;
    }

    // While the browser reports online and servers were previously confirmed reachable,
    // do not immediately force the entire app offline on a single slow/timed-out request
    // (which would abort concurrent cloud-sync/live-quiz requests and flash offline overlays).
    // Instead, run a live reachability probe and only switch offline if the probe fails.
    if (state.isServerReachable) {
        checkServerReachability({ force: true, silent: false }).catch(() => {});
        return;
    }

    const currentApi = Boolean(state.networkStatus?.apiReachable);
    const currentFirebase = Boolean(state.networkStatus?.firebaseReachable);

    const nextApi = source === 'network' ? false : currentApi;
    const nextFirebase = source === 'firebase' || source === 'network' ? false : currentFirebase;

    applyReachabilityState({
        apiReachable: nextApi,
        firebaseReachable: nextFirebase,
        reason: `${source}_${detail}`,
        silent: false
    });
}

function scheduleHeartbeat() {
    if (heartbeatTimerId !== null) {
        clearInterval(heartbeatTimerId);
        heartbeatTimerId = null;
    }

    const intervalMs = state.isServerReachable ? ONLINE_HEARTBEAT_INTERVAL_MS : OFFLINE_RETRY_INTERVAL_MS;
    heartbeatTimerId = setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
            return;
        }
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            return;
        }
        checkServerReachability({ force: true, silent: false }).catch(() => {});
    }, intervalMs);
}

/**
 * Initializes the reachability-aware network monitor on app startup.
 */
export function initNetworkMonitor() {
    if (monitorInitialized) return;
    monitorInitialized = true;

    window.addEventListener('offline', () => {
        applyReachabilityState({
            apiReachable: false,
            firebaseReachable: false,
            reason: 'browser_offline',
            silent: false
        });
    });

    window.addEventListener('online', () => {
        checkServerReachability({ force: true, silent: false }).catch(() => {});
    });

    const handleReturnToTab = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        const now = Date.now();
        if (now - lastVisibilityProbeAt < 15000) return;
        lastVisibilityProbeAt = now;
        checkServerReachability({ force: true, silent: false }).catch(() => {});
    };

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            handleReturnToTab();
        }
    });
    window.addEventListener('focus', handleReturnToTab);

    scheduleHeartbeat();

    // Non-blocking startup probe to detect blocked servers immediately
    initialProbePromise = checkServerReachability({ force: true, silent: false }).catch(() => false);
}
