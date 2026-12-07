// scripts/puterToFirebaseWizard.js
// Stage 2: One-Click Legacy Puter -> Firebase Migration Wizard & Transition Banners.

import { state, constants, TRANSITION_CONFIG } from './state.js';
import {
    getActiveAuthProvider,
    syncActiveProviderState,
    getTransitionBannerInfo
} from './authProvider.js';
import { puterAdapter } from './adapters/puterAdapter.js';
import {
    firebaseAdapter,
    formatFirebaseAuthError,
    validateUsername,
    mergeTakeArraysIdempotent
} from './adapters/firebaseAdapter.js';
import { isFirebaseConfigured, loadFirebaseConfig } from './firebaseConfig.js';
import {
    decryptQuizData,
    getEncryptedStorageItem,
    setEncryptedStorageItem,
    NODAL_STORAGE_AES_KEY
} from './quiz/quizCrypto.js';
import { downloadNodalSafetyBackup } from './quiz/quizMigration.js';
import { isAppOnline, withTimeout, checkServerReachability } from './networkStatus.js';
import { logAuditEvent } from './auditLogger.js';
import {
    showToast,
    customAlert,
    getQuizTakes,
    getQuizDB,
    persistQuizHistoryState,
    persistQuizTakesDb,
    saveCloudHistoryTotalCount,
    getLocalGenerationLog,
    saveLocalGenerationLog,
    refreshHistory,
    updateAuthUI,
    populateAccountData,
    showLoadingOverlay,
    hideLoadingOverlay,
    openModalWithAnimation,
    closeModalWithAnimation
} from './helpers.js';

const BANNER_DISMISS_SESSION_KEY = 'nodal_puter_banner_dismissed';
const PUTER_FS_SYNC_FILE = 'nodal_quiz_sync_v4.json';
const PUTER_FS_BACKUP_FILE = 'nodal_quiz_sync_backup.json';

let wizardInitialized = false;
let currentWizardStep = 1;
let activeSnapshot = null;
let lastMigrationResult = null;
let onCompleteCallback = null;
let isWizardBusy = false;
let wizardAuthMode = 'signup';

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getQuizTimestamp(quiz) {
    if (!quiz || typeof quiz !== 'object') return 0;
    return Math.max(
        Number(quiz.timestamp) || 0,
        Number(quiz.lastModified) || 0,
        Number(quiz.config?.lastModified) || 0
    );
}

/**
 * Pure, idempotent merger combining local Puter storage and Puter cloud payloads into a single snapshot.
 * Preserves original quiz IDs, share metadata, newest timestamps, deduplicated takes, and cooldown/consent.
 */
export function mergeSnapshotsForMigration(localData = {}, cloudData = {}) {
    const mergedDeleted = {
        ...(localData.deletedKeys || {}),
        ...(cloudData.deletedKeys || {})
    };

    for (const [k, dt] of Object.entries(cloudData.deletedKeys || {})) {
        const localDt = localData.deletedKeys?.[k] || 0;
        if (dt > localDt) mergedDeleted[k] = dt;
    }

    const rawQuizzes = {};
    const ingestQuizzes = (sourceMap) => {
        if (!sourceMap || typeof sourceMap !== 'object') return;
        for (const [key, quiz] of Object.entries(sourceMap)) {
            if (!quiz || typeof quiz !== 'object' || !Array.isArray(quiz.questions)) continue;
            const prev = rawQuizzes[key];
            if (!prev || getQuizTimestamp(quiz) >= getQuizTimestamp(prev)) {
                rawQuizzes[key] = quiz;
            }
        }
    };
    ingestQuizzes(localData.quizzes);
    ingestQuizzes(cloudData.quizzes);

    const quizzes = {};
    for (const [key, quiz] of Object.entries(rawQuizzes)) {
        const delTime = Number(mergedDeleted[key]) || 0;
        const quizTime = getQuizTimestamp(quiz);
        if (delTime && delTime >= quizTime) continue;
        quizzes[key] = quiz;
    }

    const takes = {};
    const allTakeKeys = new Set([
        ...Object.keys(localData.takes || {}),
        ...Object.keys(cloudData.takes || {})
    ]);
    for (const qKey of allTakeKeys) {
        if (mergedDeleted[qKey] && !quizzes[qKey]) continue;
        const mergedArr = mergeTakeArraysIdempotent(
            localData.takes?.[qKey] || [],
            cloudData.takes?.[qKey] || []
        );
        if (mergedArr.length > 0) {
            takes[qKey] = mergedArr;
        }
    }

    const cooldown = [...new Set([
        ...(Array.isArray(localData.cooldown) ? localData.cooldown : []),
        ...(Array.isArray(cloudData.cooldown) ? cloudData.cooldown : [])
    ])]
        .filter((ts) => typeof ts === 'number' && Number.isFinite(ts))
        .sort((a, b) => a - b);

    const displayName = (cloudData.displayName || localData.displayName || '').trim();
    const consent = cloudData.consent || localData.consent || null;

    return {
        quizzes,
        takes,
        deletedKeys: mergedDeleted,
        cooldown,
        displayName,
        consent,
        sourcePuterUser: cloudData.sourcePuterUser || localData.sourcePuterUser || null
    };
}

