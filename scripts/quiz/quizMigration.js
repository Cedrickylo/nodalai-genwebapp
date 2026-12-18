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
    handleDeleteProfile,
    customConfirm
} from '../helpers.js';
import { getExportableOfflineDownloads } from './quizOffline.js';
import { isAppOnline } from '../networkStatus.js';
import { isAnyCloudAccountSignedIn } from '../authProvider.js';
import { logAuditEvent } from '../auditLogger.js';

// ==================================================================
// CRYPTOGRAPHIC SPECIFICATIONS FOR .NODAL PROPRIETARY BACKUP FORMAT
// ==================================================================
const NODAL_MAGIC_HEADER = 'NODAL_ENCRYPTED_BACKUP_V1';
const NODAL_AES_KEY = 'NodalAI_Secure_Migration_Key_2026_@cedrickylo';
export const NODAL_FILE_EXTENSION = '.nodal';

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
    if (!modal._sheetGesturesAttached) {
        modal._sheetGesturesAttached = true;
        attachBottomSheetGestures({
            modalContainer: modal,
            contentEl: modal.lastElementChild,
            backdropEl: document.getElementById('migration-backdrop'),
            canDismiss: () => !isMigrationTransferring(),
            onClose: () => closeMigrationModal(false)
        });
        modal.addEventListener('click', (e) => {
            const backdrop = document.getElementById('migration-backdrop');
            if ((e.target === modal || (backdrop && e.target === backdrop)) && !isMigrationTransferring()) {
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
        if (stepChoice) stepChoice.classList.remove('hidden');
        if (backBtn) backBtn.classList.add('hidden');
        if (closeBtn) closeBtn.style.display = '';
        if (titleEl) titleEl.textContent = 'Migrate Data';
        if (iconEl) {
            iconEl.className = 'p-2 rounded-xl bg-blue-500/20 text-blue-400 flex-shrink-0';
            iconEl.innerHTML = '<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 16V4M7 4L3 8M7 4L11 8M17 8V20M17 20L21 16M17 20L13 16"/></svg>';
        }
    } else if (step === 'export') {
        if (stepExport) stepExport.classList.remove('hidden');
        if (backBtn) backBtn.classList.remove('hidden');
        if (closeBtn) closeBtn.style.display = '';
        if (titleEl) titleEl.textContent = 'Export Data';
        if (iconEl) {
            iconEl.className = 'p-2 rounded-xl bg-blue-500/20 text-blue-400 flex-shrink-0';
            iconEl.innerHTML = '<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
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
            iconEl.className = 'p-2 rounded-xl bg-green-500/20 text-green-400 flex-shrink-0';
            iconEl.innerHTML = '<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>';
        }
        resetImportStaging();
    } else if (step === 'progress') {
        if (stepProgress) stepProgress.classList.remove('hidden');
        if (backBtn) backBtn.classList.add('hidden');
        if (closeBtn) closeBtn.style.display = 'none';
        if (titleEl) titleEl.textContent = 'Data Migration';
        if (iconEl) {
            iconEl.className = 'p-2 rounded-xl bg-indigo-500/20 text-indigo-400 flex-shrink-0';
            iconEl.innerHTML = '<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>';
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
    const skOffline = document.getElementById('export-skeleton-offline');

    const badgeQuizzes = document.getElementById('export-count-quizzes');
    const badgeTakes = document.getElementById('export-count-takes');
    const badgeOffline = document.getElementById('export-count-offline');

    // 1. Show skeleton placeholders, hide badge counts
    if (skQuizzes) skQuizzes.classList.remove('hidden');
    if (badgeQuizzes) badgeQuizzes.classList.add('hidden');

    if (skTakes) skTakes.classList.remove('hidden');
    if (badgeTakes) badgeTakes.classList.add('hidden');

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

    let offlineCount = 0;
    try {
        const activeOffline = getExportableOfflineDownloads();
        offlineCount = Object.keys(activeOffline).length;
    } catch (e) {
        offlineCount = 0;
    }

    // Set text values
    if (badgeQuizzes) badgeQuizzes.textContent = `${quizCount} quizzes`;
    if (badgeTakes) badgeTakes.textContent = `${takesCount} takes`;
    if (badgeOffline) badgeOffline.textContent = `${offlineCount} ${offlineCount === 1 ? 'item' : 'items'}`;

    // 2. Hide skeletons and reveal resolved badges
    if (skQuizzes) skQuizzes.classList.add('hidden');
    if (badgeQuizzes) badgeQuizzes.classList.remove('hidden');

    if (skTakes) skTakes.classList.add('hidden');
    if (badgeTakes) badgeTakes.classList.remove('hidden');

    if (skOffline) skOffline.classList.add('hidden');
    if (badgeOffline) badgeOffline.classList.remove('hidden');
}

export async function executeExport() {
    const includeQuizzes = document.getElementById('export-cb-quizzes')?.checked;
    const includeTakes = document.getElementById('export-cb-takes')?.checked;
    const includeOffline = document.getElementById('export-cb-offline')?.checked;
    const includeSettings = document.getElementById('export-cb-settings')?.checked;

    if (!includeQuizzes && !includeTakes && !includeOffline && !includeSettings) {
        showToast('Please select at least one dataset to export.', 3500, 'warning');
        return;
    }

    openMigrationProgressModal('Exporting Data...', 'Gathering selected datasets...');
    await new Promise(r => setTimeout(r, 150));

    try {
        updateMigrationProgress(15, 'Reading quiz library & configurations...');
        await new Promise(r => setTimeout(r, 180));

        const exportPayload = {
            format: 'nodal-migration-v1',
            exportedAt: Date.now(),
            sourceDomain: window.location.hostname || 'nodal-ai',
            clientTime: new Date().toISOString()
        };

        if (includeQuizzes) {
            exportPayload.quizzes = getQuizDB() || {};
        }

        updateMigrationProgress(35, 'Compiling quiz takes and history...');
        await new Promise(r => setTimeout(r, 180));

        if (includeTakes) {
            try {
                const takesDb = getQuizTakes() || {};
                exportPayload.takes = takesDb;
            } catch (e) {
                exportPayload.takes = {};
            }
        }

        if (includeOffline) {
            try {
                exportPayload.offlineDownloads = getExportableOfflineDownloads();
            } catch (e) {
                exportPayload.offlineDownloads = {};
            }
        }

        if (includeSettings) {
            exportPayload.preferences = {
                customDisplayName: localStorage.getItem('nodal_cached_username') || '',
                deletedKeys: localStorage.getItem('nodal_deleted_quiz_keys') || '{}',
                reduceMotion: localStorage.getItem('nodal_reduce_motion') === 'true'
            };
        }

        updateMigrationProgress(65, 'Encrypting backup with Nodal AES-256...');
        await new Promise(r => setTimeout(r, 220));

        // Use CryptoJS to encrypt the serialized JSON payload
        if (typeof CryptoJS === 'undefined' || !CryptoJS.AES) {
            throw new Error('Encryption engine (CryptoJS) is not available.');
        }

        const serialized = JSON.stringify(exportPayload);
        const ciphertext = CryptoJS.AES.encrypt(serialized, NODAL_AES_KEY).toString();

        const finalEnvelope = {
            magic: NODAL_MAGIC_HEADER,
            version: 1,
            exportedAt: Date.now(),
            domain: window.location.hostname,
            payload: ciphertext
        };

        updateMigrationProgress(85, 'Packaging .nodal backup file...');
        await new Promise(r => setTimeout(r, 180));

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
            quizCount: Object.keys(exportPayload.quizzes || {}).length
        }, { targetId: fileName }).catch(() => {});
    } catch (err) {
        console.error('[Migration] Export failure:', err);
        navigateToMigrationStep('export');
        showMigrationErrorModal(`Export failed: ${err.message || 'An unexpected error occurred while exporting data.'}`);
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
}

/**
 * Validates and decrypts the uploaded .nodal file with lazy skeleton feedback.
 * @param {File} file 
 */
export async function handleFileSelectionForImport(file) {
    if (!file) return;


    // 1. Strict extension check
    if (!file.name.toLowerCase().endsWith(NODAL_FILE_EXTENSION)) {
        showMigrationErrorModal(
            `Invalid File Type: "${file.name}" is not a valid Nodal AI backup file. Only proprietary ${NODAL_FILE_EXTENSION} files exported from Nodal AI are supported.`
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
                if (parsedEnvelope && parsedEnvelope.magic === NODAL_MAGIC_HEADER && parsedEnvelope.payload) {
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

        const payload = JSON.parse(decryptedString);

        if (!payload || payload.format !== 'nodal-migration-v1') {
            throw new Error('Unsupported internal backup structure or version mismatch.');
        }

        // Successfully decrypted and validated!
        stagedImportPayload = payload;

        // Hide skeleton and render summary card
        if (skeleton) skeleton.classList.add('hidden');
        renderImportSummary(file.name, exportedAt, payload);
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
    const offlineCountEl = document.getElementById('import-summary-offline-count');

    if (fileNameEl) fileNameEl.textContent = fileName;
    if (dateEl) {
        dateEl.textContent = exportedAt ? new Date(exportedAt).toLocaleString() : 'Unknown';
    }

    const quizzesCount = payload.quizzes ? Object.keys(payload.quizzes).length : 0;
    let takesCount = 0;
    if (payload.takes && typeof payload.takes === 'object') {
        takesCount = Object.values(payload.takes).reduce((acc, arr) => acc + (Array.isArray(arr) ? arr.length : 0), 0);
    }
    const offlineCount = payload.offlineDownloads ? Object.keys(payload.offlineDownloads).length : 0;

    if (quizzesCountEl) quizzesCountEl.textContent = `${quizzesCount} quizzes`;
    if (takesCountEl) takesCountEl.textContent = `${takesCount} takes`;
    if (offlineCountEl) offlineCountEl.textContent = `${offlineCount} items`;

    // Toggle and enable checkboxes based on availability
    const cbQuizzes = document.getElementById('import-cb-quizzes');
    const cbTakes = document.getElementById('import-cb-takes');
    const cbOffline = document.getElementById('import-cb-offline');
    const cbSettings = document.getElementById('import-cb-settings');

    if (cbQuizzes) { cbQuizzes.checked = quizzesCount > 0; cbQuizzes.disabled = quizzesCount === 0; }
    if (cbTakes) { cbTakes.checked = takesCount > 0; cbTakes.disabled = takesCount === 0; }
    if (cbOffline) { cbOffline.checked = offlineCount > 0; cbOffline.disabled = offlineCount === 0; }
    if (cbSettings) { cbSettings.checked = !!payload.preferences; cbSettings.disabled = !payload.preferences; }

    if (dropZone) dropZone.classList.add('hidden');
    if (skeleton) skeleton.classList.add('hidden');
    if (summaryCard) summaryCard.classList.remove('hidden');
    if (startImportBtn) startImportBtn.disabled = false;
}

export async function executeImport() {
    if (!stagedImportPayload) {
        showToast('Please select a valid .nodal file first.', 3000, 'warning');
        return;
    }

    const importQuizzes = document.getElementById('import-cb-quizzes')?.checked;
    const importTakes = document.getElementById('import-cb-takes')?.checked;
    const importOffline = document.getElementById('import-cb-offline')?.checked;
    const importSettings = document.getElementById('import-cb-settings')?.checked;

    if (!importQuizzes && !importTakes && !importOffline && !importSettings) {
        showToast('Please select at least one category to restore.', 3000, 'warning');
        return;
    }

    openMigrationProgressModal('Importing Data...', 'Initializing database restore...');
    await new Promise(r => setTimeout(r, 150));

    try {
        let importedQuizzesCount = 0;

        // 1. Restore Quizzes
        if (importQuizzes && stagedImportPayload.quizzes) {
            updateMigrationProgress(25, 'Merging quizzes into local storage...');
            await new Promise(r => setTimeout(r, 180));

            state.quizHistory = state.quizHistory || {};
            for (const [key, quizData] of Object.entries(stagedImportPayload.quizzes)) {
                state.quizHistory[key] = {
                    ...(state.quizHistory[key] || {}),
                    ...quizData
                };
                importedQuizzesCount++;
            }

            persistQuizHistoryState();
        }

        // 2. Restore Takes & Statistics
        if (importTakes && stagedImportPayload.takes) {
            updateMigrationProgress(50, 'Restoring quiz takes and test statistics...');
            await new Promise(r => setTimeout(r, 180));

            let currentTakes = { ...(getAllQuizTakesDb() || {}) };

            for (const [quizKey, takesList] of Object.entries(stagedImportPayload.takes)) {
                if (Array.isArray(takesList)) {
                    const existing = Array.isArray(currentTakes[quizKey]) ? currentTakes[quizKey] : [];
                    const merged = [...existing];
                    takesList.forEach(newTake => {
                        const newId = newTake.id || newTake.takeId;
                        const newTime = newTake.completedAt || newTake.timestamp;
                        const exists = merged.some(t => {
                            const tId = t.id || t.takeId;
                            const tTime = t.completedAt || t.timestamp;
                            if (newId && tId && newId === tId) return true;
                            if (newTime && tTime && newTime === tTime) return true;
                            return false;
                        });
                        if (!exists) merged.push(newTake);
                    });

                    // Sort chronologically ascending and re-index takeNumber sequentially
                    merged.sort((a, b) => (a.completedAt || a.timestamp || 0) - (b.completedAt || b.timestamp || 0));
                    merged.forEach((t, idx) => {
                        t.takeNumber = idx + 1;
                    });
                    currentTakes[quizKey] = merged;
                }
            }

            persistQuizTakesDb(currentTakes);
        }

        // 3. Restore Offline Downloads
        if (importOffline && stagedImportPayload.offlineDownloads) {
            updateMigrationProgress(70, 'Restoring offline downloads registry...');
            await new Promise(r => setTimeout(r, 150));

            let currentDownloads = getEncryptedStorageItem(constants.OFFLINE_DOWNLOADS_DB_KEY, {});

            Object.assign(currentDownloads, stagedImportPayload.offlineDownloads);
            setEncryptedStorageItem(constants.OFFLINE_DOWNLOADS_DB_KEY, currentDownloads);
        }

        // 4. Restore Settings
        if (importSettings && stagedImportPayload.preferences) {
            updateMigrationProgress(85, 'Applying preferences and display name...');
            await new Promise(r => setTimeout(r, 150));

            if (stagedImportPayload.preferences.customDisplayName) {
                localStorage.setItem('nodal_cached_username', stagedImportPayload.preferences.customDisplayName);
                const nameInput = document.getElementById('display-name-input');
                if (nameInput) nameInput.value = stagedImportPayload.preferences.customDisplayName;
            }

            if (stagedImportPayload.preferences.reduceMotion !== undefined) {
                const { setReduceMotion } = await import('../helpers.js');
                setReduceMotion(stagedImportPayload.preferences.reduceMotion);
            }
        }

        updateMigrationProgress(95, 'Refreshing interface and synchronizing with cloud...');
        await new Promise(r => setTimeout(r, 180));

        // Redraw lists
        refreshHistory();

        // Background cloud sync if online & reachable (Nodal Account)
        if (isAppOnline() && isAnyCloudAccountSignedIn()) {
            await syncHistoryWithCloud(false).catch(() => {});
        }

        updateMigrationProgress(100, `Successfully restored ${importedQuizzesCount} quizzes & history!`, true);
        showToast('Data imported successfully!', 3500, 'success');
        logAuditEvent('backup_imported', { quizzesCount: importedQuizzesCount }).catch(() => {});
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

    const preferences = snapshotOverride?.preferences || {
        customDisplayName: snapshotOverride?.displayName || localStorage.getItem('nodal_cached_username') || '',
        deletedKeys: JSON.stringify(snapshotOverride?.deletedKeys || JSON.parse(localStorage.getItem('nodal_deleted_quiz_keys') || '{}')),
        reduceMotion: localStorage.getItem('nodal_reduce_motion') === 'true'
    };

    const exportPayload = {
        format: 'nodal-migration-v1',
        exportedAt: Date.now(),
        sourceDomain: window.location.hostname || 'nodal-ai',
        clientTime: new Date().toISOString(),
        quizzes,
        takes,
        offlineDownloads,
        preferences
    };

    const ciphertext = CryptoJS.AES.encrypt(JSON.stringify(exportPayload), NODAL_AES_KEY).toString();
    const finalEnvelope = {
        magic: NODAL_MAGIC_HEADER,
        version: 1,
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
