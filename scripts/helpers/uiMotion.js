/**
 * Nodal AI — Shared UI Micro-Interaction & Motion Helpers
 * Covers: sliding tab indicators, interruptible number counters,
 * directional slides, FLIP animated sorting, smooth collapsible cards,
 * SVG icon morphing, and animated undo restoration pulses.
 * All animations respect `html.reduce-motion` and OS `prefers-reduced-motion`.
 */

const activeCounterState = new WeakMap();
const activeSlideAnims = new WeakMap();
const activeCollapseAnims = new WeakMap();
const indicatorObservers = new WeakMap();
const morphTimers = new WeakMap();

export function isReducedMotionPreferred() {
    if (typeof document !== 'undefined' && document.documentElement?.classList?.contains('reduce-motion')) {
        return true;
    }
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }
    return false;
}

/**
 * 02. Sliding Tab Indicator
 * Positions a smooth sliding pill or underline indicator under the active tab button.
 * Snaps on first render; smoothly animates on subsequent tab changes & resizes.
 */
export function syncSlidingTabIndicator(containerEl, activeEl, { mode = 'underline', extraClass = '' } = {}) {
    if (!containerEl || !activeEl || typeof document === 'undefined') return;

    const cs = window.getComputedStyle(containerEl);
    if (cs.position === 'static') {
        containerEl.style.position = 'relative';
    }

    let indicator = containerEl.querySelector(':scope > .nodal-tab-indicator');
    const isInitial = !indicator;
    if (!indicator) {
        indicator = document.createElement('span');
        indicator.className = `nodal-tab-indicator nodal-tab-indicator--${mode}${extraClass ? ` ${extraClass}` : ''}`;
        indicator.setAttribute('aria-hidden', 'true');
        containerEl.prepend(indicator);
    }

    const updateRect = (instant = false) => {
        if (!activeEl.isConnected || activeEl.offsetWidth === 0) {
            indicator.style.opacity = '0';
            return;
        }
        const cRect = containerEl.getBoundingClientRect();
        const aRect = activeEl.getBoundingClientRect();
        const left = aRect.left - cRect.left + containerEl.scrollLeft;
        const top = aRect.top - cRect.top + containerEl.scrollTop;
        const width = aRect.width;
        const height = aRect.height;

        const noAnim = instant || isReducedMotionPreferred();
        if (noAnim) {
            indicator.style.transition = 'none';
        } else {
            indicator.style.transition = '';
        }

        indicator.style.opacity = '1';
        indicator.style.width = `${width}px`;
        if (mode === 'pill') {
            indicator.style.height = `${height}px`;
            indicator.style.transform = `translate3d(${left}px, ${top}px, 0)`;
        } else {
            indicator.style.transform = `translate3d(${left}px, 0, 0)`;
        }

        if (noAnim) {
            // Force style flush so subsequent moves animate cleanly
            void indicator.offsetWidth;
            indicator.style.transition = '';
        }
    };

    containerEl._nodalActiveTabEl = activeEl;
    updateRect(isInitial);

    if (!indicatorObservers.has(containerEl) && typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(() => {
            if (containerEl._nodalActiveTabEl) {
                syncSlidingTabIndicator(containerEl, containerEl._nodalActiveTabEl, { mode, extraClass });
            }
        });
        ro.observe(containerEl);
        indicatorObservers.set(containerEl, ro);
    }
}

/**
 * 03. Interruptible Animated Number Counter
 * Smoothly counts from the element's current live value to `targetValue` with ease-out cubic.
 */
