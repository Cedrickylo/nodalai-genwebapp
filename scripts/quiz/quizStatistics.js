import { elements, state } from '../state.js';
import {
    showView,
    getQuizTakes,
    getAllQuizTakesDb,
    persistQuizTakesDb,
    escapeHtml,
    showToast,
    openModalWithAnimation,
    closeModalWithAnimation,
    isModalBackdropClick
} from '../helpers.js';
import {
    updateStatisticsOfflineBar,
    getOfflineDownloadedQuizzes,
    getOfflineDownloadedTakes
} from './quizOffline.js';
import {
    canHostQuizAgain,
    openHostLiveSetup,
    startHostFlowForQuiz,
    downloadLiveRecordCsv,
    optimisticDeleteHostedLiveReports,
    normalizeRtdbArray,
    buildLiveSeriesStatsBundle
} from '../liveMultiplayer.js';
import { firebaseAdapter } from '../adapters/firebaseAdapter.js';
import { isAppOnline, isR2Degraded, onR2StatusChange } from '../networkStatus.js';
import { animateNumberCounter, animateNumericText } from '../helpers/uiMotion.js';

const STATS_TAKES_PAGE_SIZE = 10;
const HOSTED_RECENT_WINDOW_SIZE = 10;
const HOSTED_LEADERBOARD_PAGE_SIZE = 25;

let soloTakesVisibleLimit = STATS_TAKES_PAGE_SIZE;
let soloTakesPaginationKey = '';
let takenTakesVisibleLimit = STATS_TAKES_PAGE_SIZE;
let takenTakesPaginationSeries = '';
let hostedLeaderboardVisibleLimit = HOSTED_LEADERBOARD_PAGE_SIZE;
let hostedLeaderboardPaginationSig = '';
let r2BannerListenerBound = false;

export function updateStatsR2DegradedBanner({ forceShow = false, customMessage = '' } = {}) {
    const banner = document.getElementById('stats-r2-degraded-banner');
    if (!banner) return;
    const shouldShow = Boolean(forceShow || isR2Degraded());
    banner.classList.toggle('hidden', !shouldShow);
    if (shouldShow && customMessage) {
        const descEl = document.getElementById('stats-r2-degraded-desc');
        if (descEl) descEl.textContent = customMessage;
    }
    if (!r2BannerListenerBound) {
        r2BannerListenerBound = true;
        onR2StatusChange(({ degraded }) => {
            const el = document.getElementById('stats-r2-degraded-banner');
            if (el) el.classList.toggle('hidden', !degraded);
        });
    }
}

function hostedSessionNeedsR2Hydration(rec, { ignoreCooldown = false } = {}) {
    if (!rec || typeof rec !== 'object') return false;
    if (!ignoreCooldown && rec._r2HydrationFailedAt && (Date.now() - Number(rec._r2HydrationFailedAt)) < 30000) {
        return false;
    }
    return Boolean(rec.archivedToR2 || rec.r2Key)
        && (!Array.isArray(rec.topLeaderboard) || !Array.isArray(rec.questionBreakdown));
}

function mergeHydratedHostedSessionsIntoContext(context, hydratedList = []) {
    if (!context?.bundle || !Array.isArray(hydratedList) || hydratedList.length === 0) return;
    const byId = new Map();
    for (const ht of hydratedList) {
        const key = String(ht?.sessionId || ht?.id || '');
        if (key) byId.set(key, ht);
    }
    if (byId.size === 0) return;
    if (Array.isArray(context.bundle.takes)) {
        context.bundle.takes = context.bundle.takes.map((item) => {
            const key = String(item?.sessionId || item?.id || '');
            return (key && byId.has(key)) ? { ...item, ...byId.get(key) } : item;
        });
        context.bundle.summary = summarizeHostedTakes(context.bundle.takes);
    }
    if (Array.isArray(state.liveHosted?.items)) {
        state.liveHosted.items = state.liveHosted.items.map((item) => {
            const key = String(item?.sessionId || item?.id || '');
            return (key && byId.has(key)) ? { ...item, ...byId.get(key) } : item;
        });
    }
    const anchorKey = String(context.selectedRecord?.sessionId || context.selectedRecord?.id || '');
    if (anchorKey && byId.has(anchorKey)) {
        context.selectedRecord = { ...context.selectedRecord, ...byId.get(anchorKey) };
    }
}

let exportCsvModalBound = false;
let activeExportCsvContext = null;

function closeHostExportCsvModal() {
    const modal = document.getElementById('live-export-csv-modal');
    if (modal && !modal.classList.contains('hidden')) {
        closeModalWithAnimation(modal);
    }
}

function openHostExportCsvModal({ context, takes, isAllTakes, currentRec, visibleTakes }) {
    const modal = document.getElementById('live-export-csv-modal');
    if (!modal || !Array.isArray(takes) || takes.length === 0) {
        downloadLiveRecordCsv(isAllTakes ? takes : currentRec);
        return;
    }

    activeExportCsvContext = { context, takes, isAllTakes, currentRec, visibleTakes };

    const scopeListEl = document.getElementById('live-export-csv-scope-list');
    const subtitleEl = document.getElementById('live-export-csv-subtitle');
    const progressEl = document.getElementById('live-export-csv-progress');
    const progressTextEl = document.getElementById('live-export-csv-progress-text');
    const progressCountEl = document.getElementById('live-export-csv-progress-count');
    const progressBarEl = document.getElementById('live-export-csv-progress-bar');
    const confirmBtn = document.getElementById('live-export-csv-confirm-btn');
    const cancelBtn = document.getElementById('live-export-csv-cancel-btn');
    const closeBtn = document.getElementById('close-live-export-csv-btn');
    const selectAllBtn = document.getElementById('live-export-csv-select-all-btn');

    const quizTitle = currentRec?.quizTitle || takes[takes.length - 1]?.quizTitle || 'Live Quiz';
    if (subtitleEl) {
        subtitleEl.textContent = `${quizTitle} • ${takes.length} ${takes.length === 1 ? 'session' : 'sessions'}`;
    }
    if (progressEl) progressEl.classList.add('hidden');
    if (progressBarEl) progressBarEl.style.width = '0%';
    if (confirmBtn) confirmBtn.disabled = false;
    if (cancelBtn) cancelBtn.disabled = false;

    const scopeOptions = [];
    if (!isAllTakes && currentRec) {
        const takeNum = currentRec.takeNumber || 1;
        scopeOptions.push({
            value: 'current',
            label: `Current Session (Take #${takeNum} • Room ${currentRec.roomCode || 'LIVE'})`,
            desc: `${Number(currentRec.playerCount) || normalizeRtdbArray(currentRec.topLeaderboard).length || 0} participants`,
            checked: true
        });
    }
    const recentCount = Math.min(takes.length, Math.max(HOSTED_RECENT_WINDOW_SIZE, Array.isArray(visibleTakes) ? visibleTakes.length : HOSTED_RECENT_WINDOW_SIZE));
    if (takes.length > recentCount) {
        scopeOptions.push({
            value: 'recent',
            label: `Recent ${recentCount} Sessions`,
            desc: `Latest ${recentCount} of ${takes.length} hosted sessions`,
            checked: isAllTakes
        });
    }
    scopeOptions.push({
        value: 'all',
        label: takes.length === 1 ? 'This Session (All Data)' : `All Sessions (${takes.length} takes)`,
        desc: takes.length > 1 ? 'Complete export across every hosted session for this quiz' : 'Full session summary, standings, answers, and question accuracy',
        checked: scopeOptions.every((o) => !o.checked)
    });

    if (scopeListEl) {
        scopeListEl.innerHTML = scopeOptions.map((opt) => `
            <label class="flex items-start gap-2.5 p-2.5 rounded-xl bg-white/[0.02] hover:bg-white/[0.04] border border-white/[0.08] cursor-pointer transition-colors">
                <input type="radio" name="live-export-csv-scope" value="${escapeHtml(opt.value)}" class="mt-0.5 text-blue-500 bg-gray-900 border-gray-600 focus:ring-blue-500/40"${opt.checked ? ' checked' : ''}>
                <span class="min-w-0">
                    <span class="block text-xs font-medium text-gray-100">${escapeHtml(opt.label)}</span>
                    <span class="block text-[11px] text-gray-400 mt-0.5">${escapeHtml(opt.desc)}</span>
                </span>
            </label>
        `).join('');
    }

    if (!exportCsvModalBound) {
        exportCsvModalBound = true;
        const closeIfIdle = () => {
            const btn = document.getElementById('live-export-csv-confirm-btn');
            if (btn?.disabled) return;
            closeHostExportCsvModal();
        };
        if (closeBtn) closeBtn.addEventListener('click', closeIfIdle);
        if (cancelBtn) cancelBtn.addEventListener('click', closeIfIdle);
        modal.addEventListener('click', (ev) => {
            if (isModalBackdropClick(ev, modal)) closeIfIdle();
        });
        document.addEventListener('keydown', (ev) => {
            if (ev.key === 'Escape' && !modal.classList.contains('hidden')) {
                closeIfIdle();
            }
        });
        if (selectAllBtn) {
            selectAllBtn.addEventListener('click', () => {
                const boxes = [
                    document.getElementById('live-export-opt-summary'),
                    document.getElementById('live-export-opt-leaderboard'),
                    document.getElementById('live-export-opt-answers'),
                    document.getElementById('live-export-opt-questions')
                ].filter(Boolean);
                const allChecked = boxes.every((b) => b.checked);
                boxes.forEach((b, idx) => { b.checked = allChecked ? idx === 0 : true; });
                selectAllBtn.textContent = allChecked ? 'Select all' : 'Keep summary only';
            });
        }
        if (confirmBtn) {
            confirmBtn.addEventListener('click', async () => {
                const active = activeExportCsvContext;
                if (!active) return;
                const includeSummary = Boolean(document.getElementById('live-export-opt-summary')?.checked);
                const includeLeaderboard = Boolean(document.getElementById('live-export-opt-leaderboard')?.checked);
                const includeParticipantAnswers = Boolean(document.getElementById('live-export-opt-answers')?.checked);
                const includeQuestionBreakdown = Boolean(document.getElementById('live-export-opt-questions')?.checked);
                if (!includeSummary && !includeLeaderboard && !includeParticipantAnswers && !includeQuestionBreakdown) {
                    showToast('Select at least one section to export.', 2500, 'warning');
                    return;
                }

                const scopeVal = modal.querySelector('input[name="live-export-csv-scope"]:checked')?.value || 'all';
                let targetTakes = active.takes;
                let scopeSlug = `all_${active.takes.length}_sessions`;
                if (scopeVal === 'current' && active.currentRec) {
                    targetTakes = [active.currentRec];
                    scopeSlug = active.currentRec.roomCode || `take_${active.currentRec.takeNumber || 1}`;
                } else if (scopeVal === 'recent') {
                    const count = Math.min(active.takes.length, Math.max(HOSTED_RECENT_WINDOW_SIZE, Array.isArray(active.visibleTakes) ? active.visibleTakes.length : HOSTED_RECENT_WINDOW_SIZE));
                    targetTakes = active.takes.slice(-count);
                    scopeSlug = `recent_${targetTakes.length}_sessions`;
                }

                const needsDetailedData = includeLeaderboard || includeParticipantAnswers || includeQuestionBreakdown;
                const unhydrated = needsDetailedData ? targetTakes.filter((t) => hostedSessionNeedsR2Hydration(t)) : [];

                confirmBtn.disabled = true;
                if (cancelBtn) cancelBtn.disabled = true;

                try {
                    let finalTakes = targetTakes;
                    if (unhydrated.length > 0 && isAppOnline()) {
                        if (progressEl) progressEl.classList.remove('hidden');
                        if (progressTextEl) progressTextEl.textContent = `Loading ${unhydrated.length} archived ${unhydrated.length === 1 ? 'session' : 'sessions'}…`;
                        if (progressCountEl) progressCountEl.textContent = `0 / ${unhydrated.length}`;
                        if (progressBarEl) progressBarEl.style.width = '5%';

                        finalTakes = await firebaseAdapter.hydrateLiveReports(targetTakes, {
                            concurrency: 4,
                            onProgress: (done, total) => {
                                const pct = total > 0 ? Math.max(8, Math.round((done / total) * 100)) : 100;
                                if (progressCountEl) progressCountEl.textContent = `${done} / ${total}`;
                                if (progressBarEl) progressBarEl.style.width = `${pct}%`;
                            }
                        });
                        mergeHydratedHostedSessionsIntoContext(active.context, finalTakes);
                        const failedCount = finalTakes.filter((t) => t?._r2HydrationFailed).length;
                        if (failedCount > 0) {
                            updateStatsR2DegradedBanner({ forceShow: true });
                            showToast(`${failedCount} archived ${failedCount === 1 ? 'session could' : 'sessions could'} not be reached from archive storage; exported available summary data.`, 4500, 'warning');
                        }
                    }

                    downloadLiveRecordCsv(finalTakes, {
                        includeSummary,
                        includeLeaderboard,
                        includeParticipantAnswers,
                        includeQuestionBreakdown,
                        scopeSlug
                    });
                    closeHostExportCsvModal();
                } catch (err) {
                    console.error('[QuizStats] CSV export failed:', err);
                    showToast('Could not complete CSV export. Please try again.', 3500, 'error');
                } finally {
                    confirmBtn.disabled = false;
                    if (cancelBtn) cancelBtn.disabled = false;
                    if (progressEl) progressEl.classList.add('hidden');
                }
            });
        }
    }

    openModalWithAnimation(modal);
}

const VALID_STATS_ORIGINS = new Set([
    'home',
    'history-fullscreen',
    'downloads',
    'live-hub',
    'live-hosted',
    'live-taken'
]);

/**
 * Normalizes a view or origin identifier into a canonical statsOriginView value.
 * @param {string} rawOrigin
 * @returns {'home'|'history-fullscreen'|'downloads'|'live-hub'|'live-hosted'|'live-taken'}
 */
export function normalizeStatsOriginView(rawOrigin) {
    const val = String(rawOrigin || '').trim();
    if (val === 'start') return 'home';
    if (val === 'history') return 'history-fullscreen';
    if (val === 'live-quizzes') return 'live-hub';
    if (VALID_STATS_ORIGINS.has(val)) return val;
    return 'history-fullscreen';
}

function getStatisticsBackTitle(originView) {
    switch (originView) {
        case 'home': return 'Back to Home';
        case 'downloads': return 'Back to Downloads';
        case 'live-hub': return 'Back to Live Quizzes';
        case 'live-taken': return 'Back to Taken Live Quizzes';
        case 'live-hosted': return 'Back to Hosted Live Quizzes';
        default: return 'Back to History';
    }
}

function formatDurationCompact(durationMs) {
    const ms = Number(durationMs);
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const totalSec = Math.round(ms / 1000);
    if (totalSec < 60) return `${totalSec}s`;
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

function formatStatsDateTime(ts, fallback = 'Recent') {
    const num = Number(ts);
    if (!Number.isFinite(num) || num <= 0) return fallback;
    try {
        return new Date(num).toLocaleString(undefined, {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
            hour: 'numeric',
            minute: '2-digit'
        });
    } catch {
        return fallback;
    }
}

function formatStatsDateAndTimeRows(take, fallback = 'None') {
    if (!take || typeof take !== 'object') {
        return { dateText: fallback, timeText: '', fullText: fallback };
    }
    const rawTs = Number(take.completedAt || take.timestamp || take.endedAt || take.createdAt);
    let dateObj = Number.isFinite(rawTs) && rawTs > 0 ? new Date(rawTs) : null;
    if ((!dateObj || Number.isNaN(dateObj.getTime())) && take.formattedDate) {
        const parsed = Date.parse(String(take.formattedDate));
        if (Number.isFinite(parsed)) {
            dateObj = new Date(parsed);
        }
    }
    if (dateObj && !Number.isNaN(dateObj.getTime())) {
        try {
            const dateText = dateObj.toLocaleDateString(undefined, {
                month: 'short',
                day: 'numeric',
                year: 'numeric'
            });
            const timeText = dateObj.toLocaleTimeString(undefined, {
                hour: 'numeric',
                minute: '2-digit'
            });
            return {
                dateText,
                timeText,
                fullText: `${dateText}, ${timeText}`
            };
        } catch {}
    }
    const rawStr = String(take.formattedDate || '').trim();
    if (!rawStr) {
        return { dateText: fallback, timeText: '', fullText: fallback };
    }
    const timeMatch = rawStr.match(/^(.*?)[\s,]+(\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AaPp][Mm])?)$/);
    if (timeMatch) {
        return {
            dateText: timeMatch[1].replace(/,\s*$/, '').trim(),
            timeText: timeMatch[2].trim(),
            fullText: rawStr
        };
    }
    return { dateText: rawStr, timeText: '', fullText: rawStr };
}

function resetStatsSummaryAnimationState() {
    const summaryEl = elements.statisticsSummary || document.getElementById('statistics-summary');
    if (summaryEl) {
        delete summaryEl.dataset.statsAnimSig;
    }
}

function persistStatsMeta(meta) {
    try {
        sessionStorage.setItem('nodal_last_stats_meta', JSON.stringify(meta));
    } catch {}
}

/**
 * Flips the authoritative loading state on #statistics-content-region atomically.
 * @param {boolean} isLoading
 */
export function setStatisticsLoading(isLoading) {
    const region = document.getElementById('statistics-content-region');
    const skeleton = document.getElementById('statistics-skeleton');
    if (region) {
        region.setAttribute('data-loading', isLoading ? 'true' : 'false');
        region.setAttribute('aria-busy', isLoading ? 'true' : 'false');
    }
    if (skeleton) {
        skeleton.classList.toggle('hidden', !isLoading);
    }
}

/**
 * Deterministically toggles solo, live-taken, and live-hosted containers in #statistics-view.
 * Guarantees host-only controls never appear in solo or live-taken modes.
 * @param {'solo'|'live-taken'|'live-hosted'} mode
 */
export function applyStatisticsViewMode(mode = 'solo') {
    const normalized = (mode === 'live-taken' || mode === 'live-hosted') ? mode : 'solo';
    state.statsViewMode = normalized;
    setStatisticsLoading(false);

    const soloSections = elements.statsSoloSections || document.getElementById('stats-solo-sections');
    const offlineBar = elements.statisticsOfflineBar || document.getElementById('statistics-offline-bar');
    const offlineManageBtn = elements.statisticsOfflineManageBtn || document.getElementById('statistics-offline-manage-btn');
    const liveTakenSections = elements.statsLiveTakenSections || document.getElementById('stats-live-taken-sections');
    const liveHostSections = elements.statsLiveHostSections || document.getElementById('stats-live-host-sections');
    const liveHostPanels = elements.statsLiveHostPanels || document.getElementById('stats-live-host-panels');
    const takesSection = elements.statisticsTakesSection || document.getElementById('statistics-takes-section');
    const takesHeading = elements.statisticsTakesHeading || document.getElementById('statistics-takes-heading');
    const statsSummary = elements.statisticsSummary || document.getElementById('statistics-summary');

    const isSolo = normalized === 'solo';
    const isLiveTaken = normalized === 'live-taken';
    const isLiveHosted = normalized === 'live-hosted';

    if (statsSummary) {
        statsSummary.classList.toggle('gap-2.5', isLiveHosted);
        statsSummary.classList.toggle('gap-3', !isLiveHosted);
    }

    if (soloSections) soloSections.classList.toggle('hidden', !isSolo);
    if (offlineBar) offlineBar.classList.toggle('hidden', !isSolo);
    if (offlineManageBtn) offlineManageBtn.classList.toggle('hidden', !isSolo);

    if (liveTakenSections) {
        liveTakenSections.classList.toggle('hidden', !isLiveTaken);
        if (!isLiveTaken) liveTakenSections.innerHTML = '';
    }
    if (liveHostSections) {
        liveHostSections.classList.toggle('hidden', !isLiveHosted);
        if (!isLiveHosted) liveHostSections.innerHTML = '';
    }
    if (liveHostPanels) {
        liveHostPanels.classList.toggle('hidden', !isLiveHosted);
        if (!isLiveHosted) liveHostPanels.innerHTML = '';
    }
    if (takesSection) {
        takesSection.classList.toggle('hidden', isLiveHosted);
    }
    if (takesHeading) {
        takesHeading.textContent = isLiveTaken ? 'Live Sessions' : 'Retake History';
    }
}

