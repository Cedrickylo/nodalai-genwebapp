import { elements, state, constants } from '../state.js';
import { getActiveAuthProvider } from '../authProvider.js';
import { firebaseAdapter } from '../adapters/firebaseAdapter.js';
import { isAppOnline, withTimeout, reportNetworkFailure, isLikelyNetworkError, LAZY_LOAD_TIMEOUT_MS } from '../networkStatus.js';
import { formatBytes, formatMsDuration } from './formatters.js';
import { customConfirm } from './modals.js';

const {
    modalCooldownPanel,
    modalCooldownStatus,
    modalCooldownDetail
} = elements;

const {
    GENERATION_LOG_LOCAL_KEY,
    GENERATION_WINDOW_MS
} = constants;

const quotaBridges = {
    getAllQuizTakesDb: () => ({}),
    openAccountAsModal: async () => {},
    setSkeletonGroupLoading: () => {}
};

export function registerQuotaBridges(bridges = {}) {
    if (typeof bridges.getAllQuizTakesDb === 'function') {
        quotaBridges.getAllQuizTakesDb = bridges.getAllQuizTakesDb;
    }
    if (typeof bridges.openAccountAsModal === 'function') {
        quotaBridges.openAccountAsModal = bridges.openAccountAsModal;
    }
    if (typeof bridges.setSkeletonGroupLoading === 'function') {
        quotaBridges.setSkeletonGroupLoading = bridges.setSkeletonGroupLoading;
    }
}

export function setAccountCardSkeleton(cardKey, isLoading) {
    const skel = document.getElementById(`modal-${cardKey}-skeleton`);
    const body = document.getElementById(`modal-${cardKey}-body`);
    const wasLoading = Boolean(skel && !skel.classList.contains('hidden'));
    if (skel) {
        skel.classList.toggle('hidden', !isLoading);
        quotaBridges.setSkeletonGroupLoading(skel, Boolean(isLoading));
    }
    if (body) {
        body.classList.toggle('hidden', Boolean(isLoading));
        if (wasLoading && !isLoading) {
            body.classList.remove('nodal-lazy-reveal');
            void body.offsetWidth;
            body.classList.add('nodal-lazy-reveal');
            if (body._lazyRevealTimer) clearTimeout(body._lazyRevealTimer);
            body._lazyRevealTimer = setTimeout(() => {
                body._lazyRevealTimer = null;
                body.classList.remove('nodal-lazy-reveal');
            }, 260);
        }
    }
}

export function pruneGenerationLog(log = [], now = Date.now()) {
    if (!Array.isArray(log)) return [];
    return log
        .filter(ts => typeof ts === 'number' && now - ts < GENERATION_WINDOW_MS)
        .sort((a, b) => a - b);
}

export function getLocalGenerationLog() {
    try {
        const raw = localStorage.getItem(GENERATION_LOG_LOCAL_KEY);
        const log = raw ? JSON.parse(raw) : [];
        return pruneGenerationLog(log);
    } catch (e) {
        console.error('Read generation log failed', e);
        return [];
    }
}

export function saveLocalGenerationLog(log = []) {
    try {
        localStorage.removeItem(GENERATION_LOG_LOCAL_KEY + '_ts');
        const pruned = pruneGenerationLog(log);
        if (getActiveAuthProvider() === 'firebase' || pruned.length === 0) {
            localStorage.removeItem(GENERATION_LOG_LOCAL_KEY);
            return pruned;
        }
        localStorage.setItem(GENERATION_LOG_LOCAL_KEY, JSON.stringify(pruned));
        return pruned;
    } catch (e) {
        console.error('Save generation log failed', e);
        return [];
    }
}

