import { elements, state, constants } from '../state.js';
import { setEncryptedStorageItem, exportDecryptedQuizJSON } from './quizCrypto.js';
import { logAuditEvent } from '../auditLogger.js';
import {
    showView,
    showToast,
    customAlert,
    customConfirm,
    escapeHtml,
    setupCustomizeView,
    saveQuizToDB,
    refreshHistory,
    syncHistoryWithCloud,
    closeShareModal,
    openShareModal,
    openModalWithAnimation,
    openHistoryActionsModal,
    navigateToShareStep,
    formatTime,
    exportQuizAsJSON,
    setupScrollReactiveHeader,
    setHistoryVisibility,
    pushSubState,
    replaceSubState,
    clearSubState,
    getActiveViewId,
    showLoadingOverlay,
    hideLoadingOverlay,
    deleteQuizOptimistically,
    extractShareId,
    getQuizTakes,
    getQuizTypeLabel,
    formatQuizMetadata,
    initMetadataAutoScroll,
    updateShareLinkDisplay,
    viewToHash,
    isQuizSyncedToCloud,
    loadMoreCloudQuizHistory,
    refreshCloudStorageQuotaUI,
    persistQuizHistoryState,
    buildOfflinePlaceholderCard
} from '../helpers.js';
import {
    isQuizAvailableOffline,
    isCloudSignedIn,
    getOfflineDownloads,
    getOfflineDownloadedQuizzes,
    pruneExpiredOfflineDownloads,
    hydrateDownloadedQuizzesFromServiceWorker
} from './quizOffline.js';
import { isAppOnline, isR2Degraded, onR2StatusChange, withTimeout, reportNetworkFailure, LAZY_LOAD_TIMEOUT_MS } from '../networkStatus.js';
import { getActiveAuthProvider, isAnyCloudAccountSignedIn } from '../authProvider.js';
import { firebaseAdapter } from '../adapters/firebaseAdapter.js';
import { captureFlipPositions, playFlipAnimations, animateCardEnter, pulseRestoredItem, isReducedMotionPreferred } from '../helpers/uiMotion.js';

function generateFirebaseShareCode(length = 10) {
    const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    let out = '';
    for (let i = 0; i < length; i++) {
        out += alphabet[bytes[i] % alphabet.length];
    }
    return out;
}

const {
    historyList
} = elements;

export function exportQuiz() {
    if (state.questions.length === 0) return;
    exportQuizFromHistory({ questions: state.questions, fileName: state.currentFileName, config: state.currentQuizConfig }, state.currentQuizKey);
}

export function exportQuizFromHistory(data, key) {
    try {
        const takes = key ? (getQuizTakes(key) || []) : [];
        exportDecryptedQuizJSON(data, key, takes);
        showToast('Exported!');
        logAuditEvent('quiz_exported', {
            fileName: data?.fileName || 'Quiz',
            format: 'json',
            takesCount: Array.isArray(takes) ? takes.length : 0
        }, { targetId: key || '' }).catch(() => {});
    } catch (e) {
        console.error('Export fail:', e);
        showToast('Export failed.', 3000, 'error');
    }
}

export async function generateShareableLink(quizKey) {
    if (!isAppOnline()) {
        await customAlert(
            'An internet connection is required to generate a shareable link. Please reconnect and try again.',
            'No Internet Connection',
            'OK'
        );
        return;
    }
    const quiz = state.quizHistory[quizKey];
    if (!quiz) return;

    try {
        // Hide the modal immediately so it doesn't block the loader screen
        if (elements.shareModal) {
            elements.shareModal.classList.add('hidden');
        }

        showLoadingOverlay('Link Share Creation', 'Please wait, generating link...');

        // Get expiry duration from the dropdown
        const days = parseInt(elements.shareExpirySelect.value);
        const expiryTimestamp = Date.now() + (days * 24 * 60 * 60 * 1000);
        const provider = getActiveAuthProvider();

        if (provider === 'firebase') {
            const shareId = generateFirebaseShareCode(10);
            const sharePayload = {
                shareId,
                quizKey,
                n: quiz.fileName,
                c: quiz.config,
                q: quiz.questions,
                expiryTimestamp
            };

            await withTimeout(firebaseAdapter.createSharedQuiz(shareId, sharePayload), 15000, 'firebase');

            const firebaseShareUrl = `${window.location.origin}${window.location.pathname}?s=${encodeURIComponent(shareId)}`;

            quiz.share = {
                isShared: true,
                provider: 'firebase',
                shareId,
                shareUrl: firebaseShareUrl,
                shortUrl: null,
                fullShareUrl: firebaseShareUrl,
                publicUrl: firebaseShareUrl,
                uid: shareId,
                expiryTimestamp
            };
        } else {
            throw new Error('Sign in to a Nodal Account to create a share link.');
        }
        // Updates individual quiz timestamp for sync tracking
        quiz.timestamp = Date.now();

        persistQuizHistoryState();
        
        // Sync history changes with cloud profile
        await syncHistoryWithCloud();
        refreshHistory();
        
        // Populate management fields for Step 2 UI view transition with short/full format support
        updateShareLinkDisplay(quiz);
        elements.shareExpiryDisplay.textContent = `Expires in ${days} days`;
        elements.shareExpiryDisplay.className = 'text-xs text-blue-300 mt-1';
        
        hideLoadingOverlay();

        // Re-reveal the share modal now that the link text is ready!
        if (elements.shareModal) {
            openModalWithAnimation(elements.shareModal);
        }
        navigateToShareStep('manage');
        showToast('Link generated!', 3000, 'success');
        logAuditEvent('share_link_created', {
            fileName: quiz.fileName || 'Quiz',
            provider: quiz.share?.provider || provider,
            shareId: quiz.share?.shareId || '',
            expiryDays: days
        }, { targetId: quizKey }).catch(() => {});
        
    } catch (err) {
        console.error('Generation Error:', err);
        hideLoadingOverlay();
        showToast('Failed to generate link.', 4000, 'error');
        // Bring back the menu if an error occurs so the user isn't stuck
        if (elements.shareModal) {
            openModalWithAnimation(elements.shareModal);
        }
    }
}

export async function showQuizUnavailableOfflineModal() {
    await customAlert(
        'This quiz is not available offline. Please connect to the internet to open it, or download it for offline use once you are back online.',
        'Unavailable Offline',
        'OK'
    );
}

