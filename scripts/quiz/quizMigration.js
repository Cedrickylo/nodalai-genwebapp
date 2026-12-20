import { elements, state, constants } from '../state.js';
import { attachBottomSheetGestures } from '../bottomSheet.js';
import { getEncryptedStorageItem, setEncryptedStorageItem } from './quizCrypto.js';
import {
    showToast,
    pushSubState,
    clearSubState,
    refreshHistory,
    syncHistoryWithCloud,
    getQuizTakes,
    getAllQuizTakesDb,
    persistQuizHistoryState,
    persistQuizTakesDb,
    getQuizDB,
    openModalWithAnimation,
    closeModalWithAnimation,
    isModalBackdropClick,
    handleDeleteProfile,
    customConfirm
} from '../helpers.js';
import { getExportableOfflineDownloads } from './quizOffline.js';
import { isAppOnline } from '../networkStatus.js';
import { getActiveAuthProvider, isAnyCloudAccountSignedIn } from '../authProvider.js';
import {
    firebaseAdapter,
    fetchLiveTakenPage,
    fetchLiveHostedPage,
    importLiveTakenRecords,
    importLiveHostedReports,
    mergeTakeArraysIdempotent
} from '../adapters/firebaseAdapter.js';
import { logAuditEvent } from '../auditLogger.js';

// ==================================================================
// CRYPTOGRAPHIC SPECIFICATIONS FOR .NODAL PROPRIETARY BACKUP FORMAT
// ==================================================================
const NODAL_MAGIC_HEADER = 'NODAL_ENCRYPTED_BACKUP_V1';
const NODAL_AES_KEY = 'NodalAI_Secure_Migration_Key_2026_@cedrickylo';
export const NODAL_FILE_EXTENSION = '.nodal';
const CURRENT_BACKUP_FORMAT = 'nodal-migration-v2';
const CURRENT_SCHEMA_VERSION = 2;
const SUPPORTED_BACKUP_FORMATS = new Set(['nodal-migration-v1', 'nodal-migration-v2']);

const MAX_IMPORT_FILE_BYTES = 50 * 1024 * 1024;
const MAX_QUIZ_COUNT = 5000;
const MAX_TAKES_PER_QUIZ = 500;
const MAX_LIVE_RECORDS = 2000;
const MAX_OFFLINE_ITEMS = 5000;

const PROTO_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const STRIPPED_SENSITIVE_KEYS = new Set([
    'nodal_local_recent_searches_v1',
    'recentSearches',
    'authToken',
    'idToken',
    'accessToken',
    'refreshToken',
    'token',
    'cookie',
    'cookies',
    'password',
    'otp',
    'emailOtp',
    'role',
    'isAdmin',
    'admin',
    'plan',
    'tier',
    'entitlements',
    'cooldown',
    'generationLog',
    'rateLimit'
]);

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function sanitizeBackupValue(value, depth = 0, { stripSensitive = false } = {}) {
    if (depth > 16 || value === undefined || value === null) return null;
    const t = typeof value;
    if (t === 'string' || t === 'boolean') return value;
    if (t === 'number') return Number.isFinite(value) ? value : null;
    if (Array.isArray(value)) {
        return value.map((item) => sanitizeBackupValue(item, depth + 1, { stripSensitive }));
    }
    if (t === 'object') {
        const out = {};
        for (const key of Object.keys(value)) {
            if (PROTO_POLLUTION_KEYS.has(key)) continue;
            if (stripSensitive && STRIPPED_SENSITIVE_KEYS.has(key)) continue;
            const child = value[key];
            if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue;
            out[key] = sanitizeBackupValue(child, depth + 1, { stripSensitive });
        }
        return out;
    }
    return null;
}

function collectPortableQuizDefaults() {
    if (typeof document === 'undefined' && typeof localStorage === 'undefined') return null;
    const defaults = {};
    try {
        const savedRaw = typeof localStorage !== 'undefined' ? localStorage.getItem('nodal_quiz_defaults_v1') : null;
        if (savedRaw) {
            const parsed = sanitizeBackupValue(JSON.parse(savedRaw), 0, { stripSensitive: true });
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                Object.assign(defaults, parsed);
            }
        }
    } catch {}
    if (typeof document !== 'undefined') {
        const uiModeEl = document.querySelector('input[name="ui_mode"]:checked');
        if (uiModeEl && (uiModeEl.value === 'modern' || uiModeEl.value === 'classic')) {
            defaults.uiMode = uiModeEl.value;
        }
        const qCountEl = document.getElementById('question-count');
        if (qCountEl && Number.isFinite(Number(qCountEl.value))) {
            defaults.questionCount = Math.max(5, Math.min(100, Number(qCountEl.value)));
        }
        const diffEl = document.querySelector('input[name="difficulty"]:checked');
        if (diffEl && ['easy', 'medium', 'hard'].includes(diffEl.value)) {
            defaults.difficulty = diffEl.value;
        }
        const typeEl = document.getElementById('custom-question-type');
        if (typeEl && typeof typeEl.value === 'string' && typeEl.value) {
            defaults.questionType = typeEl.value;
        }
        const shuffleQEl = document.getElementById('shuffle-questions-toggle');
        if (shuffleQEl) defaults.shuffleQuestions = Boolean(shuffleQEl.checked);
        const shuffleCEl = document.getElementById('shuffle-choices-toggle');
        if (shuffleCEl) defaults.shuffleChoices = Boolean(shuffleCEl.checked);
        const timedEl = document.getElementById('time-limit-toggle');
        if (timedEl) defaults.timeLimitEnabled = Boolean(timedEl.checked);
        const timerModeEl = document.getElementById('timer-mode-select');
        if (timerModeEl && typeof timerModeEl.value === 'string') {
            defaults.timerMode = timerModeEl.value;
        }
    }
    return Object.keys(defaults).length > 0 ? defaults : null;
}

function collectPortablePreferences(snapshotOverride = null) {
    let deletedKeysStr = '{}';
    try {
        if (snapshotOverride?.deletedKeys && typeof snapshotOverride.deletedKeys === 'object') {
            deletedKeysStr = JSON.stringify(sanitizeBackupValue(snapshotOverride.deletedKeys, 0, { stripSensitive: true }) || {});
        } else {
            const rawDel = localStorage.getItem('nodal_deleted_quiz_keys') || '{}';
            const parsedDel = sanitizeBackupValue(JSON.parse(rawDel), 0, { stripSensitive: true });
            deletedKeysStr = JSON.stringify(parsedDel && typeof parsedDel === 'object' && !Array.isArray(parsedDel) ? parsedDel : {});
        }
    } catch {
        deletedKeysStr = '{}';
    }

    const isMuted = (localStorage.getItem('nodal_quiz_muted') === 'true')
        || (localStorage.getItem('nodal_is_muted') === 'true')
        || Boolean(state.isMuted);
    const colorModeVal = localStorage.getItem('nodal_color_mode')
        || (typeof document !== 'undefined' ? document.documentElement?.dataset?.mode : null)
        || 'system';
    const themePresetVal = localStorage.getItem('nodal_theme_preset')
        || (typeof document !== 'undefined' ? document.documentElement?.dataset?.theme : null)
        || 'modern';
    const quizDefaults = collectPortableQuizDefaults();

    return {
        customDisplayName: String(snapshotOverride?.displayName || localStorage.getItem('nodal_cached_username') || '').slice(0, 64),
        deletedKeys: deletedKeysStr,
        reduceMotion: localStorage.getItem('nodal_reduce_motion') === 'true',
        isMuted,
        welcomeDismissed: localStorage.getItem(constants.WELCOME_DISMISSED_KEY) === 'true',
        colorMode: String(colorModeVal).slice(0, 16),
        themePreset: String(themePresetVal).slice(0, 32),
        ...(quizDefaults ? { quizDefaults } : {})
    };
}

