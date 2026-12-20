import { elements, state, constants } from '../state.js';
import {
    showToast,
    showView,
    saveInProgressQuiz,
    clearInProgressQuiz,
    initializeAudio,
    closeModalWithAnimation,
    escapeHtml
} from '../helpers.js';
import { showResults, displayExplanation } from './quizResults.js';
import { hasOpenModal, resetQuizKeyboardOffset } from '../helpers/modals.js';
import { triggerDirectionalSlide } from '../helpers/uiMotion.js';

function slideQuestionCard(direction) {
    const card = document.getElementById('question-text')?.parentElement;
    const area = document.getElementById('answer-area');
    triggerDirectionalSlide(card, direction);
    triggerDirectionalSlide(area, direction);
}

let isSoloOptionShortcutBound = false;
let soloAdvanceSuppressUntil = 0;

function isTargetInEditableElement(target) {
    if (!(target instanceof Element)) return false;
    const editable = target.closest('textarea, select, [contenteditable="true"], input');
    if (!(editable instanceof HTMLElement)) return false;
    if (editable.tagName.toLowerCase() === 'input') {
        const type = String(editable.type || 'text').toLowerCase();
        return !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image'].includes(type);
    }
    return true;
}

function getOptionShortcutDigit(e) {
    if (!e || e.isComposing || e.keyCode === 229) return null;
    if (e.ctrlKey || e.metaKey || e.altKey) return null;
    if (typeof e.key === 'string' && /^[1-9]$/.test(e.key)) return Number(e.key);
    if (typeof e.code === 'string' && /^Numpad[1-9]$/.test(e.code)) return Number(e.code.slice(-1));
    return null;
}

function isFocusedInEditableElement() {
    const activeEl = document.activeElement;
    if (!(activeEl instanceof HTMLElement)) return false;
    if (activeEl.isContentEditable) return true;
    const tag = activeEl.tagName.toLowerCase();
    if (tag === 'textarea' || tag === 'select') return true;
    if (tag === 'input') {
        const type = String(activeEl.type || 'text').toLowerCase();
        return !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image'].includes(type);
    }
    return false;
}

function bindSoloOptionShortcutListener() {
    if (isSoloOptionShortcutBound || typeof document === 'undefined') return;
    isSoloOptionShortcutBound = true;
    document.addEventListener('keydown', (e) => {
        if (!e || e.isComposing || e.keyCode === 229) return;
        const quizView = document.getElementById('quiz-view');
        const isQuizViewVisible = quizView
            ? (!quizView.classList.contains('hidden') && quizView.offsetParent !== null)
            : document.body.classList.contains('quiz-active');
        if (!isQuizViewVisible || document.body.classList.contains('live-quiz-nav-locked')) return;
        if (hasOpenModal()) return;

        // Enter / Space to advance ("Next Question" / "View Results") after answer validation
        const isAdvanceKey = e.key === 'Enter' || e.key === ' ' || e.code === 'Space';
        if (isAdvanceKey && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
            if (performance.now() < soloAdvanceSuppressUntil) return;
            if (isFocusedInEditableElement() || isTargetInEditableElement(e.target)) return;
            const isValidated = Boolean(answerAreaEl && answerAreaEl.classList.contains('disabled-options'));
            const canClickNext = Boolean(
                isValidated &&
                nextQuestionBtn &&
                !nextQuestionBtn.classList.contains('hidden') &&
                !nextQuestionBtn.disabled &&
                nextQuestionBtn.offsetParent !== null &&
                nextQuestionBtn.textContent.trim().toLowerCase() !== 'confirm answer'
            );
            if (!canClickNext) return;
            const activeEl = document.activeElement;
            const isNextBtnFocused = activeEl === nextQuestionBtn;
            const isAnsweredOptionFocused = Boolean(
                activeEl instanceof HTMLElement &&
                answerAreaEl.contains(activeEl) &&
                activeEl.closest('.option-btn')
            );
            const isInteractiveControl = Boolean(
                activeEl instanceof HTMLElement &&
                activeEl !== document.body &&
                activeEl !== document.documentElement &&
                activeEl.closest('button, a[href], summary, [role="button"], input, select, textarea, [contenteditable="true"]')
            );
            if (isInteractiveControl && !isNextBtnFocused && !isAnsweredOptionFocused) return;
            e.preventDefault();
            nextQuestionBtn.click();
            return;
        }

        const digit = getOptionShortcutDigit(e);
        if (digit === null) return;
        if (isFocusedInEditableElement()) return;
        if (!answerAreaEl || answerAreaEl.classList.contains('disabled-options')) return;
        // Strict exclusion: never trigger on typed-answer questions
        if (answerAreaEl.querySelector('#id-ans, #en-ans, input[type="text"], textarea')) return;
        const optionBtns = Array.from(answerAreaEl.querySelectorAll('.option-btn'));
        const idx = digit - 1;
        if (idx < 0 || idx >= optionBtns.length) return;
        const targetBtn = optionBtns[idx];
        if (!targetBtn || targetBtn.disabled || targetBtn.style.pointerEvents === 'none') return;
        e.preventDefault();
        targetBtn.click();
    });
}

function populateChoiceOptionButton(btn, opt, idx) {
    btn.dataset.optionValue = String(opt);
    btn.classList.add('relative');
    const label = document.createElement('span');
    label.className = 'option-btn-label';
    label.textContent = String(opt);
    const kbd = document.createElement('kbd');
    kbd.className = 'option-shortcut-key';
    kbd.setAttribute('aria-hidden', 'true');
    kbd.textContent = String(idx + 1);
    btn.appendChild(label);
    btn.appendChild(kbd);
}

bindSoloOptionShortcutListener();

const {
    nextQuestionBtn,
    skipQuestionBtn,
    prevQuestionBtn,
    nextUnansweredBtn,
    unansweredModal,
    unansweredCountText,
    unansweredNumbersList,
    unansweredProceedSubmitBtn,
    unansweredReviewBtn,
    restartQuizBtn,
    progressEl,
    scoreEl,
    classicProgressContainer,
    modernMetaContainer,
    modernQuestionNumber,
    modernQuestionTypeBadge,
    modernScoreStats,
    modernStatCorrectCount,
    modernStatWrongCount,
    questionTextEl,
    answerAreaEl,
    explanationAreaEl,
    timerTotalDisplayEl,
    timerDisplayEl,
    visualTimerContainer,
    visualTimerBar,
    attemptDisplayEl,
    homeBtn,
    saveQuizBtn,
    exportQuizBtn,
    resumeQuizBtn,
    revealAnswerBtn
} = elements;

export function evaluateAnswer(qData, userAnswer) {
    if (userAnswer === null || userAnswer === undefined || userAnswer === '' || userAnswer === 'Time Out') {
        return false;
    }
    const qType = (qData.type || '').toString().trim().toLowerCase();
    if (qType === 'multiple-choice' || qType === 'true-or-false') {
        const selAns = (userAnswer || '').toString().trim().toLowerCase();
        return selAns === (qData.answer || '').toString().trim().toLowerCase();
    } else if (qType === 'identification') {
        return (userAnswer || '').toString().trim().toLowerCase() === (qData.answer || '').toString().trim().toLowerCase();
    } else if (qType === 'enumeration') {
        let rawAnswer = qData.answer || [];
        if (typeof rawAnswer === 'string') rawAnswer = rawAnswer.split(/[,|\n]/);
        else if (!Array.isArray(rawAnswer)) rawAnswer = [rawAnswer];
        const correctItems = rawAnswer.map(s => (s || '').toString().trim().toLowerCase()).sort();
        const userItems = (Array.isArray(userAnswer) ? userAnswer : [userAnswer]).map(s => (s || '').toString().trim().toLowerCase()).sort();
        return correctItems.length === userItems.length && correctItems.every((it, i) => it === userItems[i]);
    }
    return false;
}

export function isQuestionAnswered(origIdx) {
    const record = state.userAnswers.find(a => a.originalIndex === origIdx);
    if (!record) return false;
    const ans = record.userAnswer;
    if (ans === null || ans === undefined || ans === '' || ans === 'Time Out') return false;
    if (Array.isArray(ans) && ans.length === 0) return false;
    return true;
}