function parsePuterBlobText(raw) {
    if (!raw) return '';
    if (typeof raw === 'string') return raw;
    if (typeof raw.text === 'function') return raw.text();
    if (raw.content) return typeof raw.content === 'string' ? raw.content : JSON.stringify(raw.content);
    return '';
}

async function extractPuterMigrationSnapshot() {
    const localQuizzes = (state.quizHistory && Object.keys(state.quizHistory).length > 0)
        ? state.quizHistory
        : getEncryptedStorageItem(constants.DB_NAME, {});
    const localTakes = getQuizTakes() || {};
    const localDeleted = state.deletedQuizKeys || JSON.parse(localStorage.getItem('nodal_deleted_quiz_keys') || '{}');
    const localCooldown = getLocalGenerationLog() || [];
    const localDisplayName = localStorage.getItem('nodal_cached_username') || '';
    let localConsent = null;
    try {
        const rawConsent = localStorage.getItem('nodal_age_consent_v1');
        if (rawConsent) localConsent = JSON.parse(rawConsent);
    } catch {}

    const cloudQuizzes = {};
    const cloudTakes = {};
    const cloudDeleted = {};
    let cloudCooldown = [];
    let cloudDisplayName = '';
    let cloudConsent = null;
    let sourcePuterUser = null;

    const ingestPayload = (parsed) => {
        if (!parsed || typeof parsed !== 'object') return;
        if (parsed.items && typeof parsed.items === 'object') {
            for (const [k, v] of Object.entries(parsed.items)) {
                if (!v || typeof v !== 'object') continue;
                const prev = cloudQuizzes[k];
                if (!prev || getQuizTimestamp(v) >= getQuizTimestamp(prev)) {
                    cloudQuizzes[k] = v;
                }
            }
        }
        if (parsed.deletedKeys && typeof parsed.deletedKeys === 'object') {
            for (const [dk, dt] of Object.entries(parsed.deletedKeys)) {
                if (!cloudDeleted[dk] || dt > cloudDeleted[dk]) {
                    cloudDeleted[dk] = dt;
                }
            }
        }
        if (parsed.takes && typeof parsed.takes === 'object') {
            for (const [qKey, arr] of Object.entries(parsed.takes)) {
                if (Array.isArray(arr)) {
                    cloudTakes[qKey] = mergeTakeArraysIdempotent(cloudTakes[qKey] || [], arr);
                }
            }
        }
    };

    if (isAppOnline() && puterAdapter.isSignedIn() && typeof puter !== 'undefined' && window.puter) {
        try {
            sourcePuterUser = await withTimeout(puterAdapter.getCurrentUser(), 4000, 'puter').catch(() => null);
        } catch {}

        try {
            const kvRaw = await withTimeout(puter.kv.get(constants.CLOUD_SYNC_KEY), 4500, 'puter');
            if (kvRaw) {
                let isPointer = false;
                if (typeof kvRaw === 'string' && kvRaw.includes('_isFsPointer')) {
                    try {
                        isPointer = Boolean(JSON.parse(kvRaw)?._isFsPointer);
                    } catch {}
                }
                if (!isPointer) {
                    ingestPayload(decryptQuizData(kvRaw, NODAL_STORAGE_AES_KEY, null));
                }
            }
        } catch (kvErr) {
            console.warn('[Stage2] Puter KV snapshot read warning:', kvErr);
        }

        if (puter.fs && typeof puter.fs.read === 'function') {
            for (const fileName of [PUTER_FS_SYNC_FILE, PUTER_FS_BACKUP_FILE]) {
                try {
                    const rawItem = await withTimeout(puter.fs.read(fileName), 4500, 'puter');
                    const rawText = await parsePuterBlobText(rawItem);
                    if (rawText) {
                        ingestPayload(decryptQuizData(rawText, NODAL_STORAGE_AES_KEY, null));
                    }
                } catch {
                    // File absent or skipped
                }
            }
        }

        try {
            const logRaw = await withTimeout(puter.kv.get(constants.GENERATION_LOG_CLOUD_KEY), 3500, 'puter');
            if (logRaw) {
                const parsedLog = typeof logRaw === 'string' ? JSON.parse(logRaw) : logRaw;
                if (Array.isArray(parsedLog?.timestamps)) {
                    cloudCooldown = parsedLog.timestamps;
                }
            }
        } catch {}

        try {
            const dn = await withTimeout(puter.kv.get('custom_display_name'), 3500, 'puter');
            if (typeof dn === 'string' && dn.trim()) cloudDisplayName = dn.trim();
        } catch {}

        try {
            const consentRaw = await withTimeout(puter.kv.get('nodal_age_consent_v1'), 3500, 'puter');
            if (consentRaw) {
                cloudConsent = typeof consentRaw === 'string' ? JSON.parse(consentRaw) : consentRaw;
            }
        } catch {}
    }

    return mergeSnapshotsForMigration(
        {
            quizzes: localQuizzes,
            takes: localTakes,
            deletedKeys: localDeleted,
            cooldown: localCooldown,
            displayName: localDisplayName,
            consent: localConsent
        },
        {
            quizzes: cloudQuizzes,
            takes: cloudTakes,
            deletedKeys: cloudDeleted,
            cooldown: cloudCooldown,
            displayName: cloudDisplayName,
            consent: cloudConsent,
            sourcePuterUser
        }
    );
}

