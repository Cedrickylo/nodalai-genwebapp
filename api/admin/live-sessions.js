// api/admin/live-sessions.js
// GET /api/admin/live-sessions — Lists ALL live multiplayer rooms (running + finished + archived) for Admin Control.

import { guardAdminRequest } from './_adminGuard.js';
import * as firebaseServer from '../_firebaseServer.js';

export function normalizeLiveSessionsMap(rawMap = {}) {
    if (!rawMap || typeof rawMap !== 'object') return [];
    const sessions = [];

    for (const [roomCode, room] of Object.entries(rawMap)) {
        if (!room || typeof room !== 'object') continue;
        const playersRaw = room.players && typeof room.players === 'object' ? room.players : {};
        const players = Object.entries(playersRaw)
            .filter(([, p]) => p && typeof p === 'object')
            .map(([uid, p]) => ({
                uid,
                nickname: String(p.nickname || 'Player'),
                score: Number(p.score) || 0,
                streak: Number(p.streak) || 0,
                bestStreak: Number(p.bestStreak) || Number(p.streak) || 0,
                correctCount: Number(p.correctCount) || 0,
                answeredCount: Number(p.answeredCount) || 0,
                currentStep: Number(p.currentStep) || 0,
                finishedAt: Number(p.finishedAt) || 0,
                isHost: Boolean(p.isHost),
                connected: p.connected !== false,
                joinedAt: Number(p.joinedAt) || 0
            }))
            .sort((a, b) => (b.score - a.score) || (a.joinedAt - b.joinedAt));

        const connectedCount = players.filter((p) => p.connected).length;
        sessions.push({
            roomCode: String(roomCode).toUpperCase(),
            quizTitle: String(room.quizTitle || 'Untitled Live Quiz'),
            hostUid: room.hostUid || null,
            hostName: String(room.hostName || 'Host'),
            hostParticipating: Boolean(room.hostParticipating),
            pacingMode: room.pacingMode === 'self_paced' ? 'self_paced' : 'wait_all',
            timerMode: ['question', 'quiz', 'none'].includes(room.timerMode) ? room.timerMode : 'question',
            questionOrderMode: ['original', 'shared_shuffle', 'per_player'].includes(room.questionOrderMode) ? room.questionOrderMode : 'original',
            scoringMode: room.scoringMode === 'accuracy_only' ? 'accuracy_only' : 'speed_streak',
            summaryOnly: Boolean(room.summaryOnly),
            status: String(room.status || 'lobby'),
            locked: Boolean(room.locked),
            paused: Boolean(room.paused),
            pausedBy: room.pausedBy || null,
            currentQuestionIndex: Number(room.currentQuestionIndex) || 0,
            totalQuestions: Number(room.totalQuestions) || (Array.isArray(room.questionsPublic) ? room.questionsPublic.length : 0),
            questionDurationSec: Number(room.questionDurationSec) || 20,
            quizTotalTimeSec: Number(room.quizTotalTimeSec) || 600,
            createdAt: Number(room.createdAt) || 0,
            endedAt: Number(room.endedAt) || 0,
            questionStartedAt: Number(room.questionStartedAt) || 0,
            adminNotice: room.adminNotice || null,
            endedByAdmin: Boolean(room.endedByAdmin),
            archivedOnly: false,
            playerCount: players.length,
            connectedCount,
            players
        });
    }

    return sessions.sort((a, b) => (b.createdAt - a.createdAt));
}

export function normalizeArchivedLiveReport(report = {}) {
    if (!report || typeof report !== 'object') return null;
    const roomCode = String(report.roomCode || '').trim().toUpperCase();
    if (!roomCode) return null;
    const lb = Array.isArray(report.topLeaderboard) ? report.topLeaderboard : [];
    const players = lb.map((p, idx) => ({
        uid: String(p?.uid || `${roomCode}_p${idx}`),
        nickname: String(p?.nickname || 'Player'),
        score: Number(p?.score) || 0,
        streak: Number(p?.streak) || 0,
        bestStreak: Number(p?.bestStreak) || Number(p?.streak) || 0,
        correctCount: Number(p?.correctCount) || 0,
        answeredCount: Number(p?.answeredCount) || 0,
        currentStep: Number(report.totalQuestions) || 0,
        finishedAt: Number(report.endedAt) || 0,
        isHost: Boolean(p?.isHost),
        connected: false,
        joinedAt: Number(p?.joinedAt) || 0
    }));

    return {
        roomCode,
        sessionId: String(report.sessionId || `${roomCode}_${report.createdAt || report.endedAt || 0}`),
        quizTitle: String(report.quizTitle || 'Untitled Live Quiz'),
        hostUid: report._parentUid || null,
        hostName: String(report.hostName || 'Host'),
        hostParticipating: players.some((p) => p.isHost),
        pacingMode: 'wait_all',
        timerMode: 'question',
        questionOrderMode: 'original',
        scoringMode: 'speed_streak',
        summaryOnly: false,
        status: 'finished',
        locked: false,
        paused: false,
        pausedBy: null,
        currentQuestionIndex: Math.max(0, (Number(report.totalQuestions) || 1) - 1),
        totalQuestions: Number(report.totalQuestions) || 0,
        questionDurationSec: 20,
        quizTotalTimeSec: 600,
        createdAt: Number(report.createdAt) || Number(report.endedAt) || 0,
        endedAt: Number(report.endedAt) || 0,
        questionStartedAt: 0,
        adminNotice: null,
        endedByAdmin: false,
        archivedOnly: true,
        playerCount: Number(report.playerCount) || players.length,
        connectedCount: 0,
        players
    };
}