export async function fetchServerQuotaStatus({ reconcile = false } = {}) {
    if (!isAppOnline()) return null;
    try {
        const data = await withTimeout(
            firebaseAdapter.fetchServerQuota(reconcile),
            LAZY_LOAD_TIMEOUT_MS,
            'firebase',
            { reportFailure: true }
        );
        if (data && typeof data === 'object') {
            state.serverQuota = { ...data, updatedAt: Date.now() };
            if (data.serverAuthoritative && Array.isArray(data?.generation?.timestamps)) {
                const serverTs = pruneGenerationLog(data.generation.timestamps);
                state.generationLog = serverTs;
                saveLocalGenerationLog(serverTs);
            }
            refreshCloudStorageQuotaUI();
            return data;
        }
    } catch (err) {
        if (isLikelyNetworkError(err)) {
            reportNetworkFailure('firebase', 'quota_failed');
        }
    }
    return null;
}

export async function loadGenerationCooldownState() {
    let log = getLocalGenerationLog();
    const provider = getActiveAuthProvider();

    if (!isAppOnline()) {
        state.generationLog = log;
        return log;
    }

    if (provider === 'guest') {
        const serverData = await fetchServerQuotaStatus();
        if (serverData?.serverAuthoritative && Array.isArray(serverData?.generation?.timestamps)) {
            return state.generationLog;
        }
        state.generationLog = log;
        return log;
    }

    try {
        if (provider === 'firebase') {
            const serverData = await fetchServerQuotaStatus();
            if (serverData?.serverAuthoritative && Array.isArray(serverData?.generation?.timestamps)) {
                return state.generationLog;
            }
            const firebaseUid = state.currentUser?.uid || (await firebaseAdapter.getCurrentUser())?.uid;
            const cloudRaw = firebaseUid
                ? await withTimeout(firebaseAdapter.loadMeta(firebaseUid, 'cooldown'), 4000, 'firebase')
                : null;
            const cloudData = cloudRaw || { timestamps: [], updatedAt: 0 };
            const pruned = pruneGenerationLog([...(log || []), ...pruneGenerationLog(cloudData.timestamps || [])].sort((a, b) => a - b));
            state.generationLog = pruned;
            saveLocalGenerationLog(pruned);
            return pruned;
        } else {
            state.generationLog = log;
            return log;
        }
    } catch (e) {
        console.error('Cooldown sync fail', e);
        state.generationLog = log;
        return log;
    }
}

export function getActiveUserQuotaTier(userOverride = null, providerOverride = null) {
    const provider = providerOverride || getActiveAuthProvider();
    const user = userOverride || state.currentUser;
    const isGuest = provider === 'guest' || !user || Boolean(user.isAnonymous);
    const windowMs = constants.GENERATION_WINDOW_MS || (3 * 60 * 60 * 1000);
    const shortTermMs = constants.SHORT_TERM_COOLDOWN_MS || (3 * 60 * 1000);
    const shortTermMax = constants.SHORT_TERM_MAX_GENERATIONS || 1;

    if (isGuest) {
        return {
            tier: 'guest',
            label: 'Guest',
            maxGenerationsPerWindow: constants.GUEST_MAX_GENERATIONS_PER_WINDOW || 1,
            windowMs,
            shortTermMax: 1,
            shortTermMs,
            hasCloudStorage: false,
            maxStorageBytes: null,
            maxStorageLabel: null
        };
    }

    const plan = String(user?.plan || '').trim().toLowerCase();
    const base = plan === 'pro'
        ? {
            tier: 'pro',
            label: 'Pro',
            maxGenerationsPerWindow: constants.PRO_MAX_GENERATIONS_PER_WINDOW || 25,
            windowMs,
            shortTermMax,
            shortTermMs,
            hasCloudStorage: true,
            maxStorageBytes: constants.PRO_STORAGE_LIMIT_BYTES || (250 * 1024 * 1024),
            maxStorageLabel: '250 MB'
        }
        : {
            tier: 'free',
            label: 'Free',
            maxGenerationsPerWindow: constants.FREE_MAX_GENERATIONS_PER_WINDOW || 5,
            windowMs,
            shortTermMax,
            shortTermMs,
            hasCloudStorage: true,
            maxStorageBytes: constants.FREE_STORAGE_LIMIT_BYTES || (50 * 1024 * 1024),
            maxStorageLabel: '50 MB'
        };

    // Reflect authoritative admin-configured quota overrides from /api/cloud-sync & /api/generate-quiz
    if (!userOverride && !providerOverride && provider === 'firebase' && state.serverQuota && typeof state.serverQuota === 'object') {
        const sStorage = state.serverQuota.storage;
        const sGen = state.serverQuota.generation;
        if (sStorage && typeof sStorage === 'object' && sStorage.hasCloudStorage) {
            if (typeof sStorage.maxBytes === 'number' && sStorage.maxBytes > 0) {
                base.maxStorageBytes = sStorage.maxBytes;
            }
            if (sStorage.maxStorageLabel) {
                base.maxStorageLabel = sStorage.maxStorageLabel;
            }
        }
        if (sGen && typeof sGen === 'object') {
            if (typeof sGen.maxGenerationsPerWindow === 'number' && sGen.maxGenerationsPerWindow >= 1) {
                base.maxGenerationsPerWindow = sGen.maxGenerationsPerWindow;
            }
            if (typeof sGen.shortTermMax === 'number' && sGen.shortTermMax >= 1) {
                base.shortTermMax = sGen.shortTermMax;
            }
        }
    }

    return base;
}

