import { elements, state, constants } from '../state.js';
import { getActiveAuthProvider, isAnyCloudAccountSignedIn } from '../authProvider.js';
import { firebaseAdapter, computeFirebaseSyncDiff } from '../adapters/firebaseAdapter.js';
import { getEncryptedStorageItem, setEncryptedStorageItem } from '../quiz/quizCrypto.js';
import {
    isQuizAvailableOffline,
    getOfflineDownloads,
    saveOfflineDownloads,
    getOfflineDownloadedQuizzes,
    saveOfflineDownloadedQuizzes,
    getOfflineDownloadedTakes,
    saveOfflineDownloadedTakes,
    registerAutoOfflineDownload,
    syncOfflineDownloadSnapshot,
    syncAllActiveOfflineSnapshots,
    removeQuizFromOffline
} from '../quiz/quizOffline.js';
import { logAuditEvent } from '../auditLogger.js';
import { isAppOnline, withTimeout, reportNetworkFailure, checkServerReachability, isLikelyNetworkError, LAZY_LOAD_TIMEOUT_MS } from '../networkStatus.js';
import { scheduleOptimisticDelete, cancelPendingNotification } from '../deleteNotification.js';
import { animateCardExit, animateCardEnter } from './uiMotion.js';
import { isStorageCacheAllowed } from './deviceAndSw.js';
import { customConfirm, ensureStorageCacheAllowed, showToast } from './modals.js';
import {
    checkStorageQuota,
    refreshCloudStorageQuotaUI,
    adjustOptimisticServerQuotaStorage,
    showQuotaReachedModal
} from './quotas.js';
import { getActiveViewId } from './router.js';

const { DB_NAME } = constants;

let inFlightCloudSync = null;
let lastFirebaseSyncTimeoutAt = 0;
const FIREBASE_SYNC_TIMEOUT_BACKOFF_MS = 45000;

function isAnonymousSession(user = state.currentUser) {
    return Boolean(user?.isAnonymous === true);
}

function isCloudSyncEligibleUser(user = state.currentUser) {
    return Boolean(isAnyCloudAccountSignedIn() && !isAnonymousSession(user));
}

const cloudSyncBridges = {
    refreshHistory: () => {}
};

export function registerCloudSyncBridges(bridges = {}) {
    if (typeof bridges.refreshHistory === 'function') {
        cloudSyncBridges.refreshHistory = bridges.refreshHistory;
    }
}

export async function clearHistory() {
    const isConfirmed = await customConfirm('Are you sure you want to clear all history? This cannot be undone.', 'Clear History', 'Clear All', 'Cancel', true);
    if (!isConfirmed) return;

    const prevQuizHistory = state.quizHistory ? { ...state.quizHistory } : {};
    const prevSessionTakes = state.sessionTakes ? { ...state.sessionTakes } : {};
    const prevTakesStorage = { ...(getAllQuizTakesDb() || {}) };
    const prevCloudTotal = Number(state.cloudHistoryTotalCount) || 0;
    const prevOfflineDownloads = getOfflineDownloads() || {};
    const prevOfflineQuizzes = getOfflineDownloadedQuizzes() || {};
    const prevOfflineTakes = getOfflineDownloadedTakes() || {};
    const prevDeletedKeys = state.deletedQuizKeys ? { ...state.deletedQuizKeys } : {};
    const prevQuizCount = Object.keys(prevQuizHistory).length;
    let breakdownRollback = { removedItems: [], removedBytes: 0 };

    return scheduleOptimisticDelete({
        title: 'All Quiz History',
        itemLabel: 'History',
        durationMs: 5000,
        trackKeys: ['clearHistory:all'],
        applyOptimistic: async () => {
            state.quizHistory = {};
            state.sessionTakes = {};
            state.cloudHistoryTotalCount = 0;

            try {
                const { removeStorageBreakdownItemsLocally } = await import('../storageBreakdown.js');
                breakdownRollback = removeStorageBreakdownItemsLocally((it) => it?.category === 'quiz' || it?.category === 'takes');
            } catch {}
            if (breakdownRollback.removedBytes > 0) {
                adjustOptimisticServerQuotaStorage(-breakdownRollback.removedBytes, -prevQuizCount);
            } else if (isAnyCloudAccountSignedIn() && state.serverQuota?.storage) {
                adjustOptimisticServerQuotaStorage(0, -prevQuizCount);
            }

            cloudSyncBridges.refreshHistory();
            if (getActiveViewId() === 'history-fullscreen') {
                import('../quiz/quizHistory.js')
                    .then(({ showAllHistoryFullScreen }) => showAllHistoryFullScreen(false, { resetPagination: false }))
                    .catch(() => {});
            } else if (getActiveViewId() === 'history-search') {
                import('../quiz/quizHistorySearch.js')
                    .then(({ renderHistorySearchResults }) => renderHistorySearchResults())
                    .catch(() => {});
            }
        },
        commit: async () => {
            if (isAnyCloudAccountSignedIn() && !isAppOnline()) {
                throw new Error('Offline — unable to clear cloud history.');
            }
            localStorage.removeItem(DB_NAME);
            localStorage.removeItem(constants.OFFLINE_DOWNLOADED_QUIZZES_KEY || 'nodal_offline_downloaded_quizzes_v1');
            localStorage.removeItem(constants.OFFLINE_DOWNLOADS_DB_KEY || 'nodal_offline_downloads_v1');
            localStorage.removeItem(constants.OFFLINE_DOWNLOADED_TAKES_KEY || 'nodal_offline_downloaded_takes_v1');
            saveCloudHistoryTotalCount(0);
            localStorage.setItem(DB_NAME + '_ts', Date.now().toString());
            if (typeof caches !== 'undefined') {
                caches.delete('nodal-offline-quizzes-v1').catch(() => {});
            }
            if (isAnyCloudAccountSignedIn()) {
                await syncHistoryWithCloud(false, { throwOnError: true });
            }
            logAuditEvent('history_cleared', { provider: getActiveAuthProvider() }).catch(() => {});
        },
        rollback: async () => {
            state.quizHistory = prevQuizHistory;
            state.sessionTakes = prevSessionTakes;
            state.deletedQuizKeys = prevDeletedKeys;
            persistQuizTakesDb(prevTakesStorage);
            saveCloudHistoryTotalCount(prevCloudTotal);
            saveOfflineDownloads(prevOfflineDownloads);
            saveOfflineDownloadedQuizzes(prevOfflineQuizzes);
            saveOfflineDownloadedTakes(prevOfflineTakes);
            persistQuizHistoryState();

            if (breakdownRollback.removedItems.length > 0) {
                try {
                    const { restoreStorageBreakdownItemsLocally } = await import('../storageBreakdown.js');
                    restoreStorageBreakdownItemsLocally(breakdownRollback.removedItems);
                } catch {}
            }
            if (breakdownRollback.removedBytes > 0) {
                adjustOptimisticServerQuotaStorage(breakdownRollback.removedBytes, prevQuizCount);
            } else if (isAnyCloudAccountSignedIn() && state.serverQuota?.storage) {
                adjustOptimisticServerQuotaStorage(0, prevQuizCount);
            }

            cloudSyncBridges.refreshHistory();
            if (getActiveViewId() === 'history-fullscreen') {
                import('../quiz/quizHistory.js')
                    .then(({ showAllHistoryFullScreen }) => showAllHistoryFullScreen(false, { resetPagination: false }))
                    .catch(() => {});
            } else if (getActiveViewId() === 'history-search') {
                import('../quiz/quizHistorySearch.js')
                    .then(({ renderHistorySearchResults }) => renderHistorySearchResults())
                    .catch(() => {});
            }
        }
    });
}