export function getUnansweredQuestionIndices() {
    const list = [];
    state.shuffledIndices.forEach((origIdx, posIndex) => {
        if (!isQuestionAnswered(origIdx)) {
            list.push({
                posIndex: posIndex,
                displayNumber: posIndex + 1,
                origIdx: origIdx
            });
        }
    });
    return list;
}

export function persistQuizProgress() {
    saveInProgressQuiz({
        key: state.currentQuizKey,
        questions: state.questions,
        config: state.currentQuizConfig,
        fileName: state.currentFileName,
        shuffledIndexPos: state.currentShuffledIndexPos,
        currentQuestionIndex: state.currentQuestionIndex,
        isReviewingUnanswered: state.isReviewingUnanswered,
        answeredIndices: Array.from(state.answeredOriginalIndices),
        skippedIndices: Array.from(state.skippedOriginalIndices),
        skippedIndexPos: state.currentSkippedItemIndex,
        inSkippedRound: state.inSkippedRound,
        score: state.score,
        answers: state.userAnswers,
        shuffledIndices: state.shuffledIndices,
        shuffledOptionsMap: state.shuffledOptionsMap,
        timeRemaining: state.timeRemaining,
        currentAttempts: state.currentAttempts
    });
}

export function updateScoreAndStatsDisplay() {
    const isModern = state.currentQuizConfig?.uiMode !== 'classic';
    const isSummaryOnly = !!state.currentQuizConfig?.showAnswersInSummaryOnly;

    if (isModern) {
        scoreEl?.classList.add('hidden');
        if (isSummaryOnly) {
            modernScoreStats?.classList.add('hidden');
            modernScoreStats?.classList.remove('flex');
        } else {
            modernScoreStats?.classList.remove('hidden');
            modernScoreStats?.classList.add('flex');
            const correctCount = state.userAnswers.filter(a => a.isCorrect === true).length;
            const wrongCount = state.userAnswers.filter(a => a.isCorrect === false).length;
            if (modernStatCorrectCount) modernStatCorrectCount.textContent = correctCount;
            if (modernStatWrongCount) modernStatWrongCount.textContent = wrongCount;
        }
    } else {
        modernScoreStats?.classList.add('hidden');
        modernScoreStats?.classList.remove('flex');
        scoreEl?.classList.remove('hidden');
        if (isSummaryOnly) {
            if (scoreEl) scoreEl.textContent = 'Score: Hidden';
        } else {
            if (scoreEl) scoreEl.textContent = `Score: ${state.score}`;
        }
    }
    checkQuizHeaderFit(true);
}

function updateHeaderMeta(qData, currentIdx, totalQ) {
    const isModern = state.currentQuizConfig?.uiMode !== 'classic';
    const typeBadges = document.querySelectorAll('.modern-question-type-badge');
    if (isModern) {
        classicProgressContainer?.classList.add('hidden');
        modernMetaContainer?.classList.remove('hidden');
        if (modernQuestionNumber) {
            modernQuestionNumber.textContent = `Question ${currentIdx + 1} of ${totalQ}`;
        }
        
        const type = (qData?.type || '').toString().trim().toLowerCase();
        const isTF = type === 'true-or-false' || type === 'tf' || (
            Array.isArray(qData?.options) &&
            qData.options.length === 2 &&
            qData.options.every(o => typeof o === 'string' && ['true', 'false'].includes(o.trim().toLowerCase()))
        );
        let typeLabel = 'Multiple Choice';
        if (isTF) typeLabel = 'True / False';
        else if (type === 'identification' || type === 'id') typeLabel = 'Identification';
        else if (type === 'enumeration' || type === 'en') typeLabel = 'Enumeration';

        typeBadges.forEach(badge => {
            badge.classList.remove('hidden');
            badge.textContent = typeLabel;
        });
        checkQuizHeaderFit(true);
    } else {
        modernMetaContainer?.classList.add('hidden');
        typeBadges.forEach(badge => {
            badge.classList.add('hidden');
        });
        classicProgressContainer?.classList.remove('hidden');
        if (progressEl) {
            if (state.inSkippedRound) {
                progressEl.innerHTML = `<span class="text-amber-300 font-medium tabular-nums">Skipped Qs: ${state.currentSkippedItemIndex + 1} / ${state.currentSkippedArray.length}</span>`;
            } else {
                progressEl.textContent = `Q ${state.answeredOriginalIndices.size + state.skippedOriginalIndices.size + 1}/${totalQ}`;
            }
        }
    }
}

let lastObservedHeaderWidth = 0;

export function checkQuizHeaderFit(force = false) {
    const header = document.getElementById('quiz-status-header');
    if (!header) return;
    
    // On mobile screens (< 640px), the CSS grid mobile 2-row layout naturally applies
    if (window.innerWidth < 640) {
        header.classList.remove('force-mobile-header');
        lastObservedHeaderWidth = 0;
        return;
    }
    
    const currentWidth = header.clientWidth;
    // Guard against running before view layout has been computed
    if (currentWidth <= 0) {
        requestAnimationFrame(() => checkQuizHeaderFit(force));
        return;
    }

    // Guard against ResizeObserver loop when width has not changed
    if (!force && lastObservedHeaderWidth > 0 && Math.abs(currentWidth - lastObservedHeaderWidth) < 2) {
        return;
    }
    lastObservedHeaderWidth = currentWidth;
    
    // Ensure force-mobile-header is removed so elements can be measured in single-row layout
    header.classList.remove('force-mobile-header');
    const meta = header.querySelector('.quiz-header-meta');
    const rightCluster = header.querySelector('.quiz-header-right-cluster');
    if (meta && rightCluster) {
        let metaWidth = meta.scrollWidth;
        const qNum = document.getElementById('modern-question-number');
        const badgeDesktop = document.getElementById('modern-question-type-badge-desktop');
        const isModern = (state.currentQuizConfig?.uiMode || 'modern') !== 'classic';

        if (isModern && qNum && badgeDesktop && !badgeDesktop.classList.contains('hidden')) {
            const metaGap = parseFloat(getComputedStyle(meta).gap) || 8;
            metaWidth = Math.max(metaWidth, qNum.offsetWidth + badgeDesktop.offsetWidth + metaGap);
        }

        // Measure right cluster children directly to avoid display:contents reflow quirks
        const stats = header.querySelector('.quiz-header-stats');
        const sync = header.querySelector('.quiz-header-sync');
        const actions = header.querySelector('.quiz-header-actions');
        const rcGap = parseFloat(getComputedStyle(rightCluster).gap) || 12;

        let rightChildrenWidth = 0;
        let visibleCount = 0;
        [sync, stats, actions].forEach(el => {
            if (el && el.offsetWidth > 0) {
                rightChildrenWidth += el.offsetWidth;
                visibleCount++;
            }
        });
        const rightWidth = rightChildrenWidth + Math.max(0, visibleCount - 1) * rcGap;

        // 16px buffer ensures adequate clearance before transitioning to mobile 2-row
        const neededWidth = metaWidth + rightWidth + 16;
        if (neededWidth > currentWidth) {
            header.classList.add('force-mobile-header');
        } else {
            header.classList.remove('force-mobile-header');
        }
    }
}

let headerResizeObserver = null;
export function initQuizHeaderFitObserver() {
    const header = document.getElementById('quiz-status-header');
    if (!header || headerResizeObserver) return;
    if (typeof ResizeObserver !== 'undefined') {
        headerResizeObserver = new ResizeObserver(() => {
            checkQuizHeaderFit();
        });
        headerResizeObserver.observe(header);
    } else {
        window.addEventListener('resize', () => checkQuizHeaderFit());
    }
}