function measureUtf8Bytes(str) {
    if (!str) return 0;
    try {
        return new TextEncoder().encode(String(str)).length;
    } catch {
        return String(str).length;
    }
}

export function calculateCloudStorageUsageBytes(extraQuizData = null, replaceQuizKey = null) {
    const historyObj = { ...(state.quizHistory || {}) };
    if (extraQuizData && typeof extraQuizData === 'object') {
        const keyToUse = replaceQuizKey || '__pending_quiz__';
        historyObj[keyToUse] = extraQuizData;
    }

    let totalBytes = 0;
    try {
        totalBytes += measureUtf8Bytes(JSON.stringify(historyObj));
    } catch {}

    // Measure only cloud-synced auxiliary records (exclude device-only offline downloads)
    try {
        const takesMap = quotaBridges.getAllQuizTakesDb() || {};
        if (Object.keys(takesMap).length > 0) {
            totalBytes += measureUtf8Bytes(JSON.stringify(takesMap));
        }
    } catch {}

    return totalBytes;
}

export const calculateUsableStorageUsageBytes = calculateCloudStorageUsageBytes;

export function checkStorageQuota(extraQuizData = null, replaceQuizKey = null, tierOverride = null) {
    const tierInfo = tierOverride || getActiveUserQuotaTier();
    if (!tierInfo.hasCloudStorage || !tierInfo.maxStorageBytes) {
        return {
            allowed: true,
            applies: false,
            hasCloudStorage: false,
            tier: tierInfo.tier,
            label: tierInfo.label,
            usedBytes: 0,
            projectedBytes: 0,
            maxBytes: null,
            maxStorageLabel: null,
            remainingBytes: null,
            percentUsed: 0
        };
    }

    const provider = getActiveAuthProvider();
    const serverStorage = (!tierOverride && provider === 'firebase' && state.serverQuota?.storage?.hasCloudStorage)
        ? state.serverQuota.storage
        : null;

    let usedBytes;
    let projectedBytes;
    if (serverStorage && typeof serverStorage.usedBytes === 'number') {
        usedBytes = Math.max(0, Number(serverStorage.usedBytes) || 0);
        if (extraQuizData && typeof extraQuizData === 'object') {
            let extraBytes = 0;
            try { extraBytes = measureUtf8Bytes(JSON.stringify(extraQuizData)); } catch {}
            let prevBytes = 0;
            if (replaceQuizKey && state.quizHistory?.[replaceQuizKey]) {
                try { prevBytes = measureUtf8Bytes(JSON.stringify(state.quizHistory[replaceQuizKey])); } catch {}
            }
            projectedBytes = Math.max(0, usedBytes + extraBytes - prevBytes);
        } else {
            projectedBytes = usedBytes;
        }
    } else {
        usedBytes = calculateCloudStorageUsageBytes(null, null);
        projectedBytes = extraQuizData ? calculateCloudStorageUsageBytes(extraQuizData, replaceQuizKey) : usedBytes;
    }
    const maxBytes = serverStorage?.maxBytes || tierInfo.maxStorageBytes;
    const maxStorageLabel = serverStorage?.maxStorageLabel || tierInfo.maxStorageLabel;
    const allowed = extraQuizData
        ? (projectedBytes <= maxBytes || Boolean(replaceQuizKey && projectedBytes < usedBytes))
        : usedBytes < maxBytes;
    return {
        allowed,
        applies: true,
        hasCloudStorage: true,
        serverAuthoritative: Boolean(serverStorage),
        tier: tierInfo.tier,
        label: tierInfo.label,
        usedBytes,
        projectedBytes,
        maxBytes,
        maxStorageLabel,
        remainingBytes: Math.max(0, maxBytes - usedBytes),
        percentUsed: maxBytes > 0 ? Math.min(100, Math.round((usedBytes / maxBytes) * 100)) : 100
    };
}

