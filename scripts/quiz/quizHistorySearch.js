import { elements, state } from '../state.js';
import {
    showView,
    escapeHtml,
    getActiveViewId,
    getQuizTypeLabel,
    initMetadataAutoScroll,
    loadMoreCloudQuizHistory
} from '../helpers.js';
import { showToast, hasOpenModal } from '../helpers/modals.js';
import { isAnyCloudAccountSignedIn } from '../authProvider.js';
import { isAppOnline } from '../networkStatus.js';
import { captureFlipPositions, playFlipAnimations } from '../helpers/uiMotion.js';
import { getOfflineDownloads, isQuizAvailableOffline } from './quizOffline.js';
import { buildHistoryQuizRow, handleHistoryClick, showAllHistoryFullScreen } from './quizHistory.js';
import { syncFloatingSearchTrigger, closeSearchToPreviousRoute } from '../helpers/router.js';
import { getAllQuizTakesDb, getQuizTakes, isQuizSyncedToCloud } from '../helpers/cloudSync.js';
import { initMobileKeyboardViewportTracker, syncMobileKeyboardViewport } from '../bottomSheet.js';
import {
    getLiveTakenState,
    getLiveHostedState,
    consolidateLiveHistorySeries,
    createLiveTakenCardEl,
    createLiveHostedCardEl,
    loadNextLiveTakenPage,
    loadNextLiveHostedPage,
    getJoinedLiveStatsBundle,
    getHostedLiveStatsBundle,
    startHostFlowForQuiz,
    openHostLiveSetup,
    optimisticDeleteHostedLiveReports,
    resolveLiveSeriesKey,
    buildLiveSeriesStatsBundle
} from '../liveMultiplayer.js';

const SEARCH_DEBOUNCE_MS = 450;
const HYDRATION_PAGE_SIZE = 25;
const MAX_ON_DEMAND_PAGES = 40;
const DAY_MS = 24 * 60 * 60 * 1000;
const LOCAL_RECENT_SEARCHES_KEY = 'nodal_local_recent_searches_v1';
const MAX_RECENT_SEARCHES = 30;
const MAX_RECENT_QUERY_LENGTH = 250;

const VALID_SEARCH_MODES = new Set(['history', 'live-taken', 'live-hosted']);

const VIEW_TO_SEARCH_MODE = Object.freeze({
    'history-fullscreen': 'history',
    history: 'history',
    'live-taken': 'live-taken',
    'live-hosted': 'live-hosted'
});

const HISTORY_DEFAULT_FILTERS = Object.freeze({
    difficulty: 'any',
    quizType: 'any',
    availability: 'any',
    dateCreated: 'any',
    lastPlayed: 'any',
    minQuestions: null,
    maxQuestions: null,
    sort: 'best'
});

const LIVE_TAKEN_DEFAULT_FILTERS = Object.freeze({
    dateTaken: 'any',
    accuracyRange: 'any',
    minQuestions: null,
    maxQuestions: null,
    sort: 'best'
});

const LIVE_HOSTED_DEFAULT_FILTERS = Object.freeze({
    dateHosted: 'any',
    participants: 'any',
    minQuestions: null,
    maxQuestions: null,
    sort: 'best'
});

const DATE_RANGE_LABELS = Object.freeze({
    today: 'Today',
    '7d': 'Last 7 Days',
    '30d': 'Last 30 Days',
    older30d: '>30 Days Ago'
});

let isSearchInitialized = false;
let searchDebounceTimer = null;
let inFlightHydrationPromise = null;
let searchRequestSeq = 0;
let isFilterMenuOpen = false;
let isSearchingCloud = false;
let inMemoryRecentSearches = [];

function normalizeSearchMode(mode) {
    return VALID_SEARCH_MODES.has(mode) ? mode : 'history';
}

function getActiveSearchMode() {
    const normalized = normalizeSearchMode(state.searchMode);
    state.searchMode = normalized;
    return normalized;
}

function parseQuestionBound(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 1) return null;
    return Math.min(500, Math.floor(n));
}

function appendQuestionRangeSummary(parts, filters) {
    if (filters.minQuestions !== null && filters.maxQuestions !== null) {
        parts.push(`${filters.minQuestions}–${filters.maxQuestions} Questions`);
    } else if (filters.minQuestions !== null) {
        parts.push(`${filters.minQuestions}+ Questions`);
    } else if (filters.maxQuestions !== null) {
        parts.push(`Up to ${filters.maxQuestions} Questions`);
    }
}

function matchesTimestampRangeFilter(timestampMs, filterDate, nowMs, startOfTodayMs) {
    if (filterDate === 'any') return true;
    if (!timestampMs || timestampMs <= 0) return false;
    switch (filterDate) {
        case 'today': return timestampMs >= startOfTodayMs;
        case '7d': return timestampMs >= nowMs - 7 * DAY_MS;
        case '30d': return timestampMs >= nowMs - 30 * DAY_MS;
        case 'older30d': return timestampMs < nowMs - 30 * DAY_MS;
        default: return true;
    }
}

function buildLiveDateSearchTokens(ts) {
    const ms = Number(ts) || 0;
    if (ms <= 0) return '';
    try {
        const d = new Date(ms);
        if (Number.isNaN(d.getTime())) return '';
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        const shortMonth = d.toLocaleDateString(undefined, { month: 'short' });
        const longMonth = d.toLocaleDateString(undefined, { month: 'long' });
        const shortDate = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
        const numericDate = d.toLocaleDateString();
        return `${yyyy}-${mm}-${dd} ${mm}/${dd}/${yyyy} ${shortMonth} ${longMonth} ${shortDate} ${numericDate}`.toLowerCase();
    } catch {
        return '';
    }
}

function scoreLiveRecordMatch(rec, tokens, fullQueryLower, extraMeta = '') {
    const title = String(rec.quizTitle || 'Live Quiz').toLowerCase();
    const roomCodes = Array.isArray(rec._takes)
        ? rec._takes.map((t) => String(t?.roomCode || '').toLowerCase()).filter(Boolean)
        : [String(rec.roomCode || '').toLowerCase()].filter(Boolean);
    const primaryRoomCode = String(rec.roomCode || '').toLowerCase();
    const qCount = Number(rec.totalQuestions) || Number(rec.answeredCount) || 0;
    const countText = qCount > 0 ? `${qCount} ${qCount}q ${qCount}qs ${qCount} questions` : '';
    const dateText = buildLiveDateSearchTokens(rec._latestEndedAt || rec.endedAt || rec.createdAt);
    const hostMeta = [
        rec.hostName,
        rec.hostDisplayName,
        rec.playerName,
        rec.sessionId,
        rec.sourceQuizKey,
        extraMeta
    ].filter(Boolean).join(' ').toLowerCase();

    const combined = `${title} ${roomCodes.join(' ')} ${hostMeta} ${countText} ${dateText}`;
    for (const token of tokens) {
        if (!combined.includes(token)) return -1;
    }

    if (!fullQueryLower) return 3;
    if (title === fullQueryLower || roomCodes.includes(fullQueryLower)) return 0;
    if (title.startsWith(fullQueryLower) || primaryRoomCode.startsWith(fullQueryLower)) return 1;
    if (
        title.includes(fullQueryLower) ||
        roomCodes.some((code) => code.includes(fullQueryLower)) ||
        tokens.every((t) => title.includes(t) || roomCodes.some((code) => code.includes(t)))
    ) {
        return 2;
    }
    return 3;
}

