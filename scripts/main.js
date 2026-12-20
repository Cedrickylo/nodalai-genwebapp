import { initializeAudio, initializeAppState, attachAuthHandlers, updateAuthUI, prepareSavedProgress, initWelcomeModal, initRouter, isCustomizingQuizGeneration, initComplianceAndGovernance, refreshHistory, populateAccountData, getActiveViewId, initAutoReduceMotionCheck, initAutoReduceTransparencyCheck, shouldBypassServiceWorker, cleanupWebsiteServiceWorkerCacheOnly, shouldReloadOnServiceWorkerControllerChange, capturePendingDeepLinkFromUrl, extractDeepLinkFromSearch, getPendingDeepLink, persistPendingDeepLink, clearPendingDeepLink, setActiveDeepLink, captureAccountDeletionFromUrl, openAccountDeletionActionModal, captureGuardianConsentFromUrl, openGuardianConsentModal } from './helpers.js';
import { attachQuizEventListeners, loadSharedQuiz } from './quiz.js';
import { showToast, syncHistoryWithCloud, validateAllInputs, setSyncing, cleanupExpiredSharedQuizzes, flushPendingDataDeletionRequests, customAlert, openAccountAsModal, openFirstLaunchLoginScreen, closeFirstLaunchLoginScreen, isFirstLaunchScreenVisible, showView } from './helpers.js';
import { flushPendingAuditLogs } from './auditLogger.js';
import { constants, elements, state } from './state.js';
import { syncTutorialStateFromCloud } from './tutorial.js';
import {
    captureAndClearMigrationHash,
    completeMigrationHashHandoff
} from './domainMigration.js';
import * as liveMultiplayerModule from './liveMultiplayer.js';
import { executeDatabaseMigration } from './quiz/quizCrypto.js';
import { loadFirebaseConfig, isFirebaseConfigured } from './firebaseConfig.js';
import { firebaseAdapter } from './adapters/firebaseAdapter.js';
import { syncActiveProviderState, isAnyCloudAccountSignedIn } from './authProvider.js';
import { initNetworkMonitor, onConnectivityChange, isAppOnline, checkServerReachability, withTimeout, waitForInitialConnectivityCheck, LAZY_LOAD_TIMEOUT_MS } from './networkStatus.js';
import { cancelPendingNotification } from './deleteNotification.js';
import { initHistorySearch, openHistorySearchView, clearLocalSearchHistory } from './quiz/quizHistorySearch.js';
import { hasOpenModal } from './helpers/modals.js';
import { initThemeManager } from './helpers/themeManager.js';

// ==================================================================
// GLOBAL UNHANDLED REJECTION SAFETY NET
// Prevents asynchronous network failures inside third-party cloud SDKs
// from triggering browser crash cascades when operating offline.
// ==================================================================
window.addEventListener('unhandledrejection', (event) => {
    if (!isAppOnline()) {
        console.warn('Globally intercepted and suppressed offline cloud promise rejection:', event.reason);
        event.preventDefault(); // Silences the red error crash trigger
    }
});

// ==================================================================
// GLOBAL BROWSER REFRESH / CLOSE SAFETY GUARD (beforeunload)
// Prevents accidental data loss or disruption during:
// 1. Active Quiz session
// 2. Pending or active AI Quiz Generation (loading view / API request)
// 3. Active Quiz Customization
// ==================================================================
window.addEventListener('beforeunload', (event) => {
    const isQuizActive = elements.views?.quiz && elements.views.quiz.classList.contains('active');
    const isGenerationActive = (elements.views?.loading && elements.views.loading.classList.contains('active')) ||
        state.aiGenerationInterval !== null || 
        state.aiGenerationAbortController !== null;
    const isCustomizing = isCustomizingQuizGeneration();

    if (isQuizActive || isGenerationActive || isCustomizing) {
        event.preventDefault();
        event.returnValue = '';
        return '';
    }
});

// ==================================================================
// CONDITIONAL APP LOADER CONTROLLER
// Only displayed on first-time setup or during active service worker updates.
// ==================================================================
let updateLoaderTimeout = null;
let hideLoaderTimeout = null;

export function showAppLoader(title = 'Nodal AI', desc = 'Loading...', maxDurationMs = 5000) {
    if (hideLoaderTimeout) {
        clearTimeout(hideLoaderTimeout);
        hideLoaderTimeout = null;
    }
    const loader = document.getElementById('app-init-loader');
    if (!loader) return;
    const titleEl = document.getElementById('app-init-loader-title');
    const descEl = document.getElementById('app-init-loader-desc');
    if (titleEl) titleEl.textContent = title;
    if (descEl) descEl.textContent = desc;
    loader.classList.remove('hidden', 'opacity-0', 'pointer-events-none');

    // Never trap the user: auto-dismiss after maxDurationMs under any condition
    if (updateLoaderTimeout) clearTimeout(updateLoaderTimeout);
    updateLoaderTimeout = setTimeout(() => {
        window.__nodalStartupUpdateActive = false;
        hideAppLoader();
    }, maxDurationMs);
}

