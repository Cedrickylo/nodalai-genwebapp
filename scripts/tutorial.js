import { state, elements } from './state.js';
import { isAnyCloudAccountSignedIn, getActiveAuthProvider } from './authProvider.js';
import { firebaseAdapter } from './adapters/firebaseAdapter.js';

function isCloudSignedIn() {
    return isAnyCloudAccountSignedIn();
}

const TUTORIAL_NEVER_SHOW_KEY = 'nodal_tutorial_never_show_v1';
const TUTORIAL_PROMPT_DISMISSED_KEY = 'nodal_tutorial_prompt_dismissed_v1';
const TUTORIAL_COMPLETED_PAGES_KEY = 'nodal_tutorial_completed_pages_v1';
const TUTORIAL_OPTED_IN_KEY = 'nodal_tutorial_opted_in_v1';
const TUTORIAL_SESSION_SKIPPED_KEY = 'nodal_tutorial_skipped_session_v1';

const EXCLUDED_VIEWS = new Set(['help', 'about', 'whats-new', 'loading']);

const PAGE_LABELS = {
    start: 'Home Tour',
    'history-fullscreen': 'History Tour',
    downloads: 'Downloads Tour',
    statistics: 'Statistics Tour',
    review: 'Review Tour',
    quiz: 'Quiz Tour',
    results: 'Results Tour',
    account: 'Account Tour',
    live: 'Live Quiz Tour'
};

let initialized = false;
let activeViewId = null;
let activeSteps = [];
let activeStepIndex = 0;
let activeTargetEl = null;
let customizePreviewActive = false;
let customizePreviewSnapshot = null;
let pendingOpenTimer = null;
let lastFocusedBeforeTour = null;

