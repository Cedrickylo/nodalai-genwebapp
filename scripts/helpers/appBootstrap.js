import { elements, state, constants } from '../state.js';
import { getActiveAuthProvider, isAnyCloudAccountSignedIn } from '../authProvider.js';
import { firebaseAdapter } from '../adapters/firebaseAdapter.js';
import {
    getEncryptedStorageItem,
    setEncryptedStorageItem,
    purgeLegacyLocalStorageKeys
} from '../quiz/quizCrypto.js';
import { getOfflineDownloadedQuizzes } from '../quiz/quizOffline.js';
import { attachBottomSheetGestures } from '../bottomSheet.js';
import { logAuditEvent } from '../auditLogger.js';
import { isAppOnline, withTimeout, onConnectivityChange } from '../networkStatus.js';
import { initTutorialSystem } from '../tutorial.js';
import {
    syncReduceMotionCheckboxes,
    isReduceMotionActive,
    applyAutoReduceMotionRuntime,
    setReduceMotion,
    initAutoReduceTransparencyCheck,
    initDeviceOrientationLockCheck
} from './deviceAndSw.js';
import {
    openModalWithAnimation,
    closeModalWithAnimation,
    isModalBackdropClick,
    openCookiePreferencesModal,
    showToast
} from './modals.js';
import { getLocalGenerationLog } from './quotas.js';
import { getTurnstileToken } from './turnstile.js';
import {
    getAllQuizTakesDb,
    persistQuizTakesDb,
    getQuizDB
} from './cloudSync.js';
import {
    getActiveViewId,
    viewToHash,
    hashToView,
    clearSubState,
    showView
} from './router.js';
import {
    refreshHistory,
    handleDifficultyChange,
    handleTimeToggle,
    handleAttemptToggle,
    validateAllInputs
} from './quizCustomize.js';
import { closeHistoryActionsModal } from './shareModal.js';

const { customizeSection, customizeContent } = elements;
const { DB_NAME, IN_PROGRESS_QUIZ_KEY, WELCOME_DISMISSED_KEY } = constants;

export function initAppleDesignInteractions() {
    // 1. Mobile Menu Bottom Sheet 1:1 Direct Manipulation Drag
    if (elements.mobileMenuModal) {
        const backdrop = elements.mobileMenuBackdrop || document.getElementById('mobile-menu-backdrop');
        const content = elements.mobileMenuModal.querySelector('div:last-child');
        if (content) {
            attachBottomSheetGestures({
                modalContainer: elements.mobileMenuModal,
                contentEl: content,
                backdropEl: backdrop,
                onClose: () => closeModalWithAnimation(elements.mobileMenuModal)
            });
            elements.mobileMenuModal.addEventListener('click', (e) => {
                if (isModalBackdropClick(e, elements.mobileMenuModal)) {
                    closeModalWithAnimation(elements.mobileMenuModal);
                }
            });
        }
    }

    // 2. History Actions Bottom Sheet 1:1 Direct Manipulation Drag
    if (elements.historyActionsModal) {
        const backdrop = elements.historyActionsBackdrop || document.getElementById('history-actions-backdrop');
        const content = elements.historyActionsModal.querySelector('div:last-child');
        if (content) {
            attachBottomSheetGestures({
                modalContainer: elements.historyActionsModal,
                contentEl: content,
                backdropEl: backdrop,
                onClose: () => closeHistoryActionsModal(false)
            });
        }
    }

    // 3. Apple Spatial Consistency: Trigger-Anchored Origins
    const originTriggers = [
        { id: 'desktop-nav-account-btn', modalId: 'account-modal-overlay', cardId: 'account-card' },
        { id: 'mobile-menu-account-btn', modalId: 'account-modal-overlay', cardId: 'account-card' },
        { id: 'account-manage-btn', modalId: 'account-modal-overlay', cardId: 'account-card' },
        { id: 'mobile-nav-menu-btn', modalId: 'mobile-menu-modal' }
    ];

    originTriggers.forEach(({ id, modalId, cardId }) => {
        const btn = document.getElementById(id);
        if (btn) {
            btn.addEventListener('pointerdown', (e) => {
                const modal = document.getElementById(modalId);
                if (modal) {
                    const card = cardId ? modal.querySelector(`#${cardId}`) : modal.querySelector('div:last-child');
                    if (card && e.clientX && e.clientY) {
                        const rect = card.getBoundingClientRect();
                        if (rect.width > 0 && rect.height > 0) {
                            const originX = Math.max(5, Math.min(95, ((e.clientX - rect.left) / rect.width) * 100));
                            const originY = Math.max(5, Math.min(95, ((e.clientY - rect.top) / rect.height) * 100));
                            card.style.transformOrigin = `${originX.toFixed(1)}% ${originY.toFixed(1)}%`;
                        }
                    }
                }
            }, { passive: true });
        }
    });
}

