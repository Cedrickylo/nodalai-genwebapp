const scrollReactiveHeaderObservers = new Map();

function measureStickyTitleStack(header, options = {}) {
    if (!header) return;
    const stack = header.querySelector('.sticky-title-stack');
    const expandedEl = stack?.querySelector('.sticky-title-expanded');
    const compactEl = stack?.querySelector('.sticky-title-compact');
    if (!stack || !expandedEl || !compactEl) return;

    const isMobile = window.innerWidth <= 640;
    const isStuck = header.classList.contains('is-stuck');
    const isLiveHeader = header.classList.contains('live-sticky-header');
    const headerRect = header.getBoundingClientRect();

    const getSideWidth = (el) => {
        if (!el || el.classList.contains('header-spacer') || el.getAttribute('aria-hidden') === 'true') return 0;
        const cs = window.getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return 0;
        const intrinsicW = Math.max(el.scrollWidth || 0, el.getBoundingClientRect().width || 0);
        return intrinsicW > 0 ? Math.ceil(intrinsicW) + 4 : 0;
    };

    const computeSymmetricSide = (targetHeader, minSidePx = 40, minTitleWidth = (isMobile ? 110 : 120)) => {
        const targetRect = targetHeader.getBoundingClientRect();
        const headerStyle = window.getComputedStyle(targetHeader);
        const padX = (parseFloat(headerStyle.paddingLeft) || 0) + (parseFloat(headerStyle.paddingRight) || 0);
        const colGap = parseFloat(headerStyle.columnGap || headerStyle.gap) || 8;
        const innerWidth = targetRect.width - padX;
        if (innerWidth <= 0) return { side: minSidePx, rawSide: minSidePx, maxSafeSide: minSidePx, overflowsCenter: false };
        const leftEl = targetHeader.querySelector(':scope > :first-child:not(h2):not(.sticky-title-stack)');
        const rightEl = targetHeader.querySelector(':scope > :last-child:not(h2):not(.sticky-title-stack)');
        const rawSide = Math.ceil(Math.max(minSidePx, getSideWidth(leftEl), getSideWidth(rightEl)));
        const maxSafeSide = Math.max(0, Math.floor((innerWidth - 2 * colGap - minTitleWidth) / 2));
        return {
            side: Math.min(rawSide, maxSafeSide),
            rawSide,
            maxSafeSide,
            overflowsCenter: rawSide > maxSafeSide
        };
    };

    let expandedSide = null;
    let expandedOverflowsCenter = false;
    let compactHeight = 0;
    if (!options.skipSideMeasure && !isLiveHeader && headerRect.width >= 24) {
        const host = header.parentNode || document.body;
        let expandedMetrics;
        if (!isStuck && !header.classList.contains('header-stacked-rows') && !header.classList.contains('is-scrolled')) {
            expandedMetrics = computeSymmetricSide(header, 40, isMobile ? 110 : 120);
        } else {
            const sideProbe = header.cloneNode(true);
            sideProbe.classList.remove('header-stacked-rows', 'is-stuck', 'is-scrolled');
            sideProbe.style.cssText = `position:fixed;left:-9999px;top:0;width:${headerRect.width}px;height:auto;visibility:hidden;pointer-events:none;transition:none !important;`;
            host.appendChild(sideProbe);
            expandedMetrics = computeSymmetricSide(sideProbe, 40, isMobile ? 110 : 120);
            sideProbe.remove();
        }
        expandedSide = expandedMetrics.side;
        expandedOverflowsCenter = expandedMetrics.overflowsCenter;
        header.style.setProperty('--sticky-side-w', `${expandedSide}px`);

        const compactProbe = header.cloneNode(true);
        compactProbe.classList.remove('header-stacked-rows', 'is-scrolled');
        compactProbe.classList.add('is-stuck');
        compactProbe.style.cssText = `position:fixed;left:-9999px;top:0;width:${headerRect.width}px;height:auto;visibility:hidden;pointer-events:none;transition:none !important;`;
        host.appendChild(compactProbe);
        const compactMetrics = computeSymmetricSide(compactProbe, 40, isMobile ? 64 : 120);
        compactHeight = compactProbe.getBoundingClientRect().height || 0;
        compactProbe.remove();
        header.style.setProperty('--sticky-side-compact-w', `${compactMetrics.side}px`);
    }

    // Measure whether single-row wraps (>1 line on desktop, >2 lines on mobile) using an offscreen clone so the live header never flashes.
    // Never recalculate or strip .header-stacked-rows during vertical scroll or .is-stuck side-button transitions.
    if (!options.skipStackMeasure) {
        if (!isLiveHeader && headerRect.width >= 24) {
            let shouldStack = expandedOverflowsCenter;
            if (!shouldStack) {
                const probe = header.cloneNode(true);
                probe.classList.remove('header-stacked-rows', 'is-stuck', 'is-scrolled');
                probe.style.cssText = `position:fixed;left:-9999px;top:0;width:${headerRect.width}px;height:auto;visibility:hidden;pointer-events:none;transition:none !important;`;
                if (expandedSide !== null) {
                    probe.style.setProperty('--sticky-side-w', `${expandedSide}px`);
                }
                const host = header.parentNode || document.body;
                host.appendChild(probe);
                const probeExpanded = probe.querySelector('.sticky-title-expanded');
                if (probeExpanded) {
                    const pRect = probeExpanded.getBoundingClientRect();
                    if (pRect.width >= 12) {
                        const titleCs = window.getComputedStyle(probeExpanded);
                        const fontSize = parseFloat(titleCs.fontSize) || 16;
                        let lineHeight = parseFloat(titleCs.lineHeight);
                        if (!Number.isFinite(lineHeight) || lineHeight <= 0) {
                            lineHeight = fontSize * 1.25;
                        }
                        const renderedHeight = probeExpanded.scrollHeight || pRect.height;
                        const maxLinesThreshold = isMobile ? 2.2 : 1.25;
                        shouldStack = (renderedHeight / lineHeight) > maxLinesThreshold;
                    }
                }
                probe.remove();
            }
            header.classList.toggle('header-stacked-rows', shouldStack);
            if (compactHeight > 0) {
                let expandedHeight = 0;
                if (!isStuck) {
                    expandedHeight = header.getBoundingClientRect().height || 0;
                } else {
                    const heightProbe = header.cloneNode(true);
                    heightProbe.classList.remove('is-stuck', 'is-scrolled');
                    heightProbe.classList.toggle('header-stacked-rows', shouldStack);
                    heightProbe.style.cssText = `position:fixed;left:-9999px;top:0;width:${headerRect.width}px;height:auto;visibility:hidden;pointer-events:none;transition:none !important;`;
                    const host = header.parentNode || document.body;
                    host.appendChild(heightProbe);
                    expandedHeight = heightProbe.getBoundingClientRect().height || 0;
                    heightProbe.remove();
                }
                header._stickyHeightDelta = Math.max(0, Math.round(expandedHeight - compactHeight));
            }
        } else if (isLiveHeader) {
            header.classList.remove('header-stacked-rows');
            header._stickyHeightDelta = 0;
        }
    }

    if (headerRect.width > 0) {
        header._lastMeasuredWidth = Math.round(headerRect.width);
    }
}