export function mergeAdminLiveSessions(rtdbSessions = [], archivedReports = []) {
    const seenKeys = new Set();
    const merged = [];

    for (const room of rtdbSessions) {
        if (!room) continue;
        const key = `${room.roomCode}_${room.createdAt || 0}`;
        seenKeys.add(key);
        seenKeys.add(`${room.roomCode}`);
        merged.push(room);
    }

    for (const raw of archivedReports) {
        const norm = normalizeArchivedLiveReport(raw);
        if (!norm) continue;
        const exactKey = `${norm.roomCode}_${norm.createdAt || 0}`;
        // Deduplicate if RTDB still holds that exact room instance
        const matchesRtdb = merged.some(
            (r) => r.roomCode === norm.roomCode && (
                (r.createdAt && norm.createdAt && Math.abs(r.createdAt - norm.createdAt) < 10000) ||
                r.status !== 'finished'
            )
        );
        if (matchesRtdb || seenKeys.has(exactKey)) continue;
        seenKeys.add(exactKey);
        merged.push(norm);
    }

    return merged.sort((a, b) => {
        const aFinished = a.status === 'finished' ? 1 : 0;
        const bFinished = b.status === 'finished' ? 1 : 0;
        if (aFinished !== bFinished) return aFinished - bFinished;
        return (Number(b.createdAt || b.endedAt) || 0) - (Number(a.createdAt || a.endedAt) || 0);
    });
}

export function filterAdminLiveSessions(sessions = [], { search = '' } = {}) {
    const q = String(search || '').trim().toLowerCase();
    const list = Array.isArray(sessions) ? sessions : [];
    if (!q) return list;

    return list.filter((session) => {
        if (!session) return false;
        const playerTerms = Array.isArray(session.players)
            ? session.players.flatMap((p) => [p?.nickname, p?.uid])
            : [];
        const haystack = [
            session.roomCode,
            session.quizTitle,
            session.hostName,
            session.hostUid,
            session.status,
            ...playerTerms
        ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
        return haystack.includes(q);
    });
}

export async function handleAdminLiveSessions(req, res, deps = {}) {
    const guard = await guardAdminRequest(req, res, {
        allowedMethod: 'GET',
        requireCsrf: false,
        requireServiceAccount: true,
        rateKey: 'admin_live_sessions',
        maxPerMin: 60,
        deps
    });
    if (!guard.ok) return;

    const getRtdbJsonFn = deps.getRtdbJson || firebaseServer.getRtdbJson;
    const listGroupFn = deps.listFirestoreCollectionGroup
        || (typeof firebaseServer.listFirestoreCollectionGroup === 'function'
            ? firebaseServer.listFirestoreCollectionGroup
            : async () => []);

    try {
        const [rawMap, archivedDocs] = await Promise.all([
            getRtdbJsonFn('liveSessions'),
            listGroupFn('liveReports', 150).catch(() => [])
        ]);
        const rtdbSessions = normalizeLiveSessionsMap(rawMap || {});
        const allSessions = mergeAdminLiveSessions(rtdbSessions, archivedDocs || []);
        const sessions = filterAdminLiveSessions(allSessions, { search: req.query?.search });
        const totalActiveRooms = sessions.filter((s) => s.status !== 'finished').length;
        const totalFinishedRooms = sessions.filter((s) => s.status === 'finished').length;
        const totalPlayers = sessions.reduce((acc, s) => acc + (s.status !== 'finished' ? s.playerCount : 0), 0);

        res.status(200).json({
            sessions,
            totalActiveRooms,
            totalFinishedRooms,
            totalSessions: sessions.length,
            totalPlayers
        });
    } catch (err) {
        console.error('[api/admin/live-sessions] Error:', err);
        res.status(500).json({ error: err?.message || 'Failed to load live sessions.' });
    }
}

export default function handler(req, res) {
    return handleAdminLiveSessions(req, res);
}