export function updateUnansweredReviewBtn() {
    if (!nextUnansweredBtn) return;
    if (!state.isReviewingUnanswered) {
        nextUnansweredBtn.classList.add('hidden');
        return;
    }

    const unanswered = getUnansweredQuestionIndices();
    const isModern = state.currentQuizConfig?.uiMode !== 'classic';
    const isSummaryOnly = !!state.currentQuizConfig?.showAnswersInSummaryOnly;

    nextUnansweredBtn.classList.remove('hidden');

    if (unanswered.length > 0) {
        nextUnansweredBtn.className = 'w-full bg-blue-600 hover:bg-blue-500 text-white font-medium py-3 px-4 rounded-lg transition-colors flex items-center justify-center gap-2';
        nextUnansweredBtn.innerHTML = `<span>Next Unanswered (${unanswered.length} left)</span><svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"/></svg>`;
    } else {
        // All unanswered questions are now answered! Dynamically convert to Submit Quiz button
        nextUnansweredBtn.className = 'w-full bg-emerald-600 hover:bg-emerald-500 text-white font-medium py-3 px-4 rounded-lg transition-colors flex items-center justify-center gap-2';
        nextUnansweredBtn.innerHTML = `<span>Submit Quiz ✓</span><svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M5 13l4 4L19 7"/></svg>`;
    }

    // In immediate feedback mode, current question is unskippable - disabled until answered or choice pending confirmation
    if (isModern && !isSummaryOnly) {
        const currOrigIdx = state.shuffledIndices[state.currentQuestionIndex];
        const answered = isQuestionAnswered(currOrigIdx);
        const hasPendingChoice = state.currentQuizConfig?.allowChangeSelection && state.selectedAnswerTemp !== null;

        if (hasPendingChoice) {
            nextUnansweredBtn.disabled = false;
            nextUnansweredBtn.classList.remove('opacity-50', 'cursor-not-allowed');
            nextUnansweredBtn.innerHTML = `<span>Confirm Answer</span>`;
        } else if (!answered) {
            nextUnansweredBtn.disabled = true;
            nextUnansweredBtn.classList.add('opacity-50', 'cursor-not-allowed');
        } else {
            nextUnansweredBtn.disabled = false;
            nextUnansweredBtn.classList.remove('opacity-50', 'cursor-not-allowed');
        }
    } else {
        nextUnansweredBtn.disabled = false;
        nextUnansweredBtn.classList.remove('opacity-50', 'cursor-not-allowed');
    }
}

export function handleNextUnansweredOrSubmit() {
    if (state.currentQuizConfig?.allowChangeSelection && state.selectedAnswerTemp !== null) {
        const chosen = state.selectedAnswerTemp;
        state.selectedAnswerTemp = null;
        checkAnswer(chosen);
        return;
    }

    const unanswered = getUnansweredQuestionIndices();
    if (unanswered.length === 0) {
        showResults();
        return;
    }

    // Find next unanswered question after the current question index
    const nextAfterCurrent = unanswered.find(item => item.posIndex > state.currentQuestionIndex);
    if (nextAfterCurrent) {
        state.currentQuestionIndex = nextAfterCurrent.posIndex;
    } else {
        // Wrap around to first remaining unanswered
        state.currentQuestionIndex = unanswered[0].posIndex;
    }
    displayCurrentQuestion();
    updateUnansweredReviewBtn();
}

export function checkAndHandleSubmit() {
    const unanswered = getUnansweredQuestionIndices();
    if (unanswered.length === 0) {
        showResults();
        return;
    }

    // Show unanswered modal with missing question numbers
    if (unansweredCountText) {
        unansweredCountText.textContent = `You have ${unanswered.length} unanswered question${unanswered.length > 1 ? 's' : ''}.`;
    }
    if (unansweredNumbersList) {
        unansweredNumbersList.innerHTML = '';
        unanswered.forEach(item => {
            const badge = document.createElement('button');
            badge.type = 'button';
            badge.className = 'px-3 py-1 bg-yellow-500/20 hover:bg-yellow-500/30 text-yellow-300 border border-yellow-500/40 rounded-lg text-xs font-semibold transition cursor-pointer';
            badge.textContent = `Question ${item.displayNumber}`;
            badge.onclick = () => {
                closeModalWithAnimation(unansweredModal, () => {
                    state.isReviewingUnanswered = true;
                    state.currentQuestionIndex = item.posIndex;
                    displayCurrentQuestion();
                    updateUnansweredReviewBtn();
                });
            };
            unansweredNumbersList.appendChild(badge);
        });
    }

    if (unansweredProceedSubmitBtn) {
        unansweredProceedSubmitBtn.onclick = () => {
            closeModalWithAnimation(unansweredModal, () => {
                showResults();
            });
        };
    }

    if (unansweredReviewBtn) {
        unansweredReviewBtn.onclick = () => {
            closeModalWithAnimation(unansweredModal, () => {
                state.isReviewingUnanswered = true;
                const remaining = getUnansweredQuestionIndices();
                if (remaining.length > 0) {
                    state.currentQuestionIndex = remaining[0].posIndex;
                }
                displayCurrentQuestion();
                updateUnansweredReviewBtn();
            });
        };
    }

    unansweredModal?.classList.remove('hidden');
}

export function startQuiz() {
    state.score = 0;
    state.userAnswers = [];
    state.currentShuffledIndexPos = 0;
    state.currentQuestionIndex = 0;
    state.isReviewingUnanswered = false;
    state.answeredOriginalIndices.clear();
    state.skippedOriginalIndices.clear();
    state.currentSkippedItemIndex = 0;
    state.inSkippedRound = false;
    state.currentSkippedArray = [];
    state.currentAttempts = 0;
    state.shuffledOptionsMap = {};

    nextUnansweredBtn?.classList.add('hidden');
    unansweredModal?.classList.add('hidden');

    // Shuffle Gate Configuration
    const shouldShuffle = state.currentQuizConfig.randomizeQuestions !== false;
    const shuffled = Array.from(Array(state.questions.length).keys());
    if (shouldShuffle) {
        shuffled.sort(() => Math.random() - 0.5);
    }
    state.shuffledIndices = shuffled;

    persistQuizProgress();

    state.isQuizCompleted = false;
    showView('quiz');
    const isSummaryOnly = !!state.currentQuizConfig?.showAnswersInSummaryOnly;
    if (elements.muteSoundBtn) {
        elements.muteSoundBtn.classList.toggle('hidden', isSummaryOnly);
    }
    if (isSummaryOnly) {
        modernScoreStats?.classList.add('hidden');
        modernScoreStats?.classList.remove('flex');
    }
    updateAttemptDisplay();
    initQuizHeaderFitObserver();
    requestAnimationFrame(() => checkQuizHeaderFit(true));
    
    const isModern = (state.currentQuizConfig?.uiMode || 'modern') !== 'classic';
    if (isModern) {
        displayCurrentQuestion();
    } else {
        prevQuestionBtn?.classList.add('hidden');
        nextUnansweredBtn?.classList.add('hidden');
        modernMetaContainer?.classList.add('hidden');
        modernScoreStats?.classList.add('hidden');
        modernScoreStats?.classList.remove('flex');
        classicProgressContainer?.classList.remove('hidden');
        scoreEl?.classList.remove('hidden');
        skipQuestionBtn?.classList.remove('hidden');
        displayNextQuestion();
    }
    
    if (state.isTimedQuiz && state.currentQuizConfig.timerMode !== 'question') {
        startQuizTimer(state.totalQuizTime);
    } else {
        stopQuizTimer();
    }
}

export function startQuizTimer(startTime) {
    timerDisplayEl?.classList.remove('hidden', 'text-red-400');
    if (timerTotalDisplayEl) {
        const totalDuration = state.totalQuizTime || startTime || 0;
        const totalMins = Math.floor(totalDuration / 60);
        const totalSecs = totalDuration % 60;
        timerTotalDisplayEl.textContent = `${totalMins}:${totalSecs < 10 ? '0' : ''}${totalSecs}`;
        timerTotalDisplayEl.classList.remove('hidden');
    }
    visualTimerContainer?.classList.remove('hidden');
    if (visualTimerBar) {
        visualTimerBar.style.width = '100%';
        visualTimerBar.classList.remove('bg-red-500');
        visualTimerBar.classList.add('bg-blue-500');
    }
    state.timeRemaining = startTime;
    updateTimerDisplay();
    if (state.quizTimerInterval) clearInterval(state.quizTimerInterval);
    state.quizTimerInterval = setInterval(() => {
        if (state.isTutorialActive) return;
        state.timeRemaining--;
        updateTimerDisplay();
        if (state.timeRemaining <= 0) {
            handleTimeUp();
        }
    }, 1000);
}

