import { elements, state, constants } from '../state.js';
import {
    showToast,
    showView,
    saveQuizToDB,
    refreshHistory,
    openAiPromptModal,
    openAiChoiceModal,
    closeAiChoiceModal,
    clearSubState,
    hideLoadingOverlay,
    unlockBackgroundScroll,
    formatTime,
    validateCustomInstruction,
    getGenerateQuizUnavailableReason,
    customAlert,
    escapeHtml
} from '../helpers.js';

const {
    questionCountInput,
    customTimeLimitInput,
    timeLimitToggle,
    attemptLimitToggle,
    attemptLimitInput,
    summaryOnlyToggle,
    editQuizNameInput
} = elements;

export async function handleQuizGeneration(isRemedial = false, skipStart = false, _ageVerifiedBypass = false) {
    if (!_ageVerifiedBypass) {
        const { requireAgeVerification } = await import('../helpers/compliance.js');
        let allowed = false;
        await requireAgeVerification('generate_quiz', async () => {
            allowed = true;
            await handleQuizGeneration(isRemedial, skipStart, true);
        });
        if (!allowed) return;
        return;
    }
    if (!state.isCustomizingHistory || isRemedial) {
    }

    if (!isRemedial) {
        const readiness = getGenerateQuizUnavailableReason();
        if (!readiness.available) {
            await customAlert(
                readiness.reason || 'Quiz generation is currently unavailable.',
                readiness.title || 'Quiz Generation Unavailable',
                'OK'
            );
            return;
        }
    }

    // 1. CUSTOMIZATION CHECK FOR EXISTING QUIZ IN HISTORY
    if (state.isCustomizingHistory && state.customizingQuizData && !isRemedial) {
        const quizKey = state.customizingQuizData.key;
        const inProgress = state.savedProgress;
        const hasInProgressForThisQuiz = inProgress && (inProgress.key === quizKey);
        if (hasInProgressForThisQuiz) {
            const { customConfirm, clearInProgressQuiz } = await import('../helpers.js');
            const msg = !skipStart
                ? 'This quiz has a saved session in progress. Do you want to clear the in-progress quiz and start over?'
                : 'This quiz has a saved session in progress. Do you want to terminate the current in-progress quiz?';
            const title = !skipStart ? 'Clear In-Progress Quiz?' : 'Terminate In-Progress Quiz?';
            const btnText = !skipStart ? 'Clear & Start Over' : 'Terminate & Save';
            const confirmed = await customConfirm(msg, title, btnText, 'Cancel', true);
            if (!confirmed) {
                return;
            }
            clearInProgressQuiz();
        }

        const newName = (editQuizNameInput?.value?.trim() || state.customizingQuizData.fileName || 'Custom Quiz').slice(0, 250);
        state.questions = state.customizingQuizData.questions;
        state.currentFileName = newName;
        state.currentQuizConfig = { ...state.customizingQuizData.config };
        delete state.currentQuizConfig.manualReveal;

        state.isTimedQuiz = timeLimitToggle.checked;
        if (state.isTimedQuiz) {
            const selectedPreset = document.querySelector('input[name="time_preset"]:checked')?.value || '10';
            if (selectedPreset === 'custom') {
                state.totalQuizTime = (parseInt(customTimeLimitInput.value, 10) || 0) * 60;
            } else {
                state.totalQuizTime = (parseInt(selectedPreset, 10) || 0) * 60;
            }
            if (state.totalQuizTime <= 0) {
                showToast('Enter a time limit of at least 1 minute, or turn off the time limit toggle.', 3500, 'error');
                return;
            }
        } else {
            state.totalQuizTime = 0;
        }

        state.currentQuizConfig.isTimed = state.isTimedQuiz;
        state.currentQuizConfig.totalTime = state.totalQuizTime;
        state.isAttemptLimited = attemptLimitToggle.checked;
        state.maxAttempts = state.isAttemptLimited ? (parseInt(attemptLimitInput.value, 10) || 1) : 0;
        if (state.isAttemptLimited && state.maxAttempts <= 0) {
            showToast('Enter at least 1 allowed attempt, or turn off Attempt Limit.', 3500, 'error');
            return;
        }
        state.currentQuizConfig.isAttemptLimited = state.isAttemptLimited;
        state.currentQuizConfig.maxAttempts = state.maxAttempts;
        state.currentQuizConfig.showAnswersInSummaryOnly = summaryOnlyToggle.checked;

        // --- Core Advanced Configuration State Bundle Packing ---
        if (elements.timerModeSelect) {
            state.currentQuizConfig.timerMode = elements.timerModeSelect.value;
            if (state.currentQuizConfig.timerMode === 'question') state.isTimedQuiz = true;
        }
        if (elements.questionTimeInput) state.currentQuizConfig.questionTime = parseInt(elements.questionTimeInput.value, 10) || 30;
        if (elements.secondChanceToggle) state.currentQuizConfig.enableSecondChance = state.currentQuizConfig.showAnswersInSummaryOnly ? false : elements.secondChanceToggle.checked;
        if (elements.maxChancesInput) state.currentQuizConfig.maxChances = parseInt(elements.maxChancesInput.value, 10) || 1;
        if (elements.shuffleQuestionsToggle) state.currentQuizConfig.randomizeQuestions = elements.shuffleQuestionsToggle.checked;
        if (elements.shuffleChoicesToggle) state.currentQuizConfig.randomizeChoices = elements.shuffleChoicesToggle.checked;
        
        const allowChangeToggleEl = document.getElementById('allow-change-toggle');
        state.currentQuizConfig.allowChangeSelection = state.currentQuizConfig.showAnswersInSummaryOnly ? false : (allowChangeToggleEl ? allowChangeToggleEl.checked : false);
        const selectedUiMode = document.querySelector('input[name="ui_mode"]:checked')?.value || 'modern';
        state.currentQuizConfig.uiMode = selectedUiMode;

        const editKey = state.customizingQuizData.key;
        const prevQuizSnapshot = state.quizHistory[editKey]
            ? JSON.parse(JSON.stringify(state.quizHistory[editKey]))
            : null;
        state.currentQuizKey = editKey;
        saveQuizToDB(editKey, { questions: state.questions, fileName: newName, config: state.currentQuizConfig });

        const editOriginView = state.customizeOriginView || state.editOriginView;
        const editOriginScrollY = typeof state.customizeOriginScrollY === 'number'
            ? state.customizeOriginScrollY
            : (typeof state.editOriginScrollY === 'number' ? state.editOriginScrollY : 0);
        if (skipStart) {
            state._returningFromEdit = true;
        }
        state.customizeOriginView = null;
        state.customizeOriginScrollY = 0;

        try {
            const { resetStartViewUI } = await import('./quizUtils.js');
            const { startQuiz } = await import('./quizExecution.js');
            const { clearSubState, persistQuizHistoryState, viewToHash } = await import('../helpers.js');
            clearSubState('#edit');
            resetStartViewUI();

            const { isAppOnline, isLikelyNetworkError } = await import('../networkStatus.js');
            const { isAnyCloudAccountSignedIn } = await import('../authProvider.js');
            if (isAnyCloudAccountSignedIn() && isAppOnline()) {
                const { syncHistoryWithCloud } = await import('../helpers.js');
                syncHistoryWithCloud(false).catch((syncErr) => {
                    console.warn('Edit sync error:', syncErr);
                    // Roll back optimistic edit on authoritative server rejection (e.g. 413 storage full, 403)
                    const isServerRejection = Boolean(syncErr?.status && syncErr.status >= 400 && syncErr.status < 500)
                        || syncErr?.code === 'STORAGE_QUOTA_EXCEEDED';
                    if (isServerRejection && !isLikelyNetworkError(syncErr) && prevQuizSnapshot) {
                        state.quizHistory[editKey] = prevQuizSnapshot;
                        persistQuizHistoryState();
                        refreshHistory();
                        showToast(
                            syncErr?.message || 'Could not save quiz changes to cloud storage. Previous version restored.',
                            4500,
                            'error'
                        );
                    }
                });
            }

            if (!skipStart) {
                state.currentFileName = newName;
                startQuiz();
            } else {
                showToast('Changes saved successfully!', { type: 'success', duration: 3000, group: 'quiz-save' });
                refreshHistory({ skipFullHistorySync: editOriginView === 'history-fullscreen' });
                if (editOriginView === 'history-fullscreen') {
                    const { showAllHistoryFullScreen } = await import('./quizHistory.js');
                    window.history.replaceState({ view: 'history-fullscreen' }, '', '#history');
                    await showAllHistoryFullScreen(false, { resetPagination: false, restoreScrollY: editOriginScrollY });
                } else if (editOriginView === 'history-search') {
                    const { renderHistorySearchResults } = await import('./quizHistorySearch.js');
                    window.history.replaceState({ view: 'history-search', mode: state.searchMode || 'history' }, '', viewToHash('history-search'));
                    showView('history-search', false, { restoreScrollY: editOriginScrollY });
                    renderHistorySearchResults();
                } else if (editOriginView === 'downloads') {
                    const { renderDownloadsView } = await import('./quizOffline.js');
                    window.history.replaceState({ view: 'downloads' }, '', '#downloads');
                    renderDownloadsView(false, { restoreScrollY: editOriginScrollY });
                } else {
                    window.history.replaceState({ view: 'start' }, '', '#home');
                    showView('start', false, { restoreScrollY: editOriginScrollY });
                }
            }
        } finally {
            state._returningFromEdit = false;
        }
        return;
    }

    // 2. UI PARSING & MATH LOGIC FOR PROMPT GENERATION
    const qCountInput = isRemedial ? elements.remedialQuestionCountInput : questionCountInput;
    const diffSelector = isRemedial ? 'input[name="remedial_difficulty"]:checked' : 'input[name="difficulty"]:checked';
    const timeToggle = isRemedial ? elements.remedialTimeLimitToggle : timeLimitToggle;
    const attemptToggle = isRemedial ? elements.remedialAttemptLimitToggle : attemptLimitToggle;
    const summaryToggle = isRemedial ? document.getElementById('remedial-summary-only-toggle') : summaryOnlyToggle;
    const mainCustTypeSelect = isRemedial ? elements.remedialCustomQuestionTypeSelect : elements.customQuestionTypeSelect;

    const selDiff = document.querySelector(diffSelector)?.value || 'easy';
    let mc = 0, tf = 0, id = 0, en = 0, custType = mainCustTypeSelect?.value || 'mixed', custTypeShort = 'Mix';
    const totalQ = parseInt(qCountInput?.value, 10) || 10;

    if (!Number.isInteger(totalQ) || totalQ < constants.MIN_QUIZ_QUESTIONS || totalQ > constants.MAX_QUIZ_QUESTIONS) {
        showToast(`Number of questions must be between ${constants.MIN_QUIZ_QUESTIONS} and ${constants.MAX_QUIZ_QUESTIONS}.`, 5000, 'warning');
        if (!isRemedial) showView('start');
        return;
    }

    if (custType === 'mixed') {
        mc = parseInt(document.getElementById(isRemedial ? 'remedial-mc-count' : 'mc-count')?.value, 10) || 0;
        tf = parseInt(document.getElementById(isRemedial ? 'remedial-tf-count' : 'tf-count')?.value, 10) || 0;
        id = parseInt(document.getElementById(isRemedial ? 'remedial-id-count' : 'id-count')?.value, 10) || 0;
        en = parseInt(document.getElementById(isRemedial ? 'remedial-en-count' : 'en-count')?.value, 10) || 0;
        custTypeShort = 'Mix';
        if (mc + tf + id + en !== totalQ) {
            showToast(`Question breakdown (${mc + tf + id + en}) must equal total questions (${totalQ}). Adjust the counts to match.`, 4000, 'error');
            return;
        }
    } else if (custType === 'multiple-choice') {
        mc = totalQ; tf = 0; id = 0; en = 0; custTypeShort = 'MC';
    } else if (custType === 'true-or-false') {
        mc = 0; tf = totalQ; id = 0; en = 0; custTypeShort = 'TF';
    } else if (custType === 'identification') {
        mc = 0; tf = 0; id = totalQ; en = 0; custTypeShort = 'ID';
    } else if (custType === 'enumeration') {
        mc = 0; tf = 0; id = 0; en = totalQ; custTypeShort = 'EN';
    }

    let calcTime = 0;
    state.isTimedQuiz = timeToggle ? timeToggle.checked : false;
    if (state.isTimedQuiz) {
        const selPreset = document.querySelector(isRemedial ? 'input[name="remedial_time_preset"]:checked' : 'input[name="time_preset"]:checked')?.value || '10';
        if (selPreset === 'custom') {
            calcTime = (parseInt(isRemedial ? elements.remedialCustomTimeLimitInput.value : customTimeLimitInput.value, 10) || 0) * 60;
        } else {
            calcTime = (parseInt(selPreset, 10) || 0) * 60;
        }
        if (calcTime <= 0) {
            showToast(isRemedial ? 'Invalid remedial time.' : 'Invalid time.', 3000, 'error');
            return;
        }
    }

    state.totalQuizTime = calcTime;
    state.isAttemptLimited = attemptToggle ? attemptToggle.checked : false;
    state.maxAttempts = state.isAttemptLimited ? (parseInt(isRemedial ? elements.remedialAttemptLimitInput.value : attemptLimitInput.value, 10) || 1) : 0;

    const showAnswersInSummaryOnly = summaryToggle ? summaryToggle.checked : false;
    const timerMode = isRemedial
        ? (elements.remedialTimerModeSelect?.value || 'quiz')
        : (elements.timerModeSelect ? elements.timerModeSelect.value : 'quiz');
    const questionTime = isRemedial
        ? (parseInt(elements.remedialQuestionTimeInput?.value, 10) || 30)
        : (elements.questionTimeInput ? parseInt(elements.questionTimeInput.value, 10) || 30 : 30);
    const rawSecondChance = isRemedial
        ? (elements.remedialSecondChanceToggle?.checked || false)
        : (elements.secondChanceToggle ? elements.secondChanceToggle.checked : false);
    const enableSecondChance = showAnswersInSummaryOnly ? false : rawSecondChance;
    const maxChances = isRemedial
        ? (parseInt(elements.remedialMaxChancesInput?.value, 10) || 1)
        : (elements.maxChancesInput ? parseInt(elements.maxChancesInput.value, 10) || 1 : 1);
    const randomizeQuestions = isRemedial
        ? (elements.remedialShuffleQuestionsToggle?.checked ?? true)
        : (elements.shuffleQuestionsToggle ? elements.shuffleQuestionsToggle.checked : true);
    const randomizeChoices = isRemedial
        ? (elements.remedialShuffleChoicesToggle?.checked ?? true)
        : (elements.shuffleChoicesToggle ? elements.shuffleChoicesToggle.checked : true);
    const rawAllowChange = isRemedial
        ? (elements.remedialAllowChangeToggle?.checked || false)
        : (document.getElementById('allow-change-toggle')?.checked || false);
    const allowChangeSelection = showAnswersInSummaryOnly ? false : rawAllowChange;
    const uiMode = isRemedial
        ? (document.querySelector('input[name="remedial_ui_mode"]:checked')?.value || 'modern')
        : (document.querySelector('input[name="ui_mode"]:checked')?.value || 'modern');

    if (timerMode === 'question') state.isTimedQuiz = true;

    let customInstructions = '';
    if (!isRemedial && !state.isCustomizingHistory) {
        const rawCustom = elements.customInstructionsInput?.value || '';
        const validation = validateCustomInstruction(rawCustom);
        if (!validation.isValid) {
            showToast(validation.error || 'Invalid custom instructions.', 4500, 'warning');
            if (elements.customInstructionsFeedback) {
                elements.customInstructionsFeedback.textContent = validation.error;
                elements.customInstructionsFeedback.className = 'text-xs flex items-center gap-1.5 p-2 rounded-md bg-red-500/15 border border-red-500/30 text-red-300';
                elements.customInstructionsFeedback.classList.remove('hidden');
            }
            if (elements.customInstructionsInput) {
                elements.customInstructionsInput.classList.add('border-red-500', 'focus:ring-red-500');
                elements.customInstructionsInput.focus();
            }
            return;
        }
        customInstructions = validation.sanitizedText || '';
    }

    state.currentQuizConfig = {
        count: totalQ,
        difficulty: selDiff,
        mc: mc,
        tf: tf,
        id: id, 
        en: en, 
        customType: custType, 
        customTypeShort: custTypeShort,
        uiMode: uiMode,
        isTimed: state.isTimedQuiz,
        totalTime: state.totalQuizTime,
        isAttemptLimited: state.isAttemptLimited,
        maxAttempts: state.maxAttempts,
        showAnswersInSummaryOnly,
        isRemedial: isRemedial,
        timerMode,
        questionTime,
        enableSecondChance,
        maxChances,
        randomizeQuestions,
        randomizeChoices,
        allowChangeSelection,
        customInstructions
    };

    const userTypedTitle = (elements.editQuizNameInput?.value.trim() || '').slice(0, 250);
    let quizName = 'Custom Quiz';
    if (isRemedial) {
        quizName = (elements.remedialQuizNameInput?.value.trim() || ((state.currentFileName || 'Quiz') + ' - Remedial')).slice(0, 250);
    } else {
        quizName = (userTypedTitle || state.currentFileName || 'Custom Quiz').slice(0, 250);
    }
    state.currentFileName = quizName;
    // Preserve the raw (possibly blank) user-typed title so the server can auto-generate
    // a topic-accurate title when the user leaves the field blank.
    state.currentQuizTitle = userTypedTitle;

    // 3. OPEN AI CHOICE MODAL
    openAiChoiceModal(state.currentQuizConfig, quizName);
}