export async function handleHistoryClick(e) {
    const unsyncedBadge = e.target.closest('.unsynced-cloud-indicator');
    if (unsyncedBadge) {
        if (isAnyCloudAccountSignedIn()) {
            showToast("This quiz has local changes that haven't synced to Nodal Cloud yet.", 3500, 'warning');
        } else {
            showToast('This quiz is stored locally on this device. Sign in with a Nodal Account to enable cloud sync.', 3500, 'info');
        }
        return;
    }

    // Find the closest button element, even if the user clicked the inner SVG icon or text span
    const btn = e.target.closest('button');
    if (!btn) return;

    const key = btn.dataset.key;
    const action = btn.dataset.action;

    if (action === 'offline-locked') {
        await showQuizUnavailableOfflineModal();
        return;
    }

    let quizData = state.quizHistory[key];
    if (!quizData) return;

    // Guard: For cloud-synced accounts, block history operations for non-downloaded quizzes while offline / unreachable
    if (!isAppOnline() && isAnyCloudAccountSignedIn() && !isQuizAvailableOffline(key).available) {
        await showQuizUnavailableOfflineModal();
        return;
    }

    // Hydrate >30-day R2-archived solo quiz on demand before actions requiring full questions
    if (['load', 'customize', 'export', 'share'].includes(action)) {
        const needsQuestions = (!Array.isArray(quizData.questions) || quizData.questions.length === 0)
            && Boolean(quizData.archivedToR2 || quizData.r2Key);
        if (needsQuestions) {
            const offlineCopy = getOfflineDownloadedQuizzes()?.[key];
            if (offlineCopy && Array.isArray(offlineCopy.questions) && offlineCopy.questions.length > 0) {
                quizData = { ...quizData, ...offlineCopy };
                state.quizHistory[key] = quizData;
            } else if (isAppOnline()) {
                showLoadingOverlay('Loading Archived Quiz…', 'Fetching quiz from archive storage…');
                try {
                    const hydrated = await withTimeout(
                        firebaseAdapter.hydrateArchivedSoloQuiz(key),
                        LAZY_LOAD_TIMEOUT_MS,
                        'r2',
                        { reportFailure: false }
                    );
                    if (hydrated && Array.isArray(hydrated.questions) && hydrated.questions.length > 0) {
                        quizData = { ...quizData, ...hydrated };
                        state.quizHistory[key] = quizData;
                        persistQuizHistoryState();
                    }
                } catch {
                    updateHistoryR2DegradedBanner(true);
                    showToast(
                        isR2Degraded()
                            ? 'Archive storage is temporarily unreachable. Only summary info is available right now.'
                            : 'Could not load this archived quiz right now.',
                        4200,
                        'warning'
                    );
                    return;
                } finally {
                    hideLoadingOverlay();
                }
            }
            if (!Array.isArray(quizData.questions) || quizData.questions.length === 0) {
                updateHistoryR2DegradedBanner(isR2Degraded());
                showToast('Full quiz questions are currently unavailable for this archived quiz.', 3800, 'warning');
                return;
            }
        }
    }

    if (action === 'history-submenu') {
        const { openHistoryActionsModal } = await import('../helpers.js');
        openHistoryActionsModal(key, true, btn);
        return;
    }

    if (action === 'load') {
        if (state.savedProgress?.key === key && (state.savedProgress.shuffledIndexPos < state.savedProgress.shuffledIndices?.length || state.savedProgress.inSkippedRound)) {
            const doResume = await customConfirm(
                'Do you want to resume where you left off, or start over from the beginning?',
                'Resume Quiz',
                'Resume',
                'Start Over'
            );
            if (doResume) {
                const { resumeQuiz } = await import('./fileHandling.js');
                resumeQuiz(state.savedProgress);
                return;
            }
        }
        
        const { clearInProgressQuiz } = await import('../helpers.js');
        const { startQuiz } = await import('./quizExecution.js');
        
        clearInProgressQuiz();
        state.questions = quizData.questions;
        state.currentQuizConfig = { ...quizData.config };
        if (state.currentQuizConfig.manualReveal !== undefined) {
            if (state.currentQuizConfig.showAnswersInSummaryOnly === undefined) {
                state.currentQuizConfig.showAnswersInSummaryOnly = !!state.currentQuizConfig.manualReveal;
            }
            delete state.currentQuizConfig.manualReveal;
        }
        state.currentQuizKey = key;
        state.currentFileName = quizData.fileName;
        state.isTimedQuiz = state.currentQuizConfig.isTimed || false;
        state.totalQuizTime = state.currentQuizConfig.totalTime || 0;
        state.isAttemptLimited = state.currentQuizConfig.isAttemptLimited || false;
        state.maxAttempts = state.currentQuizConfig.maxAttempts || 3;
        elements.statusMessage.textContent = `Loaded "${state.currentFileName}".`;
        elements.statusMessage.className = 'text-center text-green-400 mt-4 text-sm h-5';
        startQuiz();
    } else if (action === 'export') {
        exportQuizFromHistory(quizData, key);
    } else if (action === 'customize') {
        const pendingOrigin = state._pendingEditOrigin || null;
        state._pendingEditOrigin = null;
        const resolvedOriginView = pendingOrigin?.view || getActiveViewId();
        const resolvedOriginScrollY = typeof pendingOrigin?.scrollY === 'number'
            ? pendingOrigin.scrollY
            : (window.scrollY || document.documentElement.scrollTop || 0);
        state.editOriginView = resolvedOriginView;
        state.editOriginScrollY = resolvedOriginScrollY;
        state.customizeOriginView = resolvedOriginView === 'start' ? 'home' : resolvedOriginView;
        state.customizeOriginScrollY = resolvedOriginScrollY;
        state.customizingQuizData = { ...quizData, key, config: { ...quizData.config } };
        if (state.customizingQuizData.config.manualReveal !== undefined) {
            if (state.customizingQuizData.config.showAnswersInSummaryOnly === undefined) {
                state.customizingQuizData.config.showAnswersInSummaryOnly = !!state.customizingQuizData.config.manualReveal;
            }
            delete state.customizingQuizData.config.manualReveal;
        }
        setupCustomizeView(state.customizingQuizData.config, quizData.fileName);
        setHistoryVisibility(false);
        showView('start', false);
        if (window.location.hash === '#history-actions') {
            clearSubState('#history-actions');
            replaceSubState('#edit');
        } else {
            pushSubState('#edit');
        }
    } else if (action === 'share') {
        const originView = getActiveViewId();
        const originHash = window.location.hash || viewToHash(originView) || '#home';
        state.shareOriginView = originView;
        state.shareOriginHash = originHash;
        state.shareOriginScrollY = window.scrollY || document.documentElement.scrollTop || 0;
        // Store the key of the quiz we are currently interacting with
        state.currentShareQuizKey = key;
        
        // Open the share modal seamlessly for all users (JSON export is free, cloud link prompts sign-in)
        openShareModal(key);
    } else if (action === 'delete') {
        const returnKey = state.returnToOptionsKey === key ? key : null;
        state.returnToOptionsKey = null;
        const isDesktopView = typeof window !== 'undefined' && window.innerWidth >= 768;
        const confirmed = await customConfirm(
            'Delete this quiz from history? This action cannot be undone.',
            'Delete Quiz',
            'Delete',
            'Cancel',
            true,
            returnKey ? {
                showBackButton: !isDesktopView,
                onBack: () => {
                    openHistoryActionsModal(returnKey, false, state.activeHistoryMenuTriggerEl);
                    if (!isDesktopView) {
                        replaceSubState('#history-actions', {
                            quizKey: returnKey,
                            view: state.historyMenuOriginView || getActiveViewId(),
                            originHash: state.historyMenuOriginHash,
                            preScrollY: state.historyMenuPreScrollY
                        });
                    }
                }
            } : {}
        );
        if (!confirmed) return;

        deleteQuizOptimistically(key);
    }
}

