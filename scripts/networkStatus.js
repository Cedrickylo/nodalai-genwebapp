import { state } from './state.js';

const PROBE_TIMEOUT_MS = 4000;
const PROBE_RETRY_DELAY_MS = 350;
const MIN_PROBE_INTERVAL_MS = 4000;
const OFFLINE_RETRY_INTERVAL_MS = 20000;
const ONLINE_HEARTBEAT_INTERVAL_MS = 60000;

function isPuterSignedIn() {
    return typeof puter !== 'undefined' && !!window.puter?.auth?.isSignedIn?.();
}

const connectivityListeners = new Set();
let inFlightProbe = null;
let monitorInitialized = false;
let heartbeatTimerId = null;
let lastVisibilityProbeAt = 0;

/**
 * Returns true only when the browser reports network connectivity AND
 * Nodal AI backend / Puter services are reachable.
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
 * Returns true when Puter cloud services are reachable.
 * @returns {boolean}
 */
export function isPuterReachable() {
    const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    return Boolean(browserOnline && state.networkStatus?.puterReachable);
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

function applyReachabilityState({ apiReachable, puterReachable, reason = '', silent = false }) {
    const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    const previousOnline = Boolean(state.isServerReachable);
    const nextOnline = !browserOnline
        ? false
        : (isPuterSignedIn() ? Boolean(puterReachable) : Boolean(puterReachable || apiReachable));

    state.networkStatus = {
        apiReachable: Boolean(browserOnline && apiReachable),
        puterReachable: Boolean(browserOnline && puterReachable),
        lastCheckedAt: Date.now(),
        reason
    };
    state.isServerReachable = nextOnline;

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
 * @param {number} [ms=4500]
 * @param {string} [source='network']
 * @returns {Promise<T>}
 */
export function withTimeout(promise, ms = 4500, source = 'network') {
    let timerId = null;
    const timeoutPromise = new Promise((_, reject) => {
        timerId = setTimeout(() => {
            reportNetworkFailure(source, 'timeout');
            const err = new Error(`Network request timed out after ${ms}ms (${source})`);
            err.isTimeout = true;
            reject(err);
        }, ms);
    });

    return Promise.race([promise, timeoutPromise]).finally(() => {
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

async function probePuterServer(timeoutMs = PROBE_TIMEOUT_MS) {
    if (typeof puter === 'undefined') {
        return false;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        await fetch('https://api.puter.com/', {
            method: 'GET',
            mode: 'no-cors',
            cache: 'no-store',
            signal: controller.signal
        });
        return true;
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
 * Probes Nodal AI backend (/api/generate-quiz) and Puter API to confirm
 * live server reachability even when navigator.onLine is true.
 * @param {{ force?: boolean, silent?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
export async function checkServerReachability({ force = false, silent = false } = {}) {
    const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    if (!browserOnline) {
        return applyReachabilityState({
            apiReachable: false,
            puterReachable: false,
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
            let [apiOk, puterOk] = await Promise.all([
                probeApiServer(PROBE_TIMEOUT_MS),
                probePuterServer(PROBE_TIMEOUT_MS)
            ]);

            const wouldBeOffline = isPuterSignedIn() ? !puterOk : (!puterOk && !apiOk);

            // Retry failing probe(s) once after a short delay only when they would put the app offline
            if (wouldBeOffline && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
                await new Promise((resolve) => setTimeout(resolve, PROBE_RETRY_DELAY_MS));
                if (typeof navigator === 'undefined' || navigator.onLine !== false) {
                    const [retryApiOk, retryPuterOk] = await Promise.all([
                        apiOk ? Promise.resolve(true) : probeApiServer(PROBE_TIMEOUT_MS),
                        puterOk ? Promise.resolve(true) : probePuterServer(PROBE_TIMEOUT_MS)
                    ]);
                    apiOk = retryApiOk;
                    puterOk = retryPuterOk;
                } else {
                    apiOk = false;
                    puterOk = false;
                }
            }

            let reason = 'ok';
            if (!apiOk && !puterOk) reason = 'servers_unreachable';
            else if (!apiOk) reason = 'api_unreachable';
            else if (!puterOk) reason = 'puter_unreachable';

            return applyReachabilityState({
                apiReachable: apiOk,
                puterReachable: puterOk,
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
 * Passive tripwire called when an API/Puter request fails due to network block or timeout.
 * API failures only mark the generation endpoint unavailable without switching to Offline Mode.
 * @param {'api'|'puter'|'network'} [source='network']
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

    const currentApi = Boolean(state.networkStatus?.apiReachable);
    const currentPuter = Boolean(state.networkStatus?.puterReachable);

    const nextApi = source === 'network' ? false : currentApi;
    const nextPuter = source === 'puter' || source === 'network' ? false : currentPuter;

    applyReachabilityState({
        apiReachable: browserOnline ? nextApi : false,
        puterReachable: browserOnline ? nextPuter : false,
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
            puterReachable: false,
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
    checkServerReachability({ force: true, silent: false }).catch(() => {});
}