export function setSyncing(status) {
    // Determine if user is physically offline / servers unreachable vs. unauthenticated
    const isOffline = !isAppOnline();
    const isLoggedOut = !isCloudSyncEligibleUser();
    const isUnsynced = isOffline || isLoggedOut;
    const finalStatus = isUnsynced ? 'offline' : status;

    const offlineText = isOffline ? 'Offline' : (isLoggedOut ? 'Logged out' : "Can't sync");
    const offlineTitle = isOffline ? 'Offline - Unable to reach servers' : (isLoggedOut ? 'Logged out - Sign in to sync' : 'Sync unavailable');

    // 1. Target Global Sync Buttons (Using Class to hit Home, History, and Statistics views)
    const globalSyncBtns = document.querySelectorAll('.global-sync-btn');
    globalSyncBtns.forEach(btn => {
        const done = btn.querySelector('.sync-icon-done');
        const load = btn.querySelector('.sync-icon-loading');
        const offline = btn.querySelector('.sync-icon-offline');
        const offlineTextSpan = btn.querySelector('.sync-text-offline');

        if (offlineTextSpan) offlineTextSpan.textContent = offlineText;

        if (finalStatus === 'offline') {
            btn.title = offlineTitle;
        } else if (finalStatus === 'synced') {
            btn.title = 'Synced with cloud';
        } else if (finalStatus === 'syncing') {
            btn.title = 'Syncing with cloud...';
        }

        if (done) done.classList.toggle('hidden', finalStatus !== 'synced');
        if (load) load.classList.toggle('hidden', finalStatus !== 'syncing');
        if (offline) offline.classList.toggle('hidden', finalStatus !== 'offline');
    });

    // 2. Target Quiz View Sync Indicator
    const quizIndicator = document.getElementById('quiz-sync-indicator');
    const quizDone = document.querySelector('#quiz-sync-indicator .sync-icon-done');
    const quizLoad = document.querySelector('#quiz-sync-indicator .sync-icon-loading');
    const quizOffline = document.querySelector('#quiz-sync-indicator .sync-icon-offline');
    const quizOfflineTextSpan = document.querySelector('#quiz-sync-indicator .sync-text-offline');

    if (quizOfflineTextSpan) quizOfflineTextSpan.textContent = offlineText;

    if (quizIndicator) {
        if (finalStatus === 'offline') {
            quizIndicator.title = offlineTitle;
        } else if (finalStatus === 'synced') {
            quizIndicator.title = 'Synced';
        } else if (finalStatus === 'syncing') {
            quizIndicator.title = 'Syncing...';
        }
    }

    if (quizDone) quizDone.classList.toggle('hidden', finalStatus !== 'synced');
    if (quizLoad) quizLoad.classList.toggle('hidden', finalStatus !== 'syncing');
    if (quizOffline) quizOffline.classList.toggle('hidden', finalStatus !== 'offline');
}