export const HISTORY_PAGE_SIZE = 10;
const HISTORY_SKELETON_HINT_KEY = 'nodal_skeleton_hint_history_count';

function getHistorySkeletonHintCount() {
    try {
        const raw = localStorage.getItem(HISTORY_SKELETON_HINT_KEY);
        if (raw === null || raw === '') return HISTORY_PAGE_SIZE;
        const parsed = parseInt(raw, 10);
        if (!Number.isFinite(parsed) || parsed < 0) return HISTORY_PAGE_SIZE;
        if (parsed === 0) return 0;
        return Math.min(HISTORY_PAGE_SIZE, Math.max(1, parsed));
    } catch {
        return HISTORY_PAGE_SIZE;
    }
}

function saveHistorySkeletonHintCount(count) {
    try {
        const normalized = Number.isFinite(count) ? Math.min(HISTORY_PAGE_SIZE, Math.max(0, Math.round(count))) : HISTORY_PAGE_SIZE;
        localStorage.setItem(HISTORY_SKELETON_HINT_KEY, String(normalized));
    } catch {}
}

function buildHistorySkeletonCardHtml(idx = 0) {
    const titleWidths = ['w-3/5', 'w-1/2', 'w-2/3', 'w-3/4', 'w-7/12'];
    const metaWidths = ['w-2/5', 'w-1/3', 'w-1/2', 'w-5/12', 'w-3/8'];
    const tw = titleWidths[idx % titleWidths.length];
    const mw = metaWidths[idx % metaWidths.length];
    return `
        <div class="nodal-skeleton-card p-2 sm:p-3 bg-gray-700/50 rounded-lg flex justify-between items-center gap-2">
            <div class="flex-grow min-w-0 mr-4 overflow-hidden">
                <div class="h-5 nodal-skeleton rounded ${tw} mb-1"></div>
                <div class="h-4 nodal-skeleton rounded ${mw}"></div>
            </div>
            <div class="flex md:hidden flex-shrink-0 gap-1.5 items-center">
                <div class="w-8 h-8 nodal-skeleton rounded-lg"></div>
                <div class="w-10 h-10 nodal-skeleton rounded-xl"></div>
            </div>
            <div class="hidden md:flex flex-shrink-0 gap-1.5 sm:gap-2 items-center">
                <div class="w-8 h-8 nodal-skeleton rounded-lg"></div>
                <div class="w-8 h-8 nodal-skeleton rounded-lg"></div>
                <div class="w-10 h-10 nodal-skeleton rounded-xl"></div>
            </div>
        </div>
    `;
}

function populateHistorySkeleton(skeletonEl, count = getHistorySkeletonHintCount()) {
    if (!skeletonEl) return;
    if (count <= 0) {
        skeletonEl.innerHTML = `
            <div class="text-center py-12 px-4 space-y-3">
                <div class="w-12 h-12 rounded-full mx-auto nodal-skeleton"></div>
                <div class="h-4 w-36 mx-auto nodal-skeleton rounded"></div>
                <div class="h-3 w-64 max-w-full mx-auto nodal-skeleton rounded"></div>
            </div>
        `;
        return;
    }
    skeletonEl.innerHTML = Array.from({ length: count }, (_, idx) => buildHistorySkeletonCardHtml(idx)).join('');
}

function applyLazyRevealToElement(el) {
    if (!el || isReducedMotionPreferred()) return;
    el.classList.remove('nodal-lazy-reveal');
    void el.offsetWidth;
    el.classList.add('nodal-lazy-reveal');
    if (el._nodalLazyRevealTimer) clearTimeout(el._nodalLazyRevealTimer);
    el._nodalLazyRevealTimer = setTimeout(() => {
        el._nodalLazyRevealTimer = null;
        el.classList.remove('nodal-lazy-reveal');
    }, 320);
}

function applyLazyStaggerRevealToCards(containerEl) {
    if (!containerEl || isReducedMotionPreferred()) return;
    const cards = Array.from(containerEl.querySelectorAll('.quiz-marquee-card'));
    if (cards.length === 0) {
        applyLazyRevealToElement(containerEl);
        return;
    }
    const maxStagger = 9;
    cards.forEach((card) => card.classList.remove('history-lazy-card-reveal'));
    void containerEl.offsetWidth;
    cards.forEach((card, idx) => {
        const clampedIdx = Math.min(idx, maxStagger);
        card.style.setProperty('--reveal-index', String(clampedIdx));
        card.classList.add('history-lazy-card-reveal');
        if (card._nodalLazyCardTimer) clearTimeout(card._nodalLazyCardTimer);
        card._nodalLazyCardTimer = setTimeout(() => {
            card._nodalLazyCardTimer = null;
            card.classList.remove('history-lazy-card-reveal');
            card.style.removeProperty('--reveal-index');
        }, 320 + clampedIdx * 24);
    });
}

function setHistoryFullLoading(isLoading, countHint = null, { animateReveal = false } = {}) {
    const region = document.getElementById('history-full-region');
    const fullSkeleton = elements.historyFullSkeleton || document.getElementById('history-full-skeleton');
    const container = elements.historyFullList || document.getElementById('history-full-list');
    const quotaSkeleton = document.getElementById('history-cloud-storage-skeleton');
    const quotaBar = document.getElementById('history-cloud-storage-bar');
    const alreadyLoading = region?.getAttribute('data-loading') === 'true';

    // Keep skeleton DOM idempotent while already loading so shimmer animations never reset/flicker
    if (isLoading && fullSkeleton && (!alreadyLoading || fullSkeleton.childElementCount === 0)) {
        const count = typeof countHint === 'number' ? countHint : getHistorySkeletonHintCount();
        populateHistorySkeleton(fullSkeleton, count);
    }
    if (region) {
        region.setAttribute('data-loading', isLoading ? 'true' : 'false');
        region.setAttribute('aria-busy', isLoading ? 'true' : 'false');
    }

    if (isLoading) {
        const showQuotaSkeleton = isCloudSignedIn();
        if (quotaSkeleton) quotaSkeleton.classList.toggle('hidden', !showQuotaSkeleton);
        if (quotaBar) quotaBar.classList.add('hidden');
    } else {
        if (quotaSkeleton) quotaSkeleton.classList.add('hidden');
        refreshCloudStorageQuotaUI();
    }

    if (fullSkeleton) fullSkeleton.classList.toggle('hidden', !isLoading);
    if (container) container.classList.toggle('hidden', isLoading);

    if (alreadyLoading && !isLoading && animateReveal) {
        if (quotaBar && !quotaBar.classList.contains('hidden')) {
            applyLazyRevealToElement(quotaBar);
        }
        applyLazyStaggerRevealToCards(container);
    }
}

