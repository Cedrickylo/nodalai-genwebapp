import { elements, state } from '../state.js';
import {
    showView,
    escapeHtml,
    getActiveViewId,
    getQuizTypeLabel,
    initMetadataAutoScroll,
    loadMoreCloudQuizHistory
} from '../helpers.js';
import { isAnyCloudAccountSignedIn } from '../authProvider.js';
import { isAppOnline } from '../networkStatus.js';
import { getOfflineDownloads, isQuizAvailableOffline } from './quizOffline.js';
import { buildHistoryQuizRow, handleHistoryClick, showAllHistoryFullScreen } from './quizHistory.js';
import { hashToView } from '../helpers/router.js';
import { getAllQuizTakesDb, getQuizTakes, isQuizSyncedToCloud } from '../helpers/cloudSync.js';
import { initMobileKeyboardViewportTracker, syncMobileKeyboardViewport } from '../bottomSheet.js';

const SEARCH_DEBOUNCE_MS = 450;
const HYDRATION_PAGE_SIZE = 25;
const MAX_ON_DEMAND_PAGES = 40;
const DAY_MS = 24 * 60 * 60 * 1000;
const LOCAL_RECENT_SEARCHES_KEY = 'nodal_local_recent_searches_v1';
const MAX_RECENT_SEARCHES = 30;
const MAX_RECENT_QUERY_LENGTH = 250;

const DEFAULT_FILTERS = Object.freeze({
    difficulty: 'any',
    quizType: 'any',
    availability: 'any',
    dateCreated: 'any',
    lastPlayed: 'any',
    minQuestions: null,
    maxQuestions: null,
    sort: 'best'
});

let isSearchInitialized = false;
let searchDebounceTimer = null;
let inFlightHydrationPromise = null;
let searchRequestSeq = 0;
let isFilterMenuOpen = false;
let isSearchingCloud = false;
let inMemoryRecentSearches = [];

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
        floatingBtn: elements.historyFloatingSearchBtn || document.getElementById('history-floating-search-btn'),
        backBtn: elements.historySearchBackBtn || document.getElementById('history-search-back-btn'),
        crumbHome: elements.historySearchCrumbHome || document.getElementById('history-search-crumb-home'),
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
        filterSort: document.getElementById('history-filter-sort'),
        filterQMin: document.getElementById('history-filter-q-min'),
        filterQMax: document.getElementById('history-filter-q-max'),
        filterResetBtn: document.getElementById('history-search-filter-reset-btn'),
        filterApplyBtn: document.getElementById('history-search-filter-apply-btn'),
        metaBar: document.getElementById('history-search-meta-bar'),
        summaryEl: document.getElementById('history-search-summary'),
        loadingEl: document.getElementById('history-search-loading'),
        idleEl: document.getElementById('history-search-idle-state'),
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

function parseQuestionBound(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 1) return null;
    return Math.min(500, Math.floor(n));
}

function normalizeFilters(raw = {}) {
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
}

function getSearchFilters() {
    if (!state.historySearchFilters || typeof state.historySearchFilters !== 'object') {
        state.historySearchFilters = { ...DEFAULT_FILTERS };
    } else {
        state.historySearchFilters = normalizeFilters(state.historySearchFilters);
    }
    return state.historySearchFilters;
}

function setSearchFilters(nextFilters) {
    state.historySearchFilters = normalizeFilters(nextFilters);
    return state.historySearchFilters;
}

function countActiveFilters(filters = getSearchFilters()) {
    let count = 0;
    if (filters.difficulty !== 'any') count++;
    if (filters.quizType !== 'any') count++;
    if (filters.availability !== 'any') count++;
    if (filters.dateCreated !== 'any') count++;
    if (filters.lastPlayed !== 'any') count++;
    if (filters.minQuestions !== null || filters.maxQuestions !== null) count++;
    if (filters.sort !== 'best') count++;
    return count;
}

