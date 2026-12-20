import { elements, state, constants } from '../state.js';
import { attachBottomSheetGestures } from '../bottomSheet.js';
import { isAnyCloudAccountSignedIn, getActiveAuthProvider } from '../authProvider.js';
import { getEncryptedStorageItem, setEncryptedStorageItem } from './quizCrypto.js';
import { firebaseAdapter } from '../adapters/firebaseAdapter.js';
import { isAppOnline, isR2Degraded, withTimeout, LAZY_LOAD_TIMEOUT_MS } from '../networkStatus.js';
import {
    showView,
    showToast,
    customAlert,
    customConfirm,
    formatTime,
    getQuizTakes,
    getAllQuizTakesDb,
    persistQuizHistoryState,
    persistQuizTakesDb,
    isStorageCacheAllowed,
    setupScrollReactiveHeader,
    pushSubState,
    replaceSubState,
    clearSubState,
    openModalWithAnimation,
    closeModalWithAnimation,
    isModalBackdropClick,
    openHistoryActionsModal,
    getQuizTypeLabel,
    formatQuizMetadata,
    initMetadataAutoScroll,
    getActiveViewId,
    openAccountAsModal,
    refreshHistory,
    syncHistoryWithCloud,
    escapeHtml
} from '../helpers.js';
import { handleHistoryClick } from './quizHistory.js';
import { logAuditEvent } from '../auditLogger.js';
import { scheduleOptimisticDelete } from '../deleteNotification.js';
import { captureFlipPositions, playFlipAnimations, animateCardExit, animateCardEnter, pulseRestoredItem } from '../helpers/uiMotion.js';

/**
 * Checks if the current user is signed into any cloud provider (Nodal Account).
 * @returns {boolean}
 */
export function isCloudAccountSignedIn() {
    return isAnyCloudAccountSignedIn();
}

/**
 * Legacy-named alias retained for compatibility across modules; returns true for
 * any cloud-synced account (Nodal Account).
 * @returns {boolean}
 */
export function isCloudSignedIn() {
    return isCloudAccountSignedIn();
}

/**
 * Retrieves the offline downloads registry from localStorage.
 * @returns {Record<string, { quizKey: string, fileName: string, downloadedAt: number, expiresAt: number, sizeBytes: number, isManual: boolean, isOptedOut?: boolean }>}
 */
export function getOfflineDownloads() {
    try {
        const dbKey = constants.OFFLINE_DOWNLOADS_DB_KEY || 'nodal_offline_downloads_v1';
        return getEncryptedStorageItem(dbKey, {});
    } catch (e) {
        console.error('[QuizOffline] Failed to parse offline downloads:', e);
        return {};
    }
}

/**
 * Persists the offline downloads registry to localStorage.
 * @param {Record<string, any>} downloads
 */
export function saveOfflineDownloads(downloads) {
    try {
        const dbKey = constants.OFFLINE_DOWNLOADS_DB_KEY || 'nodal_offline_downloads_v1';
        const safeMap = (downloads && typeof downloads === 'object') ? downloads : {};
        if (Object.keys(safeMap).length === 0) {
            localStorage.removeItem(dbKey);
            return;
        }
        setEncryptedStorageItem(dbKey, safeMap);
    } catch (e) {
        console.error('[QuizOffline] Failed to save offline downloads:', e);
    }
}

/**
 * Retrieves persistently stored downloaded quiz payloads (for cloud-synced accounts).
 * @returns {Record<string, any>}
 */
export function getOfflineDownloadedQuizzes() {
    try {
        const dbKey = constants.OFFLINE_DOWNLOADED_QUIZZES_KEY || 'nodal_offline_downloaded_quizzes_v1';
        return getEncryptedStorageItem(dbKey, {});
    } catch (e) {
        console.error('[QuizOffline] Failed to parse downloaded quizzes:', e);
        return {};
    }
}

/**
 * Persists downloaded quiz payloads to localStorage (omits key when empty).
 * @param {Record<string, any>} quizzesMap
 */
export function saveOfflineDownloadedQuizzes(quizzesMap) {
    try {
        const dbKey = constants.OFFLINE_DOWNLOADED_QUIZZES_KEY || 'nodal_offline_downloaded_quizzes_v1';
        const safeMap = (quizzesMap && typeof quizzesMap === 'object') ? quizzesMap : {};
        if (Object.keys(safeMap).length === 0) {
            localStorage.removeItem(dbKey);
            return;
        }
        setEncryptedStorageItem(dbKey, safeMap);
    } catch (e) {
        console.error('[QuizOffline] Failed to save downloaded quizzes:', e);
    }
}

/**
 * Retrieves persistently stored takes belonging to downloaded quizzes.
 * @returns {Record<string, Array>}
 */
export function getOfflineDownloadedTakes() {
    try {
        const dbKey = constants.OFFLINE_DOWNLOADED_TAKES_KEY || 'nodal_offline_downloaded_takes_v1';
        return getEncryptedStorageItem(dbKey, {});
    } catch (e) {
        console.error('[QuizOffline] Failed to parse downloaded takes:', e);
        return {};
    }
}

/**
 * Persists takes belonging to downloaded quizzes to localStorage (omits key when empty).
 * @param {Record<string, Array>} takesMap
 */
export function saveOfflineDownloadedTakes(takesMap) {
    try {
        const dbKey = constants.OFFLINE_DOWNLOADED_TAKES_KEY || 'nodal_offline_downloaded_takes_v1';
        const safeMap = (takesMap && typeof takesMap === 'object') ? takesMap : {};
        if (Object.keys(safeMap).length === 0) {
            localStorage.removeItem(dbKey);
            return;
        }
        setEncryptedStorageItem(dbKey, safeMap);
    } catch (e) {
        console.error('[QuizOffline] Failed to save downloaded takes:', e);
    }
}

/**
 * Formats a byte number to a human-readable KB or MB string.
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 KB';
    const kb = bytes / 1024;
    if (kb < 1024) {
        return `${kb.toFixed(1)} KB`;
    }
    const mb = kb / 1024;
    return `${mb.toFixed(2)} MB`;
}

/**
 * Calculates the exact storage consumption in bytes for a quiz and its statistics takes.
 * @param {string} quizKey
 * @param {Array|Record<string, Array>} [cachedTakes=null] - Optional pre-fetched takes array or takes database to prevent redundant decryptions
 * @returns {{ totalBytes: number, quizBytes: number, takesBytes: number, totalFormatted: string, quizFormatted: string, takesFormatted: string }}
 */
export function calculateQuizStorageBytes(quizKey, cachedTakes = null) {
    const quiz = (state.quizHistory && state.quizHistory[quizKey]) || (getOfflineDownloadedQuizzes()?.[quizKey]) || {};
    const takes = cachedTakes !== null
        ? (Array.isArray(cachedTakes) ? cachedTakes : (cachedTakes[quizKey] || []))
        : (getQuizTakes(quizKey) || []);

    const quizStr = JSON.stringify(quiz);
    const takesStr = JSON.stringify(takes);

    const encoder = new TextEncoder();
    const quizBytes = encoder.encode(quizStr).length;
    const takesBytes = encoder.encode(takesStr).length;
    const totalBytes = quizBytes + takesBytes;

    return {
        totalBytes,
        quizBytes,
        takesBytes,
        totalFormatted: formatBytes(totalBytes),
        quizFormatted: formatBytes(quizBytes),
        takesFormatted: formatBytes(takesBytes)
    };
}

/**
 * Formats remaining milliseconds into human-readable duration (e.g., '6 days', '14 hours').
 * @param {number} ms
 * @returns {string}
 */
export function formatTimeLeft(ms) {
    if (ms <= 0) return 'Expired';
    const days = Math.floor(ms / (24 * 60 * 60 * 1000));
    const hours = Math.floor((ms % (24 * 60 * 60 * 1000)) / (60 * 60 * 1000));
    const minutes = Math.floor((ms % (60 * 60 * 1000)) / (60 * 1000));

    if (days > 1) {
        return `${days} days`;
    } else if (days === 1) {
        return hours > 0 ? `1 day ${hours}h` : '1 day';
    } else if (hours > 0) {
        return `${hours}h ${minutes}m`;
    } else {
        return `${Math.max(1, minutes)}m`;
    }
}

/**
 * Checks whether a quiz is available for offline usage based on the 1-week retention policy.
 * - Manual download active (expires 7 days from download)
 * - Auto-offline active (created/imported < 7 days ago and not opted out)
 * @param {string} quizKey
 * @param {Record<string, any>} [cachedDownloads=null] - Optional pre-fetched downloads registry to prevent repeated decryptions
 * @returns {{ available: boolean, isManual?: boolean, isAuto?: boolean, expiresAt?: number, downloadedAt?: number, remainingMs?: number, formattedTimeLeft?: string, sizeBytes?: number }}
 */