export function updateTimerDisplay() {
    const mins = Math.floor(state.timeRemaining / 60);
    const secs = state.timeRemaining % 60;
    if (timerDisplayEl) {
        timerDisplayEl.textContent = `${mins}:${secs < 10 ? '0' : ''}${secs}`;
    }
    const perc = state.totalQuizTime > 0 ? Math.max(0, (state.timeRemaining / state.totalQuizTime) * 100) : 0;
    if (visualTimerBar) {
        visualTimerBar.style.width = `${perc}%`;
    }
    const isWarn = state.timeRemaining <= 60 && state.totalQuizTime > 60;
    timerDisplayEl?.classList.toggle('text-red-400', isWarn);
    visualTimerBar?.classList.toggle('bg-red-500', isWarn);
    visualTimerBar?.classList.toggle('bg-blue-500', !isWarn);
}

export function stopQuizTimer(force = false) {
    if (state.quizTimerInterval) clearInterval(state.quizTimerInterval);
    state.quizTimerInterval = null;
    if (state.questionTimerInterval) clearInterval(state.questionTimerInterval);
    state.questionTimerInterval = null;
    if (!force && state.currentQuizConfig && state.currentQuizConfig.timerMode === 'question') return;
    if (timerDisplayEl) {
        timerDisplayEl.classList.add('hidden');
        timerDisplayEl.classList.remove('text-red-400');
        timerDisplayEl.textContent = '';
    }
    if (timerTotalDisplayEl) {
        timerTotalDisplayEl.classList.add('hidden');
        timerTotalDisplayEl.textContent = '';
    }
    visualTimerContainer?.classList.add('hidden');
    if (visualTimerBar) {
        visualTimerBar.style.width = '100%';
        visualTimerBar.classList.remove('bg-red-500');
        visualTimerBar.classList.add('bg-blue-500');
    }
}

export function startQuestionTimer(startTime) {
    timerDisplayEl?.classList.remove('hidden', 'text-red-400');
    if (timerTotalDisplayEl) {
        const totalMins = Math.floor(startTime / 60);
        const totalSecs = startTime % 60;
        timerTotalDisplayEl.textContent = `${totalMins}:${totalSecs < 10 ? '0' : ''}${totalSecs}`;
        timerTotalDisplayEl.classList.remove('hidden');
    }
    visualTimerContainer?.classList.remove('hidden');
    if (visualTimerBar) {
        visualTimerBar.style.width = '100%';
        visualTimerBar.classList.remove('bg-red-500');
        visualTimerBar.classList.add('bg-blue-500');
    }
    state.currentQuestionTimeRemaining = startTime;
    if (timerDisplayEl) {
        timerDisplayEl.textContent = `0:${state.currentQuestionTimeRemaining < 10 ? '0' : ''}${state.currentQuestionTimeRemaining}`;
    }
    
    if (state.questionTimerInterval) clearInterval(state.questionTimerInterval);
    state.questionTimerInterval = setInterval(() => {
        if (state.isTutorialActive) return;
        state.currentQuestionTimeRemaining--;
        const secs = state.currentQuestionTimeRemaining;
        if (timerDisplayEl) {
            timerDisplayEl.textContent = `0:${secs < 10 ? '0' : ''}${secs}`;
        }
        const perc = startTime > 0 ? Math.max(0, (secs / startTime) * 100) : 0;
        if (visualTimerBar) {
            visualTimerBar.style.width = `${perc}%`;
        }
        const isWarn = secs <= 5;
        timerDisplayEl?.classList.toggle('text-red-400', isWarn);
        visualTimerBar?.classList.toggle('bg-red-500', isWarn);
        visualTimerBar?.classList.toggle('bg-blue-500', !isWarn);

        if (state.currentQuestionTimeRemaining <= 0) {
            clearInterval(state.questionTimerInterval);
            state.questionTimerInterval = null;
            showToast("Question Time's Up!", { type: 'error', duration: 3000, group: 'quiz-feedback', instant: true });
            checkAnswer("Time Out");
        }
    }, 1000);
}

export function updateAttemptDisplay() {
    if (!attemptDisplayEl) return;
    if (state.isAttemptLimited && state.maxAttempts > 0) {
        attemptDisplayEl.classList.remove('hidden');
        attemptDisplayEl.innerHTML = `
            <svg class="w-3.5 h-3.5 text-amber-300 flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
            <span class="tabular-nums">${state.currentAttempts}/${state.maxAttempts}</span>
        `;
        attemptDisplayEl.title = `Attempts: ${state.currentAttempts} of ${state.maxAttempts} used`;
    } else {
        attemptDisplayEl.classList.add('hidden');
    }
}

export function handleTimeUp() {
    stopQuizTimer();
    showToast("Time's Up!", { type: 'error', duration: 3000, group: 'quiz-feedback', instant: true });
    answerAreaEl?.classList.add('disabled-options');
    nextQuestionBtn?.classList.add('hidden');
    skipQuestionBtn?.classList.add('hidden');
    prevQuestionBtn?.classList.add('hidden');
    nextUnansweredBtn?.classList.add('hidden');
    setTimeout(() => { showResults(); }, 1500);
}

// ---------------------------------------------------------------------
// QUESTION OPTIONS HELPER (Cached per question for stable ordering)
// ---------------------------------------------------------------------
export function getOrGenerateQuestionOptions(qData, origIdx) {
    if (!state.shuffledOptionsMap) {
        state.shuffledOptionsMap = {};
    }
    if (state.shuffledOptionsMap[origIdx]) {
        return state.shuffledOptionsMap[origIdx];
    }

    const questionType = (qData.type || '').toString().trim().toLowerCase();
    const isTrueFalse = questionType === 'true-or-false' || (
        Array.isArray(qData.options) &&
        qData.options.length === 2 &&
        qData.options.every(o => typeof o === 'string' && ['true', 'false'].includes(o.trim().toLowerCase()))
    );

    let opts = [];
    if (isTrueFalse) {
        opts = ["True", "False"];
    } else {
        const shuffleChoices = state.currentQuizConfig?.randomizeChoices !== false;
        if (Array.isArray(qData.options)) {
            opts = [...qData.options];
            if (shuffleChoices) {
                // Fisher-Yates shuffle for uniform randomization
                for (let i = opts.length - 1; i > 0; i--) {
                    const j = Math.floor(Math.random() * (i + 1));
                    [opts[i], opts[j]] = [opts[j], opts[i]];
                }
            }
        }
    }

    state.shuffledOptionsMap[origIdx] = opts;
    return opts;
}

