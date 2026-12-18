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

    contentEl.querySelectorAll('.sheet-drag-handle, [data-sheet-drag-handle], .sheet-header').forEach((zone) => {
        if (zone instanceof HTMLElement && !zone.style.touchAction) {
            zone.style.touchAction = 'none';
        }
    });

    let isTracking = false;
    let isDragging = false;
    let startedOnInteractive = false;
    let startedOnDragZone = false;
    let suppressClickUntil = 0;
    let gestureSeq = 0;
    let cleanupTimer = null;
    let dismissFallbackTimer = null;
    let activeTransitionHandler = null;
    let cleanupRafId = null;
    let didFadeBackdrop = false;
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

    function cancelPendingTransitions() {
        gestureSeq += 1;
        if (cleanupTimer) {
            clearTimeout(cleanupTimer);
            cleanupTimer = null;
        }
        if (dismissFallbackTimer) {
            clearTimeout(dismissFallbackTimer);
            dismissFallbackTimer = null;
        }
        if (cleanupRafId !== null) {
            cancelAnimationFrame(cleanupRafId);
            cleanupRafId = null;
        }
        if (activeTransitionHandler) {
            contentEl.removeEventListener('transitionend', activeTransitionHandler);
            activeTransitionHandler = null;
        }
    }

    function clearPanelTransformSafely() {
        modalContainer.classList.add('sheet-entrance-done');
        contentEl.style.animation = '';
        contentEl.style.transform = '';
        const cs = window.getComputedStyle(contentEl);
        const hasBoundAnim = cs.animationName && cs.animationName !== 'none';
        const isAtRest = !hasBoundAnim && (cs.transform === 'none' || cs.transform === 'matrix(1, 0, 0, 1, 0, 0)');
        if (!isAtRest) {
            if (hasBoundAnim) contentEl.style.animation = 'none';
            contentEl.style.transform = 'translateY(0px)';
        }
    }

    modalContainer._resetBottomSheetGestures = () => {
        cancelPendingTransitions();
        isTracking = false;
        isDragging = false;
        isDismissing = false;
        startedOnInteractive = false;
        startedOnDragZone = false;
        activePointerId = null;
        didFadeBackdrop = false;
        currentTranslateY = 0;
        modalContainer._sheetDismissedPendingClose = false;
        modalContainer.style.pointerEvents = '';
        contentEl.style.transition = '';
        contentEl.style.transform = '';
        contentEl.style.animation = '';
        contentEl.style.pointerEvents = '';
        if (backdropEl) {
            backdropEl.style.transition = '';
            backdropEl.style.opacity = '';
            backdropEl.style.animation = '';
        }
    };

    contentEl.addEventListener('animationend', (ev) => {
        if (ev.target === contentEl && !modalContainer.classList.contains('hidden') && !modalContainer.classList.contains('modal-closing')) {
            modalContainer.classList.add('sheet-entrance-done');
        }
    });

    // Intercept and swallow clicks briefly after a real drag gesture (never on explicit back navigation)
    function captureClick(e) {
        if (e.target instanceof Element && e.target.closest('[data-migration-back], #migration-modal-back-btn')) {
            return;
        }
        if (Date.now() < suppressClickUntil) {
            e.stopPropagation();
            e.preventDefault();
            suppressClickUntil = 0;
        }
    }
    contentEl.addEventListener('click', captureClick, { capture: true });

    function interruptActiveAnimations() {
        cancelPendingTransitions();
        modalContainer.classList.add('sheet-entrance-done');
        contentEl.style.transition = 'none';
        contentEl.style.animation = 'none';
    }

    function onPointerDown(e) {
        if (!isMobileDrawer()) return;
        if (isDismissing) return;
        if (typeof canDismiss === 'function' && !canDismiss()) return;
        if (e.button !== 0 && e.pointerType === 'mouse') return;

        const isHandle = Boolean(e.target.closest('.sheet-drag-handle, [data-sheet-drag-handle]'));
        const isHeader = Boolean(e.target.closest('.sheet-header'));
        const isInteractive = Boolean(e.target.closest(INTERACTIVE_SELECTOR));

        // Never hijack pointerdown starting on interactive controls (buttons, links, inputs, etc.)
        if (isInteractive && !isHandle) return;

        // If content or an inner scrollable container is scrolled down, let internal scroll handle it
        // (unless dragging from the drag handle or sheet header)
        if (!isHandle && !isHeader) {
            if (contentEl.scrollTop > 5) return;
            const scrollableParent = e.target.closest('.overflow-y-auto');
            if (scrollableParent && scrollableParent !== contentEl && scrollableParent.scrollTop > 5) return;
        }

        cancelPendingTransitions();
        isTracking = true;
        isDragging = isHandle;
        startedOnInteractive = isInteractive;
        startedOnDragZone = isHandle || isHeader;
        didFadeBackdrop = false;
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

        // Continuous backdrop opacity feedback ONLY when dragging downward (deltaY > 0).
        // Upward rubber-band pulls leave the backdrop completely untouched at resting opacity: 1.
        if (backdropEl) {
            if (translateY > 0) {
                const sheetHeight = contentEl.offsetHeight || 320;
                const progress = Math.max(0, 1 - (translateY / sheetHeight));
                if (!didFadeBackdrop) {
                    modalContainer.classList.add('sheet-entrance-done');
                    backdropEl.style.transition = 'none';
                    backdropEl.style.animation = 'none';
                    didFadeBackdrop = true;
                }
                backdropEl.style.opacity = progress.toFixed(3);
            } else if (didFadeBackdrop) {
                backdropEl.style.transition = 'none';
                backdropEl.style.opacity = '';
                backdropEl.style.animation = '';
                didFadeBackdrop = false;
            }
        }
    }

    function snapBack() {
        cancelPendingTransitions();
        const seq = gestureSeq;

        modalContainer.classList.add('sheet-entrance-done');
        contentEl.style.animation = 'none';

        if (isReducedMotion() || Math.abs(currentTranslateY) < 0.5) {
            currentTranslateY = 0;
            contentEl.style.transition = 'none';
            clearPanelTransformSafely();
            contentEl.style.pointerEvents = '';
            if (didFadeBackdrop && backdropEl) {
                backdropEl.style.transition = 'none';
                backdropEl.style.opacity = '';
                backdropEl.style.animation = '';
            }
            didFadeBackdrop = false;
            cleanupRafId = requestAnimationFrame(() => {
                cleanupRafId = null;
                if (seq !== gestureSeq) return;
                contentEl.style.transition = '';
                if (backdropEl) {
                    backdropEl.style.transition = '';
                }
            });
            return;
        }

        const duration = 260;
        contentEl.style.transition = `transform ${duration}ms cubic-bezier(0.22, 1, 0.36, 1)`;
        contentEl.style.transform = 'translateY(0)';

        if (didFadeBackdrop && backdropEl) {
            backdropEl.style.transition = `opacity ${duration}ms cubic-bezier(0.22, 1, 0.36, 1)`;
            backdropEl.style.opacity = '1';
        }

        const finishSnap = (ev) => {
            if (seq !== gestureSeq) return;
            if (ev && ev.type === 'transitionend') {
                if (ev.target !== contentEl || ev.propertyName !== 'transform') return;
            }
            if (cleanupTimer) {
                clearTimeout(cleanupTimer);
                cleanupTimer = null;
            }
            if (activeTransitionHandler) {
                contentEl.removeEventListener('transitionend', activeTransitionHandler);
                activeTransitionHandler = null;
            }

            // 1. Disable transition first
            contentEl.style.transition = 'none';
            if (didFadeBackdrop && backdropEl) {
                backdropEl.style.transition = 'none';
            }

            // 2. Confirm resting transform safely before clearing inline transform
            clearPanelTransformSafely();
            contentEl.style.pointerEvents = '';
            if (didFadeBackdrop && backdropEl) {
                backdropEl.style.opacity = '';
                backdropEl.style.animation = '';
            }
            didFadeBackdrop = false;
            currentTranslateY = 0;

            // 3. Clear transition on the next frame so zero stray reverse-transition or jump occurs
            cleanupRafId = requestAnimationFrame(() => {
                cleanupRafId = null;
                if (seq !== gestureSeq) return;
                contentEl.style.transition = '';
                if (backdropEl) {
                    backdropEl.style.transition = '';
                }
            });
        };

        activeTransitionHandler = finishSnap;
        contentEl.addEventListener('transitionend', finishSnap);
        cleanupTimer = setTimeout(() => finishSnap(), duration + 80);
    }

    function onPointerUp(e) {
        if (!isTracking || e.pointerId !== activePointerId) return;
        isTracking = false;
        activePointerId = null;
        startedOnInteractive = false;
        startedOnDragZone = false;

        try {
            contentEl.releasePointerCapture(e.pointerId);
        } catch (_) {}

        // If we didn't drag past touch-slop threshold, treat as normal button tap
        if (!isDragging) {
            contentEl.style.transition = '';
            contentEl.style.animation = '';
            if (didFadeBackdrop && backdropEl) {
                backdropEl.style.transition = '';
                backdropEl.style.opacity = '';
                backdropEl.style.animation = '';
            }
            didFadeBackdrop = false;
            return;
        }
        isDragging = false;

        // Auto-expiring timestamp check so a drag without a click never blocks future taps
        if (Math.abs(currentTranslateY) > 6) {
            suppressClickUntil = Date.now() + 150;
        }

        const sheetHeight = contentEl.offsetHeight || 320;
        const projectedDisplacement = project(velocityY, 0.998);
        const projectedRestingY = currentTranslateY + projectedDisplacement;

        // Dismissal decision: strictly requires downward displacement (currentTranslateY > 0)
        const isDownwardFlick = velocityY > 480 && currentTranslateY > 15;
        const isProjectedDismiss = projectedRestingY > sheetHeight * 0.35 && currentTranslateY > 20;
        const isDraggedFar = currentTranslateY > sheetHeight * 0.45;
        const shouldDismiss = currentTranslateY > 0 && (isDownwardFlick || isProjectedDismiss || isDraggedFar);

        const finalizeSheetDismiss = () => {
            modalContainer._sheetDismissedPendingClose = false;
            modalContainer.style.pointerEvents = '';
            if (document.activeElement instanceof HTMLElement && modalContainer.contains(document.activeElement)) {
                document.activeElement.blur();
            }
            modalContainer.classList.add('hidden');
            modalContainer.classList.remove('sheet-entrance-done');
            contentEl.style.transition = '';
            contentEl.style.transform = '';
            contentEl.style.animation = '';
            contentEl.style.pointerEvents = '';
            if (backdropEl) {
                backdropEl.style.transition = '';
                backdropEl.style.opacity = '';
                backdropEl.style.animation = '';
            }
            unlockBackgroundScroll(modalContainer);
        };

        const completeSwipeDismiss = () => {
            cancelPendingTransitions();
            isDismissing = false;
            didFadeBackdrop = false;
            currentTranslateY = 0;

            if (typeof onClose === 'function') {
                // Keep modalContainer un-hidden until onClose() -> closeModalWithAnimation() runs
                // (preserving hash/popstate modal-open checks like #history-actions), while keeping
                // the panel offscreen and non-interactive with zero visual flash.
                modalContainer._sheetDismissedPendingClose = true;
                modalContainer.style.pointerEvents = 'none';
                contentEl.style.animation = 'none';
                contentEl.style.transition = 'none';
                contentEl.style.transform = 'translateY(100%)';
                if (backdropEl) {
                    backdropEl.style.animation = 'none';
                    backdropEl.style.transition = 'none';
                    backdropEl.style.opacity = '0';
                }
                onClose();

                // If onClose() hid the modal directly without closeModalWithAnimation(), clean up now.
                if (modalContainer._sheetDismissedPendingClose && modalContainer.classList.contains('hidden')) {
                    finalizeSheetDismiss();
                    return;
                }
                // Safety fallback if an onClose() handler never invokes closeModalWithAnimation().
                if (modalContainer._sheetDismissedPendingClose) {
                    const pendingSeq = gestureSeq;
                    dismissFallbackTimer = setTimeout(() => {
                        dismissFallbackTimer = null;
                        if (pendingSeq !== gestureSeq || !modalContainer._sheetDismissedPendingClose) return;
                        finalizeSheetDismiss();
                    }, 120);
                }
            } else {
                finalizeSheetDismiss();
            }
        };

        if (shouldDismiss) {
            cancelPendingTransitions();
            const seq = gestureSeq;

            if (isReducedMotion()) {
                completeSwipeDismiss();
                return;
            }

            // ==============================================================
            // FLUID EXIT ANIMATION & TRANSITION (Smooth glide off-screen)
            // ==============================================================
            isDismissing = true;
            const remainingDistance = Math.max(0, sheetHeight - currentTranslateY);
            // Dynamic duration based on velocity, clamped between 220ms and 300ms
            const duration = Math.min(300, Math.max(220, Math.round(remainingDistance / (Math.max(velocityY, 500) / 350))));

            modalContainer.classList.add('sheet-entrance-done');
            contentEl.style.animation = 'none';
            contentEl.style.transition = `transform ${duration}ms cubic-bezier(0.16, 1, 0.3, 1)`;
            contentEl.style.transform = 'translateY(100%)';

            if (backdropEl) {
                backdropEl.style.animation = 'none';
                backdropEl.style.transition = `opacity ${duration}ms cubic-bezier(0.16, 1, 0.3, 1)`;
                backdropEl.style.opacity = '0';
            }

            const finishDismiss = (ev) => {
                if (seq !== gestureSeq) return;
                if (ev && ev.type === 'transitionend' && (ev.target !== contentEl || ev.propertyName !== 'transform')) return;
                completeSwipeDismiss();
            };

            activeTransitionHandler = finishDismiss;
            contentEl.addEventListener('transitionend', finishDismiss);
            cleanupTimer = setTimeout(() => finishDismiss(), duration + 80); // safety fallback timer
        } else {
            // ==============================================================
            // FLUID ELASTIC SNAP-BACK (Smooth spring back to rest position)
            // ==============================================================
            snapBack();
        }
    }

    function onTouchMove(e) {
        if (!isDragging && !(isTracking && startedOnDragZone)) return;
        if (e.cancelable) {
            e.preventDefault();
        }
    }

    contentEl.addEventListener('pointerdown', onPointerDown);
    contentEl.addEventListener('pointermove', onPointerMove);
    contentEl.addEventListener('pointerup', onPointerUp);
    contentEl.addEventListener('pointercancel', onPointerUp);
    contentEl.addEventListener('touchmove', onTouchMove, { passive: false });
}