const SEARCH_MODE_ADAPTERS = Object.freeze({
    history: {
        mode: 'history',
        originView: 'history-fullscreen',
        headerTitle: 'Search Quiz History',
        viewAriaLabel: 'Search Quiz History',
        backAriaLabel: 'Back to Quiz History',
        showHubCrumb: false,
        sectionCrumbLabel: 'History',
        inputPlaceholder: 'Search quiz titles, types, or difficulty...',
        inputAriaLabel: 'Search quiz history',
        idleTitle: 'Search your quiz history',
        idleSubtitle: 'Type a quiz title or open Filters to find quizzes by date, last played, difficulty, or question count.',
        searchingLabel: 'Checking your synced quiz library...',
        unitSingular: 'quiz',
        unitPlural: 'quizzes',
        emptyEntityPlural: 'quizzes',
        emptySubtitleFallback: 'Try a different quiz title or open Filters to broaden your search.',
        sortOptions: [
            { value: 'best', label: 'Best Match' },
            { value: 'newest', label: 'Newest Created' },
            { value: 'oldest', label: 'Oldest Created' },
            { value: 'recently-played', label: 'Recently Played' },
            { value: 'most-questions', label: 'Most Questions' },
            { value: 'fewest-questions', label: 'Fewest Questions' }
        ],
        defaultFilters: HISTORY_DEFAULT_FILTERS,
        normalizeFilters(raw = {}) {
            return {
                difficulty: ['any', 'easy', 'medium', 'hard'].includes(raw.difficulty) ? raw.difficulty : 'any',
                quizType: ['any', 'mc', 'tf', 'id', 'enum', 'mixed'].includes(raw.quizType) ? raw.quizType : 'any',
                availability: ['any', 'offline', 'cloud'].includes(raw.availability) ? raw.availability : 'any',
                dateCreated: ['any', 'today', '7d', '30d', 'older30d'].includes(raw.dateCreated) ? raw.dateCreated : 'any',
                lastPlayed: ['any', '7d', '30d', 'anytime', 'never'].includes(raw.lastPlayed) ? raw.lastPlayed : 'any',
                minQuestions: parseQuestionBound(raw.minQuestions),
                maxQuestions: parseQuestionBound(raw.maxQuestions),
                sort: ['best', 'newest', 'oldest', 'recently-played', 'most-questions', 'fewest-questions'].includes(raw.sort) ? raw.sort : 'best'
            };
        },
        countActiveFilters(filters) {
            let count = 0;
            if (filters.difficulty !== 'any') count++;
            if (filters.quizType !== 'any') count++;
            if (filters.availability !== 'any') count++;
            if (filters.dateCreated !== 'any') count++;
            if (filters.lastPlayed !== 'any') count++;
            if (filters.minQuestions !== null || filters.maxQuestions !== null) count++;
            if (filters.sort !== 'best') count++;
            return count;
        },
        buildFilterSummaryParts(filters) {
            const parts = [];
            if (filters.difficulty !== 'any') {
                const map = { easy: 'Easy', medium: 'Medium', hard: 'Hard' };
                parts.push(`Difficulty: ${map[filters.difficulty] || filters.difficulty}`);
            }
            if (filters.quizType !== 'any') {
                const map = {
                    mc: 'Multiple Choice',
                    tf: 'True / False',
                    id: 'Identification',
                    enum: 'Enumeration',
                    mixed: 'Mixed'
                };
                parts.push(`Type: ${map[filters.quizType] || filters.quizType}`);
            }
            if (filters.availability !== 'any') {
                parts.push(filters.availability === 'offline' ? 'Offline Saved' : 'Cloud Synced');
            }
            if (filters.dateCreated !== 'any') {
                parts.push(`Created ${DATE_RANGE_LABELS[filters.dateCreated] || filters.dateCreated}`);
            }
            if (filters.lastPlayed !== 'any') {
                const map = {
                    '7d': 'Played Last 7 Days',
                    '30d': 'Played Last 30 Days',
                    anytime: 'Played Any Time',
                    never: 'Never Played'
                };
                parts.push(map[filters.lastPlayed] || filters.lastPlayed);
            }
            appendQuestionRangeSummary(parts, filters);
            if (filters.sort !== 'best') {
                const map = {
                    newest: 'Newest Created',
                    oldest: 'Oldest Created',
                    'recently-played': 'Recently Played',
                    'most-questions': 'Most Questions',
                    'fewest-questions': 'Fewest Questions'
                };
                parts.push(`Sort: ${map[filters.sort] || filters.sort}`);
            }
            return parts;
        },
        syncControls(dom, filters) {
            if (dom.filterDifficulty) dom.filterDifficulty.value = filters.difficulty;
            if (dom.filterType) dom.filterType.value = filters.quizType;
            if (dom.filterAvailability) dom.filterAvailability.value = filters.availability;
            if (dom.filterDate) dom.filterDate.value = filters.dateCreated;
            if (dom.filterLastPlayed) dom.filterLastPlayed.value = filters.lastPlayed;
            if (dom.filterSort) dom.filterSort.value = filters.sort;
            if (dom.filterQMin) dom.filterQMin.value = filters.minQuestions !== null ? String(filters.minQuestions) : '';
            if (dom.filterQMax) dom.filterQMax.value = filters.maxQuestions !== null ? String(filters.maxQuestions) : '';
        },
        readControls(dom) {
            return {
                difficulty: dom.filterDifficulty?.value,
                quizType: dom.filterType?.value,
                availability: dom.filterAvailability?.value,
                dateCreated: dom.filterDate?.value,
                lastPlayed: dom.filterLastPlayed?.value,
                minQuestions: dom.filterQMin?.value,
                maxQuestions: dom.filterQMax?.value,
                sort: dom.filterSort?.value
            };
        },
        shouldFetchMore() {
            return Boolean(
                isAnyCloudAccountSignedIn() &&
                isAppOnline() &&
                state.cloudHistoryPaging?.hasMore &&
                !state.cloudHistoryPaging?.fullLoaded
            );
        },
        fetchNextPage() {
            return loadMoreCloudQuizHistory(HYDRATION_PAGE_SIZE);
        }
    },

    'live-taken': {
        mode: 'live-taken',
        originView: 'live-taken',
        headerTitle: 'Search Taken Live Quizzes',
        viewAriaLabel: 'Search Taken Live Quizzes',
        backAriaLabel: 'Back to Taken Live Quizzes',
        showHubCrumb: true,
        sectionCrumbLabel: 'Taken',
        inputPlaceholder: 'Search by title, room code, or date...',
        inputAriaLabel: 'Search taken live quizzes',
        idleTitle: 'Search your taken live quizzes',
        idleSubtitle: 'Type a quiz title, room code, or date, or open Filters to narrow by score, date taken, or question count.',
        searchingLabel: 'Searching your taken live quizzes...',
        unitSingular: 'session',
        unitPlural: 'sessions',
        emptyEntityPlural: 'taken live quizzes',
        emptySubtitleFallback: 'Try a different quiz title, room code, or date, or open Filters to broaden your search.',
        sortOptions: [
            { value: 'best', label: 'Best Match' },
            { value: 'newest', label: 'Most Recent' },
            { value: 'oldest', label: 'Oldest' },
            { value: 'highest-score', label: 'Highest Score' },
            { value: 'lowest-score', label: 'Lowest Score' }
        ],
        defaultFilters: LIVE_TAKEN_DEFAULT_FILTERS,
        normalizeFilters(raw = {}) {
            return {
                dateTaken: ['any', 'today', '7d', '30d', 'older30d'].includes(raw.dateTaken) ? raw.dateTaken : 'any',
                accuracyRange: ['any', '80plus', '50to79', 'under50'].includes(raw.accuracyRange) ? raw.accuracyRange : 'any',
                minQuestions: parseQuestionBound(raw.minQuestions),
                maxQuestions: parseQuestionBound(raw.maxQuestions),
                sort: ['best', 'newest', 'oldest', 'highest-score', 'lowest-score'].includes(raw.sort) ? raw.sort : 'best'
            };
        },
        countActiveFilters(filters) {
            let count = 0;
            if (filters.dateTaken !== 'any') count++;
            if (filters.accuracyRange !== 'any') count++;
            if (filters.minQuestions !== null || filters.maxQuestions !== null) count++;
            if (filters.sort !== 'best') count++;
            return count;
        },
        buildFilterSummaryParts(filters) {
            const parts = [];
            if (filters.dateTaken !== 'any') {
                parts.push(`Taken ${DATE_RANGE_LABELS[filters.dateTaken] || filters.dateTaken}`);
            }
            if (filters.accuracyRange !== 'any') {
                const map = { '80plus': '80%+ Accuracy', '50to79': '50%–79% Accuracy', under50: '< 50% Accuracy' };
                parts.push(map[filters.accuracyRange] || filters.accuracyRange);
            }
            appendQuestionRangeSummary(parts, filters);
            if (filters.sort !== 'best') {
                const map = {
                    newest: 'Most Recent',
                    oldest: 'Oldest',
                    'highest-score': 'Highest Score',
                    'lowest-score': 'Lowest Score'
                };
                parts.push(`Sort: ${map[filters.sort] || filters.sort}`);
            }
            return parts;
        },
        syncControls(dom, filters) {
            if (dom.liveTakenFilterDate) dom.liveTakenFilterDate.value = filters.dateTaken;
            if (dom.liveTakenFilterAccuracy) dom.liveTakenFilterAccuracy.value = filters.accuracyRange;
            if (dom.filterSort) dom.filterSort.value = filters.sort;
            if (dom.filterQMin) dom.filterQMin.value = filters.minQuestions !== null ? String(filters.minQuestions) : '';
            if (dom.filterQMax) dom.filterQMax.value = filters.maxQuestions !== null ? String(filters.maxQuestions) : '';
        },
        readControls(dom) {
            return {
                dateTaken: dom.liveTakenFilterDate?.value,
                accuracyRange: dom.liveTakenFilterAccuracy?.value,
                minQuestions: dom.filterQMin?.value,
                maxQuestions: dom.filterQMax?.value,
                sort: dom.filterSort?.value
            };
        },
        shouldFetchMore() {
            const takenState = getLiveTakenState();
            return Boolean(
                isAnyCloudAccountSignedIn() &&
                isAppOnline() &&
                takenState?.hasMore &&
                !takenState?.isLoading
            );
        },
        fetchNextPage() {
            return loadNextLiveTakenPage({ limitCount: HYDRATION_PAGE_SIZE, render: false });
        }
    },

    'live-hosted': {
        mode: 'live-hosted',
        originView: 'live-hosted',
        headerTitle: 'Search Hosted Live Quizzes',
        viewAriaLabel: 'Search Hosted Live Quizzes',
        backAriaLabel: 'Back to Hosted Live Quizzes',
        showHubCrumb: true,
        sectionCrumbLabel: 'Hosted',
        inputPlaceholder: 'Search by title, room code, or date...',
        inputAriaLabel: 'Search hosted live quizzes',
        idleTitle: 'Search your hosted live quizzes',
        idleSubtitle: 'Type a quiz title, room code, or date, or open Filters to narrow by participants, date hosted, or question count.',
        searchingLabel: 'Searching your hosted live quizzes...',
        unitSingular: 'session',
        unitPlural: 'sessions',
        emptyEntityPlural: 'hosted live quizzes',
        emptySubtitleFallback: 'Try a different quiz title, room code, or date, or open Filters to broaden your search.',
        sortOptions: [
            { value: 'best', label: 'Best Match' },
            { value: 'newest', label: 'Most Recent' },
            { value: 'oldest', label: 'Oldest' },
            { value: 'most-participants', label: 'Most Participants' },
            { value: 'highest-accuracy', label: 'Highest Avg Accuracy' }
        ],
        defaultFilters: LIVE_HOSTED_DEFAULT_FILTERS,
        normalizeFilters(raw = {}) {
            return {
                dateHosted: ['any', 'today', '7d', '30d', 'older30d'].includes(raw.dateHosted) ? raw.dateHosted : 'any',
                participants: ['any', 'has-participants', 'no-participants'].includes(raw.participants) ? raw.participants : 'any',
                minQuestions: parseQuestionBound(raw.minQuestions),
                maxQuestions: parseQuestionBound(raw.maxQuestions),
                sort: ['best', 'newest', 'oldest', 'most-participants', 'highest-accuracy'].includes(raw.sort) ? raw.sort : 'best'
            };
        },
        countActiveFilters(filters) {
            let count = 0;
            if (filters.dateHosted !== 'any') count++;
            if (filters.participants !== 'any') count++;
            if (filters.minQuestions !== null || filters.maxQuestions !== null) count++;
            if (filters.sort !== 'best') count++;
            return count;
        },
        buildFilterSummaryParts(filters) {
            const parts = [];
            if (filters.dateHosted !== 'any') {
                parts.push(`Hosted ${DATE_RANGE_LABELS[filters.dateHosted] || filters.dateHosted}`);
            }
            if (filters.participants !== 'any') {
                parts.push(filters.participants === 'has-participants' ? 'Has Participants' : 'No Participants');
            }
            appendQuestionRangeSummary(parts, filters);
            if (filters.sort !== 'best') {
                const map = {
                    newest: 'Most Recent',
                    oldest: 'Oldest',
                    'most-participants': 'Most Participants',
                    'highest-accuracy': 'Highest Avg Accuracy'
                };
                parts.push(`Sort: ${map[filters.sort] || filters.sort}`);
            }
            return parts;
        },
        syncControls(dom, filters) {
            if (dom.liveHostedFilterDate) dom.liveHostedFilterDate.value = filters.dateHosted;
            if (dom.liveHostedFilterParticipants) dom.liveHostedFilterParticipants.value = filters.participants;
            if (dom.filterSort) dom.filterSort.value = filters.sort;
            if (dom.filterQMin) dom.filterQMin.value = filters.minQuestions !== null ? String(filters.minQuestions) : '';
            if (dom.filterQMax) dom.filterQMax.value = filters.maxQuestions !== null ? String(filters.maxQuestions) : '';
        },
        readControls(dom) {
            return {
                dateHosted: dom.liveHostedFilterDate?.value,
                participants: dom.liveHostedFilterParticipants?.value,
                minQuestions: dom.filterQMin?.value,
                maxQuestions: dom.filterQMax?.value,
                sort: dom.filterSort?.value
            };
        },
        shouldFetchMore() {
            const hostedState = getLiveHostedState();
            return Boolean(
                isAnyCloudAccountSignedIn() &&
                isAppOnline() &&
                hostedState?.hasMore &&
                !hostedState?.isLoading
            );
        },
        fetchNextPage() {
            return loadNextLiveHostedPage({ limitCount: HYDRATION_PAGE_SIZE, render: false });
        }
    }
});