// ---------------------------------------------------------------------
// MODERN INTERACTION MODE QUESTION RENDERER
// ---------------------------------------------------------------------
export function displayCurrentQuestion() {
    const isModern = state.currentQuizConfig?.uiMode !== 'classic';
    const isSummaryOnly = !!state.currentQuizConfig?.showAnswersInSummaryOnly;
    const totalQ = state.shuffledIndices.length;

    if (state.currentQuestionIndex < 0) state.currentQuestionIndex = 0;
    if (state.currentQuestionIndex >= totalQ) state.currentQuestionIndex = totalQ - 1;

    const currOrigIdx = state.shuffledIndices[state.currentQuestionIndex];
    const qData = state.questions[currOrigIdx];
    if (!qData) {
        console.error('Question data missing at index', state.currentQuestionIndex);
        showResults();
        return;
    }

    // Reset layout containers
    explanationAreaEl?.classList.add('hidden');
    if (explanationAreaEl) explanationAreaEl.innerHTML = '';
    if (answerAreaEl) {
        resetQuizKeyboardOffset();
        answerAreaEl.innerHTML = '';
        answerAreaEl.className = 'space-y-4';
        answerAreaEl.classList.remove('disabled-options');
    }

    state.currentQuestionChancesLeft = state.currentQuizConfig.enableSecondChance ? (state.currentQuizConfig.maxChances || 1) : 0;
    state.selectedAnswerTemp = null;

    if (state.currentQuizConfig.timerMode === 'question') {
        startQuestionTimer(state.currentQuizConfig.questionTime || 30);
    } else if (state.questionTimerInterval) {
        clearInterval(state.questionTimerInterval);
        state.questionTimerInterval = null;
    }

    updateHeaderMeta(qData, state.currentQuestionIndex, totalQ);
    updateScoreAndStatsDisplay();
    const quizProgBar = document.getElementById('quiz-question-progress-bar');
    if (quizProgBar && totalQ > 0) {
        const pct = Math.min(100, Math.max(0, Math.round(((state.currentQuestionIndex + 1) / totalQ) * 100)));
        quizProgBar.style.width = `${pct}%`;
        quizProgBar.setAttribute('aria-valuenow', String(pct));
        quizProgBar.setAttribute('aria-valuetext', `Question ${state.currentQuestionIndex + 1} of ${totalQ}`);
    }

    if (questionTextEl) questionTextEl.textContent = qData.question;
    const questionType = (qData.type || '').toString().trim().toLowerCase();

    // Check if this question already has a recorded answer
    const savedRecord = state.userAnswers.find(a => a.originalIndex === currOrigIdx);
    const savedAnswer = savedRecord ? savedRecord.userAnswer : null;
    const isAlreadyAnswered = savedAnswer !== null && savedAnswer !== undefined && savedAnswer !== '' && savedAnswer !== 'Time Out';

    // Navigation Buttons configuration
    if (isSummaryOnly) {
        // Summary-Only Mode:
        // 1. Previous button enabled (disabled only on first question)
        if (prevQuestionBtn) {
            prevQuestionBtn.classList.remove('hidden');
            prevQuestionBtn.disabled = (state.currentQuestionIndex === 0);
            prevQuestionBtn.classList.toggle('opacity-40', state.currentQuestionIndex === 0);
            prevQuestionBtn.classList.toggle('cursor-not-allowed', state.currentQuestionIndex === 0);
        }

        // 2. Skip button is hidden (navigation replaces skip)
        skipQuestionBtn?.classList.add('hidden');

        // 3. Next button is always enabled in summary-only
        if (nextQuestionBtn) {
            nextQuestionBtn.classList.remove('hidden');
            nextQuestionBtn.disabled = false;
            nextQuestionBtn.classList.remove('opacity-50', 'cursor-not-allowed');
            if (state.currentQuestionIndex === totalQ - 1) {
                nextQuestionBtn.textContent = 'Submit Quiz';
            } else {
                nextQuestionBtn.textContent = 'Next Question';
            }
        }

        // 4. Update review unanswered button if currently reviewing
        updateUnansweredReviewBtn();

    } else {
        // Immediate Feedback Mode:
        if (state.isReviewingUnanswered) {
            // Reviewing unanswered questions in immediate feedback mode:
            // 1. Previous button is strictly HIDDEN
            if (prevQuestionBtn) {
                prevQuestionBtn.classList.add('hidden');
                prevQuestionBtn.disabled = true;
            }

            // 2. Skip button is strictly HIDDEN (question was skipped earlier, now unskippable)
            if (skipQuestionBtn) {
                skipQuestionBtn.classList.add('hidden');
                skipQuestionBtn.disabled = true;
            }

            // 3. Next button is strictly HIDDEN
            if (nextQuestionBtn) {
                nextQuestionBtn.classList.add('hidden');
                nextQuestionBtn.disabled = true;
            }

            // 4. Next Unanswered button is the ONLY active navigation button
            updateUnansweredReviewBtn();

        } else {
            // Normal Immediate Feedback Mode:
            // 1. Previous button is strictly HIDDEN when auto-validate/immediate feedback is active
            if (prevQuestionBtn) {
                prevQuestionBtn.classList.add('hidden');
                prevQuestionBtn.disabled = true;
            }

            // 2. Skip button is available in immediate feedback mode
            skipQuestionBtn?.classList.remove('hidden');
            if (skipQuestionBtn) skipQuestionBtn.disabled = false;

            // 3. Next button: CANNOT advance without selecting an answer!
            if (nextQuestionBtn) {
                nextQuestionBtn.classList.remove('hidden');
                const isLastQ = state.currentQuestionIndex === totalQ - 1;
                nextQuestionBtn.textContent = isLastQ ? 'View Results' : 'Next Question';

                if (!isAlreadyAnswered) {
                    // Must not allow user to go to next question when no choice is selected
                    nextQuestionBtn.disabled = true;
                    nextQuestionBtn.classList.add('opacity-50', 'cursor-not-allowed');
                } else {
                    nextQuestionBtn.disabled = false;
                    nextQuestionBtn.classList.remove('opacity-50', 'cursor-not-allowed');
                }
            }

            nextUnansweredBtn?.classList.add('hidden');
        }
    }

    // Render Answer Options based on question type
    if (questionType === 'multiple-choice' || questionType === 'true-or-false') {
        const isTrueFalse = questionType === 'true-or-false' || (Array.isArray(qData.options) && qData.options.length === 2 && qData.options.every(o => typeof o === 'string' && ['true', 'false'].includes(o.trim().toLowerCase())));
        const opts = getOrGenerateQuestionOptions(qData, currOrigIdx);

        const optsCont = document.createElement('div');
        optsCont.className = isTrueFalse ? 'grid grid-cols-2 gap-4' : 'grid grid-cols-1 md:grid-cols-2 gap-4';

        opts.forEach((opt, idx) => {
            const btn = document.createElement('button');
            populateChoiceOptionButton(btn, opt, idx);
            const isSelected = savedAnswer && opt.toString().trim().toLowerCase() === savedAnswer.toString().trim().toLowerCase();
            btn.setAttribute('aria-pressed', String(Boolean(isSelected)));
            
            btn.className = `option-btn w-full ${isTrueFalse ? 'text-center text-lg font-bold py-5 justify-center' : 'text-left p-4'} rounded-lg border-2 transition-colors ${
                isSelected 
                    ? 'bg-blue-600 border-blue-400 text-white font-bold' 
                    : 'bg-gray-700 border-gray-600 text-gray-300 hover:bg-gray-600'
            }`;

            btn.onclick = () => {
                if (answerAreaEl?.classList.contains('disabled-options')) return;

                if (isSummaryOnly) {
                    // In Summary-Only Mode: freely pick or swap choice, save immediately
                    optsCont.querySelectorAll('.option-btn').forEach(b => {
                        b.classList.remove('bg-blue-600', 'border-blue-400', 'text-white', 'font-bold');
                        b.classList.add('bg-gray-700', 'border-gray-600', 'text-gray-300', 'hover:bg-gray-600');
                        b.setAttribute('aria-pressed', 'false');
                    });
                    btn.classList.remove('bg-gray-700', 'border-gray-600', 'text-gray-300', 'hover:bg-gray-600');
                    btn.classList.add('bg-blue-600', 'border-blue-400', 'text-white', 'font-bold');
                    btn.setAttribute('aria-pressed', 'true');

                    saveModernAnswer(opt);
                } else {
                    // In Immediate Feedback Mode:
                    if (state.currentQuizConfig.allowChangeSelection) {
                        state.selectedAnswerTemp = opt;
                        optsCont.querySelectorAll('.option-btn').forEach(b => {
                            b.classList.remove('bg-blue-600', 'border-blue-400', 'text-white', 'font-bold');
                            b.classList.add('bg-gray-700', 'border-gray-600', 'text-gray-300', 'hover:bg-gray-600');
                            b.setAttribute('aria-pressed', 'false');
                        });
                        btn.classList.remove('bg-gray-700', 'border-gray-600', 'text-gray-300', 'hover:bg-gray-600');
                        btn.classList.add('bg-blue-600', 'border-blue-400', 'text-white', 'font-bold');
                        btn.setAttribute('aria-pressed', 'true');

                        // Unlocks Next button to confirm selection
                        if (state.isReviewingUnanswered) {
                            updateUnansweredReviewBtn();
                        } else if (nextQuestionBtn) {
                            nextQuestionBtn.disabled = false;
                            nextQuestionBtn.classList.remove('opacity-50', 'cursor-not-allowed');
                            nextQuestionBtn.textContent = 'Confirm Answer';
                        }
                    } else {
                        checkAnswer(opt);
                    }
                }
            };

            optsCont.appendChild(btn);
        });

        answerAreaEl?.appendChild(optsCont);

    } else if (questionType === 'identification') {
        const initialVal = savedAnswer || '';
        answerAreaEl.innerHTML = `<div class="space-y-1.5"><label for="id-ans" class="block text-xs font-medium text-gray-300">Your Answer</label><input type="text" id="id-ans" class="w-full bg-gray-700 border border-gray-600 rounded-lg px-4 py-2.5 text-white focus:outline-none focus:ring-2 focus:ring-blue-500" value="${escapeHtml(initialVal)}" placeholder="Type your answer..."></div>` +
            (!isSummaryOnly && !state.currentQuizConfig.allowChangeSelection ? `<button id="submit-btn" class="w-full mt-4 bg-gray-600 hover:bg-gray-500 text-white font-bold py-2 px-4 rounded-lg transition-colors">Submit</button>` : '');
        
        const idIn = document.getElementById('id-ans');
        const sBtn = document.getElementById('submit-btn');

        if (isSummaryOnly) {
            idIn.addEventListener('input', () => {
                const val = idIn.value.trim();
                if (val.length > 0) {
                    saveModernAnswer(val);
                } else {
                    clearModernAnswer();
                }
            });
        } else {
            if (state.currentQuizConfig.allowChangeSelection) {
                idIn.addEventListener('input', () => {
                    const val = idIn.value.trim();
                    state.selectedAnswerTemp = val;
                    if (state.isReviewingUnanswered) {
                        updateUnansweredReviewBtn();
                    } else if (nextQuestionBtn) {
                        const hasVal = val.length > 0;
                        nextQuestionBtn.disabled = !hasVal;
                        nextQuestionBtn.classList.toggle('opacity-50', !hasVal);
                        nextQuestionBtn.classList.toggle('cursor-not-allowed', !hasVal);
                        nextQuestionBtn.textContent = 'Confirm Answer';
                    }
                });
            } else {
                if (sBtn) sBtn.onclick = () => { if (idIn.value.trim()) checkAnswer(idIn.value.trim()); };
                idIn.addEventListener('keypress', (e) => {
                    if (e.key === 'Enter' && idIn.value.trim()) {
                        soloAdvanceSuppressUntil = performance.now() + 250;
                        checkAnswer(idIn.value.trim());
                    }
                });
            }
        }
        idIn.focus();

    } else if (questionType === 'enumeration') {
        const initialVal = Array.isArray(savedAnswer) ? savedAnswer.join('\n') : (savedAnswer || '');
        answerAreaEl.innerHTML = `<div class="space-y-1.5"><label for="en-ans" class="block text-xs font-medium text-gray-300">Your Answers (one per line)</label><textarea id="en-ans" class="w-full bg-gray-700 border border-gray-600 rounded-lg px-4 py-2.5 text-white focus:outline-none focus:ring-2 focus:ring-blue-500" rows="4" placeholder="List items, one per line...">${escapeHtml(initialVal)}</textarea></div>` +
            (!isSummaryOnly && !state.currentQuizConfig.allowChangeSelection ? `<button id="submit-btn" class="w-full mt-4 bg-gray-600 hover:bg-gray-500 text-white font-bold py-2 px-4 rounded-lg transition-colors">Submit</button>` : '');
        
        const enIn = document.getElementById('en-ans');
        const sBtn = document.getElementById('submit-btn');

        if (isSummaryOnly) {
            enIn.addEventListener('input', () => {
                const items = enIn.value.split('\n').map(s => s.trim()).filter(Boolean);
                if (items.length > 0) {
                    saveModernAnswer(items);
                } else {
                    clearModernAnswer();
                }
            });
        } else {
            if (state.currentQuizConfig.allowChangeSelection) {
                enIn.addEventListener('input', () => {
                    const items = enIn.value.split('\n').map(s => s.trim()).filter(Boolean);
                    state.selectedAnswerTemp = items;
                    if (state.isReviewingUnanswered) {
                        updateUnansweredReviewBtn();
                    } else if (nextQuestionBtn) {
                        const hasItems = items.length > 0;
                        nextQuestionBtn.disabled = !hasItems;
                        nextQuestionBtn.classList.toggle('opacity-50', !hasItems);
                        nextQuestionBtn.classList.toggle('cursor-not-allowed', !hasItems);
                        nextQuestionBtn.textContent = 'Confirm Answer';
                    }
                });
            } else {
                if (sBtn) sBtn.onclick = () => {
                    const items = enIn.value.split('\n').map(s => s.trim()).filter(Boolean);
                    if (items.length > 0) checkAnswer(items);
                };
                enIn.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' && e.ctrlKey) {
                        e.preventDefault();
                        const items = enIn.value.split('\n').map(s => s.trim()).filter(Boolean);
                        if (items.length > 0) {
                            soloAdvanceSuppressUntil = performance.now() + 250;
                            checkAnswer(items);
                        }
                    }
                });
            }
        }
        enIn.focus();
    }
}

