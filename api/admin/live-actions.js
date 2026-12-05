// api/admin/live-actions.js
// POST /api/admin/live-actions — Admin live quiz moderation & control with audit logging.

import { guardAdminRequest } from './_adminGuard.js';
import {
    getRtdbJson as defaultGetRtdbJson,
    patchRtdbJson as defaultPatchRtdbJson,
    deleteRtdbNode as defaultDeleteRtdbNode,
    writeAdminAuditLog as defaultWriteAdminAuditLog
} from '../_firebaseServer.js';

const SUPPORTED_LIVE_ACTIONS = new Set([
    'lock_room',
    'unlock_room',
    'pause_room',
    'resume_room',
    'advance_phase',
    'broadcast_notice',
    'kick_player',
    'end_session',
    'delete_room'
]);

const ROOM_CODE_REGEX = /^[A-Z0-9]{4,10}$/;

function parseBody(rawBody) {
    if (!rawBody) return {};
    if (typeof rawBody === 'string') {
        try {
            return JSON.parse(rawBody);
        } catch {
            return {};
        }
    }
    return typeof rawBody === 'object' ? rawBody : {};
}

function scoreLiveAnswerValue(keyRecord, choice) {
    if (!keyRecord || choice === null || choice === undefined || choice === '') return false;
    const type = String(keyRecord.type || 'multiple-choice').trim().toLowerCase();
    const correct = keyRecord.correctAnswer;
    if (type === 'enumeration') {
        const expectedList = (Array.isArray(correct) ? correct : String(correct || '').split(/[,|\n]/))
            .map((s) => String(s || '').trim().toLowerCase())
            .filter(Boolean)
            .sort();
        const actualList = (Array.isArray(choice) ? choice : String(choice || '').split(/[,|\n]/))
            .map((s) => String(s || '').trim().toLowerCase())
            .filter(Boolean)
            .sort();
        return expectedList.length > 0
            && expectedList.length === actualList.length
            && expectedList.every((v, idx) => v === actualList[idx]);
    }
    return String(choice).trim().toLowerCase() === String(correct ?? '').trim().toLowerCase();
}

