// scripts/domainMigration.js
// Cross-domain migration handoff between nodal-gamma.vercel.app (old) and nodal.cedrickylo.cc (new).
// Supports local testing on localhost:3000 (old) and localhost:3001 (new).

import { loadFirebaseConfig, isFirebaseConfigured } from './firebaseConfig.js';
import { firebaseAdapter } from './adapters/firebaseAdapter.js';
import { getActiveAuthProvider, syncActiveProviderState } from './authProvider.js';
import { checkServerReachability } from './networkStatus.js';
import { openPuterToFirebaseWizard } from './puterToFirebaseWizard.js';
import {
    showToast,
    customConfirm,
    loginToPuter,
    updateAuthUI,
    syncHistoryWithCloud,
    populateAccountData,
    showLoadingOverlay,
    hideLoadingOverlay
} from './helpers.js';

export const OLD_DOMAIN_HOST = 'nodal-gamma.vercel.app';
export const NEW_DOMAIN_HOST = 'nodal.cedrickylo.cc';

const BANNER_DISMISS_KEY = 'nodal_domain_banner_dismissed';
const MIGRATE_HASH_PREFIX = '#migrate=';

export function isOldDomainHost() {
    if (typeof window === 'undefined' || !window.location) return false;
    const h = window.location.hostname;
    const p = window.location.port;
    return h === OLD_DOMAIN_HOST || p === '3000';
}

export function isNewDomainHost() {
    if (typeof window === 'undefined' || !window.location) return false;
    const h = window.location.hostname;
    const p = window.location.port;
    return h === NEW_DOMAIN_HOST || p === '3001';
}

export function getOldDomainOrigin() {
    if (typeof window !== 'undefined' && window.location?.port === '3000') {
        return window.location.origin;
    }
    return `https://${OLD_DOMAIN_HOST}`;
}

export function getNewDomainOrigin() {
    if (typeof window !== 'undefined' && (window.location?.port === '3001' || window.location?.port === '3000')) {
        return `${window.location.protocol}//${window.location.hostname}:3001`;
    }
    return `https://${NEW_DOMAIN_HOST}`;
}

export function getAllowedReturnOrigins() {
    const set = new Set([`https://${NEW_DOMAIN_HOST}`]);
    if (typeof window !== 'undefined' && window.location) {
        const host = window.location.hostname;
        const proto = window.location.protocol;
        set.add(`${proto}//${host}:3001`);
        set.add('http://localhost:3001');
        set.add('http://127.0.0.1:3001');
    }
    return set;
}

export function getNewDomainMigrationRedirectUrl() {
    return `${getOldDomainOrigin()}/?migrate=1&return=${encodeURIComponent(getNewDomainOrigin())}`;
}

/**
 * Validates ?migrate=1 and ?return= against an exact origin allowlist to prevent open redirects.
 * @returns {{ active: boolean, returnOrigin: string | null, invalidReturn: boolean }}
 */
export function getMigrationModeParams() {
    if (typeof window === 'undefined') {
        return { active: false, returnOrigin: null, invalidReturn: false };
    }
    const params = new URLSearchParams(window.location.search);
    if (params.get('migrate') !== '1') {
        return { active: false, returnOrigin: null, invalidReturn: false };
    }
    const rawReturn = (params.get('return') || '').trim().replace(/\/+$/, '');
    const allowed = getAllowedReturnOrigins();
    if (!allowed.has(rawReturn)) {
        return { active: true, returnOrigin: null, invalidReturn: true };
    }
    return { active: true, returnOrigin: rawReturn, invalidReturn: false };
}

async function createMigrationCode() {
    const idToken = await firebaseAdapter.getIdToken();
    if (!idToken) {
        throw new Error('Firebase session token unavailable.');
    }
    const res = await fetch('/api/migrate-session', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-csrf-token': 'nodal-domain-migration',
            Authorization: `Bearer ${idToken}`
        },
        body: JSON.stringify({ action: 'create' })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.code) {
        throw new Error(data?.error || `Failed to create migration code (${res.status})`);
    }
    return data.code;
}

async function exchangeMigrationCode(code) {
    const res = await fetch('/api/migrate-session', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-csrf-token': 'nodal-domain-migration'
        },
        body: JSON.stringify({ action: 'exchange', code })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.customToken) {
        throw new Error(data?.error || `Failed to exchange migration code (${res.status})`);
    }
    return data.customToken;
}

async function redirectWithSessionHandoff(targetOrigin) {
    const allowed = getAllowedReturnOrigins();
    if (!allowed.has(targetOrigin)) {
        throw new Error('Blocked redirect to unapproved origin.');
    }
    const code = await createMigrationCode();
    window.location.href = `${targetOrigin}/#migrate=${encodeURIComponent(code)}`;
}

/**
 * Extracts #migrate=<code> from location.hash and clears the hash immediately via history.replaceState.
 * Must run before initRouter() so the router does not interpret #migrate= as a view route.
 */
export function captureAndClearMigrationHash() {
    if (typeof window === 'undefined') return null;
    const hash = window.location.hash || '';
    if (!hash.startsWith(MIGRATE_HASH_PREFIX)) return null;

    const rawCode = hash.slice(MIGRATE_HASH_PREFIX.length).trim();
    window.history.replaceState(null, '', window.location.pathname + window.location.search);

    if (!rawCode) return null;
    try {
        return decodeURIComponent(rawCode).trim() || null;
    } catch {
        return rawCode;
    }
}

/**
 * Exchanges a one-time migration code for a Firebase custom token and signs in.
 */
