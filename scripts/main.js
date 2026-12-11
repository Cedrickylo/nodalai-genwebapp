import {
    showToast,
    syncHistoryWithCloud,
    showLoadingOverlay,
    hideLoadingOverlay
} from './helpers.js';
import { initNetlifyMigrationBannerAndNotice } from './quiz/quizMigration.js';
import {
    executeDatabaseMigration,
    getEncryptedStorageItem,
    purgeLegacyLocalStorageKeys
} from './quiz/quizCrypto.js';
import { constants, state } from './state.js';

// Suppress benign offline/Puter rejections
window.addEventListener('unhandledrejection', (event) => {
    const isPuterRelated = event.reason && (
        event.reason.name === 'XMLHttpRequest' ||
        String(event.reason).includes('puter') ||
        String(event.reason.message || '').includes('puter')
    );
    if (isPuterRelated || !navigator.onLine) {
        event.preventDefault();
    }
});

async function syncPuterCloudIfSignedIn({ showLoader = false } = {}) {
    if (typeof puter === 'undefined' || !window.puter?.auth?.isSignedIn?.() || !navigator.onLine) {
        return false;
    }
    try {
        if (showLoader) {
            showLoadingOverlay('Syncing Puter Cloud...', 'Loading your cloud-synced quizzes before export...');
        }
        await syncHistoryWithCloud(false);
        return true;
    } catch (err) {
        console.warn('[Migration Portal] Puter cloud sync warning:', err);
        return false;
    } finally {
        if (showLoader) {
            hideLoadingOverlay();
        }
    }
}

async function initMigrationPortal() {
    if (window.puter) window.puter.quiet = true;

    try {
        // 1. Ensure any legacy unencrypted local quizzes are readable and loaded into state
        try {
            await executeDatabaseMigration();
        } catch (migErr) {
            console.warn('[Migration Portal] Local crypto check warning:', migErr);
        }

        purgeLegacyLocalStorageKeys();
        state.quizHistory = getEncryptedStorageItem(constants.DB_NAME, state.quizHistory || {});

        // 2. Wire the Netlify notice modal, guide modal, .nodal export, and 7-day deletion countdown
        initNetlifyMigrationBannerAndNotice();

        // 3. If already signed in to Puter, pull latest cloud quizzes in the background
        syncPuterCloudIfSignedIn({ showLoader: false }).catch(() => {});

        // 4. When user clicks "Sign in to Puter (Optional)", pull their Puter Cloud quizzes immediately
        window.addEventListener('nodal:puter-signed-in', async () => {
            const synced = await syncPuterCloudIfSignedIn({ showLoader: true });
            if (synced) {
                const count = Object.keys(state.quizHistory || {}).length;
                showToast(`Puter synced! ${count} quiz${count === 1 ? '' : 'zes'} ready to export.`, 3500, 'success');
            }
        });

        // 5. Permanently remove any lingering Service Worker & old website shell caches
        if ('serviceWorker' in navigator) {
            navigator.serviceWorker.getRegistrations()
                .then((regs) => Promise.all(regs.map((reg) => reg.unregister())))
                .catch(() => {});
        }
        if (typeof caches !== 'undefined' && typeof caches.keys === 'function') {
            caches.keys()
                .then((names) => Promise.all(
                    names
                        .filter((name) => name.startsWith('nodal-ai-cache-'))
                        .map((name) => caches.delete(name))
                ))
                .catch(() => {});
        }
    } catch (error) {
        console.error('[Migration Portal] Init error:', error);
        showToast('Failed to initialize migration portal. Please refresh.', 4000, 'error');
    }
}

window.addEventListener('DOMContentLoaded', initMigrationPortal);