function syncMuteButtonsVisual(muted) {
    if (typeof document === 'undefined') return;
    const soloMuteBtn = document.getElementById('mute-sound-btn');
    if (soloMuteBtn) {
        const unmutedIcon = soloMuteBtn.querySelector('.mute-icon-unmuted');
        const mutedIcon = soloMuteBtn.querySelector('.mute-icon-muted');
        if (unmutedIcon) unmutedIcon.classList.toggle('hidden', muted);
        if (mutedIcon) mutedIcon.classList.toggle('hidden', !muted);
        soloMuteBtn.title = muted ? 'Unmute Sound Effects' : 'Mute Sound Effects';
    }
    const liveOn = document.getElementById('live-mute-icon-on');
    const liveOff = document.getElementById('live-mute-icon-off');
    if (liveOn) liveOn.classList.toggle('hidden', muted);
    if (liveOff) liveOff.classList.toggle('hidden', !muted);
}

async function fetchAllPaginatedLiveRecords(fetchPageFn, uid, onPage = null) {
    const collected = [];
    const seenKeys = new Set();
    let cursor = null;
    let pageNum = 0;
    const MAX_PAGES = 100;

    while (pageNum < MAX_PAGES) {
        pageNum++;
        const page = await fetchPageFn({ uid, pageSize: 50, cursor });
        const items = Array.isArray(page?.items) ? page.items : [];
        for (const item of items) {
            if (!item || typeof item !== 'object') continue;
            const dedupKey = String(
                item.id ||
                item.sessionId ||
                `${String(item.roomCode || '').trim().toUpperCase()}_${Number(item.createdAt) || 0}_${Number(item.rematchCount) || 0}`
            );
            if (!seenKeys.has(dedupKey)) {
                seenKeys.add(dedupKey);
                collected.push(item);
            }
        }
        if (typeof onPage === 'function') {
            onPage(collected.length, pageNum);
        }
        if (!page?.hasMore || !page?.nextCursor || items.length === 0) {
            break;
        }
        cursor = page.nextCursor;
    }
    return collected;
}

function mergeLiveRecordArraysForMigration(primary = [], secondary = [], { hostUidFilter = null } = {}) {
    const byKey = new Map();
    const ingest = (arr) => {
        if (!Array.isArray(arr)) return;
        for (const item of arr) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
            if (hostUidFilter && item.hostUid && String(item.hostUid) !== String(hostUidFilter)) {
                continue;
            }
            const clean = sanitizeBackupValue(item, 0, { stripSensitive: true });
            if (!clean || typeof clean !== 'object') continue;
            const key = String(
                clean.sessionId ||
                clean.id ||
                `${String(clean.roomCode || 'LIVE').trim().toUpperCase()}_${Number(clean.createdAt) || 0}_${Number(clean.rematchCount) || 0}`
            );
            const prev = byKey.get(key);
            if (!prev || (Number(clean.endedAt) || 0) >= (Number(prev.endedAt) || 0)) {
                byKey.set(key, clean);
            }
        }
    };
    ingest(secondary);
    ingest(primary);
    return Array.from(byKey.values())
        .sort((a, b) => (Number(b.endedAt) || 0) - (Number(a.endedAt) || 0))
        .slice(0, MAX_LIVE_RECORDS);
}

// Active parsed backup staging for import
let stagedImportPayload = null;
let migrationPreScrollY = null;

// ==================================================================
// UNIFIED MIGRATION POPUP MODAL CONTROLLER
// ==================================================================

/**
 * Opens the unified Data Migration popup modal on the specified step.
 * @param {'choice'|'export'|'import'|'progress'} step 
 * @param {boolean} pushHash 
 */
export function openMigrationModal(step = 'choice', pushHash = true) {
    const modal = document.getElementById('migration-modal');
    if (!modal) return;
    modal._migrationOpen = true;
    const isMigrationTransferring = () => {
        const progressStep = document.getElementById('migration-step-progress');
        const doneBtn = document.getElementById('migration-progress-done-btn');
        return Boolean(progressStep && !progressStep.classList.contains('hidden') && (!doneBtn || doneBtn.classList.contains('hidden')));
    };
    const isOnMigrationSubmenu = () => {
        const stepExport = document.getElementById('migration-step-export');
        const stepImport = document.getElementById('migration-step-import');
        return Boolean(
            (stepExport && !stepExport.classList.contains('hidden')) ||
            (stepImport && !stepImport.classList.contains('hidden'))
        );
    };
    if (!modal._sheetGesturesAttached) {
        modal._sheetGesturesAttached = true;
        attachBottomSheetGestures({
            modalContainer: modal,
            contentEl: modal.lastElementChild,
            backdropEl: document.getElementById('migration-backdrop'),
            canDismiss: () => !isMigrationTransferring(),
            onClose: () => {
                if (isOnMigrationSubmenu()) {
                    // Pulling down all the way on Export/Import returns cleanly to the main Migrate Data menu
                    requestAnimationFrame(() => {
                        if (!modal._migrationOpen) return;
                        navigateToMigrationStep('choice');
                        openModalWithAnimation(modal);
                    });
                    return;
                }
                closeMigrationModal(false);
            }
        });
        modal.addEventListener('click', (e) => {
            if (isModalBackdropClick(e, modal) && !isMigrationTransferring()) {
                closeMigrationModal(false);
            }
        });
    }
    const exportScrollEl = document.getElementById('export-checklist-scroll');
    const exportFadeEl = document.getElementById('export-checklist-fade');
    if (exportScrollEl && exportFadeEl && !exportScrollEl._fadeBound) {
        exportScrollEl._fadeBound = true;
        const syncExportFade = () => {
            const hasMoreBelow = exportScrollEl.scrollHeight > exportScrollEl.clientHeight + 2 &&
                (exportScrollEl.scrollTop + exportScrollEl.clientHeight < exportScrollEl.scrollHeight - 2);
            exportFadeEl.classList.toggle('opacity-0', !hasMoreBelow);
        };
        exportScrollEl.addEventListener('scroll', syncExportFade, { passive: true });
        exportScrollEl._syncExportFade = syncExportFade;
    }
    const currentScrollY = window.scrollY || document.documentElement.scrollTop || 0;
    migrationPreScrollY = currentScrollY;
    if (state.preModalScrollY === null || state.preModalScrollY === undefined) {
        state.preModalScrollY = currentScrollY;
    }
    openModalWithAnimation(modal);

    navigateToMigrationStep(step);

    if (pushHash) {
        pushSubState('#migration-modal');
    }
}

/**
 * Closes the unified Data Migration popup modal with smooth exit animation.
 * @param {boolean} fromPopState 
 */
export function closeMigrationModal(fromPopState = false) {
    const modal = document.getElementById('migration-modal');
    if (!modal || (modal.classList.contains('hidden') && !modal._migrationOpen)) return;
    modal._migrationOpen = false;
    clearSubState('#migration-modal');

    const targetScrollY = (state.preModalScrollY !== null && state.preModalScrollY !== undefined)
        ? state.preModalScrollY
        : migrationPreScrollY;

    // Also reset import state if staged
    resetImportStaging();

    closeModalWithAnimation(modal, () => {
        const restoreScroll = () => {
            if (targetScrollY !== null && targetScrollY !== undefined) {
                window.scrollTo({ top: targetScrollY, behavior: 'instant' });
                requestAnimationFrame(() => {
                    window.scrollTo({ top: targetScrollY, behavior: 'instant' });
                });
            }
            state.preModalScrollY = null;
            migrationPreScrollY = null;
        };

        if (!fromPopState && window.location.hash === '#migration-modal') {
            window.history.back();
            requestAnimationFrame(restoreScroll);
        } else {
            restoreScroll();
        }
    });
}

/**
 * Navigates between internal steps of the Data Migration popup modal.
 * @param {'choice'|'export'|'import'|'progress'} step 
 */