let historyVisibleCount = HISTORY_PAGE_SIZE;
let historyLoadMoreObserver = null;
let historyAutoLoadScrollHandler = null;
let isLoadingMoreHistory = false;
let autoLoadCooldownUntil = 0;
let autoLoadMinScrollY = 0;
let historyRenderSeq = 0;
let historyR2ListenerBound = false;

function updateHistoryR2DegradedBanner(forceShow = false) {
    const banner = document.getElementById('history-r2-degraded-banner');
    if (banner) {
        banner.classList.toggle('hidden', !Boolean(forceShow || isR2Degraded()));
    }
    if (!historyR2ListenerBound) {
        historyR2ListenerBound = true;
        onR2StatusChange(({ degraded }) => {
            const el = document.getElementById('history-r2-degraded-banner');
            if (el) el.classList.toggle('hidden', !degraded);
        });
    }
}

function disconnectHistoryLoadMoreObserver() {
    if (historyLoadMoreObserver) {
        historyLoadMoreObserver.disconnect();
        historyLoadMoreObserver = null;
    }
    if (historyAutoLoadScrollHandler) {
        window.removeEventListener('scroll', historyAutoLoadScrollHandler);
        historyAutoLoadScrollHandler = null;
    }
}

function captureHistoryScrollAnchor(container) {
    const prevScrollY = window.scrollY || document.documentElement.scrollTop || 0;
    const cards = Array.from(container.querySelectorAll('.quiz-marquee-card'))
        .filter((el) => !el.closest('#history-offline-downloaded-section'));
    let anchorCard = null;
    let anchorTop = 0;
    for (const card of cards) {
        const rect = card.getBoundingClientRect();
        if (rect.top < window.innerHeight && rect.bottom > 0) {
            anchorCard = card;
            anchorTop = rect.top;
        }
    }
    return { anchorCard, anchorTop, prevScrollY };
}

function restoreHistoryScrollAnchor({ anchorCard, anchorTop, prevScrollY }) {
    if (anchorCard && document.body.contains(anchorCard)) {
        const delta = anchorCard.getBoundingClientRect().top - anchorTop;
        if (Math.abs(delta) > 0.5) {
            window.scrollTo({ top: Math.max(0, (window.scrollY || 0) + delta), behavior: 'instant' });
        }
        return;
    }
    window.scrollTo({ top: prevScrollY, behavior: 'instant' });
}