function getSearchAdapter(mode = getActiveSearchMode()) {
    return SEARCH_MODE_ADAPTERS[normalizeSearchMode(mode)] || SEARCH_MODE_ADAPTERS.history;
}

function normalizeRecentQuery(rawQuery) {
    if (typeof rawQuery !== 'string') return '';
    return rawQuery.trim().slice(0, MAX_RECENT_QUERY_LENGTH);
}

function normalizeRecentList(items) {
    if (!Array.isArray(items)) return [];
    const seen = new Set();
    const normalized = [];
    for (const entry of items) {
        const clean = normalizeRecentQuery(entry);
        if (!clean) continue;
        const lower = clean.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        normalized.push(clean);
        if (normalized.length >= MAX_RECENT_SEARCHES) break;
    }
    return normalized;
}

function readLocalRecentSearches() {
    try {
        const raw = localStorage.getItem(LOCAL_RECENT_SEARCHES_KEY);
        if (raw === null) {
            return [...inMemoryRecentSearches];
        }
        const parsed = JSON.parse(raw);
        const list = normalizeRecentList(parsed);
        inMemoryRecentSearches = [...list];
        return list;
    } catch {
        return [...inMemoryRecentSearches];
    }
}

function writeLocalRecentSearches(list) {
    const cleanList = normalizeRecentList(list);
    inMemoryRecentSearches = [...cleanList];
    try {
        if (cleanList.length === 0) {
            localStorage.removeItem(LOCAL_RECENT_SEARCHES_KEY);
        } else {
            localStorage.setItem(LOCAL_RECENT_SEARCHES_KEY, JSON.stringify(cleanList));
        }
    } catch {
        // Fallback already stored in inMemoryRecentSearches when localStorage is blocked/unavailable.
    }
    return cleanList;
}

function recordRecentSearch(rawQuery) {
    const clean = normalizeRecentQuery(rawQuery);
    if (!clean) return;
    const lower = clean.toLowerCase();
    const next = readLocalRecentSearches().filter((item) => item.toLowerCase() !== lower);
    next.unshift(clean);
    if (next.length > MAX_RECENT_SEARCHES) {
        next.length = MAX_RECENT_SEARCHES;
    }
    writeLocalRecentSearches(next);
}

function removeRecentSearchAt(index) {
    const current = readLocalRecentSearches();
    if (!Number.isInteger(index) || index < 0 || index >= current.length) return;
    current.splice(index, 1);
    writeLocalRecentSearches(current);
    renderHistorySearchResults();
}

export function clearLocalSearchHistory() {
    inMemoryRecentSearches = [];
    try {
        localStorage.removeItem(LOCAL_RECENT_SEARCHES_KEY);
    } catch {
        // Ignore storage access errors in restricted contexts.
    }
    renderRecentSearchesSection();
}

function getSearchDom() {
    return {
        viewEl: document.getElementById('history-search-view'),
        headerEl: document.querySelector('#history-search-view .page-sticky-header'),
        titleEl: document.getElementById('history-search-title'),
        floatingBtn: elements.historyFloatingSearchBtn || document.getElementById('history-floating-search-btn'),
        backBtn: elements.historySearchBackBtn || document.getElementById('history-search-back-btn'),
        crumbHome: elements.historySearchCrumbHome || document.getElementById('history-search-crumb-home'),
        crumbHub: document.getElementById('history-search-crumb-hub'),
        crumbHubSep: document.getElementById('history-search-crumb-hub-sep'),
        crumbHistory: elements.historySearchCrumbHistory || document.getElementById('history-search-crumb-history'),
        inputEl: elements.historySearchInput || document.getElementById('history-search-input'),
        clearBtn: elements.historySearchClearBtn || document.getElementById('history-search-clear-btn'),
        filterBtn: document.getElementById('history-search-filter-btn'),
        filterBadge: document.getElementById('history-search-filter-badge'),
        filterMenu: document.getElementById('history-search-filter-menu'),
        filterDifficulty: document.getElementById('history-filter-difficulty'),
        filterType: document.getElementById('history-filter-type'),
        filterAvailability: document.getElementById('history-filter-availability'),
        filterDate: document.getElementById('history-filter-date'),
        filterLastPlayed: document.getElementById('history-filter-last-played'),
        liveTakenFilterDate: document.getElementById('live-taken-filter-date'),
        liveTakenFilterAccuracy: document.getElementById('live-taken-filter-accuracy'),
        liveHostedFilterDate: document.getElementById('live-hosted-filter-date'),
        liveHostedFilterParticipants: document.getElementById('live-hosted-filter-participants'),
        filterSortField: document.getElementById('history-filter-sort-field'),
        filterSort: document.getElementById('history-filter-sort'),
        filterQMin: document.getElementById('history-filter-q-min'),
        filterQMax: document.getElementById('history-filter-q-max'),
        filterResetBtn: document.getElementById('history-search-filter-reset-btn'),
        filterApplyBtn: document.getElementById('history-search-filter-apply-btn'),
        metaBar: document.getElementById('history-search-meta-bar'),
        summaryEl: document.getElementById('history-search-summary'),
        loadingEl: document.getElementById('history-search-loading'),
        idleEl: document.getElementById('history-search-idle-state'),
        idleTitleEl: document.getElementById('history-search-idle-title'),
        idleSubtitleEl: document.getElementById('history-search-idle-subtitle'),
        recentSection: document.getElementById('history-search-recent-section'),
        recentList: document.getElementById('history-search-recent-list'),
        clearAllRecentBtn: document.getElementById('history-search-clear-all-recent-btn'),
        resultsEl: elements.historySearchResults || document.getElementById('history-search-results'),
        emptyEl: elements.historySearchEmpty || document.getElementById('history-search-empty'),
        emptyTitleEl: elements.historySearchEmptyTitle || document.getElementById('history-search-empty-title'),
        emptySubtitleEl: elements.historySearchEmptySubtitle || document.getElementById('history-search-empty-subtitle'),
        emptyClearBtn: elements.historySearchEmptyClearBtn || document.getElementById('history-search-empty-clear-btn')
    };
}