export function navigateToMigrationStep(step) {

    const stepChoice = document.getElementById('migration-step-choice');
    const stepExport = document.getElementById('migration-step-export');
    const stepImport = document.getElementById('migration-step-import');
    const stepProgress = document.getElementById('migration-step-progress');

    const backBtn = document.getElementById('migration-modal-back-btn');
    const closeBtn = document.getElementById('close-migration-modal-btn');
    const titleEl = document.getElementById('migration-modal-title');
    const subtitleEl = document.getElementById('migration-modal-subtitle');
    const iconEl = document.getElementById('migration-header-icon');

    // Hide all steps
    if (stepChoice) stepChoice.classList.add('hidden');
    if (stepExport) stepExport.classList.add('hidden');
    if (stepImport) stepImport.classList.add('hidden');
    if (stepProgress) stepProgress.classList.add('hidden');

    // Show target step and update headers & dynamic icons
    if (step === 'choice') {
        const exportScrollEl = document.getElementById('export-checklist-scroll');
        if (exportScrollEl) exportScrollEl.scrollTop = 0;
        resetImportStaging();
        if (stepChoice) stepChoice.classList.remove('hidden');
        if (backBtn) backBtn.classList.add('hidden');
        if (closeBtn) closeBtn.style.display = '';
        if (titleEl) titleEl.textContent = 'Migrate Data';
        if (iconEl) {
            iconEl.className = 'p-2 rounded-lg bg-white/[0.06] border border-white/[0.08] text-gray-200 flex-shrink-0';
            iconEl.innerHTML = '<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M7 16V4M7 4L3 8M7 4L11 8M17 8V20M17 20L21 16M17 20L13 16"/></svg>';
        }
    } else if (step === 'export') {
        if (stepExport) stepExport.classList.remove('hidden');
        if (backBtn) backBtn.classList.remove('hidden');
        if (closeBtn) closeBtn.style.display = '';
        if (titleEl) titleEl.textContent = 'Export Data';
        if (iconEl) {
            iconEl.className = 'p-2 rounded-lg bg-white/[0.06] border border-white/[0.08] text-gray-200 flex-shrink-0';
            iconEl.innerHTML = '<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
        }
        populateExportItemCounts();
        const exportScrollEl = document.getElementById('export-checklist-scroll');
        if (exportScrollEl) {
            exportScrollEl.scrollTop = 0;
            requestAnimationFrame(() => {
                if (typeof exportScrollEl._syncExportFade === 'function') {
                    exportScrollEl._syncExportFade();
                }
            });
        }
    } else if (step === 'import') {
        if (stepImport) stepImport.classList.remove('hidden');
        if (backBtn) backBtn.classList.remove('hidden');
        if (closeBtn) closeBtn.style.display = '';
        if (titleEl) titleEl.textContent = 'Import Data';
        if (iconEl) {
            iconEl.className = 'p-2 rounded-lg bg-white/[0.06] border border-white/[0.08] text-gray-200 flex-shrink-0';
            iconEl.innerHTML = '<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>';
        }
        resetImportStaging();
    } else if (step === 'progress') {
        if (stepProgress) stepProgress.classList.remove('hidden');
        if (backBtn) backBtn.classList.add('hidden');
        if (closeBtn) closeBtn.style.display = 'none';
        if (titleEl) titleEl.textContent = 'Data Migration';
        if (iconEl) {
            iconEl.className = 'p-2 rounded-lg bg-white/[0.06] border border-white/[0.08] text-gray-200 flex-shrink-0';
            iconEl.innerHTML = '<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>';
        }
    }
}

// Backwards compatibility aliases
export const openMigrationChoiceModal = (pushHash = true) => openMigrationModal('choice', pushHash);
export const closeMigrationChoiceModal = (pop = false) => closeMigrationModal(pop);
export const openExportView = () => openMigrationModal('export', true);
export const openImportView = () => openMigrationModal('import', true);

// ==================================================================
// PROGRESS STEP CONTROLLERS
// ==================================================================

export function openMigrationProgressModal(title, initialStatus = 'Preparing...') {
    navigateToMigrationStep('progress');

    const titleEl = document.getElementById('migration-progress-title');
    const statusEl = document.getElementById('migration-progress-status');
    const barEl = document.getElementById('migration-progress-bar');
    const percentEl = document.getElementById('migration-progress-percent');
    const doneBtn = document.getElementById('migration-progress-done-btn');
    const spinner = document.getElementById('migration-progress-spinner');

    if (titleEl) titleEl.textContent = title;
    if (statusEl) statusEl.textContent = initialStatus;
    if (barEl) barEl.style.width = '0%';
    if (percentEl) percentEl.textContent = '0%';
    if (spinner) spinner.classList.remove('hidden');
    if (doneBtn) doneBtn.classList.add('hidden');
}

export function updateMigrationProgress(percent, statusText, isDone = false) {
    const statusEl = document.getElementById('migration-progress-status');
    const barEl = document.getElementById('migration-progress-bar');
    const percentEl = document.getElementById('migration-progress-percent');
    const doneBtn = document.getElementById('migration-progress-done-btn');
    const spinner = document.getElementById('migration-progress-spinner');
    const closeBtn = document.getElementById('close-migration-modal-btn');

    const clamped = Math.min(100, Math.max(0, Math.round(percent)));
    if (barEl) barEl.style.width = `${clamped}%`;
    if (percentEl) percentEl.textContent = `${clamped}%`;
    if (statusEl && statusText) statusEl.textContent = statusText;

    if (isDone) {
        if (spinner) spinner.classList.add('hidden');
        if (doneBtn) doneBtn.classList.remove('hidden');
        if (closeBtn) closeBtn.style.display = '';
    } else {
        if (spinner) spinner.classList.remove('hidden');
    }
}

export const closeMigrationProgressModal = (pop = false) => closeMigrationModal(pop);

// ==================================================================
// ERROR MODAL CONTROLLER
// ==================================================================

export function showMigrationErrorModal(errorMessage) {
    const modal = document.getElementById('migration-error-modal');
    if (!modal) {
        alert(errorMessage);
        return;
    }
    const msgEl = document.getElementById('migration-error-message');
    if (msgEl) msgEl.textContent = errorMessage;
    openModalWithAnimation(modal);
    pushSubState('#migration-error');
}

export function closeMigrationErrorModal(fromPopState = false) {
    const modal = document.getElementById('migration-error-modal');
    if (!modal || modal.classList.contains('hidden')) return;
    clearSubState('#migration-error');
    closeModalWithAnimation(modal, () => {
        if (!fromPopState && window.location.hash === '#migration-error') {
            window.history.back();
        }
    });
}

// ==================================================================
// EXPORT EXECUTION & SKELETON LOADERS
// ==================================================================