export function animateNumberCounter(
    el,
    targetValue,
    { prefix = '', suffix = '', durationMs = 460, decimals = 0, formatLocale = false } = {}
) {
    if (!el) return;
    const numericTarget = Number(targetValue);
    if (!Number.isFinite(numericTarget)) {
        el.textContent = `${prefix}${targetValue}${suffix}`;
        return;
    }

    const formatVal = (val) => {
        const fixed = decimals > 0 ? Number(val.toFixed(decimals)) : Math.round(val);
        const body = formatLocale
            ? fixed.toLocaleString(undefined, decimals > 0 ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals } : undefined)
            : (decimals > 0 ? fixed.toFixed(decimals) : String(fixed));
        return `${prefix}${body}${suffix}`;
    };

    const prev = activeCounterState.get(el);
    if (prev?.rafId) {
        cancelAnimationFrame(prev.rafId);
    }

    if (isReducedMotionPreferred() || typeof requestAnimationFrame !== 'function') {
        activeCounterState.set(el, { rafId: null, value: numericTarget });
        el.textContent = formatVal(numericTarget);
        return;
    }

    const parsedCurrent = Number(String(el.textContent || '').replace(/[^0-9.-]/g, ''));
    const startValue = prev && Number.isFinite(prev.value)
        ? prev.value
        : (Number.isFinite(parsedCurrent) && String(el.textContent || '').trim() !== '' && String(el.textContent || '').trim() !== '—'
            ? parsedCurrent
            : 0);

    if (Math.abs(numericTarget - startValue) < 0.001) {
        activeCounterState.set(el, { rafId: null, value: numericTarget });
        el.textContent = formatVal(numericTarget);
        return;
    }

    const startTime = performance.now();
    const stateObj = { rafId: null, value: startValue };
    activeCounterState.set(el, stateObj);

    const step = (now) => {
        const elapsed = now - startTime;
        const t = Math.min(1, Math.max(0, elapsed / durationMs));
        const eased = 1 - Math.pow(1 - t, 3);
        const current = startValue + (numericTarget - startValue) * eased;
        stateObj.value = current;
        el.textContent = formatVal(current);
        if (t < 1) {
            stateObj.rafId = requestAnimationFrame(step);
        } else {
            stateObj.value = numericTarget;
            stateObj.rafId = null;
            el.textContent = formatVal(numericTarget);
        }
    };

    stateObj.rafId = requestAnimationFrame(step);
}

/**
 * 09. Directional Slide Transition (Interruptible WAAPI)
 * `direction === 'forward'` slides content in from the right; `'backward'` slides in from the left.
 */
export function triggerDirectionalSlide(el, direction = 'forward', { distancePx = 18, durationMs = 220 } = {}) {
    if (!el || isReducedMotionPreferred() || typeof el.animate !== 'function') return;

    const prevAnim = activeSlideAnims.get(el);
    if (prevAnim) {
        try { prevAnim.cancel(); } catch {}
    }

    const offset = direction === 'backward' ? -distancePx : distancePx;
    const anim = el.animate(
        [
            { opacity: 0.55, transform: `translate3d(${offset}px, 0, 0)` },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' }
        ],
        {
            duration: durationMs,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            fill: 'none'
        }
    );
    activeSlideAnims.set(el, anim);
    anim.onfinish = () => {
        if (activeSlideAnims.get(el) === anim) activeSlideAnims.delete(el);
    };
}

/**
 * 10. FLIP Animated Sorting / Filtering
 * Captures element positions before a DOM reorder, then smoothly animates moved items into place.
 */
export function captureFlipPositions(containerEl, itemSelector, keyAttr = 'data-flip-key') {
    const map = new Map();
    if (!containerEl || isReducedMotionPreferred()) return map;
    const nodes = containerEl.querySelectorAll(itemSelector);
    nodes.forEach((node) => {
        const key = node.getAttribute(keyAttr) || node.dataset?.flipKey || node.id;
        if (!key) return;
        const rect = node.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
            map.set(key, { left: rect.left, top: rect.top });
        }
    });
    return map;
}

export function playFlipAnimations(
    containerEl,
    itemSelector,
    prevRects,
    keyAttr = 'data-flip-key',
    { durationMs = 260 } = {}
) {
    if (!containerEl || !(prevRects instanceof Map) || prevRects.size === 0 || isReducedMotionPreferred()) return;
    const nodes = containerEl.querySelectorAll(itemSelector);
    nodes.forEach((node) => {
        if (typeof node.animate !== 'function') return;
        const key = node.getAttribute(keyAttr) || node.dataset?.flipKey || node.id;
        if (!key || !prevRects.has(key)) return;
        const prev = prevRects.get(key);
        const next = node.getBoundingClientRect();
        const dx = prev.left - next.left;
        const dy = prev.top - next.top;
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;

        node.animate(
            [
                { transform: `translate3d(${dx}px, ${dy}px, 0)` },
                { transform: 'translate3d(0, 0, 0)' }
            ],
            {
                duration: durationMs,
                easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
            }
        );
    });
}

/**
 * 04. Interruptible Collapsible Card / Accordion Toggle
 * Smoothly animates height + opacity while maintaining `.hidden` class semantics.
 */