export async function syncHistoryWithCloud(manual = false, options = {}) {
    // 1. Authentication check (skip anonymous guest sessions completely)
    const provider = getActiveAuthProvider();
    if (provider === 'guest' || isAnonymousSession()) {
        state.cloudHistoryPaging = { cursor: null, hasMore: false, loadedCount: 0, loadingMore: false, fullLoaded: false };
        setSyncing('offline');
        if (manual) showToast('Sign in to sync your quiz history.', { type: 'warning', duration: 4000, group: 'cloud-sync' });
        return;
    }

    // Block cloud access immediately if offline or servers unreachable
    if (!isAppOnline()) {
        setSyncing('offline');
        if (manual) {
            showToast('Cannot sync history while offline or when servers are unreachable.', {
                type: 'warning',
                duration: 4000,
                group: 'network-status',
                cooldownMs: 8000
            });
        }
        return;
    }

    if (
        !manual &&
        provider === 'firebase' &&
        lastFirebaseSyncTimeoutAt &&
        (Date.now() - lastFirebaseSyncTimeoutAt < FIREBASE_SYNC_TIMEOUT_BACKOFF_MS)
    ) {
        return;
    }

    if (inFlightCloudSync) {
        if (!manual) return inFlightCloudSync;
        await inFlightCloudSync.catch(() => {});
    }

    const runSync = (async () => {
        if (manual) {
            showToast('Syncing with cloud...', {
                type: 'info',
                group: 'cloud-sync',
                delayMs: 900
            });
        }
        setSyncing('syncing');
        state.isCloudHistorySyncing = true;
        let didSyncChanges = false;

        // If local history is empty, display skeleton placeholder during sync
        const homeRegion = document.getElementById('history-home-region');
        const fullRegion = document.getElementById('history-full-region');
        const skeleton = elements.historySkeleton || document.getElementById('history-skeleton');
        const fullSkeleton = elements.historyFullSkeleton || document.getElementById('history-full-skeleton');
        const fullList = elements.historyFullList || document.getElementById('history-full-list');
        const hasNoLocalQuizzes = !state.quizHistory || Object.keys(state.quizHistory).length === 0;
        if (hasNoLocalQuizzes) {
            if (homeRegion) {
                homeRegion.setAttribute('data-loading', 'true');
                homeRegion.setAttribute('aria-busy', 'true');
            }
            if (skeleton) {
                skeleton.classList.remove('hidden');
                elements.historyList?.classList.add('hidden');
            }
            if (getActiveViewId() === 'history-fullscreen') {
                if (fullRegion) {
                    fullRegion.setAttribute('data-loading', 'true');
                    fullRegion.setAttribute('aria-busy', 'true');
                }
                if (fullSkeleton) {
                    fullSkeleton.classList.remove('hidden');
                    fullList?.classList.add('hidden');
                }
            }
        }

        try {
            let combinedCloudItems = {};
            let combinedCloudTakes = {};
            let rawFirebaseItems = {};
            let rawFirebaseTakes = {};
            let rawFirebaseDeletedMap = {};
            let firebaseUid = null;

            // Ensure state.deletedQuizKeys is populated
            state.deletedQuizKeys = state.deletedQuizKeys || JSON.parse(localStorage.getItem('nodal_deleted_quiz_keys') || '{}');

            // Helper to ingest remote takes from parsed payload
            const ingestCloudTakes = (takesObj) => {
                if (takesObj && typeof takesObj === 'object') {
                    for (const [qKey, takesArr] of Object.entries(takesObj)) {
                        if (Array.isArray(takesArr)) {
                            combinedCloudTakes[qKey] = (combinedCloudTakes[qKey] || []).concat(takesArr);
                        }
                    }
                }
            };

            let isPartialFirebaseSync = false;

            if (provider === 'firebase') {
                const firebaseUser = state.currentUser?.uid ? state.currentUser : await firebaseAdapter.getCurrentUser();
                if (!firebaseUser || firebaseUser.isAnonymous === true) {
                    state.cloudHistoryPaging = { cursor: null, hasMore: false, loadedCount: 0, loadingMore: false, fullLoaded: false };
                    setSyncing('offline');
                    return;
                }
                firebaseUid = firebaseUser.uid;
                if (!firebaseUid) throw new Error('Missing Firebase user ID during sync.');

                const activeView = getActiveViewId();
                const defaultLimit = activeView === 'history-fullscreen' ? 10 : 3;
                const targetLimit = (typeof options?.limit === 'number' && options.limit > 0)
                    ? Math.min(50, Math.floor(options.limit))
                    : defaultLimit;

                const pageRes = await withTimeout(
                    firebaseAdapter.loadUserLibraryPage(firebaseUid, { pageSize: targetLimit, cursor: null }),
                    LAZY_LOAD_TIMEOUT_MS,
                    'firebase',
                    { reportFailure: true }
                );

                const pageKeys = Array.isArray(pageRes?.orderedKeys) ? pageRes.orderedKeys : [];
                const pageKeySet = new Set(pageKeys);
                const nowMs = Date.now();
                const offlineDownloadsMap = getOfflineDownloads();
                const activeDownloadKeys = Object.entries(offlineDownloadsMap)
                    .filter(([, rec]) => rec && !rec.isOptedOut && rec.expiresAt && rec.expiresAt > nowMs)
                    .map(([k]) => k);
                const pendingTakeKeys = Array.from(state.pendingTakeSyncKeys || []);
                const extraSyncKeys = Array.from(new Set([...activeDownloadKeys, ...pendingTakeKeys]))
                    .filter((k) => k && !pageKeySet.has(k) && !state.deletedQuizKeys?.[k]);

                const [fbTakes, fbDeletedMeta, fbLibraryCount, extraQuizRes, extraTakesRes] = await withTimeout(
                    Promise.all([
                        firebaseAdapter.loadTakesForKeys(firebaseUid, pageKeys),
                        firebaseAdapter.loadMeta(firebaseUid, 'deletedKeys').catch(() => null),
                        firebaseAdapter.getUserLibraryCount(firebaseUid).catch(() => null),
                        extraSyncKeys.length > 0
                            ? firebaseAdapter.loadQuizzesByKeys(firebaseUid, extraSyncKeys).catch(() => ({ items: {}, missingKeys: [] }))
                            : Promise.resolve({ items: {}, missingKeys: [] }),
                        extraSyncKeys.length > 0
                            ? firebaseAdapter.loadTakesForKeys(firebaseUid, extraSyncKeys).catch(() => ({}))
                            : Promise.resolve({})
                    ]),
                    LAZY_LOAD_TIMEOUT_MS,
                    'firebase',
                    { reportFailure: true }
                );
                if (typeof fbLibraryCount === 'number' && Number.isFinite(fbLibraryCount)) {
                    state.cloudHistoryTotalCount = Math.max(0, fbLibraryCount);
                }

                rawFirebaseItems = {
                    ...(pageRes?.items && typeof pageRes.items === 'object' ? pageRes.items : {}),
                    ...(extraQuizRes?.items && typeof extraQuizRes.items === 'object' ? extraQuizRes.items : {})
                };
                rawFirebaseTakes = {
                    ...(fbTakes && typeof fbTakes === 'object' ? fbTakes : {}),
                    ...(extraTakesRes && typeof extraTakesRes === 'object' ? extraTakesRes : {})
                };
                rawFirebaseDeletedMap = fbDeletedMeta?.map && typeof fbDeletedMeta.map === 'object'
                    ? { ...fbDeletedMeta.map }
                    : {};

                isPartialFirebaseSync = Boolean(pageRes?.hasMore);
                state.cloudHistoryPaging = {
                    cursor: pageRes?.nextCursor || null,
                    hasMore: Boolean(pageRes?.hasMore),
                    loadedCount: pageKeys.length,
                    loadingMore: false,
                    fullLoaded: !pageRes?.hasMore
                };

                Object.assign(combinedCloudItems, rawFirebaseItems);
                ingestCloudTakes(rawFirebaseTakes);
                for (const [dk, dt] of Object.entries(rawFirebaseDeletedMap)) {
                    if (!state.deletedQuizKeys[dk] || dt > state.deletedQuizKeys[dk]) {
                        state.deletedQuizKeys[dk] = dt;
                    }
                }
            }

            // Save updated deletedQuizKeys (omit when empty)
            if (state.deletedQuizKeys && Object.keys(state.deletedQuizKeys).length > 0) {
                localStorage.setItem('nodal_deleted_quiz_keys', JSON.stringify(state.deletedQuizKeys));
            } else {
                localStorage.removeItem('nodal_deleted_quiz_keys');
            }

            // 4. Fetch current in-session & downloaded local system matrix (never re-persisting full cloud history to DB_NAME)
            const downloadedQuizzes = getOfflineDownloadedQuizzes() || {};
            const legacyLocalItems = getEncryptedStorageItem(DB_NAME, {});
            const localItems = { ...legacyLocalItems, ...downloadedQuizzes, ...(state.quizHistory || {}) };
            const mergedItems = {};

            // Filter out any items in combinedCloudItems and localItems that have tombstones
            for (const [delKey, delTime] of Object.entries(state.deletedQuizKeys)) {
                const cTime = Math.max(combinedCloudItems[delKey]?.timestamp || 0, combinedCloudItems[delKey]?.lastModified || 0);
                if (combinedCloudItems[delKey] && cTime <= delTime) {
                    delete combinedCloudItems[delKey];
                }
                const lTime = Math.max(localItems[delKey]?.timestamp || 0, localItems[delKey]?.lastModified || 0);
                if (localItems[delKey] && lTime <= delTime) {
                    delete localItems[delKey];
                }
            }

            // 5. Merge all keys across all cloud items and local items (Last-Write-Wins on settings/timestamp)
            const allKeys = new Set([...Object.keys(combinedCloudItems), ...Object.keys(localItems)]);

            for (const key of allKeys) {
                if (state.pendingOptimisticDeletes instanceof Set && state.pendingOptimisticDeletes.has(`quiz:${key}`)) {
                    continue;
                }
                const cTime = Math.max(combinedCloudItems[key]?.timestamp || 0, combinedCloudItems[key]?.lastModified || 0, combinedCloudItems[key]?.config?.lastModified || 0);
                const lTime = Math.max(localItems[key]?.timestamp || 0, localItems[key]?.lastModified || 0, localItems[key]?.config?.lastModified || 0);
                if (state.deletedQuizKeys[key] && Math.max(cTime, lTime) <= state.deletedQuizKeys[key]) {
                    continue;
                }
                const cloudQuiz = combinedCloudItems[key];
                const localQuiz = localItems[key];

                if (cloudQuiz && localQuiz) {
                    if (cTime >= lTime) {
                        mergedItems[key] = cloudQuiz;
                        if (cTime > lTime) didSyncChanges = true;
                    } else {
                        mergedItems[key] = localQuiz;
                        didSyncChanges = true;
                    }
                } else if (cloudQuiz) {
                    mergedItems[key] = cloudQuiz;
                    if (!(key in (state.quizHistory || {}))) didSyncChanges = true;
                } else if (localQuiz) {
                    mergedItems[key] = localQuiz;
                    didSyncChanges = true;
                }
            }

            // 5b. Merge and re-index quiz retakes across devices chronologically
            const localTakesDb = getAllQuizTakesDb() || {};
            const mergedTakesDb = {};
            const allTakeKeys = new Set([...Object.keys(combinedCloudTakes), ...Object.keys(localTakesDb), ...Object.keys(mergedItems)]);

            for (const qKey of allTakeKeys) {
                if (state.pendingOptimisticDeletes instanceof Set && (state.pendingOptimisticDeletes.has(`quiz:${qKey}`) || state.pendingOptimisticDeletes.has(`takes:${qKey}`))) {
                    continue;
                }
                if (state.deletedQuizKeys && state.deletedQuizKeys[qKey]) {
                    continue;
                }
                const cTakes = Array.isArray(combinedCloudTakes[qKey]) ? combinedCloudTakes[qKey] : [];
                const lTakes = Array.isArray(localTakesDb[qKey]) ? localTakesDb[qKey] : [];

                const seenTakeIds = new Set();
                const uniqueTakes = [];

                for (const take of [...lTakes, ...cTakes]) {
                    if (!take || typeof take !== 'object') continue;
                    const takeId = take.id || `take_${take.completedAt || 0}_${take.score || 0}_${take.totalQuestions || 0}`;
                    if (!seenTakeIds.has(takeId)) {
                        seenTakeIds.add(takeId);
                        uniqueTakes.push(take);
                    }
                }

                if (uniqueTakes.length > 0) {
                    uniqueTakes.sort((a, b) => (a.completedAt || 0) - (b.completedAt || 0));
                    uniqueTakes.forEach((t, idx) => {
                        t.takeNumber = idx + 1;
                    });
                    mergedTakesDb[qKey] = uniqueTakes;
                }
            }

            persistQuizTakesDb(mergedTakesDb);

            const now = Date.now();
            const payloadItems = {};
            const dirtyPayloadItems = {};
            let diffMergedItems = mergedItems;
            let diffMergedTakes = mergedTakesDb;
            if (provider === 'firebase' && isPartialFirebaseSync) {
                diffMergedItems = {};
                diffMergedTakes = {};
                for (const [k, item] of Object.entries(mergedItems)) {
                    if (!item || typeof item !== 'object') continue;
                    const itemChangedTs = Math.max(item.timestamp || 0, item.lastModified || 0, item.config?.lastModified || 0);
                    const needsUpload = (k in rawFirebaseItems) || !item.syncedAt || itemChangedTs > item.syncedAt;
                    if (needsUpload) {
                        diffMergedItems[k] = item;
                    }
                }
                const pendingTakeSet = state.pendingTakeSyncKeys instanceof Set ? state.pendingTakeSyncKeys : new Set();
                for (const [k, tArr] of Object.entries(mergedTakesDb)) {
                    if ((k in rawFirebaseItems) || (k in diffMergedItems) || pendingTakeSet.has(k)) {
                        diffMergedTakes[k] = tArr;
                    }
                }
            }
            const firebaseDiff = provider === 'firebase'
                ? computeFirebaseSyncDiff({
                    cloudItems: rawFirebaseItems,
                    cloudTakes: rawFirebaseTakes,
                    cloudDeletedMap: rawFirebaseDeletedMap,
                    mergedItems: diffMergedItems,
                    mergedTakes: diffMergedTakes,
                    localDeletedMap: state.deletedQuizKeys
                })
                : null;

            for (const [k, item] of Object.entries(mergedItems)) {
                if (item && typeof item === 'object') {
                    if (firebaseDiff) {
                        if (k in firebaseDiff.dirtyItems) {
                            const updatedItem = { ...item, syncedAt: now };
                            payloadItems[k] = updatedItem;
                            dirtyPayloadItems[k] = updatedItem;
                        } else {
                            payloadItems[k] = { ...item, syncedAt: item.syncedAt || now };
                        }
                    } else {
                        payloadItems[k] = { ...item, syncedAt: now };
                    }
                } else {
                    payloadItems[k] = item;
                }
            }

            // 6. Push merged state into session memory & download-only persistent store before writing to cloud
            state.quizHistory = mergedItems;
            persistQuizHistoryState();

            if (provider === 'firebase') {
                const dirtyTakesObj = firebaseDiff?.dirtyTakes || {};
                const hasUploadChanges = Boolean(
                    firebaseDiff?.hasChanges &&
                    (Object.keys(dirtyPayloadItems).length > 0 || Object.keys(dirtyTakesObj).length > 0)
                );
                if (hasUploadChanges) {
                    const cloudQuota = checkStorageQuota();
                    if (!cloudQuota.allowed) {
                        setSyncing('offline');
                        cloudSyncBridges.refreshHistory();
                        if (manual) {
                            await showQuotaReachedModal('storage', cloudQuota);
                        }
                        return;
                    }
                }
                if (firebaseDiff?.hasChanges) {
                    didSyncChanges = true;
                    await withTimeout(
                        firebaseAdapter.syncFullState(firebaseUid, {
                            items: dirtyPayloadItems,
                            takes: firebaseDiff.dirtyTakes,
                            deletedKeys: state.deletedQuizKeys,
                            writeDeletedMeta: firebaseDiff.deletedKeysChanged,
                            deleteKeys: firebaseDiff.deleteKeys
                        }),
                        15000,
                        'firebase',
                        { reportFailure: true }
                    );
                }
                lastFirebaseSyncTimeoutAt = 0;
            }

            state.quizHistory = payloadItems;
            persistQuizHistoryState();

            if (provider === 'firebase') {
                const quotaCount = typeof state.serverQuota?.storage?.quizCount === 'number'
                    ? state.serverQuota.storage.quizCount
                    : null;
                const resolvedCount = quotaCount !== null
                    ? quotaCount
                    : Math.max(Object.keys(payloadItems).length, Number(state.cloudHistoryTotalCount) || 0);
                saveCloudHistoryTotalCount(resolvedCount, firebaseUid);
            }

            if (provider === 'firebase') {
                try {
                    if (state.pendingTakeSyncKeys instanceof Set) {
                        state.pendingTakeSyncKeys.clear();
                    } else {
                        state.pendingTakeSyncKeys = new Set();
                    }
                    localStorage.removeItem('nodal_pending_take_sync_keys_v1');
                } catch {}
            }
            try {
                localStorage.removeItem('nodal_deleted_quiz_keys');
            } catch {}

            // Keep already-downloaded offline quizzes & Service Worker cache synced with latest quiz edits & takes
            try {
                syncAllActiveOfflineSnapshots();
            } catch {}

            cloudSyncBridges.refreshHistory();
            const activeViewAfterSync = getActiveViewId();
            if (activeViewAfterSync === 'history-fullscreen') {
                const { showAllHistoryFullScreen } = await import('../quiz/quizHistory.js');
                showAllHistoryFullScreen(false, { resetPagination: false, preserveExisting: true });
            } else if (activeViewAfterSync === 'history-search') {
                const { renderHistorySearchResults } = await import('../quiz/quizHistorySearch.js');
                renderHistorySearchResults();
            } else if (activeViewAfterSync === 'live-hub' || activeViewAfterSync === 'live-hosted') {
                const { rerenderLiveViewsFromCache } = await import('../liveMultiplayer.js');
                rerenderLiveViewsFromCache?.();
            }
            setSyncing('synced');
            refreshCloudStorageQuotaUI();
            if (manual) {
                cancelPendingNotification('cloud-sync');
                if (didSyncChanges) {
                    showToast('Done syncing!', { type: 'success', duration: 2200, group: 'cloud-sync' });
                } else {
                    showToast('Already up to date', { type: 'info', duration: 2200, group: 'cloud-sync' });
                }
            }

        } catch (e) {
            console.error('Core Cloud Sync Stack Breakdown:', e);
            if (manual) cancelPendingNotification('cloud-sync');
            if (e?.code === 'STORAGE_QUOTA_EXCEEDED' || e?.status === 413) {
                setSyncing('offline');
                cloudSyncBridges.refreshHistory();
                refreshCloudStorageQuotaUI();
                if (manual) {
                    await showQuotaReachedModal('storage', e);
                }
                if (options?.throwOnError) throw e;
                return;
            }
            const isPermissionOrAppErr = ['permission-denied', 'unauthenticated', 'failed-precondition', 'invalid-argument'].includes(e?.code) ||
                String(e?.message || '').includes('Missing or insufficient permissions');

            if (provider === 'firebase' && isPermissionOrAppErr) {
                setSyncing('offline');
                if (manual || !window.__nodalFirestoreRulesWarned) {
                    window.__nodalFirestoreRulesWarned = true;
                    console.warn('Cloud sync blocked by Firestore security rules. Publish firestore.rules in Firebase Console.');
                    showToast('Cloud sync permission blocked. Please try again later.', {
                        type: 'warning',
                        duration: 5000,
                        group: 'cloud-sync'
                    });
                }
                cloudSyncBridges.refreshHistory();
                if (options?.throwOnError) throw e;
                return;
            }

            if (provider === 'firebase' && (e?.isTimeout || isLikelyNetworkError(e))) {
                lastFirebaseSyncTimeoutAt = Date.now();
                reportNetworkFailure('firebase', e?.isTimeout ? 'timeout' : 'sync_failed');
                setSyncing('offline');
                if (manual && !options?.throwOnError) {
                    showToast('Servers took too long to respond — switched to Offline Mode.', {
                        title: 'Offline Mode',
                        type: 'warning',
                        duration: 4000,
                        group: 'network-status'
                    });
                }
                cloudSyncBridges.refreshHistory();
                if (options?.throwOnError) throw e;
                return;
            }

            reportNetworkFailure('firebase', 'sync_failed');
            setSyncing('offline');
            if (manual && !options?.throwOnError) {
                showToast('Servers unreachable — switched to Offline Mode.', {
                    title: 'Sync failed',
                    type: 'warning',
                    duration: 4000,
                    group: 'cloud-sync'
                });
            }
            cloudSyncBridges.refreshHistory();
            if (options?.throwOnError) throw e;
        }
    })();

    inFlightCloudSync = runSync;
    try {
        return await runSync;
    } finally {
        state.isCloudHistorySyncing = false;
        const homeRegion = document.getElementById('history-home-region');
        const fullRegion = document.getElementById('history-full-region');
        const homeSkeleton = elements.historySkeleton || document.getElementById('history-skeleton');
        const fullSkeleton = elements.historyFullSkeleton || document.getElementById('history-full-skeleton');
        const fullList = elements.historyFullList || document.getElementById('history-full-list');
        if (homeRegion) {
            homeRegion.setAttribute('data-loading', 'false');
            homeRegion.setAttribute('aria-busy', 'false');
        }
        if (fullRegion) {
            fullRegion.setAttribute('data-loading', 'false');
            fullRegion.setAttribute('aria-busy', 'false');
        }
        if (homeSkeleton) homeSkeleton.classList.add('hidden');
        if (elements.historyList) elements.historyList.classList.remove('hidden');
        if (fullSkeleton) fullSkeleton.classList.add('hidden');
        if (fullList) fullList.classList.remove('hidden');
        if (inFlightCloudSync === runSync) {
            inFlightCloudSync = null;
        }
    }
}