export async function populateExportItemCounts() {
    const skQuizzes = document.getElementById('export-skeleton-quizzes');
    const skTakes = document.getElementById('export-skeleton-takes');
    const skLive = document.getElementById('export-skeleton-live');
    const skOffline = document.getElementById('export-skeleton-offline');

    const badgeQuizzes = document.getElementById('export-count-quizzes');
    const badgeTakes = document.getElementById('export-count-takes');
    const badgeLive = document.getElementById('export-count-live');
    const badgeOffline = document.getElementById('export-count-offline');

    // 1. Show skeleton placeholders, hide badge counts
    if (skQuizzes) skQuizzes.classList.remove('hidden');
    if (badgeQuizzes) badgeQuizzes.classList.add('hidden');

    if (skTakes) skTakes.classList.remove('hidden');
    if (badgeTakes) badgeTakes.classList.add('hidden');

    if (skLive) skLive.classList.remove('hidden');
    if (badgeLive) badgeLive.classList.add('hidden');

    if (skOffline) skOffline.classList.remove('hidden');
    if (badgeOffline) badgeOffline.classList.add('hidden');

    // Ensure all checkboxes default to checked
    const checkboxes = document.querySelectorAll('.export-checkbox');
    checkboxes.forEach(cb => { cb.checked = true; });

    // Non-blocking asynchronous query delay for smooth skeleton resolution
    await new Promise(r => setTimeout(r, 120));

    // Calculate item counts
    let quizCount = 0;
    try {
        const quizDb = getQuizDB() || {};
        quizCount = Math.max(Object.keys(quizDb).length, Number(state.cloudHistoryTotalCount) || 0);
    } catch (e) {
        quizCount = 0;
    }

    let takesCount = 0;
    try {
        const takesDb = getAllQuizTakesDb() || {};
        takesCount = Object.values(takesDb).reduce((acc, arr) => acc + (Array.isArray(arr) ? arr.length : 0), 0);
    } catch (e) {
        takesCount = 0;
    }

    let liveBadgeText = 'Cloud';
    try {
        const { getCachedLiveRecordsForMigration } = await import('../liveMultiplayer.js');
        const liveSnapshot = getCachedLiveRecordsForMigration();
        const takenCount = liveSnapshot.taken.length;
        const hostedCount = liveSnapshot.hosted.length;
        const signedIn = isAnyCloudAccountSignedIn() && getActiveAuthProvider() === 'firebase';
        const hasUnloadedCloud = signedIn && (
            liveSnapshot.takenLoadedMode === 'none' ||
            liveSnapshot.hostedLoadedMode === 'none' ||
            liveSnapshot.takenHasMore ||
            liveSnapshot.hostedHasMore
        );
        if (!hasUnloadedCloud) {
            liveBadgeText = (takenCount === 0 && hostedCount === 0)
                ? '0 sessions'
                : `${takenCount} taken • ${hostedCount} hosted`;
        } else if (takenCount > 0 || hostedCount > 0) {
            liveBadgeText = `${takenCount}${liveSnapshot.takenHasMore ? '+' : ''} taken • ${hostedCount}${liveSnapshot.hostedHasMore ? '+' : ''} hosted`;
        } else {
            liveBadgeText = 'Cloud';
        }
    } catch {
        liveBadgeText = isAnyCloudAccountSignedIn() ? 'Cloud' : '0 sessions';
    }

    let offlineCount = 0;
    try {
        const activeOffline = getExportableOfflineDownloads();
        offlineCount = Object.keys(activeOffline).length;
    } catch (e) {
        offlineCount = 0;
    }

    // Set text values safely
    if (badgeQuizzes) badgeQuizzes.textContent = `${quizCount} quizzes`;
    if (badgeTakes) badgeTakes.textContent = `${takesCount} takes`;
    if (badgeLive) badgeLive.textContent = liveBadgeText;
    if (badgeOffline) badgeOffline.textContent = `${offlineCount} ${offlineCount === 1 ? 'item' : 'items'}`;

    // 2. Hide skeletons and reveal resolved badges
    if (skQuizzes) skQuizzes.classList.add('hidden');
    if (badgeQuizzes) badgeQuizzes.classList.remove('hidden');

    if (skTakes) skTakes.classList.add('hidden');
    if (badgeTakes) badgeTakes.classList.remove('hidden');

    if (skLive) skLive.classList.add('hidden');
    if (badgeLive) badgeLive.classList.remove('hidden');

    if (skOffline) skOffline.classList.add('hidden');
    if (badgeOffline) badgeOffline.classList.remove('hidden');

    const exportScrollEl = document.getElementById('export-checklist-scroll');
    if (exportScrollEl && typeof exportScrollEl._syncExportFade === 'function') {
        exportScrollEl._syncExportFade();
    }
}

export async function executeExport() {
    const includeQuizzes = document.getElementById('export-cb-quizzes')?.checked;
    const includeTakes = document.getElementById('export-cb-takes')?.checked;
    const includeLive = document.getElementById('export-cb-live')?.checked;
    const includeOffline = document.getElementById('export-cb-offline')?.checked;
    const includeSettings = document.getElementById('export-cb-settings')?.checked;

    if (!includeQuizzes && !includeTakes && !includeLive && !includeOffline && !includeSettings) {
        showToast('Please select at least one dataset to export.', 3500, 'warning');
        return;
    }

    const startExportBtn = document.getElementById('start-export-btn');
    const startExportBtnLabel = startExportBtn?.querySelector('span');
    const origExportBtnText = startExportBtnLabel ? startExportBtnLabel.textContent : 'Download .nodal Backup';
    if (startExportBtn) startExportBtn.disabled = true;
    if (startExportBtnLabel) {
        startExportBtnLabel.textContent = includeLive ? 'Gathering live quiz data...' : 'Preparing .nodal backup...';
    }

    openMigrationProgressModal('Exporting Data...', 'Gathering selected datasets...');
    await new Promise(r => setTimeout(r, 150));

    try {
        const provider = getActiveAuthProvider();
        const online = isAppOnline();
        const cloudUid = (provider === 'firebase' && online)
            ? (state.currentUser?.uid || (await firebaseAdapter.getCurrentUser().catch(() => null))?.uid || null)
            : null;
        const deletedKeys = state.deletedQuizKeys || JSON.parse(localStorage.getItem('nodal_deleted_quiz_keys') || '{}');

        const exportPayload = {
            format: CURRENT_BACKUP_FORMAT,
            schemaVersion: CURRENT_SCHEMA_VERSION,
            exportedAt: Date.now(),
            sourceDomain: window.location.hostname || 'nodal-ai',
            clientTime: new Date().toISOString()
        };

        updateMigrationProgress(12, 'Reading quiz library & configurations...');
        await new Promise(r => setTimeout(r, 120));

        if (includeQuizzes) {
            const localQuizzes = getQuizDB() || {};
            let mergedQuizzes = { ...localQuizzes };
            if (cloudUid) {
                const cloudQuizzes = await firebaseAdapter.loadUserLibrary(cloudUid).catch(() => ({}));
                for (const [k, cQuiz] of Object.entries(cloudQuizzes || {})) {
                    if (!cQuiz || typeof cQuiz !== 'object') continue;
                    const cTime = Math.max(cQuiz.timestamp || 0, cQuiz.lastModified || 0, cQuiz.config?.lastModified || 0);
                    if (deletedKeys[k] && cTime <= deletedKeys[k]) continue;
                    const lQuiz = mergedQuizzes[k];
                    const lTime = lQuiz ? Math.max(lQuiz.timestamp || 0, lQuiz.lastModified || 0, lQuiz.config?.lastModified || 0) : -1;
                    if (!lQuiz || cTime >= lTime) {
                        mergedQuizzes[k] = cQuiz;
                    }
                }
            }
            exportPayload.quizzes = sanitizeBackupValue(mergedQuizzes, 0, { stripSensitive: true }) || {};
        }

        updateMigrationProgress(28, 'Compiling quiz takes and history...');
        await new Promise(r => setTimeout(r, 120));

        if (includeTakes) {
            try {
                const localTakes = getQuizTakes() || {};
                const mergedTakes = { ...localTakes };
                if (cloudUid) {
                    const cloudTakes = await firebaseAdapter.loadTakes(cloudUid).catch(() => ({}));
                    for (const [qKey, cArr] of Object.entries(cloudTakes || {})) {
                        if (deletedKeys[qKey] || !Array.isArray(cArr) || cArr.length === 0) continue;
                        mergedTakes[qKey] = mergeTakeArraysIdempotent(mergedTakes[qKey], cArr);
                    }
                }
                exportPayload.takes = sanitizeBackupValue(mergedTakes, 0, { stripSensitive: true }) || {};
            } catch {
                exportPayload.takes = {};
            }
        }

        if (includeLive) {
            updateMigrationProgress(42, 'Gathering live quiz data...');
            if (startExportBtnLabel) startExportBtnLabel.textContent = 'Gathering live quiz data...';

            let cachedTaken = [];
            let cachedHosted = [];
            try {
                const { getCachedLiveRecordsForMigration } = await import('../liveMultiplayer.js');
                const cached = getCachedLiveRecordsForMigration();
                cachedTaken = cached.taken || [];
                cachedHosted = cached.hosted || [];
            } catch {}

            let cloudTaken = [];
            let cloudHosted = [];
            if (cloudUid) {
                try {
                    cloudTaken = await fetchAllPaginatedLiveRecords(fetchLiveTakenPage, cloudUid, (count) => {
                        updateMigrationProgress(48, `Gathering live quiz data (${count} taken)...`);
                    });
                } catch (err) {
                    console.warn('[Migration] Failed to paginate taken live sessions:', err);
                }
                try {
                    cloudHosted = await fetchAllPaginatedLiveRecords(
                        (opts) => fetchLiveHostedPage({ ...opts, hydrateR2: true }),
                        cloudUid,
                        (count) => {
                            updateMigrationProgress(56, `Gathering live quiz data (${cloudTaken.length} taken, ${count} hosted)...`);
                        }
                    );
                } catch (err) {
                    console.warn('[Migration] Failed to paginate hosted live reports:', err);
                }
            } else {
                updateMigrationProgress(54, 'Offline or signed out — exporting cached live sessions...');
            }

            exportPayload.liveTaken = mergeLiveRecordArraysForMigration(cloudTaken, cachedTaken);
            exportPayload.liveHosted = mergeLiveRecordArraysForMigration(
                cloudHosted,
                cachedHosted,
                cloudUid ? { hostUidFilter: cloudUid } : {}
            );
        }

        if (includeOffline) {
            try {
                exportPayload.offlineDownloads = sanitizeBackupValue(getExportableOfflineDownloads(), 0, { stripSensitive: true }) || {};
            } catch {
                exportPayload.offlineDownloads = {};
            }
        }

        if (includeSettings) {
            exportPayload.preferences = collectPortablePreferences();
        }

        updateMigrationProgress(68, 'Encrypting backup with Nodal AES-256...');
        await new Promise(r => setTimeout(r, 180));

        // Use CryptoJS to encrypt the serialized JSON payload
        if (typeof CryptoJS === 'undefined' || !CryptoJS.AES) {
            throw new Error('Encryption engine (CryptoJS) is not available.');
        }

        const serialized = JSON.stringify(exportPayload);
        const ciphertext = CryptoJS.AES.encrypt(serialized, NODAL_AES_KEY).toString();

        const finalEnvelope = {
            magic: NODAL_MAGIC_HEADER,
            version: CURRENT_SCHEMA_VERSION,
            schemaVersion: CURRENT_SCHEMA_VERSION,
            exportedAt: Date.now(),
            domain: window.location.hostname,
            payload: ciphertext
        };

        updateMigrationProgress(88, 'Packaging .nodal backup file...');
        await new Promise(r => setTimeout(r, 150));

        // Format filename: nodal-backup-YYYY-MM-DD.nodal
        const d = new Date();
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        const fileName = `nodal-backup-${yyyy}-${mm}-${dd}${NODAL_FILE_EXTENSION}`;

        const blob = new Blob([JSON.stringify(finalEnvelope, null, 2)], {
            type: 'application/octet-stream'
        });

        const url = URL.createObjectURL(blob);
        const downloadAnchor = document.createElement('a');
        downloadAnchor.href = url;
        downloadAnchor.download = fileName;
        document.body.appendChild(downloadAnchor);
        downloadAnchor.click();
        document.body.removeChild(downloadAnchor);
        URL.revokeObjectURL(url);

        updateMigrationProgress(100, `Successfully exported to ${fileName}!`, true);
        showToast('Data exported successfully!', 3500, 'success');
        logAuditEvent('backup_exported', {
            fileName,
            schemaVersion: CURRENT_SCHEMA_VERSION,
            quizCount: Object.keys(exportPayload.quizzes || {}).length,
            liveTakenCount: Array.isArray(exportPayload.liveTaken) ? exportPayload.liveTaken.length : 0,
            liveHostedCount: Array.isArray(exportPayload.liveHosted) ? exportPayload.liveHosted.length : 0
        }, { targetId: fileName }).catch(() => {});
    } catch (err) {
        console.error('[Migration] Export failure:', err);
        navigateToMigrationStep('export');
        showMigrationErrorModal(`Export failed: ${err.message || 'An unexpected error occurred while exporting data.'}`);
    } finally {
        if (startExportBtn) startExportBtn.disabled = false;
        if (startExportBtnLabel) startExportBtnLabel.textContent = origExportBtnText;
    }
}