function isReducedMotionPreferred() {
    return document.documentElement.classList.contains('reduce-motion') ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function isMobileViewport() {
    return window.innerWidth < 768;
}

function getCompletedPages() {
    try {
        const raw = localStorage.getItem(TUTORIAL_COMPLETED_PAGES_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch (e) {
        return {};
    }
}

function markPageCompleted(viewId) {
    if (!viewId) return;
    try {
        const pages = getCompletedPages();
        pages[viewId] = true;
        localStorage.setItem(TUTORIAL_COMPLETED_PAGES_KEY, JSON.stringify(pages));
    } catch (e) {}
}

function isNeverShow() {
    try {
        return localStorage.getItem(TUTORIAL_NEVER_SHOW_KEY) === 'true';
    } catch (e) {
        return false;
    }
}

function setNeverShow(val) {
    try {
        if (val) {
            localStorage.setItem(TUTORIAL_NEVER_SHOW_KEY, 'true');
        } else {
            localStorage.removeItem(TUTORIAL_NEVER_SHOW_KEY);
        }
    } catch (e) {}
}

function isPromptDismissed() {
    try {
        return localStorage.getItem(TUTORIAL_PROMPT_DISMISSED_KEY) === 'true';
    } catch (e) {
        return false;
    }
}

function setPromptDismissed(val) {
    try {
        if (val) {
            localStorage.setItem(TUTORIAL_PROMPT_DISMISSED_KEY, 'true');
        } else {
            localStorage.removeItem(TUTORIAL_PROMPT_DISMISSED_KEY);
        }
    } catch (e) {}
}

export function shouldAutoShowTutorialPrompt({
    viewId = 'start',
    neverShow = false,
    promptDismissed = false,
    sessionSkipped = false,
    optedIn = false,
    completedPages = {},
    isUpdating = false,
    isLoaderVisible = false,
    hasOpenBlockingModal = false,
    hasPendingDeepLink = false
} = {}) {
    if (!viewId || EXCLUDED_VIEWS.has(viewId)) return false;
    if (isUpdating || isLoaderVisible || hasOpenBlockingModal || hasPendingDeepLink) return false;
    if (neverShow || sessionSkipped) return false;
    if (promptDismissed && !optedIn) return false;
    if (completedPages && completedPages[viewId]) return false;
    return true;
}

function saveTutorialStateToCloud(explicitState = null) {
    try {
        if (getActiveAuthProvider() !== 'firebase') return;
        const user = firebaseAdapter.getCurrentUserSync();
        if (!user || user.isAnonymous || !user.uid) return;
        const payload = explicitState || {
            neverShow: isNeverShow(),
            promptDismissed: isPromptDismissed(),
            completedPages: getCompletedPages(),
            updatedAt: Date.now()
        };
        firebaseAdapter.saveMeta(user.uid, 'tutorial', payload).catch(() => {});
    } catch (e) {}
}

export async function syncTutorialStateFromCloud(uid = null) {
    try {
        const targetUid = uid || firebaseAdapter.getCurrentUserSync()?.uid;
        if (!targetUid || getActiveAuthProvider() !== 'firebase') return;
        const cloud = await firebaseAdapter.loadMeta(targetUid, 'tutorial').catch(() => null);
        const localDismissed = isNeverShow() || isPromptDismissed();

        if (localDismissed) {
            if (!cloud || (!cloud.neverShow && !cloud.promptDismissed)) {
                saveTutorialStateToCloud();
            }
            return;
        }

        if (cloud && (cloud.neverShow || cloud.promptDismissed)) {
            if (cloud.neverShow) setNeverShow(true);
            setPromptDismissed(true);
            setOptedIn(false);
            if (cloud.completedPages && typeof cloud.completedPages === 'object') {
                try {
                    const merged = { ...getCompletedPages(), ...cloud.completedPages };
                    localStorage.setItem(TUTORIAL_COMPLETED_PAGES_KEY, JSON.stringify(merged));
                } catch {}
            }
            const promptDialog = elements.tutorialPromptDialog || document.getElementById('tutorial-prompt-dialog');
            if (promptDialog && promptDialog.open) {
                try { promptDialog.close('synced'); } catch {}
            }
            if (state.isTutorialActive) {
                closeActiveTutorial({ markComplete: false, restoreFocus: false });
            }
        }
    } catch (e) {}
}

function isSessionSkipped() {
    try {
        return sessionStorage.getItem(TUTORIAL_SESSION_SKIPPED_KEY) === 'true';
    } catch (e) {
        return false;
    }
}

function setSessionSkipped(val) {
    try {
        if (val) {
            sessionStorage.setItem(TUTORIAL_SESSION_SKIPPED_KEY, 'true');
        } else {
            sessionStorage.removeItem(TUTORIAL_SESSION_SKIPPED_KEY);
        }
    } catch (e) {}
}

function hasOptedIn() {
    try {
        return localStorage.getItem(TUTORIAL_OPTED_IN_KEY) === 'true';
    } catch (e) {
        return false;
    }
}

function setOptedIn(val) {
    try {
        if (val) {
            localStorage.setItem(TUTORIAL_OPTED_IN_KEY, 'true');
        } else {
            localStorage.removeItem(TUTORIAL_OPTED_IN_KEY);
        }
    } catch (e) {}
}

function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
}

function resolveTarget(step) {
    if (!step) return null;
    if (typeof step.getTarget === 'function') {
        const el = step.getTarget();
        return isElementVisible(el) ? el : null;
    }
    if (step.selector) {
        const el = document.querySelector(step.selector);
        return isElementVisible(el) ? el : null;
    }
    return null;
}

function enterCustomizePreview() {
    if (customizePreviewActive) return;

    const hasRealFiles = Array.isArray(state.currentFiles) && state.currentFiles.length > 0;
    const hasRealText = typeof state.fileContent === 'string' && state.fileContent.trim().length > 0;
    if (hasRealFiles || hasRealText || state.isCustomizingHistory) {
        return;
    }

    const customizeSection = document.getElementById('customize-section');
    const customizeContent = document.getElementById('customize-content');
    const historySection = document.getElementById('history-section');
    if (!customizeSection || !customizeContent) return;

    customizePreviewSnapshot = {
        sectionHidden: customizeSection.classList.contains('hidden'),
        contentHidden: customizeContent.classList.contains('hidden'),
        historyHidden: historySection ? historySection.classList.contains('customize-hidden') : false
    };

    state.isTutorialCustomizePreview = true;
    customizePreviewActive = true;

    customizeSection.classList.remove('hidden');
    customizeContent.classList.remove('hidden');

    if (!document.getElementById('tutorial-customize-preview-banner')) {
        const banner = document.createElement('div');
        banner.id = 'tutorial-customize-preview-banner';
        banner.className = 'text-xs text-blue-200 bg-blue-500/15 border border-blue-500/30 rounded-lg px-3 py-2 flex items-center gap-2';
        banner.innerHTML = '<span class="font-bold uppercase tracking-wider text-[10px] px-2 py-0.5 rounded bg-blue-600/40 text-blue-200">Preview</span><span>Showing quiz customization options for the tutorial. Upload a document to enable generation.</span>';
        customizeContent.prepend(banner);
    }
}

function exitCustomizePreview() {
    if (customizePreviewActive) {
        customizePreviewActive = false;
        state.isTutorialCustomizePreview = false;

        const banner = document.getElementById('tutorial-customize-preview-banner');
        if (banner) banner.remove();

        const customizeSection = document.getElementById('customize-section');
        const customizeContent = document.getElementById('customize-content');
        const historySection = document.getElementById('history-section');

        if (customizePreviewSnapshot) {
            if (customizeSection && customizePreviewSnapshot.sectionHidden) {
                customizeSection.classList.add('hidden');
            }
            if (customizeContent && customizePreviewSnapshot.contentHidden) {
                customizeContent.classList.add('hidden');
            }
            if (historySection && !customizePreviewSnapshot.historyHidden) {
                historySection.classList.remove('customize-hidden');
            }
        }
        customizePreviewSnapshot = null;
    }

    const genBtn = document.getElementById('generate-quiz-btn');
    const hasDoc = (typeof state.fileContent === 'string' && state.fileContent.trim().length > 0);
    if (genBtn && !hasDoc && !state.isCustomizingHistory) {
        genBtn.classList.add('hidden');
    }
}

export function getStepsForView(viewId) {
    switch (viewId) {
        case 'start':
            return [
                {
                    id: 'home-upload',
                    title: 'Upload Study Documents',
                    body: 'Tap or click here to upload PDF, Word, PowerPoint, or text files. On desktop, you can also drag and drop files directly onto the card.',
                    getTarget: () => document.getElementById('primary-cta-btn')
                },
                {
                    id: 'home-import',
                    title: 'Import Existing Quizzes',
                    body: 'Already have a quiz file (.json, .nodal, .txt) or JSON text from an external AI? Use Import Quiz to load it instantly without regenerating.',
                    getTarget: () => document.getElementById('open-import-choice-btn')
                },
                {
                    id: 'home-customize-instructions',
                    title: 'Custom AI Instructions',
                    body: 'After uploading a document, the Customize panel opens. Use Custom Prompt Instructions to focus the AI on specific chapters, formulas, or question styles.',
                    onEnter: () => enterCustomizePreview(),
                    getTarget: () => document.getElementById('custom-instructions-group')
                },
                {
                    id: 'home-customize-count-diff',
                    title: 'Question Count & Difficulty',
                    body: 'Choose between 5 and 100 questions and set the difficulty to Easy, Medium, or Hard to match your study goal.',
                    onEnter: () => enterCustomizePreview(),
                    getTarget: () => document.getElementById('question-count-group')?.parentElement
                },
                {
                    id: 'home-customize-types',
                    title: 'Quiz Type & Mixed Counts',
                    body: 'Pick a single format (Multiple Choice, True/False, Identification, Enumeration) or keep Mixed Types to customize the exact count of each.',
                    onEnter: () => enterCustomizePreview(),
                    getTarget: () => document.getElementById('quiz-type-group')
                },
                {
                    id: 'home-customize-mode-timer',
                    title: 'Interaction Mode, Timers & Attempts',
                    body: 'Switch between Modern and Classic quiz layouts, add a quiz-wide or per-question timer, or limit wrong attempts for exam practice.',
                    onEnter: () => enterCustomizePreview(),
                    getTarget: () => document.getElementById('ui-mode-group')
                },
                {
                    id: 'home-customize-advanced',
                    title: 'Summary-Only, Second Chance & Shuffle',
                    body: 'Hide instant answer reveals until the end, grant extra chances on wrong answers, and randomize question or choice order.',
                    onEnter: () => enterCustomizePreview(),
                    getTarget: () => document.getElementById('second-chance-container')?.closest('.grid')
                },
                {
                    id: 'home-generate',
                    title: 'Generate Your Quiz',
                    body: 'Once your documents are loaded and your settings match your goal, press Generate Quiz to create your personalized assessment.',
                    onEnter: () => {
                        exitCustomizePreview();
                        const genBtn = document.getElementById('generate-quiz-btn');
                        if (genBtn) genBtn.classList.remove('hidden');
                    },
                    getTarget: () => document.getElementById('generate-quiz-btn')
                },
                {
                    id: 'home-history',
                    title: 'Recent History & Navigation',
                    body: isMobileViewport()
                        ? 'Use the bottom bar to jump between Home, your full Quiz History, and the Menu for Downloads, Account, and Help.'
                        : 'Your latest quizzes appear below with cloud sync status, and the left sidebar lets you jump to History, Downloads, Account, and Help.',
                    onEnter: () => exitCustomizePreview(),
                    getTarget: () => isMobileViewport()
                        ? document.getElementById('mobile-bottom-nav')
                        : (document.getElementById('history-section') || document.querySelector('aside nav'))
                }
            ];

        case 'history-fullscreen':
            return [
                {
                    id: 'history-sync',
                    title: 'Cloud Sync Status',
                    body: 'Check whether your quiz library is synced with your Nodal Account, or tap to sync manually when online. Unreachable servers automatically switch to Offline Mode.',
                    getTarget: () => document.getElementById('full-history-sync-btn')
                },
                {
                    id: 'history-list',
                    title: 'Manage & Launch Saved Quizzes',
                    body: 'Tap Load to start a quiz, Edit (on desktop) to adjust settings, or the Options menu to view Statistics, Share links, or download a quiz for offline use.',
                    getTarget: () => document.getElementById('history-full-list')
                }
            ];

        case 'downloads':
            return [
                {
                    id: 'downloads-badge',
                    title: 'Offline Storage Overview',
                    body: 'See how much device storage your cached offline quizzes and retake statistics are using, or whether Local Device Mode is active.',
                    getTarget: () => document.getElementById('downloads-storage-badge')
                },
                {
                    id: 'downloads-content',
                    title: '1-Week Offline Access',
                    body: isCloudSignedIn()
                        ? 'Cloud quizzes you make available offline stay cached here for 7 days with their statistics. You can renew or remove them anytime.'
                        : 'While signed out, all your quizzes are stored directly on this device and remain available offline automatically.',
                    getTarget: () => document.getElementById('downloads-list')
                }
            ];

        case 'statistics':
            return [
                {
                    id: 'stats-offline',
                    title: 'Offline Availability',
                    body: 'Make this quiz and its retake history available offline for 7 days so you can review past attempts even without internet access.',
                    getTarget: () => document.getElementById('statistics-offline-bar')
                },
                {
                    id: 'stats-summary',
                    title: 'Performance Metrics',
                    body: 'Track your best score, average score, and total attempts at a glance to spot topics that need extra practice.',
                    getTarget: () => document.getElementById('statistics-summary')
                },
                {
                    id: 'stats-takes',
                    title: 'Retake History & Answer Review',
                    body: 'Select any completed take below to open a full question-by-question review with your submitted answers and explanations.',
                    getTarget: () => document.getElementById('statistics-takes-container')
                }
            ];

        case 'review':
            return [
                {
                    id: 'review-banner',
                    title: 'Attempt Summary',
                    body: 'Review your overall score, date, and completion details for this quiz attempt.',
                    getTarget: () => document.getElementById('review-take-summary-banner')
                },
                {
                    id: 'review-questions',
                    title: 'Question-by-Question Breakdown',
                    body: 'Compare your submitted answers against the correct answers and read explanations for every question in presentation order.',
                    getTarget: () => document.getElementById('review-questions-container')
                }
            ];

        case 'quiz':
            return [
                {
                    id: 'quiz-header',
                    title: 'Progress, Score & Actions',
                    body: 'Track your current question number, live score or attempt limits, and use the top toolbar to mute sounds, save progress, or return home.',
                    getTarget: () => document.getElementById('quiz-status-header')
                },
                {
                    id: 'quiz-question',
                    title: 'Question & Answer Area',
                    body: 'Read the question and select or type your response below. Any active timer pauses automatically while this walkthrough is open.',
                    getTarget: () => document.getElementById('question-text')?.parentElement
                },
                {
                    id: 'quiz-controls',
                    title: 'Navigation Controls',
                    body: 'Use Previous (in Modern mode), Skip to revisit a question later, or Next Question to continue through the quiz.',
                    getTarget: () => document.getElementById('next-question-btn')?.parentElement
                }
            ];

        case 'results':
            return [
                {
                    id: 'results-score',
                    title: 'Final Score & Summary',
                    body: 'Check your final percentage and scroll through the answer review list below to inspect missed questions.',
                    getTarget: () => document.getElementById('summary-container')
                },
                {
                    id: 'results-actions',
                    title: 'Review or Create a Remedial Quiz',
                    body: 'Open full Review mode, return Home, or generate a targeted Remedial Quiz focused only on the questions you missed.',
                    getTarget: () => document.getElementById('results-actions')
                }
            ];

        case 'account':
            return isCloudSignedIn()
                ? [
                    {
                        id: 'account-profile',
                        title: 'Profile & Display Name',
                        body: 'View your Nodal Account details and set a custom display name shown in your account header.',
                        getTarget: () => document.getElementById('display-name-input')?.closest('.space-y-3') || document.getElementById('account-logged-in-content')
                    },
                    {
                        id: 'account-storage',
                        title: 'Cloud Storage & Rate Limits',
                        body: 'Monitor how much cloud storage your synced quizzes use and check your AI generation cooldown status.',
                        getTarget: () => document.getElementById('modal-storage-panel')
                    },
                    {
                        id: 'account-advanced',
                        title: 'Advanced Options',
                        body: 'Expand Advanced Options for Reduce Motion, Data Migration (Import/Export), Replay Tutorial, Data Deletion Requests, and Permanent Wipe.',
                        getTarget: () => document.getElementById('account-advanced-options')
                    }
                ]
                : [
                    {
                        id: 'account-login',
                        title: 'Optional Cloud Sign-In',
                        body: 'Sign in with a Nodal Account to sync your quiz library, retake statistics, and preferences across devices.',
                        getTarget: () => document.getElementById('account-login-btn')
                    },
                    {
                        id: 'account-advanced-out',
                        title: 'Advanced Options',
                        body: 'Open Advanced Options anytime to toggle Reduce Motion, import/export backups, replay this tutorial, or clear local device data.',
                        getTarget: () => document.getElementById('account-advanced-options-logged-out')
                    }
                ];

        case 'live':
            return [
                {
                    id: 'live-leaderboard-btn',
                    title: 'Live Standings Anytime',
                    body: 'Tap the trophy button in the sticky header anytime to open the live leaderboard without interrupting the current question.',
                    getTarget: () => document.getElementById('live-open-leaderboard-btn')
                },
                {
                    id: 'live-reactions-header',
                    title: 'Sticky Live Reactions',
                    body: 'Send quick emoji reactions right from the sticky header so everyone in the room sees your reaction live.',
                    getTarget: () => document.getElementById('live-reaction-toggle-btn') || document.getElementById('live-reaction-bar')
                },
                {
                    id: 'live-lobby-controls',
                    title: 'Lobby QR & Quick Controls',
                    body: 'Hosts can share the room code or QR code, lock joining, toggle Host-as-Player mode, or edit live quiz settings before starting.',
                    getTarget: () =>
                        document.getElementById('live-host-edit-settings-btn')
                        || document.getElementById('live-host-qr-box')
                        || document.getElementById('live-player-lobby')
                },
                {
                    id: 'live-gameplay-area',
                    title: 'Play & Host Controls',
                    body: 'Answer questions directly in real time. Hosts can also pause, extend the timer by +10s, or jump straight to the next phase.',
                    getTarget: () =>
                        document.getElementById('live-host-start-btn')
                        || document.getElementById('live-player-question-card')
                        || document.getElementById('live-host-question-card')
                        || document.getElementById('live-view')
                }
            ];

        case 'live-hub':
            return [
                {
                    id: 'live-hub-host',
                    title: 'Host a Live Quiz',
                    body: 'Pick any saved quiz or upload documents to launch a real-time multiplayer room.',
                    getTarget: () => document.getElementById('live-hub-host-btn')
                },
                {
                    id: 'live-hub-join',
                    title: 'Join by Room Code',
                    body: 'Enter a room code to verify availability right away and join your group live session.',
                    getTarget: () => document.getElementById('live-hub-join-form')
                },
                {
                    id: 'live-hub-joined',
                    title: 'Your Live Quiz History & Stats',
                    body: 'Review every live quiz you joined with rank, score, accuracy, and full answer breakdowns.',
                    getTarget: () => document.getElementById('live-hub-joined-section')
                },
                {
                    id: 'live-hub-hosted',
                    title: 'Hosted Session Reports',
                    body: 'Inspect participant leaderboards, class accuracy, export CSV reports, or host a rematch anytime.',
                    getTarget: () => document.getElementById('live-hub-hosted-section')
                }
            ];

        default:
            return [];
    }
}

function clearTargetHighlight() {
    if (activeTargetEl) {
        activeTargetEl.classList.remove('tutorial-active-target');
        activeTargetEl = null;
    }
    const spotlightLayer = elements.tutorialSpotlightLayer || document.getElementById('tutorial-spotlight-layer');
    if (spotlightLayer) {
        spotlightLayer.classList.add('hidden');
    }
}

function positionSpotlightAndPopover(targetEl) {
    const popover = elements.tutorialTourPopover || document.getElementById('tutorial-tour-popover');
    const spotlightLayer = elements.tutorialSpotlightLayer || document.getElementById('tutorial-spotlight-layer');
    const spotlightRing = elements.tutorialSpotlightRing || document.getElementById('tutorial-spotlight-ring');

    if (!popover || !isElementVisible(popover)) return;

    if (!targetEl || !isElementVisible(targetEl)) {
        if (spotlightLayer) spotlightLayer.classList.add('hidden');
        popover.classList.remove('tutorial-use-anchor');
        popover.style.top = '50%';
        popover.style.left = '50%';
        popover.style.right = 'auto';
        popover.style.bottom = 'auto';
        popover.style.transform = 'translate(-50%, -50%)';
        return;
    }

    const rect = targetEl.getBoundingClientRect();
    const pad = 6;

    if (spotlightLayer && spotlightRing) {
        spotlightLayer.classList.remove('hidden');
        spotlightRing.style.top = `${Math.max(4, rect.top - pad)}px`;
        spotlightRing.style.left = `${Math.max(4, rect.left - pad)}px`;
        spotlightRing.style.width = `${Math.min(window.innerWidth - 8, rect.width + pad * 2)}px`;
        spotlightRing.style.height = `${Math.min(window.innerHeight - 8, rect.height + pad * 2)}px`;
    }

    popover.style.transform = '';

    if (isMobileViewport()) {
        popover.classList.remove('tutorial-use-anchor');
        popover.style.left = '12px';
        popover.style.right = '12px';
        const bottomNav = document.getElementById('mobile-bottom-nav');
        const bottomNavHeight = (bottomNav && isElementVisible(bottomNav))
            ? bottomNav.getBoundingClientRect().height
            : 0;
        const targetCenterY = rect.top + rect.height / 2;
        const placeAtTop = targetCenterY > window.innerHeight * 0.52;

        if (placeAtTop) {
            popover.style.top = 'calc(env(safe-area-inset-top, 0px) + 12px)';
            popover.style.bottom = 'auto';
        } else {
            popover.style.top = 'auto';
            popover.style.bottom = `${Math.round(bottomNavHeight + 12)}px`;
        }
        return;
    }

    // Desktop positioning: avoid overlapping the target and clamp within viewport
    const popRect = popover.getBoundingClientRect();
    const popW = popRect.width || 384;
    const popH = popRect.height || 220;
    const margin = 14;

    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const spaceRight = window.innerWidth - rect.right - margin;
    const spaceLeft = rect.left - margin;

    let top;
    let left;

    if (spaceBelow >= popH + 8) {
        top = rect.bottom + 12;
        left = rect.left + (rect.width / 2) - (popW / 2);
    } else if (spaceAbove >= popH + 8) {
        top = rect.top - popH - 12;
        left = rect.left + (rect.width / 2) - (popW / 2);
    } else if (spaceRight >= popW + 8) {
        top = rect.top + (rect.height / 2) - (popH / 2);
        left = rect.right + 12;
    } else if (spaceLeft >= popW + 8) {
        top = rect.top + (rect.height / 2) - (popH / 2);
        left = rect.left - popW - 12;
    } else {
        // Fallback: place in the corner farthest from target center
        top = rect.top > window.innerHeight / 2 ? margin : window.innerHeight - popH - margin;
        left = window.innerWidth - popW - margin;
    }

    left = Math.max(margin, Math.min(left, window.innerWidth - popW - margin));
    top = Math.max(margin, Math.min(top, window.innerHeight - popH - margin));

    popover.classList.remove('tutorial-use-anchor');
    popover.style.top = `${Math.round(top)}px`;
    popover.style.left = `${Math.round(left)}px`;
    popover.style.right = 'auto';
    popover.style.bottom = 'auto';
}

function renderProgressDots(total, current) {
    const dotsEl = document.getElementById('tutorial-progress-dots');
    if (!dotsEl) return;
    dotsEl.innerHTML = '';
    for (let i = 0; i < total; i++) {
        const dot = document.createElement('span');
        dot.className = i === current
            ? 'h-1.5 w-5 rounded-full bg-blue-400 transition-all'
            : 'h-1.5 w-1.5 rounded-full bg-gray-600 transition-all';
        dotsEl.appendChild(dot);
    }
}

function showPopoverSafe(popover) {
    if (!popover) return;
    try {
        if (typeof popover.showPopover === 'function') {
            if (!popover.matches(':popover-open')) {
                popover.showPopover();
            }
            return;
        }
    } catch (e) {}
    popover.classList.add(':popover-open');
    popover.style.display = 'flex';
}

function hidePopoverSafe(popover) {
    if (!popover) return;
    try {
        if (typeof popover.hidePopover === 'function' && popover.matches(':popover-open')) {
            popover.hidePopover();
            return;
        }
    } catch (e) {}
    popover.classList.remove(':popover-open');
    popover.style.display = '';
}

function renderActiveStep() {
    const step = activeSteps[activeStepIndex];
    if (!step) {
        finishPageTour(true);
        return;
    }

    if (typeof step.onEnter === 'function') {
        step.onEnter();
    }

    const targetEl = resolveTarget(step);
    if (!targetEl) {
        // Target is hidden in this viewport/mode; advance or retreat cleanly
        if (activeStepIndex < activeSteps.length - 1) {
            activeStepIndex++;
            renderActiveStep();
        } else {
            finishPageTour(true);
        }
        return;
    }

    clearTargetHighlight();
    activeTargetEl = targetEl;
    activeTargetEl.classList.add('tutorial-active-target');

    const badgeEl = document.getElementById('tutorial-page-badge');
    const counterEl = document.getElementById('tutorial-step-counter');
    const titleEl = document.getElementById('tutorial-step-title');
    const bodyEl = document.getElementById('tutorial-step-body');
    const prevBtn = document.getElementById('tutorial-prev-btn');
    const nextBtn = document.getElementById('tutorial-next-btn');

    if (badgeEl) badgeEl.textContent = PAGE_LABELS[activeViewId] || 'Walkthrough';
    if (counterEl) counterEl.textContent = `Step ${activeStepIndex + 1} of ${activeSteps.length}`;
    if (titleEl) titleEl.textContent = step.title;
    if (bodyEl) bodyEl.textContent = step.body;

    if (prevBtn) {
        prevBtn.disabled = activeStepIndex === 0;
    }
    if (nextBtn) {
        nextBtn.textContent = activeStepIndex === activeSteps.length - 1 ? 'Finish' : 'Next';
    }

    renderProgressDots(activeSteps.length, activeStepIndex);

    const popover = elements.tutorialTourPopover || document.getElementById('tutorial-tour-popover');
    if (popover) {
        showPopoverSafe(popover);
        // Scroll target cleanly into view before positioning
        try {
            targetEl.scrollIntoView({
                behavior: isReducedMotionPreferred() ? 'instant' : 'smooth',
                block: 'center',
                inline: 'nearest'
            });
        } catch (e) {}

        requestAnimationFrame(() => {
            positionSpotlightAndPopover(activeTargetEl);
            requestAnimationFrame(() => {
                positionSpotlightAndPopover(activeTargetEl);
            });
        });

        setTimeout(() => {
            positionSpotlightAndPopover(activeTargetEl);
        }, isReducedMotionPreferred() ? 20 : 220);

        if (activeStepIndex === 0 && nextBtn) {
            nextBtn.focus({ preventScroll: true });
        }
    }
}

function startPageTour(viewId) {
    if (EXCLUDED_VIEWS.has(viewId)) return;

    const rawSteps = getStepsForView(viewId);
    if (!rawSteps || rawSteps.length === 0) return;

    lastFocusedBeforeTour = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    activeViewId = viewId;
    activeSteps = rawSteps;
    activeStepIndex = 0;
    state.isTutorialActive = true;

    renderActiveStep();
}

export function closeActiveTutorial({ markComplete = false, restoreFocus = true } = {}) {
    if (pendingOpenTimer) {
        clearTimeout(pendingOpenTimer);
        pendingOpenTimer = null;
    }

    const popover = elements.tutorialTourPopover || document.getElementById('tutorial-tour-popover');
    if (popover) {
        hidePopoverSafe(popover);
    }

    clearTargetHighlight();
    exitCustomizePreview();

    if (markComplete && activeViewId) {
        markPageCompleted(activeViewId);
    }

    state.isTutorialActive = false;
    activeViewId = null;
    activeSteps = [];
    activeStepIndex = 0;

    if (restoreFocus && lastFocusedBeforeTour && lastFocusedBeforeTour.isConnected && isElementVisible(lastFocusedBeforeTour)) {
        try {
            lastFocusedBeforeTour.focus({ preventScroll: true });
        } catch (e) {}
    }
    lastFocusedBeforeTour = null;
}

function finishPageTour(markComplete = true) {
    if (markComplete) {
        setPromptDismissed(true);
    }
    closeActiveTutorial({ markComplete, restoreFocus: true });
    if (markComplete) {
        saveTutorialStateToCloud();
    }
}

function showStartupPrompt(targetViewId) {
    const dialog = elements.tutorialPromptDialog || document.getElementById('tutorial-prompt-dialog');
    if (!dialog) return;
    if (dialog.open) return;

    dialog.dataset.targetView = targetViewId;

    try {
        if (typeof dialog.showModal === 'function') {
            dialog.showModal();
        } else {
            dialog.setAttribute('open', '');
        }
    } catch (e) {}
}

export function deferTutorialPromptIfOpen() {
    if (pendingOpenTimer) {
        clearTimeout(pendingOpenTimer);
        pendingOpenTimer = null;
    }
    const promptDialog = elements.tutorialPromptDialog || document.getElementById('tutorial-prompt-dialog');
    if (promptDialog && promptDialog.open) {
        try {
            promptDialog.close('deferred');
        } catch {}
    }
}

function hasBlockingDeepLinkState() {
    if (state.activeDeepLink) return true;
    try {
        if (sessionStorage.getItem('nodal_pending_deeplink_v1')) return true;
    } catch {}
    try {
        const params = new URLSearchParams(window.location.search || '');
        if (params.get('s') || params.get('share') || params.get('join')) return true;
    } catch {}
    return false;
}

function isFirstLaunchOverlayVisible() {
    const screen = document.getElementById('firstLaunchAuthScreen');
    return Boolean(screen && !screen.classList.contains('hidden'));
}

function isCookiePopupVisible() {
    return Boolean(document.querySelector(
        '#cookie-consent-banner:not(.hidden), #cookie-banner:not(.hidden), #cookie-consent-modal:not(.hidden), #cookie-preferences-modal:not(.hidden), #cookie-prefs-modal:not(.hidden)'
    ));
}

function shouldAutoTriggerForView(viewId) {
    let isUpdating = false;
    try {
        isUpdating = sessionStorage.getItem('nodal_is_updating') === 'true';
    } catch (e) {}

    const loader = document.getElementById('app-init-loader');
    const isLoaderVisible = Boolean(
        loader && !loader.classList.contains('hidden') && !loader.classList.contains('opacity-0')
    );

    const promptDialog = elements.tutorialPromptDialog || document.getElementById('tutorial-prompt-dialog');
    const openModal = document.querySelector('#custom-confirm-modal:not(.hidden), #data-deletion-modal:not(.hidden), #privacy-modal:not(.hidden), #terms-modal:not(.hidden), #cookie-prefs-modal:not(.hidden), #cookie-preferences-modal:not(.hidden), #cookie-consent-banner:not(.hidden), #cookie-banner:not(.hidden), #cookie-consent-modal:not(.hidden), #shared-quiz-modal:not(.hidden), #live-join-modal:not(.hidden), #loading-overlay:not(.hidden), #account-modal-overlay:not(.hidden), #imported-quiz-modal:not(.hidden)');
    const hasOpenBlockingModal = Boolean(
        openModal ||
        isFirstLaunchOverlayVisible() ||
        isCookiePopupVisible() ||
        (promptDialog && promptDialog.open)
    );
    const hasPendingDeepLink = hasBlockingDeepLinkState();

    return shouldAutoShowTutorialPrompt({
        viewId,
        neverShow: isNeverShow(),
        promptDismissed: isPromptDismissed(),
        sessionSkipped: isSessionSkipped(),
        optedIn: hasOptedIn(),
        completedPages: getCompletedPages(),
        isUpdating,
        isLoaderVisible,
        hasOpenBlockingModal,
        hasPendingDeepLink
    });
}

export function onViewChanged(viewId) {
    closeActiveTutorial({ markComplete: false, restoreFocus: false });

    if (!shouldAutoTriggerForView(viewId)) return;

    pendingOpenTimer = setTimeout(() => {
        pendingOpenTimer = null;
        if (!shouldAutoTriggerForView(viewId)) return;

        // Check active view hasn't changed while waiting
        const activeEl = elements.views?.[viewId];
        if (activeEl && !activeEl.classList.contains('active')) return;

        if (hasOptedIn()) {
            startPageTour(viewId);
        } else if (viewId === 'start' || !getCompletedPages().start) {
            showStartupPrompt(viewId);
        }
    }, 280);
}

export function resetAndStartTutorial(preferredViewId = null) {
    setNeverShow(false);
    setPromptDismissed(false);
    setSessionSkipped(false);
    setOptedIn(true);
    try {
        localStorage.removeItem(TUTORIAL_COMPLETED_PAGES_KEY);
    } catch (e) {}
    saveTutorialStateToCloud({
        neverShow: false,
        promptDismissed: false,
        completedPages: {},
        updatedAt: Date.now()
    });

    const targetView = (preferredViewId && !EXCLUDED_VIEWS.has(preferredViewId))
        ? preferredViewId
        : 'start';

    closeActiveTutorial({ markComplete: false, restoreFocus: false });

    if (targetView !== 'start') {
        import('./helpers.js').then(({ showView }) => {
            showView(targetView);
        });
    } else {
        import('./helpers.js').then(({ showView }) => {
            showView('start');
        });
    }
}

function stepForward() {
    if (!state.isTutorialActive) return;
    if (activeStepIndex < activeSteps.length - 1) {
        activeStepIndex++;
        renderActiveStep();
    } else {
        finishPageTour(true);
    }
}

function stepBackward() {
    if (!state.isTutorialActive) return;
    let nextIdx = activeStepIndex - 1;
    while (nextIdx >= 0) {
        const candidate = activeSteps[nextIdx];
        if (typeof candidate.onEnter === 'function') {
            candidate.onEnter();
        }
        if (resolveTarget(candidate)) {
            activeStepIndex = nextIdx;
            renderActiveStep();
            return;
        }
        nextIdx--;
    }
}

export function initTutorialSystem() {
    if (initialized) return;
    initialized = true;

    // Feature-detect native Popover API and conditionally load polyfill only when missing
    if (!Object.hasOwn(HTMLElement.prototype, 'popover')) {
        import('https://unpkg.com/@oddbird/popover-polyfill@latest/dist/popover.min.js').catch(() => {});
    }

    const promptDialog = elements.tutorialPromptDialog || document.getElementById('tutorial-prompt-dialog');
    const tourPopover = elements.tutorialTourPopover || document.getElementById('tutorial-tour-popover');

    if (tourPopover && !tourPopover.hasAttribute('popover')) {
        tourPopover.setAttribute('popover', 'manual');
    }

    const persistPromptDismissal = ({ syncCloud = true } = {}) => {
        setNeverShow(true);
        setPromptDismissed(true);
        setSessionSkipped(true);
        setOptedIn(false);
        if (syncCloud) {
            saveTutorialStateToCloud();
        }
    };

    const persistPromptStart = () => {
        setSessionSkipped(false);
        setPromptDismissed(true);
        setOptedIn(true);
        saveTutorialStateToCloud();
    };

    const promptSkipBtn = document.getElementById('tutorial-prompt-skip-btn');
    const promptStartBtn = document.getElementById('tutorial-prompt-start-btn');
    if (promptSkipBtn) {
        promptSkipBtn.addEventListener('click', () => {
            persistPromptDismissal({ syncCloud: true });
        });
    }
    if (promptStartBtn) {
        promptStartBtn.addEventListener('click', () => {
            persistPromptStart();
        });
    }

    if (promptDialog) {
        promptDialog.addEventListener('cancel', () => {
            persistPromptDismissal({ syncCloud: true });
        });

        promptDialog.addEventListener('close', () => {
            const action = promptDialog.returnValue;
            promptDialog.returnValue = '';

            if (action === 'deferred') {
                return;
            }

            const targetView = promptDialog.dataset.targetView || 'start';

            if (action === 'start') {
                persistPromptStart();
                startPageTour(targetView);
                return;
            }

            // Persist dismissal permanently across restarts & sign-in/sign-out changes
            persistPromptDismissal({ syncCloud: action !== 'synced' });
        });
    }

    const nextBtn = document.getElementById('tutorial-next-btn');
    const prevBtn = document.getElementById('tutorial-prev-btn');
    const skipBtn = document.getElementById('tutorial-skip-btn');
    const closeXBtn = document.getElementById('tutorial-close-x-btn');
    const neverShowBtn = document.getElementById('tutorial-never-show-btn');

    if (nextBtn) nextBtn.addEventListener('click', stepForward);
    if (prevBtn) prevBtn.addEventListener('click', stepBackward);

    const handleSkipThisTour = () => {
        const viewWas = activeViewId;
        closeActiveTutorial({ markComplete: true, restoreFocus: true });
        setPromptDismissed(true);
        if (viewWas === 'start') {
            markPageCompleted('start');
            setNeverShow(true);
            setSessionSkipped(true);
            setOptedIn(false);
        }
        saveTutorialStateToCloud();
    };

    if (skipBtn) skipBtn.addEventListener('click', handleSkipThisTour);
    if (closeXBtn) closeXBtn.addEventListener('click', handleSkipThisTour);

    if (neverShowBtn) {
        neverShowBtn.addEventListener('click', () => {
            setNeverShow(true);
            setPromptDismissed(true);
            setSessionSkipped(true);
            setOptedIn(false);
            closeActiveTutorial({ markComplete: false, restoreFocus: true });
            saveTutorialStateToCloud();
        });
    }

    // Wire Replay Tutorial buttons inside Account Advanced Options
    const replayLoggedInBtn = document.getElementById('replay-tutorial-btn');
    const replayLoggedOutBtn = document.getElementById('replay-tutorial-logged-out-btn');
    const handleReplayClick = async () => {
        const accountModalOverlay = document.getElementById('account-modal-overlay');
        if (accountModalOverlay && !accountModalOverlay.classList.contains('hidden')) {
            const { closeAccountHandler } = await import('./helpers.js');
            closeAccountHandler(false);
        }
        resetAndStartTutorial('start');
    };
    if (replayLoggedInBtn) replayLoggedInBtn.addEventListener('click', handleReplayClick);
    if (replayLoggedOutBtn) replayLoggedOutBtn.addEventListener('click', handleReplayClick);

    const reposition = () => {
        if (state.isTutorialActive && activeTargetEl) {
            positionSpotlightAndPopover(activeTargetEl);
        }
    };
    window.addEventListener('resize', reposition, { passive: true });
    window.addEventListener('scroll', reposition, { passive: true });
    window.addEventListener('orientationchange', () => setTimeout(reposition, 120), { passive: true });

    window.addEventListener('keydown', (e) => {
        if (!state.isTutorialActive) return;
        if (e.key === 'Escape') {
            e.preventDefault();
            handleSkipThisTour();
        } else if (e.key === 'ArrowRight') {
            e.preventDefault();
            stepForward();
        } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            stepBackward();
        }
    });

    // Trigger initial check once app-init-loader, first-launch screen, and cookie popup clear
    const getActiveViewName = () => {
        if (elements.views) {
            for (const [id, el] of Object.entries(elements.views)) {
                if (el && el.classList.contains('active')) {
                    return id;
                }
            }
        }
        return 'start';
    };

    const waitForOverlaysAndTrigger = (attempts = 0) => {
        const loader = document.getElementById('app-init-loader');
        const isLoaderVisible = loader && !loader.classList.contains('hidden') && !loader.classList.contains('opacity-0');
        if (isFirstLaunchOverlayVisible()) {
            return; // Wait for nodal:first-launch-dismissed event
        }
        if ((isLoaderVisible || isCookiePopupVisible()) && attempts < 120) {
            setTimeout(() => waitForOverlaysAndTrigger(attempts + 1), 350);
            return;
        }
        onViewChanged(getActiveViewName());
    };

    window.addEventListener('nodal:first-launch-dismissed', () => {
        setTimeout(() => waitForOverlaysAndTrigger(0), 200);
    });

    setTimeout(() => waitForOverlaysAndTrigger(0), 350);
}
