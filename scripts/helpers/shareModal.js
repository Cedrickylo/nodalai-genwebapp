import { elements, state } from '../state.js';
import { firebaseAdapter } from '../adapters/firebaseAdapter.js';
import { exportDecryptedQuizJSON } from '../quiz/quizCrypto.js';
import { isQuizAvailableOffline } from '../quiz/quizOffline.js';
import { isAppOnline } from '../networkStatus.js';
import { onViewChanged, deferTutorialPromptIfOpen } from '../tutorial.js';
import { attachBottomSheetGestures } from '../bottomSheet.js';
import { clearActiveDeepLink, hasPendingOrActiveDeepLink } from './deepLinks.js';
import {
    escapeHtml,
    formatQuizMetadata
} from './formatters.js';
import {
    openModalWithAnimation,
    closeModalWithAnimation,
    isModalBackdropClick,
    customAlert,
    focusWithoutScroll,
    showToast
} from './modals.js';
import {
    getQuizTakes,
    getQuizDB,
    saveQuizToDB
} from './cloudSync.js';
import {
    SUB_STATE_HASHES,
    pushSubState,
    replaceSubState,
    clearSubState,
    getActiveViewId,
    viewToHash,
    hashToView,
    showView
} from './router.js';
import { isCustomizingQuizGeneration } from './quizCustomize.js';

export function updateShareLinkDisplay(quiz, forceFormat = null) {
    if (!quiz || !quiz.share) return;

    const shortUrl = quiz.share.shortUrl;
    const fullUrl = quiz.share.fullShareUrl || quiz.share.shareUrl;
    const isFirebaseShare = quiz.share.provider === 'firebase' || (!shortUrl && typeof fullUrl === 'string' && fullUrl.includes('?s='));
    const input = elements.shareLinkInput || document.getElementById('share-link-input');
    const badge = elements.shareLinkTypeBadge || document.getElementById('share-link-type-badge');
    const textEl = elements.shareLinkTypeText || document.getElementById('share-link-type-text');
    const toggleBtn = elements.toggleShareLinkFormatBtn || document.getElementById('toggle-share-link-format-btn');

    if (isFirebaseShare) {
        if (input) input.value = fullUrl || 'Link unavailable. Please generate again.';
        if (badge) badge.classList.add('hidden');
        if (textEl) textEl.textContent = '';
        if (toggleBtn) toggleBtn.classList.add('hidden');
        return;
    }

    // Determine target format
    let showShort = true;
    if (forceFormat === 'full') {
        showShort = false;
    } else if (forceFormat === 'short') {
        showShort = true;
    } else {
        // Default: prefer shortUrl if available, otherwise fullUrl
        showShort = !!shortUrl;
    }

    if (showShort && shortUrl) {
        if (input) input.value = shortUrl;
        if (badge) {
            badge.className = 'text-[11px] text-emerald-400 flex items-center gap-1 font-medium';
            badge.classList.remove('hidden');
        }
        if (textEl) textEl.textContent = 'Short Link';
        if (toggleBtn) {
            toggleBtn.textContent = 'Show Full Link';
            toggleBtn.classList.remove('hidden');
        }
    } else {
        if (input) input.value = fullUrl || 'Link unavailable. Please generate again.';
        if (badge) {
            badge.className = 'text-[11px] text-blue-400 flex items-center gap-1 font-medium';
            badge.classList.remove('hidden');
        }
        if (textEl) textEl.textContent = 'Full Link';
        if (toggleBtn) {
            if (shortUrl) {
                toggleBtn.textContent = 'Show Short Link';
                toggleBtn.classList.remove('hidden');
            } else {
                toggleBtn.classList.add('hidden');
            }
        }
    }
}

export function toggleShareLinkFormat() {
    const key = state.currentShareQuizKey;
    const quiz = state.quizHistory && state.quizHistory[key];
    if (!quiz || !quiz.share) return;

    const currentVal = (elements.shareLinkInput || document.getElementById('share-link-input'))?.value;
    const shortUrl = quiz.share.shortUrl;

    if (shortUrl && currentVal === shortUrl) {
        updateShareLinkDisplay(quiz, 'full');
    } else {
        updateShareLinkDisplay(quiz, 'short');
    }
}

export function isQuizShareActive(quiz) {
    return Boolean(
        quiz &&
        quiz.share &&
        quiz.share.isShared &&
        quiz.share.expiryTimestamp &&
        quiz.share.expiryTimestamp > Date.now()
    );
}