/**
 * Updates visibility and messaging of the Stage 2 transition banners & account upgrade button.
 */
export function updatePuterTransitionBanners() {
    const provider = getActiveAuthProvider();
    const isPuter = provider === 'puter';
    const dismissed = sessionStorage.getItem(BANNER_DISMISS_SESSION_KEY) === '1';
    const info = getTransitionBannerInfo(TRANSITION_CONFIG);

    const accountBanner = document.getElementById('puter-migration-banner-account');
    const historyBanner = document.getElementById('puter-migration-banner-history');
    const permanentUpgradeBtn = document.getElementById('puter-upgrade-account-btn');

    if (permanentUpgradeBtn) {
        permanentUpgradeBtn.classList.toggle('hidden', !isPuter);
    }

    const shouldShowBanner = isPuter && !dismissed && info.showBanner;
    const toneClass = info.tone === 'red'
        ? 'bg-red-950/35 border-red-500/40'
        : 'bg-amber-950/25 border-amber-500/35';

    [
        {
            el: accountBanner,
            titleId: 'puter-banner-account-title',
            msgId: 'puter-banner-account-msg',
            extraClasses: 'relative lg:col-span-2 rounded-2xl border p-4 pr-10 sm:pr-12 flex flex-col sm:flex-row sm:items-center justify-between gap-3'
        },
        {
            el: historyBanner,
            titleId: 'puter-banner-history-title',
            msgId: 'puter-banner-history-msg',
            extraClasses: 'relative mb-4 rounded-2xl border p-3.5 pr-10 sm:p-4 sm:pr-12 flex flex-col sm:flex-row sm:items-center justify-between gap-3'
        }
    ].forEach(({ el, titleId, msgId, extraClasses }) => {
        if (!el) return;
        el.className = `${extraClasses} ${toneClass}${shouldShowBanner ? '' : ' hidden'}`;
        const titleEl = document.getElementById(titleId);
        const msgEl = document.getElementById(msgId);
        if (titleEl) titleEl.textContent = info.title;
        if (msgEl) msgEl.textContent = info.message;
    });
}

function setWizardStep(stepNum) {
    currentWizardStep = stepNum;
    for (let i = 1; i <= 5; i++) {
        const panel = document.getElementById(`p2f-step-${i}`);
        if (panel) panel.classList.toggle('hidden', i !== stepNum);
        const pill = document.getElementById(`p2f-pill-${i}`);
        if (pill) {
            if (i < stepNum) {
                pill.className = 'h-1.5 rounded-full bg-emerald-500 transition-all';
            } else if (i === stepNum) {
                pill.className = 'h-1.5 rounded-full bg-blue-500 transition-all';
            } else {
                pill.className = 'h-1.5 rounded-full bg-gray-700 transition-all';
            }
        }
    }

    const subtitleEl = document.getElementById('p2f-modal-subtitle');
    if (subtitleEl) {
        const subtitles = {
            1: 'Step 1 of 5 • Download an optional encrypted backup',
            2: 'Step 2 of 5 • Review your extracted Puter data',
            3: 'Step 3 of 5 • Sign in or create your Nodal Account',
            4: 'Step 4 of 5 • Uploading and verifying in Nodal Cloud',
            5: 'Step 5 of 5 • Migration complete!'
        };
        subtitleEl.textContent = subtitles[stepNum] || '';
    }

    const closeBtn = document.getElementById('close-p2f-wizard-btn');
    if (closeBtn) {
        closeBtn.classList.toggle('hidden', stepNum === 4 && isWizardBusy);
    }
}