function getSearchFilters(mode = getActiveSearchMode()) {
    const adapter = getSearchAdapter(mode);
    if (!state.historySearchFilters || typeof state.historySearchFilters !== 'object') {
        state.historySearchFilters = { ...adapter.defaultFilters };
    } else {
        state.historySearchFilters = adapter.normalizeFilters(state.historySearchFilters);
    }
    return state.historySearchFilters;
}

function setSearchFilters(nextFilters, mode = getActiveSearchMode()) {
    const adapter = getSearchAdapter(mode);
    state.historySearchFilters = adapter.normalizeFilters(nextFilters);
    return state.historySearchFilters;
}

function countActiveFilters(filters = getSearchFilters(), mode = getActiveSearchMode()) {
    return getSearchAdapter(mode).countActiveFilters(filters);
}

function hasActiveCriteria(trimmedQuery, filters, mode = getActiveSearchMode()) {
    return Boolean(trimmedQuery.length > 0 || countActiveFilters(filters, mode) > 0);
}

function applySearchModeUi(mode = getActiveSearchMode()) {
    const adapter = getSearchAdapter(mode);
    const dom = getSearchDom();

    if (dom.viewEl) {
        dom.viewEl.setAttribute('aria-label', adapter.viewAriaLabel);
    }
    if (dom.titleEl) {
        dom.titleEl.textContent = adapter.headerTitle;
    }
    if (dom.backBtn) {
        dom.backBtn.setAttribute('title', adapter.backAriaLabel);
        dom.backBtn.setAttribute('aria-label', adapter.backAriaLabel);
    }
    if (dom.crumbHub) {
        dom.crumbHub.classList.toggle('hidden', !adapter.showHubCrumb);
    }
    if (dom.crumbHubSep) {
        dom.crumbHubSep.classList.toggle('hidden', !adapter.showHubCrumb);
    }
    if (dom.crumbHistory) {
        dom.crumbHistory.dataset.view = adapter.originView;
        const labelSpan = dom.crumbHistory.querySelector('span');
        if (labelSpan) {
            labelSpan.textContent = adapter.sectionCrumbLabel;
        } else {
            dom.crumbHistory.textContent = adapter.sectionCrumbLabel;
        }
    }
    if (dom.inputEl) {
        dom.inputEl.placeholder = adapter.inputPlaceholder;
        dom.inputEl.setAttribute('aria-label', adapter.inputAriaLabel);
    }
    if (dom.idleTitleEl) {
        dom.idleTitleEl.textContent = adapter.idleTitle;
    }
    if (dom.idleSubtitleEl) {
        dom.idleSubtitleEl.textContent = adapter.idleSubtitle;
    }
    if (dom.filterMenu) {
        const fields = dom.filterMenu.querySelectorAll('.history-search-filter-field[data-filter-modes]');
        fields.forEach((fieldEl) => {
            const allowed = String(fieldEl.dataset.filterModes || '')
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean);
            const visible = allowed.includes('all') || allowed.includes(adapter.mode);
            fieldEl.classList.toggle('hidden', !visible);
        });
    }
    if (dom.filterSortField) {
        dom.filterSortField.classList.toggle('history-search-filter-field-full', adapter.mode !== 'history');
    }
    if (dom.filterSort) {
        const currentSort = dom.filterSort.value;
        dom.filterSort.innerHTML = '';
        for (const optDef of adapter.sortOptions) {
            const opt = document.createElement('option');
            opt.value = optDef.value;
            opt.textContent = optDef.label;
            dom.filterSort.appendChild(opt);
        }
        if (adapter.sortOptions.some((o) => o.value === currentSort)) {
            dom.filterSort.value = currentSort;
        }
    }
}

function getQuizTypeAliases(questionType) {
    const label = String(getQuizTypeLabel(questionType) || '').toLowerCase();
    const raw = String(questionType || '').toLowerCase();
    const aliases = [label, raw];
    if (raw === 'mc' || raw === 'mcq' || label.includes('multiple choice')) aliases.push('mc', 'mcq', 'multiple choice');
    if (raw === 'tf' || label.includes('true')) aliases.push('tf', 'true false', 'true/false');
    if (raw === 'id' || label.includes('identification')) aliases.push('id', 'identification');
    if (raw === 'enum' || label.includes('enumeration')) aliases.push('enum', 'enumeration');
    if (raw === 'mixed' || label.includes('mixed')) aliases.push('mixed');
    return aliases.join(' ');
}

function matchesQuizTypeFilter(questionType, filterType) {
    if (filterType === 'any') return true;
    const raw = String(questionType || '').toLowerCase();
    const label = String(getQuizTypeLabel(questionType) || '').toLowerCase();
    switch (filterType) {
        case 'mc': return raw === 'mc' || raw === 'mcq' || label.includes('multiple choice');
        case 'tf': return raw === 'tf' || label.includes('true');
        case 'id': return raw === 'id' || label.includes('identification');
        case 'enum': return raw === 'enum' || label.includes('enumeration');
        case 'mixed': return raw === 'mixed' || label.includes('mixed');
        default: return true;
    }
}

function getQuizCreatedTimestamp(data) {
    return Number(data.createdAt || data.timestamp || data.config?.createdAt || data.lastModified || 0);
}

function getLatestTakeTimestamp(quizKey, takesDb) {
    const takes = Array.isArray(takesDb?.[quizKey]) ? takesDb[quizKey] : getQuizTakes(quizKey);
    if (!Array.isArray(takes) || takes.length === 0) return 0;
    let latest = 0;
    for (const take of takes) {
        if (!take || typeof take !== 'object') continue;
        const ts = Number(take.completedAt || take.timestamp || take.takenAt || 0);
        if (ts > latest) latest = ts;
    }
    return latest > 0 ? latest : 1;
}

function matchesLastPlayedFilter(latestTakeMs, filterLastPlayed, nowMs) {
    if (filterLastPlayed === 'any') return true;
    const hasPlayed = latestTakeMs > 0;
    switch (filterLastPlayed) {
        case 'never': return !hasPlayed;
        case 'anytime': return hasPlayed;
        case '7d': return latestTakeMs > 1 && latestTakeMs >= nowMs - 7 * DAY_MS;
        case '30d': return latestTakeMs > 1 && latestTakeMs >= nowMs - 30 * DAY_MS;
        default: return true;
    }
}

function getNonDeletedQuizEntries() {
    const historyMap = state.quizHistory || {};
    const deletedMap = state.deletedQuizKeys || {};
    const entries = [];

    for (const [key, data] of Object.entries(historyMap)) {
        if (!data || typeof data !== 'object') continue;
        const deletedAt = Number(deletedMap[key] || 0);
        const itemTime = Math.max(data.timestamp || 0, data.lastModified || 0, data.config?.lastModified || 0);
        if (deletedAt && itemTime <= deletedAt) continue;
        entries.push([key, data]);
    }

    return entries;
}

function scoreQuizMatch(key, data, tokens, fullQueryLower) {
    const title = String(data.fileName || key || 'Untitled').toLowerCase();
    const config = data.config || {};
    const difficulty = String(config.difficulty || '').toLowerCase();
    const typeAliases = getQuizTypeAliases(config.questionType);
    const qCount = Array.isArray(data.questions) ? data.questions.length : Number(config.questionCount || 0);
    const countText = qCount > 0 ? `${qCount} ${qCount}q ${qCount}qs ${qCount} questions` : '';
    const combined = `${title} ${typeAliases} ${difficulty} ${countText}`;

    for (const token of tokens) {
        if (!combined.includes(token)) return -1;
    }

    if (!fullQueryLower) return 3;
    if (title === fullQueryLower) return 0;
    if (title.startsWith(fullQueryLower)) return 1;
    if (title.includes(fullQueryLower) || tokens.every((t) => title.includes(t))) return 2;
    return 3;
}

function syncClearButtonVisibility() {
    const { inputEl, clearBtn } = getSearchDom();
    if (!clearBtn) return;
    const hasValue = Boolean((inputEl?.value ?? state.historySearchQuery ?? '').trim().length > 0);
    clearBtn.classList.toggle('hidden', !hasValue);
}

function syncFilterBadge() {
    const { filterBtn, filterBadge } = getSearchDom();
    const activeCount = countActiveFilters();
    if (filterBadge) {
        filterBadge.textContent = String(activeCount);
        filterBadge.classList.toggle('hidden', activeCount === 0);
    }
    if (filterBtn) {
        filterBtn.classList.toggle('has-active-filters', activeCount > 0);
    }
}