function getBreadcrumbParentChain(originView) {
    const homeCrumb = { label: 'Home', targetView: 'start', isHome: true, isOrigin: originView === 'home' };
    switch (originView) {
        case 'home':
            return [homeCrumb];
        case 'downloads':
            return [homeCrumb, { label: 'Downloads', targetView: 'downloads', isOrigin: true }];
        case 'live-hub':
            return [homeCrumb, { label: 'Live Quizzes', targetView: 'live-hub', isOrigin: true }];
        case 'live-taken':
            return [
                homeCrumb,
                { label: 'Live Quizzes', targetView: 'live-hub', isOrigin: false },
                { label: 'Taken', targetView: 'live-taken', isOrigin: true }
            ];
        case 'live-hosted':
            return [
                homeCrumb,
                { label: 'Live Quizzes', targetView: 'live-hub', isOrigin: false },
                { label: 'Hosted', targetView: 'live-hosted', isOrigin: true }
            ];
        case 'history-fullscreen':
        default:
            return [homeCrumb, { label: 'History', targetView: 'history-fullscreen', isOrigin: true }];
    }
}

function renderCrumbButtonHtml(crumb, idAttr = '') {
    const homeIcon = crumb.isHome
        ? '<svg class="w-3.5 h-3.5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.75" d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6"></path></svg>'
        : '';
    const idString = idAttr ? ` id="${escapeHtml(idAttr)}"` : '';
    return `<button type="button"${idString} class="text-gray-400 hover:text-white transition-colors inline-flex items-center gap-1 font-medium bg-transparent border-0 p-0 cursor-pointer" data-crumb-view="${escapeHtml(crumb.targetView)}">${homeIcon}<span>${escapeHtml(crumb.label)}</span></button>`;
}

/**
 * Updates #statistics-breadcrumbs dynamically from state.statsOriginView.
 */
export function renderStatisticsBreadcrumbs() {
    const nav = elements.statisticsBreadcrumbs || document.getElementById('statistics-breadcrumbs');
    if (!nav) return;
    const originView = normalizeStatsOriginView(state.statsOriginView || state.statisticsOriginView || state.statisticsOrigin);
    const chain = getBreadcrumbParentChain(originView);
    const sep = '<span class="text-gray-600" aria-hidden="true">/</span>';

    const itemsHtml = chain.map((crumb) => {
        const idAttr = crumb.isOrigin ? 'stats-crumb-history' : '';
        return renderCrumbButtonHtml(crumb, idAttr);
    }).join(sep);

    nav.innerHTML = `${itemsHtml}${sep}<span class="text-gray-200 font-medium" aria-current="page">Statistics</span>`;
}

/**
 * Updates #review-breadcrumbs dynamically from state.statsOriginView.
 */
export function renderReviewBreadcrumbs() {
    const nav = elements.reviewBreadcrumbs || document.getElementById('review-breadcrumbs');
    if (!nav) return;
    const originView = normalizeStatsOriginView(state.statsOriginView || state.statisticsOriginView || state.statisticsOrigin);
    const chain = getBreadcrumbParentChain(originView);
    const sep = '<span class="text-gray-600" aria-hidden="true">/</span>';

    const itemsHtml = chain.map((crumb) => {
        const idAttr = crumb.isOrigin ? 'review-crumb-history' : '';
        return renderCrumbButtonHtml(crumb, idAttr);
    }).join(sep);

    const statsCrumb = '<button type="button" id="review-crumb-stats" class="text-gray-400 hover:text-white transition-colors font-medium bg-transparent border-0 p-0 cursor-pointer" data-crumb-view="statistics">Statistics</button>';
    nav.innerHTML = `${itemsHtml}${sep}${statsCrumb}${sep}<span class="text-gray-200 font-medium" aria-current="page">Review Test</span>`;
}

/**
 * Navigates back from #statistics-view or #review-view to a target origin view,
 * restoring the saved scroll position.
 * @param {string|null} targetViewOverride
 */
export async function navigateBackFromStatistics(targetViewOverride = null) {
    const originView = normalizeStatsOriginView(state.statsOriginView || state.statisticsOriginView || state.statisticsOrigin);
    const targetView = targetViewOverride === 'start'
        ? 'start'
        : (targetViewOverride ? normalizeStatsOriginView(targetViewOverride) : originView);

    const originScrollY = typeof state.statsOriginScrollY === 'number' && Number.isFinite(state.statsOriginScrollY)
        ? state.statsOriginScrollY
        : (typeof state.statisticsOriginScrollY === 'number' ? state.statisticsOriginScrollY : 0);

    if (targetView === 'home' || targetView === 'start') {
        const returnY = originView === 'home' ? originScrollY : 0;
        window.history.replaceState({ view: 'start' }, '', '#home');
        showView('start', false, { restoreScrollY: returnY });
        return;
    }

    if (targetView === 'downloads') {
        const returnY = originView === 'downloads' ? originScrollY : 0;
        const { renderDownloadsView } = await import('./quizOffline.js');
        window.history.replaceState({ view: 'downloads' }, '', '#downloads');
        renderDownloadsView(false, { restoreScrollY: returnY });
        return;
    }

    if (targetView === 'live-hub' || targetView === 'live-taken' || targetView === 'live-hosted') {
        const returnY = originView === targetView
            ? originScrollY
            : (targetView === 'live-hub' && typeof state.liveHubScrollY === 'number' ? state.liveHubScrollY : 0);
        const hashMap = {
            'live-hub': '#live-quizzes',
            'live-taken': '#live-taken',
            'live-hosted': '#live-hosted'
        };
        state._pendingLiveReturnScroll = { view: targetView, y: returnY };
        window.history.replaceState({ view: targetView }, '', hashMap[targetView]);
        showView(targetView, false, { restoreScrollY: returnY });
        return;
    }

    const returnY = originView === 'history-fullscreen' ? originScrollY : 0;
    const { showAllHistoryFullScreen } = await import('./quizHistory.js');
    window.history.replaceState({ view: 'history-fullscreen' }, '', '#history');
    await showAllHistoryFullScreen(false, { resetPagination: false, restoreScrollY: returnY });
}

/**
 * Opens the dedicated Statistics view for a specific solo quiz.
 * @param {string} quizKey - Unique identifier of the quiz in history
 * @param {boolean} pushHash - Whether to push the #statistics hash into history
 * @param {string|null} origin - Caller origin ('home' | 'downloads' | 'history')
 * @param {Object} options - Optional originView, originScrollY, restoreScrollY
 */
export function openQuizStatistics(quizKey, pushHash = true, origin = null, options = {}) {
    if (!quizKey) return;
    const { originView = null, originScrollY = null, restoreScrollY = null } = options || {};
    const hasRestoreScroll = typeof restoreScrollY === 'number' && Number.isFinite(restoreScrollY) && restoreScrollY >= 0;

    state.currentStatsQuizKey = quizKey;
    state.currentLiveStatsContext = null;
    try {
        sessionStorage.setItem('nodal_last_stats_key', quizKey);
    } catch {}

    if (origin) {
        state.statisticsOrigin = origin;
        state.navRootOrigin = origin;
    } else if (!state.statisticsOrigin || state.statisticsOrigin.startsWith('live-')) {
        state.statisticsOrigin = state.navRootOrigin && !state.navRootOrigin.startsWith('live-')
            ? state.navRootOrigin
            : 'history';
    }

    const resolvedOriginView = originView
        ? normalizeStatsOriginView(originView)
        : (pushHash
            ? (state.statisticsOrigin === 'home'
                ? 'home'
                : (state.statisticsOrigin === 'downloads' ? 'downloads' : 'history-fullscreen'))
            : normalizeStatsOriginView(state.statsOriginView || state.statisticsOriginView || state.statisticsOrigin));

    state.statsOriginView = resolvedOriginView;
    state.statisticsOriginView = resolvedOriginView === 'home' ? 'start' : resolvedOriginView;

    if (typeof originScrollY === 'number' && Number.isFinite(originScrollY)) {
        state.statsOriginScrollY = originScrollY;
        state.statisticsOriginScrollY = originScrollY;
    } else if (pushHash) {
        const currentY = window.scrollY || document.documentElement.scrollTop || 0;
        state.statsOriginScrollY = currentY;
        state.statisticsOriginScrollY = currentY;
    }

    persistStatsMeta({ mode: 'solo', originView: state.statsOriginView, quizKey });

    resetStatsSummaryAnimationState();
    applyStatisticsViewMode('solo');
    updateStatsR2DegradedBanner();
    soloTakesPaginationKey = quizKey;
    soloTakesVisibleLimit = STATS_TAKES_PAGE_SIZE;
    renderQuizStatistics(quizKey);

    // Lazy-load solo takes for THIS quiz only if not yet loaded into local session cache
    const uid = state.currentUser?.uid || null;
    const localTakes = getQuizTakes(quizKey) || [];
    if (uid && isAppOnline() && localTakes.length === 0) {
        firebaseAdapter.loadTakesForKeys(uid, [quizKey])
            .then((takesMap) => {
                if (state.statsViewMode !== 'solo' || state.currentStatsQuizKey !== quizKey) return;
                const fetched = Array.isArray(takesMap?.[quizKey]) ? takesMap[quizKey] : [];
                if (fetched.length > 0) {
                    const dbAll = getAllQuizTakesDb() || {};
                    dbAll[quizKey] = fetched;
                    persistQuizTakesDb(dbAll);
                    renderQuizStatistics(quizKey);
                }
            })
            .catch(() => {});
    }

    if (pushHash) {
        if (window.location.hash !== '#statistics') {
            const stateObj = {
                view: 'statistics',
                mode: 'solo',
                quizKey,
                origin: state.statisticsOrigin,
                originView: state.statsOriginView,
                originScrollY: state.statsOriginScrollY,
                fromApp: true
            };
            if (window.location.hash === '#history-actions') {
                window.history.replaceState(stateObj, '', '#statistics');
            } else {
                window.history.pushState(stateObj, '', '#statistics');
            }
        }
        showView('statistics', false, hasRestoreScroll ? { restoreScrollY } : {});
    } else {
        showView('statistics', false, hasRestoreScroll ? { restoreScrollY } : {});
    }
    if (!hasRestoreScroll) {
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }
}

/**
 * Renders metrics, chart overview, and completed takes table for a solo quiz.
 * @param {string} quizKey - Quiz key to render statistics for
 */