function resetWizardPasswordToggles() {
    ['p2f-password-input', 'p2f-confirm-password-input'].forEach((id) => {
        const inp = document.getElementById(id);
        if (inp) inp.type = 'password';
        const btn = document.querySelector(`#puter-firebase-wizard-modal .password-toggle-btn[data-password-target="${id}"]`);
        if (btn) {
            btn.setAttribute('aria-pressed', 'false');
            btn.setAttribute('aria-label', 'Show password');
            btn.querySelector('.icon-eye-open')?.classList.remove('hidden');
            btn.querySelector('.icon-eye-off')?.classList.add('hidden');
        }
    });
}

function setWizardAuthMode(mode) {
    wizardAuthMode = mode === 'signin' ? 'signin' : 'signup';
    const isSignUp = wizardAuthMode === 'signup';
    const tabSignIn = document.getElementById('p2f-tab-signin');
    const tabSignUp = document.getElementById('p2f-tab-signup');
    const usernameGroup = document.getElementById('p2f-username-group');
    const displayNameGroup = document.getElementById('p2f-display-name-group');
    const confirmGroup = document.getElementById('p2f-confirm-password-group');
    const submitBtn = document.getElementById('p2f-auth-submit-btn');

    if (tabSignIn) {
        tabSignIn.className = !isSignUp
            ? 'py-2 px-3 rounded-lg text-xs sm:text-sm font-bold text-white bg-blue-600 transition cursor-pointer'
            : 'py-2 px-3 rounded-lg text-xs sm:text-sm font-semibold text-gray-300 hover:text-white transition cursor-pointer';
        tabSignIn.setAttribute('aria-selected', String(!isSignUp));
    }
    if (tabSignUp) {
        tabSignUp.className = isSignUp
            ? 'py-2 px-3 rounded-lg text-xs sm:text-sm font-bold text-white bg-blue-600 transition cursor-pointer'
            : 'py-2 px-3 rounded-lg text-xs sm:text-sm font-semibold text-gray-300 hover:text-white transition cursor-pointer';
        tabSignUp.setAttribute('aria-selected', String(isSignUp));
    }

    if (usernameGroup) usernameGroup.classList.toggle('hidden', !isSignUp);
    if (displayNameGroup) displayNameGroup.classList.toggle('hidden', !isSignUp);
    if (confirmGroup) confirmGroup.classList.toggle('hidden', !isSignUp);

    const emailEl = document.getElementById('p2f-email-input');
    const pwdEl = document.getElementById('p2f-password-input');
    const confEl = document.getElementById('p2f-confirm-password-input');
    const userEl = document.getElementById('p2f-username-input');
    const dnEl = document.getElementById('p2f-display-name-input');
    if (emailEl) emailEl.value = '';
    if (pwdEl) {
        pwdEl.value = '';
        pwdEl.setAttribute('autocomplete', isSignUp ? 'new-password' : 'current-password');
    }
    if (confEl) confEl.value = '';
    if (userEl) userEl.value = '';
    if (dnEl) dnEl.value = isSignUp ? (activeSnapshot?.displayName || '') : '';
    if (submitBtn) submitBtn.textContent = isSignUp ? 'Create Account & Migrate' : 'Sign In & Migrate';
    resetWizardPasswordToggles();
}

function setWizardAuthButtonsDisabled(disabled) {
    [
        'p2f-download-backup-btn',
        'p2f-start-snapshot-btn',
        'p2f-to-auth-btn',
        'p2f-back-to-step1-btn',
        'p2f-auth-submit-btn',
        'p2f-google-btn',
        'p2f-retry-upload-btn'
    ].forEach((id) => {
        const el = document.getElementById(id);
        if (el) {
            el.disabled = Boolean(disabled);
            el.classList.toggle('opacity-60', Boolean(disabled));
            el.classList.toggle('pointer-events-none', Boolean(disabled));
        }
    });
}

async function showWizardPopup(message, title = 'Migration Notice') {
    hideLoadingOverlay();
    await customAlert(escapeHtml(message), title, 'OK');
}

function renderSnapshotSummary(snapshot) {
    const quizCount = Object.keys(snapshot?.quizzes || {}).length;
    const takeCount = Object.values(snapshot?.takes || {}).reduce(
        (sum, arr) => sum + (Array.isArray(arr) ? arr.length : 0),
        0
    );
    const sharedCount = Object.values(snapshot?.quizzes || {}).filter((q) => q?.share?.isShared).length;
    const qEl = document.getElementById('p2f-summary-quizzes');
    const tEl = document.getElementById('p2f-summary-takes');
    const dEl = document.getElementById('p2f-summary-displayname');
    const xEl = document.getElementById('p2f-summary-extras');
    if (qEl) qEl.textContent = String(quizCount);
    if (tEl) tEl.textContent = String(takeCount);
    if (dEl) dEl.textContent = snapshot?.displayName || 'Not set';
    if (xEl) {
        const extras = [];
        if (sharedCount > 0) extras.push(`${sharedCount} shared link metadata`);
        if (snapshot?.consent) extras.push('Age consent saved');
        if ((snapshot?.cooldown || []).length > 0) extras.push(`${snapshot.cooldown.length} cooldown log entries`);
        xEl.textContent = extras.length > 0 ? extras.join(' • ') : 'All preferences included';
    }
}