export function isQuizAvailableOffline(quizKey, cachedDownloads = null) {
    if (!quizKey || !isCloudSignedIn()) return { available: false, remainingMs: 0 };

    const downloads = cachedDownloads || getOfflineDownloads();
    const record = downloads[quizKey];
    const now = Date.now();

    // Explicit opt-out flag (user manually clicked remove on an auto-offline quiz)
    if (record && record.isOptedOut) {
        return { available: false, remainingMs: 0 };
    }

    // 1. Check if an active download record exists (manual or Option B device auto-download)
    if (record && record.expiresAt && record.expiresAt > now && !record.isOptedOut) {
        const remainingMs = record.expiresAt - now;
        return {
            available: true,
            isManual: record.isManual !== false,
            isAuto: record.isManual === false,
            expiresAt: record.expiresAt,
            downloadedAt: record.downloadedAt,
            remainingMs,
            formattedTimeLeft: formatTimeLeft(remainingMs),
            sizeBytes: record.sizeBytes || 0
        };
    }

    return { available: false, remainingMs: 0 };
}

/**
 * Prunes expired offline downloads according to the 1-week retention rule.
 * @returns {string[]} List of quiz keys whose offline access has expired
 */
export function pruneExpiredOfflineDownloads() {
    const downloads = getOfflineDownloads();
    const now = Date.now();
    let modified = false;
    const expiredKeys = [];

    for (const [key, record] of Object.entries(downloads)) {
        if (record.expiresAt && record.expiresAt <= now) {
            delete downloads[key];
            expiredKeys.push(key);
            modified = true;
        }
    }

    if (modified) {
        saveOfflineDownloads(downloads);
        const dlQuizzes = getOfflineDownloadedQuizzes();
        const dlTakes = getOfflineDownloadedTakes();
        const pendingSet = state.pendingTakeSyncKeys instanceof Set ? state.pendingTakeSyncKeys : new Set();
        let payloadsChanged = false;
        let takesChanged = false;
        for (const k of expiredKeys) {
            if (dlQuizzes[k] && dlQuizzes[k].syncedAt) {
                delete dlQuizzes[k];
                payloadsChanged = true;
            }
            if (dlTakes[k] && !pendingSet.has(k)) {
                delete dlTakes[k];
                takesChanged = true;
            }
        }
        if (payloadsChanged) saveOfflineDownloadedQuizzes(dlQuizzes);
        if (takesChanged) saveOfflineDownloadedTakes(dlTakes);
        if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
            navigator.serviceWorker.controller.postMessage({
                type: 'PRUNE_EXPIRED_QUIZZES',
                expiredKeys
            });
        }
    }

    return expiredKeys;
}

function writeQuizToPersistentOfflineStores(quizKey, quiz, takes, record) {
    const downloads = getOfflineDownloads();
    downloads[quizKey] = record;
    saveOfflineDownloads(downloads);

    const dlQuizzes = getOfflineDownloadedQuizzes();
    dlQuizzes[quizKey] = quiz;
    saveOfflineDownloadedQuizzes(dlQuizzes);

    const dlTakes = getOfflineDownloadedTakes();
    if (Array.isArray(takes) && takes.length > 0) {
        dlTakes[quizKey] = takes;
    } else {
        delete dlTakes[quizKey];
    }
    saveOfflineDownloadedTakes(dlTakes);

    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({
            type: 'CACHE_OFFLINE_QUIZ',
            quizKey,
            quizData: quiz,
            takesData: takes,
            expiresAt: record.expiresAt
        });
    }
}

/**
 * Option B: Automatically runs newly created/imported quizzes on this device
 * through the real offline download store for 7 days without UI blocking.
 * @param {string} quizKey
 * @returns {boolean}
 */
export function registerAutoOfflineDownload(quizKey) {
    if (!quizKey || !isCloudSignedIn()) return false;
    try {
        if (!isStorageCacheAllowed()) return false;
    } catch {
        return false;
    }
    const downloads = getOfflineDownloads();
    const existing = downloads[quizKey];
    const now = Date.now();
    if (existing && (existing.isOptedOut || (existing.expiresAt && existing.expiresAt > now))) {
        return false;
    }
    const quiz = state.quizHistory && state.quizHistory[quizKey];
    if (!quiz) return false;

    const takes = getQuizTakes(quizKey) || [];
    const storageInfo = calculateQuizStorageBytes(quizKey, takes);
    const expiryMs = constants.OFFLINE_EXPIRATION_MS || (7 * 24 * 60 * 60 * 1000);
    const record = {
        quizKey,
        fileName: quiz.fileName || 'Untitled Quiz',
        downloadedAt: now,
        expiresAt: now + expiryMs,
        sizeBytes: storageInfo.totalBytes,
        isManual: false,
        isOptedOut: false
    };
    writeQuizToPersistentOfflineStores(quizKey, quiz, takes, record);
    return true;
}

/**
 * Downloads a quiz and its statistics for 1 week of offline use.
 * @param {string} quizKey
 * @param {(progress: number) => void} [onProgress]
 * @returns {Promise<{ quizKey: string, expiresAt: number, sizeBytes: number }>}
 */
export async function downloadQuizForOffline(quizKey, onProgress, { auditAction = 'offline_quiz_downloaded' } = {}) {
    if (!isCloudSignedIn()) {
        showToast('Offline downloading is not available when signed out. Your quizzes are already stored locally.', 4000, 'info');
        throw new Error('Offline downloading is disabled for signed-out accounts.');
    }

    const { ensureStorageCacheAllowed } = await import('../helpers.js');
    if (!(await ensureStorageCacheAllowed('download quizzes for offline use'))) {
        throw new Error('Storage caching is disabled in Cookie Settings.');
    }

    let quiz = state.quizHistory && state.quizHistory[quizKey];
    if (!quiz) throw new Error('Quiz not found in history');

    const setProg = (p) => {
        if (onProgress) onProgress(p);
        if (elements.offlineModalProgressBar) {
            elements.offlineModalProgressBar.style.width = `${p}%`;
        }
    };

    setProg(15);

    // 1. Hydrate full quiz payload from R2 if this quiz was archived (>30 days)
    const quizNeedsR2 = (!Array.isArray(quiz.questions) || quiz.questions.length === 0)
        && Boolean(quiz.archivedToR2 || quiz.r2Key);
    if (quizNeedsR2) {
        if (!isAppOnline()) {
            throw new Error('An internet connection is required to download an archived quiz for offline use.');
        }
        try {
            const fullQuiz = await withTimeout(
                firebaseAdapter.hydrateArchivedSoloQuiz(quizKey),
                LAZY_LOAD_TIMEOUT_MS,
                'r2',
                { reportFailure: false }
            );
            if (fullQuiz && Array.isArray(fullQuiz.questions) && fullQuiz.questions.length > 0) {
                quiz = { ...quiz, ...fullQuiz };
                state.quizHistory[quizKey] = quiz;
                persistQuizHistoryState();
            }
        } catch {
            throw new Error(
                isR2Degraded()
                    ? 'Archive storage is temporarily unreachable — cannot download this archived quiz right now.'
                    : 'Failed to download archived quiz questions from cloud.'
            );
        }
    }

    setProg(40);

    // 2. Fetch and hydrate ALL solo review takes (Firestore hot + any >30d R2 archived takes)
    let takes = Array.isArray(getQuizTakes(quizKey)) ? [...getQuizTakes(quizKey)] : [];
    const uid = state.currentUser?.uid || null;
    if (uid && isAppOnline() && getActiveAuthProvider() === 'firebase') {
        try {
            const remoteTakesMap = await withTimeout(
                firebaseAdapter.loadTakesForKeys(uid, [quizKey]),
                LAZY_LOAD_TIMEOUT_MS,
                'firebase',
                { reportFailure: false }
            ).catch(() => ({}));
            const remoteTakes = Array.isArray(remoteTakesMap?.[quizKey]) ? remoteTakesMap[quizKey] : [];
            if (remoteTakes.length > 0) {
                const mergedById = new Map();
                for (const t of [...takes, ...remoteTakes]) {
                    if (!t || typeof t !== 'object') continue;
                    const tid = String(t.id || `take_${t.completedAt || t.timestamp || 0}_${t.score || 0}`);
                    const prev = mergedById.get(tid);
                    // Prefer whichever copy has full userAnswers
                    if (!prev || (!Array.isArray(prev.userAnswers) && Array.isArray(t.userAnswers))) {
                        mergedById.set(tid, t);
                    }
                }
                takes = Array.from(mergedById.values())
                    .sort((a, b) => (Number(a.completedAt || a.timestamp) || 0) - (Number(b.completedAt || b.timestamp) || 0));
                takes.forEach((t, idx) => { t.takeNumber = idx + 1; });
            }
        } catch {}

        setProg(65);

        // Hydrate any >30-day R2-archived solo review takes grouped by r2Key
        const archivedR2Keys = Array.from(new Set(
            takes
                .filter((t) => Boolean(t?.archivedToR2 || t?.r2Key) && (!Array.isArray(t.userAnswers) || t.userAnswers.length === 0))
                .map((t) => String(t.r2Key || '').trim())
                .filter(Boolean)
        ));
        if (archivedR2Keys.length > 0) {
            const hydratedTakeById = new Map();
            let anyTakeArchiveFailed = false;
            for (const r2Key of archivedR2Keys) {
                try {
                    const archivedItems = await withTimeout(
                        firebaseAdapter.hydrateArchivedSoloTakes(quizKey, { r2Key }),
                        LAZY_LOAD_TIMEOUT_MS,
                        'r2',
                        { reportFailure: false }
                    );
                    if (Array.isArray(archivedItems)) {
                        archivedItems.forEach((item) => {
                            if (item?.id) hydratedTakeById.set(String(item.id), item);
                        });
                    }
                } catch {
                    anyTakeArchiveFailed = true;
                }
            }
            if (hydratedTakeById.size > 0) {
                takes = takes.map((t) => {
                    const full = t?.id ? hydratedTakeById.get(String(t.id)) : null;
                    return full ? { ...t, ...full, archivedToR2: false } : t;
                });
            }
            if (anyTakeArchiveFailed) {
                showToast('Quiz saved offline, but some older archived (>30d) review takes could not be fetched while archive storage is unreachable.', 4500, 'warning');
            }
        }
    }

    // Ensure offline review takes always carry questions context for full standalone offline review
    const quizQuestions = Array.isArray(quiz.questions) ? quiz.questions : [];
    if (takes.length > 0) {
        takes = takes.map((t) => (
            quizQuestions.length > 0 && (!Array.isArray(t.questions) || t.questions.length === 0)
                ? { ...t, questions: quizQuestions }
                : t
        ));
        const allTakesDb = getAllQuizTakesDb() || {};
        allTakesDb[quizKey] = takes;
        persistQuizTakesDb(allTakesDb);
    }

    setProg(88);
    const storageInfo = calculateQuizStorageBytes(quizKey, takes);

    const now = Date.now();
    const expiryMs = constants.OFFLINE_EXPIRATION_MS || (7 * 24 * 60 * 60 * 1000);
    const expiresAt = now + expiryMs;

    const record = {
        quizKey,
        fileName: quiz.fileName || 'Untitled Quiz',
        downloadedAt: now,
        expiresAt,
        sizeBytes: storageInfo.totalBytes,
        takesCount: takes.length,
        isManual: true,
        isOptedOut: false
    };

    writeQuizToPersistentOfflineStores(quizKey, quiz, takes, record);

    setProg(100);
    await new Promise((r) => setTimeout(r, 80));

    logAuditEvent(auditAction, {
        fileName: quiz.fileName || 'Untitled Quiz',
        sizeBytes: storageInfo.totalBytes,
        takesCount: takes.length
    }, { targetId: quizKey }).catch(() => {});

    return record;
}