export function renderQuizStatistics(quizKey) {
    applyStatisticsViewMode('solo');

    const db = state.quizHistory || {};
    const quizData = db[quizKey] || {};
    const title = quizData.fileName || (quizKey ? quizKey.replace(/_/g, ' ') : 'Quiz Statistics');

    if (elements.statisticsTitle) {
        elements.statisticsTitle.textContent = `${title} - Statistics`;
    }
    if (elements.statisticsBackBtn) {
        elements.statisticsBackBtn.title = getStatisticsBackTitle(state.statsOriginView);
    }

    renderStatisticsBreadcrumbs();
    renderReviewBreadcrumbs();
    updateStatisticsOfflineBar(quizKey);

    const takes = getQuizTakes(quizKey) || [];
    const takeCount = takes.length;

    if (elements.statisticsTakeCountBadge) {
        elements.statisticsTakeCountBadge.textContent = `${takeCount} ${takeCount === 1 ? 'Take' : 'Takes'}`;
    }

    let avgPerc = 0;
    let bestScore = 0;
    let bestTakeNum = 1;
    let latestDateInfo = { dateText: 'None', timeText: '', fullText: 'None' };

    if (takeCount > 0) {
        let totalPerc = 0;
        takes.forEach((t, idx) => {
            const perc = typeof t.percentage === 'number' ? t.percentage : 0;
            totalPerc += perc;
            if (perc >= bestScore) {
                bestScore = perc;
                bestTakeNum = t.takeNumber || (idx + 1);
            }
        });
        avgPerc = Math.round(totalPerc / takeCount);

        const lastTake = takes[takes.length - 1];
        latestDateInfo = formatStatsDateAndTimeRows(lastTake, 'Recent');
    }

    if (elements.statisticsSummary) {
        const avgColor = avgPerc >= 80 ? 'sem-text-tier-high' : avgPerc >= 60 ? 'sem-text-tier-mid' : 'sem-text-tier-low';
        const bestColor = bestScore >= 80 ? 'sem-text-tier-high' : bestScore >= 60 ? 'sem-text-tier-mid' : 'sem-text-tier-low';
        const animSig = `solo:${quizKey}:${takeCount}:${avgPerc}:${bestScore}:${latestDateInfo.fullText}`;
        const shouldAnimate = elements.statisticsSummary.dataset.statsAnimSig !== animSig;
        elements.statisticsSummary.dataset.statsAnimSig = animSig;

        elements.statisticsSummary.innerHTML = `
            <div class="stat-metric-card">
                <div class="text-gray-400 text-xs font-medium mb-1.5">Total Retakes</div>
                <div data-stat-counter="solo-retakes" class="text-2xl font-semibold sem-kpi-value-neutral tabular-nums">${shouldAnimate ? '' : takeCount}</div>
                <div class="text-[11px] text-gray-400 mt-1">${takeCount === 0 ? 'No takes recorded' : 'Completed sessions'}</div>
            </div>

            <div class="stat-metric-card">
                <div class="text-gray-400 text-xs font-medium mb-1.5">Average Score</div>
                <div data-stat-counter="solo-avg" class="text-2xl font-semibold tabular-nums ${avgColor}">${takeCount > 0 ? (shouldAnimate ? '' : `${avgPerc}%`) : '--'}</div>
                <div class="text-[11px] text-gray-400 mt-1">Across all retakes</div>
            </div>

            <div class="stat-metric-card">
                <div class="text-gray-400 text-xs font-medium mb-1.5">Best Score</div>
                <div data-stat-counter="solo-best" class="text-2xl font-semibold tabular-nums ${bestColor}">${takeCount > 0 ? (shouldAnimate ? '' : `${bestScore}%`) : '--'}</div>
                <div class="text-[11px] text-gray-400 mt-1">${takeCount > 0 ? `Achieved on Take #${bestTakeNum}` : 'No takes yet'}</div>
            </div>

            <div class="stat-metric-card">
                <div class="text-gray-400 text-xs font-medium mb-1.5">Latest Session</div>
                <div class="min-h-[2rem] flex flex-col justify-center leading-tight" title="${escapeHtml(latestDateInfo.fullText)}">
                    ${takeCount > 0 ? `
                        <div data-stat-counter="solo-latest-date" class="text-[11px] sm:text-xs font-semibold sem-kpi-value-neutral tabular-nums whitespace-nowrap">${escapeHtml(latestDateInfo.dateText)}</div>
                        ${latestDateInfo.timeText ? `<div data-stat-counter="solo-latest-time" class="text-[11px] sm:text-xs font-medium text-gray-300 tabular-nums whitespace-nowrap mt-0.5">${escapeHtml(latestDateInfo.timeText)}</div>` : ''}
                    ` : `
                        <div class="text-sm font-semibold sem-kpi-value-neutral">${escapeHtml(latestDateInfo.dateText)}</div>
                    `}
                </div>
                <div class="text-[11px] text-gray-400 mt-1">Last completed</div>
            </div>
        `;

        if (shouldAnimate) {
            const retakesEl = elements.statisticsSummary.querySelector('[data-stat-counter="solo-retakes"]');
            const avgEl = elements.statisticsSummary.querySelector('[data-stat-counter="solo-avg"]');
            const bestEl = elements.statisticsSummary.querySelector('[data-stat-counter="solo-best"]');
            const dateEl = elements.statisticsSummary.querySelector('[data-stat-counter="solo-latest-date"]');
            const timeEl = elements.statisticsSummary.querySelector('[data-stat-counter="solo-latest-time"]');
            if (retakesEl) animateNumberCounter(retakesEl, takeCount);
            if (takeCount > 0) {
                if (avgEl) animateNumberCounter(avgEl, avgPerc, { suffix: '%' });
                if (bestEl) animateNumberCounter(bestEl, bestScore, { suffix: '%' });
                if (dateEl) animateNumericText(dateEl, latestDateInfo.dateText);
                if (timeEl && latestDateInfo.timeText) animateNumericText(timeEl, latestDateInfo.timeText);
            }
        }
    }

    if (elements.statisticsTakesList) {
        if (takeCount === 0) {
            elements.statisticsTakesList.innerHTML = `
                <div class="p-8 text-center text-gray-400 space-y-2">
                    <p class="text-sm font-medium text-gray-300">No completed takes recorded yet</p>
                    <p class="text-xs text-gray-500 max-w-sm mx-auto">Complete this quiz to record your test scores and review every answer with explanations here.</p>
                </div>
            `;
            return;
        }

        if (soloTakesPaginationKey !== quizKey) {
            soloTakesPaginationKey = quizKey;
            soloTakesVisibleLimit = STATS_TAKES_PAGE_SIZE;
        }
        const reversedTakes = [...takes].reverse();
        const visibleTakes = reversedTakes.slice(0, soloTakesVisibleLimit);
        const remainingCount = Math.max(0, reversedTakes.length - visibleTakes.length);

        const rowsHtml = visibleTakes.map((take) => {
            const perc = typeof take.percentage === 'number' ? take.percentage : Math.round((take.score / (take.totalQuestions || 1)) * 100);
            const percBadgeClass = perc >= 80
                ? 'sem-pill-tier-high'
                : perc >= 60
                    ? 'sem-pill-tier-mid'
                    : 'sem-pill-tier-low';

            const scoreDisplay = `${take.score || 0} / ${take.totalQuestions || 0}`;
            const dateDisplay = take.formattedDate || (take.completedAt ? new Date(take.completedAt).toLocaleString() : 'N/A');

            const safeTakeId = escapeHtml(take.id);
            const safeTakeNum = escapeHtml(take.takeNumber || 1);
            return `
                <div class="p-3.5 sm:p-4 hover:bg-white/[0.025] transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3" data-take-id="${safeTakeId}">
                    <div class="flex items-center gap-3 min-w-0">
                        <div class="w-8 h-8 rounded-lg bg-white/[0.04] border border-white/[0.08] text-gray-300 flex items-center justify-center font-mono font-medium text-xs flex-shrink-0">
                            #${safeTakeNum}
                        </div>
                        <div class="min-w-0">
                            <div class="flex items-center gap-2">
                                <span class="text-sm font-medium text-white">Take #${safeTakeNum}</span>
                                <span class="text-xs font-medium px-2 py-0.5 rounded-md tabular-nums ${percBadgeClass}">${perc}%</span>
                            </div>
                            <p class="text-xs text-gray-400 mt-0.5">${escapeHtml(dateDisplay)}</p>
                        </div>
                    </div>

                    <div class="flex items-center justify-between sm:justify-end gap-3 sm:gap-4 pl-11 sm:pl-0">
                        <div class="text-right">
                            <span class="text-xs text-gray-400 block sm:hidden">Score</span>
                            <span class="text-sm font-mono font-medium tabular-nums text-gray-200">${escapeHtml(scoreDisplay)}</span>
                        </div>
                        <button type="button" class="review-take-btn sem-btn-review text-xs font-medium py-1.5 px-3 rounded-lg flex items-center gap-1.5 cursor-pointer" data-take-id="${safeTakeId}">
                            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.75" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"></path>
                                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.75" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"></path>
                            </svg>
                            <span>Review</span>
                        </button>
                    </div>
                </div>
            `;
        }).join('');

        const loadMoreHtml = remainingCount > 0 ? `
            <div class="p-3.5 flex flex-col sm:flex-row items-center justify-between gap-2 bg-white/[0.015]">
                <span class="text-xs text-gray-400 tabular-nums">Showing ${visibleTakes.length} of ${reversedTakes.length} takes</span>
                <button type="button" id="stats-solo-load-more-btn" class="px-3.5 py-1.5 rounded-lg text-xs font-medium bg-white/[0.05] hover:bg-white/[0.09] text-gray-200 border border-white/[0.1] transition-colors cursor-pointer">
                    Load ${Math.min(STATS_TAKES_PAGE_SIZE, remainingCount)} more (${remainingCount} left)
                </button>
            </div>
        ` : '';

        elements.statisticsTakesList.innerHTML = rowsHtml + loadMoreHtml;

        const loadMoreBtn = elements.statisticsTakesList.querySelector('#stats-solo-load-more-btn');
        if (loadMoreBtn) {
            loadMoreBtn.addEventListener('click', () => {
                soloTakesVisibleLimit += STATS_TAKES_PAGE_SIZE;
                renderQuizStatistics(quizKey);
            });
        }

        elements.statisticsTakesList.querySelectorAll('.review-take-btn').forEach(btn => {
            btn.addEventListener('click', async () => {
                const takeId = btn.dataset.takeId;
                let foundTake = takes.find(t => String(t.id) === String(takeId));
                if (!foundTake) return;

                // Hydrate full solo take / quiz questions only on-demand when opening Review
                const offlineTakes = getOfflineDownloadedTakes()?.[quizKey];
                const offlineMatch = Array.isArray(offlineTakes)
                    ? offlineTakes.find((t) => String(t?.id) === String(takeId))
                    : null;
                const offlineQuiz = getOfflineDownloadedQuizzes()?.[quizKey] || null;
                let quizQuestions = Array.isArray(foundTake.questions) && foundTake.questions.length > 0
                    ? foundTake.questions
                    : (Array.isArray(state.quizHistory?.[quizKey]?.questions) && state.quizHistory[quizKey].questions.length > 0
                        ? state.quizHistory[quizKey].questions
                        : (Array.isArray(offlineMatch?.questions) && offlineMatch.questions.length > 0
                            ? offlineMatch.questions
                            : (Array.isArray(offlineQuiz?.questions) ? offlineQuiz.questions : [])));

                let resolvedTake = (Array.isArray(foundTake.userAnswers) && foundTake.userAnswers.length > 0)
                    ? foundTake
                    : (offlineMatch && Array.isArray(offlineMatch.userAnswers) && offlineMatch.userAnswers.length > 0 ? { ...foundTake, ...offlineMatch } : foundTake);

                const needsTakeHydration = Boolean(resolvedTake.archivedToR2 || resolvedTake.r2Key) && (!Array.isArray(resolvedTake.userAnswers) || resolvedTake.userAnswers.length === 0);
                const needsQuizHydration = quizQuestions.length === 0 && Boolean(state.quizHistory?.[quizKey]?.archivedToR2 || state.quizHistory?.[quizKey]?.r2Key);

                if ((needsTakeHydration || needsQuizHydration) && isAppOnline()) {
                    const labelEl = btn.querySelector('span');
                    const prevLabel = labelEl ? labelEl.textContent : 'Review';
                    btn.disabled = true;
                    if (labelEl) labelEl.textContent = 'Loading…';
                    try {
                        if (needsTakeHydration) {
                            const archivedItems = await firebaseAdapter.hydrateArchivedSoloTakes(quizKey, {
                                r2Key: resolvedTake.r2Key || null
                            }).catch(() => null);
                            if (Array.isArray(archivedItems)) {
                                const hydratedMatch = archivedItems.find((t) => String(t?.id) === String(takeId));
                                if (hydratedMatch) {
                                    resolvedTake = { ...resolvedTake, ...hydratedMatch };
                                    if (Array.isArray(hydratedMatch.questions) && hydratedMatch.questions.length > 0) {
                                        quizQuestions = hydratedMatch.questions;
                                    }
                                    const dbAll = getAllQuizTakesDb() || {};
                                    const curList = Array.isArray(dbAll[quizKey]) ? dbAll[quizKey] : [];
                                    dbAll[quizKey] = curList.map((t) => (String(t?.id) === String(takeId) ? resolvedTake : t));
                                    persistQuizTakesDb(dbAll);
                                }
                            }
                        }
                        if (quizQuestions.length === 0 && needsQuizHydration) {
                            const fullQuiz = await firebaseAdapter.hydrateArchivedSoloQuiz(quizKey).catch(() => null);
                            if (Array.isArray(fullQuiz?.questions) && fullQuiz.questions.length > 0) {
                                quizQuestions = fullQuiz.questions;
                                if (state.quizHistory?.[quizKey]) {
                                    state.quizHistory[quizKey] = { ...state.quizHistory[quizKey], ...fullQuiz };
                                }
                            }
                        }
                    } finally {
                        btn.disabled = false;
                        if (labelEl) labelEl.textContent = prevLabel;
                    }
                }

                if ((!Array.isArray(resolvedTake.userAnswers) || resolvedTake.userAnswers.length === 0) && quizQuestions.length === 0) {
                    updateStatsR2DegradedBanner({ forceShow: isR2Degraded() });
                    showToast(
                        isR2Degraded()
                            ? 'Archive storage is unreachable right now. Summary stats are shown, and full review will load once reconnected.'
                            : 'Detailed answer review is unavailable for this archived take.',
                        4200,
                        'warning'
                    );
                    return;
                }

                state.reviewOriginScrollY = window.scrollY || document.documentElement.scrollTop || 0;
                const takeWithQuestions = quizQuestions.length > 0 && (!Array.isArray(resolvedTake.questions) || resolvedTake.questions.length === 0)
                    ? { ...resolvedTake, questions: quizQuestions }
                    : resolvedTake;
                openTestReview(takeWithQuestions, 'statistics');
            });
        });
    }
}

/**
 * Opens #statistics-view in 'live-taken' mode for a Taken Live Quiz series bundle.
 * @param {Object} bundleOrRecord - Consolidated series bundle or single joined live record
 * @param {Object|null} selectedRecord - Anchor joined record
 * @param {Object} options - { originView, originScrollY, restoreScrollY, pushHash }
 */
export function openLiveTakenStatistics(bundleOrRecord, selectedRecord = null, options = {}) {
    if (!bundleOrRecord) return;
    const {
        originView = null,
        originScrollY = null,
        restoreScrollY = null,
        pushHash = true
    } = options || {};

    const takes = Array.isArray(bundleOrRecord.takes)
        ? bundleOrRecord.takes
        : [selectedRecord || bundleOrRecord].filter(Boolean);
    if (takes.length === 0) return;

    const bundle = Array.isArray(bundleOrRecord.takes)
        ? bundleOrRecord
        : {
            seriesKey: bundleOrRecord.liveSeriesKey || bundleOrRecord._seriesKey || bundleOrRecord.sessionId || '',
            takes,
            selectedTakeIndex: 0,
            summary: {
                totalTakes: takes.length,
                bestScore: Math.max(...takes.map((t) => Number(t.score) || 0)),
                avgScore: Math.round(takes.reduce((sum, t) => sum + (Number(t.score) || 0), 0) / takes.length),
                bestAccuracyPct: Math.max(...takes.map((t) => Number(t.accuracyPct) || 0)),
                avgAccuracyPct: Math.round(takes.reduce((sum, t) => sum + (Number(t.accuracyPct) || 0), 0) / takes.length),
                bestRank: (() => {
                    const pos = takes.map((t) => Number(t.rank) || 0).filter((r) => r > 0);
                    return pos.length > 0 ? Math.min(...pos) : 0;
                })(),
                bestStreak: Math.max(...takes.map((t) => Number(t.bestStreak) || 0))
            }
        };

    const resolvedOriginView = originView
        ? normalizeStatsOriginView(originView)
        : normalizeStatsOriginView(state.statsOriginView || 'live-hub');

    const capturedScrollY = (typeof originScrollY === 'number' && Number.isFinite(originScrollY))
        ? originScrollY
        : (pushHash ? (window.scrollY || document.documentElement.scrollTop || 0) : (state.statsOriginScrollY || 0));

    state.statsViewMode = 'live-taken';
    state.statsOriginView = resolvedOriginView;
    state.statsOriginScrollY = capturedScrollY;
    state.statisticsOrigin = resolvedOriginView;
    state.statisticsOriginView = resolvedOriginView;
    state.statisticsOriginScrollY = capturedScrollY;
    state.navRootOrigin = 'live-hub';
    state.currentStatsQuizKey = null;

    const anchor = selectedRecord || takes[takes.length - 1];
    const context = {
        mode: 'live-taken',
        seriesKey: bundle.seriesKey || anchor?.liveSeriesKey || anchor?.sessionId || '',
        bundle,
        selectedRecord: anchor
    };
    state.currentLiveStatsContext = context;
    persistStatsMeta({
        mode: 'live-taken',
        originView: resolvedOriginView,
        seriesKey: context.seriesKey
    });

    resetStatsSummaryAnimationState();
    renderLiveTakenStatistics(context);

    const hasRestoreScroll = typeof restoreScrollY === 'number' && Number.isFinite(restoreScrollY) && restoreScrollY >= 0;
    if (pushHash && window.location.hash !== '#statistics') {
        window.history.pushState({
            view: 'statistics',
            mode: 'live-taken',
            seriesKey: context.seriesKey,
            origin: resolvedOriginView,
            originView: resolvedOriginView,
            originScrollY: capturedScrollY,
            fromApp: true
        }, '', '#statistics');
    }
    showView('statistics', false, hasRestoreScroll ? { restoreScrollY } : {});

    // Fetch all takes for THIS specific taken quiz series if full taken history isn't loaded yet
    const uid = state.currentUser?.uid || null;
    const hasFullTakenHistory = Boolean(
        state.liveTaken &&
        state.liveTaken.uid === uid &&
        state.liveTaken.loadedMode === 'paginated' &&
        !state.liveTaken.hasMore
    );
    const sourceQuizKey = anchor?.sourceQuizKey || takes.find((t) => t?.sourceQuizKey)?.sourceQuizKey || null;
    if (uid && isAppOnline() && !hasFullTakenHistory && (context.seriesKey || sourceQuizKey)) {
        setStatisticsLoading(true);
        firebaseAdapter.fetchTakenLiveSeriesTakes(uid, {
            seriesKey: context.seriesKey || null,
            sourceQuizKey
        })
            .then((cloudTakes) => {
                if (state.statsViewMode !== 'live-taken' || state.currentLiveStatsContext !== context) {
                    return;
                }
                if (Array.isArray(cloudTakes) && cloudTakes.length > 0) {
                    const mergedBundle = buildLiveSeriesStatsBundle(
                        [...takes, ...cloudTakes],
                        anchor,
                        { kind: 'joined', currentUid: uid }
                    );
                    if (mergedBundle.takes.length > 0) {
                        context.bundle = mergedBundle;
                        context.selectedRecord = mergedBundle.takes[mergedBundle.takes.length - 1] || anchor;
                        renderLiveTakenStatistics(context);
                    }
                }
            })
            .catch(() => {})
            .finally(() => {
                if (state.currentLiveStatsContext === context) {
                    setStatisticsLoading(false);
                }
            });
    }
}

/**
 * Renders Taken Live Quiz KPI cards and session history inside #statistics-view.
 * @param {Object} context - { bundle, selectedRecord }
 */
export function renderLiveTakenStatistics(context) {
    applyStatisticsViewMode('live-taken');

    const bundle = context?.bundle || {};
    const takes = Array.isArray(bundle.takes) ? bundle.takes : [];
    const latest = takes[takes.length - 1] || context?.selectedRecord || {};
    const summary = bundle.summary || {};

    const quizTitle = latest.quizTitle || 'Live Quiz';
    if (elements.statisticsTitle) {
        elements.statisticsTitle.textContent = `${quizTitle} – Statistics`;
    }
    if (elements.statisticsBackBtn) {
        elements.statisticsBackBtn.title = getStatisticsBackTitle(state.statsOriginView);
    }

    renderStatisticsBreadcrumbs();
    renderReviewBreadcrumbs();

    const takesCount = takes.length;
    const isSingle = takesCount <= 1;
    const latestScore = Number(latest.score) || 0;
    const bestScore = Number(summary.bestScore ?? latestScore) || 0;
    const avgScore = Number(summary.avgScore ?? latestScore) || 0;
    const latestAccuracy = Number(latest.accuracyPct) || 0;
    const avgAccuracy = Number(summary.avgAccuracyPct ?? latestAccuracy) || 0;
    const bestAccuracy = Number(summary.bestAccuracyPct ?? latestAccuracy) || 0;
    const latestRank = Number(latest.rank) || 0;
    const latestPlayerCount = Number(latest.playerCount) || 0;
    const bestRank = Number(summary.bestRank ?? latestRank) || 0;
    const bestStreak = Number(summary.bestStreak ?? latest.bestStreak) || 0;
    const questionCount = Number(latest.totalQuestions)
        || (Array.isArray(latest.answerReview) ? latest.answerReview.length : 0);
    const latestCorrect = Number(latest.correctCount) || 0;
    const latestAnswered = Number(latest.answeredCount) || questionCount;
    const latestDate = formatStatsDateTime(latest.endedAt || latest.createdAt, 'Recent');
    const participantName = String(latest.participantName || latest.nickname || '').trim();
    const durationText = formatDurationCompact(latest.durationMs ?? latest.elapsedMs);

    const liveTakenSections = elements.statsLiveTakenSections || document.getElementById('stats-live-taken-sections');
    if (liveTakenSections) {
        const metaChips = [
            `<span class="stats-live-chip sem-pill-primary inline-flex items-center gap-1.5 text-[11px] font-medium px-2 py-0.5 rounded-md">Live Quiz</span>`,
            participantName ? `<span class="text-xs text-gray-300 font-medium">Player: <strong class="text-white">${escapeHtml(participantName)}</strong></span>` : '',
            bestStreak > 0 ? `<span class="text-xs text-gray-400">Best Streak: <strong class="sem-text-primary">${bestStreak}x</strong></span>` : '',
            latest.hostName ? `<span class="text-xs text-gray-400">Host: <strong class="text-gray-200">${escapeHtml(latest.hostName)}</strong></span>` : ''
        ].filter(Boolean).join('<span class="text-gray-600" aria-hidden="true">•</span>');

        liveTakenSections.innerHTML = `
            <div class="stats-live-context-bar p-3 rounded-xl bg-white/[0.02] border border-white/[0.08] flex flex-wrap items-center justify-between gap-2 text-xs">
                <div class="flex flex-wrap items-center gap-2 min-w-0">
                    ${metaChips}
                </div>
                <span class="text-[11px] text-gray-400">Personal Live Statistics</span>
            </div>
        `;
    }

    if (elements.statisticsTakeCountBadge) {
        elements.statisticsTakeCountBadge.textContent = `${takesCount} ${takesCount === 1 ? 'Session' : 'Sessions'}`;
    }

    if (elements.statisticsSummary) {
        const accValue = isSingle ? latestAccuracy : avgAccuracy;
        const accColor = accValue >= 80 ? 'sem-text-tier-high' : accValue >= 60 ? 'sem-text-tier-mid' : 'sem-text-tier-low';

        const card1Label = isSingle ? 'Latest Score' : 'Best Score';
        const card1Numeric = isSingle ? latestScore : bestScore;
        const card1Value = `${card1Numeric} pts`;
        const card1Sub = isSingle
            ? `${latestCorrect} / ${questionCount || latestAnswered} correct`
            : `Latest: ${latestScore} pts • Avg: ${avgScore} pts`;

        const card2Label = isSingle ? 'Accuracy' : 'Avg Accuracy';
        const card2Value = `${accValue}%`;
        const card2Sub = isSingle
            ? `${latestCorrect} of ${latestAnswered || questionCount} answered`
            : `Best: ${bestAccuracy}% accuracy`;

        const card3Label = isSingle ? (durationText ? 'Rank / Time' : 'Final Rank') : 'Attempts Taken';
        const card3Value = isSingle
            ? (latestRank > 0 ? `#${latestRank}${latestPlayerCount > 0 ? ` / ${latestPlayerCount}` : ''}` : 'Completed')
            : String(takesCount);
        const card3Sub = isSingle
            ? (durationText ? `Duration: ${durationText}` : `Best Streak: ${bestStreak}x`)
            : (bestRank > 0 ? `Best Rank: #${bestRank}` : `Best Streak: ${bestStreak}x`);

        const animSig = `live-taken:${context?.seriesKey || latest.sessionId || ''}:${takesCount}:${card1Numeric}:${accValue}:${card3Value}:${questionCount}`;
        const shouldAnimate = elements.statisticsSummary.dataset.statsAnimSig !== animSig;
        elements.statisticsSummary.dataset.statsAnimSig = animSig;

        elements.statisticsSummary.innerHTML = `
            <div class="stat-metric-card">
                <div class="text-gray-400 text-xs font-medium mb-1.5">${escapeHtml(card1Label)}</div>
                <div data-stat-counter="taken-score" class="text-2xl font-semibold sem-kpi-value-neutral tabular-nums">${shouldAnimate ? '' : escapeHtml(card1Value)}</div>
                <div class="text-[11px] text-gray-400 mt-1">${escapeHtml(card1Sub)}</div>
            </div>

            <div class="stat-metric-card">
                <div class="text-gray-400 text-xs font-medium mb-1.5">${escapeHtml(card2Label)}</div>
                <div data-stat-counter="taken-acc" class="text-2xl font-semibold tabular-nums ${accColor}">${shouldAnimate ? '' : escapeHtml(card2Value)}</div>
                <div class="text-[11px] text-gray-400 mt-1">${escapeHtml(card2Sub)}</div>
            </div>

            <div class="stat-metric-card">
                <div class="text-gray-400 text-xs font-medium mb-1.5">${escapeHtml(card3Label)}</div>
                <div data-stat-counter="taken-rank" class="text-2xl font-semibold sem-kpi-value-neutral tabular-nums">${shouldAnimate && (!isSingle || latestRank > 0) ? '' : escapeHtml(card3Value)}</div>
                <div class="text-[11px] text-gray-400 mt-1">${escapeHtml(card3Sub)}</div>
            </div>

            <div class="stat-metric-card">
                <div class="text-gray-400 text-xs font-medium mb-1.5">Questions</div>
                <div data-stat-counter="taken-questions" class="text-2xl font-semibold sem-kpi-value-neutral tabular-nums">${shouldAnimate ? '' : questionCount}</div>
                <div class="text-[11px] text-gray-400 mt-1 truncate" title="${escapeHtml(latestDate)}">${escapeHtml(latestDate)}</div>
            </div>
        `;

        if (shouldAnimate) {
            const scoreEl = elements.statisticsSummary.querySelector('[data-stat-counter="taken-score"]');
            const accEl = elements.statisticsSummary.querySelector('[data-stat-counter="taken-acc"]');
            const rankEl = elements.statisticsSummary.querySelector('[data-stat-counter="taken-rank"]');
            const qEl = elements.statisticsSummary.querySelector('[data-stat-counter="taken-questions"]');
            if (scoreEl) animateNumberCounter(scoreEl, card1Numeric, { suffix: ' pts' });
            if (accEl) animateNumberCounter(accEl, accValue, { suffix: '%' });
            if (rankEl) {
                if (isSingle) {
                    if (latestRank > 0) animateNumericText(rankEl, card3Value);
                } else {
                    animateNumberCounter(rankEl, takesCount);
                }
            }
            if (qEl) animateNumberCounter(qEl, questionCount);
        }
    }

    if (elements.statisticsTakesList) {
        if (takesCount === 0) {
            elements.statisticsTakesList.innerHTML = `
                <div class="p-8 text-center text-gray-400 space-y-2">
                    <p class="text-sm font-medium text-gray-300">No live quiz sessions recorded</p>
                    <p class="text-xs text-gray-500 max-w-sm mx-auto">Join and complete a live quiz to inspect your session stats and answer review here.</p>
                </div>
            `;
            return;
        }

        const seriesSig = String(context?.seriesKey || latest.sessionId || '');
        if (takenTakesPaginationSeries !== seriesSig) {
            takenTakesPaginationSeries = seriesSig;
            takenTakesVisibleLimit = STATS_TAKES_PAGE_SIZE;
        }

        const reversedTakes = [...takes].reverse();
        const visibleTakes = reversedTakes.slice(0, takenTakesVisibleLimit);
        const remainingCount = Math.max(0, reversedTakes.length - visibleTakes.length);

        const rowsHtml = visibleTakes.map((take, revIdx) => {
            const takeNum = take.takeNumber || (takesCount - revIdx);
            const acc = Number(take.accuracyPct) || 0;
            const percBadgeClass = acc >= 80
                ? 'sem-pill-tier-high'
                : acc >= 60
                    ? 'sem-pill-tier-mid'
                    : 'sem-pill-tier-low';

            const rankText = Number(take.rank) > 0
                ? `#${Number(take.rank)}${Number(take.playerCount) > 0 ? ` of ${Number(take.playerCount)}` : ''}`
                : 'Completed';
            const roomCode = take.roomCode || 'LIVE';
            const dateDisplay = formatStatsDateTime(take.endedAt || take.createdAt, 'Recent');
            const totalQ = Number(take.totalQuestions) || (Array.isArray(take.answerReview) ? take.answerReview.length : 0);
            const correctCount = Number(take.correctCount) || 0;
            const scorePts = Number(take.score) || 0;
            const sid = String(take.sessionId || take.id || `session-${takeNum}`);
            const hasReview = (Array.isArray(take.answerReview) && take.answerReview.length > 0) || Boolean(take.archivedToR2 || take.r2Key);
            const hostPart = take.hostName ? ` • Host: ${take.hostName}` : '';

            return `
                <div class="p-3.5 sm:p-4 hover:bg-white/[0.025] transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3" data-session-id="${escapeHtml(sid)}">
                    <div class="flex items-center gap-3 min-w-0">
                        <div class="w-8 h-8 rounded-lg bg-white/[0.04] border border-white/[0.08] text-gray-300 flex items-center justify-center font-mono font-medium text-xs flex-shrink-0">
                            #${escapeHtml(takeNum)}
                        </div>
                        <div class="min-w-0">
                            <div class="flex flex-wrap items-center gap-1.5 sm:gap-2">
                                <span class="text-sm font-medium text-white">Session #${escapeHtml(takeNum)}</span>
                                <span class="sem-pill-neutral text-[11px] font-mono font-medium px-2 py-0.5 rounded-md">Room ${escapeHtml(roomCode)}</span>
                                <span class="text-xs font-medium px-2 py-0.5 rounded-md tabular-nums ${percBadgeClass}">${acc}%</span>
                                <span class="text-xs font-medium ${Number(take.rank) === 1 ? 'sem-text-secondary' : 'sem-text-muted'}">${escapeHtml(rankText)}</span>
                            </div>
                            <p class="text-xs text-gray-400 mt-0.5 truncate">${escapeHtml(dateDisplay + hostPart)}</p>
                        </div>
                    </div>

                    <div class="flex items-center justify-between sm:justify-end gap-3 sm:gap-4 pl-11 sm:pl-0">
                        <div class="text-left sm:text-right">
                            <span class="text-sm font-mono font-medium tabular-nums text-gray-200 block">${scorePts} pts</span>
                            <span class="text-[11px] text-gray-400">${correctCount} / ${totalQ} correct</span>
                        </div>
                        <button type="button" class="review-live-take-btn sem-btn-review text-xs font-medium py-1.5 px-3 rounded-lg flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed" data-session-id="${escapeHtml(sid)}" ${hasReview ? '' : 'title="Detailed answer review unavailable for this older session"'}>
                            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.75" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"></path>
                                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.75" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"></path>
                            </svg>
                            <span>Review Test</span>
                        </button>
                    </div>
                </div>
            `;
        }).join('');

        const loadMoreHtml = remainingCount > 0 ? `
            <div class="p-3.5 flex flex-col sm:flex-row items-center justify-between gap-2 bg-white/[0.015]">
                <span class="text-xs text-gray-400 tabular-nums">Showing ${visibleTakes.length} of ${reversedTakes.length} sessions</span>
                <button type="button" id="stats-taken-load-more-btn" class="px-3.5 py-1.5 rounded-lg text-xs font-medium bg-white/[0.05] hover:bg-white/[0.09] text-gray-200 border border-white/[0.1] transition-colors cursor-pointer">
                    Load ${Math.min(STATS_TAKES_PAGE_SIZE, remainingCount)} more (${remainingCount} left)
                </button>
            </div>
        ` : '';

        elements.statisticsTakesList.innerHTML = rowsHtml + loadMoreHtml;
        updateStatsR2DegradedBanner();

        const loadMoreBtn = elements.statisticsTakesList.querySelector('#stats-taken-load-more-btn');
        if (loadMoreBtn) {
            loadMoreBtn.addEventListener('click', () => {
                takenTakesVisibleLimit += STATS_TAKES_PAGE_SIZE;
                renderLiveTakenStatistics(context);
            });
        }

        elements.statisticsTakesList.querySelectorAll('.review-live-take-btn').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const sid = btn.dataset.sessionId;
                const foundIdx = takes.findIndex((t, idx) => String(t.sessionId || t.id || `session-${t.takeNumber || idx + 1}`) === sid);
                let found = foundIdx >= 0 ? takes[foundIdx] : null;
                if (!found) return;

                // Hydrate archived (>30d R2) joined live record ONLY when user clicks Review Test
                const needsHydration = Boolean(found.archivedToR2 || found.r2Key) && (!Array.isArray(found.answerReview) || found.answerReview.length === 0);
                if (needsHydration) {
                    if (!isAppOnline()) {
                        showToast('Connect to the internet to load archived session review details.', 3500, 'info');
                        return;
                    }
                    const labelEl = btn.querySelector('span');
                    const prevLabel = labelEl ? labelEl.textContent : 'Review Test';
                    btn.disabled = true;
                    if (labelEl) labelEl.textContent = 'Loading…';
                    try {
                        const hydrated = await firebaseAdapter.hydrateLiveJoinedRecord(found);
                        if (hydrated && hydrated !== found) {
                            found = hydrated;
                            takes[foundIdx] = hydrated;
                        }
                    } finally {
                        btn.disabled = false;
                        if (labelEl) labelEl.textContent = prevLabel;
                    }
                    if (!Array.isArray(found.answerReview) || found.answerReview.length === 0) {
                        updateStatsR2DegradedBanner({ forceShow: Boolean(found._r2HydrationFailed || isR2Degraded()) });
                        showToast(
                            found._r2HydrationFailed || isR2Degraded()
                                ? 'Archive storage is unreachable right now. Summary stats remain visible; full review will load once reconnected.'
                                : 'Detailed answer review is unavailable for this older session.',
                            4200,
                            'warning'
                        );
                        return;
                    }
                }

                state.reviewOriginScrollY = window.scrollY || document.documentElement.scrollTop || 0;
                const payload = normalizeLiveAttemptToReviewPayload(found);
                openTestReview(payload, 'statistics');
            });
        });
    }
}