export function refreshCloudStorageQuotaUI(options = {}) {
    const quota = checkStorageQuota();
    const provider = getActiveAuthProvider();
    const serverQuizCount = (provider === 'firebase' && typeof state.serverQuota?.storage?.quizCount === 'number')
        ? state.serverQuota.storage.quizCount
        : null;
    const usedBytesOverride = typeof options.usedBytes === 'number' ? options.usedBytes : null;
    const usedBytes = usedBytesOverride !== null ? usedBytesOverride : quota.usedBytes;
    const fileCount = typeof options.fileCount === 'number'
        ? options.fileCount
        : (serverQuizCount !== null ? serverQuizCount : Math.max(Object.keys(state.quizHistory || {}).length, Number(state.cloudHistoryTotalCount) || 0));
    const maxBytes = quota.maxBytes || 1;
    const percentUsed = quota.hasCloudStorage
        ? Math.min(100, Math.round((usedBytes / maxBytes) * 100))
        : 0;
    const barWidth = quota.hasCloudStorage && usedBytes > 0 ? Math.max(2, percentUsed) : 0;
    const barColorClass = percentUsed >= 95
        ? 'bg-red-500'
        : (percentUsed >= 80 ? 'bg-amber-500' : 'bg-blue-500');
    const online = typeof options.isOffline === 'boolean' ? !options.isOffline : isAppOnline();
    const providerLabel = options.providerLabel || 'Nodal Cloud';

    // 1. Update History Fullscreen Cloud Storage Quota strip (signed-in users only)
    const historyBar = document.getElementById('history-cloud-storage-bar');
    const isHistoryLoading = document.getElementById('history-full-region')?.getAttribute('data-loading') === 'true';
    if (historyBar) {
        if (!quota.hasCloudStorage) {
            historyBar.classList.add('hidden');
        } else {
            historyBar.classList.toggle('hidden', isHistoryLoading);
            const planEl = document.getElementById('history-cloud-storage-plan');
            const percentEl = document.getElementById('history-cloud-storage-percent');
            const usedEl = document.getElementById('history-cloud-storage-used');
            const limitEl = document.getElementById('history-cloud-storage-limit');
            const progressEl = document.getElementById('history-cloud-storage-progress');
            const statusTextClass = !online
                ? 'text-gray-400'
                : (percentUsed >= 95
                    ? 'text-red-400'
                    : (percentUsed >= 80 ? 'text-amber-300' : 'text-blue-300'));

            if (planEl) planEl.textContent = `${quota.label} Plan`;
            if (percentEl) {
                percentEl.textContent = online ? `(${percentUsed}%)` : '(Offline)';
                percentEl.className = `text-[11px] font-bold ${statusTextClass} tabular-nums whitespace-nowrap`;
            }
            if (usedEl) {
                usedEl.textContent = online ? formatBytes(usedBytes) : 'Offline';
                usedEl.className = `text-[11px] sm:text-xs font-bold ${statusTextClass} whitespace-nowrap tabular-nums shrink-0`;
            }
            if (limitEl) {
                limitEl.textContent = quota.maxStorageLabel || '50 MB';
            }
            if (progressEl) {
                progressEl.style.width = `${online ? barWidth : 0}%`;
                progressEl.className = `${barColorClass} h-full transition-[width] duration-300`;
            }
        }
    }

    // 2. Update Account Cloud Storage Quota panel
    const storagePanel = document.getElementById('modal-storage-panel');
    const storageLabel = document.getElementById('modal-storage-label');
    const storageDetail = document.getElementById('modal-storage-detail');
    const storageProgress = document.getElementById('storage-progress');
    const storageTitle = document.getElementById('modal-storage-title');

    if (storagePanel) {
        if (!quota.hasCloudStorage) {
            storagePanel.classList.add('hidden');
        } else {
            storagePanel.classList.remove('hidden');
            if (storageTitle) {
                storageTitle.textContent = 'Cloud Storage Quota';
            }
            if (storageLabel) {
                if (!online) {
                    storageLabel.textContent = 'Offline';
                    storageLabel.className = 'text-sm font-bold text-gray-400 whitespace-nowrap tabular-nums';
                } else {
                    storageLabel.textContent = `${formatBytes(usedBytes)} / ${quota.maxStorageLabel}`;
                    storageLabel.className = percentUsed >= 95
                        ? 'text-sm font-bold text-red-400 whitespace-nowrap tabular-nums'
                        : (percentUsed >= 80 ? 'text-sm font-bold text-amber-300 whitespace-nowrap tabular-nums' : 'text-sm font-bold text-blue-400 whitespace-nowrap tabular-nums');
                }
            }
            if (storageProgress) {
                storageProgress.style.width = `${online ? barWidth : 0}%`;
                storageProgress.className = `${barColorClass} h-full transition-[width] duration-300`;
            }
            if (storageDetail) {
                if (!online) {
                    storageDetail.textContent = `Connect to the internet to sync & view cloud storage (${quota.maxStorageLabel} quota).`;
                } else {
                    const remainingBytes = Math.max(0, maxBytes - usedBytes);
                    storageDetail.textContent = `${providerLabel} (${quota.label}) • ${percentUsed}% used • ${fileCount} synced quiz${fileCount === 1 ? '' : 'zes'} • ${formatBytes(remainingBytes)} free`;
                }
            }
        }
    }

    return quota;
}

