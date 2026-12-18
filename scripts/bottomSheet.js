/**
 * Apple Design System - Direct Manipulation Bottom Sheet Handler
 * Implements full-surface finger tracking with touch-slop gesture arbitration,
 * 1:1 real-time drag following, continuous backdrop dimming, rubber-band resistance,
 * Apple's project() momentum projection, and velocity-aware fluid exit/snap transitions.
 */

import { project } from './spring.js';
import { unlockBackgroundScroll } from './helpers/modals.js';

let isKeyboardTrackerInitialized = false;
let blurResetTimer = null;

function isEditableKeyboardTarget(el) {
    if (!(el instanceof HTMLElement)) return false;
    if (el.isContentEditable) return true;
    if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
        return !el.disabled && !el.readOnly;
    }
    if (el.tagName === 'INPUT') {
        const type = String(el.type || 'text').toLowerCase();
        const nonTextTypes = new Set([
            'button', 'submit', 'reset', 'checkbox', 'radio',
            'file', 'image', 'range', 'color', 'hidden'
        ]);
        return !nonTextTypes.has(type) && !el.disabled && !el.readOnly;
    }
    return false;
}

function isInsideTrackedKeyboardContext(el) {
    if (!isEditableKeyboardTarget(el)) return false;
    const dialog = el.closest('[role="dialog"], .responsive-bottom-sheet-modal');
    if (dialog && !dialog.classList.contains('hidden')) return true;
    const searchView = el.closest('#history-search-view');
    if (searchView && searchView.classList.contains('active')) return true;
    return false;
}

export function resetMobileKeyboardViewport() {
    const root = document.documentElement;
    if (!root) return;
    root.style.removeProperty('--vkb-inset');
    root.style.removeProperty('--vv-height');
    root.classList.remove('vkb-open');
}

export function syncMobileKeyboardViewport() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (window.innerWidth >= 768) {
        resetMobileKeyboardViewport();
        return;
    }

    const activeEl = document.activeElement;
    if (!isInsideTrackedKeyboardContext(activeEl)) {
        resetMobileKeyboardViewport();
        return;
    }

    const vv = window.visualViewport;
    const layoutHeight = window.innerHeight || document.documentElement.clientHeight || 0;
    const vvHeight = vv ? vv.height : layoutHeight;
    const vvOffsetTop = vv ? vv.offsetTop : 0;
    const inset = Math.max(0, Math.round(layoutHeight - (vvHeight + vvOffsetTop)));
    const isVkbOpen = inset > 60;

    const root = document.documentElement;
    root.style.setProperty('--vkb-inset', `${isVkbOpen ? inset : 0}px`);
    root.style.setProperty('--vv-height', `${Math.round(vvHeight)}px`);
    root.classList.toggle('vkb-open', isVkbOpen);
}

/**
 * Tracks mobile virtual keyboard height via visualViewport for dialogs,
 * responsive bottom sheets, and #history-search-view inputs.
 */
export function initMobileKeyboardViewportTracker() {
    if (isKeyboardTrackerInitialized) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    isKeyboardTrackerInitialized = true;

    const clearBlurTimer = () => {
        if (blurResetTimer) {
            clearTimeout(blurResetTimer);
            blurResetTimer = null;
        }
    };

    const scheduleSync = () => {
        clearBlurTimer();
        syncMobileKeyboardViewport();
    };

    if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', syncMobileKeyboardViewport);
        window.visualViewport.addEventListener('scroll', syncMobileKeyboardViewport);
    }
    window.addEventListener('resize', syncMobileKeyboardViewport);
    document.addEventListener('focusin', scheduleSync);
    document.addEventListener('focusout', () => {
        clearBlurTimer();
        blurResetTimer = setTimeout(() => {
            blurResetTimer = null;
            syncMobileKeyboardViewport();
        }, 60);
    });
}

/**
 * Attaches fluid Apple bottom sheet physics to a modal element
 * @param {Object} options
 * @param {HTMLElement} options.modalContainer The outer modal wrapper
 * @param {HTMLElement} options.contentEl The sliding drawer panel
 * @param {HTMLElement} options.backdropEl The background backdrop to fade
 * @param {Function} options.onClose Function to call when dismissed
 * @param {Function} [options.canDismiss] Optional guard returning false to block drag/dismiss
 */