function saveModernAnswer(userAnswer) {
    const currOrigIdx = state.shuffledIndices[state.currentQuestionIndex];
    const qData = state.questions[currOrigIdx];
    const isCorrect = evaluateAnswer(qData, userAnswer);

    const existingIndex = state.userAnswers.findIndex(a => a.originalIndex === currOrigIdx);
    const answerRecord = {
        question: qData.question,
        userAnswer: userAnswer,
        correctAnswer: qData.answer,
        isCorrect: isCorrect,
        originalIndex: currOrigIdx
    };

    if (existingIndex >= 0) {
        state.userAnswers[existingIndex] = answerRecord;
    } else {
        state.userAnswers.push(answerRecord);
    }
    state.answeredOriginalIndices.add(currOrigIdx);

    state.score = state.userAnswers.filter(a => a.isCorrect === true).length;

    if (state.isReviewingUnanswered) {
        updateUnansweredReviewBtn();
    }

    persistQuizProgress();
}

function clearModernAnswer() {
    const currOrigIdx = state.shuffledIndices[state.currentQuestionIndex];
    const existingIndex = state.userAnswers.findIndex(a => a.originalIndex === currOrigIdx);
    if (existingIndex >= 0) {
        state.userAnswers.splice(existingIndex, 1);
    }
    state.answeredOriginalIndices.delete(currOrigIdx);
    state.score = state.userAnswers.filter(a => a.isCorrect === true).length;

    if (state.isReviewingUnanswered) {
        updateUnansweredReviewBtn();
    }

    persistQuizProgress();
}

// ---------------------------------------------------------------------
// NAVIGATION (PREVIOUS & NEXT)
// ---------------------------------------------------------------------
export function displayPreviousQuestion() {
    const isModern = state.currentQuizConfig?.uiMode !== 'classic';
    const isSummaryOnly = !!state.currentQuizConfig?.showAnswersInSummaryOnly;

    // Previous is only operational in Modern mode when summary-only is enabled
    if (!isModern || !isSummaryOnly) return;

    if (state.currentQuestionIndex > 0) {
        state.currentQuestionIndex--;
        displayCurrentQuestion();
        slideQuestionCard('backward');
        persistQuizProgress();
    }
}