function syncFilterControlsFromState() {
    const dom = getSearchDom();
    const mode = getActiveSearchMode();
    const adapter = getSearchAdapter(mode);
    const filters = getSearchFilters(mode);
    adapter.syncControls(dom, filters);
    syncFilterBadge();
}

function readFiltersFromControls() {
    const dom = getSearchDom();
    const mode = getActiveSearchMode();
    const adapter = getSearchAdapter(mode);
    return adapter.normalizeFilters(adapter.readControls(dom));
}

function setFilterMenuOpen(open, { returnFocus = false } = {}) {
    const { filterBtn, filterMenu } = getSearchDom();
    isFilterMenuOpen = Boolean(open);

    if (isFilterMenuOpen) {
        syncFilterControlsFromState();
    }

    if (filterBtn) {
        filterBtn.setAttribute('aria-expanded', isFilterMenuOpen ? 'true' : 'false');
    }
    if (filterMenu) {
        filterMenu.classList.toggle('is-open', isFilterMenuOpen);
        filterMenu.setAttribute('aria-hidden', isFilterMenuOpen ? 'false' : 'true');
    }
    if (!isFilterMenuOpen && returnFocus && filterBtn) {
        filterBtn.focus({ preventScroll: true });
    }
}

function syncSearchLoadingUi() {
    const { loadingEl, metaBar } = getSearchDom();
    if (loadingEl) {
        loadingEl.classList.toggle('hidden', !isSearchingCloud);
    }
    if (metaBar && isSearchingCloud) {
        metaBar.classList.remove('hidden');
    }
}

export function resetHistorySearchState() {
    const { viewEl, inputEl } = getSearchDom();
    const mode = getActiveSearchMode();
    const adapter = getSearchAdapter(mode);

    if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
    }
    searchRequestSeq++;
    isSearchingCloud = false;
    state.historySearchQuery = '';
    state.searchResultsScrollY = null;
    setSearchFilters(adapter.defaultFilters, mode);

    if (inputEl) {
        inputEl.value = '';
        if (document.activeElement === inputEl) {
            inputEl.blur();
        }
    }
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLElement && viewEl && viewEl.contains(activeEl)) {
        activeEl.blur();
    }
    setFilterMenuOpen(false);
    syncClearButtonVisibility();
    syncFilterControlsFromState();
    renderHistorySearchResults();
    syncMobileKeyboardViewport();
}

function clearSearchAndFilter({ focusInput = true } = {}) {
    const { inputEl } = getSearchDom();
    const mode = getActiveSearchMode();
    const adapter = getSearchAdapter(mode);

    if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
    }
    searchRequestSeq++;
    isSearchingCloud = false;
    state.historySearchQuery = '';
    state.searchResultsScrollY = null;
    setSearchFilters(adapter.defaultFilters, mode);
    if (inputEl) {
        inputEl.value = '';
        if (focusInput) inputEl.focus({ preventScroll: true });
    }
    syncClearButtonVisibility();
    syncFilterControlsFromState();
    renderHistorySearchResults();
}

function navigateBackToOrigin() {
    resetHistorySearchState();
    closeSearchToPreviousRoute();
}

async function hydrateModeOnDemand(mode, reqSeq) {
    const adapter = getSearchAdapter(mode);
    if (inFlightHydrationPromise) {
        try {
            await inFlightHydrationPromise;
        } catch {
            // Continue if an earlier fetch failed or settled.
        }
    }
    if (reqSeq !== searchRequestSeq || getActiveViewId() !== 'history-search' || getActiveSearchMode() !== mode) {
        return;
    }
    if (!adapter.shouldFetchMore()) return;

    inFlightHydrationPromise = (async () => {
        try {
            let safetyCounter = 0;
            while (adapter.shouldFetchMore() && safetyCounter < MAX_ON_DEMAND_PAGES) {
                if (reqSeq !== searchRequestSeq || getActiveViewId() !== 'history-search' || getActiveSearchMode() !== mode) {
                    break;
                }
                safetyCounter++;
                const res = await adapter.fetchNextPage();
                if (reqSeq !== searchRequestSeq || getActiveViewId() !== 'history-search' || getActiveSearchMode() !== mode) {
                    break;
                }
                if (res?.addedCount > 0) {
                    renderHistorySearchResults();
                }
                if (!res?.hasMore || res.addedCount === 0) {
                    if (!res?.hasMore) break;
                }
            }
        } catch (err) {
            console.warn(`[Search:${mode}] On-demand cloud fetch warning:`, err);
        } finally {
            inFlightHydrationPromise = null;
        }
    })();

    return inFlightHydrationPromise;
}

export function syncFloatingHistorySearchVisibility(activeViewId = null) {
    const currentView = activeViewId || getActiveViewId();
    syncFloatingSearchTrigger(currentView);
}

function renderRecentSearchesSection() {
    const { idleEl, recentSection, recentList, inputEl } = getSearchDom();
    if (!recentSection || !recentList) return;

    const query = (inputEl ? inputEl.value : state.historySearchQuery) || '';
    const mode = getActiveSearchMode();
    const isActiveSearch = hasActiveCriteria(query.trim(), getSearchFilters(mode), mode);
    if (isActiveSearch) {
        recentSection.classList.add('hidden');
        recentList.innerHTML = '';
        return;
    }

    const items = readLocalRecentSearches();
    if (items.length === 0) {
        recentSection.classList.add('hidden');
        recentList.innerHTML = '';
        if (idleEl) idleEl.classList.remove('hidden');
        return;
    }

    if (idleEl) idleEl.classList.add('hidden');
    recentSection.classList.remove('hidden');
    recentList.innerHTML = items.map((item, idx) => `
        <li class="history-search-recent-item">
            <button type="button" class="history-search-recent-select-btn" data-recent-action="select" data-recent-index="${idx}">
                <svg class="history-search-recent-icon w-4 h-4 shrink-0" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="10"></circle>
                    <polyline points="12 6 12 12 16 14"></polyline>
                </svg>
                <span class="history-search-recent-text">${escapeHtml(item)}</span>
            </button>
            <button type="button" class="history-search-recent-remove-btn" data-recent-action="remove" data-recent-index="${idx}" aria-label="Remove search from history" title="Remove search from history">
                <svg class="w-4 h-4" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <line x1="18" y1="6" x2="6" y2="18"></line>
                    <line x1="6" y1="6" x2="18" y2="18"></line>
                </svg>
            </button>
        </li>
    `).join('');
}

function buildHistoryMatches(tokens, fullQueryLower, filters, nowMs, startOfTodayMs) {
    const cachedDownloads = getOfflineDownloads();
    const takesDb = getAllQuizTakesDb() || {};
    const allEntries = getNonDeletedQuizEntries();
    const matched = [];

    for (const [key, data] of allEntries) {
        const config = data.config || {};
        const difficulty = String(config.difficulty || '').toLowerCase();
        if (filters.difficulty !== 'any' && difficulty !== filters.difficulty) continue;

        if (!matchesQuizTypeFilter(config.questionType, filters.quizType)) continue;

        if (filters.availability === 'offline') {
            if (!isQuizAvailableOffline(key, cachedDownloads).available) continue;
        } else if (filters.availability === 'cloud') {
            if (!isQuizSyncedToCloud(data)) continue;
        }

        const createdAt = getQuizCreatedTimestamp(data);
        if (!matchesTimestampRangeFilter(createdAt, filters.dateCreated, nowMs, startOfTodayMs)) continue;

        const lastPlayedAt = getLatestTakeTimestamp(key, takesDb);
        if (!matchesLastPlayedFilter(lastPlayedAt, filters.lastPlayed, nowMs)) continue;

        const questionCount = Array.isArray(data.questions)
            ? data.questions.length
            : Number(config.questionCount || 0);
        if (filters.minQuestions !== null && questionCount < filters.minQuestions) continue;
        if (filters.maxQuestions !== null && questionCount > filters.maxQuestions) continue;

        const rank = tokens.length > 0 ? scoreQuizMatch(key, data, tokens, fullQueryLower) : 3;
        if (rank < 0) continue;

        matched.push({
            key,
            data,
            rank,
            createdAt,
            lastPlayedAt,
            questionCount
        });
    }

    matched.sort((a, b) => {
        switch (filters.sort) {
            case 'newest':
                return (b.createdAt - a.createdAt) || (a.rank - b.rank);
            case 'oldest':
                return (a.createdAt - b.createdAt) || (a.rank - b.rank);
            case 'recently-played':
                return (b.lastPlayedAt - a.lastPlayedAt) || (b.createdAt - a.createdAt);
            case 'most-questions':
                return (b.questionCount - a.questionCount) || (b.createdAt - a.createdAt);
            case 'fewest-questions':
                return (a.questionCount - b.questionCount) || (b.createdAt - a.createdAt);
            case 'best':
            default:
                return (a.rank - b.rank) || (b.createdAt - a.createdAt);
        }
    });

    return { matched, cachedDownloads };
}