export function adjustOptimisticServerQuotaStorage(deltaBytes = 0, quizCountDelta = 0) {
    const provider = getActiveAuthProvider();
    const curStorage = state.serverQuota?.storage;
    if (curStorage && typeof curStorage === 'object') {
        const maxBytes = Math.max(1, Number(curStorage.maxBytes) || (50 * 1024 * 1024));
        const nextUsed = Math.max(0, (Number(curStorage.usedBytes) || 0) + (Number(deltaBytes) || 0));
        const nextQuizCount = Math.max(0, (Number(curStorage.quizCount) || 0) + (Number(quizCountDelta) || 0));
        state.serverQuota = {
            ...state.serverQuota,
            storage: {
                ...curStorage,
                usedBytes: nextUsed,
                remainingBytes: Math.max(0, maxBytes - nextUsed),
                percentUsed: maxBytes > 0 ? Math.min(100, Math.round((nextUsed / maxBytes) * 100)) : 100,
                quizCount: nextQuizCount
            },
            updatedAt: Date.now()
        };
    }
    refreshCloudStorageQuotaUI();
}

export async function showQuotaReachedModal(kind = 'generation', info = {}) {
    const activeTier = getActiveUserQuotaTier();
    const tier = info.tier || activeTier.tier;
    const isGuest = tier === 'guest';
    const maxStorageLabel = info.maxStorageLabel || activeTier.maxStorageLabel || '50 MB';

    let title = 'Quota Limit Reached';
    let message = '';

    if (kind === 'storage') {
        const usedText = formatBytes(Number(info.projectedBytes || info.usedBytes) || 0);
        title = `Cloud Storage Full (${maxStorageLabel})`;
        message = `Your <strong>${activeTier.label}</strong> account has reached its <strong>${maxStorageLabel}</strong> cloud storage quota (${usedText} / ${maxStorageLabel}).\n\nPlease delete older quizzes in History to free up cloud storage space. Expanded cloud storage plans will be available soon.`;
    } else {
        const waitMs = Number(info.nextAvailableInMs) || 0;
        const waitText = waitMs > 0 ? formatMsDuration(waitMs) : (info.shortTermActive ? 'up to 3 minutes' : 'up to 3 hours');
        if (isGuest) {
            title = 'Guest Generation Quota Reached';
            message = `Unauthenticated guest sessions can generate <strong>1 quiz every 3 hours</strong> (next generation available in ${waitText}).\n\nSign in to a free Nodal Account to unlock <strong>5 quiz generations every 3 hours</strong> (1 per 3 minutes) and <strong>50 MB</strong> of cloud storage!`;
        } else if (info.shortTermActive) {
            const shortMax = Number(info.shortTermMax || activeTier.shortTermMax) || 1;
            title = 'Cooldown Active';
            message = `Please wait <strong>${waitText}</strong> before generating another quiz (limit: <strong>${shortMax} quiz${shortMax === 1 ? '' : 'zes'} per 3 minutes</strong>).`;
        } else {
            title = 'Generation Quota Reached';
            message = `You have reached your <strong>${activeTier.label}</strong> plan limit of <strong>${info.maxGenerationsPerWindow || activeTier.maxGenerationsPerWindow} quizzes every 3 hours</strong>. Next generation available in <strong>${waitText}</strong>.`;
        }
    }

    if (isGuest) {
        const goToSignIn = await customConfirm(
            message,
            title,
            'Sign In to Upgrade',
            'Close',
            false
        );
        if (goToSignIn) {
            await quotaBridges.openAccountAsModal(true);
        }
    } else {
        await customConfirm(message, title, 'Got It', '', false);
    }
}

