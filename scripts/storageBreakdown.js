// scripts/storageBreakdown.js
// Dedicated Account Storage Breakdown view listing cloud files sorted largest-to-smallest
// and guaranteed to total identically to the account's displayed cloud storage usage.

import { elements, state } from './state.js';
import { getActiveAuthProvider } from './authProvider.js';
import { firebaseAdapter } from './adapters/firebaseAdapter.js';
import { isAppOnline } from './networkStatus.js';
import {
    showView,
    getActiveViewId,
    openAccountAsView,
    clearSubState,
    closeModalWithAnimation,
    showToast,
    escapeHtml,
    formatBytes,
    getAllQuizTakesDb,
    getActiveUserQuotaTier,
    refreshCloudStorageQuotaUI,
    calculatePuterStorageUsage,
    calculateCloudStorageUsageBytes
} from './helpers.js';

let breakdownRequestSeq = 0;
let handlersAttached = false;

const CATEGORY_STYLE_MAP = {
    quiz: {
        badgeClass: 'bg-blue-500/20 text-blue-300 border-blue-500/30',
        barClass: 'bg-blue-500',
        pillClass: 'bg-blue-500/15 text-blue-300 border-blue-500/30',
        label: 'Quiz'
    },
    takes: {
        badgeClass: 'bg-purple-500/20 text-purple-300 border-purple-500/30',
        barClass: 'bg-purple-500',
        pillClass: 'bg-purple-500/15 text-purple-300 border-purple-500/30',
        label: 'Retake History'
    },
    liveReport: {
        badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30',
        barClass: 'bg-emerald-500',
        pillClass: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
        label: 'Hosted Live Report'
    },
    liveJoined: {
        badgeClass: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/30',
        barClass: 'bg-cyan-500',
        pillClass: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30',
        label: 'Joined Live Quiz'
    },
    puterFile: {
        badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/30',
        barClass: 'bg-amber-500',
        pillClass: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
        label: 'Puter File'
    },
    puterKv: {
        badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/30',
        barClass: 'bg-amber-500',
        pillClass: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
        label: 'Puter KV'
    },
    other: {
        badgeClass: 'bg-gray-600/40 text-gray-300 border-gray-500/40',
        barClass: 'bg-gray-400',
        pillClass: 'bg-gray-700/60 text-gray-300 border-gray-600/60',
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

function setBreakdownLoadingState(isLoading) {
    const skeletonEl = getEl(elements.storageBreakdownSkeleton, 'storage-breakdown-skeleton');
    const summaryEl = getEl(elements.storageBreakdownSummary, 'storage-breakdown-summary');
    const quotaCardEl = getEl(elements.storageBreakdownQuotaCard, 'storage-breakdown-quota-card');
    const listSectionEl = getEl(elements.storageBreakdownListSection, 'storage-breakdown-list-section');
    const refreshBtn = getEl(elements.storageBreakdownRefreshBtn, 'storage-breakdown-refresh-btn');

    if (skeletonEl) skeletonEl.classList.toggle('hidden', !isLoading);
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

function setBreakdownNotice(type, messageHtml, { showAccountBtn = false } = {}) {
    const noticeEl = getEl(elements.storageBreakdownNotice, 'storage-breakdown-notice');
    if (!noticeEl) return;
    if (!messageHtml) {
        noticeEl.classList.add('hidden');
        noticeEl.innerHTML = '';
        return;
    }

    const palette = type === 'error'
        ? 'bg-red-950/40 border-red-500/40 text-red-200'
        : (type === 'warning'
            ? 'bg-amber-950/35 border-amber-500/40 text-amber-200'
            : 'bg-blue-950/35 border-blue-500/40 text-blue-200');

    noticeEl.className = `mb-5 rounded-xl border p-4 text-xs sm:text-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${palette}`;
    noticeEl.innerHTML = `
        <p class="leading-relaxed">${messageHtml}</p>
        ${showAccountBtn ? '<button type="button" id="storage-breakdown-notice-account-btn" class="shrink-0 bg-blue-600 hover:bg-blue-500 text-white font-semibold px-3.5 py-2 rounded-lg text-xs transition cursor-pointer">Go to Account</button>' : ''}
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

function renderBreakdownData(payload) {
    const summaryEl = getEl(elements.storageBreakdownSummary, 'storage-breakdown-summary');
    const quotaCardEl = getEl(elements.storageBreakdownQuotaCard, 'storage-breakdown-quota-card');
    const providerBadgeEl = getEl(elements.storageBreakdownProviderBadge, 'storage-breakdown-provider-badge');
    const quotaTextEl = getEl(elements.storageBreakdownQuotaText, 'storage-breakdown-quota-text');
    const progressFillEl = getEl(elements.storageBreakdownProgressFill, 'storage-breakdown-progress-fill');
    const categoriesEl = getEl(elements.storageBreakdownCategories, 'storage-breakdown-categories');
    const listSectionEl = getEl(elements.storageBreakdownListSection, 'storage-breakdown-list-section');
    const countBadgeEl = getEl(elements.storageBreakdownCountBadge, 'storage-breakdown-count-badge');
    const listEl = getEl(elements.storageBreakdownList, 'storage-breakdown-list');
    const totalRowEl = getEl(elements.storageBreakdownTotalRow, 'storage-breakdown-total-row');

    const { items, totalBytes } = normalizeAndReconcileItems(payload.items, payload.totalBytes);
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
        summaryEl.innerHTML = `
            <div class="stat-metric-card">
                <p class="text-[11px] font-semibold text-gray-400 uppercase tracking-wider">Total Usage</p>
                <p class="text-lg sm:text-xl font-bold text-blue-300 mt-1 tabular-nums">${escapeHtml(formatBytes(totalBytes))}</p>
                <p class="text-[11px] text-gray-400 mt-0.5 font-mono tabular-nums">${totalBytes.toLocaleString()} B</p>
            </div>
            <div class="stat-metric-card">
                <p class="text-[11px] font-semibold text-gray-400 uppercase tracking-wider">Storage Quota</p>
                <p class="text-lg sm:text-xl font-bold text-gray-100 mt-1 tabular-nums">${escapeHtml(maxStorageLabel)}</p>
                <p class="text-[11px] text-gray-400 mt-0.5 tabular-nums">${percentUsed}% used</p>
            </div>
            <div class="stat-metric-card">
                <p class="text-[11px] font-semibold text-gray-400 uppercase tracking-wider">Available Space</p>
                <p class="text-lg sm:text-xl font-bold text-emerald-300 mt-1 tabular-nums">${escapeHtml(formatBytes(remainingBytes))}</p>
                <p class="text-[11px] text-gray-400 mt-0.5">${escapeHtml(tierLabel)} Plan</p>
            </div>
            <div class="stat-metric-card">
                <p class="text-[11px] font-semibold text-gray-400 uppercase tracking-wider">Total Files</p>
                <p class="text-lg sm:text-xl font-bold text-gray-100 mt-1 tabular-nums">${items.length}</p>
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
                ? 'text-xs sm:text-sm font-bold text-red-400 tabular-nums'
                : (percentUsed >= 80
                    ? 'text-xs sm:text-sm font-bold text-amber-300 tabular-nums'
                    : 'text-xs sm:text-sm font-bold text-blue-300 tabular-nums');
        }
        if (progressFillEl) {
            const barWidth = totalBytes > 0 ? Math.max(2, percentUsed) : 0;
            const barColor = percentUsed >= 95
                ? 'bg-red-500'
                : (percentUsed >= 80 ? 'bg-amber-500' : 'bg-blue-500');
            progressFillEl.style.width = `${barWidth}%`;
            progressFillEl.className = `${barColor} h-full transition-all duration-500`;
        }
        if (categoriesEl) {
            const sortedCats = Array.from(categoryTotals.values()).sort((a, b) => b.bytes - a.bytes);
            if (sortedCats.length === 0) {
                categoriesEl.innerHTML = '<span class="text-xs text-gray-400">No category usage recorded yet.</span>';
            } else {
                categoriesEl.innerHTML = sortedCats.map((cat) => {
                    const style = CATEGORY_STYLE_MAP[cat.category] || CATEGORY_STYLE_MAP.other;
                    const pct = totalBytes > 0 ? ((cat.bytes / totalBytes) * 100).toFixed(1) : '0.0';
                    return `<span class="inline-flex items-center gap-1.5 text-[11px] font-semibold px-2.5 py-1 rounded-full border ${style.pillClass}"><span>${escapeHtml(cat.label)} (${cat.count}):</span><span class="tabular-nums">${escapeHtml(formatBreakdownSize(cat.bytes))} (${pct}%)</span></span>`;
                }).join('');
            }
        }
        quotaCardEl.classList.remove('hidden');
    }

    if (countBadgeEl) {
        countBadgeEl.textContent = `${items.length} ${items.length === 1 ? 'File' : 'Files'}`;
    }

    if (listEl) {
        if (items.length === 0) {
            listEl.innerHTML = `
                <div class="p-8 text-center space-y-2">
                    <p class="text-sm font-medium text-gray-200">No files stored in your cloud account yet.</p>
                    <p class="text-xs text-gray-400">Your account usage is 0 KB.</p>
                </div>
            `;
            if (totalRowEl) {
                totalRowEl.classList.add('hidden');
                totalRowEl.innerHTML = '';
            }
        } else {
            listEl.innerHTML = items.map((item, idx) => {
                const style = CATEGORY_STYLE_MAP[item.category] || CATEGORY_STYLE_MAP.other;
                const sharePct = totalBytes > 0 ? (item.bytes / totalBytes) * 100 : 0;
                const shareLabel = sharePct > 0 && sharePct < 0.1 ? '<0.1%' : `${sharePct.toFixed(1)}%`;
                const barWidth = Math.max(2, Math.min(100, sharePct));
                const metaLine = [item.subtitle, `${shareLabel} of usage`].filter(Boolean).join(' • ');
                return `
                    <div class="p-3.5 sm:px-5 sm:py-4 hover:bg-gray-800/40 transition-colors flex items-center justify-between gap-3 sm:gap-4">
                        <div class="flex items-start gap-3 min-w-0 flex-1">
                            <span class="mt-0.5 inline-flex items-center justify-center min-w-[2rem] px-1.5 py-0.5 rounded-md text-[11px] font-bold bg-gray-800 text-gray-300 border border-gray-700/80 tabular-nums shrink-0">#${idx + 1}</span>
                            <div class="min-w-0 flex-1 space-y-1.5">
                                <div class="flex flex-wrap items-center gap-2 min-w-0">
                                    <span class="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border shrink-0 ${style.badgeClass}">${escapeHtml(item.categoryLabel)}</span>
                                    <span class="text-sm font-semibold text-gray-100 truncate min-w-0" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
                                </div>
                                <p class="text-xs text-gray-400 truncate">${escapeHtml(metaLine)}</p>
                                <div class="w-full max-w-md bg-gray-800 h-1.5 rounded-full overflow-hidden" aria-hidden="true">
                                    <div class="${style.barClass} h-full rounded-full" style="width: ${barWidth.toFixed(2)}%"></div>
                                </div>
                            </div>
                        </div>
                        <div class="text-right shrink-0">
                            <p class="text-sm font-bold text-gray-100 tabular-nums">${escapeHtml(formatBreakdownSize(item.bytes))}</p>
                            <p class="text-[11px] text-gray-400 font-mono tabular-nums">${item.bytes.toLocaleString()} B</p>
                        </div>
                    </div>
                `;
            }).join('');

            if (totalRowEl) {
                totalRowEl.innerHTML = `
                    <div class="min-w-0">
                        <p class="text-sm font-bold text-gray-100">Total Account Usage</p>
                        <p class="text-xs text-gray-400">${items.length} ${items.length === 1 ? 'file' : 'files'} (100% of used storage)</p>
                    </div>
                    <div class="text-right shrink-0">
                        <p class="text-base font-bold text-blue-300 tabular-nums">${escapeHtml(formatBytes(totalBytes))}</p>
                        <p class="text-[11px] text-gray-400 font-mono tabular-nums">${totalBytes.toLocaleString()} B</p>
                    </div>
                `;
                totalRowEl.classList.remove('hidden');
            }
        }
    }

    if (listSectionEl) {
        listSectionEl.classList.remove('hidden');
    }
}

export async function renderStorageBreakdownView({ forceRefresh = false } = {}) {
    const reqId = ++breakdownRequestSeq;
    const provider = getActiveAuthProvider();
    const tierInfo = getActiveUserQuotaTier();
    const online = isAppOnline();

    setBreakdownNotice(null, '');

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

    if (!online) {
        setBreakdownLoadingState(false);
        if (hasMatchingCache) {
            setBreakdownNotice('warning', 'Offline — showing your last synced storage breakdown.');
            renderBreakdownData(cached);
        } else {
            hideBreakdownContentSections();
            setBreakdownNotice(
                'warning',
                'You are currently offline. Connect to the internet to inspect your cloud storage breakdown.'
            );
        }
        return;
    }

    setBreakdownLoadingState(true);

    try {
        if (provider === 'firebase') {
            const res = await firebaseAdapter.fetchStorageBreakdown();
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

            state.lastStorageBreakdown = payload;
            setBreakdownLoadingState(false);
            renderBreakdownData(payload);
            return;
        }

        if (provider === 'puter') {
            const info = await calculatePuterStorageUsage();
            if (reqId !== breakdownRequestSeq) return;
            if (info?.isOffline) {
                setBreakdownLoadingState(false);
                if (hasMatchingCache) {
                    setBreakdownNotice('warning', 'Offline — showing your last synced storage breakdown.');
                    renderBreakdownData(cached);
                } else {
                    hideBreakdownContentSections();
                    setBreakdownNotice('warning', 'You are currently offline. Connect to the internet to inspect your cloud storage breakdown.');
                }
                return;
            }

            const totalBytes = Number(info?.totalBytes) || 0;
            state.lastPuterCloudBytes = totalBytes;
            refreshCloudStorageQuotaUI({
                usedBytes: totalBytes,
                fileCount: Number(info?.fileCount) || 0,
                providerLabel: 'Legacy Puter Cloud'
            });

            const payload = {
                uid: currentUid,
                provider: 'puter',
                providerLabel: 'Legacy Puter Cloud',
                tierLabel: tierInfo.label,
                totalBytes,
                maxBytes: tierInfo.maxStorageBytes,
                maxStorageLabel: tierInfo.maxStorageLabel,
                items: Array.isArray(info?.items) ? info.items : [],
                reconciledAt: Date.now()
            };
            state.lastStorageBreakdown = payload;
            setBreakdownLoadingState(false);
            renderBreakdownData(payload);
        }
    } catch (err) {
        if (reqId !== breakdownRequestSeq) return;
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
    }
}

export async function openStorageBreakdownView(pushHash = true) {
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
}
