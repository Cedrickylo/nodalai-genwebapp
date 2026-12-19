import { state } from '../state.js';
import { initializeAudio as initNativeAudio } from '../quizAudio.js';

export function isStorageCacheAllowed() {
    try {
        const raw = localStorage.getItem('nodal_cookie_consent_v1');
        if (!raw) return true;
        const parsed = JSON.parse(raw);
        if (parsed && parsed.preferences === false) return false;
        return true;
    } catch {
        return true;
    }
}

export function syncReduceMotionCheckboxes(checked) {
    const val = Boolean(checked);
    const cb1 = document.getElementById('reduce-motion-toggle');
    const cb2 = document.getElementById('reduce-motion-toggle-logged-out');
    if (cb1) cb1.checked = val;
    if (cb2) cb2.checked = val;
}

export function isReduceMotionActive() {
    let storedPref = null;
    try {
        storedPref = localStorage.getItem('nodal_reduce_motion');
    } catch {}
    if (storedPref === 'true') return true;
    if (storedPref === 'false') return document.documentElement.classList.contains('reduce-motion');
    return document.documentElement.classList.contains('reduce-motion') ||
        Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
}

export function applyAutoReduceMotionRuntime() {
    state.isReduceMotion = true;
    document.documentElement.classList.add('reduce-motion');
    syncReduceMotionCheckboxes(true);
}

/**
 * Automatically enables Reduce Motion when no explicit user preference exists
 * and the device/browser is constrained or rendering at low frame rates.
 * Never overrides an explicit user preference stored in localStorage.
 */
export function initAutoReduceMotionCheck() {
    try {
        const storedPref = localStorage.getItem('nodal_reduce_motion');
        if (storedPref === 'true' || storedPref === 'false') {
            return;
        }
    } catch (e) {}

    const rmMedia = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (rmMedia && !rmMedia._nodalReduceMotionBound) {
        rmMedia._nodalReduceMotionBound = true;
        const onOsMotionChange = (e) => {
            try {
                const prefNow = localStorage.getItem('nodal_reduce_motion');
                if (prefNow === 'true' || prefNow === 'false') return;
            } catch {}
            state.isReduceMotion = Boolean(e.matches);
            document.documentElement.classList.toggle('reduce-motion', state.isReduceMotion);
            syncReduceMotionCheckboxes(state.isReduceMotion);
        };
        if (typeof rmMedia.addEventListener === 'function') {
            rmMedia.addEventListener('change', onOsMotionChange);
        } else if (typeof rmMedia.addListener === 'function') {
            rmMedia.addListener(onOsMotionChange);
        }
    }

    const prefersReduced = rmMedia?.matches;
    const slowUpdate = window.matchMedia?.('(update: slow)')?.matches;
    const lowCores = typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency <= 2;
    const lowMemory = typeof navigator.deviceMemory === 'number' && navigator.deviceMemory <= 2;
    const saveData = Boolean(navigator.connection?.saveData);

    if (prefersReduced || slowUpdate || lowCores || lowMemory || saveData) {
        applyAutoReduceMotionRuntime();
        return;
    }

    // Lightweight non-blocking frame-rate probe after initial settle
    if (typeof requestAnimationFrame !== 'function') return;
    setTimeout(() => {
        if (document.visibilityState === 'hidden') return;
        try {
            const prefNow = localStorage.getItem('nodal_reduce_motion');
            if (prefNow === 'true' || prefNow === 'false') return;
        } catch (e) {}

        const deltas = [];
        let lastTime = performance.now();
        let count = 0;

        const sampleFrame = (now) => {
            if (document.visibilityState === 'hidden') return;
            const delta = now - lastTime;
            lastTime = now;
            if (count > 0 && delta > 0 && delta < 250) {
                deltas.push(delta);
            }
            count++;

            if (count < 15) {
                requestAnimationFrame(sampleFrame);
                return;
            }

            if (deltas.length < 6) return;
            const sorted = [...deltas].sort((a, b) => a - b);
            const median = sorted[Math.floor(sorted.length / 2)];
            const dropped = deltas.filter((d) => d > 50).length;

            if (median > 26 || dropped >= 4) {
                applyAutoReduceMotionRuntime();
            }
        };

        requestAnimationFrame(sampleFrame);
    }, 450);
}

