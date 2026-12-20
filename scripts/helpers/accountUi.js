import { elements, state, constants } from '../state.js';
import {
    getActiveAuthProvider,
    syncActiveProviderState,
    isAnyCloudAccountSignedIn,
    signOutActiveProvider
} from '../authProvider.js';
import {
    firebaseAdapter,
    formatFirebaseAuthError,
    validateUsername,
    normalizeUsername,
    validateChangePasswordInputs,
    validateAddPasswordInputs,
    computeFirebaseSyncDiff
} from '../adapters/firebaseAdapter.js';
import { isFirebaseConfigured, loadFirebaseConfig } from '../firebaseConfig.js';
import { syncSlidingTabIndicator, triggerDirectionalSlide } from './uiMotion.js';
import {
    purgeLegacyLocalStorageKeys,
    NODAL_STORAGE_AES_KEY
} from '../quiz/quizCrypto.js';
import { logAuditEvent } from '../auditLogger.js';
import { isAppOnline, withTimeout, checkServerReachability, reportNetworkFailure, isLikelyNetworkError, LAZY_LOAD_TIMEOUT_MS } from '../networkStatus.js';
import { deferTutorialPromptIfOpen } from '../tutorial.js';
import { formatEmailServiceError, promptOtpVerification } from '../authOtp.js';
import { attachBottomSheetGestures } from '../bottomSheet.js';
import {
    escapeHtml,
    formatBytes,
    formatMsDuration
} from './formatters.js';
import {
    clearActiveDeepLink,
    hasPendingOrActiveDeepLink
} from './deepLinks.js';
import {
    isStorageCacheAllowed,
    syncReduceMotionCheckboxes,
    isReduceMotionActive,
    setReduceMotion,
    syncReduceTransparencyCheckboxes,
    isReduceTransparencyActive,
    setReduceTransparency
} from './deviceAndSw.js';
import {
    openModalWithAnimation,
    closeModalWithAnimation,
    isModalBackdropClick,
    customConfirm,
    customTypingConfirm,
    customAlert,
    openCookiePreferencesModal,
    ensureStorageCacheAllowed,
    showToast,
    showLoadingOverlay,
    hideLoadingOverlay,
    focusWithoutScroll
} from './modals.js';
import {
    setAccountCardSkeleton,
    fetchServerQuotaStatus,
    loadGenerationCooldownState,
    getActiveUserQuotaTier,
    refreshCloudStorageQuotaUI,
    refreshCooldownPanel
} from './quotas.js';
import {
    clearHistory,
    setSyncing,
    syncHistoryWithCloud,
    getCloudHistoryMeta,
    persistQuizHistoryState,
    persistQuizTakesDb
} from './cloudSync.js';
import {
    pushSubState,
    clearSubState,
    getActiveViewId,
    showView
} from './router.js';
import { refreshHistory, confirmLeaveCustomizeIfActive } from './quizCustomize.js';
import {
    clearInProgressQuiz
} from './appBootstrap.js';
import {
    AGE_BLOCKED_MESSAGE,
    GUARDIAN_RESEND_COOLDOWN_SECONDS,
    isAgeGateBlocked,
    setAgeGateBlocked,
    isValidEmail,
    computeAgeFromBirthMonthYear,
    formatAgeBracketLabel,
    formatComplianceDate,
    readCachedAgeVerification,
    getAgeVerificationState,
    refreshVerificationClaim,
    getCurrentFirebaseClaims,
    submitVerifyAge,
    performGuestVerification,
    upgradeGuestWithEmail,
    captureGuardianConsentFromUrl,
    callGuardianActionApi,
    openPendingGuardianModal
} from './compliance.js';

export { captureGuardianConsentFromUrl };

const {
    authBtn,
    authBtnText,
    modalUsername,
    modalAccountId,
    modalEmail,
    modalStoragePanel,
    modalStorageLabel,
    modalCooldownPanel,
    modalCooldownStatus,
    modalCooldownDetail,
    displayNameInput,
    saveDisplayNameBtn,
    logoutBtn,
    deleteProfileBtn,
    deleteProfileLoggedOutBtn,
    accountModalOverlay,
    accountViewContainer,
    accountCard,
    closeAccountBtn,
    accountLoggedInContent,
    accountLoggedOutContent,
    accountLoginBtn
} = elements;

let isAuthActionInFlight = false;
let accountPopulateSeq = 0;
const buttonCooldownTimers = new WeakMap();

function setButtonLoading(btn, isLoading, loadingText = 'Processing...', { iconOnlyOnMobile = false } = {}) {
    if (!btn) return;
    if (isLoading) {
        if (!btn.dataset.originalHtml) {
            btn.dataset.originalHtml = btn.innerHTML;
        }
        const hideLabelOnMobile = iconOnlyOnMobile ||
            btn.classList.contains('account-provider-action-btn') ||
            Boolean(btn.querySelector('span.hidden.sm\\:inline'));
        const safeText = escapeHtml(loadingText);
        const labelHtml = hideLabelOnMobile
            ? `<span class="hidden sm:inline">${safeText}</span><span class="sr-only">${safeText}</span>`
            : `<span>${safeText}</span>`;
        btn.disabled = true;
        btn.classList.add('opacity-70', 'pointer-events-none');
        btn.innerHTML = `
            <svg class="w-4 h-4 animate-spin flex-shrink-0" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="3"></circle>
                <path class="opacity-90" fill="currentColor" d="M4 12a8 8 0 018-8v3a5 5 0 00-5 5H4z"></path>
            </svg>
            ${labelHtml}
        `;
    } else {
        if (btn.dataset.originalHtml) {
            btn.innerHTML = btn.dataset.originalHtml;
            delete btn.dataset.originalHtml;
        }
        btn.disabled = false;
        btn.classList.remove('opacity-70', 'pointer-events-none');
    }
}

function setAllAuthActionButtonsDisabled(disabled) {
    const ids = [
        'firebase-auth-submit-btn',
        'first-launch-auth-submit-btn',
        'firebase-google-btn',
        'firebase-github-btn',
        'firebase-microsoft-btn',
        'firebase-forgot-password-btn',
        'first-launch-forgot-password-btn',
        'account-login-btn',
        'first-launch-legacy-login-btn',
        'logout-btn',
        'firebase-verify-check-btn',
        'firebase-verify-wrong-email-btn',
        'account-resend-verify-btn',
        'account-refresh-verify-btn',
        'change-email-btn',
        'change-email-verify-pwd-btn',
        'change-email-send-link-btn',
        'change-email-check-status-btn',
        'change-password-btn',
        'change-password-submit-btn',
        'add-password-btn',
        'add-password-submit-btn',
        'link-google-btn',
        'unlink-google-btn',
        'link-github-btn',
        'unlink-github-btn',
        'link-microsoft-btn',
        'unlink-microsoft-btn',
        'firebase-edit-username-btn',
        'change-username-submit-btn',
        'change-account-name-btn',
        'change-account-name-submit-btn'
    ];
    for (const id of ids) {
        const el = document.getElementById(id);
        if (!el) continue;
        if (disabled) {
            el.disabled = true;
            el.classList.add('opacity-70', 'pointer-events-none');
        } else {
            if (!el.dataset.cooldownActive) {
                el.disabled = false;
                el.classList.remove('opacity-70', 'pointer-events-none');
            }
        }
    }
}

function startCooldownButton(btn, seconds = 60, defaultLabel = 'Resend Verification Link', countdownPrefix = null) {
    if (!btn) return;
    const prev = buttonCooldownTimers.get(btn);
    if (prev) {
        clearInterval(prev);
        buttonCooldownTimers.delete(btn);
    }
    const prefix = countdownPrefix || defaultLabel;
    let remaining = Math.max(1, Number(seconds) || 60);
    btn.dataset.cooldownActive = '1';
    btn.disabled = true;
    btn.classList.add('opacity-60', 'cursor-not-allowed');
    btn.textContent = `${prefix} (${remaining}s)`;

    const timer = setInterval(() => {
        remaining -= 1;
        if (remaining <= 0 || !document.body.contains(btn)) {
            clearInterval(timer);
            buttonCooldownTimers.delete(btn);
            delete btn.dataset.cooldownActive;
            btn.disabled = isAuthActionInFlight;
            btn.classList.remove('opacity-60', 'cursor-not-allowed');
            btn.textContent = defaultLabel;
            return;
        }
        btn.textContent = `${prefix} (${remaining}s)`;
    }, 1000);
    buttonCooldownTimers.set(btn, timer);
}

function setPanelFeedback(el, msg, type = 'error') {
    if (!el) return;
    if (!msg) {
        el.classList.add('hidden');
        el.textContent = '';
        return;
    }
    el.className = type === 'success'
        ? 'text-xs rounded-xl px-3 py-2.5 border leading-relaxed bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
        : type === 'info'
            ? 'text-xs rounded-xl px-3 py-2.5 border leading-relaxed bg-blue-500/10 border-blue-500/30 text-blue-300'
            : 'text-xs rounded-xl px-3 py-2.5 border leading-relaxed bg-red-500/10 border-red-500/30 text-red-300';
    el.textContent = msg;
    el.classList.remove('hidden');
}

export async function handleLogout() {
    if (isAuthActionInFlight) return;
    const isConfirmed = await customConfirm('Are you sure you want to log out?', 'Sign Out', 'Sign Out', 'Cancel', true);
    if (!isConfirmed) return;

    isAuthActionInFlight = true;
    setAllAuthActionButtonsDisabled(true);
    if (logoutBtn) setButtonLoading(logoutBtn, true, 'Signing Out...');
    if (elements.accountModalOverlay) elements.accountModalOverlay.classList.add('hidden');
    showLoadingOverlay('Signing Out...', 'Saving your latest progress and signing out.');

    try {
        if (isAnyCloudAccountSignedIn() && isAppOnline()) {
            try {
                await syncHistoryWithCloud(false);
            } catch (syncErr) {
                console.warn('Pre-logout sync warning:', syncErr);
            }
        }

        const logoutProvider = getActiveAuthProvider();
        const logoutToken = logoutProvider === 'firebase'
            ? await firebaseAdapter.getIdToken(false).catch(() => null)
            : null;
        logAuditEvent('user_logout', { provider: logoutProvider }, { idToken: logoutToken }).catch(() => {});

        await signOutActiveProvider();
        setAccountPasswordUiState('none');
        setAccountGoogleLinkUiState('guest', null);

        // Wipe account-scoped local state so switching providers never mixes histories or settings.
        // Intentionally preserve nodal_tutorial_*, nodal_firebase_web_config_v1, nodal_cookie_consent_v1,
        // and nodal_sw_initialized_v1 across logouts so tutorial dismissal and startup state persist.
        localStorage.removeItem(constants.DB_NAME);
        localStorage.removeItem(`${constants.DB_NAME}_ts`);
        localStorage.removeItem(constants.IN_PROGRESS_QUIZ_KEY);
        localStorage.removeItem(constants.QUIZ_ATTEMPTS_DB_KEY || 'nodal_quiz_takes_v1');
        localStorage.removeItem(constants.OFFLINE_DOWNLOADS_DB_KEY || 'nodal_offline_downloads_v1');
        localStorage.removeItem(constants.OFFLINE_DOWNLOADED_QUIZZES_KEY || 'nodal_offline_downloaded_quizzes_v1');
        localStorage.removeItem(constants.OFFLINE_DOWNLOADED_TAKES_KEY || 'nodal_offline_downloaded_takes_v1');
        localStorage.removeItem(constants.CLOUD_HISTORY_META_KEY || 'nodal_cloud_history_meta_v1');
        localStorage.removeItem('nodal_pending_take_sync_keys_v1');
        localStorage.removeItem('nodal_firebase_profile_cache_v1');
        localStorage.removeItem('nodal_deleted_quiz_keys');
        localStorage.removeItem('nodal_cached_username');
        localStorage.removeItem('nodal_cached_email');
        localStorage.removeItem('nodal_local_recent_searches_v1');
        import('../quiz/quizHistorySearch.js').then((m) => m.clearLocalSearchHistory?.()).catch(() => {});
        localStorage.removeItem('nodal_age_consent_v1');

        state.quizHistory = {};
        state.sessionTakes = {};
        state.cloudHistoryTotalCount = 0;
        if (state.pendingTakeSyncKeys instanceof Set) {
            state.pendingTakeSyncKeys.clear();
        }
        state.deletedQuizKeys = {};
        if (typeof caches !== 'undefined') {
            caches.delete('nodal-offline-quizzes-v1').catch(() => {});
        }
        state.authProvider = 'guest';
        state.currentUser = null;
        state.pendingEmailVerification = null;
        state.pendingGuardianApproval = null;
        syncAccountProBadge(false);

        refreshHistory();
        clearInProgressQuiz();
        showView('start');

        try { sessionStorage.removeItem('nodal_guest_session'); } catch {}
        clearAllAuthInputs();
        await updateAuthUI();
        await openFirstLaunchLoginScreen().catch(() => {});
        showToast('Logged out successfully');
    } catch (err) {
        console.error('Error during sign out:', err);
        showToast('Sign out encountered an issue. Please try again.', 3500, 'warning');
    } finally {
        hideLoadingOverlay();
        if (logoutBtn) setButtonLoading(logoutBtn, false);
        isAuthActionInFlight = false;
        setAllAuthActionButtonsDisabled(false);
    }
}