export async function openShareModal(quizKey, replaceHash = false) {
    if (elements.shareModal && !elements.shareModal._sheetGesturesAttached) {
        elements.shareModal._sheetGesturesAttached = true;
        attachBottomSheetGestures({
            modalContainer: elements.shareModal,
            contentEl: elements.shareModal.lastElementChild,
            backdropEl: document.getElementById('share-modal-backdrop'),
            onClose: () => closeShareModal(false)
        });
        elements.shareModal.addEventListener('click', (e) => {
            if (isModalBackdropClick(e, elements.shareModal)) {
                closeShareModal(false);
            }
        });
    }
    const backToOptionsBtn = document.getElementById('share-modal-back-to-options-btn');
    if (backToOptionsBtn && !backToOptionsBtn._boundBackToOptions) {
        backToOptionsBtn._boundBackToOptions = true;
        backToOptionsBtn.addEventListener('click', () => {
            const returnKey = state.returnToOptionsKey;
            state.returnToOptionsKey = null;
            if (returnKey) {
                openHistoryActionsModal(returnKey, false);
                replaceSubState('#history-actions', {
                    quizKey: returnKey,
                    view: state.historyMenuOriginView || getActiveViewId(),
                    originHash: state.historyMenuOriginHash,
                    preScrollY: state.historyMenuPreScrollY
                });
            }
            closeShareModal(false, { skipHistoryRestore: true });
        });
    }

    state.currentShareQuizKey = quizKey;
    const quiz = state.quizHistory[quizKey];
    
    // Show the modal backdrop
    openModalWithAnimation(elements.shareModal);
    
    // If opened from history actions modal, another share step, or explicit replaceHash, replace the current modal entry so no stale modal hash remains in history
    const shouldReplace = replaceHash || window.location.hash === '#history-actions' || window.location.hash.startsWith('#share');

    // Check if this quiz already has an active, unexpired share link
    if (isQuizShareActive(quiz)) {
        // Populate the existing share details with short/full format handling
        updateShareLinkDisplay(quiz);
        
        // Calculate days remaining
        if (quiz.share.expiryTimestamp) {
            const daysLeft = Math.ceil((quiz.share.expiryTimestamp - Date.now()) / (1000 * 60 * 60 * 24));
            elements.shareExpiryDisplay.textContent = daysLeft > 0 ? `Active for ${daysLeft} more days` : 'Expired';
            elements.shareExpiryDisplay.className = daysLeft > 0 ? 'text-xs text-gray-400 mt-1' : 'text-xs text-red-400 mt-1 font-medium';
        }
        
        if (shouldReplace) {
            replaceSubState('#share-live', { 
                quizKey, 
                originHash: state.shareOriginHash, 
                originView: state.shareOriginView, 
                preScrollY: state.shareOriginScrollY 
            });
            navigateToShareStep('manage', false);
        } else {
            navigateToShareStep('manage');
        }
    } else {
        if (shouldReplace) {
            replaceSubState('#share', { 
                quizKey, 
                originHash: state.shareOriginHash, 
                originView: state.shareOriginView, 
                preScrollY: state.shareOriginScrollY 
            });
            navigateToShareStep('menu', false);
        } else {
            // Not shared yet, show the main menu
            navigateToShareStep('menu');
        }
    }
}

export function closeShareModal(fromPopState = false, { skipHistoryRestore = false } = {}) {
    state.returnToOptionsKey = null;
    clearSubState('#share');
    clearSubState('#share-config');
    clearSubState('#share-live');
    clearSubState('#share-manage');

    const safeOriginView = state.shareOriginView || 'start';
    const rawOriginHash = state.shareOriginHash;
    const originHash = (rawOriginHash && !SUB_STATE_HASHES.includes(rawOriginHash))
        ? rawOriginHash
        : (viewToHash(safeOriginView) || '#home');
    const originView = state.shareOriginView || hashToView(originHash) || 'start';
    const originScrollY = state.shareOriginScrollY;

    closeModalWithAnimation(elements.shareModal, () => {
        const shareOverlay = document.getElementById('share-modal-overlay');
        if (shareOverlay) {
            shareOverlay.classList.add('hidden');
        }
        if (skipHistoryRestore) return;
        
        if (!fromPopState && window.location.hash.startsWith('#share')) {
            window.history.replaceState({ view: originView }, '', originHash);
            showView(originView, false);
            if (originScrollY !== null && originScrollY !== undefined) {
                window.scrollTo({ top: originScrollY, behavior: 'instant' });
                requestAnimationFrame(() => {
                    window.scrollTo({ top: originScrollY, behavior: 'instant' });
                });
            }
        } else if (fromPopState) {
            if (!window.location.hash.startsWith('#share')) {
                if (originView && getActiveViewId() !== originView) {
                    showView(originView, false);
                }
                if (originScrollY !== null && originScrollY !== undefined) {
                    window.scrollTo({ top: originScrollY, behavior: 'instant' });
                    requestAnimationFrame(() => {
                        window.scrollTo({ top: originScrollY, behavior: 'instant' });
                    });
                }
            }
        }
        if (originView === 'history-fullscreen' && getActiveViewId() === 'history-fullscreen') {
            const fullContainer = elements.historyFullList || document.getElementById('history-full-list');
            const hasSavedQuizzes = Object.keys(state.quizHistory || {}).length > 0;
            if (fullContainer && fullContainer.children.length === 0 && hasSavedQuizzes) {
                import('../quiz/quizHistory.js')
                    .then(({ showAllHistoryFullScreen }) => {
                        if (getActiveViewId() === 'history-fullscreen') {
                            return showAllHistoryFullScreen(false, { resetPagination: false, restoreScrollY: originScrollY });
                        }
                    })
                    .catch(() => {});
            }
        }
    });
}