const IN_APP_SW_BYPASS_REGEX = /FBAN|FBAV|FBIOS|FB_IAB|FB4A|Messenger|Instagram|Line\/|MicroMessenger|BytedanceWebview|Musical_ly|TikTok|Snapchat|LinkedInApp|Twitter|; wv\)/i;

export const SW_RELOAD_COOLDOWN_MS = 15000;

/**
 * Prevents Service Worker controllerchange reload loops:
 * - Never reload on first-ever SW claim (hadControllerAtBoot === false)
 * - Never reload unless main.js explicitly requested an update via SKIP_WAITING
 * - Enforce a 15-second cooldown across reloads
 */
export function shouldReloadOnServiceWorkerControllerChange({
    hadControllerAtBoot = false,
    swUpdateRequested = false,
    hasReloaded = false,
    lastReloadAt = 0,
    now = Date.now()
} = {}) {
    if (!hadControllerAtBoot || !swUpdateRequested || hasReloaded) return false;
    if (lastReloadAt && (now - Number(lastReloadAt)) < SW_RELOAD_COOLDOWN_MS) return false;
    return true;
}

/**
 * Returns true when running inside embedded in-app WebViews (e.g. Facebook Messenger)
 * that aggressively trap stale Service Worker website caches.
 */
export function shouldBypassServiceWorker() {
    const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
    return IN_APP_SW_BYPASS_REGEX.test(ua);
}

/**
 * Unregisters Service Workers and deletes ONLY website shell caches (nodal-ai-cache-*),
 * strictly preserving all user data (localStorage, IndexedDB, cookies, and nodal-offline-quizzes-v1).
 */
export async function cleanupWebsiteServiceWorkerCacheOnly() {
    let unregisteredCount = 0;
    let clearedWebsiteCaches = 0;
    const hadController = Boolean(typeof navigator !== 'undefined' && navigator.serviceWorker?.controller);

    try {
        if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
            const regs = await navigator.serviceWorker.getRegistrations();
            for (const reg of regs) {
                const ok = await reg.unregister().catch(() => false);
                if (ok) unregisteredCount++;
            }
        }
    } catch (e) {}

    try {
        if (typeof caches !== 'undefined' && typeof caches.keys === 'function') {
            const cacheNames = await caches.keys();
            for (const name of cacheNames) {
                if (name.startsWith('nodal-ai-cache-')) {
                    const deleted = await caches.delete(name).catch(() => false);
                    if (deleted) clearedWebsiteCaches++;
                }
            }
        }
    } catch (e) {}

    return { unregisteredCount, clearedWebsiteCaches, hadController };
}

export function setReduceMotion(enabled) {
    state.isReduceMotion = !!enabled;
    try {
        localStorage.setItem('nodal_reduce_motion', state.isReduceMotion ? 'true' : 'false');
    } catch {}
    document.documentElement.classList.toggle('reduce-motion', state.isReduceMotion);
    syncReduceMotionCheckboxes(state.isReduceMotion);
}

export const REDUCE_TRANSPARENCY_KEY = 'nodal_reduce_transparency';

function getStoredReduceTransparencyPref() {
    try {
        const val = localStorage.getItem(REDUCE_TRANSPARENCY_KEY);
        if (val === 'on' || val === 'off') return val;
    } catch {}
    return null;
}

