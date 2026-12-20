import { elements, state } from '../state.js';
import { onViewChanged } from '../tutorial.js';
import { customConfirm, openModalWithAnimation, closeModalWithAnimation, unlockBackgroundScroll, getLockedScrollY, syncLockedScrollTarget, showToast } from './modals.js';
import { setupScrollReactiveHeader } from './stickyHeader.js';
import { initMobileKeyboardViewportTracker, syncMobileKeyboardViewport } from '../bottomSheet.js';
import { syncSlidingTabIndicator } from './uiMotion.js';

const routerBridges = {
    updateResumeButtonVisibility: () => {},
    navigateToShareStep: () => {},
    closeShareModal: () => {},
    openShareModal: async () => {},
    closeAiChoiceModal: () => {},
    closeAiPromptModal: () => {},
    closePasteJsonModal: () => {},
    openPasteJsonModal: () => {},
    closeImportChoiceModal: () => {},
    openImportChoiceModal: () => {},
    closeHistoryActionsModal: () => {},
    closeSharedQuizModal: () => {},
    closeImportedQuizModal: () => {},
    isCustomizingQuizGeneration: () => false,
    hasUnsavedChanges: () => false,
    openAccountAsModal: async () => {},
    openAccountAsView: async () => {},
    populateAccountData: async () => {},
    refreshHistory: () => {}
};

export function registerRouterBridges(bridges = {}) {
    for (const key of Object.keys(routerBridges)) {
        if (typeof bridges[key] === 'function') {
            routerBridges[key] = bridges[key];
        }
    }
}

const FLOATING_SEARCH_META = Object.freeze({
    'history-fullscreen': { label: 'Search quiz history...', title: 'Search Quiz History' },
    history: { label: 'Search quiz history...', title: 'Search Quiz History' },
    'live-taken': { label: 'Search taken live quizzes...', title: 'Search Taken Live Quizzes' },
    'live-hosted': { label: 'Search hosted live quizzes...', title: 'Search Hosted Live Quizzes' }
});

export function syncFloatingSearchTrigger(viewId = getActiveViewId()) {
    const floatingBtn = elements.historyFloatingSearchBtn || document.getElementById('history-floating-search-btn');
    if (!floatingBtn) return;
    const meta = FLOATING_SEARCH_META[viewId] || null;
    if (!meta) {
        floatingBtn.classList.add('hidden');
        return;
    }
    floatingBtn.classList.remove('hidden');
    floatingBtn.setAttribute('aria-label', meta.title);
    floatingBtn.setAttribute('title', meta.title);
    const labelEl = floatingBtn.querySelector('.history-floating-search-label');
    if (labelEl) {
        labelEl.textContent = meta.label;
    }
}