function buildLiveTakenMatches(tokens, fullQueryLower, filters, nowMs, startOfTodayMs) {
    const takenState = getLiveTakenState();
    const rawItems = Array.isArray(takenState?.items) ? takenState.items : [];
    const uid = takenState?.uid || state.currentUser?.uid || null;
    const consolidated = consolidateLiveHistorySeries(rawItems, { kind: 'joined', currentUid: uid });
    const matched = [];

    for (const rec of consolidated) {
        const timestamp = Number(rec._latestEndedAt || rec.endedAt || rec.createdAt || 0);
        if (!matchesTimestampRangeFilter(timestamp, filters.dateTaken, nowMs, startOfTodayMs)) continue;

        const accuracy = rec._takeCount > 1 && typeof rec._avgAccuracyPct === 'number'
            ? rec._avgAccuracyPct
            : (Number(rec.accuracyPct) || 0);
        if (filters.accuracyRange === '80plus' && accuracy < 80) continue;
        if (filters.accuracyRange === '50to79' && (accuracy < 50 || accuracy >= 80)) continue;
        if (filters.accuracyRange === 'under50' && accuracy >= 50) continue;

        const questionCount = Number(rec.totalQuestions) || Number(rec.answeredCount) || 0;
        if (filters.minQuestions !== null && questionCount < filters.minQuestions) continue;
        if (filters.maxQuestions !== null && questionCount > filters.maxQuestions) continue;

        const extraMeta = `taken joined ${rec.rank ? `rank ${rec.rank}` : ''}`;
        const rank = tokens.length > 0 ? scoreLiveRecordMatch(rec, tokens, fullQueryLower, extraMeta) : 3;
        if (rank < 0) continue;

        const score = Number(rec._bestScore ?? rec.score) || 0;
        matched.push({
            rec,
            rank,
            timestamp,
            score,
            accuracy
        });
    }

    matched.sort((a, b) => {
        switch (filters.sort) {
            case 'newest':
                return (b.timestamp - a.timestamp) || (a.rank - b.rank);
            case 'oldest':
                return (a.timestamp - b.timestamp) || (a.rank - b.rank);
            case 'highest-score':
                return (b.score - a.score) || (b.accuracy - a.accuracy) || (b.timestamp - a.timestamp);
            case 'lowest-score':
                return (a.score - b.score) || (a.accuracy - b.accuracy) || (b.timestamp - a.timestamp);
            case 'best':
            default:
                return (a.rank - b.rank) || (b.timestamp - a.timestamp);
        }
    });

    return { matched, rawItems, uid };
}

function buildLiveHostedMatches(tokens, fullQueryLower, filters, nowMs, startOfTodayMs) {
    const hostedState = getLiveHostedState();
    const rawItems = Array.isArray(hostedState?.items) ? hostedState.items : [];
    const uid = hostedState?.uid || state.currentUser?.uid || null;
    const consolidated = consolidateLiveHistorySeries(rawItems, { kind: 'hosted', currentUid: uid });
    const matched = [];

    for (const rec of consolidated) {
        const timestamp = Number(rec._latestEndedAt || rec.endedAt || rec.createdAt || 0);
        if (!matchesTimestampRangeFilter(timestamp, filters.dateHosted, nowMs, startOfTodayMs)) continue;

        const playerCount = Number(rec.playerCount) || 0;
        if (filters.participants === 'has-participants' && playerCount <= 0) continue;
        if (filters.participants === 'no-participants' && playerCount > 0) continue;

        const questionCount = Number(rec.totalQuestions) || 0;
        if (filters.minQuestions !== null && questionCount < filters.minQuestions) continue;
        if (filters.maxQuestions !== null && questionCount > filters.maxQuestions) continue;

        const extraMeta = `hosted ${playerCount} participant participants`;
        const rank = tokens.length > 0 ? scoreLiveRecordMatch(rec, tokens, fullQueryLower, extraMeta) : 3;
        if (rank < 0) continue;

        const accuracy = rec._takeCount > 1 && typeof rec._avgClassAccuracyPct === 'number'
            ? rec._avgClassAccuracyPct
            : (Number(rec.classAccuracyPct) || 0);
        matched.push({
            rec,
            rank,
            timestamp,
            playerCount,
            accuracy
        });
    }

    matched.sort((a, b) => {
        switch (filters.sort) {
            case 'newest':
                return (b.timestamp - a.timestamp) || (a.rank - b.rank);
            case 'oldest':
                return (a.timestamp - b.timestamp) || (a.rank - b.rank);
            case 'most-participants':
                return (b.playerCount - a.playerCount) || (b.timestamp - a.timestamp);
            case 'highest-accuracy':
                return (b.accuracy - a.accuracy) || (b.timestamp - a.timestamp);
            case 'best':
            default:
                return (a.rank - b.rank) || (b.timestamp - a.timestamp);
        }
    });

    return { matched, rawItems };
}

export function renderHistorySearchResults() {
    const {
        inputEl,
        metaBar,
        summaryEl,
        idleEl,
        recentSection,
        resultsEl,
        emptyEl,
        emptyTitleEl,
        emptySubtitleEl
    } = getSearchDom();
    if (!resultsEl) return;

    const mode = getActiveSearchMode();
    const adapter = getSearchAdapter(mode);
    const query = (inputEl ? inputEl.value : state.historySearchQuery) || '';
    state.historySearchQuery = query;
    const trimmed = query.trim();
    const fullQueryLower = trimmed.toLowerCase();
    const tokens = fullQueryLower ? fullQueryLower.split(/\s+/).filter(Boolean) : [];
    const filters = getSearchFilters(mode);

    syncClearButtonVisibility();
    syncFilterBadge();
    syncSearchLoadingUi();

    const isActiveSearch = hasActiveCriteria(trimmed, filters, mode);
    if (!isActiveSearch) {
        resultsEl.innerHTML = '';
        resultsEl.classList.add('hidden');
        if (emptyEl) emptyEl.classList.add('hidden');
        if (metaBar) metaBar.classList.add('hidden');
        if (summaryEl) summaryEl.innerHTML = '';
        if (recentSection) {
            renderRecentSearchesSection();
        } else if (idleEl) {
            idleEl.classList.remove('hidden');
        }
        return;
    }

    if (idleEl) idleEl.classList.add('hidden');
    if (recentSection) recentSection.classList.add('hidden');
    if (metaBar) metaBar.classList.remove('hidden');

    const now = new Date();
    const nowMs = now.getTime();
    const startOfTodayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

    let matchedCount = 0;
    const fragment = document.createDocumentFragment();

    if (mode === 'live-taken') {
        const { matched, rawItems, uid } = buildLiveTakenMatches(tokens, fullQueryLower, filters, nowMs, startOfTodayMs);
        matchedCount = matched.length;
        for (const entry of matched) {
            const cardEl = createLiveTakenCardEl(entry.rec, rawItems, uid);
            if (cardEl) fragment.appendChild(cardEl);
        }
    } else if (mode === 'live-hosted') {
        const { matched, rawItems } = buildLiveHostedMatches(tokens, fullQueryLower, filters, nowMs, startOfTodayMs);
        matchedCount = matched.length;
        for (const entry of matched) {
            const cardEl = createLiveHostedCardEl(entry.rec, state.quizHistory, rawItems);
            if (cardEl) fragment.appendChild(cardEl);
        }
    } else {
        const signedIn = isAnyCloudAccountSignedIn();
        const online = isAppOnline();
        const { matched, cachedDownloads } = buildHistoryMatches(tokens, fullQueryLower, filters, nowMs, startOfTodayMs);
        matchedCount = matched.length;
        for (const entry of matched) {
            const row = buildHistoryQuizRow(entry.key, entry.data, {
                signedIn,
                online,
                cachedDownloads
            });
            fragment.appendChild(row);
        }
    }

    const filterParts = adapter.buildFilterSummaryParts(filters);
    const filterSummaryText = filterParts.join(' · ');

    if (summaryEl) {
        if (isSearchingCloud && matchedCount === 0) {
            summaryEl.innerHTML = `<span class="text-gray-400">${escapeHtml(adapter.searchingLabel)}</span>`;
        } else {
            const unitLabel = matchedCount === 1 ? adapter.unitSingular : adapter.unitPlural;
            const countLabel = `${matchedCount} ${unitLabel} found`;
            const queryBadge = trimmed
                ? ` for &ldquo;<span class="font-semibold text-gray-200">${escapeHtml(trimmed)}</span>&rdquo;`
                : '';
            const filterSuffix = filterSummaryText
                ? ` <span class="text-gray-500">&bull;</span> <span class="text-blue-300">${escapeHtml(filterSummaryText)}</span>`
                : '';
            summaryEl.innerHTML = `<span>${escapeHtml(countLabel)}</span>${queryBadge}${filterSuffix}`;
        }
    }

    const flipPrev = captureFlipPositions(resultsEl, '[data-flip-key]');
    resultsEl.innerHTML = '';

    if (matchedCount === 0) {
        resultsEl.classList.add('hidden');
        if (emptyEl) {
            emptyEl.classList.toggle('hidden', isSearchingCloud);
        }
        if (!isSearchingCloud) {
            if (emptyTitleEl) {
                if (trimmed) {
                    emptyTitleEl.innerHTML = `No ${escapeHtml(adapter.emptyEntityPlural)} found for &ldquo;${escapeHtml(trimmed)}&rdquo;`;
                } else {
                    emptyTitleEl.textContent = `No matching ${adapter.emptyEntityPlural} found`;
                }
            }
            if (emptySubtitleEl) {
                if (filterSummaryText) {
                    emptySubtitleEl.innerHTML = `Active filters: <span class="font-medium text-gray-300">${escapeHtml(filterSummaryText)}</span>. Try adjusting or clearing your search and filters.`;
                } else {
                    emptySubtitleEl.textContent = adapter.emptySubtitleFallback;
                }
            }
        }
        return;
    }

    resultsEl.classList.remove('hidden');
    if (emptyEl) emptyEl.classList.add('hidden');

    Array.from(fragment.children).forEach((child, i) => {
        if (!child.dataset.flipKey) {
            const k = child.dataset.key || child.dataset.quizKey || child.dataset.roomCode || child.id;
            if (k) child.dataset.flipKey = k;
        }
    });
    resultsEl.appendChild(fragment);
    playFlipAnimations(resultsEl, '[data-flip-key]', flipPrev);
    initMetadataAutoScroll(resultsEl);
}