function ensureStickyTitleCrossfade(header) {
    if (!header) return;
    let stack = header.querySelector('.sticky-title-stack');
    let expandedEl = stack ? stack.querySelector('.sticky-title-expanded') : header.querySelector('h2');
    if (!expandedEl) return;

    if (!stack) {
        stack = document.createElement('div');
        stack.className = 'sticky-title-stack';
        expandedEl.parentNode.insertBefore(stack, expandedEl);
        stack.appendChild(expandedEl);
    }

    expandedEl.classList.add('sticky-title-expanded');

    let compactEl = stack.querySelector('.sticky-title-compact');
    if (!compactEl) {
        compactEl = document.createElement('span');
        compactEl.className = 'sticky-title-compact';
        compactEl.setAttribute('aria-hidden', 'true');
        compactEl.textContent = expandedEl.textContent;
        stack.appendChild(compactEl);
    } else if (compactEl.textContent !== expandedEl.textContent) {
        compactEl.textContent = expandedEl.textContent;
    }

    const initialTitleText = expandedEl.textContent.trim();
    if (expandedEl.title !== initialTitleText) {
        expandedEl.title = initialTitleText;
    }

    measureStickyTitleStack(header);
    requestAnimationFrame(() => measureStickyTitleStack(header));
    setTimeout(() => measureStickyTitleStack(header), 80);

    if (!header._fontsReadyBound && typeof document !== 'undefined' && document.fonts?.ready) {
        header._fontsReadyBound = true;
        document.fonts.ready.then(() => {
            if (header.isConnected) measureStickyTitleStack(header);
        }).catch(() => {});
    }

    if (!header._titleObserver) {
        const titleObserver = new MutationObserver(() => {
            if (compactEl.textContent !== expandedEl.textContent) {
                compactEl.textContent = expandedEl.textContent;
            }
            const nextTitleText = expandedEl.textContent.trim();
            if (expandedEl.title !== nextTitleText) {
                expandedEl.title = nextTitleText;
            }
            measureStickyTitleStack(header);
        });
        titleObserver.observe(expandedEl, { childList: true, characterData: true, subtree: true });
        header._titleObserver = titleObserver;
    }

    if (!header._sideResizeObserver && typeof ResizeObserver !== 'undefined') {
        const sideResizeObserver = new ResizeObserver((entries) => {
            const headerEntry = entries.find((e) => e.target === header);
            if (!headerEntry) return;
            const nextW = Math.round(headerEntry.contentRect?.width || header.getBoundingClientRect().width);
            const widthChanged = typeof header._lastMeasuredWidth !== 'number' || Math.abs(nextW - header._lastMeasuredWidth) > 2;
            if (!widthChanged) return;
            measureStickyTitleStack(header);
        });
        sideResizeObserver.observe(header);
        header._sideResizeObserver = sideResizeObserver;
    }
}