/**
 * Verifies authenticated host ownership for a hosted live report.
 * @param {Object} report
 * @returns {boolean}
 */
export function isVerifiedHostedReportOwner(report) {
    const uid = state.currentUser?.uid ? String(state.currentUser.uid) : '';
    const hostUid = report?.hostUid ? String(report.hostUid) : '';
    return Boolean(uid && hostUid && hostUid === uid);
}

function summarizeHostedTakes(takes = []) {
    const valid = Array.isArray(takes) ? takes : [];
    const totalTakes = valid.length;
    const avgClassAccuracyPct = totalTakes > 0
        ? Math.round(valid.reduce((sum, t) => sum + (Number(t.classAccuracyPct) || 0), 0) / totalTakes)
        : 0;
    const bestClassAccuracyPct = totalTakes > 0
        ? Math.max(...valid.map((t) => Number(t.classAccuracyPct) || 0))
        : 0;
    const highestTopScore = totalTakes > 0
        ? Math.max(...valid.map((t) => Number(t.topScore) || 0))
        : 0;
    const totalParticipantsAcrossTakes = valid.reduce((sum, t) => sum + (Number(t.playerCount) || 0), 0);
    return {
        totalTakes,
        avgClassAccuracyPct,
        bestClassAccuracyPct,
        highestTopScore,
        totalParticipantsAcrossTakes
    };
}

function hasParticipantSubmittedAnswers(sessionRec, participant) {
    if (!participant || typeof participant !== 'object') return false;
    if (Array.isArray(participant.answers) && participant.answers.length > 0) return true;
    if (participant.answers && typeof participant.answers === 'object' && Object.keys(participant.answers).length > 0) return true;
    if (
        participant.uid &&
        sessionRec?.hostUid &&
        String(participant.uid) === String(sessionRec.hostUid) &&
        Array.isArray(sessionRec?.hostPersonalStats?.answerReview) &&
        sessionRec.hostPersonalStats.answerReview.length > 0
    ) {
        return true;
    }
    return false;
}

function canInspectParticipantAnswers(sessionRec, participant) {
    if (!participant || typeof participant !== 'object') return false;
    if (hasParticipantSubmittedAnswers(sessionRec, participant)) return true;
    const breakdown = normalizeRtdbArray(sessionRec?.questionBreakdown);
    return breakdown.length > 0;
}

function buildHostedParticipantReviewInput(sessionRec, participant, rankNum = 0, playerCount = 0) {
    const breakdown = normalizeRtdbArray(sessionRec?.questionBreakdown);
    const rawAnswers = Array.isArray(participant?.answers)
        ? participant.answers
        : (participant?.answers && typeof participant.answers === 'object'
            ? Object.values(participant.answers)
            : []);

    const answersByQIdx = new Map();
    rawAnswers.forEach((ans) => {
        if (!ans || typeof ans !== 'object') return;
        const qIdx = Number(ans.questionIndex);
        if (Number.isFinite(qIdx)) {
            answersByQIdx.set(qIdx, ans);
        }
    });

    let answerReview = [];
    if (
        answersByQIdx.size === 0 &&
        participant?.uid &&
        sessionRec?.hostUid &&
        String(participant.uid) === String(sessionRec.hostUid) &&
        Array.isArray(sessionRec?.hostPersonalStats?.answerReview) &&
        sessionRec.hostPersonalStats.answerReview.length > 0
    ) {
        answerReview = sessionRec.hostPersonalStats.answerReview;
    } else if (breakdown.length > 0) {
        const canonicalIndices = (
            Array.isArray(participant?.questionOrder) &&
            participant.questionOrder.length === breakdown.length
        )
            ? participant.questionOrder.map((v) => Number(v))
            : breakdown.map((q, idx) => (Number.isFinite(Number(q?.questionIndex)) ? Number(q.questionIndex) : idx));

        answerReview = canonicalIndices.map((cIdx, step) => {
            const qSnap = breakdown.find((q) => Number(q?.questionIndex) === cIdx) || breakdown[cIdx] || {};
            const pAns = answersByQIdx.get(cIdx) || null;
            const hasAns = Boolean(pAns && pAns.userChoice !== undefined && pAns.userChoice !== null && String(Array.isArray(pAns.userChoice) ? pAns.userChoice.join('') : pAns.userChoice).trim() !== '');
            return {
                step: step + 1,
                prompt: String(qSnap.prompt || `Question ${step + 1}`),
                type: String(qSnap.type || ''),
                options: Array.isArray(qSnap.options) ? qSnap.options : [],
                userChoice: hasAns ? pAns.userChoice : null,
                correctAnswer: qSnap.correctAnswer !== undefined ? qSnap.correctAnswer : '—',
                isCorrect: pAns ? pAns.isCorrect === true : false,
                isSkipped: !hasAns,
                pointsAwarded: Number(pAns?.pointsAwarded) || 0,
                explanation: String(qSnap.explanation || '')
            };
        });
    }

    const totalQuestions = Number(sessionRec?.totalQuestions) || answerReview.length;
    const correctCount = typeof participant?.correctCount === 'number'
        ? participant.correctCount
        : answerReview.filter((a) => a.isCorrect === true).length;
    const accuracyPct = totalQuestions > 0
        ? Math.round((correctCount / totalQuestions) * 100)
        : (Number(participant?.accuracyPct) || 0);

    return {
        ...sessionRec,
        sessionId: sessionRec?.sessionId || sessionRec?.id || '',
        quizTitle: sessionRec?.quizTitle || 'Live Quiz',
        participantName: String(participant?.nickname || 'Participant'),
        nickname: String(participant?.nickname || 'Participant'),
        rank: rankNum || Number(participant?.rank) || 0,
        playerCount: playerCount || Number(sessionRec?.playerCount) || 0,
        score: Number(participant?.score) || 0,
        correctCount,
        totalQuestions,
        accuracyPct,
        bestStreak: Number(participant?.bestStreak) || 0,
        answerReview,
        isHostParticipantReview: true,
        contextBadge: 'Participant Review',
        takeNumber: Number(sessionRec?.takeNumber) || 1
    };
}

function aggregateQuestionBreakdownAcrossTakes(takes = []) {
    const bucketMap = new Map();
    const orderedKeys = [];

    takes.forEach((take) => {
        const list = normalizeRtdbArray(take?.questionBreakdown);
        list.forEach((q, idx) => {
            if (!q || typeof q !== 'object') return;
            const promptText = String(q.prompt || '').trim();
            const key = promptText ? `p:${promptText.toLowerCase()}` : `i:${Number.isFinite(Number(q.questionIndex)) ? Number(q.questionIndex) : idx}`;
            if (!bucketMap.has(key)) {
                const entry = {
                    questionIndex: orderedKeys.length,
                    prompt: promptText || `Question ${orderedKeys.length + 1}`,
                    correctCount: 0,
                    totalCount: 0,
                    accuracyPct: 0
                };
                bucketMap.set(key, entry);
                orderedKeys.push(key);
            }
            const bucket = bucketMap.get(key);
            bucket.correctCount += Number(q.correctCount) || 0;
            bucket.totalCount += Number(q.totalCount) || 0;
        });
    });

    return orderedKeys.map((k) => {
        const b = bucketMap.get(k);
        return {
            ...b,
            accuracyPct: b.totalCount > 0 ? Math.round((b.correctCount / b.totalCount) * 100) : 0
        };
    });
}

/**
 * Opens #statistics-view in 'live-hosted' mode for a Hosted Live Quiz series bundle.
 * Strictly enforces authenticated host ownership before rendering host controls.
 * @param {Object} bundleOrRecord
 * @param {Object|null} selectedRecord
 * @param {Object} options
 */