export function navigateToShareStep(step, pushHash = true) {
    state.activeShareStep = step;
    
    // Hide all step containers
    elements.shareStepMenu.classList.add('hidden');
    elements.shareStepConfig.classList.add('hidden');
    elements.shareStepManage.classList.add('hidden');
    
    // Show the requested step and manage the Back button visibility
    const backToOptionsBtn = document.getElementById('share-modal-back-to-options-btn');
    let targetHash = '#share';
    if (step === 'menu') {
        elements.shareStepMenu.classList.remove('hidden');
        elements.shareBackBtn.classList.add('hidden'); // No back button on main menu
        if (backToOptionsBtn) backToOptionsBtn.classList.toggle('hidden', !state.returnToOptionsKey);
        targetHash = '#share';
    } else if (step === 'config') {
        elements.shareStepConfig.classList.remove('hidden');
        elements.shareBackBtn.classList.remove('hidden');
        if (backToOptionsBtn) backToOptionsBtn.classList.add('hidden');
        targetHash = '#share-config';
    } else if (step === 'manage') {
        elements.shareStepManage.classList.remove('hidden');
        elements.shareBackBtn.classList.remove('hidden');
        if (backToOptionsBtn) backToOptionsBtn.classList.add('hidden');
        targetHash = '#share-live';
    }

    if (pushHash && window.location.hash !== targetHash) {
        const subStateMeta = {
            quizKey: state.currentShareQuizKey,
            originHash: state.shareOriginHash,
            originView: state.shareOriginView,
            preScrollY: state.shareOriginScrollY
        };
        if (window.location.hash.startsWith('#share') || window.location.hash === '#history-actions') {
            replaceSubState(targetHash, subStateMeta);
        } else {
            pushSubState(targetHash, subStateMeta);
        }
    }
}

// ==========================================
// ISOLATED EXPORT LOGIC
// ==========================================

export function exportQuizAsJSON(quizKey) {
    const quiz = state.quizHistory[quizKey];
    if (!quiz) return;
    
    try {
        const takes = getQuizTakes(quizKey) || [];
        exportDecryptedQuizJSON(quiz, quizKey, takes);
        showToast('Quiz exported to your device!', 3000, 'success');
    } catch (err) {
        console.error('Export Error:', err);
        showToast('Failed to export quiz.', 3000, 'error');
    }
}

// ==========================================
// STARTUP WELCOME / FIRST-TIME TUTORIAL CONTROLLER
// ==========================================

function isDesktopHistoryPopoverViewport() {
    return typeof window !== 'undefined' && window.innerWidth >= 768;
}

let desktopPopoverCleanup = null;
let desktopPopoverCloseTimer = null;

function detachDesktopHistoryPopoverListeners() {
    if (typeof desktopPopoverCleanup === 'function') {
        desktopPopoverCleanup();
        desktopPopoverCleanup = null;
    }
}