export async function loadMoreCloudQuizHistory(pageSize = 10) {
    const provider = getActiveAuthProvider();
    if (provider !== 'firebase' || isAnonymousSession() || !isAppOnline()) {
        return { addedCount: 0, hasMore: Boolean(state.cloudHistoryPaging?.hasMore) };
    }
    const paging = state.cloudHistoryPaging || {};
    if (!paging.hasMore || paging.loadingMore) {
        return { addedCount: 0, hasMore: Boolean(paging.hasMore) };
    }

    const currentUser = state.currentUser?.uid ? state.currentUser : await firebaseAdapter.getCurrentUser();
    if (!currentUser || currentUser.isAnonymous === true || !currentUser.uid) {
        return { addedCount: 0, hasMore: false };
    }
    const uid = currentUser.uid;

    state.cloudHistoryPaging = { ...paging, loadingMore: true };
    try {
        const pageRes = await withTimeout(
            firebaseAdapter.loadUserLibraryPage(uid, { pageSize, cursor: paging.cursor ?? null }),
            LAZY_LOAD_TIMEOUT_MS,
            'firebase',
            { reportFailure: true }
        );
        const pageItems = pageRes?.items && typeof pageRes.items === 'object' ? pageRes.items : {};
        const pageKeys = Array.isArray(pageRes?.orderedKeys) ? pageRes.orderedKeys : Object.keys(pageItems);
        // Skip eagerly fetching full takes on every history page scroll — takes load on-demand when opening Statistics or downloading offline.
        const pageTakes = {};

        state.deletedQuizKeys = state.deletedQuizKeys || JSON.parse(localStorage.getItem('nodal_deleted_quiz_keys') || '{}');
        const currentHistory = { ...(state.quizHistory || {}) };
        let addedCount = 0;

        for (const [k, item] of Object.entries(pageItems)) {
            if (!item || typeof item !== 'object') continue;
            const cTime = Math.max(item.timestamp || 0, item.lastModified || 0, item.config?.lastModified || 0);
            if (state.deletedQuizKeys[k] && cTime <= state.deletedQuizKeys[k]) continue;

            const existing = currentHistory[k];
            const eTime = existing ? Math.max(existing.timestamp || 0, existing.lastModified || 0, existing.config?.lastModified || 0) : -1;
            if (!existing) addedCount++;
            if (!existing || cTime >= eTime) {
                currentHistory[k] = { ...item, syncedAt: item.syncedAt || Date.now() };
            }
        }

        if (Object.keys(pageTakes).length > 0) {
            const localTakesDb = getAllQuizTakesDb() || {};
            const mergedTakesDb = { ...localTakesDb };
            for (const [qKey, cTakes] of Object.entries(pageTakes)) {
                if (state.deletedQuizKeys[qKey]) continue;
                const lTakes = Array.isArray(mergedTakesDb[qKey]) ? mergedTakesDb[qKey] : [];
                const seen = new Set();
                const unique = [];
                for (const t of [...lTakes, ...(Array.isArray(cTakes) ? cTakes : [])]) {
                    if (!t || typeof t !== 'object') continue;
                    const tid = t.id || `take_${t.completedAt || 0}_${t.score || 0}_${t.totalQuestions || 0}`;
                    if (!seen.has(tid)) {
                        seen.add(tid);
                        unique.push(t);
                    }
                }
                if (unique.length > 0) {
                    unique.sort((a, b) => (a.completedAt || 0) - (b.completedAt || 0));
                    unique.forEach((t, idx) => { t.takeNumber = idx + 1; });
                    mergedTakesDb[qKey] = unique;
                }
            }
            persistQuizTakesDb(mergedTakesDb);
        }

        state.quizHistory = currentHistory;
        persistQuizHistoryState();
        const loadedTotal = Object.keys(currentHistory).length;
        if (!pageRes?.hasMore || loadedTotal > (Number(state.cloudHistoryTotalCount) || 0)) {
            saveCloudHistoryTotalCount(
                !pageRes?.hasMore ? loadedTotal : Math.max(loadedTotal, Number(state.cloudHistoryTotalCount) || 0),
                uid
            );
        }

        const hasMore = Boolean(pageRes?.hasMore);
        state.cloudHistoryPaging = {
            cursor: pageRes?.nextCursor || null,
            hasMore,
            loadedCount: (Number(paging.loadedCount) || 0) + pageKeys.length,
            loadingMore: false,
            fullLoaded: !hasMore
        };
        try {
            syncAllActiveOfflineSnapshots();
        } catch {}
        return { addedCount, hasMore };
    } catch (err) {
        console.warn('[HistoryPaging] loadMoreCloudQuizHistory warning:', err);
        state.cloudHistoryPaging = { ...paging, loadingMore: false };
        return { addedCount: 0, hasMore: Boolean(paging.hasMore) };
    }
}