function hasActiveCriteria(trimmedQuery, filters) {
    return Boolean(trimmedQuery.length > 0 || countActiveFilters(filters) > 0);
}

function buildFilterSummaryParts(filters) {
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
        const map = {
            today: 'Created Today',
            '7d': 'Created Last 7 Days',
            '30d': 'Created Last 30 Days',
            older30d: 'Created >30 Days Ago'
        };
        parts.push(map[filters.dateCreated] || filters.dateCreated);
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
    if (filters.minQuestions !== null || filters.maxQuestions !== null) {
        if (filters.minQuestions !== null && filters.maxQuestions !== null) {
            parts.push(`${filters.minQuestions}–${filters.maxQuestions} Questions`);
        } else if (filters.minQuestions !== null) {
            parts.push(`${filters.minQuestions}+ Questions`);
        } else {
            parts.push(`Up to ${filters.maxQuestions} Questions`);
        }
    }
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

function matchesDateCreatedFilter(createdMs, filterDate, nowMs, startOfTodayMs) {
    if (filterDate === 'any') return true;
    if (!createdMs || createdMs <= 0) return false;
    switch (filterDate) {
        case 'today': return createdMs >= startOfTodayMs;
        case '7d': return createdMs >= nowMs - 7 * DAY_MS;
        case '30d': return createdMs >= nowMs - 30 * DAY_MS;
        case 'older30d': return createdMs < nowMs - 30 * DAY_MS;
        default: return true;
    }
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
    const filters = getSearchFilters();
    if (dom.filterDifficulty) dom.filterDifficulty.value = filters.difficulty;
    if (dom.filterType) dom.filterType.value = filters.quizType;
    if (dom.filterAvailability) dom.filterAvailability.value = filters.availability;
    if (dom.filterDate) dom.filterDate.value = filters.dateCreated;
    if (dom.filterLastPlayed) dom.filterLastPlayed.value = filters.lastPlayed;
    if (dom.filterSort) dom.filterSort.value = filters.sort;
    if (dom.filterQMin) dom.filterQMin.value = filters.minQuestions !== null ? String(filters.minQuestions) : '';
    if (dom.filterQMax) dom.filterQMax.value = filters.maxQuestions !== null ? String(filters.maxQuestions) : '';
    syncFilterBadge();
}

function readFiltersFromControls() {
    const dom = getSearchDom();
    return normalizeFilters({
        difficulty: dom.filterDifficulty?.value,
        quizType: dom.filterType?.value,
        availability: dom.filterAvailability?.value,
        dateCreated: dom.filterDate?.value,
        lastPlayed: dom.filterLastPlayed?.value,
        minQuestions: dom.filterQMin?.value,
        maxQuestions: dom.filterQMax?.value,
        sort: dom.filterSort?.value
    });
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
    if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
    }
    searchRequestSeq++;
    isSearchingCloud = false;
    state.historySearchQuery = '';
    setSearchFilters(DEFAULT_FILTERS);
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
    if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
    }
    searchRequestSeq++;
    isSearchingCloud = false;
    state.historySearchQuery = '';
    setSearchFilters(DEFAULT_FILTERS);
    if (inputEl) {
        inputEl.value = '';
        if (focusInput) inputEl.focus({ preventScroll: true });
    }
    syncClearButtonVisibility();
    syncFilterControlsFromState();
    renderHistorySearchResults();
}

function navigateBackToHistory() {
    resetHistorySearchState();

    const restoreScrollY = typeof state.historySearchOriginScrollY === 'number'
        ? state.historySearchOriginScrollY
        : null;
    state.historyOrigin = 'nav';
    showAllHistoryFullScreen(true, { resetPagination: false, restoreScrollY });
}

function shouldFetchCloudForSearch() {
    return Boolean(
        isAnyCloudAccountSignedIn() &&
        isAppOnline() &&
        state.cloudHistoryPaging?.hasMore &&
        !state.cloudHistoryPaging?.fullLoaded
    );
}