export function setupScrollReactiveHeader(viewId) {
    const configMap = {
        'edit-quiz': {
            headerSelector: '#edit-quiz-sticky-header',
            sentinelId: 'edit-quiz-header-sentinel'
        },
        'history-fullscreen': {
            headerSelector: '#history-fullscreen-view .scroll-reactive-header',
            sentinelId: 'history-header-sentinel'
        },
        'history-search': {
            headerSelector: '#history-search-view .scroll-reactive-header',
            sentinelId: 'history-search-header-sentinel'
        },
        help: {
            headerSelector: '#help-view .scroll-reactive-header',
            sentinelId: 'help-header-sentinel'
        },
        about: {
            headerSelector: '#about-view .scroll-reactive-header',
            sentinelId: 'about-header-sentinel'
        },
        // --- NEW: Registers Account panel into the Intersection Observer system ---
        account: {
            headerSelector: '#account-view .scroll-reactive-header',
            sentinelId: 'account-header-sentinel'
        },
        statistics: {
            headerSelector: '#statistics-view .scroll-reactive-header',
            sentinelId: 'statistics-header-sentinel'
        },
        review: {
            headerSelector: '#review-view .scroll-reactive-header',
            sentinelId: 'review-header-sentinel'
        },
        downloads: {
            headerSelector: '#downloads-view .scroll-reactive-header',
            sentinelId: 'downloads-header-sentinel'
        },
        'live-hub': {
            headerSelector: '#live-hub-view .scroll-reactive-header',
            sentinelId: 'live-hub-header-sentinel'
        },
        'live-taken': {
            headerSelector: '#live-taken-view .scroll-reactive-header',
            sentinelId: 'live-taken-header-sentinel'
        },
        'live-hosted': {
            headerSelector: '#live-hosted-view .scroll-reactive-header',
            sentinelId: 'live-hosted-header-sentinel'
        },
        'whats-new': {
            headerSelector: '#whats-new-view .scroll-reactive-header',
            sentinelId: 'whats-new-header-sentinel'
        },
        'storage-breakdown': {
            headerSelector: '#storage-breakdown-view .scroll-reactive-header',
            sentinelId: 'storage-breakdown-header-sentinel'
        },
        live: {
            headerSelector: '#live-view .scroll-reactive-header',
            sentinelId: 'live-header-sentinel',
            noTitleShrink: true
        }
    };

    const config = configMap[viewId];
    if (!config) return;

    const header = document.querySelector(config.headerSelector);
    const sentinel = document.getElementById(config.sentinelId);
    if (!header || !sentinel) return;

    if (!config.noTitleShrink) {
        ensureStickyTitleCrossfade(header);
    }

    const existingCleanup = scrollReactiveHeaderObservers.get(viewId);
    if (existingCleanup) {
        if (typeof existingCleanup === 'function') {
            existingCleanup();
        } else if (existingCleanup.disconnect) {
            existingCleanup.disconnect();
        }
    }

    const getScrollTop = () => window.scrollY || document.documentElement.scrollTop || 0;
    const SCROLL_BG_ENTER_Y = 2;
    const SCROLL_BG_EXIT_Y = 1;
    const STICK_EXIT_Y = 12;
    const STICK_COOLDOWN_MS = 220;
    const MIN_OVERFLOW_TO_STICK = 64;
    const getStickEnterY = () => Math.max(64, (header._stickyHeightDelta || 0) + 24);

    // Reset stale compact/scrolled classes cleanly on route enter before evaluating scroll position
    const initialScrollTop = getScrollTop();
    if (viewId === 'live-taken' || viewId === 'live-hosted' || initialScrollTop <= STICK_EXIT_Y) {
        header.classList.remove('is-stuck');
    }
    if (viewId === 'live-taken' || viewId === 'live-hosted') {
        header.style.removeProperty('--sticky-side-w');
        header.style.removeProperty('--sticky-side-compact-w');
        measureStickyTitleStack(header);
    }

    let targetScrolled = (viewId === 'live-taken' || viewId === 'live-hosted')
        ? false
        : initialScrollTop > SCROLL_BG_ENTER_Y;
    header.classList.toggle('is-scrolled', targetScrolled);

    let targetStuck = header.classList.contains('is-stuck');
    let lastViewportWidth = window.innerWidth;
    let lastToggleAt = 0;
    let cooldownTimer = null;

    // Lightweight backdrop toggle (>2px / <=1px): zero layout change, independent of .is-stuck hysteresis
    const evaluateScrolledState = () => {
        if (document.documentElement.classList.contains('scroll-locked')) return;
        const scrollTop = getScrollTop();
        if (targetScrolled) {
            if (scrollTop <= SCROLL_BG_EXIT_Y) {
                targetScrolled = false;
                header.classList.remove('is-scrolled');
            }
        } else if (scrollTop > SCROLL_BG_ENTER_Y) {
            targetScrolled = true;
            header.classList.add('is-scrolled');
        }
    };

    const setStuck = (stuck) => {
        const nextStuck = Boolean(stuck);
        if (nextStuck === targetStuck) return;
        targetStuck = nextStuck;
        lastToggleAt = performance.now();
        header.classList.toggle('is-stuck', nextStuck);
    };

    // Single deterministic hysteresis + cooldown check prevents layout-shrink oscillation and opposing state flips
    const evaluateStuckState = () => {
        if (document.documentElement.classList.contains('scroll-locked')) return;
        const elapsed = performance.now() - lastToggleAt;
        if (lastToggleAt > 0 && elapsed < STICK_COOLDOWN_MS) {
            if (!cooldownTimer) {
                cooldownTimer = setTimeout(() => {
                    cooldownTimer = null;
                    evaluateStuckState();
                }, Math.ceil(STICK_COOLDOWN_MS - elapsed) + 8);
            }
            return;
        }

        const scrollTop = getScrollTop();
        if (targetStuck) {
            if (scrollTop <= STICK_EXIT_Y) {
                setStuck(false);
            }
            return;
        }

        const stickEnterY = getStickEnterY();
        const scrollHeight = document.documentElement.scrollHeight || document.body.scrollHeight || 0;
        const clientHeight = window.innerHeight || document.documentElement.clientHeight || 0;
        const maxScroll = Math.max(0, scrollHeight - clientHeight);
        if (scrollTop >= stickEnterY && maxScroll >= Math.max(MIN_OVERFLOW_TO_STICK, stickEnterY)) {
            setStuck(true);
        }
    };

    // Single source of truth: passive rAF-throttled scroll listener drives the deterministic evaluator
    let rafId = null;
    const onScroll = () => {
        if (document.documentElement.classList.contains('scroll-locked')) return;
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
            rafId = null;
            if (document.documentElement.classList.contains('scroll-locked')) return;
            evaluateScrolledState();
            evaluateStuckState();
        });
    };
    requestAnimationFrame(() => {
        evaluateScrolledState();
        evaluateStuckState();
    });

    const onResize = () => {
        const nextWidth = window.innerWidth;
        if (Math.abs(nextWidth - lastViewportWidth) <= 2) return;
        lastViewportWidth = nextWidth;
        header.style.removeProperty('--sticky-side-w');
        header.style.removeProperty('--sticky-side-compact-w');
        measureStickyTitleStack(header);
    };

    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize, { passive: true });

    const cleanup = () => {
        window.removeEventListener('scroll', onScroll);
        window.removeEventListener('resize', onResize);
        if (rafId) cancelAnimationFrame(rafId);
        if (cooldownTimer) {
            clearTimeout(cooldownTimer);
            cooldownTimer = null;
        }
    };

    scrollReactiveHeaderObservers.set(viewId, cleanup);
}

