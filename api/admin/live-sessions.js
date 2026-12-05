// api/admin/live-sessions.js
// GET /api/admin/live-sessions — Lists active and recent live multiplayer rooms for Admin Control.

import { guardAdminRequest } from './_adminGuard.js';
import { getRtdbJson as defaultGetRtdbJson } from '../_firebaseServer.js';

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
            status: String(room.status || 'lobby'),
            locked: Boolean(room.locked),
            paused: Boolean(room.paused),
            currentQuestionIndex: Number(room.currentQuestionIndex) || 0,
            totalQuestions: Number(room.totalQuestions) || (Array.isArray(room.questionsPublic) ? room.questionsPublic.length : 0),
            questionDurationSec: Number(room.questionDurationSec) || 20,
            createdAt: Number(room.createdAt) || 0,
            questionStartedAt: Number(room.questionStartedAt) || 0,
            adminNotice: room.adminNotice || null,
            endedByAdmin: Boolean(room.endedByAdmin),
            playerCount: players.length,
            connectedCount,
            players
        });
    }

    return sessions.sort((a, b) => (b.createdAt - a.createdAt));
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

    const getRtdbJsonFn = deps.getRtdbJson || defaultGetRtdbJson;

    try {
        const rawMap = await getRtdbJsonFn('liveSessions');
        const sessions = normalizeLiveSessionsMap(rawMap || {});
        const totalActiveRooms = sessions.filter((s) => s.status !== 'finished').length;
        const totalPlayers = sessions.reduce((acc, s) => acc + s.playerCount, 0);

        res.status(200).json({
            sessions,
            totalActiveRooms,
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
