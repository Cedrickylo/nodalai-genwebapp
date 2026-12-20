// scripts/storageBreakdown.js
// Dedicated Account Storage Breakdown view listing cloud files sorted largest-to-smallest
// and guaranteed to total identically to the account's displayed cloud storage usage.

import { elements, state, constants } from './state.js';
import { getActiveAuthProvider, isAnyCloudAccountSignedIn } from './authProvider.js';
import { firebaseAdapter } from './adapters/firebaseAdapter.js';
import {
    isAppOnline,
    withTimeout,
    checkServerReachability,
    reportNetworkFailure,
    isLikelyNetworkError,
    LAZY_LOAD_TIMEOUT_MS
} from './networkStatus.js';
import { logAuditEvent } from './auditLogger.js';
import { scheduleOptimisticDelete } from './deleteNotification.js';
import { captureFlipPositions, playFlipAnimations, animateCardExit, animateCardEnter, pulseRestoredItem } from './helpers/uiMotion.js';
import {
    showView,
    getActiveViewId,
    openAccountAsView,
    clearSubState,
    closeModalWithAnimation,
    showToast,
    customConfirm,
    escapeHtml,
    formatBytes,
    getAllQuizTakesDb,
    persistQuizTakesDb,
    deleteQuizTakes,
    getQuizTakes,
    persistQuizHistoryState,
    saveCloudHistoryTotalCount,
    refreshHistory,
    getActiveUserQuotaTier,
    refreshCloudStorageQuotaUI,
    adjustOptimisticServerQuotaStorage,
    calculateCloudStorageUsageBytes,
    setSkeletonGroupLoading,
    initMetadataAutoScroll
} from './helpers.js';
import {
    getOfflineDownloads,
    saveOfflineDownloads,
    getOfflineDownloadedQuizzes,
    saveOfflineDownloadedQuizzes,
    getOfflineDownloadedTakes,
    saveOfflineDownloadedTakes,
    removeQuizFromOffline,
    syncOfflineDownloadSnapshot
} from './quiz/quizOffline.js';

let breakdownRequestSeq = 0;
let handlersAttached = false;
let activeStorageCategoryFilter = 'all';
let activeStorageSortOrder = 'desc';

function updateSortToggleUI() {
    const sortBtn = document.getElementById('storage-breakdown-sort-btn');
    const sortLabel = document.getElementById('storage-breakdown-sort-label');
    const sortIcon = document.getElementById('storage-breakdown-sort-icon');
    const isAsc = activeStorageSortOrder === 'asc';
    if (sortLabel) {
        sortLabel.textContent = isAsc ? 'Smallest to largest' : 'Largest to smallest';
    }
    if (sortIcon) {
        sortIcon.classList.toggle('rotate-180', isAsc);
    }
    if (sortBtn) {
        sortBtn.setAttribute(
            'aria-label',
            isAsc
                ? 'Sort by size: Smallest to largest. Click to switch to Largest to smallest.'
                : 'Sort by size: Largest to smallest. Click to switch to Smallest to largest.'
        );
        sortBtn.setAttribute(
            'title',
            isAsc
                ? 'Sorted smallest to largest (click to sort largest to smallest)'
                : 'Sorted largest to smallest (click to sort smallest to largest)'
        );
    }
}
const mobileByteExpandedIds = new Set();

const CATEGORY_STYLE_MAP = {
    quiz: {
        badgeClass: 'bg-white/[0.05] text-gray-300 border-white/[0.09]',
        barClass: 'bg-blue-500',
        pillClass: 'bg-white/[0.03] text-gray-300 border-white/[0.08]',
        label: 'Quiz'
    },
    takes: {
        badgeClass: 'bg-white/[0.05] text-gray-300 border-white/[0.09]',
        barClass: 'bg-slate-400',
        pillClass: 'bg-white/[0.03] text-gray-300 border-white/[0.08]',
        label: 'Retake History'
    },
    liveReport: {
        badgeClass: 'bg-white/[0.05] text-gray-300 border-white/[0.09]',
        barClass: 'bg-emerald-500',
        pillClass: 'bg-white/[0.03] text-gray-300 border-white/[0.08]',
        label: 'Hosted Live Report'
    },
    liveJoined: {
        badgeClass: 'bg-white/[0.05] text-gray-300 border-white/[0.09]',
        barClass: 'bg-blue-400',
        pillClass: 'bg-white/[0.03] text-gray-300 border-white/[0.08]',
        label: 'Joined Live Quiz'
    },
    other: {
        badgeClass: 'bg-white/[0.05] text-gray-400 border-white/[0.08]',
        barClass: 'bg-gray-500',
        pillClass: 'bg-white/[0.03] text-gray-400 border-white/[0.08]',
        label: 'Other'
    }
};

function measureClientUtf8Bytes(val) {
    if (val === null || val === undefined) return 0;
    try {
        const str = typeof val === 'string' ? val : JSON.stringify(val);
        return new TextEncoder().encode(str).length;
    } catch {
        return 0;
    }
}

function formatBreakdownSize(bytes) {
    const safeBytes = Math.max(0, Number(bytes) || 0);
    if (safeBytes > 0 && safeBytes < 1024) {
        return `${safeBytes} B`;
    }
    return formatBytes(safeBytes);
}

function getCurrentBreakdownUid(provider) {
    return state.currentUser?.uid || state.currentUser?.uuid || provider;
}

function getEl(cached, id) {
    return cached || document.getElementById(id);
}

const FILTER_CATEGORY_LABELS = {
    all: 'All Files',
    quiz: 'Quizzes',
    takes: 'Retakes',
    liveReport: 'Hosted Live Quizzes',
    liveJoined: 'Joined Live Quizzes',
    other: 'Other'
};

function getCategoryFilterLabel(categoryKey) {
    return FILTER_CATEGORY_LABELS[categoryKey] || CATEGORY_STYLE_MAP[categoryKey]?.label || 'Category';
}

function decodeBreakdownDocId(docId) {
    try {
        return decodeURIComponent(String(docId ?? '').replace(/%2E/gi, '.'));
    } catch {
        return String(docId ?? '');
    }
}