/**
 * Executes automated quiz generation using Google Gemini 3.5 Flash-Lite via Vercel Serverless Function.
 * Includes accurate time estimation, organic progress curve, 3-minute cancel button, and 10-minute auto-cancel.
 */
export async function startNodalAiGeneration(config, fileName) {
    // Dismiss the AI Choice modal immediately without popping browser history
    clearSubState('#ai-choice');
    if (elements.aiChoiceModal) {
        elements.aiChoiceModal.classList.add('hidden');
        elements.aiChoiceModal.classList.remove('modal-closing');
        unlockBackgroundScroll(elements.aiChoiceModal);
    }


    // Offline & AI Availability Guards
    const { isAppOnline, checkServerReachability, checkApiReachability } = await import('../networkStatus.js');
    if (!isAppOnline() || !(await checkServerReachability({ force: true, silent: true }))) {
        const { customConfirm } = await import('../helpers.js');
        const userChosePrompt = await customConfirm(
            'You are currently offline.\n\nWould you like to view and copy the tailored system prompt to use with another AI?',
            'Internet Connection Required',
            'Copy Prompt to Other AI',
            'Stay Here',
            false
        );
        if (userChosePrompt) {
            cancelNodalAiGenerationAndCopyPrompt(config, fileName, true);
        }
        return;
    }

    if (!(await checkApiReachability())) {
        const { customConfirm } = await import('../helpers.js');
        const userChosePrompt = await customConfirm(
            'Nodal AI Quiz Generation is currently unavailable. The rest of the website remains online.\n\nWould you like to view and copy the tailored system prompt to use with another AI?',
            'Quiz Generation AI Unavailable',
            'Copy Prompt to Other AI',
            'Stay Here',
            false
        );
        if (userChosePrompt) {
            cancelNodalAiGenerationAndCopyPrompt(config, fileName, true);
        }
        return;
    }

    // Cookie Storage, Usable Storage Quota, and Generation Cooldown Guardrails
    const {
        ensureStorageCacheAllowed,
        checkStorageQuota,
        getGenerationCooldownInfo,
        showQuotaReachedModal
    } = await import('../helpers.js');

    if (!(await ensureStorageCacheAllowed('generate and save a quiz'))) {
        return;
    }

    const storageCheck = checkStorageQuota();
    if (!storageCheck.allowed) {
        await showQuotaReachedModal('storage', storageCheck);
        return;
    }

    const cooldownInfo = getGenerationCooldownInfo(state.generationLog);
    if (!cooldownInfo.isAllowed) {
        await showQuotaReachedModal('generation', cooldownInfo);
        return;
    }

    const { buildQuizSystemPrompt } = await import('../helpers.js');
    const { getActiveAuthProvider } = await import('../authProvider.js');
    const sourceCount = Array.isArray(state.currentFiles) ? state.currentFiles.length : 0;
    const multiSourcePromptAddon = sourceCount > 1
        ? `\n\nMULTI-SOURCE DISTRIBUTION REQUIREMENT: The source text contains ${sourceCount} delimited documents ("=== SOURCE i OF ${sourceCount}: ... ==="). Distribute questions evenly across all ${sourceCount} sources so every source is represented proportionally, and do NOT repeat overlapping concepts across files.`
        : '';
    const MAX_SERVER_PROMPT_CHARS = 179500;
    let activeSourceText = state.fileContent || '';
    if (activeSourceText.length > 168000) {
        const { stratifiedSampleText } = await import('./fileHandling.js');
        activeSourceText = stratifiedSampleText(activeSourceText, 168000);
    }
    let systemPrompt = buildQuizSystemPrompt(config, fileName, activeSourceText, state.currentQuizTitle || '') + multiSourcePromptAddon;
    if (systemPrompt.length > MAX_SERVER_PROMPT_CHARS && activeSourceText.length > 0) {
        const overhead = Math.max(0, systemPrompt.length - activeSourceText.length);
        const trimmedSourceBudget = Math.max(1000, MAX_SERVER_PROMPT_CHARS - overhead);
        const { stratifiedSampleText } = await import('./fileHandling.js');
        activeSourceText = stratifiedSampleText(activeSourceText, trimmedSourceBudget);
        systemPrompt = buildQuizSystemPrompt(config, fileName, activeSourceText, state.currentQuizTitle || '') + multiSourcePromptAddon;
    }

    const activeTier = state.serverQuota?.tier || (getActiveAuthProvider() === 'firebase' ? 'free' : 'guest');
    const tierMaxMap = { guest: 10, free: 50, pro: 100 };
    const maxTierQuestions = tierMaxMap[activeTier] ?? 10;
    let count = config.count || 10;

    if (count > maxTierQuestions) {
        const { showQuestionLimitModal, openAccountAsModal } = await import('../helpers.js');
        const choice = await showQuestionLimitModal({
            tier: activeTier,
            maxQuestions: maxTierQuestions,
            requestedQuestions: count
        });
        if (choice === 'adjust') {
            count = maxTierQuestions;
            config.count = maxTierQuestions;
            const totalInput = document.getElementById('quiz-total-questions') || document.getElementById('question-count-input');
            if (totalInput) totalInput.value = String(maxTierQuestions);
        } else if (choice === 'upgrade') {
            openAccountAsModal?.();
            return;
        } else {
            return;
        }
    }
    const isSmartModeRoute = count < 35 && (
        activeTier === 'pro' ||
        config.difficulty === 'hard' ||
        (activeTier !== 'guest' && Boolean(config.customInstructions && config.customInstructions.trim()))
    );
    const activeModelDisplayLabel = isSmartModeRoute ? 'Gemini 4 Smart AI' : 'Gemini Flash-Lite AI';

    // Compute accurate time estimation based on smart vs. workhorse routing:
    const fileLen = (typeof state.fileContent === 'string') ? state.fileContent.length : 0;
    const baseSec = isSmartModeRoute ? 6 : 3;
    const perQuestionSec = isSmartModeRoute ? 0.55 : 0.45;
    const estimatedSec = Math.max(5, Math.round(baseSec + (count * perQuestionSec) + Math.min(6, (fileLen / 25000) * 1.5)));
    state.aiGenerationEstimatedSec = estimatedSec;

    // Reset abort controller
    if (state.aiGenerationAbortController) {
        try { state.aiGenerationAbortController.abort(); } catch (e) {}
    }
    const generationController = new AbortController();
    const generationSignal = generationController.signal;
    state.aiGenerationAbortController = generationController;

    // Switch to loading view and atomically replace history so the loading screen stays visible
    showView('loading', false);
    window.history.replaceState({ view: 'loading' }, '', '#loading');

    const abortActiveGeneration = () => {
        if (state.aiGenerationInterval) {
            clearInterval(state.aiGenerationInterval);
            state.aiGenerationInterval = null;
        }
        try { generationController.abort(); } catch (e) {}
        if (state.aiGenerationAbortController === generationController) {
            state.aiGenerationAbortController = null;
        }
    };
    const onNavigationAbort = () => {
        const loadingViewEl = elements.views?.loading || document.getElementById('loading-view');
        const leftLoadingHash = Boolean(window.location.hash && window.location.hash !== '#loading');
        const leftLoadingView = Boolean(loadingViewEl && !loadingViewEl.classList.contains('active'));
        if (leftLoadingHash || leftLoadingView) {
            abortActiveGeneration();
        }
    };
    const cancelBtnEl = document.getElementById('loading-cancel-btn');
    const cancelCopyBtnEl = document.getElementById('loading-cancel-copy-btn');
    cancelBtnEl?.addEventListener('click', abortActiveGeneration, { capture: true });
    cancelCopyBtnEl?.addEventListener('click', abortActiveGeneration, { capture: true });
    window.addEventListener('pagehide', abortActiveGeneration);
    window.addEventListener('beforeunload', abortActiveGeneration);
    window.addEventListener('popstate', onNavigationAbort);
    window.addEventListener('hashchange', onNavigationAbort);

    const cleanupAbortListeners = () => {
        cancelBtnEl?.removeEventListener('click', abortActiveGeneration, { capture: true });
        cancelCopyBtnEl?.removeEventListener('click', abortActiveGeneration, { capture: true });
        window.removeEventListener('pagehide', abortActiveGeneration);
        window.removeEventListener('beforeunload', abortActiveGeneration);
        window.removeEventListener('popstate', onNavigationAbort);
        window.removeEventListener('hashchange', onNavigationAbort);
    };

    if (elements.loadingTitle) {
        elements.loadingTitle.textContent = 'Generating Quiz with Nodal AI...';
    }
    if (elements.loadingMessage) {
        elements.loadingMessage.textContent = `Connecting to ${activeModelDisplayLabel}...`;
    }

    // Populate badges in loading screen
    if (elements.loadingSummaryBadges) {
        const mcCount = config.mc !== undefined ? config.mc : 0;
        const tfCount = config.tf !== undefined ? config.tf : 0;
        const idCount = config.id || 0;
        const enCount = config.en || 0;
        const timeBadge = config.isTimed ? formatTime(config.totalTime) : 'Untimed';
        const typeBadge = config.difficulty === 'custom' 
            ? `Custom (${config.customTypeShort || 'MIX'})`
            : `${(config.difficulty || 'Easy').charAt(0).toUpperCase() + (config.difficulty || 'Easy').slice(1)}`;
        
        const safeFileName = escapeHtml(fileName || 'Quiz');
        elements.loadingSummaryBadges.innerHTML = `
            <span class="px-2.5 py-1 bg-blue-500/20 text-blue-300 border border-blue-500/30 rounded-lg font-semibold">${escapeHtml(config.count || 10)} Questions</span>
            <span class="px-2.5 py-1 bg-white/[0.06] text-gray-200 border border-white/[0.1] rounded-lg font-medium">${escapeHtml(typeBadge)}</span>
            <span class="px-2.5 py-1 bg-gray-700 text-gray-300 border border-gray-600 rounded-lg">${escapeHtml(mcCount)} MC • ${escapeHtml(tfCount)} T/F • ${escapeHtml(idCount)} ID • ${escapeHtml(enCount)} EN</span>
            <span class="px-2.5 py-1 bg-gray-700 text-gray-300 border border-gray-600 rounded-lg">${escapeHtml(timeBadge)}</span>
            <span class="px-2.5 py-1 bg-white/[0.04] text-gray-300 border border-white/[0.08] rounded-lg truncate max-w-[200px]" title="${safeFileName}">${safeFileName}</span>
        `;
    }

    // Reset Progress & Time UI
    if (elements.loadingProgressBar) elements.loadingProgressBar.style.width = '0%';
    if (elements.loadingProgressPercent) elements.loadingProgressPercent.textContent = '0%';
    if (elements.loadingProgressStageText) elements.loadingProgressStageText.textContent = 'Preparing request for Gemini...';
    if (elements.loadingTimeElapsed) elements.loadingTimeElapsed.textContent = 'Elapsed: 00:00';
    if (elements.loadingTimeEstimated) elements.loadingTimeEstimated.textContent = `Estimated: ~${estimatedSec}s`;
    if (elements.loadingDelayContainer) elements.loadingDelayContainer.classList.add('hidden');

    state.aiGenerationStartTime = Date.now();
    if (state.aiGenerationInterval) clearInterval(state.aiGenerationInterval);

    const THREE_MINUTES_SEC = 180;
    const TEN_MINUTES_SEC = 600;

    // High-frequency animation ticker (updates every 100ms for smooth progress bar)
    state.aiGenerationInterval = setInterval(() => {
        const loadingViewEl = elements.views?.loading || document.getElementById('loading-view');
        if (generationSignal.aborted || (loadingViewEl && !loadingViewEl.classList.contains('active'))) {
            abortActiveGeneration();
            return;
        }
        const elapsedSec = (Date.now() - state.aiGenerationStartTime) / 1000;
        const mins = Math.floor(elapsedSec / 60);
        const secs = Math.floor(elapsedSec % 60);
        const formattedElapsed = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;

        if (elements.loadingTimeElapsed) {
            elements.loadingTimeElapsed.textContent = `Elapsed: ${formattedElapsed}`;
        }

        // Accurate Organic Progress Bar Easing Curve:
        // From 0 to estimatedSec: rises smoothly from 0% to ~85%
        // Beyond estimatedSec: asymptotically approaches 96%
        let percent = 0;
        if (elapsedSec < estimatedSec) {
            const ratio = elapsedSec / estimatedSec;
            percent = 85 * (1 - Math.pow(1 - ratio, 2.5));
        } else {
            const extraSec = elapsedSec - estimatedSec;
            percent = 85 + (11 * (1 - Math.exp(-extraSec / 45)));
        }
        percent = Math.min(96, Math.max(0, percent));

        if (elements.loadingProgressBar) {
            elements.loadingProgressBar.style.width = `${percent.toFixed(1)}%`;
        }
        if (elements.loadingProgressPercent) {
            elements.loadingProgressPercent.textContent = `${Math.round(percent)}%`;
        }

        // Dynamic stage messaging
        if (elements.loadingProgressStageText) {
            if (elapsedSec < 2) {
                elements.loadingProgressStageText.textContent = `Connecting to ${activeModelDisplayLabel}...`;
            } else if (elapsedSec < estimatedSec * 0.5) {
                elements.loadingProgressStageText.textContent = 'Analyzing material & formulating questions...';
            } else if (elapsedSec < estimatedSec) {
                elements.loadingProgressStageText.textContent = 'Structuring choices, answers & explanations...';
            } else if (elapsedSec < THREE_MINUTES_SEC) {
                elements.loadingProgressStageText.textContent = 'Finalizing quiz format with Gemini...';
            } else {
                elements.loadingProgressStageText.textContent = 'Still processing... Gemini may be under high traffic.';
            }
        }

        // 3-Minute Milestone: Reveal delayed action button to cancel and copy prompt
        if (elapsedSec >= THREE_MINUTES_SEC && elements.loadingDelayContainer && elements.loadingDelayContainer.classList.contains('hidden')) {
            elements.loadingDelayContainer.classList.remove('hidden');
        }

        // 10-Minute Timeout Auto-Cancel Safeguard
        if (elapsedSec >= TEN_MINUTES_SEC) {
            abortActiveGeneration();
            showToast('Generation timed out after 10 minutes. Switched to manual prompt copy.', 6000, 'warning');
            cancelNodalAiGenerationAndCopyPrompt(config, fileName, true);
        }
    }, 100);

    try {
        const { requestQuizFromVercel, cleanAndParseQuizJson } = await import('../aiService.js');
        const targetCount = config.count || 10;
        const rawTypeBreakdown = {
            'multiple-choice': Math.max(0, parseInt(config.mc, 10) || 0),
            'true-or-false': Math.max(0, parseInt(config.tf, 10) || 0),
            'identification': Math.max(0, parseInt(config.id, 10) || 0),
            'enumeration': Math.max(0, parseInt(config.en, 10) || 0)
        };
        const breakdownSum = Object.values(rawTypeBreakdown).reduce((a, b) => a + b, 0);
        const requestTypeCounts = breakdownSum > 0 ? rawTypeBreakdown : undefined;

        let parsedQuiz = null;
        let currentPrompt = systemPrompt;
        let jsonAttempt = 0;
        let transientAttempt = 0;
        const maxJsonAttempts = 2; // Up to 2 retries for invalid JSON (total 3 attempts)
        const maxTransientAttempts = 1; // At most 1 retry for transient 502/503/504 errors
        const nonRetryableHttpStatuses = new Set([400, 401, 403, 413, 429]);

        // --- STAGE 1: REQUEST & PARSE WITH SEPARATE HTTP VS. INVALID-JSON RETRIES ---
        while (true) {
            if (generationSignal.aborted) {
                return;
            }
            let rawResponseText;
            state.lastQuizServerValidated = false;
            try {
                rawResponseText = await requestQuizFromVercel(
                    currentPrompt,
                    '',
                    generationSignal,
                    config.customInstructions || '',
                    {
                        difficulty: config.difficulty,
                        questionCount: targetCount,
                        requestedCount: targetCount,
                        typeCounts: requestTypeCounts,
                        title: state.currentQuizTitle || ''
                    }
                );
            } catch (err) {
                if (generationSignal.aborted || err.name === 'AbortError' || err.status === 499 || err.isDeprecated || nonRetryableHttpStatuses.has(err.status)) {
                    throw err;
                }

                const isTransient = !err.status || err.status >= 500 || err.status === 408;
                if (!isTransient || transientAttempt >= maxTransientAttempts) {
                    throw err;
                }

                transientAttempt++;
                console.warn(`Transient API error (Attempt ${transientAttempt}, HTTP ${err.status || 'network'}). Retrying with backup model...`, err);
                if (elements.loadingProgressStageText) {
                    elements.loadingProgressStageText.textContent = 'AI service was busy, retrying with backup model...';
                }
                showToast('AI service was busy, retrying with backup model...', { type: 'warning', duration: 4000, group: 'ai-generation-status' });
                continue;
            }

            try {
                parsedQuiz = cleanAndParseQuizJson(rawResponseText, fileName, config);
                break; // Successfully parsed!
            } catch (parseErr) {
                jsonAttempt++;
                if (jsonAttempt > maxJsonAttempts) {
                    throw parseErr; // Retries exhausted, bubble up to main error handler
                }

                console.warn(`Attempt ${jsonAttempt} failed to parse quiz JSON. Retrying generation...`, parseErr);
                if (elements.loadingProgressStageText) {
                    elements.loadingProgressStageText.textContent = `AI returned an invalid format. Asking AI to regenerate valid quiz format (Attempt ${jsonAttempt + 1} of ${maxJsonAttempts + 1})...`;
                }
                showToast('AI response was malformed. Asking AI to regenerate valid quiz format...', { type: 'warning', duration: 4000, group: 'ai-generation-status' });

                // Strengthen prompt with explicit instruction for retry
                currentPrompt = systemPrompt + "\n\nCRITICAL RETRY INSTRUCTION: Your previous response was invalid JSON and failed parsing. You MUST respond with ONLY a single raw valid JSON object matching the schema. Do NOT include markdown code blocks, backticks, comments, or any preambles.";
            }
        }

        if (!parsedQuiz || !Array.isArray(parsedQuiz.questions) || parsedQuiz.questions.length === 0) {
            throw new Error('AI response did not contain any valid quiz questions.');
        }

        // --- STAGE 2: HANDLE EXTRA QUESTIONS (TRIM TO STRICT USER INPUT) ---
        if (parsedQuiz.questions.length > targetCount) {
            console.log(`Trimming extra questions: AI returned ${parsedQuiz.questions.length}, trimming to requested ${targetCount}`);
            if (elements.loadingProgressStageText) {
                elements.loadingProgressStageText.textContent = `Adjusting questions to match exact requested count (${targetCount})...`;
            }
            parsedQuiz.questions = parsedQuiz.questions.slice(0, targetCount);
        }

        // --- STAGE 3: HANDLE MISSING QUESTIONS (SKIP CLIENT REFILL WHEN SERVER-VALIDATED) ---
        const isServerValidated = Boolean(parsedQuiz.serverValidated || state.lastQuizServerValidated);
        let missingAttempt = 0;
        const maxMissingAttempts = isServerValidated ? 0 : 2;

        while (parsedQuiz.questions.length < targetCount && missingAttempt < maxMissingAttempts) {
            if (generationSignal.aborted) {
                return;
            }
            missingAttempt++;
            const missingCount = targetCount - parsedQuiz.questions.length;
            console.log(`Quiz has ${parsedQuiz.questions.length}/${targetCount} questions. Requesting ${missingCount} missing questions...`);

            if (elements.loadingTitle) {
                elements.loadingTitle.textContent = 'Generating Missing Questions...';
            }
            if (elements.loadingProgressStageText) {
                elements.loadingProgressStageText.textContent = `AI generated ${parsedQuiz.questions.length} of ${targetCount} questions. Asking AI for ${missingCount} more unique questions (Attempt ${missingAttempt})...`;
            }
            showToast(`AI generated ${parsedQuiz.questions.length}/${targetCount} questions. Asking AI for ${missingCount} more unique questions...`, { type: 'info', duration: 5000, group: 'ai-generation-status' });

            // Build non-duplication prompt containing the full list of existing questions
            const existingQuestionsList = parsedQuiz.questions.map((q, idx) => `${idx + 1}. ${q.question}`).join('\n');
            const missingPrompt = `Instructional Specification: Additional Quiz Questions Generator

Role & Task:
You previously generated ${parsedQuiz.questions.length} questions for a quiz, but the user requested ${targetCount} questions.
You must now generate EXACTLY ${missingCount} MORE unique questions to complete the quiz based on the source text reviewer below.

CRITICAL NON-DUPLICATION REQUIREMENT:
The following questions have ALREADY been generated. DO NOT duplicate, rephrase, or create questions similar to any of these:
${existingQuestionsList}

Difficulty Level: ${config.difficulty || 'Easy'}
Items Needed: EXACTLY ${missingCount} unique questions.

Follow the exact same JSON schema:
{
  "questions": [
    ...
  ]
}
Output ONLY 100% valid JSON.

----------------------------------------
Source Text / Reviewer:
${activeSourceText}`;

            try {
                const rawMissingResponse = await requestQuizFromVercel(
                    missingPrompt,
                    '',
                    generationSignal,
                    '',
                    { difficulty: config.difficulty, questionCount: missingCount }
                );
                const parsedMissing = cleanAndParseQuizJson(rawMissingResponse, fileName, config);

                if (parsedMissing.questions && parsedMissing.questions.length > 0) {
                    const existingNormTexts = new Set(parsedQuiz.questions.map(q => (q.question || '').trim().toLowerCase()));
                    const newUnique = parsedMissing.questions.filter(q => {
                        const norm = (q.question || '').trim().toLowerCase();
                        return norm.length > 0 && !existingNormTexts.has(norm);
                    });

                    if (newUnique.length > 0) {
                        parsedQuiz.questions.push(...newUnique);
                        console.log(`Recovered ${newUnique.length} unique questions. Total now: ${parsedQuiz.questions.length}/${targetCount}`);
                    } else {
                        console.warn('AI returned duplicate questions during missing questions recovery.');
                    }
                }
            } catch (missingErr) {
                console.warn('Missing questions recovery attempt failed:', missingErr);
                if (generationSignal.aborted || missingErr.name === 'AbortError' || missingErr.status === 499 || missingErr.isDeprecated) throw missingErr;
            }
        }

        if (generationSignal.aborted) {
            return;
        }

        // Final trim if recovery generated more than targetCount
        if (parsedQuiz.questions.length > targetCount) {
            parsedQuiz.questions = parsedQuiz.questions.slice(0, targetCount);
        }

        // Smoothly snap progress to 100%
        clearInterval(state.aiGenerationInterval);
        state.aiGenerationInterval = null;

        if (generationSignal.aborted) {
            return;
        }

        if (elements.loadingProgressBar) elements.loadingProgressBar.style.width = '100%';
        if (elements.loadingProgressPercent) elements.loadingProgressPercent.textContent = '100%';
        if (elements.loadingProgressStageText) elements.loadingProgressStageText.textContent = 'Quiz ready! Launching...';

        // Update application state
        state.questions = parsedQuiz.questions;
        state.currentQuizConfig = { ...config, ...parsedQuiz.config, count: state.questions.length };
        state.currentFileName = (parsedQuiz.fileName || fileName || 'Quiz').slice(0, 250);

        // Save generated quiz to database
        const newKey = 'quiz_' + Date.now();
        state.currentQuizKey = newKey;
        saveQuizToDB(newKey, {
            questions: state.questions,
            fileName: state.currentFileName,
            config: state.currentQuizConfig
        });

        refreshHistory();

        // RECORD COOLDOWN EVENT STRICTLY UPON SUCCESSFUL GENERATION
        const { recordGenerationEvent } = await import('../helpers.js');
        if (!generationSignal.aborted) {
            await recordGenerationEvent();
        }

        // Launch Live Host Setup if user started generation from the Live Quizzes Hub
        if (state.pendingHostAfterCreate) {
            state.pendingHostAfterCreate = false;
            setTimeout(async () => {
                if (generationSignal.aborted) return;
                showView('live-hub');
                const { openHostLiveSetup } = await import('../liveMultiplayer.js');
                await openHostLiveSetup(newKey);
            }, 350);
            return;
        }

        // Smooth transition into quiz
        setTimeout(async () => {
            if (generationSignal.aborted) return;
            const { startQuiz } = await import('./quizExecution.js');
            startQuiz();
        }, 350);

    } catch (error) {
        state.pendingHostAfterCreate = false;
        clearInterval(state.aiGenerationInterval);
        state.aiGenerationInterval = null;

        // If user cancelled, stop cleanly without incrementing counts or history
        if (generationSignal.aborted || error?.name === 'AbortError' || error?.status === 499) {
            hideLoadingOverlay();
            return;
        }

        console.error('Nodal AI Generation Error:', error);

        if (error instanceof TypeError || /failed to fetch|networkerror|network request failed|timed out/i.test(error?.message || '')) {
            import('../networkStatus.js').then(({ reportNetworkFailure }) => {
                reportNetworkFailure('api', 'generation_failed');
            }).catch(() => {});
        }

        const isDeprecation = error.isDeprecated || 
            /deprecated|no longer available|shut down|retired|models\/.*is not found/i.test(error.message || '');

        if (error.status === 403 && error.code === 'AGE_VERIFICATION_REQUIRED') {
            hideLoadingOverlay();
            showView('start', false);
            const { handleAgeVerificationRequiredResponse } = await import('../helpers/compliance.js');
            await handleAgeVerificationRequiredResponse('generate_quiz', () => handleQuizGeneration(isRemedial, skipStart, true));
            return;
        }

        if (error.code === 'QUESTION_LIMIT_EXCEEDED') {
            const { showQuestionLimitModal } = await import('../helpers.js');
            showView('start', false);
            const result = await showQuestionLimitModal({
                tier: error.tier || 'guest',
                maxQuestions: error.maxQuestions || 10,
                requestedQuestions: error.requestedQuestions || 0
            });
            if (result === 'adjust' && questionCountInput) {
                questionCountInput.value = String(error.maxQuestions || 10);
                validateAllInputs?.();
            }
            return;
        }

        if (error.status === 413 || error.code === 'STORAGE_QUOTA_EXCEEDED') {
            const { showQuotaReachedModal, refreshCloudStorageQuotaUI } = await import('../helpers.js');
            refreshCloudStorageQuotaUI();
            showView('start', false);
            await showQuotaReachedModal('storage', {
                tier: error.tier,
                usedBytes: error.usedBytes,
                projectedBytes: error.projectedBytes,
                maxBytes: error.maxBytes,
                maxStorageLabel: error.maxStorageLabel
            });
            return;
        }

        if (error.status === 429 || error.code === 'QUOTA_EXCEEDED' || error.code === 'SHORT_TERM_COOLDOWN') {
            const { showQuotaReachedModal } = await import('../helpers.js');
            showView('start', false);
            await showQuotaReachedModal('generation', {
                tier: error.tier,
                shortTermActive: Boolean(error.shortTermActive || error.code === 'SHORT_TERM_COOLDOWN'),
                nextAvailableInMs: (Number(error.retryAfter) || 0) * 1000
            });
            return;
        }

        const { customConfirm } = await import('../helpers.js');

        const dialogTitle = isDeprecation 
            ? 'AI Provider Deprecated / Unavailable' 
            : 'AI Generation Failed';

        const dialogMessage = isDeprecation
            ? `The built-in AI quiz generation engine is currently unavailable because the configured AI model has been retired by Google.\n\nPlease contact the developer to update the website's AI model configuration.\n\nIn the meantime, you can continue generating your quiz immediately by copying the prompt to use with ChatGPT or Claude:`
            : `Generation failed: ${error.message || 'Server error'}\n\nWould you like to copy the prompt to use with ChatGPT or Claude instead?`;

        const userChoseCopy = await customConfirm(
            dialogMessage,
            dialogTitle,
            'Copy Prompt to Other AI',
            'Return Home',
            true
        );

        if (userChoseCopy) {
            cancelNodalAiGenerationAndCopyPrompt(config, fileName, true);
        } else {
            showView('start', false);
            window.history.replaceState({ view: 'start' }, '', '#home');
        }
    } finally {
        cleanupAbortListeners();
        if (state.aiGenerationAbortController === generationController) {
            state.aiGenerationAbortController = null;
        }
        if (generationSignal.aborted) {
            hideLoadingOverlay();
        }
    }
}