export function openLiveHostedStatistics(bundleOrRecord, selectedRecord = null, options = {}) {
    if (!bundleOrRecord) return;
    const {
        originView = null,
        originScrollY = null,
        restoreScrollY = null,
        selectedSelection = null,
        pushHash = true
    } = options || {};

    const rawTakes = Array.isArray(bundleOrRecord.takes)
        ? bundleOrRecord.takes
        : [selectedRecord || bundleOrRecord].filter(Boolean);
    const takes = rawTakes.filter((t) => isVerifiedHostedReportOwner(t));
    if (takes.length === 0) {
        showToast('Host statistics are only available to the authenticated host of this session.', 3500, 'warning');
        return;
    }

    const bundle = {
        seriesKey: bundleOrRecord.seriesKey || takes[0]?.liveSeriesKey || takes[0]?.sessionId || '',
        takes,
        selectedTakeIndex: takes.length - 1,
        summary: summarizeHostedTakes(takes)
    };

    const resolvedOriginView = originView
        ? normalizeStatsOriginView(originView)
        : normalizeStatsOriginView(state.statsOriginView || 'live-hosted');

    const capturedScrollY = (typeof originScrollY === 'number' && Number.isFinite(originScrollY))
        ? originScrollY
        : (pushHash ? (window.scrollY || document.documentElement.scrollTop || 0) : (state.statsOriginScrollY || 0));

    state.statsViewMode = 'live-hosted';
    state.statsOriginView = resolvedOriginView;
    state.statsOriginScrollY = capturedScrollY;
    state.statisticsOrigin = resolvedOriginView;
    state.statisticsOriginView = resolvedOriginView;
    state.statisticsOriginScrollY = capturedScrollY;
    state.navRootOrigin = 'live-hub';
    state.currentStatsQuizKey = null;

    const anchor = (selectedRecord && isVerifiedHostedReportOwner(selectedRecord))
        ? selectedRecord
        : takes[takes.length - 1];

    let resolvedSelection = selectedSelection;
    if (!resolvedSelection) {
        resolvedSelection = takes.length > 1
            ? 'all'
            : String(anchor?.sessionId || anchor?.id || 'take-0');
    } else if (resolvedSelection !== 'all') {
        const hasMatch = takes.some((t, idx) => String(t.sessionId || t.id || `take-${idx}`) === String(resolvedSelection));
        if (!hasMatch) {
            resolvedSelection = takes.length > 1 ? 'all' : String(takes[0]?.sessionId || takes[0]?.id || 'take-0');
        }
    }

    const context = {
        mode: 'live-hosted',
        seriesKey: bundle.seriesKey || anchor?.liveSeriesKey || anchor?.sessionId || '',
        bundle,
        selectedRecord: anchor,
        selectedSelection: resolvedSelection,
        hostedWindowLimit: HOSTED_RECENT_WINDOW_SIZE
    };
    state.currentLiveStatsContext = context;
    persistStatsMeta({
        mode: 'live-hosted',
        originView: resolvedOriginView,
        seriesKey: context.seriesKey,
        selectedSelection: resolvedSelection
    });
    resetStatsSummaryAnimationState();

    const uid = state.currentUser?.uid || null;
    const hasFullHostedHistory = Boolean(
        state.liveHosted &&
        state.liveHosted.uid === uid &&
        state.liveHosted.loadedMode === 'paginated' &&
        !state.liveHosted.hasMore
    );
    const sourceQuizKey = anchor?.sourceQuizKey || takes.find((t) => t?.sourceQuizKey)?.sourceQuizKey || null;
    const needsSeriesFetch = Boolean(uid && isAppOnline() && !hasFullHostedHistory && (context.seriesKey || sourceQuizKey));
    const initialWindowTargets = resolvedSelection === 'all'
        ? takes.slice(-HOSTED_RECENT_WINDOW_SIZE)
        : [anchor].filter(Boolean);
    const needsR2Hydration = initialWindowTargets.some((t) => hostedSessionNeedsR2Hydration(t));

    renderLiveHostedStatistics(context);
    if (needsSeriesFetch || needsR2Hydration) {
        setStatisticsLoading(true);
    }

    const hasRestoreScroll = typeof restoreScrollY === 'number' && Number.isFinite(restoreScrollY) && restoreScrollY >= 0;
    if (pushHash && window.location.hash !== '#statistics') {
        window.history.pushState({
            view: 'statistics',
            mode: 'live-hosted',
            seriesKey: context.seriesKey,
            selectedSelection: resolvedSelection,
            origin: resolvedOriginView,
            originView: resolvedOriginView,
            originScrollY: capturedScrollY,
            fromApp: true
        }, '', '#statistics');
    }
    showView('statistics', false, hasRestoreScroll ? { restoreScrollY } : {});
    if (!hasRestoreScroll) {
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    if (needsSeriesFetch || needsR2Hydration) {
        (async () => {
            let workingTakes = takes;
            if (needsSeriesFetch) {
                const cloudSeriesTakes = await firebaseAdapter.fetchHostedLiveSeriesTakes(uid, {
                    seriesKey: context.seriesKey || null,
                    sourceQuizKey
                }).catch(() => []);
                if (Array.isArray(cloudSeriesTakes) && cloudSeriesTakes.length > 0) {
                    const ownedCloud = cloudSeriesTakes.filter((t) => isVerifiedHostedReportOwner(t));
                    if (ownedCloud.length > 0) {
                        const mergedBundle = buildLiveSeriesStatsBundle(
                            [...takes, ...ownedCloud],
                            anchor,
                            { kind: 'hosted', currentUid: uid }
                        );
                        if (mergedBundle.takes.length > 0) {
                            workingTakes = mergedBundle.takes;
                        }
                    }
                }
            }

            if (state.statsViewMode !== 'live-hosted' || state.currentLiveStatsContext !== context) {
                return;
            }

            // Update metadata & KPIs first, then hydrate ONLY the active window (recent 10 or single selected session)
            const activeSelNow = (!selectedSelection && workingTakes.length > 1)
                ? 'all'
                : (context.selectedSelection || (workingTakes.length > 1 ? 'all' : String(workingTakes[0]?.sessionId || workingTakes[0]?.id || 'take-0')));

            const targetsToHydrate = activeSelNow === 'all'
                ? workingTakes.slice(-(Number(context.hostedWindowLimit) || HOSTED_RECENT_WINDOW_SIZE))
                : workingTakes.filter((t, idx) => String(t.sessionId || t.id || `take-${idx}`) === String(activeSelNow));

            const unhydratedTargets = targetsToHydrate.filter((t) => hostedSessionNeedsR2Hydration(t));
            let hydratedSlice = [];
            if (unhydratedTargets.length > 0 && isAppOnline()) {
                hydratedSlice = await firebaseAdapter.hydrateLiveReports(unhydratedTargets, { concurrency: 4 }).catch(() => unhydratedTargets);
            }

            if (state.statsViewMode !== 'live-hosted' || state.currentLiveStatsContext !== context) {
                return;
            }

            const hydratedById = new Map();
            for (const ht of hydratedSlice) {
                const key = String(ht?.sessionId || ht?.id || '');
                if (key) hydratedById.set(key, ht);
            }

            const finalTakes = workingTakes.map((item) => {
                const key = String(item?.sessionId || item?.id || '');
                return (key && hydratedById.has(key)) ? { ...item, ...hydratedById.get(key) } : item;
            });

            context.bundle = {
                ...context.bundle,
                takes: finalTakes,
                summary: summarizeHostedTakes(finalTakes)
            };
            context.selectedSelection = activeSelNow;
            mergeHydratedHostedSessionsIntoContext(context, hydratedSlice);

            const anchorKey = String(context.selectedRecord?.sessionId || context.selectedRecord?.id || '');
            const matchedAnchor = finalTakes.find((t) => String(t?.sessionId || t?.id || '') === anchorKey);
            context.selectedRecord = matchedAnchor || finalTakes[finalTakes.length - 1];

            persistStatsMeta({
                mode: 'live-hosted',
                originView: resolvedOriginView,
                seriesKey: context.seriesKey,
                selectedSelection: context.selectedSelection
            });
            renderLiveHostedStatistics(context);
            if (hydratedSlice.some((t) => t?._r2HydrationFailed)) {
                updateStatsR2DegradedBanner({ forceShow: true });
            }
        })()
            .catch(() => {})
            .finally(() => {
                if (state.currentLiveStatsContext === context) {
                    setStatisticsLoading(false);
                }
            });
    }
}

/**
 * Renders mode-gated Host Statistics controls, KPI cards, Participant Leaderboard,
 * and Per-Question Accuracy Breakdown inside #statistics-view.
 * @param {Object} context
 */
export function renderLiveHostedStatistics(context) {
    if (state.statsViewMode !== 'live-hosted') {
        applyStatisticsViewMode(state.statsViewMode || 'solo');
        return;
    }

    const rawTakes = Array.isArray(context?.bundle?.takes) ? context.bundle.takes : [];
    const takes = rawTakes.filter((t) => isVerifiedHostedReportOwner(t));
    if (takes.length === 0) {
        applyStatisticsViewMode('solo');
        return;
    }

    applyStatisticsViewMode('live-hosted');

    const bundle = {
        ...(context?.bundle || {}),
        takes,
        summary: summarizeHostedTakes(takes)
    };
    if (context) {
        context.bundle = bundle;
    }

    const hasMultiTakes = takes.length > 1;
    let activeSelection = String(context?.selectedSelection || (hasMultiTakes ? 'all' : (takes[0].sessionId || takes[0].id || 'take-0')));
    if (activeSelection === 'all' && !hasMultiTakes) {
        activeSelection = String(takes[0].sessionId || takes[0].id || 'take-0');
    }
    let selectedTakeIdx = takes.findIndex((t, idx) => String(t.sessionId || t.id || `take-${idx}`) === activeSelection);
    if (activeSelection !== 'all' && selectedTakeIdx < 0) {
        if (hasMultiTakes) {
            activeSelection = 'all';
        } else {
            selectedTakeIdx = 0;
            activeSelection = String(takes[0].sessionId || takes[0].id || 'take-0');
        }
    }
    const isAllTakes = hasMultiTakes && activeSelection === 'all';
    const currentRec = !isAllTakes ? (takes[selectedTakeIdx >= 0 ? selectedTakeIdx : takes.length - 1] || takes[takes.length - 1]) : takes[takes.length - 1];
    const windowLimit = Math.min(
        takes.length,
        Math.max(HOSTED_RECENT_WINDOW_SIZE, Number(context?.hostedWindowLimit) || HOSTED_RECENT_WINDOW_SIZE)
    );
    const visibleTakes = isAllTakes ? takes.slice(-windowLimit) : [currentRec];
    const hiddenOlderSessionsCount = isAllTakes ? Math.max(0, takes.length - visibleTakes.length) : 0;

    if (context) {
        context.selectedSelection = activeSelection;
        context.selectedRecord = currentRec;
        context.hostedWindowLimit = windowLimit;
    }

    updateStatsR2DegradedBanner({ forceShow: visibleTakes.some((t) => Boolean(t?._r2HydrationFailed)) });

    const quizTitle = currentRec.quizTitle || 'Live Quiz';
    if (elements.statisticsTitle) {
        elements.statisticsTitle.textContent = `${quizTitle} – Statistics`;
    }
    if (elements.statisticsBackBtn) {
        elements.statisticsBackBtn.title = getStatisticsBackTitle(state.statsOriginView);
    }

    renderStatisticsBreadcrumbs();
    renderReviewBreadcrumbs();

    const liveHostSections = elements.statsLiveHostSections || document.getElementById('stats-live-host-sections');
    const liveHostPanels = elements.statsLiveHostPanels || document.getElementById('stats-live-host-panels');

    const totalQuestions = Number(currentRec.totalQuestions)
        || normalizeRtdbArray(currentRec.questionBreakdown).length
        || 0;
    const sourceQuizKey = currentRec.sourceQuizKey || takes.find((t) => t.sourceQuizKey)?.sourceQuizKey || null;
    const showHostAgain = canHostQuizAgain(sourceQuizKey);
    const singleLb = normalizeRtdbArray(currentRec.topLeaderboard);
    const singleSubmittedCount = singleLb.filter((p) => hasParticipantSubmittedAnswers(currentRec, p) || (Number(p?.answeredCount) || 0) > 0).length;
    const totalParticipantsAcrossTakes = Number(bundle.summary.totalParticipantsAcrossTakes)
        || takes.reduce((s, t) => s + (Number(t.playerCount) || normalizeRtdbArray(t.topLeaderboard).length), 0);

    if (liveHostSections) {
        const subLine = isAllTakes
            ? `${takes.length} ${takes.length === 1 ? 'take' : 'takes'} • ${totalParticipantsAcrossTakes} total ${totalParticipantsAcrossTakes === 1 ? 'participant' : 'participants'}`
            : `${totalQuestions} ${totalQuestions === 1 ? 'question' : 'questions'} • ${singleSubmittedCount} ${singleSubmittedCount === 1 ? 'submission' : 'submissions'}`;

        const switcherHtml = hasMultiTakes
            ? `
                <div class="flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-2 min-w-0 w-full lg:w-auto">
                    <label for="stats-host-session-select" class="text-xs font-semibold text-gray-300 shrink-0">Session:</label>
                    <select id="stats-host-session-select" class="rounded-lg px-2.5 py-1.5 text-xs font-semibold cursor-pointer min-w-0 w-full sm:w-auto sm:max-w-xs">
                        <option value="all"${isAllTakes ? ' selected' : ''}>${hiddenOlderSessionsCount > 0 ? `Recent ${visibleTakes.length} of ${takes.length} sessions` : `All Takes (${takes.length} sessions)`}</option>
                        ${[...takes].reverse().map((t, revIdx) => {
                            const origIdx = takes.length - 1 - revIdx;
                            const sid = String(t.sessionId || t.id || `take-${origIdx}`);
                            const takeNum = t.takeNumber || (origIdx + 1);
                            const roomLabel = t.roomCode || 'LIVE';
                            const dt = formatStatsDateTime(t.endedAt || t.createdAt, 'Recent');
                            const selectedAttr = (!isAllTakes && activeSelection === sid) ? ' selected' : '';
                            return `<option value="${escapeHtml(sid)}"${selectedAttr}>${escapeHtml(`Take #${takeNum} • Room ${roomLabel} • ${dt}`)}</option>`;
                        }).join('')}
                    </select>
                </div>
            `
            : `
                <div class="w-full lg:w-auto inline-flex items-center justify-center sm:justify-start gap-1.5 px-3 py-1.5 rounded-lg bg-gray-800/80 border border-gray-700/70 text-xs text-gray-300 font-medium">
                    <span class="font-mono font-bold sem-text-neutral shrink-0">Room ${escapeHtml(currentRec.roomCode || '------')}</span>
                    <span class="text-gray-600 shrink-0" aria-hidden="true">•</span>
                    <span class="whitespace-nowrap">${escapeHtml(formatStatsDateTime(currentRec.endedAt || currentRec.createdAt, 'Recent'))}</span>
                </div>
            `;

        liveHostSections.innerHTML = `
            <div class="stats-live-context-bar p-3.5 sm:p-4 rounded-xl bg-white/[0.02] border border-white/[0.08] space-y-3">
                <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5 lg:gap-3">
                    <div class="space-y-1.5 min-w-0">
                        <div class="flex items-center justify-between sm:justify-start gap-2 flex-wrap">
                            <span class="stats-live-chip sem-pill-primary inline-flex items-center gap-1.5 text-[11px] font-medium px-2 py-0.5 rounded-md shrink-0">Hosted Live Quiz</span>
                            ${!isAllTakes ? `<span class="sem-pill-neutral text-xs font-medium px-2 py-0.5 rounded-md shrink-0">Take #${escapeHtml(currentRec.takeNumber || 1)}</span>` : ''}
                        </div>
                        <p class="text-xs text-gray-300 leading-snug">${escapeHtml(subLine)}</p>
                    </div>
                    ${switcherHtml}
                </div>

                <div class="pt-2.5 border-t border-white/[0.07] flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                    <span class="text-[11px] text-gray-400">Host Session Controls</span>
                    <div class="stats-host-action-group grid grid-cols-2 gap-2 w-full sm:flex sm:flex-wrap sm:items-center sm:w-auto">
                        ${showHostAgain ? `
                            <button type="button" id="stats-host-again-btn" class="stats-host-action-btn stats-host-action-again col-span-2 w-full sm:w-auto min-h-[40px] sm:min-h-[34px] whitespace-nowrap px-3.5 py-2 rounded-lg text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer">
                                <svg class="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24" aria-hidden="true">
                                    <polygon points="5 3 19 12 5 21 5 3"></polygon>
                                </svg>
                                <span>Host Again</span>
                            </button>
                        ` : ''}
                        <button type="button" id="stats-host-export-csv-btn" class="stats-host-action-btn stats-host-action-export w-full sm:w-auto min-h-[40px] sm:min-h-[34px] whitespace-nowrap px-3.5 py-2 rounded-lg text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer">
                            <svg class="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24" aria-hidden="true">
                                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                                <polyline points="7 10 12 15 17 10"></polyline>
                                <line x1="12" y1="15" x2="12" y2="3"></line>
                            </svg>
                            <span>Export CSV</span>
                        </button>
                        <button type="button" id="stats-host-delete-session-btn" class="stats-host-action-btn stats-host-action-delete w-full sm:w-auto min-h-[40px] sm:min-h-[34px] whitespace-nowrap px-3.5 py-2 rounded-lg text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer">
                            <svg class="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24" aria-hidden="true">
                                <polyline points="3 6 5 6 21 6"></polyline>
                                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                            </svg>
                            <span>${isAllTakes ? 'Delete All Sessions' : 'Delete Session'}</span>
                        </button>
                    </div>
                </div>
            </div>
        `;
        liveHostSections.classList.remove('hidden');

        const sessionSelect = liveHostSections.querySelector('#stats-host-session-select');
        if (sessionSelect) {
            sessionSelect.addEventListener('change', async () => {
                const nextSelection = sessionSelect.value || 'all';
                const targetContext = state.currentLiveStatsContext || context;
                if (targetContext) {
                    targetContext.selectedSelection = nextSelection;
                }
                persistStatsMeta({
                    mode: 'live-hosted',
                    originView: state.statsOriginView,
                    seriesKey: bundle.seriesKey,
                    selectedSelection: nextSelection
                });
                if (window.location.hash === '#statistics' && window.history.state?.fromApp) {
                    window.history.replaceState({
                        ...window.history.state,
                        selectedSelection: nextSelection
                    }, '', '#statistics');
                }
                renderLiveHostedStatistics(targetContext);

                // Lazy-hydrate ONLY the newly selected archived session(s) if not yet hydrated
                const nextTargets = nextSelection === 'all'
                    ? (targetContext?.bundle?.takes || takes).slice(-(Number(targetContext?.hostedWindowLimit) || HOSTED_RECENT_WINDOW_SIZE))
                    : (targetContext?.bundle?.takes || takes).filter((t, idx) => String(t.sessionId || t.id || `take-${idx}`) === String(nextSelection));
                const unhydrated = nextTargets.filter((t) => hostedSessionNeedsR2Hydration(t));
                if (unhydrated.length > 0 && isAppOnline()) {
                    setStatisticsLoading(true);
                    try {
                        const hydrated = await firebaseAdapter.hydrateLiveReports(unhydrated, { concurrency: 4 });
                        if (state.statsViewMode === 'live-hosted' && state.currentLiveStatsContext === targetContext) {
                            mergeHydratedHostedSessionsIntoContext(targetContext, hydrated);
                            renderLiveHostedStatistics(targetContext);
                        }
                    } finally {
                        if (state.currentLiveStatsContext === targetContext) {
                            setStatisticsLoading(false);
                        }
                    }
                }
            });
        }

        const hostAgainBtn = liveHostSections.querySelector('#stats-host-again-btn');
        if (hostAgainBtn && sourceQuizKey) {
            hostAgainBtn.addEventListener('click', async () => {
                const currentY = window.scrollY || document.documentElement.scrollTop || 0;
                const orderedTakes = isAllTakes ? [...takes].reverse() : [currentRec, ...[...takes].reverse()];
                const seenPrevCodes = new Set();
                const previousRooms = [];
                for (const t of orderedTakes) {
                    const code = String(t?.roomCode || '').trim().toUpperCase();
                    if (!code || seenPrevCodes.has(code)) continue;
                    seenPrevCodes.add(code);
                    previousRooms.push({
                        roomCode: code,
                        quizTitle: t?.quizTitle || quizTitle,
                        sourceQuizKey,
                        playerCount: Number(t?.playerCount) || normalizeRtdbArray(t?.topLeaderboard).length || 0,
                        lastActivityAt: Number(t?.endedAt) || Number(t?.createdAt) || 0
                    });
                }
                await startHostFlowForQuiz(sourceQuizKey, {
                    originView: 'statistics',
                    originScrollY: currentY,
                    previousRooms
                });
            });
        }

        const exportCsvBtn = liveHostSections.querySelector('#stats-host-export-csv-btn');
        if (exportCsvBtn) {
            exportCsvBtn.addEventListener('click', () => {
                openHostExportCsvModal({
                    context: state.currentLiveStatsContext || context,
                    takes,
                    isAllTakes,
                    currentRec,
                    visibleTakes
                });
            });
        }

        const deleteBtn = liveHostSections.querySelector('#stats-host-delete-session-btn');
        if (deleteBtn) {
            deleteBtn.addEventListener('click', async () => {
                const targets = isAllTakes ? takes : [currentRec];
                const targetIds = new Set(targets.map((t) => String(t.sessionId || t.id || '')).filter(Boolean));
                const remaining = takes.filter((t) => !targetIds.has(String(t.sessionId || t.id || '')));
                const snapshotBeforeDelete = {
                    takes: [...takes],
                    selectedSelection: activeSelection
                };

                await optimisticDeleteHostedLiveReports(targets, {
                    onBeforeBackground: () => {
                        if (remaining.length === 0) {
                            state.currentLiveStatsContext = null;
                            persistStatsMeta(null);
                            navigateBackFromStatistics();
                        } else {
                            const nextSel = remaining.length > 1 ? 'all' : String(remaining[0].sessionId || remaining[0].id || 'take-0');
                            const nextContext = {
                                mode: 'live-hosted',
                                seriesKey: bundle.seriesKey,
                                bundle: {
                                    ...bundle,
                                    takes: remaining,
                                    summary: summarizeHostedTakes(remaining)
                                },
                                selectedRecord: remaining[remaining.length - 1],
                                selectedSelection: nextSel
                            };
                            state.currentLiveStatsContext = nextContext;
                            persistStatsMeta({
                                mode: 'live-hosted',
                                originView: state.statsOriginView,
                                seriesKey: bundle.seriesKey,
                                selectedSelection: nextSel
                            });
                            if (window.location.hash === '#statistics' && window.history.state?.fromApp) {
                                window.history.replaceState({
                                    ...window.history.state,
                                    selectedSelection: nextSel
                                }, '', '#statistics');
                            }
                            renderLiveHostedStatistics(nextContext);
                        }
                    },
                    onAfterRollback: () => {
                        const restoredContext = {
                            mode: 'live-hosted',
                            seriesKey: bundle.seriesKey,
                            bundle: {
                                ...bundle,
                                takes: snapshotBeforeDelete.takes,
                                summary: summarizeHostedTakes(snapshotBeforeDelete.takes)
                            },
                            selectedRecord: snapshotBeforeDelete.takes[snapshotBeforeDelete.takes.length - 1],
                            selectedSelection: snapshotBeforeDelete.selectedSelection
                        };
                        state.currentLiveStatsContext = restoredContext;
                        if (window.location.hash === '#statistics') {
                            state.statsViewMode = 'live-hosted';
                            renderLiveHostedStatistics(restoredContext);
                        }
                    }
                });
            });
        }
    }

    // KPI Cards in Shared #statistics-summary
    if (elements.statisticsSummary) {
        const singleBreakdown = normalizeRtdbArray(currentRec.questionBreakdown);

        const accVal = isAllTakes
            ? (Number(bundle.summary.avgClassAccuracyPct) || 0)
            : (Number(currentRec.classAccuracyPct) || 0);
        const accColor = accVal >= 80 ? 'sem-text-tier-high' : accVal >= 60 ? 'sem-text-tier-mid' : 'sem-text-tier-low';

        const participantTotal = isAllTakes
            ? totalParticipantsAcrossTakes
            : (Number(currentRec.playerCount) || singleLb.length);

        const singleGradedResponses = singleBreakdown.reduce((sum, q) => sum + (Number(q?.totalCount) || 0), 0);

        const highScore = isAllTakes
            ? (Number(bundle.summary.highestTopScore) || 0)
            : (Number(currentRec.topScore || singleLb[0]?.score) || 0);
        const bestRun = isAllTakes
            ? takes.reduce((best, t) => (!best || (Number(t.topScore) || 0) > (Number(best.topScore) || 0) ? t : best), null)
            : null;
        const topPlayerName = !isAllTakes
            ? (singleLb[0]?.nickname ? `Top: ${singleLb[0].nickname}` : 'No scores recorded')
            : (bestRun?.roomCode ? `Room ${bestRun.roomCode}` : 'Across all sessions');

        const latestDate = formatStatsDateTime(currentRec.endedAt || currentRec.createdAt, 'Recent');
        const sessionsOrQuestionsVal = isAllTakes ? takes.length : totalQuestions;
        const animSig = `live-hosted:${bundle.seriesKey}:${activeSelection}:${accVal}:${participantTotal}:${highScore}:${sessionsOrQuestionsVal}`;
        const shouldAnimate = elements.statisticsSummary.dataset.statsAnimSig !== animSig;
        elements.statisticsSummary.dataset.statsAnimSig = animSig;

        elements.statisticsSummary.innerHTML = `
            <div class="stat-metric-card stats-host-kpi-card min-w-0 flex flex-col justify-between">
                <div class="text-gray-400 text-xs font-medium mb-1.5 truncate">${isAllTakes ? 'Average Accuracy' : 'Class Accuracy'}</div>
                <div data-stat-counter="host-acc" class="text-2xl font-semibold tabular-nums ${accColor}">${shouldAnimate ? '' : `${accVal}%`}</div>
                <div class="text-[11px] text-gray-400 mt-1 truncate" title="${escapeHtml(isAllTakes ? `Best session: ${bundle.summary.bestClassAccuracyPct}%` : (singleGradedResponses > 0 ? `${singleGradedResponses} graded answers` : `${totalQuestions} questions`))}">${escapeHtml(isAllTakes ? `Best session: ${bundle.summary.bestClassAccuracyPct}%` : (singleGradedResponses > 0 ? `${singleGradedResponses} graded answers` : `${totalQuestions} questions`))}</div>
            </div>

            <div class="stat-metric-card stats-host-kpi-card min-w-0 flex flex-col justify-between">
                <div class="text-gray-400 text-xs font-medium mb-1.5 truncate">Participants</div>
                <div data-stat-counter="host-participants" class="text-2xl font-semibold sem-kpi-value-neutral tabular-nums">${shouldAnimate ? '' : participantTotal}</div>
                <div class="text-[11px] text-gray-400 mt-1 truncate" title="${escapeHtml(isAllTakes ? `Across ${takes.length} hosted sessions` : `${singleSubmittedCount} submitted answers`)}">${escapeHtml(isAllTakes ? `Across ${takes.length} hosted sessions` : `${singleSubmittedCount} submitted answers`)}</div>
            </div>

            <div class="stat-metric-card stats-host-kpi-card min-w-0 flex flex-col justify-between">
                <div class="text-gray-400 text-xs font-medium mb-1.5 truncate">Highest Score</div>
                <div data-stat-counter="host-high-score" class="text-2xl font-semibold sem-kpi-value-secondary tabular-nums">${shouldAnimate ? '' : `${highScore} pts`}</div>
                <div class="text-[11px] text-gray-400 mt-1 truncate" title="${escapeHtml(topPlayerName)}">${escapeHtml(topPlayerName)}</div>
            </div>

            <div class="stat-metric-card stats-host-kpi-card min-w-0 flex flex-col justify-between">
                <div class="text-gray-400 text-xs font-medium mb-1.5 truncate">${isAllTakes ? 'Hosted Sessions' : 'Questions'}</div>
                <div data-stat-counter="host-sessions" class="text-2xl font-semibold sem-kpi-value-neutral tabular-nums">${shouldAnimate ? '' : sessionsOrQuestionsVal}</div>
                <div class="text-[11px] text-gray-400 mt-1 truncate" title="${escapeHtml(isAllTakes ? `${totalQuestions} questions per run` : latestDate)}">${escapeHtml(isAllTakes ? `${totalQuestions} questions per run` : latestDate)}</div>
            </div>
        `;

        if (shouldAnimate) {
            const accEl = elements.statisticsSummary.querySelector('[data-stat-counter="host-acc"]');
            const partEl = elements.statisticsSummary.querySelector('[data-stat-counter="host-participants"]');
            const scoreEl = elements.statisticsSummary.querySelector('[data-stat-counter="host-high-score"]');
            const sessEl = elements.statisticsSummary.querySelector('[data-stat-counter="host-sessions"]');
            if (accEl) animateNumberCounter(accEl, accVal, { suffix: '%' });
            if (partEl) animateNumberCounter(partEl, participantTotal);
            if (scoreEl) animateNumberCounter(scoreEl, highScore, { suffix: ' pts' });
            if (sessEl) animateNumberCounter(sessEl, sessionsOrQuestionsVal);
        }
    }

    // Participant Leaderboard Card & Per-Question Accuracy Breakdown Card
    if (liveHostPanels) {
        const lbPagSig = `${bundle.seriesKey}:${activeSelection}:${visibleTakes.length}`;
        if (hostedLeaderboardPaginationSig !== lbPagSig) {
            hostedLeaderboardPaginationSig = lbPagSig;
            hostedLeaderboardVisibleLimit = HOSTED_LEADERBOARD_PAGE_SIZE;
        }

        const leaderboardEntries = [];
        if (isAllTakes) {
            [...visibleTakes].reverse().forEach((take) => {
                const lb = normalizeRtdbArray(take.topLeaderboard);
                lb.forEach((p, idx) => {
                    leaderboardEntries.push({
                        sessionRec: take,
                        participant: p,
                        rankInSession: idx + 1,
                        participantIdx: idx,
                        sessionTotalPlayers: lb.length
                    });
                });
            });
            leaderboardEntries.sort((a, b) => (Number(b.participant?.score) || 0) - (Number(a.participant?.score) || 0));
        } else {
            const lb = normalizeRtdbArray(currentRec.topLeaderboard);
            lb.forEach((p, idx) => {
                leaderboardEntries.push({
                    sessionRec: currentRec,
                    participant: p,
                    rankInSession: idx + 1,
                    participantIdx: idx,
                    sessionTotalPlayers: lb.length
                });
            });
        }

        const visibleLeaderboardEntries = leaderboardEntries.slice(0, hostedLeaderboardVisibleLimit);
        const remainingLeaderboardCount = Math.max(0, leaderboardEntries.length - visibleLeaderboardEntries.length);

        const breakdownRows = isAllTakes
            ? aggregateQuestionBreakdownAcrossTakes(visibleTakes)
            : normalizeRtdbArray(currentRec.questionBreakdown);

        const anyVisibleR2Failed = visibleTakes.some((t) => Boolean(t?._r2HydrationFailed));

        const windowBannerHtml = (isAllTakes && hiddenOlderSessionsCount > 0) ? `
            <div class="mb-4 p-3 rounded-xl bg-white/[0.02] border border-white/[0.08] flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs">
                <span class="text-gray-300">
                    Showing leaderboard &amp; question breakdown for the <strong class="text-white">latest ${visibleTakes.length} of ${takes.length} sessions</strong>
                </span>
                <div class="flex items-center gap-2 shrink-0">
                    <button type="button" id="stats-host-load-older-sessions-btn" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-white/[0.05] hover:bg-white/[0.09] text-gray-200 border border-white/[0.1] transition-colors cursor-pointer">
                        Load ${Math.min(HOSTED_RECENT_WINDOW_SIZE, hiddenOlderSessionsCount)} older
                    </button>
                    <button type="button" id="stats-host-load-all-sessions-btn" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-white/[0.03] hover:bg-white/[0.07] text-gray-300 border border-white/[0.08] transition-colors cursor-pointer">
                        Load all ${takes.length}
                    </button>
                </div>
            </div>
        ` : '';

        const leaderboardHtml = leaderboardEntries.length === 0
            ? `
                <div class="p-8 text-center text-gray-400 space-y-2">
                    <p class="text-sm font-medium text-gray-300">${anyVisibleR2Failed ? 'Archive details are temporarily unreachable.' : 'No participants submitted answers for this session.'}</p>
                    <p class="text-xs text-gray-500">${anyVisibleR2Failed ? 'Summary KPIs from cloud are shown above. Participant standings for archived sessions will load once archive storage reconnects.' : 'When participants join and answer questions, their standings and individual test reviews appear here.'}</p>
                </div>
            `
            : `
                <div class="divide-y divide-white/[0.06]">
                    ${visibleLeaderboardEntries.map((entry, displayIdx) => {
                        const { sessionRec, participant: p, rankInSession, participantIdx } = entry;
                        const rankDisplay = isAllTakes ? (displayIdx + 1) : rankInSession;
                        const rankBadgeCls = rankDisplay === 1
                            ? 'sem-pill-secondary'
                            : 'sem-pill-neutral';
                        const pName = String(p?.nickname || 'Participant');
                        const acc = Number(p?.accuracyPct) || 0;
                        const accBadgeCls = acc >= 80
                            ? 'sem-pill-tier-high'
                            : (acc >= 60
                                ? 'sem-pill-tier-mid'
                                : 'sem-pill-tier-low');
                        const sessionTotalQ = Number(sessionRec.totalQuestions) || normalizeRtdbArray(sessionRec.questionBreakdown).length || 0;
                        const correctCnt = Number(p?.correctCount) || 0;
                        const answeredCnt = Number(p?.answeredCount) || 0;
                        const streakCnt = Number(p?.bestStreak) || 0;
                        const canReview = canInspectParticipantAnswers(sessionRec, p);
                        const sid = String(sessionRec.sessionId || sessionRec.id || '');
                        const takeTag = isAllTakes
                            ? `<span class="sem-pill-neutral text-[10px] font-mono font-medium px-1.5 py-0.5 rounded-md shrink-0">Take #${escapeHtml(sessionRec.takeNumber || 1)} • ${escapeHtml(sessionRec.roomCode || 'LIVE')}</span>`
                            : '';

                        return `
                            <button type="button"
                                class="stats-host-participant-row w-full text-left min-h-[54px] p-3.5 sm:px-4 sm:py-3.5 hover:bg-white/[0.03] transition-colors flex items-center justify-between gap-3 ${canReview ? 'cursor-pointer' : 'cursor-not-allowed opacity-70'}"
                                data-session-id="${escapeHtml(sid)}"
                                data-participant-idx="${participantIdx}"
                                data-rank="${rankInSession}"
                                aria-label="Open full test review for ${escapeHtml(pName)}">
                                <div class="flex items-center gap-2.5 sm:gap-3 min-w-0 flex-1">
                                    <span class="w-8 h-8 rounded-lg text-xs font-mono font-medium tabular-nums flex items-center justify-center shrink-0 ${rankBadgeCls}">#${rankDisplay}</span>
                                    <div class="min-w-0 flex-1">
                                        <div class="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-wrap">
                                            <span class="text-sm font-medium text-white truncate min-w-0">${escapeHtml(pName)}${p?.isHost ? ' (Host)' : ''}</span>
                                            ${takeTag}
                                            <span class="text-[11px] font-medium px-2 py-0.5 rounded-md tabular-nums shrink-0 ${accBadgeCls}">${acc}%</span>
                                        </div>
                                        <p class="text-[11px] text-gray-400 mt-0.5 truncate tabular-nums">
                                            ${correctCnt}/${sessionTotalQ || answeredCnt} correct${streakCnt > 0 ? ` • ${streakCnt}x best streak` : ''}${answeredCnt === 0 ? ' • No answers submitted' : ''}
                                        </p>
                                    </div>
                                </div>
                                <div class="flex items-center gap-2.5 sm:gap-3 shrink-0">
                                    <div class="text-right">
                                        <span class="text-sm font-mono font-medium tabular-nums sem-text-neutral block">${Number(p?.score) || 0} pts</span>
                                        <span class="text-[10px] font-medium ${canReview ? 'text-gray-300' : 'text-gray-500'}">${canReview ? 'Review' : 'No snapshot'}</span>
                                    </div>
                                    <svg class="w-4 h-4 ${canReview ? 'text-gray-400' : 'text-gray-600'} shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                        <polyline points="9 18 15 12 9 6"></polyline>
                                    </svg>
                                </div>
                            </button>
                        `;
                    }).join('')}
                    ${remainingLeaderboardCount > 0 ? `
                        <div class="p-3.5 flex flex-col sm:flex-row items-center justify-between gap-2 bg-white/[0.015]">
                            <span class="text-xs text-gray-400 tabular-nums">Showing ${visibleLeaderboardEntries.length} of ${leaderboardEntries.length} participants</span>
                            <button type="button" id="stats-host-lb-load-more-btn" class="px-3.5 py-1.5 rounded-lg text-xs font-medium bg-white/[0.05] hover:bg-white/[0.09] text-gray-200 border border-white/[0.1] transition-colors cursor-pointer">
                                Show ${Math.min(HOSTED_LEADERBOARD_PAGE_SIZE, remainingLeaderboardCount)} more (${remainingLeaderboardCount} left)
                            </button>
                        </div>
                    ` : ''}
                </div>
            `;

        const breakdownHtml = breakdownRows.length === 0
            ? `
                <div class="p-6 text-center text-xs text-gray-400">
                    ${anyVisibleR2Failed ? 'Question accuracy breakdown for archived sessions is temporarily unreachable.' : 'Question accuracy breakdown is unavailable for this older session.'}
                </div>
            `
            : `
                <div class="divide-y divide-white/[0.06]">
                    ${breakdownRows.map((q, idx) => {
                        const pct = Math.max(0, Math.min(100, Number(q?.accuracyPct) || 0));
                        const correctCnt = Number(q?.correctCount) || 0;
                        const totalCnt = Number(q?.totalCount) || 0;
                        const tierTextCls = pct >= 80 ? 'sem-text-tier-high' : (pct >= 60 ? 'sem-text-tier-mid' : 'sem-text-tier-low');
                        const tierBarCls = pct >= 80 ? 'sem-bar-high' : (pct >= 60 ? 'sem-bar-mid' : 'sem-bar-low');
                        const promptText = String(q?.prompt || `Question ${idx + 1}`);
                        const qPanelId = `stats-host-q-panel-${idx}`;
                        const qIndexKey = Number.isFinite(Number(q?.questionIndex)) ? Number(q.questionIndex) : idx;
                        const canExpandResponses = leaderboardEntries.length > 0;

                        return `
                            <div class="stats-host-question-item">
                                <button type="button"
                                    class="stats-host-question-toggle w-full text-left p-3.5 sm:px-4 sm:py-3.5 space-y-2 hover:bg-white/[0.02] transition-colors ${canExpandResponses ? 'cursor-pointer' : 'cursor-default'}"
                                    data-q-index="${qIndexKey}"
                                    data-q-prompt="${escapeHtml(promptText)}"
                                    data-panel-id="${qPanelId}"
                                    aria-expanded="false"
                                    aria-controls="${qPanelId}">
                                    <div class="flex items-center justify-between gap-2">
                                        <span class="font-semibold text-xs sm:text-sm text-white">Q${idx + 1}</span>
                                        <span class="flex items-center gap-2 shrink-0">
                                            <span class="whitespace-nowrap font-mono font-medium tabular-nums text-xs sm:text-sm ${tierTextCls}">${correctCnt}/${totalCnt} (${pct}%)</span>
                                            ${canExpandResponses ? '<svg class="live-collapsible-chevron w-3.5 h-3.5 text-gray-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>' : ''}
                                        </span>
                                    </div>
                                    <p class="w-full text-sm leading-relaxed text-gray-200 break-words">${escapeHtml(promptText)}</p>
                                    <div class="stats-host-question-bar-track w-full h-1.5 rounded-full bg-white/[0.06] overflow-hidden">
                                        <div class="stats-host-question-bar-fill h-full rounded-full ${tierBarCls}" data-accuracy-pct="${pct}"></div>
                                    </div>
                                </button>
                                <div id="${qPanelId}" class="hidden border-t border-white/[0.06] bg-white/[0.015] px-3.5 sm:px-4 py-3 space-y-1.5"></div>
                            </div>
                        `;
                    }).join('')}
                </div>
            `;

        liveHostPanels.innerHTML = `
            ${windowBannerHtml}
            <section aria-labelledby="stats-host-leaderboard-heading">
                <div class="flex items-center justify-between gap-3 mb-3 px-1">
                    <h3 id="stats-host-leaderboard-heading" class="text-base sm:text-lg font-semibold leading-snug text-gray-200 min-w-0">
                        Participant Leaderboard
                    </h3>
                    <span class="sem-pill-neutral whitespace-nowrap shrink-0 text-xs font-medium px-2.5 py-0.5 rounded-md">${leaderboardEntries.length} ${leaderboardEntries.length === 1 ? 'Participant' : 'Participants'}</span>
                </div>
                <div class="rounded-xl border border-white/[0.08] bg-white/[0.02] overflow-hidden">
                    ${leaderboardHtml}
                </div>
            </section>

            <section aria-labelledby="stats-host-breakdown-heading">
                <div class="flex items-center justify-between gap-3 mb-3 px-1">
                    <h3 id="stats-host-breakdown-heading" class="text-base sm:text-lg font-semibold leading-snug text-gray-200 min-w-0">
                        Question Accuracy Breakdown
                    </h3>
                    <span class="sem-pill-neutral whitespace-nowrap shrink-0 text-xs font-medium px-2.5 py-0.5 rounded-md">${breakdownRows.length} ${breakdownRows.length === 1 ? 'Question' : 'Questions'}</span>
                </div>
                <div class="rounded-xl border border-white/[0.08] bg-white/[0.02] overflow-hidden">
                    ${breakdownHtml}
                </div>
            </section>
        `;
        liveHostPanels.classList.remove('hidden');

        liveHostPanels.querySelectorAll('.stats-host-question-bar-fill[data-accuracy-pct]').forEach((bar) => {
            const pct = Math.max(0, Math.min(100, Number(bar.dataset.accuracyPct) || 0));
            bar.style.width = `${pct}%`;
        });

        const expandHostedWindow = async (nextLimit, triggerBtn) => {
            const targetContext = state.currentLiveStatsContext || context;
            if (!targetContext) return;
            const prevLimit = Number(targetContext.hostedWindowLimit) || HOSTED_RECENT_WINDOW_SIZE;
            const clampedNext = Math.min(takes.length, Math.max(prevLimit, nextLimit));
            targetContext.hostedWindowLimit = clampedNext;

            const newlyIncluded = takes.slice(-clampedNext).filter((t) => hostedSessionNeedsR2Hydration(t));
            if (newlyIncluded.length > 0 && isAppOnline()) {
                const origText = triggerBtn ? triggerBtn.textContent : '';
                if (triggerBtn) {
                    triggerBtn.disabled = true;
                    triggerBtn.textContent = `Loading ${newlyIncluded.length}…`;
                }
                try {
                    const hydrated = await firebaseAdapter.hydrateLiveReports(newlyIncluded, { concurrency: 4 });
                    if (state.statsViewMode === 'live-hosted' && state.currentLiveStatsContext === targetContext) {
                        mergeHydratedHostedSessionsIntoContext(targetContext, hydrated);
                    }
                } finally {
                    if (triggerBtn) {
                        triggerBtn.disabled = false;
                        triggerBtn.textContent = origText;
                    }
                }
            }
            if (state.statsViewMode === 'live-hosted' && state.currentLiveStatsContext === targetContext) {
                renderLiveHostedStatistics(targetContext);
            }
        };

        const loadOlderBtn = liveHostPanels.querySelector('#stats-host-load-older-sessions-btn');
        if (loadOlderBtn) {
            loadOlderBtn.addEventListener('click', () => {
                expandHostedWindow(windowLimit + HOSTED_RECENT_WINDOW_SIZE, loadOlderBtn);
            });
        }
        const loadAllBtn = liveHostPanels.querySelector('#stats-host-load-all-sessions-btn');
        if (loadAllBtn) {
            loadAllBtn.addEventListener('click', () => {
                expandHostedWindow(takes.length, loadAllBtn);
            });
        }

        const lbMoreBtn = liveHostPanels.querySelector('#stats-host-lb-load-more-btn');
        if (lbMoreBtn) {
            lbMoreBtn.addEventListener('click', () => {
                hostedLeaderboardVisibleLimit += HOSTED_LEADERBOARD_PAGE_SIZE;
                renderLiveHostedStatistics(state.currentLiveStatsContext || context);
            });
        }

        liveHostPanels.querySelectorAll('.stats-host-participant-row').forEach((rowBtn) => {
            rowBtn.addEventListener('click', () => {
                const sid = rowBtn.dataset.sessionId;
                const pIdx = Number(rowBtn.dataset.participantIdx);
                const rankNum = Number(rowBtn.dataset.rank) || 0;
                const targetSession = takes.find((t, idx) => String(t.sessionId || t.id || `take-${idx}`) === sid) || currentRec;
                const lb = normalizeRtdbArray(targetSession?.topLeaderboard);
                const participant = Number.isFinite(pIdx) && pIdx >= 0 ? lb[pIdx] : null;
                if (!participant || !canInspectParticipantAnswers(targetSession, participant)) {
                    showToast('Detailed answer snapshot is unavailable for this older session.', 3200, 'info');
                    return;
                }
                const reviewInput = buildHostedParticipantReviewInput(targetSession, participant, rankNum, lb.length);
                state.reviewOriginView = 'statistics';
                state.reviewOriginScrollY = window.scrollY || document.documentElement.scrollTop || 0;
                const payload = normalizeLiveAttemptToReviewPayload(reviewInput);
                openTestReview(payload, 'statistics');
            });
        });

        liveHostPanels.querySelectorAll('.stats-host-question-toggle').forEach((qBtn) => {
            qBtn.addEventListener('click', () => {
                if (leaderboardEntries.length === 0) return;
                const panelId = qBtn.dataset.panelId;
                const panelEl = panelId ? document.getElementById(panelId) : null;
                if (!panelEl) return;

                const isExpanded = qBtn.getAttribute('aria-expanded') === 'true';
                if (isExpanded) {
                    qBtn.setAttribute('aria-expanded', 'false');
                    panelEl.classList.add('hidden');
                    return;
                }

                const targetPromptNorm = String(qBtn.dataset.qPrompt || '').trim().toLowerCase();
                const fallbackIdx = Number(qBtn.dataset.qIndex);
                const rows = leaderboardEntries.map((entry) => {
                    const { sessionRec, participant: p } = entry;
                    const breakdown = normalizeRtdbArray(sessionRec?.questionBreakdown);
                    const matchedQ = breakdown.find((bq) => String(bq?.prompt || '').trim().toLowerCase() === targetPromptNorm)
                        || breakdown.find((bq) => Number(bq?.questionIndex) === fallbackIdx)
                        || breakdown[fallbackIdx]
                        || null;
                    const resolvedQIdx = matchedQ && Number.isFinite(Number(matchedQ.questionIndex))
                        ? Number(matchedQ.questionIndex)
                        : fallbackIdx;
                    const rawAnswers = Array.isArray(p?.answers)
                        ? p.answers
                        : (p?.answers && typeof p.answers === 'object' ? Object.values(p.answers) : []);
                    const pAns = rawAnswers.find((a) => Number(a?.questionIndex) === resolvedQIdx) || null;
                    const hasChoice = Boolean(pAns && pAns.userChoice !== undefined && pAns.userChoice !== null && String(Array.isArray(pAns.userChoice) ? pAns.userChoice.join('') : pAns.userChoice).trim() !== '');
                    const choiceText = hasChoice
                        ? (Array.isArray(pAns.userChoice) ? pAns.userChoice.join(', ') : String(pAns.userChoice))
                        : 'No answer';
                    const isCorr = Boolean(hasChoice && pAns.isCorrect === true);
                    const pName = String(p?.nickname || 'Participant');
                    const takeLabel = isAllTakes ? ` <span class="text-[10px] font-mono text-gray-500">(#${escapeHtml(sessionRec.takeNumber || 1)})</span>` : '';
                    const badgeHtml = isCorr
                        ? '<span class="text-[11px] font-medium px-1.5 py-0.5 rounded-md bg-emerald-500/10 text-emerald-400 border border-emerald-500/25 shrink-0">Correct</span>'
                        : (hasChoice
                            ? '<span class="text-[11px] font-medium px-1.5 py-0.5 rounded-md bg-rose-500/10 text-rose-400 border border-rose-500/25 shrink-0">Incorrect</span>'
                            : '<span class="text-[11px] font-medium px-1.5 py-0.5 rounded-md bg-white/[0.05] text-gray-400 border border-white/[0.08] shrink-0">Skipped</span>');
                    const ansCls = isCorr ? 'text-emerald-300' : (hasChoice ? 'text-rose-300' : 'text-gray-400');

                    return `
                        <div class="flex items-center justify-between gap-2 py-1.5 text-xs border-b border-white/[0.05] last:border-b-0">
                            <div class="min-w-0 flex-1">
                                <span class="font-medium text-gray-200">${escapeHtml(pName)}${p?.isHost ? ' (Host)' : ''}</span>${takeLabel}
                                <span class="text-gray-500 mx-1.5">·</span>
                                <span class="${ansCls} break-words">${escapeHtml(choiceText)}</span>
                            </div>
                            ${badgeHtml}
                        </div>
                    `;
                }).join('');

                panelEl.innerHTML = rows || '<p class="text-xs text-gray-400">No participant answers recorded for this question.</p>';
                qBtn.setAttribute('aria-expanded', 'true');
                panelEl.classList.remove('hidden');
            });
        });
    }
}