export function ensureSkeletonRmOverlay(group) {
    if (!group) return null;
    if (!group.classList.contains('nodal-skeleton-group')) {
        group.classList.add('nodal-skeleton-group');
    }
    let overlay = group.querySelector(':scope > .nodal-skeleton-rm-overlay');
    if (overlay) return overlay;

    overlay = document.createElement('div');
    overlay.className = 'nodal-skeleton-rm-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    const pill = document.createElement('div');
    pill.className = 'nodal-skeleton-rm-pill';
    const spinner = document.createElement('span');
    spinner.className = 'nodal-loading-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.textContent = 'Loading...';
    pill.appendChild(spinner);
    pill.appendChild(label);
    overlay.appendChild(pill);
    group.appendChild(overlay);
    return overlay;
}

export function setSkeletonGroupLoading(group, isLoading) {
    if (!group) return;
    if (isLoading) {
        ensureSkeletonRmOverlay(group);
    } else {
        const overlay = group.querySelector(':scope > .nodal-skeleton-rm-overlay');
        if (overlay) overlay.remove();
        group.classList.remove('nodal-skeleton-group');
    }
}

export function initSkeletonReducedMotionOverlays() {
    const groups = document.querySelectorAll('.nodal-skeleton-group');
    groups.forEach((group) => {
        ensureSkeletonRmOverlay(group);
    });
}

export function initializeAppState() {
    purgeLegacyLocalStorageKeys();
    initSkeletonReducedMotionOverlays();
    if (!state.quizHistory || Object.keys(state.quizHistory).length === 0) {
        state.quizHistory = isAnyCloudAccountSignedIn()
            ? (getOfflineDownloadedQuizzes() || {})
            : getEncryptedStorageItem(DB_NAME, {});
    }
    state.generationLog = getLocalGenerationLog();
    refreshHistory();
    handleDifficultyChange();
    handleTimeToggle();
    handleAttemptToggle();
    validateAllInputs();
    let storedReduceMotion = null;
    try {
        storedReduceMotion = localStorage.getItem('nodal_reduce_motion');
    } catch {}
    if (storedReduceMotion === 'true') {
        setReduceMotion(true);
    } else if (storedReduceMotion === 'false') {
        setReduceMotion(false);
    } else if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
        applyAutoReduceMotionRuntime();
    } else {
        syncReduceMotionCheckboxes(isReduceMotionActive());
    }
    initAutoReduceTransparencyCheck();
    initDeviceOrientationLockCheck();
    updateResumeButtonVisibility();
    initAppleDesignInteractions();
}

/**
 * Authoritative controller for Resume Previous Quiz button visibility.
 * Strictly hides resumeQuizBtn whenever customizing documents or editing history,
 * and reveals it only on start view when an active in-progress quiz exists.
 */
export function updateResumeButtonVisibility() {
    if (!elements.resumeQuizBtn) return;

    const customizeSection = document.getElementById('customize-section');
    const customizeContent = document.getElementById('customize-content');
    const isCustomizeOpen = (customizeSection && !customizeSection.classList.contains('hidden')) ||
                            (customizeContent && !customizeContent.classList.contains('hidden')) ||
                            (state.currentFiles && state.currentFiles.length > 0) ||
                            (typeof state.fileContent === 'string' && state.fileContent.trim().length > 0) ||
                            state.activeSubState === '#customize';

    const isEditOpen = state.isCustomizingHistory || state.activeSubState === '#edit';

    if (isCustomizeOpen || isEditOpen) {
        elements.resumeQuizBtn.classList.add('hidden');
        if (elements.openJoinLiveBtn) elements.openJoinLiveBtn.classList.add('hidden');
        return;
    }
    if (elements.openJoinLiveBtn) elements.openJoinLiveBtn.classList.remove('hidden');

    // Only show on home/start view if valid progress exists
    const saved = state.savedProgress || (function() {
        try {
            return getEncryptedStorageItem(constants.IN_PROGRESS_QUIZ_KEY, null);
        } catch (e) { return null; }
    })();

    if (saved?.questions?.length && (saved.shuffledIndexPos < saved.shuffledIndices?.length || saved.inSkippedRound)) {
        state.savedProgress = saved;
        elements.resumeQuizBtn.classList.remove('hidden');
        elements.resumeQuizBtn.textContent = `Resume: ${saved.fileName || 'Quiz'} (${saved.answeredIndices?.length || 0}/${saved.questions.length})`;
    } else {
        elements.resumeQuizBtn.classList.add('hidden');
    }
}