export async function handleAdminLiveActions(req, res, deps = {}) {
    const guard = await guardAdminRequest(req, res, {
        allowedMethod: 'POST',
        requireCsrf: true,
        requireServiceAccount: true,
        rateKey: 'admin_live_actions',
        maxPerMin: 60,
        deps
    });
    if (!guard.ok) return;

    const admin = guard.admin;
    const body = parseBody(req.body);
    const action = String(body.action || '').trim();
    const roomCode = String(body.roomCode || '').trim().toUpperCase();

    if (!SUPPORTED_LIVE_ACTIONS.has(action)) {
        res.status(400).json({ error: `Unsupported live action: ${action || '(none)'}` });
        return;
    }
    if (!ROOM_CODE_REGEX.test(roomCode)) {
        res.status(400).json({ error: 'Invalid roomCode. Expected 4-10 uppercase alphanumeric characters.' });
        return;
    }

    const getRtdbJsonFn = deps.getRtdbJson || defaultGetRtdbJson;
    const patchRtdbJsonFn = deps.patchRtdbJson || defaultPatchRtdbJson;
    const deleteRtdbNodeFn = deps.deleteRtdbNode || defaultDeleteRtdbNode;
    const writeAdminAuditLogFn = deps.writeAdminAuditLog || defaultWriteAdminAuditLog;

    const details = { roomCode };

    try {
        if (action === 'lock_room') {
            await patchRtdbJsonFn(`liveSessions/${roomCode}`, { locked: true });
            details.locked = true;
        } else if (action === 'unlock_room') {
            await patchRtdbJsonFn(`liveSessions/${roomCode}`, { locked: false });
            details.locked = false;
        } else if (action === 'pause_room') {
            await patchRtdbJsonFn(`liveSessions/${roomCode}`, { paused: true });
            details.paused = true;
        } else if (action === 'resume_room') {
            await patchRtdbJsonFn(`liveSessions/${roomCode}`, {
                paused: false,
                questionStartedAt: Date.now()
            });
            details.paused = false;
        } else if (action === 'broadcast_notice') {
            const message = String(body.message || '').trim().slice(0, 240);
            if (!message) {
                res.status(400).json({ error: 'Notice message cannot be empty.' });
                return;
            }
            const adminNotice = {
                message,
                sentAt: Date.now(),
                from: admin.email || 'Admin'
            };
            await patchRtdbJsonFn(`liveSessions/${roomCode}`, { adminNotice });
            details.message = message;
        } else if (action === 'kick_player') {
            const targetPlayerUid = String(body.targetPlayerUid || '').trim();
            if (!targetPlayerUid || targetPlayerUid.length > 128) {
                res.status(400).json({ error: 'Valid targetPlayerUid is required.' });
                return;
            }
            await deleteRtdbNodeFn(`liveSessions/${roomCode}/players/${targetPlayerUid}`);
            await patchRtdbJsonFn(`liveSessions/${roomCode}/kicked`, {
                [targetPlayerUid]: Date.now()
            });
            details.targetPlayerUid = targetPlayerUid;
        } else if (action === 'end_session') {
            await patchRtdbJsonFn(`liveSessions/${roomCode}`, {
                status: 'finished',
                paused: false,
                endedAt: Date.now(),
                endedByAdmin: true
            });
            details.status = 'finished';
        } else if (action === 'delete_room') {
            await deleteRtdbNodeFn(`liveSessions/${roomCode}`);
            await deleteRtdbNodeFn(`liveSessionKeys/${roomCode}`).catch(() => {});
            details.deleted = true;
        } else if (action === 'advance_phase') {
            const room = await getRtdbJsonFn(`liveSessions/${roomCode}`);
            if (!room || typeof room !== 'object') {
                res.status(404).json({ error: `Room ${roomCode} not found.` });
                return;
            }

            const status = String(room.status || 'lobby');
            const currentIdx = Number(room.currentQuestionIndex) || 0;
            const totalQuestions = Number(room.totalQuestions)
                || (Array.isArray(room.questionsPublic) ? room.questionsPublic.length : 0);

            if (status === 'lobby') {
                await patchRtdbJsonFn(`liveSessions/${roomCode}`, {
                    status: totalQuestions > 0 ? 'question' : 'finished',
                    currentQuestionIndex: 0,
                    questionStartedAt: Date.now(),
                    paused: false
                });
                details.nextStatus = totalQuestions > 0 ? 'question' : 'finished';
                details.questionIndex = 0;
            } else if (status === 'question') {
                const keyDoc = await getRtdbJsonFn(`liveSessionKeys/${roomCode}/answers/${currentIdx}`).catch(() => null);
                const answersMap = room.answers?.[currentIdx] || {};
                const playersMap = room.players || {};
                const durationMs = Math.max(1000, (Number(room.questionDurationSec) || 20) * 1000);
                const startedAt = Number(room.questionStartedAt) || Date.now();

                const playerPatches = {};
                const answerPatches = {};
                for (const [pUid, ans] of Object.entries(answersMap)) {
                    if (!ans || typeof ans !== 'object') continue;
                    if (typeof ans.isCorrect === 'boolean') continue;
                    const isCorrect = scoreLiveAnswerValue(keyDoc, ans.choice);
                    const pState = playersMap[pUid] || {};
                    const elapsed = Math.max(0, (Number(ans.submittedAt) || Date.now()) - startedAt);
                    const speedRatio = Math.max(0, Math.min(1, 1 - (elapsed / durationMs)));
                    const prevStreak = Number(pState.streak) || 0;
                    const pointsAwarded = isCorrect
                        ? 500 + Math.round(500 * speedRatio) + Math.min(prevStreak * 50, 250)
                        : 0;
                    answerPatches[pUid] = {
                        ...ans,
                        isCorrect,
                        pointsAwarded
                    };
                    if (playersMap[pUid]) {
                        playerPatches[pUid] = {
                            ...pState,
                            score: (Number(pState.score) || 0) + pointsAwarded,
                            streak: isCorrect ? prevStreak + 1 : 0
                        };
                    }
                }

                if (Object.keys(answerPatches).length > 0) {
                    await patchRtdbJsonFn(`liveSessions/${roomCode}/answers/${currentIdx}`, answerPatches);
                }
                if (Object.keys(playerPatches).length > 0) {
                    await patchRtdbJsonFn(`liveSessions/${roomCode}/players`, playerPatches);
                }

                await patchRtdbJsonFn(`liveSessions/${roomCode}`, {
                    status: 'reveal',
                    paused: false,
                    [`revealedAnswer/${currentIdx}`]: keyDoc
                        ? { correctAnswer: keyDoc.correctAnswer ?? null, explanation: keyDoc.explanation || '' }
                        : { correctAnswer: null, explanation: '' }
                });
                details.nextStatus = 'reveal';
                details.questionIndex = currentIdx;
            } else if (status === 'reveal') {
                await patchRtdbJsonFn(`liveSessions/${roomCode}`, {
                    status: 'leaderboard',
                    paused: false
                });
                details.nextStatus = 'leaderboard';
                details.questionIndex = currentIdx;
            } else if (status === 'leaderboard') {
                const nextIdx = currentIdx + 1;
                if (nextIdx < totalQuestions) {
                    await patchRtdbJsonFn(`liveSessions/${roomCode}`, {
                        status: 'question',
                        currentQuestionIndex: nextIdx,
                        questionStartedAt: Date.now(),
                        paused: false
                    });
                    details.nextStatus = 'question';
                    details.questionIndex = nextIdx;
                } else {
                    await patchRtdbJsonFn(`liveSessions/${roomCode}`, {
                        status: 'finished',
                        paused: false,
                        endedAt: Date.now()
                    });
                    details.nextStatus = 'finished';
                }
            } else {
                details.nextStatus = 'finished';
            }
        }

        const auditDoc = await writeAdminAuditLogFn({
            actorUid: admin.uid,
            actorEmail: admin.email || null,
            action,
            targetUid: `room:${roomCode}`,
            details
        }).catch(() => null);

        res.status(200).json({
            ok: true,
            action,
            roomCode,
            auditLogId: auditDoc?._id || null,
            details
        });
    } catch (err) {
        console.error(`[api/admin/live-actions] ${action} failed:`, err);
        res.status(500).json({ error: err?.message || `Failed to execute live action "${action}".` });
    }
}

export default function handler(req, res) {
    return handleAdminLiveActions(req, res);
}