// ==================================================================
// IMPORT RESTORATION & SKELETON DECRYPTION
// ==================================================================

export function resetImportStaging() {
    stagedImportPayload = null;
    const fileInput = document.getElementById('migration-file-input');
    if (fileInput) fileInput.value = '';

    const dropZone = document.getElementById('migration-drop-zone');
    const skeleton = document.getElementById('migration-import-skeleton');
    const summaryCard = document.getElementById('migration-import-summary');
    const startImportBtn = document.getElementById('start-import-btn');

    if (dropZone) dropZone.classList.remove('hidden');
    if (skeleton) skeleton.classList.add('hidden');
    if (summaryCard) summaryCard.classList.add('hidden');
    if (startImportBtn) startImportBtn.disabled = true;
    const startImportHint = document.getElementById('start-import-hint');
    if (startImportHint) startImportHint.classList.remove('hidden');
}

/**
 * Validates and decrypts the uploaded .nodal file with lazy skeleton feedback.
 * @param {File} file 
 */
export async function handleFileSelectionForImport(file, _ageVerifiedBypass = false) {
    if (!file) return;

    if (!_ageVerifiedBypass) {
        const { requireAgeVerification } = await import('../helpers/compliance.js');
        await requireAgeVerification('import_quiz_backup', () => handleFileSelectionForImport(file, true));
        return;
    }


    // 1. Strict extension & file size check
    if (!file.name.toLowerCase().endsWith(NODAL_FILE_EXTENSION)) {
        showMigrationErrorModal(
            `Invalid File Type: "${file.name}" is not a valid Nodal AI backup file. Only proprietary ${NODAL_FILE_EXTENSION} files exported from Nodal AI are supported.`
        );
        resetImportStaging();
        return;
    }

    if (Number(file.size) > MAX_IMPORT_FILE_BYTES) {
        showMigrationErrorModal(
            `Backup File Too Large: "${file.name}" exceeds the maximum supported backup size (50 MB).`
        );
        resetImportStaging();
        return;
    }

    const dropZone = document.getElementById('migration-drop-zone');
    const skeleton = document.getElementById('migration-import-skeleton');
    const summaryCard = document.getElementById('migration-import-summary');
    const startImportBtn = document.getElementById('start-import-btn');

    // 2. Show lazy skeleton shimmer card immediately while decrypting
    if (dropZone) dropZone.classList.add('hidden');
    if (skeleton) skeleton.classList.remove('hidden');
    if (summaryCard) summaryCard.classList.add('hidden');
    if (startImportBtn) startImportBtn.disabled = true;

    // Brief async yield for smooth transition
    await new Promise(r => setTimeout(r, 220));

    try {
        const fileContent = (await file.text()).trim();
        let ciphertext = null;
        let exportedAt = Date.now();

        // 3. Support both standard JSON envelope format and colon-delimited string format
        if (fileContent.startsWith('{')) {
            try {
                const parsedEnvelope = JSON.parse(fileContent);
                if (parsedEnvelope && parsedEnvelope.magic === NODAL_MAGIC_HEADER && typeof parsedEnvelope.payload === 'string') {
                    ciphertext = parsedEnvelope.payload;
                    exportedAt = parsedEnvelope.exportedAt || exportedAt;
                }
            } catch (jsonErr) {
                // Not valid JSON envelope
            }
        } else if (fileContent.startsWith(`${NODAL_MAGIC_HEADER}:`)) {
            ciphertext = fileContent.slice(`${NODAL_MAGIC_HEADER}:`.length).trim();
        }

        if (!ciphertext) {
            throw new Error(
                `Unrecognized file format. The file does not contain a valid Nodal AI cryptographic signature (${NODAL_MAGIC_HEADER}).`
            );
        }

        // 4. Cryptographic AES decryption check
        if (typeof CryptoJS === 'undefined' || !CryptoJS.AES) {
            throw new Error('Encryption engine (CryptoJS) is not available to decrypt this backup.');
        }

        const decryptedBytes = CryptoJS.AES.decrypt(ciphertext, NODAL_AES_KEY);
        const decryptedString = decryptedBytes.toString(CryptoJS.enc.Utf8);

        if (!decryptedString) {
            throw new Error('Failed to decrypt backup data. The file signature or contents are corrupt.');
        }

        const rawPayload = JSON.parse(decryptedString);
        const payload = sanitizeBackupValue(rawPayload, 0, { stripSensitive: true });
        const schemaVersion = Number(payload?.schemaVersion) || (payload?.format === 'nodal-migration-v2' ? 2 : 1);

        if (
            !payload ||
            typeof payload !== 'object' ||
            Array.isArray(payload) ||
            !SUPPORTED_BACKUP_FORMATS.has(payload.format) ||
            (schemaVersion !== 1 && schemaVersion !== 2)
        ) {
            throw new Error('Unsupported internal backup structure or version mismatch.');
        }

        // Normalize validated payload shape & enforce record caps
        const normalizedPayload = {
            ...payload,
            schemaVersion,
            quizzes: (payload.quizzes && typeof payload.quizzes === 'object' && !Array.isArray(payload.quizzes))
                ? Object.fromEntries(Object.entries(payload.quizzes).slice(0, MAX_QUIZ_COUNT))
                : {},
            takes: (payload.takes && typeof payload.takes === 'object' && !Array.isArray(payload.takes))
                ? Object.fromEntries(
                    Object.entries(payload.takes)
                        .slice(0, MAX_QUIZ_COUNT)
                        .filter(([, arr]) => Array.isArray(arr))
                        .map(([k, arr]) => [k, arr.slice(0, MAX_TAKES_PER_QUIZ)])
                )
                : {},
            liveTaken: Array.isArray(payload.liveTaken)
                ? payload.liveTaken.filter((r) => r && typeof r === 'object' && !Array.isArray(r)).slice(0, MAX_LIVE_RECORDS)
                : [],
            liveHosted: Array.isArray(payload.liveHosted)
                ? payload.liveHosted.filter((r) => r && typeof r === 'object' && !Array.isArray(r)).slice(0, MAX_LIVE_RECORDS)
                : [],
            offlineDownloads: (payload.offlineDownloads && typeof payload.offlineDownloads === 'object' && !Array.isArray(payload.offlineDownloads))
                ? Object.fromEntries(Object.entries(payload.offlineDownloads).slice(0, MAX_OFFLINE_ITEMS))
                : {},
            preferences: (payload.preferences && typeof payload.preferences === 'object' && !Array.isArray(payload.preferences))
                ? payload.preferences
                : null
        };

        // Successfully decrypted, sanitized, and validated!
        stagedImportPayload = normalizedPayload;

        // Hide skeleton and render summary card
        if (skeleton) skeleton.classList.add('hidden');
        renderImportSummary(file.name, exportedAt, normalizedPayload);
    } catch (validationErr) {
        console.warn('[Migration] Invalid backup file uploaded:', validationErr);
        if (skeleton) skeleton.classList.add('hidden');
        resetImportStaging();
        showMigrationErrorModal(
            `Invalid or Unsupported File: ${validationErr.message || 'The selected file cannot be decrypted or restored.'}`
        );
    }
}