export function hashToSearchMode(hash) {
    const cleanHash = (hash || '').replace(/^#/, '').toLowerCase();
    if (cleanHash === 'live-taken-search') return 'live-taken';
    if (cleanHash === 'live-hosted-search') return 'live-hosted';
    return 'history';
}

export function resolveOriginNavKey(originView) {
    if (!originView) return null;
    if (originView === 'history-fullscreen' || originView === 'history') return 'history';
    if (originView === 'history-search') {
        return (state.searchMode === 'live-taken' || state.searchMode === 'live-hosted')
            ? 'live-hub'
            : 'history';
    }
    if (originView === 'downloads') return 'downloads';
    if (originView === 'live-hub' || originView === 'live-taken' || originView === 'live-hosted') return 'live-hub';
    if (originView === 'home' || originView === 'start') return 'home';
    return null;
}

export function updateNavHighlights(activeKey) {
    let resolvedKey = activeKey;
    if (state.isCustomizingHistory && state.customizeOriginView) {
        const originNavKey = resolveOriginNavKey(state.customizeOriginView);
        if (originNavKey) {
            resolvedKey = originNavKey;
        }
    }

    const searchNavKey = (state.searchMode === 'live-taken' || state.searchMode === 'live-hosted')
        ? 'live-hub'
        : 'history';
    const effectiveKey = (resolvedKey === 'statistics' || resolvedKey === 'review')
        ? (state.navRootOrigin || 'history')
        : (resolvedKey === 'history-search'
            ? searchNavKey
            : (resolvedKey === 'whats-new'
                ? 'help'
                : (resolvedKey === 'storage-breakdown' ? 'account' : resolvedKey)));

    // 1. Update Mobile Nav
    if (elements.mobileNavHomeBtn) {
        elements.mobileNavHomeBtn.classList.toggle('text-white', effectiveKey === 'home');
        elements.mobileNavHomeBtn.classList.toggle('bg-blue-600', effectiveKey === 'home');
        elements.mobileNavHomeBtn.classList.toggle('text-gray-300', effectiveKey !== 'home');
    }
    if (elements.mobileNavHistoryBtn) {
        elements.mobileNavHistoryBtn.classList.toggle('text-white', effectiveKey === 'history');
        elements.mobileNavHistoryBtn.classList.toggle('bg-blue-600', effectiveKey === 'history');
        elements.mobileNavHistoryBtn.classList.toggle('text-gray-300', effectiveKey !== 'history');
    }

    // --- NEW: Track if current layout is nested inside the Mobile Menu overlay drawer ---
    const isMenuPage = ['help', 'about', 'account', 'downloads', 'live-hub', 'whats-new'].includes(effectiveKey);
    if (elements.mobileNavMenuBtn) {
        elements.mobileNavMenuBtn.classList.toggle('text-white', isMenuPage);
        elements.mobileNavMenuBtn.classList.toggle('bg-blue-600', isMenuPage);
        elements.mobileNavMenuBtn.classList.toggle('text-gray-300', !isMenuPage);
    }

    // 1b. Sliding pill indicator behind the active mobile nav item
    const mobileNavEl = document.getElementById('mobile-bottom-nav');
    const activeMobileBtn = effectiveKey === 'home' ? elements.mobileNavHomeBtn
        : effectiveKey === 'history' ? elements.mobileNavHistoryBtn
        : isMenuPage ? elements.mobileNavMenuBtn : null;
    if (mobileNavEl && activeMobileBtn) {
        mobileNavEl.dataset.slidingTabs = 'true';
        syncSlidingTabIndicator(mobileNavEl, activeMobileBtn, { mode: 'pill' });
    }

    // --- NEW: Active context highlights directly on buttons inside the open Modal list ---
    if (elements.mobileMenuDownloadsBtn) {
        elements.mobileMenuDownloadsBtn.classList.toggle('text-white', effectiveKey === 'downloads');
        elements.mobileMenuDownloadsBtn.classList.toggle('bg-blue-600', effectiveKey === 'downloads');
        elements.mobileMenuDownloadsBtn.classList.toggle('bg-gray-700/30', effectiveKey !== 'downloads');
        elements.mobileMenuDownloadsBtn.classList.toggle('text-gray-300', effectiveKey !== 'downloads');
    }
    if (elements.mobileMenuLiveHubBtn) {
        elements.mobileMenuLiveHubBtn.classList.toggle('text-white', effectiveKey === 'live-hub');
        elements.mobileMenuLiveHubBtn.classList.toggle('bg-blue-600', effectiveKey === 'live-hub');
        elements.mobileMenuLiveHubBtn.classList.toggle('bg-gray-700/30', effectiveKey !== 'live-hub');
        elements.mobileMenuLiveHubBtn.classList.toggle('text-gray-300', effectiveKey !== 'live-hub');
    }
    if (elements.mobileMenuHelpBtn) {
        elements.mobileMenuHelpBtn.classList.toggle('text-white', effectiveKey === 'help');
        elements.mobileMenuHelpBtn.classList.toggle('bg-blue-600', effectiveKey === 'help');
        elements.mobileMenuHelpBtn.classList.toggle('bg-gray-700/30', effectiveKey !== 'help');
        elements.mobileMenuHelpBtn.classList.toggle('text-gray-300', effectiveKey !== 'help');
    }
    if (elements.mobileMenuAboutBtn) {
        elements.mobileMenuAboutBtn.classList.toggle('text-white', effectiveKey === 'about');
        elements.mobileMenuAboutBtn.classList.toggle('bg-blue-600', effectiveKey === 'about');
        elements.mobileMenuAboutBtn.classList.toggle('bg-gray-700/30', effectiveKey !== 'about');
        elements.mobileMenuAboutBtn.classList.toggle('text-gray-300', effectiveKey !== 'about');
    }
    if (elements.mobileMenuAccountBtn) {
        elements.mobileMenuAccountBtn.classList.toggle('text-white', effectiveKey === 'account');
        elements.mobileMenuAccountBtn.classList.toggle('bg-blue-600', effectiveKey === 'account');
        elements.mobileMenuAccountBtn.classList.toggle('bg-gray-700/30', effectiveKey !== 'account');
        elements.mobileMenuAccountBtn.classList.toggle('text-gray-300', effectiveKey !== 'account');
    }

    // 2. Update Desktop Nav
    const map = {
        home: elements.desktopNavHomeBtn,
        history: elements.desktopNavHistoryBtn,
        downloads: elements.desktopNavDownloadsBtn,
        'live-hub': elements.desktopNavLiveHubBtn,
        help: elements.desktopNavHelpBtn,
        about: elements.desktopNavAboutBtn,
        account: elements.desktopNavAccountBtn
    };

    Object.keys(map).forEach(key => {
        const btn = map[key];
        if (btn) {
            btn.classList.toggle('text-white', key === effectiveKey);
            btn.classList.toggle('bg-blue-600', key === effectiveKey);
            btn.classList.toggle('text-gray-300', key !== effectiveKey);
        }
    });
}

export function viewToHash(viewId) {
    switch (viewId) {
        case 'start': return '#home';
        case 'history-fullscreen': return '#history';
        case 'history-search':
            if (state.searchMode === 'live-taken') return '#live-taken-search';
            if (state.searchMode === 'live-hosted') return '#live-hosted-search';
            return '#history-search';
        case 'downloads': return '#downloads';
        case 'live-hub': return '#live-quizzes';
        case 'live-taken': return '#live-taken';
        case 'live-hosted': return '#live-hosted';
        case 'help': return '#help';
        case 'about': return '#about';
        case 'account': return '#account';
        case 'quiz': return '#quiz';
        case 'results': return '#results';
        case 'loading': return '#loading';
        case 'statistics': return '#statistics';
        case 'review': return '#review';
        case 'whats-new': return '#whats-new';
        case 'storage-breakdown': return '#storage-breakdown';
        case 'live': return '#live';
        default: return '#home';
    }
}

export function hashToView(hash) {
    const cleanHash = (hash || '').replace(/^#/, '').split('?')[0].toLowerCase();
    switch (cleanHash) {
        case 'home':
        case '': return 'start';
        case 'history': return 'history-fullscreen';
        case 'history-search':
        case 'live-taken-search':
        case 'live-hosted-search':
            return 'history-search';
        case 'downloads': return 'downloads';
        case 'live-quizzes':
        case 'live-hub': return 'live-hub';
        case 'live-taken': return 'live-taken';
        case 'live-hosted': return 'live-hosted';
        case 'help': return 'help';
        case 'about': return 'about';
        case 'account': return 'account';
        case 'quiz': return 'quiz';
        case 'results': return 'results';
        case 'loading': return 'loading';
        case 'statistics': return 'statistics';
        case 'review': return 'review';
        case 'whats-new': return 'whats-new';
        case 'storage-breakdown': return 'storage-breakdown';
        case 'account-deletion':
        case 'guardian-consent': return getActiveViewId() || 'start';
        case 'live': return 'live';
        case 'history-actions': return 'history-fullscreen';
        case 'offline-modal': return (getActiveViewId() === 'downloads' ? 'downloads' : 'history-fullscreen');
        case 'account-modal': return getActiveViewId() || 'start';
        case 'import-choice': return 'start';
        case 'imported-quiz': return 'start';
        default: return 'start';
    }
}

export const SUB_STATE_HASHES = [
    '#customize',
    '#edit',
    '#remedial-setup',
    '#import-choice',
    '#ai-choice',
    '#ai-prompt',
    '#paste-json',
    '#account-modal',
    '#share',
    '#share-config',
    '#share-live',
    '#share-manage',
    '#history-actions',
    '#shared-quiz',
    '#imported-quiz',
    '#offline-modal',
    '#migration-modal',
    '#migration-choice',
    '#migration-progress',
    '#migration-error',
    '#live-host-picker',
    '#live-reuse-choice',
    '#live-host-setup',
    '#live-join',
    '#live-leaderboard',
    '#live-qr'
];

export function pushSubState(hash, extraState = {}) {
    if (!SUB_STATE_HASHES.includes(hash)) return;
    state.activeSubState = hash;
    state.authorizedSubStates = state.authorizedSubStates || new Set();
    state.authorizedSubStates.add(hash);
    if (state.preModalScrollY === null || state.preModalScrollY === undefined) {
        const lockedY = getLockedScrollY();
        state.preModalScrollY = lockedY !== null ? lockedY : (window.scrollY || document.documentElement.scrollTop || 0);
    }
    if (window.location.hash !== hash) {
        window.history.pushState({
            view: getActiveViewId(),
            subState: hash,
            fromApp: true,
            preScrollY: state.preModalScrollY,
            ...extraState
        }, '', hash);
    }
}

export function replaceSubState(hash, extraState = {}) {
    if (!state.authorizedSubStates) {
        state.authorizedSubStates = new Set();
    }
    state.authorizedSubStates.add(hash);
    if (state.preModalScrollY === null || state.preModalScrollY === undefined) {
        const lockedY = getLockedScrollY();
        state.preModalScrollY = lockedY !== null ? lockedY : (window.scrollY || document.documentElement.scrollTop || 0);
    }
    window.history.replaceState({
        view: getActiveViewId(),
        subState: hash,
        fromApp: true,
        preScrollY: state.preModalScrollY,
        ...extraState
    }, '', hash);
}

export function clearSubState(hash) {
    if (state.authorizedSubStates) {
        state.authorizedSubStates.delete(hash);
    }
    if (state.activeSubState === hash) {
        state.activeSubState = null;
    }
}

export function isSubStateAuthorized(hash, eventState = null) {
    if (!SUB_STATE_HASHES.includes(hash)) return true;

    // In-session navigation generated by the app is always authorized
    if (eventState && (eventState.fromApp || eventState.subState === hash)) {
        return true;
    }
    if (state.authorizedSubStates && state.authorizedSubStates.has(hash)) {
        return true;
    }

    // Prerequisite context checks for privacy and state safety
    if (hash === '#remedial-setup') {
        return !!(state.incorrectQuestionsForRemedial && state.incorrectQuestionsForRemedial.length > 0) || !!state.currentQuizConfig?.isRemedial;
    }
    if (hash === '#customize') {
        return (state.currentFiles && state.currentFiles.length > 0) || (typeof state.fileContent === 'string' && state.fileContent.trim().length > 0);
    }
    if (hash === '#edit') {
        return !!state.isCustomizingHistory && !!state.customizingQuizData;
    }
    if (hash === '#ai-choice' || hash === '#ai-prompt') {
        return (state.currentFiles && state.currentFiles.length > 0) ||
            (typeof state.fileContent === 'string' && state.fileContent.trim().length > 0) ||
            (!!state.isCustomizingHistory && !!state.customizingQuizData) ||
            !!state.currentQuizConfig?.isRemedial ||
            !!(state.incorrectQuestionsForRemedial && state.incorrectQuestionsForRemedial.length > 0) ||
            !!state.currentQuizConfig;
    }
    if (hash === '#account-modal') {
        return true;
    }
    if (hash.startsWith('#share')) {
        return !!(state.currentShareQuizKey || eventState?.quizKey || state.lastHistoryMenuKey || state.currentStatsQuizKey);
    }
    if (hash === '#history-actions') {
        return !!(state.activeHistoryMenuKey || state.lastHistoryMenuKey || eventState?.quizKey || state.currentStatsQuizKey || sessionStorage.getItem('nodal_last_stats_key'));
    }
    if (hash === '#shared-quiz') {
        return elements.sharedQuizModal && !elements.sharedQuizModal.classList.contains('hidden');
    }
    if (hash === '#imported-quiz') {
        return !!(state.pendingImportedQuizKey || (elements.importedQuizModal && !elements.importedQuizModal.classList.contains('hidden')));
    }
    if (hash === '#offline-modal') {
        return !!(state.activeOfflineModalKey || eventState?.quizKey || state.lastHistoryMenuKey || state.currentStatsQuizKey);
    }
    if (hash.startsWith('#migration')) {
        return true;
    }
    if (
        hash === '#live-host-picker' ||
        hash === '#live-reuse-choice' ||
        hash === '#live-host-setup' ||
        hash === '#live-join' ||
        hash === '#live-leaderboard' ||
        hash === '#live-qr'
    ) {
        return Boolean(
            (eventState && (eventState.fromApp || eventState.subState === hash)) ||
            (state.authorizedSubStates && state.authorizedSubStates.has(hash))
        );
    }
    return true;
}

export function getActiveViewId() {
    for (const [id, el] of Object.entries(elements.views)) {
        if (el && el.classList.contains('active')) return id;
    }
    return 'start';
}

export function setLiveQuizNavLock(isLocked) {
    const locked = Boolean(isLocked);
    if (document.documentElement) {
        document.documentElement.classList.toggle('live-quiz-nav-locked', locked);
    }
    if (document.body) {
        document.body.classList.toggle('live-quiz-nav-locked', locked);
    }
    const sidebarBrand = document.querySelector('aside h2');
    if (sidebarBrand) {
        if (locked) {
            sidebarBrand.setAttribute('tabindex', '-1');
            sidebarBrand.setAttribute('aria-disabled', 'true');
        } else {
            sidebarBrand.removeAttribute('tabindex');
            sidebarBrand.removeAttribute('aria-disabled');
        }
    }
    if (locked) {
        // Auto-close any open mobile navigation drawer when locking
        const mobileMenu = elements.mobileMenuModal || document.getElementById('mobile-menu-modal');
        if (mobileMenu && !mobileMenu.classList.contains('hidden')) {
            closeModalWithAnimation(mobileMenu);
        }
    }
}

let lastNonSearchRoute = null;
let hasInitialViewShown = false;

export function getLastNonSearchRoute() {
    return lastNonSearchRoute ? { ...lastNonSearchRoute } : null;
}

export async function closeSearchToPreviousRoute() {
    const target = lastNonSearchRoute;
    lastNonSearchRoute = null;
    const targetViewId = (!target?.viewId || target.viewId === 'history-search') ? 'start' : target.viewId;
    const restoreScrollY = (typeof target?.scrollY === 'number' && Number.isFinite(target.scrollY))
        ? target.scrollY
        : null;

    if (
        window.history.length > 1 &&
        window.history.state?.view === 'history-search' &&
        window.history.state?.fromView === targetViewId
    ) {
        if (restoreScrollY !== null) {
            state.searchOriginView = targetViewId;
            state.searchOriginScrollY = restoreScrollY;
            state.historySearchOriginScrollY = restoreScrollY;
            if (targetViewId === 'live-taken' || targetViewId === 'live-hosted') {
                state._pendingLiveReturnScroll = { view: targetViewId, y: restoreScrollY };
            }
        }
        window.history.back();
        return;
    }

    if (targetViewId === 'live-taken' || targetViewId === 'live-hosted') {
        if (restoreScrollY !== null) {
            state._pendingLiveReturnScroll = { view: targetViewId, y: restoreScrollY };
        }
        window.history.replaceState({ view: targetViewId }, '', viewToHash(targetViewId));
        showView(targetViewId, false, { restoreScrollY });
        return;
    }

    if (targetViewId === 'history-fullscreen') {
        state.historyOrigin = 'nav';
        const { showAllHistoryFullScreen } = await import('../quiz/quizHistory.js');
        await showAllHistoryFullScreen(true, { resetPagination: false, restoreScrollY });
        return;
    }

    if (targetViewId === 'downloads') {
        const { renderDownloadsView } = await import('../quiz/quizOffline.js');
        showView('downloads', true, { restoreScrollY });
        renderDownloadsView(false, { restoreScrollY });
        return;
    }

    if (targetViewId === 'account') {
        await routerBridges.openAccountAsView(true);
        if (restoreScrollY !== null) {
            window.scrollTo({ top: restoreScrollY, behavior: 'instant' });
        }
        updateNavHighlights('account');
        return;
    }

    showView(targetViewId || 'start', true, { restoreScrollY });
}

const TOP_LEVEL_SCROLL_PRESERVED_VIEWS = new Set([
    'start',
    'history-fullscreen',
    'downloads',
    'live-hub',
    'about',
    'help',
    'whats-new'
]);
const viewScrollPositions = new Map();

export function showView(id, pushHash = true, options = {}) {
    const { restoreScrollY = null, resetScroll = false } = options || {};
    const hasExplicitRestore = typeof restoreScrollY === 'number' && Number.isFinite(restoreScrollY) && restoreScrollY >= 0;
    const previousViewId = getActiveViewId();

    // Save current top-level view scroll position before switching away
    if (previousViewId && previousViewId !== id && TOP_LEVEL_SCROLL_PRESERVED_VIEWS.has(previousViewId)) {
        const currentY = window.scrollY || document.documentElement.scrollTop || 0;
        if (Number.isFinite(currentY) && currentY >= 0) {
            viewScrollPositions.set(previousViewId, currentY);
        }
    }
    const savedViewScroll = (!hasExplicitRestore && !resetScroll && previousViewId !== id && TOP_LEVEL_SCROLL_PRESERVED_VIEWS.has(id))
        ? viewScrollPositions.get(id)
        : null;
    const effectiveRestoreScroll = hasExplicitRestore
        ? restoreScrollY
        : (typeof savedViewScroll === 'number' && Number.isFinite(savedViewScroll) && savedViewScroll >= 0 ? savedViewScroll : null);
    const hasRestoreScroll = effectiveRestoreScroll !== null;

    const isSearchSubflowSource = previousViewId === 'history-search' || previousViewId === 'statistics' || previousViewId === 'review';
    if (hasInitialViewShown && id === 'history-search' && !isSearchSubflowSource) {
        const savedScroll = typeof state.searchOriginScrollY === 'number' && Number.isFinite(state.searchOriginScrollY)
            ? state.searchOriginScrollY
            : (window.scrollY || document.documentElement.scrollTop || 0);
        lastNonSearchRoute = {
            viewId: previousViewId || 'start',
            hash: viewToHash(previousViewId || 'start'),
            scrollY: savedScroll
        };
    }
    hasInitialViewShown = true;

    // 1. Switch the visible page
    if (elements.historyActionsModal?.classList?.contains('is-desktop-popover') && !elements.historyActionsModal.classList.contains('hidden')) {
        routerBridges.closeHistoryActionsModal(true, false, { immediate: true });
    }
    Object.values(elements.views).forEach(v => { if (v) v.classList.remove('active'); });
    if (elements.views[id]) elements.views[id].classList.add('active');

    const isSearchSubflowView = id === 'history-search' || id === 'statistics' || id === 'review' || (id === 'start' && state.isCustomizingHistory);
    if (!isSearchSubflowView && (previousViewId === 'history-search' || previousViewId === 'statistics' || previousViewId === 'review')) {
        import('../quiz/quizHistorySearch.js').then((m) => m.resetHistorySearchState?.()).catch(() => {});
    }

    // 2. Hide navigation during active Quiz / active live quiz session / review opened from results / mobile search view
    if (id !== 'review') {
        state.reviewOpenedFromResults = false;
    } else if (typeof options?.fromResults === 'boolean') {
        state.reviewOpenedFromResults = options.fromResults;
    }
    const isReviewFromResults = id === 'review' && state.reviewOpenedFromResults === true;
    if (id === 'quiz' || id === 'results' || id === 'loading' || isReviewFromResults) {
        document.body.classList.add('quiz-active');
    } else {
        document.body.classList.remove('quiz-active');
        state.preQuizHash = viewToHash(id);
        try { sessionStorage.setItem('nodal_pre_quiz_hash', state.preQuizHash); } catch(e) {}
    }
    const isSearchView = id === 'history-search';
    document.body.classList.toggle('search-view-active', isSearchView);
    if (!isSearchView) {
        const activeEl = document.activeElement;
        if (activeEl instanceof HTMLElement && activeEl.closest('#history-search-view')) {
            activeEl.blur();
        }
        syncMobileKeyboardViewport();
    }
    setLiveQuizNavLock(id === 'live');

    // 3. Restore explicit/saved top-level scroll position, or reset to top for fresh task views
    state.preModalScrollY = null;
    const targetTop = hasRestoreScroll ? effectiveRestoreScroll : 0;
    syncLockedScrollTarget(targetTop);
    window.scrollTo({ top: targetTop, left: 0, behavior: 'instant' });
    document.documentElement.scrollTop = targetTop;
    document.body.scrollTop = targetTop;
    if (elements.views[id] && !hasRestoreScroll) {
        elements.views[id].scrollTop = 0;
    }
    requestAnimationFrame(() => {
        window.scrollTo({ top: targetTop, left: 0, behavior: 'instant' });
        document.documentElement.scrollTop = targetTop;
        document.body.scrollTop = targetTop;
        if (elements.views[id] && !hasRestoreScroll) {
            elements.views[id].scrollTop = 0;
        }
    });

    if (id !== 'start' || !state.isCustomizingHistory) {
        if (state.customizeOriginView) {
            state.customizeOriginView = null;
        }
    }

    // 4. Automatically highlight the correct nav button!
    let navKey = id;
    if (id === 'start') {
        navKey = 'home';
        routerBridges.updateResumeButtonVisibility();
    }
    if (id === 'history-fullscreen') navKey = 'history';
    if (id === 'history-search') {
        navKey = (state.searchMode === 'live-taken' || state.searchMode === 'live-hosted') ? 'live-hub' : 'history';
    }
    if (id === 'live-taken' || id === 'live-hosted') navKey = 'live-hub';
    if (id === 'whats-new') navKey = 'help';
    if (id === 'storage-breakdown') navKey = 'account';
    if (id === 'statistics' || id === 'review') {
        navKey = state.navRootOrigin || 'history';
    }
    updateNavHighlights(navKey);

    setupScrollReactiveHeader(id);
    if (id === 'start' && state.isCustomizingHistory) {
        setupScrollReactiveHeader('edit-quiz');
    }

    syncFloatingSearchTrigger(id);

    // 4. Update URL hash if requested and differs
    if (pushHash) {
        const targetHash = viewToHash(id);
        if (window.location.hash !== targetHash) {
            const historyState = id === 'history-search'
                ? { view: id, mode: state.searchMode || 'history', fromView: previousViewId || null }
                : { view: id, fromView: previousViewId || null };
            window.history.pushState(historyState, '', targetHash);
        }
    }

    if (id === 'live-hub') {
        import('../liveMultiplayer.js').then((m) => {
            m.syncLiveOfflineOverlays?.();
            return m.renderLiveHubView?.();
        }).catch(() => {});
    } else if (id === 'live-taken') {
        import('../liveMultiplayer.js').then((m) => {
            m.syncLiveOfflineOverlays?.();
            return m.renderLiveTakenView?.();
        }).catch(() => {});
    } else if (id === 'live-hosted') {
        import('../liveMultiplayer.js').then((m) => {
            m.syncLiveOfflineOverlays?.();
            return m.renderLiveHostedView?.();
        }).catch(() => {});
    } else if (id === 'live') {
        import('../liveMultiplayer.js').then((m) => {
            m.syncLiveOfflineOverlays?.();
        }).catch(() => {});
    }

    onViewChanged(id);
}

let isPopStateHandling = false;

export async function handlePopState(event) {
    if (isPopStateHandling) return;
    isPopStateHandling = true;

    try {
        const targetHash = window.location.hash || '#home';
        const targetViewId = hashToView(targetHash);
        const currentViewId = getActiveViewId();

        // 0. DIRECT URL ACCESS GUARD
        // Privacy & integrity check: disallow opening sub-states/modals by typing the # tag directly in address bar
        if (SUB_STATE_HASHES.includes(targetHash) && !isSubStateAuthorized(targetHash, event.state)) {
            console.warn(`[Router] Direct manual access to ${targetHash} blocked for privacy/safety. Redirecting to #home.`);
            window.history.replaceState({ view: 'start' }, '', '#home');
            showView('start', false);
            return;
        }

        // 1. Check open Confirm / Unanswered Modals
        if (elements.confirmModal && !elements.confirmModal.classList.contains('hidden')) {
            window.history.pushState(event.state || { view: currentViewId }, '', window.location.hash);
            elements.cancelConfirmBtn?.click();
            return;
        }
        if (elements.unansweredModal && !elements.unansweredModal.classList.contains('hidden')) {
            window.history.pushState(event.state || { view: currentViewId }, '', window.location.hash);
            closeModalWithAnimation(elements.unansweredModal);
            return;
        }
        const deletionActionModal = document.getElementById('account-deletion-action-modal');
        if (deletionActionModal && !deletionActionModal.classList.contains('hidden')) {
            window.history.pushState(event.state || { view: currentViewId }, '', window.location.hash);
            const { closeAccountDeletionActionModal } = await import('./accountUi.js');
            closeAccountDeletionActionModal();
            return;
        }
        const guardianConsentModal = document.getElementById('guardian-consent-modal');
        if (guardianConsentModal && !guardianConsentModal.classList.contains('hidden')) {
            window.history.pushState(event.state || { view: currentViewId }, '', window.location.hash);
            const { closeGuardianConsentModal } = await import('./accountUi.js');
            closeGuardianConsentModal();
            return;
        }
        const guestAgeGateModal = document.getElementById('guest-age-gate-modal');
        if (guestAgeGateModal && !guestAgeGateModal.classList.contains('hidden')) {
            window.history.pushState(event.state || { view: currentViewId }, '', window.location.hash);
            const { closeGuestAgeGateModal } = await import('./accountUi.js');
            closeGuestAgeGateModal();
            return;
        }

        // 1b. Live Quiz Popup Modals Dismiss
        const openLiveModalIds = [
            'live-host-picker-modal',
            'live-reuse-choice-modal',
            'live-host-setup-modal',
            'live-join-modal',
            'live-leaderboard-modal',
            'live-qr-modal'
        ];
        const hasOpenLiveModal = openLiveModalIds.some((modalId) => {
            const modalEl = document.getElementById(modalId);
            return modalEl && !modalEl.classList.contains('hidden');
        });
        if (hasOpenLiveModal) {
            const liveHashes = [
                '#live-host-picker',
                '#live-reuse-choice',
                '#live-host-setup',
                '#live-join',
                '#live-leaderboard',
                '#live-qr'
            ];
            const { closeLiveModalsOnPopState, syncLiveModalForHash } = await import('../liveMultiplayer.js');
            if (liveHashes.includes(targetHash)) {
                closeLiveModalsOnPopState?.(targetHash);
                if (syncLiveModalForHash?.(targetHash)) {
                    return;
                }
            } else {
                const savedY = state.preModalScrollY ?? event.state?.preScrollY ?? null;
                state.preModalScrollY = null;
                const viewHash = viewToHash(currentViewId);
                const isReturningToLiveList = targetHash === viewHash || targetHash === '#live-taken' || targetHash === '#live-hosted' || targetHash === '#live-quizzes';
                if (isReturningToLiveList && targetViewId !== currentViewId) {
                    showView(targetViewId, false);
                }
                closeLiveModalsOnPopState?.(targetHash, () => {
                    if (isReturningToLiveList && typeof savedY === 'number' && Number.isFinite(savedY)) {
                        window.scrollTo({ top: savedY, behavior: 'instant' });
                        requestAnimationFrame(() => window.scrollTo({ top: savedY, behavior: 'instant' }));
                    }
                });
                if (isReturningToLiveList) {
                    return;
                }
            }
        }

        // 2. Share Modal Sub-Steps & Dismiss
        const shareModal = document.getElementById('share-modal');
        if (shareModal && !shareModal.classList.contains('hidden')) {
            if (targetHash === '#share-config' || targetHash === '#share-manage' || targetHash === '#share-live') {
                const step = targetHash === '#share-config' ? 'config' : 'manage';
                routerBridges.navigateToShareStep(step, false);
                return;
            } else if (targetHash === '#share') {
                routerBridges.navigateToShareStep('menu', false);
                return;
            } else {
                routerBridges.closeShareModal(true);
            }
        }

        // 2c. AI Choice Modal Dismiss
        if (elements.aiChoiceModal && !elements.aiChoiceModal.classList.contains('hidden')) {
            if (targetHash !== '#ai-choice') {
                routerBridges.closeAiChoiceModal(true);
                if (targetHash === '#remedial-setup') {
                    const { openRemedialSetupModal } = await import('../quiz/quizResults.js');
                    openRemedialSetupModal(false, true);
                    return;
                }
                if (targetHash === '#customize' || targetHash === '#edit') {
                    return;
                }
            }
        }

        // 2d. Remedial Setup Modal Dismiss
        const remedialModal = elements.remedialSetupModal || document.getElementById('remedial-setup-modal');
        if (remedialModal && !remedialModal.classList.contains('hidden')) {
            if (targetHash !== '#remedial-setup') {
                const savedY = state.preModalScrollY ?? event.state?.preScrollY ?? null;
                state.preModalScrollY = null;
                const { closeRemedialSetupModal } = await import('../quiz/quizResults.js');
                closeRemedialSetupModal(true);
                if (targetHash === '#results' || targetViewId === currentViewId) {
                    if (typeof savedY === 'number' && Number.isFinite(savedY)) {
                        window.scrollTo({ top: savedY, behavior: 'instant' });
                        requestAnimationFrame(() => window.scrollTo({ top: savedY, behavior: 'instant' }));
                    }
                    return;
                }
            }
        }

        // 3. AI Prompt Modal Dismiss
        if (elements.aiPromptModal && !elements.aiPromptModal.classList.contains('hidden')) {
            if (targetHash !== '#ai-prompt') {
                routerBridges.closeAiPromptModal(true);
                if (targetHash === '#remedial-setup') {
                    const { openRemedialSetupModal } = await import('../quiz/quizResults.js');
                    openRemedialSetupModal(false, true);
                    return;
                }
                if (targetHash === '#customize' || targetHash === '#edit') {
                    return;
                }
                if (targetHash === '#ai-choice') {
                    if (elements.aiChoiceModal) openModalWithAnimation(elements.aiChoiceModal);
                    return;
                }
            }
        }

        // 3b. Paste JSON Modal Dismiss
        if (elements.pasteJsonModal && !elements.pasteJsonModal.classList.contains('hidden')) {
            if (targetHash !== '#paste-json') {
                routerBridges.closePasteJsonModal(true);
                if (targetHash === '#customize' || targetHash === '#edit') {
                    return;
                }
            }
        }

        // 3c. Import Choice Modal Dismiss
        if (elements.importChoiceModal && !elements.importChoiceModal.classList.contains('hidden')) {
            if (targetHash !== '#import-choice') {
                routerBridges.closeImportChoiceModal(true);
                if (targetHash === '#customize' || targetHash === '#edit' || targetHash === '#paste-json') {
                    return;
                }
            }
        }

        // 4. Account Modal Overlay Dismiss
        if (elements.accountModalOverlay && !elements.accountModalOverlay.classList.contains('hidden')) {
            if (targetHash !== '#account-modal') {
                closeModalWithAnimation(elements.accountModalOverlay);
                clearSubState('#account-modal');
                if (targetViewId === currentViewId || targetHash === '#home') {
                    state.preModalScrollY = null;
                    return;
                }
            }
        }

        // 5. Mobile Menu Dismiss
        if (elements.mobileMenuModal && !elements.mobileMenuModal.classList.contains('hidden')) {
            closeModalWithAnimation(elements.mobileMenuModal);
        }

        // 5a. History Actions Submenu Modal Dismiss
        const isHistoryActionsOpen = Boolean(
            elements.historyActionsModal && !elements.historyActionsModal.classList.contains('hidden')
        );
        if ((isHistoryActionsOpen || state.activeSubState === '#history-actions') && targetHash !== '#history-actions') {
            if (isHistoryActionsOpen) {
                routerBridges.closeHistoryActionsModal(true, false);
            } else {
                clearSubState('#history-actions');
            }
            const returnView = event.state?.view || state.historyMenuOriginView || hashToView(targetHash);
            const switchedView = Boolean(returnView && currentViewId !== returnView);
            if (switchedView) {
                const scrollY = state.historyMenuPreScrollY ?? state.preModalScrollY ?? event.state?.preScrollY;
                showView(returnView, false, { restoreScrollY: typeof scrollY === 'number' ? scrollY : null });
                if (scrollY !== null && scrollY !== undefined) {
                    syncLockedScrollTarget(scrollY);
                    window.scrollTo({ top: scrollY, behavior: 'instant' });
                    requestAnimationFrame(() => {
                        window.scrollTo({ top: scrollY, behavior: 'instant' });
                    });
                }
            }
            state.historyMenuPreScrollY = null;
            state.preModalScrollY = null;
            return;
        }

        // 5b. Shared Quiz Action Modal Dismiss
        if (elements.sharedQuizModal && !elements.sharedQuizModal.classList.contains('hidden')) {
            if (targetHash !== '#shared-quiz') {
                routerBridges.closeSharedQuizModal(true);
                if (targetHash === '#home') {
                    if (currentViewId !== 'start') showView('start', false);
                    return;
                }
            }
        }

        // 5e. Imported Quiz Action Modal Dismiss
        if (elements.importedQuizModal && !elements.importedQuizModal.classList.contains('hidden')) {
            if (targetHash !== '#imported-quiz') {
                routerBridges.closeImportedQuizModal(true);
                if (targetHash === '#home') {
                    if (currentViewId !== 'start') showView('start', false);
                    return;
                }
            }
        }

        // 5c. Offline Download Modal Dismiss
        if (elements.offlineModal && !elements.offlineModal.classList.contains('hidden')) {
            if (targetHash !== '#offline-modal') {
                const { closeOfflineModal } = await import('../quiz/quizOffline.js');
                closeOfflineModal(true);
            }
        }

        // 5d. Migration Modal Dismiss
        const migrationModal = document.getElementById('migration-modal');
        if (migrationModal && !migrationModal.classList.contains('hidden')) {
            if (targetHash !== '#migration-modal' && targetHash !== '#migration-choice' && targetHash !== '#migration-progress') {
                const { closeMigrationModal } = await import('../quiz/quizMigration.js');
                closeMigrationModal(true);
                return;
            }
        }

        // 5e. Migration Error Modal Dismiss
        const migrationErrorModal = document.getElementById('migration-error-modal');
        if (migrationErrorModal && !migrationErrorModal.classList.contains('hidden')) {
            if (targetHash !== '#migration-error') {
                const { closeMigrationErrorModal } = await import('../quiz/quizMigration.js');
                closeMigrationErrorModal(true);
            }
        }

        // 5g. Post-Quiz Navigation Guard:
        // Case 1: Browser Back button pressed while viewing quiz results
        if (currentViewId === 'results') {
            if (targetHash !== '#results' && targetHash !== '#remedial-setup') {
                const redirectHash = state.preQuizHash || sessionStorage.getItem('nodal_pre_quiz_hash') || '#home';
                console.log(`[Router] Back navigation from results view. Redirecting to pre-quiz page: ${redirectHash}`);
                window.history.replaceState({ view: hashToView(redirectHash) }, '', redirectHash);
                await restoreRouteFromHash(redirectHash);
                return;
            }
        }

        // Case 2: Block entering or returning to #quiz or #loading once a quiz has completed
        if (state.isQuizCompleted && (targetHash === '#quiz' || targetHash === '#loading' || targetViewId === 'quiz')) {
            const redirectHash = state.preQuizHash || sessionStorage.getItem('nodal_pre_quiz_hash') || '#home';
            console.log(`[Router] Access to ${targetHash} blocked after quiz completion. Redirecting to ${redirectHash}`);
            window.history.replaceState({ view: hashToView(redirectHash) }, '', redirectHash);
            await restoreRouteFromHash(redirectHash);
            return;
        }

        // 6. Active Quiz (#quiz) - Prompt before leaving
        if (currentViewId === 'quiz') {
            window.history.pushState({ view: 'quiz' }, '', '#quiz');
            const shouldExit = await customConfirm('Save progress and return to the home screen?', 'Return Home', 'Save & Exit', 'Cancel');
            if (shouldExit) {
                const { saveAndGoHome } = await import('../quiz/quizUtils.js');
                saveAndGoHome();
            }
            return;
        }

        // 6b. Quiz Generation in Progress (#loading) - Prompt before aborting
        if (currentViewId === 'loading') {
            window.history.pushState({ view: 'loading' }, '', '#loading');
            const shouldCancel = await customConfirm(
                'Quiz generation is currently in progress. Do you want to cancel and return to the home screen?',
                'Cancel Quiz Generation',
                'Yes, Cancel',
                'Keep Generating',
                true
            );
            if (shouldCancel) {
                const { cancelNodalAiGeneration } = await import('../quiz/quizGeneration.js');
                cancelNodalAiGeneration();
            }
            return;
        }

        // 7. Document Upload Customization Screen (#customize)
        const isCustomizingDocs = routerBridges.isCustomizingQuizGeneration();
        if (isCustomizingDocs) {
            if (targetHash !== '#customize') {
                window.history.pushState({ view: 'start', subState: '#customize', fromApp: true }, '', '#customize');
                const confirmed = await customConfirm(
                    'You are currently customizing quiz generation. Leaving this page will cancel your current quiz setup and clear your selected documents.\n\nDo you want to stay or cancel generation?',
                    'Customizing Quiz Generation',
                    'Cancel Generation',
                    'Stay',
                    true
                );
                if (confirmed) {
                    clearSubState('#customize');
                    const { resetApp } = await import('../quiz/quizUtils.js');
                    resetApp(true);
                    window.history.replaceState({ view: 'start' }, '', '#home');
                    showToast('Quiz generation cancelled.', 2000, 'neutral');
                }
                return;
            }
        }

        // 8. History Quiz Edit Mode (#edit)
        const isCustomizingHist = (currentViewId === 'start') && (
            (state.activeSubState === '#edit') || state.isCustomizingHistory
        );
        if (isCustomizingHist) {
            if (targetHash !== '#edit') {
                window.history.pushState({ view: 'start', subState: '#edit', fromApp: true }, '', '#edit');
                if (routerBridges.hasUnsavedChanges()) {
                    const wantsToSave = await customConfirm(
                        'You have unsaved changes! Do you want to save them before exiting?',
                        'Unsaved Changes',
                        'Save Changes',
                        'Discard',
                        false,
                        { mobileSheet: true, dismissValue: null }
                    );
                    if (wantsToSave === null) {
                        return;
                    }
                    if (wantsToSave) {
                        const { handleQuizGeneration } = await import('../quiz/quizGeneration.js');
                        handleQuizGeneration(false, true);
                        return;
                    }
                }
                const originView = state.customizeOriginView || state.editOriginView;
                const originScrollY = typeof state.customizeOriginScrollY === 'number'
                    ? state.customizeOriginScrollY
                    : (typeof state.editOriginScrollY === 'number' ? state.editOriginScrollY : 0);
                state.customizeOriginView = null;
                state.customizeOriginScrollY = 0;
                clearSubState('#edit');
                const { resetApp } = await import('../quiz/quizUtils.js');
                resetApp(true, { skipShowStart: true });
                if (originView === 'history-fullscreen') {
                    const { showAllHistoryFullScreen } = await import('../quiz/quizHistory.js');
                    window.history.replaceState({ view: 'history-fullscreen' }, '', '#history');
                    await showAllHistoryFullScreen(false, { resetPagination: false, restoreScrollY: originScrollY });
                    updateNavHighlights('history');
                } else if (originView === 'history-search') {
                    const { renderHistorySearchResults } = await import('../quiz/quizHistorySearch.js');
                    const searchHash = viewToHash('history-search');
                    window.history.replaceState({ view: 'history-search', mode: state.searchMode || 'history' }, '', searchHash);
                    showView('history-search', false, { restoreScrollY: originScrollY });
                    renderHistorySearchResults();
                    updateNavHighlights((state.searchMode === 'live-taken' || state.searchMode === 'live-hosted') ? 'live-hub' : 'history');
                } else if (originView === 'downloads') {
                    const { renderDownloadsView } = await import('../quiz/quizOffline.js');
                    window.history.replaceState({ view: 'downloads' }, '', '#downloads');
                    renderDownloadsView(false, { restoreScrollY: originScrollY });
                    updateNavHighlights('downloads');
                } else if (originView === 'live-hub' || originView === 'live-taken' || originView === 'live-hosted') {
                    window.history.replaceState({ view: originView }, '', viewToHash(originView));
                    showView(originView, false, { restoreScrollY: originScrollY });
                    updateNavHighlights('live-hub');
                } else {
                    window.history.replaceState({ view: 'start' }, '', '#home');
                    showView('start', false, { restoreScrollY: originScrollY });
                    updateNavHighlights('home');
                }
                showToast('Customization closed.', 2000, 'info');
                return;
            }
        }

        // 9. Modals when popping back: Options modal is NEVER re-opened on back navigation
        if (targetHash === '#history-actions') {
            if (elements.historyActionsModal) {
                elements.historyActionsModal.classList.add('hidden');
                elements.historyActionsModal.classList.remove('modal-closing');
                unlockBackgroundScroll(elements.historyActionsModal);
            }
            clearSubState('#history-actions');

            const originView = event.state?.view || state.historyMenuOriginView || (state.historyMenuOriginHash === '#downloads' ? 'downloads' : (state.historyMenuOriginHash === '#home' ? 'start' : 'history-fullscreen'));
            const originHash = state.historyMenuOriginHash || (originView === 'history-search' ? viewToHash('history-search') : (originView === 'downloads' ? '#downloads' : (originView === 'start' ? '#home' : '#history')));

            const scrollY = state.historyMenuPreScrollY ?? state.preModalScrollY ?? event.state?.preScrollY;
            const restoreOpt = typeof scrollY === 'number' ? { restoreScrollY: scrollY } : {};

            if (originView === 'history-fullscreen') {
                state.historyOrigin = 'nav';
                const { showAllHistoryFullScreen } = await import('../quiz/quizHistory.js');
                showAllHistoryFullScreen(false, { resetPagination: false, ...restoreOpt });
                updateNavHighlights('history');
            } else if (originView === 'history-search') {
                const { renderHistorySearchResults } = await import('../quiz/quizHistorySearch.js');
                showView('history-search', false, { restoreScrollY: scrollY ?? state.preModalScrollY ?? null });
                renderHistorySearchResults();
                updateNavHighlights((state.searchMode === 'live-taken' || state.searchMode === 'live-hosted') ? 'live-hub' : 'history');
            } else if (originView === 'downloads') {
                const { renderDownloadsView } = await import('../quiz/quizOffline.js');
                renderDownloadsView(false, restoreOpt);
                updateNavHighlights('downloads');
            } else if (originView === 'start') {
                showView('start', false, restoreOpt);
                updateNavHighlights('home');
            } else {
                showView(originView, false, restoreOpt);
            }

            if (scrollY !== null && scrollY !== undefined) {
                window.scrollTo({ top: scrollY, behavior: 'instant' });
                requestAnimationFrame(() => {
                    window.scrollTo({ top: scrollY, behavior: 'instant' });
                });
                state.historyMenuPreScrollY = null;
                state.preModalScrollY = null;
            }

            window.history.replaceState({ view: originView }, '', originHash);
            return;
        }

        if (targetHash === '#account-modal') {
            const baseView = event.state?.view || (getActiveViewId() !== 'account' ? getActiveViewId() : 'start');
            showView(baseView, false);
            await routerBridges.openAccountAsModal(false);
            return;
        }

        if (targetHash === '#offline-modal') {
            const offKey = event.state?.quizKey || state.activeOfflineModalKey || state.lastHistoryMenuKey || state.currentStatsQuizKey || sessionStorage.getItem('nodal_last_stats_key');
            const baseView = event.state?.view || getActiveViewId() || 'downloads';
            showView(baseView, false);
            if (offKey && state.quizHistory && state.quizHistory[offKey]) {
                const { openOfflineModal } = await import('../quiz/quizOffline.js');
                openOfflineModal(offKey, false);
            }
            return;
        }

        if (targetHash.startsWith('#share')) {
            const shareModalEl = document.getElementById('share-modal');
            if (!shareModalEl || shareModalEl.classList.contains('hidden')) {
                const shareKey = event.state?.quizKey || state.currentShareQuizKey || state.lastHistoryMenuKey || state.currentStatsQuizKey;
                if (shareKey && state.quizHistory && state.quizHistory[shareKey]) {
                    routerBridges.openShareModal(shareKey, true);
                }
            }
            const step = targetHash === '#share-config' ? 'config' : (targetHash === '#share-manage' || targetHash === '#share-live' ? 'manage' : 'menu');
            routerBridges.navigateToShareStep(step, false);
            return;
        }

        if (targetHash === '#import-choice') {
            routerBridges.openImportChoiceModal(true);
            return;
        }

        if (targetHash === '#ai-choice') {
            if (elements.aiChoiceModal) openModalWithAnimation(elements.aiChoiceModal);
            return;
        }

        if (targetHash === '#ai-prompt') {
            if (elements.aiPromptModal) {
                openModalWithAnimation(elements.aiPromptModal);
                const noticeEl = elements.aiServiceNotice || document.getElementById('ai-service-notice');
                if (noticeEl) {
                    noticeEl.classList.toggle('hidden', !state.aiPromptShowNotice);
                }
            }
            return;
        }

        if (targetHash === '#paste-json') {
            routerBridges.openPasteJsonModal(true);
            return;
        }

        if (targetHash === '#remedial-setup') {
            const baseView = event.state?.view || 'results';
            if (currentViewId !== baseView) {
                showView(baseView, false);
            }
            const { openRemedialSetupModal } = await import('../quiz/quizResults.js');
            openRemedialSetupModal(false, true);
            return;
        }

        // 10. Standard View Navigation (#home, #history, #help, #about, #account, #results, #statistics, #review, #whats-new)
        if (targetViewId === 'start') {
            const wasStart = currentViewId === 'start';
            const fromStatsOrReview = currentViewId === 'statistics' || currentViewId === 'review';
            const isHomeOrigin = state.statsOriginView === 'home' || state.statisticsOrigin === 'home';
            const savedOriginY = typeof state.statsOriginScrollY === 'number'
                ? state.statsOriginScrollY
                : state.statisticsOriginScrollY;
            const returnScrollY = fromStatsOrReview && isHomeOrigin && typeof savedOriginY === 'number'
                ? savedOriginY
                : (state.preModalScrollY ?? event.state?.preScrollY ?? null);
            if (!wasStart) {
                showView('start', false, { restoreScrollY: returnScrollY });
            }
            routerBridges.refreshHistory();
            if (state.preModalScrollY !== null && state.preModalScrollY !== undefined) {
                window.scrollTo({ top: state.preModalScrollY, behavior: 'instant' });
                state.preModalScrollY = null;
            } else if (typeof returnScrollY === 'number') {
                window.scrollTo({ top: returnScrollY, behavior: 'instant' });
            } else if (!wasStart) {
                window.scrollTo({ top: 0, behavior: 'smooth' });
            }
            updateNavHighlights('home');
        } else if (targetViewId === 'history-fullscreen') {
            state.historyOrigin = 'nav';
            const { showAllHistoryFullScreen } = await import('../quiz/quizHistory.js');
            const wasHistory = currentViewId === 'history-fullscreen';
            const fromSearch = currentViewId === 'history-search';
            const fromStatsOrReview = currentViewId === 'statistics' || currentViewId === 'review';
            const isHistoryOrigin = state.statsOriginView === 'history-fullscreen' || state.statisticsOrigin === 'history';
            const savedOriginY = typeof state.statsOriginScrollY === 'number'
                ? state.statsOriginScrollY
                : state.statisticsOriginScrollY;
            const savedSearchOriginY = typeof state.searchOriginScrollY === 'number'
                ? state.searchOriginScrollY
                : state.historySearchOriginScrollY;
            const returnScrollY = fromSearch && typeof savedSearchOriginY === 'number'
                ? savedSearchOriginY
                : (fromStatsOrReview && isHistoryOrigin && typeof savedOriginY === 'number'
                    ? savedOriginY
                    : (state.preModalScrollY ?? event.state?.preScrollY ?? null));
            if (!wasHistory) {
                await showAllHistoryFullScreen(false, {
                    resetPagination: false,
                    restoreScrollY: typeof returnScrollY === 'number' ? returnScrollY : null
                });
            }
            if (state.preModalScrollY !== null && state.preModalScrollY !== undefined) {
                window.scrollTo({ top: state.preModalScrollY, behavior: 'instant' });
                state.preModalScrollY = null;
            } else if (typeof returnScrollY === 'number') {
                window.scrollTo({ top: returnScrollY, behavior: 'instant' });
            }
            updateNavHighlights('history');
        } else if (targetViewId === 'history-search') {
            const targetMode = event.state?.mode || hashToSearchMode(targetHash);
            const fromSubflow = currentViewId === 'statistics' || currentViewId === 'review';
            const returnScrollY = fromSubflow && typeof state.searchResultsScrollY === 'number'
                ? state.searchResultsScrollY
                : (state.preModalScrollY ?? event.state?.preScrollY ?? null);
            const { openHistorySearchView } = await import('../quiz/quizHistorySearch.js');
            openHistorySearchView({
                mode: targetMode,
                pushHash: false,
                focusInput: false,
                preserveState: fromSubflow,
                restoreScrollY: returnScrollY
            });
            updateNavHighlights(targetMode === 'history' ? 'history' : 'live-hub');
        } else if (targetViewId === 'account') {
            const wasAccount = currentViewId === 'account';
            if (!wasAccount) {
                await routerBridges.openAccountAsView();
            } else {
                await routerBridges.populateAccountData({ progressive: true });
            }
            if (state.preModalScrollY !== null && state.preModalScrollY !== undefined) {
                const targetY = state.preModalScrollY;
                window.scrollTo({ top: targetY, behavior: 'instant' });
                requestAnimationFrame(() => {
                    window.scrollTo({ top: targetY, behavior: 'instant' });
                });
                state.preModalScrollY = null;
            } else if (event.state?.preScrollY !== undefined) {
                const targetY = event.state.preScrollY;
                window.scrollTo({ top: targetY, behavior: 'instant' });
                requestAnimationFrame(() => {
                    window.scrollTo({ top: targetY, behavior: 'instant' });
                });
            }
            updateNavHighlights('account');
        } else if (targetViewId === 'results') {
            const returnScrollY = currentViewId === 'review' && typeof state.reviewOriginScrollY === 'number'
                ? state.reviewOriginScrollY
                : (state.preModalScrollY ?? event.state?.preScrollY ?? null);
            if (currentViewId !== 'results') {
                showView('results', false, { restoreScrollY: returnScrollY });
            } else if (typeof returnScrollY === 'number' && Number.isFinite(returnScrollY)) {
                window.scrollTo({ top: returnScrollY, behavior: 'instant' });
                requestAnimationFrame(() => window.scrollTo({ top: returnScrollY, behavior: 'instant' }));
            }
            state.preModalScrollY = null;
        } else if (targetViewId === 'statistics') {
            const targetMode = event.state?.mode || state.statsViewMode || 'solo';
            const returnScrollY = currentViewId === 'review' && typeof state.reviewOriginScrollY === 'number'
                ? state.reviewOriginScrollY
                : (state.preModalScrollY ?? event.state?.preScrollY ?? null);

            if (targetMode === 'live-taken') {
                const seriesKey = event.state?.seriesKey || state.currentLiveStatsContext?.seriesKey || null;
                if (event.state?.originView) state.statsOriginView = event.state.originView;
                if (typeof event.state?.originScrollY === 'number') state.statsOriginScrollY = event.state.originScrollY;
                state.navRootOrigin = 'live-hub';

                let ctx = state.currentLiveStatsContext;
                if ((!ctx || (seriesKey && ctx.seriesKey !== seriesKey)) && seriesKey) {
                    const { getJoinedLiveStatsBundleBySeriesKey } = await import('../liveMultiplayer.js');
                    const bundle = getJoinedLiveStatsBundleBySeriesKey?.(seriesKey);
                    if (bundle && Array.isArray(bundle.takes) && bundle.takes.length > 0) {
                        ctx = {
                            mode: 'live-taken',
                            seriesKey: bundle.seriesKey,
                            bundle,
                            selectedRecord: bundle.takes[bundle.takes.length - 1]
                        };
                        state.currentLiveStatsContext = ctx;
                    }
                }

                if (ctx && Array.isArray(ctx.bundle?.takes) && ctx.bundle.takes.length > 0) {
                    const { renderLiveTakenStatistics } = await import('../quiz/quizStatistics.js');
                    renderLiveTakenStatistics(ctx);
                    showView('statistics', false, { restoreScrollY: returnScrollY });
                    updateNavHighlights('live-hub');
                } else {
                    window.history.replaceState({ view: 'live-hub' }, '', '#live-quizzes');
                    showView('live-hub', false);
                    updateNavHighlights('live-hub');
                }
            } else if (targetMode === 'live-hosted') {
                const seriesKey = event.state?.seriesKey || state.currentLiveStatsContext?.seriesKey || null;
                if (event.state?.originView) state.statsOriginView = event.state.originView;
                if (typeof event.state?.originScrollY === 'number') state.statsOriginScrollY = event.state.originScrollY;
                state.navRootOrigin = 'live-hub';
                state.statsViewMode = 'live-hosted';

                let ctx = state.currentLiveStatsContext;
                if ((!ctx || ctx.mode !== 'live-hosted' || (seriesKey && ctx.seriesKey !== seriesKey)) && seriesKey) {
                    const { getHostedLiveStatsBundleBySeriesKey } = await import('../liveMultiplayer.js');
                    const bundle = getHostedLiveStatsBundleBySeriesKey?.(seriesKey);
                    if (bundle && Array.isArray(bundle.takes) && bundle.takes.length > 0) {
                        ctx = {
                            mode: 'live-hosted',
                            seriesKey: bundle.seriesKey,
                            bundle,
                            selectedRecord: bundle.takes[bundle.takes.length - 1],
                            selectedSelection: event.state?.selectedSelection || (bundle.takes.length > 1 ? 'all' : bundle.takes[0].sessionId)
                        };
                        state.currentLiveStatsContext = ctx;
                    }
                } else if (ctx && event.state?.selectedSelection) {
                    ctx.selectedSelection = event.state.selectedSelection;
                }

                if (ctx && Array.isArray(ctx.bundle?.takes) && ctx.bundle.takes.length > 0) {
                    const { renderLiveHostedStatistics, isVerifiedHostedReportOwner } = await import('../quiz/quizStatistics.js');
                    const owned = ctx.bundle.takes.filter((t) => isVerifiedHostedReportOwner(t));
                    if (owned.length > 0) {
                        renderLiveHostedStatistics(ctx);
                        showView('statistics', false, { restoreScrollY: returnScrollY });
                        updateNavHighlights('live-hub');
                    } else {
                        window.history.replaceState({ view: 'live-hub' }, '', '#live-quizzes');
                        showView('live-hub', false);
                        updateNavHighlights('live-hub');
                    }
                } else {
                    window.history.replaceState({ view: 'live-hub' }, '', '#live-quizzes');
                    showView('live-hub', false);
                    updateNavHighlights('live-hub');
                }
            } else {
                const statsKey = event.state?.quizKey || state.currentStatsQuizKey || state.lastHistoryMenuKey || sessionStorage.getItem('nodal_last_stats_key');
                if (statsKey && state.quizHistory && state.quizHistory[statsKey]) {
                    state.currentStatsQuizKey = statsKey;
                    state.statsViewMode = 'solo';
                    try { sessionStorage.setItem('nodal_last_stats_key', statsKey); } catch {}
                    state.statisticsOrigin = event.state?.origin || state.statisticsOrigin || 'history';
                    if (event.state?.originView) state.statsOriginView = event.state.originView;
                    if (typeof event.state?.originScrollY === 'number') state.statsOriginScrollY = event.state.originScrollY;
                    state.navRootOrigin = state.statisticsOrigin === 'home' ? 'home' : (state.statisticsOrigin === 'downloads' ? 'downloads' : 'history');
                    const { renderQuizStatistics } = await import('../quiz/quizStatistics.js');
                    renderQuizStatistics(statsKey);
                    showView('statistics', false, { restoreScrollY: returnScrollY });
                } else {
                    const { showAllHistoryFullScreen } = await import('../quiz/quizHistory.js');
                    window.history.replaceState({ view: 'history-fullscreen' }, '', '#history');
                    showAllHistoryFullScreen(false);
                    updateNavHighlights('history');
                }
            }
        } else if (targetViewId === 'downloads') {
            const isDownloadsOrigin = state.statsOriginView === 'downloads' || state.statisticsOrigin === 'downloads';
            const savedOriginY = typeof state.statsOriginScrollY === 'number'
                ? state.statsOriginScrollY
                : state.statisticsOriginScrollY;
            const returnScrollY = (currentViewId === 'statistics' || currentViewId === 'review') && isDownloadsOrigin && typeof savedOriginY === 'number'
                ? savedOriginY
                : (state.preModalScrollY ?? event.state?.preScrollY ?? null);
            showView('downloads', false, { restoreScrollY: returnScrollY });
            const skeleton = elements.downloadsSkeleton || document.getElementById('downloads-skeleton');
            const list = elements.downloadsList || document.getElementById('downloads-list');
            if (skeleton) skeleton.classList.remove('hidden');
            if (list) list.classList.add('hidden');
            const { renderDownloadsView } = await import('../quiz/quizOffline.js');
            renderDownloadsView(false, { restoreScrollY: returnScrollY });
            updateNavHighlights('downloads');
        } else if (targetViewId === 'review') {
            const reviewTake = event.state?.takeData || state.currentReviewTake;
            const statsKey = event.state?.quizKey || state.currentStatsQuizKey || sessionStorage.getItem('nodal_last_stats_key');
            const hasValidReview = Boolean(
                reviewTake && (
                    (Array.isArray(reviewTake.questions) && reviewTake.questions.length > 0) ||
                    (Array.isArray(reviewTake.quizSnapshot?.questions) && reviewTake.quizSnapshot.questions.length > 0) ||
                    (Array.isArray(reviewTake.takeData?.questions) && reviewTake.takeData.questions.length > 0)
                )
            );
            if (hasValidReview) {
                state.currentReviewTake = reviewTake;
                if (statsKey) state.currentStatsQuizKey = statsKey;
                if (event.state?.mode) state.statsViewMode = event.state.mode;
                if (typeof event.state?.reviewOriginScrollY === 'number') state.reviewOriginScrollY = event.state.reviewOriginScrollY;
                const resolvedOrigin = event.state?.origin || state.reviewOriginView || state.reviewOrigin || 'statistics';
                state.reviewOrigin = resolvedOrigin;
                state.reviewOriginView = resolvedOrigin;
                state.reviewOpenedFromResults = resolvedOrigin === 'results';
                const { renderTestReview, renderReviewBreadcrumbs } = await import('../quiz/quizStatistics.js');
                if (elements.reviewBreadcrumbs) {
                    if (resolvedOrigin === 'results') {
                        elements.reviewBreadcrumbs.classList.add('hidden');
                    } else {
                        renderReviewBreadcrumbs();
                        elements.reviewBreadcrumbs.classList.remove('hidden');
                    }
                }
                renderTestReview(reviewTake);
                showView('review', false);
            } else if (statsKey && state.quizHistory && state.quizHistory[statsKey]) {
                state.currentStatsQuizKey = statsKey;
                const { openQuizStatistics } = await import('../quiz/quizStatistics.js');
                openQuizStatistics(statsKey, false);
                window.history.replaceState({ view: 'statistics', mode: 'solo', quizKey: statsKey }, '', '#statistics');
            } else if ((event.state?.mode || state.statsViewMode) === 'live-taken' || (event.state?.mode || state.statsViewMode) === 'live-hosted') {
                window.history.replaceState({ view: 'live-hub' }, '', '#live-quizzes');
                showView('live-hub', false);
                updateNavHighlights('live-hub');
            } else {
                window.history.replaceState({ view: 'start' }, '', '#home');
                showView('start', false);
                updateNavHighlights('home');
            }
        } else if (targetViewId === 'whats-new') {
            showView('whats-new', false);
            updateNavHighlights('help');
        } else if (targetViewId === 'storage-breakdown') {
            const { openStorageBreakdownView } = await import('../storageBreakdown.js');
            await openStorageBreakdownView(false);
            updateNavHighlights('account');
        } else if (targetViewId === 'live-hub' || targetViewId === 'live-taken' || targetViewId === 'live-hosted') {
            const wasSameView = currentViewId === targetViewId;
            if (wasSameView) {
                updateNavHighlights('live-hub');
                state.preModalScrollY = null;
            } else {
                const fromSearch = currentViewId === 'history-search';
                const fromStatsOrReview = currentViewId === 'statistics' || currentViewId === 'review';
                const savedOriginY = typeof state.statsOriginScrollY === 'number'
                    ? state.statsOriginScrollY
                    : state.statisticsOriginScrollY;
                let returnScrollY = null;
                if (fromSearch && state.searchOriginView === targetViewId && typeof state.searchOriginScrollY === 'number') {
                    returnScrollY = state.searchOriginScrollY;
                } else if (fromStatsOrReview && state.statsOriginView === targetViewId && typeof savedOriginY === 'number') {
                    returnScrollY = savedOriginY;
                } else if (targetViewId === 'live-hub' && (currentViewId === 'live-taken' || currentViewId === 'live-hosted') && typeof state.liveHubScrollY === 'number') {
                    returnScrollY = state.liveHubScrollY;
                }
                if (typeof returnScrollY === 'number' && Number.isFinite(returnScrollY)) {
                    state._pendingLiveReturnScroll = { view: targetViewId, y: returnScrollY };
                }
                showView(targetViewId, false, { restoreScrollY: returnScrollY });
                updateNavHighlights('live-hub');
            }
        } else if (targetViewId === 'live') {
            const { hasActiveLiveSession } = await import('../liveMultiplayer.js');
            if (hasActiveLiveSession?.()) {
                showView('live', false);
            } else {
                setLiveQuizNavLock(false);
                window.history.replaceState({ view: 'live-hub' }, '', '#live-quizzes');
                if (currentViewId !== 'live-hub') {
                    showView('live-hub', false);
                }
                updateNavHighlights('live-hub');
            }
        } else if (targetViewId === 'help') {
            showView('help', false);
            updateNavHighlights('help');
        } else if (targetViewId === 'about') {
            showView('about', false);
            updateNavHighlights('about');
        } else {
            showView(targetViewId, false);
        }

    } finally {
        isPopStateHandling = false;
    }
}

export async function restoreRouteFromHash(hash) {
    const hashRaw = (hash || '').replace(/^#/, '');
    const [hashPathRaw, hashQueryRaw = ''] = hashRaw.split('?');
    const clean = hashPathRaw.toLowerCase();

    if (clean === 'history') {
        state.historyOrigin = 'nav';
        const { showAllHistoryFullScreen } = await import('../quiz/quizHistory.js');
        showAllHistoryFullScreen(false);
        updateNavHighlights('history');
    } else if (clean === 'downloads') {
        showView('downloads', false);
        const skeleton = elements.downloadsSkeleton || document.getElementById('downloads-skeleton');
        const list = elements.downloadsList || document.getElementById('downloads-list');
        if (skeleton) skeleton.classList.remove('hidden');
        if (list) list.classList.add('hidden');
        const { renderDownloadsView } = await import('../quiz/quizOffline.js');
        renderDownloadsView(false);
        updateNavHighlights('downloads');
    } else if (clean === 'live-quizzes' || clean === 'live-hub') {
        showView('live-hub', false);
        updateNavHighlights('live-hub');
    } else if (clean === 'live-taken') {
        showView('live-taken', false);
        updateNavHighlights('live-hub');
    } else if (clean === 'live-hosted') {
        showView('live-hosted', false);
        updateNavHighlights('live-hub');
    } else if (clean === 'live') {
        const { hasActiveLiveSession } = await import('../liveMultiplayer.js');
        if (hasActiveLiveSession?.()) {
            showView('live', false);
        } else {
            setLiveQuizNavLock(false);
            window.history.replaceState({ view: 'live-hub' }, '', '#live-quizzes');
            if (getActiveViewId() !== 'live-hub') {
                showView('live-hub', false);
            }
            updateNavHighlights('live-hub');
        }
    } else if (clean === 'help') {
        showView('help', false);
        updateNavHighlights('help');
    } else if (clean === 'about') {
        showView('about', false);
        updateNavHighlights('about');
    } else if (clean === 'whats-new') {
        showView('whats-new', false);
        updateNavHighlights('help');
    } else if (clean === 'storage-breakdown') {
        const { openStorageBreakdownView } = await import('../storageBreakdown.js');
        await openStorageBreakdownView(false);
        updateNavHighlights('account');
    } else if (clean === 'admin') {
        window.location.replace('/admin');
        return;
    } else if (clean === 'account') {
        await routerBridges.openAccountAsView(false);
        updateNavHighlights('account');
    } else if (clean === 'account-deletion') {
        const { captureAccountDeletionFromUrl, openAccountDeletionActionModal } = await import('./accountUi.js');
        const captured = captureAccountDeletionFromUrl(hash);
        if (!getActiveViewId()) {
            showView('start', false);
            updateNavHighlights('home');
        }
        openAccountDeletionActionModal(captured);
    } else if (clean === 'guardian-consent') {
        const { captureGuardianConsentFromUrl, openGuardianConsentModal } = await import('./accountUi.js');
        const captured = captureGuardianConsentFromUrl(hash);
        if (!getActiveViewId()) {
            showView('start', false);
            updateNavHighlights('home');
        }
        openGuardianConsentModal(captured);
    } else if (clean === 'account-modal') {
        showView('start', false);
        await routerBridges.openAccountAsModal(false);
    } else if (clean === 'history-actions') {
        state.historyOrigin = 'nav';
        const { showAllHistoryFullScreen } = await import('../quiz/quizHistory.js');
        showAllHistoryFullScreen(false);
        updateNavHighlights('history');
        window.history.replaceState({ view: 'history-fullscreen' }, '', '#history');
    } else if (clean === 'history-search' || clean === 'live-taken-search' || clean === 'live-hosted-search') {
        const mode = hashToSearchMode(clean);
        const originView = mode === 'live-taken' ? 'live-taken' : (mode === 'live-hosted' ? 'live-hosted' : 'history-fullscreen');
        const { openHistorySearchView } = await import('../quiz/quizHistorySearch.js');
        openHistorySearchView({ mode, originView, pushHash: false, focusInput: false });
        updateNavHighlights(mode === 'history' ? 'history' : 'live-hub');
    } else if (clean === 'statistics') {
        let statsMeta = null;
        try {
            const rawMeta = sessionStorage.getItem('nodal_last_stats_meta');
            if (rawMeta) statsMeta = JSON.parse(rawMeta);
        } catch {}

        if (statsMeta?.mode === 'live-taken' || statsMeta?.mode === 'live-hosted') {
            if (statsMeta.mode === 'live-hosted' && state.currentLiveStatsContext?.mode === 'live-hosted' && Array.isArray(state.currentLiveStatsContext.bundle?.takes) && state.currentLiveStatsContext.bundle.takes.length > 0) {
                const { renderLiveHostedStatistics, isVerifiedHostedReportOwner } = await import('../quiz/quizStatistics.js');
                const owned = state.currentLiveStatsContext.bundle.takes.filter((t) => isVerifiedHostedReportOwner(t));
                if (owned.length > 0) {
                    state.statsViewMode = 'live-hosted';
                    if (statsMeta.originView) state.statsOriginView = statsMeta.originView;
                    if (statsMeta.selectedSelection) state.currentLiveStatsContext.selectedSelection = statsMeta.selectedSelection;
                    renderLiveHostedStatistics(state.currentLiveStatsContext);
                    showView('statistics', false);
                    updateNavHighlights('live-hub');
                } else {
                    const fallbackView = (statsMeta.originView === 'live-taken' || statsMeta.originView === 'live-hosted')
                        ? statsMeta.originView
                        : 'live-hub';
                    showView(fallbackView, false);
                    window.history.replaceState({ view: fallbackView }, '', viewToHash(fallbackView));
                    updateNavHighlights('live-hub');
                }
            } else if (statsMeta.mode === 'live-taken' && state.currentLiveStatsContext && Array.isArray(state.currentLiveStatsContext.bundle?.takes) && state.currentLiveStatsContext.bundle.takes.length > 0) {
                const { renderLiveTakenStatistics } = await import('../quiz/quizStatistics.js');
                renderLiveTakenStatistics(state.currentLiveStatsContext);
                showView('statistics', false);
                updateNavHighlights('live-hub');
            } else {
                const fallbackView = (statsMeta.originView === 'live-taken' || statsMeta.originView === 'live-hosted')
                    ? statsMeta.originView
                    : 'live-hub';
                const fallbackHash = viewToHash(fallbackView);
                showView(fallbackView, false);
                window.history.replaceState({ view: fallbackView }, '', fallbackHash);
                updateNavHighlights('live-hub');
            }
        } else {
            const lastKey = state.currentStatsQuizKey || sessionStorage.getItem('nodal_last_stats_key');
            if (lastKey && state.quizHistory && state.quizHistory[lastKey]) {
                state.currentStatsQuizKey = lastKey;
                const { openQuizStatistics } = await import('../quiz/quizStatistics.js');
                openQuizStatistics(lastKey, false, null, statsMeta?.originView ? { originView: statsMeta.originView } : {});
            } else if (statsMeta?.originView === 'home') {
                showView('start', false);
                window.history.replaceState({ view: 'start' }, '', '#home');
                updateNavHighlights('home');
            } else if (statsMeta?.originView === 'downloads') {
                const { renderDownloadsView } = await import('../quiz/quizOffline.js');
                renderDownloadsView(false);
                window.history.replaceState({ view: 'downloads' }, '', '#downloads');
                updateNavHighlights('downloads');
            } else if (Object.keys(state.quizHistory || {}).length > 0) {
                const { showAllHistoryFullScreen } = await import('../quiz/quizHistory.js');
                showAllHistoryFullScreen(false);
                window.history.replaceState({ view: 'history-fullscreen' }, '', '#history');
                updateNavHighlights('history');
            } else {
                showView('start', false);
                window.history.replaceState({ view: 'start' }, '', '#home');
                updateNavHighlights('home');
            }
        }
    } else if (clean === 'review') {
        let statsMeta = null;
        try {
            const rawMeta = sessionStorage.getItem('nodal_last_stats_meta');
            if (rawMeta) statsMeta = JSON.parse(rawMeta);
        } catch {}

        const lastKey = state.currentStatsQuizKey || sessionStorage.getItem('nodal_last_stats_key');
        let reviewTake = state.currentReviewTake;
        if (!reviewTake) {
            try {
                const rawTake = sessionStorage.getItem('nodal_last_review_take');
                if (rawTake) reviewTake = JSON.parse(rawTake);
            } catch {}
        }
        const hasValidReview = Boolean(
            reviewTake && (
                (Array.isArray(reviewTake.questions) && reviewTake.questions.length > 0) ||
                (Array.isArray(reviewTake.quizSnapshot?.questions) && reviewTake.quizSnapshot.questions.length > 0) ||
                (Array.isArray(reviewTake.takeData?.questions) && reviewTake.takeData.questions.length > 0)
            )
        );
        if (hasValidReview) {
            state.currentReviewTake = reviewTake;
            if (statsMeta?.mode) state.statsViewMode = statsMeta.mode;
            if (statsMeta?.originView) state.statsOriginView = statsMeta.originView;
            const navOrigin = (statsMeta?.mode === 'live-taken' || statsMeta?.mode === 'live-hosted') ? 'live-hub' : 'history';
            state.navRootOrigin = navOrigin;
            state.reviewOpenedFromResults = false;
            const { renderTestReview, renderReviewBreadcrumbs } = await import('../quiz/quizStatistics.js');
            if (elements.reviewBreadcrumbs) {
                if ((state.reviewOriginView || state.reviewOrigin) === 'results') {
                    elements.reviewBreadcrumbs.classList.add('hidden');
                } else {
                    renderReviewBreadcrumbs();
                    elements.reviewBreadcrumbs.classList.remove('hidden');
                }
            }
            renderTestReview(reviewTake);
            showView('review', false);
            updateNavHighlights(navOrigin);
        } else if (lastKey && state.quizHistory && state.quizHistory[lastKey]) {
            const { openQuizStatistics } = await import('../quiz/quizStatistics.js');
            openQuizStatistics(lastKey, false);
            window.history.replaceState({ view: 'statistics', mode: 'solo', quizKey: lastKey }, '', '#statistics');
            updateNavHighlights('history');
        } else if (statsMeta?.mode === 'live-taken' || statsMeta?.mode === 'live-hosted') {
            showView('live-hub', false);
            window.history.replaceState({ view: 'live-hub' }, '', '#live-quizzes');
            updateNavHighlights('live-hub');
        } else {
            showView('start', false);
            window.history.replaceState({ view: 'start' }, '', '#home');
            updateNavHighlights('home');
        }
    } else if (clean === 'migration-import' || clean === 'import') {
        showView('start', false);
        const { openMigrationModal } = await import('../quiz/quizMigration.js');
        openMigrationModal('import', false);
    } else if (clean === 'remedial-setup') {
        if (!state.questions || state.questions.length === 0) {
            const redirectHash = state.preQuizHash || sessionStorage.getItem('nodal_pre_quiz_hash') || '#home';
            window.history.replaceState({ view: hashToView(redirectHash) }, '', redirectHash);
            await restoreRouteFromHash(redirectHash);
        } else {
            showView('results', false);
            const { openRemedialSetupModal } = await import('../quiz/quizResults.js');
            openRemedialSetupModal(false, true);
        }
    } else if (clean === 'results') {
        if (!state.questions || state.questions.length === 0) {
            const redirectHash = state.preQuizHash || sessionStorage.getItem('nodal_pre_quiz_hash') || '#home';
            window.history.replaceState({ view: hashToView(redirectHash) }, '', redirectHash);
            await restoreRouteFromHash(redirectHash);
        } else {
            showView('results', false);
        }
    } else if (clean === 'quiz' || clean === 'loading') {
        if (state.isQuizCompleted || !state.questions || state.questions.length === 0) {
            const redirectHash = state.preQuizHash || sessionStorage.getItem('nodal_pre_quiz_hash') || '#home';
            window.history.replaceState({ view: hashToView(redirectHash) }, '', redirectHash);
            await restoreRouteFromHash(redirectHash);
        } else {
            showView('quiz', false);
        }
    } else {
        showView('start', false);
        updateNavHighlights('home');
    }
}

export async function initRouter() {
    initMobileKeyboardViewportTracker();
    const initialHash = window.location.hash;
    const isMigrationImport = initialHash === '#migration-import' || initialHash === '#import';
    let isUpdating = false;
    try {
        isUpdating = sessionStorage.getItem('nodal_is_updating') === 'true';
    } catch(e) {}

    window.addEventListener('popstate', handlePopState);
    window.addEventListener('hashchange', async () => {
        const rawHash = (window.location.hash || '').replace(/^#/, '').split('?')[0].toLowerCase();
        if (rawHash === 'account-deletion') {
            const { captureAccountDeletionFromUrl, openAccountDeletionActionModal } = await import('./accountUi.js');
            const captured = captureAccountDeletionFromUrl();
            if (captured) {
                openAccountDeletionActionModal(captured);
            }
        } else if (rawHash === 'guardian-consent') {
            const { captureGuardianConsentFromUrl, openGuardianConsentModal } = await import('./accountUi.js');
            const captured = captureGuardianConsentFromUrl();
            if (captured) {
                openGuardianConsentModal(captured);
            }
        }
    });

    // If website was being updated, reset route to #home and clear flag
    if (isUpdating) {
        try { sessionStorage.removeItem('nodal_is_updating'); } catch(e) {}
        window.history.replaceState({ view: 'start' }, '', '#home');
        showView('start', false);
        updateNavHighlights('home');
        return;
    }

    if (isMigrationImport) {
        window.history.replaceState({ view: 'start' }, '', '#home');
        showView('start', false);
        updateNavHighlights('home');
        import('../quiz/quizMigration.js').then(({ openMigrationModal }) => {
            openMigrationModal('import', false);
            showToast('Select your .nodal backup file to restore all your data.', {
                title: 'Welcome to Nodal AI!',
                type: 'info',
                duration: 7000
            });
        }).catch(err => console.error('Failed to launch migration modal for import hash', err));
        return;
    }

    // Normal refresh or first navigation: restore specific page from URL hash
    if (!initialHash || initialHash === '#home' || initialHash === '#') {
        window.history.replaceState({ view: 'start' }, '', '#home');
        showView('start', false);
        updateNavHighlights('home');
    } else {
        await restoreRouteFromHash(initialHash);
    }
}