async function hydrateCloudHistoryOnDemand() {
    if (inFlightHydrationPromise) return inFlightHydrationPromise;
    if (!shouldFetchCloudForSearch()) return;

    inFlightHydrationPromise = (async () => {
        try {
            let safetyCounter = 0;
            while (shouldFetchCloudForSearch() && safetyCounter < MAX_ON_DEMAND_PAGES) {
                safetyCounter++;
                const res = await loadMoreCloudQuizHistory(HYDRATION_PAGE_SIZE);
                if (!res?.hasMore || res.addedCount === 0) {
                    if (!res?.hasMore) break;
                }
            }
        } catch (err) {
            console.warn('[HistorySearch] On-demand cloud fetch warning:', err);
        } finally {
            inFlightHydrationPromise = null;
        }
    })();

    return inFlightHydrationPromise;
}

export function syncFloatingHistorySearchVisibility(activeViewId = null) {
    const { floatingBtn } = getSearchDom();
    if (!floatingBtn) return;
    const currentView = activeViewId || getActiveViewId();
    const historyViewId = hashToView('#history');
    const shouldShow = currentView === historyViewId || currentView === 'history-fullscreen' || currentView === 'history';
    floatingBtn.classList.toggle('hidden', !shouldShow);
}

function renderRecentSearchesSection() {
    const { idleEl, recentSection, recentList, inputEl } = getSearchDom();
    if (!recentSection || !recentList) return;

    const query = (inputEl ? inputEl.value : state.historySearchQuery) || '';
    const isActiveSearch = hasActiveCriteria(query.trim(), getSearchFilters());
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

    const query = (inputEl ? inputEl.value : state.historySearchQuery) || '';
    state.historySearchQuery = query;
    const trimmed = query.trim();
    const fullQueryLower = trimmed.toLowerCase();
    const tokens = fullQueryLower ? fullQueryLower.split(/\s+/).filter(Boolean) : [];
    const filters = getSearchFilters();

    syncClearButtonVisibility();
    syncFilterBadge();
    syncSearchLoadingUi();

    const isActiveSearch = hasActiveCriteria(trimmed, filters);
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

    const signedIn = isAnyCloudAccountSignedIn();
    const online = isAppOnline();
    const cachedDownloads = getOfflineDownloads();
    const takesDb = getAllQuizTakesDb() || {};
    const now = new Date();
    const nowMs = now.getTime();
    const startOfTodayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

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
        if (!matchesDateCreatedFilter(createdAt, filters.dateCreated, nowMs, startOfTodayMs)) continue;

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

    const filterParts = buildFilterSummaryParts(filters);
    const filterSummaryText = filterParts.join(' · ');

    if (summaryEl) {
        if (isSearchingCloud && matched.length === 0) {
            summaryEl.innerHTML = '<span class="text-gray-400">Checking your synced quiz library...</span>';
        } else {
            const countLabel = `${matched.length} ${matched.length === 1 ? 'quiz' : 'quizzes'} found`;
            const queryBadge = trimmed
                ? ` for &ldquo;<span class="font-semibold text-gray-200">${escapeHtml(trimmed)}</span>&rdquo;`
                : '';
            const filterSuffix = filterSummaryText
                ? ` <span class="text-gray-500">&bull;</span> <span class="text-blue-300">${escapeHtml(filterSummaryText)}</span>`
                : '';
            summaryEl.innerHTML = `<span>${escapeHtml(countLabel)}</span>${queryBadge}${filterSuffix}`;
        }
    }

    resultsEl.innerHTML = '';

    if (matched.length === 0) {
        resultsEl.classList.add('hidden');
        if (emptyEl) {
            emptyEl.classList.toggle('hidden', isSearchingCloud);
        }
        if (!isSearchingCloud) {
            if (emptyTitleEl) {
                if (trimmed) {
                    emptyTitleEl.innerHTML = `No quizzes found for &ldquo;${escapeHtml(trimmed)}&rdquo;`;
                } else {
                    emptyTitleEl.textContent = 'No matching quizzes found';
                }
            }
            if (emptySubtitleEl) {
                if (filterSummaryText) {
                    emptySubtitleEl.innerHTML = `Active filters: <span class="font-medium text-gray-300">${escapeHtml(filterSummaryText)}</span>. Try adjusting or clearing your search and filters.`;
                } else {
                    emptySubtitleEl.textContent = 'Try a different quiz title or open Filters to broaden your search.';
                }
            }
        }
        return;
    }

    resultsEl.classList.remove('hidden');
    if (emptyEl) emptyEl.classList.add('hidden');

    const fragment = document.createDocumentFragment();
    for (const entry of matched) {
        const row = buildHistoryQuizRow(entry.key, entry.data, {
            signedIn,
            online,
            cachedDownloads
        });
        fragment.appendChild(row);
    }
    resultsEl.appendChild(fragment);
    initMetadataAutoScroll(resultsEl);
}