async function runUploadAndCutover(fbUser) {
    if (!fbUser?.uid || !activeSnapshot) return;
    isWizardBusy = true;
    state.isPuterMigrationInProgress = true;
    setWizardStep(4);
    setWizardAuthButtonsDisabled(true);

    const retryBtn = document.getElementById('p2f-retry-upload-btn');
    if (retryBtn) retryBtn.classList.add('hidden');

    const barEl = document.getElementById('p2f-progress-bar');
    const pctEl = document.getElementById('p2f-progress-percent');
    const statusEl = document.getElementById('p2f-progress-status');

    const updateProgress = (pct, msg) => {
        if (barEl) barEl.style.width = `${Math.min(100, Math.max(0, Number(pct) || 0))}%`;
        if (pctEl) pctEl.textContent = `${Math.round(Number(pct) || 0)}%`;
        if (statusEl && msg) statusEl.textContent = msg;
    };

    try {
        updateProgress(5, 'Connecting to Nodal Cloud...');
        const result = await firebaseAdapter.importMigrationSnapshot(fbUser.uid, activeSnapshot, updateProgress);
        lastMigrationResult = result;

        // Clean cutover: only after upload & read-back verification succeed,
        // delete all Nodal AI data/KV from legacy Puter and sever the session.
        updateProgress(95, 'Clearing Nodal AI data and disconnecting legacy Puter account...');
        const puterCleanup = await puterAdapter.clearNodalAccountAssociation().catch((cleanupErr) => {
            console.warn('[Stage2] Post-migration Puter cleanup warning:', cleanupErr);
            return { cleared: false, signedOut: false };
        });
        if (!puterCleanup?.signedOut && puterAdapter.isSignedIn()) {
            await puterAdapter.signOut().catch(() => {});
        }
        updateProgress(98, 'Finalizing switch to your Nodal Account...');

        // Sync session memory & download-only local storage cleanly to match verified Firebase state
        state.quizHistory = result.mergedQuizzes || activeSnapshot.quizzes || {};
        persistQuizTakesDb(result.mergedTakes || activeSnapshot.takes || {});
        persistQuizHistoryState();
        saveCloudHistoryTotalCount(Object.keys(state.quizHistory).length, fbUser.uid);

        state.deletedQuizKeys = result.mergedDeleted || activeSnapshot.deletedKeys || {};
        localStorage.setItem('nodal_deleted_quiz_keys', JSON.stringify(state.deletedQuizKeys));

        if (Array.isArray(result.mergedCooldown) && result.mergedCooldown.length > 0) {
            state.generationLog = saveLocalGenerationLog(result.mergedCooldown);
        }
        if (activeSnapshot.consent) {
            localStorage.setItem('nodal_age_consent_v1', JSON.stringify(activeSnapshot.consent));
        }
        if (fbUser.displayName) {
            localStorage.setItem('nodal_cached_username', fbUser.displayName);
        } else if (activeSnapshot.displayName) {
            localStorage.setItem('nodal_cached_username', activeSnapshot.displayName);
        }

        localStorage.removeItem('nodal_cloud_encrypted_v1');
        state.pendingEmailVerification = null;
        state.isPuterMigrationInProgress = false;

        await syncActiveProviderState();
        await checkServerReachability({ force: true, silent: true }).catch(() => {});
        await updateAuthUI();
        refreshHistory();
        await populateAccountData();
        updatePuterTransitionBanners();

        const cleanupNote = puterCleanup?.cleared
            ? ' Your legacy Puter account has been disconnected and its Nodal AI data has been cleared.'
            : ' Your legacy Puter session has been disconnected.';
        const summaryText = `Migrated ${result.verifiedQuizCount} quiz${result.verifiedQuizCount === 1 ? '' : 'zes'} and ${result.verifiedTakeCount} quiz attempt${result.verifiedTakeCount === 1 ? '' : 's'} cleanly into your Nodal Account.${cleanupNote}`;
        const doneSummaryEl = document.getElementById('p2f-done-summary');
        if (doneSummaryEl) doneSummaryEl.textContent = summaryText;

        const verifyHintEl = document.getElementById('p2f-done-verify-note');
        if (verifyHintEl) {
            verifyHintEl.classList.toggle('hidden', Boolean(fbUser.emailVerified));
        }

        updateProgress(100, 'Complete!');
        isWizardBusy = false;
        setWizardStep(5);
        setWizardAuthButtonsDisabled(false);
        showToast('Migration to Nodal Account complete!', 3500, 'success');
        logAuditEvent('puter_migration_completed', {
            migratedQuizzes: result.verifiedQuizCount,
            migratedTakes: result.verifiedTakeCount,
            puterCleared: Boolean(puterCleanup?.cleared)
        }).catch(() => {});
    } catch (err) {
        console.error('[Stage2] Migration upload error:', err);
        isWizardBusy = false;
        setWizardAuthButtonsDisabled(false);
        const closeBtn = document.getElementById('close-p2f-wizard-btn');
        if (closeBtn) closeBtn.classList.remove('hidden');
        if (retryBtn) retryBtn.classList.remove('hidden');
        if (statusEl) statusEl.textContent = 'Upload paused — your Puter data is untouched. Click Retry to resume cleanly.';
        await showWizardPopup(
            err?.message || 'Upload failed before completion. Your Puter session and snapshot are safe — you can retry with zero duplicates.',
            'Migration Interrupted'
        );
    }
}