function renderImportSummary(fileName, exportedAt, payload) {
    const dropZone = document.getElementById('migration-drop-zone');
    const skeleton = document.getElementById('migration-import-skeleton');
    const summaryCard = document.getElementById('migration-import-summary');
    const startImportBtn = document.getElementById('start-import-btn');

    const fileNameEl = document.getElementById('import-summary-filename');
    const dateEl = document.getElementById('import-summary-date');
    const quizzesCountEl = document.getElementById('import-summary-quizzes-count');
    const takesCountEl = document.getElementById('import-summary-takes-count');
    const liveCountEl = document.getElementById('import-summary-live-count');
    const offlineCountEl = document.getElementById('import-summary-offline-count');

    const safeFileName = escapeHtml(fileName);
    const safeDate = escapeHtml(exportedAt ? new Date(exportedAt).toLocaleString() : 'Unknown');
    if (fileNameEl) fileNameEl.innerHTML = safeFileName;
    if (dateEl) dateEl.innerHTML = safeDate;

    const quizzesCount = payload.quizzes ? Object.keys(payload.quizzes).length : 0;
    let takesCount = 0;
    if (payload.takes && typeof payload.takes === 'object') {
        takesCount = Object.values(payload.takes).reduce((acc, arr) => acc + (Array.isArray(arr) ? arr.length : 0), 0);
    }
    const liveTakenCount = Array.isArray(payload.liveTaken) ? payload.liveTaken.length : 0;
    const liveHostedCount = Array.isArray(payload.liveHosted) ? payload.liveHosted.length : 0;
    const liveTotalCount = liveTakenCount + liveHostedCount;
    const offlineCount = payload.offlineDownloads ? Object.keys(payload.offlineDownloads).length : 0;

    if (quizzesCountEl) quizzesCountEl.innerHTML = escapeHtml(`${quizzesCount} quizzes`);
    if (takesCountEl) takesCountEl.innerHTML = escapeHtml(`${takesCount} takes`);
    if (liveCountEl) liveCountEl.innerHTML = escapeHtml(`${liveTakenCount} taken • ${liveHostedCount} hosted`);
    if (offlineCountEl) offlineCountEl.innerHTML = escapeHtml(`${offlineCount} items`);

    // Toggle and enable checkboxes based on availability
    const cbQuizzes = document.getElementById('import-cb-quizzes');
    const cbTakes = document.getElementById('import-cb-takes');
    const cbLive = document.getElementById('import-cb-live');
    const cbOffline = document.getElementById('import-cb-offline');
    const cbSettings = document.getElementById('import-cb-settings');

    if (cbQuizzes) { cbQuizzes.checked = quizzesCount > 0; cbQuizzes.disabled = quizzesCount === 0; }
    if (cbTakes) { cbTakes.checked = takesCount > 0; cbTakes.disabled = takesCount === 0; }
    if (cbLive) { cbLive.checked = liveTotalCount > 0; cbLive.disabled = liveTotalCount === 0; }
    if (cbOffline) { cbOffline.checked = offlineCount > 0; cbOffline.disabled = offlineCount === 0; }
    if (cbSettings) { cbSettings.checked = !!payload.preferences; cbSettings.disabled = !payload.preferences; }

    if (dropZone) dropZone.classList.add('hidden');
    if (skeleton) skeleton.classList.add('hidden');
    if (summaryCard) summaryCard.classList.remove('hidden');
    if (startImportBtn) startImportBtn.disabled = false;
}