export function initMetadataAutoScroll(container = document) {
    if (!container) return;
    const root = typeof container.querySelectorAll === 'function' ? container : document;
    const cards = root.querySelectorAll('.quiz-marquee-card');
    const wrappers = root.querySelectorAll('.quiz-marquee-wrapper, .quiz-metadata-scroll-wrapper');
    if (!cards.length && !wrappers.length) return;

    const applyMeasure = () => {
        // Measure desktop action buttons against 45% of card width (55% text / 45% actions threshold) first
        cards.forEach((card) => {
            if (!card.isConnected) return;
            const actionsEl = card.querySelector('.quiz-card-desktop-actions');
            if (!actionsEl || actionsEl.offsetWidth === 0) return;

            let fullActionsWidth = Number(actionsEl.dataset?.fullActionsWidth) || 0;
            if (!fullActionsWidth) {
                const wasCompact = card.classList.contains('compact-card-actions');
                if (wasCompact) card.classList.remove('compact-card-actions');
                fullActionsWidth = actionsEl.getBoundingClientRect().width;
                if (fullActionsWidth > 0 && actionsEl.dataset) {
                    actionsEl.dataset.fullActionsWidth = String(Math.round(fullActionsWidth));
                }
            }
            const cardWidth = card.clientWidth;
            const shouldCompact = Boolean(cardWidth > 0 && fullActionsWidth > cardWidth * 0.45);
            card.classList.toggle('compact-card-actions', shouldCompact);
        });

        wrappers.forEach((wrapper) => {
            if (!wrapper.isConnected) return;
            const track = wrapper.querySelector('.quiz-marquee-track, .quiz-metadata-track');
            const firstContent = wrapper.querySelector('.quiz-marquee-text, .quiz-metadata-content');
            if (!track || !firstContent) return;

            if (wrapper._marqueeTimer) {
                clearTimeout(wrapper._marqueeTimer);
                wrapper._marqueeTimer = null;
            }
            track.classList.remove('is-scrolling');
            track.onanimationend = null;

            const isOverflowing = track.scrollWidth > track.clientWidth + 2;
            if (isOverflowing) {
                wrapper.classList.add('has-marquee');
                let dup = wrapper.querySelector('.quiz-marquee-duplicate, .quiz-metadata-duplicate');
                if (!dup) {
                    dup = document.createElement('span');
                    dup.className = 'quiz-marquee-duplicate quiz-metadata-content quiz-metadata-duplicate';
                    dup.setAttribute('aria-hidden', 'true');
                    track.appendChild(dup);
                }
                dup.textContent = firstContent.textContent;
                const scrollDistance = track.scrollWidth + 40;
                const duration = Math.max(6, Math.round(scrollDistance / 36));
                wrapper.style.setProperty('--marquee-duration', `${duration}s`);
            } else {
                wrapper.classList.remove('has-marquee');
                wrapper.querySelectorAll('.quiz-marquee-duplicate, .quiz-metadata-duplicate').forEach((el) => el.remove());
            }
        });
    };

    if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(applyMeasure);
    } else {
        applyMeasure();
    }
}

if (typeof window !== 'undefined') {
    let resizeTimer = null;
    window.addEventListener('resize', () => {
        if (resizeTimer) clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
            initMetadataAutoScroll();
        }, 200);
    }, { passive: true });
}