export function getGenerationCooldownInfo(log = state.generationLog || [], tierOverride = null) {
    const pruned = pruneGenerationLog(log);
    const now = Date.now();
    const tierInfo = tierOverride || getActiveUserQuotaTier();
    const maxLongTerm = tierInfo.maxGenerationsPerWindow;
    const windowMs = tierInfo.windowMs;
    const shortTermMs = tierInfo.shortTermMs;
    const maxShortTerm = tierInfo.shortTermMax;

    const used = pruned.length;
    const remaining = Math.max(0, maxLongTerm - used);

    // Rule 1: Short-term burst window
    const recentInShortTerm = pruned.filter(ts => (now - ts) < shortTermMs);
    const shortTermActive = maxLongTerm > maxShortTerm && recentInShortTerm.length >= maxShortTerm;
    const shortTermNextMs = shortTermActive
        ? Math.max(0, (recentInShortTerm[0] + shortTermMs) - now)
        : 0;

    // Rule 2: Rolling 3-hour window (1 for Guest, 5 for Free, 25 for Pro)
    const longTermActive = used >= maxLongTerm;
    const longTermNextMs = longTermActive
        ? Math.max(0, (pruned[0] + windowMs) - now)
        : 0;

    const isAllowed = !shortTermActive && !longTermActive;
    const nextAvailableInMs = Math.max(shortTermNextMs, longTermNextMs);

    return {
        tier: tierInfo.tier,
        label: tierInfo.label,
        maxGenerationsPerWindow: maxLongTerm,
        shortTermMax: maxShortTerm,
        used,
        remaining,
        nextAvailableInMs,
        isAllowed,
        shortTermActive,
        longTermActive,
        recentShortTermCount: recentInShortTerm.length
    };
}

export async function recordGenerationEvent() {
    const now = Date.now();
    const existingLog = getLocalGenerationLog();
    const log = pruneGenerationLog([...existingLog, now]);
    state.generationLog = saveLocalGenerationLog(log);
    const provider = getActiveAuthProvider();
    if (provider === 'firebase' || provider === 'guest') {
        // Authoritative timestamps are persisted server-side by /api/generate-quiz; refresh snapshot when online
        if (isAppOnline() && !state.serverQuota?.generation?.timestamps?.length) {
            fetchServerQuotaStatus().catch(() => {});
        }
    }
    return state.generationLog;
}