async function executeHistorySearch() {
    const { inputEl } = getSearchDom();
    const mode = getActiveSearchMode();
    const adapter = getSearchAdapter(mode);
    const query = (inputEl ? inputEl.value : state.historySearchQuery) || '';
    state.historySearchQuery = query;
    const trimmed = query.trim();
    const filters = getSearchFilters(mode);

    const reqSeq = ++searchRequestSeq;

    if (!hasActiveCriteria(trimmed, filters, mode)) {
        isSearchingCloud = false;
        renderHistorySearchResults();
        return;
    }

    if (trimmed.length > 0) {
        recordRecentSearch(trimmed);
    }

    const needsCloudFetch = adapter.shouldFetchMore();
    isSearchingCloud = needsCloudFetch;
    renderHistorySearchResults();

    if (!needsCloudFetch) return;

    await hydrateModeOnDemand(mode, reqSeq);
    if (reqSeq !== searchRequestSeq || getActiveViewId() !== 'history-search' || getActiveSearchMode() !== mode) {
        return;
    }

    isSearchingCloud = false;
    renderHistorySearchResults();
}

function scheduleDebouncedSearch() {
    if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
    }
    searchDebounceTimer = setTimeout(() => {
        searchDebounceTimer = null;
        executeHistorySearch();
    }, SEARCH_DEBOUNCE_MS);
}

function hasOpenModalOverlay() {
    return hasOpenModal();
}

function isEditableElement(el) {
    if (!(el instanceof HTMLElement)) return false;
    if (el.isContentEditable) return true;
    const tag = el.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') {
        const type = String(el.type || 'text').toLowerCase();
        return !new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image']).has(type);
    }
    return false;
}

async function handleLiveTakenResultsClick(e) {
    const btn = e.target.closest('.live-hub-my-stats-btn');
    if (!btn) return;
    const takenState = getLiveTakenState();
    const pool = Array.isArray(takenState?.items) ? takenState.items : [];
    const sid = btn.dataset.sessionId;
    const seriesKey = btn.dataset.seriesKey;
    const rec = pool.find((r) => String(r.sessionId || '') === String(sid))
        || (seriesKey ? pool.find((r) => resolveLiveSeriesKey(r) === seriesKey) : null);
    if (!rec) return;

    state.searchResultsScrollY = window.scrollY || document.documentElement.scrollTop || 0;
    const bundle = getJoinedLiveStatsBundle(rec);
    if (!bundle || !Array.isArray(bundle.takes) || bundle.takes.length === 0) {
        showToast('Statistics are only available for live quiz takes you joined.', 3500, 'warning');
        return;
    }

    const { openLiveTakenStatistics } = await import('./quizStatistics.js');
    openLiveTakenStatistics(bundle, rec, {
        originView: 'live-taken',
        originScrollY: typeof state.searchOriginScrollY === 'number' ? state.searchOriginScrollY : 0
    });
}

async function handleLiveHostedResultsClick(e) {
    const delBtn = e.target.closest('.live-hub-delete-hosted-btn');
    if (delBtn) {
        const hostedState = getLiveHostedState();
        const pool = Array.isArray(hostedState?.items) ? hostedState.items : [];
        const sid = delBtn.dataset.sessionId;
        const seriesKey = delBtn.dataset.seriesKey;
        const anchorRec = pool.find((r) => String(r.sessionId || '') === String(sid) || String(r.id || '') === String(sid))
            || (seriesKey ? pool.find((r) => resolveLiveSeriesKey(r) === seriesKey) : null);
        if (!anchorRec) return;

        const uid = hostedState?.uid || state.currentUser?.uid || null;
        const bundle = buildLiveSeriesStatsBundle(pool, anchorRec, { kind: 'hosted', currentUid: uid });
        const targetTakes = bundle.takes.length > 0 ? bundle.takes : [anchorRec];
        const rerenderHostedSearch = () => {
            if (getActiveViewId() === 'history-search' && getActiveSearchMode() === 'live-hosted') {
                renderHistorySearchResults();
            }
        };
        await optimisticDeleteHostedLiveReports(targetTakes, {
            onBeforeBackground: rerenderHostedSearch,
            onAfterRollback: rerenderHostedSearch
        });
        return;
    }

    const statsBtn = e.target.closest('.live-hub-host-stats-btn');
    if (statsBtn) {
        const hostedState = getLiveHostedState();
        const pool = Array.isArray(hostedState?.items) ? hostedState.items : [];
        const sid = statsBtn.dataset.sessionId;
        const seriesKey = statsBtn.dataset.seriesKey;
        const rec = pool.find((r) => String(r.sessionId || '') === String(sid) || String(r.id || '') === String(sid))
            || (seriesKey ? pool.find((r) => resolveLiveSeriesKey(r) === seriesKey) : null);
        if (!rec) return;

        state.searchResultsScrollY = window.scrollY || document.documentElement.scrollTop || 0;
        const bundle = getHostedLiveStatsBundle(rec);
        if (!bundle || !Array.isArray(bundle.takes) || bundle.takes.length === 0) {
            showToast('Host statistics are only available to the authenticated host of this session.', 3500, 'warning');
            return;
        }
        const { openLiveHostedStatistics } = await import('./quizStatistics.js');
        openLiveHostedStatistics(bundle, rec, {
            originView: 'live-hosted',
            originScrollY: typeof state.searchOriginScrollY === 'number' ? state.searchOriginScrollY : 0
        });
        return;
    }

    const againBtn = e.target.closest('.live-hub-host-again-btn');
    if (againBtn && againBtn.dataset.quizKey) {
        const originScrollY = window.scrollY || document.documentElement.scrollTop || 0;
        const previousRooms = againBtn.dataset.roomCode
            ? [{ roomCode: String(againBtn.dataset.roomCode).trim().toUpperCase(), sourceQuizKey: againBtn.dataset.quizKey }]
            : [];
        await startHostFlowForQuiz(againBtn.dataset.quizKey, {
            originView: 'history-search',
            originScrollY,
            previousRooms
        });
    }
}

async function handleSearchResultsClick(e) {
    const mode = getActiveSearchMode();
    if (mode === 'live-taken') {
        await handleLiveTakenResultsClick(e);
        return;
    }
    if (mode === 'live-hosted') {
        await handleLiveHostedResultsClick(e);
        return;
    }
    await handleHistoryClick(e);
}

export function openHistorySearchView({
    mode = null,
    originView = null,
    pushHash = true,
    focusInput = true,
    originScrollY = null,
    preserveState = false,
    restoreScrollY = null
} = {}) {
    initHistorySearch();

    const activeView = getActiveViewId();
    const inferredMode = mode || VIEW_TO_SEARCH_MODE[originView] || VIEW_TO_SEARCH_MODE[activeView] || state.searchMode || 'history';
    const nextMode = normalizeSearchMode(inferredMode);
    const previousMode = normalizeSearchMode(state.searchMode);
    const modeChanged = nextMode !== previousMode;

    if (modeChanged && !preserveState) {
        if (searchDebounceTimer) {
            clearTimeout(searchDebounceTimer);
            searchDebounceTimer = null;
        }
        searchRequestSeq++;
        isSearchingCloud = false;
        state.historySearchQuery = '';
        state.searchResultsScrollY = null;
        state.historySearchFilters = { ...getSearchAdapter(nextMode).defaultFilters };
    }

    state.searchMode = nextMode;
    const adapter = getSearchAdapter(nextMode);

    if (originView) {
        state.searchOriginView = originView;
    } else if (VIEW_TO_SEARCH_MODE[activeView] === nextMode) {
        state.searchOriginView = activeView;
    } else if (!state.searchOriginView || VIEW_TO_SEARCH_MODE[state.searchOriginView] !== nextMode) {
        state.searchOriginView = adapter.originView;
    }

    if (typeof originScrollY === 'number' && Number.isFinite(originScrollY)) {
        state.searchOriginScrollY = originScrollY;
        state.historySearchOriginScrollY = originScrollY;
    } else if (activeView === state.searchOriginView) {
        const y = window.scrollY || document.documentElement.scrollTop || 0;
        state.searchOriginScrollY = y;
        state.historySearchOriginScrollY = y;
    }

    applySearchModeUi(nextMode);

    const { inputEl, headerEl } = getSearchDom();
    if (headerEl) {
        headerEl.classList.remove('is-scrolled', 'is-stuck');
    }
    if (inputEl) {
        inputEl.value = typeof state.historySearchQuery === 'string' ? state.historySearchQuery : '';
    }
    setFilterMenuOpen(false);
    syncFilterControlsFromState();

    showView('history-search', pushHash, { restoreScrollY });

    if (headerEl && (!restoreScrollY || restoreScrollY <= 0)) {
        headerEl.classList.remove('is-scrolled', 'is-stuck');
    }

    // Zero database reads on open: render idle state or current in-memory matches only
    try {
        isSearchingCloud = false;
        renderHistorySearchResults();
    } catch (err) {
        console.error('[HistorySearch] Failed to render search view:', err);
    }

    if (focusInput && inputEl) {
        try {
            requestAnimationFrame(() => {
                try {
                    inputEl.focus({ preventScroll: true });
                    syncMobileKeyboardViewport();
                } catch (focusErr) {
                    console.error('[HistorySearch] Failed to focus search input:', focusErr);
                }
            });
        } catch (err) {
            console.error('[HistorySearch] Failed to schedule search input focus:', err);
        }
    }
}

