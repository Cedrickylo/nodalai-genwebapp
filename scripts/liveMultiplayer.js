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
import { isAppOnline, checkServerReachability } from './networkStatus.js';
import { playTone, resumeAudioContext } from './quizAudio.js';
import { generateQrSvg } from './liveQr.js';
import { logAuditEvent } from './auditLogger.js';
import { scheduleOptimisticDelete } from './deleteNotification.js';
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

export const LIVE_MODAL_HASHES = {
    picker: '#live-host-picker',
    setup: '#live-host-setup',
    join: '#live-join',
    hostStats: '#live-host-stats',
    myStats: '#live-my-stats',
    leaderboard: '#live-leaderboard',
    qr: '#live-qr'
};
const ALL_LIVE_MODAL_HASH_LIST = Object.values(LIVE_MODAL_HASHES);
let activeLiveStatsRecordContext = { kind: null, record: null, hostParentRecord: null };

let cachedRtdbModule = null;
let initialized = false;
let activeRoomCode = null;
let activeMode = null; // 'host' | 'player' | null
let activeUid = null;
let pendingHostQuizKey = null;
let lastHostedQuizKey = null;
let lastHostedOptions = null;
let hostSetupModalMode = 'create'; // 'create' | 'edit_lobby'
let hostSetupReturnOptionsKey = null;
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
let handledAdminEndForRoom = null;
let lastPreVerifiedRoom = null;
let lockedJoinRoomCode = null;
let allowIntentionalReload = false;
let handledDeepLinkJoin = false;
let pendingLiveHubForceRefresh = false;
let localSelfPacedSelections = {};
let cachedHubJoinedRecords = [];
let cachedHubHostedRecords = [];
let lastLiveActiveRooms = [];
const ACTIVE_LIVE_SESSION_STORAGE_KEY = 'nodal_active_live_session_v1';
export const LIVE_LIST_PAGE_SIZE = 10;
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
        rematchCount: (Number(room?.rematchCount) || 0) + 1,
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