export function hideAppLoader() {
    if (updateLoaderTimeout) {
        clearTimeout(updateLoaderTimeout);
        updateLoaderTimeout = null;
    }
    if (hideLoaderTimeout) {
        clearTimeout(hideLoaderTimeout);
        hideLoaderTimeout = null;
    }
    const loader = document.getElementById('app-init-loader');
    if (!loader || loader.classList.contains('hidden')) return;
    loader.classList.add('opacity-0', 'pointer-events-none');
    hideLoaderTimeout = setTimeout(() => {
        hideLoaderTimeout = null;
        loader.classList.add('hidden');
    }, 300);
}

async function initApp() {
    try {
        // Capture validated deep links (?s=, ?share=, ?join=) before any SW update or route cleanup
        capturePendingDeepLinkFromUrl();
        const pendingMigrationCode = captureAndClearMigrationHash();
        const pendingDeletionAction = captureAccountDeletionFromUrl();
        const pendingGuardianConsent = captureGuardianConsentFromUrl();

        // Bind user gesture to initialize and resume AudioContext (Tone.js)
        function bindUserGestureToStartAudio() {
            const resumeAudio = async () => {
                try {
                    initializeAudio();
                    if (window.Tone && Tone.context && Tone.context.state === 'suspended') {
                        await Tone.start();
                    }
                } catch (e) {}
            };
            window.addEventListener('pointerdown', resumeAudio, { once: true, passive: true });
            window.addEventListener('click', resumeAudio, { once: true, passive: true });
            window.addEventListener('keydown', resumeAudio, { once: true, passive: true });
            window.addEventListener('touchstart', resumeAudio, { once: true, passive: true });
        }
        bindUserGestureToStartAudio();

        // Register connectivity listener before starting monitor with alert stabilization delay
        let pendingConnectivityToastTimer = null;
        let lastAnnouncedOnlineState = null;

        onConnectivityChange(async ({ online, silent }) => {
            if (pendingConnectivityToastTimer) {
                clearTimeout(pendingConnectivityToastTimer);
                pendingConnectivityToastTimer = null;
            }
            if (online) {
                cancelPendingNotification('network-status');
            }

            if (online) {
                if (isAnyCloudAccountSignedIn() && state.currentUser?.isAnonymous !== true) {
                    syncHistoryWithCloud(false).catch(() => {});
                }
                flushPendingDataDeletionRequests().catch(() => {});
                flushPendingAuditLogs().catch(() => {});
                validateAllInputs();
                refreshHistory();
            } else {
                setSyncing('offline');
                validateAllInputs();
                refreshHistory();
            }

            liveMultiplayerModule.syncLiveOfflineOverlays?.({ refreshIfOnline: online });

            if (!silent) {
                if (!online && lastAnnouncedOnlineState !== false) {
                    pendingConnectivityToastTimer = setTimeout(() => {
                        pendingConnectivityToastTimer = null;
                        if (isAppOnline()) return;
                        lastAnnouncedOnlineState = false;
                        showToast('No internet available, offline mode.', {
                            type: 'warning',
                            duration: 4000,
                            group: 'network-status'
                        });
                    }, 3500);
                } else if (online && lastAnnouncedOnlineState === false) {
                    lastAnnouncedOnlineState = true;
                    showToast('Connection to servers restored! Reconnecting...', {
                        type: 'success',
                        duration: 3000,
                        group: 'network-status'
                    });
                }
            }

            const currentView = getActiveViewId();
            if (currentView === 'history-fullscreen') {
                const { showAllHistoryFullScreen } = await import('./quiz/quizHistory.js');
                showAllHistoryFullScreen(false, { resetPagination: false });
            } else if (currentView === 'downloads') {
                const { renderDownloadsView } = await import('./quiz/quizOffline.js');
                renderDownloadsView(false);
            } else if (currentView === 'account' || (elements.accountModalOverlay && !elements.accountModalOverlay.classList.contains('hidden'))) {
                populateAccountData().catch(() => {});
            } else if (currentView === 'storage-breakdown') {
                import('./storageBreakdown.js').then((m) => m.renderStorageBreakdownView?.({ forceRefresh: false })).catch(() => {});
            }
        });

        initNetworkMonitor();

        // Initialize core interactive UI, appearance, navbar navigation, and routing immediately (0ms non-blocking boot)
        initThemeManager();
        initializeAppState();
        initAutoReduceMotionCheck();
initAutoReduceTransparencyCheck();
        attachAuthHandlers();
        attachQuizEventListeners();
        prepareSavedProgress();

        let complianceInitialized = false;
        const ensureComplianceInitialized = () => {
            if (complianceInitialized || isFirstLaunchScreenVisible()) return;
            complianceInitialized = true;
            initComplianceAndGovernance();
        };

        let welcomeModalInitialized = false;
        const ensureWelcomeModalInitialized = () => {
            if (welcomeModalInitialized || isFirstLaunchScreenVisible()) return;
            const earlyUpdating = (sessionStorage.getItem('nodal_is_updating') === 'true');
            if (earlyUpdating) return;
            welcomeModalInitialized = true;
            initWelcomeModal();
        };

        window.addEventListener('nodal:first-launch-dismissed', () => {
            ensureComplianceInitialized();
            ensureWelcomeModalInitialized();
        });

        if (!isAnyCloudAccountSignedIn() && sessionStorage.getItem('nodal_guest_session') !== 'true') {
            openFirstLaunchLoginScreen().catch(() => {});
        } else {
            closeFirstLaunchLoginScreen();
            ensureComplianceInitialized();
        }

        if (pendingDeletionAction) {
            openAccountDeletionActionModal(pendingDeletionAction);
        }
        if (pendingGuardianConsent) {
            openGuardianConsentModal(pendingGuardianConsent);
        }

        // Start Background Auth & Cloud Hydration BEFORE initRouter so direct #account / #live-quizzes
        // refreshes observe state.initialAuthReadyPromise without waiting for full solo history sync.
        let resolveInitialAuthReady = null;
        let initialAuthReadyResolved = false;
        const markInitialAuthReady = () => {
            if (initialAuthReadyResolved) return;
            initialAuthReadyResolved = true;
            state.isInitialAuthReady = true;
            if (typeof resolveInitialAuthReady === 'function') {
                resolveInitialAuthReady();
            }
        };
        state.isInitialAuthReady = false;
        state.initialAuthReadyPromise = new Promise((resolve) => {
            resolveInitialAuthReady = resolve;
        });

        let firebaseAuthBootstrapStarted = false;
        let authBootUpdatedUi = false;
        const initFirebaseAuthSession = async () => {
            if (firebaseAuthBootstrapStarted || !isFirebaseConfigured()) {
                markInitialAuthReady();
                return;
            }
            firebaseAuthBootstrapStarted = true;
            try {
                await withTimeout(firebaseAdapter.waitForAuthReady(), 5000, 'firebase', { reportFailure: false }).catch(() => null);
                await syncActiveProviderState();
                // Release Live Quizzes & other auth-gated views immediately once auth identity is known
                markInitialAuthReady();

                let initialAuthResolved = false;
                let lastRecentSearchAuthUid = firebaseAdapter.getCurrentUserSync()?.uid || null;
                await firebaseAdapter.onAuthStateChange(async (user) => {
                    const nextAuthUid = user?.uid || null;
                    if (lastRecentSearchAuthUid !== null && nextAuthUid !== lastRecentSearchAuthUid) {
                        clearLocalSearchHistory();
                    }
                    lastRecentSearchAuthUid = nextAuthUid;
                    if (user?.role === 'admin') {
                        await firebaseAdapter.signOut().catch(() => {});
                        await syncActiveProviderState();
                        await updateAuthUI().catch(() => {});
                        showToast('Administrator accounts can only be used on the dedicated Admin Console (/admin).', 5000, 'warning');
                        return;
                    }
                    await syncActiveProviderState();
                    if (user?.uid) {
                        syncTutorialStateFromCloud(user.uid).catch(() => {});
                    }
                    if (!initialAuthResolved) {
                        initialAuthResolved = true;
                        if (!user) return;
                        authBootUpdatedUi = true;
                    }
                    if (user) {
                        closeFirstLaunchLoginScreen();
                        await checkServerReachability({ force: false, silent: true }).catch(() => {});
                    } else if (sessionStorage.getItem('nodal_guest_session') !== 'true') {
                        openFirstLaunchLoginScreen().catch(() => {});
                    }
                    if (state.pendingEmailVerification && user && !user.emailVerified) {
                        await populateAccountData().catch(() => {});
                        return;
                    }
                    await updateAuthUI().catch(() => {});
                    const activeView = getActiveViewId();
                    if (activeView === 'account' || (elements.accountModalOverlay && !elements.accountModalOverlay.classList.contains('hidden'))) {
                        populateAccountData().catch(() => {});
                    } else if (activeView === 'storage-breakdown') {
                        import('./storageBreakdown.js').then((m) => m.renderStorageBreakdownView?.({ forceRefresh: false })).catch(() => {});
                    }
                });
                if (firebaseAdapter.isSignedIn() && !authBootUpdatedUi) {
                    authBootUpdatedUi = true;
                    const bootUid = firebaseAdapter.getCurrentUserSync()?.uid;
                    if (bootUid && isAppOnline()) {
                        syncTutorialStateFromCloud(bootUid).catch(() => {});
                    }
                    await updateAuthUI().catch(() => {});
                    const activeView = getActiveViewId();
                    if (activeView === 'account' || (elements.accountModalOverlay && !elements.accountModalOverlay.classList.contains('hidden'))) {
                        populateAccountData().catch(() => {});
                    } else if (activeView === 'storage-breakdown') {
                        import('./storageBreakdown.js').then((m) => m.renderStorageBreakdownView?.({ forceRefresh: false })).catch(() => {});
                    }
                }
            } catch (authBootErr) {
                firebaseAuthBootstrapStarted = false;
                markInitialAuthReady();
                console.warn('[Startup] Deferred Firebase auth bootstrap error:', authBootErr);
            }
        };

        const runBackgroundStartupHydration = async () => {
            try {
                try {
                    await executeDatabaseMigration();
                } catch (migErr) {
                    console.warn('[Startup] Database migration error handled gracefully:', migErr);
                }

                // Load Firebase config and run initial reachability check in parallel so startup
                // never stalls sequentially waiting for one before starting the other.
                const configLoadPromise = loadFirebaseConfig();
                await Promise.all([
                    waitForInitialConnectivityCheck(2500).catch(() => false),
                    withTimeout(configLoadPromise, 4000, 'firebase', { reportFailure: false }).catch(() => null)
                ]);

                if (isFirebaseConfigured()) {
                    await withTimeout(initFirebaseAuthSession(), LAZY_LOAD_TIMEOUT_MS, 'firebase', { reportFailure: false }).catch(() => null);
                } else {
                    markInitialAuthReady();
                    if (isAppOnline()) {
                        configLoadPromise
                            .then(() => {
                                if (isFirebaseConfigured()) {
                                    initFirebaseAuthSession().catch(() => {});
                                }
                            })
                            .catch(() => {});
                    }
                }
                markInitialAuthReady();

                if (!isAnyCloudAccountSignedIn() && sessionStorage.getItem('nodal_guest_session') !== 'true') {
                    await openFirstLaunchLoginScreen().catch(() => {});
                } else {
                    closeFirstLaunchLoginScreen();
                }

                if (!authBootUpdatedUi) {
                    await updateAuthUI().catch((authError) => {
                        console.warn('Non-fatal authentication UI initialization failure (handled gracefully offline):', authError);
                        setSyncing('offline');
                    });
                }

                if (isAppOnline()) {
                    flushPendingDataDeletionRequests().catch(() => {});
                    flushPendingAuditLogs().catch(() => {});
                    cleanupExpiredSharedQuizzes().catch((cleanupErr) => {
                        console.warn('Non-fatal expired share link cleanup error:', cleanupErr);
                    });
                    liveMultiplayerModule.attemptAutoReconnectLiveSession?.().catch(() => false);
                }
            } finally {
                markInitialAuthReady();
                state.isInitialAuthHydrated = true;
                refreshHistory();
                liveMultiplayerModule.syncLiveOfflineOverlays?.({ refreshIfOnline: false });
                const hydratedView = getActiveViewId();
                const onlineAfterBoot = isAppOnline();
                if (hydratedView === 'account' || (elements.accountModalOverlay && !elements.accountModalOverlay.classList.contains('hidden'))) {
                    populateAccountData({ progressive: true }).catch(() => {});
                } else if (hydratedView === 'storage-breakdown') {
                    import('./storageBreakdown.js')
                        .then((m) => m.renderStorageBreakdownView?.({ forceRefresh: false }))
                        .catch(() => {});
                } else if (hydratedView === 'history-fullscreen') {
                    import('./quiz/quizHistory.js')
                        .then(({ showAllHistoryFullScreen }) => showAllHistoryFullScreen(false, { resetPagination: false }))
                        .catch(() => {});
                } else if (hydratedView === 'downloads') {
                    import('./quiz/quizOffline.js')
                        .then(({ renderDownloadsView }) => renderDownloadsView(false))
                        .catch(() => {});
                } else if (hydratedView === 'live-hub') {
                    const needsHubRefresh = onlineAfterBoot && (
                        state.liveTaken?.loadedMode === 'none' || state.liveHosted?.loadedMode === 'none'
                    );
                    if (needsHubRefresh) {
                        liveMultiplayerModule.renderLiveHubView?.({ forceCloudRefresh: false }).catch(() => {});
                    }
                } else if (hydratedView === 'live-taken') {
                    if (onlineAfterBoot && state.liveTaken?.loadedMode === 'none') {
                        liveMultiplayerModule.renderLiveTakenView?.({ forceCloudRefresh: false }).catch(() => {});
                    }
                } else if (hydratedView === 'live-hosted') {
                    if (onlineAfterBoot && state.liveHosted?.loadedMode === 'none') {
                        liveMultiplayerModule.renderLiveHostedView?.({ forceCloudRefresh: false }).catch(() => {});
                    }
                }
                const earlyUpdating = (sessionStorage.getItem('nodal_is_updating') === 'true');
                if (!earlyUpdating) {
                    ensureComplianceInitialized();
                    ensureWelcomeModalInitialized();
                }

            }
        };

        state.initialAuthBootstrapPromise = runBackgroundStartupHydration();

        if (pendingMigrationCode) {
            state.initialAuthBootstrapPromise = state.initialAuthBootstrapPromise.then(async () => {
                await completeMigrationHashHandoff(pendingMigrationCode);
            });
        }

        await initRouter();
        initHistorySearch();
        const setTouchModality = () => {
            document.documentElement.classList.remove('mobile-keyboard-active');
            document.documentElement.classList.add('touch-modality-active');
        };
        window.addEventListener('pointerdown', (e) => {
            if (e.pointerType === 'touch') setTouchModality();
        }, { passive: true });
        window.addEventListener('touchstart', setTouchModality, { passive: true });

        window.addEventListener('keydown', (e) => {
            if (e.isComposing || e.keyCode === 229) return;
            const activeView = getActiveViewId();
            const hasModalOpen = hasOpenModal();
            const isNavLocked = document.body.classList.contains('live-quiz-nav-locked') || document.body.classList.contains('quiz-active');
            const isAdminView = activeView === 'admin';
            const openSearchFromShortcut = () => {
                if (activeView === 'history-search') {
                    document.getElementById('history-search-input')?.focus({ preventScroll: true });
                    return;
                }
                const mode = activeView === 'live-taken' ? 'live-taken' : (activeView === 'live-hosted' ? 'live-hosted' : 'history');
                openHistorySearchView({
                    mode,
                    originView: (activeView === 'live-taken' || activeView === 'live-hosted' || activeView === 'history-fullscreen') ? activeView : 'history-fullscreen',
                    pushHash: true,
                    focusInput: true,
                    originScrollY: window.scrollY || document.documentElement.scrollTop || 0
                });
            };

            // Escape BEFORE isEditable so it works even when the Search input is focused
            if (e.key === 'Escape') {
                if (hasModalOpen) return;
                if (activeView === 'history-search') {
                    e.preventDefault();
                    const searchInput = document.getElementById('history-search-input');
                    if (searchInput instanceof HTMLElement) searchInput.blur();
                    document.getElementById('history-search-back-btn')?.click();
                }
                return;
            }

            const activeEl = document.activeElement;
            const tag = activeEl?.tagName?.toLowerCase();
            const isEditable = Boolean(
                activeEl instanceof HTMLElement && (
                    activeEl.isContentEditable ||
                    tag === 'textarea' ||
                    tag === 'select' ||
                    (tag === 'input' && !new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image']).has(String(activeEl.type || 'text').toLowerCase()))
                )
            );

            // Auto-reveal top-right shortcut badges on mobile when a real external keyboard is used outside editable inputs
            if (e.isTrusted === true && !isEditable) {
                const k = String(e.key || '');
                const isVirtualOrMediaKey = !k ||
                    e.keyCode === 229 ||
                    k === 'Unidentified' ||
                    k === 'Process' ||
                    k === 'Dead' ||
                    k === 'AudioVolumeUp' ||
                    k === 'AudioVolumeDown' ||
                    k === 'AudioVolumeMute' ||
                    k.startsWith('Media');
                if (!isVirtualOrMediaKey) {
                    document.documentElement.classList.remove('touch-modality-active');
                    document.documentElement.classList.add('mobile-keyboard-active');
                }
            }

            // Ctrl/Cmd + K: Open Search (global, non-admin)
            if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && String(e.key).toLowerCase() === 'k') {
                if (hasModalOpen || isNavLocked || isAdminView) return;
                e.preventDefault();
                openSearchFromShortcut();
                return;
            }

            // Alt + 1..6: Quick non-admin page navigation
            if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
                if (hasModalOpen || isNavLocked || isAdminView) return;
                const altNavMap = {
                    '1': () => (elements.desktopNavHomeBtn?.click() || showView('start', true)),
                    '2': () => (elements.desktopNavHistoryBtn?.click() || showView('history-fullscreen', true)),
                    '3': () => (elements.desktopNavDownloadsBtn?.click() || showView('downloads', true)),
                    '4': () => (elements.desktopNavLiveHubBtn?.click() || showView('live-hub', true)),
                    '5': () => (elements.desktopNavAccountBtn?.click() || showView('account', true)),
                    '6': () => (elements.desktopNavHelpBtn?.click() || showView('help', true))
                };
                const handler = altNavMap[e.key];
                if (handler) {
                    e.preventDefault();
                    handler();
                }
                return;
            }

            // Plain-key shortcuts below: skip when typing or inside modal/active quiz/admin
            if (e.ctrlKey || e.metaKey || e.altKey || isEditable || hasModalOpen || isNavLocked || isAdminView) return;

            if (e.key === '/') {
                const slashAllowedViews = new Set(['start', 'home', 'history-fullscreen', 'history', 'live-taken', 'live-hosted']);
                if (!slashAllowedViews.has(activeView)) return;
                e.preventDefault();
                openSearchFromShortcut();
                return;
            }

            if (e.key === '?') {
                e.preventDefault();
                showView('help', true);
                return;
            }

            if (String(e.key).toLowerCase() === 'r' && !e.shiftKey) {
                const refreshBtnIdByView = {
                    'live-hub': 'live-hub-refresh-btn',
                    'live-taken': 'live-taken-refresh-btn',
                    'live-hosted': 'live-hosted-refresh-btn',
                    'storage-breakdown': 'storage-breakdown-refresh-btn'
                };
                const btnId = refreshBtnIdByView[activeView];
                const btn = btnId ? document.getElementById(btnId) : null;
                if (btn && !btn.disabled && btn.offsetParent !== null) {
                    e.preventDefault();
                    btn.click();
                }
            }
        });
        liveMultiplayerModule.initLiveMultiplayer?.();

        // Wait for early SW update check (online returning visitors only) BEFORE revealing homescreen
        window.__nodalAppBootHandledLoader = true;
        let earlyCheckResult = { updateFound: false, checked: false };
        if (window.__nodalEarlyUpdateCheckPromise) {
            try {
                earlyCheckResult = await Promise.race([
                    window.__nodalEarlyUpdateCheckPromise,
                    new Promise((resolve) => setTimeout(() => resolve({ updateFound: Boolean(window.__nodalStartupUpdateActive), timedOut: true }), 1400))
                ]) || { updateFound: false };
            } catch {
                earlyCheckResult = { updateFound: Boolean(window.__nodalStartupUpdateActive) };
            }
        }

        const isCurrentlyUpdating = (sessionStorage.getItem('nodal_is_updating') === 'true');
        if (earlyCheckResult?.updateFound || window.__nodalStartupUpdateActive) {
            showAppLoader('Updating Nodal AI', 'Downloading the latest updates...', 15000);
        } else if (!isCurrentlyUpdating) {
            hideAppLoader();
        }

        // ==================================================================
        // SERVICE WORKER REGISTRATION & IN-APP BROWSER BYPASS (v99)
        // ==================================================================
        const isSupportedSWProtocol = window.location.protocol === 'http:' || window.location.protocol === 'https:';
        if ('serviceWorker' in navigator && isSupportedSWProtocol) {
            if (shouldBypassServiceWorker()) {
                console.log('[SW v99] In-app WebView detected: bypassing website SW cache while preserving all local user data.');
                cleanupWebsiteServiceWorkerCacheOnly().then(({ hadController }) => {
                    sessionStorage.removeItem('nodal_is_updating');
                    hideAppLoader();
                    if (hadController && sessionStorage.getItem('nodal_sw_bypass_reloaded') !== 'true') {
                        sessionStorage.setItem('nodal_sw_bypass_reloaded', 'true');
                        window.location.reload();
                    }
                }).catch(() => {});
            } else {
                const hadControllerAtBoot = Boolean(navigator.serviceWorker.controller);
                let swUpdateRequested = false;
                let hasReloaded = false;

                const canTriggerSwUpdateReload = () => shouldReloadOnServiceWorkerControllerChange({
                    hadControllerAtBoot,
                    swUpdateRequested: true,
                    hasReloaded,
                    lastReloadAt: Number(sessionStorage.getItem('nodal_sw_last_reload_at') || 0)
                });

                const initServiceWorker = async (alreadyChecked = false) => {
                    try {
                        const reg = await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
                        try { localStorage.setItem('nodal_sw_initialized_v1', 'true'); } catch {}
                        console.log('[SW v99] ServiceWorker registered with scope:', reg.scope);

                        // Trigger SW update check only if early boot check did not already complete one
                        if (!alreadyChecked && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
                            reg.update().catch(() => {});
                        }

                        const triggerPreUpdateSyncAndSkipWaiting = (targetWorker) => {
                            if (!targetWorker) return;
                            swUpdateRequested = true;
                            window.__nodalStartupUpdateActive = true;
                            sessionStorage.setItem('nodal_is_updating', 'true');
                            // Preserve any open or URL-specified deep link across update cleanup & reload
                            if (state.activeDeepLink) {
                                persistPendingDeepLink({ ...state.activeDeepLink, capturedAt: Date.now() });
                            } else {
                                capturePendingDeepLinkFromUrl();
                            }
                            showAppLoader('Updating Nodal AI', 'Syncing unsaved data...', 25000);
                            Promise.race([
                                Promise.resolve().then(() => (isAnyCloudAccountSignedIn() && state.currentUser?.isAnonymous !== true && isAppOnline()) ? syncHistoryWithCloud(false) : null),
                                new Promise((resolve) => setTimeout(resolve, 10000))
                            ]).catch(() => {}).finally(() => {
                                showAppLoader('Updating Nodal AI', 'Applying the latest updates...', 15000);
                                targetWorker.postMessage({ type: 'SKIP_WAITING' });
                            });
                        };

                        const attachedWorkers = new WeakSet();
                        const attachInstallingWorker = (worker) => {
                            if (!worker || attachedWorkers.has(worker) || !hadControllerAtBoot) return;
                            attachedWorkers.add(worker);

                            const activateIfReady = () => {
                                if (worker.state === 'installed') {
                                    if (canTriggerSwUpdateReload()) {
                                        console.log('[SW v99] New version installed, syncing & clearing old site data before skipWaiting...');
                                        triggerPreUpdateSyncAndSkipWaiting(worker);
                                    } else {
                                        window.__nodalStartupUpdateActive = false;
                                        sessionStorage.removeItem('nodal_is_updating');
                                        hideAppLoader();
                                    }
                                    return true;
                                }
                                if (worker.state === 'redundant') {
                                    window.__nodalStartupUpdateActive = false;
                                    sessionStorage.removeItem('nodal_is_updating');
                                    hideAppLoader();
                                    return true;
                                }
                                return false;
                            };

                            if (canTriggerSwUpdateReload()) {
                                window.__nodalStartupUpdateActive = true;
                                showAppLoader('Updating Nodal AI', 'Downloading the latest updates...', 15000);
                            }

                            if (activateIfReady()) return;

                            worker.addEventListener('statechange', () => {
                                activateIfReady();
                            });
                        };

                        // Check if an update is already waiting to activate
                        if (reg.waiting && hadControllerAtBoot) {
                            if (canTriggerSwUpdateReload()) {
                                console.log('[SW v99] Existing waiting worker found, syncing & clearing old site data before activating...');
                                triggerPreUpdateSyncAndSkipWaiting(reg.waiting);
                            } else {
                                window.__nodalStartupUpdateActive = false;
                                sessionStorage.removeItem('nodal_is_updating');
                                hideAppLoader();
                            }
                        } else if (reg.installing && hadControllerAtBoot) {
                            attachInstallingWorker(reg.installing);
                        }

                        // Listen for newly discovered updates
                        reg.addEventListener('updatefound', () => {
                            if (reg.installing && hadControllerAtBoot) {
                                attachInstallingWorker(reg.installing);
                            }
                        });

                        // No waiting/installing update found -> clear overlay immediately
                        if (!reg.waiting && !reg.installing && !swUpdateRequested) {
                            window.__nodalStartupUpdateActive = false;
                            sessionStorage.removeItem('nodal_is_updating');
                            hideAppLoader();
                        }
                    } catch (swErr) {
                        console.warn('[SW v99] ServiceWorker registration failed; falling back to server fetch (user data preserved):', swErr);
                        window.__nodalStartupUpdateActive = false;
                        sessionStorage.removeItem('nodal_is_updating');
                        hideAppLoader();
                        cleanupWebsiteServiceWorkerCacheOnly().catch(() => {});
                    }
                };

                initServiceWorker(Boolean(earlyCheckResult?.checked));

                // When new SW takes controller claim, reload ONLY if we explicitly requested an update and cooldown allows
                navigator.serviceWorker.addEventListener('controllerchange', () => {
                    try { localStorage.setItem('nodal_sw_initialized_v1', 'true'); } catch {}
                    const shouldReload = shouldReloadOnServiceWorkerControllerChange({
                        hadControllerAtBoot,
                        swUpdateRequested,
                        hasReloaded,
                        lastReloadAt: Number(sessionStorage.getItem('nodal_sw_last_reload_at') || 0)
                    });
                    if (!shouldReload) {
                        sessionStorage.removeItem('nodal_is_updating');
                        hideAppLoader();
                        return;
                    }
                    console.log('[SW v99] Controller changed - reloading to apply latest version');
                    hasReloaded = true;
                    try { sessionStorage.setItem('nodal_sw_last_reload_at', String(Date.now())); } catch {}
                    window.location.reload();
                });

                navigator.serviceWorker.addEventListener('message', (event) => {
                    if (event.data && event.data.type === 'SW_ACTIVATED') {
                        console.log('[SW v99] Active version:', event.data.version);
                        sessionStorage.removeItem('nodal_is_updating');
                        hideAppLoader();
                    }
                });
            }
        }

        // ==================================================================
        // PWA STANDALONE MODE & APP INSTALLATION PROMPTS
        // ==================================================================
        const isStandalone = window.matchMedia('(display-mode: standalone)').matches || 
                             window.matchMedia('(display-mode: minimal-ui)').matches ||
                             window.matchMedia('(display-mode: window-controls-overlay)').matches ||
                             window.navigator.standalone === true;
        if (isStandalone) {
            document.documentElement.classList.add('pwa-standalone');
            console.log('[PWA] Running in dedicated standalone window mode');
        }

        let deferredInstallPrompt = null;
        const desktopInstallBtn = elements.desktopNavInstallBtn;
        const mobileInstallBtn = elements.mobileMenuInstallBtn;

        function setInstallButtonsVisibility(show) {
            if (isStandalone) {
                desktopInstallBtn?.classList.add('hidden');
                mobileInstallBtn?.classList.add('hidden');
                return;
            }
            if (show) {
                desktopInstallBtn?.classList.remove('hidden');
                mobileInstallBtn?.classList.remove('hidden');
            } else {
                desktopInstallBtn?.classList.add('hidden');
                mobileInstallBtn?.classList.add('hidden');
            }
        }

        window.addEventListener('beforeinstallprompt', (event) => {
            event.preventDefault();
            deferredInstallPrompt = event;
            setInstallButtonsVisibility(true);
            console.log('[PWA] beforeinstallprompt captured; install affordance enabled');
        });

        async function handleAppInstall() {
            if (deferredInstallPrompt) {
                deferredInstallPrompt.prompt();
                await deferredInstallPrompt.userChoice;
                deferredInstallPrompt = null;
                setInstallButtonsVisibility(false);
            } else {
                const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
                if (isIOS) {
                    showToast("To install on iOS: tap the Share button in Safari, then choose 'Add to Home Screen'.", {
                        type: 'info',
                        duration: 6000,
                        group: 'pwa-install'
                    });
                } else {
                    showToast("To install Nodal AI, look for the 'Install' icon in your browser address bar or menu.", {
                        type: 'info',
                        duration: 4500,
                        group: 'pwa-install'
                    });
                }
            }
        }

        desktopInstallBtn?.addEventListener('click', handleAppInstall);
        mobileInstallBtn?.addEventListener('click', handleAppInstall);

        window.addEventListener('appinstalled', () => {
            deferredInstallPrompt = null;
            setInstallButtonsVisibility(false);
            showToast('Nodal AI was successfully installed!', {
                type: 'success',
                duration: 3500,
                group: 'pwa-install'
            });
            console.log('[PWA] App successfully installed');
        });

        // For iOS Safari or browsers where beforeinstallprompt does not fire:
        const isIOSDevice = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
        if (!isStandalone && isIOSDevice) {
            setInstallButtonsVisibility(true);
        }

        // ==================================================================
        // MULTI-DEVICE AUTO-SYNC ON TAB VISIBILITY & WINDOW FOCUS
        // Automatically fetches quizzes and test scores updated on another
        // device as soon as the user returns to or focuses this window.
        // ==================================================================
        let lastBackgroundSyncTime = Date.now();
        const AUTO_SYNC_COOLDOWN_MS = 30000; // 30-second cooldown prevents spamming cloud sync

        const triggerAutoBackgroundSync = () => {
            if (!isAnyCloudAccountSignedIn() || state.currentUser?.isAnonymous === true || !isAppOnline()) {
                return;
            }
            // Do not disrupt active quiz taking, customization, or AI generation
            const isQuizActive = elements.views?.quiz && elements.views.quiz.classList.contains('active');
            const isGenerationActive = (elements.views?.loading && elements.views.loading.classList.contains('active')) ||
                state.aiGenerationInterval !== null || 
                state.aiGenerationAbortController !== null;
            const isCustomizing = isCustomizingQuizGeneration();
            if (isQuizActive || isGenerationActive || isCustomizing) {
                return;
            }

            const now = Date.now();
            if (now - lastBackgroundSyncTime < AUTO_SYNC_COOLDOWN_MS) {
                return;
            }
            lastBackgroundSyncTime = now;
            console.log('[Auto-Sync] Tab active: syncing latest multi-device updates...');
            syncHistoryWithCloud(false).catch((err) => {
                console.warn('[Auto-Sync] Multi-device background sync error:', err);
            });
        };

        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') {
                triggerAutoBackgroundSync();
            }
        });

        window.addEventListener('focus', () => {
            triggerAutoBackgroundSync();
        });

        // Periodic 5-minute background sync pulse when tab is left open
        setInterval(() => {
            if (document.visibilityState === 'visible') {
                triggerAutoBackgroundSync();
            }
        }, 5 * 60 * 1000);

        // Unified, update-aware deep-link launcher (?s=, ?share=, ?join=)
        const isUpdateReloadPending = Boolean(
            earlyCheckResult?.updateFound ||
            window.__nodalStartupUpdateActive ||
            sessionStorage.getItem('nodal_is_updating') === 'true'
        );
        if (!isUpdateReloadPending) {
            const deepLink = extractDeepLinkFromSearch() || getPendingDeepLink();
            if (deepLink) {
                const cleanUrl = `${window.location.pathname}${window.location.hash || '#home'}`;
                window.history.replaceState(window.history.state, document.title, cleanUrl);
                setActiveDeepLink(deepLink);
                clearPendingDeepLink({ clearActive: false });
                if (deepLink.type === 'share-firebase') {
                    loadSharedQuiz(deepLink.value, 'firebase');
                } else if (deepLink.type === 'share-legacy') {
                    loadSharedQuiz(deepLink.value, 'auto');
                } else if (deepLink.type === 'live-join') {
                    liveMultiplayerModule.openJoinLiveModal?.(deepLink.value, { validateRoomFirst: true, lockRoomCode: true });
                }
            }
        }
                
    } catch (error) {
        console.error('Critical Init Error:', error);
        const appInitLoader = document.getElementById('app-init-loader');
        if (appInitLoader) appInitLoader.classList.add('hidden');
        document.body.replaceChildren();
        const box = document.createElement('div');
        box.style.cssText = 'max-width:400px; margin:50px auto; padding:20px; background-color:#400; border:1px solid #800; color:#fcc; text-align:center; font-family:sans-serif;';
        const heading = document.createElement('h1');
        heading.style.cssText = 'font-size:1.2em; font-weight:bold; color:#f99;';
        heading.textContent = 'App Failed';
        const desc = document.createElement('p');
        desc.textContent = 'A critical error occurred. Please check your connection and refresh the page.';
        const errDetail = document.createElement('p');
        errDetail.style.cssText = 'font-size:0.8em; color:#f77; margin-top:5px;';
        errDetail.textContent = String(error?.message || 'Unexpected initialization error.');
        box.append(heading, desc, errDetail);
        document.body.appendChild(box);
    }
}

window.addEventListener('DOMContentLoaded', initApp);