export function initHistorySearch() {
    if (isSearchInitialized) return;
    isSearchInitialized = true;
    initMobileKeyboardViewportTracker();

    const dom = getSearchDom();

    if (dom.floatingBtn) {
        dom.floatingBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const activeView = getActiveViewId();
            const mode = VIEW_TO_SEARCH_MODE[activeView] || 'history';
            const originView = VIEW_TO_SEARCH_MODE[activeView] ? activeView : getSearchAdapter(mode).originView;
            const originY = window.scrollY || document.documentElement.scrollTop || 0;
            openHistorySearchView({
                mode,
                originView,
                pushHash: true,
                focusInput: true,
                originScrollY: originY
            });
        });
    }

    if (dom.backBtn) {
        dom.backBtn.addEventListener('click', () => {
            navigateBackToOrigin();
        });
    }

    if (dom.crumbHome) {
        dom.crumbHome.addEventListener('click', () => {
            resetHistorySearchState();
            showView('start', true);
        });
    }

    if (dom.crumbHub) {
        dom.crumbHub.addEventListener('click', () => {
            resetHistorySearchState();
            const returnY = typeof state.liveHubScrollY === 'number' && Number.isFinite(state.liveHubScrollY)
                ? state.liveHubScrollY
                : 0;
            state._pendingLiveReturnScroll = { view: 'live-hub', y: returnY };
            window.history.replaceState({ view: 'live-hub' }, '', '#live-quizzes');
            showView('live-hub', false, { restoreScrollY: returnY });
        });
    }

    if (dom.crumbHistory) {
        dom.crumbHistory.addEventListener('click', () => {
            navigateBackToOrigin();
        });
    }

    if (dom.inputEl) {
        dom.inputEl.addEventListener('input', () => {
            state.historySearchQuery = dom.inputEl.value;
            syncClearButtonVisibility();
            scheduleDebouncedSearch();
        });

        dom.inputEl.addEventListener('keydown', (e) => {
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter') {
                e.preventDefault();
                if (searchDebounceTimer) {
                    clearTimeout(searchDebounceTimer);
                    searchDebounceTimer = null;
                }
                executeHistorySearch();
                return;
            }
            if (e.key === 'ArrowDown' && dom.resultsEl) {
                const firstItem = dom.resultsEl.querySelector('button:not([disabled]), a[href], [tabindex="0"]');
                if (firstItem instanceof HTMLElement) {
                    e.preventDefault();
                    firstItem.focus({ preventScroll: false });
                }
            }
        });
    }

    if (dom.clearBtn) {
        dom.clearBtn.addEventListener('click', () => {
            if (searchDebounceTimer) {
                clearTimeout(searchDebounceTimer);
                searchDebounceTimer = null;
            }
            state.historySearchQuery = '';
            if (dom.inputEl) {
                dom.inputEl.value = '';
                dom.inputEl.focus({ preventScroll: true });
            }
            syncClearButtonVisibility();
            executeHistorySearch();
        });
    }

    if (dom.emptyClearBtn) {
        dom.emptyClearBtn.addEventListener('click', () => {
            clearSearchAndFilter({ focusInput: true });
        });
    }

    if (dom.filterBtn) {
        dom.filterBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            setFilterMenuOpen(!isFilterMenuOpen);
        });
    }

    const filterControls = [
        dom.filterDifficulty,
        dom.filterType,
        dom.filterAvailability,
        dom.filterDate,
        dom.filterLastPlayed,
        dom.liveTakenFilterDate,
        dom.liveTakenFilterAccuracy,
        dom.liveHostedFilterDate,
        dom.liveHostedFilterParticipants,
        dom.filterSort
    ].filter(Boolean);

    filterControls.forEach((ctrl) => {
        ctrl.addEventListener('change', () => {
            setSearchFilters(readFiltersFromControls());
            syncFilterBadge();
            executeHistorySearch();
        });
    });

    [dom.filterQMin, dom.filterQMax].filter(Boolean).forEach((numInput) => {
        numInput.addEventListener('change', () => {
            setSearchFilters(readFiltersFromControls());
            syncFilterBadge();
            executeHistorySearch();
        });
        numInput.addEventListener('keydown', (e) => {
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter') {
                e.preventDefault();
                setSearchFilters(readFiltersFromControls());
                syncFilterBadge();
                setFilterMenuOpen(false);
                executeHistorySearch();
            }
        });
    });

    if (dom.filterResetBtn) {
        dom.filterResetBtn.addEventListener('click', () => {
            const mode = getActiveSearchMode();
            setSearchFilters(getSearchAdapter(mode).defaultFilters, mode);
            syncFilterControlsFromState();
            executeHistorySearch();
        });
    }

    if (dom.filterApplyBtn) {
        dom.filterApplyBtn.addEventListener('click', () => {
            if (searchDebounceTimer) {
                clearTimeout(searchDebounceTimer);
                searchDebounceTimer = null;
            }
            setSearchFilters(readFiltersFromControls());
            syncFilterBadge();
            setFilterMenuOpen(false);
            executeHistorySearch();
        });
    }

    document.addEventListener('click', (e) => {
        if (!isFilterMenuOpen) return;
        const target = e.target;
        if (target instanceof Element) {
            if (target.closest('#history-search-filter-menu') || target.closest('#history-search-filter-btn')) {
                return;
            }
        }
        setFilterMenuOpen(false);
    });

    document.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key !== 'Escape') return;
        if (getActiveViewId() !== 'history-search') return;
        if (hasOpenModalOverlay()) return;

        if (isFilterMenuOpen) {
            e.preventDefault();
            e.stopPropagation();
            setFilterMenuOpen(false, { returnFocus: true });
            return;
        }

        e.preventDefault();
        e.stopPropagation();
        navigateBackToOrigin();
    });

    if (dom.resultsEl) {
        dom.resultsEl.addEventListener('click', handleSearchResultsClick);
        dom.resultsEl.addEventListener('keydown', (e) => {
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
            const focusables = Array.from(
                dom.resultsEl.querySelectorAll('button:not([disabled]), a[href], [tabindex="0"]')
            ).filter((el) => el instanceof HTMLElement && el.offsetParent !== null);
            if (!focusables.length) return;
            const idx = focusables.indexOf(document.activeElement);
            if (idx === -1) return;
            e.preventDefault();
            if (e.key === 'ArrowDown') {
                focusables[Math.min(idx + 1, focusables.length - 1)].focus({ preventScroll: false });
            } else if (idx === 0) {
                dom.inputEl?.focus({ preventScroll: true });
            } else {
                focusables[idx - 1].focus({ preventScroll: false });
            }
        });
    }

    if (dom.recentList) {
        dom.recentList.addEventListener('click', (e) => {
            const target = e.target;
            if (!(target instanceof Element)) return;
            const actionBtn = target.closest('button[data-recent-action]');
            if (!actionBtn) return;

            const idx = Number.parseInt(actionBtn.dataset.recentIndex || '', 10);
            const recentItems = readLocalRecentSearches();
            if (!Number.isInteger(idx) || idx < 0 || idx >= recentItems.length) return;

            const action = actionBtn.dataset.recentAction;
            if (action === 'remove') {
                e.preventDefault();
                e.stopPropagation();
                removeRecentSearchAt(idx);
                return;
            }

            if (action === 'select') {
                e.preventDefault();
                if (searchDebounceTimer) {
                    clearTimeout(searchDebounceTimer);
                    searchDebounceTimer = null;
                }
                const selectedQuery = recentItems[idx];
                state.historySearchQuery = selectedQuery;
                if (dom.inputEl) {
                    dom.inputEl.value = selectedQuery;
                }
                syncClearButtonVisibility();
                executeHistorySearch();
            }
        });
    }

    if (dom.clearAllRecentBtn) {
        dom.clearAllRecentBtn.addEventListener('click', () => {
            clearLocalSearchHistory();
        });
    }

    applySearchModeUi(getActiveSearchMode());
    syncFilterControlsFromState();
    syncFloatingHistorySearchVisibility(getActiveViewId());
}