function normalizeRtdbArray(val) {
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
        return {
            questionIndex: idx,
            prompt: String(q?.prompt || ''),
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
        topLeaderboard: leaderboard.slice(0, 50),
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

export function syncLiveOfflineOverlays({ refreshIfOnline = false } = {}) {
    const online = isAppOnline();
    const viewIds = ['live-hub-view', 'live-taken-view', 'live-hosted-view', 'live-view'];

    for (const viewId of viewIds) {
        const viewEl = document.getElementById(viewId);
        if (!viewEl) continue;
        const pageShell = viewEl.querySelector('.page-shell');
        const contentWrap = viewEl.querySelector('.live-offline-content-wrap');
        const overlayEl = viewEl.querySelector('.live-offline-overlay');
        if (pageShell) {
            pageShell.classList.toggle('live-offline-active', !online);
        }
        if (overlayEl) {
            overlayEl.classList.toggle('hidden', online);
        }
        if (contentWrap) {
            contentWrap.inert = !online;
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
    showView('live-hub');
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

export async function openHostLiveSetup(quizKey, { originView = null, originScrollY = null, fromOptionsMenu = false } = {}) {
    if (!isAppOnline()) {
        await customAlert('Live Quiz requires an active internet connection. Please reconnect and try again.', 'No Internet Connection', 'OK');
        return;
    }
    const gate = checkFeatureAccess('live_multiplayer_host');
    if (!gate.allowed) {
        await handleGateFailure(gate, () => openHostLiveSetup(quizKey, { originView, originScrollY, fromOptionsMenu }));
        return;
    }

    let quiz = state.quizHistory?.[quizKey];
    if (!quiz && quizKey && getActiveAuthProvider() === 'firebase' && state.currentUser?.uid && isAppOnline()) {
        showLoadingOverlay('Loading Quiz...', 'Fetching quiz from your library...');
        let loadFailed = false;
        try {
            const loaded = await firebaseAdapter.loadQuizzesByKeys(state.currentUser.uid, [quizKey]);
            const fetchedQuiz = loaded?.items?.[quizKey] || null;
            if (fetchedQuiz) {
                state.quizHistory = state.quizHistory || {};
                state.quizHistory[quizKey] = fetchedQuiz;
                quiz = fetchedQuiz;
            }
        } catch (err) {
            loadFailed = true;
            console.warn('[LiveQuiz] Failed to hydrate quiz on demand:', err);
        } finally {
            hideLoadingOverlay();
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

    pendingHostQuizKey = quizKey;
    hostSetupModalMode = 'create';
    hostSetupReturnOptionsKey = fromOptionsMenu ? quizKey : null;
    const modal = document.getElementById('live-host-setup-modal');
    const backBtn = document.getElementById('live-host-setup-back-btn');
    if (backBtn) {
        backBtn.classList.toggle('hidden', !Boolean(hostSetupReturnOptionsKey && hostSetupModalMode === 'create'));
    }
    const modalTitleEl = document.getElementById('live-host-setup-title');
    const modalSubmitEl = document.getElementById('live-host-setup-submit-btn');
    const titleEl = document.getElementById('live-host-setup-quiz-title');
    if (modalTitleEl) modalTitleEl.textContent = 'Host Live Quiz';
    if (modalSubmitEl) modalSubmitEl.textContent = 'Create Live Lobby';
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

export async function openJoinLiveModal(prefillCode = '', { validateRoomFirst = false, lockRoomCode = false } = {}) {
    deferTutorialPromptIfOpen();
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
    const setupModal = document.getElementById('live-host-setup-modal');
    if (setupModal && !setupModal.classList.contains('hidden') && targetHash !== LIVE_MODAL_HASHES.setup) {
        hostSetupReturnOptionsKey = null;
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
    const statsModal = document.getElementById('live-stats-modal');
    if (statsModal && !statsModal.classList.contains('hidden') && targetHash !== LIVE_MODAL_HASHES.hostStats && targetHash !== LIVE_MODAL_HASHES.myStats) {
        clearSubState(LIVE_MODAL_HASHES.hostStats);
        clearSubState(LIVE_MODAL_HASHES.myStats);
        queueClose(statsModal);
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
    if (targetHash === LIVE_MODAL_HASHES.hostStats && activeLiveStatsRecordContext.hostParentRecord) {
        openLiveStatsModal('hosted', activeLiveStatsRecordContext.hostParentRecord, { historyMode: 'none' });
        return true;
    }
    if (targetHash === LIVE_MODAL_HASHES.myStats && activeLiveStatsRecordContext.hostParentRecord?.hostPersonalStats) {
        openLiveStatsModal('joined', activeLiveStatsRecordContext.hostParentRecord.hostPersonalStats, { historyMode: 'none', hostParentRecord: activeLiveStatsRecordContext.hostParentRecord });
        return true;
    }
    if (targetHash === LIVE_MODAL_HASHES.hostStats || targetHash === LIVE_MODAL_HASHES.myStats || targetHash === LIVE_MODAL_HASHES.picker || targetHash === LIVE_MODAL_HASHES.setup || targetHash === LIVE_MODAL_HASHES.join || targetHash === LIVE_MODAL_HASHES.leaderboard || targetHash === LIVE_MODAL_HASHES.qr) {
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
        `<span class="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-gray-800/90 text-gray-200 border border-gray-600/70">${escapeHtml(label)}</span>`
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
            ? `<span class="text-xs font-semibold text-blue-300">${escapeHtml(progressText)}</span>`
            : `<span class="font-mono font-bold text-emerald-300">${p.score} pts</span>`;

        return `
            <div class="flex items-center justify-between gap-2 bg-gray-900/70 border ${isMe ? 'border-blue-500/60' : 'border-gray-700/70'} rounded-xl px-3.5 py-2.5 text-xs sm:text-sm">
                <div class="flex items-center gap-2.5 min-w-0">
                    <span class="w-6 text-center font-bold ${idx === 0 ? 'text-yellow-300' : idx === 1 ? 'text-gray-200' : idx === 2 ? 'text-amber-400' : 'text-gray-400'}">#${idx + 1}</span>
                    <span class="font-semibold text-white truncate">${escapeHtml(p.nickname)}${isMe ? ' (You)' : ''}</span>
                    ${p.isHost ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-purple-500/25 text-purple-200 border border-purple-500/40 shrink-0">Host</span>' : ''}
                    ${!hideScoresUntilFinish && p.streak > 1 ? `<span class="text-[10px] px-1.5 py-0.5 rounded-full bg-orange-500/20 text-orange-300 border border-orange-500/30 shrink-0">${p.streak}x</span>` : ''}
                </div>
                <div class="flex items-center gap-2 shrink-0">
                    ${!hideScoresUntilFinish ? `<span class="text-[11px] text-gray-400 hidden sm:inline">${escapeHtml(progressText)}</span>` : ''}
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
        const styles = [
            'border-yellow-500/60 bg-yellow-500/10 text-yellow-300',
            'border-gray-400/50 bg-gray-700/35 text-gray-200',
            'border-amber-600/50 bg-amber-600/10 text-amber-300'
        ];
        top3El.innerHTML = top3.map((p, idx) => `
            <div class="rounded-2xl border p-3.5 ${styles[idx] || styles[2]} space-y-1">
                <p class="text-xs font-extrabold uppercase tracking-wider">#${idx + 1} Place</p>
                <p class="text-sm font-bold text-white truncate">${escapeHtml(p.nickname)}${p.isHost ? ' (Host)' : ''}</p>
                <p class="font-mono text-sm font-extrabold text-emerald-300">${hideScores ? `${p.answeredCount} answered` : `${p.score} pts`}</p>
                ${!hideScores ? `<p class="text-[11px] text-gray-300">${p.accuracyPct}% acc • ${p.bestStreak}x streak</p>` : ''}
            </div>
        `).join('');
    }
    if (listEl) {
        listEl.innerHTML = leaderboard.slice(0, 20).map((p, idx) => `
            <div class="flex items-center justify-between gap-2 bg-gray-900/70 border ${p.uid === activeUid ? 'border-blue-500/60' : 'border-gray-700/70'} rounded-xl px-4 py-2.5 text-sm">
                <div class="flex items-center gap-2.5 min-w-0">
                    <span class="font-bold text-blue-300 w-6">#${idx + 1}</span>
                    <span class="font-semibold text-white truncate">${escapeHtml(p.nickname)}${p.uid === activeUid ? ' (You)' : ''}</span>
                    ${p.isHost ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-purple-500/25 text-purple-200 border border-purple-500/40 shrink-0">Host</span>' : ''}
                </div>
                <div class="flex items-center gap-3 shrink-0">
                    <span class="text-[11px] text-gray-400 hidden sm:inline">${p.accuracyPct}% acc • ${p.bestStreak}x</span>
                    <span class="font-mono font-bold text-emerald-300">${p.score} pts</span>
                </div>
            </div>
        `).join('');
    }
}

function renderSummaryReviewList(containerEl, wrapEl, room, uid) {
    if (!containerEl || !wrapEl) return;
    const questions = Array.isArray(room?.questionsPublic) ? room.questionsPublic : [];
    if (!questions.length || !uid) {
        wrapEl.classList.add('hidden');
        return;
    }

    const playerObj = room?.players?.[uid] || null;
    const html = questions.map((_, step) => {
        const canonicalIdx = getCanonicalQuestionIndex(room, playerObj, step);
        const q = questions[canonicalIdx] || {};
        const ans = room?.answers?.[canonicalIdx]?.[uid] || null;
        const rev = room?.revealedAnswer?.[canonicalIdx]
            || room?.revealedPerPlayer?.[step]?.[uid]
            || null;
        const expectedText = Array.isArray(rev?.correctAnswer)
            ? rev.correctAnswer.join(', ')
            : String(rev?.correctAnswer ?? '—');
        const userText = ans
            ? (Array.isArray(ans.choice) ? ans.choice.join(', ') : String(ans.choice))
            : 'No answer';
        const statusBadge = ans
            ? (ans.isCorrect
                ? '<span class="text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/35">Correct</span>'
                : '<span class="text-[10px] font-bold px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/35">Incorrect</span>')
            : '<span class="text-[10px] font-bold px-2 py-0.5 rounded bg-gray-700 text-gray-300">Skipped</span>';

        return `
            <div class="bg-gray-950/60 border border-gray-700/60 rounded-xl p-3 space-y-1.5 text-xs">
                <div class="flex items-start justify-between gap-2">
                    <p class="font-semibold text-white">Q${step + 1}. ${escapeHtml(q.prompt || '')}</p>
                    ${statusBadge}
                </div>
                <p class="text-gray-300">Your answer: <span class="text-white font-medium">${escapeHtml(userText)}</span></p>
                <p class="text-emerald-300">Official answer: <span class="font-semibold">${escapeHtml(expectedText)}</span></p>
                ${rev?.explanation ? `<p class="text-gray-400 text-[11px]">${escapeHtml(rev.explanation)}</p>` : ''}
            </div>
        `;
    }).join('');

    containerEl.innerHTML = html;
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
                <button type="button" ${btnDisabled ? 'disabled' : ''}
                    class="live-actor-choice-btn flex items-center gap-2 text-left p-3.5 rounded-xl border text-xs sm:text-sm font-semibold transition ${btnDisabled ? '' : 'cursor-pointer'} ${cls}"
                    data-actor-prefix="${prefix}" data-choice="${escapeHtml(optStr)}">
                    <span><span class="font-bold text-blue-300 mr-2">${String.fromCharCode(65 + idx)}.</span>${escapeHtml(optStr)}</span>
                    ${statusIconHtml}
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
            startBtn.disabled = leaderboard.length === 0;
            startBtn.classList.toggle('opacity-60', leaderboard.length === 0);
        }
        if (playersGrid) {
            if (!leaderboard.length) {
                playersGrid.innerHTML = '<div class="col-span-full text-center py-6 text-xs sm:text-sm text-gray-400">Waiting for participants to join with the room code or QR above...</div>';
            } else {
                playersGrid.innerHTML = leaderboard.map((p) => `
                    <div class="flex items-center justify-between gap-2 bg-gray-900/70 border ${p.isHost ? 'border-purple-500/45' : 'border-gray-700/70'} rounded-xl px-3 py-2 text-xs">
                        <div class="flex items-center gap-2 min-w-0">
                            <span class="w-2 h-2 rounded-full shrink-0 ${p.connected ? 'bg-emerald-400' : 'bg-gray-500'}" title="${p.connected ? 'Connected' : 'Offline'}" aria-hidden="true"></span><span class="sr-only">${p.connected ? 'Connected' : 'Offline'}</span>
                            <span class="font-semibold text-white truncate">${escapeHtml(p.nickname)}</span>
                            ${p.isHost ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-purple-500/25 text-purple-200 border border-purple-500/40 shrink-0">Host</span>' : ''}
                        </div>
                        ${p.isHost ? '' : `<button type="button" class="live-kick-player-btn text-red-300 hover:text-red-200 text-[11px] font-semibold bg-transparent border-0 cursor-pointer shrink-0" data-player-uid="${escapeHtml(p.uid)}">Remove</button>`}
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
                        <div class="flex items-center justify-between gap-2 bg-gray-950/60 border border-rose-500/30 rounded-xl px-3 py-2 text-xs">
                            <span class="font-semibold text-gray-200 truncate">${escapeHtml(displayName)}</span>
                            <button type="button" class="live-unban-player-btn text-emerald-300 hover:text-emerald-200 text-[11px] font-semibold bg-transparent border-0 cursor-pointer shrink-0" data-player-uid="${escapeHtml(kUid)}" data-player-name="${escapeHtml(displayName)}">Allow Rejoin</button>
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
                        <div class="bg-gray-950/60 border border-gray-700/60 rounded-xl px-3 py-2 space-y-1">
                            <div class="flex items-center justify-between text-xs">
                                <span class="font-semibold text-white truncate">${escapeHtml(p.nickname)}${p.isHost ? ' (Host)' : ''}</span>
                                <span class="text-gray-300">${done ? 'Finished' : `Q ${Math.min(totalQ, p.currentStep + 1)}/${totalQ}`} • <strong class="text-emerald-300">${p.score} pts</strong></span>
                            </div>
                            <div class="w-full h-1.5 bg-gray-800 rounded-full overflow-hidden">
                                <div class="h-full ${done ? 'bg-emerald-400' : 'bg-purple-500'}" style="width: ${pct}%"></div>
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
                    optionsPreview.innerHTML = '<div class="col-span-full text-xs text-purple-200 bg-purple-950/30 border border-purple-500/30 rounded-xl px-4 py-3">Random Per-Player mode is active. Results will grade individually on Reveal.</div>';
                } else {
                    const opts = Array.isArray(questionObj?.options) ? questionObj.options : [];
                    optionsPreview.innerHTML = opts.length > 0
                        ? opts.map((o, i) => `<div class="bg-gray-900/60 border border-gray-700/60 rounded-xl px-3.5 py-2.5 text-xs sm:text-sm text-gray-200"><span class="font-bold text-blue-300 mr-2">${String.fromCharCode(65 + i)}.</span>${escapeHtml(o)}</div>`).join('')
                        : `<div class="col-span-full text-xs text-gray-400 italic">Type: ${escapeHtml(questionObj?.type || 'open-ended')}</div>`;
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
                        personalOutcome.className = 'text-lg font-bold text-gray-300';
                    } else if (hostAns.isCorrect) {
                        personalOutcome.textContent = 'You got it right!';
                        personalOutcome.className = 'text-lg font-bold text-emerald-400';
                    } else {
                        personalOutcome.textContent = 'Incorrect';
                        personalOutcome.className = 'text-lg font-bold text-rose-400';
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
                            <div class="space-y-1">
                                <div class="flex items-center justify-between text-xs">
                                    <span class="font-medium ${item.isCorrect ? 'text-emerald-300 font-bold' : 'text-gray-200'} truncate pr-2">
                                        ${item.label}. ${escapeHtml(item.option)} ${item.isCorrect ? '✓' : ''}
                                    </span>
                                    <span class="font-mono text-gray-300 shrink-0">${item.count} (${item.percentage}%)</span>
                                </div>
                                <div class="w-full h-2 bg-gray-800 rounded-full overflow-hidden">
                                    <div class="h-full ${item.isCorrect ? 'bg-emerald-500' : 'bg-purple-500/80'}" style="width: ${item.percentage}%"></div>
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
        const qIdx = Number(room?.currentQuestionIndex) || 0;
        if (nextBtn) {
            nextBtn.textContent = (qIdx + 1 < totalQ) ? 'Next Question' : 'Finish Quiz & Save Report';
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

        renderPodiumAndStandings(top3El, podiumEl, leaderboard, false);

        const finishedQuestions = normalizeRtdbArray(room?.questionsPublic);
        if (breakdownDetails && breakdownList && finishedQuestions.length > 0) {
            breakdownDetails.classList.remove('hidden');
            breakdownList.innerHTML = finishedQuestions.map((q, idx) => {
                const ansList = Object.values(room?.answers?.[idx] || {}).filter((a) => typeof a?.isCorrect === 'boolean');
                const correctCnt = ansList.filter((a) => a.isCorrect).length;
                const accPct = ansList.length > 0 ? Math.round((correctCnt / ansList.length) * 100) : 0;
                return `
                    <div class="bg-gray-950/60 border border-gray-700/60 rounded-xl px-3 py-2 flex items-center justify-between gap-2 text-xs">
                        <span class="text-gray-200 truncate">Q${idx + 1}. ${escapeHtml(q.prompt)}</span>
                        <span class="font-mono font-bold ${accPct >= 60 ? 'text-emerald-300' : 'text-amber-300'} shrink-0">${correctCnt}/${ansList.length} (${accPct}%)</span>
                    </div>
                `;
            }).join('');
        }

        if (hostPlaying) {
            renderSummaryReviewList(reviewList, reviewWrap, room, activeUid);
        } else if (reviewWrap) {
            reviewWrap.classList.add('hidden');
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
                    outcomeEl.className = 'text-xl font-bold text-gray-300';
                } else if (myAnswer.isCorrect) {
                    outcomeEl.textContent = 'Correct!';
                    outcomeEl.className = 'text-xl font-bold text-emerald-400';
                } else {
                    outcomeEl.textContent = 'Incorrect';
                    outcomeEl.className = 'text-xl font-bold text-rose-400';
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
                : 'Quiz Completed!';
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

        const [db, { ref, set }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
        const payload = {
            choice,
            roundIndex: step,
            attemptNumber: nextAttempt,
            submittedAt: Date.now(),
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

async function startOrRematchSessionWithQuiz(quiz, options) {
    await loadFirebaseConfig();
    if (!isFirebaseConfigured()) {
        throw new Error('Live Multiplayer requires a configured cloud project.');
    }
    const user = await getCurrentUser();
    if (!user?.uid) throw new Error('Please sign in with a Nodal Account.');

    const roomCode = generateRoomCode(6);
    const { publicSession, privateKeyPayload } = buildLiveSessionPayloads(quiz, user, {
        ...(options || {}),
        sourceQuizKey: lastHostedQuizKey || options?.sourceQuizKey || null
    });

    const [db, { ref, set }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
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
}

function mergeLiveHistoryLists(localList = [], cloudList = []) {
    const map = new Map();
    [...(Array.isArray(cloudList) ? cloudList : []), ...(Array.isArray(localList) ? localList : [])].forEach((rec) => {
        if (!rec || typeof rec !== 'object') return;
        const id = String(rec.sessionId || rec.id || buildLiveTakeSessionId(rec.roomCode, rec.createdAt, rec.rematchCount));
        const prev = map.get(id);
        if (!prev || (Number(rec.endedAt) || 0) >= (Number(prev.endedAt) || 0)) {
            const merged = prev
                ? {
                    ...prev,
                    ...rec,
                    sessionId: id,
                    topLeaderboard: normalizeRtdbArray(rec.topLeaderboard).length > 0
                        ? normalizeRtdbArray(rec.topLeaderboard)
                        : normalizeRtdbArray(prev.topLeaderboard),
                    questionBreakdown: normalizeRtdbArray(rec.questionBreakdown).length > 0
                        ? normalizeRtdbArray(rec.questionBreakdown)
                        : normalizeRtdbArray(prev.questionBreakdown)
                }
                : { ...rec, sessionId: id };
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

function renderHostPickerQuizList(filterText = '') {
    const listEl = document.getElementById('live-picker-quiz-list');
    if (!listEl) return;
    const term = String(filterText || '').trim().toLowerCase();
    const entries = Object.entries(state.quizHistory || {})
        .filter(([, q]) => q && Array.isArray(q.questions) && q.questions.length > 0)
        .filter(([, q]) => !term || String(q.fileName || '').toLowerCase().includes(term))
        .sort((a, b) => (Number(b[1].timestamp) || 0) - (Number(a[1].timestamp) || 0));

    if (entries.length === 0) {
        listEl.innerHTML = `<div class="bg-gray-900/50 border border-gray-700/60 rounded-xl p-4 text-center text-xs text-gray-400">${term ? 'No saved quizzes match your search.' : 'No saved quizzes yet. Switch to Create / Upload New to make one!'}</div>`;
        return;
    }

    listEl.innerHTML = entries.map(([key, q]) => `
        <button type="button" class="live-picker-quiz-item w-full text-left bg-gray-900/75 hover:bg-gray-700/75 border border-gray-700/80 hover:border-purple-500/50 rounded-xl p-3 flex items-center justify-between gap-3 transition cursor-pointer" data-quiz-key="${escapeHtml(key)}">
            <div class="min-w-0">
                <p class="text-sm font-bold text-white truncate">${escapeHtml(q.fileName || 'Untitled Quiz')}</p>
                <p class="text-[11px] text-gray-400">${q.questions.length} questions • ${formatLiveSessionDate(q.timestamp)}</p>
            </div>
            <span class="px-2.5 py-1 rounded-lg bg-purple-600/25 text-purple-200 border border-purple-500/40 text-xs font-semibold shrink-0">Select</span>
        </button>
    `).join('');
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
    const savedTab = document.getElementById('live-picker-tab-saved');
    const createTab = document.getElementById('live-picker-tab-create');
    const savedPanel = document.getElementById('live-picker-panel-saved');
    const createPanel = document.getElementById('live-picker-panel-create');
    const searchInput = document.getElementById('live-picker-search-input');

    const activateTab = (tab) => {
        const isSaved = tab !== 'create';
        savedPanel?.classList.toggle('hidden', !isSaved);
        createPanel?.classList.toggle('hidden', isSaved);
        if (savedTab) {
            savedTab.className = `px-3.5 py-2 text-xs font-bold rounded-t-lg border-b-2 cursor-pointer ${isSaved ? 'border-purple-400 text-purple-200 bg-purple-500/10' : 'border-transparent text-gray-400 hover:text-gray-200'}`;
        }
        if (createTab) {
            createTab.className = `px-3.5 py-2 text-xs font-bold rounded-t-lg border-b-2 cursor-pointer ${!isSaved ? 'border-purple-400 text-purple-200 bg-purple-500/10' : 'border-transparent text-gray-400 hover:text-gray-200'}`;
        }
    };

    if (searchInput) searchInput.value = '';
    renderHostPickerQuizList('');
    activateTab(initialTab);
    if (modal) openLiveModalWithSubState(modal, LIVE_MODAL_HASHES.picker);
}

function downloadLiveRecordCsv(record) {
    if (!record) return;
    const csv = buildLiveResultsCsv(
        { quizTitle: record.quizTitle, totalQuestions: record.totalQuestions },
        Array.isArray(record.topLeaderboard) ? record.topLeaderboard : []
    );
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const safeTitle = String(record.quizTitle || 'live-quiz').replace(/[^a-z0-9_-]+/gi, '_');
    a.href = url;
    a.download = `${safeTitle}_${record.roomCode || 'results'}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('Live results exported as CSV!', 2500, 'success');
}

export function openLiveStatsModal(kind, record, options = {}) {
    const { historyMode = 'auto', hostParentRecord = null } = options;
    const modal = document.getElementById('live-stats-modal');
    const badgeEl = document.getElementById('live-stats-mode-badge');
    const titleEl = document.getElementById('live-stats-modal-title');
    const subEl = document.getElementById('live-stats-modal-subtitle');
    const bodyEl = document.getElementById('live-stats-modal-body');
    const footerEl = document.getElementById('live-stats-modal-footer');
    if (!modal || !record || !bodyEl || !footerEl) return;

    const isHostReport = kind === 'hosted';
    const targetHash = isHostReport ? LIVE_MODAL_HASHES.hostStats : LIVE_MODAL_HASHES.myStats;
    const currentActorUid = state.currentUser?.uid || activeUid || null;
    activeLiveStatsRecordContext = {
        kind,
        record,
        hostParentRecord: isHostReport ? record : hostParentRecord
    };

    if (badgeEl) {
        badgeEl.textContent = isHostReport ? 'Hosted Session Report' : 'My Live Quiz Statistics';
        badgeEl.className = `inline-block text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded border mb-1 ${
            isHostReport
                ? 'bg-purple-500/20 text-purple-300 border-purple-500/35'
                : 'bg-blue-500/20 text-blue-300 border-blue-500/35'
        }`;
    }
    if (titleEl) titleEl.textContent = record.quizTitle || 'Live Quiz';

    let poolRecords = [];
    if (isHostReport) {
        poolRecords = mergeLiveHistoryLists(
            hostedListState.items,
            cachedHubHostedRecords
        );
    } else {
        const hostPersonalTakes = [];
        const targetSeries = resolveLiveSeriesKey(record);
        mergeLiveHistoryLists(hostedListState.items, cachedHubHostedRecords).forEach((hr) => {
            if (hr?.hostPersonalStats && resolveLiveSeriesKey(hr) === targetSeries) {
                if (!currentActorUid || !hr.hostPersonalStats.participantUid || hr.hostPersonalStats.participantUid === currentActorUid) {
                    hostPersonalTakes.push(hr.hostPersonalStats);
                }
            }
        });
        poolRecords = mergeLiveHistoryLists(
            mergeLiveHistoryLists(takenListState.items, cachedHubJoinedRecords),
            hostPersonalTakes
        );
    }

    const bundle = buildLiveSeriesStatsBundle(poolRecords, record, {
        kind: isHostReport ? 'hosted' : 'joined',
        currentUid: currentActorUid
    });
    if (bundle.takes.length === 0) {
        showToast(
            isHostReport
                ? 'Host statistics are only available to the host of this session.'
                : 'Statistics are only available for live quiz takes you joined.',
            3500,
            'warning'
        );
        return;
    }
    const takes = bundle.takes;
    const hasMultiTakes = takes.length > 1;
    let activeSelection = hasMultiTakes ? 'all' : 0; // number (0..N-1) | 'all'

    const findMatchingHostReport = (refRec) => {
        const refSeries = resolveLiveSeriesKey(refRec || record);
        const hostedPool = mergeLiveHistoryLists(hostedListState.items, cachedHubHostedRecords);
        if (hostParentRecord && (!currentActorUid || !hostParentRecord.hostUid || String(hostParentRecord.hostUid) === String(currentActorUid))) {
            return hostParentRecord;
        }
        return hostedPool.find((hr) => (
            hr
            && hr.sessionId === refRec?.sessionId
            && (!currentActorUid || !hr.hostUid || String(hr.hostUid) === String(currentActorUid))
        )) || hostedPool.find((hr) => (
            hr
            && resolveLiveSeriesKey(hr) === refSeries
            && (!currentActorUid || !hr.hostUid || String(hr.hostUid) === String(currentActorUid))
        )) || null;
    };

    const findHostPersonalTarget = (preferredRec = null) => {
        if (preferredRec?.hostPersonalStats && typeof preferredRec.hostPersonalStats === 'object') {
            return { personal: preferredRec.hostPersonalStats, parent: preferredRec };
        }
        for (let i = takes.length - 1; i >= 0; i--) {
            if (takes[i]?.hostPersonalStats && typeof takes[i].hostPersonalStats === 'object') {
                return { personal: takes[i].hostPersonalStats, parent: takes[i] };
            }
        }
        return null;
    };

    const buildLeaderboardListHtml = (lb) => (Array.isArray(lb) && lb.length > 0)
        ? lb.map((p, idx) => `
            <div class="flex items-center justify-between gap-2 bg-gray-900/70 border border-gray-700/70 rounded-xl px-3.5 py-2 text-xs sm:text-sm">
                <div class="flex items-center gap-2 min-w-0">
                    <span class="font-bold text-amber-300 w-6">#${idx + 1}</span>
                    <span class="font-semibold text-white truncate">${escapeHtml(p.nickname || 'Player')}${p.isHost ? ' (Host)' : ''}</span>
                </div>
                <div class="flex items-center gap-3 shrink-0">
                    <span class="text-[11px] text-gray-400">${Number(p.accuracyPct) || 0}% • ${Number(p.bestStreak) || 0}x</span>
                    <span class="font-mono font-bold text-emerald-300">${Number(p.score) || 0} pts</span>
                </div>
            </div>
        `).join('')
        : '<p class="text-xs text-gray-400">No leaderboard entries recorded.</p>';

    const buildMultiTakeBannerHtml = () => {
        if (!hasMultiTakes) return '';
        const summaryCardsHtml = isHostReport
            ? `
                <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    <div class="bg-gray-950/65 border border-purple-500/25 rounded-xl p-2.5 text-center"><p class="text-[10px] uppercase text-gray-400">Total Takes</p><p class="text-base font-extrabold text-purple-300">${bundle.summary.totalTakes}</p></div>
                    <div class="bg-gray-950/65 border border-purple-500/25 rounded-xl p-2.5 text-center"><p class="text-[10px] uppercase text-gray-400">Avg Accuracy</p><p class="text-base font-extrabold text-emerald-300">${bundle.summary.avgClassAccuracyPct}%</p></div>
                    <div class="bg-gray-950/65 border border-purple-500/25 rounded-xl p-2.5 text-center"><p class="text-[10px] uppercase text-gray-400">Best Class</p><p class="text-base font-extrabold text-blue-300">${bundle.summary.bestClassAccuracyPct}%</p></div>
                    <div class="bg-gray-950/65 border border-purple-500/25 rounded-xl p-2.5 text-center"><p class="text-[10px] uppercase text-gray-400">High Score</p><p class="text-base font-extrabold text-amber-300">${bundle.summary.highestTopScore}</p></div>
                </div>
            `
            : `
                <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    <div class="bg-gray-950/65 border border-blue-500/25 rounded-xl p-2.5 text-center"><p class="text-[10px] uppercase text-gray-400">My Takes</p><p class="text-base font-extrabold text-blue-300">${bundle.summary.totalTakes}</p></div>
                    <div class="bg-gray-950/65 border border-blue-500/25 rounded-xl p-2.5 text-center"><p class="text-[10px] uppercase text-gray-400">Best Rank</p><p class="text-base font-extrabold text-amber-300">${bundle.summary.bestRank > 0 ? `#${bundle.summary.bestRank}` : '—'}</p></div>
                    <div class="bg-gray-950/65 border border-blue-500/25 rounded-xl p-2.5 text-center"><p class="text-[10px] uppercase text-gray-400">Best / Avg</p><p class="text-base font-extrabold text-emerald-300">${bundle.summary.bestAccuracyPct}% / ${bundle.summary.avgAccuracyPct}%</p></div>
                    <div class="bg-gray-950/65 border border-blue-500/25 rounded-xl p-2.5 text-center"><p class="text-[10px] uppercase text-gray-400">Best Score</p><p class="text-base font-extrabold text-purple-300">${bundle.summary.bestScore} pts</p></div>
                </div>
            `;

        const takePillsHtml = [
            `<button type="button" class="live-stats-take-tab px-2.5 py-1 rounded-lg text-xs font-bold border transition cursor-pointer ${
                activeSelection === 'all'
                    ? (isHostReport ? 'bg-purple-600 text-white border-purple-400' : 'bg-blue-600 text-white border-blue-400')
                    : 'bg-gray-900/70 hover:bg-gray-700/70 text-gray-300 border-gray-700'
            }" data-take-idx="all">All Takes (${takes.length})</button>`,
            ...takes.map((t, idx) => {
                const isSel = activeSelection === idx;
                const activeCls = isHostReport
                    ? 'bg-purple-600 text-white border-purple-400'
                    : 'bg-blue-600 text-white border-blue-400';
                return `<button type="button" class="live-stats-take-tab px-2.5 py-1 rounded-lg text-xs font-bold border transition cursor-pointer ${
                    isSel ? activeCls : 'bg-gray-900/70 hover:bg-gray-700/70 text-gray-300 border-gray-700'
                }" data-take-idx="${idx}" title="${escapeHtml(`Room ${t.roomCode || 'LIVE'} • ${formatLiveSessionDate(t.endedAt)}`)}">Take ${t.takeNumber}</button>`;
            })
        ].join('');

        return `
            <div class="bg-gray-900/55 border border-gray-700/75 rounded-xl p-3 space-y-2.5">
                <div class="flex items-center justify-between gap-2 flex-wrap">
                    <span class="text-[11px] font-bold uppercase tracking-wider ${isHostReport ? 'text-purple-300' : 'text-blue-300'}">Multi-Take Overview (${takes.length} Takes)</span>
                    <span class="text-[11px] text-gray-400">${activeSelection === 'all' ? 'Select a take below to inspect statistics' : (isHostReport ? 'Across hosted takes' : 'Your joined takes only')}</span>
                </div>
                ${summaryCardsHtml}
                <div class="flex flex-wrap gap-1.5 pt-1">${takePillsHtml}</div>
            </div>
        `;
    };

    const renderStatsContent = () => {
        const multiHeaderHtml = buildMultiTakeBannerHtml();

        if (hasMultiTakes && activeSelection === 'all') {
            if (subEl) subEl.textContent = `All ${takes.length} Takes • ${takes[0]?.totalQuestions || record.totalQuestions || 0} questions`;
            const timelineHtml = [...takes].reverse().map((t, revIdx) => {
                const realIdx = takes.length - 1 - revIdx;
                if (isHostReport) {
                    return `
                        <div class="bg-gray-900/70 border border-gray-700/70 rounded-xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                            <div class="min-w-0 space-y-0.5">
                                <div class="flex flex-wrap items-center gap-2">
                                    <span class="text-xs font-bold px-2 py-0.5 rounded bg-purple-500/20 text-purple-200 border border-purple-500/35">Take ${t.takeNumber}</span>
                                    <span class="text-xs font-mono text-gray-300">Room ${escapeHtml(t.roomCode || '------')}</span>
                                    <span class="text-[11px] text-gray-400">${formatLiveSessionDate(t.endedAt)}</span>
                                </div>
                                <p class="text-xs text-gray-300">${Number(t.playerCount) || 0} participant${Number(t.playerCount) === 1 ? '' : 's'} • Class Accuracy: <strong class="text-emerald-300">${Number(t.classAccuracyPct) || 0}%</strong> • Top Score: <strong class="text-amber-300">${Number(t.topScore) || 0}</strong></p>
                            </div>
                            <div class="flex items-center gap-2 shrink-0">
                                <button type="button" class="live-stats-open-take-btn px-3 py-1.5 rounded-lg bg-purple-600/25 hover:bg-purple-600/40 text-purple-200 border border-purple-500/40 text-xs font-bold transition shrink-0 cursor-pointer" data-take-idx="${realIdx}">View Take ${t.takeNumber}</button>
                                <button type="button" class="live-stats-delete-take-btn px-2.5 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/30 text-rose-300 hover:text-rose-200 border border-rose-500/35 text-xs font-bold transition shrink-0 cursor-pointer" data-take-idx="${realIdx}" title="Delete Take ${t.takeNumber}" aria-label="Delete Take ${t.takeNumber}">Delete</button>
                            </div>
                        </div>
                    `;
                }
                return `
                    <div class="bg-gray-900/70 border border-gray-700/70 rounded-xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                        <div class="min-w-0 space-y-0.5">
                            <div class="flex flex-wrap items-center gap-2">
                                <span class="text-xs font-bold px-2 py-0.5 rounded bg-blue-500/20 text-blue-200 border border-blue-500/35">Take ${t.takeNumber}</span>
                                <span class="text-xs font-mono text-gray-300">Room ${escapeHtml(t.roomCode || '------')}</span>
                                <span class="text-xs font-bold text-amber-300">${t.rank > 0 ? `#${t.rank} of ${t.playerCount || t.rank}` : 'Completed'}</span>
                                <span class="text-[11px] text-gray-400">${formatLiveSessionDate(t.endedAt)}</span>
                            </div>
                            <p class="text-xs text-gray-300">Score: <strong class="text-emerald-300">${Number(t.score) || 0} pts</strong> • Accuracy: <strong>${Number(t.accuracyPct) || 0}%</strong> • Best Streak: <strong>${Number(t.bestStreak) || 0}x</strong></p>
                        </div>
                        <button type="button" class="live-stats-open-take-btn px-3 py-1.5 rounded-lg bg-blue-600/25 hover:bg-blue-600/40 text-blue-200 border border-blue-500/40 text-xs font-bold transition shrink-0 cursor-pointer" data-take-idx="${realIdx}">Inspect Take ${t.takeNumber}</button>
                    </div>
                `;
            }).join('');

            bodyEl.innerHTML = `
                ${multiHeaderHtml}
                <div class="space-y-2">
                    <h4 class="text-xs font-bold uppercase tracking-wider text-gray-300">Which take would you like to view?</h4>
                    <div class="space-y-2">${timelineHtml}</div>
                </div>
            `;

            const latestRec = takes[takes.length - 1] || record;
            const canHostAgain = isHostReport && canHostQuizAgain(latestRec.sourceQuizKey);
            const hostPersonalMatch = isHostReport ? findHostPersonalTarget(latestRec) : null;
            const hostReportMatch = !isHostReport ? findMatchingHostReport(latestRec) : null;
            const isExplicitOtherHost = Boolean(
                currentActorUid
                && latestRec.hostUid
                && String(latestRec.hostUid) !== String(currentActorUid)
            );
            const isOwnerHost = !isHostReport && Boolean(
                currentActorUid
                && hostReportMatch
                && !isExplicitOtherHost
                && (
                    !hostReportMatch.hostUid
                    || String(hostReportMatch.hostUid) === String(currentActorUid)
                )
            );
            footerEl.innerHTML = `
                ${isHostReport ? `<button id="live-stats-delete-all-hosted-btn" type="button" class="px-3.5 py-2 rounded-xl bg-rose-500/15 hover:bg-rose-500/30 text-rose-300 hover:text-rose-200 border border-rose-500/35 text-xs font-bold transition cursor-pointer">Delete All Takes</button>` : ''}
                ${canHostAgain ? `<button id="live-stats-host-again-btn" type="button" class="px-3.5 py-2 rounded-xl bg-purple-600 hover:bg-purple-500 text-white text-xs font-bold transition cursor-pointer">Host Again</button>` : ''}
                ${(isHostReport && hostPersonalMatch) ? `<button id="live-stats-view-my-stats-btn" type="button" class="px-3.5 py-2 rounded-xl bg-emerald-600/25 hover:bg-emerald-600/40 text-emerald-200 border border-emerald-500/40 text-xs font-bold transition cursor-pointer">My Statistics</button>` : ''}
                ${(!isHostReport && isOwnerHost && hostReportMatch) ? `<button id="live-stats-view-host-stats-btn" type="button" class="px-3.5 py-2 rounded-xl bg-purple-600/25 hover:bg-purple-600/40 text-purple-200 border border-purple-500/40 text-xs font-bold transition cursor-pointer">Host Statistics</button>` : ''}
                <button id="live-stats-done-btn" type="button" class="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold transition cursor-pointer">Close</button>
            `;
            footerEl.querySelector('#live-stats-delete-all-hosted-btn')?.addEventListener('click', async () => {
                await optimisticDeleteHostedLiveReports(takes, {
                    onBeforeBackground: () => {
                        closeLiveModalWithSubState(modal, [LIVE_MODAL_HASHES.hostStats, LIVE_MODAL_HASHES.myStats]);
                    }
                });
            });
            bodyEl.querySelectorAll('.live-stats-delete-take-btn').forEach((delBtn) => {
                delBtn.addEventListener('click', async () => {
                    const idx = Math.max(0, Number(delBtn.dataset.takeIdx) || 0);
                    const targetTake = takes[idx];
                    if (!targetTake) return;
                    const remaining = takes.filter((t) => t.sessionId !== targetTake.sessionId);
                    await optimisticDeleteHostedLiveReports([targetTake], {
                        onBeforeBackground: () => {
                            if (remaining.length === 0) {
                                closeLiveModalWithSubState(modal, [LIVE_MODAL_HASHES.hostStats, LIVE_MODAL_HASHES.myStats]);
                            } else {
                                openLiveStatsModal('hosted', remaining[remaining.length - 1], { historyMode: 'none' });
                            }
                        }
                    });
                });
            });
            footerEl.querySelector('#live-stats-view-my-stats-btn')?.addEventListener('click', () => {
                if (hostPersonalMatch?.personal) {
                    openLiveStatsModal('joined', hostPersonalMatch.personal, { historyMode: 'replace', hostParentRecord: hostPersonalMatch.parent });
                }
            });
            footerEl.querySelector('#live-stats-view-host-stats-btn')?.addEventListener('click', () => {
                if (hostReportMatch) {
                    openLiveStatsModal('hosted', hostReportMatch, { historyMode: 'replace' });
                }
            });
            footerEl.querySelector('#live-stats-host-again-btn')?.addEventListener('click', async () => {
                closeLiveModalWithSubState(modal, [LIVE_MODAL_HASHES.hostStats, LIVE_MODAL_HASHES.myStats], { skipHistoryBack: true });
                await openHostLiveSetup(latestRec.sourceQuizKey);
            });
            footerEl.querySelector('#live-stats-done-btn')?.addEventListener('click', () => closeLiveModalWithSubState(modal, [LIVE_MODAL_HASHES.hostStats, LIVE_MODAL_HASHES.myStats]));
        } else {
            const currentRec = takes[Math.max(0, Math.min(takes.length - 1, Number(activeSelection) || 0))] || record;
            const takePrefix = hasMultiTakes ? `Take ${currentRec.takeNumber} of ${takes.length} • ` : '';
            if (subEl) subEl.textContent = `${takePrefix}Room ${currentRec.roomCode || '------'} • ${formatLiveSessionDate(currentRec.endedAt)} • ${currentRec.totalQuestions || 0} questions`;

            const lb = normalizeRtdbArray(currentRec.topLeaderboard);
            const lbHtml = buildLeaderboardListHtml(lb);

            if (isHostReport) {
                const breakdown = normalizeRtdbArray(currentRec.questionBreakdown);
                const breakdownHtml = breakdown.length > 0
                    ? breakdown.map((q, idx) => `
                        <div class="bg-gray-950/60 border border-gray-700/60 rounded-xl px-3 py-2 flex items-center justify-between gap-2 text-xs">
                            <span class="text-gray-200 truncate">Q${idx + 1}. ${escapeHtml(q.prompt || '')}</span>
                            <span class="font-mono font-bold ${(Number(q.accuracyPct) || 0) >= 60 ? 'text-emerald-300' : 'text-amber-300'} shrink-0">${Number(q.correctCount) || 0}/${Number(q.totalCount) || 0} (${Number(q.accuracyPct) || 0}%)</span>
                        </div>
                    `).join('')
                    : '<p class="text-xs text-gray-400">Question breakdown unavailable for this older session.</p>';

                bodyEl.innerHTML = `
                    ${multiHeaderHtml}
                    <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                        <div class="bg-gray-900/70 border border-gray-700 rounded-xl p-3 text-center"><p class="text-[10px] uppercase text-gray-400">Participants</p><p class="text-lg font-extrabold text-white">${Number(currentRec.playerCount) || lb.length}</p></div>
                        <div class="bg-gray-900/70 border border-gray-700 rounded-xl p-3 text-center"><p class="text-[10px] uppercase text-gray-400">Class Accuracy</p><p class="text-lg font-extrabold text-emerald-300">${Number(currentRec.classAccuracyPct) || 0}%</p></div>
                        <div class="bg-gray-900/70 border border-gray-700 rounded-xl p-3 text-center"><p class="text-[10px] uppercase text-gray-400">Top Score</p><p class="text-lg font-extrabold text-amber-300">${Number(currentRec.topScore || lb[0]?.score) || 0}</p></div>
                        <div class="bg-gray-900/70 border border-gray-700 rounded-xl p-3 text-center"><p class="text-[10px] uppercase text-gray-400">Questions</p><p class="text-lg font-extrabold text-purple-300">${Number(currentRec.totalQuestions) || breakdown.length || 0}</p></div>
                    </div>
                    <div class="space-y-2">
                        <h4 class="text-xs font-bold uppercase tracking-wider text-gray-300">Final Standings</h4>
                        <div class="space-y-2">${lbHtml}</div>
                    </div>
                    <details class="live-collapsible bg-gray-900/55 border border-gray-700/70 rounded-xl overflow-hidden">
                        <summary class="px-4 py-3 flex items-center justify-between gap-2 text-xs font-bold uppercase tracking-wider text-gray-200 cursor-pointer hover:bg-gray-800/60 transition">
                            <span>Question Accuracy Breakdown</span>
                            <svg class="live-collapsible-chevron w-4 h-4 text-gray-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"></polyline></svg>
                        </summary>
                        <div class="p-3 pt-1 space-y-2 border-t border-gray-700/60">${breakdownHtml}</div>
                    </details>
                `;

                const canHostAgain = canHostQuizAgain(currentRec.sourceQuizKey);
                const hasHostPersonal = Boolean(currentRec.hostPersonalStats && typeof currentRec.hostPersonalStats === 'object');
                footerEl.innerHTML = `
                    <button id="live-stats-delete-hosted-btn" type="button" class="px-3.5 py-2 rounded-xl bg-rose-500/15 hover:bg-rose-500/30 text-rose-300 hover:text-rose-200 border border-rose-500/35 text-xs font-bold transition cursor-pointer">${hasMultiTakes ? 'Delete Take' : 'Delete Report'}</button>
                    ${canHostAgain ? `<button id="live-stats-host-again-btn" type="button" class="px-3.5 py-2 rounded-xl bg-purple-600 hover:bg-purple-500 text-white text-xs font-bold transition cursor-pointer">Host Again</button>` : ''}
                    <button id="live-stats-export-csv-btn" type="button" class="px-3.5 py-2 rounded-xl bg-gray-700 hover:bg-gray-600 text-white text-xs font-bold transition cursor-pointer">Export CSV</button>
                    ${hasHostPersonal ? `<button id="live-stats-view-my-stats-btn" type="button" class="px-3.5 py-2 rounded-xl bg-emerald-600/25 hover:bg-emerald-600/40 text-emerald-200 border border-emerald-500/40 text-xs font-bold transition cursor-pointer">My Statistics</button>` : ''}
                    <button id="live-stats-done-btn" type="button" class="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold transition cursor-pointer">Close</button>
                `;
                footerEl.querySelector('#live-stats-delete-hosted-btn')?.addEventListener('click', async () => {
                    const remaining = takes.filter((t) => t.sessionId !== currentRec.sessionId);
                    await optimisticDeleteHostedLiveReports([currentRec], {
                        onBeforeBackground: () => {
                            if (remaining.length === 0) {
                                closeLiveModalWithSubState(modal, [LIVE_MODAL_HASHES.hostStats, LIVE_MODAL_HASHES.myStats]);
                            } else {
                                openLiveStatsModal('hosted', remaining[remaining.length - 1], { historyMode: 'none' });
                            }
                        }
                    });
                });
                footerEl.querySelector('#live-stats-export-csv-btn')?.addEventListener('click', () => downloadLiveRecordCsv(currentRec));
                footerEl.querySelector('#live-stats-view-my-stats-btn')?.addEventListener('click', () => {
                    openLiveStatsModal('joined', currentRec.hostPersonalStats, { historyMode: 'replace', hostParentRecord: currentRec });
                });
                footerEl.querySelector('#live-stats-host-again-btn')?.addEventListener('click', async () => {
                    closeLiveModalWithSubState(modal, [LIVE_MODAL_HASHES.hostStats, LIVE_MODAL_HASHES.myStats], { skipHistoryBack: true });
                    await openHostLiveSetup(currentRec.sourceQuizKey);
                });
                footerEl.querySelector('#live-stats-done-btn')?.addEventListener('click', () => closeLiveModalWithSubState(modal, [LIVE_MODAL_HASHES.hostStats, LIVE_MODAL_HASHES.myStats]));
            } else {
                const reviewList = Array.isArray(currentRec.answerReview) ? currentRec.answerReview : [];
                const reviewHtml = reviewList.length > 0
                    ? reviewList.map((item) => {
                        const badge = item.isCorrect === true
                            ? '<span class="text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/35">Correct</span>'
                            : (item.isCorrect === false
                                ? '<span class="text-[10px] font-bold px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/35">Incorrect</span>'
                                : '<span class="text-[10px] font-bold px-2 py-0.5 rounded bg-gray-700 text-gray-300">Skipped</span>');
                        return `
                            <div class="bg-gray-950/60 border border-gray-700/60 rounded-xl p-3 space-y-1 text-xs">
                                <div class="flex items-start justify-between gap-2">
                                    <p class="font-semibold text-white">Q${item.step}. ${escapeHtml(item.prompt || '')}</p>
                                    ${badge}
                                </div>
                                <p class="text-gray-300">Your answer: <span class="text-white font-medium">${escapeHtml(item.userChoice || 'No answer')}</span></p>
                                <p class="text-emerald-300">Official answer: <span class="font-semibold">${escapeHtml(item.correctAnswer || '—')}</span></p>
                                ${item.explanation ? `<p class="text-gray-400 text-[11px]">${escapeHtml(item.explanation)}</p>` : ''}
                            </div>
                        `;
                    }).join('')
                    : '<p class="text-xs text-gray-400">Detailed question review unavailable for this session.</p>';

                bodyEl.innerHTML = `
                    ${multiHeaderHtml}
                    <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                        <div class="bg-gray-900/70 border border-gray-700 rounded-xl p-3 text-center"><p class="text-[10px] uppercase text-gray-400">Final Rank</p><p class="text-lg font-extrabold text-amber-300">${currentRec.rank > 0 ? `#${currentRec.rank} / ${currentRec.playerCount || currentRec.rank}` : '—'}</p></div>
                        <div class="bg-gray-900/70 border border-gray-700 rounded-xl p-3 text-center"><p class="text-[10px] uppercase text-gray-400">Score</p><p class="text-lg font-extrabold text-emerald-300">${Number(currentRec.score) || 0} pts</p></div>
                        <div class="bg-gray-900/70 border border-gray-700 rounded-xl p-3 text-center"><p class="text-[10px] uppercase text-gray-400">Accuracy</p><p class="text-lg font-extrabold text-blue-300">${Number(currentRec.accuracyPct) || 0}%</p></div>
                        <div class="bg-gray-900/70 border border-gray-700 rounded-xl p-3 text-center"><p class="text-[10px] uppercase text-gray-400">Best Streak</p><p class="text-lg font-extrabold text-purple-300">${Number(currentRec.bestStreak) || 0}x</p></div>
                    </div>
                    <div class="space-y-2">
                        <h4 class="text-xs font-bold uppercase tracking-wider text-gray-300">Top Standings Snapshot</h4>
                        <div class="space-y-2">${lbHtml}</div>
                    </div>
                    <details class="live-collapsible bg-gray-900/55 border border-gray-700/70 rounded-xl overflow-hidden">
                        <summary class="px-4 py-3 flex items-center justify-between gap-2 text-xs font-bold uppercase tracking-wider text-gray-200 cursor-pointer hover:bg-gray-800/60 transition">
                            <span>Review Your Answers</span>
                            <svg class="live-collapsible-chevron w-4 h-4 text-gray-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"></polyline></svg>
                        </summary>
                        <div class="p-3 pt-1 space-y-2 border-t border-gray-700/60">${reviewHtml}</div>
                    </details>
                `;

                const matchingHostRec = findMatchingHostReport(currentRec);
                const isExplicitOtherHost = Boolean(
                    currentActorUid
                    && currentRec.hostUid
                    && String(currentRec.hostUid) !== String(currentActorUid)
                );
                const canShowHostStatsSwitch = Boolean(
                    currentActorUid
                    && matchingHostRec
                    && !isExplicitOtherHost
                    && (
                        !matchingHostRec.hostUid
                        || String(matchingHostRec.hostUid) === String(currentActorUid)
                    )
                );
                footerEl.innerHTML = `
                    ${canShowHostStatsSwitch ? `<button id="live-stats-view-host-stats-btn" type="button" class="px-3.5 py-2 rounded-xl bg-purple-600/25 hover:bg-purple-600/40 text-purple-200 border border-purple-500/40 text-xs font-bold transition cursor-pointer">Host Statistics</button>` : ''}
                    <button id="live-stats-done-btn" type="button" class="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold transition cursor-pointer">Close</button>
                `;
                footerEl.querySelector('#live-stats-view-host-stats-btn')?.addEventListener('click', () => {
                    if (matchingHostRec) {
                        openLiveStatsModal('hosted', matchingHostRec, { historyMode: 'replace' });
                    }
                });
                footerEl.querySelector('#live-stats-done-btn')?.addEventListener('click', () => closeLiveModalWithSubState(modal, [LIVE_MODAL_HASHES.myStats, LIVE_MODAL_HASHES.hostStats]));
            }
        }

        bodyEl.querySelectorAll('.live-stats-take-tab, .live-stats-open-take-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                const rawVal = btn.dataset.takeIdx;
                activeSelection = rawVal === 'all' ? 'all' : Math.max(0, Number(rawVal) || 0);
                renderStatsContent();
            });
        });
    };

    renderStatsContent();

    if (historyMode === 'none') {
        if (modal.classList.contains('hidden')) openModalWithAnimation(modal);
    } else if (historyMode === 'push') {
        openLiveModalWithSubState(modal, targetHash, { replace: false });
    } else {
        const alreadyInStats = window.location.hash === LIVE_MODAL_HASHES.hostStats || window.location.hash === LIVE_MODAL_HASHES.myStats;
        openLiveModalWithSubState(modal, targetHash, { replace: alreadyInStats });
    }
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
        ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
        : (displayRank === 2
            ? 'bg-gray-500/25 text-gray-200 border-gray-400/40'
            : 'bg-blue-500/20 text-blue-200 border-blue-500/35');
    const takePill = takeCount > 1
        ? `<span class="text-[11px] font-bold px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/35">${takeCount} takes</span>`
        : '';
    const metricsText = takeCount > 1
        ? `Best: <strong class="text-emerald-300">${Number(rec._bestScore ?? rec.score) || 0} pts</strong> • Avg Accuracy: <strong>${Number(rec._avgAccuracyPct ?? rec.accuracyPct) || 0}%</strong>`
        : `Score: <strong class="text-emerald-300">${Number(rec.score) || 0} pts</strong> • Accuracy: <strong>${Number(rec.accuracyPct) || 0}%</strong> (${Number(rec.correctCount) || 0}/${Number(rec.answeredCount || rec.totalQuestions) || 0})`;
    return `
        <div class="quiz-marquee-card live-session-card bg-gray-900/70 border border-gray-700/70 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3" data-series-key="${escapeHtml(seriesKey)}">
            <div class="min-w-0 flex-1 space-y-1">
                <div class="flex flex-wrap items-center gap-2">
                    <span class="text-xs font-mono font-bold px-2 py-0.5 rounded bg-purple-500/20 text-purple-200 border border-purple-500/35">${escapeHtml(rec.roomCode || 'LIVE')}</span>
                    <span class="text-xs font-bold px-2 py-0.5 rounded border ${rankBadgeCls}">${displayRank > 0 ? `#${displayRank} of ${rec.playerCount || displayRank}` : 'Completed'}</span>
                    ${takePill}
                    <span class="text-[11px] text-gray-400">${formatLiveSessionDate(rec.endedAt)}</span>
                </div>
                <div class="quiz-marquee-wrapper text-sm sm:text-base font-bold text-white" title="${escapeHtml(rec.quizTitle || 'Live Quiz')}">
                    <div class="quiz-marquee-track">
                        <span class="quiz-marquee-text">${escapeHtml(rec.quizTitle || 'Live Quiz')}</span>
                    </div>
                </div>
                <div class="quiz-marquee-wrapper text-xs text-gray-300">
                    <div class="quiz-marquee-track">
                        <span class="quiz-marquee-text">${metricsText}</span>
                    </div>
                </div>
            </div>
            <div class="live-session-card-actions flex flex-wrap items-center gap-2 shrink-0">
                <button type="button" class="live-hub-my-stats-btn px-3.5 py-2 rounded-xl text-xs font-bold shrink-0 cursor-pointer inline-flex items-center justify-center" data-session-id="${escapeHtml(rec.sessionId)}" data-series-key="${escapeHtml(seriesKey)}" aria-label="My Statistics" title="My Statistics">Statistics</button>
            </div>
        </div>
    `;
}

function canHostQuizAgain(sourceQuizKey, quizHistoryMap = state.quizHistory) {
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
        ? `<span class="text-[11px] font-bold px-2 py-0.5 rounded bg-purple-500/20 text-purple-200 border border-purple-500/35">${takeCount} takes</span>`
        : '';
    const accuracyDisplay = takeCount > 1 && typeof rec._avgClassAccuracyPct === 'number'
        ? `Avg Accuracy: <strong class="text-emerald-300">${rec._avgClassAccuracyPct}%</strong> • ${Number(rec.totalQuestions) || 0} questions`
        : `Class Accuracy: <strong class="text-emerald-300">${Number(rec.classAccuracyPct) || 0}%</strong> • ${Number(rec.totalQuestions) || 0} questions`;
    return `
        <div class="quiz-marquee-card live-session-card bg-gray-900/70 border border-gray-700/70 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3" data-series-key="${escapeHtml(seriesKey)}">
            <div class="min-w-0 flex-1 space-y-1">
                <div class="flex flex-wrap items-center gap-2">
                    <span class="text-xs font-mono font-bold px-2 py-0.5 rounded bg-purple-500/20 text-purple-200 border border-purple-500/35">${escapeHtml(rec.roomCode || 'HOST')}</span>
                    <span class="text-xs font-semibold px-2 py-0.5 rounded bg-gray-800 text-gray-300 border border-gray-700">${Number(rec.playerCount) || 0} participant${Number(rec.playerCount) === 1 ? '' : 's'}</span>
                    ${takePill}
                    <span class="text-[11px] text-gray-400">${formatLiveSessionDate(rec.endedAt)}</span>
                </div>
                <div class="quiz-marquee-wrapper text-sm sm:text-base font-bold text-white" title="${escapeHtml(rec.quizTitle || 'Live Quiz')}">
                    <div class="quiz-marquee-track">
                        <span class="quiz-marquee-text">${escapeHtml(rec.quizTitle || 'Live Quiz')}</span>
                    </div>
                </div>
                <div class="quiz-marquee-wrapper text-xs text-gray-300">
                    <div class="quiz-marquee-track">
                        <span class="quiz-marquee-text">${accuracyDisplay}</span>
                    </div>
                </div>
            </div>
            <div class="live-session-card-actions live-hosted-card-actions flex flex-col items-stretch gap-2 w-full sm:w-auto shrink-0">
                ${canHostAgain ? `
                    <div class="live-hosted-actions-row-1 w-full">
                        <button type="button" class="live-hub-host-again-btn w-full px-3.5 py-2 rounded-xl text-xs font-bold cursor-pointer inline-flex items-center justify-center text-center" data-quiz-key="${escapeHtml(rec.sourceQuizKey)}">Host Again</button>
                    </div>
                ` : ''}
                <div class="live-hosted-actions-row-2 flex items-center gap-2 w-full">
                    <button type="button" class="live-hub-host-stats-btn flex-1 px-3.5 py-2 rounded-xl text-xs font-bold cursor-pointer inline-flex items-center justify-center text-center" data-session-id="${escapeHtml(rec.sessionId)}" data-series-key="${escapeHtml(seriesKey)}" aria-label="Host Statistics" title="Host Statistics">Statistics</button>
                    <button type="button" class="live-hub-delete-hosted-btn shrink-0 px-3 py-2 rounded-xl text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer" data-session-id="${escapeHtml(rec.sessionId)}" data-series-key="${escapeHtml(seriesKey)}" title="Delete hosted live quiz report" aria-label="Delete ${escapeHtml(rec.quizTitle || 'Live Quiz')}">
                        <svg class="w-3.5 h-3.5 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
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

function renderLiveHubActiveSection(cards = lastLiveActiveRooms) {
    const activeSectionEl = document.getElementById('live-hub-active-section');
    const activeBadgeEl = document.getElementById('live-hub-active-badge');
    const activeListEl = document.getElementById('live-hub-active-list');
    if (!activeSectionEl || !activeListEl) return;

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
            ? '<span class="text-xs font-bold px-2 py-0.5 rounded bg-purple-500/25 text-purple-200 border border-purple-500/40">Hosting</span>'
            : '<span class="text-xs font-bold px-2 py-0.5 rounded bg-blue-500/20 text-blue-200 border border-blue-500/35">Joined</span>';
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
            <div class="quiz-marquee-card live-session-card bg-emerald-950/25 border border-emerald-500/40 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3" data-active-room-code="${escapeHtml(item.roomCode)}">
                <div class="min-w-0 flex-1 space-y-1">
                    <div class="flex flex-wrap items-center gap-2">
                        <span class="text-xs font-mono font-bold px-2 py-0.5 rounded bg-purple-500/20 text-purple-200 border border-purple-500/35">${escapeHtml(item.roomCode)}</span>
                        ${roleBadge}
                        <span class="text-xs font-semibold px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-200 border border-emerald-500/35 uppercase">${escapeHtml(statusLabel)}</span>
                    </div>
                    <div class="quiz-marquee-wrapper text-sm sm:text-base font-bold text-white" title="${escapeHtml(item.quizTitle)}">
                        <div class="quiz-marquee-track">
                            <span class="quiz-marquee-text">${escapeHtml(item.quizTitle)}</span>
                        </div>
                    </div>
                    <p class="text-xs text-gray-300">${item.playerCount}/${item.maxPlayers} participant${item.playerCount === 1 ? '' : 's'} connected</p>
                </div>
                <div class="live-session-card-actions flex flex-wrap items-center gap-2 shrink-0">
                    <button type="button" class="live-hub-resume-room-btn px-4 py-2 rounded-xl text-xs font-bold shadow-sm shrink-0 cursor-pointer inline-flex items-center justify-center" data-room-code="${escapeHtml(item.roomCode)}" data-role="${item.isHost ? 'host' : 'player'}" data-source-key="${escapeHtml(item.sourceQuizKey || '')}">${btnLabel}</button>
                    ${deleteActiveBtn}
                </div>
            </div>
        `;
    }).join('');
    initMetadataAutoScroll(activeListEl);
}

export function rerenderLiveViewsFromCache() {
    const currentUid = state.currentUser?.uid || activeUid || null;
    const joined = cachedHubJoinedRecords;
    const hosted = cachedHubHostedRecords;

    const consolidatedJoined = consolidateLiveHistorySeries(joined, { kind: 'joined', currentUid });
    const consolidatedHosted = consolidateLiveHistorySeries(hosted, { kind: 'hosted', currentUid });

    // 1. Live Hub Stats, Badges & Top-3 Lists
    const hostedEl = document.getElementById('live-hub-stat-hosted');
    const joinedEl = document.getElementById('live-hub-stat-joined');
    const accEl = document.getElementById('live-hub-stat-accuracy');
    const winsEl = document.getElementById('live-hub-stat-wins');
    const joinedBadgeEl = document.getElementById('live-hub-joined-badge');
    const hostedBadgeEl = document.getElementById('live-hub-hosted-badge');
    const joinedListEl = document.getElementById('live-hub-joined-list');
    const joinedEmptyEl = document.getElementById('live-hub-joined-empty');
    const joinedMoreWrapEl = document.getElementById('live-hub-joined-more-card-wrap');
    const hostedListEl = document.getElementById('live-hub-hosted-list');
    const hostedEmptyEl = document.getElementById('live-hub-hosted-empty');
    const hostedMoreWrapEl = document.getElementById('live-hub-hosted-more-card-wrap');

    const winsCount = joined.filter((r) => Number(r.rank) === 1).length;
    const avgAcc = joined.length > 0
        ? Math.round(joined.reduce((sum, r) => sum + (Number(r.accuracyPct) || 0), 0) / joined.length)
        : 0;

    if (hostedEl) hostedEl.textContent = String(consolidatedHosted.length);
    if (joinedEl) joinedEl.textContent = String(consolidatedJoined.length);
    if (accEl) accEl.textContent = `${avgAcc}%`;
    if (winsEl) winsEl.textContent = String(winsCount);

    if (joinedBadgeEl) joinedBadgeEl.textContent = `${consolidatedJoined.length} session${consolidatedJoined.length === 1 ? '' : 's'}`;
    if (hostedBadgeEl) hostedBadgeEl.textContent = `${consolidatedHosted.length} session${consolidatedHosted.length === 1 ? '' : 's'}`;

    if (joinedListEl && joinedEmptyEl) {
        if (consolidatedJoined.length === 0) {
            joinedEmptyEl.classList.remove('hidden');
            joinedListEl.classList.add('hidden');
            joinedListEl.innerHTML = '';
            if (joinedMoreWrapEl) {
                joinedMoreWrapEl.classList.add('hidden');
                joinedMoreWrapEl.innerHTML = '';
            }
        } else {
            joinedEmptyEl.classList.add('hidden');
            joinedListEl.classList.remove('hidden');
            joinedListEl.innerHTML = consolidatedJoined.slice(0, 3).map((rec) => buildTakenSessionCardHtml(rec, joined, currentUid)).join('');
            initMetadataAutoScroll(joinedListEl);
            if (joinedMoreWrapEl) {
                joinedMoreWrapEl.classList.remove('hidden');
                joinedMoreWrapEl.innerHTML = `
                    <button type="button" id="live-hub-taken-more-card-btn" class="w-full bg-gray-900/55 hover:bg-gray-800/80 border border-blue-500/30 hover:border-blue-400/50 rounded-2xl px-4 py-3.5 flex items-center justify-between gap-3 text-left transition cursor-pointer group">
                        <div class="min-w-0">
                            <p class="text-xs sm:text-sm font-bold text-blue-200 group-hover:text-white transition">View All Recently Taken Live Quizzes</p>
                            <p class="text-[11px] text-gray-400">Browse all ${consolidatedJoined.length} session${consolidatedJoined.length === 1 ? '' : 's'} &amp; personal statistics</p>
                        </div>
                        <span class="w-8 h-8 rounded-xl bg-blue-500/15 text-blue-300 flex items-center justify-center shrink-0">
                            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>
                        </span>
                    </button>
                `;
            }
        }
    }

    if (hostedListEl && hostedEmptyEl) {
        if (consolidatedHosted.length === 0) {
            hostedEmptyEl.classList.remove('hidden');
            hostedListEl.classList.add('hidden');
            hostedListEl.innerHTML = '';
            if (hostedMoreWrapEl) {
                hostedMoreWrapEl.classList.add('hidden');
                hostedMoreWrapEl.innerHTML = '';
            }
        } else {
            hostedEmptyEl.classList.add('hidden');
            hostedListEl.classList.remove('hidden');
            hostedListEl.innerHTML = consolidatedHosted.slice(0, 3).map((rec) => buildHostedSessionCardHtml(rec, state.quizHistory, hosted)).join('');
            initMetadataAutoScroll(hostedListEl);
            if (hostedMoreWrapEl) {
                hostedMoreWrapEl.classList.remove('hidden');
                hostedMoreWrapEl.innerHTML = `
                    <button type="button" id="live-hub-hosted-more-card-btn" class="w-full bg-gray-900/55 hover:bg-gray-800/80 border border-purple-500/30 hover:border-purple-400/50 rounded-2xl px-4 py-3.5 flex items-center justify-between gap-3 text-left transition cursor-pointer group">
                        <div class="min-w-0">
                            <p class="text-xs sm:text-sm font-bold text-purple-200 group-hover:text-white transition">View All Hosted Live Quizzes</p>
                            <p class="text-[11px] text-gray-400">Browse all ${consolidatedHosted.length} hosted quiz${consolidatedHosted.length === 1 ? '' : 'zes'} &amp; host reports</p>
                        </div>
                        <span class="w-8 h-8 rounded-xl bg-purple-500/15 text-purple-300 flex items-center justify-center shrink-0">
                            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>
                        </span>
                    </button>
                `;
            }
        }
    }

    // 2. Fullscreen Recently Taken View
    const takenListEl = document.getElementById('live-taken-list');
    if (takenListEl) {
        const takenEmptyEl = document.getElementById('live-taken-empty');
        const takenBadgeEl = document.getElementById('live-taken-badge');
        const takenLoadMoreWrap = document.getElementById('live-taken-load-more-wrap');
        const takenLoadMoreMeta = document.getElementById('live-taken-load-more-meta');
        const fullTakenConsolidated = consolidateLiveHistorySeries(takenListState.items, { kind: 'joined', currentUid });
        if (takenBadgeEl) {
            takenBadgeEl.textContent = `${fullTakenConsolidated.length}${takenListState.hasMoreCloud ? '+' : ''} session${fullTakenConsolidated.length === 1 && !takenListState.hasMoreCloud ? '' : 's'}`;
        }
        if (fullTakenConsolidated.length === 0) {
            if (takenEmptyEl) takenEmptyEl.classList.remove('hidden');
            takenListEl.classList.add('hidden');
            takenListEl.innerHTML = '';
            if (takenLoadMoreWrap) takenLoadMoreWrap.classList.add('hidden');
        } else {
            if (takenEmptyEl) takenEmptyEl.classList.add('hidden');
            takenListEl.classList.remove('hidden');
            const slice = fullTakenConsolidated.slice(0, takenListState.visibleCount);
            takenListEl.innerHTML = slice.map((rec) => buildTakenSessionCardHtml(rec, takenListState.items, currentUid)).join('');
            initMetadataAutoScroll(takenListEl);
            const hasMoreLocal = fullTakenConsolidated.length > takenListState.visibleCount;
            const canLoadMore = hasMoreLocal || takenListState.hasMoreCloud;
            if (takenLoadMoreWrap) takenLoadMoreWrap.classList.toggle('hidden', !canLoadMore);
            if (canLoadMore && takenLoadMoreMeta) {
                takenLoadMoreMeta.textContent = takenListState.hasMoreCloud
                    ? `Showing ${slice.length} sessions (more available in cloud)`
                    : `Showing ${slice.length} of ${fullTakenConsolidated.length} sessions`;
            }
        }
    }

    // 3. Fullscreen Hosted Live Quizzes View
    const fullHostedListEl = document.getElementById('live-hosted-list');
    if (fullHostedListEl) {
        const fullHostedEmptyEl = document.getElementById('live-hosted-empty');
        const fullHostedBadgeEl = document.getElementById('live-hosted-badge');
        const hostedLoadMoreWrap = document.getElementById('live-hosted-load-more-wrap');
        const hostedLoadMoreMeta = document.getElementById('live-hosted-load-more-meta');
        const fullHostedConsolidated = consolidateLiveHistorySeries(hostedListState.items, { kind: 'hosted', currentUid });
        if (fullHostedBadgeEl) {
            fullHostedBadgeEl.textContent = `${fullHostedConsolidated.length}${hostedListState.hasMoreCloud ? '+' : ''} session${fullHostedConsolidated.length === 1 && !hostedListState.hasMoreCloud ? '' : 's'}`;
        }
        if (fullHostedConsolidated.length === 0) {
            if (fullHostedEmptyEl) fullHostedEmptyEl.classList.remove('hidden');
            fullHostedListEl.classList.add('hidden');
            fullHostedListEl.innerHTML = '';
            if (hostedLoadMoreWrap) hostedLoadMoreWrap.classList.add('hidden');
        } else {
            if (fullHostedEmptyEl) fullHostedEmptyEl.classList.add('hidden');
            fullHostedListEl.classList.remove('hidden');
            const slice = fullHostedConsolidated.slice(0, hostedListState.visibleCount);
            fullHostedListEl.innerHTML = slice.map((rec) => buildHostedSessionCardHtml(rec, state.quizHistory, hostedListState.items)).join('');
            initMetadataAutoScroll(fullHostedListEl);
            const hasMoreLocal = fullHostedConsolidated.length > hostedListState.visibleCount;
            const canLoadMore = hasMoreLocal || hostedListState.hasMoreCloud;
            if (hostedLoadMoreWrap) hostedLoadMoreWrap.classList.toggle('hidden', !canLoadMore);
            if (canLoadMore && hostedLoadMoreMeta) {
                hostedLoadMoreMeta.textContent = hostedListState.hasMoreCloud
                    ? `Showing ${slice.length} sessions (more available in cloud)`
                    : `Showing ${slice.length} of ${fullHostedConsolidated.length} sessions`;
            }
        }
    }
}

export function evictLiveHistoryRecordsLocally(kind = 'hosted', identifiers = []) {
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
        if (Array.isArray(sessionLiveHistoryCache[constants.LIVE_HOSTED_HISTORY_KEY])) {
            sessionLiveHistoryCache[constants.LIVE_HOSTED_HISTORY_KEY] = collectAndFilter(sessionLiveHistoryCache[constants.LIVE_HOSTED_HISTORY_KEY]);
        }
    } else {
        cachedHubJoinedRecords = collectAndFilter(cachedHubJoinedRecords);
        takenListState.items = collectAndFilter(takenListState.items);
        if (Array.isArray(sessionLiveHistoryCache[constants.LIVE_JOINED_HISTORY_KEY])) {
            sessionLiveHistoryCache[constants.LIVE_JOINED_HISTORY_KEY] = collectAndFilter(sessionLiveHistoryCache[constants.LIVE_JOINED_HISTORY_KEY]);
        }
    }

    rerenderLiveViewsFromCache();
    return Array.from(removedMap.values());
}

export function restoreLiveHistoryRecordsLocally(kind = 'hosted', records = []) {
    const valid = (Array.isArray(records) ? records : []).filter((r) => r && typeof r === 'object' && !isLiveRecordPendingDelete(kind, r));
    if (valid.length === 0) return;

    if (kind === 'hosted') {
        cachedHubHostedRecords = mergeLiveHistoryLists(cachedHubHostedRecords, valid);
        hostedListState.items = mergeLiveHistoryLists(hostedListState.items, valid);
        if (Array.isArray(sessionLiveHistoryCache[constants.LIVE_HOSTED_HISTORY_KEY])) {
            sessionLiveHistoryCache[constants.LIVE_HOSTED_HISTORY_KEY] = mergeLiveHistoryLists(sessionLiveHistoryCache[constants.LIVE_HOSTED_HISTORY_KEY], valid);
        }
    } else {
        cachedHubJoinedRecords = mergeLiveHistoryLists(cachedHubJoinedRecords, valid);
        takenListState.items = mergeLiveHistoryLists(takenListState.items, valid);
        if (Array.isArray(sessionLiveHistoryCache[constants.LIVE_JOINED_HISTORY_KEY])) {
            sessionLiveHistoryCache[constants.LIVE_JOINED_HISTORY_KEY] = mergeLiveHistoryLists(sessionLiveHistoryCache[constants.LIVE_JOINED_HISTORY_KEY], valid);
        }
    }

    rerenderLiveViewsFromCache();
}

async function optimisticDeleteHostedLiveReports(recordsToDelete = [], { onBeforeBackground = null, onAfterRollback = null } = {}) {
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
        applyOptimistic: async () => {
            const removedRecords = evictLiveHistoryRecordsLocally('hosted', Array.from(matchIds));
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
            restoreLiveHistoryRecordsLocally('hosted', recordsForRestore);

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
        applyOptimistic: async () => {
            lastLiveActiveRooms = prevCards.filter((c) => c?.roomCode !== code);
            renderLiveHubActiveSection(lastLiveActiveRooms);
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
            renderLiveHubActiveSection(lastLiveActiveRooms);
        }
    });
}

async function loadLiveHistorySnapshot({ forceCloudRefresh = false } = {}) {
    const localJoined = loadLocalLiveHistoryRecords(constants.LIVE_JOINED_HISTORY_KEY);
    const localHosted = loadLocalLiveHistoryRecords(constants.LIVE_HOSTED_HISTORY_KEY);
    let activeTrackerMap = loadActiveRoomsTrackerMap();

    let cloudJoined = [];
    let cloudHosted = [];
    let joinedPageMeta = { nextCursor: null, hasMore: false };
    let hostedPageMeta = { nextCursor: null, hasMore: false };
    const uid = state.currentUser?.uid || null;
    if (uid && getActiveAuthProvider() === 'firebase' && isAppOnline()) {
        try {
            await loadFirebaseConfig();
            const [jPage, hPage, cloudActiveMap] = await Promise.all([
                firebaseAdapter.loadJoinedLiveRecordsPage(uid, { pageSize: LIVE_LIST_PAGE_SIZE, cursor: null }).catch(() => ({ items: [], nextCursor: null, hasMore: false })),
                firebaseAdapter.loadLiveReportsPage(uid, { pageSize: LIVE_LIST_PAGE_SIZE, cursor: null }).catch(() => ({ items: [], nextCursor: null, hasMore: false })),
                firebaseAdapter.loadActiveLiveRooms(uid).catch(() => ({}))
            ]);
            cloudJoined = Array.isArray(jPage?.items) ? jPage.items : [];
            cloudHosted = Array.isArray(hPage?.items) ? hPage.items : [];
            joinedPageMeta = { nextCursor: jPage?.nextCursor || null, hasMore: Boolean(jPage?.hasMore) };
            hostedPageMeta = { nextCursor: hPage?.nextCursor || null, hasMore: Boolean(hPage?.hasMore) };
            if (cloudActiveMap && typeof cloudActiveMap === 'object') {
                activeTrackerMap = { ...cloudActiveMap, ...activeTrackerMap };
            }
            if (forceCloudRefresh) {
                cloudJoined.forEach((rec) => saveLocalLiveHistoryRecord(constants.LIVE_JOINED_HISTORY_KEY, rec));
                cloudHosted.forEach((rec) => saveLocalLiveHistoryRecord(constants.LIVE_HOSTED_HISTORY_KEY, rec));
            }
        } catch (err) {
            console.warn('[LiveHub] Cloud history sync warning:', err);
        }
    }

    const filteredLocalJoined = localJoined.filter((r) => r && r.didParticipate !== false && (!uid || !r.participantUid || r.participantUid === uid));
    const filteredCloudJoined = cloudJoined.filter((r) => r && r.didParticipate !== false && (!uid || !r.participantUid || r.participantUid === uid));

    cachedHubJoinedRecords = mergeLiveHistoryLists(filteredLocalJoined, filteredCloudJoined)
        .filter((r) => !isLiveRecordPendingDelete('joined', r));
    cachedHubHostedRecords = mergeLiveHistoryLists(localHosted, cloudHosted)
        .filter((r) => !isLiveRecordPendingDelete('hosted', r));

    if (state.pendingOptimisticDeletes instanceof Set) {
        for (const code of Object.keys(activeTrackerMap || {})) {
            if (state.pendingOptimisticDeletes.has(`activeRoom:${String(code).toUpperCase()}`)) {
                delete activeTrackerMap[code];
            }
        }
    }

    return {
        joined: cachedHubJoinedRecords,
        hosted: cachedHubHostedRecords,
        activeTrackerMap,
        joinedPageMeta,
        hostedPageMeta
    };
}

export async function renderLiveHubView({ forceCloudRefresh = false } = {}) {
    const effectiveForceRefresh = Boolean(forceCloudRefresh || pendingLiveHubForceRefresh);
    pendingLiveHubForceRefresh = false;
    const activeSectionEl = document.getElementById('live-hub-active-section');
    const activeBadgeEl = document.getElementById('live-hub-active-badge');
    const activeListEl = document.getElementById('live-hub-active-list');
    const joinedSkeletonEl = document.getElementById('live-hub-joined-skeleton');
    const joinedListEl = document.getElementById('live-hub-joined-list');
    const joinedEmptyEl = document.getElementById('live-hub-joined-empty');
    const joinedBadgeEl = document.getElementById('live-hub-joined-badge');
    const joinedMoreWrapEl = document.getElementById('live-hub-joined-more-card-wrap');
    const hostedSkeletonEl = document.getElementById('live-hub-hosted-skeleton');
    const hostedListEl = document.getElementById('live-hub-hosted-list');
    const hostedEmptyEl = document.getElementById('live-hub-hosted-empty');
    const hostedBadgeEl = document.getElementById('live-hub-hosted-badge');
    const hostedMoreWrapEl = document.getElementById('live-hub-hosted-more-card-wrap');

    // Show skeletons cleanly while fetching live data
    if (joinedSkeletonEl) joinedSkeletonEl.classList.remove('hidden');
    if (joinedListEl) joinedListEl.classList.add('hidden');
    if (joinedEmptyEl) joinedEmptyEl.classList.add('hidden');
    if (joinedMoreWrapEl) joinedMoreWrapEl.classList.add('hidden');

    if (hostedSkeletonEl) hostedSkeletonEl.classList.remove('hidden');
    if (hostedListEl) hostedListEl.classList.add('hidden');
    if (hostedEmptyEl) hostedEmptyEl.classList.add('hidden');
    if (hostedMoreWrapEl) hostedMoreWrapEl.classList.add('hidden');

    try {
        const { joined, hosted, activeTrackerMap } = await loadLiveHistorySnapshot({ forceCloudRefresh: effectiveForceRefresh });

        // Verify tracked running rooms against RTDB and prune ended/deleted rooms
        if (activeSectionEl && activeListEl) {
            const trackedEntries = Object.values(activeTrackerMap || {}).filter((e) => e && e.roomCode);
            const liveRunningCards = [];
            if (trackedEntries.length > 0 && isAppOnline()) {
                try {
                    await loadFirebaseConfig();
                    if (isFirebaseConfigured()) {
                        const identity = await resolveSignedInLiveIdentity();
                        let checkUid = identity.uid || state.currentUser?.uid || null;
                        if (!checkUid) {
                            const anon = await firebaseAdapter.signInAnonymouslyForGuest().catch(() => null);
                            checkUid = anon?.uid || null;
                        }
                        if (checkUid) {
                            const [db, rtdb] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
                            const { ref, get } = rtdb;
                            let prunedAny = false;
                            await Promise.all(trackedEntries.map(async (entry) => {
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
                            }));
                            if (prunedAny) {
                                saveActiveRoomsTrackerMap(activeTrackerMap);
                                if (getActiveAuthProvider() === 'firebase' && state.currentUser?.uid) {
                                    firebaseAdapter.saveActiveLiveRooms(state.currentUser.uid, activeTrackerMap).catch(() => {});
                                }
                            }
                        }
                    }
                } catch {}
            }

            lastLiveActiveRooms = liveRunningCards;
            renderLiveHubActiveSection(liveRunningCards);
        }

        const hostedEl = document.getElementById('live-hub-stat-hosted');
        const joinedEl = document.getElementById('live-hub-stat-joined');
        const accEl = document.getElementById('live-hub-stat-accuracy');
        const winsEl = document.getElementById('live-hub-stat-wins');

        const currentUid = state.currentUser?.uid || activeUid || null;
        const consolidatedJoined = consolidateLiveHistorySeries(joined, { kind: 'joined', currentUid });
        const consolidatedHosted = consolidateLiveHistorySeries(hosted, { kind: 'hosted', currentUid });

        const winsCount = joined.filter((r) => Number(r.rank) === 1).length;
        const avgAcc = joined.length > 0
            ? Math.round(joined.reduce((sum, r) => sum + (Number(r.accuracyPct) || 0), 0) / joined.length)
            : 0;

        if (hostedEl) hostedEl.textContent = String(consolidatedHosted.length);
        if (joinedEl) joinedEl.textContent = String(consolidatedJoined.length);
        if (accEl) accEl.textContent = `${avgAcc}%`;
        if (winsEl) winsEl.textContent = String(winsCount);

        if (joinedBadgeEl) joinedBadgeEl.textContent = `${consolidatedJoined.length} session${consolidatedJoined.length === 1 ? '' : 's'}`;
        if (hostedBadgeEl) hostedBadgeEl.textContent = `${consolidatedHosted.length} session${consolidatedHosted.length === 1 ? '' : 's'}`;

        if (joinedSkeletonEl) joinedSkeletonEl.classList.add('hidden');
        if (joinedListEl && joinedEmptyEl) {
            if (consolidatedJoined.length === 0) {
                joinedEmptyEl.classList.remove('hidden');
                joinedListEl.classList.add('hidden');
                joinedListEl.innerHTML = '';
                if (joinedMoreWrapEl) {
                    joinedMoreWrapEl.classList.add('hidden');
                    joinedMoreWrapEl.innerHTML = '';
                }
            } else {
                joinedEmptyEl.classList.add('hidden');
                joinedListEl.classList.remove('hidden');
                joinedListEl.innerHTML = consolidatedJoined.slice(0, 3).map((rec) => buildTakenSessionCardHtml(rec, joined, currentUid)).join('');
                initMetadataAutoScroll(joinedListEl);
                if (joinedMoreWrapEl) {
                    joinedMoreWrapEl.classList.remove('hidden');
                    joinedMoreWrapEl.innerHTML = `
                        <button type="button" id="live-hub-taken-more-card-btn" class="w-full bg-gray-900/55 hover:bg-gray-800/80 border border-blue-500/30 hover:border-blue-400/50 rounded-2xl px-4 py-3.5 flex items-center justify-between gap-3 text-left transition cursor-pointer group">
                            <div class="min-w-0">
                                <p class="text-xs sm:text-sm font-bold text-blue-200 group-hover:text-white transition">View All Recently Taken Live Quizzes</p>
                                <p class="text-[11px] text-gray-400">Browse all ${consolidatedJoined.length} session${consolidatedJoined.length === 1 ? '' : 's'} &amp; personal statistics</p>
                            </div>
                            <span class="w-8 h-8 rounded-xl bg-blue-500/15 text-blue-300 flex items-center justify-center shrink-0">
                                <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>
                            </span>
                        </button>
                    `;
                }
            }
        }

        if (hostedSkeletonEl) hostedSkeletonEl.classList.add('hidden');
        if (hostedListEl && hostedEmptyEl) {
            if (consolidatedHosted.length === 0) {
                hostedEmptyEl.classList.remove('hidden');
                hostedListEl.classList.add('hidden');
                hostedListEl.innerHTML = '';
                if (hostedMoreWrapEl) {
                    hostedMoreWrapEl.classList.add('hidden');
                    hostedMoreWrapEl.innerHTML = '';
                }
            } else {
                hostedEmptyEl.classList.add('hidden');
                hostedListEl.classList.remove('hidden');
                hostedListEl.innerHTML = consolidatedHosted.slice(0, 3).map((rec) => buildHostedSessionCardHtml(rec, state.quizHistory, hosted)).join('');
                initMetadataAutoScroll(hostedListEl);
                if (hostedMoreWrapEl) {
                    hostedMoreWrapEl.classList.remove('hidden');
                    hostedMoreWrapEl.innerHTML = `
                        <button type="button" id="live-hub-hosted-more-card-btn" class="w-full bg-gray-900/55 hover:bg-gray-800/80 border border-purple-500/30 hover:border-purple-400/50 rounded-2xl px-4 py-3.5 flex items-center justify-between gap-3 text-left transition cursor-pointer group">
                            <div class="min-w-0">
                                <p class="text-xs sm:text-sm font-bold text-purple-200 group-hover:text-white transition">View All Hosted Live Quizzes</p>
                                <p class="text-[11px] text-gray-400">Browse all ${consolidatedHosted.length} hosted quiz${consolidatedHosted.length === 1 ? '' : 'zes'} &amp; host reports</p>
                            </div>
                            <span class="w-8 h-8 rounded-xl bg-purple-500/15 text-purple-300 flex items-center justify-center shrink-0">
                                <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>
                            </span>
                        </button>
                    `;
                }
            }
        }
    } finally {
        if (joinedSkeletonEl) joinedSkeletonEl.classList.add('hidden');
        if (hostedSkeletonEl) hostedSkeletonEl.classList.add('hidden');
    }
}

export async function renderLiveTakenView({ forceCloudRefresh = false } = {}) {
    const skeletonEl = document.getElementById('live-taken-skeleton');
    const emptyEl = document.getElementById('live-taken-empty');
    const listEl = document.getElementById('live-taken-list');
    const badgeEl = document.getElementById('live-taken-badge');
    const loadMoreWrap = document.getElementById('live-taken-load-more-wrap');
    const loadMoreMeta = document.getElementById('live-taken-load-more-meta');
    const loadMoreBtn = document.getElementById('live-taken-load-more-btn');
    const loadMoreSkeleton = document.getElementById('live-taken-load-more-skeleton');
    if (!listEl) return;

    takenListState.visibleCount = LIVE_LIST_PAGE_SIZE;
    takenListState.cloudCursor = null;
    takenListState.hasMoreCloud = false;
    takenListState.loadingMore = false;

    if (skeletonEl) skeletonEl.classList.remove('hidden');
    if (emptyEl) emptyEl.classList.add('hidden');
    if (loadMoreWrap) loadMoreWrap.classList.add('hidden');
    if (loadMoreSkeleton) loadMoreSkeleton.classList.add('hidden');
    listEl.classList.add('hidden');

    let joined, joinedPageMeta;
    try {
        ({ joined, joinedPageMeta } = await loadLiveHistorySnapshot({ forceCloudRefresh }));
    } finally {
        if (skeletonEl) skeletonEl.classList.add('hidden');
    }
    takenListState.items = joined;
    takenListState.cloudCursor = joinedPageMeta?.nextCursor || null;
    takenListState.hasMoreCloud = Boolean(joinedPageMeta?.hasMore);

    const uid = state.currentUser?.uid || activeUid || null;
    const consolidated = consolidateLiveHistorySeries(takenListState.items, { kind: 'joined', currentUid: uid });

    if (skeletonEl) skeletonEl.classList.add('hidden');
    const totalShownSuffix = takenListState.hasMoreCloud ? '+' : '';
    if (badgeEl) badgeEl.textContent = `${consolidated.length}${totalShownSuffix} session${consolidated.length === 1 && !takenListState.hasMoreCloud ? '' : 's'}`;

    const syncTakenLoadMoreUi = () => {
        const shownCount = Math.min(consolidated.length, takenListState.visibleCount);
        const hasMoreLocal = consolidated.length > takenListState.visibleCount;
        const canLoadMore = hasMoreLocal || takenListState.hasMoreCloud;
        if (!loadMoreWrap || !loadMoreBtn || !loadMoreMeta) return;
        loadMoreWrap.classList.toggle('hidden', !canLoadMore);
        if (canLoadMore) {
            loadMoreMeta.textContent = takenListState.hasMoreCloud
                ? `Showing ${shownCount} sessions (more available in cloud)`
                : `Showing ${shownCount} of ${consolidated.length} sessions`;
            loadMoreBtn.disabled = false;
            loadMoreBtn.classList.remove('opacity-60');
            loadMoreBtn.textContent = 'Load More';
        }
    };

    if (consolidated.length === 0) {
        if (emptyEl) emptyEl.classList.remove('hidden');
        listEl.classList.add('hidden');
        listEl.innerHTML = '';
        if (loadMoreWrap) loadMoreWrap.classList.add('hidden');
    } else {
        if (emptyEl) emptyEl.classList.add('hidden');
        listEl.classList.remove('hidden');
        const initialItems = consolidated.slice(0, takenListState.visibleCount);
        listEl.innerHTML = initialItems.map((rec) => buildTakenSessionCardHtml(rec, takenListState.items, uid)).join('');
        initMetadataAutoScroll(listEl);
        syncTakenLoadMoreUi();
    }
}

export async function loadMoreLiveTakenPage() {
    const listEl = document.getElementById('live-taken-list');
    const badgeEl = document.getElementById('live-taken-badge');
    const loadMoreWrap = document.getElementById('live-taken-load-more-wrap');
    const loadMoreMeta = document.getElementById('live-taken-load-more-meta');
    const loadMoreBtn = document.getElementById('live-taken-load-more-btn');
    const loadMoreSkeleton = document.getElementById('live-taken-load-more-skeleton');
    if (!listEl || takenListState.loadingMore) return;

    const prevScrollY = typeof window !== 'undefined' ? window.scrollY : 0;
    takenListState.loadingMore = true;
    if (loadMoreBtn) {
        loadMoreBtn.blur();
        loadMoreBtn.disabled = true;
    }
    if (loadMoreWrap) loadMoreWrap.classList.add('hidden');
    if (loadMoreSkeleton) loadMoreSkeleton.classList.remove('hidden');
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        window.scrollTo({ top: prevScrollY, behavior: 'instant' });
    }

    const uid = state.currentUser?.uid || activeUid || null;
    try {
        const nextTargetCount = takenListState.visibleCount + LIVE_LIST_PAGE_SIZE;
        let consolidated = consolidateLiveHistorySeries(takenListState.items, { kind: 'joined', currentUid: uid });
        let cloudFetches = 0;

        if (consolidated.length < nextTargetCount && takenListState.hasMoreCloud && uid && getActiveAuthProvider() === 'firebase' && isAppOnline()) {
            while (consolidated.length < nextTargetCount && takenListState.hasMoreCloud && cloudFetches < 3) {
                cloudFetches++;
                const page = await firebaseAdapter.loadJoinedLiveRecordsPage(uid, {
                    pageSize: LIVE_LIST_PAGE_SIZE,
                    cursor: takenListState.cloudCursor
                }).catch(() => ({ items: [], nextCursor: null, hasMore: false }));
                const nextCloud = (page?.items || []).filter((r) => r && r.didParticipate !== false && (!r.participantUid || r.participantUid === uid));
                takenListState.items = mergeLiveHistoryLists(takenListState.items, nextCloud);
                cachedHubJoinedRecords = mergeLiveHistoryLists(cachedHubJoinedRecords, takenListState.items);
                takenListState.cloudCursor = page?.nextCursor || null;
                takenListState.hasMoreCloud = Boolean(page?.hasMore);
                consolidated = consolidateLiveHistorySeries(takenListState.items, { kind: 'joined', currentUid: uid });
            }
        } else {
            await new Promise((resolve) => setTimeout(resolve, 220));
        }

        const prevVisible = Math.min(takenListState.visibleCount, listEl.children.length);
        takenListState.visibleCount = Math.min(consolidated.length, nextTargetCount);
        const visibleSlice = consolidated.slice(0, takenListState.visibleCount);

        const existingKeys = new Set();
        Array.from(listEl.children).forEach((child) => {
            const sk = child?.dataset?.seriesKey;
            if (sk) existingKeys.add(sk);
        });

        visibleSlice.slice(0, prevVisible).forEach((rec) => {
            const sk = rec._seriesKey;
            const match = Array.from(listEl.children).find((el) => el?.dataset?.seriesKey === sk);
            if (match) {
                match.outerHTML = buildTakenSessionCardHtml(rec, takenListState.items, uid);
            }
        });
        const newCardsHtml = visibleSlice
            .filter((rec) => !existingKeys.has(rec._seriesKey))
            .map((rec) => buildTakenSessionCardHtml(rec, takenListState.items, uid))
            .join('');
        if (newCardsHtml) {
            listEl.insertAdjacentHTML('beforeend', newCardsHtml);
        }
        initMetadataAutoScroll(listEl);

        if (badgeEl) {
            badgeEl.textContent = `${consolidated.length}${takenListState.hasMoreCloud ? '+' : ''} session${consolidated.length === 1 && !takenListState.hasMoreCloud ? '' : 's'}`;
        }
    } finally {
        takenListState.loadingMore = false;
        if (loadMoreSkeleton) loadMoreSkeleton.classList.add('hidden');
        const finalConsolidated = consolidateLiveHistorySeries(takenListState.items, { kind: 'joined', currentUid: uid });
        const hasMoreLocal = finalConsolidated.length > takenListState.visibleCount;
        const canLoadMore = hasMoreLocal || takenListState.hasMoreCloud;
        if (loadMoreWrap && loadMoreBtn && loadMoreMeta) {
            loadMoreWrap.classList.toggle('hidden', !canLoadMore);
            if (canLoadMore) {
                const shownCount = Math.min(takenListState.visibleCount, finalConsolidated.length);
                loadMoreMeta.textContent = takenListState.hasMoreCloud
                    ? `Showing ${shownCount} sessions (more available in cloud)`
                    : `Showing ${shownCount} of ${finalConsolidated.length} sessions`;
                loadMoreBtn.disabled = false;
                loadMoreBtn.classList.remove('opacity-60');
            }
        }
        if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
            window.scrollTo({ top: prevScrollY, behavior: 'instant' });
            if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(() => window.scrollTo({ top: prevScrollY, behavior: 'instant' }));
            }
        }
    }
}

export async function renderLiveHostedView({ forceCloudRefresh = false } = {}) {
    const skeletonEl = document.getElementById('live-hosted-skeleton');
    const emptyEl = document.getElementById('live-hosted-empty');
    const listEl = document.getElementById('live-hosted-list');
    const badgeEl = document.getElementById('live-hosted-badge');
    const loadMoreWrap = document.getElementById('live-hosted-load-more-wrap');
    const loadMoreMeta = document.getElementById('live-hosted-load-more-meta');
    const loadMoreBtn = document.getElementById('live-hosted-load-more-btn');
    const loadMoreSkeleton = document.getElementById('live-hosted-load-more-skeleton');
    if (!listEl) return;

    hostedListState.visibleCount = LIVE_LIST_PAGE_SIZE;
    hostedListState.cloudCursor = null;
    hostedListState.hasMoreCloud = false;
    hostedListState.loadingMore = false;

    if (skeletonEl) skeletonEl.classList.remove('hidden');
    if (emptyEl) emptyEl.classList.add('hidden');
    if (loadMoreWrap) loadMoreWrap.classList.add('hidden');
    if (loadMoreSkeleton) loadMoreSkeleton.classList.add('hidden');
    listEl.classList.add('hidden');

    let hosted, hostedPageMeta;
    try {
        ({ hosted, hostedPageMeta } = await loadLiveHistorySnapshot({ forceCloudRefresh }));
    } finally {
        if (skeletonEl) skeletonEl.classList.add('hidden');
    }
    hostedListState.items = hosted;
    hostedListState.cloudCursor = hostedPageMeta?.nextCursor || null;
    hostedListState.hasMoreCloud = Boolean(hostedPageMeta?.hasMore);

    const uid = state.currentUser?.uid || activeUid || null;
    const consolidated = consolidateLiveHistorySeries(hostedListState.items, { kind: 'hosted', currentUid: uid });

    if (skeletonEl) skeletonEl.classList.add('hidden');
    const totalShownSuffix = hostedListState.hasMoreCloud ? '+' : '';
    if (badgeEl) badgeEl.textContent = `${consolidated.length}${totalShownSuffix} session${consolidated.length === 1 && !hostedListState.hasMoreCloud ? '' : 's'}`;

    if (consolidated.length === 0) {
        if (emptyEl) emptyEl.classList.remove('hidden');
        listEl.classList.add('hidden');
        listEl.innerHTML = '';
        if (loadMoreWrap) loadMoreWrap.classList.add('hidden');
    } else {
        if (emptyEl) emptyEl.classList.add('hidden');
        listEl.classList.remove('hidden');
        const initialItems = consolidated.slice(0, hostedListState.visibleCount);
        listEl.innerHTML = initialItems.map((rec) => buildHostedSessionCardHtml(rec, state.quizHistory, hostedListState.items)).join('');
        initMetadataAutoScroll(listEl);
        const hasMoreLocal = consolidated.length > hostedListState.visibleCount;
        const canLoadMore = hasMoreLocal || hostedListState.hasMoreCloud;
        if (loadMoreWrap && loadMoreBtn && loadMoreMeta) {
            loadMoreWrap.classList.toggle('hidden', !canLoadMore);
            if (canLoadMore) {
                loadMoreMeta.textContent = hostedListState.hasMoreCloud
                    ? `Showing ${initialItems.length} sessions (more available in cloud)`
                    : `Showing ${initialItems.length} of ${consolidated.length} sessions`;
                loadMoreBtn.disabled = false;
                loadMoreBtn.classList.remove('opacity-60');
            }
        }
    }
}

export async function loadMoreLiveHostedPage() {
    const listEl = document.getElementById('live-hosted-list');
    const badgeEl = document.getElementById('live-hosted-badge');
    const loadMoreWrap = document.getElementById('live-hosted-load-more-wrap');
    const loadMoreMeta = document.getElementById('live-hosted-load-more-meta');
    const loadMoreBtn = document.getElementById('live-hosted-load-more-btn');
    const loadMoreSkeleton = document.getElementById('live-hosted-load-more-skeleton');
    if (!listEl || hostedListState.loadingMore) return;

    const prevScrollY = typeof window !== 'undefined' ? window.scrollY : 0;
    hostedListState.loadingMore = true;
    if (loadMoreBtn) {
        loadMoreBtn.blur();
        loadMoreBtn.disabled = true;
    }
    if (loadMoreWrap) loadMoreWrap.classList.add('hidden');
    if (loadMoreSkeleton) loadMoreSkeleton.classList.remove('hidden');
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        window.scrollTo({ top: prevScrollY, behavior: 'instant' });
    }

    const uid = state.currentUser?.uid || activeUid || null;
    try {
        const nextTargetCount = hostedListState.visibleCount + LIVE_LIST_PAGE_SIZE;
        let consolidated = consolidateLiveHistorySeries(hostedListState.items, { kind: 'hosted', currentUid: uid });
        let cloudFetches = 0;

        if (consolidated.length < nextTargetCount && hostedListState.hasMoreCloud && uid && getActiveAuthProvider() === 'firebase' && isAppOnline()) {
            while (consolidated.length < nextTargetCount && hostedListState.hasMoreCloud && cloudFetches < 3) {
                cloudFetches++;
                const page = await firebaseAdapter.loadLiveReportsPage(uid, {
                    pageSize: LIVE_LIST_PAGE_SIZE,
                    cursor: hostedListState.cloudCursor
                }).catch(() => ({ items: [], nextCursor: null, hasMore: false }));
                hostedListState.items = mergeLiveHistoryLists(hostedListState.items, page?.items || []);
                cachedHubHostedRecords = mergeLiveHistoryLists(cachedHubHostedRecords, hostedListState.items);
                hostedListState.cloudCursor = page?.nextCursor || null;
                hostedListState.hasMoreCloud = Boolean(page?.hasMore);
                consolidated = consolidateLiveHistorySeries(hostedListState.items, { kind: 'hosted', currentUid: uid });
            }
        } else {
            await new Promise((resolve) => setTimeout(resolve, 220));
        }

        const prevVisible = Math.min(hostedListState.visibleCount, listEl.children.length);
        hostedListState.visibleCount = Math.min(consolidated.length, nextTargetCount);
        const visibleSlice = consolidated.slice(0, hostedListState.visibleCount);

        const existingKeys = new Set();
        Array.from(listEl.children).forEach((child) => {
            const sk = child?.dataset?.seriesKey;
            if (sk) existingKeys.add(sk);
        });

        visibleSlice.slice(0, prevVisible).forEach((rec) => {
            const sk = rec._seriesKey;
            const match = Array.from(listEl.children).find((el) => el?.dataset?.seriesKey === sk);
            if (match) {
                match.outerHTML = buildHostedSessionCardHtml(rec, state.quizHistory, hostedListState.items);
            }
        });
        const newCardsHtml = visibleSlice
            .filter((rec) => !existingKeys.has(rec._seriesKey))
            .map((rec) => buildHostedSessionCardHtml(rec, state.quizHistory, hostedListState.items))
            .join('');
        if (newCardsHtml) {
            listEl.insertAdjacentHTML('beforeend', newCardsHtml);
        }
        initMetadataAutoScroll(listEl);

        if (badgeEl) {
            badgeEl.textContent = `${consolidated.length}${hostedListState.hasMoreCloud ? '+' : ''} session${consolidated.length === 1 && !hostedListState.hasMoreCloud ? '' : 's'}`;
        }
    } finally {
        hostedListState.loadingMore = false;
        if (loadMoreSkeleton) loadMoreSkeleton.classList.add('hidden');
        const finalConsolidated = consolidateLiveHistorySeries(hostedListState.items, { kind: 'hosted', currentUid: uid });
        const hasMoreLocal = finalConsolidated.length > hostedListState.visibleCount;
        const canLoadMore = hasMoreLocal || hostedListState.hasMoreCloud;
        if (loadMoreWrap && loadMoreBtn && loadMoreMeta) {
            loadMoreWrap.classList.toggle('hidden', !canLoadMore);
            if (canLoadMore) {
                const shownCount = Math.min(hostedListState.visibleCount, finalConsolidated.length);
                loadMoreMeta.textContent = hostedListState.hasMoreCloud
                    ? `Showing ${shownCount} sessions (more available in cloud)`
                    : `Showing ${shownCount} of ${finalConsolidated.length} sessions`;
                loadMoreBtn.disabled = false;
                loadMoreBtn.classList.remove('opacity-60');
            }
        }
        if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
            window.scrollTo({ top: prevScrollY, behavior: 'instant' });
            if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(() => window.scrollTo({ top: prevScrollY, behavior: 'instant' }));
            }
        }
    }
}

export function initLiveMultiplayer() {
    if (initialized) return;
    initialized = true;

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
    const pickerTabCreate = document.getElementById('live-picker-tab-create');
    const pickerSavedPanel = document.getElementById('live-picker-panel-saved');
    const pickerCreatePanel = document.getElementById('live-picker-panel-create');
    const pickerSearchInput = document.getElementById('live-picker-search-input');
    const pickerQuizList = document.getElementById('live-picker-quiz-list');
    const pickerUploadBtn = document.getElementById('live-picker-upload-btn');
    const pickerImportFileBtn = document.getElementById('live-picker-import-file-btn');
    const pickerPasteJsonBtn = document.getElementById('live-picker-paste-json-btn');

    const liveStatsModal = document.getElementById('live-stats-modal');
    const closeLiveStatsBtn = document.getElementById('close-live-stats-modal-btn');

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
    if (liveHubRefreshBtn) {
        liveHubRefreshBtn.onclick = () => renderLiveHubView({ forceCloudRefresh: true });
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
    if (liveTakenBackBtn) {
        liveTakenBackBtn.onclick = () => showView('live-hub', true, { restoreScrollY: state.liveHubScrollY ?? 0 });
    }
    if (liveHostedBackBtn) {
        liveHostedBackBtn.onclick = () => showView('live-hub', true, { restoreScrollY: state.liveHubScrollY ?? 0 });
    }
    if (liveTakenCrumbHub) {
        liveTakenCrumbHub.onclick = () => showView('live-hub', true, { restoreScrollY: state.liveHubScrollY ?? 0 });
    }
    if (liveHostedCrumbHub) {
        liveHostedCrumbHub.onclick = () => showView('live-hub', true, { restoreScrollY: state.liveHubScrollY ?? 0 });
    }

    document.querySelectorAll('.live-offline-retry-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
            btn.disabled = true;
            const prevText = btn.textContent;
            btn.textContent = 'Checking...';
            try {
                const online = await checkServerReachability({ force: true, silent: true }).catch(() => false);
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
        liveTakenRefreshBtn.onclick = () => renderLiveTakenView({ forceCloudRefresh: true });
    }
    if (liveHostedRefreshBtn) {
        liveHostedRefreshBtn.onclick = () => renderLiveHostedView({ forceCloudRefresh: true });
    }
    if (liveTakenLoadMoreBtn) {
        liveTakenLoadMoreBtn.onclick = () => loadMoreLiveTakenPage();
    }
    if (liveHostedLoadMoreBtn) {
        liveHostedLoadMoreBtn.onclick = () => loadMoreLiveHostedPage();
    }

    const handleJoinedStatsClick = (e) => {
        const btn = e.target.closest('.live-hub-my-stats-btn');
        if (!btn) return;
        const pool = mergeLiveHistoryLists(takenListState.items, cachedHubJoinedRecords);
        const rec = pool.find((r) => r.sessionId === btn.dataset.sessionId);
        if (rec) openLiveStatsModal('joined', rec);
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
            if (rec) openLiveStatsModal('hosted', rec);
            return;
        }
        const againBtn = e.target.closest('.live-hub-host-again-btn');
        if (againBtn && againBtn.dataset.quizKey) {
            await openHostLiveSetup(againBtn.dataset.quizKey);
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
    if (pickerTabSaved && pickerTabCreate && pickerSavedPanel && pickerCreatePanel) {
        pickerTabSaved.onclick = () => {
            pickerSavedPanel.classList.remove('hidden');
            pickerCreatePanel.classList.add('hidden');
            pickerTabSaved.className = 'px-3.5 py-2 text-xs font-bold rounded-t-lg border-b-2 border-purple-400 text-purple-200 bg-purple-500/10 cursor-pointer';
            pickerTabCreate.className = 'px-3.5 py-2 text-xs font-bold rounded-t-lg border-b-2 border-transparent text-gray-400 hover:text-gray-200 cursor-pointer';
        };
        pickerTabCreate.onclick = () => {
            pickerSavedPanel.classList.add('hidden');
            pickerCreatePanel.classList.remove('hidden');
            pickerTabSaved.className = 'px-3.5 py-2 text-xs font-bold rounded-t-lg border-b-2 border-transparent text-gray-400 hover:text-gray-200 cursor-pointer';
            pickerTabCreate.className = 'px-3.5 py-2 text-xs font-bold rounded-t-lg border-b-2 border-purple-400 text-purple-200 bg-purple-500/10 cursor-pointer';
        };
    }
    if (pickerSearchInput) {
        pickerSearchInput.addEventListener('input', () => renderHostPickerQuizList(pickerSearchInput.value));
    }
    if (pickerQuizList && hostPickerModal) {
        pickerQuizList.onclick = async (e) => {
            const btn = e.target.closest('.live-picker-quiz-item');
            if (!btn || !btn.dataset.quizKey) return;
            const selectedKey = btn.dataset.quizKey;
            closeLiveModalWithSubState(hostPickerModal, LIVE_MODAL_HASHES.picker, { skipHistoryBack: true });
            await openHostLiveSetup(selectedKey);
        };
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

    if (closeLiveStatsBtn && liveStatsModal) {
        const closeStats = () => closeLiveModalWithSubState(liveStatsModal, [LIVE_MODAL_HASHES.hostStats, LIVE_MODAL_HASHES.myStats]);
        closeLiveStatsBtn.onclick = closeStats;
        liveStatsModal.onclick = (e) => {
            if (isModalBackdropClick(e, liveStatsModal)) closeStats();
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
            try {
                const [db, { ref, set }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
                await set(ref(db, `liveSessions/${activeRoomCode}/reactions/${activeUid}`), {
                    emoji,
                    nickname: String(myNick).slice(0, 28),
                    sentAt: now
                });
            } catch (err) {
                console.warn('[LiveMultiplayer] Reaction write failed:', err);
                showToast(err?.message || 'Unable to send reaction.', {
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

            showLoadingOverlay('Creating Live Room...', 'Setting up your multiplayer lobby...');
            try {
                closeLiveModalWithSubState(hostSetupModal, LIVE_MODAL_HASHES.setup, { skipHistoryBack: true });
                const roomCode = await startOrRematchSessionWithQuiz(quiz, options);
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
                await executeJoinRoomAsPlayer(roomCode, nickname, identity.uid || null);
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
            const nextLocked = !latestRoomData.locked;
            const [db, { ref, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
            await update(ref(db, `liveSessions/${activeRoomCode}`), {
                locked: nextLocked,
                ...buildRoomActivityPatch()
            }).catch(() => {});
            logAuditEvent('live_room_host_action', {
                action: nextLocked ? 'lock_room' : 'unlock_room',
                roomCode: activeRoomCode
            }, { targetId: activeRoomCode }).catch(() => {});
        };
    }

    if (editSettingsBtn && hostSetupModal) {
        editSettingsBtn.onclick = () => {
            if (activeMode !== 'host' || !activeRoomCode || !latestRoomData || latestRoomData.status !== 'lobby') return;
            hostSetupModalMode = 'edit_lobby';
            hostSetupReturnOptionsKey = null;
            const backBtn = document.getElementById('live-host-setup-back-btn');
            if (backBtn) backBtn.classList.add('hidden');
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
            const [db, { ref, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
            const durationSec = latestRoomData.timerMode === 'quiz'
                ? (Number(latestRoomData.quizTotalTimeSec) || 600)
                : (Number(latestRoomData.questionDurationSec) || 20);
            const totalMs = durationSec * 1000;

            if (!latestRoomData.paused) {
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
            const quiz = state.quizHistory?.[lastHostedQuizKey];
            if (!quiz) {
                showToast('Original quiz is no longer in local history.', 3000, 'warning');
                return;
            }
            showLoadingOverlay('Starting Fresh Lobby...', 'Creating a new room with the same quiz...');
            try {
                await cleanupActiveLiveSession({ cancelHostRoom: true, deleteRoomNode: latestRoomData?.status !== 'finished' });
                const newCode = await startOrRematchSessionWithQuiz(quiz, lastHostedOptions || {});
                showToast(`New Live Room ${newCode} created!`, 3000, 'success');
            } catch (err) {
                await customAlert(escapeHtml(err?.message || 'Unable to host again.'), 'Rematch Error', 'OK');
            } finally {
                hideLoadingOverlay();
            }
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
                await submitAnswerForActor(choice);
            };
        }

        if (nextSelfBtn) {
            nextSelfBtn.onclick = async () => {
                await advanceActorSelfPacedStep();
            };
        }
    });
}