// ==========================================
// QUIZ HISTORY, TAKES & METADATA PERSISTENCE
// ==========================================

export function getCloudHistoryMeta() {
    try {
        const key = constants.CLOUD_HISTORY_META_KEY || 'nodal_cloud_history_meta_v1';
        const raw = localStorage.getItem(key);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return (parsed && typeof parsed === 'object') ? parsed : null;
    } catch {
        return null;
    }
}

export function saveCloudHistoryTotalCount(totalCount, uid = null) {
    const safeCount = Math.max(0, Number(totalCount) || 0);
    state.cloudHistoryTotalCount = safeCount;
    try {
        const key = constants.CLOUD_HISTORY_META_KEY || 'nodal_cloud_history_meta_v1';
        const resolvedUid = uid || state.currentUser?.uid || state.authProvider || null;
        localStorage.setItem(key, JSON.stringify({
            uid: resolvedUid,
            totalCount: safeCount,
            updatedAt: Date.now()
        }));
    } catch {}
    return safeCount;
}

/**
 * Persists quiz history according to session type:
 * - Guest (signed out): full encrypted history in localStorage[DB_NAME].
 * - Cloud account: NEVER persists non-downloaded history to localStorage;
 *   only downloaded quizzes (and unsynced local creations awaiting sync) are saved to disk.
 */
