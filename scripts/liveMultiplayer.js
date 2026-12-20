// scripts/liveMultiplayer.js
// Stage 3 + Part 2: Live Multiplayer Quiz Sessions (Realtime Database).
// Supports Host-as-Player, Wait vs. Self-Paced progression, Per-Player Random Question Order,
// full Customize Quiz options (Summary Only, Second Chance, Allow Change, Timer modes),
// inline QR Code, Always-Accessible Live Leaderboard modal, Audio SFX, Emoji Reactions, CSV Export, and Rematch.

import { state, constants } from './state.js';
import {
    FIREBASE_SDK_VERSION,
    loadFirebaseConfig,
    isFirebaseConfigured,
    getFirebaseRealtimeDb
} from './firebaseConfig.js';
import {
    getActiveAuthProvider,
    checkFeatureAccess,
    getCurrentUser
} from './authProvider.js';
import { firebaseAdapter, encodeFirestoreDocId } from './adapters/firebaseAdapter.js';
import { getEncryptedStorageItem, setEncryptedStorageItem } from './quiz/quizCrypto.js';
import {
    syncSlidingTabIndicator,
    animateNumberCounter,
    triggerDirectionalSlide,
    morphButtonIconToCheck,
    captureFlipPositions,
    playFlipAnimations,
    animateCardExit,
    animateCardEnter,
    pulseRestoredItem
} from './helpers/uiMotion.js';
let lastPickerTab = null;
const PICKER_TAB_ORDER = ['saved', 'active', 'create'];
import {
    isAppOnline,
    checkServerReachability,
    withTimeout,
    reportNetworkFailure,
    isLikelyNetworkError,
    isInitialConnectivityChecked,
    LAZY_LOAD_TIMEOUT_MS
} from './networkStatus.js';
import { playTone, resumeAudioContext } from './quizAudio.js';
import { generateQrSvg } from './liveQr.js';
import { logAuditEvent } from './auditLogger.js';
import { scheduleOptimisticDelete } from './deleteNotification.js';
import { hasOpenModal, resetQuizKeyboardOffset } from './helpers/modals.js';
import {
    showToast,
    customAlert,
    customConfirm,
    showView,
    setLiveQuizNavLock,
    forceResetScrollLock,
    openAccountAsModal,
    openModalWithAnimation,
    closeModalWithAnimation,
    isModalBackdropClick,
    openHistoryActionsModal,
    showLoadingOverlay,
    hideLoadingOverlay,
    pushSubState,
    replaceSubState,
    clearSubState,
    getActiveViewId,
    viewToHash,
    initMetadataAutoScroll,
    clearActiveDeepLink,
    hasPendingOrActiveDeepLink,
    adjustOptimisticServerQuotaStorage,
    refreshCloudStorageQuotaUI
} from './helpers.js';
import { deferTutorialPromptIfOpen, onViewChanged } from './tutorial.js';
import { attachBottomSheetGestures } from './bottomSheet.js';
import { loadMoreCloudQuizHistory } from './helpers/cloudSync.js';
import { getLiveQuizStats, backfillLiveQuizStats } from './liveStats.js';

export const LIVE_MODAL_HASHES = {
    picker: '#live-host-picker',
    reuseChoice: '#live-reuse-choice',
    setup: '#live-host-setup',
    join: '#live-join',
    leaderboard: '#live-leaderboard',
    qr: '#live-qr'
};
const ALL_LIVE_MODAL_HASH_LIST = Object.values(LIVE_MODAL_HASHES);

let cachedRtdbModule = null;
let initialized = false;
let activeRoomCode = null;
let activeMode = null; // 'host' | 'player' | null
let activeUid = null;
let pendingHostQuizKey = null;
let lastHostedQuizKey = null;
let lastHostedOptions = null;
let hostSetupModalMode = 'create'; // 'create' | 'edit_lobby' | 'reuse'
let hostSetupReturnOptionsKey = null;
let pendingReuseRoomCode = null;
let pendingReuseQuizKey = null;
let pendingReuseChoiceContext = null;
let lastPickerActiveRooms = [];
let roomUnsubscribe = null;
let disconnectHandlerRef = null;
let timerInterval = null;
let autoAdvanceTimer = null;
let latestRoomData = null;
let hostPrivateKeyMap = null;
let hostGradingInFlight = false;
let lastObservedPhaseKey = '';
let lastRenderedAnswerKey = '';
let lastTickSecondPlayed = null;
let lastObservedSettingsUpdatedAt = null;
let lastObservedRematchCount = null;
let localSelfPacedStepIndex = -1;
let localSelfPacedStepStartedAt = 0;
let localSelfPacedPausedRemainingMs = null;
let selfPacedTimerAdvanceInFlight = false;
let lastReactionSentAt = 0;
let seenReactionTimestamps = new Map();
let isTransitioningPhase = false;
let archivedFinishedRoomCode = null;
let archivedJoinedRoomCode = null;
let isIntentionalSelfClose = false;
let isLeavingLiveSession = false;
let hostFlowInFlight = false;
let handledAdminEndForRoom = null;
let lastPreVerifiedRoom = null;
let lockedJoinRoomCode = null;
let allowIntentionalReload = false;
let handledDeepLinkJoin = false;
let pendingLiveHubForceRefresh = false;
let inFlightLiveHubRender = null;
let liveHubRenderSeq = 0;
let inFlightLiveTakenRender = null;
let inFlightLiveHostedRender = null;
let localSelfPacedSelections = {};
let expandedFinalParticipantUids = new Set();
let expandedFinalQuestionIndices = new Set();
let cachedHubJoinedRecords = [];
let cachedHubHostedRecords = [];
let lastLiveActiveRooms = [];
const hostedReuseQueryCache = new Map();
const HOSTED_REUSE_CACHE_TTL_MS = 60 * 1000;
const ACTIVE_LIVE_SESSION_STORAGE_KEY = 'nodal_active_live_session_v1';
export const LIVE_HUB_PREVIEW_LIMIT = 3;
export const LIVE_LIST_PAGE_SIZE = 10;

const LIVE_SKELETON_HINTS = {
    hubTaken: 'nodal_skeleton_hint_live_hub_taken_count',
    hubHosted: 'nodal_skeleton_hint_live_hub_hosted_count',
    taken: 'nodal_skeleton_hint_live_taken_count',
    hosted: 'nodal_skeleton_hint_live_hosted_count',
    picker: 'nodal_skeleton_hint_picker_count'
};

function getLiveSkeletonHintCount(key, { max, fallback }) {
    try {
        const raw = localStorage.getItem(key);
        if (raw === null || raw === '') return fallback;
        const parsed = parseInt(raw, 10);
        if (!Number.isFinite(parsed) || parsed < 0) return fallback;
        if (parsed === 0) return 0;
        return Math.min(max, Math.max(1, parsed));
    } catch {
        return fallback;
    }
}

function saveLiveSkeletonHintCount(key, count, { max }) {
    try {
        const normalized = Number.isFinite(count) ? Math.min(max, Math.max(0, Math.round(count))) : 0;
        localStorage.setItem(key, String(normalized));
    } catch {}
}

function buildLiveTakenSkeletonCardHtml(idx = 0) {
    const titleWidths = ['w-3/5', 'w-1/2', 'w-2/3', 'w-7/12'];
    const metaWidths = ['w-2/3', 'w-1/2', 'w-3/5', 'w-7/12'];
    return `
        <div class="nodal-skeleton-card bg-gray-900/70 border border-gray-700/70 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div class="min-w-0 flex-1 space-y-1">
                <div class="flex flex-wrap items-center gap-2">
                    <div class="h-[22px] w-16 nodal-skeleton rounded"></div>
                    <div class="h-[22px] w-20 nodal-skeleton rounded"></div>
                    <div class="h-3.5 w-24 nodal-skeleton rounded"></div>
                </div>
                <div class="h-5 sm:h-6 ${titleWidths[idx % titleWidths.length]} nodal-skeleton rounded"></div>
                <div class="h-4 ${metaWidths[idx % metaWidths.length]} nodal-skeleton rounded"></div>
            </div>
            <div class="live-session-card-actions flex flex-wrap items-center gap-2 shrink-0">
                <div class="h-[34px] w-full sm:w-24 nodal-skeleton rounded-xl shrink-0"></div>
            </div>
        </div>
    `;
}

function buildLiveHostedSkeletonCardHtml(idx = 0) {
    const titleWidths = ['w-3/5', 'w-1/2', 'w-2/3', 'w-7/12'];
    const metaWidths = ['w-2/3', 'w-1/2', 'w-3/5', 'w-7/12'];
    return `
        <div class="nodal-skeleton-card bg-gray-900/70 border border-gray-700/70 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div class="min-w-0 flex-1 space-y-1">
                <div class="flex flex-wrap items-center gap-2">
                    <div class="h-[22px] w-16 nodal-skeleton rounded"></div>
                    <div class="h-[22px] w-24 nodal-skeleton rounded"></div>
                    <div class="h-3.5 w-24 nodal-skeleton rounded"></div>
                </div>
                <div class="h-5 sm:h-6 ${titleWidths[idx % titleWidths.length]} nodal-skeleton rounded"></div>
                <div class="h-4 ${metaWidths[idx % metaWidths.length]} nodal-skeleton rounded"></div>
            </div>
            <div class="live-session-card-actions live-hosted-card-actions flex flex-col items-stretch gap-2 w-full sm:w-auto shrink-0">
                <div class="h-[34px] w-full sm:w-[168px] nodal-skeleton rounded-xl"></div>
                <div class="flex items-center gap-2 w-full">
                    <div class="h-[34px] flex-1 sm:w-20 nodal-skeleton rounded-xl"></div>
                    <div class="h-[34px] w-[76px] nodal-skeleton rounded-xl"></div>
                </div>
            </div>
        </div>
    `;
}

function buildLivePickerSkeletonRowHtml(idx = 0) {
    const titleWidths = ['w-3/5', 'w-1/2', 'w-2/3', 'w-7/12'];
    return `
        <div class="nodal-skeleton-card bg-gray-900/75 border border-gray-700/80 rounded-xl p-3 flex items-center justify-between gap-3">
            <div class="min-w-0 flex-1 space-y-1">
                <div class="h-5 ${titleWidths[idx % titleWidths.length]} nodal-skeleton rounded"></div>
                <div class="h-[16.5px] w-2/5 nodal-skeleton rounded"></div>
            </div>
            <div class="h-[26px] w-[58px] nodal-skeleton rounded-lg shrink-0"></div>
        </div>
    `;
}

function populateLiveSkeleton(skeletonEl, kind, count) {
    if (!skeletonEl) return;
    if (count <= 0) {
        const minH = kind === 'picker' ? 'min-h-[60px]' : 'min-h-[76px]';
        skeletonEl.innerHTML = `
            <div class="nodal-skeleton-card bg-gray-900/50 border border-gray-700/60 rounded-xl p-5 flex items-center justify-center ${minH}">
                <div class="h-3.5 w-48 max-w-full nodal-skeleton rounded"></div>
            </div>
        `;
        return;
    }
    const builder = kind === 'hosted'
        ? buildLiveHostedSkeletonCardHtml
        : (kind === 'picker' ? buildLivePickerSkeletonRowHtml : buildLiveTakenSkeletonCardHtml);
    skeletonEl.innerHTML = Array.from({ length: count }, (_, idx) => builder(idx)).join('');
}

function setRegionLoading(regionId, isLoading, skeletonEl = null) {
    const region = regionId ? document.getElementById(regionId) : null;
    if (region) {
        region.setAttribute('data-loading', isLoading ? 'true' : 'false');
        region.setAttribute('aria-busy', isLoading ? 'true' : 'false');
    }
    if (skeletonEl) {
        skeletonEl.classList.toggle('hidden', !isLoading);
    }
}
export const LIVE_ROOM_INACTIVITY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const takenListState = {
    items: [],
    visibleCount: LIVE_LIST_PAGE_SIZE,
    cloudCursor: null,
    hasMoreCloud: false,
    loadingMore: false
};
const hostedListState = {
    items: [],
    visibleCount: LIVE_LIST_PAGE_SIZE,
    cloudCursor: null,
    hasMoreCloud: false,
    loadingMore: false
};

let liveAuthResetListenerAttached = false;
let liveTakenIntersectionObserver = null;
let liveHostedIntersectionObserver = null;
let liveTakenHasScrolledSinceOpen = false;
let liveHostedHasScrolledSinceOpen = false;
let liveTakenScrollListenerAttached = false;
let liveHostedScrollListenerAttached = false;

let liveQuizStatsState = {
    uid: null,
    data: null,
    isLoading: false,
    loaded: false
};
let liveQuizStatsLoadSeq = 0;

function createEmptyLiveListState(uid = null) {
    return {
        items: [],
        cursor: null,
        hasMore: true,
        isLoading: false,
        loadedMode: 'none',
        uid: uid || null
    };
}

function resolveLivePaginationUid() {
    if (getActiveAuthProvider() !== 'firebase') return null;
    return state.currentUser?.uid || activeUid || null;
}

function syncLegacyLiveListMirror(kind = 'taken') {
    if (kind === 'hosted') {
        const src = state.liveHosted || createEmptyLiveListState();
        cachedHubHostedRecords = Array.isArray(src.items) ? src.items : [];
        hostedListState.items = cachedHubHostedRecords;
        hostedListState.cloudCursor = src.cursor || null;
        hostedListState.hasMoreCloud = Boolean(src.hasMore);
        hostedListState.loadingMore = Boolean(src.isLoading);
    } else {
        const src = state.liveTaken || createEmptyLiveListState();
        cachedHubJoinedRecords = Array.isArray(src.items) ? src.items : [];
        takenListState.items = cachedHubJoinedRecords;
        takenListState.cloudCursor = src.cursor || null;
        takenListState.hasMoreCloud = Boolean(src.hasMore);
        takenListState.loadingMore = Boolean(src.isLoading);
    }
}

export function resetLivePaginationState({ clearSessionCache = true, uid = null } = {}) {
    state.liveTaken = createEmptyLiveListState(uid);
    state.liveHosted = createEmptyLiveListState(uid);
    takenListState.items = [];
    takenListState.visibleCount = LIVE_LIST_PAGE_SIZE;
    takenListState.cloudCursor = null;
    takenListState.hasMoreCloud = false;
    takenListState.loadingMore = false;
    hostedListState.items = [];
    hostedListState.visibleCount = LIVE_LIST_PAGE_SIZE;
    hostedListState.cloudCursor = null;
    hostedListState.hasMoreCloud = false;
    hostedListState.loadingMore = false;
    cachedHubJoinedRecords = [];
    cachedHubHostedRecords = [];
    hostedReuseQueryCache.clear();
    if (clearSessionCache || liveQuizStatsState.uid !== (uid || null)) {
        liveQuizStatsLoadSeq += 1;
        liveQuizStatsState = {
            uid: uid || null,
            data: null,
            isLoading: false,
            loaded: false
        };
    }
    if (clearSessionCache) {
        delete sessionLiveHistoryCache[constants.LIVE_JOINED_HISTORY_KEY];
        delete sessionLiveHistoryCache[constants.LIVE_HOSTED_HISTORY_KEY];
    }
}

function ensureLiveAuthResetListener() {
    if (liveAuthResetListenerAttached) return;
    if (typeof firebaseAdapter?.onAuthStateChanged !== 'function') return;
    try {
        liveAuthResetListenerAttached = true;
        firebaseAdapter.onAuthStateChanged((user) => {
            const nextUid = user && !user.isAnonymous ? user.uid : null;
            const prevTakenUid = state.liveTaken?.uid || null;
            const prevHostedUid = state.liveHosted?.uid || null;
            if (prevTakenUid !== nextUid || prevHostedUid !== nextUid) {
                resetLivePaginationState({ clearSessionCache: true, uid: nextUid });
                renderLiveHubKpiCards();
            }
        });
    } catch {
        liveAuthResetListenerAttached = false;
    }
}

function ensureLivePaginationAccountScope() {
    ensureLiveAuthResetListener();
    const currentUid = resolveLivePaginationUid();
    if (!state.liveTaken || typeof state.liveTaken !== 'object') {
        state.liveTaken = createEmptyLiveListState(currentUid);
    }
    if (!state.liveHosted || typeof state.liveHosted !== 'object') {
        state.liveHosted = createEmptyLiveListState(currentUid);
    }
    if (state.liveTaken.uid !== currentUid || state.liveHosted.uid !== currentUid) {
        resetLivePaginationState({ clearSessionCache: true, uid: currentUid });
    }
    return currentUid;
}

export function getLiveTakenState() {
    ensureLivePaginationAccountScope();
    return state.liveTaken;
}

export function getLiveHostedState() {
    ensureLivePaginationAccountScope();
    return state.liveHosted;
}

export function resolveLiveSeriesKey(recordOrRoom = {}) {
    if (recordOrRoom && typeof recordOrRoom.liveSeriesKey === 'string' && recordOrRoom.liveSeriesKey.trim()) {
        return recordOrRoom.liveSeriesKey.trim();
    }
    if (recordOrRoom && typeof recordOrRoom.sourceQuizKey === 'string' && recordOrRoom.sourceQuizKey.trim()) {
        const hostUid = String(recordOrRoom.hostUid || 'host').trim() || 'host';
        return `quiz:${hostUid}:${recordOrRoom.sourceQuizKey.trim()}`;
    }
    const code = String(recordOrRoom?.roomCode || 'LIVE').trim().toUpperCase() || 'LIVE';
    const createdAt = Number(recordOrRoom?.createdAt) || 0;
    return createdAt > 0 ? `room:${code}_${createdAt}` : `room:${code}_${String(recordOrRoom?.sessionId || '0')}`;
}

export function buildLiveTakeSessionId(roomCode = '', createdAt = 0, rematchCount = 0) {
    const cleanCode = String(roomCode || 'LIVE').trim().toUpperCase() || 'LIVE';
    const ts = Number(createdAt) || Date.now();
    const rc = Number(rematchCount) || 0;
    return rc > 0 ? `${cleanCode}_${ts}_r${rc}` : `${cleanCode}_${ts}`;
}

export function buildRoomActivityPatch(now = Date.now()) {
    return {
        lastActivityAt: now,
        expiresAt: now + LIVE_ROOM_INACTIVITY_TTL_MS
    };
}

export function isLiveRoomExpired(room, now = Date.now()) {
    if (!room || typeof room !== 'object') return false;
    const explicitExpiry = Number(room.expiresAt) || 0;
    const lastActivity = Number(room.lastActivityAt) || Number(room.settingsUpdatedAt) || Number(room.createdAt) || 0;
    if (lastActivity > 0) {
        return (now - lastActivity) > LIVE_ROOM_INACTIVITY_TTL_MS;
    }
    if (explicitExpiry > 0) {
        return now > explicitExpiry;
    }
    return false;
}

const ACTIVE_LIVE_ROOM_STATUSES = new Set([
    'lobby',
    'question',
    'active',
    'reveal',
    'leaderboard'
]);
const NON_REUSABLE_LIVE_ROOM_STATUSES = new Set([
    'closed',
    'archived',
    'ended',
    'ended_permanently',
    'finished',
    'deleted'
]);

export function isLiveRoomReusable(room, hostUid, now = Date.now()) {
    if (!room || typeof room !== 'object' || Array.isArray(room)) return false;
    const ownerUid = String(hostUid || '').trim();
    if (!ownerUid || String(room.hostUid || '').trim() !== ownerUid) return false;

    const status = String(room.status || '').trim().toLowerCase();
    if (!status || NON_REUSABLE_LIVE_ROOM_STATUSES.has(status) || !ACTIVE_LIVE_ROOM_STATUSES.has(status)) {
        return false;
    }

    if (
        room.isClosed === true ||
        room.closed === true ||
        room.isArchived === true ||
        room.archived === true ||
        room.archivedToR2 === true ||
        room.endedByAdmin === true ||
        Boolean(room.closedAt) ||
        Boolean(room.archivedAt) ||
        room.canRehost === false ||
        room.rehostable === false ||
        room.allowRematch === false
    ) {
        return false;
    }

    const explicitExpiry = Number(room.expiresAt) || 0;
    if (explicitExpiry > 0 && now > explicitExpiry) return false;
    if (isLiveRoomExpired(room, now)) return false;

    return true;
}

async function pruneExpiredRoomIfOwned(db, rtdb, roomCode, room, currentUid) {
    if (!db || !rtdb || !roomCode || !currentUid || room?.hostUid !== currentUid) return;
    const { ref, remove } = rtdb;
    await remove(ref(db, `liveSessionKeys/${roomCode}`)).catch(() => {});
    await remove(ref(db, `liveSessions/${roomCode}`)).catch(() => {});
}

export function consolidateLiveHistorySeries(records = [], { kind = 'joined', currentUid = null } = {}) {
    const groups = new Map();
    for (const rec of (Array.isArray(records) ? records : [])) {
        if (!rec || typeof rec !== 'object') continue;
        if (kind === 'joined') {
            if (rec.didParticipate === false) continue;
            if (currentUid && rec.participantUid && String(rec.participantUid) !== String(currentUid)) continue;
        } else if (kind === 'hosted') {
            if (currentUid && rec.hostUid && String(rec.hostUid) !== String(currentUid)) continue;
        }

        const seriesKey = resolveLiveSeriesKey(rec);
        const sid = String(
            rec.sessionId
            || rec.id
            || buildLiveTakeSessionId(rec.roomCode, rec.createdAt, rec.rematchCount)
        );
        if (!groups.has(seriesKey)) {
            groups.set(seriesKey, new Map());
        }
        const seriesMap = groups.get(seriesKey);
        const existing = seriesMap.get(sid);
        if (!existing || (Number(rec.endedAt) || 0) >= (Number(existing.endedAt) || 0)) {
            const sanitized = { ...rec, sessionId: sid, liveSeriesKey: seriesKey };
            if (kind === 'joined') delete sanitized.questionBreakdown;
            seriesMap.set(sid, sanitized);
        }
    }

    const consolidated = [];
    for (const [seriesKey, seriesMap] of groups.entries()) {
        const takes = Array.from(seriesMap.values())
            .sort((a, b) => (Number(a.endedAt) || Number(a.createdAt) || 0) - (Number(b.endedAt) || Number(b.createdAt) || 0))
            .map((t, idx) => ({ ...t, takeNumber: idx + 1 }));
        if (takes.length === 0) continue;

        const latest = takes[takes.length - 1];
        const latestEndedAt = Number(latest.endedAt) || Number(latest.createdAt) || 0;
        if (kind === 'hosted') {
            const avgClassAccuracyPct = Math.round(
                takes.reduce((sum, t) => sum + (Number(t.classAccuracyPct) || 0), 0) / takes.length
            );
            const hasAnyHostPersonal = takes.some((t) => Boolean(t.hostPersonalStats && typeof t.hostPersonalStats === 'object'));
            consolidated.push({
                ...latest,
                liveSeriesKey: seriesKey,
                _seriesKey: seriesKey,
                _takes: takes,
                _takeCount: takes.length,
                _latestEndedAt: latestEndedAt,
                _avgClassAccuracyPct: avgClassAccuracyPct,
                _hasAnyHostPersonal: hasAnyHostPersonal
            });
        } else {
            const avgAccuracyPct = Math.round(
                takes.reduce((sum, t) => sum + (Number(t.accuracyPct) || 0), 0) / takes.length
            );
            const bestScore = Math.max(...takes.map((t) => Number(t.score) || 0));
            const positiveRanks = takes.map((t) => Number(t.rank) || 0).filter((r) => r > 0);
            const bestRank = positiveRanks.length > 0 ? Math.min(...positiveRanks) : 0;
            consolidated.push({
                ...latest,
                liveSeriesKey: seriesKey,
                _seriesKey: seriesKey,
                _takes: takes,
                _takeCount: takes.length,
                _latestEndedAt: latestEndedAt,
                _avgAccuracyPct: avgAccuracyPct,
                _bestScore: bestScore,
                _bestRank: bestRank
            });
        }
    }

    consolidated.sort((a, b) => (Number(b._latestEndedAt) || 0) - (Number(a._latestEndedAt) || 0));
    return consolidated;
}

export function buildLiveSeriesStatsBundle(records = [], selectedRecord, { kind = 'joined', currentUid = null } = {}) {
    const emptySummary = kind === 'hosted'
        ? { totalTakes: 0, avgClassAccuracyPct: 0, bestClassAccuracyPct: 0, highestTopScore: 0, totalParticipantsAcrossTakes: 0 }
        : { totalTakes: 0, bestScore: 0, avgScore: 0, bestAccuracyPct: 0, avgAccuracyPct: 0, bestRank: 0, bestStreak: 0 };

    if (!selectedRecord || typeof selectedRecord !== 'object') {
        return { seriesKey: '', takes: [], summary: emptySummary, selectedTakeIndex: -1 };
    }

    const seriesKey = resolveLiveSeriesKey(selectedRecord);
    const uidFilter = (kind === 'joined' && currentUid) ? String(currentUid) : null;

    const candidates = [...(Array.isArray(records) ? records : []), selectedRecord].filter((rec) => {
        if (!rec || typeof rec !== 'object') return false;
        if (resolveLiveSeriesKey(rec) !== seriesKey) return false;
        if (kind === 'joined') {
            if (rec.didParticipate === false) return false;
            if (uidFilter && rec.participantUid && String(rec.participantUid) !== uidFilter) return false;
        } else if (kind === 'hosted') {
            if (currentUid && rec.hostUid && String(rec.hostUid) !== String(currentUid)) return false;
        }
        return true;
    });

    const dedupedMap = new Map();
    candidates.forEach((rec) => {
        const sid = String(
            rec.sessionId
            || rec.id
            || buildLiveTakeSessionId(rec.roomCode, rec.createdAt, rec.rematchCount)
        );
        const existing = dedupedMap.get(sid);
        if (!existing || (Number(rec.endedAt) || 0) >= (Number(existing.endedAt) || 0)) {
            const sanitized = { ...rec, sessionId: sid, liveSeriesKey: seriesKey };
            if (kind === 'joined') {
                delete sanitized.questionBreakdown;
            }
            dedupedMap.set(sid, sanitized);
        }
    });

    const takes = Array.from(dedupedMap.values())
        .sort((a, b) => (Number(a.endedAt) || Number(a.createdAt) || 0) - (Number(b.endedAt) || Number(b.createdAt) || 0))
        .map((rec, idx) => ({ ...rec, takeNumber: idx + 1 }));

    const selectedSid = String(
        selectedRecord.sessionId
        || selectedRecord.id
        || buildLiveTakeSessionId(selectedRecord.roomCode, selectedRecord.createdAt, selectedRecord.rematchCount)
    );
    let selectedTakeIndex = takes.findIndex((t) => t.sessionId === selectedSid);
    if (selectedTakeIndex < 0 && takes.length > 0) selectedTakeIndex = takes.length - 1;

    if (kind === 'hosted') {
        const totalTakes = takes.length;
        const avgClassAccuracyPct = totalTakes > 0
            ? Math.round(takes.reduce((sum, t) => sum + (Number(t.classAccuracyPct) || 0), 0) / totalTakes)
            : 0;
        const bestClassAccuracyPct = totalTakes > 0
            ? Math.max(...takes.map((t) => Number(t.classAccuracyPct) || 0))
            : 0;
        const highestTopScore = totalTakes > 0
            ? Math.max(...takes.map((t) => Number(t.topScore) || 0))
            : 0;
        const totalParticipantsAcrossTakes = takes.reduce((sum, t) => sum + (Number(t.playerCount) || 0), 0);
        return {
            seriesKey,
            takes,
            selectedTakeIndex,
            summary: {
                totalTakes,
                avgClassAccuracyPct,
                bestClassAccuracyPct,
                highestTopScore,
                totalParticipantsAcrossTakes
            }
        };
    }

    const totalTakes = takes.length;
    const bestScore = totalTakes > 0 ? Math.max(...takes.map((t) => Number(t.score) || 0)) : 0;
    const avgScore = totalTakes > 0 ? Math.round(takes.reduce((sum, t) => sum + (Number(t.score) || 0), 0) / totalTakes) : 0;
    const bestAccuracyPct = totalTakes > 0 ? Math.max(...takes.map((t) => Number(t.accuracyPct) || 0)) : 0;
    const avgAccuracyPct = totalTakes > 0 ? Math.round(takes.reduce((sum, t) => sum + (Number(t.accuracyPct) || 0), 0) / totalTakes) : 0;
    const positiveRanks = takes.map((t) => Number(t.rank) || 0).filter((r) => r > 0);
    const bestRank = positiveRanks.length > 0 ? Math.min(...positiveRanks) : 0;
    const bestStreak = totalTakes > 0 ? Math.max(...takes.map((t) => Number(t.bestStreak) || 0)) : 0;

    return {
        seriesKey,
        takes,
        selectedTakeIndex,
        summary: {
            totalTakes,
            bestScore,
            avgScore,
            bestAccuracyPct,
            avgAccuracyPct,
            bestRank,
            bestStreak
        }
    };
}

async function rtdbMod() {
    if (!cachedRtdbModule) {
        cachedRtdbModule = await import(
            `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-database.js`
        );
    }
    return cachedRtdbModule;
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function playLiveCue(kind) {
    if (state.isMuted) return;
    try {
        if (kind === 'tick') {
            playTone(680, 'sine', 0.06, 0.07);
        } else if (kind === 'submit') {
            playTone(523.25, 'sine', 0.08, 0.11);
        } else if (kind === 'correct') {
            playTone(587.33, 'sine', 0.12, 0.16);
            setTimeout(() => playTone(880, 'sine', 0.16, 0.18), 80);
        } else if (kind === 'incorrect') {
            playTone(220, 'triangle', 0.18, 0.14);
        } else if (kind === 'finish') {
            playTone(523.25, 'sine', 0.12, 0.15);
            setTimeout(() => playTone(659.25, 'sine', 0.12, 0.15), 110);
            setTimeout(() => playTone(783.99, 'sine', 0.25, 0.18), 220);
        }
    } catch {}
}

export function generateRoomCode(length = 6) {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    let out = '';
    for (let i = 0; i < length; i++) {
        out += alphabet[bytes[i] % alphabet.length];
    }
    return out;
}

export function generatePlayerQuestionOrder(totalQuestions, mode = 'original', rng = Math.random) {
    const count = Math.max(0, Number(totalQuestions) || 0);
    const indices = Array.from({ length: count }, (_, idx) => idx);
    if (mode !== 'per_player' && mode !== 'shared_shuffle') {
        return indices;
    }
    for (let i = indices.length - 1; i > 0; i--) {
        const j = Math.floor((typeof rng === 'function' ? rng() : Math.random()) * (i + 1));
        [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    return indices;
}

export function normalizeLiveSetupOptions(options = {}) {
    const pacingMode = options.pacingMode === 'self_paced' ? 'self_paced' : 'wait_all';
    const rawTimerMode = ['question', 'quiz', 'none'].includes(options.timerMode) ? options.timerMode : 'question';
    const timerMode = pacingMode === 'wait_all' && rawTimerMode === 'none' ? 'question' : rawTimerMode;
    const rawOrderMode = ['original', 'shared_shuffle', 'per_player'].includes(options.questionOrderMode)
        ? options.questionOrderMode
        : (options.shuffleQuestions ? 'shared_shuffle' : 'original');

    const summaryOnly = Boolean(options.summaryOnly);
    const secondChance = summaryOnly ? false : Boolean(options.secondChance);
    const allowChangeBeforeAdvance = secondChance ? false : Boolean(options.allowChangeBeforeAdvance);

    const parsedMaxPlayers = Number(options.maxPlayers);
    const maxPlayers = [20, 50, 100].includes(parsedMaxPlayers)
        ? parsedMaxPlayers
        : Math.min(100, Math.max(2, parsedMaxPlayers || 50));

    return {
        hostParticipating: Boolean(options.hostParticipating),
        hostNickname: String(options.hostNickname || '').trim().slice(0, 28),
        pacingMode,
        timerMode,
        questionDurationSec: Math.min(120, Math.max(10, Number(options.questionDurationSec) || 20)),
        quizTotalTimeSec: Math.min(7200, Math.max(60, Number(options.quizTotalTimeSec) || 600)),
        questionOrderMode: rawOrderMode,
        shuffleChoices: Boolean(options.shuffleChoices),
        summaryOnly,
        secondChance,
        maxExtraChances: Math.min(3, Math.max(1, Number(options.maxExtraChances) || 1)),
        allowChangeBeforeAdvance,
        scoringMode: options.scoringMode === 'accuracy_only' ? 'accuracy_only' : 'speed_streak',
        maxPlayers,
        allowLateJoin: options.allowLateJoin !== undefined ? Boolean(options.allowLateJoin) : true,
        autoAdvance: pacingMode === 'self_paced' ? false : Boolean(options.autoAdvance)
    };
}

export function buildLiveSessionPayloads(quiz, hostInfo = {}, options = {}) {
    if (!quiz || !Array.isArray(quiz.questions) || quiz.questions.length === 0) {
        throw new Error('Cannot host a live session for an empty quiz.');
    }

    const opts = normalizeLiveSetupOptions(options);
    const sourceQuestions = quiz.questions.map((q) => ({
        ...q,
        options: Array.isArray(q.options) ? [...q.options] : []
    }));

    if (opts.questionOrderMode === 'shared_shuffle') {
        for (let i = sourceQuestions.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [sourceQuestions[i], sourceQuestions[j]] = [sourceQuestions[j], sourceQuestions[i]];
        }
    }

    const questionsPublic = sourceQuestions.map((q, idx) => {
        const type = String(q.type || quiz.config?.questionType || 'multiple-choice').trim().toLowerCase();
        const optionList = Array.isArray(q.options) ? q.options.map((opt) => String(opt)) : [];
        if (opts.shuffleChoices && optionList.length > 1 && type !== 'true-or-false') {
            for (let i = optionList.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [optionList[i], optionList[j]] = [optionList[j], optionList[i]];
            }
        }
        return {
            index: idx,
            prompt: String(q.question || q.prompt || `Question ${idx + 1}`),
            type,
            options: optionList
        };
    });

    const keyAnswers = {};
    sourceQuestions.forEach((q, idx) => {
        const type = String(q.type || quiz.config?.questionType || 'multiple-choice').trim().toLowerCase();
        keyAnswers[idx] = {
            type,
            correctAnswer: q.answer ?? null,
            explanation: String(q.explanation || '')
        };
    });

    const now = Date.now();
    const hostUid = String(hostInfo.uid || '');
    const hostDisplayName = String(hostInfo.displayName || 'Host');

    const initialPlayers = {};
    if (opts.hostParticipating && hostUid) {
        initialPlayers[hostUid] = {
            nickname: opts.hostNickname || hostDisplayName || 'Host',
            score: 0,
            streak: 0,
            bestStreak: 0,
            correctCount: 0,
            answeredCount: 0,
            currentStep: 0,
            connected: true,
            isHost: true,
            joinedAt: now,
            ...(opts.questionOrderMode === 'per_player'
                ? { questionOrder: generatePlayerQuestionOrder(questionsPublic.length, 'per_player') }
                : {})
        };
    }

    const sourceQuizKey = options?.sourceQuizKey || null;
    const liveSeriesKey = options?.liveSeriesKey || (sourceQuizKey
        ? `quiz:${hostUid || 'host'}:${sourceQuizKey}`
        : `room:${hostUid || 'host'}_${now}`);

    const publicSession = {
        hostUid,
        hostName: hostDisplayName,
        hostParticipating: opts.hostParticipating,
        quizTitle: String(quiz.fileName || quiz.title || 'Live Quiz'),
        sourceQuizKey,
        liveSeriesKey,
        roundNumber: 1,
        rematchCount: 0,
        status: 'lobby',
        locked: false,
        paused: false,
        pausedBy: null,
        remainingMsOnPause: null,
        pacingMode: opts.pacingMode,
        timerMode: opts.timerMode,
        questionDurationSec: opts.questionDurationSec,
        quizTotalTimeSec: opts.quizTotalTimeSec,
        questionOrderMode: opts.questionOrderMode,
        shuffleChoices: opts.shuffleChoices,
        summaryOnly: opts.summaryOnly,
        secondChance: opts.secondChance,
        maxExtraChances: opts.maxExtraChances,
        allowChangeBeforeAdvance: opts.allowChangeBeforeAdvance,
        scoringMode: opts.scoringMode,
        maxPlayers: opts.maxPlayers,
        allowLateJoin: opts.allowLateJoin,
        autoAdvance: opts.autoAdvance,
        currentQuestionIndex: 0,
        questionStartedAt: 0,
        quizStartedAt: 0,
        totalQuestions: questionsPublic.length,
        createdAt: now,
        ...buildRoomActivityPatch(now),
        questionsPublic,
        ...(Object.keys(initialPlayers).length > 0 ? { players: initialPlayers } : {})
    };

    const privateKeyPayload = {
        hostUid,
        answers: keyAnswers
    };

    return { publicSession, privateKeyPayload };
}

export function buildSameRoomResetPatch(room = {}, quiz = null) {
    const totalQ = Number(room?.totalQuestions) || (Array.isArray(room?.questionsPublic) ? room.questionsPublic.length : 0);
    const playersMap = room?.players && typeof room.players === 'object' ? room.players : {};
    const resetPlayers = {};

    for (const [uid, p] of Object.entries(playersMap)) {
        if (!p || typeof p !== 'object') continue;
        resetPlayers[uid] = {
            nickname: String(p.nickname || 'Player'),
            score: 0,
            streak: 0,
            bestStreak: 0,
            correctCount: 0,
            answeredCount: 0,
            currentStep: 0,
            finishedAt: null,
            isHost: Boolean(p.isHost),
            connected: p.connected !== false,
            joinedAt: Number(p.joinedAt) || Date.now(),
            ...(room?.questionOrderMode === 'per_player'
                ? { questionOrder: generatePlayerQuestionOrder(totalQ, 'per_player') }
                : {})
        };
    }

    let rebuiltQuestionsPublic = null;
    let rebuiltKeyPayload = null;
    if (quiz && Array.isArray(quiz.questions) && quiz.questions.length > 0) {
        const rebuilt = buildLiveSessionPayloads(quiz, { uid: room.hostUid, displayName: room.hostName }, {
            hostParticipating: Boolean(room.hostParticipating),
            pacingMode: room.pacingMode,
            timerMode: room.timerMode,
            questionDurationSec: room.questionDurationSec,
            quizTotalTimeSec: room.quizTotalTimeSec,
            questionOrderMode: room.questionOrderMode,
            shuffleChoices: room.shuffleChoices,
            summaryOnly: room.summaryOnly,
            secondChance: room.secondChance,
            maxExtraChances: room.maxExtraChances,
            allowChangeBeforeAdvance: room.allowChangeBeforeAdvance,
            scoringMode: room.scoringMode,
            maxPlayers: room.maxPlayers,
            allowLateJoin: room.allowLateJoin,
            autoAdvance: room.autoAdvance
        });
        rebuiltQuestionsPublic = rebuilt.publicSession.questionsPublic;
        rebuiltKeyPayload = rebuilt.privateKeyPayload;
    }

    const nowReset = Date.now();
    const nextRematchCount = (Number(room?.rematchCount) || 0) + 1;
    const nextRoundNumber = (Number(room?.roundNumber) || ((Number(room?.rematchCount) || 0) + 1)) + 1;
    const sessionPatch = {
        status: 'lobby',
        paused: false,
        pausedBy: null,
        remainingMsOnPause: null,
        endedAt: null,
        endedByAdmin: null,
        currentQuestionIndex: 0,
        questionStartedAt: 0,
        quizStartedAt: 0,
        answers: null,
        revealedAnswer: null,
        revealedPerPlayer: null,
        sourceQuizKey: room?.sourceQuizKey || null,
        liveSeriesKey: resolveLiveSeriesKey(room),
        roundNumber: nextRoundNumber,
        rematchCount: nextRematchCount,
        ...buildRoomActivityPatch(nowReset),
        players: resetPlayers,
        ...(rebuiltQuestionsPublic ? { questionsPublic: rebuiltQuestionsPublic } : {})
    };

    return { sessionPatch, privateKeyPayload: rebuiltKeyPayload };
}

export function buildLobbySettingsUpdatePatch(room = {}, rawOptions = {}, hostInfo = {}, quiz = null) {
    const opts = normalizeLiveSetupOptions(rawOptions);
    const totalQ = Number(room?.totalQuestions) || (Array.isArray(room?.questionsPublic) ? room.questionsPublic.length : 0);
    const playersMap = room?.players && typeof room.players === 'object' ? room.players : {};
    const hostUid = String(room?.hostUid || hostInfo?.uid || '');

    const updatedPlayers = {};
    for (const [uid, p] of Object.entries(playersMap)) {
        if (!p || typeof p !== 'object') continue;
        if (uid === hostUid && !opts.hostParticipating) {
            continue;
        }
        updatedPlayers[uid] = {
            ...p,
            ...(uid === hostUid && opts.hostNickname ? { nickname: opts.hostNickname } : {}),
            ...(opts.questionOrderMode === 'per_player'
                ? {
                    questionOrder: (Array.isArray(p.questionOrder) && p.questionOrder.length === totalQ)
                        ? p.questionOrder
                        : generatePlayerQuestionOrder(totalQ, 'per_player')
                }
                : { questionOrder: null })
        };
    }

    if (opts.hostParticipating && hostUid && !updatedPlayers[hostUid]) {
        updatedPlayers[hostUid] = {
            nickname: opts.hostNickname || hostInfo?.displayName || room?.hostName || 'Host',
            score: 0,
            streak: 0,
            bestStreak: 0,
            correctCount: 0,
            answeredCount: 0,
            currentStep: 0,
            connected: true,
            isHost: true,
            joinedAt: Date.now(),
            ...(opts.questionOrderMode === 'per_player'
                ? { questionOrder: generatePlayerQuestionOrder(totalQ, 'per_player') }
                : {})
        };
    }

    let rebuiltQuestionsPublic = null;
    let rebuiltKeyPayload = null;
    if (quiz && Array.isArray(quiz.questions) && quiz.questions.length > 0) {
        const rebuilt = buildLiveSessionPayloads(quiz, { uid: hostUid, displayName: room.hostName }, opts);
        rebuiltQuestionsPublic = rebuilt.publicSession.questionsPublic;
        rebuiltKeyPayload = rebuilt.privateKeyPayload;
    }

    const nowUpd = Date.now();
    const sessionPatch = {
        hostParticipating: opts.hostParticipating,
        pacingMode: opts.pacingMode,
        timerMode: opts.timerMode,
        questionDurationSec: opts.questionDurationSec,
        quizTotalTimeSec: opts.quizTotalTimeSec,
        questionOrderMode: opts.questionOrderMode,
        shuffleChoices: opts.shuffleChoices,
        summaryOnly: opts.summaryOnly,
        secondChance: opts.secondChance,
        maxExtraChances: opts.maxExtraChances,
        allowChangeBeforeAdvance: opts.allowChangeBeforeAdvance,
        scoringMode: opts.scoringMode,
        maxPlayers: opts.maxPlayers,
        allowLateJoin: opts.allowLateJoin,
        autoAdvance: opts.autoAdvance,
        settingsUpdatedAt: nowUpd,
        ...buildRoomActivityPatch(nowUpd),
        players: updatedPlayers,
        ...(rebuiltQuestionsPublic ? { questionsPublic: rebuiltQuestionsPublic } : {})
    };

    return { sessionPatch, privateKeyPayload: rebuiltKeyPayload, normalizedOptions: opts };
}

export function evaluateLiveAnswer(keyRecord, choice) {
    if (!keyRecord || choice === null || choice === undefined) return false;
    const type = String(keyRecord.type || 'multiple-choice').trim().toLowerCase();
    const correct = keyRecord.correctAnswer;

    if (type === 'enumeration') {
        const expectedItems = (Array.isArray(correct) ? correct : String(correct || '').split(/[,|\n]/))
            .map((s) => String(s || '').trim().toLowerCase())
            .filter(Boolean)
            .sort();
        const userItems = (Array.isArray(choice) ? choice : String(choice || '').split(/[,|\n]/))
            .map((s) => String(s || '').trim().toLowerCase())
            .filter(Boolean)
            .sort();
        return expectedItems.length > 0
            && expectedItems.length === userItems.length
            && expectedItems.every((item, idx) => item === userItems[idx]);
    }

    const expectedStr = String(correct ?? '').trim().toLowerCase();
    const actualStr = String(choice ?? '').trim().toLowerCase();
    return Boolean(expectedStr && actualStr === expectedStr);
}

export function calculateLivePoints(isCorrect, elapsedMs = 0, durationSec = 20, prevStreak = 0, options = {}) {
    if (!isCorrect) return 0;
    const scoringMode = options?.scoringMode === 'accuracy_only' ? 'accuracy_only' : 'speed_streak';
    const attemptNumber = Math.max(1, Number(options?.attemptNumber) || 1);
    const retryMultiplier = Math.max(0.25, 1 - (attemptNumber - 1) * 0.25);

    let basePoints = 1000;
    if (scoringMode !== 'accuracy_only') {
        const totalMs = Math.max(1000, (Number(durationSec) || 20) * 1000);
        const clampedElapsed = Math.max(0, Math.min(totalMs, Number(elapsedMs) || 0));
        const speedRatio = Math.max(0, Math.min(1, 1 - (clampedElapsed / totalMs)));
        const speedBonus = Math.round(500 * speedRatio);
        const streakBonus = Math.min((Number(prevStreak) || 0) * 50, 250);
        basePoints = 500 + speedBonus + streakBonus;
    }

    return Math.round(basePoints * retryMultiplier);
}

export function computeOptionDistribution(questionObj, answersMap = {}, correctAnswer = null) {
    const qType = String(questionObj?.type || 'multiple-choice').trim().toLowerCase();
    const opts = (Array.isArray(questionObj?.options) && questionObj.options.length > 0)
        ? questionObj.options
        : (qType === 'true-or-false' ? ['True', 'False'] : []);

    if (opts.length === 0) return [];

    const answersArr = Object.values(answersMap || {}).filter((a) => a && typeof a === 'object' && a.choice !== undefined);
    const totalCount = answersArr.length;
    const expectedNorm = correctAnswer !== null && correctAnswer !== undefined
        ? String(correctAnswer).trim().toLowerCase()
        : null;

    return opts.map((opt, idx) => {
        const optNorm = String(opt).trim().toLowerCase();
        const count = answersArr.filter((a) => String(a.choice ?? '').trim().toLowerCase() === optNorm).length;
        return {
            label: String.fromCharCode(65 + idx),
            option: String(opt),
            count,
            percentage: totalCount > 0 ? Math.round((count / totalCount) * 100) : 0,
            isCorrect: expectedNorm !== null && optNorm === expectedNorm
        };
    });
}

export function buildSortedLeaderboard(playersMap = {}) {
    if (!playersMap || typeof playersMap !== 'object') return [];
    return Object.entries(playersMap)
        .filter(([, p]) => p && typeof p === 'object')
        .map(([uid, p]) => {
            const answeredCount = Number(p.answeredCount) || 0;
            const correctCount = Number(p.correctCount) || 0;
            return {
                uid,
                nickname: String(p.nickname || 'Player'),
                score: Number(p.score) || 0,
                streak: Number(p.streak) || 0,
                bestStreak: Number(p.bestStreak) || Number(p.streak) || 0,
                correctCount,
                answeredCount,
                accuracyPct: answeredCount > 0 ? Math.round((correctCount / answeredCount) * 100) : 0,
                currentStep: Number(p.currentStep) || 0,
                finishedAt: Number(p.finishedAt) || 0,
                connected: p.connected !== false,
                isHost: Boolean(p.isHost),
                joinedAt: Number(p.joinedAt) || 0,
                questionOrder: Array.isArray(p.questionOrder) ? p.questionOrder : null
            };
        })
        .sort((a, b) =>
            (b.score - a.score) ||
            (b.bestStreak - a.bestStreak) ||
            (a.finishedAt && b.finishedAt ? a.finishedAt - b.finishedAt : 0) ||
            (a.joinedAt - b.joinedAt)
        );
}

function neutralizeCsvCell(value) {
    let str = String(value ?? '');
    if (/^[=+\-@\t\r]/.test(str)) {
        str = `'${str}`;
    }
    if (/[",\n\r]/.test(str)) {
        str = `"${str.replace(/"/g, '""')}"`;
    }
    return str;
}

export function buildLiveResultsCsv(room = {}, leaderboard = []) {
    const header = ['Rank', 'Nickname', 'Role', 'Score', 'Correct', 'Answered', 'Accuracy (%)', 'Best Streak', 'Status'];
    const rows = [header.map(neutralizeCsvCell).join(',')];
    const totalQ = Number(room?.totalQuestions) || (room?.questionsPublic?.length || 0);

    leaderboard.forEach((p, idx) => {
        rows.push([
            idx + 1,
            p.nickname,
            p.isHost ? 'Host' : 'Player',
            p.score,
            p.correctCount,
            p.answeredCount,
            p.accuracyPct,
            p.bestStreak,
            p.finishedAt || p.currentStep >= totalQ ? 'Finished' : 'Active'
        ].map(neutralizeCsvCell).join(','));
    });

    return rows.join('\r\n');
}

export function evaluateLiveRoomAvailability(room, uid = null, roomCode = '', now = Date.now()) {
    const cleanCode = String(roomCode || '').trim().toUpperCase();
    if (!room || typeof room !== 'object') {
        return {
            ok: false,
            reason: 'not_found',
            title: 'Room Not Found',
            message: `Room ${cleanCode || ''} doesn't exist or has already been closed by the host.`.trim()
        };
    }
    if (room.status === 'finished') {
        return {
            ok: false,
            reason: 'finished',
            title: 'Live Quiz Ended',
            message: 'This live quiz session has already finished.'
        };
    }
    if (isLiveRoomExpired(room, now)) {
        return {
            ok: false,
            reason: 'expired',
            title: 'Live Room Expired',
            message: 'This live room has been inactive for over 7 days and is no longer available.'
        };
    }
    const existingPlayers = room.players && typeof room.players === 'object' ? room.players : {};
    const maxCap = Number(room.maxPlayers) || 50;
    if (uid && room.hostUid && room.hostUid === uid) {
        return {
            ok: true,
            isHostReconnect: true,
            room,
            playerCount: Object.keys(existingPlayers).length,
            maxPlayers: maxCap
        };
    }
    if (room.locked) {
        return {
            ok: false,
            reason: 'locked',
            title: 'Room Locked',
            message: 'This live room is currently locked by the host.'
        };
    }
    if (room.status !== 'lobby' && room.allowLateJoin === false) {
        return {
            ok: false,
            reason: 'late_join_disabled',
            title: 'Quiz Already Started',
            message: 'This live quiz has already started and late join is disabled.'
        };
    }
    if (uid && room.kicked?.[uid]) {
        return {
            ok: false,
            reason: 'kicked',
            title: 'Unable to Join',
            message: 'You cannot rejoin this live quiz room.'
        };
    }
    if ((!uid || !existingPlayers[uid]) && Object.keys(existingPlayers).length >= maxCap) {
        return {
            ok: false,
            reason: 'full',
            title: 'Room Full',
            message: `This live room has reached its ${maxCap}-player capacity.`
        };
    }
    return {
        ok: true,
        isHostReconnect: false,
        room,
        playerCount: Object.keys(existingPlayers).length,
        maxPlayers: maxCap
    };
}

export function normalizeRtdbArray(val) {
    if (Array.isArray(val)) return val;
    if (val && typeof val === 'object') {
        return Object.keys(val)
            .sort((a, b) => Number(a) - Number(b))
            .map((k) => val[k]);
    }
    return [];
}

export function buildHostedLiveReportRecord(room = {}, roomCode = '', leaderboard = [], sourceQuizKey = null, hostPersonalStats = null) {
    const questions = normalizeRtdbArray(room?.questionsPublic);
    const totalQuestions = Number(room?.totalQuestions) || questions.length;
    const questionBreakdown = questions.map((q, idx) => {
        const ansList = Object.values(room?.answers?.[idx] || {}).filter((a) => typeof a?.isCorrect === 'boolean');
        const correctCnt = ansList.filter((a) => a.isCorrect).length;
        const accPct = ansList.length > 0 ? Math.round((correctCnt / ansList.length) * 100) : 0;
        const rev = room?.revealedAnswer?.[idx] || null;
        const keyRec = hostPrivateKeyMap?.[idx] || null;
        const rawCorrect = rev?.correctAnswer !== undefined
            ? rev.correctAnswer
            : (keyRec?.correctAnswer !== undefined ? keyRec.correctAnswer : null);
        const rawExpl = String(rev?.explanation || keyRec?.explanation || '');
        return {
            questionIndex: idx,
            prompt: String(q?.prompt || ''),
            type: String(q?.type || keyRec?.type || ''),
            options: Array.isArray(q?.options) ? q.options.map((o) => String(o)) : [],
            correctAnswer: Array.isArray(rawCorrect)
                ? rawCorrect.map((v) => String(v))
                : (rawCorrect !== null && rawCorrect !== undefined ? String(rawCorrect) : null),
            explanation: rawExpl,
            correctCount: correctCnt,
            totalCount: ansList.length,
            accuracyPct: accPct
        };
    });

    const totalGraded = questionBreakdown.reduce((acc, q) => acc + q.totalCount, 0);
    const totalCorrect = questionBreakdown.reduce((acc, q) => acc + q.correctCount, 0);
    const classAccuracyPct = totalGraded > 0 ? Math.round((totalCorrect / totalGraded) * 100) : 0;

    const rematchNum = Number(room?.rematchCount) || 0;
    const effectiveSourceKey = sourceQuizKey || room?.sourceQuizKey || null;
    const effectiveSeriesKey = resolveLiveSeriesKey({
        ...room,
        roomCode,
        sourceQuizKey: effectiveSourceKey
    });

    const topLeaderboard = (Array.isArray(leaderboard) ? leaderboard : []).slice(0, 50).map((p) => {
        const pUid = p?.uid;
        const submittedAnswers = [];
        if (pUid && room?.answers) {
            questions.forEach((_, qIdx) => {
                const ans = room.answers?.[qIdx]?.[pUid];
                if (ans && typeof ans === 'object' && ans.choice !== undefined && ans.choice !== null) {
                    submittedAnswers.push({
                        questionIndex: qIdx,
                        userChoice: Array.isArray(ans.choice) ? ans.choice.map((c) => String(c)) : String(ans.choice),
                        isCorrect: ans.isCorrect === true,
                        pointsAwarded: Number(ans.pointsAwarded) || 0
                    });
                }
            });
        }
        return {
            ...p,
            answers: submittedAnswers
        };
    });

    return {
        sessionId: buildLiveTakeSessionId(roomCode, room?.createdAt, rematchNum),
        roomCode: String(roomCode || ''),
        hostUid: String(room?.hostUid || ''),
        quizTitle: String(room?.quizTitle || 'Live Quiz'),
        hostName: String(room?.hostName || 'Host'),
        sourceQuizKey: effectiveSourceKey,
        liveSeriesKey: effectiveSeriesKey,
        rematchCount: rematchNum,
        totalQuestions,
        playerCount: leaderboard.length,
        classAccuracyPct,
        topScore: leaderboard[0]?.score || 0,
        topLeaderboard,
        questionBreakdown,
        ...(hostPersonalStats && typeof hostPersonalStats === 'object' ? { hostPersonalStats } : {}),
        endedAt: Number(room?.endedAt) || Date.now(),
        createdAt: Number(room?.createdAt) || Date.now()
    };
}

export function buildJoinedLiveRecord(room = {}, roomCode = '', uid = '', leaderboard = []) {
    const questions = Array.isArray(room?.questionsPublic) ? room.questionsPublic : [];
    const totalQuestions = Number(room?.totalQuestions) || questions.length;
    const didParticipate = Boolean(uid && room?.players?.[uid]);
    const myPlayer = didParticipate ? room.players[uid] : {};
    const rankIdx = leaderboard.findIndex((p) => p.uid === uid);
    const rank = rankIdx >= 0 ? rankIdx + 1 : 0;
    const answeredCount = Number(myPlayer.answeredCount) || 0;
    const correctCount = Number(myPlayer.correctCount) || 0;
    const accuracyPct = answeredCount > 0 ? Math.round((correctCount / answeredCount) * 100) : 0;

    const answerReview = questions.map((_, step) => {
        const canonicalIdx = getCanonicalQuestionIndex(room, myPlayer, step);
        const q = questions[canonicalIdx] || {};
        const ans = room?.answers?.[canonicalIdx]?.[uid] || null;
        const rev = room?.revealedAnswer?.[canonicalIdx]
            || room?.revealedPerPlayer?.[step]?.[uid]
            || null;
        const correctAnswer = Array.isArray(rev?.correctAnswer)
            ? rev.correctAnswer.join(', ')
            : String(rev?.correctAnswer ?? '—');
        const userChoice = ans
            ? (Array.isArray(ans.choice) ? ans.choice.join(', ') : String(ans.choice))
            : 'No answer';
        return {
            step: step + 1,
            prompt: String(q?.prompt || ''),
            userChoice,
            correctAnswer,
            isCorrect: typeof ans?.isCorrect === 'boolean' ? ans.isCorrect : null,
            pointsAwarded: Number(ans?.pointsAwarded) || 0,
            explanation: String(rev?.explanation || '')
        };
    });

    const rematchNum = Number(room?.rematchCount) || 0;
    const effectiveSeriesKey = resolveLiveSeriesKey({ ...room, roomCode });

    return {
        sessionId: buildLiveTakeSessionId(roomCode, room?.createdAt, rematchNum),
        roomCode: String(roomCode || ''),
        participantUid: String(uid || ''),
        didParticipate,
        hostUid: String(room?.hostUid || ''),
        sourceQuizKey: room?.sourceQuizKey || null,
        liveSeriesKey: effectiveSeriesKey,
        rematchCount: rematchNum,
        quizTitle: String(room?.quizTitle || 'Live Quiz'),
        hostName: String(room?.hostName || 'Host'),
        nickname: String(myPlayer.nickname || 'Participant'),
        totalQuestions,
        rank,
        playerCount: leaderboard.length,
        score: Number(myPlayer.score) || 0,
        correctCount,
        answeredCount,
        accuracyPct,
        bestStreak: Number(myPlayer.bestStreak) || Number(myPlayer.streak) || 0,
        topLeaderboard: leaderboard.slice(0, 10),
        answerReview,
        endedAt: Number(room?.endedAt) || Date.now(),
        createdAt: Number(room?.createdAt) || Date.now()
    };
}

export function getCanonicalQuestionIndex(room, playerObj, step) {
    const safeStep = Math.max(0, Number(step) || 0);
    if (room?.questionOrderMode === 'per_player' && Array.isArray(playerObj?.questionOrder) && safeStep < playerObj.questionOrder.length) {
        const mapped = Number(playerObj.questionOrder[safeStep]);
        if (Number.isFinite(mapped)) return mapped;
    }
    return safeStep;
}

function getRevealInfoForActor(room, uid, roundStep, canonicalQIdx) {
    if (room?.summaryOnly && room?.status !== 'finished') {
        return null;
    }
    if (room?.questionOrderMode === 'per_player' && room?.revealedPerPlayer?.[roundStep]?.[uid]) {
        return room.revealedPerPlayer[roundStep][uid];
    }
    return room?.revealedAnswer?.[canonicalQIdx] || null;
}

async function handleGateFailure(gateResult, retryFn) {
    if (gateResult.reason === 'migration_required') {
        const { getNewDomainMigrationRedirectUrl } = await import('./domainMigration.js');
        window.location.href = getNewDomainMigrationRedirectUrl();
        return;
    }

    if (gateResult.reason === 'auth_required') {
        const goLogin = await customConfirm(
            escapeHtml(gateResult.message || 'Sign in with a Nodal Account to host a live quiz.'),
            gateResult.title || 'Sign In Required',
            'Sign In / Create Account',
            'Cancel',
            false
        );
        if (goLogin) {
            await openAccountAsModal(true);
        }
    }
}

function applyQuizConfigDefaultsToSetupModal(quiz) {
    const cfg = quiz?.config || {};
    const participateEl = document.getElementById('live-host-participate-toggle');
    const nickWrap = document.getElementById('live-host-nickname-wrap');
    const nickInput = document.getElementById('live-host-nickname-input');
    const pacingEl = document.getElementById('live-host-pacing-select');
    const timerModeEl = document.getElementById('live-host-timer-mode-select');
    const durationEl = document.getElementById('live-host-duration-select');
    const quizTimeEl = document.getElementById('live-host-quiz-time-select');
    const orderEl = document.getElementById('live-host-order-select');
    const shuffleChoicesEl = document.getElementById('live-host-shuffle-choices-toggle');
    const summaryEl = document.getElementById('live-host-summary-only-toggle');
    const secondChanceEl = document.getElementById('live-host-second-chance-toggle');
    const maxChancesEl = document.getElementById('live-host-max-chances-select');
    const allowChangeEl = document.getElementById('live-host-allow-change-toggle');
    const scoringEl = document.getElementById('live-host-scoring-select');
    const maxPlayersEl = document.getElementById('live-host-max-players-select');
    const lateJoinEl = document.getElementById('live-host-late-join-toggle');
    const autoAdvEl = document.getElementById('live-host-auto-advance-toggle');

    if (participateEl) participateEl.checked = false;
    if (nickWrap) nickWrap.classList.add('hidden');
    if (nickInput) {
        const userName = state.currentUser?.displayName || state.currentUser?.username || (state.currentUser?.email ? state.currentUser.email.split('@')[0] : 'Host');
        nickInput.value = String(userName).slice(0, 28);
    }

    if (pacingEl) pacingEl.value = 'wait_all';
    if (timerModeEl) {
        timerModeEl.value = (cfg.isTimed && cfg.timerMode === 'quiz') ? 'quiz' : 'question';
    }
    if (durationEl && cfg.questionTimeLimit && [15, 20, 30, 45, 60, 90, 120].includes(Number(cfg.questionTimeLimit))) {
        durationEl.value = String(cfg.questionTimeLimit);
    } else if (durationEl) {
        durationEl.value = '20';
    }
    if (quizTimeEl && cfg.totalTime && [300, 600, 900, 1800].includes(Number(cfg.totalTime))) {
        quizTimeEl.value = String(cfg.totalTime);
    } else if (quizTimeEl) {
        quizTimeEl.value = '600';
    }
    if (orderEl) {
        orderEl.value = cfg.shuffleQuestions ? 'shared_shuffle' : 'original';
    }
    if (shuffleChoicesEl) shuffleChoicesEl.checked = Boolean(cfg.shuffleChoices);

    const summaryDefault = Boolean(cfg.showAnswersInSummaryOnly || cfg.manualReveal);
    const secondChanceDefault = !summaryDefault && Boolean(cfg.secondChance);
    const allowChangeDefault = !secondChanceDefault && Boolean(cfg.allowChangeBeforeAdvance);

    if (summaryEl) summaryEl.checked = summaryDefault;
    if (secondChanceEl) secondChanceEl.checked = secondChanceDefault;
    if (maxChancesEl) maxChancesEl.value = String(Math.min(3, Math.max(1, Number(cfg.maxChances) || 1)));
    if (allowChangeEl) allowChangeEl.checked = allowChangeDefault;
    if (scoringEl) scoringEl.value = 'speed_streak';
    if (maxPlayersEl) maxPlayersEl.value = '50';
    if (lateJoinEl) lateJoinEl.checked = true;
    if (autoAdvEl) autoAdvEl.checked = false;

    syncLiveSetupModalDependencies();
}

function applyRoomSettingsToSetupModal(room) {
    if (!room || typeof room !== 'object') return;
    const participateEl = document.getElementById('live-host-participate-toggle');
    const nickInput = document.getElementById('live-host-nickname-input');
    const pacingEl = document.getElementById('live-host-pacing-select');
    const timerModeEl = document.getElementById('live-host-timer-mode-select');
    const durationEl = document.getElementById('live-host-duration-select');
    const quizTimeEl = document.getElementById('live-host-quiz-time-select');
    const orderEl = document.getElementById('live-host-order-select');
    const shuffleChoicesEl = document.getElementById('live-host-shuffle-choices-toggle');
    const summaryEl = document.getElementById('live-host-summary-only-toggle');
    const secondChanceEl = document.getElementById('live-host-second-chance-toggle');
    const maxChancesEl = document.getElementById('live-host-max-chances-select');
    const allowChangeEl = document.getElementById('live-host-allow-change-toggle');
    const scoringEl = document.getElementById('live-host-scoring-select');
    const maxPlayersEl = document.getElementById('live-host-max-players-select');
    const lateJoinEl = document.getElementById('live-host-late-join-toggle');
    const autoAdvEl = document.getElementById('live-host-auto-advance-toggle');

    if (participateEl) participateEl.checked = Boolean(room.hostParticipating);
    if (nickInput) {
        const hostPlayer = activeUid ? room.players?.[activeUid] : null;
        nickInput.value = String(hostPlayer?.nickname || lastHostedOptions?.hostNickname || room.hostName || 'Host').slice(0, 28);
    }
    if (pacingEl) pacingEl.value = room.pacingMode === 'self_paced' ? 'self_paced' : 'wait_all';
    if (timerModeEl) timerModeEl.value = ['question', 'quiz', 'none'].includes(room.timerMode) ? room.timerMode : 'question';
    if (durationEl && room.questionDurationSec) durationEl.value = String(room.questionDurationSec);
    if (quizTimeEl && room.quizTotalTimeSec) quizTimeEl.value = String(room.quizTotalTimeSec);
    if (orderEl) orderEl.value = ['original', 'shared_shuffle', 'per_player'].includes(room.questionOrderMode) ? room.questionOrderMode : 'original';
    if (shuffleChoicesEl) shuffleChoicesEl.checked = Boolean(room.shuffleChoices);
    if (summaryEl) summaryEl.checked = Boolean(room.summaryOnly);
    if (secondChanceEl) secondChanceEl.checked = Boolean(room.secondChance && !room.summaryOnly);
    if (maxChancesEl) maxChancesEl.value = String(Math.min(3, Math.max(1, Number(room.maxExtraChances) || 1)));
    if (allowChangeEl) allowChangeEl.checked = Boolean(room.allowChangeBeforeAdvance && !room.secondChance);
    if (scoringEl) scoringEl.value = room.scoringMode === 'accuracy_only' ? 'accuracy_only' : 'speed_streak';
    if (maxPlayersEl) maxPlayersEl.value = String([20, 50, 100].includes(Number(room.maxPlayers)) ? Number(room.maxPlayers) : 50);
    if (lateJoinEl) lateJoinEl.checked = room.allowLateJoin !== false;
    if (autoAdvEl) autoAdvEl.checked = Boolean(room.autoAdvance);

    syncLiveSetupModalDependencies();
}

function syncLiveSetupModalDependencies() {
    const participateEl = document.getElementById('live-host-participate-toggle');
    const nickWrap = document.getElementById('live-host-nickname-wrap');
    const nickInput = document.getElementById('live-host-nickname-input');
    const accountNoteEl = document.getElementById('live-host-account-name-note');
    const accountNameEl = document.getElementById('live-host-account-name');
    const pacingEl = document.getElementById('live-host-pacing-select');
    const timerModeEl = document.getElementById('live-host-timer-mode-select');
    const durationWrap = document.getElementById('live-host-duration-wrap');
    const quizTimeWrap = document.getElementById('live-host-quiz-time-wrap');
    const autoAdvanceWrap = document.getElementById('live-host-auto-advance-wrap');
    const summaryEl = document.getElementById('live-host-summary-only-toggle');
    const secondChanceEl = document.getElementById('live-host-second-chance-toggle');
    const maxChancesWrap = document.getElementById('live-host-max-chances-wrap');
    const allowChangeEl = document.getElementById('live-host-allow-change-toggle');

    const isSignedInHost = Boolean(state.currentUser?.uid && getActiveAuthProvider() === 'firebase');
    const hostDisplay = String(
        state.currentUser?.displayName
        || state.currentUser?.username
        || (state.currentUser?.email ? state.currentUser.email.split('@')[0] : '')
        || 'Host'
    ).trim().slice(0, 28);

    if (participateEl) {
        const showParticipate = participateEl.checked;
        if (isSignedInHost) {
            if (nickInput && hostDisplay) nickInput.value = hostDisplay;
            if (nickWrap) nickWrap.classList.add('hidden');
            if (accountNoteEl && accountNameEl) {
                accountNameEl.textContent = hostDisplay;
                accountNoteEl.classList.toggle('hidden', !showParticipate);
            }
        } else {
            if (accountNoteEl) accountNoteEl.classList.add('hidden');
            if (nickWrap) nickWrap.classList.toggle('hidden', !showParticipate);
        }
    }

    const pacing = pacingEl?.value || 'wait_all';
    if (timerModeEl) {
        const noneOpt = timerModeEl.querySelector('option[value="none"]');
        if (noneOpt) {
            noneOpt.disabled = pacing === 'wait_all';
        }
        if (pacing === 'wait_all' && timerModeEl.value === 'none') {
            timerModeEl.value = 'question';
        }
    }
    const timerMode = timerModeEl?.value || 'question';
    if (durationWrap) durationWrap.classList.toggle('hidden', timerMode !== 'question');
    if (quizTimeWrap) quizTimeWrap.classList.toggle('hidden', timerMode !== 'quiz');
    if (autoAdvanceWrap) autoAdvanceWrap.classList.toggle('hidden', pacing === 'self_paced');

    if (summaryEl && secondChanceEl && allowChangeEl) {
        if (summaryEl.checked) {
            secondChanceEl.checked = false;
            secondChanceEl.disabled = true;
        } else {
            secondChanceEl.disabled = false;
        }

        if (secondChanceEl.checked) {
            allowChangeEl.checked = false;
            allowChangeEl.disabled = true;
            summaryEl.checked = false;
            summaryEl.disabled = true;
        } else {
            allowChangeEl.disabled = false;
            summaryEl.disabled = false;
        }

        if (allowChangeEl.checked) {
            secondChanceEl.checked = false;
            secondChanceEl.disabled = true;
        }
    }

    if (maxChancesWrap && secondChanceEl) {
        maxChancesWrap.classList.toggle('hidden', !secondChanceEl.checked);
    }
}

function readLiveSetupOptionsFromModal() {
    return normalizeLiveSetupOptions({
        hostParticipating: document.getElementById('live-host-participate-toggle')?.checked,
        hostNickname: document.getElementById('live-host-nickname-input')?.value,
        pacingMode: document.getElementById('live-host-pacing-select')?.value,
        timerMode: document.getElementById('live-host-timer-mode-select')?.value,
        questionDurationSec: document.getElementById('live-host-duration-select')?.value,
        quizTotalTimeSec: document.getElementById('live-host-quiz-time-select')?.value,
        questionOrderMode: document.getElementById('live-host-order-select')?.value,
        shuffleChoices: document.getElementById('live-host-shuffle-choices-toggle')?.checked,
        summaryOnly: document.getElementById('live-host-summary-only-toggle')?.checked,
        secondChance: document.getElementById('live-host-second-chance-toggle')?.checked,
        maxExtraChances: document.getElementById('live-host-max-chances-select')?.value,
        allowChangeBeforeAdvance: document.getElementById('live-host-allow-change-toggle')?.checked,
        scoringMode: document.getElementById('live-host-scoring-select')?.value,
        maxPlayers: document.getElementById('live-host-max-players-select')?.value,
        allowLateJoin: document.getElementById('live-host-late-join-toggle')?.checked,
        autoAdvance: document.getElementById('live-host-auto-advance-toggle')?.checked
    });
}

export function syncLiveOfflineOverlays({ refreshIfOnline = false, forceHideForProbe = false } = {}) {
    const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    const probingInitial = !isInitialConnectivityChecked() && browserOnline;
    const online = isAppOnline();
    const showOfflineOverlay = !forceHideForProbe && !online && !probingInitial;
    const viewIds = ['live-hub-view', 'live-taken-view', 'live-hosted-view', 'live-view'];

    for (const viewId of viewIds) {
        const viewEl = document.getElementById(viewId);
        if (!viewEl) continue;
        const pageShell = viewEl.querySelector('.page-shell');
        const contentWrap = viewEl.querySelector('.live-offline-content-wrap');
        const overlayEl = viewEl.querySelector('.live-offline-overlay');
        if (pageShell) {
            pageShell.classList.toggle('live-offline-active', showOfflineOverlay);
        }
        if (overlayEl) {
            overlayEl.classList.toggle('hidden', !showOfflineOverlay);
        }
        if (contentWrap) {
            contentWrap.inert = showOfflineOverlay;
        }
    }

    if (online && refreshIfOnline) {
        const activeView = getActiveViewId();
        if (activeView === 'live-hub') {
            renderLiveHubView({ forceCloudRefresh: true }).catch(() => {});
        } else if (activeView === 'live-taken') {
            renderLiveTakenView({ forceCloudRefresh: true }).catch(() => {});
        } else if (activeView === 'live-hosted') {
            renderLiveHostedView({ forceCloudRefresh: true }).catch(() => {});
        }
    }
}

export async function returnFromLiveSession() {
    const originView = state.liveOriginView || 'live-hub';
    const originScrollY = typeof state.liveOriginScrollY === 'number' ? state.liveOriginScrollY : 0;
    state.liveOriginView = 'live-hub';
    state.liveOriginScrollY = 0;

    if (originView === 'history-fullscreen') {
        const { showAllHistoryFullScreen } = await import('./quiz/quizHistory.js');
        window.history.replaceState({ view: 'history-fullscreen' }, '', '#history');
        await showAllHistoryFullScreen(false, { resetPagination: false, restoreScrollY: originScrollY });
        return;
    }
    if (originView === 'downloads') {
        const { renderDownloadsView } = await import('./quiz/quizOffline.js');
        window.history.replaceState({ view: 'downloads' }, '', '#downloads');
        renderDownloadsView(false, { restoreScrollY: originScrollY });
        return;
    }
    if (originView === 'start') {
        window.history.replaceState({ view: 'start' }, '', '#home');
        showView('start', false, { restoreScrollY: originScrollY });
        return;
    }
    window.history.replaceState({ view: 'live-hub' }, '', viewToHash('live-hub'));
    showView('live-hub', false, { restoreScrollY: originScrollY });
}

export function navigateToLiveHub({ forceCloudRefresh = true } = {}) {
    state.liveOriginView = 'live-hub';
    state.liveOriginScrollY = 0;
    if (forceCloudRefresh) {
        pendingLiveHubForceRefresh = true;
    }
    window.history.replaceState({ view: 'live-hub' }, '', viewToHash('live-hub'));
    showView('live-hub', false);
}

export async function openHostLiveSetup(quizKey, { originView = null, originScrollY = null, fromOptionsMenu = false, preferredRoomCode = null, manageLoadingOverlay = true } = {}) {
    if (!isAppOnline()) {
        await customAlert('Live Quiz requires an active internet connection. Please reconnect and try again.', 'No Internet Connection', 'OK');
        return;
    }
    const gate = checkFeatureAccess('live_multiplayer_host');
    if (!gate.allowed) {
        await handleGateFailure(gate, () => openHostLiveSetup(quizKey, { originView, originScrollY, fromOptionsMenu, preferredRoomCode, manageLoadingOverlay }));
        return;
    }

    let quiz = state.quizHistory?.[quizKey];
    if (!quiz && quizKey && getActiveAuthProvider() === 'firebase' && state.currentUser?.uid && isAppOnline()) {
        if (manageLoadingOverlay) {
            showLoadingOverlay('Loading Quiz...', 'Fetching quiz from your library...');
        }
        let loadFailed = false;
        try {
            const loaded = await firebaseAdapter.loadQuizzesByKeys(state.currentUser.uid, [quizKey]);
            const fetchedQuiz = loaded?.items?.[quizKey] || Object.values(loaded?.items || {})[0] || null;
            if (fetchedQuiz) {
                state.quizHistory = state.quizHistory || {};
                state.quizHistory[quizKey] = fetchedQuiz;
                quiz = fetchedQuiz;
            }
        } catch (err) {
            loadFailed = true;
            console.warn('[LiveQuiz] Failed to hydrate quiz on demand:', err);
        } finally {
            if (manageLoadingOverlay) {
                hideLoadingOverlay();
            }
        }
        if (!quiz) {
            showToast(
                loadFailed ? 'Could not load quiz from your library. Please try again.' : 'This quiz is no longer in your library.',
                3500,
                loadFailed ? 'error' : 'warning'
            );
            return;
        }
    }
    if (!quiz || !Array.isArray(quiz.questions) || quiz.questions.length === 0) {
        showToast('Quiz has no questions to host.', 3000, 'error');
        return;
    }

    const resolvedOriginView = originView || getActiveViewId();
    const resolvedScrollY = (typeof originScrollY === 'number' && Number.isFinite(originScrollY))
        ? originScrollY
        : (window.scrollY || document.documentElement.scrollTop || 0);
    state.preModalScrollY = resolvedScrollY;
    if (resolvedOriginView !== 'live' && resolvedOriginView !== 'live-taken' && resolvedOriginView !== 'live-hosted') {
        state.liveOriginView = resolvedOriginView;
        state.liveOriginScrollY = resolvedScrollY;
    }

    const cleanPreferredCode = preferredRoomCode
        ? String(preferredRoomCode).trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
        : '';
    const hasPreferredCode = /^[A-Z0-9]{4,10}$/.test(cleanPreferredCode);

    pendingHostQuizKey = quizKey;
    pendingReuseRoomCode = hasPreferredCode ? cleanPreferredCode : null;
    pendingReuseQuizKey = hasPreferredCode ? quizKey : null;
    hostSetupModalMode = 'create';
    hostSetupReturnOptionsKey = fromOptionsMenu ? quizKey : null;
    const modal = document.getElementById('live-host-setup-modal');
    const backBtn = document.getElementById('live-host-setup-back-btn');
    if (backBtn) {
        backBtn.classList.toggle('hidden', !Boolean(hostSetupReturnOptionsKey && hostSetupModalMode === 'create' && !hasPreferredCode));
    }
    const reuseBadgeEl = document.getElementById('live-host-setup-reuse-badge');
    const reuseCodeEl = document.getElementById('live-host-setup-reuse-code');
    if (reuseBadgeEl) reuseBadgeEl.classList.toggle('hidden', !hasPreferredCode);
    if (reuseCodeEl) reuseCodeEl.textContent = hasPreferredCode ? cleanPreferredCode : '';
    const modalTitleEl = document.getElementById('live-host-setup-title');
    const modalSubmitEl = document.getElementById('live-host-setup-submit-btn');
    const titleEl = document.getElementById('live-host-setup-quiz-title');
    if (modalTitleEl) modalTitleEl.textContent = hasPreferredCode ? 'Host Again — Reuse Room Code' : 'Host Live Quiz';
    if (modalSubmitEl) modalSubmitEl.textContent = hasPreferredCode ? `Host with Code ${cleanPreferredCode}` : 'Create Live Lobby';
    if (titleEl) {
        titleEl.textContent = `${quiz.fileName || 'Untitled Quiz'} (${quiz.questions.length} questions)`;
    }
    applyQuizConfigDefaultsToSetupModal(quiz);
    if (modal) {
        const transitioningFromLiveOrHistoryModal = (
            (ALL_LIVE_MODAL_HASH_LIST.includes(window.location.hash) && window.location.hash !== LIVE_MODAL_HASHES.setup) ||
            window.location.hash === '#history-actions'
        );
        openLiveModalWithSubState(modal, LIVE_MODAL_HASHES.setup, { replace: transitioningFromLiveOrHistoryModal });
    }
}

async function resolveSignedInLiveIdentity() {
    try {
        await loadFirebaseConfig();
        if (isFirebaseConfigured()) {
            const authUser = await firebaseAdapter.waitForAuthReady().catch(() => null);
            if (authUser && !authUser.isAnonymous) {
                const profile = await getCurrentUser().catch(() => state.currentUser);
                const displayName = String(
                    profile?.displayName
                    || profile?.username
                    || authUser.displayName
                    || (authUser.email ? authUser.email.split('@')[0] : '')
                    || 'Player'
                ).trim().slice(0, 28) || 'Player';
                return {
                    isSignedIn: true,
                    uid: authUser.uid,
                    displayName
                };
            }
        }
    } catch {}

    if (state.currentUser?.uid && getActiveAuthProvider() === 'firebase') {
        const displayName = String(
            state.currentUser.displayName
            || state.currentUser.username
            || (state.currentUser.email ? state.currentUser.email.split('@')[0] : '')
            || 'Player'
        ).trim().slice(0, 28) || 'Player';
        return {
            isSignedIn: true,
            uid: state.currentUser.uid,
            displayName
        };
    }

    return { isSignedIn: false, uid: null, displayName: '' };
}

function saveActiveRoomsTrackerMap(map = {}) {
    try {
        const key = constants.LIVE_ACTIVE_ROOMS_KEY || 'nodal_live_active_rooms_v1';
        const safeMap = (map && typeof map === 'object' && !Array.isArray(map)) ? map : {};
        if (Object.keys(safeMap).length === 0) {
            sessionStorage.removeItem(key);
        } else {
            sessionStorage.setItem(key, JSON.stringify(safeMap));
        }
        localStorage.removeItem(key);
    } catch {}
}

function loadActiveRoomsTrackerMap() {
    try {
        const key = constants.LIVE_ACTIVE_ROOMS_KEY || 'nodal_live_active_rooms_v1';
        const raw = sessionStorage.getItem(key);
        if (raw) {
            const parsed = JSON.parse(raw);
            return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
        }
        return {};
    } catch {
        return {};
    }
}

function trackActiveLiveRoom(roomCode, entry) {
    if (!roomCode) return;
    const code = String(roomCode).trim().toUpperCase();
    const map = loadActiveRoomsTrackerMap();
    map[code] = {
        ...(map[code] || {}),
        ...entry,
        roomCode: code,
        updatedAt: Date.now()
    };
    saveActiveRoomsTrackerMap(map);
    if (getActiveAuthProvider() === 'firebase' && state.currentUser?.uid && isAppOnline()) {
        firebaseAdapter.saveActiveLiveRooms(state.currentUser.uid, map).catch(() => {});
    }
}

function untrackActiveLiveRoom(roomCode) {
    if (!roomCode) return;
    const code = String(roomCode).trim().toUpperCase();
    const map = loadActiveRoomsTrackerMap();
    if (code in map) {
        delete map[code];
        saveActiveRoomsTrackerMap(map);
        if (getActiveAuthProvider() === 'firebase' && state.currentUser?.uid && isAppOnline()) {
            firebaseAdapter.saveActiveLiveRooms(state.currentUser.uid, map).catch(() => {});
        }
    }
}

function persistActiveLiveSessionSnapshot({ roomCode, mode, uid, nickname = '', sourceQuizKey = null } = {}) {
    if (!roomCode || !mode) return;
    try {
        sessionStorage.setItem(ACTIVE_LIVE_SESSION_STORAGE_KEY, JSON.stringify({
            roomCode: String(roomCode).toUpperCase(),
            mode,
            uid: uid || null,
            nickname: String(nickname || ''),
            sourceQuizKey: sourceQuizKey || null,
            updatedAt: Date.now()
        }));
    } catch {}
}

function clearActiveLiveSessionSnapshot() {
    try {
        sessionStorage.removeItem(ACTIVE_LIVE_SESSION_STORAGE_KEY);
    } catch {}
}

async function reconnectAsHost(roomCode, preloadedRoom = null, uidOverride = null, sourceQuizKey = null) {
    showLoadingOverlay('Reopening Live Host Room...', `Connecting to room ${roomCode}...`);
    try {
        await loadFirebaseConfig();
        const identity = await resolveSignedInLiveIdentity();
        const uid = uidOverride || identity.uid || state.currentUser?.uid || null;
        if (!uid) {
            throw new Error('Sign in with your Nodal Account to resume hosting this room.');
        }

        const [db, rtdb] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
        const { ref, get } = rtdb;
        let room = preloadedRoom;
        if (!room) {
            const snap = await get(ref(db, `liveSessions/${roomCode}`));
            room = snap.exists() ? snap.val() : null;
        }
        if (!room || room.status === 'finished') {
            untrackActiveLiveRoom(roomCode);
            clearActiveLiveSessionSnapshot();
            throw new Error('This live quiz session has already ended.');
        }
        if (isLiveRoomExpired(room)) {
            await pruneExpiredRoomIfOwned(db, rtdb, roomCode, room, uid);
            untrackActiveLiveRoom(roomCode);
            clearActiveLiveSessionSnapshot();
            throw new Error('This live room has been inactive for over 7 days and is no longer available.');
        }
        if (room.hostUid !== uid) {
            throw new Error('Only the host account can reopen host controls for this room.');
        }

        if (sourceQuizKey) {
            lastHostedQuizKey = sourceQuizKey;
        }
        await subscribeToRoom(roomCode, 'host', uid);
        const keySnap = await get(ref(db, `liveSessionKeys/${roomCode}/answers`)).catch(() => null);
        if (keySnap?.exists()) {
            hostPrivateKeyMap = keySnap.val();
        }
        trackActiveLiveRoom(roomCode, {
            role: 'host',
            quizTitle: room.quizTitle || 'Live Quiz',
            status: room.status || 'lobby',
            sourceQuizKey: lastHostedQuizKey || null
        });
        showView('live');
        showToast(`Reconnected as Host to Room ${roomCode}!`, 2500, 'success');
        return true;
    } finally {
        hideLoadingOverlay();
    }
}

async function executeJoinRoomAsPlayer(roomCode, nickname, uidOverride = null, preloadedRoom = null) {
    showLoadingOverlay('Joining Live Room...', `Connecting to room ${roomCode}...`);
    try {
        await loadFirebaseConfig();
        if (!isFirebaseConfigured()) {
            throw new Error('Live Multiplayer requires a configured cloud project.');
        }

        let uid = uidOverride || null;
        if (!uid) {
            const identity = await resolveSignedInLiveIdentity();
            if (identity.isSignedIn && identity.uid) {
                uid = identity.uid;
            } else {
                const anonUser = await firebaseAdapter.signInAnonymouslyForGuest();
                uid = anonUser?.uid || null;
            }
        }
        if (!uid) throw new Error('Could not initialize participant session.');

        const [db, { ref, get, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
        let room = preloadedRoom;
        if (!room) {
            const snap = await get(ref(db, `liveSessions/${roomCode}`));
            room = snap.exists() ? snap.val() : null;
        }
        const availability = evaluateLiveRoomAvailability(room, uid, roomCode);
        if (!availability.ok) {
            const availErr = new Error(availability.message || 'This live room is unavailable.');
            availErr.alertTitle = availability.title || 'Room Unavailable';
            throw availErr;
        }
        if (availability.isHostReconnect) {
            hideLoadingOverlay();
            await reconnectAsHost(roomCode, availability.room, uid);
            return true;
        }

        room = availability.room;
        const existingPlayers = room?.players && typeof room.players === 'object' ? room.players : {};
        const existingP = existingPlayers[uid] || {};
        const cleanNick = String(nickname || existingP.nickname || 'Player').trim().slice(0, 28) || 'Player';
        const totalQ = Number(room?.totalQuestions) || (Array.isArray(room?.questionsPublic) ? room.questionsPublic.length : 0);
        const questionOrder = Array.isArray(existingP.questionOrder)
            ? existingP.questionOrder
            : (room?.questionOrderMode === 'per_player'
                ? generatePlayerQuestionOrder(totalQ, 'per_player')
                : null);

        await update(ref(db, `liveSessions/${roomCode}/players/${uid}`), {
            nickname: cleanNick,
            score: Number(existingP.score) || 0,
            streak: Number(existingP.streak) || 0,
            bestStreak: Number(existingP.bestStreak) || 0,
            correctCount: Number(existingP.correctCount) || 0,
            answeredCount: Number(existingP.answeredCount) || 0,
            currentStep: Number(existingP.currentStep) || 0,
            isHost: Boolean(existingP.isHost),
            connected: true,
            joinedAt: Number(existingP.joinedAt) || Date.now(),
            ...(questionOrder ? { questionOrder } : {})
        });

        trackActiveLiveRoom(roomCode, {
            role: 'player',
            quizTitle: room.quizTitle || 'Live Quiz',
            status: room.status || 'lobby',
            nickname: cleanNick
        });

        lockedJoinRoomCode = null;
        clearActiveDeepLink();
        const joinModal = document.getElementById('live-join-modal');
        const wasOnJoinHash = window.location.hash === LIVE_MODAL_HASHES.join;
        if (joinModal && !joinModal.classList.contains('hidden')) {
            closeLiveModalWithSubState(joinModal, LIVE_MODAL_HASHES.join, { skipHistoryBack: true });
        }
        await subscribeToRoom(roomCode, 'player', uid);
        if (wasOnJoinHash) {
            showView('live', false);
            window.history.replaceState({ view: 'live' }, '', '#live');
        } else {
            showView('live');
        }
        showToast(`Joined Room ${roomCode}!`, 2500, 'success');
        logAuditEvent('live_room_joined', {
            roomCode,
            quizTitle: room.quizTitle || 'Live Quiz',
            nickname: cleanNick
        }, { targetId: roomCode }).catch(() => {});
        return true;
    } finally {
        hideLoadingOverlay();
    }
}

export async function attemptAutoReconnectLiveSession() {
    if (activeRoomCode || handledDeepLinkJoin || hasPendingOrActiveDeepLink()) return false;
    let saved = null;
    try {
        const raw = sessionStorage.getItem(ACTIVE_LIVE_SESSION_STORAGE_KEY);
        if (raw) saved = JSON.parse(raw);
    } catch {
        saved = null;
    }
    if (!saved || !saved.roomCode || !saved.mode) return false;
    if (Date.now() - (Number(saved.updatedAt) || 0) > 12 * 60 * 60 * 1000) {
        clearActiveLiveSessionSnapshot();
        return false;
    }
    if (!isAppOnline()) return false;

    try {
        await loadFirebaseConfig();
        if (!isFirebaseConfigured()) return false;
        const identity = await resolveSignedInLiveIdentity();
        let uid = identity.uid || null;
        if (!uid) {
            const anon = await firebaseAdapter.signInAnonymouslyForGuest().catch(() => null);
            uid = anon?.uid || saved.uid || null;
        }
        if (!uid) return false;

        const [db, rtdb] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
        const { ref, get } = rtdb;
        const snap = await get(ref(db, `liveSessions/${saved.roomCode}`));
        if (!snap.exists()) {
            clearActiveLiveSessionSnapshot();
            untrackActiveLiveRoom(saved.roomCode);
            await customAlert('The live quiz room you were in has already ended.', 'Live Room Ended', 'OK');
            return false;
        }

        const room = snap.val();
        if (room?.status === 'finished') {
            clearActiveLiveSessionSnapshot();
            untrackActiveLiveRoom(saved.roomCode);
            await customAlert('The live quiz room you were in has already finished.', 'Live Quiz Ended', 'OK');
            return false;
        }
        if (isLiveRoomExpired(room)) {
            await pruneExpiredRoomIfOwned(db, rtdb, saved.roomCode, room, uid);
            clearActiveLiveSessionSnapshot();
            untrackActiveLiveRoom(saved.roomCode);
            await customAlert('This live room has been inactive for over 7 days and is no longer available.', 'Live Room Expired', 'OK');
            return false;
        }

        if (saved.mode === 'host' && room.hostUid === uid) {
            await reconnectAsHost(saved.roomCode, room, uid, saved.sourceQuizKey || null);
            return true;
        }

        if (room.kicked?.[uid]) {
            clearActiveLiveSessionSnapshot();
            untrackActiveLiveRoom(saved.roomCode);
            await customAlert('You were removed from this live session.', 'Removed from Room', 'OK');
            return false;
        }

        const nick = identity.isSignedIn
            ? identity.displayName
            : (saved.nickname || room.players?.[uid]?.nickname || 'Player');
        await executeJoinRoomAsPlayer(saved.roomCode, nick, uid, room);
        return true;
    } catch (err) {
        console.warn('[LiveMultiplayer] Auto-reconnect skipped:', err?.message || err);
        return false;
    }
}

export async function checkLiveRoomAvailability(rawCode) {
    const code = String(rawCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
    if (!code || code.length < 4) {
        return {
            ok: false,
            title: 'Invalid Room Code',
            message: 'Please enter a valid 4 to 10 character Live Room Code.'
        };
    }
    if (!isAppOnline()) {
        return {
            ok: false,
            title: 'No Internet Connection',
            message: 'Joining a Live Quiz requires an active internet connection. Please reconnect and try again.'
        };
    }

    const gate = checkFeatureAccess('live_multiplayer_join');
    if (!gate.allowed) {
        await handleGateFailure(gate, () => openJoinLiveModal(code, { validateRoomFirst: true, lockRoomCode: true }));
        return { ok: false, handled: true };
    }

    showLoadingOverlay('Checking Live Room...', `Verifying room ${code}...`);
    try {
        await loadFirebaseConfig();
        if (!isFirebaseConfigured()) {
            return {
                ok: false,
                title: 'Service Unavailable',
                message: 'Live Quiz cloud services are currently unavailable.'
            };
        }

        const identity = await resolveSignedInLiveIdentity();
        let uid = identity.uid;
        if (!uid) {
            const anonUser = await firebaseAdapter.signInAnonymouslyForGuest();
            uid = anonUser?.uid || null;
        }
        if (!uid) {
            return {
                ok: false,
                title: 'Session Error',
                message: 'Could not initialize participant session. Please try again.'
            };
        }

        const [db, { ref, get }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
        const snap = await get(ref(db, `liveSessions/${code}`));
        const evalResult = evaluateLiveRoomAvailability(snap.exists() ? snap.val() : null, uid, code);
        if (!evalResult.ok) {
            return evalResult;
        }
        return {
            ok: true,
            isHostReconnect: Boolean(evalResult.isHostReconnect),
            identity,
            code,
            uid,
            room: evalResult.room,
            playerCount: evalResult.playerCount,
            maxPlayers: evalResult.maxPlayers
        };
    } catch (err) {
        return {
            ok: false,
            title: 'Connection Error',
            message: err?.message || 'Unable to verify live room availability right now.'
        };
    } finally {
        hideLoadingOverlay();
    }
}

export async function openJoinLiveModal(prefillCode = '', { validateRoomFirst = false, lockRoomCode = false } = {}, _ageVerifiedBypass = false) {
    deferTutorialPromptIfOpen();
    if (!_ageVerifiedBypass) {
        const { requireAgeVerification } = await import('./helpers/compliance.js');
        await requireAgeVerification('join_live_quiz', () => openJoinLiveModal(prefillCode, { validateRoomFirst, lockRoomCode }, true));
        return;
    }
    if (!isAppOnline()) {
        clearActiveDeepLink();
        await customAlert('Joining a Live Quiz requires an active internet connection. Please reconnect and try again.', 'No Internet Connection', 'OK');
        return;
    }
    const gate = checkFeatureAccess('live_multiplayer_join');
    if (!gate.allowed) {
        await handleGateFailure(gate, () => openJoinLiveModal(prefillCode, { validateRoomFirst, lockRoomCode }));
        return;
    }

    const cleanPrefill = String(prefillCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
    if (lockRoomCode && cleanPrefill) {
        handledDeepLinkJoin = true;
    }
    lastPreVerifiedRoom = null;
    lockedJoinRoomCode = null;

    const verifiedBanner = document.getElementById('live-join-verified-banner');
    const verifiedTitle = document.getElementById('live-join-verified-title');
    const verifiedMeta = document.getElementById('live-join-verified-meta');
    const codeWrap = document.getElementById('live-join-code-wrap');
    const nickWrap = document.getElementById('live-join-nickname-wrap');
    const accountBadge = document.getElementById('live-join-account-badge');
    const accountNameEl = document.getElementById('live-join-account-name');

    let identity = null;
    if (validateRoomFirst && cleanPrefill) {
        const check = await checkLiveRoomAvailability(cleanPrefill);
        if (!check.ok) {
            clearActiveDeepLink();
            if (!check.handled) {
                await customAlert(escapeHtml(check.message || 'This live room is not available.'), check.title || 'Room Unavailable', 'OK');
            }
            return;
        }
        identity = check.identity || (await resolveSignedInLiveIdentity());
        if (check.isHostReconnect) {
            clearActiveDeepLink();
            try {
                await reconnectAsHost(check.code, check.room, check.uid);
            } catch (err) {
                await customAlert(escapeHtml(err?.message || 'Unable to reopen host room.'), 'Host Reconnect Error', 'OK');
            }
            return;
        }
        if (identity?.isSignedIn) {
            clearActiveDeepLink();
            try {
                await executeJoinRoomAsPlayer(check.code, identity.displayName, check.uid, check.room);
            } catch (err) {
                await customAlert(escapeHtml(err?.message || 'Unable to join room.'), err?.alertTitle || 'Join Failed', 'OK');
            }
            return;
        }

        lastPreVerifiedRoom = { code: check.code, uid: check.uid, room: check.room };
        if (verifiedBanner && verifiedTitle && verifiedMeta) {
            verifiedTitle.textContent = check.room?.quizTitle || 'Live Quiz Room';
            const statusText = check.room?.status === 'lobby' ? 'Lobby Open' : 'In Progress (Late Join Allowed)';
            verifiedMeta.textContent = `Room ${check.code} • Host: ${check.room?.hostName || 'Host'} • ${check.playerCount}/${check.maxPlayers} players • ${statusText}`;
            verifiedBanner.classList.remove('hidden');
        }
    } else if (verifiedBanner) {
        verifiedBanner.classList.add('hidden');
    }

    if (!identity) {
        identity = await resolveSignedInLiveIdentity();
    }

    const modal = document.getElementById('live-join-modal');
    const codeInput = document.getElementById('live-join-code-input');
    const nickInput = document.getElementById('live-join-nickname-input');

    const shouldHideCodeInput = Boolean(lockRoomCode && cleanPrefill);
    if (shouldHideCodeInput) {
        lockedJoinRoomCode = cleanPrefill;
    }
    if (codeWrap) {
        codeWrap.classList.toggle('hidden', shouldHideCodeInput);
    }

    if (codeInput) {
        codeInput.value = cleanPrefill;
        codeInput.readOnly = shouldHideCodeInput;
    }

    if (identity?.isSignedIn) {
        if (nickWrap) nickWrap.classList.add('hidden');
        if (accountBadge && accountNameEl) {
            accountNameEl.textContent = identity.displayName;
            accountBadge.classList.remove('hidden');
        }
        if (nickInput) nickInput.value = identity.displayName;
    } else {
        if (nickWrap) nickWrap.classList.remove('hidden');
        if (accountBadge) accountBadge.classList.add('hidden');
        if (nickInput && !nickInput.value) nickInput.value = '';
    }

    if (modal) {
        openLiveModalWithSubState(modal, LIVE_MODAL_HASHES.join);
        setTimeout(() => {
            const targetFocusEl = (!shouldHideCodeInput && codeInput && !codeInput.value)
                ? codeInput
                : (!identity?.isSignedIn ? nickInput : null);
            if (targetFocusEl && typeof targetFocusEl.focus === 'function') {
                try { targetFocusEl.focus({ preventScroll: true }); } catch { targetFocusEl.focus(); }
            }
        }, 60);
    }
}

function openLiveModalWithSubState(modalEl, hash, { replace = false } = {}) {
    if (!modalEl || !hash) return;
    const preScrollY = typeof state.preModalScrollY === 'number' && Number.isFinite(state.preModalScrollY)
        ? state.preModalScrollY
        : (window.scrollY || document.documentElement.scrollTop || 0);
    if (replace) {
        replaceSubState(hash, { view: getActiveViewId(), preScrollY });
    } else {
        pushSubState(hash, { view: getActiveViewId(), preScrollY });
    }
    openModalWithAnimation(modalEl);
}

function closeLiveModalWithSubState(modalEl, hash, { fromPopState = false, skipHistoryBack = false, onClosed = null } = {}) {
    if (!modalEl) {
        if (typeof onClosed === 'function') onClosed();
        return;
    }
    const savedY = state.preModalScrollY;
    if (Array.isArray(hash)) {
        hash.forEach((h) => clearSubState(h));
    } else if (hash) {
        clearSubState(hash);
    }
    const targetHashes = Array.isArray(hash) ? hash : [hash];
    closeModalWithAnimation(modalEl, () => {
        if (!fromPopState && !skipHistoryBack && targetHashes.includes(window.location.hash)) {
            if (window.history.state?.subState && targetHashes.includes(window.history.state.subState)) {
                window.history.back();
            } else {
                const viewId = getActiveViewId();
                window.history.replaceState({ view: viewId }, '', viewToHash(viewId));
                if (typeof savedY === 'number' && Number.isFinite(savedY)) {
                    window.scrollTo({ top: savedY, behavior: 'instant' });
                    requestAnimationFrame(() => window.scrollTo({ top: savedY, behavior: 'instant' }));
                    state.preModalScrollY = null;
                }
            }
        } else if (typeof savedY === 'number' && Number.isFinite(savedY) && (fromPopState || skipHistoryBack)) {
            window.scrollTo({ top: savedY, behavior: 'instant' });
            requestAnimationFrame(() => window.scrollTo({ top: savedY, behavior: 'instant' }));
        }
        if (typeof onClosed === 'function') onClosed();
    });
}

function closeAllHostFlowModals({ skipHistoryBack = true } = {}) {
    hostSetupReturnOptionsKey = null;
    pendingReuseChoiceContext = null;
    const hostSetupModal = document.getElementById('live-host-setup-modal');
    if (hostSetupModal && !hostSetupModal.classList.contains('hidden')) {
        closeLiveModalWithSubState(hostSetupModal, LIVE_MODAL_HASHES.setup, { skipHistoryBack });
    } else {
        clearSubState(LIVE_MODAL_HASHES.setup);
    }
    const reuseChoiceModal = document.getElementById('live-reuse-choice-modal');
    if (reuseChoiceModal && !reuseChoiceModal.classList.contains('hidden')) {
        closeLiveModalWithSubState(reuseChoiceModal, LIVE_MODAL_HASHES.reuseChoice, { skipHistoryBack: true });
    } else {
        clearSubState(LIVE_MODAL_HASHES.reuseChoice);
    }
    const hostPickerModal = document.getElementById('live-host-picker-modal');
    if (hostPickerModal && !hostPickerModal.classList.contains('hidden')) {
        closeLiveModalWithSubState(hostPickerModal, LIVE_MODAL_HASHES.picker, { skipHistoryBack: true });
    } else {
        clearSubState(LIVE_MODAL_HASHES.picker);
    }
}

export function closeLiveModalsOnPopState(targetHash = '', onClosed = null) {
    let pendingCloses = 0;
    const finishOne = () => {
        pendingCloses = Math.max(0, pendingCloses - 1);
        if (pendingCloses === 0 && typeof onClosed === 'function') {
            onClosed();
        }
    };
    const queueClose = (modalEl, innerCb = null) => {
        pendingCloses += 1;
        closeModalWithAnimation(modalEl, () => {
            if (typeof innerCb === 'function') innerCb();
            finishOne();
        });
    };

    const pickerModal = document.getElementById('live-host-picker-modal');
    if (pickerModal && !pickerModal.classList.contains('hidden') && targetHash !== LIVE_MODAL_HASHES.picker) {
        clearSubState(LIVE_MODAL_HASHES.picker);
        queueClose(pickerModal);
    }
    const reuseChoiceModal = document.getElementById('live-reuse-choice-modal');
    if (reuseChoiceModal && !reuseChoiceModal.classList.contains('hidden') && targetHash !== LIVE_MODAL_HASHES.reuseChoice) {
        pendingReuseChoiceContext = null;
        clearSubState(LIVE_MODAL_HASHES.reuseChoice);
        queueClose(reuseChoiceModal);
    }
    const setupModal = document.getElementById('live-host-setup-modal');
    if (setupModal && !setupModal.classList.contains('hidden') && targetHash !== LIVE_MODAL_HASHES.setup) {
        hostSetupReturnOptionsKey = null;
        pendingReuseRoomCode = null;
        pendingReuseQuizKey = null;
        clearSubState(LIVE_MODAL_HASHES.setup);
        queueClose(setupModal);
    }
    const joinModal = document.getElementById('live-join-modal');
    if (joinModal && !joinModal.classList.contains('hidden') && targetHash !== LIVE_MODAL_HASHES.join) {
        lockedJoinRoomCode = null;
        clearActiveDeepLink();
        clearSubState(LIVE_MODAL_HASHES.join);
        queueClose(joinModal, () => {
            if (getActiveViewId() === 'start' && !hasPendingOrActiveDeepLink()) {
                setTimeout(() => {
                    if (getActiveViewId() === 'start' && !hasPendingOrActiveDeepLink()) {
                        onViewChanged('start');
                    }
                }, 60);
            }
        });
    }
    const lbModal = document.getElementById('live-leaderboard-modal');
    if (lbModal && !lbModal.classList.contains('hidden') && targetHash !== LIVE_MODAL_HASHES.leaderboard) {
        clearSubState(LIVE_MODAL_HASHES.leaderboard);
        queueClose(lbModal);
    }
    const qrModal = document.getElementById('live-qr-modal');
    if (qrModal && !qrModal.classList.contains('hidden') && targetHash !== LIVE_MODAL_HASHES.qr) {
        clearSubState(LIVE_MODAL_HASHES.qr);
        queueClose(qrModal);
    }
    if (pendingCloses === 0 && typeof onClosed === 'function') {
        onClosed();
    }
}

export function syncLiveModalForHash(targetHash) {
    if (
        targetHash === LIVE_MODAL_HASHES.picker ||
        targetHash === LIVE_MODAL_HASHES.reuseChoice ||
        targetHash === LIVE_MODAL_HASHES.setup ||
        targetHash === LIVE_MODAL_HASHES.join ||
        targetHash === LIVE_MODAL_HASHES.leaderboard ||
        targetHash === LIVE_MODAL_HASHES.qr
    ) {
        return true;
    }
    return false;
}

function clearAutoAdvanceTimer() {
    if (autoAdvanceTimer) {
        clearInterval(autoAdvanceTimer);
        autoAdvanceTimer = null;
    }
}

export function hasActiveLiveSession() {
    return Boolean(activeRoomCode && latestRoomData);
}

export async function cleanupActiveLiveSession({ cancelHostRoom = false, deleteRoomNode = false, clearReconnectSnapshot = true } = {}) {
    setLiveQuizNavLock(false);
    clearAutoAdvanceTimer();
    if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
    }
    if (typeof roomUnsubscribe === 'function') {
        try { roomUnsubscribe(); } catch {}
        roomUnsubscribe = null;
    }
    if (disconnectHandlerRef) {
        try { await disconnectHandlerRef.cancel(); } catch {}
        disconnectHandlerRef = null;
    }

    const prevCode = activeRoomCode;
    const prevMode = activeMode;
    const prevUid = activeUid;

    if (clearReconnectSnapshot) {
        clearActiveLiveSessionSnapshot();
    }

    activeRoomCode = null;
    activeMode = null;
    activeUid = null;
    latestRoomData = null;
    hostPrivateKeyMap = null;
    hostGradingInFlight = false;
    lastObservedPhaseKey = '';
    lastRenderedAnswerKey = '';
    lastTickSecondPlayed = null;
    lastObservedSettingsUpdatedAt = null;
    lastObservedRematchCount = null;
    localSelfPacedStepIndex = -1;
    localSelfPacedStepStartedAt = 0;
    localSelfPacedPausedRemainingMs = null;
    selfPacedTimerAdvanceInFlight = false;
    archivedFinishedRoomCode = null;
    archivedJoinedRoomCode = null;
    handledAdminEndForRoom = null;
    seenReactionTimestamps = new Map();
    localSelfPacedSelections = {};
    expandedFinalParticipantUids = new Set();
    expandedFinalQuestionIndices = new Set();

    const popoverEl = document.getElementById('live-reaction-popover');
    const toggleBtnEl = document.getElementById('live-reaction-toggle-btn');
    if (popoverEl) popoverEl.classList.add('hidden');
    if (toggleBtnEl) toggleBtnEl.setAttribute('aria-expanded', 'false');

    const hostContainerEl = document.getElementById('live-host-container');
    const playerContainerEl = document.getElementById('live-player-container');
    const liveHeaderTitleEl = document.getElementById('live-header-title');
    const liveRoomBadgeEl = document.getElementById('live-room-badge');
    if (hostContainerEl) hostContainerEl.classList.add('hidden');
    if (playerContainerEl) playerContainerEl.classList.add('hidden');
    if (liveHeaderTitleEl) liveHeaderTitleEl.textContent = 'Live Quiz Session';
    if (liveRoomBadgeEl) liveRoomBadgeEl.textContent = 'Live';

    const lbModal = document.getElementById('live-leaderboard-modal');
    if (lbModal && !lbModal.classList.contains('hidden')) {
        closeLiveModalWithSubState(lbModal, LIVE_MODAL_HASHES.leaderboard, { skipHistoryBack: true });
    }
    const qrModal = document.getElementById('live-qr-modal');
    if (qrModal && !qrModal.classList.contains('hidden')) {
        closeLiveModalWithSubState(qrModal, LIVE_MODAL_HASHES.qr, { skipHistoryBack: true });
    }

    if (prevCode) {
        try {
            if (cancelHostRoom && prevMode === 'host') {
                let serverDeleted = false;
                if (deleteRoomNode && getActiveAuthProvider() === 'firebase' && isAppOnline()) {
                    try {
                        const res = await firebaseAdapter.deleteActiveLiveRoom(prevCode);
                        if (res?.ok) serverDeleted = true;
                    } catch (srvErr) {
                        if (srvErr?.status !== 503 && srvErr?.code !== 'SERVER_NOT_CONFIGURED') {
                            console.warn('[LiveHub] Server room archival delete fallback:', srvErr?.message || srvErr);
                        }
                    }
                }
                if (!serverDeleted) {
                    const [db, { ref, remove }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
                    await remove(ref(db, `liveSessionKeys/${prevCode}`)).catch(() => {});
                    if (deleteRoomNode) {
                        await remove(ref(db, `liveSessions/${prevCode}`)).catch(() => {});
                    }
                }
                untrackActiveLiveRoom(prevCode);
            } else if (prevMode === 'player' && prevUid) {
                const [db, { ref, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
                await update(ref(db, `liveSessions/${prevCode}/players/${prevUid}`), {
                    connected: false
                }).catch(() => {});
            }
        } catch {}
    }
}

function updateMuteButtonVisual() {
    const iconOn = document.getElementById('live-mute-icon-on');
    const iconOff = document.getElementById('live-mute-icon-off');
    if (iconOn && iconOff) {
        iconOn.classList.toggle('hidden', Boolean(state.isMuted));
        iconOff.classList.toggle('hidden', !state.isMuted);
    }
}

function buildModeChipsHtml(room) {
    const chips = [];
    chips.push(room?.pacingMode === 'self_paced' ? 'Self-Paced Race' : 'Synchronized Wait');
    if (room?.questionOrderMode === 'per_player') chips.push('Random Per Player');
    else if (room?.questionOrderMode === 'shared_shuffle') chips.push('Shuffled Order');
    if (room?.shuffleChoices) chips.push('Shuffled Options');
    if (room?.timerMode === 'quiz') chips.push(`${Math.round((Number(room?.quizTotalTimeSec) || 600) / 60)}m Total Timer`);
    else if (room?.timerMode === 'none') chips.push('Untimed');
    else chips.push(`${Number(room?.questionDurationSec) || 20}s / Question`);
    if (room?.summaryOnly) chips.push('Summary Only');
    else if (room?.secondChance) chips.push(`Second Chance (${room?.maxExtraChances || 1}x)`);
    else if (room?.allowChangeBeforeAdvance) chips.push('Allow Change');
    chips.push(room?.scoringMode === 'accuracy_only' ? 'Accuracy Only' : 'Speed + Streak');

    return chips.map((label) => (
        `<span class="text-xs font-medium px-2 py-0.5 rounded-md bg-white/[0.04] text-gray-300 border border-white/[0.08]">${escapeHtml(label)}</span>`
    )).join('');
}

function renderAlwaysAccessibleLeaderboardModal(room) {
    const modal = document.getElementById('live-leaderboard-modal');
    const listEl = document.getElementById('live-modal-leaderboard-list');
    const metaEl = document.getElementById('live-modal-leaderboard-meta');
    if (!modal || !listEl || modal.classList.contains('hidden')) return;

    const leaderboard = buildSortedLeaderboard(room?.players || {});
    const totalQ = Number(room?.totalQuestions) || (room?.questionsPublic?.length || 0);
    const hideScoresUntilFinish = Boolean(room?.summaryOnly && room?.status !== 'finished');

    if (metaEl) {
        metaEl.textContent = hideScoresUntilFinish
            ? 'Summary-Only mode: scores reveal when finished'
            : `${leaderboard.length} participant${leaderboard.length === 1 ? '' : 's'} • Room ${activeRoomCode || ''}`;
    }

    if (!leaderboard.length) {
        listEl.innerHTML = '<p class="text-xs text-gray-400 text-center py-6">No participants in the leaderboard yet.</p>';
        return;
    }

    listEl.innerHTML = leaderboard.map((p, idx) => {
        const isMe = p.uid === activeUid;
        const progressText = room?.pacingMode === 'self_paced'
            ? (p.finishedAt || p.currentStep >= totalQ ? 'Done' : `Q ${Math.min(totalQ, p.currentStep + 1)}/${totalQ}`)
            : `${p.accuracyPct}% acc`;
        const rightStat = hideScoresUntilFinish
            ? `<span class="text-xs font-medium text-gray-300 tabular-nums">${escapeHtml(progressText)}</span>`
            : `<span class="font-mono font-medium tabular-nums text-gray-100">${p.score} pts</span>`;

        return `
            <div class="flex items-center justify-between gap-3 bg-white/[0.02] border ${isMe ? 'border-white/[0.18] bg-white/[0.04]' : 'border-white/[0.08]'} rounded-lg px-3.5 py-2.5 text-xs sm:text-sm">
                <div class="flex items-center gap-2.5 min-w-0">
                    <span class="w-6 text-left font-mono font-medium tabular-nums ${idx === 0 ? 'text-white' : 'text-gray-400'}">#${idx + 1}</span>
                    <span class="font-medium text-white truncate">${escapeHtml(p.nickname)}${isMe ? ' (You)' : ''}</span>
                    ${p.isHost ? '<span class="text-[11px] font-medium px-1.5 py-0.5 rounded-md bg-white/[0.06] text-gray-300 border border-white/[0.1] shrink-0">Host</span>' : ''}
                    ${!hideScoresUntilFinish && p.streak > 1 ? `<span class="text-[11px] font-mono tabular-nums px-1.5 py-0.5 rounded-md bg-white/[0.05] text-gray-300 border border-white/[0.08] shrink-0">${p.streak}x</span>` : ''}
                </div>
                <div class="flex items-center gap-3 shrink-0">
                    ${!hideScoresUntilFinish ? `<span class="text-xs text-gray-400 hidden sm:inline tabular-nums">${escapeHtml(progressText)}</span>` : ''}
                    ${rightStat}
                </div>
            </div>
        `;
    }).join('');
}

function updateLiveHeaderBanner(room) {
    const noticeBanner = document.getElementById('live-admin-notice-banner');
    const noticeText = document.getElementById('live-admin-notice-text');
    const roomBadge = document.getElementById('live-room-badge');
    const headerTitle = document.getElementById('live-header-title');
    const rankPill = document.getElementById('live-header-rank-pill');
    const reactionBar = document.getElementById('live-reaction-bar');

    if (roomBadge) {
        roomBadge.textContent = activeRoomCode ? `Room ${activeRoomCode}` : 'Live';
    }
    if (headerTitle) {
        headerTitle.textContent = room?.quizTitle || 'Live Quiz Session';
    }
    if (noticeBanner && noticeText) {
        const msg = room?.adminNotice?.message || '';
        noticeBanner.classList.toggle('hidden', !msg);
        if (msg) noticeText.textContent = msg;
    }

    updateMuteButtonVisual();

    if (rankPill) {
        const leaderboard = buildSortedLeaderboard(room?.players || {});
        const myRankIdx = activeUid ? leaderboard.findIndex((p) => p.uid === activeUid) : -1;
        if (myRankIdx >= 0 && !(room?.summaryOnly && room?.status !== 'finished')) {
            rankPill.textContent = `#${myRankIdx + 1}`;
            rankPill.classList.remove('hidden');
        } else {
            rankPill.classList.add('hidden');
        }
    }

    if (reactionBar) {
        reactionBar.classList.remove('hidden');
    }

    renderAlwaysAccessibleLeaderboardModal(room);
}

function spawnFloatingReaction(emoji, nickname) {
    const stage = document.getElementById('live-reactions-stage');
    if (!stage) return;
    const el = document.createElement('div');
    el.className = 'live-reaction-float text-sm';
    const leftPct = 12 + Math.floor(Math.random() * 76);
    const driftPx = Math.floor(Math.random() * 48) - 24;
    el.style.left = `${leftPct}%`;
    el.style.setProperty('--live-drift', `${driftPx}px`);
    el.innerHTML = `<span class="text-lg leading-none">${escapeHtml(emoji)}</span><span class="text-[11px] font-semibold text-gray-200 max-w-[110px] truncate">${escapeHtml(nickname || '')}</span>`;
    stage.appendChild(el);
    setTimeout(() => {
        el.remove();
    }, 2300);
}

function processIncomingReactions(room) {
    const reactions = room?.reactions;
    if (!reactions || typeof reactions !== 'object') return;
    const now = Date.now();
    for (const [uid, rec] of Object.entries(reactions)) {
        if (!rec || typeof rec !== 'object' || !rec.emoji || !rec.sentAt) continue;
        const prevTs = seenReactionTimestamps.get(uid) || 0;
        if (rec.sentAt > prevTs) {
            seenReactionTimestamps.set(uid, rec.sentAt);
            if (now - rec.sentAt < 10000) {
                spawnFloatingReaction(rec.emoji, rec.nickname);
            }
        }
    }
}

function renderPodiumAndStandings(top3El, listEl, leaderboard, hideScores = false) {
    if (top3El) {
        const top3 = leaderboard.slice(0, 3);
        top3El.innerHTML = top3.map((p, idx) => `
            <div class="live-surface-card rounded-xl border ${idx === 0 ? 'border-white/[0.14] bg-white/[0.04]' : 'border-white/[0.08] bg-white/[0.02]'} p-4 space-y-1.5">
                <div class="flex items-center justify-between gap-2">
                    <span class="text-xs font-mono font-medium tabular-nums ${idx === 0 ? 'text-blue-400' : 'text-gray-400'}">#${idx + 1} Place</span>
                    ${!hideScores ? `<span class="text-xs font-mono tabular-nums text-gray-400">${p.accuracyPct}% acc</span>` : ''}
                </div>
                <p class="text-sm font-semibold text-white truncate">${escapeHtml(p.nickname)}${p.isHost ? ' (Host)' : ''}</p>
                <p class="font-mono text-lg font-semibold tabular-nums text-white">${hideScores ? `${p.answeredCount} answered` : `${p.score} pts`}</p>
                ${!hideScores ? `<p class="text-xs text-gray-400 tabular-nums">${p.correctCount || 0} correct • ${p.bestStreak || 0}x streak</p>` : ''}
            </div>
        `).join('');
    }
    if (listEl) {
        if (!leaderboard.length) {
            listEl.innerHTML = '<div class="px-4 py-6 text-center text-xs text-gray-400">No participants recorded.</div>';
            return;
        }
        listEl.innerHTML = leaderboard.slice(0, 50).map((p, idx) => `
            <div class="flex items-center justify-between gap-3 ${p.uid === activeUid ? 'bg-white/[0.03]' : ''} px-4 py-3 text-sm">
                <div class="flex items-center gap-3 min-w-0">
                    <span class="w-7 h-7 rounded-md text-xs font-mono font-medium tabular-nums flex items-center justify-center shrink-0 ${idx === 0 ? 'bg-white/[0.08] text-white border border-white/[0.14]' : 'bg-white/[0.04] text-gray-400 border border-white/[0.08]'}">#${idx + 1}</span>
                    <span class="font-medium text-white truncate">${escapeHtml(p.nickname)}${p.uid === activeUid ? ' (You)' : ''}</span>
                    ${p.isHost ? '<span class="text-[11px] font-medium px-1.5 py-0.5 rounded-md bg-white/[0.05] text-gray-300 border border-white/[0.08] shrink-0">Host</span>' : ''}
                </div>
                <div class="flex items-center gap-3 shrink-0">
                    ${hideScores ? `<span class="text-xs font-mono tabular-nums text-gray-400">${p.answeredCount} answered</span>` : `
                        <span class="text-xs text-gray-400 hidden sm:inline tabular-nums">${p.accuracyPct}% acc • ${p.bestStreak || 0}x</span>
                        <span class="font-mono font-medium tabular-nums text-gray-100">${p.score} pts</span>
                    `}
                </div>
            </div>
        `).join('');
    }
}

function resolveFinalQuestionAnswerInfo(room, uid, step, canonicalIdx) {
    const rev = room?.revealedAnswer?.[canonicalIdx]
        || room?.revealedPerPlayer?.[step]?.[uid]
        || null;
    const keyRec = hostPrivateKeyMap?.[canonicalIdx] || null;
    const rawCorrect = rev?.correctAnswer !== undefined
        ? rev.correctAnswer
        : (keyRec?.correctAnswer !== undefined ? keyRec.correctAnswer : null);
    const expectedText = Array.isArray(rawCorrect)
        ? rawCorrect.join(', ')
        : (rawCorrect !== null && rawCorrect !== undefined ? String(rawCorrect) : '—');
    const explanation = String(rev?.explanation || keyRec?.explanation || '');
    return { expectedText, explanation };
}

function buildParticipantAnswersBreakdownHtml(room, uid, { labelPrefix = "Participant's answer" } = {}) {
    const questions = normalizeRtdbArray(room?.questionsPublic);
    if (!questions.length || !uid) {
        return '<p class="text-xs text-gray-400">No question data available for this session.</p>';
    }
    const playerObj = room?.players?.[uid] || null;
    return questions.map((_, step) => {
        const canonicalIdx = getCanonicalQuestionIndex(room, playerObj, step);
        const q = questions[canonicalIdx] || {};
        const ans = room?.answers?.[canonicalIdx]?.[uid] || null;
        const { expectedText, explanation } = resolveFinalQuestionAnswerInfo(room, uid, step, canonicalIdx);
        const hasChoice = Boolean(ans && ans.choice !== undefined && ans.choice !== null && String(Array.isArray(ans.choice) ? ans.choice.join('') : ans.choice).trim() !== '');
        const userText = hasChoice
            ? (Array.isArray(ans.choice) ? ans.choice.join(', ') : String(ans.choice))
            : 'No answer';
        const isCorrect = Boolean(hasChoice && ans.isCorrect === true);
        const points = Number(ans?.pointsAwarded) || 0;

        const statusBadge = isCorrect
            ? `<span class="text-[11px] font-medium px-2 py-0.5 rounded-md bg-emerald-500/10 text-emerald-400 border border-emerald-500/25 shrink-0 tabular-nums">Correct${points > 0 ? ` • +${points}` : ''}</span>`
            : (hasChoice
                ? '<span class="text-[11px] font-medium px-2 py-0.5 rounded-md bg-rose-500/10 text-rose-400 border border-rose-500/25 shrink-0">Incorrect</span>'
                : '<span class="text-[11px] font-medium px-2 py-0.5 rounded-md bg-white/[0.05] text-gray-400 border border-white/[0.08] shrink-0">Skipped</span>');

        const userValCls = isCorrect ? 'text-emerald-300' : (hasChoice ? 'text-rose-300' : 'text-gray-400');

        return `
            <div class="rounded-lg bg-white/[0.02] border border-white/[0.07] p-3 space-y-1.5 text-xs">
                <div class="flex items-start justify-between gap-2">
                    <p class="font-medium text-gray-100 leading-snug"><span class="font-mono text-gray-400 mr-1.5">Q${step + 1}.</span>${escapeHtml(q.prompt || `Question ${step + 1}`)}</p>
                    ${statusBadge}
                </div>
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-1 text-xs">
                    <div class="text-gray-400">${escapeHtml(labelPrefix)}: <span class="font-medium ${userValCls}">${escapeHtml(userText)}</span></div>
                    <div class="text-gray-400">Official answer: <span class="font-medium text-gray-100">${escapeHtml(expectedText)}</span></div>
                </div>
                ${explanation ? `<p class="text-gray-400 text-xs leading-relaxed pt-1 border-t border-white/[0.05]">${escapeHtml(explanation)}</p>` : ''}
            </div>
        `;
    }).join('');
}

function renderHostFinishedStandingsWithAnswers(listEl, room, leaderboard) {
    if (!listEl) return;
    if (!leaderboard.length) {
        listEl.innerHTML = '<div class="px-4 py-6 text-center text-xs text-gray-400">No participants recorded for this session.</div>';
        return;
    }
    const totalQ = Number(room?.totalQuestions) || normalizeRtdbArray(room?.questionsPublic).length || 0;
    listEl.innerHTML = leaderboard.slice(0, 50).map((p, idx) => {
        const pUid = String(p.uid || '');
        const isMe = pUid === activeUid;
        const isExpanded = expandedFinalParticipantUids.has(pUid);
        const panelId = `live-host-p-ans-${idx}`;
        const acc = Number(p.accuracyPct) || 0;
        const accBadgeCls = acc >= 80
            ? 'sem-pill-tier-high'
            : (acc >= 60 ? 'sem-pill-tier-mid' : 'sem-pill-tier-low');
        const correctCnt = Number(p.correctCount) || 0;
        const streakCnt = Number(p.bestStreak) || 0;

        return `
            <div class="live-host-participant-item">
                <button type="button"
                    class="live-host-participant-toggle w-full flex items-center justify-between gap-3 px-4 py-3 text-left hover:bg-white/[0.03] transition-colors cursor-pointer ${isMe ? 'bg-white/[0.02]' : ''}"
                    aria-expanded="${isExpanded ? 'true' : 'false'}"
                    aria-controls="${panelId}"
                    data-player-uid="${escapeHtml(pUid)}">
                    <div class="flex items-center gap-3 min-w-0 flex-1">
                        <span class="w-7 h-7 rounded-md text-xs font-mono font-medium tabular-nums flex items-center justify-center shrink-0 ${idx === 0 ? 'bg-white/[0.08] text-white border border-white/[0.14]' : 'bg-white/[0.04] text-gray-400 border border-white/[0.08]'}">#${idx + 1}</span>
                        <div class="min-w-0 flex-1">
                            <div class="flex items-center gap-2 min-w-0 flex-wrap">
                                <span class="text-sm font-medium text-white truncate">${escapeHtml(p.nickname)}${isMe ? ' (You)' : ''}</span>
                                ${p.isHost ? '<span class="text-[11px] font-medium px-1.5 py-0.5 rounded-md bg-white/[0.05] text-gray-300 border border-white/[0.08] shrink-0">Host</span>' : ''}
                                <span class="text-[11px] font-medium px-2 py-0.5 rounded-md tabular-nums shrink-0 ${accBadgeCls}">${acc}%</span>
                            </div>
                            <p class="text-xs text-gray-400 mt-0.5 tabular-nums truncate">${correctCnt}/${totalQ} correct${streakCnt > 0 ? ` • ${streakCnt}x streak` : ''}</p>
                        </div>
                    </div>
                    <div class="flex items-center gap-3 shrink-0">
                        <div class="text-right">
                            <span class="text-sm font-mono font-medium tabular-nums text-gray-100 block">${p.score} pts</span>
                            <span class="text-[11px] text-gray-400">${isExpanded ? 'Hide answers' : 'View answers'}</span>
                        </div>
                        <svg class="live-collapsible-chevron w-4 h-4 text-gray-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>
                    </div>
                </button>
                <div id="${panelId}" class="${isExpanded ? '' : 'hidden'} border-t border-white/[0.06] bg-white/[0.015] px-4 py-3 space-y-2">
                    ${isExpanded ? buildParticipantAnswersBreakdownHtml(room, pUid, { labelPrefix: isMe ? 'Your answer' : `${p.nickname}'s answer` }) : ''}
                </div>
            </div>
        `;
    }).join('');
}

function renderSummaryReviewList(containerEl, wrapEl, room, uid) {
    if (!containerEl || !wrapEl) return;
    const questions = normalizeRtdbArray(room?.questionsPublic);
    if (!questions.length || !uid) {
        wrapEl.classList.add('hidden');
        return;
    }

    containerEl.innerHTML = buildParticipantAnswersBreakdownHtml(room, uid, { labelPrefix: 'Your answer' });
    wrapEl.classList.remove('hidden');
}

function renderInteractiveQuestionArea({
    room,
    uid,
    prefix, // 'live-host' or 'live-player'
    canonicalQIdx,
    step,
    totalQ,
    questionObj,
    answerObj,
    isFinishedStep
}) {
    const areaEl = document.getElementById(`${prefix}-answer-area`);
    const submitBtn = document.getElementById(`${prefix}-submit-btn`);
    const nextSelfBtn = document.getElementById(`${prefix}-next-self-btn`);
    const scBanner = document.getElementById(`${prefix}-second-chance-banner`);
    const allowChangeNote = document.getElementById(`${prefix}-allow-change-note`);
    const lockedNoteEl = document.getElementById(`${prefix}-submitted-note`);
    const questionCard = document.getElementById(`${prefix}-question-card`);
    const doneCard = document.getElementById(`${prefix}-self-done-card`);

    const isSelfPaced = room?.pacingMode === 'self_paced';
    if (isFinishedStep) {
        resetQuizKeyboardOffset();
        if (prefix === 'live-player' && questionCard) questionCard.classList.add('hidden');
        if (prefix === 'live-host') {
            const playWrap = document.getElementById('live-host-player-play-wrap');
            const promptEl = document.getElementById('live-host-q-prompt');
            if (playWrap) playWrap.classList.add('hidden');
            if (promptEl) promptEl.classList.add('hidden');
        }
        if (doneCard) doneCard.classList.remove('hidden');
        return;
    }

    if (prefix === 'live-player' && questionCard) questionCard.classList.remove('hidden');
    if (prefix === 'live-host') {
        const promptEl = document.getElementById('live-host-q-prompt');
        if (promptEl) promptEl.classList.remove('hidden');
    }
    if (doneCard) doneCard.classList.add('hidden');

    if (!areaEl) return;

    const qType = String(questionObj?.type || 'multiple-choice').trim().toLowerCase();
    const allowChange = Boolean(room?.allowChangeBeforeAdvance);
    const secondChance = Boolean(room?.secondChance && !room?.summaryOnly);
    const isLocked = Boolean(
        answerObj &&
        (answerObj.locked === true || (!allowChange && !secondChance))
    );
    const wrongChoices = Array.isArray(answerObj?.wrongChoices) ? answerObj.wrongChoices : [];
    const remainingChances = typeof answerObj?.remainingChances === 'number'
        ? answerObj.remainingChances
        : (room?.maxExtraChances || 1);

    const canSubmitText = !isLocked || (secondChance && answerObj && !answerObj.isCorrect && remainingChances > 0);
    const canEditNow = canSubmitText || (allowChange && (!isSelfPaced || answerObj?.locked !== true));

    if (scBanner) {
        if (secondChance && answerObj && typeof answerObj.isCorrect === 'boolean') {
            if (answerObj.isCorrect) {
                scBanner.textContent = `Correct! +${answerObj.pointsAwarded || 0} pts`;
                scBanner.className = 'rounded-xl border border-emerald-500/40 bg-emerald-950/40 px-3.5 py-2 text-xs text-emerald-200 font-semibold';
                scBanner.classList.remove('hidden');
            } else if (remainingChances > 0) {
                scBanner.textContent = `Not quite — Second Chance! (${remainingChances} extra attempt${remainingChances === 1 ? '' : 's'} remaining)`;
                scBanner.className = 'rounded-xl border border-amber-500/40 bg-amber-950/40 px-3.5 py-2 text-xs text-amber-200 font-semibold';
                scBanner.classList.remove('hidden');
            } else {
                scBanner.textContent = 'No extra attempts remaining for this question.';
                scBanner.className = 'rounded-xl border border-rose-500/40 bg-rose-950/40 px-3.5 py-2 text-xs text-rose-200 font-semibold';
                scBanner.classList.remove('hidden');
            }
        } else {
            scBanner.classList.add('hidden');
        }
    }

    if (allowChangeNote) {
        allowChangeNote.classList.toggle('hidden', !(allowChange && !isLocked));
    }

    if (lockedNoteEl) {
        if (isSelfPaced && answerObj && typeof answerObj.isCorrect === 'boolean' && !room?.summaryOnly && answerObj.locked) {
            lockedNoteEl.textContent = answerObj.isCorrect
                ? `Correct! +${answerObj.pointsAwarded || 0} pts`
                : 'Incorrect — continue to the next question.';
            lockedNoteEl.className = answerObj.isCorrect
                ? 'text-xs text-emerald-300 font-semibold text-center'
                : 'text-xs text-rose-300 font-semibold text-center';
            lockedNoteEl.classList.remove('hidden');
        } else if (isLocked) {
            lockedNoteEl.textContent = isSelfPaced ? 'Answer saved! Advance when ready.' : 'Answer locked in! Waiting for reveal...';
            lockedNoteEl.className = 'text-xs text-emerald-300 font-semibold text-center';
            lockedNoteEl.classList.remove('hidden');
        } else {
            lockedNoteEl.classList.add('hidden');
        }
    }

    const currentSelectedChoice = allowChange && localSelfPacedSelections[canonicalQIdx] !== undefined
        ? localSelfPacedSelections[canonicalQIdx]
        : answerObj?.choice;

    const isGradedVisible = Boolean(!room?.summaryOnly && answerObj && typeof answerObj.isCorrect === 'boolean');
    const revealedInfo = !room?.summaryOnly ? getRevealInfoForActor(room, uid, step, canonicalQIdx) : null;
    const revealedCorrectNorm = revealedInfo?.correctAnswer !== undefined && revealedInfo?.correctAnswer !== null
        ? String(Array.isArray(revealedInfo.correctAnswer) ? revealedInfo.correctAnswer.join(', ') : revealedInfo.correctAnswer).trim().toLowerCase()
        : null;

    if (qType === 'multiple-choice' || qType === 'true-or-false') {
        const opts = (Array.isArray(questionObj?.options) && questionObj.options.length > 0)
            ? questionObj.options
            : (qType === 'true-or-false' ? ['True', 'False'] : []);
        if (submitBtn) submitBtn.classList.add('hidden');

        areaEl.innerHTML = `<div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">${opts.map((opt, idx) => {
            const optStr = String(opt);
            const optNorm = optStr.trim().toLowerCase();
            const isSelected = currentSelectedChoice !== undefined && String(currentSelectedChoice) === optStr;
            const isTriedWrong = secondChance && wrongChoices.includes(optStr);
            const isOfficialCorrect = Boolean(isGradedVisible && !answerObj.isCorrect && revealedCorrectNorm && optNorm === revealedCorrectNorm);
            const btnDisabled = !canEditNow || isTriedWrong;
            let cls = 'bg-gray-900/70 hover:bg-gray-800 border-gray-600/80 text-gray-100';
            let statusIconHtml = '';
            if (isGradedVisible && isSelected) {
                if (answerObj.isCorrect) {
                    cls = 'bg-emerald-600/25 border-emerald-400 text-emerald-100 ring-1 ring-emerald-400/50';
                    statusIconHtml = '<span class="ml-auto text-emerald-300 font-bold text-sm" aria-hidden="true">✓</span>';
                } else {
                    cls = 'bg-rose-600/25 border-rose-400 text-rose-100 ring-1 ring-rose-400/50';
                    statusIconHtml = '<span class="ml-auto text-rose-300 font-bold text-sm" aria-hidden="true">✕</span>';
                }
            } else if (isOfficialCorrect) {
                cls = 'bg-emerald-600/20 border-emerald-400/80 text-emerald-100';
                statusIconHtml = '<span class="ml-auto text-emerald-300 font-bold text-sm" aria-hidden="true">✓</span>';
            } else if (isTriedWrong) {
                cls = 'bg-rose-950/40 border-rose-500/40 text-rose-300 opacity-60 cursor-not-allowed';
                statusIconHtml = '<span class="ml-auto text-rose-300 font-bold text-xs" aria-hidden="true">✕</span>';
            } else if (isSelected) {
                cls = 'bg-blue-600/30 border-blue-400 text-white';
            } else if (btnDisabled) {
                cls = 'bg-gray-900/50 border-gray-700 text-gray-400 opacity-50 cursor-not-allowed';
            }

            return `
                <button type="button" ${btnDisabled ? 'disabled' : ''} aria-pressed="${isSelected ? 'true' : 'false'}"
                    class="live-actor-choice-btn relative flex items-center gap-2 text-left p-3.5 rounded-xl border text-xs sm:text-sm font-semibold transition ${btnDisabled ? '' : 'cursor-pointer'} ${cls}"
                    data-actor-prefix="${prefix}" data-choice="${escapeHtml(optStr)}">
                    <span><span class="font-bold text-blue-300 mr-2">${String.fromCharCode(65 + idx)}.</span>${escapeHtml(optStr)}</span>
                    ${statusIconHtml}
                    <kbd class="option-shortcut-key" aria-hidden="true">${idx + 1}</kbd>
                </button>
            `;
        }).join('')}</div>`;
    } else if (qType === 'enumeration') {
        if (submitBtn) {
            submitBtn.classList.toggle('hidden', !canEditNow);
            submitBtn.disabled = !canEditNow;
        }
        const prevText = currentSelectedChoice !== undefined
            ? (Array.isArray(currentSelectedChoice) ? currentSelectedChoice.join(', ') : String(currentSelectedChoice))
            : '';
        const inputBorderCls = isGradedVisible
            ? (answerObj.isCorrect ? 'border-emerald-400 bg-emerald-950/35 text-emerald-100' : 'border-rose-400 bg-rose-950/35 text-rose-100')
            : 'border-gray-600/80 focus:border-blue-500 bg-gray-900/80 text-white';
        areaEl.innerHTML = `
            <div class="space-y-1.5">
                <label for="${prefix}-text-answer" class="block text-xs text-gray-400">Enter answers separated by commas or new lines:</label>
                <textarea id="${prefix}-text-answer" rows="3" ${!canEditNow ? 'disabled' : ''} placeholder="Item 1, Item 2, ..." class="w-full border rounded-xl px-3.5 py-2.5 text-sm placeholder-gray-500 outline-none ${inputBorderCls}">${escapeHtml(prevText)}</textarea>
            </div>
        `;
    } else {
        if (submitBtn) {
            submitBtn.classList.toggle('hidden', !canEditNow);
            submitBtn.disabled = !canEditNow;
        }
        const prevText = currentSelectedChoice !== undefined ? String(currentSelectedChoice) : '';
        const inputBorderCls = isGradedVisible
            ? (answerObj.isCorrect ? 'border-emerald-400 bg-emerald-950/35 text-emerald-100' : 'border-rose-400 bg-rose-950/35 text-rose-100')
            : 'border-gray-600/80 focus:border-blue-500 bg-gray-900/80 text-white';
        areaEl.innerHTML = `
            <div class="space-y-1.5">
                <label for="${prefix}-text-answer" class="block text-xs text-gray-400">Type your answer:</label>
                <input id="${prefix}-text-answer" type="text" ${!canEditNow ? 'disabled' : ''} value="${escapeHtml(prevText)}" placeholder="Your answer..." class="w-full border rounded-xl px-3.5 py-2.5 text-sm placeholder-gray-500 outline-none ${inputBorderCls}">
            </div>
        `;
    }

    if (nextSelfBtn) {
        if (isSelfPaced) {
            const hasAnyChoice = answerObj !== null && answerObj !== undefined;
            const waitingForGrade = Boolean(hasAnyChoice && !allowChange && !room?.summaryOnly && typeof answerObj.isCorrect !== 'boolean');
            const secondChanceStillTrying = Boolean(secondChance && hasAnyChoice && answerObj.isCorrect === false && remainingChances > 0);
            const canAdvanceSelf = hasAnyChoice && !waitingForGrade && (!secondChanceStillTrying);
            nextSelfBtn.classList.toggle('hidden', !canAdvanceSelf);
            nextSelfBtn.textContent = (step + 1 < totalQ) ? 'Next Question' : 'Finish Quiz';
        } else {
            nextSelfBtn.classList.add('hidden');
        }
    }
}

async function hostGradeSingleAnswerIfNeeded(room, qIdx, pUid, ans) {
    if (!hostPrivateKeyMap || !ans || typeof ans !== 'object') return null;
    const keyRecord = hostPrivateKeyMap[qIdx];
    if (!keyRecord) return null;

    const pState = room?.players?.[pUid] || {};
    const isCorrect = evaluateLiveAnswer(keyRecord, ans.choice);
    const attemptNumber = Math.max(1, Number(ans.attemptNumber) || 1);
    const maxAttemptsAllowed = room?.secondChance ? (1 + (Number(room?.maxExtraChances) || 1)) : 1;
    const wrongChoices = Array.isArray(ans.wrongChoices) ? [...ans.wrongChoices] : [];
    if (!isCorrect && !wrongChoices.includes(String(ans.choice))) {
        wrongChoices.push(String(ans.choice));
    }

    const durationSec = room?.timerMode === 'quiz'
        ? Math.max(10, Math.round((Number(room?.quizTotalTimeSec) || 600) / Math.max(1, Number(room?.totalQuestions) || 1)))
        : (Number(room?.questionDurationSec) || 20);
    const refStart = room?.timerMode === 'quiz'
        ? (Number(room?.quizStartedAt) || Date.now())
        : (Number(room?.questionStartedAt) || Date.now());
    const elapsedMs = Math.max(0, (Number(ans.submittedAt) || Date.now()) - refStart);
    const prevStreak = Number(pState.streak) || 0;
    const pointsAwarded = calculateLivePoints(isCorrect, elapsedMs, durationSec, prevStreak, {
        scoringMode: room?.scoringMode,
        attemptNumber
    });

    const remainingChances = isCorrect ? 0 : Math.max(0, maxAttemptsAllowed - attemptNumber);
    const shouldLock = isCorrect || remainingChances <= 0 || !room?.secondChance;
    const newStreak = isCorrect ? prevStreak + 1 : (shouldLock ? 0 : prevStreak);
    const prevBestStreak = Number(pState.bestStreak) || 0;
    const alreadyCountedAnswer = typeof ans.isCorrect === 'boolean';

    const updates = {};
    updates[`answers/${qIdx}/${pUid}/isCorrect`] = isCorrect;
    updates[`answers/${qIdx}/${pUid}/pointsAwarded`] = pointsAwarded;
    updates[`answers/${qIdx}/${pUid}/gradedAt`] = ans.submittedAt;
    updates[`answers/${qIdx}/${pUid}/attemptsUsed`] = attemptNumber;
    updates[`answers/${qIdx}/${pUid}/remainingChances`] = remainingChances;
    updates[`answers/${qIdx}/${pUid}/wrongChoices`] = wrongChoices;
    updates[`answers/${qIdx}/${pUid}/locked`] = shouldLock;

    if (room?.players?.[pUid] && shouldLock) {
        updates[`players/${pUid}/score`] = (Number(pState.score) || 0) + pointsAwarded;
        updates[`players/${pUid}/streak`] = newStreak;
        updates[`players/${pUid}/bestStreak`] = Math.max(prevBestStreak, newStreak);
        if (!alreadyCountedAnswer) {
            updates[`players/${pUid}/answeredCount`] = (Number(pState.answeredCount) || 0) + 1;
        }
        if (isCorrect) {
            updates[`players/${pUid}/correctCount`] = (Number(pState.correctCount) || 0) + 1;
        }
    }

    return updates;
}

async function processPendingAnswersAsHost(room) {
    if (activeMode !== 'host' || !activeRoomCode || hostGradingInFlight) return;
    if (!room || (room.status !== 'active' && !(room.status === 'question' && room.secondChance))) return;
    if (room.summaryOnly && room.pacingMode === 'self_paced') {
        // Summary-only self-paced delays grading until session finish
        return;
    }

    if (!hostPrivateKeyMap) {
        try {
            const [db, { ref, get }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
            const snap = await get(ref(db, `liveSessionKeys/${activeRoomCode}/answers`));
            if (snap.exists()) hostPrivateKeyMap = snap.val();
        } catch {
            return;
        }
    }
    if (!hostPrivateKeyMap) return;

    const allAnswers = room.answers || {};
    const batchUpdates = {};

    for (const [qIdx, playerAnswers] of Object.entries(allAnswers)) {
        if (!playerAnswers || typeof playerAnswers !== 'object') continue;
        for (const [pUid, ans] of Object.entries(playerAnswers)) {
            if (!ans || typeof ans !== 'object' || !ans.submittedAt) continue;
            if (ans.gradedAt === ans.submittedAt) continue;
            // For allowChangeBeforeAdvance in self_paced, wait until player clicks Next (locked: true)
            if (room.pacingMode === 'self_paced' && room.allowChangeBeforeAdvance && ans.locked !== true) continue;
            // In wait_all with secondChance disabled, grading happens on reveal
            if (room.pacingMode === 'wait_all' && !room.secondChance) continue;

            const updates = await hostGradeSingleAnswerIfNeeded(room, qIdx, pUid, ans);
            if (updates) {
                Object.assign(batchUpdates, updates);
            }
        }
    }

    if (Object.keys(batchUpdates).length > 0) {
        hostGradingInFlight = true;
        try {
            const [db, { ref, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
            await update(ref(db, `liveSessions/${activeRoomCode}`), batchUpdates);
        } catch (err) {
            console.warn('[LiveMultiplayer] Host grading update warning:', err);
        } finally {
            hostGradingInFlight = false;
        }
    }
}

async function finalizeAllRemainingAnswersAsHost(room) {
    if (activeMode !== 'host' || !activeRoomCode || !room) return;
    const [db, { ref, get, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
    if (!hostPrivateKeyMap) {
        const snap = await get(ref(db, `liveSessionKeys/${activeRoomCode}/answers`));
        hostPrivateKeyMap = snap.exists() ? snap.val() : {};
    }

    const playersMap = room.players || {};
    const allAnswers = room.answers || {};
    const updates = {};

    const playerTotals = {};
    for (const [pUid, pState] of Object.entries(playersMap)) {
        playerTotals[pUid] = {
            score: Number(pState.score) || 0,
            streak: Number(pState.streak) || 0,
            bestStreak: Number(pState.bestStreak) || 0,
            correctCount: Number(pState.correctCount) || 0,
            answeredCount: Number(pState.answeredCount) || 0
        };
    }

    for (const [qIdx, playerAnswers] of Object.entries(allAnswers)) {
        if (!playerAnswers || typeof playerAnswers !== 'object') continue;
        const keyRecord = hostPrivateKeyMap?.[qIdx];
        if (!keyRecord) continue;

        if (!room.revealedAnswer?.[qIdx]) {
            updates[`revealedAnswer/${qIdx}`] = {
                correctAnswer: keyRecord.correctAnswer ?? null,
                explanation: keyRecord.explanation || ''
            };
        }

        for (const [pUid, ans] of Object.entries(playerAnswers)) {
            if (!ans || typeof ans !== 'object') continue;
            if (typeof ans.isCorrect === 'boolean') continue;

            const isCorrect = evaluateLiveAnswer(keyRecord, ans.choice);
            const pt = playerTotals[pUid] || { score: 0, streak: 0, bestStreak: 0, correctCount: 0, answeredCount: 0 };
            const pointsAwarded = calculateLivePoints(isCorrect, 0, room.questionDurationSec || 20, pt.streak, {
                scoringMode: room.scoringMode,
                attemptNumber: Number(ans.attemptNumber) || 1
            });

            updates[`answers/${qIdx}/${pUid}/isCorrect`] = isCorrect;
            updates[`answers/${qIdx}/${pUid}/pointsAwarded`] = pointsAwarded;
            updates[`answers/${qIdx}/${pUid}/locked`] = true;

            if (playersMap[pUid]) {
                pt.score += pointsAwarded;
                pt.streak = isCorrect ? pt.streak + 1 : 0;
                pt.bestStreak = Math.max(pt.bestStreak, pt.streak);
                pt.answeredCount += 1;
                if (isCorrect) pt.correctCount += 1;
                playerTotals[pUid] = pt;
            }
        }
    }

    for (const [pUid, pt] of Object.entries(playerTotals)) {
        if (!playersMap[pUid]) continue;
        updates[`players/${pUid}/score`] = pt.score;
        updates[`players/${pUid}/streak`] = pt.streak;
        updates[`players/${pUid}/bestStreak`] = pt.bestStreak;
        updates[`players/${pUid}/correctCount`] = pt.correctCount;
        updates[`players/${pUid}/answeredCount`] = pt.answeredCount;
    }

    updates.status = 'finished';
    updates.paused = false;
    updates.pausedBy = null;
    updates.remainingMsOnPause = null;
    const nowFin = Date.now();
    updates.endedAt = nowFin;
    Object.assign(updates, buildRoomActivityPatch(nowFin));

    await update(ref(db, `liveSessions/${activeRoomCode}`), updates);
}

function renderHostView(room) {
    const hostWrap = document.getElementById('live-host-container');
    const playerWrap = document.getElementById('live-player-container');
    if (hostWrap) hostWrap.classList.remove('hidden');
    if (playerWrap) playerWrap.classList.add('hidden');

    const status = String(room?.status || 'lobby');
    const panelStatus = status === 'active' ? 'question' : status;
    const panels = ['lobby', 'question', 'reveal', 'leaderboard', 'finished'];
    panels.forEach((p) => {
        const el = document.getElementById(`live-host-${p}`);
        if (el) el.classList.toggle('hidden', p !== panelStatus);
    });

    const leaderboard = buildSortedLeaderboard(room?.players || {});
    const totalQ = Number(room?.totalQuestions) || (Array.isArray(room?.questionsPublic) ? room.questionsPublic.length : 0);
    const isSelfPaced = room?.pacingMode === 'self_paced';
    const hostPlaying = Boolean(room?.hostParticipating && activeUid && room?.players?.[activeUid]);

    if (status === 'lobby') {
        const codeEl = document.getElementById('live-host-room-code');
        const modeChipsEl = document.getElementById('live-host-mode-chips');
        const qrBoxEl = document.getElementById('live-host-qr-box');
        const playersCountEl = document.getElementById('live-host-lobby-count');
        const playersGrid = document.getElementById('live-host-lobby-players');
        const lockBtn = document.getElementById('live-host-lock-btn');
        const togglePlayBtn = document.getElementById('live-host-toggle-play-btn');
        const startBtn = document.getElementById('live-host-start-btn');

        if (codeEl) codeEl.textContent = activeRoomCode || '------';
        if (modeChipsEl) modeChipsEl.innerHTML = buildModeChipsHtml(room);
        if (qrBoxEl && activeRoomCode) {
            const joinUrl = `${window.location.origin}${window.location.pathname}?join=${encodeURIComponent(activeRoomCode)}`;
            if (qrBoxEl.dataset.qrUrl !== joinUrl) {
                qrBoxEl.dataset.qrUrl = joinUrl;
                try {
                    qrBoxEl.innerHTML = generateQrSvg(joinUrl, { size: 120 });
                } catch {
                    qrBoxEl.innerHTML = '';
                }
            }
        }
        if (playersCountEl) {
            playersCountEl.textContent = `${leaderboard.length} / ${room?.maxPlayers || 50} joined`;
        }
        if (lockBtn) {
            const locked = Boolean(room?.locked);
            const openIcon = document.getElementById('live-host-lock-icon-open');
            const closedIcon = document.getElementById('live-host-lock-icon-closed');
            const lockLabel = document.getElementById('live-host-lock-label');
            if (openIcon) openIcon.classList.toggle('hidden', locked);
            if (closedIcon) closedIcon.classList.toggle('hidden', !locked);
            if (lockLabel) lockLabel.textContent = locked ? 'Unlock Room' : 'Lock Room';
            lockBtn.title = locked ? 'Unlock Room' : 'Lock Room';
            lockBtn.setAttribute('aria-label', locked ? 'Unlock Room' : 'Lock Room');
        }
        if (togglePlayBtn) {
            togglePlayBtn.textContent = hostPlaying ? 'Playing (Switch to Host-Only)' : 'Join as Player';
        }
        if (startBtn) {
            const noPlayers = leaderboard.length === 0;
            startBtn.disabled = noPlayers;
            startBtn.classList.toggle('opacity-60', noPlayers);
            const startHint = document.getElementById('live-host-start-hint');
            if (startHint) {
                startHint.classList.toggle('hidden', !noPlayers);
            }
        }
        if (playersGrid) {
            if (!leaderboard.length) {
                playersGrid.innerHTML = '<div class="col-span-full text-center py-6 text-xs sm:text-sm text-gray-400">Waiting for participants to join with the room code or QR code above</div>';
            } else {
                playersGrid.innerHTML = leaderboard.map((p) => `
                    <div class="live-surface-card flex items-center justify-between gap-2 bg-white/[0.02] border ${p.isHost ? 'border-white/[0.14]' : 'border-white/[0.08]'} rounded-lg px-3 py-2.5 text-xs">
                        <div class="flex items-center gap-2 min-w-0">
                            <span class="w-2 h-2 rounded-full shrink-0 ${p.connected ? 'bg-emerald-400' : 'bg-gray-500'}" title="${p.connected ? 'Connected' : 'Offline'}" aria-hidden="true"></span><span class="sr-only">${p.connected ? 'Connected' : 'Offline'}</span>
                            <span class="font-medium text-white truncate">${escapeHtml(p.nickname)}</span>
                            ${p.isHost ? '<span class="text-[11px] font-medium px-1.5 py-0.5 rounded-md bg-white/[0.06] text-gray-300 border border-white/[0.1] shrink-0">Host</span>' : ''}
                        </div>
                        ${p.isHost ? '' : `<button type="button" class="live-kick-player-btn text-gray-400 hover:text-rose-300 text-xs font-medium bg-transparent border-0 transition-colors cursor-pointer shrink-0" data-player-uid="${escapeHtml(p.uid)}">Remove</button>`}
                    </div>
                `).join('');
            }
        }

        const kickedWrap = document.getElementById('live-host-kicked-wrap');
        const kickedCountEl = document.getElementById('live-host-kicked-count');
        const kickedListEl = document.getElementById('live-host-kicked-list');
        if (kickedWrap && kickedListEl) {
            const kickedEntries = Object.entries(room?.kicked || {}).filter(([, val]) => Boolean(val));
            if (kickedEntries.length === 0) {
                kickedWrap.classList.add('hidden');
                kickedListEl.innerHTML = '';
            } else {
                kickedWrap.classList.remove('hidden');
                if (kickedCountEl) {
                    kickedCountEl.textContent = `${kickedEntries.length} removed`;
                }
                kickedListEl.innerHTML = kickedEntries.map(([kUid, val]) => {
                    const displayName = (val && typeof val === 'object' && val.nickname)
                        ? String(val.nickname)
                        : 'Removed Player';
                    return `
                        <div class="live-surface-card flex items-center justify-between gap-2 bg-white/[0.02] border border-white/[0.08] rounded-lg px-3 py-2 text-xs">
                            <span class="font-medium text-gray-200 truncate">${escapeHtml(displayName)}</span>
                            <button type="button" class="live-unban-player-btn text-gray-300 hover:text-white text-xs font-medium bg-transparent border-0 transition-colors cursor-pointer shrink-0" data-player-uid="${escapeHtml(kUid)}" data-player-name="${escapeHtml(displayName)}">Allow Rejoin</button>
                        </div>
                    `;
                }).join('');
            }
        }
    } else if (status === 'question' || status === 'active') {
        const progressEl = document.getElementById('live-host-q-progress');
        const promptEl = document.getElementById('live-host-q-prompt');
        const answeredCountEl = document.getElementById('live-host-answered-count');
        const pauseBadgeEl = document.getElementById('live-host-paused-badge');
        const optionsPreview = document.getElementById('live-host-q-options');
        const playWrap = document.getElementById('live-host-player-play-wrap');
        const doneCard = document.getElementById('live-host-self-done-card');
        const raceBoard = document.getElementById('live-host-race-board');
        const raceCountEl = document.getElementById('live-host-race-count');
        const raceListEl = document.getElementById('live-host-race-list');
        const pauseBtn = document.getElementById('live-host-pause-btn');
        const extendBtn = document.getElementById('live-host-extend-time-btn');
        const revealBtn = document.getElementById('live-host-reveal-btn');

        const hostPlayer = hostPlaying ? room.players[activeUid] : null;
        const hostStep = isSelfPaced && hostPlayer
            ? (Number(hostPlayer.currentStep) || 0)
            : (Number(room?.currentQuestionIndex) || 0);
        const hostFinishedSelf = Boolean(isSelfPaced && hostPlayer && (hostPlayer.finishedAt || hostStep >= totalQ));

        if (pauseBadgeEl) {
            if (room?.paused) {
                pauseBadgeEl.textContent = room.pausedBy === 'admin' ? 'Paused by Admin' : 'Paused by Host';
                pauseBadgeEl.classList.remove('hidden');
            } else {
                pauseBadgeEl.classList.add('hidden');
            }
        }
        if (pauseBtn) {
            pauseBtn.textContent = room?.paused ? 'Resume' : 'Pause';
        }
        if (extendBtn) {
            extendBtn.classList.toggle('hidden', room?.timerMode === 'none');
        }
        if (revealBtn) {
            revealBtn.textContent = isSelfPaced ? 'End Live Quiz Now' : 'Reveal Answer Now';
        }

        if (isSelfPaced) {
            const finishedCount = leaderboard.filter((p) => p.finishedAt || p.currentStep >= totalQ).length;
            if (answeredCountEl) {
                answeredCountEl.textContent = `${finishedCount} / ${leaderboard.length} finished`;
            }
            if (progressEl) {
                progressEl.textContent = hostPlaying && !hostFinishedSelf
                    ? `Question ${Math.min(totalQ, hostStep + 1)} of ${totalQ}`
                    : `Live Race (${totalQ} questions)`;
            }
            if (raceBoard && raceCountEl && raceListEl) {
                raceBoard.classList.remove('hidden');
                raceCountEl.textContent = `${finishedCount} / ${leaderboard.length} finished`;
                raceListEl.innerHTML = leaderboard.map((p) => {
                    const done = Boolean(p.finishedAt || p.currentStep >= totalQ);
                    const pct = totalQ > 0 ? Math.min(100, Math.round(((done ? totalQ : p.answeredCount) / totalQ) * 100)) : 0;
                    return `
                        <div class="live-surface-card bg-white/[0.02] border border-white/[0.08] rounded-lg px-3.5 py-2.5 space-y-1.5">
                            <div class="flex items-center justify-between gap-2 text-xs">
                                <span class="font-medium text-white truncate">${escapeHtml(p.nickname)}${p.isHost ? ' (Host)' : ''}</span>
                                <span class="text-gray-400 tabular-nums shrink-0">${done ? 'Finished' : `Q ${Math.min(totalQ, p.currentStep + 1)}/${totalQ}`} • <strong class="font-mono font-medium text-gray-100">${p.score} pts</strong></span>
                            </div>
                            <div class="w-full h-1.5 bg-white/[0.06] rounded-full overflow-hidden">
                                <div class="h-full ${done ? 'bg-emerald-500' : 'bg-blue-500'}" style="width: ${pct}%"></div>
                            </div>
                        </div>
                    `;
                }).join('');
            }
            if (!hostPlaying) {
                const qCard = document.getElementById('live-host-question-card');
                if (qCard) qCard.classList.add('hidden');
            } else {
                const qCard = document.getElementById('live-host-question-card');
                if (qCard) qCard.classList.remove('hidden');
            }

            if (finishedCount > 0 && finishedCount >= leaderboard.length && !isTransitioningPhase) {
                isTransitioningPhase = true;
                finalizeAllRemainingAnswersAsHost(room).catch(() => {}).finally(() => {
                    isTransitioningPhase = false;
                });
            }
        } else {
            if (raceBoard) raceBoard.classList.add('hidden');
            const qCard = document.getElementById('live-host-question-card');
            if (qCard) qCard.classList.remove('hidden');

            if (progressEl) progressEl.textContent = `Question ${hostStep + 1} of ${totalQ}`;

            // Count submitted participants for the current synchronized round
            let submittedCount = 0;
            for (const p of leaderboard) {
                const cIdx = getCanonicalQuestionIndex(room, p, hostStep);
                const pAns = room?.answers?.[cIdx]?.[p.uid];
                if (pAns && (!room?.secondChance || pAns.locked === true || pAns.isCorrect === true)) {
                    submittedCount++;
                }
            }
            const connectedCount = leaderboard.filter((p) => p.connected).length || leaderboard.length;
            if (answeredCountEl) {
                answeredCountEl.textContent = `${submittedCount} / ${leaderboard.length} answered`;
            }

            if (!room?.paused && connectedCount > 0 && submittedCount >= connectedCount && !isTransitioningPhase) {
                hostRevealCurrentQuestion();
            }
        }

        if (hostPlaying) {
            if (optionsPreview) optionsPreview.classList.add('hidden');
            if (playWrap) playWrap.classList.toggle('hidden', hostFinishedSelf);
            const canonicalIdx = getCanonicalQuestionIndex(room, hostPlayer, hostStep);
            const questionObj = room?.questionsPublic?.[canonicalIdx] || null;
            const hostAns = room?.answers?.[canonicalIdx]?.[activeUid] || null;
            if (promptEl && !hostFinishedSelf) {
                promptEl.textContent = questionObj?.prompt || '';
            }
            const renderKey = `host:${hostStep}:${canonicalIdx}:${hostFinishedSelf ? 'done' : 'live'}:${hostAns ? `${hostAns.submittedAt}:${hostAns.locked}:${hostAns.isCorrect}:${hostAns.remainingChances}` : 'none'}`;
            if (renderKey !== lastRenderedAnswerKey) {
                lastRenderedAnswerKey = renderKey;
                renderInteractiveQuestionArea({
                    room,
                    uid: activeUid,
                    prefix: 'live-host',
                    canonicalQIdx: canonicalIdx,
                    step: hostStep,
                    totalQ,
                    questionObj,
                    answerObj: hostAns,
                    isFinishedStep: hostFinishedSelf
                });
            }
        } else if (!isSelfPaced) {
            if (playWrap) playWrap.classList.add('hidden');
            if (doneCard) doneCard.classList.add('hidden');
            if (optionsPreview) optionsPreview.classList.remove('hidden');

            const isPerPlayer = room?.questionOrderMode === 'per_player';
            const questionObj = room?.questionsPublic?.[hostStep] || null;
            if (promptEl) {
                promptEl.classList.remove('hidden');
                promptEl.textContent = isPerPlayer
                    ? `Round ${hostStep + 1} of ${totalQ} — Players are answering randomized questions.`
                    : (questionObj?.prompt || '');
            }
            if (optionsPreview) {
                if (isPerPlayer) {
                    optionsPreview.innerHTML = '<div class="col-span-full text-xs text-gray-300 bg-white/[0.03] border border-white/[0.08] rounded-lg px-4 py-3">Random Per-Player mode is active. Results will grade individually on Reveal.</div>';
                } else {
                    const opts = Array.isArray(questionObj?.options) ? questionObj.options : [];
                    optionsPreview.innerHTML = opts.length > 0
                        ? opts.map((o, i) => `<div class="live-surface-card bg-white/[0.02] border border-white/[0.08] rounded-lg px-3.5 py-2.5 text-xs sm:text-sm text-gray-200"><span class="font-mono font-medium text-gray-400 mr-2">${String.fromCharCode(65 + i)}.</span>${escapeHtml(o)}</div>`).join('')
                        : `<div class="col-span-full text-xs text-gray-400">Type: ${escapeHtml(questionObj?.type || 'open-ended')}</div>`;
                }
            }
        }
    } else if (status === 'reveal') {
        const qIdx = Number(room?.currentQuestionIndex) || 0;
        const personalCard = document.getElementById('live-host-personal-reveal');
        const personalOutcome = document.getElementById('live-host-personal-outcome');
        const personalPoints = document.getElementById('live-host-personal-points');
        const revAnswerCard = document.getElementById('live-host-reveal-answer-card');
        const revAnswerEl = document.getElementById('live-host-reveal-answer');
        const revExplEl = document.getElementById('live-host-reveal-explanation');
        const revStatsEl = document.getElementById('live-host-reveal-stats');
        const distWrap = document.getElementById('live-host-distribution-wrap');
        const distChart = document.getElementById('live-host-distribution-chart');

        const hostPlayer = hostPlaying ? room.players[activeUid] : null;
        const hostCanonicalIdx = getCanonicalQuestionIndex(room, hostPlayer, qIdx);
        const hostAns = hostPlaying ? room?.answers?.[hostCanonicalIdx]?.[activeUid] : null;

        if (personalCard) {
            if (hostPlaying && !room?.summaryOnly) {
                personalCard.classList.remove('hidden');
                if (personalOutcome) {
                    if (!hostAns) {
                        personalOutcome.textContent = 'Time Up / No Answer';
                        personalOutcome.className = 'text-base sm:text-lg font-semibold text-gray-200';
                    } else if (hostAns.isCorrect) {
                        personalOutcome.textContent = 'Correct';
                        personalOutcome.className = 'text-base sm:text-lg font-semibold text-emerald-400';
                    } else {
                        personalOutcome.textContent = 'Incorrect';
                        personalOutcome.className = 'text-base sm:text-lg font-semibold text-rose-400';
                    }
                }
                if (personalPoints) {
                    personalPoints.textContent = `+${Number(hostAns?.pointsAwarded) || 0} pts • Total: ${hostPlayer?.score || 0} pts (${hostPlayer?.streak || 0}x streak)`;
                }
            } else {
                personalCard.classList.add('hidden');
            }
        }

        const isPerPlayer = room?.questionOrderMode === 'per_player';
        if (revAnswerCard) {
            if (room?.summaryOnly) {
                if (revAnswerEl) revAnswerEl.textContent = 'Hidden (Summary-Only Mode)';
                if (revExplEl) revExplEl.textContent = 'Answers and explanations will appear at the end of the quiz.';
                if (revStatsEl) {
                    const count = leaderboard.filter((p) => Boolean(room?.answers?.[getCanonicalQuestionIndex(room, p, qIdx)]?.[p.uid])).length;
                    revStatsEl.textContent = `${count} of ${leaderboard.length} answered this round`;
                }
                if (distWrap) distWrap.classList.add('hidden');
            } else if (isPerPlayer) {
                const hostRev = hostPlaying ? getRevealInfoForActor(room, activeUid, qIdx, hostCanonicalIdx) : null;
                if (revAnswerEl) {
                    revAnswerEl.textContent = hostRev
                        ? (Array.isArray(hostRev.correctAnswer) ? hostRev.correctAnswer.join(', ') : String(hostRev.correctAnswer ?? '—'))
                        : `Round ${qIdx + 1} Graded`;
                }
                if (revExplEl) {
                    revExplEl.textContent = hostRev?.explanation || 'Participants answered randomized questions for this round.';
                }
                if (revStatsEl) {
                    let roundAnswers = 0;
                    let roundCorrect = 0;
                    for (const p of leaderboard) {
                        const cIdx = getCanonicalQuestionIndex(room, p, qIdx);
                        const a = room?.answers?.[cIdx]?.[p.uid];
                        if (a && typeof a.isCorrect === 'boolean') {
                            roundAnswers++;
                            if (a.isCorrect) roundCorrect++;
                        }
                    }
                    const pct = roundAnswers > 0 ? Math.round((roundCorrect / roundAnswers) * 100) : 0;
                    revStatsEl.textContent = `${roundCorrect} of ${roundAnswers} answered correctly (${pct}%)`;
                }
                if (distWrap) distWrap.classList.add('hidden');
            } else {
                const revData = room?.revealedAnswer?.[qIdx] || {};
                if (revAnswerEl) {
                    const ansVal = Array.isArray(revData.correctAnswer)
                        ? revData.correctAnswer.join(', ')
                        : String(revData.correctAnswer ?? '—');
                    revAnswerEl.textContent = ansVal;
                }
                if (revExplEl) {
                    revExplEl.textContent = revData.explanation || 'No explanation provided.';
                }
                const answersMap = room?.answers?.[qIdx] || {};
                const answersArr = Object.values(answersMap);
                const correctTotal = answersArr.filter((a) => a?.isCorrect === true).length;
                const pct = answersArr.length > 0 ? Math.round((correctTotal / answersArr.length) * 100) : 0;
                if (revStatsEl) {
                    revStatsEl.textContent = `${correctTotal} of ${answersArr.length} answered correctly (${pct}%)`;
                }

                const dist = computeOptionDistribution(room?.questionsPublic?.[qIdx], answersMap, revData.correctAnswer);
                if (distWrap && distChart) {
                    if (dist.length > 0) {
                        distWrap.classList.remove('hidden');
                        distChart.innerHTML = dist.map((item) => `
                            <div class="space-y-1.5">
                                <div class="flex items-center justify-between gap-2 text-xs">
                                    <span class="${item.isCorrect ? 'text-emerald-400 font-medium' : 'text-gray-200'} truncate pr-2">
                                        <span class="font-mono text-gray-400 mr-1.5">${item.label}.</span>${escapeHtml(item.option)}${item.isCorrect ? ' ✓' : ''}
                                    </span>
                                    <span class="font-mono tabular-nums text-gray-400 shrink-0">${item.count} (${item.percentage}%)</span>
                                </div>
                                <div class="w-full h-1.5 bg-white/[0.06] rounded-full overflow-hidden">
                                    <div class="h-full rounded-full ${item.isCorrect ? 'bg-emerald-500' : 'bg-white/25'}" style="width: ${item.percentage}%"></div>
                                </div>
                            </div>
                        `).join('');
                    } else {
                        distWrap.classList.add('hidden');
                    }
                }
            }
        }
    } else if (status === 'leaderboard') {
        const listEl = document.getElementById('live-host-leaderboard-list');
        const nextBtn = document.getElementById('live-host-next-btn');
        const nextBtnLabel = document.getElementById('live-host-next-btn-label');
        const qIdx = Number(room?.currentQuestionIndex) || 0;
        const nextLabelText = (qIdx + 1 < totalQ) ? 'Next Question' : 'Finish Quiz & Save Report';
        if (nextBtnLabel) {
            nextBtnLabel.textContent = nextLabelText;
        } else if (nextBtn) {
            nextBtn.textContent = nextLabelText;
        }
        if (listEl) {
            renderPodiumAndStandings(null, listEl, leaderboard, Boolean(room?.summaryOnly));
        }
    } else if (status === 'finished') {
        const top3El = document.getElementById('live-host-podium-top3');
        const podiumEl = document.getElementById('live-host-podium');
        const breakdownDetails = document.getElementById('live-host-question-breakdown');
        const breakdownList = document.getElementById('live-host-question-breakdown-list');
        const reviewWrap = document.getElementById('live-host-summary-review-wrap');
        const reviewList = document.getElementById('live-host-summary-review');

        renderPodiumAndStandings(top3El, null, leaderboard, false);
        renderHostFinishedStandingsWithAnswers(podiumEl, room, leaderboard);

        const finishedQuestions = normalizeRtdbArray(room?.questionsPublic);
        if (breakdownDetails && breakdownList && finishedQuestions.length > 0) {
            breakdownDetails.classList.remove('hidden');
            breakdownList.innerHTML = finishedQuestions.map((q, idx) => {
                const ansMap = room?.answers?.[idx] || {};
                const ansList = Object.values(ansMap).filter((a) => typeof a?.isCorrect === 'boolean');
                const correctCnt = ansList.filter((a) => a.isCorrect).length;
                const accPct = ansList.length > 0 ? Math.round((correctCnt / ansList.length) * 100) : 0;
                const isQExpanded = expandedFinalQuestionIndices.has(idx);
                const qPanelId = `live-host-q-ans-${idx}`;
                const tierCls = accPct >= 80 ? 'text-emerald-400' : (accPct >= 60 ? 'text-amber-300' : 'text-rose-400');

                const perPlayerRows = isQExpanded
                    ? leaderboard.map((p) => {
                        const ans = ansMap[p.uid] || null;
                        const hasChoice = Boolean(ans && ans.choice !== undefined && ans.choice !== null && String(Array.isArray(ans.choice) ? ans.choice.join('') : ans.choice).trim() !== '');
                        const choiceText = hasChoice
                            ? (Array.isArray(ans.choice) ? ans.choice.join(', ') : String(ans.choice))
                            : 'No answer';
                        const isCorr = Boolean(hasChoice && ans.isCorrect === true);
                        const badgeHtml = isCorr
                            ? '<span class="text-[11px] font-medium px-1.5 py-0.5 rounded-md bg-emerald-500/10 text-emerald-400 border border-emerald-500/25 shrink-0">Correct</span>'
                            : (hasChoice
                                ? '<span class="text-[11px] font-medium px-1.5 py-0.5 rounded-md bg-rose-500/10 text-rose-400 border border-rose-500/25 shrink-0">Incorrect</span>'
                                : '<span class="text-[11px] font-medium px-1.5 py-0.5 rounded-md bg-white/[0.05] text-gray-400 border border-white/[0.08] shrink-0">Skipped</span>');
                        return `
                            <div class="flex items-center justify-between gap-2 py-1.5 text-xs">
                                <div class="min-w-0 flex-1">
                                    <span class="font-medium text-gray-200">${escapeHtml(p.nickname)}${p.isHost ? ' (Host)' : ''}</span>
                                    <span class="text-gray-500 mx-1.5">·</span>
                                    <span class="${isCorr ? 'text-emerald-300' : (hasChoice ? 'text-rose-300' : 'text-gray-400')} break-words">${escapeHtml(choiceText)}</span>
                                </div>
                                ${badgeHtml}
                            </div>
                        `;
                    }).join('')
                    : '';

                return `
                    <div>
                        <button type="button"
                            class="live-host-question-toggle w-full flex items-center justify-between gap-3 py-2.5 text-left hover:bg-white/[0.02] transition-colors cursor-pointer text-xs"
                            aria-expanded="${isQExpanded ? 'true' : 'false'}"
                            aria-controls="${qPanelId}"
                            data-question-idx="${idx}">
                            <span class="text-gray-200 min-w-0 truncate"><span class="font-mono text-gray-400 mr-1.5">Q${idx + 1}.</span>${escapeHtml(q.prompt)}</span>
                            <span class="flex items-center gap-2 shrink-0">
                                <span class="font-mono font-medium tabular-nums ${tierCls}">${correctCnt}/${ansList.length} (${accPct}%)</span>
                                <svg class="live-collapsible-chevron w-3.5 h-3.5 text-gray-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>
                            </span>
                        </button>
                        <div id="${qPanelId}" class="${isQExpanded ? '' : 'hidden'} pl-3 pr-1 pb-2.5 divide-y divide-white/[0.05]">
                            ${perPlayerRows}
                        </div>
                    </div>
                `;
            }).join('');
        }

        if (hostPlaying) {
            renderSummaryReviewList(reviewList, reviewWrap, room, activeUid);
        } else if (reviewWrap) {
            reviewWrap.classList.add('hidden');
        }

        const hostAgainFinishedBtn = document.getElementById('live-host-rematch-btn');
        if (hostAgainFinishedBtn) {
            const canReuseCurrent = isLiveRoomReusable(room, activeUid);
            hostAgainFinishedBtn.classList.toggle('hidden', !canReuseCurrent);
            hostAgainFinishedBtn.disabled = !canReuseCurrent;
            if (canReuseCurrent) {
                hostAgainFinishedBtn.textContent = 'Host Again';
                hostAgainFinishedBtn.title = `Edit settings and reuse room ${activeRoomCode || ''}`;
            }
        }

        const finishArchiveKey = `${activeRoomCode || ''}_r${Number(room?.rematchCount) || 0}`;
        if (activeRoomCode && archivedFinishedRoomCode !== finishArchiveKey) {
            archivedFinishedRoomCode = finishArchiveKey;
            let hostJoinedRecord = null;
            if (hostPlaying && activeUid && room?.players?.[activeUid]) {
                hostJoinedRecord = {
                    ...buildJoinedLiveRecord(room, activeRoomCode, activeUid, leaderboard),
                    hostedBySelf: true
                };
                if (archivedJoinedRoomCode !== finishArchiveKey) {
                    archivedJoinedRoomCode = finishArchiveKey;
                    saveLocalLiveHistoryRecord(constants.LIVE_JOINED_HISTORY_KEY, hostJoinedRecord);
                    if (getActiveAuthProvider() === 'firebase') {
                        firebaseAdapter.saveJoinedLiveRecord(activeUid, hostJoinedRecord).catch((err) => {
                            console.warn('[LiveHub] Failed to save host personal joined record:', err);
                        });
                    }
                }
            }
            const reportRecord = buildHostedLiveReportRecord(room, activeRoomCode, leaderboard, lastHostedQuizKey || room?.sourceQuizKey, hostJoinedRecord);
            hostedReuseQueryCache.clear();
            saveLocalLiveHistoryRecord(constants.LIVE_HOSTED_HISTORY_KEY, reportRecord);
            if (activeUid && getActiveAuthProvider() === 'firebase') {
                firebaseAdapter.saveLiveReport(activeUid, reportRecord).catch((err) => {
                    console.warn('[Stage3] Failed to archive live report:', err);
                });
            }
            logAuditEvent('live_room_ended', {
                roomCode: activeRoomCode,
                quizTitle: room.quizTitle || 'Live Quiz',
                participantCount: leaderboard.length
            }, { targetId: activeRoomCode }).catch(() => {});
        }
    }
}

function renderPlayerView(room) {
    const hostWrap = document.getElementById('live-host-container');
    const playerWrap = document.getElementById('live-player-container');
    if (hostWrap) hostWrap.classList.add('hidden');
    if (playerWrap) playerWrap.classList.remove('hidden');

    const status = String(room?.status || 'lobby');
    const panelStatus = status === 'active' ? 'question' : status;
    const panels = ['lobby', 'question', 'reveal', 'leaderboard', 'finished'];
    panels.forEach((p) => {
        const el = document.getElementById(`live-player-${p}`);
        if (el) el.classList.toggle('hidden', p !== panelStatus);
    });

    const leaderboard = buildSortedLeaderboard(room?.players || {});
    const totalQ = Number(room?.totalQuestions) || (Array.isArray(room?.questionsPublic) ? room.questionsPublic.length : 0);
    const myPlayer = (activeUid && room?.players?.[activeUid]) ? room.players[activeUid] : null;
    const isSelfPaced = room?.pacingMode === 'self_paced';
    const myStep = isSelfPaced && myPlayer
        ? (Number(myPlayer.currentStep) || 0)
        : (Number(room?.currentQuestionIndex) || 0);
    const myCanonicalIdx = getCanonicalQuestionIndex(room, myPlayer, myStep);
    const questionObj = room?.questionsPublic?.[myCanonicalIdx] || null;
    const myAnswer = (activeUid && room?.answers?.[myCanonicalIdx]?.[activeUid]) ? room.answers[myCanonicalIdx][activeUid] : null;
    const isFinishedSelf = Boolean(isSelfPaced && myPlayer && (myPlayer.finishedAt || myStep >= totalQ));

    if (status === 'lobby') {
        const countEl = document.getElementById('live-player-lobby-count');
        const myNameEl = document.getElementById('live-player-lobby-name');
        const chipsEl = document.getElementById('live-player-lobby-chips');
        if (countEl) countEl.textContent = `${leaderboard.length} player${leaderboard.length === 1 ? '' : 's'} connected`;
        if (myNameEl) myNameEl.textContent = myPlayer?.nickname || 'Participant';
        if (chipsEl) chipsEl.innerHTML = buildModeChipsHtml(room);
    } else if (status === 'question' || status === 'active') {
        const progressEl = document.getElementById('live-player-q-progress');
        const promptEl = document.getElementById('live-player-q-prompt');
        const pauseBadgeEl = document.getElementById('live-player-paused-badge');
        const doneScoreEl = document.getElementById('live-player-self-done-score');

        if (progressEl) {
            progressEl.textContent = isFinishedSelf
                ? `Completed ${totalQ} of ${totalQ}`
                : `Question ${Math.min(totalQ, myStep + 1)} of ${totalQ}`;
        }
        if (promptEl) promptEl.textContent = questionObj?.prompt || '';
        if (pauseBadgeEl) {
            if (room?.paused) {
                pauseBadgeEl.textContent = room.pausedBy === 'admin' ? 'Paused by Admin' : 'Paused';
                pauseBadgeEl.classList.remove('hidden');
            } else {
                pauseBadgeEl.classList.add('hidden');
            }
        }
        if (doneScoreEl && isFinishedSelf) {
            doneScoreEl.textContent = room?.summaryOnly
                ? 'Answers recorded! Waiting for host to finish and reveal summary...'
                : `Current Score: ${myPlayer?.score || 0} pts (${myPlayer?.correctCount || 0}/${totalQ} correct). Waiting for remaining players...`;
        }

        const renderKey = `player:${myStep}:${myCanonicalIdx}:${isFinishedSelf ? 'done' : 'live'}:${myAnswer ? `${myAnswer.submittedAt}:${myAnswer.locked}:${myAnswer.isCorrect}:${myAnswer.remainingChances}` : 'none'}`;
        if (renderKey !== lastRenderedAnswerKey) {
            lastRenderedAnswerKey = renderKey;
            renderInteractiveQuestionArea({
                room,
                uid: activeUid,
                prefix: 'live-player',
                canonicalQIdx: myCanonicalIdx,
                step: myStep,
                totalQ,
                questionObj,
                answerObj: myAnswer,
                isFinishedStep: isFinishedSelf
            });
        }
    } else if (status === 'reveal') {
        const outcomeEl = document.getElementById('live-player-reveal-outcome');
        const pointsEl = document.getElementById('live-player-reveal-points');
        const answerBox = document.getElementById('live-player-reveal-answer-box');
        const answerEl = document.getElementById('live-player-reveal-answer');
        const explEl = document.getElementById('live-player-reveal-explanation');
        const revData = getRevealInfoForActor(room, activeUid, myStep, myCanonicalIdx) || {};

        if (room?.summaryOnly) {
            if (outcomeEl) {
                outcomeEl.textContent = myAnswer ? 'Answer Recorded' : 'No Answer Recorded';
                outcomeEl.className = 'text-xl font-bold text-blue-300';
            }
            if (pointsEl) {
                pointsEl.textContent = 'Summary-Only mode: official answers and scores reveal when the quiz finishes.';
            }
            if (answerBox) answerBox.classList.add('hidden');
        } else {
            if (answerBox) answerBox.classList.remove('hidden');
            if (outcomeEl) {
                if (!myAnswer) {
                    outcomeEl.textContent = 'Time Up / No Answer';
                    outcomeEl.className = 'text-xl font-semibold text-gray-200';
                } else if (myAnswer.isCorrect) {
                    outcomeEl.textContent = 'Correct';
                    outcomeEl.className = 'text-xl font-semibold text-emerald-400';
                } else {
                    outcomeEl.textContent = 'Incorrect';
                    outcomeEl.className = 'text-xl font-semibold text-rose-400';
                }
            }
            if (pointsEl) {
                const pts = Number(myAnswer?.pointsAwarded) || 0;
                pointsEl.textContent = `+${pts} pts • Total: ${myPlayer?.score || 0} pts (${myPlayer?.streak || 0}x streak)`;
            }
            if (answerEl) {
                const ansVal = Array.isArray(revData.correctAnswer)
                    ? revData.correctAnswer.join(', ')
                    : String(revData.correctAnswer ?? '—');
                answerEl.textContent = ansVal;
            }
            if (explEl) {
                explEl.textContent = revData.explanation || '';
            }
        }
    } else if (status === 'leaderboard') {
        const myRankEl = document.getElementById('live-player-rank');
        const listEl = document.getElementById('live-player-leaderboard-list');
        const rankIdx = leaderboard.findIndex((p) => p.uid === activeUid);
        const hideScores = Boolean(room?.summaryOnly);
        if (myRankEl) {
            myRankEl.textContent = hideScores
                ? 'Live Progress (Summary-Only Mode)'
                : (rankIdx >= 0 ? `Your Rank: #${rankIdx + 1} • ${leaderboard[rankIdx].score} pts` : 'Live Standings');
        }
        if (listEl) {
            renderPodiumAndStandings(null, listEl, leaderboard, hideScores);
        }
    } else if (status === 'finished') {
        const finalScoreEl = document.getElementById('live-player-final-score');
        const top3El = document.getElementById('live-player-podium-top3');
        const podiumEl = document.getElementById('live-player-podium');
        const reviewWrap = document.getElementById('live-player-summary-review-wrap');
        const reviewList = document.getElementById('live-player-summary-review');
        const rankIdx = leaderboard.findIndex((p) => p.uid === activeUid);
        if (finalScoreEl) {
            finalScoreEl.textContent = rankIdx >= 0
                ? `Final Place: #${rankIdx + 1} of ${leaderboard.length} • ${leaderboard[rankIdx].score} points`
                : 'Quiz Completed';
        }
        renderPodiumAndStandings(top3El, podiumEl, leaderboard, false);
        renderSummaryReviewList(reviewList, reviewWrap, room, activeUid);

        const playerArchiveKey = `${activeRoomCode || ''}_r${Number(room?.rematchCount) || 0}`;
        if (activeRoomCode && archivedJoinedRoomCode !== playerArchiveKey && activeUid && room?.players?.[activeUid]) {
            archivedJoinedRoomCode = playerArchiveKey;
            const joinedRecord = buildJoinedLiveRecord(room, activeRoomCode, activeUid, leaderboard);
            saveLocalLiveHistoryRecord(constants.LIVE_JOINED_HISTORY_KEY, joinedRecord);
            if (getActiveAuthProvider() === 'firebase') {
                firebaseAdapter.saveJoinedLiveRecord(activeUid, joinedRecord).catch((err) => {
                    console.warn('[LiveHub] Failed to save joined live record:', err);
                });
            }
        }
    }
}

function scheduleAutoAdvanceIfNeeded(room) {
    clearAutoAdvanceTimer();
    if (activeMode !== 'host' || !room?.autoAdvance || room?.pacingMode === 'self_paced') {
        const revNote = document.getElementById('live-host-auto-advance-note');
        const lbNote = document.getElementById('live-host-lb-auto-advance-note');
        if (revNote) revNote.classList.add('hidden');
        if (lbNote) lbNote.classList.add('hidden');
        return;
    }

    const status = String(room.status || '');
    if (status !== 'reveal' && status !== 'leaderboard') {
        const revNote = document.getElementById('live-host-auto-advance-note');
        const lbNote = document.getElementById('live-host-lb-auto-advance-note');
        if (revNote) revNote.classList.add('hidden');
        if (lbNote) lbNote.classList.add('hidden');
        return;
    }

    let secondsLeft = 5;
    const noteEl = status === 'reveal'
        ? document.getElementById('live-host-auto-advance-note')
        : document.getElementById('live-host-lb-auto-advance-note');
    const updateNote = () => {
        if (noteEl) {
            noteEl.textContent = status === 'reveal'
                ? `Auto-advancing to leaderboard in ${secondsLeft}s...`
                : `Auto-advancing to next step in ${secondsLeft}s...`;
            noteEl.classList.remove('hidden');
        }
    };
    updateNote();

    autoAdvanceTimer = setInterval(async () => {
        secondsLeft--;
        if (secondsLeft > 0) {
            updateNote();
            return;
        }
        clearAutoAdvanceTimer();
        if (noteEl) noteEl.classList.add('hidden');
        if (activeMode !== 'host' || !activeRoomCode || !latestRoomData) return;
        const [db, { ref, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
        if (status === 'reveal') {
            await update(ref(db, `liveSessions/${activeRoomCode}`), {
                status: 'leaderboard',
                paused: false,
                ...buildRoomActivityPatch()
            }).catch(() => {});
        } else if (status === 'leaderboard') {
            const nextIdx = (Number(latestRoomData.currentQuestionIndex) || 0) + 1;
            const totalQ = Number(latestRoomData.totalQuestions) || (latestRoomData.questionsPublic?.length || 0);
            if (nextIdx < totalQ) {
                const nowStep = Date.now();
                await update(ref(db, `liveSessions/${activeRoomCode}`), {
                    status: 'question',
                    currentQuestionIndex: nextIdx,
                    questionStartedAt: nowStep,
                    paused: false,
                    pausedBy: null,
                    remainingMsOnPause: null,
                    ...buildRoomActivityPatch(nowStep)
                }).catch(() => {});
            } else {
                await finalizeAllRemainingAnswersAsHost(latestRoomData).catch(() => {});
            }
        }
    }, 1000);
}

function syncQuestionTimer(room) {
    if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
    }
    const timerIds = ['live-host-timer', 'live-player-timer'];
    const barIds = ['live-host-timer-bar', 'live-player-timer-bar'];
    const status = String(room?.status || '');
    const isActivePhase = status === 'question' || status === 'active';

    if (!isActivePhase || room?.timerMode === 'none') {
        timerIds.forEach((id) => {
            const el = document.getElementById(id);
            if (el) el.textContent = room?.timerMode === 'none' && isActivePhase ? 'Untimed' : '--s';
        });
        barIds.forEach((id) => {
            const bar = document.getElementById(id);
            if (bar) bar.style.width = isActivePhase ? '100%' : '0%';
        });
        return;
    }

    const durationSec = room?.timerMode === 'quiz'
        ? (Number(room.quizTotalTimeSec) || 600)
        : (Number(room.questionDurationSec) || 20);
    const startedAt = room?.timerMode === 'quiz'
        ? (Number(room.quizStartedAt) || Date.now())
        : (Number(room.questionStartedAt) || Date.now());

    const formatClock = (secs) => {
        if (room?.timerMode === 'quiz' || secs >= 100) {
            const mins = Math.floor(secs / 60);
            const rem = secs % 60;
            return `${mins}:${String(rem).padStart(2, '0')}`;
        }
        return `${secs}s`;
    };

    const tick = () => {
        if (!latestRoomData || (latestRoomData.status !== 'question' && latestRoomData.status !== 'active')) return;
        const isSelfPacedPerQ = latestRoomData.pacingMode === 'self_paced' && latestRoomData.timerMode === 'question';
        const totalQ = Number(latestRoomData.totalQuestions) || (latestRoomData.questionsPublic?.length || 0);

        if (isSelfPacedPerQ) {
            const myPlayer = activeUid ? latestRoomData.players?.[activeUid] : null;
            const perQDur = Number(latestRoomData.questionDurationSec) || 20;

            if (!myPlayer) {
                timerIds.forEach((id) => {
                    const el = document.getElementById(id);
                    if (el) el.textContent = `${perQDur}s / Q`;
                });
                barIds.forEach((id) => {
                    const bar = document.getElementById(id);
                    if (bar) {
                        bar.style.width = '100%';
                        bar.classList.remove('bg-amber-400', 'bg-rose-500');
                        bar.classList.add('bg-emerald-400');
                    }
                });
                return;
            }

            const myStep = Number(myPlayer.currentStep) || 0;
            if (myPlayer.finishedAt || myStep >= totalQ) {
                timerIds.forEach((id) => {
                    const el = document.getElementById(id);
                    if (el) el.textContent = 'Done';
                });
                barIds.forEach((id) => {
                    const bar = document.getElementById(id);
                    if (bar) bar.style.width = '100%';
                });
                return;
            }

            if (myStep !== localSelfPacedStepIndex || !localSelfPacedStepStartedAt) {
                localSelfPacedStepIndex = myStep;
                localSelfPacedStepStartedAt = Date.now();
                localSelfPacedPausedRemainingMs = null;
                lastTickSecondPlayed = null;
                selfPacedTimerAdvanceInFlight = false;
            }

            if (latestRoomData.paused) {
                if (localSelfPacedPausedRemainingMs === null) {
                    localSelfPacedPausedRemainingMs = Math.max(0, perQDur * 1000 - Math.max(0, Date.now() - localSelfPacedStepStartedAt));
                }
                const pausedRemSec = Math.max(0, Math.ceil(localSelfPacedPausedRemainingMs / 1000));
                timerIds.forEach((id) => {
                    const el = document.getElementById(id);
                    if (el) el.textContent = `Paused (${formatClock(pausedRemSec)})`;
                });
                return;
            }

            if (localSelfPacedPausedRemainingMs !== null) {
                localSelfPacedStepStartedAt = Date.now() - Math.max(0, perQDur * 1000 - localSelfPacedPausedRemainingMs);
                localSelfPacedPausedRemainingMs = null;
            }

            const elapsedSec = Math.max(0, (Date.now() - localSelfPacedStepStartedAt) / 1000);
            const remaining = Math.max(0, Math.ceil(perQDur - elapsedSec));
            const pct = Math.max(0, Math.min(100, ((perQDur - elapsedSec) / Math.max(1, perQDur)) * 100));

            timerIds.forEach((id) => {
                const el = document.getElementById(id);
                if (el) el.textContent = formatClock(remaining);
            });
            barIds.forEach((id) => {
                const bar = document.getElementById(id);
                if (bar) {
                    bar.style.width = `${pct}%`;
                    bar.classList.remove('bg-emerald-400', 'bg-amber-400', 'bg-rose-500');
                    bar.classList.add(pct > 50 ? 'bg-emerald-400' : pct > 25 ? 'bg-amber-400' : 'bg-rose-500');
                }
            });

            if (remaining > 0 && remaining <= 5 && remaining !== lastTickSecondPlayed) {
                lastTickSecondPlayed = remaining;
                playLiveCue('tick');
            }

            if (remaining <= 0 && !selfPacedTimerAdvanceInFlight) {
                selfPacedTimerAdvanceInFlight = true;
                advanceActorSelfPacedStep({ allowUnansweredSkip: true })
                    .catch(() => {})
                    .finally(() => {
                        selfPacedTimerAdvanceInFlight = false;
                    });
            }
            return;
        }

        if (latestRoomData.paused) {
            const pausedRemSec = typeof latestRoomData.remainingMsOnPause === 'number'
                ? Math.max(0, Math.ceil(latestRoomData.remainingMsOnPause / 1000))
                : null;
            timerIds.forEach((id) => {
                const el = document.getElementById(id);
                if (el) el.textContent = pausedRemSec !== null ? `Paused (${formatClock(pausedRemSec)})` : 'Paused';
            });
            return;
        }
        const activeDurationSec = latestRoomData.timerMode === 'quiz'
            ? (Number(latestRoomData.quizTotalTimeSec) || 600)
            : (Number(latestRoomData.questionDurationSec) || 20);
        const activeStart = latestRoomData.timerMode === 'quiz'
            ? (Number(latestRoomData.quizStartedAt) || startedAt)
            : (Number(latestRoomData.questionStartedAt) || startedAt);
        const elapsedSec = Math.max(0, (Date.now() - activeStart) / 1000);
        const remaining = Math.max(0, Math.ceil(activeDurationSec - elapsedSec));
        const pct = Math.max(0, Math.min(100, ((activeDurationSec - elapsedSec) / Math.max(1, activeDurationSec)) * 100));

        timerIds.forEach((id) => {
            const el = document.getElementById(id);
            if (el) el.textContent = formatClock(remaining);
        });
        barIds.forEach((id) => {
            const bar = document.getElementById(id);
            if (bar) {
                bar.style.width = `${pct}%`;
                bar.classList.remove('bg-emerald-400', 'bg-amber-400', 'bg-rose-500');
                bar.classList.add(pct > 50 ? 'bg-emerald-400' : pct > 25 ? 'bg-amber-400' : 'bg-rose-500');
            }
        });

        if (remaining > 0 && remaining <= 5 && remaining !== lastTickSecondPlayed) {
            lastTickSecondPlayed = remaining;
            playLiveCue('tick');
        }

        if (remaining <= 0 && activeMode === 'host' && !isTransitioningPhase) {
            if (latestRoomData.pacingMode === 'self_paced' && latestRoomData.timerMode === 'quiz') {
                isTransitioningPhase = true;
                finalizeAllRemainingAnswersAsHost(latestRoomData).catch(() => {}).finally(() => {
                    isTransitioningPhase = false;
                });
            } else if (latestRoomData.pacingMode !== 'self_paced') {
                hostRevealCurrentQuestion();
            }
        }
    };

    tick();
    timerInterval = setInterval(tick, 400);
}

async function hostRevealCurrentQuestion() {
    if (activeMode !== 'host' || !activeRoomCode || !latestRoomData || isTransitioningPhase) return;
    if (latestRoomData.status !== 'question') return;
    isTransitioningPhase = true;
    try {
        const [db, { ref, get, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
        const qIdx = Number(latestRoomData.currentQuestionIndex) || 0;
        if (!hostPrivateKeyMap) {
            const keySnap = await get(ref(db, `liveSessionKeys/${activeRoomCode}/answers`));
            hostPrivateKeyMap = keySnap.exists() ? keySnap.val() : {};
        }

        const playersMap = latestRoomData.players || {};
        const durationSec = Number(latestRoomData.questionDurationSec) || 20;
        const startedAt = Number(latestRoomData.questionStartedAt) || Date.now();
        const isPerPlayer = latestRoomData.questionOrderMode === 'per_player';
        const isSummaryOnly = Boolean(latestRoomData.summaryOnly);

        const updates = {};

        for (const [pUid, pState] of Object.entries(playersMap)) {
            if (!pState || typeof pState !== 'object') continue;
            const cIdx = getCanonicalQuestionIndex(latestRoomData, pState, qIdx);
            const keyRecord = hostPrivateKeyMap?.[cIdx] || null;
            const ans = latestRoomData.answers?.[cIdx]?.[pUid];

            if (ans && typeof ans === 'object' && typeof ans.isCorrect !== 'boolean') {
                const isCorrect = evaluateLiveAnswer(keyRecord, ans.choice);
                const elapsedMs = Math.max(0, (Number(ans.submittedAt) || Date.now()) - startedAt);
                const prevStreak = Number(pState.streak) || 0;
                const pointsAwarded = calculateLivePoints(isCorrect, elapsedMs, durationSec, prevStreak, {
                    scoringMode: latestRoomData.scoringMode,
                    attemptNumber: Number(ans.attemptNumber) || 1
                });
                const newStreak = isCorrect ? prevStreak + 1 : 0;

                updates[`answers/${cIdx}/${pUid}/isCorrect`] = isCorrect;
                updates[`answers/${cIdx}/${pUid}/pointsAwarded`] = pointsAwarded;
                updates[`answers/${cIdx}/${pUid}/locked`] = true;

                updates[`players/${pUid}/score`] = (Number(pState.score) || 0) + pointsAwarded;
                updates[`players/${pUid}/streak`] = newStreak;
                updates[`players/${pUid}/bestStreak`] = Math.max(Number(pState.bestStreak) || 0, newStreak);
                updates[`players/${pUid}/answeredCount`] = (Number(pState.answeredCount) || 0) + 1;
                if (isCorrect) {
                    updates[`players/${pUid}/correctCount`] = (Number(pState.correctCount) || 0) + 1;
                }
            } else if (ans && ans.locked !== true) {
                updates[`answers/${cIdx}/${pUid}/locked`] = true;
            }

            if (isPerPlayer && keyRecord && !isSummaryOnly) {
                updates[`revealedPerPlayer/${qIdx}/${pUid}`] = {
                    questionIndex: cIdx,
                    correctAnswer: keyRecord.correctAnswer ?? null,
                    explanation: keyRecord.explanation || ''
                };
            }
        }

        if (!isPerPlayer && !isSummaryOnly) {
            const keyRecord = hostPrivateKeyMap?.[qIdx] || null;
            updates[`revealedAnswer/${qIdx}`] = keyRecord
                ? { correctAnswer: keyRecord.correctAnswer ?? null, explanation: keyRecord.explanation || '' }
                : { correctAnswer: null, explanation: '' };
        }

        updates.status = 'reveal';
        updates.paused = false;
        updates.pausedBy = null;
        updates.remainingMsOnPause = null;
        Object.assign(updates, buildRoomActivityPatch());

        await update(ref(db, `liveSessions/${activeRoomCode}`), updates);
    } catch (err) {
        console.warn('[Stage3] Host reveal error:', err);
    } finally {
        isTransitioningPhase = false;
    }
}

async function subscribeToRoom(roomCode, mode, uid) {
    await cleanupActiveLiveSession({ cancelHostRoom: false });
    activeRoomCode = roomCode;
    activeMode = mode;
    activeUid = uid;
    archivedFinishedRoomCode = null;
    hostPrivateKeyMap = null;

    const [db, { ref, onValue, onDisconnect }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
    const sessionRef = ref(db, `liveSessions/${roomCode}`);

    if (mode === 'player' && uid) {
        const connectedRef = ref(db, `liveSessions/${roomCode}/players/${uid}/connected`);
        disconnectHandlerRef = onDisconnect(connectedRef);
        await disconnectHandlerRef.set(false).catch(() => {});
    }

    setLiveQuizNavLock(true);
    roomUnsubscribe = onValue(sessionRef, async (snapshot) => {
        if (!snapshot.exists()) {
            const wasActive = Boolean(activeRoomCode);
            const prevSnapshotCode = activeRoomCode;
            const prevRoom = latestRoomData;
            const prevMode = activeMode;
            const prevUid = activeUid;
            const prevArchivedJoinedKey = archivedJoinedRoomCode;
            const wasSelfClose = isIntentionalSelfClose;
            isIntentionalSelfClose = false;

            // Archive participant results before session state is cleared if host closes/deletes the room
            const prevPlayerState = prevUid ? prevRoom?.players?.[prevUid] : null;
            const hasPlayActivity = Boolean(
                prevRoom && (
                    prevRoom.status === 'finished' ||
                    prevRoom.status !== 'lobby' ||
                    (Number(prevPlayerState?.answeredCount) || 0) > 0 ||
                    (Number(prevPlayerState?.score) || 0) > 0
                )
            );
            if (prevSnapshotCode && prevUid && prevPlayerState && hasPlayActivity) {
                const finishKey = `${prevSnapshotCode}_r${Number(prevRoom?.rematchCount) || 0}`;
                if (prevArchivedJoinedKey !== finishKey) {
                    archivedJoinedRoomCode = finishKey;
                    const leaderboard = buildSortedLeaderboard(prevRoom?.players || {});
                    const joinedRecord = buildJoinedLiveRecord(prevRoom, prevSnapshotCode, prevUid, leaderboard);
                    if (prevMode === 'host') joinedRecord.hostedBySelf = true;
                    saveLocalLiveHistoryRecord(constants.LIVE_JOINED_HISTORY_KEY, joinedRecord);
                    if (getActiveAuthProvider() === 'firebase') {
                        await Promise.race([
                            firebaseAdapter.saveJoinedLiveRecord(prevUid, joinedRecord),
                            new Promise((resolve) => setTimeout(resolve, 2500))
                        ]).catch((err) => {
                            console.warn('[LiveHub] Failed to archive joined live record on host close:', err);
                        });
                    }
                }
            }

            if (prevSnapshotCode) untrackActiveLiveRoom(prevSnapshotCode);
            await cleanupActiveLiveSession({ cancelHostRoom: false });
            if (wasActive && !wasSelfClose) {
                navigateToLiveHub({ forceCloudRefresh: true });
                if (prevRoom?.status === 'finished') {
                    showToast('The host has closed the live quiz session.', 3500, 'info');
                } else {
                    await customAlert('This live quiz room was ended by the host or an administrator.', 'Live Room Ended', 'OK');
                }
            }
            return;
        }

        const room = snapshot.val();
        if (mode === 'player' && activeUid && room?.kicked?.[activeUid]) {
            untrackActiveLiveRoom(roomCode);
            await cleanupActiveLiveSession({ cancelHostRoom: false });
            await customAlert('You were removed from this live session.', 'Removed from Room', 'OK');
            await returnFromLiveSession();
            return;
        }

        const myNickname = room?.players?.[uid]?.nickname || room?.hostName || '';
        persistActiveLiveSessionSnapshot({
            roomCode,
            mode,
            uid,
            nickname: myNickname,
            sourceQuizKey: mode === 'host' ? (lastHostedQuizKey || null) : null
        });
        if (room?.status === 'finished') {
            untrackActiveLiveRoom(roomCode);
            clearActiveLiveSessionSnapshot();
        }

        const prevStatus = latestRoomData?.status;
        latestRoomData = room;

        const incomingSettingsTs = Number(room.settingsUpdatedAt) || 0;
        if (lastObservedSettingsUpdatedAt === null) {
            lastObservedSettingsUpdatedAt = incomingSettingsTs;
        } else if (incomingSettingsTs > lastObservedSettingsUpdatedAt) {
            lastObservedSettingsUpdatedAt = incomingSettingsTs;
            if (mode === 'player') {
                showToast('Host updated the live quiz settings.', 2500, 'info');
            }
        }

        const incomingRematch = Number(room.rematchCount) || 0;
        if (lastObservedRematchCount === null) {
            lastObservedRematchCount = incomingRematch;
        } else if (incomingRematch > lastObservedRematchCount) {
            lastObservedRematchCount = incomingRematch;
            archivedFinishedRoomCode = null;
            archivedJoinedRoomCode = null;
            localSelfPacedStepIndex = -1;
            localSelfPacedStepStartedAt = 0;
            localSelfPacedPausedRemainingMs = null;
            localSelfPacedSelections = {};
            lastRenderedAnswerKey = '';
            if (mode === 'player') {
                showToast('Host reset the room for a new round!', 3000, 'info');
            }
        }

        updateLiveHeaderBanner(room);
        processIncomingReactions(room);

        if (mode === 'host') {
            processPendingAnswersAsHost(room);
        }

        const phaseKey = `${room.status}:${room.currentQuestionIndex}:${room.questionStartedAt}:${room.quizStartedAt}:${room.paused}:${room.questionDurationSec}:${room.quizTotalTimeSec}`;
        if (phaseKey !== lastObservedPhaseKey) {
            lastObservedPhaseKey = phaseKey;
            lastRenderedAnswerKey = '';
            lastTickSecondPlayed = null;
            localSelfPacedSelections = {};
            syncQuestionTimer(room);
            scheduleAutoAdvanceIfNeeded(room);

            if (room.status === 'reveal' && !room.summaryOnly && activeUid && room.players?.[activeUid]) {
                const qIdx = Number(room.currentQuestionIndex) || 0;
                const cIdx = getCanonicalQuestionIndex(room, room.players[activeUid], qIdx);
                const myAns = room.answers?.[cIdx]?.[activeUid];
                if (myAns && typeof myAns.isCorrect === 'boolean') {
                    playLiveCue(myAns.isCorrect ? 'correct' : 'incorrect');
                }
            } else if (room.status === 'finished' && prevStatus !== 'finished') {
                playLiveCue('finish');
                if (room.endedByAdmin && activeRoomCode && handledAdminEndForRoom !== activeRoomCode) {
                    handledAdminEndForRoom = activeRoomCode;
                    customAlert('This live quiz session was ended early by an administrator. Final results are now displayed.', 'Live Session Ended', 'OK').catch(() => {});
                }
            }
        }

        if (mode === 'host') {
            renderHostView(room);
        } else {
            renderPlayerView(room);
        }
    });
}

async function submitAnswerForActor(choice, { forceLock = false } = {}) {
    if (!activeRoomCode || !activeUid || !latestRoomData) return;
    if (latestRoomData.status !== 'question' && latestRoomData.status !== 'active') return;

    const myPlayer = latestRoomData.players?.[activeUid];
    if (!myPlayer) return;

    const isSelfPaced = latestRoomData.pacingMode === 'self_paced';
    const step = isSelfPaced ? (Number(myPlayer.currentStep) || 0) : (Number(latestRoomData.currentQuestionIndex) || 0);
    const canonicalIdx = getCanonicalQuestionIndex(latestRoomData, myPlayer, step);
    const existingAns = latestRoomData.answers?.[canonicalIdx]?.[activeUid] || null;

    if (existingAns?.locked === true) return;

    const nextAttempt = existingAns && latestRoomData.secondChance
        ? (Number(existingAns.attemptNumber) || 1) + 1
        : 1;

    try {
        resumeAudioContext().catch(() => {});
        playLiveCue('submit');
        localSelfPacedSelections[canonicalIdx] = choice;

        const [db, { ref, set, serverTimestamp }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
        const payload = {
            choice,
            roundIndex: step,
            attemptNumber: nextAttempt,
            submittedAt: typeof serverTimestamp === 'function' ? serverTimestamp() : Date.now(),
            ...(existingAns?.wrongChoices ? { wrongChoices: existingAns.wrongChoices } : {}),
            ...(forceLock ? { locked: true } : {})
        };
        await set(ref(db, `liveSessions/${activeRoomCode}/answers/${canonicalIdx}/${activeUid}`), payload);
    } catch (err) {
        showToast(err?.message || 'Unable to submit answer.', {
            type: 'error',
            duration: 3000,
            group: 'live-action-error',
            cooldownMs: 4000
        });
    }
}

async function advanceActorSelfPacedStep({ allowUnansweredSkip = false } = {}) {
    if (!activeRoomCode || !activeUid || !latestRoomData) return;
    if (latestRoomData.status !== 'active' || latestRoomData.pacingMode !== 'self_paced') return;
    const myPlayer = latestRoomData.players?.[activeUid];
    if (!myPlayer) return;

    const totalQ = Number(latestRoomData.totalQuestions) || (latestRoomData.questionsPublic?.length || 0);
    const step = Number(myPlayer.currentStep) || 0;
    if (myPlayer.finishedAt || step >= totalQ) return;

    const canonicalIdx = getCanonicalQuestionIndex(latestRoomData, myPlayer, step);
    const existingAns = latestRoomData.answers?.[canonicalIdx]?.[activeUid] || null;
    if (!existingAns && !allowUnansweredSkip) return;

    const [db, { ref, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
    if (existingAns && existingAns.locked !== true) {
        await update(ref(db, `liveSessions/${activeRoomCode}/answers/${canonicalIdx}/${activeUid}`), {
            locked: true
        }).catch(() => {});
    }

    const nextStep = step + 1;
    const playerPatch = { currentStep: nextStep };
    if (nextStep >= totalQ) {
        playerPatch.finishedAt = Date.now();
    }

    lastRenderedAnswerKey = '';
    localSelfPacedStepIndex = -1;
    localSelfPacedStepStartedAt = 0;
    localSelfPacedPausedRemainingMs = null;
    await update(ref(db, `liveSessions/${activeRoomCode}/players/${activeUid}`), playerPatch);
}

async function startOrRematchSessionWithQuiz(quiz, options, preferredRoomCode = null) {
    await loadFirebaseConfig();
    if (!isFirebaseConfigured()) {
        throw new Error('Live Multiplayer requires a configured cloud project.');
    }
    const user = await getCurrentUser();
    if (!user?.uid) throw new Error('Please sign in with a Nodal Account.');

    const [db, { ref, set, get }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
    let roomCode = generateRoomCode(6);
    const cleanPreferred = preferredRoomCode
        ? String(preferredRoomCode).trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
        : '';
    if (/^[A-Z0-9]{4,10}$/.test(cleanPreferred)) {
        const snap = await get(ref(db, `liveSessions/${cleanPreferred}`)).catch(() => null);
        if (snap?.exists()) {
            const existing = snap.val();
            if (String(existing?.hostUid || '').trim() !== String(user.uid)) {
                throw new Error(`Room code ${cleanPreferred} is currently in use by another session. Please create a new room instead.`);
            }
        }
        roomCode = cleanPreferred;
    }

    const { publicSession, privateKeyPayload } = buildLiveSessionPayloads(quiz, user, {
        ...(options || {}),
        sourceQuizKey: lastHostedQuizKey || options?.sourceQuizKey || null
    });

    await set(ref(db, `liveSessions/${roomCode}`), publicSession);
    await set(ref(db, `liveSessionKeys/${roomCode}`), privateKeyPayload);

    trackActiveLiveRoom(roomCode, {
        role: 'host',
        quizTitle: publicSession.quizTitle || 'Live Quiz',
        status: 'lobby',
        sourceQuizKey: lastHostedQuizKey || null
    });

    await subscribeToRoom(roomCode, 'host', user.uid);
    const wasOnModalHash = window.location.hash === LIVE_MODAL_HASHES.setup || window.location.hash === LIVE_MODAL_HASHES.join;
    if (wasOnModalHash) {
        showView('live', false);
        window.history.replaceState({ view: 'live' }, '', '#live');
    } else {
        showView('live');
    }
    logAuditEvent('live_room_created', {
        roomCode,
        quizTitle: publicSession.quizTitle || 'Live Quiz',
        pacingMode: publicSession.pacingMode || 'wait'
    }, { targetId: roomCode, targetUid: user.uid }).catch(() => {});
    return roomCode;
}

export async function getReusableHostedRooms({ hostUid, quizId = null, quizTitle = null } = {}) {
    const ownerUid = String(hostUid || '').trim();
    if (!ownerUid) return [];

    const targetQuizId = quizId !== null && quizId !== undefined ? String(quizId).trim() : '';
    const targetTitleNorm = quizTitle ? String(quizTitle).trim().toLowerCase() : '';
    const trackerMap = { ...(loadActiveRoomsTrackerMap() || {}) };

    if (activeRoomCode && latestRoomData && String(latestRoomData.hostUid || '').trim() === ownerUid) {
        const activeCode = String(activeRoomCode).trim().toUpperCase();
        trackerMap[activeCode] = {
            ...(trackerMap[activeCode] || {}),
            roomCode: activeCode,
            role: 'host',
            sourceQuizKey: latestRoomData.sourceQuizKey || lastHostedQuizKey || trackerMap[activeCode]?.sourceQuizKey || null
        };
    }

    if (Array.isArray(lastLiveActiveRooms)) {
        for (const card of lastLiveActiveRooms) {
            if (!card || !card.isHost || !card.roomCode) continue;
            const c = String(card.roomCode).trim().toUpperCase();
            if (!trackerMap[c]) {
                trackerMap[c] = {
                    roomCode: c,
                    role: 'host',
                    sourceQuizKey: card.sourceQuizKey || null,
                    quizTitle: card.quizTitle || ''
                };
            }
        }
    }

    if (getActiveAuthProvider() === 'firebase' && isAppOnline()) {
        try {
            await loadFirebaseConfig();
            if (isFirebaseConfigured()) {
                const cloudMap = await withTimeout(
                    firebaseAdapter.loadActiveLiveRooms(ownerUid),
                    4500,
                    'firebase',
                    { reportFailure: false }
                ).catch(() => ({}));
                if (cloudMap && typeof cloudMap === 'object') {
                    Object.assign(trackerMap, cloudMap, { ...trackerMap });
                }
            }
        } catch {}
    }

    const candidateCodes = Array.from(new Set(
        Object.values(trackerMap)
            .filter((entry) => entry && entry.roomCode)
            .map((entry) => String(entry.roomCode).trim().toUpperCase())
            .filter((code) => /^[A-Z0-9]{4,10}$/.test(code))
    ));

    if (candidateCodes.length === 0) return [];
    if (!isAppOnline()) return [];

    await loadFirebaseConfig();
    if (!isFirebaseConfigured()) return [];

    const [db, { ref, get }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
    const now = Date.now();
    const results = [];

    await withTimeout(
        Promise.all(candidateCodes.map(async (code) => {
            try {
                const snap = await get(ref(db, `liveSessions/${code}`));
                if (!snap.exists()) return;
                const room = snap.val();
                if (!isLiveRoomReusable(room, ownerUid, now)) return;

                const trackerEntry = trackerMap[code] || {};
                const roomQuizId = String(room.sourceQuizKey ?? room.quizId ?? trackerEntry.sourceQuizKey ?? '').trim();
                const roomTitleNorm = String(room.quizTitle || trackerEntry.quizTitle || '').trim().toLowerCase();
                if (targetQuizId) {
                    const keyMatches = Boolean(roomQuizId && roomQuizId === targetQuizId);
                    const titleFallbackMatches = Boolean(!roomQuizId && targetTitleNorm && roomTitleNorm && roomTitleNorm === targetTitleNorm);
                    if (!keyMatches && !titleFallbackMatches) return;
                }

                const lastActivityAt = Number(room.lastActivityAt) || Number(room.settingsUpdatedAt) || Number(room.createdAt) || 0;
                const playersMap = room.players && typeof room.players === 'object' ? room.players : {};
                const rematchCount = Number(room.rematchCount) || 0;
                const roundNumber = Number(room.roundNumber) || (rematchCount + 1);

                results.push({
                    ...room,
                    roomId: room.roomId || code,
                    roomCode: code,
                    quizId: roomQuizId || null,
                    sourceQuizKey: room.sourceQuizKey || trackerEntry.sourceQuizKey || null,
                    playerCount: Object.keys(playersMap).length,
                    roundNumber,
                    rematchCount,
                    lastActivityAt
                });
            } catch {}
        })),
        4500,
        'firebase',
        { reportFailure: false }
    ).catch(() => {});

    results.sort((a, b) => (Number(b.lastActivityAt) || 0) - (Number(a.lastActivityAt) || 0));
    return results;
}

async function collectReusablePreviousHostedRooms({
    hostUid = null,
    quizKey = null,
    quizTitle = null,
    extraPreviousRooms = [],
    excludeCodes = new Set(),
    verifyRtdb = true
} = {}) {
    const ownerUid = String(hostUid || '').trim();
    const targetKey = quizKey ? String(quizKey).trim() : '';
    const targetTitleNorm = quizTitle ? String(quizTitle).trim().toLowerCase() : '';

    // Gather hosted history from in-memory cache + local storage, and query Firestore specifically
    // for this quiz (or all reusable room stubs for the Active Quizzes tab) when full hosted history isn't loaded yet.
    let hostedPool = mergeLiveHistoryLists(
        loadLocalLiveHistoryRecords(constants.LIVE_HOSTED_HISTORY_KEY),
        mergeLiveHistoryLists(state.liveHosted?.items || [], cachedHubHostedRecords || [])
    );

    const hasCompleteHostedHistory = Boolean(
        state.liveHosted &&
        state.liveHosted.uid === ownerUid &&
        state.liveHosted.loadedMode === 'paginated' &&
        !state.liveHosted.hasMore
    );

    if (
        ownerUid &&
        getActiveAuthProvider() === 'firebase' &&
        isAppOnline() &&
        !hasCompleteHostedHistory
    ) {
        const cacheKey = `${ownerUid}::${targetKey || '__ALL__'}`;
        const cachedEntry = hostedReuseQueryCache.get(cacheKey);
        const nowTs = Date.now();
        if (cachedEntry && (nowTs - cachedEntry.fetchedAt) < HOSTED_REUSE_CACHE_TTL_MS) {
            hostedPool = mergeLiveHistoryLists(hostedPool, cachedEntry.items);
        } else {
            try {
                await loadFirebaseConfig();
                if (isFirebaseConfigured()) {
                    const cloudItems = await withTimeout(
                        firebaseAdapter.fetchHostedRoomsForReuse(ownerUid, {
                            quizKey: targetKey || null,
                            maxDocs: targetKey ? 100 : 200
                        }),
                        4500,
                        'firebase',
                        { reportFailure: false }
                    ).catch(() => null);
                    if (Array.isArray(cloudItems)) {
                        hostedReuseQueryCache.set(cacheKey, { items: cloudItems, fetchedAt: Date.now() });
                        hostedPool = mergeLiveHistoryLists(hostedPool, cloudItems);
                    }
                }
            } catch {}
        }
    }

    const candidates = [];
    const seenCodes = new Set(Array.from(excludeCodes || []).map((c) => String(c || '').trim().toUpperCase()));

    const pushCandidate = (raw, requireQuizMatch = true) => {
        if (!raw || typeof raw !== 'object') return;
        const code = String(raw.roomCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (!/^[A-Z0-9]{4,10}$/.test(code) || seenCodes.has(code)) return;
        if (ownerUid && raw.hostUid && String(raw.hostUid).trim() !== ownerUid) return;

        const recKey = String(raw.sourceQuizKey || raw.quizId || '').trim();
        const recTitleNorm = String(raw.quizTitle || '').trim().toLowerCase();

        if (requireQuizMatch && targetKey) {
            const keyMatches = Boolean(recKey && recKey === targetKey);
            const titleFallbackMatches = Boolean(!recKey && targetTitleNorm && recTitleNorm && recTitleNorm === targetTitleNorm);
            if (!keyMatches && !titleFallbackMatches) return;
        }
        // For general Active/Reusable tab (no targetKey), only list rooms whose source quiz is still hostable
        if (!targetKey && recKey && !canHostQuizAgain(recKey)) return;
        if (!targetKey && !recKey) return;

        seenCodes.add(code);
        candidates.push({
            roomCode: code,
            quizTitle: String(raw.quizTitle || quizTitle || 'Live Quiz'),
            sourceQuizKey: recKey || targetKey || null,
            quizId: recKey || targetKey || null,
            playerCount: Number(raw.playerCount) || normalizeRtdbArray(raw.topLeaderboard).length || 0,
            lastActivityAt: Number(raw.lastActivityAt) || Number(raw.endedAt) || Number(raw.createdAt) || 0,
            _reuseKind: 'previous'
        });
    };

    for (const extra of (Array.isArray(extraPreviousRooms) ? extraPreviousRooms : [])) {
        pushCandidate(extra, false);
    }
    const sortedHosted = [...hostedPool].sort((a, b) => (Number(b.endedAt || b.createdAt) || 0) - (Number(a.endedAt || a.createdAt) || 0));
    for (const rec of sortedHosted) {
        pushCandidate(rec, true);
    }

    if (candidates.length === 0) return { activeFromCandidates: [], previousAvailable: [] };

    const capped = candidates.slice(0, targetKey ? 15 : 30);
    if (!verifyRtdb || !isAppOnline()) {
        return { activeFromCandidates: [], previousAvailable: capped };
    }

    const activeFromCandidates = [];
    const previousAvailable = [];

    try {
        await loadFirebaseConfig();
        if (!isFirebaseConfigured()) {
            return { activeFromCandidates: [], previousAvailable: capped };
        }
        const [db, { ref, get }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
        const settled = new Set();

        await withTimeout(
            Promise.all(capped.map(async (cand) => {
                try {
                    const snap = await get(ref(db, `liveSessions/${cand.roomCode}`));
                    settled.add(cand.roomCode);
                    if (!snap.exists()) {
                        previousAvailable.push(cand);
                        return;
                    }
                    const existing = snap.val();
                    if (ownerUid && isLiveRoomReusable(existing, ownerUid)) {
                        activeFromCandidates.push({
                            ...existing,
                            roomId: existing.roomId || cand.roomCode,
                            roomCode: cand.roomCode,
                            sourceQuizKey: existing.sourceQuizKey || cand.sourceQuizKey || null,
                            quizId: existing.sourceQuizKey || existing.quizId || cand.sourceQuizKey || null,
                            playerCount: Object.keys(existing.players || {}).length,
                            lastActivityAt: Number(existing.lastActivityAt) || Number(existing.createdAt) || cand.lastActivityAt || 0,
                            _reuseKind: 'active'
                        });
                    } else if (!ownerUid || String(existing?.hostUid || '').trim() === ownerUid) {
                        previousAvailable.push(cand);
                    }
                } catch {
                    // Network error on single probe: keep previous candidate as fallback (verified again at submit)
                    settled.add(cand.roomCode);
                    previousAvailable.push(cand);
                }
            })),
            4500,
            'firebase',
            { reportFailure: false }
        ).catch(() => {
            // Timed out waiting on RTDB: preserve unsettled candidates so host still gets the reuse prompt
            for (const cand of capped) {
                if (!settled.has(cand.roomCode)) {
                    previousAvailable.push(cand);
                }
            }
        });
    } catch {
        return { activeFromCandidates: [], previousAvailable: capped };
    }

    activeFromCandidates.sort((a, b) => (Number(b.lastActivityAt) || 0) - (Number(a.lastActivityAt) || 0));
    previousAvailable.sort((a, b) => (Number(b.lastActivityAt) || 0) - (Number(a.lastActivityAt) || 0));
    return { activeFromCandidates, previousAvailable };
}

export async function reuseLiveRoom(roomIdOrCode, updatedSettings = {}) {
    const roomCode = String(roomIdOrCode || '').trim().toUpperCase();
    if (!roomCode || !/^[A-Z0-9]{4,10}$/.test(roomCode)) {
        throw new Error('Invalid live room code.');
    }

    await loadFirebaseConfig();
    if (!isFirebaseConfigured()) {
        throw new Error('Live Multiplayer requires a configured cloud project.');
    }
    if (!isAppOnline()) {
        throw new Error('Live Quiz requires an active internet connection.');
    }

    const user = await getCurrentUser();
    if (!user?.uid) {
        throw new Error('Please sign in with a Nodal Account.');
    }

    const [db, { ref, get, update, set }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
    const snap = await get(ref(db, `liveSessions/${roomCode}`));
    const room = snap.exists() ? snap.val() : null;

    if (!room || typeof room !== 'object') {
        throw new Error(`Room ${roomCode} does not exist or has already been closed.`);
    }

    if (String(room.hostUid || '').trim() !== String(user.uid)) {
        throw new Error('Only the room host can reuse this live room.');
    }

    if (!isLiveRoomReusable(room, user.uid)) {
        if (isLiveRoomExpired(room) || (Number(room.expiresAt) > 0 && Date.now() > Number(room.expiresAt))) {
            throw new Error(`Room ${roomCode} has expired and cannot be reused.`);
        }
        throw new Error(`Room ${roomCode} is closed or archived and cannot be reused.`);
    }

    const quizKey = room.sourceQuizKey || room.quizId || lastHostedQuizKey || null;
    const quiz = quizKey ? (state.quizHistory?.[quizKey] || null) : null;

    const existingOptions = {
        hostParticipating: Boolean(room.hostParticipating),
        hostNickname: room.hostNickname || room.players?.[user.uid]?.nickname || user.displayName || '',
        pacingMode: room.pacingMode,
        timerMode: room.timerMode,
        questionDurationSec: room.questionDurationSec,
        quizTotalTimeSec: room.quizTotalTimeSec,
        questionOrderMode: room.questionOrderMode,
        shuffleChoices: room.shuffleChoices,
        summaryOnly: room.summaryOnly,
        secondChance: room.secondChance,
        maxExtraChances: room.maxExtraChances,
        allowChangeBeforeAdvance: room.allowChangeBeforeAdvance,
        scoringMode: room.scoringMode,
        maxPlayers: room.maxPlayers,
        allowLateJoin: room.allowLateJoin,
        autoAdvance: room.autoAdvance
    };
    const mergedInputOptions = {
        ...existingOptions,
        ...(updatedSettings && typeof updatedSettings === 'object' ? updatedSettings : {})
    };

    const {
        sessionPatch: settingsPatch,
        privateKeyPayload: settingsKeyPayload,
        normalizedOptions
    } = buildLobbySettingsUpdatePatch(room, mergedInputOptions, user, quiz);
    const {
        sessionPatch: resetPatch,
        privateKeyPayload: resetKeyPayload
    } = buildSameRoomResetPatch({ ...room, ...settingsPatch }, quiz);

    const finalPatch = {
        ...settingsPatch,
        ...resetPatch,
        hostUid: String(room.hostUid),
        ...(room.roomId ? { roomId: room.roomId } : {}),
        ...(room.roomCode ? { roomCode: room.roomCode } : {}),
        createdAt: Number(room.createdAt) || Date.now()
    };
    const finalKeyPayload = resetKeyPayload || settingsKeyPayload;

    await update(ref(db, `liveSessions/${roomCode}`), finalPatch);
    if (finalKeyPayload) {
        await set(ref(db, `liveSessionKeys/${roomCode}`), finalKeyPayload);
    }

    if (quizKey) {
        lastHostedQuizKey = quizKey;
    }
    lastHostedOptions = normalizedOptions;
    archivedFinishedRoomCode = null;
    hostPrivateKeyMap = finalKeyPayload ? finalKeyPayload.answers : hostPrivateKeyMap;
    localSelfPacedStepIndex = -1;
    localSelfPacedStepStartedAt = 0;
    localSelfPacedPausedRemainingMs = null;
    localSelfPacedSelections = {};
    lastRenderedAnswerKey = '';

    trackActiveLiveRoom(roomCode, {
        role: 'host',
        quizTitle: room.quizTitle || 'Live Quiz',
        status: 'lobby',
        sourceQuizKey: quizKey || null,
        roundNumber: finalPatch.roundNumber
    });

    await subscribeToRoom(roomCode, 'host', user.uid);
    if (!finalKeyPayload) {
        const keySnap = await get(ref(db, `liveSessionKeys/${roomCode}/answers`)).catch(() => null);
        if (keySnap?.exists()) {
            hostPrivateKeyMap = keySnap.val();
        }
    }

    logAuditEvent('live_room_reused', {
        roomCode,
        roundNumber: finalPatch.roundNumber,
        rematchCount: finalPatch.rematchCount,
        quizTitle: room.quizTitle || 'Live Quiz'
    }, { targetId: roomCode, targetUid: user.uid }).catch(() => {});

    return {
        roomId: room.roomId || roomCode,
        roomCode,
        roundNumber: finalPatch.roundNumber,
        rematchCount: finalPatch.rematchCount,
        settings: normalizedOptions,
        status: 'lobby'
    };
}

const sessionLiveHistoryCache = {};

function loadLocalLiveHistoryRecords(storageKey) {
    if (!storageKey) return [];
    const list = sessionLiveHistoryCache[storageKey];
    return Array.isArray(list) ? list : [];
}

function saveLocalLiveHistoryRecord(storageKey, record) {
    if (!storageKey || !record || !record.sessionId) return;
    const existing = loadLocalLiveHistoryRecords(storageKey);
    const filtered = existing.filter((item) => item && item.sessionId !== record.sessionId);
    sessionLiveHistoryCache[storageKey] = [record, ...filtered].slice(0, 60);
    try {
        localStorage.removeItem(storageKey);
    } catch {}
    const currentUid = ensureLivePaginationAccountScope();
    if (storageKey === constants.LIVE_HOSTED_HISTORY_KEY && state.liveHosted?.loadedMode !== 'none') {
        state.liveHosted.items = mergeLiveHistoryLists(state.liveHosted.items, [record])
            .filter((r) => !isLiveRecordPendingDelete('hosted', r));
        state.liveHosted.uid = currentUid;
        syncLegacyLiveListMirror('hosted');
    } else if (storageKey === constants.LIVE_JOINED_HISTORY_KEY && state.liveTaken?.loadedMode !== 'none') {
        if (record.didParticipate !== false && (!currentUid || !record.participantUid || record.participantUid === currentUid)) {
            state.liveTaken.items = mergeLiveHistoryLists(state.liveTaken.items, [record])
                .filter((r) => !isLiveRecordPendingDelete('joined', r));
            state.liveTaken.uid = currentUid;
            syncLegacyLiveListMirror('taken');
        }
    }
}

function getLiveRecordDedupKey(rec) {
    if (!rec || typeof rec !== 'object') return '';
    if (rec.id) return String(rec.id);
    if (rec.sessionId) return String(rec.sessionId);
    return buildLiveTakeSessionId(rec.roomCode, rec.createdAt, rec.rematchCount);
}

function mergeLiveHistoryLists(localList = [], cloudList = []) {
    const map = new Map();
    [...(Array.isArray(cloudList) ? cloudList : []), ...(Array.isArray(localList) ? localList : [])].forEach((rec) => {
        if (!rec || typeof rec !== 'object') return;
        const id = getLiveRecordDedupKey(rec);
        const sid = String(rec.sessionId || rec.id || id);
        const prev = map.get(id) || (sid !== id ? map.get(sid) : null);
        if (!prev || (Number(rec.endedAt) || 0) >= (Number(prev.endedAt) || 0)) {
            const merged = prev
                ? {
                    ...prev,
                    ...rec,
                    sessionId: sid,
                    topLeaderboard: normalizeRtdbArray(rec.topLeaderboard).length > 0
                        ? normalizeRtdbArray(rec.topLeaderboard)
                        : normalizeRtdbArray(prev.topLeaderboard),
                    questionBreakdown: normalizeRtdbArray(rec.questionBreakdown).length > 0
                        ? normalizeRtdbArray(rec.questionBreakdown)
                        : normalizeRtdbArray(prev.questionBreakdown)
                }
                : { ...rec, sessionId: sid };
            map.set(id, merged);
        }
    });
    return Array.from(map.values()).sort((a, b) => (Number(b.endedAt) || 0) - (Number(a.endedAt) || 0));
}

function formatLiveSessionDate(ts) {
    const n = Number(ts);
    if (!n) return 'Recently';
    try {
        return new Date(n).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    } catch {
        return 'Recently';
    }
}

const PICKER_SAVED_PAGE_SIZE = 20;
const PICKER_ACTIVE_REUSABLE_PAGE_SIZE = 10;
let pickerSavedVisibleCount = PICKER_SAVED_PAGE_SIZE;
let pickerSavedLoadingMore = false;
let pickerActiveReusableCursor = null;
let pickerActiveReusableHasMore = false;
let pickerActiveLoadedOnce = false;
let pickerActiveLoadingMore = false;

function isPickerQuizHostable(q) {
    if (!q || typeof q !== 'object') return false;
    if (Array.isArray(q.questions) && q.questions.length > 0) return true;
    return Boolean((q.archivedToR2 || q.r2Key) && Number(q.questionCount) > 0);
}

function renderHostPickerQuizList(filterText = '') {
    const listEl = document.getElementById('live-picker-quiz-list');
    if (!listEl) return;
    const term = String(filterText || '').trim().toLowerCase();
    const entries = Object.entries(state.quizHistory || {})
        .filter(([, q]) => isPickerQuizHostable(q))
        .filter(([, q]) => !term || String(q.fileName || '').toLowerCase().includes(term))
        .sort((a, b) => (Number(b[1].timestamp) || 0) - (Number(a[1].timestamp) || 0));

    const hasMoreCloud = Boolean(state.cloudHistoryPaging?.hasMore && isAppOnline());

    if (entries.length === 0) {
        if (!term) {
            saveLiveSkeletonHintCount(LIVE_SKELETON_HINTS.picker, 0, { max: 10 });
        }
        listEl.innerHTML = `
            <div class="bg-gray-900/50 border border-gray-700/60 rounded-xl p-4 text-center space-y-2.5">
                <p class="text-xs text-gray-400">${term ? 'No loaded quizzes match your search.' : 'No saved quizzes yet. Create or upload a quiz to host a live session.'}</p>
                ${term && hasMoreCloud ? `<button type="button" id="live-picker-load-more-saved-btn" class="px-3.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.1] border border-white/[0.1] text-xs font-medium text-gray-200 transition-colors cursor-pointer">Load more saved quizzes from cloud</button>` : ''}
                ${!term ? `<button type="button" id="live-picker-empty-create-btn" class="px-3.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white transition-colors cursor-pointer">Create / Upload New Quiz</button>` : ''}
            </div>
        `;
        listEl.querySelector('#live-picker-empty-create-btn')?.addEventListener('click', () => {
            document.getElementById('live-picker-tab-create')?.click();
        });
        return;
    }

    if (!term) {
        saveLiveSkeletonHintCount(LIVE_SKELETON_HINTS.picker, Math.min(10, entries.length), { max: 10 });
    }
    const visibleEntries = term ? entries : entries.slice(0, pickerSavedVisibleCount);
    const hasMoreLocal = !term && entries.length > visibleEntries.length;
    const showLoadMore = hasMoreLocal || hasMoreCloud;

    const cardsHtml = visibleEntries.map(([key, q]) => {
        const qCount = Array.isArray(q.questions) && q.questions.length > 0
            ? q.questions.length
            : (Number(q.questionCount) || 0);
        return `
            <button type="button" class="live-picker-quiz-item w-full text-left bg-white/[0.02] hover:bg-white/[0.06] border border-white/[0.08] hover:border-white/[0.18] rounded-xl p-3.5 flex items-center justify-between gap-3 transition-colors cursor-pointer" data-quiz-key="${escapeHtml(key)}">
                <div class="min-w-0">
                    <p class="text-sm font-medium text-white truncate">${escapeHtml(q.fileName || 'Untitled Quiz')}</p>
                    <p class="text-xs text-gray-400 mt-0.5 tabular-nums">${qCount} questions • ${formatLiveSessionDate(q.timestamp)}</p>
                </div>
                <span class="px-3 py-1.5 rounded-lg bg-white/[0.05] text-gray-200 border border-white/[0.1] text-xs font-medium shrink-0">Select</span>
            </button>
        `;
    }).join('');

    const footerHtml = showLoadMore ? `
        <div class="pt-1 flex justify-center">
            <button type="button" id="live-picker-load-more-saved-btn" class="w-full px-3.5 py-2 rounded-xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.09] text-xs font-medium text-gray-200 transition-colors cursor-pointer disabled:opacity-60" ${pickerSavedLoadingMore ? 'disabled' : ''}>
                ${pickerSavedLoadingMore ? 'Loading more quizzes…' : 'Load more saved quizzes'}
            </button>
        </div>
    ` : '';

    listEl.innerHTML = cardsHtml + footerHtml;
}

async function loadMorePickerSavedQuizzes() {
    if (pickerSavedLoadingMore) return;
    const searchInput = document.getElementById('live-picker-search-input');
    const term = String(searchInput?.value || '').trim();
    const localCount = Object.values(state.quizHistory || {}).filter((q) => isPickerQuizHostable(q)).length;
    const targetCount = pickerSavedVisibleCount + PICKER_SAVED_PAGE_SIZE;

    pickerSavedLoadingMore = true;
    renderHostPickerQuizList(term);
    try {
        if ((localCount < targetCount || term) && state.cloudHistoryPaging?.hasMore && isAppOnline()) {
            await loadMoreCloudQuizHistory(PICKER_SAVED_PAGE_SIZE).catch(() => ({ hasMore: false }));
        }
        pickerSavedVisibleCount = targetCount;
    } finally {
        pickerSavedLoadingMore = false;
        renderHostPickerQuizList(searchInput?.value || '');
    }
}

function formatLiveRoomStatusBadge(room) {
    const status = String(room?.status || '').trim().toLowerCase();
    if (status === 'lobby' || status === 'waiting') {
        return { label: 'Waiting', cls: 'bg-emerald-500/20 text-emerald-200 border-emerald-500/40' };
    }
    if (status === 'completed' || status === 'round_completed' || status === 'reveal' || status === 'leaderboard') {
        return { label: 'Round Completed — Active', cls: 'bg-amber-500/20 text-amber-200 border-amber-500/40' };
    }
    if (status === 'question' || status === 'active' || status === 'in_progress') {
        return { label: 'In Progress', cls: 'bg-blue-500/20 text-blue-200 border-blue-500/40' };
    }
    return { label: 'Active', cls: 'bg-emerald-500/20 text-emerald-200 border-emerald-500/40' };
}

function formatLiveRelativeActivity(ts) {
    const n = Number(ts) || 0;
    if (!n) return 'Active recently';
    const diffMs = Math.max(0, Date.now() - n);
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return 'Just now';
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 7) return `${diffDay}d ago`;
    return formatLiveSessionDate(n);
}

function setPickerActiveTab(tab = 'saved') {
    const savedTab = document.getElementById('live-picker-tab-saved');
    const activeTab = document.getElementById('live-picker-tab-active');
    const createTab = document.getElementById('live-picker-tab-create');
    const savedPanel = document.getElementById('live-picker-panel-saved');
    const activePanel = document.getElementById('live-picker-panel-active');
    const createPanel = document.getElementById('live-picker-panel-create');

    const normalized = tab === 'active' || tab === 'create' ? tab : 'saved';
    const activeCls = 'px-3 py-2 text-xs font-bold rounded-t-lg border-b-2 border-blue-400 text-blue-200 bg-blue-500/10 cursor-pointer shrink-0';
    const idleCls = 'px-3 py-2 text-xs font-bold rounded-t-lg border-b-2 border-transparent text-gray-400 hover:text-gray-200 cursor-pointer shrink-0';

    savedPanel?.classList.toggle('hidden', normalized !== 'saved');
    activePanel?.classList.toggle('hidden', normalized !== 'active');
    createPanel?.classList.toggle('hidden', normalized !== 'create');

    if (savedTab) {
        savedTab.className = normalized === 'saved' ? activeCls : idleCls;
        savedTab.setAttribute('aria-selected', String(normalized === 'saved'));
    }
    if (activeTab) {
        activeTab.className = `${normalized === 'active' ? activeCls : idleCls} inline-flex items-center gap-1.5`;
        activeTab.setAttribute('aria-selected', String(normalized === 'active'));
    }
    if (createTab) {
        createTab.className = normalized === 'create' ? activeCls : idleCls;
        createTab.setAttribute('aria-selected', String(normalized === 'create'));
    }

    const tabByKey = { saved: savedTab, active: activeTab, create: createTab };
    const panelByKey = { saved: savedPanel, active: activePanel, create: createPanel };
    const activeEl = tabByKey[normalized];
    if (activeEl?.parentElement) {
        activeEl.parentElement.dataset.slidingTabs = 'true';
        syncSlidingTabIndicator(activeEl.parentElement, activeEl, { mode: 'underline' });
    }
    if (lastPickerTab && lastPickerTab !== normalized) {
        const dir = PICKER_TAB_ORDER.indexOf(normalized) >= PICKER_TAB_ORDER.indexOf(lastPickerTab) ? 'forward' : 'backward';
        triggerDirectionalSlide(panelByKey[normalized], dir);
    }
    lastPickerTab = normalized;
}

function updatePickerActiveCountBadge(count = 0) {
    const badgeEl = document.getElementById('live-picker-active-count');
    if (!badgeEl) return;
    const safeCount = Math.max(0, Number(count) || 0);
    badgeEl.textContent = String(safeCount);
    badgeEl.classList.toggle('hidden', safeCount <= 0);
}

function renderPickerActiveRoomsList(rooms = [], { loading = false } = {}) {
    const listEl = document.getElementById('live-picker-active-list');
    if (!listEl) return;
    if (loading) {
        listEl.innerHTML = `<div class="bg-white/[0.02] border border-white/[0.08] rounded-xl p-4 text-center text-xs text-gray-400">Checking your active and reusable rooms...</div>`;
        return;
    }
    if (!Array.isArray(rooms) || rooms.length === 0) {
        listEl.innerHTML = `<div class="bg-white/[0.02] border border-white/[0.08] rounded-xl p-5 text-center space-y-1.5">
            <p class="text-sm font-medium text-gray-200">No active or reusable rooms right now</p>
            <p class="text-xs text-gray-400">Switch to My Saved Quizzes or Create / Upload New to start a live session.</p>
        </div>`;
        return;
    }

    const cardsHtml = rooms.map((room) => {
        const isPrevious = room?._reuseKind === 'previous';
        const badge = isPrevious
            ? { label: 'Reusable Code', cls: 'bg-white/[0.05] text-gray-300 border-white/[0.1]' }
            : formatLiveRoomStatusBadge(room);
        const safeCode = escapeHtml(room.roomCode || '');
        const safeTitle = escapeHtml(room.quizTitle || 'Untitled Quiz');
        const playerCount = Math.max(0, Number(room.playerCount) || 0);
        const lastActive = escapeHtml(formatLiveRelativeActivity(room.lastActivityAt));
        return `
            <div class="bg-white/[0.02] border border-white/[0.08] rounded-xl p-3.5 space-y-3">
                <div class="flex items-start justify-between gap-2.5">
                    <div class="min-w-0 flex-1">
                        <p class="text-sm font-medium text-white truncate">${safeTitle}</p>
                        <div class="flex flex-wrap items-center gap-1.5 mt-1.5">
                            <span class="px-2 py-0.5 rounded-md bg-white/[0.06] border border-white/[0.1] font-mono text-xs font-medium tabular-nums text-white">${safeCode}</span>
                            <span class="px-2 py-0.5 rounded-md border text-[11px] font-medium ${badge.cls}">${escapeHtml(badge.label)}</span>
                            <span class="text-xs text-gray-400 tabular-nums">${playerCount} player${playerCount === 1 ? '' : 's'} • ${lastActive}</span>
                        </div>
                    </div>
                </div>
                ${isPrevious ? `
                    <button type="button" class="live-picker-reuse-room-btn w-full px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium transition-colors cursor-pointer" data-room-code="${safeCode}">Host Again with Code ${safeCode}</button>
                ` : `
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <button type="button" class="live-picker-reuse-room-btn w-full px-3 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium transition-colors cursor-pointer" data-room-code="${safeCode}">Reuse &amp; Edit Settings</button>
                        <button type="button" class="live-picker-resume-room-btn w-full px-3 py-2 rounded-lg bg-white/[0.04] hover:bg-white/[0.09] border border-white/[0.1] text-gray-200 text-xs font-medium transition-colors cursor-pointer" data-room-code="${safeCode}">Resume Lobby</button>
                    </div>
                `}
            </div>
        `;
    }).join('');

    const loadMoreActiveHtml = pickerActiveReusableHasMore ? `
        <div class="pt-1 flex justify-center">
            <button type="button" id="live-picker-load-more-active-btn" class="w-full px-3.5 py-2 rounded-xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.09] text-xs font-medium text-gray-200 transition-colors cursor-pointer disabled:opacity-60" ${pickerActiveLoadingMore ? 'disabled' : ''}>
                ${pickerActiveLoadingMore ? 'Loading more reusable codes…' : 'Load more reusable room codes'}
            </button>
        </div>
    ` : '';

    listEl.innerHTML = cardsHtml + loadMoreActiveHtml;
}

async function loadAndRenderPickerActiveRooms({ showLoading = false, appendMore = false } = {}) {
    if (appendMore && (pickerActiveLoadingMore || !pickerActiveReusableHasMore)) {
        return lastPickerActiveRooms;
    }
    if (showLoading && !appendMore) renderPickerActiveRoomsList([], { loading: true });
    if (appendMore) {
        pickerActiveLoadingMore = true;
        renderPickerActiveRoomsList(lastPickerActiveRooms);
    }

    try {
        const identity = await withTimeout(
            resolveSignedInLiveIdentity(),
            4500,
            'firebase',
            { reportFailure: false }
        ).catch(() => ({ uid: state.currentUser?.uid || activeUid || null }));
        const hostUid = identity?.uid || state.currentUser?.uid || activeUid || null;
        if (!hostUid) {
            lastPickerActiveRooms = [];
            pickerActiveReusableCursor = null;
            pickerActiveReusableHasMore = false;
            updatePickerActiveCountBadge(0);
            renderPickerActiveRoomsList([]);
            return [];
        }

        let baseRooms = appendMore ? [...lastPickerActiveRooms] : [];
        if (!appendMore) {
            pickerActiveReusableCursor = null;
            pickerActiveReusableHasMore = false;
            const activeRooms = (await getReusableHostedRooms({ hostUid }))
                .map((r) => ({ ...r, _reuseKind: 'active' }));
            baseRooms = activeRooms;
        }

        const existingCodes = new Set(baseRooms.map((r) => String(r.roomCode || '').trim().toUpperCase()));

        // Paginate reusable previous room codes 10 at a time instead of scanning 200 liveReports
        const pageRes = await withTimeout(
            firebaseAdapter.fetchLiveHostedPage({
                uid: hostUid,
                limitCount: PICKER_ACTIVE_REUSABLE_PAGE_SIZE,
                cursor: appendMore ? pickerActiveReusableCursor : null,
                hydrateR2: false
            }),
            4500,
            'firebase',
            { reportFailure: false }
        ).catch(() => ({ items: [], nextCursor: null, hasMore: false }));

        pickerActiveReusableCursor = pageRes?.nextCursor || null;
        pickerActiveReusableHasMore = Boolean(pageRes?.hasMore);

        const pageItems = Array.isArray(pageRes?.items) ? pageRes.items : [];
        const extraReusable = [];
        for (const raw of pageItems) {
            if (!raw || typeof raw !== 'object') continue;
            const code = String(raw.roomCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
            if (!/^[A-Z0-9]{4,10}$/.test(code) || existingCodes.has(code)) continue;
            const recKey = String(raw.sourceQuizKey || raw.quizId || '').trim();
            if (!recKey) continue;
            existingCodes.add(code);
            extraReusable.push({
                roomCode: code,
                quizTitle: String(raw.quizTitle || 'Live Quiz'),
                sourceQuizKey: recKey,
                quizId: recKey,
                playerCount: Number(raw.playerCount) || normalizeRtdbArray(raw.topLeaderboard).length || 0,
                lastActivityAt: Number(raw.endedAt) || Number(raw.createdAt) || 0,
                _reuseKind: 'previous'
            });
        }

        const combined = [...baseRooms, ...extraReusable];
        pickerActiveLoadedOnce = true;
        lastPickerActiveRooms = combined;
        updatePickerActiveCountBadge(combined.length);
        renderPickerActiveRoomsList(combined);
        return combined;
    } catch {
        if (!appendMore) {
            lastPickerActiveRooms = [];
            pickerActiveReusableCursor = null;
            pickerActiveReusableHasMore = false;
            updatePickerActiveCountBadge(0);
            renderPickerActiveRoomsList([]);
        }
        return lastPickerActiveRooms;
    } finally {
        if (appendMore) {
            pickerActiveLoadingMore = false;
            renderPickerActiveRoomsList(lastPickerActiveRooms);
        }
    }
}

export async function openReuseRoomSetupModal(room, { quizKey = null, originView = null, originScrollY = null, fromOptionsMenu = false } = {}) {
    if (!room || !room.roomCode) return false;
    if (!isAppOnline()) {
        await customAlert('Live Quiz requires an active internet connection. Please reconnect and try again.', 'No Internet Connection', 'OK');
        return false;
    }
    const identity = await resolveSignedInLiveIdentity();
    const ownerUid = identity.uid || state.currentUser?.uid || activeUid || null;
    if (!isLiveRoomReusable(room, ownerUid)) {
        await customAlert(`Room ${escapeHtml(String(room.roomCode || ''))} is closed, archived, or expired and cannot be reused.`, 'Room Unavailable', 'OK');
        return false;
    }

    const resolvedQuizKey = quizKey || room.sourceQuizKey || room.quizId || lastHostedQuizKey || null;
    const resolvedOriginView = originView || getActiveViewId();
    const resolvedScrollY = typeof originScrollY === 'number' && Number.isFinite(originScrollY)
        ? originScrollY
        : (window.scrollY || document.documentElement.scrollTop || 0);
    state.preModalScrollY = resolvedScrollY;
    if (resolvedOriginView !== 'live' && resolvedOriginView !== 'live-taken' && resolvedOriginView !== 'live-hosted') {
        state.liveOriginView = resolvedOriginView;
        state.liveOriginScrollY = resolvedScrollY;
    }

    hostSetupModalMode = 'reuse';
    pendingReuseRoomCode = String(room.roomCode).trim().toUpperCase();
    pendingReuseQuizKey = resolvedQuizKey;
    pendingHostQuizKey = resolvedQuizKey;
    hostSetupReturnOptionsKey = null;

    const modal = document.getElementById('live-host-setup-modal');
    const backBtn = document.getElementById('live-host-setup-back-btn');
    if (backBtn) backBtn.classList.add('hidden');
    const reuseBadgeEl = document.getElementById('live-host-setup-reuse-badge');
    const reuseCodeEl = document.getElementById('live-host-setup-reuse-code');
    if (reuseCodeEl) reuseCodeEl.textContent = pendingReuseRoomCode;
    if (reuseBadgeEl) reuseBadgeEl.classList.remove('hidden');

    const modalTitleEl = document.getElementById('live-host-setup-title');
    const modalSubmitEl = document.getElementById('live-host-setup-submit-btn');
    const titleEl = document.getElementById('live-host-setup-quiz-title');
    if (modalTitleEl) modalTitleEl.textContent = 'Host Again — Reuse Room';
    if (modalSubmitEl) modalSubmitEl.textContent = 'Save Settings & Host Again';
    if (titleEl) {
        const totalQ = Number(room.totalQuestions) || (Array.isArray(room.questionsPublic) ? room.questionsPublic.length : 0);
        const quizTitle = room.quizTitle || (resolvedQuizKey ? state.quizHistory?.[resolvedQuizKey]?.fileName : '') || 'Live Quiz';
        titleEl.textContent = totalQ > 0 ? `${quizTitle} (${totalQ} questions)` : quizTitle;
    }

    applyRoomSettingsToSetupModal(room);
    if (modal) {
        const shouldReplace = fromOptionsMenu
            || ALL_LIVE_MODAL_HASH_LIST.includes(window.location.hash)
            || window.location.hash === '#history-actions';
        openLiveModalWithSubState(modal, LIVE_MODAL_HASHES.setup, { replace: shouldReplace && window.location.hash !== LIVE_MODAL_HASHES.setup });
    }
    return true;
}

function openReuseChoiceModal(quizKey, rooms = [], context = {}) {
    const modal = document.getElementById('live-reuse-choice-modal');
    const titleEl = document.getElementById('live-reuse-choice-quiz-title');
    const modalHeadingEl = document.getElementById('live-reuse-choice-title');
    const modalSubtitleEl = document.getElementById('live-reuse-choice-subtitle');
    const modalDescEl = document.getElementById('live-reuse-choice-desc');
    const listEl = document.getElementById('live-reuse-choice-list');
    if (!modal || !listEl) return false;

    const quiz = quizKey ? (state.quizHistory?.[quizKey] || null) : null;
    if (titleEl) {
        titleEl.textContent = quiz?.fileName || rooms[0]?.quizTitle || 'Selected Quiz';
    }

    const hasActive = rooms.some((r) => r?._reuseKind !== 'previous');
    const hasPrevious = rooms.some((r) => r?._reuseKind === 'previous');
    if (modalHeadingEl) {
        modalHeadingEl.textContent = hasActive && !hasPrevious ? 'Active Room Found' : 'Reuse Room Code or Create New';
    }
    if (modalSubtitleEl) {
        modalSubtitleEl.textContent = hasActive && !hasPrevious
            ? 'Reuse an active room or create a new one'
            : 'Keep your previous room code or generate a new one';
    }
    if (modalDescEl) {
        modalDescEl.textContent = hasActive && !hasPrevious
            ? 'Select an active room below to edit settings and reuse its exact room code, or create a brand-new room.'
            : 'Choose a previous room code below to host with the same code, or create a brand-new room.';
    }

    pendingReuseChoiceContext = {
        quizKey,
        rooms: Array.isArray(rooms) ? rooms : [],
        originView: context.originView || null,
        originScrollY: context.originScrollY ?? null,
        fromOptionsMenu: Boolean(context.fromOptionsMenu)
    };

    listEl.innerHTML = rooms.map((room) => {
        const isPrev = room?._reuseKind === 'previous';
        const badge = isPrev
            ? { label: 'Previous Room', cls: 'bg-white/[0.05] text-gray-300 border-white/[0.1]' }
            : formatLiveRoomStatusBadge(room);
        const safeCode = escapeHtml(room.roomCode || '');
        const safeTitle = escapeHtml(room.quizTitle || quiz?.fileName || 'Live Quiz');
        const playerCount = Math.max(0, Number(room.playerCount) || 0);
        const lastActive = escapeHtml(formatLiveRelativeActivity(room.lastActivityAt));
        const actionLabel = isPrev ? 'Use Code' : 'Reuse';
        return `
            <button type="button" class="live-reuse-choice-item w-full text-left bg-white/[0.02] hover:bg-white/[0.06] border border-white/[0.08] hover:border-white/[0.18] rounded-xl p-3.5 transition-colors cursor-pointer flex items-center justify-between gap-3" data-room-code="${safeCode}">
                <div class="min-w-0 flex-1 space-y-1">
                    <div class="flex flex-wrap items-center gap-2">
                        <span class="px-2 py-0.5 rounded-md bg-white/[0.06] border border-white/[0.1] font-mono text-xs font-medium tabular-nums text-white">${safeCode}</span>
                        <span class="px-2 py-0.5 rounded-md border text-[11px] font-medium ${badge.cls}">${escapeHtml(badge.label)}</span>
                    </div>
                    <p class="text-xs text-gray-400 truncate">${safeTitle} • ${playerCount} player${playerCount === 1 ? '' : 's'} • ${lastActive}</p>
                </div>
                <span class="px-3 py-1.5 rounded-lg bg-white/[0.05] text-gray-100 border border-white/[0.12] text-xs font-medium shrink-0">${actionLabel}</span>
            </button>
        `;
    }).join('');

    const transitioningFromModal = (
        ALL_LIVE_MODAL_HASH_LIST.includes(window.location.hash) ||
        window.location.hash === '#history-actions'
    );
    openLiveModalWithSubState(modal, LIVE_MODAL_HASHES.reuseChoice, { replace: transitioningFromModal && window.location.hash !== LIVE_MODAL_HASHES.reuseChoice });
    return true;
}

export async function startHostFlowForQuiz(quizKey, { originView = null, originScrollY = null, fromOptionsMenu = false, skipReuseCheck = false, previousRooms = [] } = {}) {
    if (!isAppOnline()) {
        await customAlert('Live Quiz requires an active internet connection. Please reconnect and try again.', 'No Internet Connection', 'OK');
        return;
    }
    const gate = checkFeatureAccess('live_multiplayer_host');
    if (!gate.allowed) {
        await handleGateFailure(gate, () => startHostFlowForQuiz(quizKey, { originView, originScrollY, fromOptionsMenu, skipReuseCheck, previousRooms }));
        return;
    }
    if (hostFlowInFlight) return;
    hostFlowInFlight = true;

    const needsQuizFetch = Boolean(quizKey && !state.quizHistory?.[quizKey] && getActiveAuthProvider() === 'firebase' && state.currentUser?.uid);
    showLoadingOverlay(
        needsQuizFetch ? 'Loading Quiz...' : 'Preparing Live Quiz...',
        needsQuizFetch ? 'Fetching quiz and checking available rooms...' : 'Checking active and reusable rooms...'
    );

    try {
        if (needsQuizFetch) {
            try {
                const loaded = await withTimeout(
                    firebaseAdapter.loadQuizzesByKeys(state.currentUser.uid, [quizKey]),
                    6000,
                    'firebase',
                    { reportFailure: false }
                );
                const fetchedQuiz = loaded?.items?.[quizKey] || Object.values(loaded?.items || {})[0] || null;
                if (fetchedQuiz) {
                    state.quizHistory = state.quizHistory || {};
                    state.quizHistory[quizKey] = fetchedQuiz;
                }
            } catch {}
        }

        let quiz = quizKey ? (state.quizHistory?.[quizKey] || null) : null;
        // Hydrate >30-day R2-archived solo quiz on demand before hosting
        if (quiz && (!Array.isArray(quiz.questions) || quiz.questions.length === 0) && (quiz.archivedToR2 || quiz.r2Key)) {
            try {
                const fullArchivedQuiz = await withTimeout(
                    firebaseAdapter.hydrateArchivedSoloQuiz(quizKey),
                    6000,
                    'r2',
                    { reportFailure: false }
                ).catch(() => null);
                if (fullArchivedQuiz && Array.isArray(fullArchivedQuiz.questions) && fullArchivedQuiz.questions.length > 0) {
                    quiz = { ...quiz, ...fullArchivedQuiz };
                    state.quizHistory[quizKey] = quiz;
                }
            } catch {}
        }
        if (!quiz || !Array.isArray(quiz.questions) || quiz.questions.length === 0) {
            await openHostLiveSetup(quizKey, { originView, originScrollY, fromOptionsMenu, manageLoadingOverlay: false });
            return;
        }

        const dismissPickerIfOpen = () => {
            const pickerModal = document.getElementById('live-host-picker-modal');
            if (pickerModal && !pickerModal.classList.contains('hidden')) {
                closeLiveModalWithSubState(pickerModal, LIVE_MODAL_HASHES.picker, { skipHistoryBack: true });
            }
        };

        if (!skipReuseCheck) {
            try {
                const identity = await withTimeout(
                    resolveSignedInLiveIdentity(),
                    4500,
                    'firebase',
                    { reportFailure: false }
                ).catch(() => ({ uid: state.currentUser?.uid || activeUid || null }));
                const hostUid = identity?.uid || state.currentUser?.uid || activeUid || null;

                if (hostUid) {
                    const reusableRooms = (await getReusableHostedRooms({
                        hostUid,
                        quizId: quizKey,
                        quizTitle: quiz.fileName || quiz.title || null
                    })).map((r) => ({ ...r, _reuseKind: 'active' }));

                    const activeCodeSet = new Set(reusableRooms.map((r) => String(r.roomCode || '').trim().toUpperCase()));

                    const { activeFromCandidates, previousAvailable } = await collectReusablePreviousHostedRooms({
                        hostUid,
                        quizKey,
                        quizTitle: quiz.fileName || quiz.title || null,
                        extraPreviousRooms: previousRooms,
                        excludeCodes: activeCodeSet,
                        verifyRtdb: true
                    });

                    const combinedRooms = [...reusableRooms, ...activeFromCandidates, ...previousAvailable];
                    if (combinedRooms.length >= 1) {
                        const opened = openReuseChoiceModal(quizKey, combinedRooms, { originView, originScrollY, fromOptionsMenu });
                        if (opened) {
                            dismissPickerIfOpen();
                            return;
                        }
                    }
                }
            } catch {}
        }

        await openHostLiveSetup(quizKey, { originView, originScrollY, fromOptionsMenu, manageLoadingOverlay: false });
        dismissPickerIfOpen();
    } finally {
        hostFlowInFlight = false;
        hideLoadingOverlay();
    }
}

let pickerInitialPagePromise = null;

async function ensurePickerInitialSavedPage() {
    const localCount = Object.values(state.quizHistory || {}).filter((q) => isPickerQuizHostable(q)).length;
    if (localCount >= PICKER_SAVED_PAGE_SIZE || !state.cloudHistoryPaging?.hasMore || !isAppOnline()) {
        return false;
    }
    if (pickerInitialPagePromise) return pickerInitialPagePromise;
    pickerInitialPagePromise = (async () => {
        const prevCount = Object.keys(state.quizHistory || {}).length;
        await loadMoreCloudQuizHistory(PICKER_SAVED_PAGE_SIZE).catch(() => ({ hasMore: false }));
        return Object.keys(state.quizHistory || {}).length > prevCount;
    })().finally(() => {
        pickerInitialPagePromise = null;
    });
    return pickerInitialPagePromise;
}

export async function openHostQuizPickerModal(initialTab = 'saved') {
    if (!isAppOnline()) {
        await customAlert('Live Quiz requires an active internet connection. Please reconnect and try again.', 'No Internet Connection', 'OK');
        return;
    }
    const gate = checkFeatureAccess('live_multiplayer_host');
    if (!gate.allowed) {
        await handleGateFailure(gate, () => openHostQuizPickerModal(initialTab));
        return;
    }

    const modal = document.getElementById('live-host-picker-modal');
    const searchInput = document.getElementById('live-picker-search-input');
    const pickerSkeletonEl = document.getElementById('live-picker-quiz-skeleton');

    if (searchInput) searchInput.value = '';
    pickerSavedVisibleCount = PICKER_SAVED_PAGE_SIZE;
    pickerActiveLoadedOnce = false;
    pickerActiveReusableCursor = null;
    pickerActiveReusableHasMore = false;

    const localSavedCount = Object.values(state.quizHistory || {}).filter((q) => isPickerQuizHostable(q)).length;
    renderHostPickerQuizList('');
    setPickerActiveTab(initialTab);
    if (modal) openLiveModalWithSubState(modal, LIVE_MODAL_HASHES.picker);

    // Lazy-load Active Quizzes tab ONLY when Active tab is opened; otherwise only fetch lightweight 1-doc active room count
    if (initialTab === 'active') {
        loadAndRenderPickerActiveRooms({ showLoading: true }).catch(() => {});
    } else {
        (async () => {
            const hostUid = state.currentUser?.uid || activeUid || null;
            if (!hostUid) return;
            const liveRooms = await getReusableHostedRooms({ hostUid }).catch(() => []);
            if (liveRooms.length > 0 && !pickerActiveLoadedOnce) {
                updatePickerActiveCountBadge(liveRooms.length);
            }
        })();
    }

    // Fetch ONLY 1 page (20 quizzes) upfront instead of loading up to 400 quizzes at once
    if (localSavedCount < PICKER_SAVED_PAGE_SIZE && state.cloudHistoryPaging?.hasMore && isAppOnline()) {
        if (localSavedCount === 0 && pickerSkeletonEl) {
            const count = getLiveSkeletonHintCount(LIVE_SKELETON_HINTS.picker, { max: 10, fallback: 5 });
            populateLiveSkeleton(pickerSkeletonEl, 'picker', count);
            setRegionLoading('live-picker-saved-region', true, pickerSkeletonEl);
        } else {
            setRegionLoading('live-picker-saved-region', false, pickerSkeletonEl);
        }
        ensurePickerInitialSavedPage()
            .then((loadedAny) => {
                if (loadedAny && modal && !modal.classList.contains('hidden')) {
                    renderHostPickerQuizList(searchInput?.value || '');
                }
                setRegionLoading('live-picker-saved-region', false, pickerSkeletonEl);
            })
            .catch(() => {
                setRegionLoading('live-picker-saved-region', false, pickerSkeletonEl);
            });
    } else {
        setRegionLoading('live-picker-saved-region', false, pickerSkeletonEl);
    }
}

export function downloadLiveRecordCsv(recordOrTakes, options = null) {
    if (!recordOrTakes) return;
    const records = Array.isArray(recordOrTakes) ? recordOrTakes.filter(Boolean) : [recordOrTakes];
    if (records.length === 0) return;

    const safeTitle = String(records[0]?.quizTitle || 'live-quiz').replace(/[^a-z0-9_-]+/gi, '_').slice(0, 60) || 'live-quiz';

    // When called with rich options from the Host Export CSV modal, build clean structured sections
    const useCustomSections = Boolean(options && typeof options === 'object');
    let csv = '';
    let filename = '';

    if (!useCustomSections) {
        if (records.length === 1) {
            const record = records[0];
            csv = buildLiveResultsCsv(
                { quizTitle: record.quizTitle, totalQuestions: record.totalQuestions },
                normalizeRtdbArray(record.topLeaderboard)
            );
            filename = `${safeTitle}_${record.roomCode || 'results'}.csv`;
        } else {
            const header = ['Take', 'Room Code', 'Ended At', 'Rank', 'Nickname', 'Role', 'Score', 'Correct', 'Answered', 'Accuracy (%)', 'Best Streak', 'Status'];
            const rows = [header.map(neutralizeCsvCell).join(',')];
            records.forEach((rec, recIdx) => {
                const takeNum = rec.takeNumber || (recIdx + 1);
                const totalQ = Number(rec.totalQuestions) || normalizeRtdbArray(rec.questionBreakdown).length || 0;
                const endedStr = formatLiveSessionDate(rec.endedAt || rec.createdAt);
                const lb = normalizeRtdbArray(rec.topLeaderboard);
                lb.forEach((p, idx) => {
                    rows.push([
                        `Take #${takeNum}`,
                        rec.roomCode || 'LIVE',
                        endedStr,
                        idx + 1,
                        p.nickname,
                        p.isHost ? 'Host' : 'Player',
                        p.score,
                        p.correctCount,
                        p.answeredCount,
                        p.accuracyPct,
                        p.bestStreak,
                        p.finishedAt || p.currentStep >= totalQ ? 'Finished' : 'Active'
                    ].map(neutralizeCsvCell).join(','));
                });
            });
            csv = rows.join('\r\n');
            filename = `${safeTitle}_all_takes.csv`;
        }
    } else {
        const includeSummary = options.includeSummary !== false;
        const includeLeaderboard = options.includeLeaderboard !== false;
        const includeParticipantAnswers = Boolean(options.includeParticipantAnswers);
        const includeQuestionBreakdown = Boolean(options.includeQuestionBreakdown);
        const scopeSlug = String(options.scopeSlug || (records.length === 1 ? (records[0]?.roomCode || 'session') : `${records.length}_sessions`))
            .replace(/[^a-z0-9_-]+/gi, '_')
            .slice(0, 40);

        const sections = [];
        const addRow = (arr) => arr.map(neutralizeCsvCell).join(',');

        if (includeSummary) {
            const summaryRows = [
                addRow(['SESSION SUMMARY']),
                addRow(['Quiz Title', 'Take', 'Session ID', 'Room Code', 'Ended At', 'Participants', 'Total Questions', 'Class Accuracy (%)', 'Top Score'])
            ];
            records.forEach((rec, recIdx) => {
                const takeNum = rec.takeNumber || (recIdx + 1);
                const lb = normalizeRtdbArray(rec.topLeaderboard);
                const breakdown = normalizeRtdbArray(rec.questionBreakdown);
                const totalQ = Number(rec.totalQuestions) || breakdown.length || 0;
                const players = Number(rec.playerCount) || lb.length || 0;
                summaryRows.push(addRow([
                    rec.quizTitle || 'Live Quiz',
                    `Take #${takeNum}`,
                    rec.sessionId || rec.id || '',
                    rec.roomCode || 'LIVE',
                    formatLiveSessionDate(rec.endedAt || rec.createdAt),
                    players,
                    totalQ,
                    Number(rec.classAccuracyPct) || 0,
                    Number(rec.topScore ?? lb[0]?.score) || 0
                ]));
            });
            sections.push(summaryRows.join('\r\n'));
        }

        if (includeLeaderboard) {
            const lbRows = [
                addRow(['PARTICIPANT STANDINGS']),
                addRow(['Take', 'Room Code', 'Ended At', 'Rank', 'Nickname', 'Role', 'Score', 'Correct', 'Answered', 'Total Questions', 'Accuracy (%)', 'Best Streak', 'Status'])
            ];
            records.forEach((rec, recIdx) => {
                const takeNum = rec.takeNumber || (recIdx + 1);
                const totalQ = Number(rec.totalQuestions) || normalizeRtdbArray(rec.questionBreakdown).length || 0;
                const endedStr = formatLiveSessionDate(rec.endedAt || rec.createdAt);
                const lb = normalizeRtdbArray(rec.topLeaderboard);
                lb.forEach((p, idx) => {
                    lbRows.push(addRow([
                        `Take #${takeNum}`,
                        rec.roomCode || 'LIVE',
                        endedStr,
                        idx + 1,
                        p.nickname || 'Participant',
                        p.isHost ? 'Host' : 'Player',
                        Number(p.score) || 0,
                        Number(p.correctCount) || 0,
                        Number(p.answeredCount) || 0,
                        totalQ,
                        Number(p.accuracyPct) || 0,
                        Number(p.bestStreak) || 0,
                        (p.finishedAt || Number(p.currentStep) >= totalQ) ? 'Finished' : 'Active'
                    ]));
                });
            });
            sections.push(lbRows.join('\r\n'));
        }

        if (includeParticipantAnswers) {
            const ansRows = [
                addRow(['PER-PARTICIPANT ANSWERS']),
                addRow(['Take', 'Room Code', 'Ended At', 'Participant', 'Role', 'Question #', 'Question Prompt', 'Participant Answer', 'Official Answer', 'Result', 'Points Awarded'])
            ];
            records.forEach((rec, recIdx) => {
                const takeNum = rec.takeNumber || (recIdx + 1);
                const endedStr = formatLiveSessionDate(rec.endedAt || rec.createdAt);
                const breakdown = normalizeRtdbArray(rec.questionBreakdown);
                const lb = normalizeRtdbArray(rec.topLeaderboard);
                lb.forEach((p) => {
                    const rawAnswers = Array.isArray(p?.answers)
                        ? p.answers
                        : (p?.answers && typeof p.answers === 'object' ? Object.values(p.answers) : []);
                    const byQIdx = new Map();
                    rawAnswers.forEach((a) => {
                        const qIdx = Number(a?.questionIndex);
                        if (Number.isFinite(qIdx)) byQIdx.set(qIdx, a);
                    });

                    if (breakdown.length > 0) {
                        breakdown.forEach((qSnap, bIdx) => {
                            const qIdx = Number.isFinite(Number(qSnap?.questionIndex)) ? Number(qSnap.questionIndex) : bIdx;
                            const pAns = byQIdx.get(qIdx) || null;
                            const hasChoice = Boolean(
                                pAns &&
                                pAns.userChoice !== undefined &&
                                pAns.userChoice !== null &&
                                String(Array.isArray(pAns.userChoice) ? pAns.userChoice.join('') : pAns.userChoice).trim() !== ''
                            );
                            const choiceStr = hasChoice
                                ? (Array.isArray(pAns.userChoice) ? pAns.userChoice.join('; ') : String(pAns.userChoice))
                                : 'No answer';
                            const officialStr = Array.isArray(qSnap?.correctAnswer)
                                ? qSnap.correctAnswer.join('; ')
                                : String(qSnap?.correctAnswer ?? '');
                            const resultLabel = pAns?.isCorrect === true
                                ? 'Correct'
                                : (hasChoice ? 'Incorrect' : 'Skipped');
                            ansRows.push(addRow([
                                `Take #${takeNum}`,
                                rec.roomCode || 'LIVE',
                                endedStr,
                                p.nickname || 'Participant',
                                p.isHost ? 'Host' : 'Player',
                                `Q${bIdx + 1}`,
                                String(qSnap?.prompt || `Question ${bIdx + 1}`),
                                choiceStr,
                                officialStr,
                                resultLabel,
                                Number(pAns?.pointsAwarded) || 0
                            ]));
                        });
                    } else if (rawAnswers.length > 0) {
                        rawAnswers.forEach((pAns, aIdx) => {
                            const hasChoice = Boolean(
                                pAns &&
                                pAns.userChoice !== undefined &&
                                pAns.userChoice !== null &&
                                String(Array.isArray(pAns.userChoice) ? pAns.userChoice.join('') : pAns.userChoice).trim() !== ''
                            );
                            const choiceStr = hasChoice
                                ? (Array.isArray(pAns.userChoice) ? pAns.userChoice.join('; ') : String(pAns.userChoice))
                                : 'No answer';
                            ansRows.push(addRow([
                                `Take #${takeNum}`,
                                rec.roomCode || 'LIVE',
                                endedStr,
                                p.nickname || 'Participant',
                                p.isHost ? 'Host' : 'Player',
                                `Q${Number.isFinite(Number(pAns?.questionIndex)) ? Number(pAns.questionIndex) + 1 : aIdx + 1}`,
                                '',
                                choiceStr,
                                '',
                                pAns?.isCorrect === true ? 'Correct' : (hasChoice ? 'Incorrect' : 'Skipped'),
                                Number(pAns?.pointsAwarded) || 0
                            ]));
                        });
                    }
                });
            });
            sections.push(ansRows.join('\r\n'));
        }

        if (includeQuestionBreakdown) {
            const qRows = [
                addRow(['PER-QUESTION ACCURACY BREAKDOWN']),
                addRow(['Take', 'Room Code', 'Ended At', 'Question #', 'Question Prompt', 'Official Answer', 'Correct Responses', 'Total Responses', 'Accuracy (%)'])
            ];
            records.forEach((rec, recIdx) => {
                const takeNum = rec.takeNumber || (recIdx + 1);
                const endedStr = formatLiveSessionDate(rec.endedAt || rec.createdAt);
                const breakdown = normalizeRtdbArray(rec.questionBreakdown);
                breakdown.forEach((qSnap, idx) => {
                    const correctCnt = Number(qSnap?.correctCount) || 0;
                    const totalCnt = Number(qSnap?.totalCount) || 0;
                    const accPct = totalCnt > 0
                        ? Math.round((correctCnt / totalCnt) * 100)
                        : (Number(qSnap?.accuracyPct) || 0);
                    const officialStr = Array.isArray(qSnap?.correctAnswer)
                        ? qSnap.correctAnswer.join('; ')
                        : String(qSnap?.correctAnswer ?? '');
                    qRows.push(addRow([
                        `Take #${takeNum}`,
                        rec.roomCode || 'LIVE',
                        endedStr,
                        `Q${idx + 1}`,
                        String(qSnap?.prompt || `Question ${idx + 1}`),
                        officialStr,
                        correctCnt,
                        totalCnt,
                        accPct
                    ]));
                });
            });
            sections.push(qRows.join('\r\n'));
        }

        csv = sections.join('\r\n\r\n');
        filename = `${safeTitle}_${scopeSlug}_report.csv`;
    }

    const blob = new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('Live results exported as CSV!', 2500, 'success');
}

export function getHostedLiveStatsBundle(record) {
    if (!record || typeof record !== 'object') {
        return { seriesKey: '', takes: [], summary: {}, selectedTakeIndex: -1 };
    }
    const currentActorUid = state.currentUser?.uid || activeUid || null;
    if (!currentActorUid || !record.hostUid || String(record.hostUid) !== String(currentActorUid)) {
        return { seriesKey: '', takes: [], summary: {}, selectedTakeIndex: -1 };
    }
    const poolRecords = mergeLiveHistoryLists(hostedListState.items, cachedHubHostedRecords);
    return buildLiveSeriesStatsBundle(poolRecords, record, {
        kind: 'hosted',
        currentUid: currentActorUid
    });
}

export function getHostedLiveStatsBundleBySeriesKey(seriesKey) {
    if (!seriesKey) return null;
    const currentActorUid = state.currentUser?.uid || activeUid || null;
    if (!currentActorUid) return null;
    const pool = mergeLiveHistoryLists(hostedListState.items, cachedHubHostedRecords);
    const anchor = pool.find((r) => (
        r
        && resolveLiveSeriesKey(r) === seriesKey
        && r.hostUid
        && String(r.hostUid) === String(currentActorUid)
    )) || null;
    if (!anchor) return null;
    return getHostedLiveStatsBundle(anchor);
}

export function getJoinedLiveStatsBundle(record) {
    if (!record || typeof record !== 'object') {
        return { seriesKey: '', takes: [], summary: {}, selectedTakeIndex: -1 };
    }
    const currentActorUid = state.currentUser?.uid || activeUid || null;
    const hostPersonalTakes = [];
    const targetSeries = resolveLiveSeriesKey(record);
    mergeLiveHistoryLists(hostedListState.items, cachedHubHostedRecords).forEach((hr) => {
        if (hr?.hostPersonalStats && resolveLiveSeriesKey(hr) === targetSeries) {
            if (!currentActorUid || !hr.hostPersonalStats.participantUid || hr.hostPersonalStats.participantUid === currentActorUid) {
                hostPersonalTakes.push(hr.hostPersonalStats);
            }
        }
    });
    const poolRecords = mergeLiveHistoryLists(
        mergeLiveHistoryLists(takenListState.items, cachedHubJoinedRecords),
        hostPersonalTakes
    );
    return buildLiveSeriesStatsBundle(poolRecords, record, {
        kind: 'joined',
        currentUid: currentActorUid
    });
}

export function getJoinedLiveStatsBundleBySeriesKey(seriesKey) {
    if (!seriesKey) return null;
    const pool = mergeLiveHistoryLists(takenListState.items, cachedHubJoinedRecords);
    const anchor = pool.find((r) => resolveLiveSeriesKey(r) === seriesKey) || null;
    if (!anchor) return null;
    return getJoinedLiveStatsBundle(anchor);
}

export function buildTakenSessionCardHtml(rec, allTakenRecords = cachedHubJoinedRecords, currentUid = state.currentUser?.uid || activeUid || null) {
    const seriesKey = rec._seriesKey || resolveLiveSeriesKey(rec);
    const takeCount = Number(rec._takeCount) > 0
        ? Number(rec._takeCount)
        : (Array.isArray(allTakenRecords) && allTakenRecords.length > 1
            ? buildLiveSeriesStatsBundle(allTakenRecords, rec, { kind: 'joined', currentUid }).takes.length
            : 1);
    const displayRank = Number(rec.rank) || Number(rec._bestRank) || 0;
    const rankBadgeCls = displayRank === 1
        ? 'sem-pill-secondary'
        : 'sem-pill-neutral';
    const takePill = takeCount > 1
        ? `<span class="sem-pill-neutral text-[11px] font-semibold px-2 py-0.5 rounded">${takeCount} takes</span>`
        : '';
    const metricsText = takeCount > 1
        ? `Best: <strong class="sem-text-neutral">${Number(rec._bestScore ?? rec.score) || 0} pts</strong> • Avg Accuracy: <strong>${Number(rec._avgAccuracyPct ?? rec.accuracyPct) || 0}%</strong>`
        : `Score: <strong class="sem-text-neutral">${Number(rec.score) || 0} pts</strong> • Accuracy: <strong>${Number(rec.accuracyPct) || 0}%</strong> (${Number(rec.correctCount) || 0}/${Number(rec.answeredCount || rec.totalQuestions) || 0})`;
    return `
        <div class="quiz-marquee-card live-session-card bg-white/[0.02] border border-white/[0.08] rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3" data-series-key="${escapeHtml(seriesKey)}">
            <div class="min-w-0 flex-1 space-y-1">
                <div class="flex flex-wrap items-center gap-2">
                    <span class="sem-pill-neutral text-xs font-mono font-medium px-2 py-0.5 rounded-md">${escapeHtml(rec.roomCode || 'LIVE')}</span>
                    <span class="text-xs font-medium px-2 py-0.5 rounded-md ${rankBadgeCls}">${displayRank > 0 ? `#${displayRank} of ${rec.playerCount || displayRank}` : 'Completed'}</span>
                    ${takePill}
                    <span class="text-[11px] text-gray-400">${formatLiveSessionDate(rec.endedAt)}</span>
                </div>
                <div class="quiz-marquee-wrapper text-sm sm:text-base font-semibold text-white" title="${escapeHtml(rec.quizTitle || 'Live Quiz')}">
                    <div class="quiz-marquee-track">
                        <span class="quiz-marquee-text">${escapeHtml(rec.quizTitle || 'Live Quiz')}</span>
                    </div>
                </div>
                <div class="quiz-marquee-wrapper text-xs text-gray-400">
                    <div class="quiz-marquee-track">
                        <span class="quiz-marquee-text">${metricsText}</span>
                    </div>
                </div>
            </div>
            <div class="live-session-card-actions flex flex-wrap items-center gap-2 shrink-0">
                <button type="button" class="live-hub-my-stats-btn px-3.5 py-2 rounded-lg text-xs font-medium shrink-0 cursor-pointer inline-flex items-center justify-center" data-session-id="${escapeHtml(rec.sessionId)}" data-series-key="${escapeHtml(seriesKey)}" aria-label="My Statistics" title="My Statistics">Statistics</button>
            </div>
        </div>
    `;
}

export function createLiveTakenCardEl(rec, allTakenRecords = state.liveTaken?.items || cachedHubJoinedRecords, currentUid = state.currentUser?.uid || activeUid || null) {
    const tpl = document.createElement('template');
    tpl.innerHTML = buildTakenSessionCardHtml(rec, allTakenRecords, currentUid).trim();
    return tpl.content.firstElementChild;
}

export function canHostQuizAgain(sourceQuizKey, quizHistoryMap = state.quizHistory) {
    if (typeof sourceQuizKey !== 'string' || !sourceQuizKey.trim()) return false;
    if (state.deletedQuizKeys && state.deletedQuizKeys[sourceQuizKey]) return false;
    const isSignedIn = Boolean(state.currentUser?.uid && getActiveAuthProvider() === 'firebase');
    if (!isSignedIn) {
        return Boolean(quizHistoryMap?.[sourceQuizKey]);
    }
    return true;
}

export function buildHostedSessionCardHtml(rec, quizHistoryMap = state.quizHistory, allHostedRecords = cachedHubHostedRecords) {
    const seriesKey = rec._seriesKey || resolveLiveSeriesKey(rec);
    const canHostAgain = canHostQuizAgain(rec.sourceQuizKey, quizHistoryMap);
    const takeCount = Number(rec._takeCount) > 0
        ? Number(rec._takeCount)
        : (Array.isArray(allHostedRecords) && allHostedRecords.length > 1
            ? buildLiveSeriesStatsBundle(allHostedRecords, rec, { kind: 'hosted' }).takes.length
            : 1);
    const takePill = takeCount > 1
        ? `<span class="sem-pill-neutral text-[11px] font-semibold px-2 py-0.5 rounded">${takeCount} takes</span>`
        : '';
    const accuracyPctVal = takeCount > 1 && typeof rec._avgClassAccuracyPct === 'number'
        ? rec._avgClassAccuracyPct
        : (Number(rec.classAccuracyPct) || 0);
    const accuracyTierCls = accuracyPctVal >= 80
        ? 'sem-text-tier-high'
        : (accuracyPctVal >= 60 ? 'sem-text-tier-mid' : 'sem-text-tier-low');
    const accuracyDisplay = takeCount > 1 && typeof rec._avgClassAccuracyPct === 'number'
        ? `Avg Accuracy: <strong class="${accuracyTierCls}">${accuracyPctVal}%</strong> • ${Number(rec.totalQuestions) || 0} questions`
        : `Class Accuracy: <strong class="${accuracyTierCls}">${accuracyPctVal}%</strong> • ${Number(rec.totalQuestions) || 0} questions`;
    return `
        <div class="quiz-marquee-card live-session-card bg-white/[0.02] border border-white/[0.08] rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3" data-series-key="${escapeHtml(seriesKey)}">
            <div class="min-w-0 flex-1 space-y-1">
                <div class="flex flex-wrap items-center gap-2">
                    <span class="sem-pill-neutral text-xs font-mono font-medium px-2 py-0.5 rounded-md">${escapeHtml(rec.roomCode || 'HOST')}</span>
                    <span class="sem-pill-neutral text-xs font-medium px-2 py-0.5 rounded-md">${Number(rec.playerCount) || 0} participant${Number(rec.playerCount) === 1 ? '' : 's'}</span>
                    ${takePill}
                    <span class="text-[11px] text-gray-400">${formatLiveSessionDate(rec.endedAt)}</span>
                </div>
                <div class="quiz-marquee-wrapper text-sm sm:text-base font-semibold text-white" title="${escapeHtml(rec.quizTitle || 'Live Quiz')}">
                    <div class="quiz-marquee-track">
                        <span class="quiz-marquee-text">${escapeHtml(rec.quizTitle || 'Live Quiz')}</span>
                    </div>
                </div>
                <div class="quiz-marquee-wrapper text-xs text-gray-400">
                    <div class="quiz-marquee-track">
                        <span class="quiz-marquee-text">${accuracyDisplay}</span>
                    </div>
                </div>
            </div>
            <div class="live-session-card-actions live-hosted-card-actions flex flex-col items-stretch gap-2 w-full sm:w-auto shrink-0">
                ${canHostAgain ? `
                    <div class="live-hosted-actions-row-1 w-full">
                        <button type="button" class="live-hub-host-again-btn w-full px-3.5 py-2 rounded-lg text-xs font-medium cursor-pointer inline-flex items-center justify-center text-center" data-quiz-key="${escapeHtml(rec.sourceQuizKey)}" data-series-key="${escapeHtml(seriesKey)}" data-room-code="${escapeHtml(rec.roomCode || '')}">Host Again</button>
                    </div>
                ` : ''}
                <div class="live-hosted-actions-row-2 flex items-center gap-2 w-full">
                    <button type="button" class="live-hub-host-stats-btn flex-1 px-3.5 py-2 rounded-lg text-xs font-medium cursor-pointer inline-flex items-center justify-center text-center" data-session-id="${escapeHtml(rec.sessionId)}" data-series-key="${escapeHtml(seriesKey)}" aria-label="Host Statistics" title="Host Statistics">Statistics</button>
                    <span class="h-5 w-px bg-white/10 shrink-0" aria-hidden="true"></span>
                    <button type="button" class="live-hub-delete-hosted-btn shrink-0 px-3 py-2 rounded-lg text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer" data-session-id="${escapeHtml(rec.sessionId)}" data-series-key="${escapeHtml(seriesKey)}" title="Delete hosted live quiz report" aria-label="Delete ${escapeHtml(rec.quizTitle || 'Live Quiz')}">
                        <svg class="w-3.5 h-3.5 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <polyline points="3 6 5 6 21 6"></polyline>
                            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                        </svg>
                        <span>Delete</span>
                    </button>
                </div>
            </div>
        </div>
    `;
}

export function createLiveHostedCardEl(rec, quizHistoryMap = state.quizHistory, allHostedRecords = state.liveHosted?.items || cachedHubHostedRecords) {
    const tpl = document.createElement('template');
    tpl.innerHTML = buildHostedSessionCardHtml(rec, quizHistoryMap, allHostedRecords).trim();
    return tpl.content.firstElementChild;
}

function isLiveRecordPendingDelete(kind, rec) {
    if (!rec || !(state.pendingOptimisticDeletes instanceof Set) || state.pendingOptimisticDeletes.size === 0) {
        return false;
    }
    const prefix = kind === 'hosted' ? 'liveReport:' : 'liveJoined:';
    const sid = String(rec.sessionId || '');
    const id = String(rec.id || '');
    return Boolean(
        (sid && state.pendingOptimisticDeletes.has(`${prefix}${sid}`)) ||
        (id && state.pendingOptimisticDeletes.has(`${prefix}${id}`))
    );
}

function matchesLiveIdentifier(rec, idSet) {
    if (!rec || !(idSet instanceof Set) || idSet.size === 0) return false;
    const sid = rec.sessionId ? String(rec.sessionId) : '';
    const id = rec.id ? String(rec.id) : '';
    const encodedSid = sid ? encodeFirestoreDocId(sid) : '';
    return Boolean(
        (sid && idSet.has(sid)) ||
        (id && idSet.has(id)) ||
        (encodedSid && idSet.has(encodedSid))
    );
}

function escapeCssAttrValue(value) {
    const str = String(value ?? '');
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
        return CSS.escape(str);
    }
    return str.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function renderLiveHubActiveSection(cards = lastLiveActiveRooms, { animateFlip = false, restoredRoomCode = null } = {}) {
    const activeSectionEl = document.getElementById('live-hub-active-section');
    const activeBadgeEl = document.getElementById('live-hub-active-badge');
    const activeListEl = document.getElementById('live-hub-active-list');
    if (!activeSectionEl || !activeListEl) return;

    const flipPrev = animateFlip ? captureFlipPositions(activeListEl, '[data-active-room-code]', 'data-active-room-code') : null;
    const list = Array.isArray(cards) ? cards : [];
    if (list.length === 0) {
        activeSectionEl.classList.add('hidden');
        activeListEl.innerHTML = '';
        return;
    }

    list.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
    activeSectionEl.classList.remove('hidden');
    if (activeBadgeEl) {
        activeBadgeEl.textContent = `${list.length} running`;
    }
    activeListEl.innerHTML = list.map((item) => {
        const statusLabel = item.status === 'lobby'
            ? 'Lobby Open'
            : (item.status === 'question' || item.status === 'active' ? 'In Progress' : item.status);
        const roleBadge = item.isHost
            ? '<span class="sem-pill-primary text-xs font-bold px-2 py-0.5 rounded">Hosting</span>'
            : '<span class="sem-pill-neutral text-xs font-bold px-2 py-0.5 rounded">Joined</span>';
        const btnLabel = item.isHost ? 'Resume Hosting' : 'Rejoin Room';
        const deleteActiveBtn = item.isHost
            ? `<button type="button" class="live-hub-delete-active-room-btn px-3 py-2 rounded-xl text-xs font-bold inline-flex items-center justify-center gap-1.5 shrink-0 cursor-pointer" data-room-code="${escapeHtml(item.roomCode)}" data-quiz-title="${escapeHtml(item.quizTitle)}" title="Delete active live room" aria-label="Delete live room ${escapeHtml(item.roomCode)}">
                <svg class="w-3.5 h-3.5 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <polyline points="3 6 5 6 21 6"></polyline>
                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                </svg>
                <span>Delete Room</span>
            </button>`
            : '';
        return `
            <div class="quiz-marquee-card live-session-card sem-active-card border rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3" data-active-room-code="${escapeHtml(item.roomCode)}">
                <div class="min-w-0 flex-1 space-y-1">
                    <div class="flex flex-wrap items-center gap-2">
                        <span class="sem-pill-neutral text-xs font-mono font-bold px-2 py-0.5 rounded">${escapeHtml(item.roomCode)}</span>
                        ${roleBadge}
                        <span class="sem-pill-secondary text-xs font-medium px-2 py-0.5 rounded-md">${escapeHtml(statusLabel)}</span>
                    </div>
                    <div class="quiz-marquee-wrapper text-sm sm:text-base font-bold text-white" title="${escapeHtml(item.quizTitle)}">
                        <div class="quiz-marquee-track">
                            <span class="quiz-marquee-text">${escapeHtml(item.quizTitle)}</span>
                        </div>
                    </div>
                    <p class="text-xs text-gray-300">${item.playerCount}/${item.maxPlayers} participant${item.playerCount === 1 ? '' : 's'} connected</p>
                </div>
                <div class="live-session-card-actions flex flex-wrap items-center gap-2.5 shrink-0">
                    <button type="button" class="live-hub-resume-room-btn px-4 py-2 rounded-xl text-xs font-bold shadow-sm shrink-0 cursor-pointer inline-flex items-center justify-center" data-room-code="${escapeHtml(item.roomCode)}" data-role="${item.isHost ? 'host' : 'player'}" data-source-key="${escapeHtml(item.sourceQuizKey || '')}">${btnLabel}</button>
                    ${deleteActiveBtn ? `<span class="hidden sm:inline-block h-5 w-px bg-white/10" aria-hidden="true"></span>${deleteActiveBtn}` : ''}
                </div>
            </div>
        `;
    }).join('');
    if (flipPrev && flipPrev.size > 0) {
        playFlipAnimations(activeListEl, '[data-active-room-code]', flipPrev, 'data-active-room-code');
    }
    if (restoredRoomCode) {
        const restoredEl = activeListEl.querySelector(`[data-active-room-code="${escapeCssAttrValue(restoredRoomCode)}"]`);
        if (restoredEl) {
            animateCardEnter(restoredEl);
            pulseRestoredItem(restoredEl);
        }
    }
    initMetadataAutoScroll(activeListEl);
}

function renderLiveHubKpiCards() {
    const hostedEl = document.getElementById('live-hub-stat-hosted');
    const joinedEl = document.getElementById('live-hub-stat-joined');
    const accEl = document.getElementById('live-hub-stat-accuracy');
    const winsEl = document.getElementById('live-hub-stat-wins');
    const kpiSkeletonEl = document.getElementById('live-hub-kpi-skeleton');
    const kpiEls = [hostedEl, joinedEl, accEl, winsEl].filter(Boolean);
    if (kpiEls.length === 0) return;

    const currentUid = resolveLivePaginationUid();
    if (!currentUid) {
        kpiEls.forEach((el) => el.classList.remove('animate-pulse', 'opacity-60'));
        if (hostedEl) hostedEl.textContent = '0';
        if (joinedEl) joinedEl.textContent = '0';
        if (accEl) accEl.textContent = '—';
        if (winsEl) winsEl.textContent = '0';
        setRegionLoading('live-hub-kpi-region', false, kpiSkeletonEl);
        return;
    }

    const stats = liveQuizStatsState.uid === currentUid ? liveQuizStatsState.data : null;
    if (liveQuizStatsState.isLoading && !stats) {
        setRegionLoading('live-hub-kpi-region', true, kpiSkeletonEl);
        return;
    }

    kpiEls.forEach((el) => el.classList.remove('animate-pulse', 'opacity-60'));
    if (!stats) {
        if (hostedEl) hostedEl.textContent = '0';
        if (joinedEl) joinedEl.textContent = '0';
        if (accEl) accEl.textContent = '—';
        if (winsEl) winsEl.textContent = '0';
        setRegionLoading('live-hub-kpi-region', false, kpiSkeletonEl);
        return;
    }

    if (hostedEl) animateNumberCounter(hostedEl, stats.hostedCount);
    if (joinedEl) animateNumberCounter(joinedEl, stats.joinedCount);
    if (accEl) {
        if (stats.totalAnswered > 0) animateNumberCounter(accEl, stats.accuracy, { suffix: '%' });
        else accEl.textContent = '—';
    }
    if (winsEl) animateNumberCounter(winsEl, stats.firstPlaceWins);
    setRegionLoading('live-hub-kpi-region', false, kpiSkeletonEl);
}

async function loadLiveHubStats(uid, { forceRefresh = false } = {}) {
    const cleanUid = String(uid || '').trim() || null;
    if (!cleanUid || getActiveAuthProvider() !== 'firebase') {
        liveQuizStatsLoadSeq += 1;
        liveQuizStatsState = { uid: cleanUid, data: null, isLoading: false, loaded: false };
        renderLiveHubKpiCards();
        return null;
    }

    if (!forceRefresh && liveQuizStatsState.uid === cleanUid && liveQuizStatsState.loaded) {
        renderLiveHubKpiCards();
        return liveQuizStatsState.data;
    }

    if (!isAppOnline()) {
        renderLiveHubKpiCards();
        return liveQuizStatsState.uid === cleanUid ? liveQuizStatsState.data : null;
    }

    const seq = ++liveQuizStatsLoadSeq;
    const prevData = liveQuizStatsState.uid === cleanUid ? liveQuizStatsState.data : null;
    liveQuizStatsState = {
        uid: cleanUid,
        data: prevData,
        isLoading: true,
        loaded: false
    };
    renderLiveHubKpiCards();

    try {
        let stats = await getLiveQuizStats(cleanUid);
        if (seq !== liveQuizStatsLoadSeq) return null;
        if (stats === null && isAppOnline()) {
            stats = await backfillLiveQuizStats(cleanUid);
            if (seq !== liveQuizStatsLoadSeq) return null;
        }
        liveQuizStatsState = {
            uid: cleanUid,
            data: stats || null,
            isLoading: false,
            loaded: Boolean(stats)
        };
        renderLiveHubKpiCards();
        return stats || null;
    } catch (err) {
        if (seq !== liveQuizStatsLoadSeq) return null;
        if (isLikelyNetworkError(err)) {
            reportNetworkFailure('firebase', 'live_hub_stats_failed');
        } else {
            console.warn('[LiveHub] Stats load warning:', err);
        }
        liveQuizStatsState = {
            uid: cleanUid,
            data: prevData,
            isLoading: false,
            loaded: Boolean(prevData)
        };
        renderLiveHubKpiCards();
        return prevData;
    }
}

export function rerenderLiveViewsFromCache({ animateFlip = false, restoredSeriesKeys = null } = {}) {
    const currentUid = ensureLivePaginationAccountScope();
    const takenState = state.liveTaken || createEmptyLiveListState(currentUid);
    const hostedState = state.liveHosted || createEmptyLiveListState(currentUid);
    const joined = Array.isArray(takenState.items) && takenState.items.length > 0
        ? takenState.items
        : cachedHubJoinedRecords;
    const hosted = Array.isArray(hostedState.items) && hostedState.items.length > 0
        ? hostedState.items
        : cachedHubHostedRecords;

    const consolidatedJoined = consolidateLiveHistorySeries(joined, { kind: 'joined', currentUid });
    const consolidatedHosted = consolidateLiveHistorySeries(hosted, { kind: 'hosted', currentUid });

    // 1. Live Hub Stats, Badges & Top-3 Lists
    const joinedListEl = document.getElementById('live-hub-joined-list');
    const joinedEmptyEl = document.getElementById('live-hub-joined-empty');
    const joinedMoreWrapEl = document.getElementById('live-hub-joined-more-card-wrap');
    const showAllTakenBtn = document.getElementById('live-hub-show-all-taken-btn');
    const hostedListEl = document.getElementById('live-hub-hosted-list');
    const hostedEmptyEl = document.getElementById('live-hub-hosted-empty');
    const hostedMoreWrapEl = document.getElementById('live-hub-hosted-more-card-wrap');
    const showAllHostedBtn = document.getElementById('live-hub-show-all-hosted-btn');

    renderLiveHubKpiCards();

    const canViewAllTaken = joined.length >= LIVE_HUB_PREVIEW_LIMIT || Boolean(takenState.hasMore);
    const canViewAllHosted = hosted.length >= LIVE_HUB_PREVIEW_LIMIT || Boolean(hostedState.hasMore);
    if (showAllTakenBtn) {
        showAllTakenBtn.classList.toggle('hidden', !(consolidatedJoined.length > 0 && canViewAllTaken));
    }
    if (showAllHostedBtn) {
        showAllHostedBtn.classList.toggle('hidden', !(consolidatedHosted.length > 0 && canViewAllHosted));
    }

    if (joinedListEl && joinedEmptyEl) {
        if (consolidatedJoined.length === 0) {
            saveLiveSkeletonHintCount(LIVE_SKELETON_HINTS.hubTaken, 0, { max: LIVE_HUB_PREVIEW_LIMIT });
            joinedEmptyEl.classList.remove('hidden');
            joinedListEl.classList.add('hidden');
            joinedListEl.innerHTML = '';
            if (joinedMoreWrapEl) {
                joinedMoreWrapEl.classList.add('hidden');
                joinedMoreWrapEl.innerHTML = '';
            }
        } else {
            const previewJoined = consolidatedJoined.slice(0, LIVE_HUB_PREVIEW_LIMIT);
            saveLiveSkeletonHintCount(LIVE_SKELETON_HINTS.hubTaken, previewJoined.length, { max: LIVE_HUB_PREVIEW_LIMIT });
            joinedEmptyEl.classList.add('hidden');
            joinedListEl.classList.remove('hidden');
            joinedListEl.innerHTML = previewJoined.map((rec) => buildTakenSessionCardHtml(rec, joined, currentUid)).join('');
            initMetadataAutoScroll(joinedListEl);
            if (joinedMoreWrapEl) {
                if (canViewAllTaken) {
                    joinedMoreWrapEl.classList.remove('hidden');
                    const subtitleText = takenState.hasMore
                        ? `Browse ${consolidatedJoined.length}+ sessions &amp; personal statistics`
                        : `Browse all ${consolidatedJoined.length} session${consolidatedJoined.length === 1 ? '' : 's'} &amp; personal statistics`;
                    joinedMoreWrapEl.innerHTML = `
                        <button type="button" id="live-hub-taken-more-card-btn" class="w-full bg-white/[0.02] hover:bg-white/[0.05] border border-white/[0.08] hover:border-white/[0.16] rounded-xl px-4 py-3 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer group">
                            <div class="min-w-0">
                                <p class="text-xs sm:text-sm font-medium text-gray-200 group-hover:text-white transition-colors">View All Recently Taken Live Quizzes</p>
                                <p class="text-xs text-gray-400">${subtitleText}</p>
                            </div>
                            <span class="w-7 h-7 rounded-lg text-gray-400 group-hover:text-white flex items-center justify-center shrink-0 transition-colors">
                                <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>
                            </span>
                        </button>
                    `;
                } else {
                    joinedMoreWrapEl.classList.add('hidden');
                    joinedMoreWrapEl.innerHTML = '';
                }
            }
        }
    }

    if (hostedListEl && hostedEmptyEl) {
        const hubFlipPrev = animateFlip ? captureFlipPositions(hostedListEl, '[data-series-key]', 'data-series-key') : null;
        if (consolidatedHosted.length === 0) {
            saveLiveSkeletonHintCount(LIVE_SKELETON_HINTS.hubHosted, 0, { max: LIVE_HUB_PREVIEW_LIMIT });
            hostedEmptyEl.classList.remove('hidden');
            hostedListEl.classList.add('hidden');
            hostedListEl.innerHTML = '';
            if (hostedMoreWrapEl) {
                hostedMoreWrapEl.classList.add('hidden');
                hostedMoreWrapEl.innerHTML = '';
            }
        } else {
            const previewHosted = consolidatedHosted.slice(0, LIVE_HUB_PREVIEW_LIMIT);
            saveLiveSkeletonHintCount(LIVE_SKELETON_HINTS.hubHosted, previewHosted.length, { max: LIVE_HUB_PREVIEW_LIMIT });
            hostedEmptyEl.classList.add('hidden');
            hostedListEl.classList.remove('hidden');
            hostedListEl.innerHTML = previewHosted.map((rec) => buildHostedSessionCardHtml(rec, state.quizHistory, hosted)).join('');
            if (hubFlipPrev && hubFlipPrev.size > 0) {
                playFlipAnimations(hostedListEl, '[data-series-key]', hubFlipPrev, 'data-series-key');
            }
            if (Array.isArray(restoredSeriesKeys) && restoredSeriesKeys.length > 0 && getActiveViewId() === 'live-hub') {
                restoredSeriesKeys.forEach((sk) => {
                    const restoredEl = hostedListEl.querySelector(`[data-series-key="${escapeCssAttrValue(sk)}"]`);
                    if (restoredEl) {
                        animateCardEnter(restoredEl);
                        pulseRestoredItem(restoredEl);
                    }
                });
            }
            initMetadataAutoScroll(hostedListEl);
            if (hostedMoreWrapEl) {
                if (canViewAllHosted) {
                    hostedMoreWrapEl.classList.remove('hidden');
                    const subtitleText = hostedState.hasMore
                        ? `Browse ${consolidatedHosted.length}+ hosted quizzes &amp; host reports`
                        : `Browse all ${consolidatedHosted.length} hosted quiz${consolidatedHosted.length === 1 ? '' : 'zes'} &amp; host reports`;
                    hostedMoreWrapEl.innerHTML = `
                        <button type="button" id="live-hub-hosted-more-card-btn" class="w-full bg-white/[0.02] hover:bg-white/[0.05] border border-white/[0.08] hover:border-white/[0.16] rounded-xl px-4 py-3 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer group">
                            <div class="min-w-0">
                                <p class="text-xs sm:text-sm font-medium text-gray-200 group-hover:text-white transition-colors">View All Hosted Live Quizzes</p>
                                <p class="text-xs text-gray-400">${subtitleText}</p>
                            </div>
                            <span class="w-7 h-7 rounded-lg text-gray-400 group-hover:text-white flex items-center justify-center shrink-0 transition-colors">
                                <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>
                            </span>
                        </button>
                    `;
                } else {
                    hostedMoreWrapEl.classList.add('hidden');
                    hostedMoreWrapEl.innerHTML = '';
                }
            }
        }
    }

    // 2. Fullscreen Recently Taken View
    const takenListEl = document.getElementById('live-taken-list');
    if (takenListEl) {
        const takenEmptyEl = document.getElementById('live-taken-empty');
        const takenBadgeEl = document.getElementById('live-taken-badge');
        const fullTakenConsolidated = consolidateLiveHistorySeries(takenState.items, { kind: 'joined', currentUid });
        if (takenBadgeEl) {
            takenBadgeEl.textContent = `${fullTakenConsolidated.length}${takenState.hasMore ? '+' : ''} session${fullTakenConsolidated.length === 1 && !takenState.hasMore ? '' : 's'}`;
        }
        if (fullTakenConsolidated.length === 0) {
            if (takenEmptyEl) takenEmptyEl.classList.remove('hidden');
            takenListEl.classList.add('hidden');
            takenListEl.innerHTML = '';
        } else {
            if (takenEmptyEl) takenEmptyEl.classList.add('hidden');
            takenListEl.classList.remove('hidden');
            takenListEl.innerHTML = fullTakenConsolidated.map((rec) => buildTakenSessionCardHtml(rec, takenState.items, currentUid)).join('');
            initMetadataAutoScroll(takenListEl);
        }
        syncLiveTakenFooterUi(fullTakenConsolidated.length);
    }

    // 3. Fullscreen Hosted Live Quizzes View
    const fullHostedListEl = document.getElementById('live-hosted-list');
    if (fullHostedListEl) {
        const fullFlipPrev = animateFlip ? captureFlipPositions(fullHostedListEl, '[data-series-key]', 'data-series-key') : null;
        const fullHostedEmptyEl = document.getElementById('live-hosted-empty');
        const fullHostedBadgeEl = document.getElementById('live-hosted-badge');
        const fullHostedConsolidated = consolidateLiveHistorySeries(hostedState.items, { kind: 'hosted', currentUid });
        if (fullHostedBadgeEl) {
            fullHostedBadgeEl.textContent = `${fullHostedConsolidated.length}${hostedState.hasMore ? '+' : ''} session${fullHostedConsolidated.length === 1 && !hostedState.hasMore ? '' : 's'}`;
        }
        if (fullHostedConsolidated.length === 0) {
            if (fullHostedEmptyEl) fullHostedEmptyEl.classList.remove('hidden');
            fullHostedListEl.classList.add('hidden');
            fullHostedListEl.innerHTML = '';
        } else {
            if (fullHostedEmptyEl) fullHostedEmptyEl.classList.add('hidden');
            fullHostedListEl.classList.remove('hidden');
            fullHostedListEl.innerHTML = fullHostedConsolidated.map((rec) => buildHostedSessionCardHtml(rec, state.quizHistory, hostedState.items)).join('');
            if (fullFlipPrev && fullFlipPrev.size > 0) {
                playFlipAnimations(fullHostedListEl, '[data-series-key]', fullFlipPrev, 'data-series-key');
            }
            if (Array.isArray(restoredSeriesKeys) && restoredSeriesKeys.length > 0 && getActiveViewId() === 'live-hosted') {
                restoredSeriesKeys.forEach((sk) => {
                    const restoredEl = fullHostedListEl.querySelector(`[data-series-key="${escapeCssAttrValue(sk)}"]`);
                    if (restoredEl) {
                        animateCardEnter(restoredEl);
                        pulseRestoredItem(restoredEl);
                    }
                });
            }
            initMetadataAutoScroll(fullHostedListEl);
        }
        syncLiveHostedFooterUi(fullHostedConsolidated.length);
    }
}

export function evictLiveHistoryRecordsLocally(kind = 'hosted', identifiers = [], { animateFlip = false } = {}) {
    if (kind === 'hosted') hostedReuseQueryCache.clear();
    const idSet = new Set((Array.isArray(identifiers) ? identifiers : [identifiers]).filter(Boolean).map(String));
    if (idSet.size === 0) return [];
    const removedMap = new Map();
    const collectAndFilter = (arr) => {
        if (!Array.isArray(arr)) return [];
        const kept = [];
        for (const rec of arr) {
            if (matchesLiveIdentifier(rec, idSet)) {
                const key = String(rec.sessionId || rec.id || '');
                if (key && !removedMap.has(key)) removedMap.set(key, rec);
            } else {
                kept.push(rec);
            }
        }
        return kept;
    };

    if (kind === 'hosted') {
        cachedHubHostedRecords = collectAndFilter(cachedHubHostedRecords);
        hostedListState.items = collectAndFilter(hostedListState.items);
        if (state.liveHosted && Array.isArray(state.liveHosted.items)) {
            state.liveHosted.items = collectAndFilter(state.liveHosted.items);
        }
        if (Array.isArray(sessionLiveHistoryCache[constants.LIVE_HOSTED_HISTORY_KEY])) {
            sessionLiveHistoryCache[constants.LIVE_HOSTED_HISTORY_KEY] = collectAndFilter(sessionLiveHistoryCache[constants.LIVE_HOSTED_HISTORY_KEY]);
        }
    } else {
        cachedHubJoinedRecords = collectAndFilter(cachedHubJoinedRecords);
        takenListState.items = collectAndFilter(takenListState.items);
        if (state.liveTaken && Array.isArray(state.liveTaken.items)) {
            state.liveTaken.items = collectAndFilter(state.liveTaken.items);
        }
        if (Array.isArray(sessionLiveHistoryCache[constants.LIVE_JOINED_HISTORY_KEY])) {
            sessionLiveHistoryCache[constants.LIVE_JOINED_HISTORY_KEY] = collectAndFilter(sessionLiveHistoryCache[constants.LIVE_JOINED_HISTORY_KEY]);
        }
    }

    rerenderLiveViewsFromCache({ animateFlip });
    return Array.from(removedMap.values());
}

export function restoreLiveHistoryRecordsLocally(kind = 'hosted', records = [], { animateFlip = false, restoredSeriesKeys = null } = {}) {
    const valid = (Array.isArray(records) ? records : []).filter((r) => r && typeof r === 'object' && !isLiveRecordPendingDelete(kind, r));
    if (valid.length === 0) return;

    if (kind === 'hosted') {
        cachedHubHostedRecords = mergeLiveHistoryLists(cachedHubHostedRecords, valid);
        hostedListState.items = mergeLiveHistoryLists(hostedListState.items, valid);
        if (state.liveHosted && Array.isArray(state.liveHosted.items)) {
            state.liveHosted.items = mergeLiveHistoryLists(state.liveHosted.items, valid);
        }
        if (Array.isArray(sessionLiveHistoryCache[constants.LIVE_HOSTED_HISTORY_KEY])) {
            sessionLiveHistoryCache[constants.LIVE_HOSTED_HISTORY_KEY] = mergeLiveHistoryLists(sessionLiveHistoryCache[constants.LIVE_HOSTED_HISTORY_KEY], valid);
        }
    } else {
        cachedHubJoinedRecords = mergeLiveHistoryLists(cachedHubJoinedRecords, valid);
        takenListState.items = mergeLiveHistoryLists(takenListState.items, valid);
        if (state.liveTaken && Array.isArray(state.liveTaken.items)) {
            state.liveTaken.items = mergeLiveHistoryLists(state.liveTaken.items, valid);
        }
        if (Array.isArray(sessionLiveHistoryCache[constants.LIVE_JOINED_HISTORY_KEY])) {
            sessionLiveHistoryCache[constants.LIVE_JOINED_HISTORY_KEY] = mergeLiveHistoryLists(sessionLiveHistoryCache[constants.LIVE_JOINED_HISTORY_KEY], valid);
        }
    }

    rerenderLiveViewsFromCache({ animateFlip, restoredSeriesKeys });
}

export function getCachedLiveRecordsForMigration() {
    const uid = ensureLivePaginationAccountScope();
    const taken = filterValidLiveRecords(
        'joined',
        mergeLiveHistoryLists(
            mergeLiveHistoryLists(state.liveTaken?.items || [], cachedHubJoinedRecords),
            loadLocalLiveHistoryRecords(constants.LIVE_JOINED_HISTORY_KEY)
        ),
        uid
    );
    const hosted = filterValidLiveRecords(
        'hosted',
        mergeLiveHistoryLists(
            mergeLiveHistoryLists(state.liveHosted?.items || [], cachedHubHostedRecords),
            loadLocalLiveHistoryRecords(constants.LIVE_HOSTED_HISTORY_KEY)
        ),
        uid
    );
    return {
        uid,
        taken,
        hosted,
        takenLoadedMode: state.liveTaken?.loadedMode || 'none',
        hostedLoadedMode: state.liveHosted?.loadedMode || 'none',
        takenHasMore: Boolean(state.liveTaken?.hasMore),
        hostedHasMore: Boolean(state.liveHosted?.hasMore)
    };
}

export async function refreshLiveStateAfterImport({ takenRecords = [], hostedRecords = [], wroteToCloud = false } = {}) {
    const currentUid = ensureLivePaginationAccountScope();
    const activeView = getActiveViewId();

    if (wroteToCloud) {
        resetLivePaginationState({ clearSessionCache: true, uid: currentUid });
        pendingLiveHubForceRefresh = true;
        if (activeView === 'live-hub') {
            await renderLiveHubView({ forceCloudRefresh: true }).catch(() => {});
        } else if (activeView === 'live-taken') {
            await renderLiveTakenView({ forceCloudRefresh: true }).catch(() => {});
        } else if (activeView === 'live-hosted') {
            await renderLiveHostedView({ forceCloudRefresh: true }).catch(() => {});
        }
        return;
    }

    const normalizedTaken = (Array.isArray(takenRecords) ? takenRecords : [])
        .filter((r) => r && typeof r === 'object')
        .map((r) => ({
            ...r,
            ...(currentUid ? { uid: currentUid, participantUid: currentUid } : {}),
            didParticipate: r.didParticipate !== false
        }));
    const normalizedHosted = (Array.isArray(hostedRecords) ? hostedRecords : [])
        .filter((r) => r && typeof r === 'object')
        .map((r) => ({
            ...r,
            ...(currentUid ? { hostUid: currentUid, uid: currentUid } : {})
        }));

    if (normalizedTaken.length > 0) {
        sessionLiveHistoryCache[constants.LIVE_JOINED_HISTORY_KEY] = mergeLiveHistoryLists(
            sessionLiveHistoryCache[constants.LIVE_JOINED_HISTORY_KEY] || [],
            normalizedTaken
        );
        restoreLiveHistoryRecordsLocally('joined', normalizedTaken);
        if (state.liveTaken && state.liveTaken.loadedMode === 'none') {
            state.liveTaken.loadedMode = 'paginated';
            state.liveTaken.hasMore = false;
        }
        syncLegacyLiveListMirror('taken');
    }

    if (normalizedHosted.length > 0) {
        sessionLiveHistoryCache[constants.LIVE_HOSTED_HISTORY_KEY] = mergeLiveHistoryLists(
            sessionLiveHistoryCache[constants.LIVE_HOSTED_HISTORY_KEY] || [],
            normalizedHosted
        );
        restoreLiveHistoryRecordsLocally('hosted', normalizedHosted);
        if (state.liveHosted && state.liveHosted.loadedMode === 'none') {
            state.liveHosted.loadedMode = 'paginated';
            state.liveHosted.hasMore = false;
        }
        syncLegacyLiveListMirror('hosted');
    }

    rerenderLiveViewsFromCache();
    if (activeView === 'live-taken') {
        await renderLiveTakenView({ forceCloudRefresh: false }).catch(() => {});
    } else if (activeView === 'live-hosted') {
        await renderLiveHostedView({ forceCloudRefresh: false }).catch(() => {});
    }
}

export async function optimisticDeleteHostedLiveReports(recordsToDelete = [], { onBeforeBackground = null, onAfterRollback = null } = {}) {
    const validRecords = (Array.isArray(recordsToDelete) ? recordsToDelete : [recordsToDelete])
        .filter((r) => r && typeof r === 'object' && (r.sessionId || r.id));
    if (validRecords.length === 0) return;

    const sessionIds = Array.from(new Set(validRecords.map((r) => String(r.sessionId || r.id))));
    const trackKeys = sessionIds.map((sid) => `liveReport:${sid}`);
    if (!(state.pendingOptimisticDeletes instanceof Set)) {
        state.pendingOptimisticDeletes = new Set();
    }
    if (trackKeys.some((tk) => state.pendingOptimisticDeletes.has(tk))) {
        return;
    }

    const title = validRecords[0]?.quizTitle || 'Hosted Live Quiz';
    const isMulti = sessionIds.length > 1;
    const confirmed = await customConfirm(
        isMulti
            ? `Delete "${escapeHtml(title)}" and all ${sessionIds.length} hosted takes? This will remove them from your hosted history, while participants' joined quiz statistics remain available to them.`
            : `Delete hosted live report for "${escapeHtml(title)}"? Your hosted report will be removed, while participants' joined quiz statistics remain available to them.`,
        isMulti ? 'Delete Hosted Live Quiz' : 'Delete Hosted Report',
        'Delete',
        'Cancel',
        true
    );
    if (!confirmed) return;

    const matchIds = new Set();
    const targetSeriesKeys = Array.from(new Set(
        validRecords
            .map((r) => r._seriesKey || resolveLiveSeriesKey(r))
            .filter(Boolean)
            .map(String)
    ));
    validRecords.forEach((r) => {
        if (r.sessionId) matchIds.add(String(r.sessionId));
        if (r.id) matchIds.add(String(r.id));
    });

    let recordsForRestore = validRecords;
    let breakdownRollback = { removedItems: [], removedBytes: 0 };

    return scheduleOptimisticDelete({
        title,
        itemLabel: isMulti ? 'Hosted Quiz' : 'Hosted Report',
        durationMs: 5000,
        trackKeys,
        restoredSelector: () => {
            const activeView = getActiveViewId();
            const listSel = activeView === 'live-hosted'
                ? '#live-hosted-list'
                : (activeView === 'live-hub' ? '#live-hub-hosted-list' : '');
            if (!listSel || targetSeriesKeys.length === 0) return '';
            return targetSeriesKeys
                .map((sk) => `${listSel} [data-series-key="${escapeCssAttrValue(sk)}"]`)
                .join(', ');
        },
        applyOptimistic: async () => {
            const activeView = getActiveViewId();
            const listSel = activeView === 'live-hosted'
                ? '#live-hosted-list'
                : (activeView === 'live-hub' ? '#live-hub-hosted-list' : null);
            if (listSel && targetSeriesKeys.length > 0) {
                const containerEl = document.querySelector(listSel);
                if (containerEl) {
                    const exitingCards = targetSeriesKeys
                        .flatMap((sk) => Array.from(containerEl.querySelectorAll(`[data-series-key="${escapeCssAttrValue(sk)}"]`)));
                    if (exitingCards.length > 0) {
                        await Promise.all(exitingCards.map((card) => animateCardExit(card)));
                    }
                }
            }

            const removedRecords = evictLiveHistoryRecordsLocally('hosted', Array.from(matchIds), {
                animateFlip: activeView === 'live-hub' || activeView === 'live-hosted'
            });
            recordsForRestore = removedRecords.length > 0 ? removedRecords : validRecords;

            try {
                const { removeStorageBreakdownItemsLocally } = await import('./storageBreakdown.js');
                const encodedIds = new Set(Array.from(matchIds).map((id) => {
                    try { return encodeURIComponent(id).replace(/\./g, '%2E'); } catch { return id; }
                }));
                breakdownRollback = removeStorageBreakdownItemsLocally((it) => {
                    if (it?.category !== 'liveReport') return false;
                    const docId = String(it.docId || '');
                    return matchIds.has(docId) || encodedIds.has(docId) || matchIds.has(String(it.id || '').replace(/^liveReports\//, ''));
                });
            } catch {}

            if (breakdownRollback.removedBytes > 0) {
                adjustOptimisticServerQuotaStorage(-breakdownRollback.removedBytes, 0);
            }

            if (typeof onBeforeBackground === 'function') {
                onBeforeBackground();
            }
        },
        commit: async () => {
            const provider = getActiveAuthProvider();
            const uid = state.currentUser?.uid || activeUid || null;
            if (provider === 'firebase' && uid) {
                if (!isAppOnline()) {
                    throw new Error('Offline — unable to delete cloud live report.');
                }
                // Ensure host's own personal joined stats (if host played) stay preserved independently
                for (const rec of recordsForRestore) {
                    if (rec?.hostPersonalStats && typeof rec.hostPersonalStats === 'object') {
                        const pSid = String(rec.hostPersonalStats.sessionId || '');
                        const alreadyInJoined = cachedHubJoinedRecords.some((jr) => String(jr?.sessionId || '') === pSid);
                        if (!alreadyInJoined) {
                            saveLocalLiveHistoryRecord(constants.LIVE_JOINED_HISTORY_KEY, rec.hostPersonalStats);
                            await firebaseAdapter.saveJoinedLiveRecord(uid, rec.hostPersonalStats).catch(() => {});
                        }
                    }
                }
                const docIds = Array.from(new Set(validRecords.map((r) => r.id).filter(Boolean).map(String)));
                await firebaseAdapter.deleteLiveReports(uid, { sessionIds, docIds });
            }
            refreshCloudStorageQuotaUI();
        },
        rollback: async () => {
            const activeView = getActiveViewId();
            restoreLiveHistoryRecordsLocally('hosted', recordsForRestore, {
                animateFlip: activeView === 'live-hub' || activeView === 'live-hosted',
                restoredSeriesKeys: targetSeriesKeys
            });

            if (breakdownRollback.removedItems.length > 0) {
                try {
                    const { restoreStorageBreakdownItemsLocally } = await import('./storageBreakdown.js');
                    restoreStorageBreakdownItemsLocally(breakdownRollback.removedItems);
                } catch {}
            }
            if (breakdownRollback.removedBytes > 0) {
                adjustOptimisticServerQuotaStorage(breakdownRollback.removedBytes, 0);
            }
            if (typeof onAfterRollback === 'function') {
                onAfterRollback();
            }
        }
    });
}

async function optimisticDeleteActiveHostedRoom(roomCode, quizTitle = 'Live Room') {
    const code = String(roomCode || '').trim().toUpperCase();
    if (!code) return;
    const trackKey = `activeRoom:${code}`;
    if (!(state.pendingOptimisticDeletes instanceof Set)) {
        state.pendingOptimisticDeletes = new Set();
    }
    if (state.pendingOptimisticDeletes.has(trackKey)) return;

    const confirmed = await customConfirm(
        `Delete active live room ${escapeHtml(code)} ("${escapeHtml(quizTitle)}")? Connected participants will be disconnected, and any recorded participant statistics will remain available to them.`,
        'Delete Active Live Room',
        'Delete Room',
        'Cancel',
        true
    );
    if (!confirmed) return;

    const trackerMap = loadActiveRoomsTrackerMap();
    const prevTrackerEntry = trackerMap[code] ? { ...trackerMap[code] } : null;
    const prevCards = [...lastLiveActiveRooms];
    const prevCard = prevCards.find((c) => c?.roomCode === code) || null;

    return scheduleOptimisticDelete({
        title: quizTitle || `Room ${code}`,
        itemLabel: 'Live Room',
        durationMs: 5000,
        trackKeys: [trackKey],
        restoredSelector: () => `#live-hub-active-list [data-active-room-code="${escapeCssAttrValue(code)}"]`,
        applyOptimistic: async () => {
            const activeListEl = document.getElementById('live-hub-active-list');
            const exitingCards = activeListEl
                ? Array.from(activeListEl.querySelectorAll(`[data-active-room-code="${escapeCssAttrValue(code)}"]`))
                : [];
            if (exitingCards.length > 0) {
                await Promise.all(exitingCards.map((card) => animateCardExit(card)));
            }
            lastLiveActiveRooms = prevCards.filter((c) => c?.roomCode !== code);
            renderLiveHubActiveSection(lastLiveActiveRooms, { animateFlip: true });
        },
        commit: async () => {
            if (!isAppOnline()) {
                throw new Error('Offline — unable to delete live room.');
            }
            await loadFirebaseConfig();
            if (!isFirebaseConfigured()) {
                throw new Error('Firebase configuration unavailable.');
            }
            const identity = await resolveSignedInLiveIdentity();
            const uid = identity.uid || state.currentUser?.uid || null;
            if (!uid) throw new Error('Sign in required to delete hosted room.');

            let deletedViaServer = false;
            if (getActiveAuthProvider() === 'firebase') {
                try {
                    const res = await firebaseAdapter.deleteActiveLiveRoom(code);
                    if (res?.ok) deletedViaServer = true;
                } catch (srvErr) {
                    if (srvErr?.status !== 503 && srvErr?.code !== 'SERVER_NOT_CONFIGURED') {
                        throw srvErr;
                    }
                }
            }

            if (!deletedViaServer) {
                const [db, { ref, remove }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
                await Promise.all([
                    remove(ref(db, `liveSessionKeys/${code}`)),
                    remove(ref(db, `liveSessions/${code}`))
                ]);
            }

            const curMap = loadActiveRoomsTrackerMap();
            if (code in curMap) {
                delete curMap[code];
                saveActiveRoomsTrackerMap(curMap);
            }
            if (getActiveAuthProvider() === 'firebase' && state.currentUser?.uid) {
                await firebaseAdapter.saveActiveLiveRooms(state.currentUser.uid, loadActiveRoomsTrackerMap()).catch(() => {});
            }
            try {
                const rawSnap = sessionStorage.getItem(ACTIVE_LIVE_SESSION_STORAGE_KEY);
                if (rawSnap) {
                    const parsed = JSON.parse(rawSnap);
                    if (String(parsed?.roomCode || '').toUpperCase() === code) {
                        sessionStorage.removeItem(ACTIVE_LIVE_SESSION_STORAGE_KEY);
                    }
                }
            } catch {}

            logAuditEvent('live_room_host_action', {
                action: 'delete_room',
                roomCode: code,
                quizTitle
            }, { targetId: code }).catch(() => {});
        },
        rollback: async () => {
            const curMap = loadActiveRoomsTrackerMap();
            if (prevTrackerEntry && !(code in curMap)) {
                curMap[code] = prevTrackerEntry;
                saveActiveRoomsTrackerMap(curMap);
            }
            if (prevCard && !lastLiveActiveRooms.some((c) => c?.roomCode === code)) {
                lastLiveActiveRooms = [prevCard, ...lastLiveActiveRooms];
            }
            renderLiveHubActiveSection(lastLiveActiveRooms, { animateFlip: true, restoredRoomCode: code });
        }
    });
}

function filterValidLiveRecords(kind, records = [], uid = null) {
    const list = Array.isArray(records) ? records : [];
    return list.filter((r) => {
        if (!r || typeof r !== 'object') return false;
        if (isLiveRecordPendingDelete(kind, r)) return false;
        if (kind === 'joined') {
            return r.didParticipate !== false && (!uid || !r.participantUid || String(r.participantUid) === String(uid));
        }
        return !uid || !r.hostUid || String(r.hostUid) === String(uid);
    });
}

function syncLiveListFooterUi(kind, shownCount = 0) {
    const isHosted = kind === 'hosted';
    const prefix = isHosted ? 'live-hosted' : 'live-taken';
    const listState = isHosted ? state.liveHosted : state.liveTaken;
    const loadMoreWrap = document.getElementById(`${prefix}-load-more-wrap`);
    const loadMoreMeta = document.getElementById(`${prefix}-load-more-meta`);
    const loadMoreBtn = document.getElementById(`${prefix}-load-more-btn`);
    const endStateEl = document.getElementById(`${prefix}-end-state`);

    const canLoadMore = shownCount > 0 && Boolean(listState?.hasMore);
    if (loadMoreWrap) {
        loadMoreWrap.classList.toggle('hidden', !canLoadMore);
    }
    if (canLoadMore && loadMoreMeta && loadMoreBtn) {
        loadMoreMeta.textContent = `Showing ${shownCount} sessions (more available in cloud)`;
        loadMoreBtn.disabled = Boolean(listState?.isLoading);
        loadMoreBtn.classList.toggle('opacity-60', Boolean(listState?.isLoading));
        loadMoreBtn.textContent = 'Load More';
    }
    if (endStateEl) {
        const showEndState = shownCount > 0 && !listState?.hasMore && !listState?.isLoading;
        endStateEl.classList.toggle('hidden', !showEndState);
    }
}

function syncLiveTakenFooterUi(shownCount = 0) {
    syncLiveListFooterUi('taken', shownCount);
}

function syncLiveHostedFooterUi(shownCount = 0) {
    syncLiveListFooterUi('hosted', shownCount);
}

function setupLiveListScrollObserver(kind) {
    if (typeof window === 'undefined' || typeof IntersectionObserver !== 'function') return;
    const isHosted = kind === 'hosted';
    const viewId = isHosted ? 'live-hosted-view' : 'live-taken-view';
    const sentinelId = isHosted ? 'live-hosted-sentinel' : 'live-taken-sentinel';
    const sentinelEl = document.getElementById(sentinelId);
    if (!sentinelEl) return;

    if (isHosted) {
        if (!liveHostedScrollListenerAttached) {
            liveHostedScrollListenerAttached = true;
            window.addEventListener('scroll', () => {
                if (document.getElementById('live-hosted-view')?.classList.contains('active')) {
                    liveHostedHasScrolledSinceOpen = true;
                }
            }, { passive: true });
        }
        if (liveHostedIntersectionObserver) {
            liveHostedIntersectionObserver.disconnect();
        }
        liveHostedIntersectionObserver = new IntersectionObserver((entries) => {
            const entry = entries[0];
            if (!entry?.isIntersecting) return;
            const viewEl = document.getElementById(viewId);
            if (!viewEl?.classList.contains('active')) return;
            const st = state.liveHosted;
            if (!st || st.isLoading || !st.hasMore || st.loadedMode !== 'paginated') return;
            if (!liveHostedHasScrolledSinceOpen && (window.scrollY || 0) <= 0) return;
            loadNextLiveHostedPage().catch(() => {});
        }, { root: null, rootMargin: '200px', threshold: 0 });
        liveHostedIntersectionObserver.observe(sentinelEl);
    } else {
        if (!liveTakenScrollListenerAttached) {
            liveTakenScrollListenerAttached = true;
            window.addEventListener('scroll', () => {
                if (document.getElementById('live-taken-view')?.classList.contains('active')) {
                    liveTakenHasScrolledSinceOpen = true;
                }
            }, { passive: true });
        }
        if (liveTakenIntersectionObserver) {
            liveTakenIntersectionObserver.disconnect();
        }
        liveTakenIntersectionObserver = new IntersectionObserver((entries) => {
            const entry = entries[0];
            if (!entry?.isIntersecting) return;
            const viewEl = document.getElementById(viewId);
            if (!viewEl?.classList.contains('active')) return;
            const st = state.liveTaken;
            if (!st || st.isLoading || !st.hasMore || st.loadedMode !== 'paginated') return;
            if (!liveTakenHasScrolledSinceOpen && (window.scrollY || 0) <= 0) return;
            loadNextLiveTakenPage().catch(() => {});
        }, { root: null, rootMargin: '200px', threshold: 0 });
        liveTakenIntersectionObserver.observe(sentinelEl);
    }
}

async function fetchPreviewPagesUntilDistinctSeries(fetchPageFn, {
    kind = 'hosted',
    uid = null,
    localSeed = [],
    targetSeriesCount = LIVE_HUB_PREVIEW_LIMIT,
    batchSize = 6,
    maxPages = 5
} = {}) {
    const accumulated = [];
    let cursor = null;
    let hasMore = false;
    let fetchedAnyPage = false;

    for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
        const res = await fetchPageFn({ uid, limitCount: batchSize, cursor });
        if (!res) break;
        fetchedAnyPage = true;
        const pageItems = Array.isArray(res.items) ? res.items : [];
        if (pageItems.length > 0) {
            accumulated.push(...pageItems);
        }
        cursor = res.nextCursor || null;
        hasMore = Boolean(res.hasMore && cursor);

        const combinedValid = filterValidLiveRecords(
            kind,
            mergeLiveHistoryLists(localSeed, accumulated),
            uid
        );
        const distinctSeries = consolidateLiveHistorySeries(combinedValid, { kind, currentUid: uid });
        if (distinctSeries.length >= targetSeriesCount || !hasMore || pageItems.length === 0) {
            break;
        }
    }

    if (!fetchedAnyPage) return null;
    return { items: accumulated, nextCursor: cursor, hasMore };
}

async function loadLiveHubPreviewSnapshot({ forceCloudRefresh = false } = {}) {
    const uid = ensureLivePaginationAccountScope();
    const localJoined = filterValidLiveRecords('joined', loadLocalLiveHistoryRecords(constants.LIVE_JOINED_HISTORY_KEY), uid);
    const localHosted = filterValidLiveRecords('hosted', loadLocalLiveHistoryRecords(constants.LIVE_HOSTED_HISTORY_KEY), uid);
    let activeTrackerMap = loadActiveRoomsTrackerMap();

    const needTaken = forceCloudRefresh || state.liveTaken.loadedMode === 'none';
    const needHosted = forceCloudRefresh || state.liveHosted.loadedMode === 'none';
    if (forceCloudRefresh) {
        resetLivePaginationState({ clearSessionCache: false, uid });
    }

    const canFetchCloud = Boolean(uid && getActiveAuthProvider() === 'firebase' && isAppOnline());
    let jPage = null;
    let hPage = null;

    if (canFetchCloud) {
        try {
            await loadFirebaseConfig();
            let anyNetworkError = null;
            const captureCall = (p) => Promise.resolve(p).catch((err) => {
                if (isLikelyNetworkError(err)) {
                    anyNetworkError = anyNetworkError || err;
                } else {
                    console.warn('[LiveHub] Cloud sub-fetch warning:', err);
                }
                return null;
            });
            const [takenRes, hostedRes, cloudActiveMap] = await withTimeout(
                Promise.all([
                    needTaken
                        ? captureCall(fetchPreviewPagesUntilDistinctSeries(
                            (opts) => firebaseAdapter.fetchLiveTakenPage(opts),
                            { kind: 'joined', uid, localSeed: localJoined, targetSeriesCount: LIVE_HUB_PREVIEW_LIMIT }
                        ))
                        : Promise.resolve(null),
                    needHosted
                        ? captureCall(fetchPreviewPagesUntilDistinctSeries(
                            (opts) => firebaseAdapter.fetchLiveHostedPage(opts),
                            { kind: 'hosted', uid, localSeed: localHosted, targetSeriesCount: LIVE_HUB_PREVIEW_LIMIT }
                        ))
                        : Promise.resolve(null),
                    captureCall(firebaseAdapter.loadActiveLiveRooms(uid))
                ]),
                LAZY_LOAD_TIMEOUT_MS,
                'firebase',
                { reportFailure: true }
            );
            jPage = takenRes;
            hPage = hostedRes;
            if (cloudActiveMap && typeof cloudActiveMap === 'object') {
                activeTrackerMap = { ...cloudActiveMap, ...activeTrackerMap };
            }
            if (anyNetworkError && (!jPage && needTaken) && (!hPage && needHosted)) {
                reportNetworkFailure('firebase', 'live_hub_preview_failed');
            }
        } catch (err) {
            if (isLikelyNetworkError(err)) {
                reportNetworkFailure('firebase', 'live_hub_preview_failed');
            } else {
                console.warn('[LiveHub] Cloud history sync warning:', err);
            }
        }
    }

    if (needTaken) {
        const cloudJoined = filterValidLiveRecords('joined', jPage?.items || [], uid);
        if (forceCloudRefresh && jPage) {
            cloudJoined.forEach((rec) => saveLocalLiveHistoryRecord(constants.LIVE_JOINED_HISTORY_KEY, rec));
        }
        const resolvedTakenMode = !uid ? 'preview' : (canFetchCloud && jPage ? 'preview' : 'none');
        state.liveTaken = {
            items: mergeLiveHistoryLists(localJoined, cloudJoined).filter((r) => !isLiveRecordPendingDelete('joined', r)),
            cursor: jPage?.nextCursor || null,
            hasMore: canFetchCloud && jPage ? Boolean(jPage?.hasMore) : false,
            isLoading: false,
            loadedMode: resolvedTakenMode,
            uid
        };
        syncLegacyLiveListMirror('taken');
    }

    if (needHosted) {
        const cloudHosted = filterValidLiveRecords('hosted', hPage?.items || [], uid);
        if (forceCloudRefresh && hPage) {
            cloudHosted.forEach((rec) => saveLocalLiveHistoryRecord(constants.LIVE_HOSTED_HISTORY_KEY, rec));
        }
        const resolvedHostedMode = !uid ? 'preview' : (canFetchCloud && hPage ? 'preview' : 'none');
        state.liveHosted = {
            items: mergeLiveHistoryLists(localHosted, cloudHosted).filter((r) => !isLiveRecordPendingDelete('hosted', r)),
            cursor: hPage?.nextCursor || null,
            hasMore: canFetchCloud && hPage ? Boolean(hPage?.hasMore) : false,
            isLoading: false,
            loadedMode: resolvedHostedMode,
            uid
        };
        syncLegacyLiveListMirror('hosted');
    }

    if (state.pendingOptimisticDeletes instanceof Set) {
        for (const code of Object.keys(activeTrackerMap || {})) {
            if (state.pendingOptimisticDeletes.has(`activeRoom:${String(code).toUpperCase()}`)) {
                delete activeTrackerMap[code];
            }
        }
    }

    return {
        joined: state.liveTaken.items,
        hosted: state.liveHosted.items,
        activeTrackerMap
    };
}

export async function renderLiveHubView({ forceCloudRefresh = false } = {}) {
    const effectiveForceRefresh = Boolean(forceCloudRefresh || pendingLiveHubForceRefresh);
    pendingLiveHubForceRefresh = false;

    if (inFlightLiveHubRender && !effectiveForceRefresh) {
        return inFlightLiveHubRender;
    }

    const renderSeq = ++liveHubRenderSeq;
    const runRender = (async () => {
        ensureLivePaginationAccountScope();

        const activeSectionEl = document.getElementById('live-hub-active-section');
        const activeListEl = document.getElementById('live-hub-active-list');
        const kpiSkeletonEl = document.getElementById('live-hub-kpi-skeleton');
        const joinedSkeletonEl = document.getElementById('live-hub-joined-skeleton');
        const joinedListEl = document.getElementById('live-hub-joined-list');
        const joinedEmptyEl = document.getElementById('live-hub-joined-empty');
        const joinedMoreWrapEl = document.getElementById('live-hub-joined-more-card-wrap');
        const hostedSkeletonEl = document.getElementById('live-hub-hosted-skeleton');
        const hostedListEl = document.getElementById('live-hub-hosted-list');
        const hostedEmptyEl = document.getElementById('live-hub-hosted-empty');
        const hostedMoreWrapEl = document.getElementById('live-hub-hosted-more-card-wrap');

        const showKpiSkeleton = isAppOnline() && (effectiveForceRefresh || !liveQuizStatsState.loaded);
        const showTakenSkeleton = effectiveForceRefresh || state.liveTaken.loadedMode === 'none';
        const showHostedSkeleton = effectiveForceRefresh || state.liveHosted.loadedMode === 'none';

        if (showKpiSkeleton) {
            setRegionLoading('live-hub-kpi-region', true, kpiSkeletonEl);
        }
        if (showTakenSkeleton) {
            populateLiveSkeleton(joinedSkeletonEl, 'taken', getLiveSkeletonHintCount(LIVE_SKELETON_HINTS.hubTaken, { max: LIVE_HUB_PREVIEW_LIMIT, fallback: LIVE_HUB_PREVIEW_LIMIT }));
            setRegionLoading('live-hub-joined-section', true, joinedSkeletonEl);
            if (joinedListEl) joinedListEl.classList.add('hidden');
            if (joinedEmptyEl) joinedEmptyEl.classList.add('hidden');
            if (joinedMoreWrapEl) joinedMoreWrapEl.classList.add('hidden');
        }
        if (showHostedSkeleton) {
            populateLiveSkeleton(hostedSkeletonEl, 'hosted', getLiveSkeletonHintCount(LIVE_SKELETON_HINTS.hubHosted, { max: LIVE_HUB_PREVIEW_LIMIT, fallback: LIVE_HUB_PREVIEW_LIMIT }));
            setRegionLoading('live-hub-hosted-section', true, hostedSkeletonEl);
            if (hostedListEl) hostedListEl.classList.add('hidden');
            if (hostedEmptyEl) hostedEmptyEl.classList.add('hidden');
            if (hostedMoreWrapEl) hostedMoreWrapEl.classList.add('hidden');
        }

        try {
            // Wait only for auth identity readiness (never full solo-history sync) and never
            // trip offline mode if startup hydration takes longer than expected.
            const authWaitPromise = !state.isInitialAuthReady
                ? (state.initialAuthReadyPromise || state.initialAuthBootstrapPromise)
                : null;
            if (authWaitPromise) {
                await withTimeout(
                    authWaitPromise.catch(() => null),
                    LAZY_LOAD_TIMEOUT_MS,
                    'firebase',
                    { reportFailure: false }
                ).catch(() => null);
            }
            if (renderSeq !== liveHubRenderSeq) return;

            const hubUid = ensureLivePaginationAccountScope();
            loadLiveHubStats(hubUid, { forceRefresh: effectiveForceRefresh }).catch(() => {});
            const { activeTrackerMap } = await loadLiveHubPreviewSnapshot({ forceCloudRefresh: effectiveForceRefresh });
            if (renderSeq !== liveHubRenderSeq) return;

            // Render Joined & Hosted cards immediately instead of blocking on RTDB active-room verification
            rerenderLiveViewsFromCache();
            setRegionLoading('live-hub-joined-section', false, joinedSkeletonEl);
            setRegionLoading('live-hub-hosted-section', false, hostedSkeletonEl);
            if (!liveQuizStatsState.isLoading) {
                setRegionLoading('live-hub-kpi-region', false, kpiSkeletonEl);
            }

            // Verify tracked running rooms against RTDB and prune ended/deleted rooms without blocking list render
            if (activeSectionEl && activeListEl) {
                const trackedEntries = Object.values(activeTrackerMap || {}).filter((e) => e && e.roomCode);
                if (trackedEntries.length === 0 || !isAppOnline()) {
                    lastLiveActiveRooms = [];
                    renderLiveHubActiveSection([]);
                } else {
                    (async () => {
                        const liveRunningCards = [];
                        try {
                            await loadFirebaseConfig();
                            if (isFirebaseConfigured() && isAppOnline()) {
                                const identity = await resolveSignedInLiveIdentity();
                                let checkUid = identity.uid || state.currentUser?.uid || null;
                                if (!checkUid) {
                                    const anon = await withTimeout(
                                        firebaseAdapter.signInAnonymouslyForGuest(),
                                        LAZY_LOAD_TIMEOUT_MS,
                                        'firebase',
                                        { reportFailure: false }
                                    ).catch(() => null);
                                    checkUid = anon?.uid || null;
                                }
                                if (checkUid && isAppOnline()) {
                                    const [db, rtdb] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
                                    const { ref, get } = rtdb;
                                    let prunedAny = false;
                                    await withTimeout(
                                        Promise.all(trackedEntries.map(async (entry) => {
                                            const code = String(entry.roomCode).toUpperCase();
                                            try {
                                                const snap = await get(ref(db, `liveSessions/${code}`));
                                                if (!snap.exists()) {
                                                    delete activeTrackerMap[code];
                                                    prunedAny = true;
                                                    return;
                                                }
                                                const room = snap.val();
                                                if (!room || room.status === 'finished' || room.kicked?.[checkUid]) {
                                                    delete activeTrackerMap[code];
                                                    prunedAny = true;
                                                    return;
                                                }
                                                if (isLiveRoomExpired(room)) {
                                                    await pruneExpiredRoomIfOwned(db, rtdb, code, room, checkUid);
                                                    delete activeTrackerMap[code];
                                                    prunedAny = true;
                                                    return;
                                                }
                                                const isHostOwner = Boolean(checkUid && room.hostUid === checkUid);
                                                const pCount = room.players && typeof room.players === 'object' ? Object.keys(room.players).length : 0;
                                                liveRunningCards.push({
                                                    roomCode: code,
                                                    quizTitle: room.quizTitle || entry.quizTitle || 'Live Quiz',
                                                    status: String(room.status || 'lobby'),
                                                    isHost: isHostOwner,
                                                    playerCount: pCount,
                                                    maxPlayers: Number(room.maxPlayers) || 50,
                                                    sourceQuizKey: entry.sourceQuizKey || null,
                                                    updatedAt: Number(entry.updatedAt) || Number(room.lastActivityAt) || Number(room.createdAt) || Date.now()
                                                });
                                            } catch {}
                                        })),
                                        LAZY_LOAD_TIMEOUT_MS,
                                        'firebase',
                                        { reportFailure: false }
                                    );
                                    if (prunedAny) {
                                        saveActiveRoomsTrackerMap(activeTrackerMap);
                                        if (getActiveAuthProvider() === 'firebase' && state.currentUser?.uid && isAppOnline()) {
                                            firebaseAdapter.saveActiveLiveRooms(state.currentUser.uid, activeTrackerMap).catch(() => {});
                                        }
                                    }
                                }
                            }
                        } catch {}
                        if (renderSeq !== liveHubRenderSeq) return;
                        lastLiveActiveRooms = liveRunningCards;
                        renderLiveHubActiveSection(liveRunningCards);
                    })().catch(() => {});
                }
            }
        } finally {
            if (renderSeq === liveHubRenderSeq) {
                setRegionLoading('live-hub-joined-section', false, joinedSkeletonEl);
                setRegionLoading('live-hub-hosted-section', false, hostedSkeletonEl);
                if (!liveQuizStatsState.isLoading) {
                    setRegionLoading('live-hub-kpi-region', false, kpiSkeletonEl);
                }
                syncLiveOfflineOverlays({ refreshIfOnline: false });
                if (state._pendingLiveReturnScroll?.view === 'live-hub') {
                    const targetY = state._pendingLiveReturnScroll.y;
                    state._pendingLiveReturnScroll = null;
                    if (typeof targetY === 'number' && Number.isFinite(targetY)) {
                        requestAnimationFrame(() => {
                            window.scrollTo({ top: targetY, left: 0, behavior: 'instant' });
                        });
                    }
                }
            }
        }
    })();

    inFlightLiveHubRender = runRender;
    try {
        return await runRender;
    } finally {
        if (inFlightLiveHubRender === runRender) {
            inFlightLiveHubRender = null;
        }
    }
}

function applyPaginatedListDomUpdate(listEl, consolidated, kind, uid) {
    if (!listEl) return;
    const existingBySeriesKey = new Map();
    Array.from(listEl.children).forEach((child) => {
        const sk = child?.dataset?.seriesKey;
        if (sk) existingBySeriesKey.set(sk, child);
    });

    const fragment = document.createDocumentFragment();
    for (const rec of consolidated) {
        const sk = rec._seriesKey;
        const cardEl = kind === 'hosted'
            ? createLiveHostedCardEl(rec, state.quizHistory, state.liveHosted.items)
            : createLiveTakenCardEl(rec, state.liveTaken.items, uid);
        if (!cardEl) continue;
        const existingEl = sk ? existingBySeriesKey.get(sk) : null;
        if (existingEl) {
            existingEl.replaceWith(cardEl);
        } else {
            fragment.appendChild(cardEl);
        }
    }
    if (fragment.childNodes.length > 0) {
        listEl.appendChild(fragment);
    }
    initMetadataAutoScroll(listEl);
}

export async function renderLiveTakenView({ forceCloudRefresh = false } = {}) {
    if (inFlightLiveTakenRender && !forceCloudRefresh) {
        return inFlightLiveTakenRender;
    }

    const runRender = (async () => {
        const listEl = document.getElementById('live-taken-list');
        if (!listEl) return;
        const skeletonEl = document.getElementById('live-taken-skeleton');
        const emptyEl = document.getElementById('live-taken-empty');
        const badgeEl = document.getElementById('live-taken-badge');
        const loadMoreWrap = document.getElementById('live-taken-load-more-wrap');
        const loadMoreSkeleton = document.getElementById('live-taken-load-more-skeleton');
        const endStateEl = document.getElementById('live-taken-end-state');

        const authWaitPromise = !state.isInitialAuthReady
            ? (state.initialAuthReadyPromise || state.initialAuthBootstrapPromise)
            : null;
        if (authWaitPromise) {
            populateLiveSkeleton(skeletonEl, 'taken', getLiveSkeletonHintCount(LIVE_SKELETON_HINTS.taken, { max: LIVE_LIST_PAGE_SIZE, fallback: LIVE_LIST_PAGE_SIZE }));
            setRegionLoading('live-taken-region', true, skeletonEl);
            if (emptyEl) emptyEl.classList.add('hidden');
            listEl.classList.add('hidden');
            await withTimeout(
                authWaitPromise.catch(() => null),
                LAZY_LOAD_TIMEOUT_MS,
                'firebase',
                { reportFailure: false }
            ).catch(() => null);
        }

        const uid = ensureLivePaginationAccountScope();
        liveTakenHasScrolledSinceOpen = false;
        const canFetchCloud = Boolean(uid && getActiveAuthProvider() === 'firebase' && isAppOnline());
        const needInitialPage = forceCloudRefresh || state.liveTaken.loadedMode === 'none';
        const needPreviewUpgrade = !needInitialPage
            && state.liveTaken.loadedMode === 'preview'
            && state.liveTaken.hasMore
            && state.liveTaken.items.length < LIVE_LIST_PAGE_SIZE;

        if (needInitialPage || needPreviewUpgrade) {
            populateLiveSkeleton(skeletonEl, 'taken', getLiveSkeletonHintCount(LIVE_SKELETON_HINTS.taken, { max: LIVE_LIST_PAGE_SIZE, fallback: LIVE_LIST_PAGE_SIZE }));
            setRegionLoading('live-taken-region', true, skeletonEl);
            if (emptyEl) emptyEl.classList.add('hidden');
            if (loadMoreWrap) loadMoreWrap.classList.add('hidden');
            if (loadMoreSkeleton) loadMoreSkeleton.classList.add('hidden');
            if (endStateEl) endStateEl.classList.add('hidden');
            listEl.classList.add('hidden');

            state.liveTaken.isLoading = true;
            syncLegacyLiveListMirror('taken');
            try {
                const localJoined = filterValidLiveRecords('joined', loadLocalLiveHistoryRecords(constants.LIVE_JOINED_HISTORY_KEY), uid);
                if (canFetchCloud) {
                    await loadFirebaseConfig();
                    const fetchLimit = needPreviewUpgrade && state.liveTaken.cursor
                        ? Math.max(1, LIVE_LIST_PAGE_SIZE - state.liveTaken.items.length)
                        : LIVE_LIST_PAGE_SIZE;
                    const fetchCursor = needPreviewUpgrade ? (state.liveTaken.cursor || null) : null;
                    let page = { items: [], nextCursor: null, hasMore: false };
                    let fetchSucceeded = false;
                    try {
                        page = await withTimeout(
                            firebaseAdapter.fetchLiveTakenPage({
                                uid,
                                limitCount: fetchLimit,
                                cursor: fetchCursor
                            }),
                            LAZY_LOAD_TIMEOUT_MS,
                            'firebase',
                            { reportFailure: true }
                        );
                        fetchSucceeded = true;
                    } catch (err) {
                        if (isLikelyNetworkError(err)) {
                            reportNetworkFailure('firebase', 'live_taken_load_failed');
                        }
                    }
                    const cloudItems = filterValidLiveRecords('joined', page?.items || [], uid);
                    if (forceCloudRefresh && fetchSucceeded) {
                        cloudItems.forEach((rec) => saveLocalLiveHistoryRecord(constants.LIVE_JOINED_HISTORY_KEY, rec));
                    }
                    const baseItems = needInitialPage ? localJoined : state.liveTaken.items;
                    state.liveTaken = {
                        items: mergeLiveHistoryLists(baseItems, cloudItems).filter((r) => !isLiveRecordPendingDelete('joined', r)),
                        cursor: page?.nextCursor || null,
                        hasMore: fetchSucceeded ? Boolean(page?.hasMore) : false,
                        isLoading: false,
                        loadedMode: fetchSucceeded ? 'paginated' : 'none',
                        uid
                    };
                } else {
                    const baseItems = needInitialPage ? localJoined : state.liveTaken.items;
                    state.liveTaken = {
                        items: mergeLiveHistoryLists(baseItems, []).filter((r) => !isLiveRecordPendingDelete('joined', r)),
                        cursor: null,
                        hasMore: false,
                        isLoading: false,
                        loadedMode: uid ? 'none' : 'paginated',
                        uid
                    };
                }
            } finally {
                state.liveTaken.isLoading = false;
                syncLegacyLiveListMirror('taken');
            }
        } else {
            state.liveTaken.loadedMode = 'paginated';
            syncLegacyLiveListMirror('taken');
        }

        const consolidated = consolidateLiveHistorySeries(state.liveTaken.items, { kind: 'joined', currentUid: uid });
        saveLiveSkeletonHintCount(LIVE_SKELETON_HINTS.taken, Math.min(LIVE_LIST_PAGE_SIZE, consolidated.length), { max: LIVE_LIST_PAGE_SIZE });
        if (badgeEl) {
            badgeEl.textContent = `${consolidated.length}${state.liveTaken.hasMore ? '+' : ''} session${consolidated.length === 1 && !state.liveTaken.hasMore ? '' : 's'}`;
        }

        if (consolidated.length === 0) {
            if (emptyEl) emptyEl.classList.remove('hidden');
            listEl.classList.add('hidden');
            listEl.innerHTML = '';
            syncLiveTakenFooterUi(0);
        } else {
            if (emptyEl) emptyEl.classList.add('hidden');
            listEl.classList.remove('hidden');
            listEl.innerHTML = '';
            const fragment = document.createDocumentFragment();
            consolidated.forEach((rec) => {
                const cardEl = createLiveTakenCardEl(rec, state.liveTaken.items, uid);
                if (cardEl) fragment.appendChild(cardEl);
            });
            listEl.appendChild(fragment);
            initMetadataAutoScroll(listEl);
            syncLiveTakenFooterUi(consolidated.length);
            setupLiveListScrollObserver('taken');
        }
        setRegionLoading('live-taken-region', false, skeletonEl);

        if (state._pendingLiveReturnScroll?.view === 'live-taken') {
            const targetY = state._pendingLiveReturnScroll.y;
            state._pendingLiveReturnScroll = null;
            if (typeof targetY === 'number' && Number.isFinite(targetY)) {
                requestAnimationFrame(() => {
                    window.scrollTo({ top: targetY, left: 0, behavior: 'instant' });
                });
            }
        }
    })();

    inFlightLiveTakenRender = runRender;
    try {
        return await runRender;
    } finally {
        if (inFlightLiveTakenRender === runRender) {
            inFlightLiveTakenRender = null;
        }
    }
}

export async function loadNextLiveTakenPage({ limitCount = LIVE_LIST_PAGE_SIZE, render = true } = {}) {
    const uid = ensureLivePaginationAccountScope();
    if (state.liveTaken.isLoading || !state.liveTaken.hasMore) {
        return { items: [], addedCount: 0, hasMore: Boolean(state.liveTaken?.hasMore) };
    }

    const listEl = render ? document.getElementById('live-taken-list') : null;
    const badgeEl = render ? document.getElementById('live-taken-badge') : null;
    const loadMoreWrap = render ? document.getElementById('live-taken-load-more-wrap') : null;
    const loadMoreBtn = render ? document.getElementById('live-taken-load-more-btn') : null;
    const loadMoreSkeleton = render ? document.getElementById('live-taken-load-more-skeleton') : null;
    const endStateEl = render ? document.getElementById('live-taken-end-state') : null;

    if (!uid || getActiveAuthProvider() !== 'firebase' || !isAppOnline()) {
        state.liveTaken.hasMore = false;
        syncLegacyLiveListMirror('taken');
        if (render) {
            const consolidated = consolidateLiveHistorySeries(state.liveTaken.items, { kind: 'joined', currentUid: uid });
            syncLiveTakenFooterUi(consolidated.length);
        }
        return { items: [], addedCount: 0, hasMore: false };
    }

    const prevScrollY = typeof window !== 'undefined' ? window.scrollY : 0;
    state.liveTaken.isLoading = true;
    syncLegacyLiveListMirror('taken');

    if (render) {
        if (loadMoreBtn) {
            loadMoreBtn.blur();
            loadMoreBtn.disabled = true;
        }
        if (loadMoreWrap) loadMoreWrap.classList.add('hidden');
        if (endStateEl) endStateEl.classList.add('hidden');
        if (loadMoreSkeleton) loadMoreSkeleton.classList.remove('hidden');
        if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
            window.scrollTo({ top: prevScrollY, behavior: 'instant' });
        }
    }

    let nextCloud = [];
    let addedCount = 0;
    try {
        await loadFirebaseConfig();
        let page = { items: [], nextCursor: null, hasMore: false };
        try {
            page = await withTimeout(
                firebaseAdapter.fetchLiveTakenPage({
                    uid,
                    limitCount,
                    cursor: state.liveTaken.cursor
                }),
                LAZY_LOAD_TIMEOUT_MS,
                'firebase',
                { reportFailure: true }
            );
        } catch (err) {
            if (isLikelyNetworkError(err)) {
                reportNetworkFailure('firebase', 'live_taken_page_failed');
            }
        }

        const existingKeys = new Set(state.liveTaken.items.map((r) => getLiveRecordDedupKey(r)).filter(Boolean));
        nextCloud = filterValidLiveRecords('joined', page?.items || [], uid);
        for (const rec of nextCloud) {
            const dk = getLiveRecordDedupKey(rec);
            if (dk && !existingKeys.has(dk)) addedCount++;
        }

        state.liveTaken.items = mergeLiveHistoryLists(state.liveTaken.items, nextCloud)
            .filter((r) => !isLiveRecordPendingDelete('joined', r));
        state.liveTaken.cursor = page?.nextCursor || null;
        state.liveTaken.hasMore = Boolean(page?.hasMore);
        state.liveTaken.loadedMode = 'paginated';
        syncLegacyLiveListMirror('taken');

        const consolidated = consolidateLiveHistorySeries(state.liveTaken.items, { kind: 'joined', currentUid: uid });
        if (render && listEl) {
            applyPaginatedListDomUpdate(listEl, consolidated, 'taken', uid);
            if (badgeEl) {
                badgeEl.textContent = `${consolidated.length}${state.liveTaken.hasMore ? '+' : ''} session${consolidated.length === 1 && !state.liveTaken.hasMore ? '' : 's'}`;
            }
        }
    } finally {
        state.liveTaken.isLoading = false;
        syncLegacyLiveListMirror('taken');
        if (render) {
            if (loadMoreSkeleton) loadMoreSkeleton.classList.add('hidden');
            const finalConsolidated = consolidateLiveHistorySeries(state.liveTaken.items, { kind: 'joined', currentUid: uid });
            syncLiveTakenFooterUi(finalConsolidated.length);
            if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
                window.scrollTo({ top: prevScrollY, behavior: 'instant' });
                if (typeof requestAnimationFrame === 'function') {
                    requestAnimationFrame(() => window.scrollTo({ top: prevScrollY, behavior: 'instant' }));
                }
            }
        }
    }

    return { items: nextCloud, addedCount, hasMore: state.liveTaken.hasMore };
}

export async function loadMoreLiveTakenPage() {
    return loadNextLiveTakenPage({ limitCount: LIVE_LIST_PAGE_SIZE, render: true });
}

export async function renderLiveHostedView({ forceCloudRefresh = false } = {}) {
    if (inFlightLiveHostedRender && !forceCloudRefresh) {
        return inFlightLiveHostedRender;
    }

    const runRender = (async () => {
        const listEl = document.getElementById('live-hosted-list');
        if (!listEl) return;
        const skeletonEl = document.getElementById('live-hosted-skeleton');
        const emptyEl = document.getElementById('live-hosted-empty');
        const badgeEl = document.getElementById('live-hosted-badge');
        const loadMoreWrap = document.getElementById('live-hosted-load-more-wrap');
        const loadMoreSkeleton = document.getElementById('live-hosted-load-more-skeleton');
        const endStateEl = document.getElementById('live-hosted-end-state');

        const authWaitPromise = !state.isInitialAuthReady
            ? (state.initialAuthReadyPromise || state.initialAuthBootstrapPromise)
            : null;
        if (authWaitPromise) {
            populateLiveSkeleton(skeletonEl, 'hosted', getLiveSkeletonHintCount(LIVE_SKELETON_HINTS.hosted, { max: LIVE_LIST_PAGE_SIZE, fallback: LIVE_LIST_PAGE_SIZE }));
            setRegionLoading('live-hosted-region', true, skeletonEl);
            if (emptyEl) emptyEl.classList.add('hidden');
            listEl.classList.add('hidden');
            await withTimeout(
                authWaitPromise.catch(() => null),
                LAZY_LOAD_TIMEOUT_MS,
                'firebase',
                { reportFailure: false }
            ).catch(() => null);
        }

        const uid = ensureLivePaginationAccountScope();
        liveHostedHasScrolledSinceOpen = false;
        const canFetchCloud = Boolean(uid && getActiveAuthProvider() === 'firebase' && isAppOnline());
        const needInitialPage = forceCloudRefresh || state.liveHosted.loadedMode === 'none';
        const needPreviewUpgrade = !needInitialPage
            && state.liveHosted.loadedMode === 'preview'
            && state.liveHosted.hasMore
            && state.liveHosted.items.length < LIVE_LIST_PAGE_SIZE;

        if (needInitialPage || needPreviewUpgrade) {
            populateLiveSkeleton(skeletonEl, 'hosted', getLiveSkeletonHintCount(LIVE_SKELETON_HINTS.hosted, { max: LIVE_LIST_PAGE_SIZE, fallback: LIVE_LIST_PAGE_SIZE }));
            setRegionLoading('live-hosted-region', true, skeletonEl);
            if (emptyEl) emptyEl.classList.add('hidden');
            if (loadMoreWrap) loadMoreWrap.classList.add('hidden');
            if (loadMoreSkeleton) loadMoreSkeleton.classList.add('hidden');
            if (endStateEl) endStateEl.classList.add('hidden');
            listEl.classList.add('hidden');

            state.liveHosted.isLoading = true;
            syncLegacyLiveListMirror('hosted');
            try {
                const localHosted = filterValidLiveRecords('hosted', loadLocalLiveHistoryRecords(constants.LIVE_HOSTED_HISTORY_KEY), uid);
                if (canFetchCloud) {
                    await loadFirebaseConfig();
                    const fetchLimit = needPreviewUpgrade && state.liveHosted.cursor
                        ? Math.max(1, LIVE_LIST_PAGE_SIZE - state.liveHosted.items.length)
                        : LIVE_LIST_PAGE_SIZE;
                    const fetchCursor = needPreviewUpgrade ? (state.liveHosted.cursor || null) : null;
                    let page = { items: [], nextCursor: null, hasMore: false };
                    let fetchSucceeded = false;
                    try {
                        page = await withTimeout(
                            firebaseAdapter.fetchLiveHostedPage({
                                uid,
                                limitCount: fetchLimit,
                                cursor: fetchCursor
                            }),
                            LAZY_LOAD_TIMEOUT_MS,
                            'firebase',
                            { reportFailure: true }
                        );
                        fetchSucceeded = true;
                    } catch (err) {
                        if (isLikelyNetworkError(err)) {
                            reportNetworkFailure('firebase', 'live_hosted_load_failed');
                        }
                    }
                    const cloudItems = filterValidLiveRecords('hosted', page?.items || [], uid);
                    if (forceCloudRefresh && fetchSucceeded) {
                        cloudItems.forEach((rec) => saveLocalLiveHistoryRecord(constants.LIVE_HOSTED_HISTORY_KEY, rec));
                    }
                    const baseItems = needInitialPage ? localHosted : state.liveHosted.items;
                    state.liveHosted = {
                        items: mergeLiveHistoryLists(baseItems, cloudItems).filter((r) => !isLiveRecordPendingDelete('hosted', r)),
                        cursor: page?.nextCursor || null,
                        hasMore: fetchSucceeded ? Boolean(page?.hasMore) : false,
                        isLoading: false,
                        loadedMode: fetchSucceeded ? 'paginated' : 'none',
                        uid
                    };
                } else {
                    const baseItems = needInitialPage ? localHosted : state.liveHosted.items;
                    state.liveHosted = {
                        items: mergeLiveHistoryLists(baseItems, []).filter((r) => !isLiveRecordPendingDelete('hosted', r)),
                        cursor: null,
                        hasMore: false,
                        isLoading: false,
                        loadedMode: uid ? 'none' : 'paginated',
                        uid
                    };
                }
            } finally {
                state.liveHosted.isLoading = false;
                syncLegacyLiveListMirror('hosted');
            }
        } else {
            state.liveHosted.loadedMode = 'paginated';
            syncLegacyLiveListMirror('hosted');
        }

        const consolidated = consolidateLiveHistorySeries(state.liveHosted.items, { kind: 'hosted', currentUid: uid });
        saveLiveSkeletonHintCount(LIVE_SKELETON_HINTS.hosted, Math.min(LIVE_LIST_PAGE_SIZE, consolidated.length), { max: LIVE_LIST_PAGE_SIZE });
        if (badgeEl) {
            badgeEl.textContent = `${consolidated.length}${state.liveHosted.hasMore ? '+' : ''} session${consolidated.length === 1 && !state.liveHosted.hasMore ? '' : 's'}`;
        }

        if (consolidated.length === 0) {
            if (emptyEl) emptyEl.classList.remove('hidden');
            listEl.classList.add('hidden');
            listEl.innerHTML = '';
            syncLiveHostedFooterUi(0);
        } else {
            if (emptyEl) emptyEl.classList.add('hidden');
            listEl.classList.remove('hidden');
            listEl.innerHTML = '';
            const fragment = document.createDocumentFragment();
            consolidated.forEach((rec) => {
                const cardEl = createLiveHostedCardEl(rec, state.quizHistory, state.liveHosted.items);
                if (cardEl) fragment.appendChild(cardEl);
            });
            listEl.appendChild(fragment);
            initMetadataAutoScroll(listEl);
            syncLiveHostedFooterUi(consolidated.length);
            setupLiveListScrollObserver('hosted');
        }
        setRegionLoading('live-hosted-region', false, skeletonEl);

        if (state._pendingLiveReturnScroll?.view === 'live-hosted') {
            const targetY = state._pendingLiveReturnScroll.y;
            state._pendingLiveReturnScroll = null;
            if (typeof targetY === 'number' && Number.isFinite(targetY)) {
                requestAnimationFrame(() => {
                    window.scrollTo({ top: targetY, left: 0, behavior: 'instant' });
                });
            }
        }
    })();

    inFlightLiveHostedRender = runRender;
    try {
        return await runRender;
    } finally {
        if (inFlightLiveHostedRender === runRender) {
            inFlightLiveHostedRender = null;
        }
    }
}

export async function loadNextLiveHostedPage({ limitCount = LIVE_LIST_PAGE_SIZE, render = true } = {}) {
    const uid = ensureLivePaginationAccountScope();
    if (state.liveHosted.isLoading || !state.liveHosted.hasMore) {
        return { items: [], addedCount: 0, hasMore: Boolean(state.liveHosted?.hasMore) };
    }

    const listEl = render ? document.getElementById('live-hosted-list') : null;
    const badgeEl = render ? document.getElementById('live-hosted-badge') : null;
    const loadMoreWrap = render ? document.getElementById('live-hosted-load-more-wrap') : null;
    const loadMoreBtn = render ? document.getElementById('live-hosted-load-more-btn') : null;
    const loadMoreSkeleton = render ? document.getElementById('live-hosted-load-more-skeleton') : null;
    const endStateEl = render ? document.getElementById('live-hosted-end-state') : null;

    if (!uid || getActiveAuthProvider() !== 'firebase' || !isAppOnline()) {
        state.liveHosted.hasMore = false;
        syncLegacyLiveListMirror('hosted');
        if (render) {
            const consolidated = consolidateLiveHistorySeries(state.liveHosted.items, { kind: 'hosted', currentUid: uid });
            syncLiveHostedFooterUi(consolidated.length);
        }
        return { items: [], addedCount: 0, hasMore: false };
    }

    const prevScrollY = typeof window !== 'undefined' ? window.scrollY : 0;
    state.liveHosted.isLoading = true;
    syncLegacyLiveListMirror('hosted');

    if (render) {
        if (loadMoreBtn) {
            loadMoreBtn.blur();
            loadMoreBtn.disabled = true;
        }
        if (loadMoreWrap) loadMoreWrap.classList.add('hidden');
        if (endStateEl) endStateEl.classList.add('hidden');
        if (loadMoreSkeleton) loadMoreSkeleton.classList.remove('hidden');
        if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
            window.scrollTo({ top: prevScrollY, behavior: 'instant' });
        }
    }

    let nextCloud = [];
    let addedCount = 0;
    try {
        await loadFirebaseConfig();
        let page = { items: [], nextCursor: null, hasMore: false };
        try {
            page = await withTimeout(
                firebaseAdapter.fetchLiveHostedPage({
                    uid,
                    limitCount,
                    cursor: state.liveHosted.cursor
                }),
                LAZY_LOAD_TIMEOUT_MS,
                'firebase',
                { reportFailure: true }
            );
        } catch (err) {
            if (isLikelyNetworkError(err)) {
                reportNetworkFailure('firebase', 'live_hosted_page_failed');
            }
        }

        const existingKeys = new Set(state.liveHosted.items.map((r) => getLiveRecordDedupKey(r)).filter(Boolean));
        nextCloud = filterValidLiveRecords('hosted', page?.items || [], uid);
        for (const rec of nextCloud) {
            const dk = getLiveRecordDedupKey(rec);
            if (dk && !existingKeys.has(dk)) addedCount++;
        }

        state.liveHosted.items = mergeLiveHistoryLists(state.liveHosted.items, nextCloud)
            .filter((r) => !isLiveRecordPendingDelete('hosted', r));
        state.liveHosted.cursor = page?.nextCursor || null;
        state.liveHosted.hasMore = Boolean(page?.hasMore);
        state.liveHosted.loadedMode = 'paginated';
        syncLegacyLiveListMirror('hosted');

        const consolidated = consolidateLiveHistorySeries(state.liveHosted.items, { kind: 'hosted', currentUid: uid });
        if (render && listEl) {
            applyPaginatedListDomUpdate(listEl, consolidated, 'hosted', uid);
            if (badgeEl) {
                badgeEl.textContent = `${consolidated.length}${state.liveHosted.hasMore ? '+' : ''} session${consolidated.length === 1 && !state.liveHosted.hasMore ? '' : 's'}`;
            }
        }
    } finally {
        state.liveHosted.isLoading = false;
        syncLegacyLiveListMirror('hosted');
        if (render) {
            if (loadMoreSkeleton) loadMoreSkeleton.classList.add('hidden');
            const finalConsolidated = consolidateLiveHistorySeries(state.liveHosted.items, { kind: 'hosted', currentUid: uid });
            syncLiveHostedFooterUi(finalConsolidated.length);
            if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
                window.scrollTo({ top: prevScrollY, behavior: 'instant' });
                if (typeof requestAnimationFrame === 'function') {
                    requestAnimationFrame(() => window.scrollTo({ top: prevScrollY, behavior: 'instant' }));
                }
            }
        }
    }

    return { items: nextCloud, addedCount, hasMore: state.liveHosted.hasMore };
}

export async function loadMoreLiveHostedPage() {
    return loadNextLiveHostedPage({ limitCount: LIVE_LIST_PAGE_SIZE, render: true });
}

export function initLiveMultiplayer() {
    if (initialized) return;
    initialized = true;
    ensureLiveAuthResetListener();

    const hostSetupModal = document.getElementById('live-host-setup-modal');
    const hostSetupForm = document.getElementById('live-host-setup-form');
    const hostSetupCloseBtn = document.getElementById('close-live-host-setup-btn');
    const joinModal = document.getElementById('live-join-modal');
    const joinForm = document.getElementById('live-join-form');
    const joinCloseBtn = document.getElementById('close-live-join-modal-btn');

    const leaderboardModal = document.getElementById('live-leaderboard-modal');
    const openLeaderboardBtn = document.getElementById('live-open-leaderboard-btn');
    const closeLeaderboardBtn = document.getElementById('close-live-leaderboard-btn');

    const qrModal = document.getElementById('live-qr-modal');
    const enlargeQrBtn = document.getElementById('live-host-enlarge-qr-btn');
    const closeQrModalBtn = document.getElementById('close-live-qr-modal-btn');
    const muteBtn = document.getElementById('live-mute-btn');
    const reactionBar = document.getElementById('live-reaction-bar');
    const reactionToggleBtn = document.getElementById('live-reaction-toggle-btn');
    const reactionPopover = document.getElementById('live-reaction-popover');

    const closeReactionPopover = () => {
        if (reactionPopover) reactionPopover.classList.add('hidden');
        if (reactionToggleBtn) reactionToggleBtn.setAttribute('aria-expanded', 'false');
    };

    if (reactionToggleBtn && reactionPopover) {
        reactionToggleBtn.onclick = (e) => {
            e.stopPropagation();
            const isHidden = reactionPopover.classList.toggle('hidden');
            reactionToggleBtn.setAttribute('aria-expanded', isHidden ? 'false' : 'true');
        };
        document.addEventListener('click', (e) => {
            if (!reactionPopover.classList.contains('hidden') && !reactionBar?.contains(e.target)) {
                closeReactionPopover();
            }
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !reactionPopover.classList.contains('hidden')) {
                closeReactionPopover();
            }
        });
    }

    // Live Quizzes Hub & Picker / Stats Modals
    const liveHubHostBtn = document.getElementById('live-hub-host-btn');
    const liveHubJoinForm = document.getElementById('live-hub-join-form');
    const liveHubJoinCodeInput = document.getElementById('live-hub-join-code-input');
    const liveHubRefreshBtn = document.getElementById('live-hub-refresh-btn');
    const liveHubActiveList = document.getElementById('live-hub-active-list');
    const liveHubJoinedList = document.getElementById('live-hub-joined-list');
    const liveHubHostedList = document.getElementById('live-hub-hosted-list');

    if (liveHubActiveList) {
        liveHubActiveList.onclick = async (e) => {
            const delRoomBtn = e.target.closest('.live-hub-delete-active-room-btn');
            if (delRoomBtn) {
                const code = delRoomBtn.dataset.roomCode;
                const title = delRoomBtn.dataset.quizTitle || 'Live Room';
                if (code) {
                    await optimisticDeleteActiveHostedRoom(code, title);
                }
                return;
            }
            const btn = e.target.closest('.live-hub-resume-room-btn');
            if (!btn) return;
            const code = btn.dataset.roomCode;
            const role = btn.dataset.role;
            const srcKey = btn.dataset.sourceKey || null;
            if (!code) return;
            if (role === 'host') {
                try {
                    await reconnectAsHost(code, null, null, srcKey);
                } catch (err) {
                    await customAlert(escapeHtml(err?.message || 'Unable to resume live host session.'), 'Room Unavailable', 'OK');
                    renderLiveHubView().catch(() => {});
                }
            } else {
                await openJoinLiveModal(code, { validateRoomFirst: true, lockRoomCode: true });
            }
        };
    }

    // Warn before accidental browser refresh while inside an active Live Quiz session
    window.addEventListener('beforeunload', (e) => {
        if (activeRoomCode && latestRoomData?.status !== 'finished' && !allowIntentionalReload) {
            e.preventDefault();
            e.returnValue = '';
        }
    });
    window.addEventListener('keydown', async (e) => {
        const isRefreshShortcut = e.key === 'F5' || ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 'r');
        if (!isRefreshShortcut) return;
        const liveViewActive = document.getElementById('live-view')?.classList.contains('active');
        if (!liveViewActive || !activeRoomCode || latestRoomData?.status === 'finished') return;
        e.preventDefault();
        const confirmed = await customConfirm(
            'You are currently inside an active Live Quiz. Refreshing will reload the page and automatically reconnect you to this same lobby/session if it has not ended.',
            'Refresh Live Quiz?',
            'Refresh & Reconnect',
            'Stay',
            false
        );
        if (confirmed) {
            allowIntentionalReload = true;
            window.location.reload();
        }
    });

    const hostPickerModal = document.getElementById('live-host-picker-modal');
    const closeHostPickerBtn = document.getElementById('close-live-host-picker-btn');
    const pickerTabSaved = document.getElementById('live-picker-tab-saved');
    const pickerTabActive = document.getElementById('live-picker-tab-active');
    const pickerTabCreate = document.getElementById('live-picker-tab-create');
    const pickerActiveList = document.getElementById('live-picker-active-list');
    const pickerSearchInput = document.getElementById('live-picker-search-input');
    const pickerQuizList = document.getElementById('live-picker-quiz-list');
    const pickerUploadBtn = document.getElementById('live-picker-upload-btn');
    const pickerImportFileBtn = document.getElementById('live-picker-import-file-btn');
    const pickerPasteJsonBtn = document.getElementById('live-picker-paste-json-btn');

    const reuseChoiceModal = document.getElementById('live-reuse-choice-modal');
    const reuseChoiceBackdrop = document.getElementById('live-reuse-choice-backdrop');
    const closeReuseChoiceBtn = document.getElementById('close-live-reuse-choice-btn');
    const reuseChoiceList = document.getElementById('live-reuse-choice-list');
    const reuseChoiceCreateNewBtn = document.getElementById('live-reuse-choice-create-new-btn');

    if (liveHubHostBtn) {
        liveHubHostBtn.onclick = () => openHostQuizPickerModal('saved');
    }
    if (liveHubJoinForm) {
        liveHubJoinForm.onsubmit = async (e) => {
            e.preventDefault();
            const rawCode = String(liveHubJoinCodeInput?.value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
            if (!rawCode) {
                await customAlert('Please enter a Live Room Code before joining.', 'Room Code Required', 'OK');
                return;
            }
            await openJoinLiveModal(rawCode, { validateRoomFirst: true });
        };
    }
    const runLiveRefreshWithSpin = async (btn, refreshFn) => {
        if (!btn || btn.disabled) return;
        const svg = btn.querySelector('svg');
        const reducedMotion = document.documentElement?.classList.contains('reduce-motion')
            || (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
        btn.disabled = true;
        btn.setAttribute('aria-busy', 'true');
        btn.classList.add('opacity-60');
        if (svg && !reducedMotion) svg.classList.add('animate-spin');
        const minSpinDelay = reducedMotion
            ? Promise.resolve()
            : new Promise((resolve) => setTimeout(resolve, 420));
        try {
            await Promise.all([Promise.resolve().then(() => refreshFn()), minSpinDelay]);
        } finally {
            btn.disabled = false;
            btn.removeAttribute('aria-busy');
            btn.classList.remove('opacity-60');
            if (svg) svg.classList.remove('animate-spin');
        }
    };

    if (liveHubRefreshBtn) {
        liveHubRefreshBtn.onclick = () => runLiveRefreshWithSpin(
            liveHubRefreshBtn,
            () => renderLiveHubView({ forceCloudRefresh: true })
        );
    }

    const showAllTakenBtn = document.getElementById('live-hub-show-all-taken-btn');
    const showAllHostedBtn = document.getElementById('live-hub-show-all-hosted-btn');
    const joinedMoreWrap = document.getElementById('live-hub-joined-more-card-wrap');
    const hostedMoreWrap = document.getElementById('live-hub-hosted-more-card-wrap');
    const liveTakenBackBtn = document.getElementById('live-taken-back-btn');
    const liveHostedBackBtn = document.getElementById('live-hosted-back-btn');
    const liveTakenCrumbHub = document.getElementById('live-taken-crumb-hub');
    const liveHostedCrumbHub = document.getElementById('live-hosted-crumb-hub');
    const liveTakenRefreshBtn = document.getElementById('live-taken-refresh-btn');
    const liveHostedRefreshBtn = document.getElementById('live-hosted-refresh-btn');
    const liveTakenList = document.getElementById('live-taken-list');
    const liveHostedList = document.getElementById('live-hosted-list');
    const liveTakenLoadMoreBtn = document.getElementById('live-taken-load-more-btn');
    const liveHostedLoadMoreBtn = document.getElementById('live-hosted-load-more-btn');

    if (showAllTakenBtn) {
        showAllTakenBtn.onclick = () => {
            state.liveHubScrollY = window.scrollY || document.documentElement.scrollTop || 0;
            showView('live-taken');
        };
    }
    if (showAllHostedBtn) {
        showAllHostedBtn.onclick = () => {
            state.liveHubScrollY = window.scrollY || document.documentElement.scrollTop || 0;
            showView('live-hosted');
        };
    }
    if (joinedMoreWrap) {
        joinedMoreWrap.onclick = (e) => {
            if (e.target.closest('#live-hub-taken-more-card-btn')) {
                state.liveHubScrollY = window.scrollY || document.documentElement.scrollTop || 0;
                showView('live-taken');
            }
        };
    }
    if (hostedMoreWrap) {
        hostedMoreWrap.onclick = (e) => {
            if (e.target.closest('#live-hub-hosted-more-card-btn')) {
                state.liveHubScrollY = window.scrollY || document.documentElement.scrollTop || 0;
                showView('live-hosted');
            }
        };
    }
    const navigateBackToLiveHub = (expectedView, expectedHash) => {
        const returnY = typeof state.liveHubScrollY === 'number' && Number.isFinite(state.liveHubScrollY)
            ? state.liveHubScrollY
            : 0;
        if (
            window.history.length > 1 &&
            window.location.hash === expectedHash &&
            window.history.state?.view === expectedView &&
            window.history.state?.fromView === 'live-hub'
        ) {
            window.history.back();
            return;
        }
        state._pendingLiveReturnScroll = { view: 'live-hub', y: returnY };
        window.history.replaceState({ view: 'live-hub' }, '', viewToHash('live-hub'));
        showView('live-hub', false, { restoreScrollY: returnY });
    };
    if (liveTakenBackBtn) {
        liveTakenBackBtn.onclick = () => navigateBackToLiveHub('live-taken', '#live-taken');
    }
    if (liveHostedBackBtn) {
        liveHostedBackBtn.onclick = () => navigateBackToLiveHub('live-hosted', '#live-hosted');
    }
    if (liveTakenCrumbHub) {
        liveTakenCrumbHub.onclick = () => navigateBackToLiveHub('live-taken', '#live-taken');
    }
    if (liveHostedCrumbHub) {
        liveHostedCrumbHub.onclick = () => navigateBackToLiveHub('live-hosted', '#live-hosted');
    }

    document.querySelectorAll('.live-offline-retry-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
            btn.disabled = true;
            const prevText = btn.textContent;
            btn.textContent = 'Checking...';
            const activeView = getActiveViewId();
            const restoreLoadingSkeletons = (show) => {
                if (activeView === 'live-hub') {
                    setRegionLoading('live-hub-kpi-region', show, document.getElementById('live-hub-kpi-skeleton'));
                    setRegionLoading('live-hub-joined-section', show, document.getElementById('live-hub-joined-skeleton'));
                    setRegionLoading('live-hub-hosted-section', show, document.getElementById('live-hub-hosted-skeleton'));
                } else if (activeView === 'live-taken') {
                    setRegionLoading('live-taken-region', show, document.getElementById('live-taken-skeleton'));
                } else if (activeView === 'live-hosted') {
                    setRegionLoading('live-hosted-region', show, document.getElementById('live-hosted-skeleton'));
                }
            };
            try {
                // Show lazy skeletons while re-checking connectivity; switch back to offline if still unreachable/timed out
                syncLiveOfflineOverlays({ refreshIfOnline: false, forceHideForProbe: true });
                restoreLoadingSkeletons(true);
                const online = await withTimeout(
                    checkServerReachability({ force: true, silent: true }),
                    LAZY_LOAD_TIMEOUT_MS,
                    'firebase',
                    { reportFailure: true }
                ).catch(() => false);
                if (!online) {
                    restoreLoadingSkeletons(false);
                }
                syncLiveOfflineOverlays({ refreshIfOnline: online });
                if (!online) {
                    showToast('No internet available, offline mode.', {
                        type: 'warning',
                        duration: 3500,
                        group: 'network-status',
                        cooldownMs: 6000
                    });
                }
            } finally {
                btn.disabled = false;
                btn.textContent = prevText;
            }
        });
    });

    document.querySelectorAll('.live-offline-home-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            showView('start');
        });
    });

    syncLiveOfflineOverlays();
    if (liveTakenRefreshBtn) {
        liveTakenRefreshBtn.onclick = () => runLiveRefreshWithSpin(
            liveTakenRefreshBtn,
            () => renderLiveTakenView({ forceCloudRefresh: true })
        );
    }
    if (liveHostedRefreshBtn) {
        liveHostedRefreshBtn.onclick = () => runLiveRefreshWithSpin(
            liveHostedRefreshBtn,
            () => renderLiveHostedView({ forceCloudRefresh: true })
        );
    }
    if (liveTakenLoadMoreBtn) {
        liveTakenLoadMoreBtn.onclick = () => loadNextLiveTakenPage();
    }
    if (liveHostedLoadMoreBtn) {
        liveHostedLoadMoreBtn.onclick = () => loadNextLiveHostedPage();
    }

    const handleJoinedStatsClick = async (e) => {
        const btn = e.target.closest('.live-hub-my-stats-btn');
        if (!btn) return;
        const pool = mergeLiveHistoryLists(takenListState.items, cachedHubJoinedRecords);
        const rec = pool.find((r) => r.sessionId === btn.dataset.sessionId)
            || (btn.dataset.seriesKey ? pool.find((r) => resolveLiveSeriesKey(r) === btn.dataset.seriesKey) : null);
        if (!rec) return;

        const originView = btn.closest('#live-taken-view') ? 'live-taken' : 'live-hub';
        const originScrollY = window.scrollY || document.documentElement.scrollTop || 0;
        const bundle = getJoinedLiveStatsBundle(rec);
        if (!bundle || !Array.isArray(bundle.takes) || bundle.takes.length === 0) {
            showToast('Statistics are only available for live quiz takes you joined.', 3500, 'warning');
            return;
        }
        const { openLiveTakenStatistics } = await import('./quiz/quizStatistics.js');
        openLiveTakenStatistics(bundle, rec, {
            originView,
            originScrollY
        });
    };

    const handleHostedActionsClick = async (e) => {
        const delBtn = e.target.closest('.live-hub-delete-hosted-btn');
        if (delBtn) {
            const pool = mergeLiveHistoryLists(hostedListState.items, cachedHubHostedRecords);
            const sid = delBtn.dataset.sessionId;
            const seriesKey = delBtn.dataset.seriesKey;
            const anchorRec = pool.find((r) => r.sessionId === sid) || pool.find((r) => resolveLiveSeriesKey(r) === seriesKey);
            if (!anchorRec) return;
            const uid = state.currentUser?.uid || activeUid || null;
            const bundle = buildLiveSeriesStatsBundle(pool, anchorRec, { kind: 'hosted', currentUid: uid });
            const targetTakes = bundle.takes.length > 0 ? bundle.takes : [anchorRec];
            await optimisticDeleteHostedLiveReports(targetTakes);
            return;
        }
        const statsBtn = e.target.closest('.live-hub-host-stats-btn');
        if (statsBtn) {
            const pool = mergeLiveHistoryLists(hostedListState.items, cachedHubHostedRecords);
            const sid = statsBtn.dataset.sessionId;
            const seriesKey = statsBtn.dataset.seriesKey;
            const rec = pool.find((r) => r.sessionId === sid || r.id === sid)
                || (seriesKey ? pool.find((r) => resolveLiveSeriesKey(r) === seriesKey) : null);
            if (!rec) return;

            const originView = statsBtn.closest('#live-hosted-view') ? 'live-hosted' : 'live-hub';
            const originScrollY = window.scrollY || document.documentElement.scrollTop || 0;
            const bundle = getHostedLiveStatsBundle(rec);
            if (!bundle || !Array.isArray(bundle.takes) || bundle.takes.length === 0) {
                showToast('Host statistics are only available to the authenticated host of this session.', 3500, 'warning');
                return;
            }
            const { openLiveHostedStatistics } = await import('./quiz/quizStatistics.js');
            openLiveHostedStatistics(bundle, rec, {
                originView,
                originScrollY
            });
            return;
        }
        const againBtn = e.target.closest('.live-hub-host-again-btn');
        if (againBtn && againBtn.dataset.quizKey) {
            const pool = mergeLiveHistoryLists(hostedListState.items, cachedHubHostedRecords);
            const seriesKey = againBtn.dataset.seriesKey || '';
            const matchingTakes = seriesKey
                ? pool.filter((r) => resolveLiveSeriesKey(r) === seriesKey)
                : pool.filter((r) => r.sourceQuizKey === againBtn.dataset.quizKey);
            const seenCodes = new Set();
            const previousRooms = [];
            const sortedTakes = [...matchingTakes].sort((a, b) => (Number(b.endedAt || b.createdAt) || 0) - (Number(a.endedAt || a.createdAt) || 0));
            for (const t of sortedTakes) {
                const code = String(t?.roomCode || '').trim().toUpperCase();
                if (!code || seenCodes.has(code)) continue;
                seenCodes.add(code);
                previousRooms.push({
                    roomCode: code,
                    quizTitle: t?.quizTitle || 'Live Quiz',
                    sourceQuizKey: againBtn.dataset.quizKey,
                    playerCount: Number(t?.playerCount) || normalizeRtdbArray(t?.topLeaderboard).length || 0,
                    lastActivityAt: Number(t?.endedAt) || Number(t?.createdAt) || 0
                });
            }
            if (previousRooms.length === 0 && againBtn.dataset.roomCode) {
                previousRooms.push({
                    roomCode: String(againBtn.dataset.roomCode).trim().toUpperCase(),
                    sourceQuizKey: againBtn.dataset.quizKey
                });
            }
            await startHostFlowForQuiz(againBtn.dataset.quizKey, { previousRooms });
        }
    };

    if (liveHubJoinedList) {
        liveHubJoinedList.onclick = handleJoinedStatsClick;
    }
    if (liveTakenList) {
        liveTakenList.onclick = handleJoinedStatsClick;
    }
    if (liveHubHostedList) {
        liveHubHostedList.onclick = handleHostedActionsClick;
    }
    if (liveHostedList) {
        liveHostedList.onclick = handleHostedActionsClick;
    }

    if (closeHostPickerBtn && hostPickerModal) {
        closeHostPickerBtn.onclick = () => closeLiveModalWithSubState(hostPickerModal, LIVE_MODAL_HASHES.picker);
        hostPickerModal.onclick = (e) => {
            if (isModalBackdropClick(e, hostPickerModal)) closeLiveModalWithSubState(hostPickerModal, LIVE_MODAL_HASHES.picker);
        };
    }
    if (pickerTabSaved) {
        pickerTabSaved.onclick = () => setPickerActiveTab('saved');
    }
    if (pickerTabActive) {
        pickerTabActive.onclick = () => {
            setPickerActiveTab('active');
            loadAndRenderPickerActiveRooms({ showLoading: !pickerActiveLoadedOnce }).catch(() => {});
        };
    }
    if (pickerTabCreate) {
        pickerTabCreate.onclick = () => setPickerActiveTab('create');
    }
    if (pickerActiveList && hostPickerModal) {
        pickerActiveList.onclick = async (e) => {
            const loadMoreActiveBtn = e.target.closest('#live-picker-load-more-active-btn');
            if (loadMoreActiveBtn) {
                await loadAndRenderPickerActiveRooms({ showLoading: false, appendMore: true });
                return;
            }
            const reuseBtn = e.target.closest('.live-picker-reuse-room-btn');
            if (reuseBtn && reuseBtn.dataset.roomCode) {
                const code = String(reuseBtn.dataset.roomCode).trim().toUpperCase();
                const room = lastPickerActiveRooms.find((r) => String(r.roomCode || '').trim().toUpperCase() === code);
                if (!room) return;
                if (room._reuseKind === 'previous') {
                    showLoadingOverlay('Preparing Live Quiz...', `Loading setup for room ${code}...`);
                    try {
                        await openHostLiveSetup(room.sourceQuizKey || room.quizId || null, {
                            preferredRoomCode: code,
                            manageLoadingOverlay: false
                        });
                        closeLiveModalWithSubState(hostPickerModal, LIVE_MODAL_HASHES.picker, { skipHistoryBack: true });
                    } finally {
                        hideLoadingOverlay();
                    }
                } else {
                    showLoadingOverlay('Preparing Room...', `Loading room ${code}...`);
                    try {
                        const opened = await openReuseRoomSetupModal(room, { quizKey: room.sourceQuizKey || room.quizId || null });
                        if (opened) {
                            closeLiveModalWithSubState(hostPickerModal, LIVE_MODAL_HASHES.picker, { skipHistoryBack: true });
                        }
                    } finally {
                        hideLoadingOverlay();
                    }
                }
                return;
            }
            const resumeBtn = e.target.closest('.live-picker-resume-room-btn');
            if (resumeBtn && resumeBtn.dataset.roomCode) {
                const code = String(resumeBtn.dataset.roomCode).trim().toUpperCase();
                const room = lastPickerActiveRooms.find((r) => String(r.roomCode || '').trim().toUpperCase() === code) || null;
                closeLiveModalWithSubState(hostPickerModal, LIVE_MODAL_HASHES.picker, { skipHistoryBack: true });
                try {
                    await reconnectAsHost(code, room, null, room?.sourceQuizKey || room?.quizId || null);
                } catch (err) {
                    await customAlert(escapeHtml(err?.message || 'Unable to resume live host session.'), 'Room Unavailable', 'OK');
                    loadAndRenderPickerActiveRooms().catch(() => {});
                }
            }
        };
    }
    if (pickerSearchInput) {
        pickerSearchInput.addEventListener('input', () => renderHostPickerQuizList(pickerSearchInput.value));
    }
    if (pickerQuizList && hostPickerModal) {
        pickerQuizList.onclick = async (e) => {
            const loadMoreBtn = e.target.closest('#live-picker-load-more-saved-btn');
            if (loadMoreBtn) {
                await loadMorePickerSavedQuizzes();
                return;
            }
            const btn = e.target.closest('.live-picker-quiz-item');
            if (!btn || !btn.dataset.quizKey) return;
            const selectedKey = btn.dataset.quizKey;
            await startHostFlowForQuiz(selectedKey);
        };
        const pickerScrollParent = pickerQuizList.closest('.overflow-y-auto') || pickerQuizList;
        pickerScrollParent.addEventListener('scroll', () => {
            if (pickerSavedLoadingMore) return;
            const savedPanel = document.getElementById('live-picker-panel-saved');
            if (!savedPanel || savedPanel.classList.contains('hidden')) return;
            const remainingPx = pickerScrollParent.scrollHeight - (pickerScrollParent.scrollTop + pickerScrollParent.clientHeight);
            if (remainingPx < 120) {
                const loadMoreBtn = pickerQuizList.querySelector('#live-picker-load-more-saved-btn');
                if (loadMoreBtn && !loadMoreBtn.disabled) {
                    loadMorePickerSavedQuizzes();
                }
            }
        }, { passive: true });
    }
    if (reuseChoiceModal) {
        const dismissReuseChoiceModal = () => {
            pendingReuseChoiceContext = null;
            closeLiveModalWithSubState(reuseChoiceModal, LIVE_MODAL_HASHES.reuseChoice);
        };
        if (closeReuseChoiceBtn) closeReuseChoiceBtn.onclick = dismissReuseChoiceModal;
        reuseChoiceModal.onclick = (e) => {
            if (isModalBackdropClick(e, reuseChoiceModal)) dismissReuseChoiceModal();
        };
        if (!reuseChoiceModal._sheetGesturesAttached) {
            reuseChoiceModal._sheetGesturesAttached = true;
            attachBottomSheetGestures({
                modalContainer: reuseChoiceModal,
                contentEl: reuseChoiceModal.lastElementChild,
                backdropEl: reuseChoiceBackdrop,
                onClose: dismissReuseChoiceModal
            });
        }
        if (reuseChoiceList) {
            reuseChoiceList.onclick = async (e) => {
                const item = e.target.closest('.live-reuse-choice-item');
                if (!item || !item.dataset.roomCode) return;
                const code = String(item.dataset.roomCode).trim().toUpperCase();
                const ctx = pendingReuseChoiceContext;
                const room = ctx?.rooms?.find((r) => String(r.roomCode || '').trim().toUpperCase() === code);
                if (!room) return;
                pendingReuseChoiceContext = null;
                showLoadingOverlay('Preparing Live Quiz...', `Loading settings for room ${code}...`);
                try {
                    if (room._reuseKind === 'previous') {
                        await openHostLiveSetup(ctx.quizKey || room.sourceQuizKey || room.quizId || null, {
                            originView: ctx.originView || null,
                            originScrollY: ctx.originScrollY ?? null,
                            fromOptionsMenu: Boolean(ctx.fromOptionsMenu),
                            preferredRoomCode: code,
                            manageLoadingOverlay: false
                        });
                    } else {
                        await openReuseRoomSetupModal(room, {
                            quizKey: ctx.quizKey || room.sourceQuizKey || room.quizId || null,
                            originView: ctx.originView || null,
                            originScrollY: ctx.originScrollY ?? null,
                            fromOptionsMenu: Boolean(ctx.fromOptionsMenu)
                        });
                    }
                    closeLiveModalWithSubState(reuseChoiceModal, LIVE_MODAL_HASHES.reuseChoice, { skipHistoryBack: true });
                } finally {
                    hideLoadingOverlay();
                }
            };
        }
        if (reuseChoiceCreateNewBtn) {
            reuseChoiceCreateNewBtn.onclick = async () => {
                const ctx = pendingReuseChoiceContext;
                pendingReuseChoiceContext = null;
                if (!ctx?.quizKey) {
                    dismissReuseChoiceModal();
                    return;
                }
                showLoadingOverlay('Preparing Live Quiz...', 'Opening room setup...');
                try {
                    await openHostLiveSetup(ctx.quizKey, {
                        originView: ctx.originView || null,
                        originScrollY: ctx.originScrollY ?? null,
                        fromOptionsMenu: Boolean(ctx.fromOptionsMenu),
                        manageLoadingOverlay: false
                    });
                    closeLiveModalWithSubState(reuseChoiceModal, LIVE_MODAL_HASHES.reuseChoice, { skipHistoryBack: true });
                } finally {
                    hideLoadingOverlay();
                }
            };
        }
    }
    if (pickerUploadBtn && hostPickerModal) {
        pickerUploadBtn.onclick = () => {
            state.pendingHostAfterCreate = true;
            closeLiveModalWithSubState(hostPickerModal, LIVE_MODAL_HASHES.picker, {
                skipHistoryBack: true,
                onClosed: () => {
                    showView('start');
                    showToast('Select a document to generate your quiz — Live Host Setup will open next.', 3500, 'info');
                    document.getElementById('file-upload-input')?.click();
                }
            });
        };
    }
    if (pickerImportFileBtn && hostPickerModal) {
        pickerImportFileBtn.onclick = () => {
            state.pendingHostAfterCreate = true;
            closeLiveModalWithSubState(hostPickerModal, LIVE_MODAL_HASHES.picker, {
                skipHistoryBack: true,
                onClosed: () => {
                    document.getElementById('import-quiz-input')?.click();
                }
            });
        };
    }
    if (pickerPasteJsonBtn && hostPickerModal) {
        pickerPasteJsonBtn.onclick = () => {
            state.pendingHostAfterCreate = true;
            closeLiveModalWithSubState(hostPickerModal, LIVE_MODAL_HASHES.picker, {
                skipHistoryBack: true,
                onClosed: () => {
                    document.getElementById('open-paste-json-btn')?.click();
                }
            });
        };
    }

    const leaveBtn = document.getElementById('live-leave-btn');
    const copyCodeBtn = document.getElementById('live-host-copy-code-btn');
    const copyLinkBtn = document.getElementById('live-host-copy-link-btn');
    const lockBtn = document.getElementById('live-host-lock-btn');
    const editSettingsBtn = document.getElementById('live-host-edit-settings-btn');
    const toggleHostPlayBtn = document.getElementById('live-host-toggle-play-btn');
    const startBtn = document.getElementById('live-host-start-btn');
    const pauseBtn = document.getElementById('live-host-pause-btn');
    const extendTimeBtn = document.getElementById('live-host-extend-time-btn');
    const revealBtn = document.getElementById('live-host-reveal-btn');
    const leaderboardBtn = document.getElementById('live-host-to-leaderboard-btn');
    const nextBtn = document.getElementById('live-host-next-btn');
    const retrySameRoomBtn = document.getElementById('live-host-retry-same-room-btn');
    const exportCsvBtn = document.getElementById('live-host-export-csv-btn');
    const rematchBtn = document.getElementById('live-host-rematch-btn');
    const hostEndDoneBtn = document.getElementById('live-host-finish-cleanup-btn');
    const playerEndHomeBtn = document.getElementById('live-player-finish-home-btn');
    const lobbyPlayersGrid = document.getElementById('live-host-lobby-players');

    // Bind live setup modal dependency toggles
    [
        'live-host-participate-toggle',
        'live-host-pacing-select',
        'live-host-timer-mode-select',
        'live-host-summary-only-toggle',
        'live-host-second-chance-toggle',
        'live-host-allow-change-toggle'
    ].forEach((id) => {
        const el = document.getElementById(id);
        if (el) {
            el.addEventListener('change', syncLiveSetupModalDependencies);
        }
    });

    if (hostSetupCloseBtn && hostSetupModal) {
        const dismissHostSetupModal = () => {
            hostSetupReturnOptionsKey = null;
            pendingReuseRoomCode = null;
            pendingReuseQuizKey = null;
            closeLiveModalWithSubState(hostSetupModal, LIVE_MODAL_HASHES.setup);
        };
        hostSetupCloseBtn.onclick = dismissHostSetupModal;
        hostSetupModal.onclick = (e) => {
            if (isModalBackdropClick(e, hostSetupModal)) dismissHostSetupModal();
        };
    }

    const hostSetupBackBtn = document.getElementById('live-host-setup-back-btn');
    if (hostSetupBackBtn && hostSetupModal && !hostSetupBackBtn._boundBackToOptions) {
        hostSetupBackBtn._boundBackToOptions = true;
        hostSetupBackBtn.addEventListener('click', () => {
            const returnKey = hostSetupReturnOptionsKey;
            hostSetupReturnOptionsKey = null;
            if (returnKey) {
                openHistoryActionsModal(returnKey, false);
                replaceSubState('#history-actions', {
                    quizKey: returnKey,
                    view: state.historyMenuOriginView || getActiveViewId(),
                    originHash: state.historyMenuOriginHash,
                    preScrollY: state.historyMenuPreScrollY
                });
            }
            closeLiveModalWithSubState(hostSetupModal, LIVE_MODAL_HASHES.setup, { skipHistoryBack: true });
        });
    }

    if (joinCloseBtn && joinModal) {
        const dismissJoinModal = () => {
            lockedJoinRoomCode = null;
            clearActiveDeepLink();
            closeLiveModalWithSubState(joinModal, LIVE_MODAL_HASHES.join, {
                onClosed: () => {
                    if (getActiveViewId() === 'start' && !hasPendingOrActiveDeepLink()) {
                        setTimeout(() => {
                            if (getActiveViewId() === 'start' && !hasPendingOrActiveDeepLink()) {
                                onViewChanged('start');
                            }
                        }, 60);
                    }
                }
            });
        };
        joinCloseBtn.onclick = dismissJoinModal;
        const joinBackdrop = document.getElementById('live-join-modal-backdrop');
        if (joinBackdrop) {
            joinBackdrop.onclick = dismissJoinModal;
        }
        joinModal.onclick = (e) => {
            if (isModalBackdropClick(e, joinModal)) dismissJoinModal();
        };
        if (!joinModal._sheetGesturesAttached) {
            joinModal._sheetGesturesAttached = true;
            attachBottomSheetGestures({
                modalContainer: joinModal,
                contentEl: joinModal.lastElementChild,
                backdropEl: joinBackdrop,
                onClose: dismissJoinModal
            });
        }
    }

    if (openLeaderboardBtn && leaderboardModal) {
        openLeaderboardBtn.onclick = () => {
            openLiveModalWithSubState(leaderboardModal, LIVE_MODAL_HASHES.leaderboard);
            if (latestRoomData) renderAlwaysAccessibleLeaderboardModal(latestRoomData);
        };
    }
    if (closeLeaderboardBtn && leaderboardModal) {
        closeLeaderboardBtn.onclick = () => closeLiveModalWithSubState(leaderboardModal, LIVE_MODAL_HASHES.leaderboard);
        leaderboardModal.onclick = (e) => {
            if (isModalBackdropClick(e, leaderboardModal)) closeLiveModalWithSubState(leaderboardModal, LIVE_MODAL_HASHES.leaderboard);
        };
    }

    if (enlargeQrBtn && qrModal) {
        enlargeQrBtn.onclick = () => {
            if (!activeRoomCode) return;
            const joinUrl = `${window.location.origin}${window.location.pathname}?join=${encodeURIComponent(activeRoomCode)}`;
            const codeEl = document.getElementById('live-qr-modal-code');
            const svgEl = document.getElementById('live-qr-modal-svg');
            const urlEl = document.getElementById('live-qr-modal-url');
            if (codeEl) codeEl.textContent = activeRoomCode;
            if (urlEl) urlEl.textContent = joinUrl;
            if (svgEl) {
                try {
                    svgEl.innerHTML = generateQrSvg(joinUrl, { size: 220 });
                } catch {}
            }
            openLiveModalWithSubState(qrModal, LIVE_MODAL_HASHES.qr);
        };
    }
    if (closeQrModalBtn && qrModal) {
        closeQrModalBtn.onclick = () => closeLiveModalWithSubState(qrModal, LIVE_MODAL_HASHES.qr);
        qrModal.onclick = (e) => {
            if (isModalBackdropClick(e, qrModal)) closeLiveModalWithSubState(qrModal, LIVE_MODAL_HASHES.qr);
        };
    }

    if (muteBtn) {
        muteBtn.onclick = () => {
            state.isMuted = !state.isMuted;
            try { localStorage.setItem('nodal_is_muted', state.isMuted ? 'true' : 'false'); } catch {}
            updateMuteButtonVisual();
            showToast(state.isMuted ? 'Live sounds muted' : 'Live sounds unmuted', {
                type: 'info',
                duration: 1600,
                group: 'audio-mute'
            });
        };
    }

    if (reactionBar) {
        reactionBar.onclick = async (e) => {
            const btn = e.target.closest('.live-reaction-btn');
            if (!btn || !activeRoomCode || !activeUid) return;
            closeReactionPopover();
            const now = Date.now();
            if (now - lastReactionSentAt < 1500) return;
            lastReactionSentAt = now;

            const emoji = btn.dataset.emoji;
            const myNick = latestRoomData?.players?.[activeUid]?.nickname
                || (activeMode === 'host' ? (latestRoomData?.hostName || 'Host') : 'Player');
            const safeNick = String(myNick).slice(0, 28);
            // Optimistically spawn local reaction immediately and record timestamp so RTDB echo doesn't double-spawn
            seenReactionTimestamps.set(activeUid, now);
            spawnFloatingReaction(emoji, safeNick);
            try {
                const [db, { ref, set }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
                await set(ref(db, `liveSessions/${activeRoomCode}/reactions/${activeUid}`), {
                    emoji,
                    nickname: safeNick,
                    sentAt: now
                });
            } catch (err) {
                console.warn('[LiveMultiplayer] Reaction write failed:', err);
                showToast(err?.message || 'Unable to send reaction. Check your connection and try again.', {
                    type: 'warning',
                    duration: 2500,
                    group: 'live-action-error',
                    cooldownMs: 4000
                });
            }
        };
    }

    if (hostSetupForm) {
        hostSetupForm.onsubmit = async (e) => {
            e.preventDefault();
            if (!isAppOnline()) {
                await customAlert('Live Quiz requires an active internet connection. Please reconnect and try again.', 'No Internet Connection', 'OK');
                return;
            }
            const options = readLiveSetupOptionsFromModal();

            if (hostSetupModalMode === 'reuse') {
                const targetCode = pendingReuseRoomCode;
                if (!targetCode) {
                    closeLiveModalWithSubState(hostSetupModal, LIVE_MODAL_HASHES.setup);
                    return;
                }
                showLoadingOverlay('Restarting Room...', `Applying settings to room ${targetCode}...`);
                try {
                    closeAllHostFlowModals({ skipHistoryBack: true });
                    await reuseLiveRoom(targetCode, options);
                    pendingReuseRoomCode = null;
                    pendingReuseQuizKey = null;
                    showToast(`Room ${targetCode} restarted with updated settings!`, 3000, 'success');
                } catch (err) {
                    await customAlert(escapeHtml(err?.message || 'Unable to reuse live room.'), 'Reuse Room Error', 'OK');
                } finally {
                    hideLoadingOverlay();
                }
                return;
            }

            if (hostSetupModalMode === 'edit_lobby') {
                if (activeMode !== 'host' || !activeRoomCode || !latestRoomData || latestRoomData.status !== 'lobby') {
                    closeLiveModalWithSubState(hostSetupModal, LIVE_MODAL_HASHES.setup);
                    return;
                }
                const quiz = state.quizHistory?.[lastHostedQuizKey] || null;
                showLoadingOverlay('Updating Lobby Settings...', 'Applying changes for all participants...');
                try {
                    const user = await getCurrentUser().catch(() => state.currentUser);
                    const { sessionPatch, privateKeyPayload, normalizedOptions } = buildLobbySettingsUpdatePatch(
                        latestRoomData,
                        options,
                        user || {},
                        quiz
                    );
                    lastHostedOptions = normalizedOptions;
                    hostPrivateKeyMap = privateKeyPayload ? privateKeyPayload.answers : null;

                    const [db, { ref, update, set }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
                    await update(ref(db, `liveSessions/${activeRoomCode}`), sessionPatch);
                    if (privateKeyPayload) {
                        await set(ref(db, `liveSessionKeys/${activeRoomCode}`), privateKeyPayload);
                    }
                    closeLiveModalWithSubState(hostSetupModal, LIVE_MODAL_HASHES.setup);
                    showToast('Lobby settings updated for everyone!', 2500, 'success');
                } catch (err) {
                    await customAlert(escapeHtml(err?.message || 'Unable to update lobby settings.'), 'Update Error', 'OK');
                } finally {
                    hideLoadingOverlay();
                }
                return;
            }

            const quiz = state.quizHistory?.[pendingHostQuizKey];
            if (!quiz) return;
            const gate = checkFeatureAccess('live_multiplayer_host');
            if (!gate.allowed) {
                closeLiveModalWithSubState(hostSetupModal, LIVE_MODAL_HASHES.setup, { skipHistoryBack: true });
                await handleGateFailure(gate, () => openHostLiveSetup(pendingHostQuizKey));
                return;
            }

            lastHostedQuizKey = pendingHostQuizKey;
            lastHostedOptions = options;
            const preferredCodeForCreate = pendingReuseRoomCode || null;
            pendingReuseRoomCode = null;
            pendingReuseQuizKey = null;

            showLoadingOverlay('Creating Live Room...', preferredCodeForCreate ? `Setting up room ${preferredCodeForCreate}...` : 'Setting up your multiplayer lobby...');
            try {
                closeAllHostFlowModals({ skipHistoryBack: true });
                const roomCode = await startOrRematchSessionWithQuiz(quiz, options, preferredCodeForCreate);
                showToast(`Live Room ${roomCode} created!`, 3000, 'success');
            } catch (err) {
                await customAlert(escapeHtml(err?.message || 'Unable to start Live Quiz.'), 'Live Session Error', 'OK');
            } finally {
                hideLoadingOverlay();
            }
        };
    }

    if (joinForm) {
        joinForm.onsubmit = async (e) => {
            e.preventDefault();
            const codeInput = document.getElementById('live-join-code-input');
            const nickInput = document.getElementById('live-join-nickname-input');
            const roomCode = lockedJoinRoomCode || String(codeInput?.value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

            if (!roomCode || roomCode.length < 4) {
                await customAlert('Please enter a valid Room Code.', 'Invalid Room Code', 'OK');
                try { codeInput?.focus({ preventScroll: true }); } catch { codeInput?.focus(); }
                return;
            }
            if (!isAppOnline()) {
                await customAlert('Joining a Live Quiz requires an active internet connection. Please reconnect and try again.', 'No Internet Connection', 'OK');
                return;
            }

            const gate = checkFeatureAccess('live_multiplayer_join');
            if (!gate.allowed) {
                closeLiveModalWithSubState(joinModal, LIVE_MODAL_HASHES.join, { skipHistoryBack: true });
                await handleGateFailure(gate, () => openJoinLiveModal(roomCode, { validateRoomFirst: Boolean(lockedJoinRoomCode), lockRoomCode: Boolean(lockedJoinRoomCode) }));
                return;
            }

            const identity = await resolveSignedInLiveIdentity();
            const nickname = identity.isSignedIn
                ? identity.displayName
                : String(nickInput?.value || '').trim().slice(0, 28);

            if (!nickname) {
                await customAlert('Please enter a nickname to join.', 'Nickname Required', 'OK');
                try { nickInput?.focus({ preventScroll: true }); } catch { nickInput?.focus(); }
                return;
            }

            try {
                const { requireAgeVerification } = await import('./helpers/compliance.js');
                await requireAgeVerification('join_live_quiz', async () => {
                    await executeJoinRoomAsPlayer(roomCode, nickname, identity.uid || null);
                });
            } catch (err) {
                await customAlert(escapeHtml(err?.message || 'Unable to join room.'), err?.alertTitle || 'Join Failed', 'OK');
            }
        };
    }

    if (leaveBtn) {
        leaveBtn.onclick = async () => {
            if (isLeavingLiveSession) return;
            isLeavingLiveSession = true;
            const leavingAsHost = activeMode === 'host';
            try {
                if (leavingAsHost && latestRoomData?.status !== 'finished') {
                    const confirmClose = await customConfirm(
                        'Leaving now will close this live room for all connected participants. Any recorded participant statistics will remain available to them. Continue?',
                        'Close Live Room?',
                        'Close Room',
                        'Stay',
                        true
                    );
                    if (!confirmClose) return;
                }
                showLoadingOverlay(
                    leavingAsHost ? 'Closing Live Room...' : 'Leaving Live Quiz...',
                    leavingAsHost ? 'Ending session and saving results...' : 'Disconnecting from live session...'
                );
                if (leavingAsHost) {
                    isIntentionalSelfClose = true;
                    await cleanupActiveLiveSession({ cancelHostRoom: true, deleteRoomNode: true });
                } else {
                    await cleanupActiveLiveSession({ cancelHostRoom: false });
                }
                navigateToLiveHub({ forceCloudRefresh: true });
            } finally {
                isIntentionalSelfClose = false;
                isLeavingLiveSession = false;
                hideLoadingOverlay();
                forceResetScrollLock();
            }
        };
    }

    if (copyCodeBtn) {
        copyCodeBtn.onclick = async () => {
            if (!activeRoomCode || !navigator.clipboard?.writeText) return;
            await navigator.clipboard.writeText(activeRoomCode).catch(() => {});
            morphButtonIconToCheck(copyCodeBtn);
            showToast(`Copied room code ${activeRoomCode}`, {
                type: 'success',
                duration: 2000,
                group: 'clipboard'
            });
        };
    }

    if (copyLinkBtn) {
        copyLinkBtn.onclick = async () => {
            if (!activeRoomCode || !navigator.clipboard?.writeText) return;
            const joinUrl = `${window.location.origin}${window.location.pathname}?join=${encodeURIComponent(activeRoomCode)}`;
            await navigator.clipboard.writeText(joinUrl).catch(() => {});
            morphButtonIconToCheck(copyLinkBtn);
            showToast('Copied invite link!', {
                type: 'success',
                duration: 2200,
                group: 'clipboard'
            });
        };
    }

    if (lockBtn) {
        lockBtn.onclick = async () => {
            if (activeMode !== 'host' || !activeRoomCode || !latestRoomData) return;
            const prevLocked = Boolean(latestRoomData.locked);
            const nextLocked = !prevLocked;
            const prevText = lockBtn.textContent;
            // Optimistically update room lock UI before RTDB responds
            latestRoomData.locked = nextLocked;
            lockBtn.setAttribute('aria-pressed', String(nextLocked));
            if (lockBtn.textContent && /lock/i.test(lockBtn.textContent)) {
                lockBtn.textContent = nextLocked ? 'Unlock Room' : 'Lock Room';
            }
            try {
                const [db, { ref, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
                await update(ref(db, `liveSessions/${activeRoomCode}`), {
                    locked: nextLocked,
                    ...buildRoomActivityPatch()
                });
                logAuditEvent('live_room_host_action', {
                    action: nextLocked ? 'lock_room' : 'unlock_room',
                    roomCode: activeRoomCode
                }, { targetId: activeRoomCode }).catch(() => {});
            } catch (err) {
                console.warn('[LiveMultiplayer] Lock toggle failed (rolling back):', err);
                latestRoomData.locked = prevLocked;
                lockBtn.setAttribute('aria-pressed', String(prevLocked));
                lockBtn.textContent = prevText;
                showToast('Could not update room lock status. Check your connection and try again.', {
                    type: 'error',
                    duration: 3000,
                    group: 'live-action-error'
                });
            }
        };
    }

    if (editSettingsBtn && hostSetupModal) {
        editSettingsBtn.onclick = () => {
            if (activeMode !== 'host' || !activeRoomCode || !latestRoomData || latestRoomData.status !== 'lobby') return;
            hostSetupModalMode = 'edit_lobby';
            pendingReuseRoomCode = null;
            pendingReuseQuizKey = null;
            hostSetupReturnOptionsKey = null;
            const backBtn = document.getElementById('live-host-setup-back-btn');
            if (backBtn) backBtn.classList.add('hidden');
            const reuseBadgeEl = document.getElementById('live-host-setup-reuse-badge');
            const reuseCodeEl = document.getElementById('live-host-setup-reuse-code');
            if (reuseBadgeEl) reuseBadgeEl.classList.add('hidden');
            if (reuseCodeEl) reuseCodeEl.textContent = '';
            const modalTitleEl = document.getElementById('live-host-setup-title');
            const modalSubmitEl = document.getElementById('live-host-setup-submit-btn');
            const titleEl = document.getElementById('live-host-setup-quiz-title');
            if (modalTitleEl) modalTitleEl.textContent = 'Edit Live Quiz Settings';
            if (modalSubmitEl) modalSubmitEl.textContent = 'Save Lobby Settings';
            if (titleEl) {
                const totalQ = Number(latestRoomData.totalQuestions) || (latestRoomData.questionsPublic?.length || 0);
                titleEl.textContent = `${latestRoomData.quizTitle || 'Live Quiz'} (${totalQ} questions)`;
            }
            applyRoomSettingsToSetupModal(latestRoomData);
            openLiveModalWithSubState(hostSetupModal, LIVE_MODAL_HASHES.setup);
        };
    }

    if (toggleHostPlayBtn) {
        toggleHostPlayBtn.onclick = async () => {
            if (activeMode !== 'host' || !activeRoomCode || !activeUid || !latestRoomData || latestRoomData.status !== 'lobby') return;
            const isCurrentlyPlaying = Boolean(latestRoomData.hostParticipating && latestRoomData.players?.[activeUid]);
            const [db, { ref, update, remove }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);

            if (isCurrentlyPlaying) {
                await remove(ref(db, `liveSessions/${activeRoomCode}/players/${activeUid}`)).catch(() => {});
                await update(ref(db, `liveSessions/${activeRoomCode}`), { hostParticipating: false, ...buildRoomActivityPatch() }).catch(() => {});
                showToast('Switched to Host-Only mode.', {
                    type: 'info',
                    duration: 2000,
                    group: 'live-host-role'
                });
            } else {
                const totalQ = Number(latestRoomData.totalQuestions) || (latestRoomData.questionsPublic?.length || 0);
                const hostOrder = latestRoomData.questionOrderMode === 'per_player'
                    ? generatePlayerQuestionOrder(totalQ, 'per_player')
                    : null;
                await update(ref(db, `liveSessions/${activeRoomCode}/players/${activeUid}`), {
                    nickname: lastHostedOptions?.hostNickname || latestRoomData.hostName || 'Host',
                    score: 0,
                    streak: 0,
                    bestStreak: 0,
                    correctCount: 0,
                    answeredCount: 0,
                    currentStep: 0,
                    isHost: true,
                    connected: true,
                    joinedAt: Date.now(),
                    ...(hostOrder ? { questionOrder: hostOrder } : {})
                }).catch(() => {});
                await update(ref(db, `liveSessions/${activeRoomCode}`), { hostParticipating: true, ...buildRoomActivityPatch() }).catch(() => {});
                showToast('Joined lobby as Host-Player!', {
                    type: 'success',
                    duration: 2000,
                    group: 'live-host-role'
                });
            }
        };
    }

    if (lobbyPlayersGrid) {
        lobbyPlayersGrid.onclick = async (e) => {
            const kickBtn = e.target.closest('.live-kick-player-btn');
            if (!kickBtn || activeMode !== 'host' || !activeRoomCode) return;
            const pUid = kickBtn.dataset.playerUid;
            if (!pUid || pUid === activeUid) return;
            const kickedNickname = String(latestRoomData?.players?.[pUid]?.nickname || 'Removed Player').slice(0, 28);
            const confirmed = await customConfirm(
                `Remove "${kickedNickname}" from this live room? They will be prevented from rejoining this session.`,
                'Remove Participant',
                'Remove Player',
                'Cancel',
                true
            );
            if (!confirmed) return;
            const [db, { ref, remove, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
            await remove(ref(db, `liveSessions/${activeRoomCode}/players/${pUid}`)).catch(() => {});
            await update(ref(db, `liveSessions/${activeRoomCode}/kicked`), {
                [pUid]: { kickedAt: Date.now(), nickname: kickedNickname }
            }).catch(() => {});
            showToast(`Removed ${kickedNickname} from lobby.`, {
                type: 'info',
                duration: 2200,
                group: 'live-moderation'
            });
            logAuditEvent('live_room_host_action', {
                action: 'kick_player',
                roomCode: activeRoomCode,
                kickedNickname
            }, { targetId: activeRoomCode, targetUid: pUid }).catch(() => {});
        };
    }

    const kickedListEl = document.getElementById('live-host-kicked-list');
    const unbanAllBtn = document.getElementById('live-host-unban-all-btn');
    if (kickedListEl) {
        kickedListEl.onclick = async (e) => {
            const btn = e.target.closest('.live-unban-player-btn');
            if (!btn || activeMode !== 'host' || !activeRoomCode) return;
            const pUid = btn.dataset.playerUid;
            const pName = btn.dataset.playerName || 'Player';
            if (!pUid) return;
            const [db, { ref, remove }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
            await remove(ref(db, `liveSessions/${activeRoomCode}/kicked/${pUid}`)).catch(() => {});
            showToast(`Allowed ${pName} to rejoin the lobby.`, {
                type: 'success',
                duration: 2200,
                group: 'live-moderation'
            });
        };
    }
    if (unbanAllBtn) {
        unbanAllBtn.onclick = async () => {
            if (activeMode !== 'host' || !activeRoomCode) return;
            const [db, { ref, remove }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
            await remove(ref(db, `liveSessions/${activeRoomCode}/kicked`)).catch(() => {});
            showToast('All removed players can now rejoin the lobby.', {
                type: 'success',
                duration: 2400,
                group: 'live-moderation'
            });
        };
    }

    if (startBtn) {
        startBtn.onclick = async () => {
            if (activeMode !== 'host' || !activeRoomCode || !latestRoomData) return;
            localSelfPacedStepIndex = -1;
            localSelfPacedStepStartedAt = 0;
            localSelfPacedPausedRemainingMs = null;
            selfPacedTimerAdvanceInFlight = false;
            lastRenderedAnswerKey = '';
            const [db, { ref, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
            const now = Date.now();
            const isSelfPaced = latestRoomData.pacingMode === 'self_paced';
            await update(ref(db, `liveSessions/${activeRoomCode}`), {
                status: isSelfPaced ? 'active' : 'question',
                currentQuestionIndex: 0,
                questionStartedAt: now,
                quizStartedAt: now,
                paused: false,
                pausedBy: null,
                remainingMsOnPause: null,
                ...buildRoomActivityPatch(now)
            });
            logAuditEvent('live_room_started', {
                roomCode: activeRoomCode,
                quizTitle: latestRoomData.quizTitle || 'Live Quiz',
                pacingMode: latestRoomData.pacingMode || 'wait',
                playerCount: Object.keys(latestRoomData.players || {}).length
            }, { targetId: activeRoomCode }).catch(() => {});
        };
    }

    if (pauseBtn) {
        pauseBtn.onclick = async () => {
            if (activeMode !== 'host' || !activeRoomCode || !latestRoomData) return;
            const prevPaused = Boolean(latestRoomData.paused);
            const nextPaused = !prevPaused;
            const prevText = pauseBtn.textContent;
            const durationSec = latestRoomData.timerMode === 'quiz'
                ? (Number(latestRoomData.quizTotalTimeSec) || 600)
                : (Number(latestRoomData.questionDurationSec) || 20);
            const totalMs = durationSec * 1000;

            // Optimistically update pause button & room state before RTDB write resolves
            latestRoomData.paused = nextPaused;
            pauseBtn.setAttribute('aria-pressed', String(nextPaused));
            if (pauseBtn.textContent && /(pause|resume)/i.test(pauseBtn.textContent)) {
                pauseBtn.textContent = nextPaused ? 'Resume' : 'Pause';
            }

            try {
                const [db, { ref, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
                if (nextPaused) {
                    const refStart = latestRoomData.timerMode === 'quiz'
                        ? (Number(latestRoomData.quizStartedAt) || Date.now())
                        : (Number(latestRoomData.questionStartedAt) || Date.now());
                    const remainingMs = Math.max(0, totalMs - Math.max(0, Date.now() - refStart));
                    await update(ref(db, `liveSessions/${activeRoomCode}`), {
                        paused: true,
                        pausedBy: 'host',
                        remainingMsOnPause: remainingMs,
                        ...buildRoomActivityPatch()
                    });
                } else {
                    const remMs = typeof latestRoomData.remainingMsOnPause === 'number'
                        ? latestRoomData.remainingMsOnPause
                        : totalMs;
                    const newStart = Date.now() - Math.max(0, totalMs - remMs);
                    await update(ref(db, `liveSessions/${activeRoomCode}`), {
                        paused: false,
                        pausedBy: null,
                        remainingMsOnPause: null,
                        ...(latestRoomData.timerMode === 'quiz'
                            ? { quizStartedAt: newStart }
                            : { questionStartedAt: newStart }),
                        ...buildRoomActivityPatch()
                    });
                }
            } catch (err) {
                console.warn('[LiveMultiplayer] Pause toggle failed (rolling back):', err);
                latestRoomData.paused = prevPaused;
                pauseBtn.setAttribute('aria-pressed', String(prevPaused));
                pauseBtn.textContent = prevText;
                showToast('Could not update pause state. Check your connection and try again.', {
                    type: 'error',
                    duration: 3000,
                    group: 'live-action-error'
                });
            }
        };
    }

    if (extendTimeBtn) {
        extendTimeBtn.onclick = async () => {
            if (activeMode !== 'host' || !activeRoomCode || !latestRoomData || latestRoomData.timerMode === 'none') return;
            const [db, { ref, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
            const patch = { ...buildRoomActivityPatch() };
            if (latestRoomData.timerMode === 'quiz') {
                patch.quizTotalTimeSec = (Number(latestRoomData.quizTotalTimeSec) || 600) + 10;
            } else {
                patch.questionDurationSec = (Number(latestRoomData.questionDurationSec) || 20) + 10;
            }
            if (latestRoomData.paused && typeof latestRoomData.remainingMsOnPause === 'number') {
                patch.remainingMsOnPause = latestRoomData.remainingMsOnPause + 10000;
            }
            await update(ref(db, `liveSessions/${activeRoomCode}`), patch);
            showToast('+10 seconds added!', {
                type: 'info',
                duration: 1500,
                group: 'live-timer-extend'
            });
        };
    }

    if (revealBtn) {
        revealBtn.onclick = async () => {
            if (activeMode !== 'host' || !latestRoomData) return;
            if (latestRoomData.pacingMode === 'self_paced') {
                const ok = await customConfirm(
                    'End this Live Quiz now and finalize all participants’ scores?',
                    'End Live Quiz?',
                    'End Quiz',
                    'Cancel',
                    false
                );
                if (!ok) return;
                await finalizeAllRemainingAnswersAsHost(latestRoomData);
            } else {
                await hostRevealCurrentQuestion();
            }
        };
    }

    if (leaderboardBtn) {
        leaderboardBtn.onclick = async () => {
            if (activeMode !== 'host' || !activeRoomCode) return;
            clearAutoAdvanceTimer();
            const [db, { ref, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
            await update(ref(db, `liveSessions/${activeRoomCode}`), {
                status: 'leaderboard',
                paused: false,
                pausedBy: null,
                ...buildRoomActivityPatch()
            });
        };
    }

    if (nextBtn) {
        nextBtn.onclick = async () => {
            if (activeMode !== 'host' || !activeRoomCode || !latestRoomData) return;
            clearAutoAdvanceTimer();
            const [db, { ref, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
            const nextIdx = (Number(latestRoomData.currentQuestionIndex) || 0) + 1;
            const totalQ = Number(latestRoomData.totalQuestions) || (latestRoomData.questionsPublic?.length || 0);
            if (nextIdx < totalQ) {
                const nowNext = Date.now();
                await update(ref(db, `liveSessions/${activeRoomCode}`), {
                    status: 'question',
                    currentQuestionIndex: nextIdx,
                    questionStartedAt: nowNext,
                    paused: false,
                    pausedBy: null,
                    remainingMsOnPause: null,
                    ...buildRoomActivityPatch(nowNext)
                });
            } else {
                await finalizeAllRemainingAnswersAsHost(latestRoomData);
            }
        };
    }

    if (exportCsvBtn) {
        exportCsvBtn.onclick = () => {
            if (!latestRoomData) return;
            const leaderboard = buildSortedLeaderboard(latestRoomData.players || {});
            const csv = buildLiveResultsCsv(latestRoomData, leaderboard);
            const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            const safeTitle = String(latestRoomData.quizTitle || 'live-quiz').replace(/[^a-z0-9_-]+/gi, '_');
            a.href = url;
            a.download = `${safeTitle}_${activeRoomCode || 'results'}.csv`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);
            showToast('Live results exported as CSV!', 2500, 'success');
            logAuditEvent('live_room_host_action', {
                action: 'export_csv',
                roomCode: activeRoomCode
            }, { targetId: activeRoomCode }).catch(() => {});
        };
    }

    if (retrySameRoomBtn) {
        retrySameRoomBtn.onclick = async () => {
            if (activeMode !== 'host' || !activeRoomCode || !latestRoomData) return;
            const quiz = state.quizHistory?.[lastHostedQuizKey] || null;
            showLoadingOverlay('Resetting Room...', 'Returning everyone to the lobby for a rematch...');
            try {
                const { sessionPatch, privateKeyPayload } = buildSameRoomResetPatch(latestRoomData, quiz);
                const [db, { ref, update, set }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
                await update(ref(db, `liveSessions/${activeRoomCode}`), sessionPatch);
                if (privateKeyPayload) {
                    await set(ref(db, `liveSessionKeys/${activeRoomCode}`), privateKeyPayload);
                }
                archivedFinishedRoomCode = null;
                hostPrivateKeyMap = privateKeyPayload ? privateKeyPayload.answers : null;
                localSelfPacedStepIndex = -1;
                localSelfPacedStepStartedAt = 0;
                localSelfPacedPausedRemainingMs = null;
                localSelfPacedSelections = {};
                expandedFinalParticipantUids = new Set();
                expandedFinalQuestionIndices = new Set();
                lastRenderedAnswerKey = '';
                showToast('Room reset! Everyone is back in the Lobby.', 3000, 'success');
            } catch (err) {
                await customAlert(escapeHtml(err?.message || 'Unable to reset room.'), 'Retry Error', 'OK');
            } finally {
                hideLoadingOverlay();
            }
        };
    }

    if (rematchBtn) {
        rematchBtn.onclick = async () => {
            if (activeMode !== 'host' || !activeRoomCode || !latestRoomData) {
                showToast('No active room is available to reuse.', 3000, 'warning');
                return;
            }
            if (!isLiveRoomReusable(latestRoomData, activeUid)) {
                rematchBtn.classList.add('hidden');
                rematchBtn.disabled = true;
                showToast('This room is closed or archived and cannot be reused.', 3000, 'warning');
                return;
            }
            await openReuseRoomSetupModal(
                { ...latestRoomData, roomCode: activeRoomCode },
                { quizKey: lastHostedQuizKey || latestRoomData.sourceQuizKey || latestRoomData.quizId || null }
            );
        };
    }

    if (hostEndDoneBtn) {
        hostEndDoneBtn.onclick = async () => {
            if (isLeavingLiveSession) return;
            isLeavingLiveSession = true;
            showLoadingOverlay('Closing Live Room...', 'Ending session and saving results...');
            try {
                isIntentionalSelfClose = true;
                await cleanupActiveLiveSession({ cancelHostRoom: true, deleteRoomNode: true });
                navigateToLiveHub({ forceCloudRefresh: true });
            } finally {
                isIntentionalSelfClose = false;
                isLeavingLiveSession = false;
                hideLoadingOverlay();
                forceResetScrollLock();
            }
        };
    }

    if (playerEndHomeBtn) {
        playerEndHomeBtn.onclick = async () => {
            if (isLeavingLiveSession) return;
            isLeavingLiveSession = true;
            showLoadingOverlay('Leaving Live Quiz...', 'Disconnecting from live session...');
            try {
                await cleanupActiveLiveSession({ cancelHostRoom: false });
                navigateToLiveHub({ forceCloudRefresh: true });
            } finally {
                isIntentionalSelfClose = false;
                isLeavingLiveSession = false;
                hideLoadingOverlay();
                forceResetScrollLock();
            }
        };
    }

    // Bind interactive answer clicks & submissions for BOTH player container AND host-as-player container
    ['live-player', 'live-host'].forEach((prefix) => {
        const answerArea = document.getElementById(`${prefix}-answer-area`);
        const submitBtn = document.getElementById(`${prefix}-submit-btn`);
        const nextSelfBtn = document.getElementById(`${prefix}-next-self-btn`);

        if (answerArea) {
            answerArea.onclick = async (e) => {
                const btn = e.target.closest('.live-actor-choice-btn');
                if (!btn || btn.disabled) return;
                await submitAnswerForActor(btn.dataset.choice);
            };
        }

        if (submitBtn) {
            submitBtn.onclick = async () => {
                const inputEl = document.getElementById(`${prefix}-text-answer`);
                if (!inputEl) return;
                const raw = String(inputEl.value || '').trim();
                if (!raw) {
                    showToast('Please enter an answer first.', 2000, 'warning');
                    return;
                }
                const actor = latestRoomData?.players?.[activeUid];
                const step = latestRoomData?.pacingMode === 'self_paced'
                    ? (Number(actor?.currentStep) || 0)
                    : (Number(latestRoomData?.currentQuestionIndex) || 0);
                const cIdx = getCanonicalQuestionIndex(latestRoomData, actor, step);
                const qType = String(latestRoomData?.questionsPublic?.[cIdx]?.type || '').toLowerCase();
                const choice = qType === 'enumeration'
                    ? raw.split(/[,|\n]/).map((s) => s.trim()).filter(Boolean)
                    : raw;
                resetQuizKeyboardOffset();
                await submitAnswerForActor(choice);
            };
        }

        if (nextSelfBtn) {
            nextSelfBtn.onclick = async () => {
                resetQuizKeyboardOffset();
                await advanceActorSelfPacedStep();
            };
        }
    });

    const hostFinishedPodiumEl = document.getElementById('live-host-podium');
    if (hostFinishedPodiumEl) {
        hostFinishedPodiumEl.onclick = (e) => {
            const toggleBtn = e.target.closest('.live-host-participant-toggle');
            if (!toggleBtn || !latestRoomData) return;
            const pUid = String(toggleBtn.dataset.playerUid || '');
            if (!pUid) return;
            if (expandedFinalParticipantUids.has(pUid)) {
                expandedFinalParticipantUids.delete(pUid);
            } else {
                expandedFinalParticipantUids.add(pUid);
            }
            const leaderboard = buildSortedLeaderboard(latestRoomData?.players || {});
            renderHostFinishedStandingsWithAnswers(hostFinishedPodiumEl, latestRoomData, leaderboard);
        };
    }

    const hostFinishedBreakdownListEl = document.getElementById('live-host-question-breakdown-list');
    if (hostFinishedBreakdownListEl) {
        hostFinishedBreakdownListEl.onclick = (e) => {
            const qBtn = e.target.closest('.live-host-question-toggle');
            if (!qBtn || !latestRoomData) return;
            const qIdx = Number(qBtn.dataset.questionIdx);
            if (!Number.isFinite(qIdx)) return;
            if (expandedFinalQuestionIndices.has(qIdx)) {
                expandedFinalQuestionIndices.delete(qIdx);
            } else {
                expandedFinalQuestionIndices.add(qIdx);
            }
            renderHostView(latestRoomData);
        };
    }

    if (!window.__nodalLiveOptionShortcutBound) {
        window.__nodalLiveOptionShortcutBound = true;
        document.addEventListener('keydown', (e) => {
            if (!e || e.isComposing || e.keyCode === 229) return;
            if (e.ctrlKey || e.metaKey || e.altKey) return;
            if (hasOpenModal()) return;
            const liveViewEl = document.getElementById('live-view');
            if (!liveViewEl || !liveViewEl.classList.contains('active')) return;

            const activeEl = document.activeElement;
            const isEditableEl = (el) => {
                if (!(el instanceof HTMLElement)) return false;
                const tag = el.tagName.toLowerCase();
                if (el.isContentEditable || tag === 'textarea' || tag === 'select') return true;
                if (tag === 'input' && !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image'].includes(String(el.type || 'text').toLowerCase())) return true;
                return false;
            };
            const targetEditable = e.target instanceof Element
                ? isEditableEl(e.target.closest('textarea, select, [contenteditable="true"], input'))
                : false;

            const isStepAdvanceKey = e.key === 'Enter' || e.key === ' ' || e.code === 'Space' || e.key === 'ArrowRight';

            // Host Reveal (Correct Answer) and Host Leaderboard keyboard advance
            if (isStepAdvanceKey && !e.repeat && !isEditableEl(activeEl) && !targetEditable) {
                const hostRevealEl = document.getElementById('live-host-reveal');
                const hostLeaderboardEl = document.getElementById('live-host-leaderboard');
                let targetAdvanceBtn = null;
                if (hostRevealEl && !hostRevealEl.classList.contains('hidden') && hostRevealEl.offsetParent !== null) {
                    targetAdvanceBtn = document.getElementById('live-host-to-leaderboard-btn');
                } else if (hostLeaderboardEl && !hostLeaderboardEl.classList.contains('hidden') && hostLeaderboardEl.offsetParent !== null) {
                    targetAdvanceBtn = document.getElementById('live-host-next-btn');
                }
                if (targetAdvanceBtn && !targetAdvanceBtn.classList.contains('hidden') && !targetAdvanceBtn.disabled && targetAdvanceBtn.offsetParent !== null) {
                    const isOtherInteractiveFocused = Boolean(
                        e.key !== 'ArrowRight' &&
                        activeEl instanceof HTMLElement &&
                        activeEl !== document.body &&
                        activeEl !== document.documentElement &&
                        activeEl !== targetAdvanceBtn &&
                        activeEl.closest('button, a[href], summary, [role="button"], input, select, textarea, [contenteditable="true"]')
                    );
                    if (!isOtherInteractiveFocused) {
                        e.preventDefault();
                        targetAdvanceBtn.click();
                        return;
                    }
                }
            }

            // Find active participant question card (player OR host-participating play wrap)
            const playerCard = document.getElementById('live-player-question-card');
            const hostPlayWrap = document.getElementById('live-host-player-play-wrap');
            let prefix = null;
            if (playerCard && !playerCard.classList.contains('hidden') && playerCard.offsetParent !== null) {
                prefix = 'live-player';
            } else if (hostPlayWrap && !hostPlayWrap.classList.contains('hidden') && hostPlayWrap.offsetParent !== null) {
                prefix = 'live-host';
            }
            if (!prefix) return;
            const areaEl = document.getElementById(`${prefix}-answer-area`);
            if (!areaEl) return;

            // Enter / Space to advance ("Next Question" / "Finish Quiz") after answer validation
            const isAdvanceKey = e.key === 'Enter' || e.key === ' ' || e.code === 'Space';
            if (isAdvanceKey && !e.repeat) {
                if (isEditableEl(activeEl) || targetEditable) return;
                const nextSelfBtn = document.getElementById(`${prefix}-next-self-btn`);
                const canAdvance = Boolean(
                    nextSelfBtn &&
                    !nextSelfBtn.classList.contains('hidden') &&
                    !nextSelfBtn.disabled &&
                    nextSelfBtn.offsetParent !== null
                );
                if (!canAdvance) return;
                const isNextBtnFocused = activeEl === nextSelfBtn;
                const isAnsweredOptionFocused = Boolean(
                    activeEl instanceof HTMLElement &&
                    areaEl.contains(activeEl) &&
                    activeEl.closest('.live-actor-choice-btn')
                );
                const isInteractiveControl = Boolean(
                    activeEl instanceof HTMLElement &&
                    activeEl !== document.body &&
                    activeEl !== document.documentElement &&
                    activeEl.closest('button, a[href], summary, [role="button"], input, select, textarea, [contenteditable="true"]')
                );
                if (isInteractiveControl && !isNextBtnFocused && !isAnsweredOptionFocused) return;
                e.preventDefault();
                nextSelfBtn.click();
                return;
            }

            let digit = null;
            if (typeof e.key === 'string' && /^[1-9]$/.test(e.key)) digit = Number(e.key);
            else if (typeof e.code === 'string' && /^Numpad[1-9]$/.test(e.code)) digit = Number(e.code.slice(-1));
            if (digit === null) return;
            if (isEditableEl(activeEl)) return;
            // Strict exclusion: never fire on enumeration / identification / free-text questions
            if (areaEl.querySelector(`#${prefix}-text-answer, input[type="text"], textarea`)) return;
            const optionBtns = Array.from(areaEl.querySelectorAll('.live-actor-choice-btn'));
            const idx = digit - 1;
            if (idx < 0 || idx >= optionBtns.length) return;
            const targetBtn = optionBtns[idx];
            if (!targetBtn || targetBtn.disabled) return;
            e.preventDefault();
            targetBtn.click();
        });
    }
}