function normalizeQuestionType(rawType, options, correctAnswer, userAnswer) {
    const t = String(rawType || '').trim().toLowerCase();
    if (t === 'true-or-false' || t === 'tf' || t === 'true/false') return 'true-or-false';
    if (t === 'enumeration' || t === 'en') return 'enumeration';
    if (t === 'identification' || t === 'id' || t === 'short-answer') return 'identification';
    if (t === 'multiple-choice' || t === 'mc' || t === 'mcq') return 'multiple-choice';

    if (
        Array.isArray(options) &&
        options.length === 2 &&
        options.every((o) => ['true', 'false'].includes(String(o).trim().toLowerCase()))
    ) {
        return 'true-or-false';
    }
    if (Array.isArray(options) && options.length > 0) {
        return 'multiple-choice';
    }
    if (Array.isArray(correctAnswer) || Array.isArray(userAnswer)) {
        return 'enumeration';
    }
    const corrNorm = String(correctAnswer ?? '').trim().toLowerCase();
    const userNorm = String(userAnswer ?? '').trim().toLowerCase();
    if ((corrNorm === 'true' || corrNorm === 'false') && (!userNorm || userNorm === 'no answer' || userNorm === 'true' || userNorm === 'false')) {
        return 'true-or-false';
    }
    return 'identification';
}