export function getReduceTransparencyAutoReasons() {
    const reasons = [];
    try {
        if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-transparency: reduce)')?.matches) {
            reasons.push('os');
        }
    } catch {}
    try {
        if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function') {
            const hasBackdrop = CSS.supports('backdrop-filter', 'blur(1px)') || CSS.supports('-webkit-backdrop-filter', 'blur(1px)');
            if (!hasBackdrop) reasons.push('unsupported');
        }
    } catch {}
    try {
        if (typeof navigator !== 'undefined') {
            const lowMemory = typeof navigator.deviceMemory === 'number' && navigator.deviceMemory <= 4;
            const lowCores = typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency <= 4;
            const saveData = Boolean(navigator.connection?.saveData);
            if (lowMemory || lowCores || saveData) {
                reasons.push('low-capability');
            }
        }
    } catch {}
    return reasons;
}

export function syncReduceTransparencyCheckboxes(checked, isAutoEnabled = null) {
    const val = Boolean(checked);
    const storedPref = getStoredReduceTransparencyPref();
    const auto = isAutoEnabled !== null
        ? Boolean(isAutoEnabled)
        : (!storedPref && val && getReduceTransparencyAutoReasons().length > 0);
    const cb1 = document.getElementById('reduce-transparency-toggle');
    const cb2 = document.getElementById('reduce-transparency-toggle-logged-out');
    [cb1, cb2].forEach((cb) => {
        if (!cb) return;
        cb.checked = val;
        cb.setAttribute('aria-checked', val ? 'true' : 'false');
    });
    const b1 = document.getElementById('reduce-transparency-auto-badge');
    const b2 = document.getElementById('reduce-transparency-auto-badge-logged-out');
    [b1, b2].forEach((badge) => {
        if (!badge) return;
        badge.classList.toggle('hidden', !auto);
    });
}

export function isReduceTransparencyActive() {
    const storedPref = getStoredReduceTransparencyPref();
    if (storedPref === 'on') return true;
    if (storedPref === 'off') return false;
    return document.documentElement.classList.contains('reduce-transparency') ||
        getReduceTransparencyAutoReasons().length > 0;
}

export function applyAutoReduceTransparencyRuntime() {
    state.isReduceTransparency = true;
    document.documentElement.classList.add('reduce-transparency');
    syncReduceTransparencyCheckboxes(true, true);
}

/**
 * Automatically enables Reduce Transparency & Blur when no explicit user override
 * ('on' / 'off') exists in localStorage and the OS, browser, or device signals need it.
 */
export function initAutoReduceTransparencyCheck() {
    const storedPref = getStoredReduceTransparencyPref();
    if (storedPref === 'on') {
        state.isReduceTransparency = true;
        document.documentElement.classList.add('reduce-transparency');
        syncReduceTransparencyCheckboxes(true, false);
        return;
    }
    if (storedPref === 'off') {
        state.isReduceTransparency = false;
        document.documentElement.classList.remove('reduce-transparency');
        syncReduceTransparencyCheckboxes(false, false);
        return;
    }

    const rtMedia = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-reduced-transparency: reduce)') : null;
    if (rtMedia && !rtMedia._nodalReduceTransparencyBound) {
        rtMedia._nodalReduceTransparencyBound = true;
        const onOsTransparencyChange = () => {
            if (getStoredReduceTransparencyPref() !== null) return;
            const active = getReduceTransparencyAutoReasons().length > 0;
            state.isReduceTransparency = active;
            document.documentElement.classList.toggle('reduce-transparency', active);
            syncReduceTransparencyCheckboxes(active, active);
        };
        if (typeof rtMedia.addEventListener === 'function') {
            rtMedia.addEventListener('change', onOsTransparencyChange);
        } else if (typeof rtMedia.addListener === 'function') {
            rtMedia.addListener(onOsTransparencyChange);
        }
    }

    const shouldEnable = getReduceTransparencyAutoReasons().length > 0;
    state.isReduceTransparency = shouldEnable;
    document.documentElement.classList.toggle('reduce-transparency', shouldEnable);
    syncReduceTransparencyCheckboxes(shouldEnable, shouldEnable);
}