export async function executeImport(_ageVerifiedBypass = false) {
    if (!stagedImportPayload) {
        showToast('Please select a valid .nodal file first.', 3000, 'warning');
        return;
    }

    const importQuizzes = document.getElementById('import-cb-quizzes')?.checked;
    const importTakes = document.getElementById('import-cb-takes')?.checked;
    const importLive = document.getElementById('import-cb-live')?.checked;
    const importOffline = document.getElementById('import-cb-offline')?.checked;
    const importSettings = document.getElementById('import-cb-settings')?.checked;

    if (!importQuizzes && !importTakes && !importLive && !importOffline && !importSettings) {
        showToast('Please select at least one category to restore.', 3000, 'warning');
        return;
    }

    if (!_ageVerifiedBypass) {
        const { requireAgeVerification, logVerifiedGuestAction } = await import('../helpers/compliance.js');
        const primaryAction = (importLive && !importQuizzes) ? 'import_live_quiz_backup' : 'import_quiz_backup';
        await requireAgeVerification(primaryAction, async () => {
            if (importLive && importQuizzes) {
                logVerifiedGuestAction('import_live_quiz_backup');
            }
            await executeImport(true);
        });
        return;
    }

    openMigrationProgressModal('Importing Data...', 'Initializing database restore...');
    await new Promise(r => setTimeout(r, 150));

    try {
        let importedQuizzesCount = 0;
        let importedLiveTakenCount = 0;
        let importedLiveHostedCount = 0;

        // 1. Restore Quizzes
        if (importQuizzes && stagedImportPayload.quizzes) {
            updateMigrationProgress(18, 'Merging quizzes into local storage...');
            await new Promise(r => setTimeout(r, 140));

            state.quizHistory = state.quizHistory || {};
            for (const [key, rawQuizData] of Object.entries(stagedImportPayload.quizzes)) {
                if (!rawQuizData || typeof rawQuizData !== 'object' || Array.isArray(rawQuizData)) continue;
                const cleanQuiz = sanitizeBackupValue(rawQuizData, 0, { stripSensitive: true });
                if (!cleanQuiz || typeof cleanQuiz !== 'object') continue;
                // Clear syncedAt from source account so cloud sync uploads to the current account cleanly
                delete cleanQuiz.syncedAt;
                state.quizHistory[key] = {
                    ...(state.quizHistory[key] || {}),
                    ...cleanQuiz
                };
                delete state.quizHistory[key].syncedAt;
                importedQuizzesCount++;
            }

            persistQuizHistoryState();
        }

        // 2. Restore Takes & Statistics
        if (importTakes && stagedImportPayload.takes) {
            updateMigrationProgress(35, 'Restoring quiz takes and test statistics...');
            await new Promise(r => setTimeout(r, 140));

            let currentTakes = { ...(getAllQuizTakesDb() || {}) };
            if (!(state.pendingTakeSyncKeys instanceof Set)) {
                state.pendingTakeSyncKeys = new Set();
            }

            for (const [quizKey, takesList] of Object.entries(stagedImportPayload.takes)) {
                if (Array.isArray(takesList)) {
                    const existing = Array.isArray(currentTakes[quizKey]) ? currentTakes[quizKey] : [];
                    const merged = [...existing];
                    let addedForQuiz = false;
                    takesList.forEach(rawNewTake => {
                        if (!rawNewTake || typeof rawNewTake !== 'object' || Array.isArray(rawNewTake)) return;
                        const newTake = sanitizeBackupValue(rawNewTake, 0, { stripSensitive: true });
                        if (!newTake || typeof newTake !== 'object') return;
                        const newId = newTake.id || newTake.takeId;
                        const newTime = newTake.completedAt || newTake.timestamp;
                        const exists = merged.some(t => {
                            const tId = t.id || t.takeId;
                            const tTime = t.completedAt || t.timestamp;
                            if (newId && tId && newId === tId) return true;
                            if (newTime && tTime && newTime === tTime) return true;
                            return false;
                        });
                        if (!exists) {
                            merged.push(newTake);
                            addedForQuiz = true;
                        }
                    });

                    // Sort chronologically ascending and re-index takeNumber sequentially
                    merged.sort((a, b) => (a.completedAt || a.timestamp || 0) - (b.completedAt || b.timestamp || 0));
                    merged.forEach((t, idx) => {
                        t.takeNumber = idx + 1;
                    });
                    currentTakes[quizKey] = merged;
                    if (addedForQuiz) {
                        state.pendingTakeSyncKeys.add(quizKey);
                    }
                }
            }

            persistQuizTakesDb(currentTakes);
        }

        // 3. Restore Live Quizzes & Statistics
        const incomingLiveTaken = Array.isArray(stagedImportPayload.liveTaken) ? stagedImportPayload.liveTaken : [];
        const incomingLiveHosted = Array.isArray(stagedImportPayload.liveHosted) ? stagedImportPayload.liveHosted : [];
        if (importLive && (incomingLiveTaken.length > 0 || incomingLiveHosted.length > 0)) {
            updateMigrationProgress(50, 'Restoring live quiz sessions & statistics...');
            const provider = getActiveAuthProvider();
            const online = isAppOnline();
            const cloudUid = (provider === 'firebase' && online)
                ? (state.currentUser?.uid || (await firebaseAdapter.getCurrentUser().catch(() => null))?.uid || null)
                : null;

            let wroteLiveToCloud = false;
            if (cloudUid) {
                if (incomingLiveTaken.length > 0) {
                    const takenRes = await importLiveTakenRecords(cloudUid, incomingLiveTaken, {
                        onProgress: (done, total) => {
                            const pct = total > 0 ? 50 + Math.round((done / total) * 10) : 58;
                            updateMigrationProgress(pct, `Uploading taken live sessions (${done}/${total})...`);
                        }
                    });
                    importedLiveTakenCount = takenRes?.importedCount ?? 0;
                    wroteLiveToCloud = true;
                }
                if (incomingLiveHosted.length > 0) {
                    const hostedRes = await importLiveHostedReports(cloudUid, incomingLiveHosted, {
                        onProgress: (done, total) => {
                            const pct = total > 0 ? 60 + Math.round((done / total) * 10) : 68;
                            updateMigrationProgress(pct, `Uploading hosted live reports (${done}/${total})...`);
                        }
                    });
                    importedLiveHostedCount = hostedRes?.importedCount ?? 0;
                    wroteLiveToCloud = true;
                }
            } else {
                importedLiveTakenCount = incomingLiveTaken.length;
                importedLiveHostedCount = incomingLiveHosted.length;
            }

            try {
                const { refreshLiveStateAfterImport } = await import('../liveMultiplayer.js');
                await refreshLiveStateAfterImport({
                    takenRecords: incomingLiveTaken,
                    hostedRecords: incomingLiveHosted,
                    wroteToCloud: wroteLiveToCloud
                });
            } catch (liveRefreshErr) {
                console.warn('[Migration] Live state refresh warning:', liveRefreshErr);
            }
        }

        // 4. Restore Offline Downloads
        if (importOffline && stagedImportPayload.offlineDownloads) {
            updateMigrationProgress(74, 'Restoring offline downloads registry...');
            await new Promise(r => setTimeout(r, 120));

            let currentDownloads = getEncryptedStorageItem(constants.OFFLINE_DOWNLOADS_DB_KEY, {});
            for (const [dlKey, dlMeta] of Object.entries(stagedImportPayload.offlineDownloads)) {
                if (PROTO_POLLUTION_KEYS.has(dlKey) || !dlMeta || typeof dlMeta !== 'object' || Array.isArray(dlMeta)) continue;
                currentDownloads[dlKey] = sanitizeBackupValue(dlMeta, 0, { stripSensitive: true });
            }
            setEncryptedStorageItem(constants.OFFLINE_DOWNLOADS_DB_KEY, currentDownloads);
        }

        // 5. Restore Settings & Preferences
        if (importSettings && stagedImportPayload.preferences) {
            updateMigrationProgress(84, 'Applying preferences and app settings...');
            await new Promise(r => setTimeout(r, 120));
            const prefs = stagedImportPayload.preferences;

            if (typeof prefs.customDisplayName === 'string' && prefs.customDisplayName.trim()) {
                const safeName = prefs.customDisplayName.trim().slice(0, 64);
                localStorage.setItem('nodal_cached_username', safeName);
                const nameInput = document.getElementById('display-name-input');
                if (nameInput) nameInput.value = safeName;
            }

            if (typeof prefs.reduceMotion === 'boolean') {
                const { setReduceMotion } = await import('../helpers.js');
                setReduceMotion(prefs.reduceMotion);
            }

            if (typeof prefs.isMuted === 'boolean') {
                state.isMuted = prefs.isMuted;
                localStorage.setItem('nodal_quiz_muted', prefs.isMuted ? 'true' : 'false');
                localStorage.setItem('nodal_is_muted', prefs.isMuted ? 'true' : 'false');
                syncMuteButtonsVisual(prefs.isMuted);
            }

            if (prefs.welcomeDismissed === true) {
                localStorage.setItem(constants.WELCOME_DISMISSED_KEY, 'true');
            }

            const importedMode = typeof prefs.colorMode === 'string' && ['system', 'light', 'dark'].includes(prefs.colorMode)
                ? prefs.colorMode
                : (typeof prefs.theme === 'string' && ['dark', 'light'].includes(prefs.theme) ? prefs.theme : null);
            const importedPreset = typeof prefs.themePreset === 'string' && ['modern', 'matcha', 'sienna', 'iris'].includes(prefs.themePreset)
                ? prefs.themePreset
                : null;
            if (importedMode || importedPreset) {
                import('../helpers/themeManager.js').then(({ applyAppearance, getThemeState }) => {
                    const curr = getThemeState();
                    applyAppearance(importedMode || curr.mode, importedPreset || curr.theme, { persist: true });
                }).catch(() => {
                    try {
                        if (importedMode === 'system') localStorage.removeItem('nodal_color_mode');
                        else if (importedMode) localStorage.setItem('nodal_color_mode', importedMode);
                        if (importedPreset) localStorage.setItem('nodal_theme_preset', importedPreset);
                    } catch {}
                });
            }

            if (prefs.deletedKeys) {
                try {
                    const parsedDel = typeof prefs.deletedKeys === 'string'
                        ? JSON.parse(prefs.deletedKeys)
                        : prefs.deletedKeys;
                    if (parsedDel && typeof parsedDel === 'object' && !Array.isArray(parsedDel)) {
                        const cleanDel = sanitizeBackupValue(parsedDel, 0, { stripSensitive: true }) || {};
                        state.deletedQuizKeys = state.deletedQuizKeys || {};
                        for (const [dk, dt] of Object.entries(cleanDel)) {
                            if (typeof dt === 'number' && Number.isFinite(dt) && (!state.deletedQuizKeys[dk] || dt > state.deletedQuizKeys[dk])) {
                                state.deletedQuizKeys[dk] = dt;
                            }
                        }
                        if (Object.keys(state.deletedQuizKeys).length > 0) {
                            localStorage.setItem('nodal_deleted_quiz_keys', JSON.stringify(state.deletedQuizKeys));
                        }
                    }
                } catch {}
            }

            if (prefs.quizDefaults && typeof prefs.quizDefaults === 'object' && !Array.isArray(prefs.quizDefaults)) {
                const qd = sanitizeBackupValue(prefs.quizDefaults, 0, { stripSensitive: true }) || {};
                localStorage.setItem('nodal_quiz_defaults_v1', JSON.stringify(qd));
                if (qd.uiMode === 'modern' || qd.uiMode === 'classic') {
                    const radio = document.getElementById(qd.uiMode === 'classic' ? 'ui-mode-classic' : 'ui-mode-modern');
                    if (radio) radio.checked = true;
                }
                if (typeof qd.questionCount === 'number' && Number.isFinite(qd.questionCount)) {
                    const qCountEl = document.getElementById('question-count');
                    if (qCountEl) qCountEl.value = String(Math.max(5, Math.min(100, Math.round(qd.questionCount))));
                }
                if (typeof qd.difficulty === 'string' && ['easy', 'medium', 'hard'].includes(qd.difficulty)) {
                    const diffEl = document.getElementById(`difficulty-${qd.difficulty}`);
                    if (diffEl) diffEl.checked = true;
                }
                if (typeof qd.questionType === 'string') {
                    const typeEl = document.getElementById('custom-question-type');
                    if (typeEl) typeEl.value = qd.questionType;
                }
                if (typeof qd.shuffleQuestions === 'boolean') {
                    const shuffleQEl = document.getElementById('shuffle-questions-toggle');
                    if (shuffleQEl) shuffleQEl.checked = qd.shuffleQuestions;
                }
                if (typeof qd.shuffleChoices === 'boolean') {
                    const shuffleCEl = document.getElementById('shuffle-choices-toggle');
                    if (shuffleCEl) shuffleCEl.checked = qd.shuffleChoices;
                }
            }
        }

        updateMigrationProgress(94, 'Refreshing interface and synchronizing with cloud...');
        await new Promise(r => setTimeout(r, 150));

        // Redraw lists
        refreshHistory();

        // Background cloud sync if online & reachable (Nodal Account)
        if (isAppOnline() && isAnyCloudAccountSignedIn()) {
            await syncHistoryWithCloud(false).catch(() => {});
        }

        const liveRestoredTotal = importedLiveTakenCount + importedLiveHostedCount;
        const doneSummary = liveRestoredTotal > 0
            ? `Successfully restored ${importedQuizzesCount} quizzes & ${liveRestoredTotal} live sessions!`
            : `Successfully restored ${importedQuizzesCount} quizzes & history!`;
        updateMigrationProgress(100, doneSummary, true);
        showToast('Data imported successfully!', 3500, 'success');
        logAuditEvent('backup_imported', {
            quizzesCount: importedQuizzesCount,
            liveTakenCount: importedLiveTakenCount,
            liveHostedCount: importedLiveHostedCount
        }).catch(() => {});
    } catch (err) {
        console.error('[Migration] Import failed:', err);
        navigateToMigrationStep('import');
        showMigrationErrorModal(`Import failed: ${err.message || 'Failed to restore data.'}`);
    }
}