/**
 * Removes a quiz and its cached statistics from offline storage.
 * @param {string} quizKey
 */
export async function removeQuizFromOffline(quizKey) {
    const downloads = getOfflineDownloads();
    const wasActive = Boolean(downloads[quizKey] && !downloads[quizKey].isOptedOut);
    const removedTitle = downloads[quizKey]?.fileName || state.quizHistory?.[quizKey]?.fileName || quizKey;
    // Mark opted-out so auto 7-day window doesn't immediately bring it back
    downloads[quizKey] = {
        quizKey,
        isOptedOut: true,
        expiresAt: 0
    };
    saveOfflineDownloads(downloads);
    if (wasActive) {
        logAuditEvent('offline_quiz_removed', { fileName: removedTitle }, { targetId: quizKey }).catch(() => {});
    }

    const dlQuizzes = getOfflineDownloadedQuizzes();
    if (dlQuizzes[quizKey] && dlQuizzes[quizKey].syncedAt) {
        delete dlQuizzes[quizKey];
        saveOfflineDownloadedQuizzes(dlQuizzes);
    }
    const dlTakes = getOfflineDownloadedTakes();
    const pendingSet = state.pendingTakeSyncKeys instanceof Set ? state.pendingTakeSyncKeys : new Set();
    if (dlTakes[quizKey] && !pendingSet.has(quizKey)) {
        delete dlTakes[quizKey];
        saveOfflineDownloadedTakes(dlTakes);
    }

    // Notify Service Worker to purge synthetic offline responses
    if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({
            type: 'REMOVE_OFFLINE_QUIZ',
            quizKey
        });
    }
}

/**
 * Keeps an active offline download's local metadata and Service Worker cache synchronized
 * with the latest quiz edits and completed takes without extending its expiration timer.
 * @param {string} quizKey
 * @returns {boolean}
 */
export function syncOfflineDownloadSnapshot(quizKey) {
    if (!quizKey || !isCloudSignedIn()) return false;
    const downloads = getOfflineDownloads();
    const record = downloads[quizKey];
    const now = Date.now();
    const hasActiveManual = Boolean(record && !record.isOptedOut && record.expiresAt && record.expiresAt > now);
    const status = isQuizAvailableOffline(quizKey, downloads);
    if (!hasActiveManual && !status.available) return false;

    const quiz = state.quizHistory && state.quizHistory[quizKey];
    if ((state.deletedQuizKeys && state.deletedQuizKeys[quizKey]) || !quiz) {
        if (record) {
            delete downloads[quizKey];
            saveOfflineDownloads(downloads);
        }
        const dlQuizzes = getOfflineDownloadedQuizzes();
        if (dlQuizzes[quizKey]) {
            delete dlQuizzes[quizKey];
            saveOfflineDownloadedQuizzes(dlQuizzes);
        }
        const dlTakes = getOfflineDownloadedTakes();
        if (dlTakes[quizKey]) {
            delete dlTakes[quizKey];
            saveOfflineDownloadedTakes(dlTakes);
        }
        if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && navigator.serviceWorker.controller) {
            navigator.serviceWorker.controller.postMessage({
                type: 'REMOVE_OFFLINE_QUIZ',
                quizKey
            });
        }
        return false;
    }

    const takes = getQuizTakes(quizKey) || [];
    const storageInfo = calculateQuizStorageBytes(quizKey, takes);
    const expiresAt = status.expiresAt || record?.expiresAt || (now + (constants.OFFLINE_EXPIRATION_MS || (7 * 24 * 60 * 60 * 1000)));

    const updatedRecord = {
        ...(record || {}),
        quizKey,
        fileName: quiz.fileName || record?.fileName || 'Untitled Quiz',
        downloadedAt: record?.downloadedAt || quiz.timestamp || now,
        expiresAt,
        sizeBytes: storageInfo.totalBytes,
        isManual: record ? record.isManual !== false : false,
        isOptedOut: false
    };
    writeQuizToPersistentOfflineStores(quizKey, quiz, takes, updatedRecord);
    return true;
}

/**
 * Refreshes local metadata & Service Worker cache for all active offline downloads.
 */
export function syncAllActiveOfflineSnapshots() {
    if (!isCloudSignedIn()) return 0;
    const downloads = getOfflineDownloads();
    const keys = new Set(Object.keys(downloads));
    Object.keys(state.quizHistory || {}).forEach((k) => keys.add(k));
    let updated = 0;
    keys.forEach((k) => {
        if (syncOfflineDownloadSnapshot(k)) updated++;
    });
    return updated;
}

/**
 * Restores any active downloaded quizzes cached in the Service Worker Cache API
 * into memory (`state.quizHistory` / takes) when missing locally during offline use.
 */
export async function hydrateDownloadedQuizzesFromServiceWorker() {
    if (!isCloudSignedIn()) return 0;
    const downloads = getOfflineDownloads();
    const now = Date.now();
    const activeKeys = Object.entries(downloads)
        .filter(([, rec]) => rec && !rec.isOptedOut && rec.expiresAt && rec.expiresAt > now)
        .map(([k]) => k);
    if (activeKeys.length === 0) return 0;

    let restored = 0;
    const dlQuizzes = getOfflineDownloadedQuizzes();
    const dlTakes = getOfflineDownloadedTakes();
    const currentHistory = { ...(state.quizHistory || {}) };
    const currentTakes = { ...(getAllQuizTakesDb() || {}) };
    let dlQuizzesModified = false;
    let dlTakesModified = false;
    let sessionTakesModified = false;

    for (const key of activeKeys) {
        if (!currentHistory[key] && dlQuizzes[key] && Array.isArray(dlQuizzes[key].questions)) {
            currentHistory[key] = dlQuizzes[key];
            restored++;
        }
        if (Array.isArray(dlTakes[key]) && dlTakes[key].length > 0) {
            if (!Array.isArray(currentTakes[key]) || dlTakes[key].length > currentTakes[key].length) {
                currentTakes[key] = dlTakes[key];
                sessionTakesModified = true;
            }
        }
    }

    if (typeof caches !== 'undefined') {
        try {
            const cache = await caches.open('nodal-offline-quizzes-v1');
            for (const key of activeKeys) {
                if (!currentHistory[key]) {
                    const match = await cache.match(`/api/offline-quiz/${encodeURIComponent(key)}`).catch(() => null);
                    if (match) {
                        const data = await match.json().catch(() => null);
                        if (data && Array.isArray(data.questions)) {
                            currentHistory[key] = data;
                            dlQuizzes[key] = data;
                            dlQuizzesModified = true;
                            restored++;
                        }
                    }
                }
                const takesMatch = await cache.match(`/api/offline-takes/${encodeURIComponent(key)}`).catch(() => null);
                if (takesMatch) {
                    const cachedTakes = await takesMatch.json().catch(() => null);
                    if (Array.isArray(cachedTakes) && cachedTakes.length > 0) {
                        if (!Array.isArray(currentTakes[key]) || cachedTakes.length > currentTakes[key].length) {
                            currentTakes[key] = cachedTakes;
                            sessionTakesModified = true;
                        }
                        if (!Array.isArray(dlTakes[key]) || cachedTakes.length > dlTakes[key].length) {
                            dlTakes[key] = cachedTakes;
                            dlTakesModified = true;
                        }
                    }
                }
            }
        } catch (err) {
            console.warn('[QuizOffline] SW cache hydration warning:', err);
        }
    }

    if (restored > 0) {
        state.quizHistory = currentHistory;
    }
    if (dlQuizzesModified) {
        saveOfflineDownloadedQuizzes(dlQuizzes);
    }
    if (dlTakesModified) {
        saveOfflineDownloadedTakes(dlTakes);
    }
    if (sessionTakesModified) {
        state.sessionTakes = currentTakes;
    }
    return restored;
}