/**
 * Converts a Taken Live Quiz attempt (or Hosted participant submission in Wave 22b)
 * into `{ quizSnapshot, takeData }` matching the schema expected by `renderTestReview`.
 * @param {Object} liveRecord
 * @returns {{ quizSnapshot: { title: string, questions: Array, config: Object }, takeData: Object }}
 */
export function normalizeLiveAttemptToReviewPayload(liveRecord = {}) {
    const rawRec = liveRecord && typeof liveRecord === 'object' ? liveRecord : {};
    const rec = (rawRec.sessionRecord && rawRec.participant)
        ? buildHostedParticipantReviewInput(rawRec.sessionRecord, rawRec.participant, rawRec.rank || 0, rawRec.playerCount || 0)
        : rawRec;
    const title = String(rec.quizTitle || rec.title || rec.fileName || 'Live Quiz');
    const isHostParticipantReview = Boolean(rec.isHostParticipantReview);

    // Optional local hydration only when user owns sourceQuizKey in live-taken; hosted participant review relies strictly on stored session snapshot.
    const localQuestions = (!isHostParticipantReview && rec.sourceQuizKey && state.quizHistory?.[rec.sourceQuizKey]?.questions)
        ? state.quizHistory[rec.sourceQuizKey].questions
        : [];

    const sourceItems = Array.isArray(rec.answerReview)
        ? rec.answerReview
        : (Array.isArray(rec.questions) ? rec.questions : []);

    const questions = [];
    const userAnswers = [];

    sourceItems.forEach((item, idx) => {
        if (!item || typeof item !== 'object') return;
        const prompt = String(item.prompt || item.question || `Question ${idx + 1}`);
        const promptNorm = prompt.trim().toLowerCase();
        const localMatch = localQuestions.find((lq) => String(lq?.question || '').trim().toLowerCase() === promptNorm) || null;

        const rawOptions = Array.isArray(item.options) && item.options.length > 0
            ? item.options
            : (Array.isArray(localMatch?.options) && localMatch.options.length > 0 ? localMatch.options : null);

        const rawUserChoice = item.userAnswer !== undefined
            ? item.userAnswer
            : (item.userChoice !== undefined
                ? item.userChoice
                : (Array.isArray(rec.userAnswers) ? rec.userAnswers.find((a) => a?.originalIndex === idx)?.userAnswer : null));

        const rawCorrect = item.correctAnswer !== undefined
            ? item.correctAnswer
            : (item.answer !== undefined ? item.answer : (localMatch?.answer ?? '—'));

        const qType = normalizeQuestionType(item.type || localMatch?.type, rawOptions, rawCorrect, rawUserChoice);
        const finalOptions = qType === 'true-or-false'
            ? (rawOptions || ['True', 'False'])
            : (rawOptions || []);

        const userStrNorm = Array.isArray(rawUserChoice)
            ? (rawUserChoice.length === 0 ? 'no answer' : '')
            : String(rawUserChoice ?? '').trim().toLowerCase();

        const isSkipped = Boolean(item.isSkipped) || (
            item.isCorrect !== true && (
                rawUserChoice === null ||
                rawUserChoice === undefined ||
                userStrNorm === '' ||
                userStrNorm === 'no answer' ||
                userStrNorm === '—'
            )
        );

        const isCorrect = item.isCorrect === true;

        questions.push({
            question: prompt,
            type: qType,
            options: finalOptions,
            answer: rawCorrect,
            explanation: String(item.explanation || localMatch?.explanation || '')
        });

        userAnswers.push({
            originalIndex: idx,
            userAnswer: isSkipped ? null : rawUserChoice,
            isCorrect,
            isSkipped,
            pointsAwarded: Number(item.pointsAwarded) || 0
        });
    });

    const total = Number(rec.totalQuestions) || Number(rec.total) || questions.length;
    const computedCorrect = userAnswers.filter((a) => a.isCorrect).length;
    const score = typeof rec.correctCount === 'number'
        ? rec.correctCount
        : (typeof rec.score === 'number' && rec.scoreIsCount ? rec.score : computedCorrect);
    const percentage = typeof rec.accuracyPct === 'number'
        ? rec.accuracyPct
        : (typeof rec.percentage === 'number' ? rec.percentage : Math.round((score / (total || 1)) * 100));
    const timestamp = Number(rec.endedAt) || Number(rec.timestamp) || Number(rec.completedAt) || Number(rec.createdAt) || Date.now();

    const rankLabel = rec.rankLabel
        ? String(rec.rankLabel)
        : (Number(rec.rank) > 0
            ? `#${Number(rec.rank)}${Number(rec.playerCount) > 0 ? ` of ${Number(rec.playerCount)}` : ''}`
            : '');

    const participantName = String(rec.participantName || rec.nickname || '').trim();
    const durationMs = typeof rec.durationMs === 'number' && Number.isFinite(rec.durationMs) && rec.durationMs >= 0
        ? rec.durationMs
        : (typeof rec.elapsedMs === 'number' && Number.isFinite(rec.elapsedMs) && rec.elapsedMs >= 0 ? rec.elapsedMs : null);
    const livePoints = typeof rec.score === 'number' && !rec.scoreIsCount ? rec.score : null;

    const quizSnapshot = {
        title,
        questions,
        config: {
            isLive: true,
            roomCode: String(rec.roomCode || ''),
            hostName: String(rec.hostName || ''),
            sourceQuizKey: rec.sourceQuizKey || null
        }
    };

    const takeData = {
        id: String(rec.sessionId || rec.id || ''),
        fileName: title,
        takeNumber: Number(rec.takeNumber) || 1,
        score,
        total,
        totalQuestions: total,
        percentage,
        timestamp,
        completedAt: timestamp,
        formattedDate: formatStatsDateTime(timestamp, 'Recent'),
        questions,
        userAnswers,
        isLive: true,
        isHostParticipantReview,
        contextBadge: String(rec.contextBadge || (isHostParticipantReview ? 'Participant Review' : 'Live Session')),
        roomCode: String(rec.roomCode || ''),
        participantName,
        rankLabel,
        durationMs,
        livePoints
    };

    return { quizSnapshot, takeData };
}

function resolveReviewPayload(input, options = {}) {
    if (!input) return null;

    // 1. Solo quizKey string
    if (typeof input === 'string') {
        const quizKey = input;
        const quizData = state.quizHistory?.[quizKey];
        const takes = getQuizTakes(quizKey) || [];
        const targetTake = options.takeId
            ? takes.find((t) => t.id === options.takeId)
            : takes[takes.length - 1];
        if (!targetTake && !quizData) return null;
        const mergedTake = {
            ...(targetTake || {}),
            fileName: targetTake?.fileName || quizData?.fileName || 'Quiz',
            questions: targetTake?.questions || quizData?.questions || []
        };
        return {
            quizSnapshot: {
                title: mergedTake.fileName,
                questions: mergedTake.questions,
                config: quizData?.config || {}
            },
            takeData: mergedTake
        };
    }

    // 2. Explicit { quizSnapshot, takeData } payload
    if (typeof input === 'object' && input.quizSnapshot && input.takeData) {
        const snap = input.quizSnapshot;
        const td = input.takeData;
        const questions = Array.isArray(snap.questions) && snap.questions.length > 0
            ? snap.questions
            : (Array.isArray(td.questions) ? td.questions : []);
        return {
            quizSnapshot: {
                title: snap.title || td.fileName || 'Quiz',
                questions,
                config: snap.config || {}
            },
            takeData: {
                ...td,
                fileName: td.fileName || snap.title || 'Quiz',
                questions,
                isLive: Boolean(td.isLive || snap.config?.isLive)
            }
        };
    }

    // 3. Direct takeData object (with optional options.quizSnapshot)
    if (typeof input === 'object') {
        const snap = options.quizSnapshot || null;
        const questions = Array.isArray(snap?.questions) && snap.questions.length > 0
            ? snap.questions
            : (Array.isArray(input.questions) ? input.questions : []);
        return {
            quizSnapshot: {
                title: snap?.title || input.fileName || 'Quiz',
                questions,
                config: snap?.config || {}
            },
            takeData: {
                ...input,
                fileName: input.fileName || snap?.title || 'Quiz',
                questions,
                isLive: Boolean(input.isLive || snap?.config?.isLive)
            }
        };
    }

    return null;
}

/**
 * Opens detailed test review for a completed solo take, quizKey, or snapshot+takeData payload.
 * @param {Object|string} takeOrPayload
 * @param {'statistics'|'results'} origin
 * @param {boolean} pushHash
 * @param {Object} options
 */