export async function openPuterToFirebaseWizard({ onComplete = null } = {}) {
    if (getActiveAuthProvider() !== 'puter') {
        showToast('Sign in with your legacy Puter account first to migrate.', 3500, 'info');
        return;
    }

    const modal = document.getElementById('puter-firebase-wizard-modal');
    if (!modal) return;

    onCompleteCallback = typeof onComplete === 'function' ? onComplete : null;
    activeSnapshot = null;
    lastMigrationResult = null;
    isWizardBusy = false;
    state.isPuterMigrationInProgress = false;

    const localQuizzes = getQuizDB() || {};
    const localTakes = getQuizTakes() || {};
    const qCount = Object.keys(localQuizzes).length;
    const tCount = Object.values(localTakes).reduce((s, a) => s + (Array.isArray(a) ? a.length : 0), 0);
    const previewEl = document.getElementById('p2f-step1-counts');
    if (previewEl) {
        previewEl.textContent = `${qCount} quiz${qCount === 1 ? '' : 'zes'} • ${tCount} attempt${tCount === 1 ? '' : 's'} currently loaded`;
    }
    const backupStatusEl = document.getElementById('p2f-backup-status');
    if (backupStatusEl) {
        backupStatusEl.classList.add('hidden');
        backupStatusEl.textContent = '';
    }

    setWizardAuthMode('signup');
    setWizardStep(1);
    openModalWithAnimation(modal);
}

export async function closePuterToFirebaseWizard() {
    if (isWizardBusy) return;
    const modal = document.getElementById('puter-firebase-wizard-modal');
    if (!modal || modal.classList.contains('hidden')) return;

    state.isPuterMigrationInProgress = false;
    closeModalWithAnimation(modal, () => {
        resetWizardPasswordToggles();
        if (currentWizardStep === 5 && typeof onCompleteCallback === 'function') {
            const cb = onCompleteCallback;
            onCompleteCallback = null;
            cb(lastMigrationResult);
        } else {
            onCompleteCallback = null;
        }
    });
}