/**
 * Checks cloud for any updates or deletion of a quiz before renewing its 1-week offline timer.
 * @param {string} quizKey
 * @returns {Promise<'ok'|'deleted'>}
 */
async function syncSingleQuizWithCloudBeforeRenew(quizKey) {
    const provider = getActiveAuthProvider();
    if (provider === 'firebase') {
        const uid = state.currentUser?.uid || (await firebaseAdapter.getCurrentUser())?.uid;
        if (uid) {
            const [quizRes, takesRes, deletedMeta] = await withTimeout(
                Promise.all([
                    firebaseAdapter.loadQuizzesByKeys(uid, [quizKey]),
                    firebaseAdapter.loadTakesForKeys(uid, [quizKey]).catch(() => ({})),
                    firebaseAdapter.loadMeta(uid, 'deletedKeys').catch(() => null)
                ]),
                LAZY_LOAD_TIMEOUT_MS,
                'firebase',
                { reportFailure: true }
            );
            const cloudDeletedAt = deletedMeta?.map?.[quizKey] || 0;
            const localQuiz = state.quizHistory?.[quizKey];
            const cloudQuiz = quizRes?.items?.[quizKey] || null;
            const localTime = Math.max(localQuiz?.timestamp || 0, localQuiz?.lastModified || 0, localQuiz?.config?.lastModified || 0);

            if ((cloudDeletedAt && cloudDeletedAt >= localTime) || (!cloudQuiz && localQuiz?.syncedAt)) {
                return 'deleted';
            }

            if (cloudQuiz) {
                const cloudTime = Math.max(cloudQuiz.timestamp || 0, cloudQuiz.lastModified || 0, cloudQuiz.config?.lastModified || 0);
                if (!localQuiz || cloudTime >= localTime) {
                    state.quizHistory = {
                        ...(state.quizHistory || {}),
                        [quizKey]: { ...cloudQuiz, syncedAt: cloudQuiz.syncedAt || Date.now() }
                    };
                    persistQuizHistoryState();
                }
            }

            const cloudTakes = Array.isArray(takesRes?.[quizKey]) ? takesRes[quizKey] : [];
            if (cloudTakes.length > 0) {
                const allTakes = getAllQuizTakesDb() || {};
                const localTakes = Array.isArray(allTakes[quizKey]) ? allTakes[quizKey] : [];
                const seen = new Set();
                const merged = [];
                for (const t of [...localTakes, ...cloudTakes]) {
                    if (!t || typeof t !== 'object') continue;
                    const tid = t.id || `take_${t.completedAt || 0}_${t.score || 0}_${t.totalQuestions || 0}`;
                    if (!seen.has(tid)) {
                        seen.add(tid);
                        merged.push(t);
                    }
                }
                merged.sort((a, b) => (a.completedAt || 0) - (b.completedAt || 0));
                merged.forEach((t, idx) => { t.takeNumber = idx + 1; });
                allTakes[quizKey] = merged;
                persistQuizTakesDb(allTakes);
            }
        }
    }
    return 'ok';
}

/**
 * Renews the 1-week offline timer for an already downloaded quiz after verifying cloud changes.
 * @param {string} quizKey
 * @returns {Promise<{ quizKey: string, expiresAt: number }>}
 */
export async function renewQuizOfflineAccess(quizKey) {
    if (!isCloudSignedIn()) {
        showToast('Offline downloading is not available when signed out. Your quizzes are already stored locally.', 4000, 'info');
        throw new Error('Offline downloading is disabled for signed-out accounts.');
    }
    if (!isAppOnline()) {
        await customAlert(
            'An internet connection is required to renew offline access so Nodal AI can check for any new changes to this quiz before renewing.',
            'Internet Connection Required',
            'OK'
        );
        const offlineErr = new Error('Internet connection required to renew offline access.');
        offlineErr.code = 'OFFLINE_RENEW_BLOCKED';
        throw offlineErr;
    }

    const syncResult = await syncSingleQuizWithCloudBeforeRenew(quizKey);
    if (syncResult === 'deleted') {
        await removeQuizFromOffline(quizKey);
        if (state.quizHistory && state.quizHistory[quizKey]) {
            delete state.quizHistory[quizKey];
            persistQuizHistoryState();
        }
        const delErr = new Error('This quiz was deleted from your cloud library and is no longer available.');
        delErr.code = 'QUIZ_DELETED_REMOTELY';
        throw delErr;
    }

    return downloadQuizForOffline(quizKey, null, { auditAction: 'offline_quiz_renewed' });
}

/**
 * Compiles the active offline downloads registry for migration/export.
 * Ensures all quizzes currently available offline (both manual downloads and auto-offline retention)
 * are accurately counted and formatted for export bundles.
 * @returns {Record<string, { quizKey: string, fileName: string, downloadedAt: number, expiresAt: number, sizeBytes: number, isManual: boolean, isOptedOut: boolean }>}
 */
export function getExportableOfflineDownloads() {
    let quizDb = state.quizHistory;
    if (!quizDb || Object.keys(quizDb).length === 0) {
        try {
            quizDb = isCloudSignedIn()
                ? getOfflineDownloadedQuizzes()
                : getEncryptedStorageItem(constants.DB_NAME, {});
        } catch (e) {}
    }
    quizDb = quizDb || {};

    const rawDownloads = getOfflineDownloads();
    const activeDownloads = {};
    const now = Date.now();

    // Include all explicitly registered / Option-B downloaded quizzes that are active and not opted out
    for (const [key, record] of Object.entries(rawDownloads)) {
        if (record && !record.isOptedOut && record.expiresAt && record.expiresAt > now) {
            const quiz = quizDb[key];
            const storage = quiz ? calculateQuizStorageBytes(key) : null;
            activeDownloads[key] = {
                ...record,
                sizeBytes: storage ? storage.totalBytes : (record.sizeBytes || 0)
            };
        }
    }

    return activeDownloads;
}

/**
 * Opens the Offline Download & Management Modal for a quiz.
 * @param {string} quizKey
 */
export function openOfflineModal(quizKey, pushHash = true) {
    if (!quizKey || !elements.offlineModal) return;

    if (!elements.offlineModal._sheetGesturesAttached) {
        elements.offlineModal._sheetGesturesAttached = true;
        attachBottomSheetGestures({
            modalContainer: elements.offlineModal,
            contentEl: elements.offlineModal.lastElementChild,
            backdropEl: document.getElementById('offline-modal-backdrop'),
            onClose: () => closeOfflineModal(false)
        });
        elements.offlineModal.addEventListener('click', (e) => {
            if (isModalBackdropClick(e, elements.offlineModal)) {
                closeOfflineModal(false);
            }
        });
    }

    if (!isCloudSignedIn()) {
        showToast('Offline downloads are only needed for cloud-synced Nodal Accounts. Your quizzes are already stored on this device.', 4500, 'info');
        return;
    }

    state.activeOfflineModalKey = quizKey;
    state.lastHistoryMenuKey = quizKey;
    const quiz = (state.quizHistory && state.quizHistory[quizKey]) || {};
    const title = quiz.fileName || 'Quiz Details';

    if (elements.offlineModalQuizTitle) {
        elements.offlineModalQuizTitle.textContent = title;
    }

    const storage = calculateQuizStorageBytes(quizKey);
    if (elements.offlineModalStorageSize) {
        elements.offlineModalStorageSize.textContent = `${storage.totalFormatted} (Quiz: ${storage.quizFormatted}, Stats: ${storage.takesFormatted})`;
    }

    // Reset progress container
    if (elements.offlineModalProgressContainer) {
        elements.offlineModalProgressContainer.classList.add('hidden');
    }
    if (elements.offlineModalProgressBar) {
        elements.offlineModalProgressBar.style.width = '0%';
    }

    refreshOfflineModalContent(quizKey);

    const backBtn = document.getElementById('offline-modal-back-btn');
    if (backBtn) {
        backBtn.classList.toggle('hidden', state.returnToOptionsKey !== quizKey);
        if (!backBtn._boundBackToOptions) {
            backBtn._boundBackToOptions = true;
            backBtn.addEventListener('click', () => {
                const returnKey = state.returnToOptionsKey;
                state.returnToOptionsKey = null;
                if (returnKey) {
                    openHistoryActionsModal(returnKey, false);
                    replaceSubState('#history-actions', {
                        quizKey: returnKey,
                        view: state.historyMenuOriginView || getActiveViewId(),
                        originHash: state.historyMenuOriginHash,
                        preScrollY: state.historyMenuPreScrollY
                    });
                }
                closeOfflineModal(false, false);
            });
        }
    }

    openModalWithAnimation(elements.offlineModal);
    if (pushHash) {
        if (window.location.hash === '#history-actions') {
            clearSubState('#history-actions');
            replaceSubState('#offline-modal', { quizKey, view: getActiveViewId() });
        } else {
            pushSubState('#offline-modal', { quizKey, view: getActiveViewId() });
        }
    } else {
        state.activeSubState = '#offline-modal';
        state.authorizedSubStates = state.authorizedSubStates || new Set();
        state.authorizedSubStates.add('#offline-modal');
    }
}