export async function refreshCooldownPanel({ skipFetch = false } = {}) {
    if (!modalCooldownPanel) return;
    let log;
    if (skipFetch) {
        log = state.generationLog || getLocalGenerationLog();
    } else {
        modalCooldownPanel.classList.remove('hidden');
        setAccountCardSkeleton('cooldown', true);
        try {
            log = await loadGenerationCooldownState();
        } finally {
            setAccountCardSkeleton('cooldown', false);
        }
    }
    const info = getGenerationCooldownInfo(log);
    const maxWindow = info.maxGenerationsPerWindow || 5;
    const shortMax = info.shortTermMax || getActiveUserQuotaTier().shortTermMax || 1;
    modalCooldownPanel.classList.remove('hidden');
    if (info.isAllowed) {
        modalCooldownStatus.textContent = `${info.remaining} / ${maxWindow}`;
        modalCooldownStatus.className = 'text-sm font-bold text-green-400 whitespace-nowrap tabular-nums';
        const note = info.tier === 'guest'
            ? 'Sign in for 5 per 3h (1 per 3m) & 50 MB cloud storage'
            : `${maxWindow} per 3h • ${shortMax} quiz${shortMax === 1 ? '' : 'zes'} per 3m cooldown`;
        modalCooldownDetail.textContent = `Nodal AI (${info.label}) • ${info.remaining} more quiz${info.remaining === 1 ? '' : 'zes'} in 3h • ${note}`;
    } else {
        modalCooldownStatus.textContent = formatMsDuration(info.nextAvailableInMs);
        modalCooldownStatus.className = 'text-sm font-bold text-yellow-400 whitespace-nowrap tabular-nums';
        modalCooldownDetail.textContent = `Nodal AI (${info.label}) • Next generation in ${formatMsDuration(info.nextAvailableInMs)} • Limit: ${info.tier === 'guest' ? '1 per 3h' : `${shortMax} per 3m (${maxWindow} per 3h)`}`;
    }
}

export function getGenerationCooldownWarning() {
    const localLog = getLocalGenerationLog();
    if (localLog && localLog.length > 0) {
        state.generationLog = localLog;
    }

    const storageCheck = checkStorageQuota();
    if (storageCheck.hasCloudStorage && !storageCheck.allowed) {
        return `Cloud storage quota full (${formatBytes(storageCheck.usedBytes)} / ${storageCheck.maxStorageLabel}). Delete older quizzes in History to free up space.`;
    }

    if (!state.generationLog || state.generationLog.length === 0) {
        return null;
    }

    const info = getGenerationCooldownInfo(state.generationLog);
    if (info.isAllowed) {
        return null;
    }

    if (info.shortTermActive) {
        const shortMax = info.shortTermMax || 1;
        const remainingMs = info.nextAvailableInMs;
        const remainingMinutes = Math.floor(remainingMs / 60000);
        const remainingSeconds = Math.ceil((remainingMs % 60000) / 1000);
        const shortUnit = shortMax === 1 ? '1 quiz' : `${shortMax} quizzes`;
        if (remainingMinutes > 0) {
            return `Cooldown active (limit: ${shortUnit} per 3 mins). Please wait ${remainingMinutes}m ${remainingSeconds}s before generating another quiz.`;
        }
        return `Cooldown active (limit: ${shortUnit} per 3 mins). Please wait ${remainingSeconds} seconds before generating another quiz.`;
    }

    if (info.longTermActive) {
        const maxLongTerm = info.maxGenerationsPerWindow || 5;
        const remainingMs = info.nextAvailableInMs;
        const hours = Math.floor(remainingMs / (60 * 60 * 1000));
        const mins = Math.ceil((remainingMs % (60 * 60 * 1000)) / (60 * 1000));
        const waitText = hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
        if (info.tier === 'guest') {
            return `Guest quota reached (1 quiz per 3 hours). Next in ${waitText} — sign in for 5 quizzes per 3 hours & 50 MB cloud storage.`;
        }
        return `Quota reached (${maxLongTerm} quizzes per 3 hours). Next generation available in ${waitText}.`;
    }

    return null;
}