export function buildHistoryQuizRow(key, data, { signedIn, online, cachedDownloads }) {
    const isAvailableOffline = signedIn && isQuizAvailableOffline(key, cachedDownloads).available;
    const isLockedOffline = !online && signedIn && !isAvailableOffline;

    const item = document.createElement('div');
    item.dataset.flipKey = String(key);
    const config = data.config || {};

    const isShared = data.share && data.share.isShared && (!data.share.expiryTimestamp || data.share.expiryTimestamp > Date.now());
    const shareIconHTML = isShared ? `
        <span class="text-blue-400 bg-blue-500/10 p-1 rounded inline-flex items-center flex-shrink-0" title="Currently sharing via link">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>
        </span>
    ` : '';

    const downloadIconHTML = isAvailableOffline ? `
        <span class="text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 p-1 rounded inline-flex items-center flex-shrink-0" title="Available offline (Downloaded)">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
        </span>
    ` : '';

    const isSynced = isQuizSyncedToCloud(data);
    const notSyncedIconHTML = !isSynced ? `
        <span class="text-amber-400 bg-amber-500/10 p-1 rounded inline-flex items-center flex-shrink-0 unsynced-cloud-indicator cursor-pointer" title="${signedIn ? 'Not synced to cloud (Pending sync)' : 'Not synced to cloud (Stored locally on this device)'}">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="m2 2 20 20"></path>
                <path d="M5.782 5.782A7 7 0 0 0 4 14.9"></path>
                <path d="M21.5 13a4.5 4.5 0 0 0-4-5h-1.8a7 7 0 0 0-8.2-3.8"></path>
                <path d="M17.5 19H9a7 7 0 0 1-5-2.1"></path>
            </svg>
        </span>
    ` : '';

    const safeTitle = escapeHtml(data.fileName || 'Untitled');
    const safeKey = escapeHtml(key);
    const titleHtml = `
        <div class="flex items-center gap-2 min-w-0 mb-1 w-full">
            <div class="quiz-marquee-wrapper font-semibold text-sm min-w-0" title="${safeTitle}">
                <div class="quiz-marquee-track">
                    <span class="quiz-marquee-text">${safeTitle}</span>
                </div>
            </div>
            ${notSyncedIconHTML}
            ${downloadIconHTML}
            ${shareIconHTML}
        </div>
    `;

    const rowInnerHtml = `
        <div class="flex-grow min-w-0 mr-4 overflow-hidden">
            ${titleHtml}
            <div class="quiz-metadata-scroll-wrapper relative overflow-hidden text-xs text-gray-400">
                <div class="quiz-metadata-track flex items-center">
                    <span class="quiz-metadata-content whitespace-nowrap">${escapeHtml(formatQuizMetadata(config, data.questions))}</span>
                </div>
            </div>
        </div>
        <!-- Mobile 2-button layout: 3-dot Options (Submenu) and Play -->
        <div class="flex md:hidden flex-shrink-0 gap-1.5 items-center">
            <button type="button" class="w-8 h-8 bg-gray-700/75 hover:bg-gray-600/90 text-gray-200 rounded-lg inline-flex items-center justify-center border border-gray-600/50 transition-colors cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400" data-key="${safeKey}" data-action="history-submenu" title="Quiz Options" aria-label="Quiz Options">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <circle cx="12" cy="5" r="2"/>
                    <circle cx="12" cy="12" r="2"/>
                    <circle cx="12" cy="19" r="2"/>
                </svg>
            </button>
            <button type="button" class="w-10 h-10 bg-blue-600 hover:bg-blue-500 active:bg-blue-700 text-white rounded-xl inline-flex items-center justify-center transition-colors border border-blue-500/50 shadow-sm cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400" data-key="${safeKey}" data-action="load" title="Start Quiz" aria-label="Start Quiz">
                <svg class="w-4 h-4 translate-x-[1px]" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>
            </button>
        </div>
        <!-- Desktop buttons: Option, Edit, Play -->
        <div class="quiz-card-desktop-actions hidden md:flex flex-shrink-0 gap-1.5 sm:gap-2 items-center">
            <button type="button" class="w-8 h-8 bg-gray-700/75 hover:bg-gray-600/90 text-gray-200 rounded-lg inline-flex items-center justify-center border border-gray-600/50 transition-colors cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400" data-key="${safeKey}" data-action="history-submenu" title="Quiz Options" aria-label="Quiz Options">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <circle cx="12" cy="5" r="2"/>
                    <circle cx="12" cy="12" r="2"/>
                    <circle cx="12" cy="19" r="2"/>
                </svg>
            </button>
            <button type="button" class="w-8 h-8 bg-gray-700/75 text-gray-200 hover:bg-amber-500/20 hover:text-amber-300 hover:border-amber-400/50 focus-visible:bg-amber-500/20 focus-visible:text-amber-300 focus-visible:border-amber-400/50 rounded-lg inline-flex items-center justify-center border border-gray-600/50 transition-colors cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-400" data-key="${safeKey}" data-action="customize" title="Edit Quiz" aria-label="Edit Quiz">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>
            </button>
            <button type="button" class="w-10 h-10 bg-blue-600 hover:bg-blue-500 active:bg-blue-700 text-white rounded-xl inline-flex items-center justify-center transition-colors border border-blue-500/50 shadow-sm cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400" data-key="${safeKey}" data-action="load" title="Start Quiz" aria-label="Start Quiz">
                <svg class="w-4 h-4 translate-x-[1px]" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>
            </button>
        </div>
    `;

    if (isLockedOffline) {
        item.className = 'quiz-marquee-card';
        item.innerHTML = `
            <button type="button" data-key="${safeKey}" data-action="offline-locked" class="w-full p-2.5 sm:p-3 rounded-lg bg-white/[0.015] hover:bg-white/[0.035] border border-white/[0.07] flex items-center justify-between gap-3 text-left transition-colors cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-400" aria-label="Unavailable offline — ${safeTitle}">
                <div class="min-w-0 flex-1 opacity-60">
                    <p class="text-sm font-medium text-gray-200 truncate">${safeTitle}</p>
                    <p class="text-[11px] text-gray-400 truncate mt-0.5">${escapeHtml(formatQuizMetadata(config, data.questions))}</p>
                </div>
                <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white/[0.04] border border-white/[0.08] text-[11px] font-medium text-gray-400 shrink-0">
                    <svg class="w-3.5 h-3.5 text-gray-500 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="m2 2 20 20"></path>
                        <path d="M5.782 5.782A7 7 0 0 0 4 14.9"></path>
                        <path d="M21.5 13a4.5 4.5 0 0 0-4-5h-1.8a7 7 0 0 0-8.2-3.8"></path>
                        <path d="M17.5 19H9a7 7 0 0 1-5-2.1"></path>
                    </svg>
                    <span class="hidden sm:inline">Unavailable offline</span>
                    <span class="sm:hidden">Offline</span>
                </span>
            </button>
        `;
    } else {
        item.className = 'quiz-marquee-card p-2 sm:p-3 bg-gray-700/50 rounded-lg flex justify-between items-center gap-2';
        item.innerHTML = rowInnerHtml;
    }
    return item;
}

