import { initializeAudio, initializeAppState, attachAuthHandlers, updateAuthUI, prepareSavedProgress, initWelcomeModal, initRouter, isCustomizingQuizGeneration, initComplianceAndGovernance, refreshHistory, populateAccountData, getActiveViewId, initAutoReduceMotionCheck, shouldBypassServiceWorker, cleanupWebsiteServiceWorkerCacheOnly, shouldReloadOnServiceWorkerControllerChange, capturePendingDeepLinkFromUrl, extractDeepLinkFromSearch, getPendingDeepLink, persistPendingDeepLink, clearPendingDeepLink, setActiveDeepLink } from './helpers.js';
import { attachQuizEventListeners, loadSharedQuiz } from './quiz.js';
import { showToast, syncHistoryWithCloud, validateAllInputs, setSyncing, cleanupExpiredSharedQuizzes, flushPendingDataDeletionRequests, customAlert, openAccountAsModal, hasLegacyOrBloatedSiteData, runUpdateSiteDataCleanup } from './helpers.js';
import { flushPendingAuditLogs } from './auditLogger.js';
import { constants, elements, state } from './state.js';
import { syncTutorialStateFromCloud } from './tutorial.js';
import { initNetlifyMigrationBannerAndNotice } from './quiz/quizMigration.js';
import { initPuterToFirebaseWizard } from './puterToFirebaseWizard.js';
import {
    captureAndClearMigrationHash,
    completeMigrationHashHandoff,
    initOldDomainBanner,
    runOldDomainMigrationModeIfNeeded
} from './domainMigration.js';
import * as liveMultiplayerModule from './liveMultiplayer.js';
import { executeDatabaseMigration } from './quiz/quizCrypto.js';
import { loadFirebaseConfig, isFirebaseConfigured } from './firebaseConfig.js';
import { firebaseAdapter } from './adapters/firebaseAdapter.js';
import { puterAdapter } from './adapters/puterAdapter.js';
import { syncActiveProviderState } from './authProvider.js';
import { initNetworkMonitor, onConnectivityChange, isAppOnline, reportNetworkFailure, checkServerReachability, withTimeout } from './networkStatus.js';

