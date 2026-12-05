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
            await patchRtdbJsonFn(`liveSessions/${roomCode}`, {
                paused: true,
                pausedBy: 'admin'
            });
            details.paused = true;
            details.pausedBy = 'admin';
        } else if (action === 'resume_room') {
            await patchRtdbJsonFn(`liveSessions/${roomCode}`, {
                paused: false,
                pausedBy: null,
                remainingMsOnPause: null,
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
            const room = await getRtdbJsonFn(`liveSessions/${roomCode}`).catch(() => null);
            if (!room || typeof room !== 'object') {
                res.status(404).json({ error: `Room ${roomCode} not found.` });
                return;
            }
            if (String(room.status || '') === 'finished') {
                res.status(400).json({ error: 'Cannot kick players after a live quiz has finished.' });
                return;
            }
            if (room?.hostUid && targetPlayerUid === room.hostUid) {
                res.status(400).json({ error: 'Cannot kick the room host; use End Session or Delete Room instead.' });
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
                pausedBy: null,
                endedAt: Date.now(),
                endedByAdmin: true
            });
            details.status = 'finished';
        } else if (action === 'delete_room') {
            await deleteRtdbNodeFn(`liveSessionKeys/${roomCode}`).catch(() => {});
            await deleteRtdbNodeFn(`liveSessions/${roomCode}`);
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
            const isSelfPaced = room.pacingMode === 'self_paced';
            const isPerPlayer = room.questionOrderMode === 'per_player';
            const isSummaryOnly = Boolean(room.summaryOnly);
            const scoringMode = room.scoringMode === 'accuracy_only' ? 'accuracy_only' : 'speed_streak';

            const computePoints = (isCorrect, elapsed, durationMs, prevStreak, attemptNumber = 1) => {
                if (!isCorrect) return 0;
                const retryMult = Math.max(0.25, 1 - (Math.max(1, attemptNumber) - 1) * 0.25);
                let base = 1000;
                if (scoringMode !== 'accuracy_only') {
                    const speedRatio = Math.max(0, Math.min(1, 1 - (elapsed / durationMs)));
                    base = 500 + Math.round(500 * speedRatio) + Math.min(prevStreak * 50, 250);
                }
                return Math.round(base * retryMult);
            };

            if (status === 'lobby') {
                const now = Date.now();
                const nextStatus = totalQuestions > 0 ? (isSelfPaced ? 'active' : 'question') : 'finished';
                await patchRtdbJsonFn(`liveSessions/${roomCode}`, {
                    status: nextStatus,
                    currentQuestionIndex: 0,
                    questionStartedAt: now,
                    quizStartedAt: now,
                    paused: false,
                    pausedBy: null,
                    remainingMsOnPause: null
                });
                details.nextStatus = nextStatus;
                details.questionIndex = 0;
            } else if (status === 'active') {
                const keysRoot = await getRtdbJsonFn(`liveSessionKeys/${roomCode}/answers`).catch(() => ({})) || {};
                const playersMap = room.players || {};
                const allAnswers = room.answers || {};
                const durationMs = Math.max(1000, (Number(room.questionDurationSec) || 20) * 1000);
                const revealPatches = {};
                const answerNodePatches = {};
                const playerPatches = {};

                for (const [qIdx, qAnswers] of Object.entries(allAnswers)) {
                    if (!qAnswers || typeof qAnswers !== 'object') continue;
                    const keyDoc = keysRoot?.[qIdx] || null;
                    if (keyDoc) {
                        revealPatches[qIdx] = {
                            correctAnswer: keyDoc.correctAnswer ?? null,
                            explanation: keyDoc.explanation || ''
                        };
                    }
                    for (const [pUid, ans] of Object.entries(qAnswers)) {
                        if (!ans || typeof ans !== 'object' || typeof ans.isCorrect === 'boolean') continue;
                        const isCorrect = scoreLiveAnswerValue(keyDoc, ans.choice);
                        const pState = playerPatches[pUid] || playersMap[pUid] || {};
                        const prevStreak = Number(pState.streak) || 0;
                        const pts = computePoints(isCorrect, 0, durationMs, prevStreak, Number(ans.attemptNumber) || 1);
                        const newStreak = isCorrect ? prevStreak + 1 : 0;
                        answerNodePatches[`${qIdx}/${pUid}`] = {
                            ...ans,
                            isCorrect,
                            pointsAwarded: pts,
                            locked: true
                        };
                        if (playersMap[pUid]) {
                            playerPatches[pUid] = {
                                ...pState,
                                score: (Number(pState.score) || 0) + pts,
                                streak: newStreak,
                                bestStreak: Math.max(Number(pState.bestStreak) || 0, newStreak),
                                answeredCount: (Number(pState.answeredCount) || 0) + 1,
                                correctCount: (Number(pState.correctCount) || 0) + (isCorrect ? 1 : 0)
                            };
                        }
                    }
                }
                if (Object.keys(answerNodePatches).length > 0) {
                    await patchRtdbJsonFn(`liveSessions/${roomCode}/answers`, answerNodePatches);
                }
                if (Object.keys(playerPatches).length > 0) {
                    await patchRtdbJsonFn(`liveSessions/${roomCode}/players`, playerPatches);
                }
                await patchRtdbJsonFn(`liveSessions/${roomCode}`, {
                    status: 'finished',
                    paused: false,
                    pausedBy: null,
                    endedAt: Date.now(),
                    ...(Object.keys(revealPatches).length > 0 ? { revealedAnswer: { ...(room.revealedAnswer || {}), ...revealPatches } } : {})
                });
                details.nextStatus = 'finished';
            } else if (status === 'question') {
                const keysRoot = await getRtdbJsonFn(`liveSessionKeys/${roomCode}/answers`).catch(() => ({})) || {};
                const playersMap = room.players || {};
                const durationMs = Math.max(1000, (Number(room.questionDurationSec) || 20) * 1000);
                const startedAt = Number(room.questionStartedAt) || Date.now();

                const playerPatches = {};
                const answerPathPatches = {};
                const perPlayerReveals = {};

                for (const [pUid, pState] of Object.entries(playersMap)) {
                    if (!pState || typeof pState !== 'object') continue;
                    const canonicalIdx = (isPerPlayer && Array.isArray(pState.questionOrder) && currentIdx < pState.questionOrder.length)
                        ? (Number(pState.questionOrder[currentIdx]) || 0)
                        : currentIdx;
                    const keyDoc = keysRoot?.[canonicalIdx] || null;
                    const ans = room.answers?.[canonicalIdx]?.[pUid];

                    if (ans && typeof ans === 'object' && typeof ans.isCorrect !== 'boolean') {
                        const isCorrect = scoreLiveAnswerValue(keyDoc, ans.choice);
                        const elapsed = Math.max(0, (Number(ans.submittedAt) || Date.now()) - startedAt);
                        const prevStreak = Number(pState.streak) || 0;
                        const pointsAwarded = computePoints(isCorrect, elapsed, durationMs, prevStreak, Number(ans.attemptNumber) || 1);
                        const newStreak = isCorrect ? prevStreak + 1 : 0;

                        answerPathPatches[`${canonicalIdx}/${pUid}`] = {
                            ...ans,
                            isCorrect,
                            pointsAwarded,
                            locked: true
                        };
                        playerPatches[pUid] = {
                            ...pState,
                            score: (Number(pState.score) || 0) + pointsAwarded,
                            streak: newStreak,
                            bestStreak: Math.max(Number(pState.bestStreak) || 0, newStreak),
                            answeredCount: (Number(pState.answeredCount) || 0) + 1,
                            correctCount: (Number(pState.correctCount) || 0) + (isCorrect ? 1 : 0)
                        };
                    }

                    if (isPerPlayer && keyDoc && !isSummaryOnly) {
                        perPlayerReveals[pUid] = {
                            questionIndex: canonicalIdx,
                            correctAnswer: keyDoc.correctAnswer ?? null,
                            explanation: keyDoc.explanation || ''
                        };
                    }
                }

                if (Object.keys(answerPathPatches).length > 0) {
                    await patchRtdbJsonFn(`liveSessions/${roomCode}/answers`, answerPathPatches);
                }
                if (Object.keys(playerPatches).length > 0) {
                    await patchRtdbJsonFn(`liveSessions/${roomCode}/players`, playerPatches);
                }

                const keyDoc = keysRoot?.[currentIdx] || null;
                const roomPatch = {
                    status: 'reveal',
                    paused: false,
                    pausedBy: null,
                    remainingMsOnPause: null
                };
                if (isPerPlayer && !isSummaryOnly && Object.keys(perPlayerReveals).length > 0) {
                    roomPatch[`revealedPerPlayer/${currentIdx}`] = perPlayerReveals;
                } else if (!isPerPlayer && !isSummaryOnly) {
                    roomPatch[`revealedAnswer/${currentIdx}`] = keyDoc
                        ? { correctAnswer: keyDoc.correctAnswer ?? null, explanation: keyDoc.explanation || '' }
                        : { correctAnswer: null, explanation: '' };
                }

                await patchRtdbJsonFn(`liveSessions/${roomCode}`, roomPatch);
                details.nextStatus = 'reveal';
                details.questionIndex = currentIdx;
            } else if (status === 'reveal') {
                await patchRtdbJsonFn(`liveSessions/${roomCode}`, {
                    status: 'leaderboard',
                    paused: false,
                    pausedBy: null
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
                        paused: false,
                        pausedBy: null,
                        remainingMsOnPause: null
                    });
                    details.nextStatus = 'question';
                    details.questionIndex = nextIdx;
                } else {
                    await patchRtdbJsonFn(`liveSessions/${roomCode}`, {
                        status: 'finished',
                        paused: false,
                        pausedBy: null,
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