export function prepareSavedProgress() {
    try {
        const data = getEncryptedStorageItem(IN_PROGRESS_QUIZ_KEY, null);
        if (data) {
            if (data?.questions?.length && (data.shuffledIndexPos < data.shuffledIndices?.length || data.inSkippedRound)) {
                state.savedProgress = data;
            } else {
                clearInProgressQuiz();
            }
        }
    } catch (e) {
        console.error('Could not read progress', e);
        clearInProgressQuiz();
    }
    updateResumeButtonVisibility();
}

export function clearInProgressQuiz() {
    localStorage.removeItem(IN_PROGRESS_QUIZ_KEY);
    state.savedProgress = null;
    updateResumeButtonVisibility();
}

export function saveInProgressQuiz(data) {
    if (!data || data.shuffledIndexPos === undefined) {
        clearInProgressQuiz();
        return;
    }
    data.answeredIndices = Array.from(state.answeredOriginalIndices);
    data.skippedIndices = Array.from(state.skippedOriginalIndices);
    try {
        setEncryptedStorageItem(IN_PROGRESS_QUIZ_KEY, data);
        state.savedProgress = data;
    } catch (e) {
        console.error('Save failed', e);
    }
}

// ==========================================
// SHARE GATEWAY MODAL LOGIC
// ==========================================


export function initWelcomeModal() {
    initTutorialSystem();
}

// ==========================================
// MOBILE HISTORY ACTIONS SUBMENU MODAL
// ==========================================

export function hasValidAgeConsent(record) {
    if (!record || !record.bracket) return false;
    if (record.bracket === 'adult') return true;
    if (record.bracket === 'minor') return Boolean(record.minorConsent);
    if (record.bracket === 'under13') return Boolean(record.parentConsent);
    return false;
}

export function syncAgeConsentPanelVisibility() {
    const panel = document.getElementById('age-consent-panel');
    if (!panel) return;
    // Account Age & Guardian Consent card stays visible (locked/read-only once verified).
    panel.classList.remove('hidden');
}

const PENDING_DELETION_REQUESTS_KEY = 'nodal_pending_deletion_requests_v1';