export function displayNextQuestion() {
    const isModern = state.currentQuizConfig?.uiMode !== 'classic';
    const isSummaryOnly = !!state.currentQuizConfig?.showAnswersInSummaryOnly;
    const totalQ = state.shuffledIndices.length;

    if (isModern) {
        if (isSummaryOnly) {
            // Modern Summary-Only Mode:
            if (state.currentQuestionIndex < totalQ - 1) {
                state.currentQuestionIndex++;
                displayCurrentQuestion();
                slideQuestionCard('forward');
                persistQuizProgress();
            } else {
                // On the final question, submit action triggers unanswered verification
                checkAndHandleSubmit();
            }
            return;
        } else {
            // Modern Immediate Feedback Mode:
            // If allowChangeSelection is on and user selected an answer awaiting confirmation:
            if (state.currentQuizConfig.allowChangeSelection && state.selectedAnswerTemp !== null) {
                const chosen = state.selectedAnswerTemp;
                state.selectedAnswerTemp = null;
                checkAnswer(chosen);
                return; // Let user inspect explanation and feedback before clicking Next again
            }

            // Move to next question or trigger unanswered verification
            if (state.currentQuestionIndex < totalQ - 1) {
                state.currentQuestionIndex++;
                displayCurrentQuestion();
                slideQuestionCard('forward');
                persistQuizProgress();
            } else {
                checkAndHandleSubmit();
            }
            return;
        }
    }

    // -----------------------------------------------------------------
    // CLASSIC SEQUENTIAL MODE IMPLEMENTATION
    // -----------------------------------------------------------------
    if (state.currentQuizConfig && state.currentQuizConfig.allowChangeSelection && state.selectedAnswerTemp !== null) {
        const chosenAnswer = state.selectedAnswerTemp;
        state.selectedAnswerTemp = null;

        if (state.currentQuizConfig.showAnswersInSummaryOnly) {
            checkAnswer(chosenAnswer);
        } else {
            checkAnswer(chosenAnswer);
            return;
        }
    }

    nextQuestionBtn?.classList.add('hidden');
    skipQuestionBtn?.classList.add('hidden');
    prevQuestionBtn?.classList.add('hidden');
    nextUnansweredBtn?.classList.add('hidden');
    explanationAreaEl?.classList.add('hidden');
    if (explanationAreaEl) explanationAreaEl.innerHTML = '';
    if (answerAreaEl) {
        resetQuizKeyboardOffset();
        answerAreaEl.innerHTML = '';
        answerAreaEl.className = 'space-y-4';
        answerAreaEl.classList.remove('disabled-options');
    }

    state.currentQuestionChancesLeft = state.currentQuizConfig.enableSecondChance ? (state.currentQuizConfig.maxChances || 1) : 0;
    state.selectedAnswerTemp = null;

    if (state.currentQuizConfig.timerMode === 'question') {
        startQuestionTimer(state.currentQuizConfig.questionTime || 30);
    } else if (state.questionTimerInterval) {
        clearInterval(state.questionTimerInterval);
        state.questionTimerInterval = null;
    }

    let nextIdx = -1;
    let found = false;

    if (!state.inSkippedRound) {
        while (state.currentShuffledIndexPos < state.shuffledIndices.length) {
            const origIdx = state.shuffledIndices[state.currentShuffledIndexPos];
            if (!state.answeredOriginalIndices.has(origIdx) && !state.skippedOriginalIndices.has(origIdx)) {
                nextIdx = origIdx;
                found = true;
                break;
            }
            state.currentShuffledIndexPos++;
        }
        if (!found) {
            if (state.skippedOriginalIndices.size > 0) {
                state.inSkippedRound = true;
                state.currentSkippedItemIndex = 0;
                state.currentSkippedArray = Array.from(state.skippedOriginalIndices);
            } else {
                showResults();
                return;
            }
        }
    }

    if (state.inSkippedRound) {
        if (state.currentSkippedArray.length === 0 && state.skippedOriginalIndices.size > 0) {
            state.currentSkippedArray = Array.from(state.skippedOriginalIndices);
        }
        if (state.currentSkippedItemIndex < state.currentSkippedArray.length) {
            nextIdx = state.currentSkippedArray[state.currentSkippedItemIndex];
            if (state.answeredOriginalIndices.has(nextIdx)) {
                state.currentSkippedItemIndex++;
                displayNextQuestion();
                return;
            }
            found = true;
        } else {
            showResults();
            return;
        }
    }

    if (!found || nextIdx === -1) {
        console.error('Failed to find next question index.');
        showResults();
        return;
    }

    const qData = state.questions[nextIdx];
    updateHeaderMeta(qData, state.answeredOriginalIndices.size, state.questions.length);
    updateScoreAndStatsDisplay();

    if (questionTextEl) questionTextEl.textContent = qData.question;
    const questionType = (qData.type || '').toString().trim().toLowerCase();

    if (!state.inSkippedRound) {
        skipQuestionBtn?.classList.remove('hidden');
    }

    if (qData.type === 'multiple-choice' || qData.type === 'true-or-false') {
        const isTrueFalse = qData.type === 'true-or-false' || (Array.isArray(qData.options) && qData.options.length === 2 && qData.options.every(o => typeof o === 'string' && ['true', 'false'].includes(o.trim().toLowerCase())));
        const opts = getOrGenerateQuestionOptions(qData, nextIdx);
        const optsCont = document.createElement('div');
        optsCont.className = isTrueFalse ? 'grid grid-cols-2 gap-4' : 'grid grid-cols-1 md:grid-cols-2 gap-4';
        opts.forEach((opt, idx) => {
            const btn = document.createElement('button');
            populateChoiceOptionButton(btn, opt, idx);
            btn.className = `option-btn w-full ${isTrueFalse ? 'text-center text-lg font-bold py-5 justify-center' : 'text-left p-4'} bg-gray-700 rounded-lg border-2 border-gray-600 text-gray-300 hover:bg-gray-600 transition-colors`;
            
            btn.onclick = () => {
                if (answerAreaEl?.classList.contains('disabled-options')) return;
                
                if (state.currentQuizConfig && state.currentQuizConfig.allowChangeSelection) {
                    state.selectedAnswerTemp = opt;
                    optsCont.querySelectorAll('.option-btn').forEach(b => {
                        b.classList.remove('bg-blue-600', 'border-blue-400', 'text-white', 'font-bold');
                        b.classList.add('bg-gray-700', 'border-gray-600', 'text-gray-300', 'hover:bg-gray-600');
                    });
                    btn.classList.remove('bg-gray-700', 'border-gray-600', 'text-gray-300', 'hover:bg-gray-600');
                    btn.classList.add('bg-blue-600', 'border-blue-400', 'text-white', 'font-bold');
                    
                    skipQuestionBtn?.classList.add('hidden');
                    nextQuestionBtn?.classList.remove('hidden');
                } else {
                    checkAnswer(opt);
                }
            };
            optsCont.appendChild(btn);
        });
        answerAreaEl?.appendChild(optsCont);
    } else if (questionType === 'identification') {
        answerAreaEl.innerHTML = `<input type="text" id="id-ans" class="w-full bg-gray-700 border border-gray-600 rounded-lg px-4 py-2 text-white focus:outline-none focus:ring-2 focus:ring-blue-500"><button id="submit-btn" class="w-full mt-4 bg-gray-600 hover:bg-gray-500 text-white font-bold py-2 px-4 rounded-lg transition-colors">Submit</button>`;
        const idIn = document.getElementById('id-ans');
        const sBtn = document.getElementById('submit-btn');

        if (state.currentQuizConfig && state.currentQuizConfig.allowChangeSelection) {
            sBtn?.classList.add('hidden');
            nextQuestionBtn?.classList.remove('hidden');
            idIn.addEventListener('input', () => { state.selectedAnswerTemp = idIn.value; });
        } else {
            if (sBtn) sBtn.onclick = () => { checkAnswer(idIn.value); };
            idIn.addEventListener('keypress', (e) => {
                if (e.key === 'Enter') {
                    soloAdvanceSuppressUntil = performance.now() + 250;
                    checkAnswer(e.target.value);
                }
            });
        }
        idIn.focus();
    } else if (questionType === 'enumeration') {
        answerAreaEl.innerHTML = `<textarea id="en-ans" class="w-full bg-gray-700 border border-gray-600 rounded-lg px-4 py-2 text-white focus:outline-none focus:ring-2 focus:ring-blue-500" rows="4" placeholder="List items, one per line..."></textarea><button id="submit-btn" class="w-full mt-4 bg-gray-600 hover:bg-gray-500 text-white font-bold py-2 px-4 rounded-lg transition-colors">Submit</button>`;
        const enIn = document.getElementById('en-ans');
        const sBtn = document.getElementById('submit-btn');

        if (state.currentQuizConfig && state.currentQuizConfig.allowChangeSelection) {
            sBtn?.classList.add('hidden');
            nextQuestionBtn?.classList.remove('hidden');
            enIn.addEventListener('input', () => { state.selectedAnswerTemp = enIn.value.split('\n').map(s => s.trim()).filter(Boolean); });
        } else {
            if (sBtn) sBtn.onclick = () => { checkAnswer(enIn.value.split('\n').map(s => s.trim()).filter(Boolean)); };
            enIn.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && e.ctrlKey) {
                    e.preventDefault();
                    soloAdvanceSuppressUntil = performance.now() + 250;
                    checkAnswer(enIn.value.split('\n').map(s => s.trim()).filter(Boolean));
                }
            });
        }
        enIn.focus();
    }
}

export function skipQuestion() {
    const isModern = state.currentQuizConfig?.uiMode !== 'classic';
    if (isModern) {
        // Modern Mode: Skip marks question as unanswered and advances to next
        if (state.currentQuestionIndex < state.shuffledIndices.length - 1) {
            state.currentQuestionIndex++;
            displayCurrentQuestion();
            persistQuizProgress();
        } else {
            checkAndHandleSubmit();
        }
        return;
    }

    if (state.inSkippedRound) return;
    const origIdxToSkip = state.shuffledIndices[state.currentShuffledIndexPos];
    state.skippedOriginalIndices.add(origIdxToSkip);
    state.answeredOriginalIndices.delete(origIdxToSkip);
    state.currentShuffledIndexPos++;
    persistQuizProgress();
    displayNextQuestion();
}