export function persistQuizHistoryState() {
    const historyMap = state.quizHistory || {};
    if (!isCloudSyncEligibleUser()) {
        setEncryptedStorageItem(constants.DB_NAME, historyMap);
        localStorage.setItem(`${constants.DB_NAME}_ts`, Date.now().toString());
        return;
    }

    const downloads = getOfflineDownloads();
    const persistentMap = {};
    for (const [k, quiz] of Object.entries(historyMap)) {
        if (!quiz || typeof quiz !== 'object') continue;
        if (isQuizAvailableOffline(k, downloads).available || !quiz.syncedAt) {
            persistentMap[k] = quiz;
        }
    }
    saveOfflineDownloadedQuizzes(persistentMap);

    // Ensure full cloud history is never persisted in legacy DB_NAME
    try {
        localStorage.removeItem(constants.DB_NAME);
        localStorage.removeItem(`${constants.DB_NAME}_ts`);
    } catch {}
}

export function getAllQuizTakesDb() {
    try {
        if (!isCloudSyncEligibleUser()) {
            const dbKey = constants.QUIZ_ATTEMPTS_DB_KEY || 'nodal_quiz_takes_v1';
            return getEncryptedStorageItem(dbKey, {}) || {};
        }
        if (state.sessionTakes && typeof state.sessionTakes === 'object' && Object.keys(state.sessionTakes).length > 0) {
            return state.sessionTakes;
        }
        const dlTakes = getOfflineDownloadedTakes() || {};
        state.sessionTakes = { ...dlTakes };
        return state.sessionTakes;
    } catch (e) {
        console.warn('Failed to read quiz takes database:', e);
        return {};
    }
}

export function persistQuizTakesDb(takesDb = {}) {
    const safeDb = (takesDb && typeof takesDb === 'object') ? takesDb : {};
    if (!isCloudSyncEligibleUser()) {
        const dbKey = constants.QUIZ_ATTEMPTS_DB_KEY || 'nodal_quiz_takes_v1';
        setEncryptedStorageItem(dbKey, safeDb);
        return;
    }

    state.sessionTakes = safeDb;
    const downloads = getOfflineDownloads();
    const pendingSet = state.pendingTakeSyncKeys instanceof Set ? state.pendingTakeSyncKeys : new Set();
    const persistentTakes = {};
    for (const [k, arr] of Object.entries(safeDb)) {
        if (!Array.isArray(arr) || arr.length === 0) continue;
        if (isQuizAvailableOffline(k, downloads).available || pendingSet.has(k)) {
            persistentTakes[k] = arr;
        }
    }
    saveOfflineDownloadedTakes(persistentTakes);

    try {
        localStorage.removeItem(constants.QUIZ_ATTEMPTS_DB_KEY || 'nodal_quiz_takes_v1');
    } catch {}
}

export function getQuizTakes(quizKey) {
    try {
        const db = getAllQuizTakesDb();
        if (quizKey) {
            return Array.isArray(db[quizKey]) ? db[quizKey] : [];
        }
        return db;
    } catch (e) {
        console.warn('Failed to parse quiz takes from storage:', e);
        return quizKey ? [] : {};
    }
}

function persistPendingTakeSyncKeys() {
    const key = 'nodal_pending_take_sync_keys_v1';
    if (!(state.pendingTakeSyncKeys instanceof Set) || state.pendingTakeSyncKeys.size === 0) {
        try { localStorage.removeItem(key); } catch {}
        return;
    }
    try {
        localStorage.setItem(key, JSON.stringify(Array.from(state.pendingTakeSyncKeys)));
    } catch {}
}

export function saveQuizTake(quizKey, takeData) {
    if (!quizKey || !takeData) return;
    try {
        const db = { ...(getAllQuizTakesDb() || {}) };
        if (!Array.isArray(db[quizKey])) {
            db[quizKey] = [];
        }
        db[quizKey].push(takeData);
        if (!(state.pendingTakeSyncKeys instanceof Set)) {
            state.pendingTakeSyncKeys = new Set();
        }
        state.pendingTakeSyncKeys.add(quizKey);
        persistPendingTakeSyncKeys();
        persistQuizTakesDb(db);
        try {
            syncOfflineDownloadSnapshot(quizKey);
        } catch {}
        if (!isAnyCloudAccountSignedIn() || !isAppOnline()) {

            const quizTitle = state.quizHistory?.[quizKey]?.fileName || state.currentFileName || 'Quiz';
            logAuditEvent('quiz_taken', {
                fileName: quizTitle,
                score: takeData.score,
                total: takeData.totalQuestions || takeData.total || 0,
                provider: getActiveAuthProvider()
            }, { targetId: quizKey }).catch(() => {});
        }
    } catch (e) {
        console.error('Failed to save quiz take:', e);
    }
}

export function deleteQuizTakes(quizKey) {
    if (!quizKey) return;
    try {
        const db = { ...(getAllQuizTakesDb() || {}) };
        if (db[quizKey]) {
            delete db[quizKey];
            persistQuizTakesDb(db);
        }
    } catch (e) {
        console.error('Failed to delete quiz takes:', e);
    }
}

