import { elements, state } from '../state.js';
import { attachBottomSheetGestures } from '../bottomSheet.js';
import { showToastNotification, pushNotification } from '../deleteNotification.js';
import { formatSafeDialogHtml } from './formatters.js';
import { isStorageCacheAllowed } from './deviceAndSw.js';

const {
    confirmModal,
    confirmTitle,
    confirmMessage,
    confirmInputContainer,
    confirmInputLabel,
    confirmInput,
    acceptConfirmBtn,
    cancelConfirmBtn
} = elements;

const lockedScrollOwners = new Set();
let savedRootPaddingRight = null;
let lockedScrollY = null;
let didBrowserResetScrollOnLock = false;
let isScrollGuardAttached = false;
let scrollGuardTouchStartY = 0;

function isElementVisibleInViewport(el) {
    if (!(el instanceof Element)) return false;
    if (el === document.body || el === document.documentElement) return false;
    if (!el.isConnected || !document.body.contains(el)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (el.getClientRects().length === 0) return false;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    return rect.bottom > 0 && rect.top < vh && rect.right > 0 && rect.left < vw;
}

export function focusWithoutScroll(el) {
    if (!el || typeof el.focus !== 'function') return;
    try {
        el.focus({ preventScroll: true });
    } catch (_) {
        // Never fall back to plain el.focus() because it scrolls the viewport
    }
}

function getScrollableAncestorInsideDialog(target, dialog) {
    let el = target instanceof Element ? target : target?.parentElement;
    while (el && el !== document.body && el !== document.documentElement) {
        const style = window.getComputedStyle(el);
        const overflowY = style.overflowY;
        if ((overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') && el.scrollHeight > el.clientHeight + 1) {
            return el;
        }
        if (el === dialog) break;
        el = el.parentElement;
    }
    return null;
}

function handleScrollLockWheel(e) {
    if (lockedScrollOwners.size === 0) return;
    const topDialog = getTopmostVisibleDialog();
    if (!topDialog) return;
    const target = e.target instanceof Node ? e.target : null;
    if (!target || !topDialog.contains(target)) {
        e.preventDefault();
        return;
    }
    const scrollable = getScrollableAncestorInsideDialog(target, topDialog);
    if (!scrollable) {
        e.preventDefault();
        return;
    }
    const deltaY = e.deltaY;
    const atTop = scrollable.scrollTop <= 0;
    const atBottom = scrollable.scrollTop + scrollable.clientHeight >= scrollable.scrollHeight - 1;
    if ((deltaY < 0 && atTop) || (deltaY > 0 && atBottom)) {
        e.preventDefault();
    }
}

function handleScrollLockTouchStart(e) {
    if (e.touches && e.touches.length > 0) {
        scrollGuardTouchStartY = e.touches[0].clientY;
    }
}

function handleScrollLockTouchMove(e) {
    if (lockedScrollOwners.size === 0) return;
    if (e.touches && e.touches.length > 1) return;
    const targetEl = e.target instanceof Element ? e.target : e.target?.parentElement;
    if (targetEl && targetEl.closest('.sheet-drag-handle, .sheet-header, [data-sheet-drag-handle]')) {
        return;
    }
    const topDialog = getTopmostVisibleDialog();
    if (!topDialog) return;
    if (!targetEl || !topDialog.contains(targetEl)) {
        e.preventDefault();
        return;
    }
    const scrollable = getScrollableAncestorInsideDialog(targetEl, topDialog);
    if (!scrollable) {
        e.preventDefault();
        return;
    }
    const currentY = e.touches?.[0]?.clientY ?? scrollGuardTouchStartY;
    const deltaY = scrollGuardTouchStartY - currentY;
    const atTop = scrollable.scrollTop <= 0;
    const atBottom = scrollable.scrollTop + scrollable.clientHeight >= scrollable.scrollHeight - 1;
    if ((deltaY < 0 && atTop) || (deltaY > 0 && atBottom)) {
        e.preventDefault();
    }
}

const SCROLL_LOCK_KEYS = new Set([' ', 'Spacebar', 'PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown']);

function handleScrollLockKeyDown(e) {
    if (lockedScrollOwners.size === 0 || !document.documentElement.classList.contains('scroll-locked')) return;
    if (!SCROLL_LOCK_KEYS.has(e.key) || e.ctrlKey || e.metaKey || e.altKey) return;

    const target = e.target instanceof Element ? e.target : (document.activeElement instanceof Element ? document.activeElement : null);
    if (target && target.closest('input, textarea, select, [contenteditable="true"]')) {
        return;
    }

    const topDialog = getTopmostVisibleDialog();
    if (target && topDialog && topDialog.contains(target)) {
        if ((e.key === ' ' || e.key === 'Spacebar') && target.closest('button, [role="button"], summary, a[href]')) {
            return;
        }
        if (getScrollableAncestorInsideDialog(target, topDialog)) {
            return;
        }
    }

    e.preventDefault();
}

function attachScrollLockGuards() {
    if (isScrollGuardAttached || typeof document === 'undefined') return;
    isScrollGuardAttached = true;
    document.addEventListener('wheel', handleScrollLockWheel, { passive: false });
    document.addEventListener('touchstart', handleScrollLockTouchStart, { passive: true });
    document.addEventListener('touchmove', handleScrollLockTouchMove, { passive: false });
    document.addEventListener('keydown', handleScrollLockKeyDown);
}

function detachScrollLockGuards() {
    if (!isScrollGuardAttached || typeof document === 'undefined') return;
    isScrollGuardAttached = false;
    document.removeEventListener('wheel', handleScrollLockWheel, { passive: false });
    document.removeEventListener('touchstart', handleScrollLockTouchStart, { passive: true });
    document.removeEventListener('touchmove', handleScrollLockTouchMove, { passive: false });
    document.removeEventListener('keydown', handleScrollLockKeyDown);
}

const MODAL_QUERY_SELECTOR = [
    '[role="dialog"]',
    'dialog',
    '#history-actions-modal',
    '#share-modal',
    '#offline-modal',
    '#custom-confirm-modal',
    '#mobile-menu-modal',
    '#account-modal-overlay'
].join(', ');

function isModalElementActuallyVisible(el) {
    if (!(el instanceof Element)) return false;
    if (el.id === 'history-search-view') return false;
    if (el.id === 'history-actions-modal' && el.classList.contains('is-desktop-popover')) return false;
    if (el.classList.contains('hidden') || el.classList.contains('modal-closing')) return false;
    if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false;
    if (el.tagName === 'DIALOG' && !el.hasAttribute('open')) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
}

export function hasOpenModal() {
    if (typeof document === 'undefined') return false;
    const candidates = document.querySelectorAll(MODAL_QUERY_SELECTOR);
    for (const el of candidates) {
        if (isModalElementActuallyVisible(el)) return true;
    }
    return false;
}

function hasVisibleModalOverlay() {
    return hasOpenModal();
}

export function getLockedScrollY() {
    return lockedScrollY;
}

export function syncLockedScrollTarget(nextScrollY) {
    if (lockedScrollOwners.size === 0 && lockedScrollY === null) return;
    if (typeof nextScrollY === 'number' && Number.isFinite(nextScrollY) && nextScrollY >= 0) {
        lockedScrollY = nextScrollY;
        didBrowserResetScrollOnLock = false;
    }
}

export function forceResetScrollLock() {
    const expectedScrollY = lockedScrollY;
    const scrollBeforeUnlock = window.scrollY || document.documentElement.scrollTop || 0;
    const targetScrollY = expectedScrollY !== null ? expectedScrollY : scrollBeforeUnlock;

    lockedScrollOwners.clear();
    lockedScrollY = null;
    didBrowserResetScrollOnLock = false;
    detachScrollLockGuards();

    if (savedRootPaddingRight !== null) {
        document.documentElement.style.paddingRight = savedRootPaddingRight;
        savedRootPaddingRight = null;
    } else {
        document.documentElement.style.paddingRight = '';
    }
    document.documentElement.classList.remove('scroll-locked');
    document.body.classList.remove('scroll-locked');
    document.body.style.top = '';
    document.body.style.overflow = '';
    document.documentElement.style.overflow = '';
    resetMobileKeyboardViewportState();

    const scrollAfterUnlock = window.scrollY || document.documentElement.scrollTop || 0;
    if (Math.abs(scrollAfterUnlock - targetScrollY) > 1) {
        window.scrollTo({ top: targetScrollY, left: window.scrollX || 0, behavior: 'instant' });
    }
}

export function lockBackgroundScroll(owner = '__global__') {
    const key = owner || '__global__';
    if (lockedScrollOwners.has(key)) return;
    if (lockedScrollOwners.size === 0) {
        const scrollBeforeLock = window.scrollY || document.documentElement.scrollTop || 0;
        lockedScrollY = scrollBeforeLock;
        const scrollbarWidth = Math.max(0, window.innerWidth - document.documentElement.clientWidth);
        savedRootPaddingRight = document.documentElement.style.paddingRight;
        if (scrollbarWidth > 0) {
            const currentPadRight = parseFloat(window.getComputedStyle(document.documentElement).paddingRight) || 0;
            document.documentElement.style.paddingRight = `${currentPadRight + scrollbarWidth}px`;
        }
        document.documentElement.classList.add('scroll-locked');
        document.body.classList.add('scroll-locked');
        const scrollAfterLock = window.scrollY || document.documentElement.scrollTop || 0;
        didBrowserResetScrollOnLock = Math.abs(scrollAfterLock - scrollBeforeLock) > 1;
        attachScrollLockGuards();
    }
    lockedScrollOwners.add(key);
}

export function unlockBackgroundScroll(owner = '__global__') {
    const key = owner || '__global__';
    lockedScrollOwners.delete(key);
    if (typeof owner === 'string') {
        const el = document.getElementById(owner);
        if (el) lockedScrollOwners.delete(el);
    } else if (owner && owner.id) {
        lockedScrollOwners.delete(owner.id);
    }
    if (lockedScrollOwners.size === 0 || !hasVisibleModalOverlay()) {
        forceResetScrollLock();
    }
}

let isMobileVkbTrackerInitialized = false;
let mobileVkbRafId = null;
let mobileVkbFocusOutTimer = null;

function isEditableKeyboardElement(el) {
    if (!(el instanceof Element)) return false;
    if (!el.matches('input, textarea, select, [contenteditable="true"]')) return false;
    if (el.matches('input[type="hidden"], input[type="checkbox"], input[type="radio"], input[type="button"], input[type="submit"], input[type="reset"], input[type="file"], [disabled]')) {
        return false;
    }
    return true;
}

function isEditableElementInsideVisibleModal(el) {
    if (!isEditableKeyboardElement(el)) return false;
    const modal = el.closest('[role="dialog"], .responsive-bottom-sheet-modal');
    if (!modal || modal.classList.contains('hidden') || modal.classList.contains('modal-closing')) return false;
    if (modal.getAttribute('aria-hidden') === 'true') return false;
    const style = window.getComputedStyle(modal);
    return style.display !== 'none' && style.visibility !== 'hidden';
}

function isEditableElementInsideActiveSearchView(el) {
    if (!isEditableKeyboardElement(el)) return false;
    return Boolean(el.closest('#history-search-view.active'));
}

function isEditableElementInsideActiveQuizInput(el) {
    if (!isEditableKeyboardElement(el)) return false;
    if (!el.matches('input, textarea')) return false;
    if (el.closest('#answer-area, #live-player-answer-area, #live-host-answer-area')) return true;
    return el.id === 'id-ans' || el.id === 'en-ans' || el.id === 'live-player-text-answer' || el.id === 'live-host-text-answer';
}

function isMobileOrTouchViewport() {
    if (typeof window === 'undefined') return false;
    return window.innerWidth < 768 || (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches);
}

let quizVkbScrollTimer = null;

function scrollQuizInputIntoView(el) {
    if (!(el instanceof HTMLElement)) return;
    const reducedMotion = document.documentElement.classList.contains('reduce-motion') ||
        (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    try {
        el.scrollIntoView({
            block: 'center',
            behavior: reducedMotion ? 'auto' : 'smooth'
        });
    } catch {
        el.scrollIntoView();
    }
}

export function resetQuizKeyboardOffset() {
    if (typeof document === 'undefined') return;
    if (quizVkbScrollTimer) {
        clearTimeout(quizVkbScrollTimer);
        quizVkbScrollTimer = null;
    }
    const root = document.documentElement;
    root.style.setProperty('--quiz-kb-offset', '0px');
    root.classList.remove('quiz-vkb-open');
}

export function resetMobileKeyboardViewportState() {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    root.style.setProperty('--vkb-inset', '0px');
    root.classList.remove('vkb-open');
    resetQuizKeyboardOffset();
    if (typeof window !== 'undefined' && window.visualViewport) {
        const vvHeight = Math.max(160, Math.round(window.visualViewport.height));
        root.style.setProperty('--vv-height', `${vvHeight}px`);
    }
}

function revealFocusedSheetInput(targetEl = document.activeElement) {
    if (typeof window === 'undefined' || window.innerWidth >= 768) return;
    if (!(targetEl instanceof Element) || !targetEl.matches('input, textarea')) return;
    if (targetEl.matches('input[type="hidden"], input[type="checkbox"], input[type="radio"], input[type="button"], input[type="submit"], input[type="reset"], input[type="file"], [disabled]')) {
        return;
    }
    const sheetModal = targetEl.closest('.responsive-bottom-sheet-modal');
    if (!sheetModal || sheetModal.classList.contains('hidden') || sheetModal.classList.contains('modal-closing')) return;
    const scrollable = getScrollableAncestorInsideDialog(targetEl, sheetModal);
    if (!scrollable) return;

    const containerRect = scrollable.getBoundingClientRect();
    const targetRect = targetEl.getBoundingClientRect();
    const topPad = 12;
    const bottomPad = 16;

    if (targetRect.bottom > containerRect.bottom - bottomPad) {
        let delta = targetRect.bottom - (containerRect.bottom - bottomPad);
        const form = targetEl.closest('form');
        const submitBtn = form?.querySelector('button[type="submit"], input[type="submit"]');
        if (submitBtn && scrollable.contains(submitBtn)) {
            const btnRect = submitBtn.getBoundingClientRect();
            if (btnRect.top - targetRect.bottom < 120 && btnRect.bottom > containerRect.bottom - 12) {
                const maxDelta = Math.max(0, targetRect.top - (containerRect.top + topPad));
                delta = Math.min(maxDelta, Math.max(delta, btnRect.bottom - (containerRect.bottom - 12)));
            }
        }
        scrollable.scrollTop += delta;
    } else if (targetRect.top < containerRect.top + topPad) {
        scrollable.scrollTop -= (containerRect.top + topPad) - targetRect.top;
    }
}

export function syncMobileKeyboardViewportState() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    mobileVkbRafId = null;
    const root = document.documentElement;
    if (!isMobileOrTouchViewport()) {
        root.style.setProperty('--vkb-inset', '0px');
        root.classList.remove('vkb-open');
        resetQuizKeyboardOffset();
        return;
    }

    const vv = window.visualViewport;
    if (!vv) return;

    const vvHeight = Math.max(160, Math.round(vv.height));
    const rawInset = Math.max(0, Math.round(window.innerHeight - (vv.height + vv.offsetTop)));
    const activeEl = document.activeElement;
    const hasFocusedModalInput = isEditableElementInsideVisibleModal(activeEl);
    const hasFocusedSearchInput = isEditableElementInsideActiveSearchView(activeEl);
    const hasFocusedQuizInput = isEditableElementInsideActiveQuizInput(activeEl);
    const isKeyboardOpen = rawInset >= 100 && (hasFocusedModalInput || hasFocusedSearchInput);

    root.style.setProperty('--vkb-inset', `${isKeyboardOpen ? rawInset : 0}px`);
    root.style.setProperty('--vv-height', `${vvHeight}px`);
    root.classList.toggle('vkb-open', isKeyboardOpen);

    if (hasFocusedQuizInput) {
        const isQuizKbOpen = rawInset >= 60;
        root.style.setProperty('--quiz-kb-offset', `${isQuizKbOpen ? rawInset : 0}px`);
        root.classList.toggle('quiz-vkb-open', isQuizKbOpen);
        if (isQuizKbOpen) {
            if (quizVkbScrollTimer) clearTimeout(quizVkbScrollTimer);
            quizVkbScrollTimer = setTimeout(() => {
                quizVkbScrollTimer = null;
                if (isEditableElementInsideActiveQuizInput(document.activeElement)) {
                    scrollQuizInputIntoView(document.activeElement);
                }
            }, 60);
        }
    } else {
        resetQuizKeyboardOffset();
    }

    if (hasFocusedModalInput) {
        revealFocusedSheetInput(activeEl);
    }
}

export function initMobileKeyboardViewportTracker() {
    if (isMobileVkbTrackerInitialized || typeof window === 'undefined' || typeof document === 'undefined') return;
    if (!window.visualViewport) return;
    isMobileVkbTrackerInitialized = true;

    const scheduleUpdate = () => {
        if (mobileVkbRafId !== null) return;
        mobileVkbRafId = window.requestAnimationFrame(syncMobileKeyboardViewportState);
    };

    window.visualViewport.addEventListener('resize', scheduleUpdate);
    window.visualViewport.addEventListener('scroll', scheduleUpdate);
    document.addEventListener('focusin', (e) => {
        if (mobileVkbFocusOutTimer) {
            clearTimeout(mobileVkbFocusOutTimer);
            mobileVkbFocusOutTimer = null;
        }
        const target = e?.target;
        if (isMobileOrTouchViewport() && isEditableElementInsideActiveQuizInput(target)) {
            scheduleUpdate();
            if (quizVkbScrollTimer) clearTimeout(quizVkbScrollTimer);
            quizVkbScrollTimer = setTimeout(() => {
                quizVkbScrollTimer = null;
                if (document.activeElement === target && isEditableElementInsideActiveQuizInput(target)) {
                    scrollQuizInputIntoView(target);
                }
            }, 120);
        } else {
            scheduleUpdate();
        }
    });
    document.addEventListener('focusout', () => {
        scheduleUpdate();
        if (mobileVkbFocusOutTimer) clearTimeout(mobileVkbFocusOutTimer);
        mobileVkbFocusOutTimer = setTimeout(() => {
            mobileVkbFocusOutTimer = null;
            const activeEl = document.activeElement;
            if (!isEditableElementInsideActiveQuizInput(activeEl)) {
                resetQuizKeyboardOffset();
            }
            if (isEditableElementInsideVisibleModal(activeEl) || isEditableElementInsideActiveSearchView(activeEl) || isEditableElementInsideActiveQuizInput(activeEl)) return;
            const vv = window.visualViewport;
            if (!vv || !isMobileOrTouchViewport() || vv.height >= window.innerHeight - 100) {
                resetMobileKeyboardViewportState();
            } else {
                scheduleUpdate();
            }
        }, 150);
    });
}

initMobileKeyboardViewportTracker();

// Modal focus restoration and focus trap state
const modalTriggerStack = new Map();
let isGlobalModalKeydownBound = false;

function getTopmostVisibleDialog() {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], dialog'))
        .filter((el) => isModalElementActuallyVisible(el));
    if (!dialogs.length) return null;
    return dialogs.sort((a, b) => {
        const getZ = (el) => {
            const z = window.getComputedStyle(el).zIndex;
            return parseInt(z, 10) || 0;
        };
        return getZ(b) - getZ(a);
    })[0];
}

function initModalKeyboardTrap() {
    if (isGlobalModalKeydownBound || typeof window === 'undefined') return;
    isGlobalModalKeydownBound = true;

    window.addEventListener('keydown', (e) => {
        const topDialog = getTopmostVisibleDialog();
        if (!topDialog) return;

        // Escape handling
        if (e.key === 'Escape') {
            // Skip non-dismissible loading/migration overlays
            if (topDialog.id === 'loading-overlay' || topDialog.id === 'database-migration-loader' || topDialog.id === 'app-init-loader') {
                return;
            }
            e.preventDefault();
            // Try visible standard close buttons, custom escape handler, or closeModalWithAnimation
            const dismissBtn = Array.from(
                topDialog.querySelectorAll('[id*="close"], [id*="cancel"], [data-action="close"], button[aria-label="Close"]')
            ).find((el) => {
                if (el.classList.contains('hidden') || el.hasAttribute('hidden')) return false;
                const style = window.getComputedStyle(el);
                return style.display !== 'none' && style.visibility !== 'hidden';
            });
            if (dismissBtn) {
                dismissBtn.click();
            } else if (typeof topDialog._onEscapeDismiss === 'function') {
                topDialog._onEscapeDismiss();
            } else {
                closeModalWithAnimation(topDialog);
            }
            return;
        }

        // Focus Trap on Tab / Shift+Tab
        if (e.key === 'Tab') {
            const focusableElements = Array.from(topDialog.querySelectorAll(
                'button:not([disabled]):not([aria-hidden="true"]), ' +
                '[href]:not([aria-hidden="true"]), ' +
                'input:not([disabled]):not([type="hidden"]):not([aria-hidden="true"]), ' +
                'select:not([disabled]):not([aria-hidden="true"]), ' +
                'textarea:not([disabled]):not([aria-hidden="true"]), ' +
                '[tabindex]:not([tabindex="-1"]):not([aria-hidden="true"])'
            )).filter(el => {
                const style = window.getComputedStyle(el);
                return style.display !== 'none' && style.visibility !== 'hidden' && el.offsetWidth > 0 && el.offsetHeight > 0;
            });

            if (focusableElements.length === 0) {
                e.preventDefault();
                return;
            }

            const firstEl = focusableElements[0];
            const lastEl = focusableElements[focusableElements.length - 1];

            if (e.shiftKey) {
                if (document.activeElement === firstEl || !topDialog.contains(document.activeElement)) {
                    e.preventDefault();
                    focusWithoutScroll(lastEl);
                }
            } else {
                if (document.activeElement === lastEl || !topDialog.contains(document.activeElement)) {
                    e.preventDefault();
                    focusWithoutScroll(firstEl);
                }
            }
        }
    });
}

// Apple Spatial Consistency & Interruptibility Modal Controllers
export function openModalWithAnimation(modal, triggerSource = null) {
    if (!modal) return;
    const modalEl = typeof modal === 'string' ? document.getElementById(modal) : modal;
    if (!modalEl) return;

    initModalKeyboardTrap();

    // Save document.activeElement before opening modal
    if (document.activeElement && document.activeElement !== document.body) {
        modalTriggerStack.set(modalEl, document.activeElement);
    } else if (triggerSource instanceof HTMLElement) {
        modalTriggerStack.set(modalEl, triggerSource);
    }

    lockBackgroundScroll(modalEl);

    // Interrupt any active closing animation or stale sheet gesture immediately
    if (modalEl._closeTimer) {
        clearTimeout(modalEl._closeTimer);
        modalEl._closeTimer = null;
    }
    if (modalEl._entranceTimer) {
        clearTimeout(modalEl._entranceTimer);
        modalEl._entranceTimer = null;
    }
    modalEl._sheetDismissedPendingClose = false;
    modalEl.style.pointerEvents = '';
    if (typeof modalEl._resetBottomSheetGestures === 'function') {
        modalEl._resetBottomSheetGestures();
    }
    modalEl.classList.remove('modal-closing', 'sheet-entrance-done');
    modalEl.classList.remove('hidden');

    // Mark entrance animation complete once it finishes so clearing drag styles never replays it
    const panelForAnim = modalEl.lastElementChild;
    const markEntranceDone = () => {
        if (modalEl._entranceTimer) {
            clearTimeout(modalEl._entranceTimer);
            modalEl._entranceTimer = null;
        }
        if (panelForAnim && modalEl._entranceAnimHandler) {
            panelForAnim.removeEventListener('animationend', modalEl._entranceAnimHandler);
            modalEl._entranceAnimHandler = null;
        }
        if (!modalEl.classList.contains('hidden') && !modalEl.classList.contains('modal-closing')) {
            modalEl.classList.add('sheet-entrance-done');
        }
    };
    if (panelForAnim && modalEl._entranceAnimHandler) {
        panelForAnim.removeEventListener('animationend', modalEl._entranceAnimHandler);
        modalEl._entranceAnimHandler = null;
    }
    if (state.isReduceMotion) {
        modalEl.classList.add('sheet-entrance-done');
    } else if (panelForAnim) {
        modalEl._entranceAnimHandler = (ev) => {
            if (ev.target === panelForAnim) markEntranceDone();
        };
        panelForAnim.addEventListener('animationend', modalEl._entranceAnimHandler);
        modalEl._entranceTimer = setTimeout(markEntranceDone, 260);
    }

    // Move focus into modal
    requestAnimationFrame(() => {
        const autofocusEl = modalEl.querySelector('[autofocus], input:not([type="hidden"]), button:not([aria-label="Close"]):not([disabled]), [tabindex="0"]');
        if (autofocusEl && typeof autofocusEl.focus === 'function') {
            focusWithoutScroll(autofocusEl);
        } else if (typeof modalEl.focus === 'function') {
            if (!modalEl.hasAttribute('tabindex')) {
                modalEl.setAttribute('tabindex', '-1');
            }
            focusWithoutScroll(modalEl);
        }
    });

    // Apple Spatial Consistency: Anchor modal transform-origin to trigger source
    const cardEl = modalEl.querySelector('#account-card, [id$="-card"], .modal-content') || modalEl.lastElementChild;
    if (cardEl && triggerSource) {
        let clientX = null, clientY = null;
        if (triggerSource instanceof MouseEvent || triggerSource instanceof PointerEvent || (triggerSource.clientX !== undefined && triggerSource.clientY !== undefined)) {
            clientX = triggerSource.clientX;
            clientY = triggerSource.clientY;
        } else if (triggerSource instanceof HTMLElement) {
            const r = triggerSource.getBoundingClientRect();
            clientX = r.left + r.width / 2;
            clientY = r.top + r.height / 2;
        }

        if (clientX !== null && clientY !== null) {
            const cardRect = cardEl.getBoundingClientRect();
            if (cardRect.width > 0 && cardRect.height > 0) {
                const originX = Math.max(5, Math.min(95, ((clientX - cardRect.left) / cardRect.width) * 100));
                const originY = Math.max(5, Math.min(95, ((clientY - cardRect.top) / cardRect.height) * 100));
                cardEl.style.transformOrigin = `${originX.toFixed(1)}% ${originY.toFixed(1)}%`;
            }
        }
    }
}

export function isModalBackdropClick(event, modalEl) {
    if (!event || !modalEl) return false;
    if (event.target === modalEl) return true;
    return event.target instanceof Element && event.target.hasAttribute('data-modal-backdrop');
}

export function closeModalWithAnimation(modal, onClosed) {
    if (!modal) {
        if (typeof onClosed === 'function') onClosed();
        return;
    }
    const modalEl = typeof modal === 'string' ? document.getElementById(modal) : modal;
    const restoreTrigger = () => {
        if (!modalEl) return;
        const prevEl = modalTriggerStack.get(modalEl);
        if (prevEl && typeof prevEl.focus === 'function' && isElementVisibleInViewport(prevEl)) {
            focusWithoutScroll(prevEl);
        }
        modalTriggerStack.delete(modalEl);
    };

    if (!modalEl || modalEl.classList.contains('hidden')) {
        if (modalEl) {
            modalEl._sheetDismissedPendingClose = false;
            modalEl.style.pointerEvents = '';
            if (modalEl._entranceTimer) {
                clearTimeout(modalEl._entranceTimer);
                modalEl._entranceTimer = null;
            }
            if (typeof modalEl._resetBottomSheetGestures === 'function') {
                modalEl._resetBottomSheetGestures();
            }
            modalEl.classList.remove('sheet-entrance-done');
            unlockBackgroundScroll(modalEl);
            restoreTrigger();
        }
        if (typeof onClosed === 'function') onClosed();
        return;
    }

    const skipExitAnimation = Boolean(state.isReduceMotion || modalEl._sheetDismissedPendingClose);
    modalEl._sheetDismissedPendingClose = false;
    modalEl.style.pointerEvents = '';

    if (modalEl._entranceTimer) {
        clearTimeout(modalEl._entranceTimer);
        modalEl._entranceTimer = null;
    }

    if (skipExitAnimation) {
        if (modalEl._closeTimer) {
            clearTimeout(modalEl._closeTimer);
            modalEl._closeTimer = null;
        }
        modalEl.classList.add('hidden');
        modalEl.classList.remove('modal-closing', 'sheet-entrance-done');
        if (typeof modalEl._resetBottomSheetGestures === 'function') {
            modalEl._resetBottomSheetGestures();
        }
        unlockBackgroundScroll(modalEl);
        restoreTrigger();
        if (typeof onClosed === 'function') onClosed();
        return;
    }

    if (typeof modalEl._resetBottomSheetGestures === 'function') {
        modalEl._resetBottomSheetGestures();
    }

    // Interruptibility: Cancel active closing timer if already running, smoothly re-target
    if (modalEl._closeTimer) {
        clearTimeout(modalEl._closeTimer);
        modalEl._closeTimer = null;
    }

    modalEl.classList.add('modal-closing');
    modalEl._closeTimer = setTimeout(() => {
        modalEl.classList.add('hidden');
        modalEl.classList.remove('modal-closing', 'sheet-entrance-done');
        modalEl._closeTimer = null;
        unlockBackgroundScroll(modalEl);
        restoreTrigger();
        if (typeof onClosed === 'function') onClosed();
    }, 180);
}

function setupConfirmModalSheet(useMobileSheet) {
    const dragHandle = document.getElementById('confirm-sheet-drag-handle');
    if (confirmModal) {
        confirmModal.classList.toggle('responsive-bottom-sheet-modal', useMobileSheet);
        if (useMobileSheet && !confirmModal._sheetGesturesAttached) {
            confirmModal._sheetGesturesAttached = true;
            attachBottomSheetGestures({
                modalContainer: confirmModal,
                contentEl: confirmModal.lastElementChild,
                backdropEl: document.getElementById('custom-confirm-backdrop'),
                onClose: () => {
                    if (typeof confirmModal._onSheetDismiss === 'function') {
                        confirmModal._onSheetDismiss();
                    } else {
                        cancelConfirmBtn?.click();
                    }
                }
            });
        }
    }
    if (dragHandle) {
        dragHandle.classList.toggle('hidden', !useMobileSheet);
    }
    return dragHandle;
}

export function customConfirm(message, title = 'Confirm', acceptText = 'OK', cancelText = 'Cancel', isDestructive = false, options = {}) {
    return new Promise((resolve) => {
        const inputContainer = confirmInputContainer || document.getElementById('confirm-input-container');
        if (inputContainer) inputContainer.classList.add('hidden');
        acceptConfirmBtn.disabled = false;
        acceptConfirmBtn.classList.remove('opacity-50', 'cursor-not-allowed');

        const useMobileSheet = Boolean(isDestructive || options?.mobileSheet);
        const dragHandle = setupConfirmModalSheet(useMobileSheet);

        const backBtn = document.getElementById('confirm-modal-back-btn');
        const showBack = Boolean(options?.showBackButton || typeof options?.onBack === 'function');
        if (backBtn) {
            backBtn.classList.toggle('hidden', !showBack);
        }

        confirmTitle.textContent = title;
        // Safely allow basic emphasis and line breaks while encoding untrusted HTML
        confirmMessage.innerHTML = formatSafeDialogHtml(message);
        
        acceptConfirmBtn.textContent = acceptText;
        if (!cancelText) {
            cancelConfirmBtn.classList.add('hidden');
        } else {
            cancelConfirmBtn.classList.remove('hidden');
            cancelConfirmBtn.textContent = cancelText;
        }

        // Apply destructive styling (red) if requested, else default blue
        if (isDestructive) {
            acceptConfirmBtn.classList.replace('bg-blue-600', 'bg-red-600');
            acceptConfirmBtn.classList.replace('hover:bg-blue-700', 'hover:bg-red-700');
        } else {
            acceptConfirmBtn.classList.replace('bg-red-600', 'bg-blue-600');
            acceptConfirmBtn.classList.replace('hover:bg-red-700', 'hover:bg-blue-700');
        }

        openModalWithAnimation(confirmModal);

        const backdropEl = document.getElementById('custom-confirm-backdrop');
        const hasDismissValue = options && Object.prototype.hasOwnProperty.call(options, 'dismissValue');
        const dismissResult = hasDismissValue ? options.dismissValue : false;

        let settled = false;
        const cleanup = (result) => {
            if (settled) return;
            settled = true;
            if (confirmModal) {
                confirmModal.removeEventListener('click', onBackdropClick);
                confirmModal._onEscapeDismiss = null;
                confirmModal._onSheetDismiss = null;
            }
            if (backBtn) {
                backBtn.removeEventListener('click', onBackClick);
            }
            closeModalWithAnimation(confirmModal, () => {
                if (confirmModal) confirmModal.classList.remove('responsive-bottom-sheet-modal');
                if (dragHandle) dragHandle.classList.add('hidden');
                if (backBtn) backBtn.classList.add('hidden');
                acceptConfirmBtn.removeEventListener('click', onAccept);
                cancelConfirmBtn.removeEventListener('click', onCancel);
                resolve(result);
            });
        };

        const onAccept = () => { cleanup(true); };
        const onCancel = () => { cleanup(false); };
        const onDismiss = () => {
            if (typeof options?.onDismiss === 'function') {
                options.onDismiss();
            }
            cleanup(dismissResult);
        };
        const onBackdropClick = (e) => {
            if (isModalBackdropClick(e, confirmModal)) {
                onDismiss();
            }
        };
        const onBackClick = () => {
            if (typeof options?.onBack === 'function') {
                options.onBack();
            }
            cleanup(false);
        };

        if (confirmModal) {
            confirmModal._onEscapeDismiss = onDismiss;
            confirmModal._onSheetDismiss = onDismiss;
            confirmModal.addEventListener('click', onBackdropClick);
        }
        acceptConfirmBtn.addEventListener('click', onAccept);
        cancelConfirmBtn.addEventListener('click', onCancel);
        if (backBtn && showBack) {
            backBtn.addEventListener('click', onBackClick);
        }
    });
}

export function customTypingConfirm(message, title = 'Confirm Action', expectedText = 'CONFIRM', acceptText = 'Proceed', cancelText = 'Cancel') {
    return new Promise((resolve) => {
        const dragHandle = setupConfirmModalSheet(true);
        confirmTitle.textContent = title;
        // Safely allow basic emphasis and line breaks while encoding untrusted HTML
        confirmMessage.innerHTML = formatSafeDialogHtml(message);

        acceptConfirmBtn.textContent = acceptText;
        if (!cancelText) {
            cancelConfirmBtn.classList.add('hidden');
        } else {
            cancelConfirmBtn.classList.remove('hidden');
            cancelConfirmBtn.textContent = cancelText;
        }

        // Apply destructive styling (red)
        acceptConfirmBtn.classList.replace('bg-blue-600', 'bg-red-600');
        acceptConfirmBtn.classList.replace('hover:bg-blue-700', 'hover:bg-red-700');

        const inputContainer = confirmInputContainer || document.getElementById('confirm-input-container');
        const inputField = confirmInput || document.getElementById('confirm-input');
        const inputLabel = confirmInputLabel || document.getElementById('confirm-input-label');

        if (inputContainer) inputContainer.classList.remove('hidden');
        if (inputLabel) inputLabel.textContent = `Type "${expectedText}" to proceed`;
        if (inputField) {
            inputField.value = '';
            inputField.placeholder = expectedText;
        }

        // Disable accept button until typed text strictly matches expectedText
        acceptConfirmBtn.disabled = true;
        acceptConfirmBtn.classList.add('opacity-50', 'cursor-not-allowed');

        const handleInput = () => {
            if (!inputField) return;
            const matches = inputField.value.trim() === expectedText;
            acceptConfirmBtn.disabled = !matches;
            if (matches) {
                acceptConfirmBtn.classList.remove('opacity-50', 'cursor-not-allowed');
            } else {
                acceptConfirmBtn.classList.add('opacity-50', 'cursor-not-allowed');
            }
        };

        const handleKeydown = (e) => {
            if (e.key === 'Enter' && !acceptConfirmBtn.disabled) {
                e.preventDefault();
                onAccept();
            }
        };

        if (inputField) {
            inputField.addEventListener('input', handleInput);
            inputField.addEventListener('keydown', handleKeydown);
        }

        openModalWithAnimation(confirmModal);
        if (inputField) {
            setTimeout(() => {
                focusWithoutScroll(inputField);
            }, 60);
        }

        const backdropEl = document.getElementById('custom-confirm-backdrop');
        let settled = false;
        const cleanup = (result) => {
            if (settled) return;
            settled = true;
            if (confirmModal) {
                confirmModal.removeEventListener('click', onBackdropClick);
                confirmModal._onEscapeDismiss = null;
                confirmModal._onSheetDismiss = null;
            }
            closeModalWithAnimation(confirmModal, () => {
                if (confirmModal) confirmModal.classList.remove('responsive-bottom-sheet-modal');
                if (dragHandle) dragHandle.classList.add('hidden');
                if (inputField) {
                    inputField.removeEventListener('input', handleInput);
                    inputField.removeEventListener('keydown', handleKeydown);
                    inputField.value = '';
                }
                if (inputContainer) {
                    inputContainer.classList.add('hidden');
                }
                acceptConfirmBtn.disabled = false;
                acceptConfirmBtn.classList.remove('opacity-50', 'cursor-not-allowed');
                acceptConfirmBtn.removeEventListener('click', onAccept);
                cancelConfirmBtn.removeEventListener('click', onCancel);
                resolve(result);
            });
        };

        const onAccept = () => { cleanup(true); };
        const onCancel = () => { cleanup(false); };
        const onBackdropClick = (e) => {
            if (isModalBackdropClick(e, confirmModal)) {
                onCancel();
            }
        };

        if (confirmModal) {
            confirmModal._onEscapeDismiss = onCancel;
            confirmModal._onSheetDismiss = onCancel;
            confirmModal.addEventListener('click', onBackdropClick);
        }
        acceptConfirmBtn.addEventListener('click', onAccept);
        cancelConfirmBtn.addEventListener('click', onCancel);
    });
}

export function customAlert(message, title = 'Alert', acceptText = 'OK') {
    return new Promise((resolve) => {
        const dragHandle = setupConfirmModalSheet(true);
        const inputContainer = confirmInputContainer || document.getElementById('confirm-input-container');
        if (inputContainer) inputContainer.classList.add('hidden');
        acceptConfirmBtn.disabled = false;
        acceptConfirmBtn.classList.remove('opacity-50', 'cursor-not-allowed');

        confirmTitle.textContent = title;
        confirmMessage.innerHTML = formatSafeDialogHtml(message); 
        acceptConfirmBtn.textContent = acceptText;

        // Hide cancel button for single-action alert dialog
        cancelConfirmBtn.classList.add('hidden');

        acceptConfirmBtn.classList.replace('bg-red-600', 'bg-blue-600');
        acceptConfirmBtn.classList.replace('hover:bg-red-700', 'hover:bg-blue-700');

        openModalWithAnimation(confirmModal);

        const backdropEl = document.getElementById('custom-confirm-backdrop');
        let settled = false;
        const cleanup = () => {
            if (settled) return;
            settled = true;
            if (confirmModal) {
                confirmModal.removeEventListener('click', onBackdropClick);
                confirmModal._onEscapeDismiss = null;
                confirmModal._onSheetDismiss = null;
            }
            closeModalWithAnimation(confirmModal, () => {
                if (confirmModal) confirmModal.classList.remove('responsive-bottom-sheet-modal');
                if (dragHandle) dragHandle.classList.add('hidden');
                cancelConfirmBtn.classList.remove('hidden');
                acceptConfirmBtn.removeEventListener('click', onAccept);
                resolve(true);
            });
        };

        const onAccept = () => { cleanup(); };
        const onBackdropClick = (e) => {
            if (isModalBackdropClick(e, confirmModal)) {
                onAccept();
            }
        };
        if (confirmModal) {
            confirmModal._onEscapeDismiss = onAccept;
            confirmModal._onSheetDismiss = onAccept;
            confirmModal.addEventListener('click', onBackdropClick);
        }
        acceptConfirmBtn.addEventListener('click', onAccept);
    });
}

/**
 * Dedicated modal shown when the server enforces a tier question limit.
 * Displays current tier, requested count, max allowed, and offers
 * "Adjust to Max Allowed" or "Upgrade Plan" actions.
 */
export function showQuestionLimitModal({ tier = 'guest', maxQuestions = 10, requestedQuestions = 0 } = {}) {
    return new Promise((resolve) => {
        const modal = document.getElementById('question-limit-modal');
        const titleEl = document.getElementById('ql-modal-title');
        const msgEl = document.getElementById('ql-modal-message');
        const detailsEl = document.getElementById('ql-modal-details');
        const adjustBtn = document.getElementById('ql-modal-adjust-btn');
        const upgradeBtn = document.getElementById('ql-modal-upgrade-btn');
        const closeBtn = document.getElementById('ql-modal-close-btn');
        const xBtn = document.getElementById('ql-modal-x-btn');
        if (!modal) {
            resolve(null);
            return;
        }

        const tierLabel = String(tier || 'guest').charAt(0).toUpperCase() + String(tier || 'guest').slice(1);
        if (titleEl) titleEl.textContent = 'Tier Question Limit Exceeded';
        if (msgEl) {
            msgEl.textContent = `You requested ${requestedQuestions} question${requestedQuestions !== 1 ? 's' : ''}, but your ${tierLabel} plan allows a maximum of ${maxQuestions} question${maxQuestions !== 1 ? 's' : ''} per generation.`;
        }
        if (detailsEl) {
            detailsEl.replaceChildren();
            const cols = [
                { label: 'Current Plan', value: String(tierLabel), cls: 'px-2 py-1', valCls: 'text-sm font-bold text-amber-300 mt-0.5' },
                { label: 'Requested', value: String(requestedQuestions), cls: 'px-2 py-1 border-x border-slate-700/60', valCls: 'text-sm font-bold text-rose-400 mt-0.5' },
                { label: 'Max Allowed', value: String(maxQuestions), cls: 'px-2 py-1', valCls: 'text-sm font-bold text-emerald-400 mt-0.5' }
            ];
            for (const col of cols) {
                const wrap = document.createElement('div');
                wrap.className = col.cls;
                const lbl = document.createElement('div');
                lbl.className = 'text-xs text-slate-400 font-medium';
                lbl.textContent = col.label;
                const val = document.createElement('div');
                val.className = col.valCls;
                val.textContent = col.value;
                wrap.append(lbl, val);
                detailsEl.appendChild(wrap);
            }
        }
        if (adjustBtn) {
            adjustBtn.textContent = `Adjust to Max (${maxQuestions})`;
        }

        const cleanup = (result) => {
            if (adjustBtn) adjustBtn.onclick = null;
            if (upgradeBtn) upgradeBtn.onclick = null;
            if (closeBtn) closeBtn.onclick = null;
            if (xBtn) xBtn.onclick = null;
            modal.onclick = null;
            closeModalWithAnimation(modal, () => {
                document.body.style.overflow = '';
                document.documentElement.style.overflow = '';
                document.body.classList.remove('modal-open', 'overflow-hidden');
                document.documentElement.classList.remove('modal-open', 'overflow-hidden');
                resolve(result);
            });
        };

        if (adjustBtn) adjustBtn.onclick = () => cleanup('adjust');
        if (upgradeBtn) upgradeBtn.onclick = () => cleanup('upgrade');
        if (closeBtn) closeBtn.onclick = () => cleanup('cancel');
        if (xBtn) xBtn.onclick = () => cleanup('cancel');
        modal.onclick = (e) => { if (isModalBackdropClick(e, modal)) cleanup('cancel'); };

        openModalWithAnimation(modal);
    });
}

export function openCookiePreferencesModal() {
    const cookiePrefsModal = document.getElementById('cookie-preferences-modal');
    const prefStorageToggle = document.getElementById('pref-storage-toggle');
    if (prefStorageToggle) {
        prefStorageToggle.checked = isStorageCacheAllowed();
    }
    if (cookiePrefsModal) {
        openModalWithAnimation(cookiePrefsModal);
    }
}

export async function ensureStorageCacheAllowed(actionLabel = 'save data') {
    if (isStorageCacheAllowed()) return true;
    const openSettings = await customConfirm(
        `Cache & local storage saving is turned off in your Cookie Settings. Please allow storage cookies to <strong>${actionLabel}</strong>.\n\nSigning into any account and saving quizzes or preferences are restricted while cache saving is disabled.`,
        'Cookie Storage Required',
        'Open Cookie Settings',
        'Cancel',
        false
    );
    if (openSettings) {
        openCookiePreferencesModal();
    }
    return false;
}

export function showToast(message, duration = 3000, type = 'success') {
    return showToastNotification(message, duration, type);
}

export { pushNotification };

export function showLoadingOverlay(title = 'Please wait...', message = 'Processing request...') {
    const overlay = elements.loadingOverlay || document.getElementById('loading-overlay');
    const titleEl = elements.loadingOverlayTitle || document.getElementById('loading-overlay-title');
    const msgEl = elements.loadingOverlayMessage || document.getElementById('loading-overlay-message');
    if (titleEl) titleEl.textContent = title;
    if (msgEl) {
        if (typeof message === 'string' && (message.includes('<') || message.includes('\n'))) {
            msgEl.innerHTML = formatSafeDialogHtml(message);
        } else {
            msgEl.textContent = String(message ?? '');
        }
    }
    if (overlay) {
        lockBackgroundScroll(overlay);
        if (overlay._closeTimer) {
            clearTimeout(overlay._closeTimer);
            overlay._closeTimer = null;
        }
        overlay.classList.remove('modal-closing', 'hidden');
    }
}

export function hideLoadingOverlay() {
    const overlay = elements.loadingOverlay || document.getElementById('loading-overlay');
    if (overlay) {
        closeModalWithAnimation(overlay);
    }
}