/**
 * Generates and downloads an encrypted `.nodal` safety backup without switching modals.
 * Used by Step 1 of the legacy account migration.
 * @param {object|null} snapshotOverride
 * @returns {Promise<{ fileName: string, quizCount: number, takeCount: number }>}
 */
export async function downloadNodalSafetyBackup(snapshotOverride = null) {
    if (typeof CryptoJS === 'undefined' || !CryptoJS.AES) {
        throw new Error('Encryption engine (CryptoJS) is not available.');
    }

    const quizzes = snapshotOverride?.quizzes
        || getQuizDB()
        || {};

    const takes = snapshotOverride?.takes || getQuizTakes() || {};
    let offlineDownloads = {};
    try {
        offlineDownloads = snapshotOverride?.offlineDownloads || getExportableOfflineDownloads() || {};
    } catch {
        offlineDownloads = {};
    }

    const preferences = snapshotOverride?.preferences || collectPortablePreferences(snapshotOverride);

    const exportPayload = {
        format: CURRENT_BACKUP_FORMAT,
        schemaVersion: CURRENT_SCHEMA_VERSION,
        exportedAt: Date.now(),
        sourceDomain: window.location.hostname || 'nodal-ai',
        clientTime: new Date().toISOString(),
        quizzes,
        takes,
        liveTaken: Array.isArray(snapshotOverride?.liveTaken) ? snapshotOverride.liveTaken : [],
        liveHosted: Array.isArray(snapshotOverride?.liveHosted) ? snapshotOverride.liveHosted : [],
        offlineDownloads,
        preferences
    };

    const ciphertext = CryptoJS.AES.encrypt(JSON.stringify(exportPayload), NODAL_AES_KEY).toString();
    const finalEnvelope = {
        magic: NODAL_MAGIC_HEADER,
        version: CURRENT_SCHEMA_VERSION,
        schemaVersion: CURRENT_SCHEMA_VERSION,
        exportedAt: Date.now(),
        domain: window.location.hostname || 'nodal-ai',
        payload: ciphertext
    };

    const d = new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const fileName = `nodal-backup-${yyyy}-${mm}-${dd}${NODAL_FILE_EXTENSION}`;

    const blob = new Blob([JSON.stringify(finalEnvelope, null, 2)], {
        type: 'application/octet-stream'
    });
    const url = URL.createObjectURL(blob);
    const downloadAnchor = document.createElement('a');
    downloadAnchor.href = url;
    downloadAnchor.download = fileName;
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    document.body.removeChild(downloadAnchor);
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    const quizCount = Object.keys(quizzes).length;
    const takeCount = Object.values(takes).reduce((sum, arr) => sum + (Array.isArray(arr) ? arr.length : 0), 0);
    return { fileName, quizCount, takeCount };
}