export async function showAllHistoryFullScreen(
    pushHash = true,
    { resetPagination = pushHash, restoreScrollY = null, preserveExisting = false, animateFlip = false, restoredKey = null, skipShowView = false } = {}
) {
    const renderSeq = ++historyRenderSeq;
    const isStaleRender = () => renderSeq !== historyRenderSeq || getActiveViewId() !== 'history-fullscreen';

    disconnectHistoryLoadMoreObserver();
    isLoadingMoreHistory = false;
    autoLoadCooldownUntil = 0;
    autoLoadMinScrollY = 0;

    if (resetPagination) {
        historyVisibleCount = HISTORY_PAGE_SIZE;
    } else {
        historyVisibleCount = Math.max(HISTORY_PAGE_SIZE, historyVisibleCount);
    }

    const container = elements.historyFullList || document.getElementById('history-full-list');
    if (!container) return;

    const existingCardCount = container.querySelectorAll('.quiz-marquee-card').length;
    const initialLocalCount = Object.keys(state.quizHistory || {}).length;
    const canKeepExistingVisible = Boolean(preserveExisting && existingCardCount > 0 && initialLocalCount > 0);
    const needsInitialCloudFetch = !canKeepExistingVisible && (
        !state.isInitialAuthHydrated ||
        (isCloudSignedIn() && isAppOnline() && (
            (initialLocalCount === 0 && !state.cloudHistoryPaging?.fullLoaded) ||
            (initialLocalCount < historyVisibleCount && Boolean(state.cloudHistoryPaging?.hasMore)) ||
            state.isCloudHistorySyncing
        ))
    );

    if (needsInitialCloudFetch) {
        // Enter skeleton state once BEFORE showing view — never wipe to blank first
        setHistoryFullLoading(true);
    } else if (!canKeepExistingVisible) {
        // Keep current DOM intact until fragment swap below to avoid any blank frame
        setHistoryFullLoading(false);
    }
    if (!skipShowView || getActiveViewId() !== 'history-fullscreen') {
        showView('history-fullscreen', pushHash, { restoreScrollY });
    }

    if (elements.historyFullscreenBackBtn) {
        if (state.historyOrigin === 'home-card') {
            elements.historyFullscreenBackBtn.classList.remove('hidden');
            elements.historyFullscreenBackBtn.classList.add('inline-flex');
        } else {
            elements.historyFullscreenBackBtn.classList.add('hidden');
            elements.historyFullscreenBackBtn.classList.remove('inline-flex');
        }
    }

    if (!state.isInitialAuthHydrated && state.initialAuthBootstrapPromise) {
        if (!canKeepExistingVisible) setHistoryFullLoading(true);
        await withTimeout(
            state.initialAuthBootstrapPromise.catch(() => null),
            LAZY_LOAD_TIMEOUT_MS,
            'firebase',
            { reportFailure: true }
        ).catch(() => null);
        if (isStaleRender()) return;
    }

    pruneExpiredOfflineDownloads();
    refreshCloudStorageQuotaUI();
    updateHistoryR2DegradedBanner();

    if (isCloudSignedIn()) {
        const cachedDownloads = getOfflineDownloads();
        const persistentDownloads = getOfflineDownloadedQuizzes() || {};
        for (const [k, q] of Object.entries(persistentDownloads)) {
            if (state.pendingOptimisticDeletes instanceof Set && state.pendingOptimisticDeletes.has(`quiz:${k}`)) {
                continue;
            }
            if (!state.quizHistory[k] && isQuizAvailableOffline(k, cachedDownloads).available) {
                state.quizHistory[k] = q;
            }
        }
        if (!isAppOnline()) {
            await hydrateDownloadedQuizzesFromServiceWorker().catch(() => {});
            if (isStaleRender()) return;
        }
    }

    const getSortedHistory = () => Object.entries(state.quizHistory || {}).sort(([, a], [, b]) => (b?.timestamp || 0) - (a?.timestamp || 0));
    let sorted = getSortedHistory();

    // If signed-in and online with empty session history and cloud has not synced yet, sync once under existing skeleton
    if (isCloudSignedIn() && isAppOnline() && sorted.length === 0 && !state.cloudHistoryPaging?.fullLoaded) {
        if (!canKeepExistingVisible) setHistoryFullLoading(true);
        await withTimeout(
            syncHistoryWithCloud(false),
            LAZY_LOAD_TIMEOUT_MS + 1000,
            'firebase',
            { reportFailure: true }
        ).catch(() => {});
        if (isStaleRender()) return;
        sorted = getSortedHistory();
    }

    // Top up initial page to HISTORY_PAGE_SIZE (10) from cloud if Home only fetched recent 3
    if (sorted.length < historyVisibleCount && state.cloudHistoryPaging?.hasMore && isAppOnline()) {
        if (!canKeepExistingVisible) setHistoryFullLoading(true);
        await withTimeout(
            loadMoreCloudQuizHistory(HISTORY_PAGE_SIZE),
            LAZY_LOAD_TIMEOUT_MS,
            'firebase',
            { reportFailure: true }
        ).catch(() => {});
        if (isStaleRender()) return;
        sorted = getSortedHistory();
    }

    // Reconcile cloud pagination cursor when all known local items fit within historyVisibleCount
    // so Load More hides automatically if no real unloaded items exist in the cloud.
    const ensureNextPageStatus = async () => {
        if (!isAppOnline() || !state.cloudHistoryPaging?.hasMore) return;
        let safetySteps = 0;
        while (state.cloudHistoryPaging?.hasMore && sorted.length <= historyVisibleCount && safetySteps < 3) {
            safetySteps++;
            await loadMoreCloudQuizHistory(HISTORY_PAGE_SIZE).catch(() => ({ hasMore: false }));
            if (isStaleRender()) return;
            sorted = getSortedHistory();
        }
    };

    if (isAppOnline() && state.cloudHistoryPaging?.hasMore && sorted.length <= historyVisibleCount) {
        if (sorted.length === 0 && !canKeepExistingVisible) {
            setHistoryFullLoading(true);
        }
        await ensureNextPageStatus();
        if (isStaleRender()) return;
    }

    const signedIn = isCloudSignedIn();
    const online = isAppOnline();
    const cachedDownloads = signedIn ? getOfflineDownloads() : null;
    const savedTotalCount = signedIn
        ? Math.max(sorted.length, Number(state.cloudHistoryTotalCount) || 0)
        : sorted.length;

    if (savedTotalCount === 0) {
        if (state.isCloudHistorySyncing) {
            setHistoryFullLoading(true);
            setupScrollReactiveHeader('history-fullscreen');
            return;
        }
        saveHistorySkeletonHintCount(0);
        container.innerHTML = `
            <div class="text-center py-12 px-4 space-y-4">
                <div class="p-3 bg-blue-500/10 text-blue-400 rounded-full w-12 h-12 mx-auto flex items-center justify-center">
                    <svg class="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1-2.5-2.5Z"/>
                        <path d="M6 6h10M6 10h10"/>
                    </svg>
                </div>
                <div class="space-y-1.5">
                    <h3 class="text-base font-bold text-gray-200">No Saved Quizzes Yet</h3>
                    <p class="text-xs text-gray-400 max-w-sm mx-auto leading-relaxed">Upload your study notes to generate your first AI quiz, or import a quiz file from another device.</p>
                </div>
                <div class="flex flex-wrap items-center justify-center gap-2.5 pt-1">
                    <button type="button" data-empty-action="upload" class="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold transition cursor-pointer">Upload Document</button>
                    <button type="button" data-empty-action="import" class="px-4 py-2 rounded-lg bg-white/[0.06] hover:bg-white/[0.1] border border-white/[0.1] text-gray-200 text-xs font-semibold transition cursor-pointer">Import Quiz</button>
                </div>
            </div>
        `;
        container.querySelector('[data-empty-action="upload"]')?.addEventListener('click', () => {
            showView('start');
            setTimeout(() => document.getElementById('file-upload-input')?.click(), 180);
        });
        container.querySelector('[data-empty-action="import"]')?.addEventListener('click', () => {
            showView('start');
            setTimeout(() => document.getElementById('import-quiz-btn')?.click(), 180);
        });
        setHistoryFullLoading(false, null, { animateReveal: true });
        setupScrollReactiveHeader('history-fullscreen');
        return;
    }

    const getPartitionedData = () => {
        sorted = getSortedHistory();
        if (!online && signedIn) {
            const downloaded = sorted.filter(([k]) => isQuizAvailableOffline(k, cachedDownloads).available);
            const nonDownloaded = sorted.filter(([k]) => !isQuizAvailableOffline(k, cachedDownloads).available);
            const effectiveTotal = Math.max(sorted.length, Number(state.cloudHistoryTotalCount) || 0);
            const placeholderCount = Math.max(0, effectiveTotal - sorted.length);
            const lowerItems = [
                ...nonDownloaded.map(([k, data]) => ({ type: 'quiz', key: k, data })),
                ...Array.from({ length: placeholderCount }, (_, idx) => ({ type: 'placeholder', key: `offline_slot_${idx}` }))
            ];
            return { downloaded, nonDownloaded, lowerItems };
        }
        return {
            downloaded: [],
            nonDownloaded: sorted,
            lowerItems: sorted.map(([k, data]) => ({ type: 'quiz', key: k, data }))
        };
    };

    const renderEntryRow = (entry, opts) => {
        if (entry.type === 'placeholder') {
            return buildOfflinePlaceholderCard(entry.key);
        }
        return buildHistoryQuizRow(entry.key, entry.data, opts);
    };

    const initialPart = getPartitionedData();
    const scrollBeforeSwap = canKeepExistingVisible ? captureHistoryScrollAnchor(container) : null;
    const nextFragment = document.createDocumentFragment();

    // Offline Mode Only: move ALL downloaded cards into the top Downloaded section with zero duplicates below
    if (!online && signedIn && initialPart.downloaded.length > 0) {
        const dlSection = document.createElement('div');
        dlSection.id = 'history-offline-downloaded-section';
        dlSection.className = 'mb-4 pb-4 border-b border-white/[0.08] space-y-2.5';
        dlSection.innerHTML = `
            <div class="flex items-center justify-between gap-2 px-1">
                <div class="flex items-center gap-2 text-xs sm:text-sm font-medium text-gray-200">
                    <svg class="w-4 h-4 text-gray-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
                        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                        <polyline points="7 10 12 15 17 10"></polyline>
                        <line x1="12" y1="15" x2="12" y2="3"></line>
                    </svg>
                    <span>Downloaded</span>
                    <span id="history-offline-downloaded-count" class="px-2 py-0.5 rounded-md text-[11px] font-medium bg-white/[0.05] text-gray-300 border border-white/[0.09] tabular-nums">${initialPart.downloaded.length}</span>
                </div>
                <span class="text-[11px] text-gray-400">Available offline</span>
            </div>
        `;
        const dlListWrap = document.createElement('div');
        dlListWrap.id = 'history-offline-downloaded-list';
        dlListWrap.className = 'space-y-2.5';
        initialPart.downloaded.forEach(([key, data]) => {
            const row = buildHistoryQuizRow(key, data, { signedIn, online, cachedDownloads });
            row.dataset.downloadedKey = key;
            dlListWrap.appendChild(row);
        });
        dlSection.appendChild(dlListWrap);
        nextFragment.appendChild(dlSection);

        if (initialPart.lowerItems.length > 0) {
            const allHeader = document.createElement('div');
            allHeader.id = 'history-offline-all-header';
            allHeader.className = 'text-xs font-medium text-gray-400 px-1 pt-0.5';
            allHeader.textContent = 'Unavailable Offline';
            nextFragment.appendChild(allHeader);
        }
    }

    const initialLowerBatch = initialPart.lowerItems.slice(0, historyVisibleCount);
    initialLowerBatch.forEach((entry) => {
        nextFragment.appendChild(renderEntryRow(entry, { signedIn, online, cachedDownloads }));
    });
    const flipPrev = animateFlip ? captureFlipPositions(container, '[data-flip-key]') : null;
    // Atomic DOM swap avoids any blank frame between clearing and rendering
    container.replaceChildren(nextFragment);
    saveHistorySkeletonHintCount(Math.min(HISTORY_PAGE_SIZE, initialPart.downloaded.length + initialLowerBatch.length));
    setHistoryFullLoading(false, null, { animateReveal: !animateFlip });
    if (scrollBeforeSwap && typeof restoreScrollY !== 'number') {
        restoreHistoryScrollAnchor(scrollBeforeSwap);
    }
    if (flipPrev && flipPrev.size > 0) {
        playFlipAnimations(container, '[data-flip-key]', flipPrev);
    }
    if (restoredKey) {
        const escaped = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
            ? CSS.escape(String(restoredKey))
            : String(restoredKey).replace(/"/g, '\\"');
        const restoredEl = container.querySelector(`[data-flip-key="${escaped}"]`);
        if (restoredEl) {
            animateCardEnter(restoredEl);
            pulseRestoredItem(restoredEl);
        }
    }

    const renderOrUpdateLoadMoreFooter = () => {
        disconnectHistoryLoadMoreObserver();
        let wrap = document.getElementById('history-load-more-wrap');

        const part = getPartitionedData();
        const curOnline = isAppOnline();
        const hasMoreLower = part.lowerItems.length > historyVisibleCount;
        const hasMoreCloud = Boolean(state.cloudHistoryPaging?.hasMore);
        if (!hasMoreLower && (!curOnline || !hasMoreCloud)) {
            if (wrap) wrap.remove();
            return;
        }

        const remaining = Math.max(0, part.lowerItems.length - historyVisibleCount);
        const metaText = hasMoreCloud && curOnline
            ? `Showing ${Math.min(historyVisibleCount, part.lowerItems.length)} quizzes (more available in cloud)`
            : `Showing ${Math.min(historyVisibleCount, part.lowerItems.length)} of ${part.lowerItems.length} ${!curOnline && signedIn ? 'other ' : ''}quizzes`;
        const btnText = (!curOnline || (hasMoreCloud && remaining < HISTORY_PAGE_SIZE))
            ? 'Load More'
            : `Load More (${Math.min(HISTORY_PAGE_SIZE, remaining)} more)`;

        // Reuse existing footer element in place to prevent layout flash/jump on every scroll page
        if (!wrap || !container.contains(wrap)) {
            wrap = document.createElement('div');
            wrap.id = 'history-load-more-wrap';
            wrap.className = 'pt-3 space-y-3';
            wrap.innerHTML = `
                <div id="history-load-more-skeleton" class="hidden space-y-3" aria-hidden="true">
                    ${buildHistorySkeletonCardHtml(0)}
                    ${buildHistorySkeletonCardHtml(1)}
                    ${buildHistorySkeletonCardHtml(2)}
                </div>
                <div id="history-load-more-controls" class="flex flex-col items-center gap-2 pt-1">
                    <p id="history-load-more-meta" class="text-xs text-gray-400"></p>
                    <button id="history-load-more-btn" type="button" class="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-gray-700/75 hover:bg-gray-600/80 text-blue-200 hover:text-white border border-blue-500/35 text-xs sm:text-sm font-bold transition cursor-pointer"></button>
                </div>
                <div id="history-load-more-sentinel" class="h-1 w-full" aria-hidden="true"></div>
            `;
            container.appendChild(wrap);
        }

        const loadMoreBtn = wrap.querySelector('#history-load-more-btn');
        const metaEl = wrap.querySelector('#history-load-more-meta');
        const controlsRow = wrap.querySelector('#history-load-more-controls');
        const inlineSkeleton = wrap.querySelector('#history-load-more-skeleton');
        const sentinelEl = wrap.querySelector('#history-load-more-sentinel');

        if (metaEl) metaEl.textContent = metaText;
        if (loadMoreBtn) {
            loadMoreBtn.textContent = btnText;
            loadMoreBtn.disabled = false;
        }
        if (controlsRow) controlsRow.classList.remove('hidden');
        if (inlineSkeleton) inlineSkeleton.classList.add('hidden');

        const triggerLoadMoreHistory = async ({ fromAutoScroll = false } = {}) => {
            if (isLoadingMoreHistory || isStaleRender()) return;

            const currentlyOnline = isAppOnline();
            const partNow = getPartitionedData();
            const hasMoreSessionLocal = partNow.nonDownloaded.length > historyVisibleCount;
            const hasMoreOfflinePlaceholders = !currentlyOnline && signedIn && partNow.lowerItems.length > historyVisibleCount;

            if (fromAutoScroll) {
                if (!currentlyOnline) return;
                if (Date.now() < autoLoadCooldownUntil || (window.scrollY || 0) < autoLoadMinScrollY) {
                    return;
                }
            }

            if (!currentlyOnline && !hasMoreSessionLocal) {
                await customAlert(
                    'An internet connection is required to load more quizzes from your history. Please reconnect and try again.',
                    'No Internet Connection',
                    'OK'
                );
                return;
            }

            isLoadingMoreHistory = true;
            const scrollAnchor = captureHistoryScrollAnchor(container);
            if (loadMoreBtn) {
                loadMoreBtn.blur();
                loadMoreBtn.disabled = true;
            }
            if (controlsRow) controlsRow.classList.add('hidden');
            if (inlineSkeleton) inlineSkeleton.classList.remove('hidden');
            restoreHistoryScrollAnchor(scrollAnchor);

            try {
                const targetCount = historyVisibleCount + HISTORY_PAGE_SIZE;
                if (partNow.lowerItems.length < targetCount && state.cloudHistoryPaging?.hasMore && isAppOnline()) {
                    await loadMoreCloudQuizHistory(HISTORY_PAGE_SIZE).catch(() => {});
                } else {
                    await new Promise((resolve) => setTimeout(resolve, fromAutoScroll ? 60 : 120));
                }

                const updatedPart = getPartitionedData();
                const prevCount = historyVisibleCount;
                const maxRevealedCount = (!isAppOnline() && signedIn)
                    ? updatedPart.nonDownloaded.length
                    : updatedPart.lowerItems.length;
                historyVisibleCount = Math.min(Math.max(prevCount, maxRevealedCount), targetCount);
                const nextBatch = updatedPart.lowerItems.slice(prevCount, historyVisibleCount);
                if (nextBatch.length > 0) {
                    const frag = document.createDocumentFragment();
                    const curSignedIn = isCloudSignedIn();
                    const curDownloads = curSignedIn ? getOfflineDownloads() : null;
                    nextBatch.forEach((entry, batchIdx) => {
                        const rowEl = renderEntryRow(entry, {
                            signedIn: curSignedIn,
                            online: isAppOnline(),
                            cachedDownloads: curDownloads
                        });
                        rowEl.classList.add('history-lazy-card-reveal');
                        rowEl.style.setProperty('--reveal-index', String(Math.min(batchIdx, 9)));
                        frag.appendChild(rowEl);
                    });
                    container.insertBefore(frag, wrap);
                } else if (!isAppOnline() && hasMoreOfflinePlaceholders) {
                    const extraBatch = updatedPart.lowerItems.slice(prevCount, Math.min(updatedPart.lowerItems.length, targetCount));
                    historyVisibleCount = prevCount + extraBatch.length;
                    const frag = document.createDocumentFragment();
                    extraBatch.forEach((entry) => {
                        const rowEl = renderEntryRow(entry, {
                            signedIn,
                            online: false,
                            cachedDownloads
                        });
                        rowEl.classList.add('history-card-enter');
                        frag.appendChild(rowEl);
                    });
                    container.insertBefore(frag, wrap);
                }

                if (isAppOnline() && state.cloudHistoryPaging?.hasMore && getSortedHistory().length <= historyVisibleCount) {
                    await ensureNextPageStatus();
                }

                initMetadataAutoScroll(container);
            } finally {
                isLoadingMoreHistory = false;
                if (getActiveViewId() === 'history-fullscreen') {
                    restoreHistoryScrollAnchor(scrollAnchor);
                    autoLoadCooldownUntil = Date.now() + 450;
                    autoLoadMinScrollY = (window.scrollY || 0) + 40;
                    renderOrUpdateLoadMoreFooter();
                    restoreHistoryScrollAnchor(scrollAnchor);
                    autoLoadMinScrollY = Math.max(autoLoadMinScrollY, (window.scrollY || 0) + 40);
                    requestAnimationFrame(() => {
                        restoreHistoryScrollAnchor(scrollAnchor);
                        autoLoadMinScrollY = Math.max(autoLoadMinScrollY, (window.scrollY || 0) + 40);
                    });
                }
            }
        };

        if (loadMoreBtn) {
            loadMoreBtn.onclick = () => triggerLoadMoreHistory({ fromAutoScroll: false });
        }

        if (curOnline && sentinelEl && typeof IntersectionObserver !== 'undefined') {
            requestAnimationFrame(() => {
                if (!sentinelEl.isConnected || getActiveViewId() !== 'history-fullscreen') return;
                disconnectHistoryLoadMoreObserver();
                historyLoadMoreObserver = new IntersectionObserver((entries) => {
                    if (document.documentElement.classList.contains('scroll-locked')) return;
                    if (entries.some((entry) => entry.isIntersecting)) {
                        triggerLoadMoreHistory({ fromAutoScroll: true });
                    }
                }, {
                    root: null,
                    rootMargin: '0px 0px 40px 0px',
                    threshold: 0.01
                });
                historyLoadMoreObserver.observe(sentinelEl);

                historyAutoLoadScrollHandler = () => {
                    if (document.documentElement.classList.contains('scroll-locked')) return;
                    if (!sentinelEl.isConnected || getActiveViewId() !== 'history-fullscreen') {
                        disconnectHistoryLoadMoreObserver();
                        return;
                    }
                    if (Date.now() < autoLoadCooldownUntil || (window.scrollY || 0) < autoLoadMinScrollY) {
                        return;
                    }
                    const rect = sentinelEl.getBoundingClientRect();
                    if (rect.top <= window.innerHeight + 40) {
                        triggerLoadMoreHistory({ fromAutoScroll: true });
                    }
                };
                window.addEventListener('scroll', historyAutoLoadScrollHandler, { passive: true });
            });
        }
    };

    renderOrUpdateLoadMoreFooter();
    initMetadataAutoScroll(container);

    // Attach click handler for delegated actions inside full-list
    container.onclick = handleHistoryClick;

    setupScrollReactiveHeader('history-fullscreen');

    if (typeof restoreScrollY === 'number' && Number.isFinite(restoreScrollY) && restoreScrollY >= 0) {
        window.scrollTo({ top: restoreScrollY, behavior: 'instant' });
        requestAnimationFrame(() => window.scrollTo({ top: restoreScrollY, behavior: 'instant' }));
    }
}