export function cancelNodalAiGeneration() {
    if (state.aiGenerationInterval) {
        clearInterval(state.aiGenerationInterval);
        state.aiGenerationInterval = null;
    }
    if (state.aiGenerationAbortController) {
        try { state.aiGenerationAbortController.abort(); } catch (e) {}
        state.aiGenerationAbortController = null;
    }
    hideLoadingOverlay();
    if (state.currentQuizConfig?.isRemedial) {
        showView('results', false);
        window.history.replaceState({ view: 'results' }, '', '#results');
        import('./quizResults.js').then(m => m.openRemedialSetupModal(false, false));
        return;
    }
    showView('start', false);
    window.history.replaceState({ view: 'start' }, '', '#home');
}

export function cancelNodalAiGenerationAndCopyPrompt(config = state.currentQuizConfig, fileName = state.currentFileName, showNotice = false) {
    if (state.aiGenerationInterval) {
        clearInterval(state.aiGenerationInterval);
        state.aiGenerationInterval = null;
    }
    if (state.aiGenerationAbortController) {
        try { state.aiGenerationAbortController.abort(); } catch (e) {}
        state.aiGenerationAbortController = null;
    }
    hideLoadingOverlay();
    if (config?.isRemedial) {
        showView('results', false);
        window.history.replaceState({ view: 'results' }, '', '#results');
    } else {
        showView('start', false);
        window.history.replaceState({ view: 'start' }, '', '#home');
    }
    openAiPromptModal(config, fileName, showNotice);
}