export function attachBottomSheetGestures({ modalContainer, contentEl, backdropEl, onClose, canDismiss }) {
    initMobileKeyboardViewportTracker();
    if (!modalContainer || !contentEl) return;

    const INTERACTIVE_SELECTOR = 'button, a, input, select, textarea, label, summary, [role="button"]';

    let isTracking = false;
    let isDragging = false;
    let startedOnInteractive = false;
    let suppressClick = false;
    let startX = 0;
    let startY = 0;
    let lastY = 0;
    let lastTime = 0;
    let velocityY = 0;
    let activePointerId = null;
    let currentTranslateY = 0;
    let isDismissing = false;

    function isMobileDrawer() {
        if (window.innerWidth >= 768) return false;
        if (modalContainer.id === 'custom-confirm-modal') {
            return modalContainer.classList.contains('responsive-bottom-sheet-modal');
        }
        return true;
    }

    function isReducedMotion() {
        return document.documentElement.classList.contains('reduce-motion') ||
            (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    }

    // Intercept and swallow clicks if a swipe gesture was performed
    function captureClick(e) {
        if (suppressClick) {
            e.stopPropagation();
            e.preventDefault();
            suppressClick = false;
        }
    }
    contentEl.addEventListener('click', captureClick, { capture: true });

    function interruptActiveAnimations() {
        contentEl.style.transition = 'none';
        contentEl.style.animation = 'none';
        if (backdropEl) {
            backdropEl.style.transition = 'none';
            backdropEl.style.animation = 'none';
        }
    }

    function onPointerDown(e) {
        if (!isMobileDrawer()) return;
        if (isDismissing) return;
        if (typeof canDismiss === 'function' && !canDismiss()) return;
        if (e.button !== 0 && e.pointerType === 'mouse') return;

        const isHandle = Boolean(e.target.closest('.sheet-drag-handle'));
        const isHeader = Boolean(e.target.closest('.sheet-header'));
        const isInteractive = Boolean(e.target.closest(INTERACTIVE_SELECTOR));

        // If content or an inner scrollable container is scrolled down, let internal scroll handle it
        // (unless dragging from the drag handle or sheet header)
        if (!isHandle && !isHeader) {
            if (contentEl.scrollTop > 5) return;
            const scrollableParent = e.target.closest('.overflow-y-auto');
            if (scrollableParent && scrollableParent !== contentEl && scrollableParent.scrollTop > 5) return;
        }

        isTracking = true;
        isDragging = isHandle;
        startedOnInteractive = isInteractive;
        suppressClick = isHandle;
        activePointerId = e.pointerId;
        startX = e.clientX;
        startY = e.clientY;
        lastY = e.clientY;
        lastTime = performance.now();
        velocityY = 0;

        // Only start dragging immediately when starting on .sheet-drag-handle.
        // Never call preventDefault() or setPointerCapture() on pointerdown for interactive controls.
        if (isHandle) {
            interruptActiveAnimations();
            try {
                contentEl.setPointerCapture(e.pointerId);
            } catch (_) {}
        }
    }

    function onPointerMove(e) {
        if (!isTracking || e.pointerId !== activePointerId) return;

        const deltaX = e.clientX - startX;
        const deltaY = e.clientY - startY;
        const dragThreshold = startedOnInteractive ? 10 : 9;

        // Touch-slop detection: lock in swipe only after vertical movement exceeds threshold
        if (!isDragging) {
            if (Math.abs(deltaY) > dragThreshold && Math.abs(deltaY) > Math.abs(deltaX)) {
                isDragging = true;
                suppressClick = true;
                interruptActiveAnimations();
                try {
                    contentEl.setPointerCapture(e.pointerId);
                } catch (_) {}
            } else if (Math.abs(deltaX) > 12) {
                // User is gesturing horizontally, cancel sheet drag
                isTracking = false;
                return;
            } else {
                // Within touch-slop threshold, don't move yet (allow tap)
                return;
            }
        }

        // Active dragging
        if (e.cancelable) {
            e.preventDefault();
        }

        const now = performance.now();
        const dt = Math.max(now - lastTime, 1);

        // Smooth filtered velocity in px/s
        const instantVelocity = ((e.clientY - lastY) / dt) * 1000;
        velocityY = 0.7 * instantVelocity + 0.3 * velocityY;
        lastY = e.clientY;
        lastTime = now;

        // 1:1 direct tracking when dragging down, clamped rubber-band resistance when dragging up
        let translateY;
        if (deltaY >= 0) {
            translateY = deltaY;
        } else {
            // Apple rubber-band resistance, strictly clamped within the 140px bottom skirt
            translateY = Math.max(-96, deltaY * 0.22);
        }

        currentTranslateY = translateY;
        contentEl.style.transform = `translateY(${translateY}px)`;

        // Continuous backdrop opacity feedback
        if (backdropEl) {
            const sheetHeight = contentEl.offsetHeight || 320;
            const progress = Math.max(0, 1 - (Math.max(0, translateY) / sheetHeight));
            backdropEl.style.opacity = progress.toFixed(3);
        }
    }

    function onPointerUp(e) {
        if (!isTracking || e.pointerId !== activePointerId) return;
        isTracking = false;
        activePointerId = null;

        try {
            contentEl.releasePointerCapture(e.pointerId);
        } catch (_) {}

        // If we didn't drag past touch-slop threshold, treat as normal button tap
        if (!isDragging) {
            contentEl.style.transition = '';
            contentEl.style.animation = '';
            if (backdropEl) {
                backdropEl.style.transition = '';
                backdropEl.style.animation = '';
            }
            return;
        }
        isDragging = false;

        // Delay clearing suppressClick slightly so the click event gets intercepted and cancelled
        setTimeout(() => {
            suppressClick = false;
        }, 120);

        const sheetHeight = contentEl.offsetHeight || 320;
        const projectedDisplacement = project(velocityY, 0.998);
        const projectedRestingY = currentTranslateY + projectedDisplacement;

        // Dismissal decision: flick downward OR projected landing past 35% OR dragged down > 45%
        const isDownwardFlick = velocityY > 480 && currentTranslateY > 15;
        const isProjectedDismiss = projectedRestingY > sheetHeight * 0.35 && currentTranslateY > 20;
        const isDraggedFar = currentTranslateY > sheetHeight * 0.45;
        const shouldDismiss = isDownwardFlick || isProjectedDismiss || isDraggedFar;

        if (isReducedMotion()) {
            // Immediate transition for reduced motion
            currentTranslateY = 0;
            contentEl.style.transform = '';
            contentEl.style.transition = '';
            contentEl.style.animation = '';
            if (backdropEl) {
                backdropEl.style.opacity = '';
                backdropEl.style.transition = '';
                backdropEl.style.animation = '';
            }
            if (shouldDismiss) {
                if (document.activeElement instanceof HTMLElement && modalContainer.contains(document.activeElement)) {
                    document.activeElement.blur();
                }
                modalContainer.classList.add('hidden');
                if (typeof onClose === 'function') onClose();
                unlockBackgroundScroll(modalContainer);
            }
            return;
        }

        if (shouldDismiss) {
            // ==============================================================
            // FLUID EXIT ANIMATION & TRANSITION (Smooth glide off-screen)
            // ==============================================================
            isDismissing = true;
            const remainingDistance = Math.max(0, sheetHeight - currentTranslateY);
            // Dynamic duration based on velocity, clamped between 220ms and 300ms
            const duration = Math.min(300, Math.max(220, Math.round(remainingDistance / (Math.max(velocityY, 500) / 350))));

            contentEl.style.transition = `transform ${duration}ms cubic-bezier(0.16, 1, 0.3, 1)`;
            contentEl.style.transform = 'translateY(100%)';

            if (backdropEl) {
                backdropEl.style.transition = `opacity ${duration}ms cubic-bezier(0.16, 1, 0.3, 1)`;
                backdropEl.style.opacity = '0';
            }

            let dismissed = false;
            const finishDismiss = () => {
                if (dismissed) return;
                dismissed = true;
                isDismissing = false;
                if (document.activeElement instanceof HTMLElement && modalContainer.contains(document.activeElement)) {
                    document.activeElement.blur();
                }
                modalContainer.classList.add('hidden');
                contentEl.style.transition = '';
                contentEl.style.transform = '';
                contentEl.style.animation = '';
                if (backdropEl) {
                    backdropEl.style.transition = '';
                    backdropEl.style.opacity = '';
                    backdropEl.style.animation = '';
                }
                currentTranslateY = 0;
                if (typeof onClose === 'function') {
                    onClose();
                }
                unlockBackgroundScroll(modalContainer);
            };

            contentEl.addEventListener('transitionend', finishDismiss, { once: true });
            setTimeout(finishDismiss, duration + 60); // safety fallback timer
        } else {
            // ==============================================================
            // FLUID ELASTIC SNAP-BACK (Smooth spring back to rest position)
            // ==============================================================
            const duration = 280;
            contentEl.style.transition = `transform ${duration}ms cubic-bezier(0.16, 1, 0.3, 1)`;
            contentEl.style.transform = 'translateY(0)';

            if (backdropEl) {
                backdropEl.style.transition = `opacity ${duration}ms cubic-bezier(0.16, 1, 0.3, 1)`;
                backdropEl.style.opacity = '1';
            }

            const finishSnap = () => {
                contentEl.style.transition = '';
                contentEl.style.transform = '';
                if (backdropEl) {
                    backdropEl.style.transition = '';
                    backdropEl.style.opacity = '';
                }
                currentTranslateY = 0;
            };

            contentEl.addEventListener('transitionend', finishSnap, { once: true });
            setTimeout(finishSnap, duration + 60); // safety fallback timer
        }
    }

    contentEl.addEventListener('pointerdown', onPointerDown);
    contentEl.addEventListener('pointermove', onPointerMove);
    contentEl.addEventListener('pointerup', onPointerUp);
    contentEl.addEventListener('pointercancel', onPointerUp);
}