/**
 * Updates the modal UI based on whether the quiz is currently available offline.
 * @param {string} quizKey
 */
export function refreshOfflineModalContent(quizKey) {
    const status = isQuizAvailableOffline(quizKey);

    if (elements.offlineModalStatusBadge) {
        if (status.available) {
            elements.offlineModalStatusBadge.textContent = 'Available Offline';
            elements.offlineModalStatusBadge.className = 'px-2.5 py-0.5 rounded-full font-semibold text-xs bg-emerald-500/20 text-emerald-300 border border-emerald-500/40';
        } else {
            elements.offlineModalStatusBadge.textContent = 'Not Downloaded';
            elements.offlineModalStatusBadge.className = 'px-2.5 py-0.5 rounded-full font-semibold text-xs bg-gray-700/60 text-gray-400 border border-gray-600/40';
        }
    }

    if (elements.offlineModalExpiry) {
        if (status.available && status.expiresAt) {
            const expDate = new Date(status.expiresAt).toLocaleDateString(undefined, {
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
            });
            elements.offlineModalExpiry.textContent = `${expDate} (${status.formattedTimeLeft} remaining)`;
            elements.offlineModalExpiry.className = 'font-medium text-emerald-400';
        } else {
            elements.offlineModalExpiry.textContent = '7 days from download';
            elements.offlineModalExpiry.className = 'font-medium text-amber-300';
        }
    }

    // Configure buttons:
    // If available: download button is replaced by "Delete from Offline Downloads" (and "Renew for 1 Week")
    // If not available: download button is displayed ("Download for Offline Use"), and Renew & Delete buttons are hidden.
    const online = isAppOnline();
    if (status.available) {
        if (elements.offlineModalDownloadBtn) {
            elements.offlineModalDownloadBtn.classList.add('hidden');
        }
        if (elements.offlineModalRenewBtn) {
            elements.offlineModalRenewBtn.classList.remove('hidden');
            elements.offlineModalRenewBtn.textContent = 'Renew for 1 Week';
            elements.offlineModalRenewBtn.classList.toggle('opacity-65', !online);
            elements.offlineModalRenewBtn.title = online
                ? 'Check for updates and renew offline access for 1 week'
                : 'Internet connection required to check for updates and renew';
        }
        if (elements.offlineModalRemoveBtn) {
            elements.offlineModalRemoveBtn.classList.remove('hidden');
            elements.offlineModalRemoveBtn.textContent = 'Delete from Offline Downloads';
        }
    } else {
        if (elements.offlineModalDownloadBtn) {
            elements.offlineModalDownloadBtn.classList.remove('hidden');
            elements.offlineModalDownloadBtn.textContent = 'Download for Offline Use';
            elements.offlineModalDownloadBtn.className = online
                ? 'w-full py-2.5 bg-blue-600 hover:bg-blue-500 text-white font-medium rounded-lg text-center text-sm transition-colors cursor-pointer'
                : 'w-full py-2.5 bg-blue-600/60 text-white font-medium rounded-lg text-center text-sm transition-colors cursor-pointer opacity-65';
            elements.offlineModalDownloadBtn.title = online
                ? 'Download quiz and statistics for 1 week offline use'
                : 'Internet connection required to download';
        }
        if (elements.offlineModalRenewBtn) {
            elements.offlineModalRenewBtn.classList.add('hidden');
        }
        if (elements.offlineModalRemoveBtn) {
            elements.offlineModalRemoveBtn.classList.add('hidden');
        }
    }
}

/**
 * Closes the Offline Download Modal.
 * @param {boolean} isFromPopState
 * @param {boolean} popHistory
 */
export function closeOfflineModal(isFromPopState = false, popHistory = true) {
    state.returnToOptionsKey = null;
    if (!elements.offlineModal || elements.offlineModal.classList.contains('hidden')) return;

    clearSubState('#offline-modal');

    closeModalWithAnimation(elements.offlineModal, () => {
        if (popHistory && !isFromPopState && window.location.hash === '#offline-modal') {
            window.history.back();
        }
        state.activeOfflineModalKey = null;
    });
}

/**
 * Dynamically updates the Offline button inside the Options modal (#history-actions-modal).
 * @param {string} quizKey
 */
export function updateHistorySubmenuOfflineButton(quizKey) {
    if (!elements.historySubmenuOfflineBtn) return;

    // If not signed in to a cloud account, hide the offline button completely (all quizzes are stored locally)
    if (!isCloudSignedIn()) {
        elements.historySubmenuOfflineBtn.classList.add('hidden');
        return;
    }

    elements.historySubmenuOfflineBtn.classList.remove('hidden');

    const status = isQuizAvailableOffline(quizKey);

    const neutralBtnClass = 'w-full min-h-[60px] flex items-center gap-3.5 py-3.5 px-3.5 rounded-xl bg-gray-700/45 hover:bg-gray-700/80 border border-gray-600/50 text-left transition-colors cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400';

    if (status.available) {
        if (elements.historySubmenuOfflineText) {
            elements.historySubmenuOfflineText.textContent = 'Offline Download Status';
            elements.historySubmenuOfflineText.className = 'block text-sm font-semibold text-gray-100';
        }
        if (elements.historySubmenuOfflineIconContainer) {
            elements.historySubmenuOfflineIconContainer.className = 'p-2 bg-gray-700/70 text-gray-200 rounded-lg flex-shrink-0';
            elements.historySubmenuOfflineIconContainer.innerHTML = `
                <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path>
                    <polyline points="22 4 12 14.01 9 11.01"></polyline>
                </svg>
            `;
        }
        elements.historySubmenuOfflineBtn.className = neutralBtnClass;
    } else {
        if (elements.historySubmenuOfflineText) {
            elements.historySubmenuOfflineText.textContent = 'Download for Offline Use';
            elements.historySubmenuOfflineText.className = 'block text-sm font-semibold text-gray-100';
        }
        if (elements.historySubmenuOfflineIconContainer) {
            elements.historySubmenuOfflineIconContainer.className = 'p-2 bg-gray-700/70 text-gray-200 rounded-lg flex-shrink-0';
            elements.historySubmenuOfflineIconContainer.innerHTML = `
                <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                    <polyline points="7 10 12 15 17 10"></polyline>
                    <line x1="12" y1="15" x2="12" y2="3"></line>
                </svg>
            `;
        }
        elements.historySubmenuOfflineBtn.className = neutralBtnClass;
    }
}

/**
 * Updates the Offline status bar inside the Quiz Statistics view.
 * @param {string} quizKey
 */
export function updateStatisticsOfflineBar(quizKey) {
    if (!elements.statisticsOfflineBar) return;

    // If not signed in to a cloud account, hide the offline bar completely (all quizzes are stored locally)
    if (!isCloudSignedIn()) {
        elements.statisticsOfflineBar.classList.add('hidden');
        return;
    }

    elements.statisticsOfflineBar.classList.remove('hidden');

    const status = isQuizAvailableOffline(quizKey);

    if (elements.statisticsOfflineStatusText) {
        elements.statisticsOfflineStatusText.textContent = status.available ? 'Available Offline' : 'Not Available Offline';
        elements.statisticsOfflineStatusText.className = status.available ? 'text-emerald-300 font-semibold block truncate' : 'text-gray-300 font-medium block truncate';
    }

    if (elements.statisticsOfflineSubtext) {
        if (status.available) {
            elements.statisticsOfflineSubtext.textContent = `Expires in ${status.formattedTimeLeft} • Saved with statistics`;
            elements.statisticsOfflineSubtext.className = 'text-emerald-400/80 text-[11px] block truncate';
        } else {
            elements.statisticsOfflineSubtext.textContent = 'Download quiz & retakes to practice without internet';
            elements.statisticsOfflineSubtext.className = 'text-gray-400 text-[11px] block truncate';
        }
    }

    if (elements.statisticsOfflineManageBtn) {
        elements.statisticsOfflineManageBtn.textContent = status.available ? 'Manage Offline' : 'Make Offline';
        elements.statisticsOfflineManageBtn.className = status.available
            ? 'px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 transition-colors cursor-pointer flex-shrink-0'
            : 'px-3 py-1.5 rounded-lg text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] text-gray-200 border border-white/[0.1] transition-colors cursor-pointer flex-shrink-0';
    }
}

