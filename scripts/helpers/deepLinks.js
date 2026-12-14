import { state } from '../state.js';

export const PENDING_DEEPLINK_STORAGE_KEY = 'nodal_pending_deeplink_v1';
export const PENDING_DEEPLINK_TTL_MS = 10 * 60 * 1000;
export const ALLOWED_LEGACY_SHARE_HOSTS = /(^|\.)puter\.(com|site)$/i;

export function parseAndValidateDeepLink(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const type = typeof raw.type === 'string' ? raw.type.trim() : '';
    const rawValue = typeof raw.value === 'string' ? raw.value.trim() : '';
    const capturedAt = typeof raw.capturedAt === 'number' && Number.isFinite(raw.capturedAt)
        ? raw.capturedAt
        : Date.now();

    if (Date.now() - capturedAt > PENDING_DEEPLINK_TTL_MS || capturedAt - Date.now() > 60000) {
        return null;
    }

    if (type === 'share-firebase') {
        if (!/^[a-zA-Z0-9_-]{6,32}$/.test(rawValue)) return null;
        return { type, value: rawValue, capturedAt };
    }

    if (type === 'share-legacy') {
        try {
            const parsed = new URL(rawValue);
            if (parsed.protocol !== 'https:' || !ALLOWED_LEGACY_SHARE_HOSTS.test(parsed.hostname)) {
                return null;
            }
            return { type, value: parsed.href, capturedAt };
        } catch {
            return null;
        }
    }

    if (type === 'live-join') {
        const normalizedCode = rawValue.toUpperCase();
        if (!/^[A-Z0-9]{4,10}$/.test(normalizedCode)) return null;
        return { type, value: normalizedCode, capturedAt };
    }

    return null;
}

export function extractDeepLinkFromSearch(search = (typeof window !== 'undefined' ? window.location.search : '')) {
    try {
        const params = new URLSearchParams(search || '');
        const fbShareId = (params.get('s') || '').trim();
        if (fbShareId) {
            return parseAndValidateDeepLink({ type: 'share-firebase', value: fbShareId, capturedAt: Date.now() });
        }
        const legacyShareUrl = (params.get('share') || '').trim();
        if (legacyShareUrl) {
            return parseAndValidateDeepLink({ type: 'share-legacy', value: legacyShareUrl, capturedAt: Date.now() });
        }
        const joinCode = (params.get('join') || '').trim().toUpperCase();
        if (joinCode) {
            return parseAndValidateDeepLink({ type: 'live-join', value: joinCode, capturedAt: Date.now() });
        }
    } catch {}
    return null;
}

export function persistPendingDeepLink(entry) {
    const validated = parseAndValidateDeepLink(entry);
    if (!validated) return null;
    try {
        sessionStorage.setItem(PENDING_DEEPLINK_STORAGE_KEY, JSON.stringify(validated));
    } catch {}
    return validated;
}

export function capturePendingDeepLinkFromUrl() {
    const entry = extractDeepLinkFromSearch();
    if (!entry) return null;
    return persistPendingDeepLink(entry);
}

export function getPendingDeepLink() {
    try {
        const raw = sessionStorage.getItem(PENDING_DEEPLINK_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        const validated = parseAndValidateDeepLink(parsed);
        if (!validated) {
            sessionStorage.removeItem(PENDING_DEEPLINK_STORAGE_KEY);
            return null;
        }
        return validated;
    } catch {
        try { sessionStorage.removeItem(PENDING_DEEPLINK_STORAGE_KEY); } catch {}
        return null;
    }
}

export function clearPendingDeepLink({ clearActive = false } = {}) {
    try {
        sessionStorage.removeItem(PENDING_DEEPLINK_STORAGE_KEY);
    } catch {}
    if (clearActive) {
        state.activeDeepLink = null;
    }
}

export function setActiveDeepLink(entry) {
    state.activeDeepLink = parseAndValidateDeepLink(entry);
    return state.activeDeepLink;
}

export function clearActiveDeepLink() {
    state.activeDeepLink = null;
}

export function hasPendingOrActiveDeepLink() {
    if (state.activeDeepLink) return true;
    if (getPendingDeepLink()) return true;
    if (extractDeepLinkFromSearch()) return true;
    if (typeof document !== 'undefined') {
        const sharedModal = document.getElementById('shared-quiz-modal');
        if (sharedModal && !sharedModal.classList.contains('hidden')) return true;
        const joinModal = document.getElementById('live-join-modal');
        if (joinModal && !joinModal.classList.contains('hidden')) return true;
    }
    return false;
}