export function initPuterToFirebaseWizard() {
    if (wizardInitialized) {
        updatePuterTransitionBanners();
        return;
    }
    wizardInitialized = true;

    const modal = document.getElementById('puter-firebase-wizard-modal');
    const closeBtn = document.getElementById('close-p2f-wizard-btn');
    const openAccountBtn = document.getElementById('open-puter-firebase-wizard-account-btn');
    const openHistoryBtn = document.getElementById('open-puter-firebase-wizard-history-btn');
    const upgradeAccountBtn = document.getElementById('puter-upgrade-account-btn');
    const dismissAccountBtn = document.getElementById('dismiss-puter-banner-account-btn');
    const dismissHistoryBtn = document.getElementById('dismiss-puter-banner-history-btn');

    const downloadBackupBtn = document.getElementById('p2f-download-backup-btn');
    const startSnapshotBtn = document.getElementById('p2f-start-snapshot-btn');
    const backStep1Btn = document.getElementById('p2f-back-to-step1-btn');
    const toAuthBtn = document.getElementById('p2f-to-auth-btn');
    const tabSignIn = document.getElementById('p2f-tab-signin');
    const tabSignUp = document.getElementById('p2f-tab-signup');
    const authForm = document.getElementById('p2f-auth-form');
    const googleBtn = document.getElementById('p2f-google-btn');
    const retryUploadBtn = document.getElementById('p2f-retry-upload-btn');
    const doneBtn = document.getElementById('p2f-done-btn');

    const launchWizard = () => openPuterToFirebaseWizard();
    if (openAccountBtn) openAccountBtn.onclick = launchWizard;
    if (openHistoryBtn) openHistoryBtn.onclick = launchWizard;
    if (upgradeAccountBtn) upgradeAccountBtn.onclick = launchWizard;

    const dismissBanners = () => {
        try {
            sessionStorage.setItem(BANNER_DISMISS_SESSION_KEY, '1');
        } catch {}
        updatePuterTransitionBanners();
    };
    if (dismissAccountBtn) dismissAccountBtn.onclick = dismissBanners;
    if (dismissHistoryBtn) dismissHistoryBtn.onclick = dismissBanners;

    if (closeBtn) closeBtn.onclick = closePuterToFirebaseWizard;
    if (modal) {
        modal.onclick = (e) => {
            if (e.target === modal && !isWizardBusy) {
                closePuterToFirebaseWizard();
            }
        };
    }

    if (downloadBackupBtn) {
        downloadBackupBtn.onclick = async () => {
            if (isWizardBusy) return;
            isWizardBusy = true;
            setWizardAuthButtonsDisabled(true);
            try {
                const { fileName } = await downloadNodalSafetyBackup(activeSnapshot);
                const backupStatusEl = document.getElementById('p2f-backup-status');
                if (backupStatusEl) {
                    backupStatusEl.textContent = `Downloaded safety backup: ${fileName}`;
                    backupStatusEl.classList.remove('hidden');
                }
                showToast(`Saved ${fileName}`, 3000, 'success');
            } catch (err) {
                await showWizardPopup(err?.message || 'Failed to generate .nodal safety backup.', 'Backup Error');
            } finally {
                isWizardBusy = false;
                setWizardAuthButtonsDisabled(false);
            }
        };
    }

    if (startSnapshotBtn) {
        startSnapshotBtn.onclick = async () => {
            if (isWizardBusy) return;
            if (!isAppOnline()) {
                await showWizardPopup('You appear to be offline. Connect to the internet to migrate your cloud data.', 'Offline');
                return;
            }
            isWizardBusy = true;
            setWizardAuthButtonsDisabled(true);
            showLoadingOverlay('Reading Puter Data...', 'Extracting quizzes, attempts, cooldown logs, and settings into memory...');
            try {
                activeSnapshot = await extractPuterMigrationSnapshot();
                renderSnapshotSummary(activeSnapshot);
                hideLoadingOverlay();
                setWizardStep(2);
            } catch (err) {
                await showWizardPopup(err?.message || 'Failed to read your Puter snapshot. Please try again.', 'Extraction Error');
            } finally {
                hideLoadingOverlay();
                isWizardBusy = false;
                setWizardAuthButtonsDisabled(false);
            }
        };
    }

    if (backStep1Btn) {
        backStep1Btn.onclick = () => {
            if (!isWizardBusy) setWizardStep(1);
        };
    }

    if (toAuthBtn) {
        toAuthBtn.onclick = () => {
            if (isWizardBusy) return;
            setWizardAuthMode('signup');
            setWizardStep(3);
        };
    }

    if (tabSignIn) tabSignIn.onclick = () => { if (!isWizardBusy) setWizardAuthMode('signin'); };
    if (tabSignUp) tabSignUp.onclick = () => { if (!isWizardBusy) setWizardAuthMode('signup'); };

    // Floating password visibility toggles inside wizard modal
    if (modal) {
        modal.querySelectorAll('.password-toggle-btn').forEach((btn) => {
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
    }

    if (authForm) {
        authForm.onsubmit = async (e) => {
            e.preventDefault();
            if (isWizardBusy) return;
            const emailEl = document.getElementById('p2f-email-input');
            const pwdEl = document.getElementById('p2f-password-input');
            const confEl = document.getElementById('p2f-confirm-password-input');
            const userEl = document.getElementById('p2f-username-input');
            const dnEl = document.getElementById('p2f-display-name-input');

            const email = (emailEl?.value || '').trim();
            const password = pwdEl?.value || '';
            const confirmPassword = confEl?.value || '';
            const rawUsername = (userEl?.value || '').trim();
            const displayName = (dnEl?.value || '').trim();

            let normalizedUsername = '';
            if (wizardAuthMode === 'signup' && rawUsername) {
                const check = validateUsername(rawUsername);
                if (!check.valid) {
                    await showWizardPopup(check.error, 'Invalid Username');
                    userEl?.focus();
                    return;
                }
                normalizedUsername = check.normalized;
            }
            if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                await showWizardPopup('Please enter a valid email address.', 'Invalid Email');
                emailEl?.focus();
                return;
            }
            if (password.length < 6) {
                await showWizardPopup('Password must be at least 6 characters long.', 'Invalid Password');
                pwdEl?.focus();
                return;
            }
            if (wizardAuthMode === 'signup' && password !== confirmPassword) {
                await showWizardPopup('Passwords do not match. Please re-enter your password.', 'Password Mismatch');
                confEl?.focus();
                return;
            }

            isWizardBusy = true;
            state.isPuterMigrationInProgress = true;
            setWizardAuthButtonsDisabled(true);
            showLoadingOverlay(
                wizardAuthMode === 'signup' ? 'Creating Account...' : 'Signing In...',
                'Authenticating your Nodal Account...'
            );

            let fbUser = null;
            let authErrPopup = null;
            try {
                await loadFirebaseConfig();
                if (!isFirebaseConfigured()) {
                    throw Object.assign(new Error(), { code: 'firebase/not-configured' });
                }
                if (wizardAuthMode === 'signup') {
                    if (normalizedUsername) {
                        const avail = await firebaseAdapter.isUsernameAvailable(normalizedUsername);
                        if (!avail.available) {
                            throw Object.assign(new Error(avail.error || 'That username is already taken.'), {
                                code: 'username/already-taken'
                            });
                        }
                    }
                    fbUser = await firebaseAdapter.signUpWithEmail(email, password, displayName, normalizedUsername);
                } else {
                    fbUser = await firebaseAdapter.signInWithEmail(email, password);
                    const refreshed = await firebaseAdapter.getCurrentUser(true).catch(() => fbUser);
                    if (refreshed?.role === 'admin') {
                        await firebaseAdapter.signOut().catch(() => {});
                        throw Object.assign(
                            new Error('Administrator accounts cannot receive migrated user quizzes. Please use a standard Nodal Account instead.'),
                            { code: 'auth/admin-only-portal' }
                        );
                    }
                    fbUser = refreshed || fbUser;
                }
                if (pwdEl) pwdEl.value = '';
                if (confEl) confEl.value = '';
                resetWizardPasswordToggles();
            } catch (err) {
                state.isPuterMigrationInProgress = false;
                authErrPopup = err?.code === 'auth/admin-only-portal'
                    ? err.message
                    : formatFirebaseAuthError(err);
            } finally {
                hideLoadingOverlay();
                isWizardBusy = false;
                setWizardAuthButtonsDisabled(false);
            }

            if (authErrPopup) {
                await showWizardPopup(authErrPopup, wizardAuthMode === 'signup' ? 'Create Account Failed' : 'Sign In Failed');
                return;
            }
            if (fbUser) {
                await runUploadAndCutover(fbUser);
            }
        };
    }

    if (googleBtn) {
        googleBtn.onclick = async () => {
            if (isWizardBusy) return;
            isWizardBusy = true;
            state.isPuterMigrationInProgress = true;
            setWizardAuthButtonsDisabled(true);
            let fbUser = null;
            let authErrPopup = null;
            try {
                await loadFirebaseConfig();
                if (!isFirebaseConfigured()) {
                    throw Object.assign(new Error(), { code: 'firebase/not-configured' });
                }
                fbUser = await firebaseAdapter.signInWithGoogle();
                const refreshed = await firebaseAdapter.getCurrentUser(true).catch(() => fbUser);
                if (refreshed?.role === 'admin') {
                    await firebaseAdapter.signOut().catch(() => {});
                    throw Object.assign(
                        new Error('Administrator accounts cannot receive migrated user quizzes. Please use a standard Nodal Account instead.'),
                        { code: 'auth/admin-only-portal' }
                    );
                }
                fbUser = refreshed || fbUser;
            } catch (err) {
                state.isPuterMigrationInProgress = false;
                authErrPopup = err?.code === 'auth/admin-only-portal'
                    ? err.message
                    : formatFirebaseAuthError(err);
            } finally {
                isWizardBusy = false;
                setWizardAuthButtonsDisabled(false);
            }

            if (authErrPopup) {
                await showWizardPopup(authErrPopup, 'Google Sign In');
                return;
            }
            if (fbUser) {
                await runUploadAndCutover(fbUser);
            }
        };
    }

    if (retryUploadBtn) {
        retryUploadBtn.onclick = async () => {
            if (isWizardBusy) return;
            const fbUser = await firebaseAdapter.getCurrentUser();
            if (fbUser) {
                await runUploadAndCutover(fbUser);
            } else {
                setWizardStep(3);
            }
        };
    }

    if (doneBtn) {
        doneBtn.onclick = closePuterToFirebaseWizard;
    }

    window.addEventListener('nodal:auth-changed', () => {
        updatePuterTransitionBanners();
    });

    updatePuterTransitionBanners();
}