export async function completeMigrationHashHandoff(code) {
    if (!code) return false;
    const newDomainDisplay = isNewDomainHost() && window.location.port === '3001'
        ? `${window.location.hostname}:3001`
        : NEW_DOMAIN_HOST;
    try {
        showLoadingOverlay(
            'Transferring Session',
            `Signing you in on ${newDomainDisplay}...`
        );
        await loadFirebaseConfig();
        if (!isFirebaseConfigured()) {
            throw new Error('Firebase is not configured on this domain.');
        }
        const customToken = await exchangeMigrationCode(code);
        await firebaseAdapter.signInWithCustomToken(customToken);
        await syncActiveProviderState();
        await checkServerReachability({ force: true, silent: true }).catch(() => {});
        await updateAuthUI().catch(() => {});
        await syncHistoryWithCloud(false).catch(() => {});
        await populateAccountData().catch(() => {});
        showToast(`Signed in! Welcome to ${newDomainDisplay}.`, 4000, 'success');
        return true;
    } catch (err) {
        console.error('[DomainMigration] Hash handoff failed:', err);
        showToast(err?.message || 'Session transfer link expired or invalid. Please sign in again.', 5000, 'warning');
        return false;
    } finally {
        hideLoadingOverlay();
    }
}

/**
 * Shows the dismissible migration banner on nodal-gamma.vercel.app (or local port 3000).
 */
export function initOldDomainBanner() {
    if (!isOldDomainHost()) return;
    try {
        if (sessionStorage.getItem(BANNER_DISMISS_KEY) === 'true') return;
    } catch {}

    const banner = document.getElementById('domain-migration-banner');
    if (!banner) return;

    banner.classList.remove('hidden');
    document.body.classList.add('has-domain-banner');

    const newDomainDisplay = window.location.port === '3000'
        ? `${window.location.hostname}:3001`
        : NEW_DOMAIN_HOST;

    const bannerTitleText = banner.querySelector('strong');
    if (bannerTitleText) {
        bannerTitleText.textContent = `We've moved to ${newDomainDisplay}`;
    }

    const updateBannerHeight = () => {
        if (!banner.classList.contains('hidden')) {
            const height = banner.offsetHeight || 56;
            document.documentElement.style.setProperty('--netlify-banner-height', `${height}px`);
        } else {
            document.documentElement.style.setProperty('--netlify-banner-height', '0px');
        }
    };
    updateBannerHeight();
    if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(updateBannerHeight).observe(banner);
    }
    window.addEventListener('resize', updateBannerHeight);

    const dismissBtn = document.getElementById('domain-banner-dismiss-btn');
    if (dismissBtn) {
        dismissBtn.onclick = () => {
            banner.classList.add('hidden');
            document.body.classList.remove('has-domain-banner');
            document.documentElement.style.setProperty('--netlify-banner-height', '0px');
            try { sessionStorage.setItem(BANNER_DISMISS_KEY, 'true'); } catch {}
        };
    }

    const goBtn = document.getElementById('domain-banner-go-btn');
    if (goBtn) {
        const goBtnSpan = goBtn.querySelector('span');
        if (goBtnSpan) {
            goBtnSpan.textContent = `Go to ${newDomainDisplay}`;
        }
        const targetOrigin = getNewDomainOrigin();

        goBtn.onclick = async () => {
            if (goBtn.disabled) return;
            goBtn.disabled = true;
            try {
                if (firebaseAdapter.isSignedIn()) {
                    await redirectWithSessionHandoff(targetOrigin);
                    return;
                }
                window.location.href = targetOrigin;
            } catch (err) {
                console.error('[DomainMigration] Failed to create handoff code:', err);
                showToast('Could not transfer session automatically. Redirecting...', 3000, 'warning');
                window.location.href = targetOrigin;
            } finally {
                goBtn.disabled = false;
            }
        };
    }
}

/**
 * Handles ?migrate=1&return=https://nodal.cedrickylo.cc on nodal-gamma.vercel.app (or local port 3000).
 * Prompts for Puter sign-in if needed, runs puterToFirebaseWizard, then mints a one-time
 * handoff code and redirects back to the new domain.
 */
export async function runOldDomainMigrationModeIfNeeded() {
    if (!isOldDomainHost()) return;
    const { active, returnOrigin, invalidReturn } = getMigrationModeParams();
    if (!active) return;

    if (invalidReturn || !returnOrigin) {
        showToast('Invalid migration return URL.', 4000, 'warning');
        return;
    }

    const targetDisplay = new URL(returnOrigin).host;

    const launchWizardAndRedirect = () => {
        openPuterToFirebaseWizard({
            onComplete: async () => {
                try {
                    showLoadingOverlay('Completing Transfer', `Returning you to ${targetDisplay}...`);
                    await redirectWithSessionHandoff(returnOrigin);
                } catch (err) {
                    hideLoadingOverlay();
                    console.error('[DomainMigration] Post-wizard handoff error:', err);
                    showToast('Migration succeeded, but automatic sign-in handoff failed. Redirecting...', 4000, 'warning');
                    window.location.href = returnOrigin;
                }
            }
        });
    };

    if (getActiveAuthProvider() === 'puter') {
        launchWizardAndRedirect();
        return;
    }

    const proceed = await customConfirm(
        `Sign in with your legacy <strong>Puter</strong> account first so we can migrate your quizzes to a Nodal Account and return you to <strong>${targetDisplay}</strong>.`,
        'Migrate Legacy Puter Account',
        'Sign in with Puter',
        'Cancel',
        false
    );
    if (!proceed) return;

    const signedIn = await loginToPuter();
    if (signedIn && getActiveAuthProvider() === 'puter') {
        launchWizardAndRedirect();
    }
}