function readPendingDeletionRequests() {
    try {
        const raw = localStorage.getItem(PENDING_DELETION_REQUESTS_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function writePendingDeletionRequests(list) {
    try {
        if (!Array.isArray(list) || list.length === 0) {
            localStorage.removeItem(PENDING_DELETION_REQUESTS_KEY);
        } else {
            localStorage.setItem(PENDING_DELETION_REQUESTS_KEY, JSON.stringify(list));
        }
    } catch {}
}

export async function flushPendingDataDeletionRequests() {
    if (!isAppOnline()) return { uploaded: 0, remaining: readPendingDeletionRequests().length };
    const queue = readPendingDeletionRequests();
    if (!queue.length) return { uploaded: 0, remaining: 0 };

    const remaining = [];
    let uploaded = 0;

    for (const item of queue) {
        if (!item || !item.email || !item.receiptId) continue;
        try {
            const turnstileToken = await getTurnstileToken({ action: 'data_deletion' });
            const headers = {
                'Content-Type': 'application/json',
                'x-csrf-token': 'nodal-deletion-request',
                ...(turnstileToken ? { 'x-turnstile-token': turnstileToken } : {})
            };
            if (getActiveAuthProvider() === 'firebase') {
                const token = await firebaseAdapter.getIdToken().catch(() => null);
                if (token) headers.Authorization = `Bearer ${token}`;
            }
            const res = await fetch('/api/data-deletion-request', {
                method: 'POST',
                credentials: 'same-origin',
                headers,
                body: JSON.stringify({
                    receiptId: item.receiptId,
                    email: item.email,
                    username: item.username || null,
                    reason: item.reason || '',
                    ...(turnstileToken ? { cfTurnstileToken: turnstileToken } : {})
                })
            });
            if (!res.ok) {
                if (res.status >= 500 || res.status === 429 || res.status === 403) {
                    remaining.push(item);
                }
                continue;
            }
            uploaded++;
        } catch {
            remaining.push(item);
        }
    }

    writePendingDeletionRequests(remaining);
    if (uploaded > 0) {
        showToast(
            uploaded === 1
                ? 'Queued data deletion request uploaded to the server.'
                : `${uploaded} queued data deletion requests uploaded to the server.`,
            4000,
            'success'
        );
    }
    return { uploaded, remaining: remaining.length };
}

export function initComplianceAndGovernance() {
    // 1. Cookie Consent Banner & Preferences
    const cookieBanner = document.getElementById('cookie-consent-banner');
    const cookiePrefsModal = document.getElementById('cookie-preferences-modal');
    const cookieAcceptAllBtn = document.getElementById('cookie-accept-all-btn');
    const cookieRejectBtn = document.getElementById('cookie-reject-btn');
    const cookiePreferencesBtn = document.getElementById('cookie-preferences-btn');
    const closeCookiePrefsBtn = document.getElementById('close-cookie-prefs-btn');
    const saveCookiePrefsBtn = document.getElementById('save-cookie-prefs-btn');
    const prefStorageToggle = document.getElementById('pref-storage-toggle');

    const COOKIE_CONSENT_KEY = 'nodal_cookie_consent_v1';
    let savedConsent = null;
    try {
        const raw = localStorage.getItem(COOKIE_CONSENT_KEY);
        if (raw) savedConsent = JSON.parse(raw);
    } catch (e) {}

    // Show cookie banner on first visit
    if (!savedConsent && cookieBanner) {
        cookieBanner.classList.remove('hidden');
    }

    if (cookieAcceptAllBtn) {
        cookieAcceptAllBtn.onclick = () => {
            const consentObj = { essential: true, preferences: true, timestamp: Date.now() };
            try { localStorage.setItem(COOKIE_CONSENT_KEY, JSON.stringify(consentObj)); } catch (e) {}
            if (cookieBanner) cookieBanner.classList.add('hidden');
            showToast('Storage preferences saved: All enabled.', 3000, 'success');
            logAuditEvent('consent_updated', { type: 'cookie', essential: true, preferences: true }).catch(() => {});
        };
    }

    if (cookieRejectBtn) {
        cookieRejectBtn.onclick = () => {
            const consentObj = { essential: true, preferences: false, timestamp: Date.now() };
            try { localStorage.setItem(COOKIE_CONSENT_KEY, JSON.stringify(consentObj)); } catch (e) {}
            if (cookieBanner) cookieBanner.classList.add('hidden');
            showToast('Non-essential storage rejected.', 3000, 'neutral');
            logAuditEvent('consent_updated', { type: 'cookie', essential: true, preferences: false }).catch(() => {});
        };
    }

    if (cookiePreferencesBtn && cookiePrefsModal) {
        cookiePreferencesBtn.onclick = () => {
            openCookiePreferencesModal();
        };
    }

    if (closeCookiePrefsBtn && cookiePrefsModal) {
        closeCookiePrefsBtn.onclick = () => {
            closeModalWithAnimation(cookiePrefsModal);
        };
    }

    if (saveCookiePrefsBtn && cookiePrefsModal) {
        saveCookiePrefsBtn.onclick = () => {
            const isPref = prefStorageToggle ? prefStorageToggle.checked : false;
            const consentObj = { essential: true, preferences: isPref, timestamp: Date.now() };
            try { localStorage.setItem(COOKIE_CONSENT_KEY, JSON.stringify(consentObj)); } catch (e) {}
            closeModalWithAnimation(cookiePrefsModal);
            if (cookieBanner) cookieBanner.classList.add('hidden');
            showToast(`Preferences updated: ${isPref ? 'Full storage active' : 'Strictly necessary only'}`, 3000, 'info');
            logAuditEvent('consent_updated', { type: 'cookie', essential: true, preferences: isPref }).catch(() => {});
        };
    }

    // 2. Privacy Policy Modal
    const privacyModal = document.getElementById('privacy-modal');
    const closePrivacyModalBtn = document.getElementById('close-privacy-modal-btn');
    const closePrivacyFooterBtn = document.getElementById('close-privacy-footer-btn');

    const openPrivacy = () => {
        if (privacyModal) openModalWithAnimation(privacyModal);
    };
    const closePrivacy = () => {
        if (privacyModal) closeModalWithAnimation(privacyModal);
    };

    if (closePrivacyModalBtn) closePrivacyModalBtn.onclick = closePrivacy;
    if (closePrivacyFooterBtn) closePrivacyFooterBtn.onclick = closePrivacy;

    document.querySelectorAll('.open-privacy-btn').forEach(btn => {
        btn.onclick = (e) => {
            e.preventDefault();
            openPrivacy();
        };
    });

    // 3. Terms of Service Modal
    const termsModal = document.getElementById('terms-modal');
    const closeTermsModalBtn = document.getElementById('close-terms-modal-btn');
    const closeTermsFooterBtn = document.getElementById('close-terms-footer-btn');

    const openTerms = () => {
        if (termsModal) openModalWithAnimation(termsModal);
    };
    const closeTerms = () => {
        if (termsModal) closeModalWithAnimation(termsModal);
    };

    if (closeTermsModalBtn) closeTermsModalBtn.onclick = closeTerms;
    if (closeTermsFooterBtn) closeTermsFooterBtn.onclick = closeTerms;

    document.querySelectorAll('.open-terms-btn').forEach(btn => {
        btn.onclick = (e) => {
            e.preventDefault();
            openTerms();
        };
    });

    // 4. Data Deletion Request Modal (GDPR Art. 17 / CCPA)
    const dataDeletionModal = document.getElementById('data-deletion-modal');
    const closeDataDeletionModalBtn = document.getElementById('close-data-deletion-modal-btn');
    const closeDataDeletionFooterBtn = document.getElementById('close-data-deletion-footer-btn');
    const dataDeletionRequestBtn = document.getElementById('data-deletion-request-btn');
    const dataDeletionRequestLoggedOutBtn = document.getElementById('data-deletion-request-logged-out-btn');
    const executeInstantWipeBtn = document.getElementById('execute-instant-wipe-btn');
    const submitDeletionRequestBtn = document.getElementById('submit-data-deletion-request-btn');
    const deletionEmailInput = document.getElementById('deletion-request-email');
    const deletionReasonInput = document.getElementById('deletion-request-reason');
    const deletionStatusMsg = document.getElementById('deletion-request-status');
    const deletionReceiptId = document.getElementById('deletion-receipt-id');
    const deletionOfflineWarning = document.getElementById('deletion-offline-warning');

    const updateDataDeletionOfflineUI = () => {
        const offline = !isAppOnline();
        if (deletionOfflineWarning) {
            deletionOfflineWarning.classList.toggle('hidden', !offline);
        }
        if (submitDeletionRequestBtn && !submitDeletionRequestBtn.disabled) {
            submitDeletionRequestBtn.textContent = offline
                ? 'Save Request Locally (Offline)'
                : 'Submit Deletion Request to Admin';
        }
    };

    const queueDeletionRequestLocally = ({ receiptId, email, username, reason }) => {
        const queue = readPendingDeletionRequests();
        if (!queue.some((q) => q && q.receiptId === receiptId)) {
            queue.push({
                receiptId,
                email,
                username: username || null,
                reason: reason || '',
                queuedAt: Date.now()
            });
            writePendingDeletionRequests(queue);
        }
        if (deletionStatusMsg) {
            deletionStatusMsg.className = 'rounded-xl border border-amber-500/40 bg-amber-950/40 text-amber-200 px-3 py-2 text-xs';
            deletionStatusMsg.textContent = `Saved locally (Offline). Request ${receiptId} will be automatically uploaded to the server after your internet connection is restored.`;
            deletionStatusMsg.classList.remove('hidden');
        }
        if (submitDeletionRequestBtn) {
            submitDeletionRequestBtn.disabled = true;
            submitDeletionRequestBtn.textContent = 'Saved Locally (Pending Upload)';
        }
        showToast('Deletion request saved locally. Will upload once online.', 3500, 'info');
    };

    const openDataDeletionModal = () => {
        if (deletionReceiptId) {
            const randomPart = Math.random().toString(36).substring(2, 8).toUpperCase();
            const datePart = Date.now().toString(36).toUpperCase();
            deletionReceiptId.textContent = `REQ-DEL-${datePart}-${randomPart}`;
        }
        if (deletionEmailInput && !deletionEmailInput.value && state.currentUser?.email) {
            deletionEmailInput.value = state.currentUser.email;
        }
        if (deletionStatusMsg) {
            deletionStatusMsg.classList.add('hidden');
            deletionStatusMsg.textContent = '';
        }
        if (submitDeletionRequestBtn) {
            submitDeletionRequestBtn.disabled = false;
        }
        updateDataDeletionOfflineUI();
        if (dataDeletionModal) openModalWithAnimation(dataDeletionModal);
    };

    onConnectivityChange(() => {
        if (dataDeletionModal && !dataDeletionModal.classList.contains('hidden')) {
            updateDataDeletionOfflineUI();
        }
    });

    const closeDataDeletionModal = () => {
        if (dataDeletionModal) closeModalWithAnimation(dataDeletionModal);
    };

    const aboutOpenCookiesBtn = document.getElementById('about-open-cookies-btn');
    if (aboutOpenCookiesBtn && cookiePrefsModal) {
        aboutOpenCookiesBtn.onclick = () => {
            openCookiePreferencesModal();
        };
    }

    if (submitDeletionRequestBtn) {
        submitDeletionRequestBtn.onclick = async () => {
            const email = (deletionEmailInput?.value || state.currentUser?.email || '').trim();
            const reason = (deletionReasonInput?.value || '').trim();
            const receiptId = (deletionReceiptId?.textContent || '').trim();

            if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                if (deletionStatusMsg) {
                    deletionStatusMsg.className = 'rounded-xl border border-red-500/40 bg-red-950/40 text-red-200 px-3 py-2 text-xs';
                    deletionStatusMsg.textContent = 'Please enter a valid account email address for verification.';
                    deletionStatusMsg.classList.remove('hidden');
                }
                deletionEmailInput?.focus();
                return;
            }

            if (!isAppOnline()) {
                queueDeletionRequestLocally({
                    receiptId,
                    email,
                    username: state.currentUser?.username || null,
                    reason
                });
                return;
            }

            submitDeletionRequestBtn.disabled = true;
            submitDeletionRequestBtn.textContent = 'Submitting Request...';
            try {
                const turnstileToken = await getTurnstileToken({ action: 'data_deletion' });
                const headers = {
                    'Content-Type': 'application/json',
                    'x-csrf-token': 'nodal-deletion-request',
                    ...(turnstileToken ? { 'x-turnstile-token': turnstileToken } : {})
                };
                if (getActiveAuthProvider() === 'firebase') {
                    const token = await firebaseAdapter.getIdToken().catch(() => null);
                    if (token) headers.Authorization = `Bearer ${token}`;
                }
                const res = await fetch('/api/data-deletion-request', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers,
                    body: JSON.stringify({
                        receiptId,
                        email,
                        username: state.currentUser?.username || null,
                        reason,
                        ...(turnstileToken ? { cfTurnstileToken: turnstileToken } : {})
                    })
                });
                const payload = await res.json().catch(() => ({}));
                if (!res.ok) {
                    throw new Error(payload?.error || payload?.message || `Failed to submit request (${res.status})`);
                }
                if (deletionStatusMsg) {
                    deletionStatusMsg.className = 'rounded-xl border border-emerald-500/40 bg-emerald-950/40 text-emerald-200 px-3 py-2 text-xs';
                    deletionStatusMsg.textContent = `Request ${payload.receiptId || receiptId} submitted to Nodal Admin. Keep your reference ID for your records.`;
                    deletionStatusMsg.classList.remove('hidden');
                }
                submitDeletionRequestBtn.textContent = 'Request Submitted';
                showToast('Data deletion request sent to Admin Console.', 3500, 'success');
            } catch (err) {
                if (!isAppOnline()) {
                    queueDeletionRequestLocally({
                        receiptId,
                        email,
                        username: state.currentUser?.username || null,
                        reason
                    });
                    updateDataDeletionOfflineUI();
                    return;
                }
                if (deletionStatusMsg) {
                    deletionStatusMsg.className = 'rounded-xl border border-red-500/40 bg-red-950/40 text-red-200 px-3 py-2 text-xs';
                    deletionStatusMsg.textContent = err?.message || 'Unable to submit request right now. Please try again.';
                    deletionStatusMsg.classList.remove('hidden');
                }
                submitDeletionRequestBtn.disabled = false;
                updateDataDeletionOfflineUI();
            }
        };
    }

    const aboutOpenDeletionBtn = document.getElementById('about-open-deletion-btn');
    if (aboutOpenDeletionBtn) aboutOpenDeletionBtn.onclick = openDataDeletionModal;
    if (dataDeletionRequestBtn) dataDeletionRequestBtn.onclick = openDataDeletionModal;
    if (dataDeletionRequestLoggedOutBtn) dataDeletionRequestLoggedOutBtn.onclick = openDataDeletionModal;
    if (closeDataDeletionModalBtn) closeDataDeletionModalBtn.onclick = closeDataDeletionModal;
    if (closeDataDeletionFooterBtn) closeDataDeletionFooterBtn.onclick = closeDataDeletionModal;

    if (executeInstantWipeBtn) {
        executeInstantWipeBtn.onclick = async () => {
            closeDataDeletionModal();
            const { handleDeleteProfile } = await import('./accountUi.js');
            await handleDeleteProfile();
        };
    }

    // Attach mobile bottom-sheet swipe-down gestures to all 4 compliance modals
    [cookiePrefsModal, privacyModal, termsModal, dataDeletionModal].forEach((modal) => {
        if (!modal) return;
        const backdropEl = modal.querySelector('div:first-child');
        const contentEl = modal.querySelector('div:last-child');
        if (contentEl) {
            attachBottomSheetGestures({
                modalContainer: modal,
                contentEl,
                backdropEl,
                onClose: () => closeModalWithAnimation(modal)
            });
        }
        modal.addEventListener('click', (e) => {
            if (isModalBackdropClick(e, modal)) {
                closeModalWithAnimation(modal);
            }
        });
    });

    // 5. Age Gate & COPPA / Minor Consent Handling
    const ageBracketSelect = document.getElementById('user-age-bracket');
    const coppaSection = document.getElementById('coppa-parental-section');
    const minorSection = document.getElementById('minor-consent-section');
    const saveAgeConsentBtn = document.getElementById('save-age-consent-btn');
    const ageConsentBadge = document.getElementById('age-consent-badge');
    const parentGuardianName = document.getElementById('parent-guardian-name');
    const parentGuardianEmail = document.getElementById('parent-guardian-email');
    const parentConsentCheckbox = document.getElementById('parent-consent-checkbox');
    const minorConsentCheckbox = document.getElementById('minor-consent-checkbox');

    const AGE_CONSENT_KEY = 'nodal_age_consent_v1';

    const updateAgeConsentUI = (record) => {
        syncAgeConsentPanelVisibility(record);
        if (!ageConsentBadge) return;
        if (!record || !record.bracket) {
            ageConsentBadge.textContent = 'Status: Unverified';
            ageConsentBadge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-gray-700 text-gray-300 border border-gray-600';
            return;
        }

        if (record.bracket === 'under13') {
            ageConsentBadge.textContent = 'Verified: Under 13 (Guardian Approved)';
            ageConsentBadge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/30';
        } else if (record.bracket === 'minor') {
            ageConsentBadge.textContent = 'Verified: Minor (13-17)';
            ageConsentBadge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-500/20 text-blue-400 border border-blue-500/30';
        } else {
            ageConsentBadge.textContent = 'Verified: Adult (18+)';
            ageConsentBadge.className = 'text-[11px] font-medium px-2 py-0.5 rounded-md bg-white/[0.06] text-gray-300 border border-white/[0.1]';
        }
    };

    // Load saved consent
    let existingAgeConsent = null;
    try {
        const raw = localStorage.getItem(AGE_CONSENT_KEY);
        if (raw) existingAgeConsent = JSON.parse(raw);
    } catch (e) {}

    if (existingAgeConsent) {
        if (ageBracketSelect) ageBracketSelect.value = existingAgeConsent.bracket || '';
        if (parentGuardianName && existingAgeConsent.parentName) parentGuardianName.value = existingAgeConsent.parentName;
        if (parentGuardianEmail && existingAgeConsent.parentEmail) parentGuardianEmail.value = existingAgeConsent.parentEmail;
        if (parentConsentCheckbox && existingAgeConsent.parentConsent) parentConsentCheckbox.checked = true;
        if (minorConsentCheckbox && existingAgeConsent.minorConsent) minorConsentCheckbox.checked = true;
        updateAgeConsentUI(existingAgeConsent);
    } else {
        syncAgeConsentPanelVisibility(null);
    }

    if (ageBracketSelect) {
        ageBracketSelect.onchange = () => {
            const val = ageBracketSelect.value;
            if (val === 'under13') {
                if (coppaSection) coppaSection.classList.remove('hidden');
                if (minorSection) minorSection.classList.add('hidden');
            } else if (val === 'minor') {
                if (coppaSection) coppaSection.classList.add('hidden');
                if (minorSection) minorSection.classList.remove('hidden');
            } else {
                if (coppaSection) coppaSection.classList.add('hidden');
                if (minorSection) minorSection.classList.add('hidden');
            }
        };
        if (existingAgeConsent?.bracket) {
            ageBracketSelect.dispatchEvent(new Event('change'));
        }
    }

    const persistAgeConsentToCloud = (record) => {
        const provider = getActiveAuthProvider();
        if (provider === 'firebase' && isAppOnline()) {
            const uid = state.currentUser?.uid;
            if (uid) firebaseAdapter.saveMeta(uid, 'consent', record).catch(() => {});
        }
    };

    if (saveAgeConsentBtn) {
        saveAgeConsentBtn.onclick = async () => {
            const bracket = ageBracketSelect ? ageBracketSelect.value : '';
            if (!bracket) {
                showToast('Please select your age bracket.', 3500, 'warning');
                return;
            }

            if (bracket === 'under13') {
                const pName = parentGuardianName?.value.trim();
                const pEmail = parentGuardianEmail?.value.trim();
                const pChecked = parentConsentCheckbox?.checked;

                if (!pName || !pEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(pEmail)) {
                    showToast('Please enter a valid parent/guardian name and email address.', 4000, 'warning');
                    return;
                }
                if (!pChecked) {
                    showToast('Parental consent checkbox must be confirmed.', 4000, 'warning');
                    return;
                }

                const record = {
                    bracket: 'under13',
                    parentName: pName,
                    parentEmail: pEmail,
                    parentConsent: true,
                    timestamp: Date.now()
                };
                localStorage.setItem(AGE_CONSENT_KEY, JSON.stringify(record));
                persistAgeConsentToCloud(record);
                updateAgeConsentUI(record);
                logAuditEvent('consent_updated', { type: 'age', bracket: 'under13' }).catch(() => {});
                showToast('Parental consent recorded successfully. Cloud features activated.', 4000, 'success');
            } else if (bracket === 'minor') {
                const mChecked = minorConsentCheckbox?.checked;
                if (!mChecked) {
                    showToast('Please confirm the minor guidance consent checkbox.', 4000, 'warning');
                    return;
                }
                const record = {
                    bracket: 'minor',
                    minorConsent: true,
                    timestamp: Date.now()
                };
                localStorage.setItem(AGE_CONSENT_KEY, JSON.stringify(record));
                persistAgeConsentToCloud(record);
                updateAgeConsentUI(record);
                logAuditEvent('consent_updated', { type: 'age', bracket: 'minor' }).catch(() => {});
                showToast('Minor consent recorded successfully.', 3500, 'success');
            } else {
                const record = {
                    bracket: 'adult',
                    timestamp: Date.now()
                };
                localStorage.setItem(AGE_CONSENT_KEY, JSON.stringify(record));
                persistAgeConsentToCloud(record);
                updateAgeConsentUI(record);
                logAuditEvent('consent_updated', { type: 'age', bracket: 'adult' }).catch(() => {});
                showToast('Age verification recorded.', 3000, 'success');
            }
        };
    }

    // 6. Global Keyboard Navigation: Escape Key to Close Active Modals
    window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            const openModals = [
                dataDeletionModal,
                privacyModal,
                termsModal,
                cookiePrefsModal,
                elements.accountModalOverlay,
                elements.importChoiceModal,
                elements.pasteJsonModal,
                document.getElementById('shared-quiz-modal')
            ];

            for (const modal of openModals) {
                if (modal && !modal.classList.contains('hidden')) {
                    modal.classList.add('hidden');
                    break;
                }
            }
        }
    });
}