/**
 * Reveals the lazy skeleton placeholder while downloads data is processing.
 */
export function showDownloadsSkeleton() {
    const skeleton = elements.downloadsSkeleton || document.getElementById('downloads-skeleton');
    const list = elements.downloadsList || document.getElementById('downloads-list');
    if (skeleton) skeleton.classList.remove('hidden');
    if (list) list.classList.add('hidden');
}

/**
 * Hides the lazy skeleton placeholder and reveals the populated downloads container.
 */
export function hideDownloadsSkeleton() {
    const skeleton = elements.downloadsSkeleton || document.getElementById('downloads-skeleton');
    const list = elements.downloadsList || document.getElementById('downloads-list');
    if (skeleton) skeleton.classList.add('hidden');
    if (list) list.classList.remove('hidden');
}

let downloadsRenderSeq = 0;

/**
 * Renders the full Downloads page (#downloads-view) with active offline quizzes.
 * @param {boolean} pushHash - Whether to push the #downloads hash to browser history
 */
export async function renderDownloadsView(pushHash = true, options = {}) {
    const renderSeq = ++downloadsRenderSeq;
    const isStaleRender = () => renderSeq !== downloadsRenderSeq || getActiveViewId() !== 'downloads';

    const { restoreScrollY = null, animateFlip = false, restoredKey = null, skipShowView = false } = options || {};
    const container = elements.downloadsList || document.getElementById('downloads-list');
    if (!container) return;

    const alreadyOnDownloads = skipShowView && getActiveViewId() === 'downloads';
    if (!alreadyOnDownloads) {
        showView('downloads', pushHash, { restoreScrollY });
        showDownloadsSkeleton();
    }

    if (!state.isInitialAuthHydrated && state.initialAuthBootstrapPromise) {
        await withTimeout(
            state.initialAuthBootstrapPromise.catch(() => null),
            LAZY_LOAD_TIMEOUT_MS,
            'firebase',
            { reportFailure: true }
        ).catch(() => null);
        if (isStaleRender()) return;
    }

    pruneExpiredOfflineDownloads();

    const retentionInfo = document.getElementById('downloads-retention-info');

    // Signed-Out State: Display Local Device Mode Notice
    if (!isCloudSignedIn()) {
        hideDownloadsSkeleton();
        if (retentionInfo) {
            retentionInfo.classList.add('hidden');
        }

        if (elements.downloadsStorageBadge) {
            elements.downloadsStorageBadge.textContent = 'Local';
            elements.downloadsStorageBadge.title = 'Local Storage Active (Signed Out)';
            elements.downloadsStorageBadge.className = 'text-xs font-semibold px-2 sm:px-2.5 py-1 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 justify-self-end whitespace-nowrap';
        }

        container.innerHTML = `
            <div class="bg-white/[0.02] border border-white/[0.08] rounded-xl p-6 sm:p-8 text-center max-w-xl mx-auto space-y-5">
                <div class="w-12 h-12 mx-auto rounded-lg bg-white/[0.06] border border-white/[0.08] flex items-center justify-center text-gray-200">
                    <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.75" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"></path>
                    </svg>
                </div>
                <div class="space-y-2">
                    <p class="text-xs font-medium text-gray-400">Signed out · Local device mode</p>
                    <h3 class="text-xl sm:text-2xl font-semibold text-white tracking-tight">Offline downloads not needed</h3>
                    <p class="text-sm text-gray-300 leading-relaxed max-w-md mx-auto">
                        While signed out, all your quizzes, questions, and statistics are stored directly on this device and remain accessible offline.
                    </p>
                    <p class="text-xs text-gray-400 leading-relaxed max-w-md mx-auto pt-1">
                        Offline downloads let cloud-synced accounts cache selected remote quizzes on this device.
                    </p>
                </div>
                <div class="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
                    <button id="downloads-goto-history-btn" type="button" class="w-full sm:w-auto px-5 py-2.5 bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium rounded-lg transition-colors flex items-center justify-center gap-2 cursor-pointer">
                        <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.75" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"></path></svg>
                        <span>View Quiz History</span>
                    </button>
                    <button id="downloads-signin-btn" type="button" class="w-full sm:w-auto px-5 py-2.5 bg-white/[0.06] hover:bg-white/[0.1] text-gray-200 text-sm font-medium rounded-lg border border-white/[0.1] transition-colors flex items-center justify-center gap-2 cursor-pointer">
                        <svg class="w-4 h-4 text-gray-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.75" d="M11 16l-4-4m0 0l4-4m-4 4h14m-5 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h7a3 3 0 013 3v1"></path></svg>
                        <span>Sign In</span>
                    </button>
                </div>
            </div>
        `;

        const gotoHistoryBtn = document.getElementById('downloads-goto-history-btn');
        if (gotoHistoryBtn) {
            gotoHistoryBtn.addEventListener('click', (e) => {
                e.preventDefault();
                showView('history-fullscreen');
            });
        }

        const signinBtn = document.getElementById('downloads-signin-btn');
        if (signinBtn) {
            signinBtn.addEventListener('click', (e) => {
                e.preventDefault();
                openAccountAsModal(true);
            });
        }

        setupScrollReactiveHeader('downloads');
        return;
    }

    // Signed-In State: Reveal 1-week retention notice and render downloads list
    if (retentionInfo) {
        retentionInfo.classList.remove('hidden');
    }

    await hydrateDownloadedQuizzesFromServiceWorker().catch(() => {});
    if (isStaleRender()) return;

    const cachedDownloads = getOfflineDownloads();
    const cachedTakesDb = getQuizTakes() || {};
    const persistentDownloadedQuizzes = getOfflineDownloadedQuizzes() || {};
    const db = { ...persistentDownloadedQuizzes, ...(state.quizHistory || {}) };
    const offlineQuizzes = [];
    let totalBytesAll = 0;

    for (const [key, quiz] of Object.entries(db)) {
        if (state.pendingOptimisticDeletes instanceof Set && state.pendingOptimisticDeletes.has(`quiz:${key}`)) {
            continue;
        }
        const offlineInfo = isQuizAvailableOffline(key, cachedDownloads);
        if (offlineInfo.available) {
            if (state.quizHistory && !state.quizHistory[key] && quiz) {
                state.quizHistory[key] = quiz;
            }
            const storage = calculateQuizStorageBytes(key, cachedTakesDb[key] || []);
            totalBytesAll += storage.totalBytes;
            offlineQuizzes.push({
                key,
                quiz,
                offlineInfo,
                storage
            });
        }
    }

    // Update storage badge in header
    if (elements.downloadsStorageBadge) {
        elements.downloadsStorageBadge.textContent = formatBytes(totalBytesAll);
        elements.downloadsStorageBadge.className = 'text-xs font-medium font-mono px-2.5 py-0.5 rounded-md bg-white/[0.06] text-gray-300 border border-white/[0.1] justify-self-end whitespace-nowrap tabular-nums';
    }

    // Sort by expiration ascending (expiring soonest on top)
    offlineQuizzes.sort((a, b) => (a.offlineInfo.expiresAt || 0) - (b.offlineInfo.expiresAt || 0));

    const flipPrev = animateFlip ? captureFlipPositions(container, '[data-flip-key]') : null;
    container.innerHTML = '';

    if (offlineQuizzes.length === 0) {
        hideDownloadsSkeleton();
        container.innerHTML = `
            <div class="text-center py-12 px-4 space-y-4">
                <div class="p-3 bg-white/[0.06] border border-white/[0.08] text-gray-300 rounded-xl w-12 h-12 mx-auto flex items-center justify-center">
                    <svg class="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                        <polyline points="7 10 12 15 17 10"></polyline>
                        <line x1="12" y1="15" x2="12" y2="3"></line>
                    </svg>
                </div>
                <div class="space-y-1.5">
                    <h3 class="text-base font-bold text-gray-200">No Offline Downloads</h3>
                    <p class="text-xs text-gray-400 max-w-sm mx-auto leading-relaxed">Save quizzes for offline study by opening Quiz Options in your History and tapping "Make Available Offline".</p>
                </div>
                <div class="pt-1">
                    <button type="button" data-empty-action="open-history" class="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold transition cursor-pointer">Browse Quiz History</button>
                </div>
            </div>
        `;
        container.querySelector('[data-empty-action="open-history"]')?.addEventListener('click', () => {
            document.getElementById('nav-history-btn')?.click() || document.getElementById('mobile-nav-history-btn')?.click();
        });
        setupScrollReactiveHeader('downloads');
        return;
    }

    offlineQuizzes.forEach(({ key, quiz, offlineInfo, storage }) => {
        const item = document.createElement('div');
        item.dataset.flipKey = String(key);
        item.className = 'quiz-marquee-card offline-card-item p-3 sm:p-4 bg-gray-700/50 rounded-xl flex justify-between items-center gap-2 border border-gray-600/50';

        const config = quiz.config || {};

        const remainingMs = offlineInfo.remainingMs || 0;
        const daysLeft = Math.floor(remainingMs / (24 * 60 * 60 * 1000));
        let badgeClass = 'expiry-badge-fresh';
        if (daysLeft < 1) {
            badgeClass = 'expiry-badge-critical';
        } else if (daysLeft <= 3) {
            badgeClass = 'expiry-badge-warning';
        }

        const expiryBadgeHTML = `
            <span class="expiry-badge ${badgeClass}" title="Expires in ${offlineInfo.formattedTimeLeft}">
                <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>
                <span>Expires in ${offlineInfo.formattedTimeLeft}</span>
            </span>
        `;

        const safeTitle = escapeHtml(quiz.fileName || 'Untitled');
        const safeKey = escapeHtml(key);
        const titleHtml = `
            <div class="offline-header-row mb-1">
                <div class="quiz-marquee-wrapper offline-quiz-title font-semibold text-sm flex-shrink min-w-0 text-white" title="${safeTitle}">
                    <div class="quiz-marquee-track">
                        <span class="quiz-marquee-text">${safeTitle}</span>
                    </div>
                </div>
                <div class="offline-chips-group">
                    ${expiryBadgeHTML}
                    <span class="offline-pill" title="Total offline storage: Quiz + statistics">
                        ${storage.totalFormatted}
                    </span>
                </div>
            </div>
        `;

        item.innerHTML = `
            <div class="flex-grow min-w-0 mr-4 overflow-hidden offline-card-content flex flex-col justify-center">
                ${titleHtml}
                <div class="quiz-metadata-scroll-wrapper relative overflow-hidden text-xs text-gray-400 offline-meta-row">
                    <div class="quiz-metadata-track flex items-center">
                        <span class="quiz-metadata-content whitespace-nowrap">${escapeHtml(formatQuizMetadata(config, quiz.questions))}</span>
                    </div>
                </div>
            </div>
            <!-- Mobile 2-button layout: 3-dot Options (Submenu) and Play -->
            <div class="flex md:hidden flex-shrink-0 gap-1.5 items-center">
                <button type="button" class="w-8 h-8 bg-gray-700/75 hover:bg-gray-600/90 text-gray-200 rounded-lg inline-flex items-center justify-center border border-gray-600/50 transition-colors cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400" data-key="${safeKey}" data-action="history-submenu" title="Quiz Options" aria-label="Quiz Options">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                        <circle cx="12" cy="5" r="2"/>
                        <circle cx="12" cy="12" r="2"/>
                        <circle cx="12" cy="19" r="2"/>
                    </svg>
                </button>
                <button type="button" class="w-10 h-10 bg-blue-600 hover:bg-blue-500 active:bg-blue-700 text-white rounded-xl inline-flex items-center justify-center transition-colors border border-blue-500/50 shadow-sm cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400" data-key="${safeKey}" data-action="load" title="Start Quiz" aria-label="Start Quiz">
                    <svg class="w-4 h-4 translate-x-[1px]" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>
                </button>
            </div>
            <!-- Desktop buttons: Option, Edit, Play -->
            <div class="quiz-card-desktop-actions hidden md:flex flex-shrink-0 gap-1.5 sm:gap-2 items-center">
                <button type="button" class="w-8 h-8 bg-gray-700/75 hover:bg-gray-600/90 text-gray-200 rounded-lg inline-flex items-center justify-center border border-gray-600/50 transition-colors cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400" data-key="${safeKey}" data-action="history-submenu" title="Quiz Options" aria-label="Quiz Options">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                        <circle cx="12" cy="5" r="2"/>
                        <circle cx="12" cy="12" r="2"/>
                        <circle cx="12" cy="19" r="2"/>
                    </svg>
                </button>
                <button type="button" class="w-8 h-8 bg-gray-700/75 text-gray-200 hover:bg-amber-500/20 hover:text-amber-300 hover:border-amber-400/50 focus-visible:bg-amber-500/20 focus-visible:text-amber-300 focus-visible:border-amber-400/50 rounded-lg inline-flex items-center justify-center border border-gray-600/50 transition-colors cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-400" data-key="${safeKey}" data-action="customize" title="Edit Quiz" aria-label="Edit Quiz">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>
                </button>
                <button type="button" class="w-10 h-10 bg-blue-600 hover:bg-blue-500 active:bg-blue-700 text-white rounded-xl inline-flex items-center justify-center transition-colors border border-blue-500/50 shadow-sm cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400" data-key="${safeKey}" data-action="load" title="Start Quiz" aria-label="Start Quiz">
                    <svg class="w-4 h-4 translate-x-[1px]" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>
                </button>
            </div>
        `;

        container.appendChild(item);
    });

    hideDownloadsSkeleton();
    if (flipPrev && flipPrev.size > 0) {
        playFlipAnimations(container, '[data-flip-key]', flipPrev);
    }
    if (restoredKey) {
        const escaped = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
            ? CSS.escape(String(restoredKey))
            : String(restoredKey).replace(/"/g, '\\"');
        const restoredEl = container.querySelector(`[data-flip-key="${escaped}"]`);
        if (restoredEl) {
            animateCardEnter(restoredEl);
            pulseRestoredItem(restoredEl);
        }
    }
    container.onclick = handleHistoryClick;
    setupScrollReactiveHeader('downloads');
    setupDownloadsResizeObserver(container);
    initMetadataAutoScroll(container);
    requestAnimationFrame(() => {
        checkOfflineChipsFit();
        if (typeof restoreScrollY === 'number' && Number.isFinite(restoreScrollY) && restoreScrollY >= 0) {
            window.scrollTo({ top: restoreScrollY, behavior: 'instant' });
        }
    });
}

let downloadsResizeObserver = null;
let lastContainerWidth = 0;

/**
 * Checks whether any card in the offline downloads table cannot fit its title and chips on row 1.
 * If ANY card overflows, the entire table shifts chips to row 2 and quiz info to row 3 in unity.
 */
export function checkOfflineChipsFit() {
    const container = elements.downloadsList || document.getElementById('downloads-list');
    if (!container) return;

    const cards = container.querySelectorAll('.offline-card-item');
    if (cards.length === 0) {
        container.classList.remove('table-chips-stacked');
        return;
    }

    let shouldStack = false;

    for (const card of cards) {
        const content = card.querySelector('.offline-card-content');
        const title = card.querySelector('.offline-quiz-title');
        const chips = card.querySelector('.offline-chips-group');

        if (!content || !title || !chips) continue;

        const availableWidth = content.clientWidth;
        if (availableWidth <= 0) continue;

        const titleWidth = title.scrollWidth;
        const chipsWidth = chips.offsetWidth;
        const gap = 8;
        const marginBuffer = 6;

        if ((titleWidth + chipsWidth + gap + marginBuffer) > availableWidth) {
            shouldStack = true;
            break;
        }
    }

    const currentlyStacked = container.classList.contains('table-chips-stacked');
    if (shouldStack !== currentlyStacked) {
        container.classList.toggle('table-chips-stacked', shouldStack);
    }
}

function setupDownloadsResizeObserver(container) {
    if (downloadsResizeObserver) {
        downloadsResizeObserver.disconnect();
    }
    if (typeof ResizeObserver !== 'undefined') {
        downloadsResizeObserver = new ResizeObserver((entries) => {
            for (const entry of entries) {
                const width = entry.contentRect.width;
                if (Math.abs(width - lastContainerWidth) > 1) {
                    lastContainerWidth = width;
                    checkOfflineChipsFit();
                }
            }
        });
        downloadsResizeObserver.observe(container);
    } else {
        window.addEventListener('resize', checkOfflineChipsFit, { passive: true });
    }
}

async function refreshOfflineIndicatorViews() {
    refreshHistory();
    if (getActiveViewId() === 'history-fullscreen') {
        const { showAllHistoryFullScreen } = await import('./quizHistory.js');
        showAllHistoryFullScreen(false, { resetPagination: false });
    }
    if (elements.views.downloads && elements.views.downloads.classList.contains('active')) {
        renderDownloadsView(false);
    }
}

/**
 * Initializes all event listeners for offline modal buttons and manage triggers.
 */
export function initQuizOfflineListeners() {
    // 1. Modal Close Button
    if (elements.offlineModalCloseBtn) {
        elements.offlineModalCloseBtn.addEventListener('click', () => closeOfflineModal(false));
    }

    // 2. Download / Action Button in Modal
    if (elements.offlineModalDownloadBtn) {
        elements.offlineModalDownloadBtn.addEventListener('click', async () => {
            const key = state.activeOfflineModalKey;
            if (!key) return;

            const status = isQuizAvailableOffline(key);

            // If already downloaded: prompt with confirmation modal to remove from offline (optimistic + 5s undo)
            if (status.available) {
                const confirmed = await customConfirm(
                    'Remove this quiz and its statistics from offline use? It will no longer be accessible without an active internet connection.',
                    'Remove Offline Access',
                    'Remove',
                    'Keep Offline',
                    true
                );
                if (!confirmed) return;

                scheduleOptimisticOfflineRemoval(key);
                return;
            }

            if (!isAppOnline()) {
                await customAlert(
                    'An internet connection is required to download this quiz for offline use. Please reconnect and try again.',
                    'Internet Connection Required',
                    'OK'
                );
                return;
            }

            // Otherwise, perform the download
            try {
                if (elements.offlineModalProgressContainer) {
                    elements.offlineModalProgressContainer.classList.remove('hidden');
                }
                elements.offlineModalDownloadBtn.disabled = true;
                await downloadQuizForOffline(key);
                showToast('Quiz & statistics saved offline for 1 week!', { type: 'success', duration: 3000, group: 'offline-downloads' });
                refreshOfflineModalContent(key);
                updateHistorySubmenuOfflineButton(key);
                updateStatisticsOfflineBar(key);
                await refreshOfflineIndicatorViews();
            } catch (err) {
                console.error('[QuizOffline] Download failed:', err);
                showToast('Failed to save quiz offline.', { type: 'error', duration: 3000, group: 'offline-downloads' });
            } finally {
                elements.offlineModalDownloadBtn.disabled = false;
                if (elements.offlineModalProgressContainer) {
                    elements.offlineModalProgressContainer.classList.add('hidden');
                }
            }
        });
    }

    // 3. Renew Button in Modal (+7 Days)
    if (elements.offlineModalRenewBtn) {
        elements.offlineModalRenewBtn.addEventListener('click', async () => {
            const key = state.activeOfflineModalKey;
            if (!key) return;

            if (!isAppOnline()) {
                await customAlert(
                    'An internet connection is required to renew offline access so Nodal AI can check for any new changes to this quiz before renewing.',
                    'Internet Connection Required',
                    'OK'
                );
                return;
            }

            try {
                if (elements.offlineModalProgressContainer) {
                    elements.offlineModalProgressContainer.classList.remove('hidden');
                }
                elements.offlineModalRenewBtn.disabled = true;
                await renewQuizOfflineAccess(key);
                const updatedQuiz = state.quizHistory?.[key];
                if (elements.offlineModalQuizTitle && updatedQuiz?.fileName) {
                    elements.offlineModalQuizTitle.textContent = updatedQuiz.fileName;
                }
                const updatedStorage = calculateQuizStorageBytes(key);
                if (elements.offlineModalStorageSize) {
                    elements.offlineModalStorageSize.textContent = `${updatedStorage.totalFormatted} (Quiz: ${updatedStorage.quizFormatted}, Stats: ${updatedStorage.takesFormatted})`;
                }
                showToast('Checked for updates and renewed offline access for 1 week!', { type: 'success', duration: 3000, group: 'offline-downloads' });
                refreshOfflineModalContent(key);
                updateHistorySubmenuOfflineButton(key);
                updateStatisticsOfflineBar(key);
                await refreshOfflineIndicatorViews();
            } catch (err) {
                if (err?.code === 'OFFLINE_RENEW_BLOCKED') {
                    return;
                }
                if (err?.code === 'QUIZ_DELETED_REMOTELY') {
                    await customAlert(err.message, 'Quiz No Longer Available', 'OK');
                    closeOfflineModal(false);
                    await refreshOfflineIndicatorViews();
                    return;
                }
                console.error('[QuizOffline] Renew failed:', err);
                showToast('Failed to renew offline access.', { type: 'error', duration: 3000, group: 'offline-downloads' });
            } finally {
                elements.offlineModalRenewBtn.disabled = false;
                if (elements.offlineModalProgressContainer) {
                    elements.offlineModalProgressContainer.classList.add('hidden');
                }
            }
        });
    }

    // 4. Remove Button in Modal (with customConfirm)
    if (elements.offlineModalRemoveBtn) {
        elements.offlineModalRemoveBtn.addEventListener('click', async () => {
            const key = state.activeOfflineModalKey;
            if (!key) return;

            const confirmed = await customConfirm(
                'Remove this quiz and its statistics from offline use? It will no longer be accessible without an active internet connection.',
                'Remove Offline Access',
                'Remove',
                'Keep Offline',
                true
            );
            if (!confirmed) return;

            scheduleOptimisticOfflineRemoval(key);
        });
    }

    function scheduleOptimisticOfflineRemoval(key) {
        const prevDownloads = getOfflineDownloads() || {};
        const prevRecord = prevDownloads[key] ? { ...prevDownloads[key] } : null;
        const prevQuizzes = getOfflineDownloadedQuizzes() || {};
        const prevQuizSnapshot = prevQuizzes[key] ? { ...prevQuizzes[key] } : null;
        const prevTakes = getOfflineDownloadedTakes() || {};
        const prevTakesSnapshot = Array.isArray(prevTakes[key]) ? [...prevTakes[key]] : null;
        const title = prevRecord?.fileName || state.quizHistory?.[key]?.fileName || 'Offline Quiz';
        const escapedKey = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
            ? CSS.escape(String(key))
            : String(key).replace(/"/g, '\\"');

        if (getActiveViewId() === 'downloads' && elements.offlineModal && !elements.offlineModal.classList.contains('hidden')) {
            closeOfflineModal(false);
        }

        return scheduleOptimisticDelete({
            title,
            itemLabel: 'Offline',
            durationMs: 5000,
            trackKeys: [`offline:${key}`],
            restoredSelector: () => `#downloads-list [data-flip-key="${escapedKey}"], #history-offline-downloaded-list [data-flip-key="${escapedKey}"]`,
            applyOptimistic: async () => {
                const activeView = getActiveViewId();
                const currentScrollY = window.scrollY || document.documentElement.scrollTop || 0;
                const activeContainerSelector = activeView === 'downloads'
                    ? '#downloads-list'
                    : (activeView === 'history-fullscreen' ? '#history-offline-downloaded-list' : null);
                if (activeContainerSelector) {
                    const containerEl = document.querySelector(activeContainerSelector);
                    const exitingCards = containerEl
                        ? Array.from(containerEl.querySelectorAll(`[data-flip-key="${escapedKey}"]`))
                        : [];
                    if (exitingCards.length > 0) {
                        await Promise.all(exitingCards.map((card) => animateCardExit(card)));
                    }
                }

                const dlMap = getOfflineDownloads() || {};
                dlMap[key] = { quizKey: key, isOptedOut: true, expiresAt: 0 };
                saveOfflineDownloads(dlMap);
                const dlQ = getOfflineDownloadedQuizzes() || {};
                if (dlQ[key]?.syncedAt) {
                    delete dlQ[key];
                    saveOfflineDownloadedQuizzes(dlQ);
                }
                const dlT = getOfflineDownloadedTakes() || {};
                const pendingSet = state.pendingTakeSyncKeys instanceof Set ? state.pendingTakeSyncKeys : new Set();
                if (dlT[key] && !pendingSet.has(key)) {
                    delete dlT[key];
                    saveOfflineDownloadedTakes(dlT);
                }

                refreshOfflineModalContent(key);
                updateHistorySubmenuOfflineButton(key);
                updateStatisticsOfflineBar(key);
                refreshHistory();
                if (activeView === 'downloads') {
                    await renderDownloadsView(false, {
                        restoreScrollY: currentScrollY,
                        animateFlip: true,
                        skipShowView: true
                    }).catch(() => {});
                } else if (activeView === 'history-fullscreen') {
                    const { showAllHistoryFullScreen } = await import('./quizHistory.js');
                    await showAllHistoryFullScreen(false, {
                        resetPagination: false,
                        preserveExisting: true,
                        restoreScrollY: currentScrollY,
                        animateFlip: true,
                        skipShowView: true
                    }).catch(() => {});
                }
            },
            commit: async () => {
                await removeQuizFromOffline(key);
            },
            rollback: async () => {
                if (prevRecord) {
                    const d = getOfflineDownloads() || {};
                    d[key] = prevRecord;
                    saveOfflineDownloads(d);
                }
                if (prevQuizSnapshot) {
                    const q = getOfflineDownloadedQuizzes() || {};
                    q[key] = prevQuizSnapshot;
                    saveOfflineDownloadedQuizzes(q);
                }
                if (prevTakesSnapshot) {
                    const t = getOfflineDownloadedTakes() || {};
                    t[key] = prevTakesSnapshot;
                    saveOfflineDownloadedTakes(t);
                }
                refreshOfflineModalContent(key);
                updateHistorySubmenuOfflineButton(key);
                updateStatisticsOfflineBar(key);
                refreshHistory();

                const activeView = getActiveViewId();
                const currentScrollY = window.scrollY || document.documentElement.scrollTop || 0;
                if (activeView === 'downloads') {
                    await renderDownloadsView(false, {
                        restoreScrollY: currentScrollY,
                        animateFlip: true,
                        restoredKey: key,
                        skipShowView: true
                    }).catch(() => {});
                } else if (activeView === 'history-fullscreen') {
                    const { showAllHistoryFullScreen } = await import('./quizHistory.js');
                    await showAllHistoryFullScreen(false, {
                        resetPagination: false,
                        preserveExisting: true,
                        restoreScrollY: currentScrollY,
                        animateFlip: true,
                        restoredKey: key,
                        skipShowView: true
                    }).catch(() => {});
                }
            }
        });
    }

    // 5. Statistics Offline Manage Button
    if (elements.statisticsOfflineManageBtn) {
        elements.statisticsOfflineManageBtn.addEventListener('click', () => {
            if (state.currentStatsQuizKey) {
                openOfflineModal(state.currentStatsQuizKey);
            }
        });
    }
}