export function openTestReview(takeOrPayload, origin = 'statistics', pushHash = true, options = {}) {
    const resolved = resolveReviewPayload(takeOrPayload, options);
    if (!resolved) return;

    const { quizSnapshot, takeData } = resolved;
    if (pushHash) {
        state.reviewOriginScrollY = window.scrollY || document.documentElement.scrollTop || 0;
    }

    const normalizedOrigin = origin === 'results' ? 'results' : 'statistics';
    const storedPayload = { quizSnapshot, takeData };
    state.currentReviewTake = storedPayload;
    state.reviewOrigin = normalizedOrigin;
    state.reviewOriginView = normalizedOrigin;
    state.reviewOpenedFromResults = normalizedOrigin === 'results';

    try {
        sessionStorage.setItem('nodal_last_review_take', JSON.stringify(storedPayload));
    } catch {}

    if (elements.reviewBreadcrumbs) {
        if (normalizedOrigin === 'results') {
            elements.reviewBreadcrumbs.classList.add('hidden');
        } else {
            renderReviewBreadcrumbs();
            elements.reviewBreadcrumbs.classList.remove('hidden');
        }
    }

    renderTestReview(storedPayload);

    if (pushHash) {
        if (window.location.hash !== '#review') {
            window.history.pushState({
                view: 'review',
                mode: state.statsViewMode || 'solo',
                quizKey: state.currentStatsQuizKey,
                seriesKey: state.currentLiveStatsContext?.seriesKey || null,
                selectedSelection: state.currentLiveStatsContext?.selectedSelection || null,
                takeData: storedPayload,
                origin: normalizedOrigin,
                reviewOriginScrollY: state.reviewOriginScrollY,
                fromApp: true
            }, '', '#review');
        }
        showView('review', false);
    } else {
        showView('review', false);
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

function buildLiveFallbackChoicesHtml(userAnsRaw, corrAnsRaw, isCorrect, isSkipped, isHostParticipantReview = false) {
    const userText = !isSkipped && userAnsRaw !== null && userAnsRaw !== undefined && String(userAnsRaw).trim() !== ''
        ? (Array.isArray(userAnsRaw) ? userAnsRaw.join(', ') : String(userAnsRaw))
        : '';
    const corrText = corrAnsRaw !== null && corrAnsRaw !== undefined && String(corrAnsRaw).trim() !== ''
        ? (Array.isArray(corrAnsRaw) ? corrAnsRaw.join(', ') : String(corrAnsRaw))
        : '—';
    const correctLabel = isHostParticipantReview ? "Participant's Answer (Correct)" : 'Your Answer (Correct)';
    const wrongLabel = isHostParticipantReview ? "Participant's Answer (Incorrect)" : 'Your Answer';

    if (isCorrect && userText) {
        return `
            <div class="space-y-2 mt-3.5">
                <div class="review-choice review-choice-correct">
                    <span class="review-choice-text font-medium">${escapeHtml(userText)}</span>
                    <span class="review-badge review-badge-user-correct">
                        <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"></polyline></svg>
                        <span>${correctLabel}</span>
                    </span>
                </div>
            </div>
        `;
    }

    return `
        <div class="space-y-2 mt-3.5">
            ${userText ? `
                <div class="review-choice review-choice-incorrect">
                    <span class="review-choice-text font-medium">${escapeHtml(userText)}</span>
                    <span class="review-badge review-badge-user-wrong">
                        <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                        <span>${wrongLabel}</span>
                    </span>
                </div>
            ` : `
                <div class="review-choice review-choice-neutral">
                    <span class="review-choice-text font-medium text-gray-400">No answer provided</span>
                    <span class="review-badge review-badge-skipped">
                        <span>Skipped</span>
                    </span>
                </div>
            `}
            <div class="review-choice review-choice-correct">
                <span class="review-choice-text font-medium">${escapeHtml(corrText)}</span>
                <span class="review-badge review-badge-correct-answer">
                    <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"></polyline></svg>
                    <span>Correct Answer</span>
                </span>
            </div>
        </div>
    `;
}

/**
 * Renders the Google/MS Forms style test review with user choices, correct answers & explanations.
 * Accepts a solo takeData object, a solo quizKey string, or `{ quizSnapshot, takeData }`.
 * @param {Object|string} input
 * @param {Object} options
 */
export function renderTestReview(input, options = {}) {
    const resolved = resolveReviewPayload(input, options);
    if (!resolved) return;

    const { quizSnapshot, takeData } = resolved;
    const questions = quizSnapshot.questions || takeData.questions || [];
    const totalQ = takeData.totalQuestions || takeData.total || questions.length;
    const score = typeof takeData.score === 'number' ? takeData.score : 0;
    const perc = typeof takeData.percentage === 'number' ? takeData.percentage : Math.round((score / (totalQ || 1)) * 100);
    const quizName = quizSnapshot.title || takeData.fileName || 'Quiz';
    const ts = takeData.timestamp || takeData.completedAt;
    const dateStr = takeData.formattedDate || (ts ? formatStatsDateTime(ts) : 'Recent');
    const takeNum = takeData.takeNumber || 1;

    if (elements.reviewTitle) {
        elements.reviewTitle.textContent = 'Review Test';
    }

    if (elements.reviewTakeSummaryBanner) {
        const isHostParticipantReview = Boolean(takeData.isHostParticipantReview);
        const percColor = perc >= 80 ? 'text-emerald-400' : perc >= 60 ? 'text-amber-400' : 'text-rose-400';
        const msg = isHostParticipantReview
            ? (takeData.participantName ? `Participant: ${takeData.participantName}` : 'Participant Result')
            : (perc >= 90 ? 'Outstanding' : perc >= 75 ? 'Great performance' : perc >= 50 ? 'Solid effort' : 'Keep practicing');

        const hasOptionalContext = Boolean(
            takeData.isLive ||
            takeData.contextBadge ||
            takeData.participantName ||
            takeData.rankLabel ||
            takeData.roomCode ||
            (typeof takeData.durationMs === 'number' && takeData.durationMs > 0)
        );

        const durationText = formatDurationCompact(takeData.durationMs);
        const participantBadgeText = isHostParticipantReview && takeData.participantName
            ? `Participant: ${takeData.participantName}`
            : takeData.participantName;
        const contextBadgesHtml = hasOptionalContext
            ? [
                `<span class="px-2 py-0.5 rounded-md bg-white/[0.06] text-gray-200 font-medium text-xs border border-white/[0.1]">${escapeHtml(takeData.contextBadge || 'Live Session')}</span>`,
                takeData.roomCode ? `<span class="px-2 py-0.5 rounded-md bg-white/[0.04] text-gray-300 font-mono font-medium text-xs border border-white/[0.08]">Room ${escapeHtml(takeData.roomCode)}</span>` : '',
                participantBadgeText ? `<span class="px-2 py-0.5 rounded-md bg-white/[0.04] text-gray-200 font-medium text-xs border border-white/[0.08]">${escapeHtml(participantBadgeText)}</span>` : '',
                takeData.rankLabel ? `<span class="px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-300 font-medium text-xs border border-amber-500/25">${escapeHtml(takeData.rankLabel)}</span>` : '',
                typeof takeData.livePoints === 'number' ? `<span class="px-2 py-0.5 rounded-md bg-white/[0.04] text-gray-200 font-mono font-medium text-xs border border-white/[0.08]">${takeData.livePoints} pts</span>` : '',
                durationText ? `<span class="px-2 py-0.5 rounded-md bg-white/[0.04] text-gray-400 font-medium text-xs border border-white/[0.08]">${escapeHtml(durationText)}</span>` : ''
            ].filter(Boolean).join('')
            : `<span class="px-2 py-0.5 rounded-md bg-white/[0.06] text-gray-300 font-mono font-medium text-xs border border-white/[0.1]">Take #${escapeHtml(takeNum)}</span>`;

        elements.reviewTakeSummaryBanner.innerHTML = `
            <div class="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                <div class="space-y-1.5 min-w-0">
                    <div class="flex items-center gap-2 flex-wrap">
                        ${contextBadgesHtml}
                        <h3 class="text-base sm:text-lg font-semibold text-white leading-tight break-words">${escapeHtml(quizName)}</h3>
                    </div>
                    <p class="text-xs text-gray-400 flex items-center gap-1.5">
                        <svg class="w-3.5 h-3.5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.75" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"></path></svg>
                        <span>Completed on ${escapeHtml(dateStr)}</span>
                    </p>
                </div>

                <div class="bg-white/[0.03] px-4 py-2.5 rounded-lg border border-white/[0.08] self-stretch sm:self-auto flex items-center justify-between sm:block sm:text-right flex-shrink-0">
                    <div class="text-xs text-gray-400 font-medium">${escapeHtml(msg)}</div>
                    <div class="text-base sm:text-lg font-semibold tabular-nums ${percColor}">${score} / ${totalQ} (${perc}%)</div>
                </div>
            </div>
        `;
    }

    if (elements.reviewQuestionsContainer) {
        if (questions.length === 0) {
            elements.reviewQuestionsContainer.innerHTML = `
                <div class="p-8 text-center rounded-2xl bg-gray-800/70 border border-gray-700/70 text-gray-300 space-y-2">
                    <p class="text-sm font-semibold">Detailed question review is unavailable for this session.</p>
                    <p class="text-xs text-gray-400">Question prompts and responses were not recorded for this older attempt.</p>
                </div>
            `;
            return;
        }

        const isHostParticipantReview = Boolean(takeData.isHostParticipantReview);
        const answerCorrectBadgeLabel = isHostParticipantReview ? "Participant's Answer (Correct)" : 'Your Answer (Correct)';
        const answerWrongBadgeLabel = isHostParticipantReview ? "Participant's Answer (Incorrect)" : 'Your Answer';
        const singleAnswerHeading = isHostParticipantReview ? "Participant's Answer:" : 'Your Answer:';
        const multiAnswerHeading = isHostParticipantReview ? "Participant's Answers:" : 'Your Answers:';

        const userAnswers = takeData.userAnswers || [];
        const displayOrder = (Array.isArray(takeData.displayOrder) && takeData.displayOrder.length === questions.length)
            ? takeData.displayOrder
            : questions.map((_, idx) => idx);

        const optionsMap = takeData.shuffledOptionsMap || {};

        const questionsHtml = displayOrder.map((origIdx, displayIdx) => {
            const qData = questions[origIdx];
            if (!qData) return '';

            const userAnsObj = userAnswers.find(a => a && a.originalIndex === origIdx);
            const isCorrect = userAnsObj ? !!userAnsObj.isCorrect : false;
            const userAnsRaw = userAnsObj ? userAnsObj.userAnswer : null;
            const isSkipped = Boolean(userAnsObj?.isSkipped) || (!isCorrect && (userAnsRaw === null || userAnsRaw === undefined || (typeof userAnsRaw === 'string' && userAnsRaw.trim() === '') || (Array.isArray(userAnsRaw) && userAnsRaw.length === 0)));

            const qType = (qData.type || 'multiple-choice').toLowerCase();
            const isTF = qType === 'true-or-false' || qType === 'tf' || (
                Array.isArray(qData?.options) &&
                qData.options.length === 2 &&
                qData.options.every(o => typeof o === 'string' && ['true', 'false'].includes(o.trim().toLowerCase()))
            );

            let typeLabel = 'Multiple Choice';
            if (isTF) typeLabel = 'True / False';
            else if (qType === 'identification' || qType === 'id') typeLabel = 'Identification';
            else if (qType === 'enumeration' || qType === 'en') typeLabel = 'Enumeration';

            const corrAnsRaw = qData.answer;

            let choicesHtml = '';
            if (qType === 'multiple-choice' || qType === 'true-or-false' || qType === 'tf' || qType === 'mc') {
                const options = optionsMap[origIdx] || (Array.isArray(qData.options) && qData.options.length > 0 ? qData.options : (isTF ? ['True', 'False'] : []));

                if (options.length === 0) {
                    choicesHtml = buildLiveFallbackChoicesHtml(userAnsRaw, corrAnsRaw, isCorrect, isSkipped, isHostParticipantReview);
                } else {
                    choicesHtml = `
                        <div class="space-y-2 mt-3.5">
                            ${options.map(opt => {
                                const isUserChoice = !isSkipped && (userAnsRaw !== null && userAnsRaw !== undefined) &&
                                    (String(userAnsRaw).trim().toLowerCase() === String(opt).trim().toLowerCase());
                                const isCorrectChoice = (corrAnsRaw !== null && corrAnsRaw !== undefined) &&
                                    (String(corrAnsRaw).trim().toLowerCase() === String(opt).trim().toLowerCase());

                                let choiceClass = 'review-choice-neutral';
                                let badgeHtml = '';

                                if (isCorrectChoice && isUserChoice) {
                                    choiceClass = 'review-choice-correct';
                                    badgeHtml = `
                                        <span class="review-badge review-badge-user-correct">
                                            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"></polyline></svg>
                                            <span>${answerCorrectBadgeLabel}</span>
                                        </span>
                                    `;
                                } else if (isCorrectChoice) {
                                    choiceClass = 'review-choice-correct';
                                    badgeHtml = `
                                        <span class="review-badge review-badge-correct-answer">
                                            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"></polyline></svg>
                                            <span>Correct Answer</span>
                                        </span>
                                    `;
                                } else if (isUserChoice) {
                                    choiceClass = 'review-choice-incorrect';
                                    badgeHtml = `
                                        <span class="review-badge review-badge-user-wrong">
                                            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                                            <span>${answerWrongBadgeLabel}</span>
                                        </span>
                                    `;
                                }

                                return `
                                    <div class="review-choice ${choiceClass}">
                                        <span class="review-choice-text font-medium">${escapeHtml(opt)}</span>
                                        ${badgeHtml}
                                    </div>
                                `;
                            }).join('')}
                            ${isSkipped && takeData.isLive ? '<p class="text-xs text-gray-400 pt-1">No answer submitted for this question.</p>' : ''}
                        </div>
                    `;
                }
            } else if (qType === 'identification' || qType === 'id') {
                const userText = !isSkipped && userAnsRaw !== null && userAnsRaw !== undefined && userAnsRaw !== ''
                    ? String(userAnsRaw)
                    : 'No answer provided';
                const corrText = corrAnsRaw || 'N/A';

                choicesHtml = `
                    <div class="mt-3.5 space-y-2.5">
                        <div class="p-3 rounded-lg border ${isCorrect ? 'border-emerald-500/30 bg-emerald-500/[0.06]' : (isSkipped && takeData.isLive ? 'border-white/[0.08] bg-white/[0.02]' : 'border-rose-500/30 bg-rose-500/[0.06]')}">
                            <span class="text-xs text-gray-400 block mb-1">${singleAnswerHeading}</span>
                            <span class="font-mono text-sm font-medium break-words ${isCorrect ? 'text-emerald-300' : (isSkipped && takeData.isLive ? 'text-gray-400' : 'text-rose-300')}">${escapeHtml(userText)}</span>
                        </div>
                        ${!isCorrect ? `
                            <div class="p-3 rounded-lg border border-emerald-500/30 bg-emerald-500/[0.06]">
                                <span class="text-xs text-gray-400 block mb-1">Correct Answer:</span>
                                <span class="font-mono text-sm font-medium break-words text-emerald-300">${escapeHtml(corrText)}</span>
                            </div>
                        ` : ''}
                    </div>
                `;
            } else if (qType === 'enumeration' || qType === 'en') {
                const userList = !isSkipped
                    ? (Array.isArray(userAnsRaw) ? userAnsRaw : (userAnsRaw ? [userAnsRaw] : []))
                    : [];
                const corrList = Array.isArray(corrAnsRaw) ? corrAnsRaw : (corrAnsRaw ? [corrAnsRaw] : []);

                choicesHtml = `
                    <div class="mt-3.5 space-y-2.5">
                        <div class="p-3 rounded-lg border ${isCorrect ? 'border-emerald-500/30 bg-emerald-500/[0.06]' : (isSkipped && takeData.isLive ? 'border-white/[0.08] bg-white/[0.02]' : 'border-rose-500/30 bg-rose-500/[0.06]')}">
                            <span class="text-xs text-gray-400 block mb-1">${multiAnswerHeading}</span>
                            <div class="flex flex-wrap gap-1.5 mt-1">
                                ${userList.length > 0 ? userList.map(item => `
                                    <span class="px-2 py-0.5 rounded-md text-xs font-mono font-medium ${isCorrect ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/25' : 'bg-rose-500/15 text-rose-300 border border-rose-500/25'}">${escapeHtml(item)}</span>
                                `).join('') : '<span class="text-xs text-gray-400">No answers provided</span>'}
                            </div>
                        </div>
                        ${!isCorrect ? `
                            <div class="p-3 rounded-lg border border-emerald-500/30 bg-emerald-500/[0.06]">
                                <span class="text-xs text-gray-400 block mb-1">Expected Answers:</span>
                                <div class="flex flex-wrap gap-1.5 mt-1">
                                    ${corrList.map(item => `
                                        <span class="px-2 py-0.5 rounded-md text-xs font-mono font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/25">${escapeHtml(item)}</span>
                                    `).join('')}
                                </div>
                            </div>
                        ` : ''}
                    </div>
                `;
            }

            const explanationHtml = qData.explanation ? `
                <div class="mt-3.5 sm:mt-4 p-3 sm:p-3.5 rounded-lg bg-white/[0.02] border border-white/[0.07] border-l-2 border-l-white/25">
                    <div class="text-xs font-medium text-gray-400 mb-1">Explanation</div>
                    <p class="text-xs sm:text-sm text-gray-300 leading-relaxed break-words">${escapeHtml(qData.explanation)}</p>
                </div>
            ` : '';

            const statusBadgeHtml = isCorrect
                ? `
                    <span class="inline-flex items-center gap-1 text-xs font-medium text-emerald-400 bg-emerald-500/10 border border-emerald-500/25 px-2 py-0.5 rounded-md">
                        <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"></polyline></svg>
                        <span>Correct (+1)</span>
                    </span>
                `
                : (isSkipped && takeData.isLive
                    ? `
                        <span class="inline-flex items-center gap-1 text-xs font-medium text-gray-300 bg-white/[0.05] border border-white/[0.1] px-2 py-0.5 rounded-md">
                            <span>Skipped (0/1)</span>
                        </span>
                    `
                    : `
                        <span class="inline-flex items-center gap-1 text-xs font-medium text-rose-400 bg-rose-500/10 border border-rose-500/25 px-2 py-0.5 rounded-md">
                            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                            <span>Incorrect (0/1)</span>
                        </span>
                    `);

            return `
                <div class="bg-white/[0.02] border border-white/[0.08] rounded-xl p-4 sm:p-5">
                    <div class="flex flex-wrap items-center justify-between gap-2 mb-2.5 pb-2.5 border-b border-white/[0.06]">
                        <div class="flex items-center gap-2 flex-wrap">
                            <span class="font-semibold text-sm sm:text-base text-white tabular-nums">Q${displayIdx + 1}</span>
                            <span class="text-[11px] font-medium px-2 py-0.5 rounded-md bg-white/[0.05] text-gray-400 border border-white/[0.08]">${typeLabel}</span>
                        </div>
                        <div class="flex items-center">
                            ${statusBadgeHtml}
                        </div>
                    </div>

                    <p class="text-sm sm:text-base font-medium text-gray-100 mt-2 break-words leading-relaxed">${escapeHtml(qData.question)}</p>

                    ${choicesHtml}
                    ${explanationHtml}
                </div>
            `;
        }).join('');

        elements.reviewQuestionsContainer.innerHTML = questionsHtml;
    }
}

/**
 * Initializes navigation listeners for Statistics and Review pages.
 */
export function initQuizStatisticsListeners() {
    const handleStatsBackClick = () => {
        if (window.history.length > 1 && window.location.hash === '#statistics' && window.history.state?.fromApp) {
            window.history.back();
        } else {
            navigateBackFromStatistics();
        }
    };

    if (elements.statisticsBackBtn) {
        elements.statisticsBackBtn.addEventListener('click', handleStatsBackClick);
    }

    const statsBreadcrumbs = elements.statisticsBreadcrumbs || document.getElementById('statistics-breadcrumbs');
    if (statsBreadcrumbs) {
        statsBreadcrumbs.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-crumb-view]');
            if (!btn) return;
            const targetView = btn.dataset.crumbView;
            const originView = normalizeStatsOriginView(state.statsOriginView || state.statisticsOriginView || state.statisticsOrigin);
            const normalizedTarget = targetView === 'start' ? 'home' : targetView;
            if (normalizedTarget === originView && window.history.length > 1 && window.location.hash === '#statistics' && window.history.state?.fromApp) {
                window.history.back();
            } else {
                navigateBackFromStatistics(targetView);
            }
        });
    }

    const handleReviewBackClick = () => {
        try { sessionStorage.removeItem('nodal_last_review_take'); } catch {}
        if (window.history.length > 1 && window.location.hash === '#review' && window.history.state?.fromApp) {
            window.history.back();
        } else if ((state.reviewOriginView || state.reviewOrigin) === 'results') {
            const returnY = typeof state.reviewOriginScrollY === 'number' ? state.reviewOriginScrollY : 0;
            showView('results', true, { restoreScrollY: returnY });
        } else {
            const returnY = typeof state.reviewOriginScrollY === 'number' ? state.reviewOriginScrollY : 0;
            if (state.statsViewMode === 'live-taken' && state.currentLiveStatsContext) {
                openLiveTakenStatistics(
                    state.currentLiveStatsContext.bundle,
                    state.currentLiveStatsContext.selectedRecord,
                    {
                        originView: state.statsOriginView,
                        originScrollY: state.statsOriginScrollY,
                        restoreScrollY: returnY,
                        pushHash: false
                    }
                );
            } else if (state.statsViewMode === 'live-hosted' && state.currentLiveStatsContext) {
                openLiveHostedStatistics(
                    state.currentLiveStatsContext.bundle,
                    state.currentLiveStatsContext.selectedRecord,
                    {
                        originView: state.statsOriginView,
                        originScrollY: state.statsOriginScrollY,
                        restoreScrollY: returnY,
                        selectedSelection: state.currentLiveStatsContext.selectedSelection,
                        pushHash: false
                    }
                );
            } else if (state.currentStatsQuizKey) {
                openQuizStatistics(state.currentStatsQuizKey, false, state.statisticsOrigin, { restoreScrollY: returnY });
            } else {
                navigateBackFromStatistics();
            }
        }
    };

    if (elements.reviewBackBtn) {
        elements.reviewBackBtn.addEventListener('click', handleReviewBackClick);
    }

    const reviewBreadcrumbs = elements.reviewBreadcrumbs || document.getElementById('review-breadcrumbs');
    if (reviewBreadcrumbs) {
        reviewBreadcrumbs.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-crumb-view]');
            if (!btn) return;
            const targetView = btn.dataset.crumbView;
            if (targetView === 'statistics') {
                handleReviewBackClick();
                return;
            }
            const originView = normalizeStatsOriginView(state.statsOriginView || state.statisticsOriginView || state.statisticsOrigin);
            const normalizedTarget = targetView === 'start' ? 'home' : targetView;
            if (normalizedTarget === originView && window.history.length > 2 && window.location.hash === '#review' && window.history.state?.fromApp) {
                window.history.go(-2);
            } else {
                navigateBackFromStatistics(targetView);
            }
        });
    }
}