export function revealAnswer() {
    if (!state.selectedAnswerTemp && state.selectedAnswerTemp !== "") {
        showToast("Please provide or pick an answer first!", 2000, "warning");
        return;
    }
    revealAnswerBtn?.classList.add('hidden');
    checkAnswer(state.selectedAnswerTemp);
}

export function checkAnswer(userAnswer) {
    if (answerAreaEl?.classList.contains('disabled-options')) return;

    const isModern = state.currentQuizConfig?.uiMode !== 'classic';
    const isSummaryOnly = !!state.currentQuizConfig?.showAnswersInSummaryOnly;

    let currOrigIdx = isModern 
        ? state.shuffledIndices[state.currentQuestionIndex]
        : (state.inSkippedRound 
            ? state.currentSkippedArray[state.currentSkippedItemIndex] 
            : state.shuffledIndices[state.currentShuffledIndexPos]);
        
    const qData = state.questions[currOrigIdx];
    const isCorrect = evaluateAnswer(qData, userAnswer);

    // Second chance check
    if (!isCorrect && state.currentQuizConfig.enableSecondChance && state.currentQuestionChancesLeft > 0 && !isSummaryOnly && userAnswer !== "Time Out") {
        state.currentQuestionChancesLeft--;
        // Trigger audio feedback if showAnswersInSummaryOnly is NOT enabled and NOT muted
        if (!isSummaryOnly && !state.isMuted) {
            try {
                if (window.Tone && Tone.context && Tone.context.state === 'suspended') {
                    Tone.context.resume();
                }
                if (!state.incorrectSound) {
                    initializeAudio();
                }
                if (state.incorrectSound) {
                    state.incorrectSound.triggerAttackRelease('A2', '8n', Tone.now());
                }
            } catch (e) {}
        }
        showToast(`Incorrect response! Attempts remaining: ${state.currentQuestionChancesLeft + 1}`, { type: 'warning', duration: 3000, group: 'quiz-feedback' });

        if (qData.type === 'multiple-choice' || qData.type === 'true-or-false') {
            document.querySelectorAll('.option-btn').forEach(btn => {
                const btnVal = (btn.dataset.optionValue ?? btn.textContent).trim().toLowerCase();
                if (btnVal === (userAnswer || '').toString().trim().toLowerCase()) {
                    btn.classList.add('incorrect');
                    btn.style.pointerEvents = 'none';
                }
            });
        } else {
            const txtInput = document.getElementById('id-ans') || document.getElementById('en-ans');
            if (txtInput) {
                txtInput.classList.add('incorrect');
                setTimeout(() => txtInput.classList.remove('incorrect'), 1500);
            }
        }
        return; 
    }

    if (state.questionTimerInterval) {
        clearInterval(state.questionTimerInterval);
        state.questionTimerInterval = null;
    }

    answerAreaEl?.classList.add('disabled-options');
    resetQuizKeyboardOffset();
    skipQuestionBtn?.classList.add('hidden');

    if (isSummaryOnly) {
        if (qData.type === 'multiple-choice' || qData.type === 'true-or-false') {
            document.querySelectorAll('.option-btn').forEach(btn => {
                const btnVal = (btn.dataset.optionValue ?? btn.textContent).trim().toLowerCase();
                if (btnVal === (userAnswer || '').toString().trim().toLowerCase()) {
                    btn.classList.remove('bg-gray-700', 'border-gray-600', 'text-gray-300', 'hover:bg-gray-600');
                    btn.classList.add('bg-blue-600', 'border-blue-400', 'text-white', 'font-bold');
                }
            });
        } else {
            const txtInput = document.getElementById('id-ans') || document.getElementById('en-ans');
            if (txtInput) {
                txtInput.classList.remove('bg-gray-700', 'border-gray-600');
                txtInput.classList.add('border-blue-500', 'bg-blue-600/20', 'text-blue-400', 'font-semibold');
            }
        }
    } else {
        if (qData.type === 'multiple-choice' || qData.type === 'true-or-false') {
            const selAns = (userAnswer || '').toString().trim().toLowerCase();
            document.querySelectorAll('.option-btn').forEach(btn => {
                const btnTxt = (btn.dataset.optionValue ?? btn.textContent).trim().toLowerCase();
                if (btnTxt === (qData.answer || '').toString().trim().toLowerCase()) btn.classList.add('correct');
                else if (btnTxt === selAns) btn.classList.add('incorrect');
            });
        } else {
            const txtInput = document.getElementById('id-ans') || document.getElementById('en-ans');
            if (txtInput) txtInput.classList.add(isCorrect ? 'correct' : 'incorrect');
        }

        // Trigger audio feedback if showAnswersInSummaryOnly is NOT enabled and NOT muted
        if (!state.isMuted) {
            try {
                if (window.Tone && Tone.context && Tone.context.state === 'suspended') {
                    Tone.context.resume();
                }
                if (!state.correctSound || !state.incorrectSound) {
                    initializeAudio();
                }
                if (isCorrect) {
                    if (state.correctSound) {
                        state.correctSound.triggerAttackRelease('C4', '8n', Tone.now());
                    }
                } else {
                    if (state.incorrectSound) {
                        state.incorrectSound.triggerAttackRelease('A2', '8n', Tone.now());
                    }
                }
            } catch (e) {}
        }
    }

    // Record user answer
    const existingIndex = state.userAnswers.findIndex(a => a.originalIndex === currOrigIdx);
    const answerRecord = { question: qData.question, userAnswer, correctAnswer: qData.answer, isCorrect, originalIndex: currOrigIdx };
    if (existingIndex >= 0) {
        state.userAnswers[existingIndex] = answerRecord;
    } else {
        state.userAnswers.push(answerRecord);
    }
    state.answeredOriginalIndices.add(currOrigIdx);

    if (isCorrect) {
        state.score = state.userAnswers.filter(a => a.isCorrect === true).length;
    } else {
        if (state.isAttemptLimited && !isSummaryOnly) {
            state.currentAttempts++;
            updateAttemptDisplay();
            if (state.currentAttempts >= state.maxAttempts) {
                showToast(`Attempts Exceeded! (${state.maxAttempts})`, { type: 'error', duration: 3000, group: 'quiz-feedback', instant: true });
                if (state.quizTimerInterval) stopQuizTimer();
                setTimeout(() => { showResults(); }, 1500);
                return;
            }
        }
    }

    if (!isModern) {
        if (state.inSkippedRound) {
            state.skippedOriginalIndices.delete(currOrigIdx);
            state.currentSkippedItemIndex++;
        } else {
            state.skippedOriginalIndices.delete(currOrigIdx);
            state.currentShuffledIndexPos++;
        }
    }

    updateScoreAndStatsDisplay();

    // In immediate feedback mode, display explanation and unlock Next button
    if (!isSummaryOnly) {
        displayExplanation(qData, isCorrect);
        if (state.isReviewingUnanswered) {
            if (nextQuestionBtn) {
                nextQuestionBtn.classList.add('hidden');
                nextQuestionBtn.disabled = true;
            }
            if (prevQuestionBtn) {
                prevQuestionBtn.classList.add('hidden');
                prevQuestionBtn.disabled = true;
            }
            if (skipQuestionBtn) {
                skipQuestionBtn.classList.add('hidden');
                skipQuestionBtn.disabled = true;
            }
            updateUnansweredReviewBtn();
        } else if (nextQuestionBtn) {
            nextQuestionBtn.disabled = false;
            nextQuestionBtn.classList.remove('opacity-50', 'cursor-not-allowed', 'hidden');
            const isLastQ = isModern 
                ? (state.currentQuestionIndex === state.shuffledIndices.length - 1)
                : (state.currentShuffledIndexPos >= state.shuffledIndices.length && state.skippedOriginalIndices.size === 0);
            nextQuestionBtn.textContent = isLastQ ? 'View Results' : 'Next Question';
        }
    } else {
        if (isModern) {
            if (state.isReviewingUnanswered) {
                updateUnansweredReviewBtn();
            }
        } else {
            if (!state.currentQuizConfig?.allowChangeSelection) {
                setTimeout(() => {
                    displayNextQuestion();
                }, 300);
            } else {
                displayNextQuestion();
            }
        }
    }

    persistQuizProgress();
}