export function animateCollapsibleSection(el, shouldOpen, { durationMs = 240 } = {}) {
    if (!el) return;
    const prevAnim = activeCollapseAnims.get(el);
    if (prevAnim) {
        try { prevAnim.cancel(); } catch {}
        activeCollapseAnims.delete(el);
    }

    if (isReducedMotionPreferred() || typeof el.animate !== 'function') {
        el.classList.toggle('hidden', !shouldOpen);
        el.style.height = '';
        el.style.overflow = '';
        return;
    }

    if (shouldOpen) {
        el.classList.remove('hidden');
        const targetHeight = el.scrollHeight;
        el.style.overflow = 'hidden';
        const anim = el.animate(
            [
                { height: '0px', opacity: 0 },
                { height: `${targetHeight}px`, opacity: 1 }
            ],
            { duration: durationMs, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
        );
        activeCollapseAnims.set(el, anim);
        anim.onfinish = () => {
            el.style.height = '';
            el.style.overflow = '';
            if (activeCollapseAnims.get(el) === anim) activeCollapseAnims.delete(el);
        };
    } else {
        const startHeight = el.scrollHeight;
        el.style.overflow = 'hidden';
        const anim = el.animate(
            [
                { height: `${startHeight}px`, opacity: 1 },
                { height: '0px', opacity: 0 }
            ],
            { duration: Math.round(durationMs * 0.85), easing: 'cubic-bezier(0.4, 0, 0.2, 1)' }
        );
        activeCollapseAnims.set(el, anim);
        anim.onfinish = () => {
            el.classList.add('hidden');
            el.style.height = '';
            el.style.overflow = '';
            if (activeCollapseAnims.get(el) === anim) activeCollapseAnims.delete(el);
        };
    }
}

/**
 * 07. SVG Icon Morph (Copy -> Checkmark)
 * Smoothly crossfades/scales a button's SVG icon to a checkmark and back.
 */
const CHECK_SVG_INNER = '<polyline points="20 6 9 17 4 12"></polyline>';

export function morphButtonIconToCheck(btn, durationMs = 1500) {
    if (!btn) return;
    const svg = btn.querySelector('svg');
    if (!svg) return;

    const existingTimer = morphTimers.get(btn);
    if (existingTimer) {
        clearTimeout(existingTimer);
    }

    if (!svg.dataset.origSvgHtml) {
        svg.dataset.origSvgHtml = svg.innerHTML;
    }

    svg.classList.add('nodal-icon-morph-svg', 'is-morphed-out');
    const applyCheck = () => {
        svg.innerHTML = CHECK_SVG_INNER;
        svg.classList.remove('is-morphed-out');
        svg.classList.add('is-morphed-in');
    };

    if (isReducedMotionPreferred()) {
        applyCheck();
    } else {
        setTimeout(applyCheck, 90);
    }

    const revertTimer = setTimeout(() => {
        if (!svg.isConnected) return;
        if (isReducedMotionPreferred()) {
            svg.innerHTML = svg.dataset.origSvgHtml || svg.innerHTML;
            svg.classList.remove('is-morphed-in', 'is-morphed-out');
            morphTimers.delete(btn);
            return;
        }
        svg.classList.add('is-morphed-out');
        setTimeout(() => {
            svg.innerHTML = svg.dataset.origSvgHtml || svg.innerHTML;
            svg.classList.remove('is-morphed-out', 'is-morphed-in');
            morphTimers.delete(btn);
        }, 90);
    }, durationMs);

    morphTimers.set(btn, revertTimer);
}

/**
 * 13. Animated Undo Restoration Highlight
 * Pulses restored list items smoothly so the user sees exactly where their item returned.
 */
export function pulseRestoredItem(el) {
    if (!el || isReducedMotionPreferred()) return;
    el.classList.remove('nodal-undo-restored');
    void el.offsetWidth;
    el.classList.add('nodal-undo-restored');
    setTimeout(() => el.classList.remove('nodal-undo-restored'), 850);
}

/**
 * 14. Animated Card Exit / Enter for Optimistic Deletion & Undo Restore
 * Uses existing WAAPI easing (`cubic-bezier(0.22, 1, 0.36, 1)`) and respects reduced-motion.
 */
export function animateCardExit(el, { durationMs = 180 } = {}) {
    if (!el || isReducedMotionPreferred() || typeof el.animate !== 'function') {
        return Promise.resolve();
    }
    el.style.pointerEvents = 'none';
    const anim = el.animate(
        [
            { opacity: 1, transform: 'scale(1) translateY(0)' },
            { opacity: 0, transform: 'scale(0.96) translateY(-4px)' }
        ],
        {
            duration: durationMs,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            fill: 'forwards'
        }
    );
    return Promise.race([
        anim.finished.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, durationMs + 60))
    ]);
}

export function animateCardEnter(el, { durationMs = 220 } = {}) {
    if (!el || isReducedMotionPreferred() || typeof el.animate !== 'function') return;
    el.animate(
        [
            { opacity: 0, transform: 'scale(0.97) translateY(6px)' },
            { opacity: 1, transform: 'scale(1) translateY(0)' }
        ],
        {
            duration: durationMs,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
        }
    );
}