export async function deleteQuizOptimistically(key) {
    if (!key) return;
    const prevQuiz = state.quizHistory?.[key] ? { ...state.quizHistory[key] } : null;
    const prevTakes = getQuizTakes(key);
    const prevTakesCopy = Array.isArray(prevTakes) && prevTakes.length > 0 ? [...prevTakes] : null;
    state.deletedQuizKeys = state.deletedQuizKeys || JSON.parse(localStorage.getItem('nodal_deleted_quiz_keys') || '{}');
    const prevHadDeletedAt = Object.prototype.hasOwnProperty.call(state.deletedQuizKeys, key);
    const prevDeletedAt = prevHadDeletedAt ? state.deletedQuizKeys[key] : null;
    const prevPendingTake = state.pendingTakeSyncKeys instanceof Set && state.pendingTakeSyncKeys.has(key);
    const prevCloudTotal = Number(state.cloudHistoryTotalCount) || 0;

    const dlMap = getOfflineDownloads() || {};
    const dlQuizzes = getOfflineDownloadedQuizzes() || {};
    const dlTakes = getOfflineDownloadedTakes() || {};
    const prevOfflineRecord = dlMap[key] ? { ...dlMap[key] } : null;
    const prevOfflineQuiz = dlQuizzes[key] ? { ...dlQuizzes[key] } : null;
    const prevOfflineTakes = Array.isArray(dlTakes[key]) ? [...dlTakes[key]] : null;

    const title = prevQuiz?.fileName || 'Quiz';
    let breakdownRollback = { removedItems: [], removedBytes: 0 };

    return scheduleOptimisticDelete({
        title,
        itemLabel: 'Quiz',
        durationMs: 5000,
        trackKeys: [`quiz:${key}`],
        restoredSelector: () => `[data-flip-key="${(window.CSS && CSS.escape) ? CSS.escape(String(key)) : String(key)}"]`,
        applyOptimistic: async () => {
            const activeView = getActiveViewId();
            const currentScrollY = window.scrollY || document.documentElement.scrollTop || 0;
            const escapedKey = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
                ? CSS.escape(String(key))
                : String(key).replace(/"/g, '\\"');
            const activeContainerSelector = activeView === 'history-fullscreen'
                ? '#history-full-list'
                : activeView === 'history-search'
                    ? '#history-search-results'
                    : activeView === 'downloads'
                        ? '#downloads-list'
                        : activeView === 'start'
                            ? '#history-list'
                            : null;
            if (activeContainerSelector) {
                const containerEl = document.querySelector(activeContainerSelector);
                const exitingCards = containerEl
                    ? Array.from(containerEl.querySelectorAll(`[data-flip-key="${escapedKey}"]`))
                    : [];
                if (exitingCards.length > 0) {
                    await Promise.all(exitingCards.map((card) => animateCardExit(card)));
                }
            }

            if (state.quizHistory && (key in state.quizHistory)) {
                delete state.quizHistory[key];
            }
            if (state.sessionTakes && (key in state.sessionTakes)) {
                delete state.sessionTakes[key];
            }
            if (isAnyCloudAccountSignedIn()) {
                state.cloudHistoryTotalCount = Math.max(Object.keys(state.quizHistory || {}).length, Math.max(0, prevCloudTotal - 1));
            }
            if (state.pendingTakeSyncKeys instanceof Set) {
                state.pendingTakeSyncKeys.delete(key);
            }

            try {
                const { removeStorageBreakdownItemsLocally } = await import('../storageBreakdown.js');
                breakdownRollback = removeStorageBreakdownItemsLocally((it) => {
                    if (it?.category !== 'quiz' && it?.category !== 'takes') return false;
                    return it.quizKey === key || it.id === `quizzes/${key}` || it.id === `takes/${key}`;
                });
            } catch {}
            if (breakdownRollback.removedBytes > 0) {
                adjustOptimisticServerQuotaStorage(-breakdownRollback.removedBytes, -1);
            } else if (isAnyCloudAccountSignedIn() && state.serverQuota?.storage) {
                adjustOptimisticServerQuotaStorage(0, -1);
            }

            cloudSyncBridges.refreshHistory({
                flipContainers: activeView === 'start',
                skipFullHistorySync: activeView === 'history-fullscreen'
            });
            if (activeView === 'history-fullscreen') {
                await import('../quiz/quizHistory.js')
                    .then(({ showAllHistoryFullScreen }) => showAllHistoryFullScreen(false, {
                        resetPagination: false,
                        preserveExisting: true,
                        restoreScrollY: currentScrollY,
                        animateFlip: true,
                        skipShowView: true
                    }))
                    .catch(() => {});
            } else if (activeView === 'history-search') {
                await import('../quiz/quizHistorySearch.js')
                    .then(({ renderHistorySearchResults }) => renderHistorySearchResults())
                    .catch(() => {});
            } else if (activeView === 'downloads') {
                await import('../quiz/quizOffline.js')
                    .then(({ renderDownloadsView }) => renderDownloadsView(false, {
                        restoreScrollY: currentScrollY,
                        animateFlip: true,
                        skipShowView: true
                    }))
                    .catch(() => {});
            }
        },
        commit: async () => {
            const provider = getActiveAuthProvider();
            const eligibleForCloud = provider === 'firebase' && !isAnonymousSession();
            if (eligibleForCloud && !isAppOnline()) {

                throw new Error('Offline — unable to delete quiz from cloud.');
            }

            deleteQuizTakes(key);
            state.deletedQuizKeys[key] = Date.now();
            try {
                localStorage.setItem('nodal_deleted_quiz_keys', JSON.stringify(state.deletedQuizKeys));
            } catch {}
            if (isAnyCloudAccountSignedIn()) {
                const nextTotal = Math.max(Object.keys(state.quizHistory || {}).length, Math.max(0, prevCloudTotal - 1));
                saveCloudHistoryTotalCount(nextTotal);
            }
            persistPendingTakeSyncKeys();

            const curDlMap = getOfflineDownloads() || {};
            if (curDlMap[key]) {
                curDlMap[key] = { quizKey: key, isOptedOut: true, expiresAt: 0 };
                saveOfflineDownloads(curDlMap);
            }
            const curDlQuizzes = getOfflineDownloadedQuizzes() || {};
            if (curDlQuizzes[key]) {
                delete curDlQuizzes[key];
                saveOfflineDownloadedQuizzes(curDlQuizzes);
            }
            const curDlTakes = getOfflineDownloadedTakes() || {};
            if (curDlTakes[key]) {
                delete curDlTakes[key];
                saveOfflineDownloadedTakes(curDlTakes);
            }
            persistQuizHistoryState();
            removeQuizFromOffline(key).catch(() => {});

            if (eligibleForCloud) {
                const currentUser = state.currentUser?.uid ? state.currentUser : await firebaseAdapter.getCurrentUser();
                if (!currentUser || currentUser.isAnonymous === true || !currentUser.uid) {
                    return;
                }
                const uid = currentUser.uid;
                await withTimeout(firebaseAdapter.deleteQuiz(uid, key), 15000, 'firebase', { reportFailure: false });
                if (prevQuiz?.share?.shareId && (prevQuiz.share.provider === 'firebase' || !String(prevQuiz.share.shareId).endsWith('.json'))) {
                    await firebaseAdapter.deleteSharedQuiz(prevQuiz.share.shareId).catch(() => {});
                }
                if (state.deletedQuizKeys && (key in state.deletedQuizKeys)) {
                    delete state.deletedQuizKeys[key];
                    try {
                        if (Object.keys(state.deletedQuizKeys).length > 0) {
                            localStorage.setItem('nodal_deleted_quiz_keys', JSON.stringify(state.deletedQuizKeys));
                        } else {
                            localStorage.removeItem('nodal_deleted_quiz_keys');
                        }
                    } catch {}
                }
                refreshCloudStorageQuotaUI();
            } else {
                logAuditEvent('quiz_deleted', {
                    fileName: title,
                    provider: 'guest'
                }, { targetId: key }).catch(() => {});
            }
        },
        rollback: async () => {
            if (prevQuiz) {
                state.quizHistory = state.quizHistory || {};
                state.quizHistory[key] = prevQuiz;
            }
            if (prevTakesCopy) {
                const takesDb = { ...(getAllQuizTakesDb() || {}) };
                takesDb[key] = prevTakesCopy;
                persistQuizTakesDb(takesDb);
            }
            if (state.deletedQuizKeys) {
                if (prevHadDeletedAt) {
                    state.deletedQuizKeys[key] = prevDeletedAt;
                } else {
                    delete state.deletedQuizKeys[key];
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
            if (prevPendingTake) {
                if (!(state.pendingTakeSyncKeys instanceof Set)) {
                    state.pendingTakeSyncKeys = new Set();
                }
                state.pendingTakeSyncKeys.add(key);
                persistPendingTakeSyncKeys();
            }
            if (prevOfflineRecord) {
                const curDlMap = getOfflineDownloads() || {};
                curDlMap[key] = prevOfflineRecord;
                saveOfflineDownloads(curDlMap);
            }
            if (prevOfflineQuiz) {
                const curDlQ = getOfflineDownloadedQuizzes() || {};
                curDlQ[key] = prevOfflineQuiz;
                saveOfflineDownloadedQuizzes(curDlQ);
            }
            if (prevOfflineTakes) {
                const curDlT = getOfflineDownloadedTakes() || {};
                curDlT[key] = prevOfflineTakes;
                saveOfflineDownloadedTakes(curDlT);
            }
            persistQuizHistoryState();

            if (breakdownRollback.removedItems.length > 0) {
                try {
                    const { restoreStorageBreakdownItemsLocally } = await import('../storageBreakdown.js');
                    restoreStorageBreakdownItemsLocally(breakdownRollback.removedItems);
                } catch {}
            }
            if (breakdownRollback.removedBytes > 0) {
                adjustOptimisticServerQuotaStorage(breakdownRollback.removedBytes, 1);
            } else if (isAnyCloudAccountSignedIn() && state.serverQuota?.storage) {
                adjustOptimisticServerQuotaStorage(0, 1);
            }

            const activeView = getActiveViewId();
            const currentScrollY = window.scrollY || document.documentElement.scrollTop || 0;
            cloudSyncBridges.refreshHistory({
                flipContainers: activeView === 'start',
                skipFullHistorySync: activeView === 'history-fullscreen',
                restoredKey: activeView === 'start' ? key : null
            });
            if (activeView === 'history-fullscreen') {
                await import('../quiz/quizHistory.js')
                    .then(({ showAllHistoryFullScreen }) => showAllHistoryFullScreen(false, {
                        resetPagination: false,
                        preserveExisting: true,
                        restoreScrollY: currentScrollY,
                        animateFlip: true,
                        restoredKey: key,
                        skipShowView: true
                    }))
                    .catch(() => {});
            } else if (activeView === 'history-search') {
                await import('../quiz/quizHistorySearch.js')
                    .then(({ renderHistorySearchResults }) => {
                        renderHistorySearchResults();
                        const escapedKey = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
                            ? CSS.escape(String(key))
                            : String(key).replace(/"/g, '\\"');
                        const restoredEl = document.querySelector(`#history-search-results [data-flip-key="${escapedKey}"]`);
                        if (restoredEl) animateCardEnter(restoredEl);
                    })
                    .catch(() => {});
            } else if (activeView === 'downloads') {
                await import('../quiz/quizOffline.js')
                    .then(({ renderDownloadsView }) => renderDownloadsView(false, {
                        restoreScrollY: currentScrollY,
                        animateFlip: true,
                        restoredKey: key,
                        skipShowView: true
                    }))
                    .catch(() => {});
            }
        }
    });
}

export async function deleteQuizPermanently(key) {
    if (!key) return;
    deleteQuizTakes(key);
    const quiz = state.quizHistory[key];
    state.deletedQuizKeys = state.deletedQuizKeys || JSON.parse(localStorage.getItem('nodal_deleted_quiz_keys') || '{}');
    state.deletedQuizKeys[key] = Date.now();
    localStorage.setItem('nodal_deleted_quiz_keys', JSON.stringify(state.deletedQuizKeys));

    if (quiz && quiz.share && quiz.share.shareId) {
        if (quiz.share.provider === 'firebase' || (getActiveAuthProvider() === 'firebase' && !isAnonymousSession() && !String(quiz.share.shareId).endsWith('.json'))) {
            try {
                await firebaseAdapter.deleteSharedQuiz(quiz.share.shareId);
            } catch (e) {
                console.warn('Failed to delete Firestore shared quiz during permanent deletion:', e);
            }
        }
    }

    delete state.quizHistory[key];
    if (isAnyCloudAccountSignedIn()) {
        const currentTotal = Number(state.cloudHistoryTotalCount) || 0;
        const nextTotal = Math.max(Object.keys(state.quizHistory).length, Math.max(0, currentTotal - 1));
        saveCloudHistoryTotalCount(nextTotal);
    }
    if (state.pendingTakeSyncKeys instanceof Set) {
        state.pendingTakeSyncKeys.delete(key);
        persistPendingTakeSyncKeys();
    }
    try {
        await removeQuizFromOffline(key);
    } catch {}
    persistQuizHistoryState();
    cloudSyncBridges.refreshHistory();

    await syncHistoryWithCloud();
    if (!isAnyCloudAccountSignedIn() || !isAppOnline()) {

        logAuditEvent('quiz_deleted', {
            fileName: quiz?.fileName || key,
            provider: getActiveAuthProvider()
        }, { targetId: key }).catch(() => {});
    }
}

export function getQuizDB() {
    try {
        if (isCloudSyncEligibleUser()) {
            return { ...(getOfflineDownloadedQuizzes() || {}), ...(state.quizHistory || {}) };
        }
        return getEncryptedStorageItem(DB_NAME, {});
    } catch (e) {
        console.error('Read DB fail', e);
        return {};
    }
}

export function saveQuizToDB(key, data) {
    try {
        if (!isStorageCacheAllowed()) {
            ensureStorageCacheAllowed('save quizzes');
            return false;
        }

        const existingQuiz = state.quizHistory[key] || {};
        let finalName = (data.fileName && data.fileName.trim()) || existingQuiz.fileName || state.currentFileName || 'Untitled Quiz';
        const existingEntries = Object.entries(state.quizHistory);
        let counter = 2;
        const baseName = finalName.replace(/\.[^/.]+$/, '');

        while (existingEntries.some(([k, v]) => k !== key && v.fileName === finalName)) {
            finalName = `${counter} ${baseName}`;
            counter++;
        }

        const candidateEntry = {
            ...existingQuiz,
            questions: data.questions,
            fileName: finalName,
            config: data.config,
            timestamp: Date.now(),
            ...(data.sourceShareId ? { sourceShareId: data.sourceShareId } : {}),
            ...(data.sourceShareUrl ? { sourceShareUrl: data.sourceShareUrl } : {}),
            ...(data.share ? { share: data.share } : {}),
            ...(data.syncedAt ? { syncedAt: data.syncedAt } : (existingQuiz.syncedAt ? { syncedAt: existingQuiz.syncedAt } : {}))
        };

        const storageQuota = checkStorageQuota(candidateEntry, key);
        if (!storageQuota.allowed) {
            showQuotaReachedModal('storage', storageQuota);
            return false;
        }

        const isNewQuiz = !(key in (state.quizHistory || {}));

        // MERGE: Keep old 'share' data, source share info, and update the rest
        state.quizHistory[key] = candidateEntry;

        if (isNewQuiz && isAnyCloudAccountSignedIn()) {
            try {
                registerAutoOfflineDownload(key);
            } catch {}
            const nextCount = Math.max(
                Object.keys(state.quizHistory).length,
                (Number(state.cloudHistoryTotalCount) || 0) + 1
            );
            saveCloudHistoryTotalCount(nextCount);
        } else {
            try {
                syncOfflineDownloadSnapshot(key);
            } catch {}
        }

        persistQuizHistoryState();

        refreshCloudStorageQuotaUI();
        syncHistoryWithCloud();
        if (!isAnyCloudAccountSignedIn() || !isAppOnline()) {

            logAuditEvent(isNewQuiz ? 'quiz_created' : 'quiz_modified', {
                fileName: finalName,
                questionCount: Array.isArray(candidateEntry.questions) ? candidateEntry.questions.length : 0,
                provider: getActiveAuthProvider()
            }, { targetId: key }).catch(() => {});
        }
        return true;
    } catch (e) {
        console.error('Save DB fail', e);
        elements.statusMessage.textContent = 'Err saving history.';
        return false;
    }
}

/**
 * Checks whether a quiz is confirmed synced to Nodal Cloud.
 * @param {object} data - Quiz entity
 * @returns {boolean} True if confirmed synced to cloud, false otherwise
 */
export function isQuizSyncedToCloud(data) {
    if (!data || typeof data !== 'object') return false;
    if (!isCloudSyncEligibleUser()) {
        return false;
    }
    const modTime = Math.max(data.timestamp || 0, data.lastModified || 0, data.config?.lastModified || 0);
    return Boolean(data.syncedAt && data.syncedAt >= modTime);
}

export async function cleanupExpiredSharedQuizzes() {
    if (!state.quizHistory || typeof state.quizHistory !== 'object') return;

    let hasExpired = false;
    const now = Date.now();
    const deletePromises = [];

    for (const [key, quiz] of Object.entries(state.quizHistory)) {
        if (quiz && quiz.share && quiz.share.isShared && quiz.share.expiryTimestamp && quiz.share.expiryTimestamp <= now) {
            hasExpired = true;
            const shareIdToDelete = quiz.share.shareId;
            const shareProvider = quiz.share.provider || 'firebase';

            quiz.share = { isShared: false };
            quiz.timestamp = now;

            if (getActiveAuthProvider() === 'firebase' && !isAnonymousSession() && shareProvider === 'firebase' && shareIdToDelete && isAppOnline()) {
                deletePromises.push(
                    firebaseAdapter.deleteSharedQuiz(shareIdToDelete).catch((delErr) => {
                        console.warn(`[Cleanup] Failed to delete expired Firestore share ${shareIdToDelete}:`, delErr);
                    })
                );
            }
        }
    }

    if (hasExpired) {
        try {
            persistQuizHistoryState();
        } catch (storageErr) {
            console.warn('[Cleanup] Failed to persist expired quiz state:', storageErr);
        }

        cloudSyncBridges.refreshHistory();

        if (deletePromises.length > 0) {
            Promise.all(deletePromises).catch(() => {});
        }
        if (getActiveAuthProvider() !== 'guest' && !isAnonymousSession() && isAppOnline()) {
            syncHistoryWithCloud().catch(() => {});
        }
    }
}