async function executeHistorySearch() {
    const { inputEl } = getSearchDom();
    const query = (inputEl ? inputEl.value : state.historySearchQuery) || '';
    state.historySearchQuery = query;
    const trimmed = query.trim();
    const filters = getSearchFilters();

    const reqSeq = ++searchRequestSeq;

    if (!hasActiveCriteria(trimmed, filters)) {
        isSearchingCloud = false;
        renderHistorySearchResults();
        return;
    }

    if (trimmed.length > 0) {
        recordRecentSearch(trimmed);
    }

    const needsCloudFetch = shouldFetchCloudForSearch();
    isSearchingCloud = needsCloudFetch;
    renderHistorySearchResults();

    if (!needsCloudFetch) return;

    await hydrateCloudHistoryOnDemand();
    if (reqSeq !== searchRequestSeq || getActiveViewId() !== 'history-search') {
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
    return Boolean(document.querySelector(
        '[role="dialog"]:not(.hidden), #history-actions-modal:not(.hidden), #share-modal:not(.hidden), #offline-modal:not(.hidden), #custom-confirm-modal:not(.hidden), #mobile-menu-modal:not(.hidden), #account-modal-overlay:not(.hidden)'
    ));
}

export function openHistorySearchView({ pushHash = true, focusInput = true, originScrollY = null } = {}) {
    initHistorySearch();

    if (typeof originScrollY === 'number' && Number.isFinite(originScrollY)) {
        state.historySearchOriginScrollY = originScrollY;
    } else if (getActiveViewId() === 'history-fullscreen') {
        state.historySearchOriginScrollY = window.scrollY || document.documentElement.scrollTop || 0;
    }

    const { inputEl } = getSearchDom();
    if (inputEl) {
        inputEl.value = typeof state.historySearchQuery === 'string' ? state.historySearchQuery : '';
    }
    setFilterMenuOpen(false);
    syncFilterControlsFromState();

    showView('history-search', pushHash);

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
            const originY = window.scrollY || document.documentElement.scrollTop || 0;
            openHistorySearchView({ pushHash: true, focusInput: true, originScrollY: originY });
        });
    }

    if (dom.backBtn) {
        dom.backBtn.addEventListener('click', () => {
            navigateBackToHistory();
        });
    }

    if (dom.crumbHome) {
        dom.crumbHome.addEventListener('click', () => {
            resetHistorySearchState();
            showView('start', true);
        });
    }

    if (dom.crumbHistory) {
        dom.crumbHistory.addEventListener('click', () => {
            navigateBackToHistory();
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
            setSearchFilters(DEFAULT_FILTERS);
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
            setFilterMenuOpen(false, { returnFocus: true });
            return;
        }

        e.preventDefault();
        navigateBackToHistory();
    });

    if (dom.resultsEl) {
        dom.resultsEl.addEventListener('click', handleHistoryClick);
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

    syncFilterControlsFromState();
    syncFloatingHistorySearchVisibility(getActiveViewId());
}