// ==================================================================
// GLOBAL UNHANDLED REJECTION SAFETY NET
// Prevents asynchronous network failures inside third-party cloud SDKs
// from triggering browser crash cascades when operating offline.
// ==================================================================
window.addEventListener('unhandledrejection', (event) => {
    const isPuterRelated = event.reason && (
        event.reason.name === 'XMLHttpRequest' || 
        String(event.reason).includes('puter') || 
        String(event.reason.message || '').includes('puter')
    );
    if (isPuterRelated && state.authProvider !== 'firebase') {
        reportNetworkFailure('puter', 'unhandled_rejection');
    }
    if (isPuterRelated || !isAppOnline()) {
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
    if (window.puter) {
        puter.quiet = true;
        if (window.puter.fs) {
            try {
                Object.defineProperty(window.puter.fs, 'signedBatchWriteSupported', {
                    get() { return false; },
                    set() {},
                    configurable: true
                });
            } catch (e) {
                window.puter.fs.signedBatchWriteSupported = false;
            }
        }
    }
    try {
        // Capture validated deep links (?s=, ?share=, ?join=) before any SW update or route cleanup
        capturePendingDeepLinkFromUrl();
        const pendingMigrationCode = captureAndClearMigrationHash();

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

        // Register connectivity listener before starting monitor
        onConnectivityChange(async ({ online, silent }) => {
            if (online) {
                if (!silent) {
                    showToast('Connection to servers restored! Reconnecting...', 3000, 'success');
                }
                syncHistoryWithCloud(false).catch(() => {});
                flushPendingDataDeletionRequests().catch(() => {});
                flushPendingAuditLogs().catch(() => {});
                validateAllInputs();
                refreshHistory();
            } else {
                if (!silent) {
                    showToast('No internet available, offline mode.', 4000, 'warning');
                }
                setSyncing('offline');
                validateAllInputs();
                refreshHistory();
            }

            liveMultiplayerModule.syncLiveOfflineOverlays?.({ refreshIfOnline: online });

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

        // Initialize core interactive UI, navbar navigation, and routing immediately (0ms non-blocking boot)
        initializeAppState();
        initAutoReduceMotionCheck();
        attachAuthHandlers();
        attachQuizEventListeners();
        prepareSavedProgress();
        initComplianceAndGovernance();

        // Start Background Auth & Cloud Hydration BEFORE initRouter so direct #account refreshes
        // observe state.initialAuthBootstrapPromise and display the skeleton instead of the login screen.
        let firebaseAuthBootstrapStarted = false;
        const initFirebaseAuthSession = async () => {
            if (firebaseAuthBootstrapStarted || !isFirebaseConfigured()) return;
            firebaseAuthBootstrapStarted = true;
            try {
                await withTimeout(firebaseAdapter.waitForAuthReady(), 5000, 'firebase', { reportFailure: false }).catch(() => null);
                let initialAuthResolved = false;
                await firebaseAdapter.onAuthStateChange(async (user) => {
                    if (state.isPuterMigrationInProgress) return;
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
                    }
                    if (user) {
                        await checkServerReachability({ force: true, silent: true }).catch(() => {});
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
                if (firebaseAdapter.isSignedIn()) {
                    await syncActiveProviderState();
                    const bootUid = firebaseAdapter.getCurrentUserSync()?.uid;
                    if (bootUid) {
                        await withTimeout(syncTutorialStateFromCloud(bootUid), 600, 'firebase', { reportFailure: false }).catch(() => {});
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
                console.warn('[Startup] Deferred Firebase auth bootstrap error:', authBootErr);
            }
        };

        const runBackgroundStartupHydration = async () => {
            try {
                // Reject empty/first-time Puter sessions before any migration or cloud writes occur
                let blockedFreshPuterOnBoot = false;
                const puterSignedInOnBoot = typeof puter !== 'undefined' && Boolean(window.puter?.auth?.isSignedIn?.());
                if (puterSignedInOnBoot && navigator.onLine) {
                    const bootCheck = await puterAdapter.checkExistingNodalAccountData().catch(() => ({
                        hasNodalData: false,
                        checkedSuccessfully: false
                    }));
                    if (bootCheck.checkedSuccessfully && !bootCheck.hasNodalData) {
                        await puterAdapter.signOut().catch(() => {});
                        blockedFreshPuterOnBoot = true;
                    }
                }

                try {
                    await executeDatabaseMigration();
                } catch (migErr) {
                    console.warn('[Startup] Database migration error handled gracefully:', migErr);
                }

                const configLoadPromise = loadFirebaseConfig();
                await withTimeout(configLoadPromise, 4000, 'firebase', { reportFailure: false }).catch(() => null);
                if (isFirebaseConfigured()) {
                    await withTimeout(initFirebaseAuthSession(), 5000, 'firebase', { reportFailure: false }).catch(() => null);
                } else {
                    configLoadPromise
                        .then(() => {
                            if (isFirebaseConfigured()) {
                                initFirebaseAuthSession().catch(() => {});
                            }
                        })
                        .catch(() => {});
                }

                await updateAuthUI().catch((authError) => {
                    console.warn('Non-fatal authentication UI initialization failure (handled gracefully offline):', authError);
                    setSyncing('offline');
                });

                const schemaKey = constants.STORAGE_SCHEMA_KEY || 'nodal_storage_schema_v1';
                const targetSchema = constants.STORAGE_SCHEMA_VERSION || '2026-04-clean-v1';
                if (localStorage.getItem(schemaKey) !== targetSchema || hasLegacyOrBloatedSiteData()) {
                    const showCleanupOverlay = hasLegacyOrBloatedSiteData();
                    if (showCleanupOverlay) {
                        showAppLoader('Updating Nodal AI', 'Syncing unsaved data before cleanup...', 25000);
                    }
                    await Promise.race([
                        runUpdateSiteDataCleanup({
                            showProgress: showCleanupOverlay ? (t, d) => showAppLoader(t, d, 25000) : null
                        }),
                        new Promise((resolve) => setTimeout(resolve, 10000))
                    ]).catch(() => {});
                    if (showCleanupOverlay && !window.__nodalStartupUpdateActive && sessionStorage.getItem('nodal_is_updating') !== 'true') {
                        hideAppLoader();
                    }
                }

                if (isAppOnline()) {
                    flushPendingDataDeletionRequests().catch(() => {});
                    flushPendingAuditLogs().catch(() => {});
                }

                cleanupExpiredSharedQuizzes().catch((cleanupErr) => {
                    console.warn('Non-fatal expired share link cleanup error:', cleanupErr);
                });

                liveMultiplayerModule.attemptAutoReconnectLiveSession?.().catch(() => false);

                if (blockedFreshPuterOnBoot) {
                    showToast('Legacy Puter sign-in is only for previous Nodal AI users. Please use a Nodal Account instead.', 5000, 'warning');
                }
            } finally {
                state.isInitialAuthHydrated = true;
                refreshHistory();
                const hydratedView = getActiveViewId();
                if (hydratedView === 'account' || (elements.accountModalOverlay && !elements.accountModalOverlay.classList.contains('hidden'))) {
                    populateAccountData().catch(() => {});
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
                }
                const earlyUpdating = (sessionStorage.getItem('nodal_is_updating') === 'true');
                if (!earlyUpdating) {
                    let needsReloginPrompt = false;
                    try {
                        needsReloginPrompt = sessionStorage.getItem('nodal_relogin_required_after_update') === 'true';
                        if (needsReloginPrompt) sessionStorage.removeItem('nodal_relogin_required_after_update');
                    } catch {}
                    if (needsReloginPrompt) {
                        customAlert(
                            'Nodal AI has been updated and old site data was cleared after syncing your account. Please sign in again to continue.',
                            'Please Sign In Again',
                            'Sign In'
                        ).then(() => {
                            openAccountAsModal(true);
                        }).catch(() => {});
                    } else {
                        initWelcomeModal();
                    }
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
        initNetlifyMigrationBannerAndNotice();
        initOldDomainBanner();
        initPuterToFirebaseWizard();
        state.initialAuthBootstrapPromise.then(() => {
            runOldDomainMigrationModeIfNeeded().catch((err) => {
                console.warn('[DomainMigration] Old domain migration mode error:', err);
            });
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
                            showAppLoader('Updating Nodal AI', 'Syncing unsaved data before cleanup...', 25000);
                            Promise.race([
                                runUpdateSiteDataCleanup({
                                    showProgress: (t, d) => showAppLoader(t, d, 25000)
                                }),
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
                const choice = await deferredInstallPrompt.userChoice;
                if (choice && choice.outcome === 'accepted') {
                    showToast('Thanks for installing Nodal AI!', 3500, 'success');
                }
                deferredInstallPrompt = null;
                setInstallButtonsVisibility(false);
            } else {
                const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
                if (isIOS) {
                    showToast("To install on iOS: tap the Share button in Safari, then choose 'Add to Home Screen'.", 6000, 'info');
                } else {
                    showToast("To install Nodal AI, look for the 'Install' icon in your browser address bar or menu.", 4500, 'info');
                }
            }
        }

        desktopInstallBtn?.addEventListener('click', handleAppInstall);
        mobileInstallBtn?.addEventListener('click', handleAppInstall);

        window.addEventListener('appinstalled', () => {
            deferredInstallPrompt = null;
            setInstallButtonsVisibility(false);
            showToast('Nodal AI was successfully installed!', 3500, 'success');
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
        const AUTO_SYNC_COOLDOWN_MS = 30000; // 30-second cooldown prevents spamming Puter

        const triggerAutoBackgroundSync = () => {
            if (typeof puter === 'undefined' || !window.puter?.auth?.isSignedIn() || !isAppOnline()) {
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
        document.body.innerHTML = `
            <div style="max-width:400px; margin:50px auto; padding:20px; background-color:#400; border:1px solid #800; color:#fcc; text-align:center; font-family:sans-serif;">
                <h1 style="font-size:1.2em; font-weight:bold; color:#f99;">App Failed</h1>
                <p>A critical error occurred. Please check your connection and refresh the page.</p>
                <p style="font-size:0.8em; color:#f77; margin-top:5px;">${error.message}</p>
            </div>
        `;
    }
}

window.addEventListener('DOMContentLoaded', initApp);