export async function handleDeleteProfile() {
    const provider = getActiveAuthProvider();
    const isSignedIn = provider !== 'guest';

    // 1. Warning confirmation dialog
    const warningMsg = isSignedIn
        ? 'Confirming will <strong>immediately disable</strong> your Nodal AI account and start a <strong>30-day deletion countdown</strong>:\n\n' +
          '• You will be signed out and local data on this device will be cleared\n' +
          '• A <strong>confirmation email</strong> will be sent with links to <strong>stop the countdown</strong> or <strong>request faster deletion</strong> from the Nodal AI team\n' +
          '• If you do not cancel within 30 days, your account and all cloud data will be permanently erased'
        : 'This will <strong>permanently delete</strong> all local Nodal AI data on this device:\n\n' +
          '• All local quiz library history, scores, and retake records\n' +
          '• All offline downloaded quizzes and cached materials\n' +
          '• All custom preferences, saved settings, and session data\n\n' +
          '<strong>This action is completely irreversible.</strong>';

    const firstConfirm = await customConfirm(
        warningMsg,
        'Delete Nodal Profile',
        'Continue',
        'Cancel',
        true
    );
    if (!firstConfirm) return;

    // 2. Typing confirmation requiring exact "CONFIRM"
    const typingMsg = isSignedIn
        ? 'Are you sure you want to immediately disable your Nodal AI account and start the 30-day deletion countdown?\n\nPlease type <strong>CONFIRM</strong> to proceed.'
        : 'Are you absolutely sure you want to permanently delete all your local Nodal AI data on this device? This cannot be recovered.\n\nPlease type <strong>CONFIRM</strong> to proceed.';

    const secondConfirm = await customTypingConfirm(
        typingMsg,
        'Final Confirmation',
        'CONFIRM',
        isSignedIn ? 'Disable & Schedule Deletion' : 'Permanently Delete',
        'Cancel'
    );
    if (!secondConfirm) return;

    if (provider === 'firebase') {
        if (!isAppOnline()) {
            await customAlert(
                'An internet connection is required to disable your account and schedule deletion.',
                'Offline',
                'Close'
            );
            return;
        }

        showLoadingOverlay('Scheduling Deletion...', 'Disabling your account and sending confirmation email...');
        let scheduledData = null;
        try {
            const idToken = await firebaseAdapter.getIdToken(true).catch(() => firebaseAdapter.getIdToken(false).catch(() => null));
            if (!idToken) {
                throw new Error('Unable to verify your active session. Please sign in again and retry.');
            }
            const res = await fetch('/api/account/request-deletion', {
                method: 'POST',
                credentials: 'same-origin',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${idToken}`,
                    'x-csrf-token': 'nodal-deletion-request'
                },
                body: JSON.stringify({})
            });
            const payload = await res.json().catch(() => ({}));
            if (!res.ok) {
                throw new Error(formatEmailServiceError(payload, payload?.message || payload?.error || 'Failed to schedule account deletion.'));
            }
            scheduledData = payload;
        } catch (reqErr) {
            hideLoadingOverlay();
            await customAlert(
                reqErr?.message || 'Unable to schedule account deletion right now. Please try again.',
                'Deletion Request Failed',
                'Close'
            );
            return;
        }

        await firebaseAdapter.signOut().catch(() => {});
        hideLoadingOverlay();

        const dataDeletionModal = document.getElementById('data-deletion-modal');
        if (dataDeletionModal && !dataDeletionModal.classList.contains('hidden')) {
            closeModalWithAnimation(dataDeletionModal);
        }
        if (elements.accountModalOverlay && !elements.accountModalOverlay.classList.contains('hidden')) {
            closeModalWithAnimation(elements.accountModalOverlay);
        }

        await clearLocalDeviceDataAfterDeletion();

        const scheduledDateStr = scheduledData?.scheduledDeleteAt
            ? new Date(scheduledData.scheduledDeleteAt).toLocaleDateString(undefined, {
                year: 'numeric',
                month: 'long',
                day: 'numeric'
            })
            : '30 days from today';

        showToast(`Account disabled. Scheduled deletion: ${scheduledDateStr}.`, 6000, 'neutral');
        await customAlert(
            `Your Nodal AI account has been <strong>immediately disabled</strong> and scheduled for permanent deletion on <strong>${escapeHtml(scheduledDateStr)}</strong>.\n\nWe sent a confirmation email with links to <strong>stop the countdown</strong> or <strong>request faster deletion</strong> from the Nodal AI team.`,
            'Account Deletion Scheduled',
            'Close'
        );
        return;
    }

    if (elements.accountModalOverlay) elements.accountModalOverlay.classList.add('hidden');
    await clearLocalDeviceDataAfterDeletion();
    await openFirstLaunchLoginScreen().catch(() => {});
    showToast('Your Nodal AI profile and all data have been permanently deleted.', 5000, 'neutral');
}

async function clearLocalDeviceDataAfterDeletion() {
    try {
        // Wipe Local Storage, Session Storage, and Cookies completely
        try {
            localStorage.clear();
        } catch (lsErr) {
            console.warn('localStorage.clear error:', lsErr);
        }
        try {
            sessionStorage.clear();
        } catch (ssErr) {
            console.warn('sessionStorage.clear error:', ssErr);
        }
        try {
            document.cookie.split(";").forEach((cookie) => {
                const name = cookie.split("=")[0].trim();
                if (name) {
                    document.cookie = `${name}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; SameSite=Strict`;
                }
            });
        } catch (cookieErr) {
            console.warn('Cookie cleanup error:', cookieErr);
        }

        // Delete all Cache API caches
        try {
            if (typeof caches !== 'undefined' && caches.keys) {
                const cacheNames = await caches.keys();
                for (const name of cacheNames) {
                    await caches.delete(name).catch(() => {});
                }
            }
        } catch (cacheErr) {
            console.warn('Cache API cleanup error:', cacheErr);
        }

        // Reset in-memory application state
        state.authProvider = 'guest';
        state.currentUser = null;
        state.quizHistory = {};
        state.generationLog = [];
        state.savedProgress = null;
        state.questions = [];
        state.userAnswers = [];
        state.score = 0;
        state.fileContent = '';
        state.currentFiles = [];
        state.currentFileName = '';
        state.currentQuizKey = '';
        state.isDeviceOrientationLocked = false;
        state.isReduceMotion = false;
        state.isReduceTransparency = false;
        state.deletedQuizKeys = {};

        // Update UI to fresh guest state
        refreshHistory();
        clearInProgressQuiz();
        try { sessionStorage.removeItem('nodal_guest_session'); } catch {}
        clearAllAuthInputs();
        await updateAuthUI();
        showView('start');
    } catch (err) {
        console.error('Local data cleanup error:', err);
        await updateAuthUI();
        showView('start');
    }
}

let inMemoryDeletionActionState = { action: '', token: '', completed: false };
let isDeletionActionInFlight = false;

export function captureAccountDeletionFromUrl(hashOverride = null) {
    const rawHash = (typeof hashOverride === 'string' ? hashOverride : window.location.hash || '').replace(/^#/, '');
    const [hashPathRaw, hashQueryRaw = ''] = rawHash.split('?');
    if ((hashPathRaw || '').trim().toLowerCase() !== 'account-deletion') {
        return null;
    }

    const hashParams = new URLSearchParams(hashQueryRaw);
    const searchParams = new URLSearchParams(window.location.search);
    const action = (hashParams.get('action') || searchParams.get('action') || '').trim().toLowerCase();
    const token = (hashParams.get('token') || searchParams.get('token') || '').trim();

    inMemoryDeletionActionState = {
        action,
        token,
        completed: false
    };

    try {
        searchParams.delete('action');
        searchParams.delete('token');
        const remainingSearch = searchParams.toString();
        const cleanUrl = `${window.location.pathname}${remainingSearch ? `?${remainingSearch}` : ''}#home`;
        window.history.replaceState(window.history.state, document.title, cleanUrl);
    } catch {}

    return { action, token };
}

export function closeAccountDeletionActionModal() {
    const modal = document.getElementById('account-deletion-action-modal');
    if (modal) {
        closeModalWithAnimation(modal);
    }
}

let inMemoryGuardianConsentState = { token: '', completed: false };
let isGuardianActionInFlight = false;
let guardianConsentVerifySeq = 0;
let isGuestGateInFlight = false;
let lastAgeConsentState = null;

export function closeGuardianConsentModal() {
    const modal = document.getElementById('guardian-consent-modal');
    if (modal) {
        closeModalWithAnimation(modal);
    }
}

function ensureGuardianConsentModalWired() {
    const modal = document.getElementById('guardian-consent-modal');
    if (!modal || modal.dataset.guardianSheetWired === '1') return;
    modal.dataset.guardianSheetWired = '1';

    const topCloseBtn = document.getElementById('close-guardian-consent-modal-btn');
    const footerCloseBtn = document.getElementById('guardian-consent-close-btn');
    if (topCloseBtn) {
        topCloseBtn.onclick = () => {
            if (!isGuardianActionInFlight) closeGuardianConsentModal();
        };
    }
    if (footerCloseBtn) {
        footerCloseBtn.onclick = () => {
            if (!isGuardianActionInFlight) closeGuardianConsentModal();
        };
    }

    modal.onclick = (e) => {
        if (!isGuardianActionInFlight && isModalBackdropClick(e, modal)) {
            closeGuardianConsentModal();
        }
    };

    attachBottomSheetGestures({
        modalContainer: modal,
        contentEl: modal.lastElementChild,
        backdropEl: modal.firstElementChild,
        canDismiss: () => !isGuardianActionInFlight,
        onClose: () => {
            if (!modal.classList.contains('hidden')) {
                closeGuardianConsentModal();
            }
        }
    });
}

export function openGuardianConsentModal(params = null) {
    if (params && typeof params.token === 'string') {
        inMemoryGuardianConsentState = {
            token: params.token.trim(),
            completed: false
        };
    }

    const modal = document.getElementById('guardian-consent-modal');
    if (!modal) return;
    ensureGuardianConsentModalWired();

    const titleEl = document.getElementById('guardian-consent-modal-title');
    const descEl = document.getElementById('guardian-consent-modal-desc');
    const summaryEl = document.getElementById('guardian-consent-summary');
    const minorHintEl = document.getElementById('guardian-consent-minor-hint');
    const statusEl = document.getElementById('guardian-consent-modal-status');
    const approveBtn = document.getElementById('guardian-consent-approve-btn');
    const declineBtn = document.getElementById('guardian-consent-decline-btn');
    const closeBtn = document.getElementById('guardian-consent-close-btn');
    const iconWrap = document.getElementById('guardian-consent-icon-wrap');

    const { token } = inMemoryGuardianConsentState;
    const verifySeq = ++guardianConsentVerifySeq;

    const showExpiredState = (detailMsg = '') => {
        inMemoryGuardianConsentState.token = '';
        inMemoryGuardianConsentState.completed = true;
        if (titleEl) titleEl.textContent = 'Approval Link Expired or Already Used';
        if (descEl) descEl.textContent = 'This parent/guardian approval link has expired, has already been used, or is no longer valid.';
        if (summaryEl) summaryEl.classList.add('hidden');
        if (approveBtn) approveBtn.classList.add('hidden');
        if (declineBtn) declineBtn.classList.add('hidden');
        if (iconWrap) iconWrap.className = 'w-10 h-10 rounded-xl bg-rose-500/15 border border-rose-500/30 flex items-center justify-center text-rose-400 shrink-0';
        if (closeBtn) closeBtn.textContent = 'Close';
        if (statusEl) {
            statusEl.textContent = detailMsg || 'Ask the account holder to resend a new approval email from their Account page.';
            statusEl.className = 'rounded-xl px-4 py-3 text-xs sm:text-sm leading-relaxed border bg-rose-500/10 border-rose-500/30 text-rose-200';
        }
    };

    const showErrorState = (detailMsg = '') => {
        if (summaryEl) summaryEl.classList.add('hidden');
        if (approveBtn) approveBtn.classList.add('hidden');
        if (declineBtn) declineBtn.classList.add('hidden');
        if (iconWrap) iconWrap.className = 'w-10 h-10 rounded-xl bg-rose-500/15 border border-rose-500/30 flex items-center justify-center text-rose-400 shrink-0';
        if (titleEl) titleEl.textContent = 'Unable to Verify Link';
        if (descEl) descEl.textContent = 'We could not check this approval link right now. Please try again in a moment.';
        if (statusEl) {
            statusEl.textContent = detailMsg || 'Unable to verify this approval link right now.';
            statusEl.className = 'rounded-xl px-4 py-3 text-xs sm:text-sm leading-relaxed border bg-rose-500/10 border-rose-500/30 text-rose-200';
        }
    };

    if (statusEl) {
        statusEl.className = 'hidden rounded-xl px-4 py-3 text-xs sm:text-sm leading-relaxed border';
        statusEl.textContent = '';
    }
    if (summaryEl) summaryEl.classList.add('hidden');
    if (approveBtn) {
        approveBtn.classList.add('hidden');
        approveBtn.onclick = null;
        approveBtn.disabled = false;
    }
    if (declineBtn) {
        declineBtn.classList.add('hidden');
        declineBtn.onclick = null;
        declineBtn.disabled = false;
    }
    if (closeBtn) closeBtn.textContent = 'Close';

    if (!token) {
        showExpiredState('This approval link is missing required verification details.');
        openModalWithAnimation(modal);
        return;
    }

    if (titleEl) titleEl.textContent = 'Checking Approval Link...';
    if (descEl) descEl.textContent = 'Verifying whether this parent/guardian approval link is still active.';
    if (iconWrap) iconWrap.className = 'w-10 h-10 rounded-xl bg-slate-500/15 border border-slate-500/30 flex items-center justify-center text-slate-300 shrink-0';

    openModalWithAnimation(modal);

    const submitDecision = async (action) => {
        const activeToken = inMemoryGuardianConsentState.token;
        if (!activeToken || inMemoryGuardianConsentState.completed || isGuardianActionInFlight) return;
        isGuardianActionInFlight = true;
        const activeBtn = action === 'approve' ? approveBtn : declineBtn;
        const otherBtn = action === 'approve' ? declineBtn : approveBtn;
        if (otherBtn) otherBtn.disabled = true;
        if (activeBtn) setButtonLoading(activeBtn, true, action === 'approve' ? 'Approving...' : 'Declining...');
        if (statusEl) statusEl.className = 'hidden';

        try {
            const { res, payload } = await callGuardianActionApi({ token: activeToken, action });
            if (!res.ok) {
                if (res.status === 410 || payload?.code === 'LINK_INVALID_OR_EXPIRED') {
                    showExpiredState(payload?.error || payload?.message || 'This approval link has expired or has already been used.');
                    return;
                }
                throw new Error(payload?.message || payload?.error || 'Unable to process your response. Please try again.');
            }

            inMemoryGuardianConsentState.completed = true;
            inMemoryGuardianConsentState.token = '';
            if (approveBtn) approveBtn.classList.add('hidden');
            if (declineBtn) declineBtn.classList.add('hidden');
            if (summaryEl) summaryEl.classList.add('hidden');

            if (action === 'approve') {
                if (titleEl) titleEl.textContent = 'Account Approved';
                if (descEl) descEl.textContent = 'Thank you. Your approval has been recorded and the Nodal AI account is now unlocked.';
                if (iconWrap) iconWrap.className = 'w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0';
                if (statusEl) {
                    statusEl.textContent = payload?.message || 'Parent/guardian approval confirmed. The student can now use full Nodal AI features.';
                    statusEl.className = 'rounded-xl px-4 py-3 text-xs sm:text-sm leading-relaxed border bg-emerald-500/10 border-emerald-500/30 text-emerald-200';
                }
            } else {
                if (titleEl) titleEl.textContent = 'Request Declined';
                if (descEl) descEl.textContent = 'No problem. Approval has been declined and the account will remain locked.';
                if (iconWrap) iconWrap.className = 'w-10 h-10 rounded-xl bg-slate-500/15 border border-slate-500/30 flex items-center justify-center text-slate-300 shrink-0';
                if (statusEl) {
                    statusEl.textContent = payload?.message || 'Your decision has been recorded. You can close this window.';
                    statusEl.className = 'rounded-xl px-4 py-3 text-xs sm:text-sm leading-relaxed border bg-slate-500/10 border-slate-500/30 text-slate-200';
                }
            }
        } catch (err) {
            if (statusEl) {
                statusEl.textContent = err?.message || 'Unable to process your response right now. Please try again.';
                statusEl.className = 'rounded-xl px-4 py-3 text-xs sm:text-sm leading-relaxed border bg-rose-500/10 border-rose-500/30 text-rose-200';
            }
        } finally {
            isGuardianActionInFlight = false;
            if (activeBtn) setButtonLoading(activeBtn, false);
            if (otherBtn) otherBtn.disabled = false;
        }
    };

    (async () => {
        try {
            const { res, payload } = await callGuardianActionApi({ token, verifyOnly: true });
            if (verifySeq !== guardianConsentVerifySeq) return;
            if (!res.ok || payload?.valid === false) {
                if (res.status === 410 || payload?.code === 'LINK_INVALID_OR_EXPIRED') {
                    showExpiredState(payload?.error || payload?.message || 'This approval link has expired or has already been used.');
                } else {
                    showErrorState(payload?.error || payload?.message);
                }
                return;
            }

            if (titleEl) titleEl.textContent = 'Parent / Guardian Approval';
            if (descEl) descEl.textContent = 'A minor has requested to create a Nodal AI educational account and listed you as their parent or guardian.';
            if (minorHintEl) {
                const hint = payload?.minorHint || payload?.accountHint || payload?.maskedEmail || payload?.accountEmail || payload?.displayName || 'Minor Nodal AI Account';
                minorHintEl.textContent = String(hint);
            }
            if (summaryEl) summaryEl.classList.remove('hidden');
            if (approveBtn) {
                approveBtn.classList.remove('hidden');
                approveBtn.onclick = () => submitDecision('approve');
            }
            if (declineBtn) {
                declineBtn.classList.remove('hidden');
                declineBtn.onclick = () => submitDecision('decline');
            }
        } catch {
            if (verifySeq !== guardianConsentVerifySeq) return;
            showErrorState('Unable to reach the server to verify this approval link. Please try again.');
        }
    })();
}

export function closeGuestAgeGateModal() {
    const modal = document.getElementById('guest-age-gate-modal');
    if (modal) {
        closeModalWithAnimation(modal);
    }
}

function syncMinorFieldVisibility(monthEl, yearEl, guardianGroupEl) {
    if (!guardianGroupEl) return;
    const m = String(monthEl?.value || '').trim();
    const y = String(yearEl?.value || '').trim();
    if (!m || y.length !== 4) {
        guardianGroupEl.classList.add('hidden');
        return;
    }
    const check = computeAgeFromBirthMonthYear(m, y);
    guardianGroupEl.classList.toggle('hidden', !(check.valid && check.bracket === 'minor'));
}

function setInlineConsentMessage(el, msg, tone = 'error') {
    if (!el) return;
    if (!msg) {
        el.className = 'hidden rounded-lg px-3 py-2 text-[11px] leading-relaxed border';
        el.textContent = '';
        return;
    }
    const toneClass = tone === 'success'
        ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
        : tone === 'warning'
            ? 'bg-amber-500/10 border-amber-500/30 text-amber-200'
            : tone === 'neutral'
                ? 'age-consent-notice'
                : 'bg-rose-500/10 border-rose-500/30 text-rose-200';
    el.textContent = msg;
    el.className = `rounded-xl px-3.5 py-2.5 text-xs leading-relaxed border ${toneClass}`;
}

function renderAccountAgeConsentCard(verification) {
    const panel = document.getElementById('age-consent-panel');
    if (!panel) return;
    panel.classList.remove('hidden');

    const badge = document.getElementById('age-consent-badge');
    const verifiedState = document.getElementById('age-consent-verified-state');
    const pendingState = document.getElementById('age-consent-pending-state');
    const unverifiedState = document.getElementById('age-consent-unverified-state');
    const declinedBanner = document.getElementById('age-consent-declined-banner');

    const verifiedBracketEl = document.getElementById('age-consent-verified-bracket');
    const verifiedYearEl = document.getElementById('age-consent-verified-year');
    const verifiedDateEl = document.getElementById('age-consent-verified-date');
    const pendingEmailEl = document.getElementById('age-consent-pending-email');
    const updateDetailsEl = document.getElementById('age-consent-update-guardian-details');
    const updateEmailInput = document.getElementById('age-consent-update-guardian-email');

    const stateObj = verification || { status: 'unverified', ageVerified: false, ageBracket: null };
    lastAgeConsentState = stateObj;

    const status = String(stateObj.status || 'unverified').toLowerCase();
    const isVerified = status === 'verified' || (stateObj.ageVerified === true && status !== 'pending_guardian' && status !== 'guardian_declined');

    if (verifiedState) verifiedState.classList.toggle('hidden', !isVerified);
    if (pendingState) pendingState.classList.toggle('hidden', status !== 'pending_guardian' || isVerified);
    if (unverifiedState) unverifiedState.classList.toggle('hidden', isVerified || status === 'pending_guardian');
    if (declinedBanner) declinedBanner.classList.toggle('hidden', status !== 'guardian_declined');

    if (badge) {
        if (isVerified) {
            badge.textContent = 'Verified';
            badge.className = 'age-consent-pill age-consent-pill--verified';
        } else if (status === 'pending_guardian') {
            badge.textContent = 'Pending Approval';
            badge.className = 'age-consent-pill age-consent-pill--pending';
        } else if (status === 'guardian_declined') {
            badge.textContent = 'Declined';
            badge.className = 'age-consent-pill age-consent-pill--declined';
        } else {
            badge.textContent = 'Unverified';
            badge.className = 'age-consent-pill age-consent-pill--neutral';
        }
    }

    if (isVerified) {
        if (verifiedBracketEl) verifiedBracketEl.textContent = formatAgeBracketLabel(stateObj.ageBracket);
        if (verifiedYearEl) verifiedYearEl.textContent = stateObj.birthYear ? String(stateObj.birthYear) : '—';
        if (verifiedDateEl) verifiedDateEl.textContent = formatComplianceDate(stateObj.verifiedAt);
    } else if (status === 'pending_guardian') {
        if (pendingEmailEl) pendingEmailEl.textContent = stateObj.guardianEmail || '—';
        if (updateEmailInput && !updateEmailInput.value && stateObj.guardianEmail) {
            updateEmailInput.value = stateObj.guardianEmail;
        }
        if (updateDetailsEl && !updateDetailsEl.open) {
            updateDetailsEl.open = false;
        }
    }
}

export function openGuestAgeGateModal() {
    const modal = document.getElementById('guest-age-gate-modal');
    if (!modal) return;
    ensureGuestAgeGateModalWired();

    const promptEl = document.getElementById('guest-age-gate-prompt');
    const inputsEl = document.getElementById('guest-age-gate-inputs');
    const statusEl = document.getElementById('guest-age-gate-status');
    const submitBtn = document.getElementById('guest-age-gate-submit-btn');
    const monthEl = document.getElementById('guest-birth-month-input');
    const yearEl = document.getElementById('guest-birth-year-input');
    const minorGroup = document.getElementById('guest-minor-consent-group');
    const consentCb = document.getElementById('guest-guardian-consent-checkbox');
    const guardianNameEl = document.getElementById('guest-guardian-name-input');

    const currentYear = String(new Date().getFullYear());
    if (yearEl) yearEl.max = currentYear;
    if (monthEl) monthEl.value = '';
    if (yearEl) yearEl.value = '';
    if (consentCb) consentCb.checked = false;
    if (guardianNameEl) guardianNameEl.value = '';
    if (minorGroup) minorGroup.classList.add('hidden');

    if (isAgeGateBlocked()) {
        if (promptEl) promptEl.classList.add('hidden');
        if (inputsEl) inputsEl.classList.add('hidden');
        if (submitBtn) submitBtn.classList.add('hidden');
        setInlineConsentMessage(statusEl, AGE_BLOCKED_MESSAGE, 'neutral');
    } else {
        if (promptEl) promptEl.classList.remove('hidden');
        if (inputsEl) inputsEl.classList.remove('hidden');
        if (submitBtn) {
            submitBtn.classList.remove('hidden');
            submitBtn.disabled = false;
        }
        setInlineConsentMessage(statusEl, '');
    }

    openModalWithAnimation(modal);
}

function ensureGuestAgeGateModalWired() {
    const modal = document.getElementById('guest-age-gate-modal');
    if (!modal || modal.dataset.guestGateWired === '1') return;
    modal.dataset.guestGateWired = '1';

    const closeBtn = document.getElementById('close-guest-age-gate-btn');
    const cancelBtn = document.getElementById('guest-age-gate-cancel-btn');
    const form = document.getElementById('guest-age-gate-form');
    const monthEl = document.getElementById('guest-birth-month-input');
    const yearEl = document.getElementById('guest-birth-year-input');
    const minorGroup = document.getElementById('guest-minor-consent-group');
    const consentCb = document.getElementById('guest-guardian-consent-checkbox');
    const guardianNameEl = document.getElementById('guest-guardian-name-input');
    const statusEl = document.getElementById('guest-age-gate-status');
    const submitBtn = document.getElementById('guest-age-gate-submit-btn');
    const inputsEl = document.getElementById('guest-age-gate-inputs');
    const promptEl = document.getElementById('guest-age-gate-prompt');

    const close = () => {
        if (!isGuestGateInFlight) closeGuestAgeGateModal();
    };
    if (closeBtn) closeBtn.onclick = close;
    if (cancelBtn) cancelBtn.onclick = close;
    modal.onclick = (e) => {
        if (!isGuestGateInFlight && isModalBackdropClick(e, modal)) close();
    };

    attachBottomSheetGestures({
        modalContainer: modal,
        contentEl: modal.lastElementChild,
        backdropEl: modal.firstElementChild,
        canDismiss: () => !isGuestGateInFlight,
        onClose: () => {
            if (!modal.classList.contains('hidden')) closeGuestAgeGateModal();
        }
    });

    const onDobChange = () => syncMinorFieldVisibility(monthEl, yearEl, minorGroup);
    if (monthEl) monthEl.addEventListener('change', onDobChange);
    if (yearEl) yearEl.addEventListener('input', onDobChange);

    if (form) {
        form.onsubmit = async (e) => {
            e.preventDefault();
            if (isGuestGateInFlight) return;
            setInlineConsentMessage(statusEl, '');

            if (isAgeGateBlocked()) {
                if (promptEl) promptEl.classList.add('hidden');
                if (inputsEl) inputsEl.classList.add('hidden');
                if (submitBtn) submitBtn.classList.add('hidden');
                setInlineConsentMessage(statusEl, AGE_BLOCKED_MESSAGE, 'neutral');
                return;
            }

            const dobCheck = computeAgeFromBirthMonthYear(monthEl?.value, yearEl?.value);
            if (!dobCheck.valid) {
                setInlineConsentMessage(statusEl, dobCheck.error, 'warning');
                return;
            }
            if (dobCheck.bracket === 'under13') {
                setAgeGateBlocked();
                if (promptEl) promptEl.classList.add('hidden');
                if (inputsEl) inputsEl.classList.add('hidden');
                if (submitBtn) submitBtn.classList.add('hidden');
                setInlineConsentMessage(statusEl, AGE_BLOCKED_MESSAGE, 'neutral');
                return;
            }
            if (dobCheck.bracket === 'minor') {
                if (minorGroup) minorGroup.classList.remove('hidden');
                if (!consentCb?.checked) {
                    setInlineConsentMessage(statusEl, 'Please confirm that a parent or guardian has approved guest access.', 'warning');
                    return;
                }
            }

            isGuestGateInFlight = true;
            if (submitBtn) setButtonLoading(submitBtn, true, 'Continuing...');
            try {
                const result = await performGuestVerification({
                    birthMonth: dobCheck.birthMonth,
                    birthYear: dobCheck.birthYear,
                    guardianConsent: dobCheck.bracket === 'minor' ? Boolean(consentCb?.checked) : false,
                    guardianName: dobCheck.bracket === 'minor' ? (guardianNameEl?.value || '').trim() : ''
                });

                if (result.blocked) {
                    if (promptEl) promptEl.classList.add('hidden');
                    if (inputsEl) inputsEl.classList.add('hidden');
                    if (submitBtn) submitBtn.classList.add('hidden');
                    setInlineConsentMessage(statusEl, result.message || AGE_BLOCKED_MESSAGE, 'neutral');
                    return;
                }
                if (!result.ok) {
                    setInlineConsentMessage(statusEl, result.message || 'Unable to continue as guest.', 'warning');
                    return;
                }

                try { sessionStorage.setItem('nodal_guest_session', 'true'); } catch {}
                closeGuestAgeGateModal();
                closeFirstLaunchLoginScreen();
                await updateAuthUI().catch(() => {});
            } catch (err) {
                const msg = err?.code === 'auth/too-many-requests'
                    ? 'Too many guest sign-ins from this network right now. Please wait a minute and try again, or sign in with an account.'
                    : (err?.message || formatFirebaseAuthError(err) || 'Unable to continue as guest right now.');
                setInlineConsentMessage(statusEl, msg, 'error');
            } finally {
                isGuestGateInFlight = false;
                if (submitBtn) setButtonLoading(submitBtn, false);
            }
        };
    }
}

function ensureAccountDeletionModalWired() {
    const modal = document.getElementById('account-deletion-action-modal');
    if (!modal || modal.dataset.deletionSheetWired === '1') return;
    modal.dataset.deletionSheetWired = '1';

    const topCloseBtn = document.getElementById('close-account-deletion-modal-btn');
    const footerCloseBtn = document.getElementById('account-deletion-action-close-btn');
    if (topCloseBtn) {
        topCloseBtn.onclick = () => {
            if (!isDeletionActionInFlight) closeAccountDeletionActionModal();
        };
    }
    if (footerCloseBtn) {
        footerCloseBtn.onclick = () => {
            if (!isDeletionActionInFlight) closeAccountDeletionActionModal();
        };
    }

    modal.onclick = (e) => {
        if (!isDeletionActionInFlight && isModalBackdropClick(e, modal)) {
            closeAccountDeletionActionModal();
        }
    };

    attachBottomSheetGestures({
        modalContainer: modal,
        contentEl: modal.lastElementChild,
        backdropEl: modal.firstElementChild,
        canDismiss: () => !isDeletionActionInFlight,
        onClose: () => {
            if (!modal.classList.contains('hidden')) {
                closeAccountDeletionActionModal();
            }
        }
    });
}

let deletionActionVerifySeq = 0;

export function openAccountDeletionActionModal(params = null) {
    if (params && (params.action || params.token)) {
        inMemoryDeletionActionState = {
            action: String(params.action || '').trim().toLowerCase(),
            token: String(params.token || '').trim(),
            completed: false
        };
    }

    const modal = document.getElementById('account-deletion-action-modal');
    if (!modal) return;
    ensureAccountDeletionModalWired();

    const titleEl = document.getElementById('account-deletion-action-title');
    const descEl = document.getElementById('account-deletion-action-desc');
    const statusEl = document.getElementById('account-deletion-action-status');
    const submitBtn = document.getElementById('account-deletion-action-submit-btn');
    const signInBtn = document.getElementById('account-deletion-action-signin-btn');
    const closeBtn = document.getElementById('account-deletion-action-close-btn');
    const iconWrap = document.getElementById('account-deletion-action-icon-wrap');

    const { action, token } = inMemoryDeletionActionState;
    const isValidAction = (action === 'cancel' || action === 'expedite') && Boolean(token);
    const verifySeq = ++deletionActionVerifySeq;

    const showExpiredOrUsedState = (detailMsg = '') => {
        inMemoryDeletionActionState.token = '';
        inMemoryDeletionActionState.completed = true;
        if (titleEl) titleEl.textContent = 'Link Expired or Already Used';
        if (descEl) {
            descEl.textContent = 'This link is past its 30-day expiration date, has already been used, or the account has already been recovered or permanently deleted.';
        }
        if (iconWrap) iconWrap.className = 'w-9 h-9 rounded-lg bg-white/[0.05] border border-white/[0.1] flex items-center justify-center text-rose-400 shrink-0';
        if (submitBtn) submitBtn.classList.add('hidden');
        if (signInBtn) signInBtn.classList.add('hidden');
        if (statusEl) {
            statusEl.textContent = detailMsg || 'If you need help with your account, please close this dialog or contact support.';
            statusEl.className = 'rounded-lg px-3.5 py-3 text-xs sm:text-sm leading-relaxed border bg-rose-500/[0.08] border-rose-500/25 text-rose-200';
        }
    };

    const showExpediteSentState = (detailMsg = '', alreadySent = false) => {
        inMemoryDeletionActionState.token = '';
        inMemoryDeletionActionState.completed = true;
        if (titleEl) titleEl.textContent = 'Deletion Speed-Up Request Sent';
        if (descEl) {
            descEl.textContent = alreadySent
                ? 'Your request to speed up account deletion has already been sent to the Nodal AI team. If you change your mind before it is processed, you can still use the Stop Deletion link in your email.'
                : 'Your speed-up request has been sent to the Nodal AI team. If you change your mind before it is processed, you can still use the Stop Deletion link in your email.';
        }
        if (iconWrap) iconWrap.className = 'w-9 h-9 rounded-lg bg-white/[0.05] border border-white/[0.1] flex items-center justify-center text-emerald-400 shrink-0';
        if (submitBtn) submitBtn.classList.add('hidden');
        if (signInBtn) signInBtn.classList.add('hidden');
        if (closeBtn) closeBtn.textContent = 'Close';
        if (statusEl) {
            statusEl.textContent = detailMsg || (alreadySent
                ? 'Your expedited deletion request has already been sent to the team.'
                : 'Your expedited deletion request has been sent to our team. You can still cancel until the deletion is executed.');
            statusEl.className = 'rounded-lg px-3.5 py-3 text-xs sm:text-sm leading-relaxed border bg-emerald-500/[0.08] border-emerald-500/25 text-emerald-200';
        }
    };

    const showTransientVerifyErrorState = (detailMsg = '') => {
        if (titleEl) titleEl.textContent = 'Unable to Verify Request';
        if (descEl) {
            descEl.textContent = 'We could not verify this deletion action right now. Please try again in a moment.';
        }
        if (iconWrap) iconWrap.className = 'w-9 h-9 rounded-lg bg-white/[0.05] border border-white/[0.1] flex items-center justify-center text-rose-400 shrink-0';
        if (submitBtn) submitBtn.classList.add('hidden');
        if (signInBtn) signInBtn.classList.add('hidden');
        if (statusEl) {
            statusEl.textContent = detailMsg || 'Unable to verify this request right now. Please try again.';
            statusEl.className = 'rounded-lg px-3.5 py-3 text-xs sm:text-sm leading-relaxed border bg-rose-500/[0.08] border-rose-500/25 text-rose-200';
        }
    };

    if (statusEl) {
        statusEl.className = 'hidden rounded-lg px-3.5 py-3 text-xs sm:text-sm leading-relaxed border';
        statusEl.textContent = '';
    }
    if (closeBtn) {
        closeBtn.textContent = 'Close';
    }
    if (signInBtn) {
        signInBtn.classList.add('hidden');
        signInBtn.onclick = async () => {
            closeAccountDeletionActionModal();
            if (isFirstLaunchScreenVisible()) {
                document.getElementById('first-launch-tab-signin')?.click();
                document.getElementById('first-launch-email-input')?.focus();
            } else {
                await openAccountAsModal(true);
            }
        };
    }

    if (!isValidAction) {
        showExpiredOrUsedState('This account deletion action link is missing required verification details or is no longer valid.');
        openModalWithAnimation(modal);
        return;
    }

    // Show brief loading state while pre-checking token validity (read-only)
    if (titleEl) titleEl.textContent = 'Verifying Link...';
    if (descEl) descEl.textContent = 'Checking whether this account deletion link is still active.';
    if (iconWrap) iconWrap.className = 'w-9 h-9 rounded-lg bg-white/[0.05] border border-white/[0.1] flex items-center justify-center text-gray-300 shrink-0';
    if (submitBtn) {
        submitBtn.classList.add('hidden');
        submitBtn.onclick = null;
    }

    openModalWithAnimation(modal);

    (async () => {
        try {
            const verifyRes = await fetch('/api/account/deletion-action', {
                method: 'POST',
                credentials: 'omit',
                headers: {
                    'Content-Type': 'application/json',
                    'x-csrf-token': 'nodal-deletion-request'
                },
                body: JSON.stringify({ action, token, verifyOnly: true })
            });
            const verifyPayload = await verifyRes.json().catch(() => ({}));
            if (verifySeq !== deletionActionVerifySeq) return;
            if (!verifyRes.ok || verifyPayload?.valid === false) {
                if (verifyRes.status === 410 || verifyPayload?.code === 'LINK_INVALID_OR_EXPIRED') {
                    showExpiredOrUsedState(verifyPayload?.error || verifyPayload?.message || 'This link has expired or has already been used.');
                } else {
                    showTransientVerifyErrorState(verifyPayload?.error || verifyPayload?.message);
                }
                return;
            }
            if (action === 'expedite' && verifyPayload?.alreadyExpedited === true) {
                showExpediteSentState(verifyPayload?.message, true);
                return;
            }
        } catch {
            if (verifySeq !== deletionActionVerifySeq) return;
            showTransientVerifyErrorState('Unable to reach the server to verify this link. Please try again.');
            return;
        }

        if (action === 'cancel') {
            if (titleEl) titleEl.textContent = 'Stop Account Deletion';
            if (descEl) descEl.textContent = 'Your account is currently disabled and scheduled for permanent deletion. Confirm below to cancel the 30-day countdown and re-enable your account.';
            if (iconWrap) iconWrap.className = 'w-9 h-9 rounded-lg bg-white/[0.05] border border-white/[0.1] flex items-center justify-center text-gray-200 shrink-0';
            if (submitBtn) {
                submitBtn.className = 'w-full sm:w-auto px-4 py-2.5 rounded-lg text-xs sm:text-sm font-medium text-white bg-blue-600 hover:bg-blue-500 transition-colors cursor-pointer inline-flex items-center justify-center gap-2';
                submitBtn.textContent = 'Cancel Deletion & Re-enable Account';
                submitBtn.disabled = false;
            }
        } else {
            if (titleEl) titleEl.textContent = 'Request Expedited Account Deletion';
            if (descEl) descEl.textContent = 'This notifies the Nodal AI team to permanently delete your account before the 30-day timer ends.';
            if (iconWrap) iconWrap.className = 'w-9 h-9 rounded-lg bg-white/[0.05] border border-white/[0.1] flex items-center justify-center text-amber-400 shrink-0';
            if (submitBtn) {
                submitBtn.className = 'w-full sm:w-auto px-4 py-2.5 rounded-lg text-xs sm:text-sm font-medium text-white bg-red-600 hover:bg-red-500 transition-colors cursor-pointer inline-flex items-center justify-center gap-2';
                submitBtn.textContent = 'Send Speed-Up Request to Team';
                submitBtn.disabled = false;
            }
        }

        if (submitBtn) {
            submitBtn.onclick = async () => {
                const activeToken = inMemoryDeletionActionState.token;
                if (!activeToken || inMemoryDeletionActionState.completed || isDeletionActionInFlight) return;
                isDeletionActionInFlight = true;
                setButtonLoading(submitBtn, true, action === 'cancel' ? 'Re-enabling...' : 'Sending Request...');
                if (statusEl) statusEl.className = 'hidden';

                try {
                    const res = await fetch('/api/account/deletion-action', {
                        method: 'POST',
                        credentials: 'omit',
                        headers: {
                            'Content-Type': 'application/json',
                            'x-csrf-token': 'nodal-deletion-request'
                        },
                        body: JSON.stringify({ action, token: activeToken })
                    });
                    const payload = await res.json().catch(() => ({}));
                    if (!res.ok) {
                        if (res.status === 410 || payload?.code === 'LINK_INVALID_OR_EXPIRED') {
                            showExpiredOrUsedState(payload?.error || payload?.message || 'This link has expired or has already been used.');
                            return;
                        }
                        throw new Error(payload?.message || payload?.error || 'Unable to process this deletion action. Please try again.');
                    }

                    inMemoryDeletionActionState.completed = true;
                    inMemoryDeletionActionState.token = '';
                    submitBtn.classList.add('hidden');

                    if (action === 'cancel') {
                        if (statusEl) {
                            statusEl.textContent = payload?.message || 'Your account deletion has been cancelled and your account has been re-enabled. You can now sign in.';
                            statusEl.className = 'rounded-lg px-3.5 py-3 text-xs sm:text-sm leading-relaxed border bg-emerald-500/[0.08] border-emerald-500/25 text-emerald-200';
                        }
                        if (signInBtn) signInBtn.classList.remove('hidden');
                    } else {
                        showExpediteSentState(payload?.message, Boolean(payload?.alreadyExpedited));
                    }
                } catch (err) {
                    if (statusEl) {
                        statusEl.textContent = err?.message || 'Unable to process this deletion action. Please check your link or try again.';
                        statusEl.className = 'rounded-lg px-3.5 py-3 text-xs sm:text-sm leading-relaxed border bg-rose-500/[0.08] border-rose-500/25 text-rose-200';
                    }
                } finally {
                    isDeletionActionInFlight = false;
                    setButtonLoading(submitBtn, false);
                }
            };
        }
    })();
}

export async function updateAuthUI() {
    try {
        const { provider, user } = await syncActiveProviderState();

        if (provider === 'firebase') {
            const label = user?.displayName || localStorage.getItem('nodal_cached_username') || user?.username || 'Account';
            if (elements.authBtnText) elements.authBtnText.textContent = label;
            if (elements.authBtn) {
                elements.authBtn.classList.remove('bg-blue-600');
                elements.authBtn.classList.add('bg-green-700');
            }

            if (isAppOnline()) {
                try {
                    await syncHistoryWithCloud();
                } catch (err) {
                    console.warn("syncHistoryWithCloud failed inside updateAuthUI:", err);
                }
                try {
                    await loadGenerationCooldownState();
                } catch (err) {
                    console.warn("loadGenerationCooldownState failed inside updateAuthUI:", err);
                }
            } else {
                setSyncing('offline');
            }
        } else {
            state.serverQuota = null;
            state.lastStorageBreakdown = null;
            state.cloudHistoryPaging = { cursor: null, hasMore: false, loadedCount: 0, loadingMore: false, fullLoaded: false };
            if (elements.authBtnText) elements.authBtnText.textContent = 'Sign In';
            if (elements.authBtn) {
                elements.authBtn.classList.remove('bg-green-700');
                elements.authBtn.classList.add('bg-blue-600');
            }
            setSyncing('offline');
            if (isAppOnline()) {
                loadGenerationCooldownState().catch(() => {});
            }
        }
    } catch (err) {
        console.error("Error during auth UI check:", err);
        if (elements.authBtnText) elements.authBtnText.textContent = 'Account';
        setSyncing('offline');
    }

    // Keep downloads, history, and Home updated when auth resolves (including offline startup hydration)
    try {
        refreshHistory();
        const activeView = getActiveViewId();
        if (activeView === 'downloads' || window.location.hash === '#downloads') {
            const { renderDownloadsView } = await import('../quiz/quizOffline.js');
            renderDownloadsView(false);
        } else if (activeView === 'history-fullscreen' || window.location.hash === '#history') {
            const { showAllHistoryFullScreen } = await import('../quiz/quizHistory.js');
            showAllHistoryFullScreen(false, { resetPagination: false });
        }
    } catch (e) {}
    try {
        refreshCloudStorageQuotaUI();
    } catch {}
    try {
        window.dispatchEvent(new CustomEvent('nodal:auth-changed'));
    } catch {}
}

export function clearAllAuthInputs() {
    const ids = [
        'firebase-email-input',
        'firebase-password-input',
        'firebase-confirm-password-input',
        'firebase-username-input',
        'firebase-display-name-input',
        'firebase-birth-month-input',
        'firebase-birth-year-input',
        'firebase-guardian-email-input',
        'first-launch-email-input',
        'first-launch-password-input',
        'first-launch-confirm-password-input',
        'first-launch-username-input',
        'first-launch-display-name-input',
        'first-launch-birth-month-input',
        'first-launch-birth-year-input',
        'first-launch-guardian-email-input'
    ];
    ids.forEach((id) => {
        const input = document.getElementById(id);
        if (input) input.value = '';
    });
    document.getElementById('firebase-guardian-email-group')?.classList.add('hidden');
    document.getElementById('first-launch-guardian-email-group')?.classList.add('hidden');
    const pwdTargets = [
        'firebase-password-input',
        'firebase-confirm-password-input',
        'first-launch-password-input',
        'first-launch-confirm-password-input'
    ];
    pwdTargets.forEach((targetId) => {
        const inputEl = document.getElementById(targetId);
        if (inputEl) inputEl.type = 'password';
        const toggleBtn = document.querySelector(`.password-toggle-btn[data-password-target="${targetId}"]`);
        if (toggleBtn) {
            toggleBtn.setAttribute('aria-pressed', 'false');
            toggleBtn.setAttribute('aria-label', 'Show password');
            toggleBtn.querySelector('.icon-eye-open')?.classList.remove('hidden');
            toggleBtn.querySelector('.icon-eye-off')?.classList.add('hidden');
        }
    });
}

export function syncSharedSocialAuthContainer(screen = 'account') {
    const sharedContainer = document.getElementById('shared-social-auth-container');
    const guestContainer = document.getElementById('first-launch-guest-container');
    const firstLaunchSlot = document.getElementById('first-launch-social-auth-slot');
    const accountSlot = document.getElementById('account-social-auth-slot');

    if (!sharedContainer) return;

    if (screen === 'first-launch') {
        if (guestContainer) guestContainer.classList.remove('hidden');
        if (firstLaunchSlot && sharedContainer.parentElement !== firstLaunchSlot) {
            firstLaunchSlot.appendChild(sharedContainer);
        }
    } else {
        if (guestContainer) guestContainer.classList.add('hidden');
        if (accountSlot && sharedContainer.parentElement !== accountSlot) {
            accountSlot.appendChild(sharedContainer);
        }
    }
}

export function syncLegacyMigrationState(visible) {
    const accountLegacy = document.getElementById('legacy-account-migration-section');
    const firstLaunchLegacy = document.getElementById('first-launch-legacy-migration-section');
    const isVisible = typeof visible === 'boolean'
        ? visible
        : (accountLegacy ? !accountLegacy.classList.contains('hidden') : true);

    if (accountLegacy) accountLegacy.classList.toggle('hidden', !isVisible);
    if (firstLaunchLegacy) firstLaunchLegacy.classList.toggle('hidden', !isVisible);
}

export function isFirstLaunchScreenVisible() {
    const screen = document.getElementById('firstLaunchAuthScreen');
    return Boolean(screen && !screen.classList.contains('hidden'));
}

export async function openFirstLaunchLoginScreen() {
    if (sessionStorage.getItem('nodal_guest_session') === 'true' || isAnyCloudAccountSignedIn()) {
        const screen = document.getElementById('firstLaunchAuthScreen');
        if (screen) screen.classList.add('hidden');
        return;
    }
    const screen = document.getElementById('firstLaunchAuthScreen');
    if (!screen) return;

    deferTutorialPromptIfOpen();
    syncSharedSocialAuthContainer('first-launch');
    syncLegacyMigrationState();

    screen.classList.remove('hidden');
}

export function closeFirstLaunchLoginScreen() {
    const screen = document.getElementById('firstLaunchAuthScreen');
    const wasVisible = Boolean(screen && !screen.classList.contains('hidden'));
    if (screen) screen.classList.add('hidden');

    syncSharedSocialAuthContainer('account');

    if (wasVisible) {
        try {
            window.dispatchEvent(new CustomEvent('nodal:first-launch-dismissed'));
        } catch {}
    }
}

export async function openAccountAsModal(pushHash = true) {
    if (!elements.accountModalOverlay || !elements.accountCard) return;
    if (!await confirmLeaveCustomizeIfActive()) return;

    syncSharedSocialAuthContainer('account');
    const advancedOptions = document.getElementById('account-advanced-options-logged-out');
    if (advancedOptions) advancedOptions.classList.remove('hidden');

    // Show the small title card header when operating inside the floating overlay
    const cardHeader = document.getElementById('account-card-header');
    if (cardHeader) cardHeader.classList.remove('hidden');

    elements.accountModalOverlay.appendChild(elements.accountCard);

    // Reset scroll position to top only when opening fresh modal (pushHash === true)
    if (pushHash) {
        const loggedIn = document.getElementById('account-logged-in-content');
        const loggedOut = document.getElementById('account-logged-out-content');
        if (loggedIn) loggedIn.scrollTop = 0;
        if (loggedOut) loggedOut.scrollTop = 0;
    }

    openModalWithAnimation(elements.accountModalOverlay);
    if (pushHash) {
        pushSubState('#account-modal', { view: getActiveViewId() });
    } else {
        state.activeSubState = '#account-modal';
        state.authorizedSubStates = state.authorizedSubStates || new Set();
        state.authorizedSubStates.add('#account-modal');
    }
    await populateAccountData({ progressive: true });
}

// Function for Nav Bar buttons (Shows as Full Page Dashboard)
export async function openAccountAsView(pushHash = true) {
    if (!await confirmLeaveCustomizeIfActive()) return;

    syncSharedSocialAuthContainer('account');
    const advancedOptions = document.getElementById('account-advanced-options-logged-out');
    if (advancedOptions) advancedOptions.classList.remove('hidden');

    // Hide the card header to prevent duplicate title layouts with the sticky header navbar
    const cardHeader = document.getElementById('account-card-header');
    if (cardHeader) cardHeader.classList.add('hidden');

    elements.accountViewContainer.appendChild(elements.accountCard);
    showView('account', pushHash);
    await populateAccountData({ progressive: true });
}

export function canShowChangePasswordForAccount(provider, activeUser) {
    return Boolean(
        provider === 'firebase' &&
        activeUser &&
        activeUser.provider === 'firebase' &&
        !activeUser.isAnonymous &&
        activeUser.hasPasswordProvider === true
    );
}

export function canShowAddPasswordForAccount(provider, activeUser) {
    const hasOAuth = Boolean(
        activeUser?.hasAnyOAuthProvider ||
        activeUser?.hasGoogleProvider ||
        activeUser?.hasGithubProvider ||
        activeUser?.hasMicrosoftProvider
    );
    return Boolean(
        provider === 'firebase' &&
        activeUser &&
        activeUser.provider === 'firebase' &&
        !activeUser.isAnonymous &&
        activeUser.hasPasswordProvider !== true &&
        hasOAuth &&
        Boolean(activeUser.email)
    );
}

const OAUTH_UI_PROVIDERS = [
    {
        key: 'google',
        label: 'Google',
        hasFlag: 'hasGoogleProvider',
        emailField: 'googleEmail',
        rowId: 'account-google-row',
        statusId: 'account-google-status',
        linkBtnId: 'link-google-btn',
        unlinkBtnId: 'unlink-google-btn'
    },
    {
        key: 'github',
        label: 'GitHub',
        hasFlag: 'hasGithubProvider',
        emailField: 'githubEmail',
        rowId: 'account-github-row',
        statusId: 'account-github-status',
        linkBtnId: 'link-github-btn',
        unlinkBtnId: 'unlink-github-btn'
    },
    {
        key: 'microsoft',
        label: 'Microsoft',
        hasFlag: 'hasMicrosoftProvider',
        emailField: 'microsoftEmail',
        rowId: 'account-microsoft-row',
        statusId: 'account-microsoft-status',
        linkBtnId: 'link-microsoft-btn',
        unlinkBtnId: 'unlink-microsoft-btn'
    }
];

function getOAuthUiMeta(providerKey) {
    return OAUTH_UI_PROVIDERS.find((p) => p.key === String(providerKey || '').toLowerCase()) || null;
}

export function getLinkedProviderCount(activeUser) {
    if (!activeUser) return 0;
    let count = 0;
    if (activeUser.hasPasswordProvider) count++;
    if (activeUser.hasGoogleProvider) count++;
    if (activeUser.hasGithubProvider) count++;
    if (activeUser.hasMicrosoftProvider) count++;
    return count;
}

export function canLinkOAuthProviderForAccount(provider, activeUser, providerKey) {
    const meta = getOAuthUiMeta(providerKey);
    if (!meta) return false;
    return Boolean(
        provider === 'firebase' &&
        activeUser &&
        activeUser.provider === 'firebase' &&
        !activeUser.isAnonymous &&
        !activeUser[meta.hasFlag]
    );
}

export function canUnlinkOAuthProviderForAccount(provider, activeUser, providerKey) {
    const meta = getOAuthUiMeta(providerKey);
    if (!meta) return false;
    return Boolean(
        provider === 'firebase' &&
        activeUser &&
        activeUser.provider === 'firebase' &&
        !activeUser.isAnonymous &&
        Boolean(activeUser[meta.hasFlag]) &&
        getLinkedProviderCount(activeUser) >= 2
    );
}

export function canLinkGoogleForAccount(provider, activeUser) {
    return canLinkOAuthProviderForAccount(provider, activeUser, 'google');
}

export function canUnlinkGoogleForAccount(provider, activeUser) {
    return canUnlinkOAuthProviderForAccount(provider, activeUser, 'google');
}

export function canShowGoogleLinkRowForAccount(provider, activeUser) {
    return Boolean(
        provider === 'firebase' &&
        activeUser &&
        activeUser.provider === 'firebase' &&
        !activeUser.isAnonymous &&
        (activeUser.hasPasswordProvider === true ||
         activeUser.hasGoogleProvider === true ||
         activeUser.hasGithubProvider === true ||
         activeUser.hasMicrosoftProvider === true)
    );
}

function setAccountGoogleLinkUiState(provider, activeUser = null) {
    const showSection = canShowGoogleLinkRowForAccount(provider, activeUser);
    const section = document.getElementById('account-connected-providers-section');
    const hintEl = document.getElementById('account-google-hint');
    const online = isAppOnline();

    if (section) {
        section.hidden = !showSection;
        section.classList.toggle('hidden', !showSection);
        section.style.display = showSection ? '' : 'none';
    }

    for (const meta of OAUTH_UI_PROVIDERS) {
        const isLinked = Boolean(showSection && activeUser?.[meta.hasFlag]);
        const canLink = canLinkOAuthProviderForAccount(provider, activeUser, meta.key);
        const canUnlink = canUnlinkOAuthProviderForAccount(provider, activeUser, meta.key);

        const row = document.getElementById(meta.rowId);
        const statusEl = document.getElementById(meta.statusId);
        const linkBtn = document.getElementById(meta.linkBtnId);
        const unlinkBtn = document.getElementById(meta.unlinkBtnId);

        if (row) {
            row.hidden = !showSection;
            row.classList.toggle('hidden', !showSection);
            row.style.display = showSection ? '' : 'none';
        }
        if (statusEl) {
            if (!showSection || !isLinked) {
                statusEl.textContent = 'Not connected';
                statusEl.classList.remove('text-emerald-300', 'text-gray-300', 'font-mono', 'italic');
                statusEl.classList.add('text-gray-400');
            } else {
                statusEl.textContent = activeUser?.[meta.emailField] || activeUser?.email || 'Connected';
                statusEl.classList.remove('text-gray-400', 'italic', 'text-emerald-300');
                statusEl.classList.add('text-gray-300', 'font-mono');
            }
        }
        if (linkBtn) {
            linkBtn.hidden = !canLink;
            linkBtn.classList.toggle('hidden', !canLink);
            linkBtn.classList.toggle('inline-flex', canLink);
            linkBtn.style.display = canLink ? '' : 'none';
            if (online) {
                linkBtn.removeAttribute('aria-disabled');
                linkBtn.classList.remove('opacity-50', 'cursor-not-allowed');
                linkBtn.classList.add('cursor-pointer');
                linkBtn.title = `Link ${meta.label} Account`;
            } else {
                linkBtn.setAttribute('aria-disabled', 'true');
                linkBtn.classList.add('opacity-50', 'cursor-not-allowed');
                linkBtn.classList.remove('cursor-pointer');
                linkBtn.title = `Link ${meta.label} Account (Requires internet connection)`;
            }
        }
        if (unlinkBtn) {
            unlinkBtn.hidden = !canUnlink;
            unlinkBtn.classList.toggle('hidden', !canUnlink);
            unlinkBtn.classList.toggle('inline-flex', canUnlink);
            unlinkBtn.style.display = canUnlink ? '' : 'none';
            if (online) {
                unlinkBtn.removeAttribute('aria-disabled');
                unlinkBtn.classList.remove('opacity-50', 'cursor-not-allowed');
                unlinkBtn.classList.add('cursor-pointer');
                unlinkBtn.title = `Unlink ${meta.label} Account`;
            } else {
                unlinkBtn.setAttribute('aria-disabled', 'true');
                unlinkBtn.classList.add('opacity-50', 'cursor-not-allowed');
                unlinkBtn.classList.remove('cursor-pointer');
                unlinkBtn.title = `Unlink ${meta.label} Account (Requires internet connection)`;
            }
        }
    }

    if (hintEl) {
        let hintText = '';
        if (showSection) {
            const linkedCount = getLinkedProviderCount(activeUser);
            if (!online) {
                hintText = 'Internet connection required to link or unlink connected sign-in accounts.';
            } else if (linkedCount < 2 && !activeUser?.hasPasswordProvider) {
                hintText = 'Add a password above or link another provider before unlinking your only sign-in method.';
            } else {
                hintText = 'Link or unlink sign-in providers anytime. At least one sign-in method must stay active.';
            }
        }
        const showHint = Boolean(hintText);
        hintEl.textContent = hintText;
        hintEl.hidden = !showHint;
        hintEl.classList.toggle('hidden', !showHint);
        hintEl.style.display = showHint ? '' : 'none';
    }
}

function setAccountPasswordUiState(mode, activeUser = null) {
    const showRow = mode === 'change' || mode === 'add';
    const showChange = mode === 'change';
    const showAdd = mode === 'add';
    const accountPasswordRow = document.getElementById('account-password-row');
    const passwordStatus = document.getElementById('account-password-status');
    const changePasswordBtn = document.getElementById('change-password-btn');
    const addPasswordBtn = document.getElementById('add-password-btn');
    const passwordHint = document.getElementById('account-password-hint');
    const changePasswordModal = document.getElementById('change-password-modal');
    const addPasswordModal = document.getElementById('add-password-modal');

    if (accountPasswordRow) {
        accountPasswordRow.hidden = !showRow;
        accountPasswordRow.classList.toggle('hidden', !showRow);
        accountPasswordRow.style.display = showRow ? '' : 'none';
    }
    if (passwordStatus) {
        if (showAdd) {
            passwordStatus.textContent = 'Not set (connected sign-in)';
            passwordStatus.classList.remove('text-gray-300', 'font-mono', 'italic');
            passwordStatus.classList.add('text-gray-400');
        } else {
            passwordStatus.textContent = '••••••••••••';
            passwordStatus.classList.remove('text-gray-400', 'italic');
            passwordStatus.classList.add('text-gray-300', 'font-mono');
        }
    }
    const online = isAppOnline();
    if (changePasswordBtn) {
        changePasswordBtn.hidden = !showChange;
        changePasswordBtn.classList.toggle('hidden', !showChange);
        changePasswordBtn.classList.toggle('inline-flex', showChange);
        changePasswordBtn.style.display = showChange ? '' : 'none';
        changePasswordBtn.classList.toggle('opacity-60', !online);
    }
    if (addPasswordBtn) {
        addPasswordBtn.hidden = !showAdd;
        addPasswordBtn.classList.toggle('hidden', !showAdd);
        addPasswordBtn.classList.toggle('inline-flex', showAdd);
        addPasswordBtn.style.display = showAdd ? '' : 'none';
        addPasswordBtn.classList.toggle('opacity-60', !online);
    }
    if (passwordHint) {
        let hintText = '';
        const hasAnyOAuth = Boolean(
            activeUser?.hasAnyOAuthProvider ||
            activeUser?.hasGoogleProvider ||
            activeUser?.hasGithubProvider ||
            activeUser?.hasMicrosoftProvider
        );
        if (showAdd) {
            hintText = 'Add a password so you can also sign in with your email & password.';
        } else if (showChange && hasAnyOAuth) {
            hintText = 'You can sign in with your connected account(s) or with your email & password.';
        }
        const showHint = Boolean(hintText);
        passwordHint.textContent = hintText;
        passwordHint.hidden = !showHint;
        passwordHint.classList.toggle('hidden', !showHint);
        passwordHint.style.display = showHint ? '' : 'none';
    }
    if (!showChange && changePasswordModal) {
        changePasswordModal.classList.add('hidden');
    }
    if (!showAdd && addPasswordModal) {
        addPasswordModal.classList.add('hidden');
    }
}

function syncAccountProBadge(forceState = null) {
    const pageProBadge = document.getElementById('account-pro-badge');
    const modalProBadge = document.getElementById('account-modal-pro-badge');
    const headerSpacer = document.getElementById('account-header-spacer');
    let isPro = false;
    if (typeof forceState === 'boolean') {
        isPro = forceState;
    } else {
        const provider = getActiveAuthProvider();
        const user = state.currentUser;
        const isGuest = provider === 'guest' || !user || Boolean(user.isAnonymous);
        const plan = String(user?.plan || '').trim().toLowerCase();
        const serverTier = String(state.serverQuota?.tier || '').trim().toLowerCase();
        isPro = !isGuest && (plan === 'pro' || serverTier === 'pro');
    }
    if (pageProBadge) pageProBadge.classList.toggle('hidden', !isPro);
    if (modalProBadge) modalProBadge.classList.toggle('hidden', !isPro);
    if (headerSpacer) headerSpacer.classList.toggle('hidden', isPro);
}

function applyFirebaseImmediateProfileUI(activeUser) {
    const changeEmailBtn = document.getElementById('change-email-btn');
    const googleEmailNote = document.getElementById('firebase-google-email-note');
    const unverifiedBanner = document.getElementById('firebase-unverified-banner');
    const usernameLabel = document.getElementById('modal-username-label');
    const firebaseEditUsernameBtn = document.getElementById('firebase-edit-username-btn');
    const storageTitle = document.getElementById('modal-storage-title');

    const hasPassword = Boolean(activeUser?.hasPasswordProvider);
    const canChangePassword = canShowChangePasswordForAccount('firebase', activeUser);
    const canAddPassword = canShowAddPasswordForAccount('firebase', activeUser);
    const passwordUiMode = canChangePassword ? 'change' : (canAddPassword ? 'add' : 'none');
    const online = isAppOnline();
    if (changeEmailBtn) {
        changeEmailBtn.classList.toggle('hidden', !hasPassword);
        changeEmailBtn.classList.toggle('opacity-60', !online);
    }
    setAccountPasswordUiState(passwordUiMode, activeUser);
    setAccountGoogleLinkUiState('firebase', activeUser);
    if (googleEmailNote) {
        googleEmailNote.classList.toggle('hidden', hasPassword);
        if (!hasPassword) {
            const connectedLabels = OAUTH_UI_PROVIDERS
                .filter((p) => Boolean(activeUser?.[p.hasFlag]))
                .map((p) => p.label);
            googleEmailNote.textContent = connectedLabels.length === 1
                ? `Managed by ${connectedLabels[0]}`
                : 'Managed by provider';
        }
    }
    if (unverifiedBanner) {
        unverifiedBanner.classList.toggle('hidden', Boolean(activeUser?.emailVerified) || !hasPassword);
    }
    const immediatePlan = String(activeUser?.plan || '').trim().toLowerCase();
    syncAccountProBadge(!activeUser?.isAnonymous && immediatePlan === 'pro');
    if (usernameLabel) usernameLabel.textContent = 'Username';
    if (firebaseEditUsernameBtn) {
        firebaseEditUsernameBtn.classList.remove('hidden');
        firebaseEditUsernameBtn.classList.toggle('opacity-60', !online);
    }
    const changeAccountNameBtn = document.getElementById('change-account-name-btn');
    if (changeAccountNameBtn) {
        changeAccountNameBtn.classList.remove('hidden');
        changeAccountNameBtn.classList.toggle('opacity-60', !online);
    }
    if (storageTitle) storageTitle.textContent = 'Cloud Storage Quota';

    const displayName = activeUser?.displayName || localStorage.getItem('nodal_cached_username') || 'Nodal User';
    const usernameDisplay = activeUser?.username ? `@${activeUser.username}` : 'Not set';
    const uid = activeUser?.uid || 'Unavailable';
    const email = activeUser?.email || 'Unavailable';

    const modalDisplayNameEl = document.getElementById('modal-display-name');
    if (modalDisplayNameEl) modalDisplayNameEl.textContent = displayName;
    if (elements.modalUsername) elements.modalUsername.textContent = usernameDisplay;
    if (document.getElementById('modal-account-id')) document.getElementById('modal-account-id').textContent = uid;
    const emailEl = document.getElementById('modal-email');
    if (emailEl) {
        emailEl.textContent = email;
        emailEl.onclick = null;
    }
    if (document.getElementById('display-name-input')) document.getElementById('display-name-input').value = displayName;
    if (elements.authBtnText) elements.authBtnText.textContent = displayName || activeUser?.username || (isAppOnline() ? 'Account' : 'Account (Offline)');
}

export async function populateAccountData({ progressive = false } = {}) {
    const reqId = ++accountPopulateSeq;
    const accountSkeleton = document.getElementById('account-loading-skeleton');
    const loggedInContent = document.getElementById('account-logged-in-content');
    const loggedOutContent = document.getElementById('account-logged-out-content');
    const legacySection = document.getElementById('legacy-account-migration-section');
    const authCardBody = document.getElementById('firebase-auth-card-body');
    const verifyEmailSection = document.getElementById('firebase-verify-email-section');
    const guardianPendingSection = document.getElementById('firebase-guardian-pending-section');
    const verifyEmailTarget = document.getElementById('firebase-verify-email-target');
    const changeEmailBtn = document.getElementById('change-email-btn');
    const googleEmailNote = document.getElementById('firebase-google-email-note');
    const unverifiedBanner = document.getElementById('firebase-unverified-banner');
    const usernameLabel = document.getElementById('modal-username-label');
    const firebaseEditUsernameBtn = document.getElementById('firebase-edit-username-btn');
    const storageTitle = document.getElementById('modal-storage-title');

    const accountCard = document.getElementById('account-card') || (typeof elements !== 'undefined' ? elements.accountCard : null);

    setAccountCardSkeleton('storage', false);
    setAccountCardSkeleton('cooldown', false);

    // Non-progressive loads (login/signup/OAuth/logout) use atomic full-card skeleton until auth+cloud complete
    if (!progressive) {
        syncAccountProBadge(false);
        if (accountSkeleton) {
            accountSkeleton.classList.remove('hidden');
        }
        if (loggedInContent) loggedInContent.classList.add('hidden');
        if (loggedOutContent) loggedOutContent.classList.add('hidden');
        if (accountCard) {
            accountCard.setAttribute('data-loading', 'true');
            accountCard.setAttribute('aria-busy', 'true');
            accountCard.classList.remove('account-card-compact');
            accountCard.classList.add('account-card-wide');
        }
    }

    const revealPanelAtomically = (mode) => {
        if (reqId !== accountPopulateSeq) return false;
        const wasSkeletonVisible = Boolean(
            (accountCard && accountCard.getAttribute('data-loading') === 'true') ||
            (accountSkeleton && !accountSkeleton.classList.contains('hidden'))
        );
        const animateRevealEl = (targetEl) => {
            if (!wasSkeletonVisible || !targetEl) return;
            targetEl.classList.remove('nodal-lazy-reveal');
            void targetEl.offsetWidth;
            targetEl.classList.add('nodal-lazy-reveal');
            if (targetEl._lazyRevealTimer) clearTimeout(targetEl._lazyRevealTimer);
            targetEl._lazyRevealTimer = setTimeout(() => {
                targetEl._lazyRevealTimer = null;
                targetEl.classList.remove('nodal-lazy-reveal');
            }, 260);
        };
        if (accountCard) {
            accountCard.setAttribute('data-loading', 'false');
            accountCard.setAttribute('aria-busy', 'false');
        }
        if (accountSkeleton) accountSkeleton.classList.add('hidden');
        if (mode === 'logged-in') {
            if (loggedInContent) {
                loggedInContent.classList.remove('hidden');
                animateRevealEl(loggedInContent);
            }
            if (loggedOutContent) loggedOutContent.classList.add('hidden');
            if (authCardBody) authCardBody.classList.remove('hidden');
            if (verifyEmailSection) verifyEmailSection.classList.add('hidden');
            if (guardianPendingSection) guardianPendingSection.classList.add('hidden');
            if (accountCard) {
                accountCard.classList.remove('account-card-compact');
                accountCard.classList.add('account-card-wide');
            }
        } else if (mode === 'verify-email') {
            syncAccountProBadge(false);
            if (loggedInContent) loggedInContent.classList.add('hidden');
            if (loggedOutContent) {
                loggedOutContent.classList.remove('hidden');
                animateRevealEl(loggedOutContent);
            }
            if (authCardBody) authCardBody.classList.add('hidden');
            if (verifyEmailSection) verifyEmailSection.classList.remove('hidden');
            if (guardianPendingSection) guardianPendingSection.classList.add('hidden');
            if (legacySection) legacySection.classList.add('hidden');
            if (accountCard) {
                accountCard.classList.remove('account-card-wide');
                accountCard.classList.add('account-card-compact');
            }
        } else if (mode === 'guardian-pending') {
            syncAccountProBadge(false);
            if (loggedInContent) loggedInContent.classList.add('hidden');
            if (loggedOutContent) {
                loggedOutContent.classList.remove('hidden');
                animateRevealEl(loggedOutContent);
            }
            if (authCardBody) authCardBody.classList.add('hidden');
            if (verifyEmailSection) verifyEmailSection.classList.add('hidden');
            if (guardianPendingSection) guardianPendingSection.classList.remove('hidden');
            if (legacySection) legacySection.classList.add('hidden');
            if (accountCard) {
                accountCard.classList.remove('account-card-wide');
                accountCard.classList.add('account-card-compact');
            }
        } else {
            syncAccountProBadge(false);
            if (loggedInContent) loggedInContent.classList.add('hidden');
            if (loggedOutContent) {
                loggedOutContent.classList.remove('hidden');
                animateRevealEl(loggedOutContent);
            }
            if (authCardBody) authCardBody.classList.remove('hidden');
            if (verifyEmailSection) verifyEmailSection.classList.add('hidden');
            if (guardianPendingSection) guardianPendingSection.classList.add('hidden');
            if (accountCard) {
                accountCard.classList.remove('account-card-wide');
                accountCard.classList.add('account-card-compact');
            }
        }
        return true;
    };

    if (state.initialAuthBootstrapPromise && !state.isInitialAuthHydrated) {
        if (accountCard) {
            accountCard.setAttribute('data-loading', 'true');
            accountCard.setAttribute('aria-busy', 'true');
            accountCard.classList.remove('account-card-compact');
            accountCard.classList.add('account-card-wide');
        }
        if (accountSkeleton) accountSkeleton.classList.remove('hidden');
        if (loggedInContent) loggedInContent.classList.add('hidden');
        if (loggedOutContent) loggedOutContent.classList.add('hidden');
        await withTimeout(state.initialAuthBootstrapPromise, LAZY_LOAD_TIMEOUT_MS, 'firebase', { reportFailure: true }).catch(() => null);
        if (reqId !== accountPopulateSeq) return;
    }

    setAccountPasswordUiState('none');
    setAccountGoogleLinkUiState('guest', null);

    if (legacySection) {
        const isSignUpTabActive = document.getElementById('firebase-tab-signup')?.getAttribute('aria-selected') === 'true';
        const showLegacy = !isSignUpTabActive;
        legacySection.classList.toggle('hidden', !showLegacy);
    }

    const rm = isReduceMotionActive();
    syncReduceMotionCheckboxes(rm);
    const rt = isReduceTransparencyActive();
    syncReduceTransparencyCheckboxes(rt);

    // Progressive Navigation Mode: show known local profile immediately while async quota/cloud cards show per-card skeletons
    if (progressive) {
        const quickProvider = getActiveAuthProvider();
        const quickUser = state.currentUser;

        if (quickProvider === 'firebase' && quickUser && !(state.pendingEmailVerification && !quickUser.emailVerified)) {
            applyFirebaseImmediateProfileUI(quickUser);
            const immediateCachedConsent = readCachedAgeVerification(quickUser?.uid) || lastAgeConsentState;
            renderAccountAgeConsentCard(immediateCachedConsent);
            if (document.getElementById('modal-storage-panel')) {
                document.getElementById('modal-storage-panel').classList.remove('hidden');
            }
            if (modalCooldownPanel) {
                modalCooldownPanel.classList.remove('hidden');
            }
            if (!revealPanelAtomically('logged-in')) return;

            if (isAppOnline()) {
                setAccountCardSkeleton('storage', true);
                setAccountCardSkeleton('cooldown', true);
                try {
                    const syncProfilePromise = syncActiveProviderState().then(({ provider: freshProv, user: freshUser }) => {
                        if (reqId !== accountPopulateSeq) return null;
                        if (freshProv === 'guest') {
                            state.pendingEmailVerification = null;
                            setAccountPasswordUiState('none');
                            setAccountGoogleLinkUiState('guest', null);
                            revealPanelAtomically('logged-out');
                            return null;
                        }
                        if (freshProv === 'firebase' && freshUser) {
                            applyFirebaseImmediateProfileUI(freshUser);
                        }
                        return freshUser;
                    }).catch(() => quickUser);

                    const quotaPromise = fetchServerQuotaStatus({ reconcile: false })
                        .catch(() => null)
                        .finally(async () => {
                            if (reqId !== accountPopulateSeq) return;
                            syncAccountProBadge();
                            refreshCloudStorageQuotaUI({ providerLabel: 'Nodal Cloud' });
                            setAccountCardSkeleton('storage', false);
                            await refreshCooldownPanel({ skipFetch: true }).catch(() => {});
                            if (reqId === accountPopulateSeq) {
                                setAccountCardSkeleton('cooldown', false);
                            }
                        });

                    const consentPromise = (async () => {
                        try {
                            const verification = await getAgeVerificationState({ forceRefresh: false });
                            if (reqId === accountPopulateSeq) {
                                renderAccountAgeConsentCard(verification);
                            }
                        } catch {}
                    })();

                    await withTimeout(
                        Promise.all([syncProfilePromise, quotaPromise, consentPromise]),
                        LAZY_LOAD_TIMEOUT_MS,
                        'firebase',
                        { reportFailure: true }
                    ).catch((err) => {
                        if (isLikelyNetworkError(err)) {
                            reportNetworkFailure('firebase', 'account_load_timeout');
                        }
                    });
                } finally {
                    if (reqId === accountPopulateSeq) {
                        if (!isAppOnline()) {
                            refreshCloudStorageQuotaUI({ providerLabel: 'Nodal Cloud', isOffline: true });
                            await refreshCooldownPanel({ skipFetch: true }).catch(() => {});
                        }
                        setAccountCardSkeleton('storage', false);
                        setAccountCardSkeleton('cooldown', false);
                    }
                }
            } else {
                refreshCloudStorageQuotaUI({ providerLabel: 'Nodal Cloud', isOffline: true });
                await refreshCooldownPanel({ skipFetch: true }).catch(() => {});
                // Hydrate verified status offline from cached Firebase JWT claims / localStorage without network calls
                getAgeVerificationState({ forceRefresh: false }).then((verification) => {
                    if (reqId !== accountPopulateSeq) return;
                    if (verification && (verification.ageVerified || verification.status !== 'unverified')) {
                        renderAccountAgeConsentCard(verification);
                    }
                }).catch(() => {});
            }
            if (reqId !== accountPopulateSeq) return;
            try { window.dispatchEvent(new CustomEvent('nodal:auth-changed')); } catch {}
            return;
        }
    }

    const { provider, user: activeUser } = await syncActiveProviderState();
    if (reqId !== accountPopulateSeq) return;

    // Post-signup Guardian Approval pending card (shown when a 13-17 account awaits parent approval)
    if (provider === 'firebase' && state.pendingGuardianApproval) {
        const pendingTargetEl = document.getElementById('firebase-guardian-pending-target');
        const pendingFeedbackEl = document.getElementById('firebase-guardian-pending-feedback');
        if (pendingTargetEl) {
            pendingTargetEl.textContent = state.pendingGuardianApproval.guardianEmail || '---';
        }
        if (state.pendingGuardianApproval.emailWarning && pendingFeedbackEl) {
            setInlineConsentMessage(pendingFeedbackEl, state.pendingGuardianApproval.emailWarning, 'warning');
        }
        if (!revealPanelAtomically('guardian-pending')) return;
        try { window.dispatchEvent(new CustomEvent('nodal:auth-changed')); } catch {}
        return;
    }

    // Post-signup verification step keeps user inside compact verification panel until verified or reset
    if (provider === 'firebase' && state.pendingEmailVerification && !activeUser?.emailVerified) {
        setAccountPasswordUiState('none');
        setAccountGoogleLinkUiState('guest', null);
        if (verifyEmailTarget) {
            verifyEmailTarget.textContent = activeUser?.email || state.pendingEmailVerification.email || '---';
        }
        if (!revealPanelAtomically('verify-email')) return;
        try { window.dispatchEvent(new CustomEvent('nodal:auth-changed')); } catch {}
        return;
    }

    if (provider === 'guest') {
        syncAccountProBadge(false);
        state.pendingEmailVerification = null;
        setAccountPasswordUiState('none');
        setAccountGoogleLinkUiState('guest', null);
        if (changeEmailBtn) changeEmailBtn.classList.add('hidden');
        if (firebaseEditUsernameBtn) firebaseEditUsernameBtn.classList.add('hidden');
        if (googleEmailNote) googleEmailNote.classList.add('hidden');
        if (unverifiedBanner) unverifiedBanner.classList.add('hidden');
        if (!revealPanelAtomically('logged-out')) return;
        try { window.dispatchEvent(new CustomEvent('nodal:auth-changed')); } catch {}
        return;
    }

    if (provider === 'firebase') {
        if (activeUser?.emailVerified) {
            state.pendingEmailVerification = null;
        }
        applyFirebaseImmediateProfileUI(activeUser);
        try {
            if (isAppOnline()) {
                await withTimeout(
                    fetchServerQuotaStatus({ reconcile: false }),
                    LAZY_LOAD_TIMEOUT_MS,
                    'firebase',
                    { reportFailure: true }
                ).catch(() => null);
            }
            syncAccountProBadge();
            refreshCloudStorageQuotaUI({ providerLabel: 'Nodal Cloud', isOffline: !isAppOnline() });

            try {
                const verification = await withTimeout(
                    getAgeVerificationState({ forceRefresh: false }),
                    LAZY_LOAD_TIMEOUT_MS,
                    'firebase',
                    { reportFailure: true }
                );
                if (verification && (verification.ageVerified || verification.status !== 'unverified' || isAppOnline())) {
                    renderAccountAgeConsentCard(verification);
                } else {
                    renderAccountAgeConsentCard(readCachedAgeVerification(activeUser?.uid) || lastAgeConsentState || verification);
                }
            } catch (e) {
                renderAccountAgeConsentCard(readCachedAgeVerification(activeUser?.uid) || lastAgeConsentState);
            }

            await refreshCooldownPanel({ skipFetch: true });
        } catch (fbPanelErr) {
            if (isLikelyNetworkError(fbPanelErr)) {
                reportNetworkFailure('firebase', 'account_panel_failed');
                refreshCloudStorageQuotaUI({ providerLabel: 'Nodal Cloud', isOffline: true });
            } else {
                console.error('Error populating Firebase account panel:', fbPanelErr);
            }
        }
        if (!revealPanelAtomically('logged-in')) return;
        try { window.dispatchEvent(new CustomEvent('nodal:auth-changed')); } catch {}
        return;
    }

}

function applyLiveDisplayNameToDom(newName, updated = null) {
    state.currentUser = { ...(state.currentUser || {}), ...(updated || {}), displayName: newName };
    localStorage.setItem('nodal_cached_username', newName);
    const modalDisplayNameEl = document.getElementById('modal-display-name');
    if (modalDisplayNameEl) modalDisplayNameEl.textContent = newName;
    const modalInput = document.getElementById('change-account-name-input');
    if (modalInput) modalInput.value = newName;
    const legacyDisplayNameInput = document.getElementById('display-name-input');
    if (legacyDisplayNameInput) legacyDisplayNameInput.value = newName;
    if (elements.authBtnText) elements.authBtnText.textContent = newName;
}

export async function saveDisplayName(explicitName = null) {
    const modalInput = document.getElementById('change-account-name-input');
    const newName = (typeof explicitName === 'string'
        ? explicitName
        : (modalInput?.value || displayNameInput?.value || '')).trim();
    if (!newName) return false;
    const provider = getActiveAuthProvider();
    if (provider === 'firebase') {
        const prevUser = firebaseAdapter.getCurrentUser?.() || null;
        const prevName = prevUser?.displayName || elements.authBtnText?.textContent?.trim() || '';
        // Optimistic UI update before server responds
        applyLiveDisplayNameToDom(newName);
        setSyncing('syncing');
        try {
            const updated = await firebaseAdapter.updateDisplayName(newName);
            applyLiveDisplayNameToDom(newName, updated);
            setSyncing('synced');
            showToast(`Display name updated to: ${newName}`, 2500, 'success');
            logAuditEvent('display_name_changed', { displayName: newName, provider: 'firebase' }).catch(() => {});
            await updateAuthUI();
            applyLiveDisplayNameToDom(newName, updated);
            return true;
        } catch (err) {
            // Roll back display name on server failure
            if (prevName) applyLiveDisplayNameToDom(prevName, prevUser);
            setSyncing('offline');
            showToast(formatFirebaseAuthError(err), 3500, 'warning');
            return false;
        }
    }
    return false;
}

export function closeAccountHandler(fromPopState = false) {
    // If it's inside the modal overlay, just hide the modal with smooth exit animation
    if (elements.accountCard.parentElement?.id === 'account-modal-overlay') {
        clearSubState('#account-modal');
        closeModalWithAnimation(elements.accountModalOverlay, () => {
            if (!fromPopState && window.location.hash === '#account-modal') {
                window.history.back();
            }
        });
    } else {
        // If it's inside the view, go back to start screen
        showView('start');
    }
}

export function attachAuthHandlers() {
    const firstLaunchGuestBtn = document.getElementById('first-launch-guest-btn');
    if (firstLaunchGuestBtn && !firstLaunchGuestBtn.dataset.bound) {
        firstLaunchGuestBtn.dataset.bound = 'true';
        firstLaunchGuestBtn.addEventListener('click', async () => {
            if (isGuestGateInFlight) return;
            try {
                const auth = await getFirebaseAuth().catch(() => null);
                if (auth?.currentUser) {
                    const verification = await getAgeVerificationState();
                    if (verification?.ageVerified === true) {
                        try { sessionStorage.setItem('nodal_guest_session', 'true'); } catch {}
                        closeGuestAgeGateModal();
                        closeFirstLaunchLoginScreen();
                        await updateAuthUI().catch(() => {});
                        return;
                    }
                    if (verification?.status === 'pending_guardian') {
                        openPendingGuardianModal(verification, 'guest_entry', async () => {
                            try { sessionStorage.setItem('nodal_guest_session', 'true'); } catch {}
                            closeGuestAgeGateModal();
                            closeFirstLaunchLoginScreen();
                            await updateAuthUI().catch(() => {});
                        });
                        return;
                    }
                }
            } catch {}
            openGuestAgeGateModal();
        });
    }
    // 1. Home Screen Auth Button (Opens unified Account modal)
    if (authBtn) {
        authBtn.onclick = async () => {
            if (!await confirmLeaveCustomizeIfActive()) return;
            await openAccountAsModal();
        };
    }

    // 2. Nav Bar Account Buttons (Shows as Full Page)
    const desktopNavAccount = document.getElementById('desktop-nav-account-btn');
    const mobileNavAccount = document.getElementById('mobile-menu-account-btn');

    if (desktopNavAccount) {
        desktopNavAccount.onclick = async () => {
            if (!await confirmLeaveCustomizeIfActive()) return;
            await openAccountAsView();
        };
    }
    if (mobileNavAccount) {
        mobileNavAccount.onclick = async () => {
            if (!await confirmLeaveCustomizeIfActive()) {
                return;
            }
            closeModalWithAnimation(elements.mobileMenuModal, async () => {
                await openAccountAsView();
            });
        };
    }

    // 3. Account action buttons inside signed-in card
    if (saveDisplayNameBtn) saveDisplayNameBtn.onclick = saveDisplayName;


    if (logoutBtn) logoutBtn.onclick = handleLogout;
    if (deleteProfileBtn) deleteProfileBtn.onclick = handleDeleteProfile;
    if (deleteProfileLoggedOutBtn) deleteProfileLoggedOutBtn.onclick = handleDeleteProfile;

    // 4. Smart Close Button for the Card
    if (closeAccountBtn) {
        closeAccountBtn.onclick = closeAccountHandler;
    }

    // 4b. Account Storage Breakdown view handlers
    import('../storageBreakdown.js')
        .then(({ attachStorageBreakdownHandlers }) => attachStorageBreakdownHandlers?.())
        .catch(() => {});

    // 5. Firebase Primary Sign In / Create Account / Google / Password Reset / Email Verification
    const tabSignIn = document.getElementById('firebase-tab-signin');
    const tabSignUp = document.getElementById('firebase-tab-signup');
    const usernameGroup = document.getElementById('firebase-username-group');
    const usernameRegInput = document.getElementById('firebase-username-input');
    const displayNameGroup = document.getElementById('firebase-display-name-group');
    const displayNameRegInput = document.getElementById('firebase-display-name-input');
    const emailInput = document.getElementById('firebase-email-input');
    const passwordInput = document.getElementById('firebase-password-input');
    const confirmPasswordGroup = document.getElementById('firebase-confirm-password-group');
    const confirmPasswordInput = document.getElementById('firebase-confirm-password-input');
    const ageGateGroup = document.getElementById('firebase-age-gate-group');
    const birthMonthInput = document.getElementById('firebase-birth-month-input');
    const birthYearInput = document.getElementById('firebase-birth-year-input');
    const guardianEmailGroup = document.getElementById('firebase-guardian-email-group');
    const guardianEmailInput = document.getElementById('firebase-guardian-email-input');
    const forgotBtn = document.getElementById('firebase-forgot-password-btn');
    const submitBtn = document.getElementById('firebase-auth-submit-btn');

    const flTabSignIn = document.getElementById('first-launch-tab-signin');
    const flTabSignUp = document.getElementById('first-launch-tab-signup');
    const flUsernameGroup = document.getElementById('first-launch-username-group');
    const flUsernameRegInput = document.getElementById('first-launch-username-input');
    const flDisplayNameGroup = document.getElementById('first-launch-display-name-group');
    const flDisplayNameRegInput = document.getElementById('first-launch-display-name-input');
    const flEmailInput = document.getElementById('first-launch-email-input');
    const flPasswordInput = document.getElementById('first-launch-password-input');
    const flConfirmPasswordGroup = document.getElementById('first-launch-confirm-password-group');
    const flConfirmPasswordInput = document.getElementById('first-launch-confirm-password-input');
    const flAgeGateGroup = document.getElementById('first-launch-age-gate-group');
    const flBirthMonthInput = document.getElementById('first-launch-birth-month-input');
    const flBirthYearInput = document.getElementById('first-launch-birth-year-input');
    const flGuardianEmailGroup = document.getElementById('first-launch-guardian-email-group');
    const flGuardianEmailInput = document.getElementById('first-launch-guardian-email-input');
    const flForgotBtn = document.getElementById('first-launch-forgot-password-btn');
    const flSubmitBtn = document.getElementById('first-launch-auth-submit-btn');
    const flAuthForm = document.getElementById('first-launch-auth-form');

    const currentYearStr = String(new Date().getFullYear());
    [birthYearInput, flBirthYearInput, document.getElementById('age-consent-birth-year')].forEach((el) => {
        if (el) el.max = currentYearStr;
    });
    const wireDobMirror = (mEl, yEl, gEl) => {
        const update = () => syncMinorFieldVisibility(mEl, yEl, gEl);
        if (mEl && !mEl.dataset.dobBound) {
            mEl.dataset.dobBound = '1';
            mEl.addEventListener('change', update);
        }
        if (yEl && !yEl.dataset.dobBound) {
            yEl.dataset.dobBound = '1';
            yEl.addEventListener('input', update);
        }
    };
    wireDobMirror(birthMonthInput, birthYearInput, guardianEmailGroup);
    wireDobMirror(flBirthMonthInput, flBirthYearInput, flGuardianEmailGroup);
    wireDobMirror(
        document.getElementById('age-consent-birth-month'),
        document.getElementById('age-consent-birth-year'),
        document.getElementById('age-consent-guardian-group')
    );

    const googleBtn = document.getElementById('firebase-google-btn');
    const githubBtn = document.getElementById('firebase-github-btn');
    const microsoftBtn = document.getElementById('firebase-microsoft-btn');
    const feedbackEl = document.getElementById('firebase-auth-feedback');
    const authForm = document.getElementById('firebase-auth-form');

    // Post-signup Email Verification controls
    const verifyCheckBtn = document.getElementById('firebase-verify-check-btn');
    const verifyResendBtn = document.getElementById('firebase-verify-resend-btn');
    const verifyWrongEmailBtn = document.getElementById('firebase-verify-wrong-email-btn');
    const verifyFeedbackEl = document.getElementById('firebase-verify-feedback');

    // Logged-in unverified banner controls
    const accountResendVerifyBtn = document.getElementById('account-resend-verify-btn');
    const accountRefreshVerifyBtn = document.getElementById('account-refresh-verify-btn');

    // Post-signup Guardian Approval card controls
    const guardianCheckBtn = document.getElementById('firebase-guardian-check-btn');
    const guardianResendBtn = document.getElementById('firebase-guardian-resend-btn');
    const guardianContinueBtn = document.getElementById('firebase-guardian-continue-btn');
    const guardianFeedbackEl = document.getElementById('firebase-guardian-pending-feedback');

    // Account page Age & Guardian Consent card controls
    const acctCheckStatusBtn = document.getElementById('age-consent-check-status-btn');
    const acctResendBtn = document.getElementById('age-consent-resend-btn');
    const acctUpdateEmailInput = document.getElementById('age-consent-update-guardian-email');
    const acctUpdateEmailBtn = document.getElementById('age-consent-update-guardian-btn');
    const acctPendingFeedback = document.getElementById('age-consent-pending-feedback');
    const acctBirthMonth = document.getElementById('age-consent-birth-month');
    const acctBirthYear = document.getElementById('age-consent-birth-year');
    const acctGuardianEmail = document.getElementById('age-consent-guardian-email');
    const acctUnverifiedFeedback = document.getElementById('age-consent-unverified-feedback');
    const acctSubmitBtn = document.getElementById('save-age-consent-btn');

    const handleCheckGuardianApproval = async (btn, feedbackTarget, fromSignupCard = false) => {
        if (!btn) return;
        setInlineConsentMessage(feedbackTarget, '');
        setButtonLoading(btn, true, 'Checking...');
        try {
            const refreshed = await refreshVerificationClaim();
            renderAccountAgeConsentCard(refreshed);
            if (refreshed.status === 'verified' || refreshed.ageVerified) {
                state.pendingGuardianApproval = null;
                showToast('Approval confirmed! Your account is now unlocked.', 3500, 'success');
                if (fromSignupCard) {
                    await populateAccountData();
                }
            } else if (refreshed.status === 'guardian_declined') {
                state.pendingGuardianApproval = null;
                setInlineConsentMessage(feedbackTarget, 'This approval request was declined. You can submit a new parent or guardian email in Account settings.', 'warning');
                if (fromSignupCard) await populateAccountData();
            } else {
                setInlineConsentMessage(feedbackTarget, 'Still waiting for parent or guardian approval. Ask them to check their inbox and spam folder.', 'neutral');
            }
        } catch (err) {
            setInlineConsentMessage(feedbackTarget, err?.message || 'Unable to check approval status right now.', 'error');
        } finally {
            setButtonLoading(btn, false);
        }
    };

    const handleResendGuardianEmail = async (btn, feedbackTarget, overrideEmail = '') => {
        if (!btn || btn.dataset.cooldownActive) return;
        setInlineConsentMessage(feedbackTarget, '');

        const currentEmail = (state.currentUser?.email || firebaseAdapter.getCurrentUserSync()?.email || '').trim().toLowerCase();
        const birthMonth = state.pendingGuardianApproval?.birthMonth || lastAgeConsentState?.birthMonth;
        const birthYear = state.pendingGuardianApproval?.birthYear || lastAgeConsentState?.birthYear;
        const targetEmail = (overrideEmail || state.pendingGuardianApproval?.guardianEmail || lastAgeConsentState?.guardianEmail || '').trim().toLowerCase();

        if (!birthMonth || !birthYear) {
            setInlineConsentMessage(feedbackTarget, 'Missing birth month/year details. Please refresh the page and try again.', 'error');
            return;
        }
        if (!isValidEmail(targetEmail)) {
            setInlineConsentMessage(feedbackTarget, 'Please enter a valid parent or guardian email address.', 'warning');
            return;
        }
        if (currentEmail && targetEmail === currentEmail) {
            setInlineConsentMessage(feedbackTarget, 'Parent or guardian email must be different from your account email.', 'warning');
            return;
        }

        setButtonLoading(btn, true, 'Sending...');
        try {
            const res = await submitVerifyAge({
                birthMonth,
                birthYear,
                guardianEmail: targetEmail,
                isGuest: false
            });
            if (state.pendingGuardianApproval) {
                state.pendingGuardianApproval.guardianEmail = targetEmail;
            }
            const targetDisplay = document.getElementById('firebase-guardian-pending-target');
            if (targetDisplay) targetDisplay.textContent = targetEmail;
            renderAccountAgeConsentCard(res);
            startCooldownButton(btn, GUARDIAN_RESEND_COOLDOWN_SECONDS, 'Resend Approval Email');
            if (res.emailWarning) {
                setInlineConsentMessage(feedbackTarget, res.emailWarning, 'warning');
            } else {
                setInlineConsentMessage(feedbackTarget, `Approval email sent to ${targetEmail}.`, 'success');
            }
        } catch (err) {
            const msg = formatEmailServiceError(err?.payload || err, err?.message || 'Unable to send approval email right now.');
            setInlineConsentMessage(feedbackTarget, msg, 'error');
        } finally {
            setButtonLoading(btn, false);
        }
    };

    if (guardianCheckBtn && !guardianCheckBtn.dataset.bound) {
        guardianCheckBtn.dataset.bound = '1';
        guardianCheckBtn.onclick = () => handleCheckGuardianApproval(guardianCheckBtn, guardianFeedbackEl, true);
    }
    if (guardianResendBtn && !guardianResendBtn.dataset.bound) {
        guardianResendBtn.dataset.bound = '1';
        guardianResendBtn.onclick = () => handleResendGuardianEmail(guardianResendBtn, guardianFeedbackEl);
    }
    if (guardianContinueBtn && !guardianContinueBtn.dataset.bound) {
        guardianContinueBtn.dataset.bound = '1';
        guardianContinueBtn.onclick = async () => {
            state.pendingGuardianApproval = null;
            await populateAccountData();
        };
    }
    if (acctCheckStatusBtn && !acctCheckStatusBtn.dataset.bound) {
        acctCheckStatusBtn.dataset.bound = '1';
        acctCheckStatusBtn.onclick = () => handleCheckGuardianApproval(acctCheckStatusBtn, acctPendingFeedback, false);
    }
    if (acctResendBtn && !acctResendBtn.dataset.bound) {
        acctResendBtn.dataset.bound = '1';
        acctResendBtn.onclick = () => handleResendGuardianEmail(acctResendBtn, acctPendingFeedback);
    }
    if (acctUpdateEmailBtn && !acctUpdateEmailBtn.dataset.bound) {
        acctUpdateEmailBtn.dataset.bound = '1';
        acctUpdateEmailBtn.onclick = () => handleResendGuardianEmail(acctUpdateEmailBtn, acctPendingFeedback, acctUpdateEmailInput?.value || '');
    }
    if (acctSubmitBtn && !acctSubmitBtn.dataset.bound) {
        acctSubmitBtn.dataset.bound = '1';
        acctSubmitBtn.onclick = async () => {
            setInlineConsentMessage(acctUnverifiedFeedback, '');
            if (isAgeGateBlocked()) {
                setInlineConsentMessage(acctUnverifiedFeedback, AGE_BLOCKED_MESSAGE, 'neutral');
                return;
            }
            const dobCheck = computeAgeFromBirthMonthYear(acctBirthMonth?.value, acctBirthYear?.value);
            if (!dobCheck.valid) {
                setInlineConsentMessage(acctUnverifiedFeedback, dobCheck.error, 'warning');
                return;
            }
            if (dobCheck.bracket === 'under13') {
                setAgeGateBlocked();
                setInlineConsentMessage(acctUnverifiedFeedback, AGE_BLOCKED_MESSAGE, 'neutral');
                return;
            }
            const currentEmail = (state.currentUser?.email || firebaseAdapter.getCurrentUserSync()?.email || '').trim().toLowerCase();
            const gEmail = (acctGuardianEmail?.value || '').trim().toLowerCase();
            if (dobCheck.bracket === 'minor') {
                document.getElementById('age-consent-guardian-group')?.classList.remove('hidden');
                if (!isValidEmail(gEmail)) {
                    setInlineConsentMessage(acctUnverifiedFeedback, 'Please enter a valid parent or guardian email address.', 'warning');
                    return;
                }
                if (currentEmail && gEmail === currentEmail) {
                    setInlineConsentMessage(acctUnverifiedFeedback, 'Parent or guardian email must be different from your account email.', 'warning');
                    return;
                }
            }
            setButtonLoading(acctSubmitBtn, true, 'Submitting...');
            try {
                const res = await submitVerifyAge({
                    birthMonth: dobCheck.birthMonth,
                    birthYear: dobCheck.birthYear,
                    guardianEmail: dobCheck.bracket === 'minor' ? gEmail : '',
                    isGuest: false
                });
                renderAccountAgeConsentCard(res);
                if (res.status === 'pending_guardian') {
                    if (acctResendBtn) startCooldownButton(acctResendBtn, GUARDIAN_RESEND_COOLDOWN_SECONDS, 'Resend Approval Email');
                    if (res.emailWarning) {
                        setInlineConsentMessage(acctPendingFeedback, res.emailWarning, 'warning');
                    } else {
                        showToast('Parent/guardian approval email sent.', 4000, 'info');
                    }
                } else {
                    showToast('Age verification saved and locked.', 3500, 'success');
                }
            } catch (err) {
                const msg = formatEmailServiceError(err?.payload || err, err?.message || 'Unable to verify age right now.');
                setInlineConsentMessage(acctUnverifiedFeedback, msg, 'error');
            } finally {
                setButtonLoading(acctSubmitBtn, false);
            }
        };
    }

    let authMode = 'signin';

    const escapeAlertHtml = (str) => String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const hideAllInlineFeedback = () => {
        [
            feedbackEl,
            verifyFeedbackEl,
            document.getElementById('change-email-feedback'),
            document.getElementById('change-username-feedback')
        ].forEach((el) => {
            if (el) {
                el.classList.add('hidden');
                el.textContent = '';
            }
        });
    };

    const showAuthPopup = (msg, type = 'error', titleOverride = null) => {
        hideAllInlineFeedback();
        if (!msg) return Promise.resolve();
        hideLoadingOverlay();
        const title = titleOverride || (type === 'success' ? 'Success' : type === 'info' ? 'Notice' : 'Authentication Notice');
        return customAlert(escapeAlertHtml(msg), title, 'OK');
    };

    const showAuthFeedback = (msg, type = 'error', titleOverride = null) => {
        if (!msg) {
            setPanelFeedback(feedbackEl, '');
            return Promise.resolve();
        }
        return showAuthPopup(msg, type, titleOverride);
    };

    const showVerifyFeedback = (msg, type = 'error', titleOverride = 'Email Verification') => {
        if (!msg) {
            setPanelFeedback(verifyFeedbackEl, '');
            return Promise.resolve();
        }
        return showAuthPopup(msg, type, titleOverride);
    };

    const resetPasswordToggle = (inputId) => {
        const inputEl = document.getElementById(inputId);
        if (inputEl) inputEl.type = 'password';
        const toggleBtn = document.querySelector(`.password-toggle-btn[data-password-target="${inputId}"]`);
        if (toggleBtn) {
            toggleBtn.setAttribute('aria-pressed', 'false');
            toggleBtn.setAttribute('aria-label', 'Show password');
            toggleBtn.querySelector('.icon-eye-open')?.classList.remove('hidden');
            toggleBtn.querySelector('.icon-eye-off')?.classList.add('hidden');
        }
    };

    document.querySelectorAll('.password-toggle-btn').forEach((btn) => {
        btn.onclick = () => {
            const targetId = btn.dataset.passwordTarget;
            const inputEl = targetId ? document.getElementById(targetId) : null;
            if (!inputEl) return;
            const willShow = inputEl.type === 'password';
            inputEl.type = willShow ? 'text' : 'password';
            btn.setAttribute('aria-pressed', String(willShow));
            btn.setAttribute('aria-label', willShow ? 'Hide password' : 'Show password');
            btn.querySelector('.icon-eye-open')?.classList.toggle('hidden', willShow);
            btn.querySelector('.icon-eye-off')?.classList.toggle('hidden', !willShow);
        };
    });

    let prevAuthModeForMotion = null;
    const setAuthMode = (mode) => {
        authMode = mode === 'signup' ? 'signup' : 'signin';
        const isSignUp = authMode === 'signup';
        const activeTabClass = 'py-2 px-3 rounded-lg text-xs sm:text-sm font-bold text-white bg-blue-600 transition cursor-pointer';
        const inactiveTabClass = 'py-2 px-3 rounded-lg text-xs sm:text-sm font-semibold text-gray-300 hover:text-white transition cursor-pointer';
        if (tabSignIn) {
            tabSignIn.className = !isSignUp ? activeTabClass : inactiveTabClass;
            tabSignIn.setAttribute('aria-selected', String(!isSignUp));
        }
        if (tabSignUp) {
            tabSignUp.className = isSignUp ? activeTabClass : inactiveTabClass;
            tabSignUp.setAttribute('aria-selected', String(isSignUp));
        }
        if (flTabSignIn) {
            flTabSignIn.className = !isSignUp ? activeTabClass : inactiveTabClass;
            flTabSignIn.setAttribute('aria-selected', String(!isSignUp));
        }
        if (flTabSignUp) {
            flTabSignUp.className = isSignUp ? activeTabClass : inactiveTabClass;
            flTabSignUp.setAttribute('aria-selected', String(isSignUp));
        }
        if (usernameGroup) usernameGroup.classList.toggle('hidden', !isSignUp);
        if (displayNameGroup) displayNameGroup.classList.toggle('hidden', !isSignUp);
        if (confirmPasswordGroup) confirmPasswordGroup.classList.toggle('hidden', !isSignUp);
        if (ageGateGroup) ageGateGroup.classList.toggle('hidden', !isSignUp);
        if (forgotBtn) forgotBtn.classList.toggle('hidden', isSignUp);

        if (flUsernameGroup) flUsernameGroup.classList.toggle('hidden', !isSignUp);
        if (flDisplayNameGroup) flDisplayNameGroup.classList.toggle('hidden', !isSignUp);
        if (flConfirmPasswordGroup) flConfirmPasswordGroup.classList.toggle('hidden', !isSignUp);
        if (flAgeGateGroup) flAgeGateGroup.classList.toggle('hidden', !isSignUp);
        if (flForgotBtn) flForgotBtn.classList.toggle('hidden', isSignUp);

        clearAllAuthInputs();
        syncLegacyMigrationState(!isSignUp);

        if (submitBtn) {
            delete submitBtn.dataset.originalHtml;
            submitBtn.textContent = isSignUp ? 'Create Account' : 'Sign In';
        }
        if (flSubmitBtn) {
            delete flSubmitBtn.dataset.originalHtml;
            flSubmitBtn.textContent = isSignUp ? 'Create Account' : 'Sign In';
        }
        if (passwordInput) passwordInput.setAttribute('autocomplete', isSignUp ? 'new-password' : 'current-password');
        if (flPasswordInput) flPasswordInput.setAttribute('autocomplete', isSignUp ? 'new-password' : 'current-password');
        showAuthFeedback('');
        [[tabSignIn, tabSignUp, authForm], [flTabSignIn, flTabSignUp, flAuthForm]].forEach(([inTab, upTab, form]) => {
            const activeEl = isSignUp ? upTab : inTab;
            const listEl = activeEl?.parentElement;
            if (!listEl) return;
            listEl.dataset.slidingTabs = 'true';
            syncSlidingTabIndicator(listEl, activeEl, { mode: 'pill' });
            if (prevAuthModeForMotion !== authMode) triggerDirectionalSlide(form, isSignUp ? 'forward' : 'backward');
        });
        prevAuthModeForMotion = authMode;
    };
    const showAdminPortalConfirm = async () => {
        const openAdmin = await customConfirm(
            'Administrator accounts are restricted to the dedicated Admin Console and cannot access standard Nodal AI user features.<br><br>Would you like to open the Admin Console now?',
            'Administrator Account',
            'Open Admin Console',
            'Close',
            false
        );
        if (openAdmin) {
            window.location.href = '/admin';
        }
    };

    const completeFirebaseAuthFlow = async (message) => {
        state.pendingEmailVerification = null;
        state.pendingGuardianApproval = null;
        const verifiedUser = await firebaseAdapter.getCurrentUser(true).catch(() => null);
        if (verifiedUser?.role === 'admin') {
            await firebaseAdapter.signOut().catch(() => {});
            await syncActiveProviderState();
            await updateAuthUI().catch(() => {});
            await populateAccountData().catch(() => {});
            throw Object.assign(
                new Error('Administrator accounts must use the dedicated Admin Console.'),
                { code: 'auth/admin-only-portal' }
            );
        }
        await syncActiveProviderState();
        await checkServerReachability({ force: true, silent: true }).catch(() => {});
        await updateAuthUI();
        await syncHistoryWithCloud(false).catch(() => {});
        await populateAccountData();
        clearAllAuthInputs();
        closeFirstLaunchLoginScreen();
        showAuthFeedback('');
        showVerifyFeedback('');
        showToast(message, 3000, 'success');
        if (elements.accountCard?.parentElement?.id === 'account-modal-overlay') {
            closeAccountHandler();
        }
    };

    const prepareSingleActiveFirebaseSession = async () => {
        await loadFirebaseConfig();
        if (!isFirebaseConfigured()) {
            const err = new Error(formatFirebaseAuthError({ code: 'firebase/not-configured' }));
            err.code = 'firebase/not-configured';
            throw err;
        }
    };

    if (tabSignIn) tabSignIn.onclick = () => { if (!isAuthActionInFlight) setAuthMode('signin'); };
    if (tabSignUp) tabSignUp.onclick = () => { if (!isAuthActionInFlight) setAuthMode('signup'); };
    if (flTabSignIn) flTabSignIn.onclick = () => { if (!isAuthActionInFlight) setAuthMode('signin'); };
    if (flTabSignUp) flTabSignUp.onclick = () => { if (!isAuthActionInFlight) setAuthMode('signup'); };

    const handleAuthFormSubmit = async (e, source = 'account') => {
        e.preventDefault();
        if (isAuthActionInFlight) return;
        showAuthFeedback('');
        const isFirstLaunch = source === 'first-launch';
        const activeEmailEl = isFirstLaunch ? flEmailInput : emailInput;
        const activePasswordEl = isFirstLaunch ? flPasswordInput : passwordInput;
        const activeConfirmEl = isFirstLaunch ? flConfirmPasswordInput : confirmPasswordInput;
        const activeUsernameEl = isFirstLaunch ? flUsernameRegInput : usernameRegInput;
        const activeDisplayNameEl = isFirstLaunch ? flDisplayNameRegInput : displayNameRegInput;
        const activeBirthMonthEl = isFirstLaunch ? flBirthMonthInput : birthMonthInput;
        const activeBirthYearEl = isFirstLaunch ? flBirthYearInput : birthYearInput;
        const activeGuardianEmailEl = isFirstLaunch ? flGuardianEmailInput : guardianEmailInput;
        const activeGuardianGroupEl = isFirstLaunch ? flGuardianEmailGroup : guardianEmailGroup;
        const activeSubmitBtn = isFirstLaunch ? flSubmitBtn : submitBtn;

        const email = (activeEmailEl?.value || '').trim();
        const password = activePasswordEl?.value || '';
        const confirmPassword = activeConfirmEl?.value || '';
        const rawUsername = (activeUsernameEl?.value || '').trim();
        const displayName = (activeDisplayNameEl?.value || '').trim();
        const guardianEmail = (activeGuardianEmailEl?.value || '').trim().toLowerCase();

        let normalizedUsername = '';
        if (authMode === 'signup' && rawUsername) {
            const check = validateUsername(rawUsername);
            if (!check.valid) {
                await showAuthFeedback(check.error, 'error', 'Invalid Username');
                focusWithoutScroll(activeUsernameEl);
                return;
            }
            normalizedUsername = check.normalized;
        }

        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            await showAuthFeedback('Please enter a valid email address.', 'error', 'Invalid Email');
            focusWithoutScroll(activeEmailEl);
            return;
        }
        const minPwdLen = authMode === 'signup' ? 8 : 6;
        if (password.length < minPwdLen) {
            await showAuthFeedback(`Password must be at least ${minPwdLen} characters long.`, 'error', 'Invalid Password');
            focusWithoutScroll(activePasswordEl);
            return;
        }
        if (authMode === 'signup' && password !== confirmPassword) {
            await showAuthFeedback('Passwords do not match. Please re-enter your password.', 'error', 'Password Mismatch');
            focusWithoutScroll(activeConfirmEl);
            return;
        }

        let signupDob = null;
        if (authMode === 'signup') {
            if (isAgeGateBlocked()) {
                await showAuthFeedback(AGE_BLOCKED_MESSAGE, 'info', 'Notice');
                return;
            }
            const dobCheck = computeAgeFromBirthMonthYear(activeBirthMonthEl?.value, activeBirthYearEl?.value);
            if (!dobCheck.valid) {
                await showAuthFeedback(dobCheck.error, 'warning', 'Age Check Required');
                focusWithoutScroll(!activeBirthMonthEl?.value ? activeBirthMonthEl : activeBirthYearEl);
                return;
            }
            if (dobCheck.bracket === 'under13') {
                setAgeGateBlocked();
                await showAuthFeedback(AGE_BLOCKED_MESSAGE, 'info', 'Notice');
                return;
            }
            if (dobCheck.bracket === 'minor') {
                if (activeGuardianGroupEl) activeGuardianGroupEl.classList.remove('hidden');
                if (!isValidEmail(guardianEmail)) {
                    await showAuthFeedback('Please enter a valid parent or guardian email address.', 'warning', 'Parent / Guardian Email');
                    focusWithoutScroll(activeGuardianEmailEl);
                    return;
                }
                if (guardianEmail === email.toLowerCase()) {
                    await showAuthFeedback('Parent or guardian email must be different from your account email.', 'warning', 'Parent / Guardian Email');
                    focusWithoutScroll(activeGuardianEmailEl);
                    return;
                }
            }
            signupDob = dobCheck;
        }

        const isSignUp = authMode === 'signup';
        if (!(await ensureStorageCacheAllowed(isSignUp ? 'create an account' : 'sign in to an account'))) {
            return;
        }
        isAuthActionInFlight = true;
        setAllAuthActionButtonsDisabled(true);
        if (activeSubmitBtn) setButtonLoading(activeSubmitBtn, true, isSignUp ? 'Creating Account...' : 'Signing In...');

        if (isSignUp) {
            // Set pendingEmailVerification BEFORE calling signUpWithEmail to prevent onAuthStateChange race
            state.pendingEmailVerification = { email, createdAt: Date.now() };
            showLoadingOverlay('Creating Account...', 'Setting up your account and sending your verification email.');
        } else {
            state.pendingEmailVerification = null;
            showLoadingOverlay('Signing In...', 'Verifying your credentials and loading your account.');
        }

        let pendingPopup = null;
        try {
            await prepareSingleActiveFirebaseSession();
            if (isSignUp) {
                if (normalizedUsername) {
                    const avail = await firebaseAdapter.isUsernameAvailable(normalizedUsername);
                    if (!avail.available) {
                        throw Object.assign(new Error(avail.error || 'That username is already taken.'), {
                            code: 'username/already-taken'
                        });
                    }
                }
                const existingClaims = await getCurrentFirebaseClaims(false).catch(() => null);
                const wasAnonGuest = Boolean(existingClaims?.isAnonymous);
                const priorGuestBracket = existingClaims?.claims?.ageBracket || null;
                let upgradedFromGuest = false;

                if (wasAnonGuest) {
                    const upgradeRes = await upgradeGuestWithEmail({
                        email,
                        password,
                        displayName,
                        username: normalizedUsername,
                        ensureProfileDoc: (u, uname) => firebaseAdapter.ensureUserProfileDoc(u, uname)
                    });
                    upgradedFromGuest = Boolean(upgradeRes?.upgraded);
                    if (upgradedFromGuest) {
                        try { sessionStorage.removeItem('nodal_guest_session'); } catch {}
                    }
                }
                if (!upgradedFromGuest) {
                    await firebaseAdapter.signUpWithEmail(email, password, displayName, normalizedUsername);
                }

                // Automatically submit age verification & refresh ID token claims
                let verifyResult = null;
                let verifyErrWarning = null;
                const needsGuardianApproval = signupDob?.bracket === 'minor' || priorGuestBracket === 'minor_guest_consented';
                if (signupDob) {
                    try {
                        verifyResult = await submitVerifyAge({
                            birthMonth: signupDob.birthMonth,
                            birthYear: signupDob.birthYear,
                            guardianEmail: needsGuardianApproval ? guardianEmail : '',
                            isGuest: false
                        });
                        verifyErrWarning = verifyResult?.emailWarning || null;
                    } catch (verifyErr) {
                        verifyErrWarning = formatEmailServiceError(
                            verifyErr?.payload || verifyErr,
                            verifyErr?.message || 'Unable to send parent/guardian approval email right now.'
                        );
                    }
                }

                clearAllAuthInputs();
                showVerifyFeedback('');
                startCooldownButton(verifyResendBtn, 60, 'Resend Verification Link');
                closeFirstLaunchLoginScreen();

                if (needsGuardianApproval && verifyResult?.status !== 'verified') {
                    state.pendingGuardianApproval = {
                        guardianEmail,
                        birthMonth: signupDob?.birthMonth || null,
                        birthYear: signupDob?.birthYear || null,
                        emailWarning: verifyErrWarning
                    };
                    const resendGuardianBtn = document.getElementById('firebase-guardian-resend-btn');
                    if (resendGuardianBtn) {
                        startCooldownButton(resendGuardianBtn, GUARDIAN_RESEND_COOLDOWN_SECONDS, 'Resend Approval Email');
                    }
                    await populateAccountData();
                    if (verifyErrWarning) {
                        showToast(verifyErrWarning, 5000, 'warning');
                    } else {
                        showToast('Parent/guardian approval email sent.', 4000, 'info');
                    }
                } else {
                    state.pendingGuardianApproval = null;
                    await populateAccountData();
                    showToast('Verification link sent! Check your inbox.', 3500, 'success');
                }
                logAuditEvent('user_signup', {
                    method: upgradedFromGuest ? 'guest_upgrade_email' : 'email',
                    hasUsername: Boolean(normalizedUsername),
                    username: normalizedUsername || null,
                    ageBracket: verifyResult?.ageBracket || signupDob?.bracket || null
                }).catch(() => {});
            } else {
                // Block onAuthStateChange listeners from granting app access until OTP passes
                state.pendingLoginOtp = true;
                await firebaseAdapter.signInWithEmail(email, password);
                clearAllAuthInputs();

                // Hide "Signing In..." overlay BEFORE opening the OTP modal so it never covers/hangs it
                hideLoadingOverlay();

                // Enforce email OTP verification before granting app session (OAuth bypasses this)
                try {
                    await promptOtpVerification({
                        email,
                        securityAction: 'login',
                        getIdToken: () => firebaseAdapter.getIdToken(true)
                    });
                } catch (otpErr) {
                    await firebaseAdapter.signOut().catch(() => {});
                    state.currentUser = null;
                    state.pendingLoginOtp = false;
                    throw Object.assign(
                        new Error(formatEmailServiceError(otpErr, otpErr?.message || 'Email verification required to complete sign in.')),
                        {
                            code: 'otp_required',
                            otpCancelled: Boolean(otpErr?.cancelled),
                            emailErrorCode: otpErr?.code || null,
                            retryAt: otpErr?.retryAt || null,
                            retryAfterSeconds: otpErr?.retryAfterSeconds ?? null
                        }
                    );
                }

                state.pendingLoginOtp = false;
                showLoadingOverlay('Signing In...', 'Verification confirmed! Loading your account...');
                await completeFirebaseAuthFlow('Signed in successfully!');
                logAuditEvent('user_login', { method: 'email', provider: 'firebase' }).catch(() => {});
            }
        } catch (err) {
            state.pendingLoginOtp = false;
            if (isSignUp) {
                state.pendingEmailVerification = null;
            } else if (err?.code !== 'auth/admin-only-portal' && err?.code !== 'otp_required') {
                logAuditEvent('user_login_failed', {
                    method: 'email',
                    email,
                    code: err?.code || 'unknown'
                }).catch(() => {});
            }
            if (err?.code === 'otp_required') {
                if (!err.otpCancelled) {
                    pendingPopup = {
                        msg: err.message || 'Email verification is required to sign in.',
                        type: 'warning',
                        title: 'Verification Required'
                    };
                }
            } else {
                pendingPopup = err?.code === 'auth/admin-only-portal'
                    ? { isAdminOnly: true }
                    : {
                        msg: formatFirebaseAuthError(err),
                        type: 'error',
                        title: isSignUp ? 'Create Account Failed' : 'Sign In Failed'
                    };
            }
        } finally {
            state.pendingLoginOtp = false;
            hideLoadingOverlay();
            if (activeSubmitBtn) setButtonLoading(activeSubmitBtn, false);
            isAuthActionInFlight = false;
            setAllAuthActionButtonsDisabled(false);
        }
        if (pendingPopup?.isAdminOnly) {
            await showAdminPortalConfirm();
        } else if (pendingPopup) {
            await showAuthFeedback(pendingPopup.msg, pendingPopup.type, pendingPopup.title);
        }
    };

    if (authForm) {
        authForm.onsubmit = (e) => handleAuthFormSubmit(e, 'account');
    }
    if (flAuthForm) {
        flAuthForm.onsubmit = (e) => handleAuthFormSubmit(e, 'first-launch');
    }

    const attachOAuthSignInButton = (btn, providerKey, label) => {
        if (!btn) return;
        btn.onclick = async () => {
            if (isAuthActionInFlight) return;
            if (!(await ensureStorageCacheAllowed(`sign in with ${label}`))) {
                return;
            }
            showAuthFeedback('');
            state.pendingEmailVerification = null;
            isAuthActionInFlight = true;
            setAllAuthActionButtonsDisabled(true);
            setButtonLoading(btn, true, `Connecting ${label}...`);
            let pendingPopup = null;
            try {
                await prepareSingleActiveFirebaseSession();
                await firebaseAdapter.signInWithOAuthProvider(providerKey);
                showLoadingOverlay('Signing In...', `Connecting your ${label} account and loading your data.`);
                await completeFirebaseAuthFlow(`Signed in with ${label}!`);
                logAuditEvent('user_login', { method: providerKey, provider: 'firebase' }).catch(() => {});
            } catch (err) {
                if (err?.code !== 'auth/admin-only-portal') {
                    logAuditEvent('user_login_failed', {
                        method: providerKey,
                        code: err?.code || 'unknown'
                    }).catch(() => {});
                }
                pendingPopup = err?.code === 'auth/admin-only-portal'
                    ? { isAdminOnly: true }
                    : {
                        msg: formatFirebaseAuthError(err),
                        type: 'error',
                        title: `${label} Sign In`
                    };
            } finally {
                hideLoadingOverlay();
                setButtonLoading(btn, false);
                isAuthActionInFlight = false;
                setAllAuthActionButtonsDisabled(false);
            }
            if (pendingPopup?.isAdminOnly) {
                await showAdminPortalConfirm();
            } else if (pendingPopup) {
                await showAuthFeedback(pendingPopup.msg, pendingPopup.type, pendingPopup.title);
            }
        };
    };

    attachOAuthSignInButton(googleBtn, 'google', 'Google');
    attachOAuthSignInButton(githubBtn, 'github', 'GitHub');
    attachOAuthSignInButton(microsoftBtn, 'microsoft', 'Microsoft');

    const handleForgotPasswordClick = async (btnEl, targetEmailInput) => {
        if (isAuthActionInFlight) return;
        showAuthFeedback('');
        const email = (targetEmailInput?.value || '').trim();
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            await showAuthFeedback('Enter your email address above first, then click Forgot Password.', 'error', 'Password Reset');
            focusWithoutScroll(targetEmailInput);
            return;
        }
        isAuthActionInFlight = true;
        setAllAuthActionButtonsDisabled(true);
        if (btnEl) btnEl.disabled = true;
        let pendingPopup = null;
        try {
            await loadFirebaseConfig();
            if (!isFirebaseConfigured()) {
                throw Object.assign(new Error(), { code: 'firebase/not-configured' });
            }
            await firebaseAdapter.sendPasswordReset(email);
            logAuditEvent('password_reset_requested', { email }).catch(() => {});
            pendingPopup = {
                msg: `Password reset email sent to ${email}. Check your inbox.`,
                type: 'success',
                title: 'Password Reset Sent'
            };
        } catch (err) {
            pendingPopup = {
                msg: formatFirebaseAuthError(err),
                type: 'error',
                title: 'Password Reset Failed'
            };
        } finally {
            if (btnEl) btnEl.disabled = false;
            isAuthActionInFlight = false;
            setAllAuthActionButtonsDisabled(false);
        }
        if (pendingPopup) {
            await showAuthFeedback(pendingPopup.msg, pendingPopup.type, pendingPopup.title);
        }
    };

    if (forgotBtn) {
        forgotBtn.onclick = () => handleForgotPasswordClick(forgotBtn, emailInput);
    }
    if (flForgotBtn) {
        flForgotBtn.onclick = () => handleForgotPasswordClick(flForgotBtn, flEmailInput);
    }

    if (verifyCheckBtn) {
        verifyCheckBtn.onclick = async () => {
            if (isAuthActionInFlight) return;
            showVerifyFeedback('');
            isAuthActionInFlight = true;
            setAllAuthActionButtonsDisabled(true);
            setButtonLoading(verifyCheckBtn, true, 'Checking Status...');
            let pendingPopup = null;
            try {
                const reloadedUser = await firebaseAdapter.reloadCurrentUser();
                if (reloadedUser?.emailVerified) {
                    if (reloadedUser.raw) {
                        await firebaseAdapter.ensureUserProfileDoc(reloadedUser.raw).catch(() => {});
                    }
                    if (reloadedUser.email) {
                        try {
                            await promptOtpVerification({
                                email: reloadedUser.email,
                                securityAction: 'login',
                                getIdToken: () => firebaseAdapter.getIdToken(true)
                            });
                        } catch (otpErr) {
                            pendingPopup = {
                                msg: formatEmailServiceError(otpErr, otpErr?.message || 'Email OTP verification is required to finish signing in.'),
                                type: 'error',
                                title: 'Verification Required'
                            };
                            return;
                        }
                    }
                    showLoadingOverlay('Signing In...', 'Email verified! Loading your Nodal AI account...');
                    await completeFirebaseAuthFlow('Email verified! Welcome to Nodal AI.');
                } else {
                    pendingPopup = {
                        msg: 'Not verified yet. Please click the verification link sent to your inbox (and check Spam), then try again.',
                        type: 'info',
                        title: 'Verification Pending'
                    };
                }
            } catch (err) {
                pendingPopup = {
                    msg: formatFirebaseAuthError(err),
                    type: 'error',
                    title: 'Verification Check Failed'
                };
            } finally {
                hideLoadingOverlay();
                setButtonLoading(verifyCheckBtn, false);
                isAuthActionInFlight = false;
                setAllAuthActionButtonsDisabled(false);
            }
            if (pendingPopup) {
                await showVerifyFeedback(pendingPopup.msg, pendingPopup.type, pendingPopup.title);
            }
        };
    }

    if (verifyResendBtn) {
        verifyResendBtn.onclick = async () => {
            if (isAuthActionInFlight || verifyResendBtn.dataset.cooldownActive) return;
            showVerifyFeedback('');
            isAuthActionInFlight = true;
            setAllAuthActionButtonsDisabled(true);
            let pendingPopup = null;
            try {
                await firebaseAdapter.sendVerificationEmail();
                logAuditEvent('email_verification_sent', { source: 'verify_gate' }).catch(() => {});
                startCooldownButton(verifyResendBtn, 60, 'Resend Verification Link');
                pendingPopup = {
                    msg: 'Verification link resent! Please check your inbox and spam folder.',
                    type: 'success',
                    title: 'Verification Email Sent'
                };
            } catch (err) {
                pendingPopup = {
                    msg: formatFirebaseAuthError(err),
                    type: 'error',
                    title: 'Resend Failed'
                };
            } finally {
                isAuthActionInFlight = false;
                setAllAuthActionButtonsDisabled(false);
            }
            if (pendingPopup) {
                await showVerifyFeedback(pendingPopup.msg, pendingPopup.type, pendingPopup.title);
            }
        };
    }

    if (verifyWrongEmailBtn) {
        verifyWrongEmailBtn.onclick = async () => {
            if (isAuthActionInFlight) return;
            const prevEmail = state.pendingEmailVerification?.email || firebaseAdapter.getCurrentUserSync()?.email || '';
            isAuthActionInFlight = true;
            setAllAuthActionButtonsDisabled(true);
            showLoadingOverlay('Resetting Signup...', 'Removing unverified account so you can fix your email.');
            let pendingPopup = null;
            let focusEmailAfter = false;
            try {
                await firebaseAdapter.deleteUnverifiedCurrentUser();
                state.pendingEmailVerification = null;
                await syncActiveProviderState();
                await updateAuthUI();
                await populateAccountData();
                setAuthMode('signup');
                if (emailInput && prevEmail) emailInput.value = prevEmail;
                pendingPopup = {
                    msg: 'You can now correct your email address and create your account again.',
                    type: 'info',
                    title: 'Signup Reset'
                };
                focusEmailAfter = true;
            } catch (err) {
                if (err?.code === 'auth/requires-recent-login') {
                    // Fallback: sign out if user waited too long before deleting
                    await firebaseAdapter.signOut().catch(() => {});
                    state.pendingEmailVerification = null;
                    await syncActiveProviderState();
                    await populateAccountData();
                    setAuthMode('signup');
                    if (emailInput && prevEmail) emailInput.value = prevEmail;
                } else {
                    pendingPopup = {
                        msg: formatFirebaseAuthError(err),
                        type: 'error',
                        title: 'Reset Failed'
                    };
                }
            } finally {
                hideLoadingOverlay();
                isAuthActionInFlight = false;
                setAllAuthActionButtonsDisabled(false);
            }
            if (pendingPopup) {
                await showAuthFeedback(pendingPopup.msg, pendingPopup.type, pendingPopup.title);
                if (focusEmailAfter) focusWithoutScroll(emailInput);
            }
        };
    }

    if (accountResendVerifyBtn) {
        accountResendVerifyBtn.onclick = async () => {
            if (isAuthActionInFlight || accountResendVerifyBtn.dataset.cooldownActive) return;
            isAuthActionInFlight = true;
            setAllAuthActionButtonsDisabled(true);
            try {
                await firebaseAdapter.sendVerificationEmail();
                logAuditEvent('email_verification_sent', { source: 'account_panel' }).catch(() => {});
                startCooldownButton(accountResendVerifyBtn, 60, 'Resend Link', 'Resend');
                showToast('Verification link sent! Check your inbox.', 3500, 'success');
            } catch (err) {
                showToast(formatFirebaseAuthError(err), 3500, 'warning');
            } finally {
                isAuthActionInFlight = false;
                setAllAuthActionButtonsDisabled(false);
            }
        };
    }

    if (accountRefreshVerifyBtn) {
        accountRefreshVerifyBtn.onclick = async () => {
            if (isAuthActionInFlight) return;
            isAuthActionInFlight = true;
            setAllAuthActionButtonsDisabled(true);
            setButtonLoading(accountRefreshVerifyBtn, true, 'Checking...');
            try {
                const reloaded = await firebaseAdapter.reloadCurrentUser();
                if (reloaded?.raw) {
                    await firebaseAdapter.ensureUserProfileDoc(reloaded.raw).catch(() => {});
                }
                await populateAccountData();
                if (reloaded?.emailVerified) {
                    showToast('Email verified!', 3000, 'success');
                } else {
                    showToast('Email still unverified. Click the link in your inbox first.', 3500, 'info');
                }
            } catch (err) {
                showToast(formatFirebaseAuthError(err), 3500, 'warning');
            } finally {
                setButtonLoading(accountRefreshVerifyBtn, false);
                isAuthActionInFlight = false;
                setAllAuthActionButtonsDisabled(false);
            }
        };
    }

    // 5b. 2-Step Change Email Modal (Firebase Email/Password Users Only)
    const changeEmailBtn = document.getElementById('change-email-btn');
    const changeEmailModal = document.getElementById('change-email-modal');
    const closeChangeEmailBtn = document.getElementById('close-change-email-modal-btn');
    const changeEmailDoneBtn = document.getElementById('change-email-done-btn');
    const changeEmailStep1Badge = document.getElementById('change-email-step1-badge');
    const changeEmailStep2Badge = document.getElementById('change-email-step2-badge');
    const changeEmailFeedback = document.getElementById('change-email-feedback');
    const changeEmailStep1 = document.getElementById('change-email-step1');
    const changeEmailStep2 = document.getElementById('change-email-step2');
    const changeEmailSentState = document.getElementById('change-email-sent-state');
    const changeEmailCurrentDisplay = document.getElementById('change-email-current-display');
    const changeEmailStep1Form = document.getElementById('change-email-step1-form');
    const changeEmailCurrentPwdInput = document.getElementById('change-email-current-password');
    const changeEmailVerifyPwdBtn = document.getElementById('change-email-verify-pwd-btn');
    const changeEmailStep2Form = document.getElementById('change-email-step2-form');
    const changeEmailNewInput = document.getElementById('change-email-new-input');
    const changeEmailSendLinkBtn = document.getElementById('change-email-send-link-btn');
    const changeEmailPendingTarget = document.getElementById('change-email-pending-target');
    const changeEmailCheckStatusBtn = document.getElementById('change-email-check-status-btn');

    let pendingChangeEmailTarget = '';

    const setChangeEmailFeedback = (msg, type = 'error', titleOverride = 'Change Email') => {
        if (!msg) {
            setPanelFeedback(changeEmailFeedback, '');
            return Promise.resolve();
        }
        return showAuthPopup(msg, type, titleOverride);
    };

    const setChangeEmailStep = (step) => {
        if (changeEmailStep1) changeEmailStep1.classList.toggle('hidden', step !== 1);
        if (changeEmailStep2) changeEmailStep2.classList.toggle('hidden', step !== 2);
        if (changeEmailSentState) changeEmailSentState.classList.toggle('hidden', step !== 3);

        if (changeEmailStep1Badge && changeEmailStep2Badge) {
            if (step === 1) {
                changeEmailStep1Badge.className = 'px-3 py-2 rounded-xl border bg-blue-600/20 border-blue-500/40 text-blue-300 text-center';
                changeEmailStep2Badge.className = 'px-3 py-2 rounded-xl border bg-gray-900/50 border-gray-700 text-gray-400 text-center';
            } else if (step === 2) {
                changeEmailStep1Badge.className = 'px-3 py-2 rounded-xl border bg-emerald-500/15 border-emerald-500/35 text-emerald-300 text-center';
                changeEmailStep2Badge.className = 'px-3 py-2 rounded-xl border bg-blue-600/20 border-blue-500/40 text-blue-300 text-center';
            } else {
                changeEmailStep1Badge.className = 'px-3 py-2 rounded-xl border bg-emerald-500/15 border-emerald-500/35 text-emerald-300 text-center';
                changeEmailStep2Badge.className = 'px-3 py-2 rounded-xl border bg-emerald-500/15 border-emerald-500/35 text-emerald-300 text-center';
            }
        }
    };

    const openChangeEmailModal = () => {
        if (isAuthActionInFlight || !changeEmailModal) return;
        if (!isAppOnline()) {
            showAuthPopup('Changing your email address requires an internet connection. Please reconnect and try again.', 'error', 'Internet Connection Required');
            return;
        }
        const user = firebaseAdapter.getCurrentUserSync();
        if (!user || !user.hasPasswordProvider) return;
        pendingChangeEmailTarget = '';
        if (changeEmailCurrentDisplay) changeEmailCurrentDisplay.textContent = user.email || '---';
        if (changeEmailCurrentPwdInput) changeEmailCurrentPwdInput.value = '';
        if (changeEmailNewInput) changeEmailNewInput.value = '';
        resetPasswordToggle('change-email-current-password');
        setChangeEmailFeedback('');
        setChangeEmailStep(1);
        openModalWithAnimation(changeEmailModal);
        setTimeout(() => focusWithoutScroll(changeEmailCurrentPwdInput), 60);
    };

    const resetChangeEmailModalState = () => {
        if (changeEmailCurrentPwdInput) changeEmailCurrentPwdInput.value = '';
        if (changeEmailNewInput) changeEmailNewInput.value = '';
        resetPasswordToggle('change-email-current-password');
        pendingChangeEmailTarget = '';
        setChangeEmailFeedback('');
        setChangeEmailStep(1);
    };

    const closeChangeEmailModal = () => {
        if (isAuthActionInFlight || !changeEmailModal) return;
        closeModalWithAnimation(changeEmailModal, resetChangeEmailModalState);
    };

    if (changeEmailBtn) changeEmailBtn.onclick = openChangeEmailModal;
    if (closeChangeEmailBtn) closeChangeEmailBtn.onclick = closeChangeEmailModal;
    if (changeEmailDoneBtn) changeEmailDoneBtn.onclick = closeChangeEmailModal;
    const wireAccountBottomSheet = (modalEl, closeFn, resetFn) => {
        if (!modalEl) return;
        const backdropEl = modalEl.firstElementChild;
        const contentEl = modalEl.lastElementChild;
        modalEl.onclick = (e) => {
            if (isModalBackdropClick(e, modalEl)) closeFn();
        };
        attachBottomSheetGestures({
            modalContainer: modalEl,
            contentEl,
            backdropEl,
            canDismiss: () => !isAuthActionInFlight,
            onClose: () => {
                if (!modalEl.classList.contains('hidden')) {
                    closeFn();
                } else if (typeof resetFn === 'function') {
                    resetFn();
                }
            }
        });
    };

    wireAccountBottomSheet(changeEmailModal, closeChangeEmailModal, resetChangeEmailModalState);

    if (changeEmailStep1Form) {
        changeEmailStep1Form.onsubmit = async (e) => {
            e.preventDefault();
            if (isAuthActionInFlight) return;
            if (!isAppOnline()) {
                await showAuthPopup('Changing your email address requires an internet connection. Please reconnect and try again.', 'error', 'Internet Connection Required');
                return;
            }
            setChangeEmailFeedback('');
            const pwd = changeEmailCurrentPwdInput?.value || '';
            if (!pwd) {
                await setChangeEmailFeedback('Please enter your current password.', 'error', 'Password Required');
                focusWithoutScroll(changeEmailCurrentPwdInput);
                return;
            }
            isAuthActionInFlight = true;
            setAllAuthActionButtonsDisabled(true);
            setButtonLoading(changeEmailVerifyPwdBtn, true, 'Verifying...');
            let pendingPopup = null;
            let focusNewEmail = false;
            try {
                await firebaseAdapter.reauthenticateWithPassword(pwd);
                if (changeEmailCurrentPwdInput) changeEmailCurrentPwdInput.value = '';
                resetPasswordToggle('change-email-current-password');
                setChangeEmailStep(2);
                pendingPopup = {
                    msg: 'Password verified! Enter your new email address next.',
                    type: 'success',
                    title: 'Password Verified'
                };
                focusNewEmail = true;
            } catch (err) {
                pendingPopup = {
                    msg: formatFirebaseAuthError(err),
                    type: 'error',
                    title: 'Verification Failed'
                };
            } finally {
                setButtonLoading(changeEmailVerifyPwdBtn, false);
                isAuthActionInFlight = false;
                setAllAuthActionButtonsDisabled(false);
            }
            if (pendingPopup) {
                await setChangeEmailFeedback(pendingPopup.msg, pendingPopup.type, pendingPopup.title);
                if (focusNewEmail) focusWithoutScroll(changeEmailNewInput);
            }
        };
    }

    if (changeEmailStep2Form) {
        changeEmailStep2Form.onsubmit = async (e) => {
            e.preventDefault();
            if (isAuthActionInFlight) return;
            if (!isAppOnline()) {
                await showAuthPopup('Changing your email address requires an internet connection. Please reconnect and try again.', 'error', 'Internet Connection Required');
                return;
            }
            setChangeEmailFeedback('');
            const currentEmail = (firebaseAdapter.getCurrentUserSync()?.email || '').trim().toLowerCase();
            const newEmail = (changeEmailNewInput?.value || '').trim();
            if (!newEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
                await setChangeEmailFeedback('Please enter a valid new email address.', 'error', 'Invalid Email');
                focusWithoutScroll(changeEmailNewInput);
                return;
            }
            if (currentEmail && newEmail.toLowerCase() === currentEmail) {
                await setChangeEmailFeedback('New email address must be different from your current email.', 'error', 'Invalid Email');
                focusWithoutScroll(changeEmailNewInput);
                return;
            }

            isAuthActionInFlight = true;
            setAllAuthActionButtonsDisabled(true);
            setButtonLoading(changeEmailSendLinkBtn, true, 'Sending Link...');
            let pendingPopup = null;
            try {
                // Enforce email OTP verification before changing email address
                try {
                    await promptOtpVerification({
                        email: newEmail,
                        securityAction: 'change_email',
                        getIdToken: () => firebaseAdapter.getIdToken(true)
                    });
                } catch (otpErr) {
                    setChangeEmailFeedback('Email change cancelled: verification was not completed.', 'error', 'Verification Cancelled');
                    throw new Error('otp_cancelled');
                }
                await firebaseAdapter.requestEmailChange(newEmail);
                logAuditEvent('email_change_requested', { newEmail }).catch(() => {});
                pendingChangeEmailTarget = newEmail;
                if (changeEmailPendingTarget) changeEmailPendingTarget.textContent = newEmail;
                setChangeEmailFeedback('');
                setChangeEmailStep(3);
            } catch (err) {
                if (err?.code === 'auth/requires-recent-login') {
                    setChangeEmailStep(1);
                }
                pendingPopup = {
                    msg: formatFirebaseAuthError(err),
                    type: 'error',
                    title: 'Change Email Failed'
                };
            } finally {
                setButtonLoading(changeEmailSendLinkBtn, false);
                isAuthActionInFlight = false;
                setAllAuthActionButtonsDisabled(false);
            }
            if (pendingPopup) {
                await setChangeEmailFeedback(pendingPopup.msg, pendingPopup.type, pendingPopup.title);
            }
        };
    }

    if (changeEmailCheckStatusBtn) {
        changeEmailCheckStatusBtn.onclick = async () => {
            if (isAuthActionInFlight) return;
            if (!isAppOnline()) {
                await showAuthPopup('Checking email update status requires an internet connection. Please reconnect and try again.', 'error', 'Internet Connection Required');
                return;
            }
            setChangeEmailFeedback('');
            isAuthActionInFlight = true;
            setAllAuthActionButtonsDisabled(true);
            setButtonLoading(changeEmailCheckStatusBtn, true, 'Checking...');
            let pendingPopup = null;
            try {
                const reloaded = await firebaseAdapter.reloadCurrentUser();
                const updatedEmail = reloaded?.email || '';
                if (pendingChangeEmailTarget && updatedEmail.toLowerCase() === pendingChangeEmailTarget.toLowerCase()) {
                    if (reloaded?.raw) {
                        await firebaseAdapter.ensureUserProfileDoc(reloaded.raw).catch(() => {});
                    }
                    await syncActiveProviderState();
                    await updateAuthUI();
                    await populateAccountData();
                    isAuthActionInFlight = false;
                    closeChangeEmailModal();
                    showToast(`Email updated to ${updatedEmail}!`, 3500, 'success');
                } else {
                    pendingPopup = {
                        msg: 'Not updated yet — please click the verification link in your new email inbox first.',
                        type: 'info',
                        title: 'Change Email Pending'
                    };
                }
            } catch (err) {
                if (err?.code === 'auth/user-token-expired' || err?.code === 'auth/invalid-user-token') {
                    // Expected Firebase behavior once verifyBeforeUpdateEmail link completes: old token is revoked
                    const nextEmail = pendingChangeEmailTarget;
                    await signOutActiveProvider().catch(() => {});
                    await syncActiveProviderState();
                    await updateAuthUI();
                    await populateAccountData();
                    isAuthActionInFlight = false;
                    closeChangeEmailModal();
                    setAuthMode('signin');
                    if (emailInput && nextEmail) emailInput.value = nextEmail;
                    pendingPopup = {
                        msg: 'Email updated! Please sign in with your new email address.',
                        type: 'success',
                        title: 'Email Updated'
                    };
                } else {
                    pendingPopup = {
                        msg: formatFirebaseAuthError(err),
                        type: 'error',
                        title: 'Change Email Failed'
                    };
                }
            } finally {
                setButtonLoading(changeEmailCheckStatusBtn, false);
                isAuthActionInFlight = false;
                setAllAuthActionButtonsDisabled(false);
            }
            if (pendingPopup) {
                await showAuthPopup(pendingPopup.msg, pendingPopup.type, pendingPopup.title);
            }
        };
    }

    // 5b-2. Change Password Modal (Nodal Email/Password Users Only)
    const changePasswordBtn = document.getElementById('change-password-btn');
    const changePasswordModal = document.getElementById('change-password-modal');
    const closeChangePasswordBtn = document.getElementById('close-change-password-modal-btn');
    const changePasswordForm = document.getElementById('change-password-form');
    const changePasswordOldInput = document.getElementById('change-password-old-input');
    const changePasswordNewInput = document.getElementById('change-password-new-input');
    const changePasswordConfirmInput = document.getElementById('change-password-confirm-input');
    const changePasswordSubmitBtn = document.getElementById('change-password-submit-btn');

    const resetChangePasswordModalInputs = () => {
        if (changePasswordOldInput) changePasswordOldInput.value = '';
        if (changePasswordNewInput) changePasswordNewInput.value = '';
        if (changePasswordConfirmInput) changePasswordConfirmInput.value = '';
        resetPasswordToggle('change-password-old-input');
        resetPasswordToggle('change-password-new-input');
        resetPasswordToggle('change-password-confirm-input');
    };

    const openChangePasswordModal = () => {
        if (isAuthActionInFlight || !changePasswordModal) return;
        if (!isAppOnline()) {
            showAuthPopup('Changing your password requires an internet connection. Please reconnect and try again.', 'error', 'Internet Connection Required');
            return;
        }
        if (!canShowChangePasswordForAccount(getActiveAuthProvider(), firebaseAdapter.getCurrentUserSync())) return;
        resetChangePasswordModalInputs();
        openModalWithAnimation(changePasswordModal);
        setTimeout(() => focusWithoutScroll(changePasswordOldInput), 60);
    };

    const closeChangePasswordModal = () => {
        if (isAuthActionInFlight || !changePasswordModal) return;
        closeModalWithAnimation(changePasswordModal, () => {
            resetChangePasswordModalInputs();
        });
    };

    if (changePasswordBtn) changePasswordBtn.onclick = openChangePasswordModal;
    if (closeChangePasswordBtn) closeChangePasswordBtn.onclick = closeChangePasswordModal;
    wireAccountBottomSheet(changePasswordModal, closeChangePasswordModal, resetChangePasswordModalInputs);

    if (changePasswordForm) {
        changePasswordForm.onsubmit = async (e) => {
            e.preventDefault();
            if (isAuthActionInFlight) return;
            if (!canShowChangePasswordForAccount(getActiveAuthProvider(), firebaseAdapter.getCurrentUserSync())) {
                closeChangePasswordModal();
                return;
            }

            if (!isAppOnline()) {
                await showAuthPopup('Changing your password requires an internet connection. Please reconnect and try again.', 'error', 'Offline Mode');
                return;
            }

            const oldPwd = changePasswordOldInput?.value || '';
            const newPwd = changePasswordNewInput?.value || '';
            const confirmPwd = changePasswordConfirmInput?.value || '';

            const check = validateChangePasswordInputs(oldPwd, newPwd, confirmPwd);
            if (!check.valid) {
                await showAuthPopup(check.error, 'error', check.title || 'Invalid Password');
                if (check.field === 'old') focusWithoutScroll(changePasswordOldInput);
                else if (check.field === 'new') focusWithoutScroll(changePasswordNewInput);
                else focusWithoutScroll(changePasswordConfirmInput);
                return;
            }

            isAuthActionInFlight = true;
            setAllAuthActionButtonsDisabled(true);
            setButtonLoading(changePasswordSubmitBtn, true, 'Updating...');
            let pendingPopup = null;
            let didUpdate = false;
            try {
                const currentUser = firebaseAdapter.getCurrentUserSync();
                const currentEmail = (currentUser && currentUser.email) || '';
                // Re-authenticate with current password first so auth_time is updated before signing the refreshed OTP cookie
                await firebaseAdapter.reauthenticateWithPassword(oldPwd);
                // Enforce email OTP verification before changing password
                if (currentEmail) {
                    try {
                        await promptOtpVerification({
                            email: currentEmail,
                            securityAction: 'change_password',
                            getIdToken: () => firebaseAdapter.getIdToken(true)
                        });
                    } catch (otpErr) {
                        setButtonLoading(changePasswordSubmitBtn, false);
                        isAuthActionInFlight = false;
                        setAllAuthActionButtonsDisabled(false);
                        await showAuthPopup('Password change cancelled: verification was not completed.', 'error', 'Verification Cancelled');
                        return;
                    }
                }
                await firebaseAdapter.changePassword(oldPwd, newPwd, { skipReauth: true });
                didUpdate = true;
                logAuditEvent('password_changed', { provider: 'firebase' }).catch(() => {});
            } catch (err) {
                const isWrongOldPwd = err?.code === 'auth/wrong-password' || err?.code === 'auth/invalid-credential' || err?.code === 'auth/invalid-login-credentials';
                pendingPopup = {
                    msg: isWrongOldPwd
                        ? 'Your current password is incorrect. Please check and try again.'
                        : formatFirebaseAuthError(err),
                    type: 'error',
                    title: 'Change Password Failed'
                };
            } finally {
                setButtonLoading(changePasswordSubmitBtn, false);
                isAuthActionInFlight = false;
                setAllAuthActionButtonsDisabled(false);
            }

            if (didUpdate) {
                closeChangePasswordModal();
                showToast('Password updated successfully!', 3500, 'success');
            }
            if (pendingPopup) {
                await showAuthPopup(pendingPopup.msg, pendingPopup.type, pendingPopup.title);
                if (!didUpdate) focusWithoutScroll(changePasswordOldInput);
            }
        };
    }

    // 5b-3. Add Password Modal (Google-Signed-In Nodal Accounts Only)
    const addPasswordBtn = document.getElementById('add-password-btn');
    const addPasswordModal = document.getElementById('add-password-modal');
    const closeAddPasswordBtn = document.getElementById('close-add-password-modal-btn');
    const addPasswordForm = document.getElementById('add-password-form');
    const addPasswordEmailDisplay = document.getElementById('add-password-email-display');
    const addPasswordNewInput = document.getElementById('add-password-new-input');
    const addPasswordConfirmInput = document.getElementById('add-password-confirm-input');
    const addPasswordSubmitBtn = document.getElementById('add-password-submit-btn');

    const resetAddPasswordModalInputs = () => {
        if (addPasswordNewInput) addPasswordNewInput.value = '';
        if (addPasswordConfirmInput) addPasswordConfirmInput.value = '';
        resetPasswordToggle('add-password-new-input');
        resetPasswordToggle('add-password-confirm-input');
    };

    const openAddPasswordModal = () => {
        if (isAuthActionInFlight || !addPasswordModal) return;
        if (!isAppOnline()) {
            showAuthPopup('Adding a password requires an internet connection. Please reconnect and try again.', 'error', 'Internet Connection Required');
            return;
        }
        const user = firebaseAdapter.getCurrentUserSync();
        if (!canShowAddPasswordForAccount(getActiveAuthProvider(), user)) return;
        if (addPasswordEmailDisplay) {
            addPasswordEmailDisplay.textContent = user.email || '---';
        }
        resetAddPasswordModalInputs();
        openModalWithAnimation(addPasswordModal);
        setTimeout(() => focusWithoutScroll(addPasswordNewInput), 60);
    };

    const closeAddPasswordModal = () => {
        if (isAuthActionInFlight || !addPasswordModal) return;
        closeModalWithAnimation(addPasswordModal, () => {
            resetAddPasswordModalInputs();
        });
    };

    if (addPasswordBtn) addPasswordBtn.onclick = openAddPasswordModal;
    if (closeAddPasswordBtn) closeAddPasswordBtn.onclick = closeAddPasswordModal;
    wireAccountBottomSheet(addPasswordModal, closeAddPasswordModal, resetAddPasswordModalInputs);

    if (addPasswordForm) {
        addPasswordForm.onsubmit = async (e) => {
            e.preventDefault();
            if (isAuthActionInFlight) return;
            if (!canShowAddPasswordForAccount(getActiveAuthProvider(), firebaseAdapter.getCurrentUserSync())) {
                closeAddPasswordModal();
                return;
            }

            if (!isAppOnline()) {
                await showAuthPopup('Adding a password requires an internet connection. Please reconnect and try again.', 'error', 'Offline Mode');
                return;
            }

            const newPwd = addPasswordNewInput?.value || '';
            const confirmPwd = addPasswordConfirmInput?.value || '';

            const check = validateAddPasswordInputs(newPwd, confirmPwd);
            if (!check.valid) {
                await showAuthPopup(check.error, 'error', check.title || 'Invalid Password');
                if (check.field === 'new') focusWithoutScroll(addPasswordNewInput);
                else focusWithoutScroll(addPasswordConfirmInput);
                return;
            }

            isAuthActionInFlight = true;
            setAllAuthActionButtonsDisabled(true);
            setButtonLoading(addPasswordSubmitBtn, true, 'Saving...');
            let pendingPopup = null;
            let didLink = false;
            try {
                await firebaseAdapter.addPasswordToGoogleAccount(newPwd);
                await syncActiveProviderState();
                await populateAccountData();
                didLink = true;
                logAuditEvent('password_added', { provider: 'firebase' }).catch(() => {});
                pendingPopup = {
                    msg: 'Password added! You can now sign in with Google or your email & password.',
                    type: 'success',
                    title: 'Password Added'
                };
            } catch (err) {
                const msg = err?.code === 'auth/popup-closed-by-user'
                    ? 'Google verification was closed before finishing. Please try again to add a password.'
                    : formatFirebaseAuthError(err);
                pendingPopup = {
                    msg,
                    type: 'error',
                    title: 'Add Password Failed'
                };
            } finally {
                setButtonLoading(addPasswordSubmitBtn, false);
                isAuthActionInFlight = false;
                setAllAuthActionButtonsDisabled(false);
            }

            if (didLink) {
                closeAddPasswordModal();
                showToast('Password added! You can now sign in with Google or email & password.', 3500, 'success');
            }
            if (pendingPopup) {
                await showAuthPopup(pendingPopup.msg, pendingPopup.type, pendingPopup.title);
                if (!didLink) focusWithoutScroll(addPasswordNewInput);
            }
        };
    }

    // 5b-4. Link / Unlink OAuth Providers (Google, GitHub, Microsoft — Nodal Accounts Only)
    for (const meta of OAUTH_UI_PROVIDERS) {
        const linkBtn = document.getElementById(meta.linkBtnId);
        const unlinkBtn = document.getElementById(meta.unlinkBtnId);

        if (linkBtn) {
            linkBtn.onclick = async () => {
                if (isAuthActionInFlight) return;
                const user = firebaseAdapter.getCurrentUserSync();
                if (!canLinkOAuthProviderForAccount(getActiveAuthProvider(), user, meta.key)) return;

                if (!isAppOnline()) {
                    await showAuthPopup(`Linking ${meta.label} requires an internet connection. Please reconnect and try again.`, 'error', 'Internet Connection Required');
                    return;
                }

                isAuthActionInFlight = true;
                setAllAuthActionButtonsDisabled(true);
                setButtonLoading(linkBtn, true, 'Linking...', { iconOnlyOnMobile: true });
                let pendingPopup = null;
                let didLink = false;
                try {
                    const linkUser = firebaseAdapter.getCurrentUserSync();
                    const linkEmail = (linkUser && linkUser.email) || '';
                    // Enforce email OTP verification before linking OAuth provider
                    if (linkEmail) {
                        try {
                            await promptOtpVerification({
                                email: linkEmail,
                                securityAction: 'link_provider',
                                getIdToken: () => firebaseAdapter.getIdToken(true)
                            });
                        } catch (otpErr) {
                            setButtonLoading(linkBtn, false);
                            isAuthActionInFlight = false;
                            setAllAuthActionButtonsDisabled(false);
                            await showAuthPopup(`${meta.label} linking cancelled: verification was not completed.`, 'error', 'Verification Cancelled');
                            return;
                        }
                    }
                    await firebaseAdapter.linkOAuthProvider(meta.key);
                    await syncActiveProviderState();
                    await populateAccountData();
                    didLink = true;
                    logAuditEvent('oauth_linked', { oauthProvider: meta.key }).catch(() => {});
                    pendingPopup = {
                        msg: `${meta.label} account linked! You can now sign in with ${meta.label} on this Nodal Account.`,
                        type: 'success',
                        title: `${meta.label} Linked`
                    };
                } catch (err) {
                    const msg = err?.code === 'auth/popup-closed-by-user'
                        ? `${meta.label} linking window was closed before completing.`
                        : formatFirebaseAuthError(err);
                    pendingPopup = {
                        msg,
                        type: 'error',
                        title: `Link ${meta.label} Failed`
                    };
                } finally {
                    setButtonLoading(linkBtn, false);
                    isAuthActionInFlight = false;
                    setAllAuthActionButtonsDisabled(false);
                }

                if (didLink) {
                    showToast(`${meta.label} account linked!`, 3500, 'success');
                }
                if (pendingPopup) {
                    await showAuthPopup(pendingPopup.msg, pendingPopup.type, pendingPopup.title);
                }
            };
        }

        if (unlinkBtn) {
            unlinkBtn.onclick = async () => {
                if (isAuthActionInFlight) return;
                const user = firebaseAdapter.getCurrentUserSync();
                if (!canUnlinkOAuthProviderForAccount(getActiveAuthProvider(), user, meta.key)) return;

                if (!isAppOnline()) {
                    await showAuthPopup(`Unlinking ${meta.label} requires an internet connection. Please reconnect and try again.`, 'error', 'Internet Connection Required');
                    return;
                }

                const remainingMethods = [];
                if (user?.hasPasswordProvider) {
                    remainingMethods.push(user?.email ? `your email (${user.email}) & password` : 'email & password');
                }
                for (const other of OAUTH_UI_PROVIDERS) {
                    if (other.key !== meta.key && user?.[other.hasFlag]) {
                        remainingMethods.push(other.label);
                    }
                }
                const remainingText = remainingMethods.length > 0
                    ? `You will still be able to sign in with ${remainingMethods.join(' or ')}.`
                    : 'Your other linked sign-in method remains active.';

                const confirmed = await customConfirm(
                    `Unlinking your ${meta.label} account removes one-click ${meta.label} sign-in. ${remainingText}`,
                    `Unlink ${meta.label} Account?`,
                    `Unlink ${meta.label}`,
                    'Cancel',
                    true
                );
                if (!confirmed) return;

                isAuthActionInFlight = true;
                setAllAuthActionButtonsDisabled(true);
                setButtonLoading(unlinkBtn, true, 'Unlinking...', { iconOnlyOnMobile: true });
                let pendingPopup = null;
                let didUnlink = false;
                try {
                    const unlinkUser = firebaseAdapter.getCurrentUserSync();
                    const unlinkEmail = (unlinkUser && unlinkUser.email) || '';
                    // Enforce email OTP verification before unlinking OAuth provider
                    if (unlinkEmail) {
                        try {
                            await promptOtpVerification({
                                email: unlinkEmail,
                                securityAction: 'unlink_provider',
                                getIdToken: () => firebaseAdapter.getIdToken(true)
                            });
                        } catch (otpErr) {
                            setButtonLoading(unlinkBtn, false);
                            isAuthActionInFlight = false;
                            setAllAuthActionButtonsDisabled(false);
                            await showAuthPopup(`${meta.label} unlinking cancelled: verification was not completed.`, 'error', 'Verification Cancelled');
                            return;
                        }
                    }
                    await firebaseAdapter.unlinkOAuthProvider(meta.key);
                    await syncActiveProviderState();
                    await populateAccountData();
                    didUnlink = true;
                    logAuditEvent('oauth_unlinked', { oauthProvider: meta.key }).catch(() => {});
                    pendingPopup = {
                        msg: `${meta.label} account unlinked. ${remainingText}`,
                        type: 'success',
                        title: `${meta.label} Unlinked`
                    };
                } catch (err) {
                    pendingPopup = {
                        msg: formatFirebaseAuthError(err),
                        type: 'error',
                        title: `Unlink ${meta.label} Failed`
                    };
                } finally {
                    setButtonLoading(unlinkBtn, false);
                    isAuthActionInFlight = false;
                    setAllAuthActionButtonsDisabled(false);
                }

                if (didUnlink) {
                    showToast(`${meta.label} account unlinked.`, 3500, 'success');
                }
                if (pendingPopup) {
                    await showAuthPopup(pendingPopup.msg, pendingPopup.type, pendingPopup.title);
                }
            };
        }
    }

    // 5c. Change Username Modal (Firebase Unique Usernames)
    const editUsernameBtn = document.getElementById('firebase-edit-username-btn');
    const changeUsernameModal = document.getElementById('change-username-modal');
    const closeChangeUsernameBtn = document.getElementById('close-change-username-modal-btn');
    const changeUsernameCurrentDisplay = document.getElementById('change-username-current-display');
    const changeUsernameForm = document.getElementById('change-username-form');
    const changeUsernameInput = document.getElementById('change-username-input');
    const changeUsernameHint = document.getElementById('change-username-availability-hint');
    const changeUsernameFeedback = document.getElementById('change-username-feedback');
    const changeUsernameSubmitBtn = document.getElementById('change-username-submit-btn');

    let usernameCheckTimer = null;

    const setChangeUsernameFeedback = (msg, type = 'error', titleOverride = 'Change Username') => {
        if (!msg) {
            setPanelFeedback(changeUsernameFeedback, '');
            return Promise.resolve();
        }
        return showAuthPopup(msg, type, titleOverride);
    };

    const setUsernameAvailabilityHint = (text, tone = 'muted') => {
        if (!changeUsernameHint) return;
        changeUsernameHint.textContent = text;
        changeUsernameHint.className = tone === 'success'
            ? 'text-[11px] font-semibold text-emerald-400'
            : tone === 'error'
                ? 'text-[11px] font-semibold text-red-400'
                : 'text-[11px] font-semibold text-gray-400';
    };

    const openChangeUsernameModal = () => {
        if (isAuthActionInFlight || !changeUsernameModal) return;
        if (!isAppOnline()) {
            showAuthPopup('Changing your username requires an internet connection. Please reconnect and try again.', 'error', 'Internet Connection Required');
            return;
        }
        const user = firebaseAdapter.getCurrentUserSync();
        if (!user) return;
        if (changeUsernameCurrentDisplay) {
            changeUsernameCurrentDisplay.textContent = user.username ? `@${user.username}` : 'Not set';
        }
        if (changeUsernameInput) changeUsernameInput.value = user.username || '';
        setChangeUsernameFeedback('');
        setUsernameAvailabilityHint('');
        openModalWithAnimation(changeUsernameModal);
        setTimeout(() => focusWithoutScroll(changeUsernameInput), 60);
    };

    const resetChangeUsernameModalState = () => {
        if (usernameCheckTimer) {
            clearTimeout(usernameCheckTimer);
            usernameCheckTimer = null;
        }
        if (changeUsernameInput) changeUsernameInput.value = '';
        setChangeUsernameFeedback('');
        setUsernameAvailabilityHint('');
    };

    const closeChangeUsernameModal = () => {
        if (isAuthActionInFlight || !changeUsernameModal) return;
        closeModalWithAnimation(changeUsernameModal, resetChangeUsernameModalState);
    };

    if (editUsernameBtn) editUsernameBtn.onclick = openChangeUsernameModal;
    if (closeChangeUsernameBtn) closeChangeUsernameBtn.onclick = closeChangeUsernameModal;
    wireAccountBottomSheet(changeUsernameModal, closeChangeUsernameModal, resetChangeUsernameModalState);

    if (changeUsernameInput) {
        changeUsernameInput.oninput = () => {
            if (usernameCheckTimer) clearTimeout(usernameCheckTimer);
            setChangeUsernameFeedback('');
            const raw = changeUsernameInput.value;
            if (!raw.trim()) {
                setUsernameAvailabilityHint('');
                return;
            }
            const check = validateUsername(raw);
            if (!check.valid) {
                setUsernameAvailabilityHint('Invalid format', 'error');
                return;
            }
            const currentNorm = normalizeUsername(firebaseAdapter.getCurrentUserSync()?.username || '');
            if (currentNorm && check.normalized === currentNorm) {
                setUsernameAvailabilityHint('Current username', 'muted');
                return;
            }
            setUsernameAvailabilityHint('Checking...', 'muted');
            usernameCheckTimer = setTimeout(async () => {
                try {
                    const res = await firebaseAdapter.isUsernameAvailable(check.normalized);
                    if (normalizeUsername(changeUsernameInput.value) !== check.normalized) return;
                    if (res.available) {
                        setUsernameAvailabilityHint('Available', 'success');
                    } else {
                        setUsernameAvailabilityHint(res.error ? 'Unavailable' : 'Already taken', 'error');
                    }
                } catch {
                    setUsernameAvailabilityHint('');
                }
            }, 350);
        };
    }

    if (changeUsernameForm) {
        changeUsernameForm.onsubmit = async (e) => {
            e.preventDefault();
            if (isAuthActionInFlight) return;
            if (!isAppOnline()) {
                await showAuthPopup('Changing your username requires an internet connection. Please reconnect and try again.', 'error', 'Internet Connection Required');
                return;
            }
            setChangeUsernameFeedback('');
            const check = validateUsername(changeUsernameInput?.value || '');
            if (!check.valid) {
                await setChangeUsernameFeedback(check.error, 'error', 'Invalid Username');
                focusWithoutScroll(changeUsernameInput);
                return;
            }
            const currentNorm = normalizeUsername(firebaseAdapter.getCurrentUserSync()?.username || '');
            if (currentNorm && check.normalized === currentNorm) {
                await setChangeUsernameFeedback('Enter a different username to update.', 'error', 'Change Username');
                focusWithoutScroll(changeUsernameInput);
                return;
            }

            isAuthActionInFlight = true;
            setAllAuthActionButtonsDisabled(true);
            setButtonLoading(changeUsernameSubmitBtn, true, 'Saving...');
            let pendingPopup = null;
            try {
                const updated = await firebaseAdapter.changeUsername(check.normalized);
                if (updated) state.currentUser = updated;
                logAuditEvent('username_changed', { username: check.normalized }).catch(() => {});
                await syncActiveProviderState();
                await updateAuthUI();
                await populateAccountData();
                isAuthActionInFlight = false;
                closeChangeUsernameModal();
                showToast(`Username updated to @${check.normalized}!`, 3000, 'success');
            } catch (err) {
                pendingPopup = {
                    msg: formatFirebaseAuthError(err),
                    type: 'error',
                    title: 'Change Username Failed'
                };
            } finally {
                setButtonLoading(changeUsernameSubmitBtn, false);
                isAuthActionInFlight = false;
                setAllAuthActionButtonsDisabled(false);
            }
            if (pendingPopup) {
                await setChangeUsernameFeedback(pendingPopup.msg, pendingPopup.type, pendingPopup.title);
            }
        };
    }

    // 5b. Change Account Name modal
    const changeAccountNameBtn = document.getElementById('change-account-name-btn');
    const changeAccountNameModal = document.getElementById('change-account-name-modal');
    const closeChangeAccountNameBtn = document.getElementById('close-change-account-name-modal-btn');
    const cancelChangeAccountNameBtn = document.getElementById('cancel-change-account-name-btn');
    const changeAccountNameForm = document.getElementById('change-account-name-form');
    const changeAccountNameInput = document.getElementById('change-account-name-input');
    const changeAccountNameFeedback = document.getElementById('change-account-name-feedback');
    const changeAccountNameSubmitBtn = document.getElementById('change-account-name-submit-btn');

    const setChangeAccountNameFeedback = (msg, type = 'error', titleOverride = 'Change Account Name') => {
        if (!msg) {
            setPanelFeedback(changeAccountNameFeedback, '');
            return Promise.resolve();
        }
        return showAuthPopup(msg, type, titleOverride);
    };

    const openChangeAccountNameModal = () => {
        if (isAuthActionInFlight || !changeAccountNameModal) return;
        if (!isAppOnline()) {
            showAuthPopup('Changing your account name requires an internet connection. Please reconnect and try again.', 'error', 'Internet Connection Required');
            return;
        }
        const user = firebaseAdapter.getCurrentUserSync() || state.currentUser;
        if (!user) return;
        const currentName = user.displayName || localStorage.getItem('nodal_cached_username') || '';
        if (changeAccountNameInput) changeAccountNameInput.value = currentName;
        setChangeAccountNameFeedback('');
        openModalWithAnimation(changeAccountNameModal);
        setTimeout(() => focusWithoutScroll(changeAccountNameInput), 60);
    };

    const resetChangeAccountNameModalState = () => {
        if (changeAccountNameInput) changeAccountNameInput.value = '';
        setChangeAccountNameFeedback('');
    };

    const closeChangeAccountNameModal = () => {
        if (isAuthActionInFlight || !changeAccountNameModal) return;
        closeModalWithAnimation(changeAccountNameModal, resetChangeAccountNameModalState);
    };

    if (changeAccountNameBtn) changeAccountNameBtn.onclick = openChangeAccountNameModal;
    if (closeChangeAccountNameBtn) closeChangeAccountNameBtn.onclick = closeChangeAccountNameModal;
    if (cancelChangeAccountNameBtn) cancelChangeAccountNameBtn.onclick = closeChangeAccountNameModal;
    wireAccountBottomSheet(changeAccountNameModal, closeChangeAccountNameModal, resetChangeAccountNameModalState);

    if (changeAccountNameForm) {
        changeAccountNameForm.onsubmit = async (e) => {
            e.preventDefault();
            if (isAuthActionInFlight) return;
            if (!isAppOnline()) {
                await showAuthPopup('Changing your account name requires an internet connection. Please reconnect and try again.', 'error', 'Internet Connection Required');
                return;
            }
            setChangeAccountNameFeedback('');
            const newName = (changeAccountNameInput?.value || '').trim();
            if (!newName) {
                await setChangeAccountNameFeedback('Please enter an account name.', 'error', 'Account Name Required');
                focusWithoutScroll(changeAccountNameInput);
                return;
            }
            if (newName.length > 60) {
                await setChangeAccountNameFeedback('Account name must be 60 characters or fewer.', 'error', 'Invalid Account Name');
                focusWithoutScroll(changeAccountNameInput);
                return;
            }

            const prevUser = firebaseAdapter.getCurrentUser?.() || null;
            const prevName = prevUser?.displayName || elements.authBtnText?.textContent?.trim() || '';

            // Optimistically apply new name and close modal immediately
            isAuthActionInFlight = true;
            applyLiveDisplayNameToDom(newName);
            setSyncing('syncing');
            closeChangeAccountNameModal();
            showToast(`Account name updated to: ${newName}`, 2500, 'success');

            try {
                const updated = await firebaseAdapter.updateDisplayName(newName);
                applyLiveDisplayNameToDom(newName, updated);
                setSyncing('synced');
                logAuditEvent('display_name_changed', { displayName: newName, provider: 'firebase' }).catch(() => {});
                await updateAuthUI();
                applyLiveDisplayNameToDom(newName, updated);
            } catch (err) {
                if (prevName) applyLiveDisplayNameToDom(prevName, prevUser);
                setSyncing('offline');
                showToast(`Could not save account name: ${formatFirebaseAuthError(err)}`, 4000, 'error');
            } finally {
                setButtonLoading(changeAccountNameSubmitBtn, false);
                isAuthActionInFlight = false;
                setAllAuthActionButtonsDisabled(false);
            }
        };
    }

    // 6. Legacy account migration redirect (to the old domain's migration flow)
    const handleLegacyMigrationClick = async () => {
        const { getNewDomainMigrationRedirectUrl } = await import('../domainMigration.js');
        window.location.href = getNewDomainMigrationRedirectUrl();
    };
    const accountLoginBtn = document.getElementById('account-login-btn');
    if (accountLoginBtn) {
        accountLoginBtn.onclick = handleLegacyMigrationClick;
    }
    const firstLaunchLegacyLoginBtn = document.getElementById('first-launch-legacy-login-btn');
    if (firstLaunchLegacyLoginBtn) {
        firstLaunchLegacyLoginBtn.onclick = handleLegacyMigrationClick;
    }

    // 7. Reduce Motion Toggles (Website-wide accessibility setting)
    const reduceMotionToggle = document.getElementById('reduce-motion-toggle');
    if (reduceMotionToggle) {
        reduceMotionToggle.onchange = (e) => {
            setReduceMotion(e.target.checked);
        };
    }
    const reduceMotionToggleLoggedOut = document.getElementById('reduce-motion-toggle-logged-out');
    if (reduceMotionToggleLoggedOut) {
        reduceMotionToggleLoggedOut.onchange = (e) => {
            setReduceMotion(e.target.checked);
        };
    }

    // 8. Reduce Transparency & Blur Toggles (Website-wide accessibility & perf setting)
    const reduceTransparencyToggle = document.getElementById('reduce-transparency-toggle');
    if (reduceTransparencyToggle) {
        reduceTransparencyToggle.onchange = (e) => {
            setReduceTransparency(e.target.checked);
        };
    }
    const reduceTransparencyToggleLoggedOut = document.getElementById('reduce-transparency-toggle-logged-out');
    if (reduceTransparencyToggleLoggedOut) {
        reduceTransparencyToggleLoggedOut.onchange = (e) => {
            setReduceTransparency(e.target.checked);
        };
    }
}