export function setReduceTransparency(enabled) {
    state.isReduceTransparency = !!enabled;
    try {
        localStorage.setItem(REDUCE_TRANSPARENCY_KEY, state.isReduceTransparency ? 'on' : 'off');
    } catch {}
    document.documentElement.classList.toggle('reduce-transparency', state.isReduceTransparency);
    syncReduceTransparencyCheckboxes(state.isReduceTransparency, false);
}

/**
 * Device Orientation Lock Check & Auto-Rotation Prevention:
 * Checks if the user's device has orientation lock enabled (e.g., Portrait Lock in OS settings).
 * If the device has orientation lock enabled, it actively prevents auto-rotating of the website.
 * Monitors screen orientation changes and passive accelerometer tilt (DeviceOrientationEvent) to detect
 * when the physical device is rotated while the system orientation remains locked.
 */
export function initDeviceOrientationLockCheck() {
    // 1. Check current orientation state
    const checkOrientationState = () => {
        const isScreenOrientationSupported = !!(window.screen && window.screen.orientation);
        const currentAngle = isScreenOrientationSupported 
            ? (window.screen.orientation.angle || 0) 
            : (typeof window.orientation === 'number' ? window.orientation : 0);
        const currentType = isScreenOrientationSupported ? (window.screen.orientation.type || '') : '';
        const isPortrait = currentType.includes('portrait') || currentAngle === 0 || window.innerHeight >= window.innerWidth;
        
        return { isPortrait, currentType, currentAngle };
    };

    // 2. Passive sensor check: detect if physical tilt occurs while OS orientation lock holds viewport steady
    if (typeof window !== 'undefined' && 'DeviceOrientationEvent' in window) {
        window.addEventListener('deviceorientation', (e) => {
            const gamma = e.gamma; // tilt left/right (-90 to 90)
            const beta = e.beta;   // tilt front/back (-180 to 180)
            if (gamma === null || beta === null) return;

            // Physical device is tilted sideways in landscape posture
            const isPhysicalLandscape = Math.abs(gamma) > 55 || (Math.abs(beta) < 40 && Math.abs(gamma) > 45);
            const orientationAngle = (window.screen?.orientation?.angle !== undefined)
                ? window.screen.orientation.angle
                : (typeof window.orientation === 'number' ? window.orientation : 0);

            // If physical device is tilted sideways, BUT the screen orientation angle remains at 0° (portrait),
            // the device OS has orientation lock explicitly enabled!
            if (isPhysicalLandscape && orientationAngle === 0) {
                state.isDeviceOrientationLocked = true;
                document.documentElement.classList.add('device-orientation-locked');
                
                // Prevent any programmatic or delayed rotation of website
                if (window.screen?.orientation?.lock) {
                    try {
                        window.screen.orientation.lock('portrait').catch(() => {});
                    } catch (err) {}
                }
            } else if (!isPhysicalLandscape && orientationAngle === 0) {
                // Device held vertically; preserve locked state if established
                document.documentElement.classList.toggle('device-orientation-locked', state.isDeviceOrientationLocked);
            } else if (orientationAngle !== 0) {
                // Device physically rotated AND screen angle changed (auto-rotate was allowed by OS)
                state.isDeviceOrientationLocked = false;
                document.documentElement.classList.remove('device-orientation-locked');
            }
        }, { passive: true });
    }

    // 3. Screen orientation change listener: if orientation lock is enabled, disallow auto-rotating
    if (window.screen?.orientation) {
        window.screen.orientation.addEventListener('change', () => {
            if (state.isDeviceOrientationLocked) {
                try {
                    if (window.screen.orientation.lock) {
                        window.screen.orientation.lock('portrait').catch(() => {});
                    }
                } catch (e) {}
            }
        });
    }

    // 4. Initial check
    const initial = checkOrientationState();
    if (initial.isPortrait) {
        document.documentElement.classList.add('orientation-portrait');
    }
}

export function initializeAudio() {
    initNativeAudio();
}