export function getBreakdownItemTrackKey(item) {
    if (!item || typeof item !== 'object') return null;
    const cat = String(item.category || '');
    if (cat === 'quiz') {
        const key = item.quizKey || decodeBreakdownDocId(item.docId || String(item.id || '').replace(/^quizzes\//, ''));
        return key ? `quiz:${key}` : `breakdown:${item.id}`;
    }
    if (cat === 'takes') {
        const key = item.quizKey || decodeBreakdownDocId(item.docId || String(item.id || '').replace(/^takes\//, ''));
        return key ? `takes:${key}` : `breakdown:${item.id}`;
    }
    if (cat === 'liveReport') {
        const sid = decodeBreakdownDocId(item.docId || String(item.id || '').replace(/^liveReports\//, ''));
        return sid ? `liveReport:${sid}` : `breakdown:${item.id}`;
    }
    if (cat === 'liveJoined') {
        const sid = decodeBreakdownDocId(item.docId || String(item.id || '').replace(/^liveJoinedHistory\//, ''));
        return sid ? `liveJoined:${sid}` : `breakdown:${item.id}`;
    }
    return null;
}

export function isBreakdownItemDeletable(item) {
    if (!item || typeof item !== 'object') return false;
    const cat = String(item.category || '');
    if (['quiz', 'takes', 'liveReport', 'liveJoined'].includes(cat)) {
        return Boolean((item.collection && item.docId) || item.quizKey);
    }
    return false;
}

function isBreakdownItemPendingDelete(item) {
    if (!(state.pendingOptimisticDeletes instanceof Set) || state.pendingOptimisticDeletes.size === 0) {
        return false;
    }
    const trackKey = getBreakdownItemTrackKey(item);
    return Boolean(
        (trackKey && state.pendingOptimisticDeletes.has(trackKey)) ||
        (item?.id && state.pendingOptimisticDeletes.has(`breakdown:${item.id}`))
    );
}

function filterPendingDeletesFromBreakdownPayload(payload) {
    if (!payload || !Array.isArray(payload.items)) return payload;
    let removedBytes = 0;
    const kept = [];
    for (const item of payload.items) {
        if (isBreakdownItemPendingDelete(item)) {
            removedBytes += Math.max(0, Number(item?.bytes) || 0);
        } else {
            kept.push(item);
        }
    }
    if (removedBytes === 0 && kept.length === payload.items.length) return payload;
    return {
        ...payload,
        items: kept,
        totalBytes: Math.max(0, (Number(payload.totalBytes) || 0) - removedBytes)
    };
}

export function removeStorageBreakdownItemsLocally(predicate) {
    const cached = state.lastStorageBreakdown;
    if (!cached || !Array.isArray(cached.items) || typeof predicate !== 'function') {
        return { removedItems: [], removedBytes: 0 };
    }
    const removedItems = [];
    const remainingItems = [];
    let removedBytes = 0;

    for (const item of cached.items) {
        if (predicate(item)) {
            removedItems.push(item);
            removedBytes += Math.max(0, Number(item?.bytes) || 0);
        } else {
            remainingItems.push(item);
        }
    }

    if (removedItems.length === 0) {
        return { removedItems: [], removedBytes: 0 };
    }

    cached.items = remainingItems;
    cached.totalBytes = Math.max(0, (Number(cached.totalBytes) || 0) - removedBytes);
    cached.reconciledAt = Date.now();

    if (getActiveViewId() === 'storage-breakdown') {
        renderBreakdownData(cached);
    }

    return { removedItems, removedBytes };
}

export function restoreStorageBreakdownItemsLocally(itemsToRestore = [], { animateRestore = false } = {}) {
    const cached = state.lastStorageBreakdown;
    if (!cached || !Array.isArray(cached.items) || !Array.isArray(itemsToRestore) || itemsToRestore.length === 0) {
        return 0;
    }
    const existingIds = new Set(cached.items.map((it) => it?.id).filter(Boolean));
    let restoredBytes = 0;
    let restoredCount = 0;
    const restoredIds = [];

    for (const item of itemsToRestore) {
        if (!item || !item.id) continue;
        if (existingIds.has(item.id) || isBreakdownItemPendingDelete(item)) continue;
        cached.items.push(item);
        existingIds.add(item.id);
        restoredIds.push(item.id);
        restoredBytes += Math.max(0, Number(item.bytes) || 0);
        restoredCount++;
    }

    if (restoredCount > 0) {
        cached.totalBytes = Math.max(0, (Number(cached.totalBytes) || 0) + restoredBytes);
        cached.items.sort((a, b) => (Number(b?.bytes) || 0) - (Number(a?.bytes) || 0));
        cached.reconciledAt = Date.now();
        if (getActiveViewId() === 'storage-breakdown') {
            renderBreakdownData(cached, { restoredIds: animateRestore ? restoredIds : null });
        }
    }

    return restoredBytes;
}

function setBreakdownLoadingState(isLoading) {
    const skeletonEl = getEl(elements.storageBreakdownSkeleton, 'storage-breakdown-skeleton');
    const summaryEl = getEl(elements.storageBreakdownSummary, 'storage-breakdown-summary');
    const quotaCardEl = getEl(elements.storageBreakdownQuotaCard, 'storage-breakdown-quota-card');
    const listSectionEl = getEl(elements.storageBreakdownListSection, 'storage-breakdown-list-section');
    const refreshBtn = getEl(elements.storageBreakdownRefreshBtn, 'storage-breakdown-refresh-btn');

    if (skeletonEl) {
        skeletonEl.classList.toggle('hidden', !isLoading);
        setSkeletonGroupLoading(skeletonEl, Boolean(isLoading));
    }
    if (isLoading) {
        if (summaryEl) summaryEl.classList.add('hidden');
        if (quotaCardEl) quotaCardEl.classList.add('hidden');
        if (listSectionEl) listSectionEl.classList.add('hidden');
    }
    if (refreshBtn) {
        refreshBtn.disabled = isLoading;
        refreshBtn.classList.toggle('opacity-60', isLoading);
        const svg = refreshBtn.querySelector('svg');
        if (svg) svg.classList.toggle('animate-spin', isLoading);
    }
}

function setBreakdownNotice(type, messageHtml, { showAccountBtn = false, title = '' } = {}) {
    const noticeEl = getEl(elements.storageBreakdownNotice, 'storage-breakdown-notice');
    if (!noticeEl) return;
    if (!messageHtml) {
        noticeEl.classList.add('hidden');
        noticeEl.innerHTML = '';
        return;
    }

    const palette = type === 'error'
        ? 'bg-rose-500/[0.06] border-rose-500/25 text-rose-200'
        : 'bg-white/[0.02] border-white/[0.08] text-gray-300';

    const iconHtml = type === 'warning'
        ? '<svg class="w-4 h-4 text-gray-400 shrink-0 mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="2" y1="2" x2="22" y2="22"></line><path d="M8.5 16.5a5 5 0 0 1 7 0"></path><path d="M2 8.82a15 15 0 0 1 4.17-2.65"></path><path d="M10.66 5c4.01-.36 8.14.9 11.34 3.76"></path><path d="M16.85 11.25a10 10 0 0 1 2.22 1.68"></path><path d="M5 13a10 10 0 0 1 5.24-2.76"></path><line x1="12" y1="20" x2="12.01" y2="20"></line></svg>'
        : (type === 'error'
            ? '<svg class="w-4 h-4 text-rose-400 shrink-0 mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>'
            : '<svg class="w-4 h-4 text-gray-400 shrink-0 mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>');

    noticeEl.className = `mb-5 rounded-xl border p-4 text-xs sm:text-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${palette}`;
    noticeEl.innerHTML = `
        <div class="flex items-start gap-2.5 min-w-0">
            ${iconHtml}
            <div class="min-w-0 space-y-0.5">
                ${title ? `<p class="font-medium text-white">${escapeHtml(title)}</p>` : ''}
                <p class="leading-relaxed text-gray-300">${messageHtml}</p>
            </div>
        </div>
        ${showAccountBtn ? '<button type="button" id="storage-breakdown-notice-account-btn" class="shrink-0 bg-blue-600 hover:bg-blue-500 text-white font-medium px-3.5 py-2 rounded-lg text-xs transition-colors cursor-pointer">Go to Account</button>' : ''}
    `;
    noticeEl.classList.remove('hidden');

    if (showAccountBtn) {
        const btn = document.getElementById('storage-breakdown-notice-account-btn');
        if (btn) {
            btn.addEventListener('click', () => {
                openAccountAsView(true);
            });
        }
    }
}

function hideBreakdownContentSections() {
    const summaryEl = getEl(elements.storageBreakdownSummary, 'storage-breakdown-summary');
    const quotaCardEl = getEl(elements.storageBreakdownQuotaCard, 'storage-breakdown-quota-card');
    const listSectionEl = getEl(elements.storageBreakdownListSection, 'storage-breakdown-list-section');
    if (summaryEl) summaryEl.classList.add('hidden');
    if (quotaCardEl) quotaCardEl.classList.add('hidden');
    if (listSectionEl) listSectionEl.classList.add('hidden');
}

function normalizeAndReconcileItems(rawItems, targetTotalBytes) {
    const safeTotal = Math.max(0, Number(targetTotalBytes) || 0);
    const normalized = (Array.isArray(rawItems) ? rawItems : [])
        .map((item, idx) => {
            const bytes = Math.max(0, Math.round(Number(item?.bytes) || 0));
            const category = String(item?.category || 'other');
            const style = CATEGORY_STYLE_MAP[category] || CATEGORY_STYLE_MAP.other;
            return {
                id: String(item?.id || `item_${idx}`),
                collection: item?.collection ? String(item.collection) : null,
                docId: item?.docId ? String(item.docId) : null,
                category,
                categoryLabel: String(item?.categoryLabel || style.label),
                quizKey: item?.quizKey ? String(item.quizKey) : null,
                name: String(item?.name || 'Untitled File'),
                subtitle: String(item?.subtitle || ''),
                updatedAt: item?.updatedAt || null,
                bytes
            };
        })
        .filter((it) => it.bytes > 0);

    const measuredSum = normalized.reduce((sum, it) => sum + it.bytes, 0);
    if (safeTotal > measuredSum) {
        normalized.push({
            id: 'other/account-overhead',
            collection: null,
            docId: null,
            category: 'other',
            categoryLabel: 'Account Overhead',
            quizKey: null,
            name: 'Other Cloud Account Data',
            subtitle: 'Metadata or unindexed cloud storage',
            updatedAt: null,
            bytes: safeTotal - measuredSum
        });
    }

    normalized.sort((a, b) => (b.bytes - a.bytes) || a.name.localeCompare(b.name));
    const reconciledTotal = normalized.reduce((sum, it) => sum + it.bytes, 0);
    return { items: normalized, totalBytes: reconciledTotal };
}

function buildClientFallbackBreakdown(tierInfo) {
    const historyObj = state.quizHistory || {};
    const takesMap = getAllQuizTakesDb() || {};
    const rawItems = [];

    for (const [key, quiz] of Object.entries(historyObj)) {
        if (!quiz || typeof quiz !== 'object') continue;
        const bytes = measureClientUtf8Bytes(quiz);
        if (bytes <= 0) continue;
        const qCount = Array.isArray(quiz.questions) ? quiz.questions.length : null;
        rawItems.push({
            id: `quizzes/${key}`,
            category: 'quiz',
            categoryLabel: 'Quiz',
            quizKey: key,
            name: String(quiz.fileName || quiz.title || key),
            subtitle: qCount !== null ? `${qCount} question${qCount === 1 ? '' : 's'}` : 'Saved quiz',
            updatedAt: quiz.updatedAt || quiz.timestamp || null,
            bytes
        });
    }

    for (const [key, takesArr] of Object.entries(takesMap)) {
        if (!Array.isArray(takesArr) || takesArr.length === 0) continue;
        const bytes = measureClientUtf8Bytes(takesArr);
        if (bytes <= 0) continue;
        const baseTitle = historyObj[key]?.fileName || historyObj[key]?.title || key;
        rawItems.push({
            id: `takes/${key}`,
            category: 'takes',
            categoryLabel: 'Retake History',
            quizKey: key,
            name: `${baseTitle} — Retake History`,
            subtitle: `${takesArr.length} recorded take${takesArr.length === 1 ? '' : 's'}`,
            updatedAt: null,
            bytes
        });
    }

    const totalBytes = calculateCloudStorageUsageBytes(null, null);
    const rawSum = rawItems.reduce((sum, it) => sum + it.bytes, 0);
    if (totalBytes > rawSum) {
        rawItems.push({
            id: 'other/sync-overhead',
            category: 'other',
            categoryLabel: 'Sync Overhead',
            name: 'Sync Index & Formatting Overhead',
            subtitle: 'Key indexing and JSON serialization framing',
            bytes: totalBytes - rawSum
        });
    }

    return {
        uid: getCurrentBreakdownUid('firebase'),
        provider: 'firebase',
        providerLabel: 'Nodal Cloud (Local Estimate)',
        tierLabel: tierInfo.label,
        totalBytes,
        maxBytes: tierInfo.maxStorageBytes,
        maxStorageLabel: tierInfo.maxStorageLabel,
        items: rawItems,
        reconciledAt: Date.now()
    };
}

export function renderBreakdownData(payload, { restoredIds = null } = {}) {
    const summaryEl = getEl(elements.storageBreakdownSummary, 'storage-breakdown-summary');
    const quotaCardEl = getEl(elements.storageBreakdownQuotaCard, 'storage-breakdown-quota-card');
    const providerBadgeEl = getEl(elements.storageBreakdownProviderBadge, 'storage-breakdown-provider-badge');
    const quotaTextEl = getEl(elements.storageBreakdownQuotaText, 'storage-breakdown-quota-text');
    const progressFillEl = getEl(elements.storageBreakdownProgressFill, 'storage-breakdown-progress-fill');
    const categoriesEl = getEl(elements.storageBreakdownCategories, 'storage-breakdown-categories');
    const listSectionEl = getEl(elements.storageBreakdownListSection, 'storage-breakdown-list-section');
    const categoryFilterEl = getEl(elements.storageBreakdownCategoryFilter, 'storage-breakdown-category-filter');
    const countBadgeEl = getEl(elements.storageBreakdownCountBadge, 'storage-breakdown-count-badge');
    const listEl = getEl(elements.storageBreakdownList, 'storage-breakdown-list');
    const totalRowEl = getEl(elements.storageBreakdownTotalRow, 'storage-breakdown-total-row');

    if (categoryFilterEl) {
        const hasMatchingOption = Array.from(categoryFilterEl.options || []).some((opt) => opt.value === activeStorageCategoryFilter);
        if (!hasMatchingOption) {
            activeStorageCategoryFilter = 'all';
        }
        categoryFilterEl.value = activeStorageCategoryFilter;
    }

    const { items, totalBytes } = normalizeAndReconcileItems(payload.items, payload.totalBytes);
    const isFiltered = activeStorageCategoryFilter !== 'all';
    const filteredItems = (isFiltered
        ? items.filter((item) => item.category === activeStorageCategoryFilter)
        : items
    ).slice().sort((a, b) => {
        const diff = activeStorageSortOrder === 'asc'
            ? (a.bytes - b.bytes)
            : (b.bytes - a.bytes);
        if (diff !== 0) return diff;
        const titleCmp = String(a.title || '').localeCompare(String(b.title || ''));
        if (titleCmp !== 0) return titleCmp;
        return String(a.id || '').localeCompare(String(b.id || ''));
    });
    const filteredBytes = filteredItems.reduce((sum, item) => sum + item.bytes, 0);
    const maxBytes = Math.max(1, Number(payload.maxBytes) || (50 * 1024 * 1024));
    const maxStorageLabel = payload.maxStorageLabel || formatBytes(maxBytes);
    const tierLabel = payload.tierLabel || 'Free';
    const providerLabel = payload.providerLabel || 'Nodal Cloud';
    const percentUsed = Math.min(100, Math.round((totalBytes / maxBytes) * 100));
    const remainingBytes = Math.max(0, maxBytes - totalBytes);

    const categoryTotals = new Map();
    for (const item of items) {
        const entry = categoryTotals.get(item.category) || {
            category: item.category,
            label: item.categoryLabel,
            count: 0,
            bytes: 0
        };
        entry.count++;
        entry.bytes += item.bytes;
        categoryTotals.set(item.category, entry);
    }

    const catSummaryParts = Array.from(categoryTotals.values())
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 2)
        .map((c) => `${c.count} ${c.label}${c.count === 1 ? '' : (c.label.endsWith('s') ? '' : 's')}`);
    const fileSubtext = items.length === 0
        ? 'No cloud files'
        : (catSummaryParts.join(' • ') || `${items.length} stored`);

    if (summaryEl) {
        summaryEl.className = 'grid grid-cols-2 sm:grid-cols-4 gap-3 sm:gap-4 mb-5';
        summaryEl.innerHTML = `
            <div class="stat-metric-card">
                <p class="text-xs font-medium text-gray-400">Total Usage</p>
                <p class="text-lg sm:text-xl font-semibold text-white mt-1 tabular-nums">${escapeHtml(formatBytes(totalBytes))}</p>
                <p class="text-[11px] text-gray-400 mt-0.5 font-mono tabular-nums">${totalBytes.toLocaleString()} B</p>
            </div>
            <div class="stat-metric-card">
                <p class="text-xs font-medium text-gray-400">Storage Quota</p>
                <p class="text-lg sm:text-xl font-semibold text-white mt-1 tabular-nums">${escapeHtml(maxStorageLabel)}</p>
                <p class="text-[11px] text-gray-400 mt-0.5 tabular-nums">${percentUsed}% used</p>
            </div>
            <div class="stat-metric-card">
                <p class="text-xs font-medium text-gray-400">Available Space</p>
                <p class="text-lg sm:text-xl font-semibold text-white mt-1 tabular-nums">${escapeHtml(formatBytes(remainingBytes))}</p>
                <p class="text-[11px] text-gray-400 mt-0.5">${escapeHtml(tierLabel)} Plan</p>
            </div>
            <div class="stat-metric-card">
                <p class="text-xs font-medium text-gray-400">Total Files</p>
                <p class="text-lg sm:text-xl font-semibold text-white mt-1 tabular-nums">${items.length}</p>
                <p class="text-[11px] text-gray-400 mt-0.5 truncate">${escapeHtml(fileSubtext)}</p>
            </div>
        `;
        summaryEl.classList.remove('hidden');
    }

    if (quotaCardEl) {
        if (providerBadgeEl) {
            providerBadgeEl.textContent = `${providerLabel} (${tierLabel})`;
        }
        if (quotaTextEl) {
            quotaTextEl.textContent = `${formatBytes(totalBytes)} / ${maxStorageLabel} (${percentUsed}%)`;
            quotaTextEl.className = percentUsed >= 95
                ? 'text-xs sm:text-sm font-semibold text-red-400 tabular-nums'
                : (percentUsed >= 80
                    ? 'text-xs sm:text-sm font-semibold text-amber-300 tabular-nums'
                    : 'text-xs sm:text-sm font-semibold text-gray-200 tabular-nums');
        }
        const sortedCats = Array.from(categoryTotals.values()).sort((a, b) => b.bytes - a.bytes);
        if (progressFillEl) {
            const barWidth = totalBytes > 0 ? Math.max(2, percentUsed) : 0;
            progressFillEl.style.width = `${barWidth}%`;
            progressFillEl.className = 'h-full flex items-stretch gap-[2px] transition-[width] duration-300';
            if (totalBytes <= 0 || sortedCats.length === 0) {
                progressFillEl.innerHTML = '';
            } else {
                progressFillEl.innerHTML = sortedCats.map((cat) => {
                    const style = CATEGORY_STYLE_MAP[cat.category] || CATEGORY_STYLE_MAP.other;
                    const sharePct = (cat.bytes / totalBytes) * 100;
                    const labelPct = sharePct > 0 && sharePct < 0.1 ? '<0.1' : sharePct.toFixed(1);
                    return `<div class="${style.barClass} h-full first:rounded-l-full last:rounded-r-full transition-[width] duration-300" style="width: ${sharePct.toFixed(2)}%; min-width: 6px;" title="${escapeHtml(`${cat.label}: ${formatBreakdownSize(cat.bytes)} (${labelPct}%)`)}"></div>`;
                }).join('');
            }
        }
        if (categoriesEl) {
            if (sortedCats.length === 0) {
                categoriesEl.innerHTML = '<span class="text-xs text-gray-400">No category usage recorded yet.</span>';
            } else {
                categoriesEl.innerHTML = sortedCats.map((cat) => {
                    const style = CATEGORY_STYLE_MAP[cat.category] || CATEGORY_STYLE_MAP.other;
                    const pct = totalBytes > 0 ? ((cat.bytes / totalBytes) * 100).toFixed(1) : '0.0';
                    return `<span class="storage-breakdown-category-chip inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-1 rounded-md border ${style.pillClass}"><span class="inline-flex items-center gap-1.5 min-w-0"><span class="w-2 h-2 rounded-full ${style.barClass} shrink-0" aria-hidden="true"></span><span class="truncate">${escapeHtml(cat.label)} (${cat.count})</span></span><span class="tabular-nums text-gray-400 shrink-0">${escapeHtml(formatBreakdownSize(cat.bytes))} (${pct}%)</span></span>`;
                }).join('');
            }
        }
        quotaCardEl.classList.remove('hidden');
    }

    if (countBadgeEl) {
        countBadgeEl.textContent = isFiltered
            ? `${filteredItems.length} of ${items.length} ${items.length === 1 ? 'File' : 'Files'}`
            : `${items.length} ${items.length === 1 ? 'File' : 'Files'}`;
    }

    if (listEl) {
        if (items.length === 0) {
            listEl.innerHTML = `
                <div class="p-8 text-center space-y-3">
                    <p class="text-sm font-medium text-gray-200">No files stored in your cloud account yet.</p>
                    <p class="text-xs text-gray-400">Your account usage is 0 KB. Generate or import a quiz to start syncing to Nodal Cloud.</p>
                    <button type="button" data-breakdown-empty-action="home" class="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold transition cursor-pointer">Create a Quiz</button>
                </div>
            `;
            listEl.querySelector('[data-breakdown-empty-action="home"]')?.addEventListener('click', () => {
                showView('start');
            });
            if (totalRowEl) {
                totalRowEl.classList.add('hidden');
                totalRowEl.innerHTML = '';
            }
        } else if (filteredItems.length === 0) {
            const filterLabel = getCategoryFilterLabel(activeStorageCategoryFilter);
            listEl.innerHTML = `
                <div class="p-8 text-center space-y-2.5">
                    <p class="text-sm font-medium text-gray-200">No ${escapeHtml(filterLabel)} items stored.</p>
                    <p class="text-xs text-gray-400">You have ${items.length} stored ${items.length === 1 ? 'file' : 'files'} in other categories.</p>
                    <button type="button" data-breakdown-empty-action="reset-filter" class="px-3.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold transition cursor-pointer">Show All Files</button>
                </div>
            `;
            listEl.querySelector('[data-breakdown-empty-action="reset-filter"]')?.addEventListener('click', () => {
                const filterSelect = document.getElementById('storage-breakdown-category-filter');
                if (filterSelect) {
                    filterSelect.value = 'all';
                    filterSelect.dispatchEvent(new Event('change', { bubbles: true }));
                }
            });
            if (totalRowEl) {
                totalRowEl.classList.add('hidden');
                totalRowEl.innerHTML = '';
            }
        } else {
            const flipPrev = captureFlipPositions(listEl, '[data-breakdown-id]', 'data-breakdown-id');
            listEl.innerHTML = filteredItems.map((item, idx) => {
                const style = CATEGORY_STYLE_MAP[item.category] || CATEGORY_STYLE_MAP.other;
                const sharePct = totalBytes > 0 ? (item.bytes / totalBytes) * 100 : 0;
                const shareLabel = sharePct > 0 && sharePct < 0.1 ? '<0.1%' : `${sharePct.toFixed(1)}%`;
                const barWidth = Math.max(2, Math.min(100, sharePct));
                const metaLine = [item.subtitle, `${shareLabel} of usage`].filter(Boolean).join(' • ');
                const deletable = isBreakdownItemDeletable(item);
                const online = isAppOnline();
                const deleteBtnHtml = deletable ? `
                    <button type="button" class="storage-breakdown-delete-btn shrink-0 w-8 h-8 rounded-lg inline-flex items-center justify-center border border-white/[0.08] bg-white/[0.03] hover:bg-rose-500/15 hover:border-rose-500/30 text-gray-400 hover:text-rose-300 transition-colors cursor-pointer ${online ? '' : 'opacity-45 cursor-not-allowed'}" data-item-id="${escapeHtml(item.id)}" title="${online ? 'Delete from cloud storage' : 'Connect to the internet to delete'}" aria-label="Delete ${escapeHtml(item.name)}" ${online ? '' : 'disabled'}>
                        <svg class="w-4 h-4 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <polyline points="3 6 5 6 21 6"></polyline>
                            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                            <line x1="10" y1="11" x2="10" y2="17"></line>
                            <line x1="14" y1="11" x2="14" y2="17"></line>
                        </svg>
                    </button>
                ` : '';
                const formattedSize = formatBreakdownSize(item.bytes);
                const bytesLabel = `${item.bytes.toLocaleString()} B`;
                const isByteExpanded = mobileByteExpandedIds.has(item.id);
                const mobileSizeText = isByteExpanded ? bytesLabel : formattedSize;
                return `
                    <div class="quiz-marquee-card p-3.5 sm:px-5 sm:py-4 hover:bg-white/[0.025] transition-colors" data-breakdown-id="${escapeHtml(item.id)}">
                        <div class="flex items-center justify-between gap-2">
                            <div class="flex items-center gap-2 min-w-0">
                                <span class="inline-flex items-center justify-center min-w-[1.85rem] px-1.5 py-0.5 rounded-md text-[11px] font-mono font-medium bg-white/[0.04] text-gray-400 border border-white/[0.08] tabular-nums shrink-0">#${idx + 1}</span>
                                <span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium border shrink-0 ${style.badgeClass}"><span class="w-1.5 h-1.5 rounded-full ${style.barClass}" aria-hidden="true"></span>${escapeHtml(item.categoryLabel)}</span>
                            </div>
                            <button type="button" class="storage-breakdown-size-toggle sm:hidden shrink-0 text-right text-xs font-medium tabular-nums px-1.5 py-0.5 rounded-md hover:bg-white/[0.06] transition-colors cursor-pointer ${isByteExpanded ? 'font-mono text-gray-300' : 'text-gray-100'}" data-item-id="${escapeHtml(item.id)}" data-formatted="${escapeHtml(formattedSize)}" data-bytes="${escapeHtml(bytesLabel)}" aria-pressed="${isByteExpanded ? 'true' : 'false'}" title="Tap to toggle bytes">${escapeHtml(mobileSizeText)}</button>
                        </div>
                        <div class="mt-2 flex items-center justify-between gap-3 sm:gap-4">
                            <div class="min-w-0 flex-1 space-y-1">
                                <div class="quiz-marquee-wrapper text-sm font-medium text-gray-100 min-w-0" title="${escapeHtml(item.name)}">
                                    <div class="quiz-marquee-track">
                                        <span class="quiz-marquee-text">${escapeHtml(item.name)}</span>
                                    </div>
                                </div>
                                <p class="text-xs text-gray-400 truncate">${escapeHtml(metaLine)}</p>
                            </div>
                            <div class="flex items-center gap-2.5 sm:gap-3 shrink-0">
                                <div class="hidden sm:block text-right shrink-0">
                                    <p class="text-sm font-semibold text-gray-100 tabular-nums">${escapeHtml(formattedSize)}</p>
                                    <p class="text-[11px] text-gray-400 font-mono tabular-nums">${escapeHtml(bytesLabel)}</p>
                                </div>
                                ${deleteBtnHtml}
                            </div>
                        </div>
                        <div class="storage-breakdown-item-bar mt-2.5 w-full bg-white/[0.06] h-1 rounded-full overflow-hidden" aria-hidden="true">
                            <div class="${style.barClass} h-full rounded-full" style="width: ${barWidth.toFixed(2)}%"></div>
                        </div>
                    </div>
                `;
            }).join('');
            playFlipAnimations(listEl, '[data-breakdown-id]', flipPrev, 'data-breakdown-id');
            if (Array.isArray(restoredIds) && restoredIds.length > 0) {
                restoredIds.forEach((rid) => {
                    const escaped = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
                        ? CSS.escape(String(rid))
                        : String(rid).replace(/"/g, '\\"');
                    const restoredEl = listEl.querySelector(`[data-breakdown-id="${escaped}"]`);
                    if (restoredEl) {
                        animateCardEnter(restoredEl);
                        pulseRestoredItem(restoredEl);
                    }
                });
            }

            if (totalRowEl) {
                const displayTotalBytes = isFiltered ? filteredBytes : totalBytes;
                const filteredPct = totalBytes > 0 ? ((filteredBytes / totalBytes) * 100).toFixed(1) : '0.0';
                const totalTitle = isFiltered ? 'Filtered Total' : 'Total Stored';
                const totalSubtitle = isFiltered
                    ? `${escapeHtml(getCategoryFilterLabel(activeStorageCategoryFilter))} • ${filteredItems.length} of ${items.length} ${items.length === 1 ? 'file' : 'files'} (${filteredPct}% of used storage)`
                    : `${items.length} ${items.length === 1 ? 'file' : 'files'} (100% of used storage)`;
                totalRowEl.innerHTML = `
                    <div class="min-w-0">
                        <p class="text-sm font-semibold text-gray-100">${totalTitle}</p>
                        <p class="text-xs text-gray-400">${totalSubtitle}</p>
                    </div>
                    <div class="text-right shrink-0">
                        <p class="text-base font-semibold text-white tabular-nums">${escapeHtml(formatBytes(displayTotalBytes))}</p>
                        <p class="text-[11px] text-gray-400 font-mono tabular-nums">${displayTotalBytes.toLocaleString()} B</p>
                    </div>
                `;
                totalRowEl.classList.remove('hidden');
            }
        }
    }

    if (listSectionEl) {
        listSectionEl.classList.remove('hidden');
    }

    if (listEl) {
        initMetadataAutoScroll(listEl);
    }
}

export async function renderStorageBreakdownView({ forceRefresh = false } = {}) {
    const reqId = ++breakdownRequestSeq;
    setBreakdownNotice(null, '');

    if (!state.isInitialAuthHydrated && state.initialAuthBootstrapPromise) {
        setBreakdownLoadingState(true);
        await withTimeout(
            state.initialAuthBootstrapPromise.catch(() => null),
            LAZY_LOAD_TIMEOUT_MS,
            'firebase',
            { reportFailure: true }
        ).catch(() => null);
        if (reqId !== breakdownRequestSeq) return;
    }

    const provider = getActiveAuthProvider();
    const tierInfo = getActiveUserQuotaTier();

    if (!tierInfo.hasCloudStorage || provider === 'guest') {
        setBreakdownLoadingState(false);
        hideBreakdownContentSections();
        setBreakdownNotice(
            'info',
            'Cloud storage breakdown is only available for signed-in Nodal Accounts. Sign in to sync quizzes and inspect per-file cloud storage usage.',
            { showAccountBtn: true }
        );
        return;
    }

    const currentUid = getCurrentBreakdownUid(provider);
    const cached = state.lastStorageBreakdown;
    const hasMatchingCache = Boolean(
        cached &&
        cached.provider === provider &&
        cached.uid === currentUid
    );

    let online = isAppOnline();
    if (!online && forceRefresh) {
        setBreakdownLoadingState(true);
        online = await withTimeout(
            checkServerReachability({ force: true, silent: true }),
            LAZY_LOAD_TIMEOUT_MS,
            'firebase',
            { reportFailure: true }
        ).catch(() => false);
        if (reqId !== breakdownRequestSeq) return;
    }

    const showOfflineFallback = () => {
        setBreakdownLoadingState(false);
        if (hasMatchingCache) {
            setBreakdownNotice('warning', 'Showing your last synced storage breakdown.', { title: 'Offline' });
            renderBreakdownData(cached);
        } else {
            hideBreakdownContentSections();
            setBreakdownNotice(
                'warning',
                'Connect to the internet to inspect your cloud storage breakdown.',
                { title: 'Unavailable offline' }
            );
        }
    };

    if (!online) {
        showOfflineFallback();
        return;
    }

    // Serve fresh cached breakdown (< 60s old) immediately unless forceRefresh is explicitly requested
    const BREAKDOWN_FRESHNESS_MS = 60 * 1000;
    const cachedAtMs = Number(cached?.fetchedAt) || 0;
    if (!forceRefresh && hasMatchingCache && cachedAtMs > 0 && (Date.now() - cachedAtMs) < BREAKDOWN_FRESHNESS_MS) {
        setBreakdownLoadingState(false);
        clearBreakdownNotice();
        renderBreakdownData(cached);
        return;
    }

    setBreakdownLoadingState(true);

    try {
        if (provider === 'firebase') {
            const res = await withTimeout(
                firebaseAdapter.fetchStorageBreakdown(),
                LAZY_LOAD_TIMEOUT_MS,
                'firebase',
                { reportFailure: true }
            );
            if (reqId !== breakdownRequestSeq) return;

            let payload;
            if (res?.serverAuthoritative && res?.breakdown) {
                refreshCloudStorageQuotaUI({ providerLabel: 'Nodal Cloud' });
                payload = {
                    uid: currentUid,
                    provider: 'firebase',
                    providerLabel: 'Nodal Cloud',
                    tierLabel: res.storage?.label || tierInfo.label,
                    totalBytes: Number(res.breakdown.totalBytes) || 0,
                    maxBytes: Number(res.storage?.maxBytes) || tierInfo.maxStorageBytes,
                    maxStorageLabel: res.storage?.maxStorageLabel || tierInfo.maxStorageLabel,
                    items: Array.isArray(res.breakdown.items) ? res.breakdown.items : [],
                    reconciledAt: Number(res.breakdown.reconciledAt) || Date.now()
                };
            } else {
                payload = buildClientFallbackBreakdown(tierInfo);
                setBreakdownNotice(
                    'info',
                    'Server storage inspection is unavailable in this environment — showing a local estimate of your synced library.'
                );
            }

            payload = filterPendingDeletesFromBreakdownPayload(payload);
            payload.fetchedAt = Date.now();
            state.lastStorageBreakdown = payload;
            setBreakdownLoadingState(false);
            renderBreakdownData(payload);
            return;
        }

    } catch (err) {
        if (reqId !== breakdownRequestSeq) return;

        if (isLikelyNetworkError(err) || !isAppOnline()) {
            reportNetworkFailure('firebase', err?.isTimeout ? 'timeout' : 'breakdown_failed');
            showOfflineFallback();
            return;
        }

        setBreakdownLoadingState(false);

        if (err?.status === 503 || err?.code === 'SERVER_NOT_CONFIGURED') {
            const fallbackPayload = buildClientFallbackBreakdown(tierInfo);
            state.lastStorageBreakdown = fallbackPayload;
            setBreakdownNotice(
                'info',
                'Server storage inspection is unavailable in this environment — showing a local estimate of your synced library.'
            );
            renderBreakdownData(fallbackPayload);
            return;
        }

        const msg = err?.status === 429
            ? (err?.message || 'Too many refresh requests. Please wait a moment before trying again.')
            : (err?.message || 'Unable to load your cloud storage breakdown right now.');

        if (hasMatchingCache) {
            renderBreakdownData(cached);
            showToast(msg, 3500, 'warning');
        } else {
            hideBreakdownContentSections();
            setBreakdownNotice('error', escapeHtml(msg));
        }
    } finally {
        if (reqId === breakdownRequestSeq) {
            setBreakdownLoadingState(false);
        }
    }
}

export async function openStorageBreakdownView(pushHash = true) {
    activeStorageCategoryFilter = 'all';
    activeStorageSortOrder = 'desc';
    updateSortToggleUI();
    const categoryFilterEl = getEl(elements.storageBreakdownCategoryFilter, 'storage-breakdown-category-filter');
    if (categoryFilterEl) {
        categoryFilterEl.value = 'all';
    }

    const openedFromModal = elements.accountCard?.parentElement?.id === 'account-modal-overlay';
    if (openedFromModal) {
        state.storageBreakdownOpenedFromAccount = false;
        clearSubState('#account-modal');
        closeModalWithAnimation(elements.accountModalOverlay);
        if (pushHash) {
            if (window.location.hash === '#account-modal') {
                window.history.replaceState({ view: 'storage-breakdown', fromAccountModal: true }, '', '#storage-breakdown');
            } else {
                window.history.pushState({ view: 'storage-breakdown', fromAccountModal: true }, '', '#storage-breakdown');
            }
        }
        showView('storage-breakdown', false);
    } else {
        if (pushHash) {
            state.storageBreakdownOpenedFromAccount = getActiveViewId() === 'account';
        }
        showView('storage-breakdown', pushHash);
    }

    await renderStorageBreakdownView({ forceRefresh: false });
}

export async function handleStorageBreakdownBack() {
    if (state.storageBreakdownOpenedFromAccount && window.location.hash === '#storage-breakdown' && window.history.length > 1) {
        state.storageBreakdownOpenedFromAccount = false;
        window.history.back();
        return;
    }
    state.storageBreakdownOpenedFromAccount = false;
    await openAccountAsView(true);
}

async function refreshVisibleViewsAfterBreakdownChange(category, { skipBreakdownRender = false } = {}) {
    if (category === 'quiz' || category === 'takes') {
        refreshHistory();
        if (getActiveViewId() === 'history-fullscreen') {
            import('./quiz/quizHistory.js')
                .then(({ showAllHistoryFullScreen }) => showAllHistoryFullScreen(false, { resetPagination: false }))
                .catch(() => {});
        }
    }
    if (!skipBreakdownRender && getActiveViewId() === 'storage-breakdown' && state.lastStorageBreakdown) {
        renderBreakdownData(state.lastStorageBreakdown);
    }
}

async function handleStorageBreakdownDelete(itemId) {
    if (!itemId) return;
    if (!isAppOnline()) {
        showToast('Connect to the internet to delete cloud files.', 3000, 'warning');
        return;
    }

    const breakdown = state.lastStorageBreakdown;
    const item = breakdown?.items?.find((it) => it.id === itemId);
    if (!item || !isBreakdownItemDeletable(item)) return;

    const trackKey = getBreakdownItemTrackKey(item);
    if (!(state.pendingOptimisticDeletes instanceof Set)) {
        state.pendingOptimisticDeletes = new Set();
    }
    if ((trackKey && state.pendingOptimisticDeletes.has(trackKey)) || state.pendingOptimisticDeletes.has(`breakdown:${item.id}`)) {
        return;
    }

    const cat = String(item.category || '');
    const provider = getActiveAuthProvider();
    const docId = item.docId || null;
    const resolvedQuizKey = item.quizKey || (docId ? decodeBreakdownDocId(docId) : null);

    let companionTakesItem = null;
    if (cat === 'quiz') {
        const targetTakesId = docId ? `takes/${docId}` : (resolvedQuizKey ? `takes/${resolvedQuizKey}` : null);
        companionTakesItem = breakdown.items.find((it) => (
            it.category === 'takes' &&
            ((targetTakesId && it.id === targetTakesId) || (resolvedQuizKey && it.quizKey === resolvedQuizKey))
        )) || null;
    }

    let confirmTitle = 'Delete File';
    let confirmMsg = `Delete "${escapeHtml(item.name)}" (${escapeHtml(formatBreakdownSize(item.bytes))}) from cloud storage? This action cannot be undone.`;
    if (cat === 'quiz') {
        confirmTitle = 'Delete Quiz';
        confirmMsg = companionTakesItem
            ? `Delete "${escapeHtml(item.name)}" (${escapeHtml(formatBreakdownSize(item.bytes))})? This will permanently delete the quiz, its retake history (${escapeHtml(formatBreakdownSize(companionTakesItem.bytes))}), and any shared link.`
            : `Delete "${escapeHtml(item.name)}" (${escapeHtml(formatBreakdownSize(item.bytes))})? This will permanently delete the quiz and any shared link.`;
    } else if (cat === 'takes') {
        confirmTitle = 'Delete Retake History';
        confirmMsg = `Delete retake history "${escapeHtml(item.name)}" (${escapeHtml(formatBreakdownSize(item.bytes))})? The quiz itself will remain saved.`;
    } else if (cat === 'liveReport') {
        confirmTitle = 'Delete Hosted Live Report';
        confirmMsg = `Permanently delete hosted live report "${escapeHtml(item.name)}" (${escapeHtml(formatBreakdownSize(item.bytes))})?`;
    } else if (cat === 'liveJoined') {
        confirmTitle = 'Delete Joined Live Record';
        confirmMsg = `Permanently delete joined live quiz record "${escapeHtml(item.name)}" (${escapeHtml(formatBreakdownSize(item.bytes))})?`;
    }

    const confirmed = await customConfirm(confirmMsg, confirmTitle, 'Delete', 'Cancel', true);
    if (!confirmed) return;

    const trackedKeys = new Set([`breakdown:${item.id}`]);
    if (trackKey) trackedKeys.add(trackKey);
    if (companionTakesItem) {
        trackedKeys.add(`breakdown:${companionTakesItem.id}`);
        const compKey = getBreakdownItemTrackKey(companionTakesItem);
        if (compKey) trackedKeys.add(compKey);
    }

    const idsToRemove = new Set([item.id]);
    if (companionTakesItem) idsToRemove.add(companionTakesItem.id);
    const quizCountDelta = cat === 'quiz' ? -1 : 0;

    let removedItems = [];
    let removedBytes = 0;
    let quizRollback = null;
    let takesRollback = null;
    let liveRollback = null;

    if (cat === 'quiz' && resolvedQuizKey) {
        const prevQuiz = state.quizHistory?.[resolvedQuizKey] || null;
        const prevTakes = getQuizTakes(resolvedQuizKey);
        const prevDeletedMap = state.deletedQuizKeys || JSON.parse(localStorage.getItem('nodal_deleted_quiz_keys') || '{}');
        const prevHadDeletedAt = Object.prototype.hasOwnProperty.call(prevDeletedMap, resolvedQuizKey);
        const prevDeletedAt = prevHadDeletedAt ? prevDeletedMap[resolvedQuizKey] : null;
        const prevPendingTake = state.pendingTakeSyncKeys instanceof Set && state.pendingTakeSyncKeys.has(resolvedQuizKey);
        const dlMap = getOfflineDownloads() || {};
        const dlQuizzes = getOfflineDownloadedQuizzes() || {};
        const dlTakes = getOfflineDownloadedTakes() || {};
        quizRollback = {
            quizKey: resolvedQuizKey,
            prevQuiz,
            prevTakes: Array.isArray(prevTakes) && prevTakes.length > 0 ? [...prevTakes] : null,
            prevHadDeletedAt,
            prevDeletedAt,
            prevPendingTake,
            prevCloudTotal: Number(state.cloudHistoryTotalCount) || 0,
            prevOfflineRecord: dlMap[resolvedQuizKey] ? { ...dlMap[resolvedQuizKey] } : null,
            prevOfflineQuiz: dlQuizzes[resolvedQuizKey] ? { ...dlQuizzes[resolvedQuizKey] } : null,
            prevOfflineTakes: Array.isArray(dlTakes[resolvedQuizKey]) ? [...dlTakes[resolvedQuizKey]] : null
        };
    } else if (cat === 'takes' && resolvedQuizKey) {
        const prevTakes = getQuizTakes(resolvedQuizKey);
        const dlTakes = getOfflineDownloadedTakes() || {};
        takesRollback = {
            quizKey: resolvedQuizKey,
            prevTakes: Array.isArray(prevTakes) ? [...prevTakes] : [],
            prevOfflineTakes: Array.isArray(dlTakes[resolvedQuizKey]) ? [...dlTakes[resolvedQuizKey]] : null
        };
    }

    return scheduleOptimisticDelete({
        title: item.name,
        itemLabel: item.categoryLabel || '',
        durationMs: 5000,
        trackKeys: Array.from(trackedKeys),
        restoredSelector: () => Array.from(idsToRemove)
            .map((id) => `[data-breakdown-id="${(window.CSS && CSS.escape) ? CSS.escape(String(id)) : String(id)}"]`)
            .join(', '),
        applyOptimistic: async () => {
            if (getActiveViewId() === 'storage-breakdown') {
                const listEl = getEl(elements.storageBreakdownList, 'storage-breakdown-list');
                if (listEl) {
                    const exitingRows = Array.from(idsToRemove).flatMap((rid) => {
                        const escaped = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
                            ? CSS.escape(String(rid))
                            : String(rid).replace(/"/g, '\\"');
                        return Array.from(listEl.querySelectorAll(`[data-breakdown-id="${escaped}"]`));
                    });
                    if (exitingRows.length > 0) {
                        await Promise.all(exitingRows.map((row) => animateCardExit(row)));
                    }
                }
            }
            const removed = removeStorageBreakdownItemsLocally((it) => idsToRemove.has(it.id));
            removedItems = removed.removedItems;
            removedBytes = removed.removedBytes;
            adjustOptimisticServerQuotaStorage(-removedBytes, quizCountDelta);

            if (quizRollback) {
                if (state.quizHistory && (resolvedQuizKey in state.quizHistory)) {
                    delete state.quizHistory[resolvedQuizKey];
                }
                if (state.sessionTakes && (resolvedQuizKey in state.sessionTakes)) {
                    delete state.sessionTakes[resolvedQuizKey];
                }
                if (isAnyCloudAccountSignedIn()) {
                    state.cloudHistoryTotalCount = Math.max(Object.keys(state.quizHistory || {}).length, Math.max(0, quizRollback.prevCloudTotal - 1));
                }
                if (state.pendingTakeSyncKeys instanceof Set) {
                    state.pendingTakeSyncKeys.delete(resolvedQuizKey);
                }
                refreshVisibleViewsAfterBreakdownChange('quiz', { skipBreakdownRender: true });
            } else if (takesRollback) {
                if (state.sessionTakes && (resolvedQuizKey in state.sessionTakes)) {
                    delete state.sessionTakes[resolvedQuizKey];
                }
                refreshVisibleViewsAfterBreakdownChange('takes', { skipBreakdownRender: true });
            } else if (cat === 'liveReport' || cat === 'liveJoined') {
                const decodedSid = docId ? decodeBreakdownDocId(docId) : String(item.id || '').replace(/^(liveReports|liveJoinedHistory)\//, '');
                const liveKind = cat === 'liveReport' ? 'hosted' : 'joined';
                try {
                    const { evictLiveHistoryRecordsLocally } = await import('./liveMultiplayer.js');
                    const removedRecs = evictLiveHistoryRecordsLocally(liveKind, [docId, decodedSid].filter(Boolean));
                    liveRollback = { liveKind, removedRecs };
                } catch {}
            }
        },
        commit: async () => {
            if (!isAppOnline()) {
                throw new Error('Offline — unable to delete cloud files.');
            }
            const uid = state.currentUser?.uid || null;

            if (quizRollback) {
                deleteQuizTakes(resolvedQuizKey);
                state.deletedQuizKeys = state.deletedQuizKeys || JSON.parse(localStorage.getItem('nodal_deleted_quiz_keys') || '{}');
                state.deletedQuizKeys[resolvedQuizKey] = Date.now();
                try {
                    localStorage.setItem('nodal_deleted_quiz_keys', JSON.stringify(state.deletedQuizKeys));
                } catch {}
                if (isAnyCloudAccountSignedIn()) {
                    saveCloudHistoryTotalCount(Math.max(Object.keys(state.quizHistory || {}).length, Math.max(0, quizRollback.prevCloudTotal - 1)));
                }
                const dlMap = getOfflineDownloads() || {};
                if (dlMap[resolvedQuizKey]) {
                    dlMap[resolvedQuizKey] = { quizKey: resolvedQuizKey, isOptedOut: true, expiresAt: 0 };
                    saveOfflineDownloads(dlMap);
                }
                const dlQ = getOfflineDownloadedQuizzes() || {};
                if (dlQ[resolvedQuizKey]) {
                    delete dlQ[resolvedQuizKey];
                    saveOfflineDownloadedQuizzes(dlQ);
                }
                const dlT = getOfflineDownloadedTakes() || {};
                if (dlT[resolvedQuizKey]) {
                    delete dlT[resolvedQuizKey];
                    saveOfflineDownloadedTakes(dlT);
                }
                persistQuizHistoryState();
            } else if (takesRollback) {
                deleteQuizTakes(resolvedQuizKey);
                const dlT = getOfflineDownloadedTakes() || {};
                if (dlT[resolvedQuizKey]) {
                    delete dlT[resolvedQuizKey];
                    saveOfflineDownloadedTakes(dlT);
                }
                try {
                    syncOfflineDownloadSnapshot(resolvedQuizKey);
                } catch {}
            }

            if (provider === 'firebase') {
                if (cat === 'quiz') {
                    const shareId = quizRollback?.prevQuiz?.share?.shareId;
                    const shareProvider = quizRollback?.prevQuiz?.share?.provider;
                    await firebaseAdapter.deleteQuiz(uid, resolvedQuizKey || '', { docId });
                    if (shareId && (shareProvider === 'firebase' || !String(shareId).endsWith('.json'))) {
                        await firebaseAdapter.deleteSharedQuiz(shareId).catch(() => {});
                    }
                    if (resolvedQuizKey) {
                        removeQuizFromOffline(resolvedQuizKey).catch(() => {});
                    }
                } else if (cat === 'takes') {
                    await firebaseAdapter.deleteTakes(uid, { quizId: resolvedQuizKey || '', docId });
                } else if (cat === 'liveReport') {
                    if (liveRollback?.removedRecs?.length) {
                        for (const rec of liveRollback.removedRecs) {
                            if (rec?.hostPersonalStats && uid) {
                                await firebaseAdapter.saveJoinedLiveRecord(uid, rec.hostPersonalStats).catch(() => {});
                            }
                        }
                    }
                    await firebaseAdapter.deleteLiveReports(uid, {
                        docIds: docId ? [docId] : [],
                        sessionIds: !docId && item.id ? [item.id.replace(/^liveReports\//, '')] : []
                    });
                } else if (cat === 'liveJoined') {
                    await firebaseAdapter.deleteLiveJoinedRecords(uid, {
                        docIds: docId ? [docId] : [],
                        sessionIds: !docId && item.id ? [item.id.replace(/^liveJoinedHistory\//, '')] : []
                    });
                } else {
                    throw new Error('Unsupported item category for Nodal Cloud.');
                }
            } else {
                throw new Error('Not signed in to a cloud account.');
            }

            refreshCloudStorageQuotaUI();
        },
        rollback: async () => {
            restoreStorageBreakdownItemsLocally(removedItems, { animateRestore: true });
            adjustOptimisticServerQuotaStorage(removedBytes, -quizCountDelta);

            if (quizRollback) {
                const {
                    quizKey: qk,
                    prevQuiz,
                    prevTakes,
                    prevHadDeletedAt,
                    prevDeletedAt,
                    prevPendingTake,
                    prevCloudTotal,
                    prevOfflineRecord,
                    prevOfflineQuiz,
                    prevOfflineTakes
                } = quizRollback;

                if (prevQuiz) {
                    state.quizHistory = state.quizHistory || {};
                    state.quizHistory[qk] = prevQuiz;
                }
                if (prevTakes && prevTakes.length > 0) {
                    const takesDb = { ...(getAllQuizTakesDb() || {}) };
                    takesDb[qk] = prevTakes;
                    persistQuizTakesDb(takesDb);
                }
                if (state.deletedQuizKeys) {
                    if (prevHadDeletedAt) {
                        state.deletedQuizKeys[qk] = prevDeletedAt;
                    } else {
                        delete state.deletedQuizKeys[qk];
                    }
                    try {
                        if (Object.keys(state.deletedQuizKeys).length > 0) {
                            localStorage.setItem('nodal_deleted_quiz_keys', JSON.stringify(state.deletedQuizKeys));
                        } else {
                            localStorage.removeItem('nodal_deleted_quiz_keys');
                        }
                    } catch {}
                }
                if (isAnyCloudAccountSignedIn()) {
                    saveCloudHistoryTotalCount(Math.max(Object.keys(state.quizHistory || {}).length, prevCloudTotal));
                }
                if (prevPendingTake && state.pendingTakeSyncKeys instanceof Set) {
                    state.pendingTakeSyncKeys.add(qk);
                }
                if (prevOfflineRecord) {
                    const dlMap = getOfflineDownloads() || {};
                    dlMap[qk] = prevOfflineRecord;
                    saveOfflineDownloads(dlMap);
                }
                if (prevOfflineQuiz) {
                    const dlQ = getOfflineDownloadedQuizzes() || {};
                    dlQ[qk] = prevOfflineQuiz;
                    saveOfflineDownloadedQuizzes(dlQ);
                }
                if (prevOfflineTakes) {
                    const dlT = getOfflineDownloadedTakes() || {};
                    dlT[qk] = prevOfflineTakes;
                    saveOfflineDownloadedTakes(dlT);
                }
                persistQuizHistoryState();
                refreshVisibleViewsAfterBreakdownChange('quiz', { skipBreakdownRender: true });
            } else if (takesRollback) {
                const { quizKey: qk, prevTakes, prevOfflineTakes } = takesRollback;
                if (Array.isArray(prevTakes) && prevTakes.length > 0) {
                    const takesDb = { ...(getAllQuizTakesDb() || {}) };
                    takesDb[qk] = prevTakes;
                    persistQuizTakesDb(takesDb);
                }
                if (prevOfflineTakes) {
                    const dlT = getOfflineDownloadedTakes() || {};
                    dlT[qk] = prevOfflineTakes;
                    saveOfflineDownloadedTakes(dlT);
                }
                try {
                    syncOfflineDownloadSnapshot(qk);
                } catch {}
                refreshVisibleViewsAfterBreakdownChange('takes', { skipBreakdownRender: true });
            } else if (liveRollback && Array.isArray(liveRollback.removedRecs) && liveRollback.removedRecs.length > 0) {
                try {
                    const { restoreLiveHistoryRecordsLocally } = await import('./liveMultiplayer.js');
                    restoreLiveHistoryRecordsLocally(liveRollback.liveKind, liveRollback.removedRecs);
                } catch {}
            }
        }
    });
}

export function attachStorageBreakdownHandlers() {
    if (handlersAttached) return;
    handlersAttached = true;

    const openBtn = getEl(elements.openStorageBreakdownBtn, 'open-storage-breakdown-btn');
    const backBtn = getEl(elements.storageBreakdownBackBtn, 'storage-breakdown-back-btn');
    const crumbAccount = getEl(elements.storageBreakdownCrumbAccount, 'storage-breakdown-crumb-account');
    const crumbCurrent = getEl(elements.storageBreakdownCrumbCurrent, 'storage-breakdown-crumb-current');
    const refreshBtn = getEl(elements.storageBreakdownRefreshBtn, 'storage-breakdown-refresh-btn');

    if (openBtn) {
        openBtn.addEventListener('click', () => {
            openStorageBreakdownView(true);
        });
    }
    if (backBtn) {
        backBtn.addEventListener('click', () => {
            handleStorageBreakdownBack();
        });
    }
    if (crumbAccount) {
        crumbAccount.addEventListener('click', (e) => {
            e.preventDefault();
            handleStorageBreakdownBack();
        });
    }
    if (crumbCurrent) {
        crumbCurrent.addEventListener('click', (e) => {
            e.preventDefault();
        });
    }
    if (refreshBtn) {
        refreshBtn.addEventListener('click', () => {
            renderStorageBreakdownView({ forceRefresh: true });
        });
    }

    const categoryFilterEl = getEl(elements.storageBreakdownCategoryFilter, 'storage-breakdown-category-filter');
    if (categoryFilterEl) {
        categoryFilterEl.addEventListener('change', (e) => {
            activeStorageCategoryFilter = String(e.target?.value || 'all') || 'all';
            if (state.lastStorageBreakdown && getActiveViewId() === 'storage-breakdown') {
                renderBreakdownData(state.lastStorageBreakdown);
            }
        });
    }

    const sortBtn = document.getElementById('storage-breakdown-sort-btn');
    if (sortBtn) {
        sortBtn.addEventListener('click', () => {
            activeStorageSortOrder = activeStorageSortOrder === 'desc' ? 'asc' : 'desc';
            updateSortToggleUI();
            if (state.lastStorageBreakdown && getActiveViewId() === 'storage-breakdown') {
                renderBreakdownData(state.lastStorageBreakdown);
            }
        });
    }

    const listEl = getEl(elements.storageBreakdownList, 'storage-breakdown-list');
    if (listEl) {
        listEl.addEventListener('click', (e) => {
            const sizeToggleBtn = e.target.closest('.storage-breakdown-size-toggle');
            if (sizeToggleBtn) {
                const itemId = sizeToggleBtn.dataset.itemId;
                if (!itemId) return;
                const nextExpanded = !mobileByteExpandedIds.has(itemId);
                if (nextExpanded) {
                    mobileByteExpandedIds.add(itemId);
                } else {
                    mobileByteExpandedIds.delete(itemId);
                }
                sizeToggleBtn.textContent = nextExpanded
                    ? (sizeToggleBtn.dataset.bytes || '')
                    : (sizeToggleBtn.dataset.formatted || '');
                sizeToggleBtn.setAttribute('aria-pressed', nextExpanded ? 'true' : 'false');
                sizeToggleBtn.classList.toggle('font-mono', nextExpanded);
                sizeToggleBtn.classList.toggle('text-blue-300', nextExpanded);
                sizeToggleBtn.classList.toggle('text-gray-100', !nextExpanded);
                return;
            }
            const deleteBtn = e.target.closest('.storage-breakdown-delete-btn');
            if (!deleteBtn || deleteBtn.disabled) return;
            const itemId = deleteBtn.dataset.itemId;
            if (itemId) {
                handleStorageBreakdownDelete(itemId);
            }
        });
    }
}