function resolveHistoryMenuTriggerEl(quizKey, explicitTrigger = null) {
    if (explicitTrigger instanceof HTMLElement && explicitTrigger.isConnected && explicitTrigger.offsetParent !== null) {
        return explicitTrigger;
    }
    if (state.activeHistoryMenuTriggerEl instanceof HTMLElement && state.activeHistoryMenuTriggerEl.isConnected && state.activeHistoryMenuTriggerEl.offsetParent !== null) {
        return state.activeHistoryMenuTriggerEl;
    }
    if (typeof document === 'undefined' || !quizKey) return null;
    const escapedKey = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
        ? CSS.escape(String(quizKey))
        : String(quizKey).replace(/"/g, '\\"');
    const candidates = document.querySelectorAll(`button[data-action="history-submenu"][data-key="${escapedKey}"]`);
    for (const btn of candidates) {
        if (btn instanceof HTMLElement && btn.offsetParent !== null) {
            return btn;
        }
    }
    return null;
}

function positionDesktopHistoryPopover(panelEl, triggerEl) {
    if (!panelEl || !triggerEl || !triggerEl.isConnected) return false;
    const rect = triggerEl.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;

    const vw = window.innerWidth || document.documentElement.clientWidth || 1024;
    const vh = window.innerHeight || document.documentElement.clientHeight || 768;
    const margin = 12;
    const gap = 8;

    const panelRect = panelEl.getBoundingClientRect();
    const panelW = panelRect.width || 252;
    const panelH = panelRect.height || 240;

    // Right-align to trigger button (like #history-search-filter-menu), clamped inside viewport
    let left = rect.right - panelW;
    left = Math.max(margin, Math.min(vw - panelW - margin, left));

    // Prefer opening below trigger; flip above if overflowing bottom edge
    let top = rect.bottom + gap;
    let placement = 'bottom';
    if (top + panelH > vh - margin && rect.top - gap - panelH >= margin) {
        top = rect.top - gap - panelH;
        placement = 'top';
    } else if (top + panelH > vh - margin) {
        top = Math.max(margin, vh - panelH - margin);
    }

    const triggerCenterX = rect.left + rect.width / 2;
    const originX = Math.max(12, Math.min(panelW - 12, triggerCenterX - left));
    panelEl.dataset.placement = placement;
    panelEl.style.left = `${Math.round(left)}px`;
    panelEl.style.top = `${Math.round(top)}px`;
    panelEl.style.transformOrigin = `${Math.round(originX)}px ${placement === 'top' ? '100%' : '0%'}`;
    return true;
}

function clearDesktopPopoverInlineStyles(modalEl) {
    if (!modalEl) return;
    const panelEl = document.getElementById('history-actions-panel') || modalEl.lastElementChild;
    modalEl.classList.remove('is-desktop-popover', 'is-popover-open');
    modalEl.setAttribute('aria-modal', 'true');
    if (panelEl) {
        panelEl.style.left = '';
        panelEl.style.top = '';
        panelEl.style.transformOrigin = '';
        delete panelEl.dataset.placement;
    }
}

export function resetHistoryActionsDesktopPopoverState() {
    if (desktopPopoverCloseTimer) {
        clearTimeout(desktopPopoverCloseTimer);
        desktopPopoverCloseTimer = null;
    }
    detachDesktopHistoryPopoverListeners();
    if (state.activeHistoryMenuTriggerEl instanceof HTMLElement) {
        state.activeHistoryMenuTriggerEl.setAttribute('aria-expanded', 'false');
    }
    clearDesktopPopoverInlineStyles(elements.historyActionsModal);
}

export async function openHistoryActionsModal(quizKey, pushHash = true, triggerEl = null) {
    if (!elements.historyActionsModal) return;

    const { isQuizAvailableOffline, isCloudSignedIn, updateHistorySubmenuOfflineButton } = await import('../quiz/quizOffline.js');

    if (!isAppOnline() && isCloudSignedIn() && !isQuizAvailableOffline(quizKey).available) {

        await customAlert(
            'This quiz is not available offline. Please connect to the internet to open it, or download it for offline use once you are back online.',
            'Unavailable Offline',
            'OK'
        );
        return;
    }

    const modalEl = elements.historyActionsModal;
    const panelEl = document.getElementById('history-actions-panel') || modalEl.lastElementChild;
    const isDesktop = isDesktopHistoryPopoverViewport();
    const resolvedTrigger = resolveHistoryMenuTriggerEl(quizKey, triggerEl);

    // On desktop, clicking the same trigger button while already open toggles the popover closed
    if (
        isDesktop &&
        pushHash &&
        !modalEl.classList.contains('hidden') &&
        modalEl.classList.contains('is-desktop-popover') &&
        modalEl.classList.contains('is-popover-open') &&
        state.activeHistoryMenuKey === quizKey &&
        (!resolvedTrigger || resolvedTrigger === state.activeHistoryMenuTriggerEl)
    ) {
        closeHistoryActionsModal(false, false, { returnFocus: true });
        return;
    }

    if (desktopPopoverCloseTimer) {
        clearTimeout(desktopPopoverCloseTimer);
        desktopPopoverCloseTimer = null;
    }
    detachDesktopHistoryPopoverListeners();
    if (state.activeHistoryMenuTriggerEl instanceof HTMLElement && state.activeHistoryMenuTriggerEl !== resolvedTrigger) {
        state.activeHistoryMenuTriggerEl.setAttribute('aria-expanded', 'false');
    }

    state.activeHistoryMenuKey = quizKey;
    state.lastHistoryMenuKey = quizKey;
    state.activeHistoryMenuTriggerEl = resolvedTrigger || null;
    
    const currentHash = window.location.hash || '';
    const isCurrentSubState = SUB_STATE_HASHES.includes(currentHash);
    const originView = (!pushHash && state.historyMenuOriginView) ? state.historyMenuOriginView : getActiveViewId();
    const originHash = (!pushHash && state.historyMenuOriginHash && !SUB_STATE_HASHES.includes(state.historyMenuOriginHash))
        ? state.historyMenuOriginHash
        : (!isCurrentSubState && currentHash ? currentHash : (viewToHash(originView) || '#home'));
    state.historyMenuOriginView = originView;
    state.historyMenuOriginHash = originHash;
    if (pushHash || state.historyMenuPreScrollY === null || state.historyMenuPreScrollY === undefined) {
        state.historyMenuPreScrollY = window.scrollY || document.documentElement.scrollTop || 0;
    }

    const db = getQuizDB();
    const item = db[quizKey];
    const title = (item && item.fileName) ? item.fileName : (quizKey ? quizKey.replace(/_/g, ' ') : 'Quiz Options');
    if (elements.historySubmenuQuizTitle) {
        elements.historySubmenuQuizTitle.textContent = title;
    }
    updateHistorySubmenuOfflineButton(quizKey);

    if (isDesktop && resolvedTrigger && panelEl) {
        if (modalEl._closeTimer) {
            clearTimeout(modalEl._closeTimer);
            modalEl._closeTimer = null;
        }
        modalEl.classList.remove('hidden', 'modal-closing', 'is-popover-open');
        modalEl.classList.add('is-desktop-popover', 'sheet-entrance-done');
        modalEl.setAttribute('aria-modal', 'false');
        resolvedTrigger.setAttribute('aria-expanded', 'true');

        positionDesktopHistoryPopover(panelEl, resolvedTrigger);
        requestAnimationFrame(() => {
            if (!modalEl.classList.contains('is-desktop-popover') || modalEl.classList.contains('hidden')) return;
            positionDesktopHistoryPopover(panelEl, resolvedTrigger);
            modalEl.classList.add('is-popover-open');
        });

        const onOutsideClick = (ev) => {
            const target = ev.target;
            if (target instanceof Element) {
                if (panelEl.contains(target) || (resolvedTrigger && resolvedTrigger.contains(target))) {
                    return;
                }
            }
            closeHistoryActionsModal(false, false);
        };
        const onKeyDown = (ev) => {
            if (ev.key === 'Escape') {
                ev.preventDefault();
                ev.stopPropagation();
                closeHistoryActionsModal(false, false, { returnFocus: true });
            }
        };
        const onViewportChange = () => {
            if (!isDesktopHistoryPopoverViewport()) {
                closeHistoryActionsModal(false, false, { immediate: true });
                return;
            }
            if (!resolvedTrigger.isConnected) {
                closeHistoryActionsModal(false, false, { immediate: true });
                return;
            }
            const r = resolvedTrigger.getBoundingClientRect();
            const vh = window.innerHeight || document.documentElement.clientHeight || 768;
            if (r.bottom < 0 || r.top > vh) {
                closeHistoryActionsModal(false, false, { immediate: true });
                return;
            }
            positionDesktopHistoryPopover(panelEl, resolvedTrigger);
        };

        // Defer click binding by a tick so the opening click itself doesn't immediately dismiss
        const bindTimer = setTimeout(() => {
            document.addEventListener('click', onOutsideClick, true);
        }, 0);
        document.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('resize', onViewportChange, { passive: true });
        window.addEventListener('scroll', onViewportChange, { passive: true, capture: true });

        desktopPopoverCleanup = () => {
            clearTimeout(bindTimer);
            document.removeEventListener('click', onOutsideClick, true);
            document.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('resize', onViewportChange);
            window.removeEventListener('scroll', onViewportChange, { capture: true });
        };
        return;
    }

    clearDesktopPopoverInlineStyles(modalEl);
    openModalWithAnimation(modalEl);
    if (pushHash) {
        pushSubState('#history-actions', { 
            quizKey, 
            view: originView, 
            originHash, 
            preScrollY: state.historyMenuPreScrollY 
        });
    } else {
        state.activeSubState = '#history-actions';
        state.authorizedSubStates = state.authorizedSubStates || new Set();
        state.authorizedSubStates.add('#history-actions');
    }
}

export function closeHistoryActionsModal(isFromPopState = false, popHistory = true, { returnFocus = false, immediate = false } = {}) {
    const modalEl = elements.historyActionsModal;
    if (!modalEl || modalEl.classList.contains('hidden')) {
        resetHistoryActionsDesktopPopoverState();
        return;
    }

    if (modalEl.classList.contains('is-desktop-popover')) {
        clearSubState('#history-actions');
        detachDesktopHistoryPopoverListeners();
        const triggerBtn = state.activeHistoryMenuTriggerEl;
        if (triggerBtn instanceof HTMLElement) {
            triggerBtn.setAttribute('aria-expanded', 'false');
        }
        const finalizeDesktopClose = () => {
            desktopPopoverCloseTimer = null;
            modalEl.classList.add('hidden');
            clearDesktopPopoverInlineStyles(modalEl);
            if (returnFocus && triggerBtn instanceof HTMLElement && triggerBtn.isConnected) {
                focusWithoutScroll(triggerBtn);
            }
        };
        if (immediate || state.isReduceMotion) {
            if (desktopPopoverCloseTimer) clearTimeout(desktopPopoverCloseTimer);
            finalizeDesktopClose();
        } else {
            modalEl.classList.remove('is-popover-open');
            if (desktopPopoverCloseTimer) clearTimeout(desktopPopoverCloseTimer);
            desktopPopoverCloseTimer = setTimeout(finalizeDesktopClose, 150);
        }
        return;
    }

    clearSubState('#history-actions');
    const originHash = state.historyMenuOriginHash || viewToHash(state.historyMenuOriginView) || '#home';
    const originView = state.historyMenuOriginView || hashToView(originHash) || 'start';
    const originScrollY = state.historyMenuPreScrollY;

    closeModalWithAnimation(modalEl, () => {
        if (!isFromPopState && window.location.hash === '#history-actions') {
            window.history.replaceState({ view: originView }, '', originHash);
            if (getActiveViewId() !== originView) {
                showView(originView, false, { restoreScrollY: originScrollY });
            }
        }
    });
}

// ==========================================
// SHARED QUIZ HELPERS & ACTION MODAL
// ==========================================

export function areQuizQuestionsMatching(questionsA, questionsB) {
    if (!Array.isArray(questionsA) || !Array.isArray(questionsB)) return false;
    if (questionsA.length !== questionsB.length || questionsA.length === 0) return false;
    for (let i = 0; i < questionsA.length; i++) {
        const a = questionsA[i];
        const b = questionsB[i];
        if (!a || !b) return false;
        if (a.question?.trim() !== b.question?.trim()) return false;
        if (a.type !== b.type) return false;
    }
    return true;
}

export function extractShareId(url) {
    if (!url || typeof url !== 'string') return '';
    const trimmed = url.trim();
    if (/^[a-zA-Z0-9_-]{6,32}$/.test(trimmed)) {
        return trimmed;
    }
    try {
        let targetUrl = trimmed;
        const origin = (typeof window !== 'undefined' && window.location?.origin) ? window.location.origin : 'http://localhost';
        const u = new URL(trimmed, origin);
        if (u.searchParams.has('s')) {
            return (u.searchParams.get('s') || '').trim();
        }
        if (u.searchParams.has('share')) {
            targetUrl = u.searchParams.get('share') || '';
        }
        const parsed = new URL(targetUrl, origin);
        const fbCode = parsed.searchParams.get('s');
        if (fbCode) return fbCode.trim();
        const uid = parsed.searchParams.get('uid');
        if (uid) return uid;
        const token = parsed.searchParams.get('token');
        if (token) return token;
        const last = parsed.pathname.split('/').filter(Boolean).pop();
        if (last && last !== 'token-read' && last !== 'read') {
            return last;
        }
        return '';
    } catch {
        const clean = trimmed.split('/').filter(Boolean).pop()?.split('?')[0];
        if (clean && clean !== 'token-read' && clean !== 'read') {
            return clean;
        }
        return '';
    }
}

export function normalizeShareUrl(url) {
    if (!url || typeof url !== 'string') return '';
    const trimmed = url.trim();
    try {
        const origin = (typeof window !== 'undefined' && window.location?.origin) ? window.location.origin : 'http://localhost';
        const u = new URL(trimmed, origin);
        if (u.searchParams.has('s')) {
            return `fb:${(u.searchParams.get('s') || '').trim()}`;
        }
        if (u.searchParams.has('share')) {
            return u.searchParams.get('share') || '';
        }
        return u.href;
    } catch {
        return trimmed;
    }
}

export function findExactQuizForSharedLink(shareId, shareUrl) {
    if (!state.quizHistory || typeof state.quizHistory !== 'object') return null;

    const invalidIds = ['token-read', 'read', 'undefined', 'null', ''];
    const targetId = shareId && !invalidIds.includes(shareId) ? shareId : extractShareId(shareUrl);
    const targetNormUrl = normalizeShareUrl(shareUrl);

    const entries = Object.entries(state.quizHistory);

    for (const [key, quiz] of entries) {
        if (!quiz) continue;

        // Auto-heal legacy generic 'token-read' / 'read' from prior bug
        if (quiz.sourceShareId && invalidIds.includes(quiz.sourceShareId)) {
            const repaired = extractShareId(quiz.sourceShareUrl);
            if (repaired) {
                quiz.sourceShareId = repaired;
            } else {
                delete quiz.sourceShareId;
            }
            saveQuizToDB(key, quiz);
        }

        // 1. Direct ID matches (guarded against invalid/generic strings like 'token-read')
        if (targetId) {
            if (quiz.sourceShareId && !invalidIds.includes(quiz.sourceShareId) && quiz.sourceShareId === targetId) {
                return { key, quiz };
            }
            if (quiz.share) {
                if (quiz.share.shareId && !invalidIds.includes(quiz.share.shareId) && quiz.share.shareId === targetId) {
                    return { key, quiz };
                }
                if (quiz.share.uid && quiz.share.uid === targetId) {
                    return { key, quiz };
                }
            }
        }

        // 2. Normalized URL comparison
        if (targetNormUrl) {
            if (quiz.sourceShareUrl && normalizeShareUrl(quiz.sourceShareUrl) === targetNormUrl) {
                return { key, quiz };
            }
            if (quiz.share) {
                if (quiz.share.shareUrl && normalizeShareUrl(quiz.share.shareUrl) === targetNormUrl) {
                    return { key, quiz };
                }
                if (quiz.share.publicUrl && normalizeShareUrl(quiz.share.publicUrl) === targetNormUrl) {
                    return { key, quiz };
                }
            }
        }

        // 3. Compare extracted unique IDs from saved URLs
        if (targetId) {
            if (quiz.sourceShareUrl && extractShareId(quiz.sourceShareUrl) === targetId) {
                return { key, quiz };
            }
            if (quiz.share && quiz.share.shareUrl && extractShareId(quiz.share.shareUrl) === targetId) {
                return { key, quiz };
            }
        }
    }

    return null;
}

export function findExistingQuizForSharedLink(shareId, shareUrl, questions = null) {
    // 1. Check for exact match first
    const exactMatch = findExactQuizForSharedLink(shareId, shareUrl);
    if (exactMatch) return exactMatch;

    // 2. Fallback content match (questions equality)
    if (!state.quizHistory || typeof state.quizHistory !== 'object') return null;
    const entries = Object.entries(state.quizHistory);

    if (Array.isArray(questions) && questions.length > 0) {
        for (const [key, quiz] of entries) {
            if (!quiz) continue;
            if (areQuizQuestionsMatching(quiz.questions, questions)) {
                // Link valid sourceShareId if missing or previously generic
                const invalidIds = ['token-read', 'read', 'undefined', 'null', ''];
                const validId = shareId && !invalidIds.includes(shareId) ? shareId : extractShareId(shareUrl);
                if (validId && (!quiz.sourceShareId || invalidIds.includes(quiz.sourceShareId))) {
                    quiz.sourceShareId = validId;
                    if (shareUrl) quiz.sourceShareUrl = shareUrl;
                    saveQuizToDB(key, quiz);
                }
                return { key, quiz };
            }
        }
    }

    return null;
}

export function openSharedQuizModal() {
    if (!elements.sharedQuizModal || !state.pendingSharedQuiz) return;
    deferTutorialPromptIfOpen();
    const { questions, config, fileName, isAlreadySaved, existingQuiz } = state.pendingSharedQuiz;

    // Determine which quiz data should be displayed.
    // If the quiz is already saved, prefer the saved quiz's metadata.
    const sourceQuiz = isAlreadySaved && existingQuiz ? existingQuiz : null;

    // Title
    const title = sourceQuiz?.fileName
        || (sourceQuiz?.config && sourceQuiz.config.quizTitle)
        || fileName
        || (config && config.quizTitle)
        || 'Shared Quiz';

    // Config for mode display – prefer the saved config when available.
    const displayConfig = sourceQuiz?.config || config || {};

    // Question count – use the saved quiz's questions when we have them.
    const count = sourceQuiz?.questions?.length ?? (Array.isArray(questions) ? questions.length : 0);

    // Difficulty / mode label.
    const mode = (displayConfig && displayConfig.difficulty)
        ? (displayConfig.difficulty === 'custom' && displayConfig.customTypeShort
            ? displayConfig.customTypeShort.toUpperCase()
            : displayConfig.difficulty.toUpperCase())
        : 'Mixed Mode';
    
    if (elements.sharedQuizTitle) {
        elements.sharedQuizTitle.textContent = title;
    }
    if (elements.sharedQuizMeta) {
        elements.sharedQuizMeta.textContent = `${count} Questions • ${mode}`;
    }

    // Dynamic UI states based on whether the quiz is already saved in the user's account
    if (elements.sharedQuizBadge) {
        if (isAlreadySaved) {
            elements.sharedQuizBadge.classList.remove('hidden');
        } else {
            elements.sharedQuizBadge.classList.add('hidden');
        }
    }
    if (elements.sharedQuizSubheading) {
        if (isAlreadySaved) {
            elements.sharedQuizSubheading.textContent = 'This quiz is already saved in your library.';
            elements.sharedQuizSubheading.className = 'text-xs text-emerald-400 mt-1 font-medium';
        } else {
            elements.sharedQuizSubheading.textContent = 'A practice quiz has been shared with you.';
            elements.sharedQuizSubheading.className = 'text-xs text-gray-400 mt-1';
        }
    }
    if (elements.sharedQuizSaveText) {
        if (isAlreadySaved) {
            elements.sharedQuizSaveText.textContent = 'Already in Library';
        } else {
            elements.sharedQuizSaveText.textContent = 'Save for Later';
        }
    }

    openModalWithAnimation(elements.sharedQuizModal);
    pushSubState('#shared-quiz');
}

export function closeSharedQuizModal(isFromPopState = false, popHistory = true) {
    if (!elements.sharedQuizModal || elements.sharedQuizModal.classList.contains('hidden')) return;
    clearSubState('#shared-quiz');
    state.pendingSharedQuiz = null;
    clearActiveDeepLink();

    closeModalWithAnimation(elements.sharedQuizModal, () => {
        if (!isFromPopState && window.location.hash === '#shared-quiz') {
            if (popHistory) {
                window.history.back();
            } else {
                window.history.replaceState({ view: 'start' }, '', '#home');
            }
        }
        if (getActiveViewId() === 'start' && !isCustomizingQuizGeneration() && !state.customizingQuizData && !state.isQuizCompleted) {
            setTimeout(() => {
                if (getActiveViewId() === 'start' && !hasPendingOrActiveDeepLink()) {
                    onViewChanged('start');
                }
            }, 60);
        }
    });
}

export function openImportedQuizModal(quizKey) {
    if (!elements.importedQuizModal || !quizKey) return;
    const quizData = state.quizHistory[quizKey] || (state.customizingQuizData?.key === quizKey ? state.customizingQuizData : null);
    if (!quizData) return;

    state.pendingImportedQuizKey = quizKey;

    const title = quizData.fileName || quizData.config?.quizTitle || 'Imported Quiz';
    const count = quizData.questions?.length || (Array.isArray(quizData.questions) ? quizData.questions.length : 0);
    const config = quizData.config || {};
    const mode = config.difficulty
        ? (config.difficulty === 'custom' && config.customTypeShort ? config.customTypeShort.toUpperCase() : config.difficulty.toUpperCase())
        : 'Mixed Mode';

    if (elements.importedQuizTitle) {
        elements.importedQuizTitle.textContent = title;
    }
    if (elements.importedQuizMeta) {
        elements.importedQuizMeta.textContent = `${count} Questions • ${mode}`;
    }

    openModalWithAnimation(elements.importedQuizModal);
    pushSubState('#imported-quiz');
}

export function closeImportedQuizModal(isFromPopState = false, popHistory = true) {
    if (!elements.importedQuizModal || elements.importedQuizModal.classList.contains('hidden')) return;
    clearSubState('#imported-quiz');
    state.pendingImportedQuizKey = null;

    closeModalWithAnimation(elements.importedQuizModal, () => {
        if (!isFromPopState && window.location.hash === '#imported-quiz') {
            if (popHistory) {
                window.history.back();
            } else {
                window.history.replaceState({ view: 'start' }, '', '#home');
            }
        }
    });
}

// Keep history section responsive layout classes synced on viewport change
if (typeof window !== 'undefined' && window.matchMedia) {
    window.matchMedia('(min-width: 768px)').addEventListener('change', () => {
        const section = elements.historySection || document.getElementById('history-section');
        if (section) {
            if (!section.classList.contains('hidden')) section.classList.add('hidden');
            if (!section.classList.contains('md:block')) section.classList.add('md:block');
        }
    });
}

// ==================================================================
// COMPLIANCE, COOKIES, AGE CONSENT & PRIVACY GOVERNANCE CONTROLLER
// ==================================================================
