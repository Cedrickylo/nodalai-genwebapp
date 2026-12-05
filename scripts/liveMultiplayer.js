// scripts/liveMultiplayer.js
// Stage 3: Live Multiplayer Quiz Sessions (Realtime Database) & Conditional Legacy Puter Gate.

import { state, elements } from './state.js';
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
import { firebaseAdapter } from './adapters/firebaseAdapter.js';
import { isAppOnline } from './networkStatus.js';
import {
    showToast,
    customAlert,
    customConfirm,
    showView,
    openAccountAsModal,
    openModalWithAnimation,
    closeModalWithAnimation,
    showLoadingOverlay,
    hideLoadingOverlay
} from './helpers.js';

let cachedRtdbModule = null;
let initialized = false;
let activeRoomCode = null;
let activeMode = null; // 'host' | 'player' | null
let activeUid = null;
let pendingHostQuizKey = null;
let roomUnsubscribe = null;
let disconnectHandlerRef = null;
let timerInterval = null;
let latestRoomData = null;
let lastObservedPhaseKey = '';
let lastRenderedAnswerKey = '';
let isTransitioningPhase = false;
let selectedPlayerChoice = null;
let archivedFinishedRoomCode = null;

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

export function buildLiveSessionPayloads(quiz, hostInfo = {}, options = {}) {
    if (!quiz || !Array.isArray(quiz.questions) || quiz.questions.length === 0) {
        throw new Error('Cannot host a live session for an empty quiz.');
    }
    const shuffleQuestions = Boolean(options.shuffleQuestions);
    const questionDurationSec = Math.min(120, Math.max(10, Number(options.questionDurationSec) || 20));
    const sourceQuestions = quiz.questions.map((q) => ({ ...q }));

    if (shuffleQuestions) {
        for (let i = sourceQuestions.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [sourceQuestions[i], sourceQuestions[j]] = [sourceQuestions[j], sourceQuestions[i]];
        }
    }

    const questionsPublic = sourceQuestions.map((q, idx) => {
        const type = String(q.type || quiz.config?.questionType || 'multiple-choice').trim().toLowerCase();
        return {
            index: idx,
            prompt: String(q.question || q.prompt || `Question ${idx + 1}`),
            type,
            options: Array.isArray(q.options) ? q.options.map((opt) => String(opt)) : []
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
    const publicSession = {
        hostUid: String(hostInfo.uid || ''),
        hostName: String(hostInfo.displayName || 'Host'),
        quizTitle: String(quiz.fileName || quiz.title || 'Live Quiz'),
        status: 'lobby',
        locked: false,
        paused: false,
        currentQuestionIndex: 0,
        questionStartedAt: 0,
        questionDurationSec,
        totalQuestions: questionsPublic.length,
        createdAt: now,
        questionsPublic
    };

    const privateKeyPayload = {
        hostUid: String(hostInfo.uid || ''),
        answers: keyAnswers
    };

    return { publicSession, privateKeyPayload };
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

export function calculateLivePoints(isCorrect, elapsedMs = 0, durationSec = 20, prevStreak = 0) {
    if (!isCorrect) return 0;
    const totalMs = Math.max(1000, (Number(durationSec) || 20) * 1000);
    const clampedElapsed = Math.max(0, Math.min(totalMs, Number(elapsedMs) || 0));
    const speedRatio = Math.max(0, Math.min(1, 1 - (clampedElapsed / totalMs)));
    const speedBonus = Math.round(500 * speedRatio);
    const streakBonus = Math.min((Number(prevStreak) || 0) * 50, 250);
    return 500 + speedBonus + streakBonus;
}

export function buildSortedLeaderboard(playersMap = {}) {
    if (!playersMap || typeof playersMap !== 'object') return [];
    return Object.entries(playersMap)
        .filter(([, p]) => p && typeof p === 'object')
        .map(([uid, p]) => ({
            uid,
            nickname: String(p.nickname || 'Player'),
            score: Number(p.score) || 0,
            streak: Number(p.streak) || 0,
            connected: p.connected !== false,
            joinedAt: Number(p.joinedAt) || 0
        }))
        .sort((a, b) => (b.score - a.score) || (b.streak - a.streak) || (a.joinedAt - b.joinedAt));
}

async function handleGateFailure(gateResult, retryFn) {
    if (gateResult.reason === 'migration_required') {
        const goMigrate = await customConfirm(
            `${escapeHtml(gateResult.message)}<br><br>Launch the 1-click Migration Wizard now? Once complete, you'll be taken right back to Live Multiplayer.`,
            gateResult.title || 'Upgrade Your Account',
            'Migrate to Nodal Account',
            'Cancel',
            false
        );
        if (goMigrate) {
            const { openPuterToFirebaseWizard } = await import('./puterToFirebaseWizard.js');
            await openPuterToFirebaseWizard({
                onComplete: async () => {
                    if (typeof retryFn === 'function') {
                        await retryFn();
                    }
                }
            });
        }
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

export async function openHostLiveSetup(quizKey) {
    if (!isAppOnline()) {
        showToast('Live Multiplayer requires an internet connection.', 3500, 'warning');
        return;
    }
    const gate = checkFeatureAccess('live_multiplayer_host');
    if (!gate.allowed) {
        await handleGateFailure(gate, () => openHostLiveSetup(quizKey));
        return;
    }

    const quiz = state.quizHistory?.[quizKey];
    if (!quiz || !Array.isArray(quiz.questions) || quiz.questions.length === 0) {
        showToast('Quiz has no questions to host.', 3000, 'error');
        return;
    }

    pendingHostQuizKey = quizKey;
    const modal = document.getElementById('live-host-setup-modal');
    const titleEl = document.getElementById('live-host-setup-quiz-title');
    if (titleEl) {
        titleEl.textContent = `${quiz.fileName || 'Untitled Quiz'} (${quiz.questions.length} questions)`;
    }
    if (modal) {
        openModalWithAnimation(modal);
    }
}

export async function openJoinLiveModal(prefillCode = '') {
    if (!isAppOnline()) {
        showToast('Joining a Live Quiz requires an internet connection.', 3500, 'warning');
        return;
    }
    const gate = checkFeatureAccess('live_multiplayer_join');
    if (!gate.allowed) {
        await handleGateFailure(gate, () => openJoinLiveModal(prefillCode));
        return;
    }

    const modal = document.getElementById('live-join-modal');
    const codeInput = document.getElementById('live-join-code-input');
    const nickInput = document.getElementById('live-join-nickname-input');

    if (codeInput) {
        codeInput.value = String(prefillCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
    }
    if (nickInput) {
        const user = await getCurrentUser().catch(() => state.currentUser);
        if (user?.displayName) {
            nickInput.value = user.displayName;
        } else if (!nickInput.value) {
            nickInput.value = '';
        }
    }

    if (modal) {
        openModalWithAnimation(modal);
        setTimeout(() => {
            if (codeInput && !codeInput.value) codeInput.focus();
            else nickInput?.focus();
        }, 60);
    }
}

export async function cleanupActiveLiveSession({ cancelHostRoom = false } = {}) {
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

    activeRoomCode = null;
    activeMode = null;
    activeUid = null;
    latestRoomData = null;
    lastObservedPhaseKey = '';
    lastRenderedAnswerKey = '';
    selectedPlayerChoice = null;

    if (prevCode) {
        try {
            const [db, { ref, update, remove }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
            if (cancelHostRoom && prevMode === 'host') {
                await remove(ref(db, `liveSessionKeys/${prevCode}`)).catch(() => {});
                await remove(ref(db, `liveSessions/${prevCode}`)).catch(() => {});
            } else if (prevMode === 'player' && prevUid) {
                await update(ref(db, `liveSessions/${prevCode}/players/${prevUid}`), {
                    connected: false
                }).catch(() => {});
            }
        } catch {}
    }
}

function updateLiveHeaderBanner(room) {
    const noticeBanner = document.getElementById('live-admin-notice-banner');
    const noticeText = document.getElementById('live-admin-notice-text');
    const roomBadge = document.getElementById('live-room-badge');
    const headerTitle = document.getElementById('live-header-title');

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
}

function renderHostView(room) {
    const hostWrap = document.getElementById('live-host-container');
    const playerWrap = document.getElementById('live-player-container');
    if (hostWrap) hostWrap.classList.remove('hidden');
    if (playerWrap) playerWrap.classList.add('hidden');

    const status = String(room?.status || 'lobby');
    const panels = ['lobby', 'question', 'reveal', 'leaderboard', 'finished'];
    panels.forEach((p) => {
        const el = document.getElementById(`live-host-${p}`);
        if (el) el.classList.toggle('hidden', p !== status);
    });

    const leaderboard = buildSortedLeaderboard(room?.players || {});
    const totalQ = Number(room?.totalQuestions) || (Array.isArray(room?.questionsPublic) ? room.questionsPublic.length : 0);
    const qIdx = Number(room?.currentQuestionIndex) || 0;
    const questionObj = room?.questionsPublic?.[qIdx] || null;

    if (status === 'lobby') {
        const codeEl = document.getElementById('live-host-room-code');
        const playersCountEl = document.getElementById('live-host-lobby-count');
        const playersGrid = document.getElementById('live-host-lobby-players');
        const lockBtn = document.getElementById('live-host-lock-btn');
        const startBtn = document.getElementById('live-host-start-btn');

        if (codeEl) codeEl.textContent = activeRoomCode || '------';
        if (playersCountEl) playersCountEl.textContent = `${leaderboard.length} joined`;
        if (lockBtn) {
            lockBtn.textContent = room?.locked ? 'Unlock Room' : 'Lock Room';
        }
        if (startBtn) {
            startBtn.disabled = leaderboard.length === 0;
            startBtn.classList.toggle('opacity-60', leaderboard.length === 0);
        }
        if (playersGrid) {
            if (!leaderboard.length) {
                playersGrid.innerHTML = '<div class="col-span-full text-center py-6 text-xs sm:text-sm text-gray-400">Waiting for participants to join with the room code above...</div>';
            } else {
                playersGrid.innerHTML = leaderboard.map((p) => `
                    <div class="flex items-center justify-between gap-2 bg-gray-900/70 border border-gray-700/70 rounded-xl px-3 py-2 text-xs">
                        <div class="flex items-center gap-2 min-w-0">
                            <span class="w-2 h-2 rounded-full shrink-0 ${p.connected ? 'bg-emerald-400' : 'bg-gray-500'}"></span>
                            <span class="font-semibold text-white truncate">${escapeHtml(p.nickname)}</span>
                        </div>
                        <button type="button" class="live-kick-player-btn text-red-300 hover:text-red-200 text-[11px] font-semibold bg-transparent border-0 cursor-pointer shrink-0" data-player-uid="${escapeHtml(p.uid)}">Remove</button>
                    </div>
                `).join('');
            }
        }
    } else if (status === 'question') {
        const progressEl = document.getElementById('live-host-q-progress');
        const promptEl = document.getElementById('live-host-q-prompt');
        const answeredCountEl = document.getElementById('live-host-answered-count');
        const pauseBadgeEl = document.getElementById('live-host-paused-badge');
        const optionsPreview = document.getElementById('live-host-q-options');

        if (progressEl) progressEl.textContent = `Question ${qIdx + 1} of ${totalQ}`;
        if (promptEl) promptEl.textContent = questionObj?.prompt || '';
        if (pauseBadgeEl) pauseBadgeEl.classList.toggle('hidden', !room?.paused);

        const answersForQ = room?.answers?.[qIdx] || {};
        const submittedCount = Object.keys(answersForQ).length;
        const connectedCount = leaderboard.filter((p) => p.connected).length || leaderboard.length;
        if (answeredCountEl) {
            answeredCountEl.textContent = `${submittedCount} / ${leaderboard.length} answered`;
        }
        if (optionsPreview) {
            const opts = Array.isArray(questionObj?.options) ? questionObj.options : [];
            optionsPreview.innerHTML = opts.length > 0
                ? opts.map((o, i) => `<div class="bg-gray-900/60 border border-gray-700/60 rounded-xl px-3.5 py-2.5 text-xs sm:text-sm text-gray-200"><span class="font-bold text-blue-300 mr-2">${String.fromCharCode(65 + i)}.</span>${escapeHtml(o)}</div>`).join('')
                : `<div class="col-span-full text-xs text-gray-400 italic">Type: ${escapeHtml(questionObj?.type || 'open-ended')}</div>`;
        }

        if (!room?.paused && connectedCount > 0 && submittedCount >= connectedCount && !isTransitioningPhase) {
            hostRevealCurrentQuestion();
        }
    } else if (status === 'reveal') {
        const revAnswerEl = document.getElementById('live-host-reveal-answer');
        const revExplEl = document.getElementById('live-host-reveal-explanation');
        const revStatsEl = document.getElementById('live-host-reveal-stats');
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
        if (revStatsEl) {
            const answersArr = Object.values(room?.answers?.[qIdx] || {});
            const correctTotal = answersArr.filter((a) => a?.isCorrect === true).length;
            const pct = answersArr.length > 0 ? Math.round((correctTotal / answersArr.length) * 100) : 0;
            revStatsEl.textContent = `${correctTotal} of ${answersArr.length} answered correctly (${pct}%)`;
        }
    } else if (status === 'leaderboard') {
        const listEl = document.getElementById('live-host-leaderboard-list');
        const nextBtn = document.getElementById('live-host-next-btn');
        if (nextBtn) {
            nextBtn.textContent = (qIdx + 1 < totalQ) ? 'Next Question' : 'Finish Quiz & Save Report';
        }
        if (listEl) {
            listEl.innerHTML = leaderboard.slice(0, 10).map((p, idx) => `
                <div class="flex items-center justify-between bg-gray-900/60 border border-gray-700/70 rounded-xl px-4 py-2.5 text-sm">
                    <div class="flex items-center gap-3 min-w-0">
                        <span class="w-6 text-center font-bold ${idx === 0 ? 'text-yellow-300' : idx === 1 ? 'text-gray-200' : idx === 2 ? 'text-amber-400' : 'text-gray-400'}">#${idx + 1}</span>
                        <span class="font-semibold text-white truncate">${escapeHtml(p.nickname)}</span>
                        ${p.streak > 1 ? `<span class="text-[11px] px-2 py-0.5 rounded-full bg-orange-500/20 text-orange-300 border border-orange-500/30">${p.streak}x streak</span>` : ''}
                    </div>
                    <span class="font-mono font-bold text-emerald-300">${p.score} pts</span>
                </div>
            `).join('');
        }
    } else if (status === 'finished') {
        const podiumEl = document.getElementById('live-host-podium');
        if (podiumEl) {
            podiumEl.innerHTML = leaderboard.slice(0, 10).map((p, idx) => `
                <div class="flex items-center justify-between bg-gray-900/70 border ${idx === 0 ? 'border-yellow-500/40' : 'border-gray-700/70'} rounded-xl px-4 py-3 text-sm">
                    <div class="flex items-center gap-3 min-w-0">
                        <span class="font-bold text-base ${idx === 0 ? 'text-yellow-300' : 'text-blue-300'}">#${idx + 1}</span>
                        <span class="font-bold text-white truncate">${escapeHtml(p.nickname)}</span>
                    </div>
                    <span class="font-mono font-bold text-emerald-300">${p.score} pts</span>
                </div>
            `).join('');
        }

        if (activeRoomCode && archivedFinishedRoomCode !== activeRoomCode && activeUid) {
            archivedFinishedRoomCode = activeRoomCode;
            firebaseAdapter.saveLiveReport(activeUid, {
                sessionId: `${activeRoomCode}_${room.createdAt || Date.now()}`,
                roomCode: activeRoomCode,
                quizTitle: room.quizTitle || 'Live Quiz',
                totalQuestions: totalQ,
                playerCount: leaderboard.length,
                topLeaderboard: leaderboard.slice(0, 15),
                endedAt: room.endedAt || Date.now()
            }).catch((err) => {
                console.warn('[Stage3] Failed to archive live report:', err);
            });
        }
    }
}

function renderPlayerQuestionInputs(questionObj, alreadySubmittedChoice) {
    const areaEl = document.getElementById('live-player-answer-area');
    const submitBtn = document.getElementById('live-player-submit-btn');
    if (!areaEl) return;

    const qType = String(questionObj?.type || 'multiple-choice').trim().toLowerCase();
    const isLocked = alreadySubmittedChoice !== undefined;

    if (qType === 'multiple-choice' || qType === 'true-or-false') {
        const opts = (Array.isArray(questionObj?.options) && questionObj.options.length > 0)
            ? questionObj.options
            : (qType === 'true-or-false' ? ['True', 'False'] : []);
        if (submitBtn) submitBtn.classList.add('hidden');

        areaEl.innerHTML = `<div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">${opts.map((opt, idx) => {
            const isSelected = isLocked && String(alreadySubmittedChoice) === String(opt);
            return `
                <button type="button" ${isLocked ? 'disabled' : ''}
                    class="live-player-choice-btn text-left p-3.5 rounded-xl border text-xs sm:text-sm font-semibold transition cursor-pointer ${isSelected ? 'bg-blue-600/30 border-blue-400 text-white' : 'bg-gray-900/70 hover:bg-gray-800 border-gray-600/80 text-gray-100'} ${isLocked && !isSelected ? 'opacity-50 cursor-not-allowed' : ''}"
                    data-choice="${escapeHtml(opt)}">
                    <span class="font-bold text-blue-300 mr-2">${String.fromCharCode(65 + idx)}.</span>${escapeHtml(opt)}
                </button>
            `;
        }).join('')}</div>`;
    } else if (qType === 'enumeration') {
        if (submitBtn) {
            submitBtn.classList.toggle('hidden', isLocked);
            submitBtn.disabled = isLocked;
        }
        const prevText = isLocked
            ? (Array.isArray(alreadySubmittedChoice) ? alreadySubmittedChoice.join(', ') : String(alreadySubmittedChoice))
            : '';
        areaEl.innerHTML = `
            <div class="space-y-1.5">
                <label for="live-player-text-answer" class="block text-xs text-gray-400">Enter answers separated by commas or new lines:</label>
                <textarea id="live-player-text-answer" rows="3" ${isLocked ? 'disabled' : ''} placeholder="Item 1, Item 2, ..." class="w-full bg-gray-900/80 border border-gray-600/80 focus:border-blue-500 rounded-xl px-3.5 py-2.5 text-sm text-white placeholder-gray-500 outline-none">${escapeHtml(prevText)}</textarea>
            </div>
        `;
    } else {
        if (submitBtn) {
            submitBtn.classList.toggle('hidden', isLocked);
            submitBtn.disabled = isLocked;
        }
        const prevText = isLocked ? String(alreadySubmittedChoice) : '';
        areaEl.innerHTML = `
            <div class="space-y-1.5">
                <label for="live-player-text-answer" class="block text-xs text-gray-400">Type your answer:</label>
                <input id="live-player-text-answer" type="text" ${isLocked ? 'disabled' : ''} value="${escapeHtml(prevText)}" placeholder="Your answer..." class="w-full bg-gray-900/80 border border-gray-600/80 focus:border-blue-500 rounded-xl px-3.5 py-2.5 text-sm text-white placeholder-gray-500 outline-none">
            </div>
        `;
    }
}

function renderPlayerView(room) {
    const hostWrap = document.getElementById('live-host-container');
    const playerWrap = document.getElementById('live-player-container');
    if (hostWrap) hostWrap.classList.add('hidden');
    if (playerWrap) playerWrap.classList.remove('hidden');

    const status = String(room?.status || 'lobby');
    const panels = ['lobby', 'question', 'reveal', 'leaderboard', 'finished'];
    panels.forEach((p) => {
        const el = document.getElementById(`live-player-${p}`);
        if (el) el.classList.toggle('hidden', p !== status);
    });

    const leaderboard = buildSortedLeaderboard(room?.players || {});
    const totalQ = Number(room?.totalQuestions) || (Array.isArray(room?.questionsPublic) ? room.questionsPublic.length : 0);
    const qIdx = Number(room?.currentQuestionIndex) || 0;
    const questionObj = room?.questionsPublic?.[qIdx] || null;
    const myPlayer = (activeUid && room?.players?.[activeUid]) ? room.players[activeUid] : null;
    const myAnswer = (activeUid && room?.answers?.[qIdx]?.[activeUid]) ? room.answers[qIdx][activeUid] : null;

    if (status === 'lobby') {
        const countEl = document.getElementById('live-player-lobby-count');
        const myNameEl = document.getElementById('live-player-lobby-name');
        if (countEl) countEl.textContent = `${leaderboard.length} player${leaderboard.length === 1 ? '' : 's'} connected`;
        if (myNameEl) myNameEl.textContent = myPlayer?.nickname || 'Participant';
    } else if (status === 'question') {
        const progressEl = document.getElementById('live-player-q-progress');
        const promptEl = document.getElementById('live-player-q-prompt');
        const lockedNoteEl = document.getElementById('live-player-submitted-note');
        const pauseBadgeEl = document.getElementById('live-player-paused-badge');

        if (progressEl) progressEl.textContent = `Question ${qIdx + 1} of ${totalQ}`;
        if (promptEl) promptEl.textContent = questionObj?.prompt || '';
        if (pauseBadgeEl) pauseBadgeEl.classList.toggle('hidden', !room?.paused);
        if (lockedNoteEl) lockedNoteEl.classList.toggle('hidden', !myAnswer);

        const renderKey = `${qIdx}:${myAnswer ? '1' : '0'}:${myAnswer ? JSON.stringify(myAnswer.choice) : ''}`;
        if (renderKey !== lastRenderedAnswerKey) {
            lastRenderedAnswerKey = renderKey;
            selectedPlayerChoice = myAnswer ? myAnswer.choice : null;
            renderPlayerQuestionInputs(questionObj, myAnswer ? myAnswer.choice : undefined);
        }
    } else if (status === 'reveal') {
        const outcomeEl = document.getElementById('live-player-reveal-outcome');
        const pointsEl = document.getElementById('live-player-reveal-points');
        const answerEl = document.getElementById('live-player-reveal-answer');
        const explEl = document.getElementById('live-player-reveal-explanation');
        const revData = room?.revealedAnswer?.[qIdx] || {};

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
    } else if (status === 'leaderboard') {
        const myRankEl = document.getElementById('live-player-rank');
        const listEl = document.getElementById('live-player-leaderboard-list');
        const rankIdx = leaderboard.findIndex((p) => p.uid === activeUid);
        if (myRankEl) {
            myRankEl.textContent = rankIdx >= 0
                ? `Your Rank: #${rankIdx + 1} • ${leaderboard[rankIdx].score} pts`
                : 'Live Standings';
        }
        if (listEl) {
            listEl.innerHTML = leaderboard.slice(0, 8).map((p, idx) => `
                <div class="flex items-center justify-between bg-gray-900/60 border ${p.uid === activeUid ? 'border-blue-500/60' : 'border-gray-700/70'} rounded-xl px-4 py-2.5 text-sm">
                    <div class="flex items-center gap-3 min-w-0">
                        <span class="w-6 text-center font-bold ${idx === 0 ? 'text-yellow-300' : 'text-gray-300'}">#${idx + 1}</span>
                        <span class="font-semibold text-white truncate">${escapeHtml(p.nickname)}${p.uid === activeUid ? ' (You)' : ''}</span>
                    </div>
                    <span class="font-mono font-bold text-emerald-300">${p.score} pts</span>
                </div>
            `).join('');
        }
    } else if (status === 'finished') {
        const finalScoreEl = document.getElementById('live-player-final-score');
        const podiumEl = document.getElementById('live-player-podium');
        const rankIdx = leaderboard.findIndex((p) => p.uid === activeUid);
        if (finalScoreEl) {
            finalScoreEl.textContent = rankIdx >= 0
                ? `Final Place: #${rankIdx + 1} of ${leaderboard.length} • ${leaderboard[rankIdx].score} points`
                : 'Quiz Completed!';
        }
        if (podiumEl) {
            podiumEl.innerHTML = leaderboard.slice(0, 10).map((p, idx) => `
                <div class="flex items-center justify-between bg-gray-900/70 border ${p.uid === activeUid ? 'border-blue-500/60' : 'border-gray-700/70'} rounded-xl px-4 py-2.5 text-sm">
                    <div class="flex items-center gap-3 min-w-0">
                        <span class="font-bold text-blue-300">#${idx + 1}</span>
                        <span class="font-semibold text-white truncate">${escapeHtml(p.nickname)}${p.uid === activeUid ? ' (You)' : ''}</span>
                    </div>
                    <span class="font-mono font-bold text-emerald-300">${p.score} pts</span>
                </div>
            `).join('');
        }
    }
}

function syncQuestionTimer(room) {
    if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
    }
    const timerIds = ['live-host-timer', 'live-player-timer'];
    if (room?.status !== 'question') {
        timerIds.forEach((id) => {
            const el = document.getElementById(id);
            if (el) el.textContent = '--s';
        });
        return;
    }

    const durationSec = Number(room.questionDurationSec) || 20;
    const startedAt = Number(room.questionStartedAt) || Date.now();

    const tick = () => {
        if (!latestRoomData || latestRoomData.status !== 'question') return;
        if (latestRoomData.paused) {
            timerIds.forEach((id) => {
                const el = document.getElementById(id);
                if (el) el.textContent = 'Paused';
            });
            return;
        }
        const elapsedSec = Math.max(0, (Date.now() - startedAt) / 1000);
        const remaining = Math.max(0, Math.ceil(durationSec - elapsedSec));
        timerIds.forEach((id) => {
            const el = document.getElementById(id);
            if (el) el.textContent = `${remaining}s`;
        });
        if (remaining <= 0 && activeMode === 'host' && !isTransitioningPhase) {
            hostRevealCurrentQuestion();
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
        const keySnap = await get(ref(db, `liveSessionKeys/${activeRoomCode}/answers/${qIdx}`));
        const keyRecord = keySnap.exists() ? keySnap.val() : null;

        const answersMap = latestRoomData.answers?.[qIdx] || {};
        const playersMap = latestRoomData.players || {};
        const durationSec = Number(latestRoomData.questionDurationSec) || 20;
        const startedAt = Number(latestRoomData.questionStartedAt) || Date.now();

        const updates = {};
        for (const [pUid, ans] of Object.entries(answersMap)) {
            if (!ans || typeof ans !== 'object') continue;
            if (typeof ans.isCorrect === 'boolean') continue;
            const isCorrect = evaluateLiveAnswer(keyRecord, ans.choice);
            const pState = playersMap[pUid] || {};
            const elapsedMs = Math.max(0, (Number(ans.submittedAt) || Date.now()) - startedAt);
            const prevStreak = Number(pState.streak) || 0;
            const pointsAwarded = calculateLivePoints(isCorrect, elapsedMs, durationSec, prevStreak);

            updates[`answers/${qIdx}/${pUid}/isCorrect`] = isCorrect;
            updates[`answers/${qIdx}/${pUid}/pointsAwarded`] = pointsAwarded;
            if (playersMap[pUid]) {
                updates[`players/${pUid}/score`] = (Number(pState.score) || 0) + pointsAwarded;
                updates[`players/${pUid}/streak`] = isCorrect ? prevStreak + 1 : 0;
            }
        }

        updates.status = 'reveal';
        updates.paused = false;
        updates[`revealedAnswer/${qIdx}`] = keyRecord
            ? { correctAnswer: keyRecord.correctAnswer ?? null, explanation: keyRecord.explanation || '' }
            : { correctAnswer: null, explanation: '' };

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

    const [db, { ref, onValue, onDisconnect }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
    const sessionRef = ref(db, `liveSessions/${roomCode}`);

    if (mode === 'player' && uid) {
        const connectedRef = ref(db, `liveSessions/${roomCode}/players/${uid}/connected`);
        disconnectHandlerRef = onDisconnect(connectedRef);
        await disconnectHandlerRef.set(false).catch(() => {});
    }

    roomUnsubscribe = onValue(sessionRef, async (snapshot) => {
        if (!snapshot.exists()) {
            const wasActive = Boolean(activeRoomCode);
            await cleanupActiveLiveSession({ cancelHostRoom: false });
            if (wasActive) {
                showToast('This live session was closed by the host or administrator.', 4000, 'info');
                showView('start');
            }
            return;
        }

        const room = snapshot.val();
        if (mode === 'player' && activeUid && room?.kicked?.[activeUid]) {
            await cleanupActiveLiveSession({ cancelHostRoom: false });
            await customAlert('You were removed from this live session.', 'Removed from Room', 'OK');
            showView('start');
            return;
        }

        latestRoomData = room;
        updateLiveHeaderBanner(room);

        const phaseKey = `${room.status}:${room.currentQuestionIndex}:${room.questionStartedAt}:${room.paused}`;
        if (phaseKey !== lastObservedPhaseKey) {
            lastObservedPhaseKey = phaseKey;
            lastRenderedAnswerKey = '';
            syncQuestionTimer(room);
        }

        if (mode === 'host') {
            renderHostView(room);
        } else {
            renderPlayerView(room);
        }
    });
}

async function submitPlayerAnswer(choice) {
    if (activeMode !== 'player' || !activeRoomCode || !activeUid || !latestRoomData) return;
    if (latestRoomData.status !== 'question') return;
    const qIdx = Number(latestRoomData.currentQuestionIndex) || 0;
    if (latestRoomData.answers?.[qIdx]?.[activeUid]) return;

    try {
        const [db, { ref, set }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
        await set(ref(db, `liveSessions/${activeRoomCode}/answers/${qIdx}/${activeUid}`), {
            choice,
            submittedAt: Date.now()
        });
        showToast('Answer submitted!', 1800, 'success');
    } catch (err) {
        showToast(err?.message || 'Unable to submit answer.', 3000, 'error');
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

    const leaveBtn = document.getElementById('live-leave-btn');
    const copyCodeBtn = document.getElementById('live-host-copy-code-btn');
    const copyLinkBtn = document.getElementById('live-host-copy-link-btn');
    const lockBtn = document.getElementById('live-host-lock-btn');
    const startBtn = document.getElementById('live-host-start-btn');
    const revealBtn = document.getElementById('live-host-reveal-btn');
    const leaderboardBtn = document.getElementById('live-host-to-leaderboard-btn');
    const nextBtn = document.getElementById('live-host-next-btn');
    const hostEndDoneBtn = document.getElementById('live-host-finish-cleanup-btn');
    const playerEndHomeBtn = document.getElementById('live-player-finish-home-btn');
    const playerAnswerArea = document.getElementById('live-player-answer-area');
    const playerSubmitBtn = document.getElementById('live-player-submit-btn');
    const lobbyPlayersGrid = document.getElementById('live-host-lobby-players');

    if (hostSetupCloseBtn && hostSetupModal) {
        hostSetupCloseBtn.onclick = () => closeModalWithAnimation(hostSetupModal);
        hostSetupModal.onclick = (e) => {
            if (e.target === hostSetupModal) closeModalWithAnimation(hostSetupModal);
        };
    }

    if (joinCloseBtn && joinModal) {
        joinCloseBtn.onclick = () => closeModalWithAnimation(joinModal);
        joinModal.onclick = (e) => {
            if (e.target === joinModal) closeModalWithAnimation(joinModal);
        };
    }

    if (hostSetupForm) {
        hostSetupForm.onsubmit = async (e) => {
            e.preventDefault();
            const quiz = state.quizHistory?.[pendingHostQuizKey];
            if (!quiz) return;
            const gate = checkFeatureAccess('live_multiplayer_host');
            if (!gate.allowed) {
                closeModalWithAnimation(hostSetupModal);
                await handleGateFailure(gate, () => openHostLiveSetup(pendingHostQuizKey));
                return;
            }

            const durationSec = Number(document.getElementById('live-host-duration-select')?.value) || 20;
            const shuffleQuestions = Boolean(document.getElementById('live-host-shuffle-toggle')?.checked);

            showLoadingOverlay('Creating Live Room...', 'Setting up your multiplayer lobby...');
            try {
                await loadFirebaseConfig();
                if (!isFirebaseConfigured()) {
                    throw new Error('Live Multiplayer requires a configured cloud project.');
                }
                const user = await getCurrentUser();
                if (!user?.uid) throw new Error('Please sign in with a Nodal Account.');

                const roomCode = generateRoomCode(6);
                const { publicSession, privateKeyPayload } = buildLiveSessionPayloads(quiz, user, {
                    questionDurationSec: durationSec,
                    shuffleQuestions
                });

                const [db, { ref, set }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
                await set(ref(db, `liveSessions/${roomCode}`), publicSession);
                await set(ref(db, `liveSessionKeys/${roomCode}`), privateKeyPayload);

                closeModalWithAnimation(hostSetupModal);
                await subscribeToRoom(roomCode, 'host', user.uid);
                showView('live');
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
            const roomCode = String(codeInput?.value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
            const nickname = String(nickInput?.value || '').trim().slice(0, 28);

            if (!roomCode || roomCode.length < 4) {
                await customAlert('Please enter a valid Room Code.', 'Invalid Room Code', 'OK');
                codeInput?.focus();
                return;
            }
            if (!nickname) {
                await customAlert('Please enter a nickname to join.', 'Nickname Required', 'OK');
                nickInput?.focus();
                return;
            }

            const gate = checkFeatureAccess('live_multiplayer_join');
            if (!gate.allowed) {
                closeModalWithAnimation(joinModal);
                await handleGateFailure(gate, () => openJoinLiveModal(roomCode));
                return;
            }

            showLoadingOverlay('Joining Live Room...', `Connecting to room ${roomCode}...`);
            try {
                await loadFirebaseConfig();
                if (!isFirebaseConfigured()) {
                    throw new Error('Live Multiplayer requires a configured cloud project.');
                }

                let uid = state.currentUser?.uid || null;
                if (!uid || getActiveAuthProvider() === 'guest') {
                    const anonUser = await firebaseAdapter.signInAnonymouslyForGuest();
                    uid = anonUser?.uid || null;
                }
                if (!uid) throw new Error('Could not initialize guest participant session.');

                const [db, { ref, get, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
                const snap = await get(ref(db, `liveSessions/${roomCode}`));
                if (!snap.exists()) {
                    throw new Error(`Room ${roomCode} was not found.`);
                }
                const room = snap.val();
                if (room?.locked) {
                    throw new Error('This live room is currently locked by the host.');
                }
                if (room?.status === 'finished') {
                    throw new Error('This live quiz has already finished.');
                }
                if (room?.kicked?.[uid]) {
                    throw new Error('You cannot rejoin this room.');
                }

                await update(ref(db, `liveSessions/${roomCode}/players/${uid}`), {
                    nickname,
                    score: Number(room?.players?.[uid]?.score) || 0,
                    streak: Number(room?.players?.[uid]?.streak) || 0,
                    connected: true,
                    joinedAt: Number(room?.players?.[uid]?.joinedAt) || Date.now()
                });

                closeModalWithAnimation(joinModal);
                await subscribeToRoom(roomCode, 'player', uid);
                showView('live');
                showToast(`Joined Room ${roomCode}!`, 2500, 'success');
            } catch (err) {
                await customAlert(escapeHtml(err?.message || 'Unable to join room.'), 'Join Failed', 'OK');
            } finally {
                hideLoadingOverlay();
            }
        };
    }

    if (leaveBtn) {
        leaveBtn.onclick = async () => {
            if (activeMode === 'host' && latestRoomData?.status !== 'finished') {
                const confirmClose = await customConfirm(
                    'Leaving now will close this live room for all connected participants. Continue?',
                    'Close Live Room?',
                    'Close Room',
                    'Stay',
                    true
                );
                if (!confirmClose) return;
                await cleanupActiveLiveSession({ cancelHostRoom: true });
            } else {
                await cleanupActiveLiveSession({ cancelHostRoom: false });
            }
            showView('start');
        };
    }

    if (copyCodeBtn) {
        copyCodeBtn.onclick = async () => {
            if (!activeRoomCode || !navigator.clipboard?.writeText) return;
            await navigator.clipboard.writeText(activeRoomCode).catch(() => {});
            showToast(`Copied room code ${activeRoomCode}`, 2000, 'success');
        };
    }

    if (copyLinkBtn) {
        copyLinkBtn.onclick = async () => {
            if (!activeRoomCode || !navigator.clipboard?.writeText) return;
            const joinUrl = `${window.location.origin}${window.location.pathname}?join=${encodeURIComponent(activeRoomCode)}`;
            await navigator.clipboard.writeText(joinUrl).catch(() => {});
            showToast('Copied invite link!', 2200, 'success');
        };
    }

    if (lockBtn) {
        lockBtn.onclick = async () => {
            if (activeMode !== 'host' || !activeRoomCode || !latestRoomData) return;
            const [db, { ref, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
            await update(ref(db, `liveSessions/${activeRoomCode}`), {
                locked: !latestRoomData.locked
            }).catch(() => {});
        };
    }

    if (lobbyPlayersGrid) {
        lobbyPlayersGrid.onclick = async (e) => {
            const kickBtn = e.target.closest('.live-kick-player-btn');
            if (!kickBtn || activeMode !== 'host' || !activeRoomCode) return;
            const pUid = kickBtn.dataset.playerUid;
            if (!pUid) return;
            const [db, { ref, remove, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
            await remove(ref(db, `liveSessions/${activeRoomCode}/players/${pUid}`)).catch(() => {});
            await update(ref(db, `liveSessions/${activeRoomCode}/kicked`), { [pUid]: Date.now() }).catch(() => {});
        };
    }

    if (startBtn) {
        startBtn.onclick = async () => {
            if (activeMode !== 'host' || !activeRoomCode) return;
            const [db, { ref, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
            await update(ref(db, `liveSessions/${activeRoomCode}`), {
                status: 'question',
                currentQuestionIndex: 0,
                questionStartedAt: Date.now(),
                paused: false
            });
        };
    }

    if (revealBtn) {
        revealBtn.onclick = () => hostRevealCurrentQuestion();
    }

    if (leaderboardBtn) {
        leaderboardBtn.onclick = async () => {
            if (activeMode !== 'host' || !activeRoomCode) return;
            const [db, { ref, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
            await update(ref(db, `liveSessions/${activeRoomCode}`), {
                status: 'leaderboard',
                paused: false
            });
        };
    }

    if (nextBtn) {
        nextBtn.onclick = async () => {
            if (activeMode !== 'host' || !activeRoomCode || !latestRoomData) return;
            const [db, { ref, update }] = await Promise.all([getFirebaseRealtimeDb(), rtdbMod()]);
            const nextIdx = (Number(latestRoomData.currentQuestionIndex) || 0) + 1;
            const totalQ = Number(latestRoomData.totalQuestions) || (latestRoomData.questionsPublic?.length || 0);
            if (nextIdx < totalQ) {
                await update(ref(db, `liveSessions/${activeRoomCode}`), {
                    status: 'question',
                    currentQuestionIndex: nextIdx,
                    questionStartedAt: Date.now(),
                    paused: false
                });
            } else {
                await update(ref(db, `liveSessions/${activeRoomCode}`), {
                    status: 'finished',
                    paused: false,
                    endedAt: Date.now()
                });
            }
        };
    }

    if (hostEndDoneBtn) {
        hostEndDoneBtn.onclick = async () => {
            await cleanupActiveLiveSession({ cancelHostRoom: true });
            showView('start');
        };
    }

    if (playerEndHomeBtn) {
        playerEndHomeBtn.onclick = async () => {
            await cleanupActiveLiveSession({ cancelHostRoom: false });
            showView('start');
        };
    }

    if (playerAnswerArea) {
        playerAnswerArea.onclick = async (e) => {
            const btn = e.target.closest('.live-player-choice-btn');
            if (!btn || btn.disabled) return;
            await submitPlayerAnswer(btn.dataset.choice);
        };
    }

    if (playerSubmitBtn) {
        playerSubmitBtn.onclick = async () => {
            const inputEl = document.getElementById('live-player-text-answer');
            if (!inputEl) return;
            const raw = String(inputEl.value || '').trim();
            if (!raw) {
                showToast('Please enter an answer first.', 2000, 'warning');
                return;
            }
            const qIdx = Number(latestRoomData?.currentQuestionIndex) || 0;
            const qType = String(latestRoomData?.questionsPublic?.[qIdx]?.type || '').toLowerCase();
            const choice = qType === 'enumeration'
                ? raw.split(/[,|\n]/).map((s) => s.trim()).filter(Boolean)
                : raw;
            await submitPlayerAnswer(choice);
        };
    }
}
