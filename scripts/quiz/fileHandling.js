import { elements, state, constants } from '../state.js';
import { resetAdvancedOptions } from './quizUtils.js';
import {
    decryptImportedQuizText,
    getEncryptedStorageItem,
    setEncryptedStorageItem
} from './quizCrypto.js';
import {
    showToast,
    showView,
    setupCustomizeView,
    customAlert,
    customConfirm,
    validateAllInputs,
    loadGenerationCooldownState,
    getGenerationCooldownWarning,
    setHistoryVisibility,
    pushSubState,
    clearSubState,
    showLoadingOverlay,
    hideLoadingOverlay,
    updateResumeButtonVisibility,
    handleCustomTypeChange,
    closePasteJsonModal,
    closeImportChoiceModal,
    resetFileNameDisplay,
    getAllQuizTakesDb,
    persistQuizHistoryState,
    persistQuizTakesDb,
    escapeHtml,
    clearActiveDeepLink
} from '../helpers.js';
import { isAppOnline, withTimeout, reportNetworkFailure, isLikelyNetworkError, LAZY_LOAD_TIMEOUT_MS } from '../networkStatus.js';
import { getActiveAuthProvider, isAnyCloudAccountSignedIn } from '../authProvider.js';
import { firebaseAdapter } from '../adapters/firebaseAdapter.js';
import { logAuditEvent } from '../auditLogger.js';
import { captureFlipPositions, playFlipAnimations } from '../helpers/uiMotion.js';

export const ALLOWED_DOCUMENT_EXTENSIONS = new Set([
    'pdf', 'docx', 'doc', 'pptx', 'ppt', 'txt', 'md', 'rtf', 'odt', 'csv', 'html'
]);

export const MAX_SINGLE_DOCUMENT_BYTES = 25 * 1024 * 1024; // 25 MB per file
export const MAX_TOTAL_DOCUMENTS_BYTES = 50 * 1024 * 1024; // 50 MB combined
export const MAX_SELECTED_DOCUMENT_COUNT = 10;
export const MAX_QUIZ_IMPORT_BYTES = 5 * 1024 * 1024; // 5 MB for quiz JSON/text import
const MAX_ZIP_ENTRY_COUNT = 600;
const MAX_ZIP_UNCOMPRESSED_BYTES = 60 * 1024 * 1024; // 60 MB uncompressed cap
const MAX_ZIP_COMPRESSION_RATIO = 120;

export function isDocumentFile(file) {
    if (!file || !file.name) return false;
    const ext = file.name.split('.').pop().toLowerCase();
    return ALLOWED_DOCUMENT_EXTENSIONS.has(ext);
}

/**
 * Verifies file header magic bytes match the claimed extension to block spoofed binaries.
 * @param {File} file
 * @returns {Promise<{ valid: boolean, reason?: string }>}
 */
export async function validateFileMagicBytes(file) {
    if (!file || typeof file.slice !== 'function') return { valid: false, reason: 'Unreadable file.' };
    const ext = String(file.name || '').split('.').pop().toLowerCase();
    const headerBuf = await file.slice(0, 4096).arrayBuffer();
    const bytes = new Uint8Array(headerBuf);
    if (bytes.length === 0) {
        return { valid: false, reason: 'File is empty.' };
    }

    const startsWithBytes = (sig) => sig.every((b, idx) => bytes[idx] === b);

    if (ext === 'pdf') {
        // %PDF-
        if (!startsWithBytes([0x25, 0x50, 0x44, 0x46, 0x2D])) {
            return { valid: false, reason: 'File does not have a valid PDF header.' };
        }
        return { valid: true };
    }

    if (ext === 'docx' || ext === 'pptx' || ext === 'odt') {
        // PK\x03\x04 or PK\x05\x06
        const isZip = startsWithBytes([0x50, 0x4B, 0x03, 0x04]) || startsWithBytes([0x50, 0x4B, 0x05, 0x06]);
        if (!isZip) {
            return { valid: false, reason: `File does not have a valid .${ext} archive signature.` };
        }
        return { valid: true };
    }

    if (ext === 'txt' || ext === 'md' || ext === 'csv' || ext === 'html' || ext === 'rtf' || ext === 'json' || ext === 'nodal') {
        const hasUtf16Bom = (bytes[0] === 0xFF && bytes[1] === 0xFE) || (bytes[0] === 0xFE && bytes[1] === 0xFF);
        if (!hasUtf16Bom) {
            for (let i = 0; i < bytes.length; i++) {
                if (bytes[i] === 0x00) {
                    return { valid: false, reason: `File contains unexpected binary data for a .${ext} file.` };
                }
            }
        }
        return { valid: true };
    }

    return { valid: true };
}

/**
 * Inspects OOXML ZIP archives (.pptx / .docx) for ZIP bombs, excessive entry counts, and zip-slip paths.
 */
export async function assertSafeZipArchive(arrayBuffer, label = 'archive') {
    if (typeof JSZip === 'undefined') return null;
    const zip = await JSZip.loadAsync(arrayBuffer);
    const entries = Object.values(zip.files || {});
    if (entries.length > MAX_ZIP_ENTRY_COUNT) {
        throw new Error(`This ${label} contains too many embedded entries (${entries.length} > ${MAX_ZIP_ENTRY_COUNT}).`);
    }

    let totalUncompressed = 0;
    let totalCompressed = 0;
    for (const entry of entries) {
        const name = String(entry?.name || '');
        if (name.startsWith('/') || name.includes('..') || name.includes('\\')) {
            throw new Error(`Unsafe archive entry path detected in ${label}.`);
        }
        const uncompressed = Number(entry?._data?.uncompressedSize);
        const compressed = Number(entry?._data?.compressedSize);
        if (Number.isFinite(uncompressed) && uncompressed > 0) {
            totalUncompressed += uncompressed;
            if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
                throw new Error(`This ${label} expands beyond the safe 60 MB limit and cannot be processed.`);
            }
        }
        if (Number.isFinite(compressed) && compressed > 0) {
            totalCompressed += compressed;
        }
    }

    if (totalCompressed > 0 && totalUncompressed > 64 * 1024) {
        const ratio = totalUncompressed / totalCompressed;
        if (ratio > MAX_ZIP_COMPRESSION_RATIO) {
            throw new Error(`Suspicious compression ratio detected in ${label}.`);
        }
    }

    return zip;
}

const {
    fileUploadInput,
    addMoreFilesInput,
    fileNameDisplay,
    statusMessage,
    fileActionsDiv,
    editQuizNameInput,
    renameContainer,
    selectedFilesContainer,
    selectedFilesList,
    clearFilesBtn,
    importQuizInput
} = elements;

// New elements queried locally to prevent overwriting your main state.js
const selectedFilesContainerLocal = document.getElementById('selected-files-container');
const selectedFilesListLocal = document.getElementById('selected-files-list');
const addMoreFilesInputLocal = document.getElementById('add-more-files-input');
const clearFilesBtnLocal = document.getElementById('clear-files-btn');

// Handle clear files button click
if (clearFilesBtnLocal) {
    clearFilesBtnLocal.addEventListener('click', async () => {
        const confirmed = await customConfirm(
            'Are you sure you want to clear the selected files? This action cannot be undone.',
            'Clear Files',
            'Clear',
            'Cancel',
            true // true makes the button red (destructive)
        );

        if (confirmed) {
            resetAppFiles();
        }
    });
}

// Delegate scrolling inside selected files container to the files list if overflowing
if (selectedFilesContainerLocal && selectedFilesListLocal) {
    selectedFilesContainerLocal.addEventListener('wheel', (e) => {
        if (selectedFilesListLocal.scrollHeight > selectedFilesListLocal.clientHeight) {
            if (e.deltaY !== 0) {
                selectedFilesListLocal.scrollTop += e.deltaY;
                e.preventDefault();
            }
        }
    }, { passive: false });
}

// Setup Drag & Drop exclusively on the homepage
export function setupHomeDragAndDrop() {
    const dragOverlay = document.getElementById('home-drag-overlay');
    let dragCounter = 0;

    function isHomePageActive() {
        return Boolean(
            elements.views?.start &&
            elements.views.start.classList.contains('active') &&
            !document.body.classList.contains('quiz-active')
        );
    }

    function hasFiles(e) {
        if (!e.dataTransfer || !e.dataTransfer.types) return false;
        return Array.from(e.dataTransfer.types).includes('Files');
    }

    window.addEventListener('dragenter', (e) => {
        if (!isHomePageActive() || !hasFiles(e)) return;
        e.preventDefault();
        dragCounter++;
        if (dragOverlay) dragOverlay.classList.add('is-drag-active');
    });

    window.addEventListener('dragover', (e) => {
        if (!isHomePageActive() || !hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        if (dragOverlay && !dragOverlay.classList.contains('is-drag-active')) {
            dragOverlay.classList.add('is-drag-active');
        }
    });

    window.addEventListener('dragleave', (e) => {
        if (!isHomePageActive()) return;
        dragCounter--;
        if (dragCounter <= 0) {
            dragCounter = 0;
            if (dragOverlay) dragOverlay.classList.remove('is-drag-active');
        }
    });

    window.addEventListener('drop', async (e) => {
        if (!isHomePageActive() || !hasFiles(e)) return;
        e.preventDefault();
        dragCounter = 0;
        if (dragOverlay) dragOverlay.classList.remove('is-drag-active');

        const files = e.dataTransfer.files;
        if (!files || files.length === 0) return;

        if (!isAppOnline()) {
            await customAlert(
                'An internet connection is required to upload documents and generate quizzes. Please reconnect and try again.',
                'Internet Connection Required',
                'OK'
            );
            return;
        }

        // Check if customize section is already open and has files
        const customizeSection = document.getElementById('customize-section');
        const isCustomizeOpen = customizeSection && !customizeSection.classList.contains('hidden');
        const isAddMore = Boolean(isCustomizeOpen && Array.isArray(state.currentFiles) && state.currentFiles.length > 0);

        await handleFileSelect({
            target: {
                files: files,
                id: isAddMore ? 'add-more-files-input' : 'file-upload-input',
                value: ''
            }
        });
    });
}

// Initialize homepage drag-and-drop
setupHomeDragAndDrop();

const STANDALONE_PAGE_NUM_RE = /^(?:[-–—•|[\]()\s]*\d{1,5}[-–—•|[\]().\s]*|(?:page|pg\.?|p\.?|slide)\s*\d{1,5}(?:\s*(?:of|\/|-)\s*\d{1,5})?|\d{1,4}\s*(?:of|\/)\s*\d{1,4})$/i;
const SPOOFED_SOURCE_DELIMITER_LINE_RE = /^\s*={2,}\s*(?:END(?:\s+OF)?\s+)?SOURCE\b.*$/i;
const INLINE_SOURCE_DELIMITER_RE = /={3,}\s*(?:END(?:\s+OF)?\s+)?SOURCE\b[^=\r\n]*={3,}/gi;

export function sanitizeSourceFileName(rawName, fallback = 'Document') {
    let cleaned = String(rawName ?? '')
        .replace(/[\u0000-\u001F\u007F-\u009F\uFEFF\r\n]+/g, ' ')
        .replace(/[<>]/g, '');
    while (cleaned.includes('===')) {
        cleaned = cleaned.replace(/={3,}/g, '');
    }
    cleaned = cleaned.replace(/\s+/g, ' ').trim().slice(0, 80).trim();
    return cleaned || fallback;
}

export function stripSpoofedSourceDelimiters(rawText) {
    if (!rawText || typeof rawText !== 'string') return '';
    return rawText
        .split(/\r?\n/)
        .filter((line) => !SPOOFED_SOURCE_DELIMITER_LINE_RE.test(line))
        .map((line) => line.replace(INLINE_SOURCE_DELIMITER_RE, '[source marker removed]'))
        .join('\n');
}

export function isStandalonePageNumberLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return true;
    return STANDALONE_PAGE_NUM_RE.test(trimmed);
}

function normalizeRunningHeaderFooterKey(line) {
    const trimmed = String(line || '').replace(/\s+/g, ' ').trim();
    if (!trimmed || trimmed.length > 140) return '';
    return trimmed
        .toLowerCase()
        .replace(/\b(?:page|pg\.?|p\.?|slide)\s*\d+(?:\s*(?:of|\/|-)\s*\d+)?\b/gi, '#')
        .replace(/\b\d{1,5}\b/g, '#')
        .replace(/\s+/g, ' ')
        .trim();
}

export function cleanSegmentedUnits(rawUnitLinesList, tagLabel = 'Page') {
    if (!Array.isArray(rawUnitLinesList) || rawUnitLinesList.length === 0) {
        return [];
    }

    const preCleanedUnits = rawUnitLinesList.map((lines) => {
        const arr = Array.isArray(lines) ? lines : String(lines || '').split(/\r?\n/);
        return arr
            .map((l) => String(l || '')
                .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFEFF]/g, '')
                .replace(INLINE_SOURCE_DELIMITER_RE, '[source marker removed]')
                .replace(/\s+/g, ' ')
                .trim())
            .filter((l) => l.length > 0 && !isStandalonePageNumberLine(l) && !SPOOFED_SOURCE_DELIMITER_LINE_RE.test(l));
    });

    const nonEmptyUnitCount = preCleanedUnits.filter((u) => u.length > 0).length;
    const repeatingTopKeys = new Set();
    const repeatingBottomKeys = new Set();

    if (nonEmptyUnitCount >= 3) {
        const topFreq = new Map();
        const bottomFreq = new Map();

        for (const unitLines of preCleanedUnits) {
            if (unitLines.length === 0) continue;
            const seenTop = new Set();
            const topWindow = Math.min(2, unitLines.length);
            for (let i = 0; i < topWindow; i++) {
                const key = normalizeRunningHeaderFooterKey(unitLines[i]);
                if (key && key.length >= 3) seenTop.add(key);
            }
            for (const key of seenTop) {
                topFreq.set(key, (topFreq.get(key) || 0) + 1);
            }

            const seenBottom = new Set();
            const bottomStart = Math.max(0, unitLines.length - 2);
            for (let i = bottomStart; i < unitLines.length; i++) {
                const key = normalizeRunningHeaderFooterKey(unitLines[i]);
                if (key && key.length >= 3) seenBottom.add(key);
            }
            for (const key of seenBottom) {
                bottomFreq.set(key, (bottomFreq.get(key) || 0) + 1);
            }
        }

        for (const [key, count] of topFreq.entries()) {
            if (count >= 2 && (count / nonEmptyUnitCount) > 0.30) {
                repeatingTopKeys.add(key);
            }
        }
        for (const [key, count] of bottomFreq.entries()) {
            if (count >= 2 && (count / nonEmptyUnitCount) > 0.30) {
                repeatingBottomKeys.add(key);
            }
        }
    }

    return preCleanedUnits.map((unitLines, idx) => {
        if (unitLines.length === 0) {
            return { unitNumber: idx + 1, tagLabel, text: '' };
        }
        let start = 0;
        let end = unitLines.length - 1;
        while (start <= end && start < 2) {
            const key = normalizeRunningHeaderFooterKey(unitLines[start]);
            if (key && repeatingTopKeys.has(key)) {
                start++;
            } else {
                break;
            }
        }
        const minBottomIdx = Math.max(start, unitLines.length - 2);
        while (end >= minBottomIdx) {
            const key = normalizeRunningHeaderFooterKey(unitLines[end]);
            if (key && repeatingBottomKeys.has(key)) {
                end--;
            } else {
                break;
            }
        }
        const kept = unitLines
            .slice(start, end + 1)
            .filter((l) => !isStandalonePageNumberLine(l));
        return {
            unitNumber: idx + 1,
            tagLabel,
            text: kept.join('\n').trim()
        };
    });
}

export function cleanPlainDocumentText(rawText) {
    if (!rawText || typeof rawText !== 'string') return '';
    const lines = rawText
        .replace(/\r\n?/g, '\n')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFEFF]/g, '')
        .split('\n');

    const cleanedLines = [];
    let blankStreak = 0;
    for (const rawLine of lines) {
        const line = rawLine.replace(/[ \t]+/g, ' ').trim();
        if (!line) {
            if (cleanedLines.length > 0 && blankStreak === 0) {
                cleanedLines.push('');
                blankStreak = 1;
            }
            continue;
        }
        if (isStandalonePageNumberLine(line) || SPOOFED_SOURCE_DELIMITER_LINE_RE.test(line)) {
            continue;
        }
        if (/^[-=_*~]{5,}$/.test(line)) {
            continue;
        }
        const safeLine = line.replace(INLINE_SOURCE_DELIMITER_RE, '[source marker removed]').trim();
        if (!safeLine) {
            continue;
        }
        blankStreak = 0;
        cleanedLines.push(safeLine);
    }

    while (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1] === '') {
        cleanedLines.pop();
    }
    return cleanedLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function cleanCrossFileBoilerplate(filePayloads = []) {
    if (!Array.isArray(filePayloads) || filePayloads.length < 2) {
        return filePayloads;
    }

    const headerFooterFreq = new Map();
    const isBoundaryTag = (line) => /^\[(?:Page|Slide)\s+\d+\]$/i.test(line);

    for (const item of filePayloads) {
        const lines = String(item?.text || '').split('\n').map((l) => l.trim()).filter(Boolean);
        const contentLines = lines.filter((l) => !isBoundaryTag(l));
        const candidateLines = [
            ...contentLines.slice(0, 6),
            ...contentLines.slice(Math.max(0, contentLines.length - 4))
        ];
        const seenInFile = new Set();
        for (const line of candidateLines) {
            if (line.length < 5 || line.length > 140 || line.endsWith('?')) continue;
            const norm = normalizeRunningHeaderFooterKey(line);
            if (norm && norm.length >= 5) {
                seenInFile.add(norm);
            }
        }
        for (const norm of seenInFile) {
            headerFooterFreq.set(norm, (headerFooterFreq.get(norm) || 0) + 1);
        }
    }

    const sharedBoilerplate = new Set();
    for (const [norm, count] of headerFooterFreq.entries()) {
        if (count >= 2) {
            sharedBoilerplate.add(norm);
        }
    }
    if (sharedBoilerplate.size === 0) {
        return filePayloads;
    }

    const emittedOnce = new Set();
    return filePayloads.map((item) => {
        const rawLines = String(item?.text || '').split('\n');
        const filtered = [];
        for (const rawLine of rawLines) {
            const trimmed = rawLine.trim();
            if (!trimmed || isBoundaryTag(trimmed)) {
                filtered.push(rawLine);
                continue;
            }
            const norm = (trimmed.length >= 5 && trimmed.length <= 140 && !trimmed.endsWith('?'))
                ? normalizeRunningHeaderFooterKey(trimmed)
                : '';
            if (norm && sharedBoilerplate.has(norm)) {
                const isCopyrightOrNotice = /\b(?:copyright|all rights reserved|confidential|do not distribute|proprietary)\b|©/i.test(trimmed);
                if (isCopyrightOrNotice || emittedOnce.has(norm)) {
                    continue;
                }
                emittedOnce.add(norm);
            }
            filtered.push(rawLine);
        }
        return {
            ...item,
            text: filtered.join('\n').replace(/\n{3,}/g, '\n\n').trim()
        };
    });
}

function extractLinesFromPdfTextItems(items = []) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const rawLines = [];
    let currentLine = [];
    let lastY = null;

    for (const item of items) {
        if (!item || typeof item.str !== 'string') continue;
        const y = Array.isArray(item.transform) && Number.isFinite(item.transform[5])
            ? item.transform[5]
            : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 2.5 && currentLine.length > 0) {
            rawLines.push(currentLine.join(' '));
            currentLine = [];
        }
        if (y !== null) {
            lastY = y;
        }
        const parts = item.str.split(/\r?\n/);
        for (let p = 0; p < parts.length; p++) {
            const chunk = parts[p].replace(/\s+/g, ' ').trim();
            if (chunk) currentLine.push(chunk);
            if (p < parts.length - 1 && currentLine.length > 0) {
                rawLines.push(currentLine.join(' '));
                currentLine = [];
            }
        }
        if (item.hasEOL && currentLine.length > 0) {
            rawLines.push(currentLine.join(' '));
            currentLine = [];
            lastY = null;
        }
    }
    if (currentLine.length > 0) {
        rawLines.push(currentLine.join(' '));
    }
    return rawLines.map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

// Helper to extract text from modern PowerPoint (.pptx) files
async function extractPptxData(arrayBuffer) {
    if (typeof JSZip === 'undefined') {
        throw new Error('PPTX parser (JSZip) is not available.');
    }
    const zip = await assertSafeZipArchive(arrayBuffer, '.pptx file');
    const slidePaths = Object.keys(zip.files).filter(name => /^ppt\/slides\/slide\d+\.xml$/i.test(name));
    
    if (slidePaths.length === 0) {
        throw new Error('No presentation slides found in this .pptx file.');
    }

    // Sort slide paths numerically (slide1, slide2, slide10...)
    slidePaths.sort((a, b) => {
        const numA = parseInt(a.match(/slide(\d+)\.xml/i)[1], 10);
        const numB = parseInt(b.match(/slide(\d+)\.xml/i)[1], 10);
        return numA - numB;
    });

    const parser = new DOMParser();
    const rawSlideLines = [];
    const slideNumbers = [];

    for (const path of slidePaths) {
        const xmlText = await zip.files[path].async('text');
        if (/<!ENTITY\s+/i.test(xmlText)) {
            throw new Error('Unsupported XML entity declaration detected in presentation slide.');
        }
        const xmlDoc = parser.parseFromString(xmlText, 'application/xml');
        const slideNum = parseInt(path.match(/slide(\d+)\.xml/i)[1], 10);
        slideNumbers.push(slideNum);

        const paraNodes = xmlDoc.getElementsByTagName('a:p');
        const lines = [];
        if (paraNodes && paraNodes.length > 0) {
            for (let p = 0; p < paraNodes.length; p++) {
                const tNodes = paraNodes[p].getElementsByTagName('a:t');
                const chunks = [];
                for (let t = 0; t < tNodes.length; t++) {
                    const val = tNodes[t].textContent?.replace(/\s+/g, ' ').trim();
                    if (val) chunks.push(val);
                }
                if (chunks.length > 0) {
                    lines.push(chunks.join(' '));
                }
            }
        } else {
            const textNodes = xmlDoc.getElementsByTagName('a:t');
            for (let i = 0; i < textNodes.length; i++) {
                const val = textNodes[i].textContent?.replace(/\s+/g, ' ').trim();
                if (val) lines.push(val);
            }
        }
        rawSlideLines.push(lines);
    }

    const cleanedSlides = cleanSegmentedUnits(rawSlideLines, 'Slide');
    const formattedSlides = [];
    for (let i = 0; i < cleanedSlides.length; i++) {
        const slideText = cleanedSlides[i].text;
        if (slideText) {
            const num = slideNumbers[i] || (i + 1);
            formattedSlides.push(`[Slide ${num}]\n${slideText}`);
        }
    }

    if (formattedSlides.length === 0) {
        throw new Error('Could not extract readable text from presentation slides.');
    }

    return {
        numSlides: slidePaths.length,
        text: formattedSlides.join('\n\n')
    };
}

async function extractTextFromPPTX(arrayBuffer) {
    const res = await extractPptxData(arrayBuffer);
    return res.text;
}

// Fallback helper for legacy binary .ppt files
async function extractTextFromPPTLegacy(file) {
    const ab = await file.arrayBuffer();
    const bytes = new Uint8Array(ab);
    let extracted = '';
    let currentWord = '';
    
    for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i];
        if ((b >= 32 && b <= 126) || b === 10 || b === 13 || b === 9) {
            currentWord += String.fromCharCode(b);
        } else {
            if (currentWord.trim().length >= 4) {
                extracted += currentWord.trim() + ' ';
            }
            currentWord = '';
        }
    }
    if (currentWord.trim().length >= 4) {
        extracted += currentWord.trim() + ' ';
    }
    
    const cleanText = extracted.replace(/\s+/g, ' ').trim();
    if (cleanText.length < 20) {
        throw new Error('Legacy .ppt file contains insufficient readable text. For best results, please save your presentation as .pptx or export to PDF.');
    }
    return cleanText;
}

// Fallback helper for legacy binary .doc files
async function extractTextFromDocLegacy(file) {
    const ab = await file.arrayBuffer();
    const bytes = new Uint8Array(ab);
    let extracted = '';
    let currentWord = '';
    
    for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i];
        if ((b >= 32 && b <= 126) || b === 10 || b === 13 || b === 9) {
            currentWord += String.fromCharCode(b);
        } else {
            if (currentWord.trim().length >= 3) {
                extracted += currentWord.trim() + ' ';
            }
            currentWord = '';
        }
    }
    if (currentWord.trim().length >= 3) {
        extracted += currentWord.trim() + ' ';
    }
    
    const cleanText = extracted.replace(/\s+/g, ' ').trim();
    if (cleanText.length < 20) {
        throw new Error('Legacy .doc file contains insufficient readable text. For best results, please save your document as .docx or export to PDF.');
    }
    return cleanText;
}

// In-memory text & metadata extraction caches so existing documents and page-range changes resolve in 0ms
const fileExtractionCache = new WeakMap();
const pdfPageRangeCache = new WeakMap();
const PDF_RANGE_PICKER_THRESHOLD = 15;
export const SOURCE_TEXT_CHAR_BUDGET = 168000;

/**
 * Allocates character budgets across N files using water-filling:
 * Starts with totalBudget / N per file; smaller files keep 100% and redistribute leftover budget evenly to larger files.
 */
export function computeWaterFillingBudgets(lengths = [], totalBudget = SOURCE_TEXT_CHAR_BUDGET) {
    const n = Array.isArray(lengths) ? lengths.length : 0;
    if (n === 0) return [];
    const safeLengths = lengths.map((l) => Math.max(0, Math.floor(Number(l) || 0)));
    const sum = safeLengths.reduce((acc, l) => acc + l, 0);
    if (sum <= totalBudget) {
        return [...safeLengths];
    }

    const allocations = new Array(n).fill(0);
    const settled = new Array(n).fill(false);
    let remainingBudget = Math.max(0, Math.floor(totalBudget));
    let remainingCount = n;

    while (remainingCount > 0) {
        const equalShare = Math.floor(remainingBudget / remainingCount);
        let lockedAny = false;

        for (let i = 0; i < n; i++) {
            if (!settled[i] && safeLengths[i] <= equalShare) {
                allocations[i] = safeLengths[i];
                settled[i] = true;
                remainingBudget -= safeLengths[i];
                remainingCount--;
                lockedAny = true;
            }
        }

        if (!lockedAny) {
            const baseShare = Math.floor(remainingBudget / remainingCount);
            let extra = remainingBudget - (baseShare * remainingCount);
            for (let i = 0; i < n; i++) {
                if (!settled[i]) {
                    allocations[i] = baseShare + (extra > 0 ? 1 : 0);
                    if (extra > 0) extra--;
                    settled[i] = true;
                }
            }
            break;
        }
    }

    return allocations;
}

function isLikelyHeadingLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed || trimmed.length > 100) return false;
    if (/^\[(?:Page|Slide)\s+\d+\]$/i.test(trimmed)) return true;
    if (/^(?:#{1,6}\s+|(?:chapter|section|unit|module|part|lecture|topic)\s+\w+|\d+(?:\.\d+){0,3}[\s.):-]+[A-Z])/i.test(trimmed)) {
        return true;
    }
    if (!/[.!?,;:]$/.test(trimmed) && /^[A-Z0-9][A-Za-z0-9\s,&/():–—-]{3,80}$/.test(trimmed)) {
        return true;
    }
    return false;
}

function packTextToSentenceBoundary(blockText, maxChars) {
    const clean = String(blockText || '').trim();
    if (!clean || maxChars <= 0) return '';
    if (clean.length <= maxChars) return clean;

    const lines = clean.split('\n');
    const keptPrefixLines = [];
    let bodyStartIdx = 0;
    while (bodyStartIdx < lines.length && isLikelyHeadingLine(lines[bodyStartIdx])) {
        const candidatePrefix = [...keptPrefixLines, lines[bodyStartIdx]].join('\n');
        if (candidatePrefix.length + 20 > maxChars) break;
        keptPrefixLines.push(lines[bodyStartIdx]);
        bodyStartIdx++;
    }

    const prefix = keptPrefixLines.join('\n');
    const remainingText = lines.slice(bodyStartIdx).join('\n').trim();
    const availForBody = prefix ? (maxChars - prefix.length - 1) : maxChars;
    if (availForBody <= 0 || !remainingText) {
        return prefix.slice(0, maxChars).trim();
    }

    const sentences = remainingText.split(/(?<=[.!?])\s+/);
    const chosenSentences = [];
    let usedLen = 0;
    for (const sent of sentences) {
        const s = sent.trim();
        if (!s) continue;
        const addLen = chosenSentences.length === 0 ? s.length : s.length + 1;
        if (usedLen + addLen <= availForBody) {
            chosenSentences.push(s);
            usedLen += addLen;
        } else {
            break;
        }
    }

    if (chosenSentences.length > 0) {
        const body = chosenSentences.join(' ');
        return prefix ? `${prefix}\n${body}` : body;
    }

    // Single oversized sentence fallback: slice cleanly at last word boundary
    const slice = remainingText.slice(0, availForBody);
    const lastSpace = slice.lastIndexOf(' ');
    const wordSafe = (lastSpace > Math.floor(availForBody * 0.6) ? slice.slice(0, lastSpace) : slice).trim();
    return prefix ? (wordSafe ? `${prefix}\n${wordSafe}` : prefix) : wordSafe;
}

/**
 * Applies stratified section/page-band sampling across start, middle, and end
 * preserving headings and complete paragraphs/sentences rather than truncating the tail.
 */
export function stratifiedSampleText(rawText, budgetChars) {
    const text = String(rawText || '').trim();
    const budget = Math.max(0, Math.floor(Number(budgetChars) || 0));
    if (!text || budget <= 0) return '';
    if (text.length <= budget) return text;

    const hasPageOrSlideMarkers = /\[(?:Page|Slide)\s+\d+\]/i.test(text);
    const units = hasPageOrSlideMarkers
        ? text.split(/\n*(?=\[(?:Page|Slide)\s+\d+\])/i).map((u) => u.trim()).filter(Boolean)
        : text.split(/\n{2,}/).map((u) => u.trim()).filter(Boolean);

    if (units.length <= 1) {
        // Fallback for a giant single-paragraph document: sample start, middle, and end bands by sentence
        const bandCount = budget >= 9000 ? 5 : 3;
        const sep = '\n\n[...]\n\n';
        const usableBudget = Math.max(120, budget - (sep.length * (bandCount - 1)));
        const perBand = Math.floor(usableBudget / bandCount);
        const slices = [];
        for (let b = 0; b < bandCount; b++) {
            const maxStart = Math.max(0, text.length - perBand);
            const rawStart = bandCount === 1 ? 0 : Math.round((b / (bandCount - 1)) * maxStart);
            let sliceStart = rawStart;
            if (b > 0) {
                const nextSent = text.indexOf('. ', rawStart);
                if (nextSent !== -1 && nextSent - rawStart < Math.floor(perBand * 0.35)) {
                    sliceStart = nextSent + 2;
                } else {
                    const nextSpace = text.indexOf(' ', rawStart);
                    if (nextSpace !== -1 && nextSpace - rawStart < 80) sliceStart = nextSpace + 1;
                }
            }
            const windowText = text.slice(sliceStart, sliceStart + perBand + 300);
            const packed = packTextToSentenceBoundary(windowText, perBand);
            if (packed) slices.push(packed);
        }
        return slices.join(sep).slice(0, budget).trim();
    }

    const desiredBands = Math.min(units.length, Math.min(10, Math.max(3, Math.floor(budget / 6000))));
    const sep = '\n\n[...]\n\n';
    const totalSepOverhead = sep.length * Math.max(0, desiredBands - 1);
    let remainingPool = Math.max(120, budget - totalSepOverhead);

    const sampledBands = [];
    let lastConsumedUnitIdx = -1;

    for (let b = 0; b < desiredBands; b++) {
        const bandsLeft = desiredBands - b;
        const bandAllowance = Math.floor(remainingPool / bandsLeft);
        if (bandAllowance <= 20) break;

        let anchorIdx;
        let maxUnitIdx = units.length - 1;

        if (b === 0) {
            anchorIdx = 0;
            maxUnitIdx = Math.max(0, Math.floor(units.length / desiredBands) - 1);
        } else if (b === desiredBands - 1) {
            // Walk backwards from the end so the final band always captures the closing section/pages
            let backIdx = units.length - 1;
            let accChars = 0;
            const minAllowedIdx = lastConsumedUnitIdx + 1;
            while (backIdx > minAllowedIdx) {
                const nextLen = units[backIdx].length + (accChars > 0 ? 2 : 0);
                if (accChars + nextLen > bandAllowance && accChars > 0) {
                    backIdx++;
                    break;
                }
                accChars += nextLen;
                if (accChars >= bandAllowance) break;
                backIdx--;
            }
            anchorIdx = Math.max(minAllowedIdx, Math.min(backIdx, units.length - 1));
            maxUnitIdx = units.length - 1;
        } else {
            const centerIdx = Math.round((b / (desiredBands - 1)) * Math.max(0, units.length - 2));
            anchorIdx = Math.max(lastConsumedUnitIdx + 1, centerIdx);
            maxUnitIdx = Math.max(anchorIdx, Math.floor(((b + 1) * units.length) / desiredBands));
        }

        if (anchorIdx >= units.length) break;

        const bandParts = [];
        let bandUsed = 0;

        for (let uIdx = anchorIdx; uIdx <= maxUnitIdx && uIdx < units.length; uIdx++) {
            const unit = units[uIdx];
            const joinCost = bandParts.length === 0 ? 0 : 2;
            const avail = bandAllowance - bandUsed - joinCost;
            if (avail <= 30) break;

            if (unit.length <= avail) {
                bandParts.push(unit);
                bandUsed += joinCost + unit.length;
                lastConsumedUnitIdx = uIdx;
            } else {
                // Pack complete paragraphs/sentences within this unit preserving its page tag & headings
                const paragraphs = unit.split(/\n{2,}/);
                const packedParas = [];
                let pUsed = 0;
                for (const para of paragraphs) {
                    const pJoin = packedParas.length === 0 ? 0 : 2;
                    const pAvail = avail - pUsed - pJoin;
                    if (pAvail <= 25) break;
                    if (para.length <= pAvail) {
                        packedParas.push(para);
                        pUsed += pJoin + para.length;
                    } else {
                        const partial = packTextToSentenceBoundary(para, pAvail);
                        if (partial) {
                            packedParas.push(partial);
                            pUsed += pJoin + partial.length;
                        }
                        break;
                    }
                }
                if (packedParas.length > 0) {
                    const joinedUnit = packedParas.join('\n\n');
                    bandParts.push(joinedUnit);
                    bandUsed += joinCost + joinedUnit.length;
                    lastConsumedUnitIdx = uIdx;
                }
                break;
            }
        }

        if (bandParts.length > 0) {
            const bandStr = bandParts.join('\n\n');
            sampledBands.push(bandStr);
            remainingPool = Math.max(0, remainingPool - bandStr.length);
        }
    }

    return sampledBands.join(sep).slice(0, budget).trim();
}

function formatCharCountCompact(chars) {
    const n = Math.max(0, Math.round(Number(chars) || 0));
    if (n < 1000) return `${n}`;
    if (n < 10000) {
        const oneDec = (Math.round((n / 1000) * 10) / 10).toFixed(1).replace(/\.0$/, '');
        return `${oneDec}k`;
    }
    return `${Math.round(n / 1000)}k`;
}

function formatSourceRangeDescriptor(entry) {
    if (entry.ext === 'pdf' && entry.numPages) {
        const start = entry.range?.start || 1;
        const end = entry.range?.end || entry.numPages;
        if (start === 1 && end === entry.numPages) {
            return entry.numPages === 1 ? 'Page 1' : `Pages 1–${entry.numPages}`;
        }
        return start === end
            ? `Page ${start} of ${entry.numPages}`
            : `Pages ${start}–${end} of ${entry.numPages}`;
    }
    if (entry.ext === 'pptx' && entry.numSlides) {
        return entry.numSlides === 1 ? 'Slide 1' : `Slides 1–${entry.numSlides}`;
    }
    return 'All Sections';
}

function updateSelectedFilesBudgetStatusUI(summary) {
    const listEl = selectedFilesListLocal || document.getElementById('selected-files-list');
    let statusEl = document.getElementById('selected-files-budget-status');

    if (!summary || !summary.fileCount) {
        if (statusEl) {
            statusEl.textContent = '';
            statusEl.classList.add('hidden');
        }
        return;
    }

    if (!statusEl && listEl && listEl.parentElement) {
        statusEl = document.createElement('div');
        statusEl.id = 'selected-files-budget-status';
        listEl.insertAdjacentElement('afterend', statusEl);
    }
    if (!statusEl) return;

    const usedLabel = formatCharCountCompact(summary.includedChars);
    const maxLabel = formatCharCountCompact(SOURCE_TEXT_CHAR_BUDGET);
    let message = '';

    if (summary.condensedCount === 0) {
        message = `${summary.fileCount} ${summary.fileCount === 1 ? 'file' : 'files'} • ${usedLabel} / ${maxLabel} chars (100% full text)`;
        statusEl.className = 'mt-2 pt-1.5 border-t border-gray-700/50 text-[11px] text-emerald-300/90 leading-snug';
    } else if (summary.fileCount > 1) {
        const condensedDesc = summary.condensedCount === 1 && summary.condensedPdfCount === 1
            ? '1 large PDF condensed evenly'
            : `${summary.condensedCount} large ${summary.condensedCount === 1 ? 'file' : 'files'} condensed evenly`;
        const hint = summary.hasLargePdf
            ? '; use Page Range to focus on specific chapters'
            : ' across start, middle & end';
        message = `Balanced across ${summary.fileCount} files (${usedLabel} / ${maxLabel} chars) — ${condensedDesc}${hint}`;
        statusEl.className = 'mt-2 pt-1.5 border-t border-gray-700/50 text-[11px] text-amber-300/90 leading-snug';
    } else {
        const singleDesc = summary.condensedPdfCount === 1
            ? 'large PDF condensed evenly; use Page Range to focus on specific chapters'
            : 'large document condensed evenly across start, middle & end';
        message = `1 file • ${usedLabel} / ${maxLabel} chars — ${singleDesc}`;
        statusEl.className = 'mt-2 pt-1.5 border-t border-gray-700/50 text-[11px] text-amber-300/90 leading-snug';
    }

    statusEl.textContent = message;
}

export function getPdfFileMetadata(file) {
    if (!file) return null;
    const entry = fileExtractionCache.get(file);
    if (!entry || entry.ext !== 'pdf') return null;
    const range = pdfPageRangeCache.get(file) || { start: 1, end: entry.numPages };
    return {
        numPages: entry.numPages,
        startPage: range.start,
        endPage: range.end
    };
}

function buildPdfRangeText(entry, startPage, endPage) {
    const start = Math.max(1, Math.min(entry.numPages, startPage || 1));
    const end = Math.max(start, Math.min(entry.numPages, endPage || entry.numPages));
    const chunks = [];
    for (let p = start; p <= end; p++) {
        const pageObj = entry.pages[p - 1];
        if (pageObj && pageObj.text) {
            chunks.push(`[Page ${p}]\n${pageObj.text}`);
        }
    }
    return chunks.join('\n\n');
}

async function extractFileRecord(file) {
    if (fileExtractionCache.has(file)) {
        const cached = fileExtractionCache.get(file);
        if (cached.ext === 'pdf') {
            const range = pdfPageRangeCache.get(file) || { start: 1, end: cached.numPages };
            return {
                ...cached,
                range,
                activeText: buildPdfRangeText(cached, range.start, range.end)
            };
        }
        return cached;
    }

    const ext = file.name.split('.').pop().toLowerCase();

    if (ext === 'pdf') {
        const ab = await file.arrayBuffer();
        const pdfLib = (typeof window !== 'undefined' && window.pdfjsLib)
            ? window.pdfjsLib
            : (typeof pdfjsLib !== 'undefined' ? pdfjsLib : null);
        if (!pdfLib) {
            throw new Error('PDF parser is not available.');
        }
        const pdf = await pdfLib.getDocument({ data: ab, isEvalSupported: false }).promise;
        const numPages = Math.max(1, Number(pdf.numPages) || 1);
        const rawPagesLines = [];
        for (let i = 1; i <= numPages; i++) {
            const page = await pdf.getPage(i);
            const tc = await page.getTextContent();
            rawPagesLines.push(extractLinesFromPdfTextItems(tc?.items || []));
        }
        const cleanedPages = cleanSegmentedUnits(rawPagesLines, 'Page');
        const defaultRange = pdfPageRangeCache.get(file) || { start: 1, end: numPages };
        const clampedRange = {
            start: Math.max(1, Math.min(numPages, defaultRange.start)),
            end: Math.max(1, Math.min(numPages, defaultRange.end))
        };
        if (clampedRange.end < clampedRange.start) clampedRange.end = clampedRange.start;
        pdfPageRangeCache.set(file, clampedRange);

        const record = {
            ext: 'pdf',
            numPages,
            pages: cleanedPages
        };
        fileExtractionCache.set(file, record);
        return {
            ...record,
            range: clampedRange,
            activeText: buildPdfRangeText(record, clampedRange.start, clampedRange.end)
        };
    }

    let txt = '';
    let numSlides = null;
    if (['txt','md','html','js','css','py','java','c','cpp','cs','php','rb','go','rs','swift','kt','xml','json','rtf','odt','csv'].includes(ext)) {
        txt = cleanPlainDocumentText(await file.text());
    } else if (ext === 'docx') {
        const ab = await file.arrayBuffer();
        await assertSafeZipArchive(ab, '.docx file');
        const res = await mammoth.extractRawText({ arrayBuffer: ab });
        txt = cleanPlainDocumentText(res.value);
    } else if (ext === 'pptx') {
        const ab = await file.arrayBuffer();
        const pptxRes = await extractPptxData(ab);
        txt = pptxRes.text;
        numSlides = pptxRes.numSlides;
    } else if (ext === 'ppt') {
        txt = cleanPlainDocumentText(await extractTextFromPPTLegacy(file));
    } else if (ext === 'doc') {
        txt = cleanPlainDocumentText(await extractTextFromDocLegacy(file));
    } else {
        txt = cleanPlainDocumentText(await file.text());
    }

    const record = {
        ext,
        numPages: null,
        numSlides,
        activeText: txt
    };
    fileExtractionCache.set(file, record);
    return record;
}

async function extractTextFromFile(file) {
    const record = await extractFileRecord(file);
    return record.activeText || '';
}

async function rebuildAllSelectedFilesContent(customCharBudget = SOURCE_TEXT_CHAR_BUDGET) {
    if (!Array.isArray(state.currentFiles) || state.currentFiles.length === 0) {
        state.fileContent = '';
        state.fileHash = '';
        state.sourceBudgetSummary = null;
        updateSelectedFilesBudgetStatusUI(null);
        return;
    }

    const extractedPayloads = [];
    for (const file of state.currentFiles) {
        const rec = await extractFileRecord(file);
        extractedPayloads.push({
            file,
            name: sanitizeSourceFileName(file.name),
            ext: rec.ext,
            numPages: rec.numPages,
            numSlides: rec.numSlides || null,
            range: rec.range || null,
            text: stripSpoofedSourceDelimiters((rec.activeText || '').trim()).trim()
        });
    }

    const crossCleaned = cleanCrossFileBoilerplate(extractedPayloads);
    const totalFiles = crossCleaned.length;
    const rawLengths = crossCleaned.map((e) => e.text.length);
    const rawSum = rawLengths.reduce((acc, n) => acc + n, 0);

    if (rawSum < 10) {
        throw new Error('Not enough text extracted from the selected documents or page range.');
    }

    const multiSourceDirective = totalFiles > 1
        ? `[MULTI-SOURCE COVERAGE DIRECTIVE: ${totalFiles} sources are provided below. Distribute quiz questions evenly across ALL ${totalFiles} sources and avoid repeating overlapping concepts.]\n\n`
        : '';

    // Estimate delimiter framing overhead so final state.fileContent stays <= customCharBudget (168,000 chars)
    const rangeLabels = crossCleaned.map((e) => formatSourceRangeDescriptor(e));
    const estimatedDelimiterOverhead = multiSourceDirective.length + crossCleaned.reduce((acc, e, idx) => {
        const headerSample = `=== SOURCE ${idx + 1} OF ${totalFiles}: ${e.name} (${rangeLabels[idx]}, Condensed) ===\n\n\n`;
        return acc + headerSample.length;
    }, 0);

    const fitsFullWithinTotalBudget = (rawSum + estimatedDelimiterOverhead) <= customCharBudget;
    const effectiveContentBudget = fitsFullWithinTotalBudget
        ? rawSum
        : Math.max(1000, customCharBudget - estimatedDelimiterOverhead);

    const allocatedBudgets = fitsFullWithinTotalBudget
        ? [...rawLengths]
        : computeWaterFillingBudgets(rawLengths, effectiveContentBudget);

    let condensedCount = 0;
    let condensedPdfCount = 0;
    let hasLargePdf = false;
    let includedTextChars = 0;
    const wrappedSections = [];

    for (let i = 0; i < totalFiles; i++) {
        const entry = crossCleaned[i];
        if (entry.ext === 'pdf' && (entry.numPages || 0) > PDF_RANGE_PICKER_THRESHOLD) {
            hasLargePdf = true;
        }
        const alloc = allocatedBudgets[i];
        const isCondensed = entry.text.length > alloc;
        const finalBody = isCondensed
            ? stratifiedSampleText(entry.text, alloc)
            : entry.text;

        if (isCondensed) {
            condensedCount++;
            if (entry.ext === 'pdf') condensedPdfCount++;
        }
        includedTextChars += finalBody.length;

        const statusTag = isCondensed ? 'Condensed' : 'Full';
        const delimiterHeader = `=== SOURCE ${i + 1} OF ${totalFiles}: ${entry.name} (${rangeLabels[i]}, ${statusTag}) ===`;
        wrappedSections.push(`${delimiterHeader}\n${finalBody}`);
    }

    const combinedText = `${multiSourceDirective}${wrappedSections.join('\n\n')}`;

    state.fileContent = combinedText;
    state.fileHash = CryptoJS.SHA256(state.fileContent).toString();
    state.sourceBudgetSummary = {
        fileCount: totalFiles,
        rawChars: rawSum,
        includedChars: fitsFullWithinTotalBudget ? rawSum : Math.min(customCharBudget, combinedText.length),
        budgetChars: customCharBudget,
        condensedCount,
        condensedPdfCount,
        hasLargePdf
    };
    updateSelectedFilesBudgetStatusUI(state.sourceBudgetSummary);
}

async function handlePdfPageRangeChange(event) {
    const input = event.currentTarget || event.target;
    const fileIndex = parseInt(input?.getAttribute('data-file-index'), 10);
    const file = state.currentFiles?.[fileIndex];
    if (!file) return;

    const cached = fileExtractionCache.get(file);
    if (!cached || cached.ext !== 'pdf') return;

    const listEl = selectedFilesListLocal || document.getElementById('selected-files-list');
    const rowEl = listEl?.querySelector(`[data-pdf-range-row="${fileIndex}"]`);
    const startInput = rowEl?.querySelector('.pdf-page-start-input');
    const endInput = rowEl?.querySelector('.pdf-page-end-input');
    if (!startInput || !endInput) return;

    const maxP = cached.numPages;
    let startVal = parseInt(startInput.value, 10);
    let endVal = parseInt(endInput.value, 10);
    if (!Number.isFinite(startVal)) startVal = 1;
    if (!Number.isFinite(endVal)) endVal = maxP;

    startVal = Math.max(1, Math.min(maxP, startVal));
    endVal = Math.max(1, Math.min(maxP, endVal));

    if (input.classList.contains('pdf-page-start-input') && startVal > endVal) {
        endVal = startVal;
    } else if (input.classList.contains('pdf-page-end-input') && endVal < startVal) {
        startVal = endVal;
    }

    startInput.value = String(startVal);
    endInput.value = String(endVal);

    const prev = pdfPageRangeCache.get(file);
    if (prev && prev.start === startVal && prev.end === endVal) {
        return;
    }
    pdfPageRangeCache.set(file, { start: startVal, end: endVal });

    try {
        await rebuildAllSelectedFilesContent();
        validateAllInputs();
    } catch (err) {
        showToast(`Page range error: ${err.message}`, 3500, 'warning');
    }
}

// Render the selected files list with full original filenames, responsive text wrapping, inline PDF page range pickers, and delete buttons
export function renderSelectedFilesList() {
    const listEl = selectedFilesListLocal || document.getElementById('selected-files-list');
    if (!listEl) return;
    if (!state.currentFiles || state.currentFiles.length === 0) {
        listEl.innerHTML = '';
        return;
    }
    listEl.innerHTML = state.currentFiles
        .map((f, idx) => {
            const safeName = escapeHtml(sanitizeSourceFileName(f.name));
            const pdfMeta = getPdfFileMetadata(f);
            const showRangePicker = Boolean(pdfMeta && pdfMeta.numPages > PDF_RANGE_PICKER_THRESHOLD);
            const rangeHtml = showRangePicker
                ? `<div class="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-gray-400" data-pdf-range-row="${idx}">
                        <span class="text-gray-400 font-medium">Pages:</span>
                        <input type="number" class="pdf-page-start-input w-14 bg-gray-700 border border-gray-600 rounded px-1.5 py-0.5 text-white text-[11px] text-center focus:outline-none focus:ring-1 focus:ring-blue-500" data-file-index="${idx}" min="1" max="${pdfMeta.numPages}" value="${pdfMeta.startPage}" aria-label="Start page for ${safeName}">
                        <span class="text-gray-500">–</span>
                        <input type="number" class="pdf-page-end-input w-14 bg-gray-700 border border-gray-600 rounded px-1.5 py-0.5 text-white text-[11px] text-center focus:outline-none focus:ring-1 focus:ring-blue-500" data-file-index="${idx}" min="1" max="${pdfMeta.numPages}" value="${pdfMeta.endPage}" aria-label="End page for ${safeName}">
                        <span class="text-gray-500">of ${pdfMeta.numPages}</span>
                   </div>`
                : '';
            return `<li class="file-reorder-item flex items-start gap-2 group w-full min-w-0 py-1.5 border-b border-gray-700/40 last:border-b-0" draggable="true" data-file-index="${idx}" data-flip-key="file-${idx}-${safeName}">
                <button type="button" class="file-reorder-handle text-gray-500 hover:text-gray-300 cursor-grab flex-shrink-0 leading-none mt-1 text-sm" data-file-index="${idx}" aria-label="Reorder ${safeName}. Use arrow keys to move up or down." title="Drag to reorder">⠇</button>
                <button class="delete-file-btn text-red-400 hover:text-red-300 font-bold text-lg transition flex-shrink-0 leading-none mt-0.5" data-file-index="${idx}" title="Delete this file">×</button>
                <div class="min-w-0 flex-1 py-0.5">
                    <span class="text-gray-300 text-xs break-words whitespace-normal block leading-relaxed" title="${safeName}">• ${safeName}</span>
                    ${rangeHtml}
                </div>
            </li>`;
        })
        .join('');
    
    // Attach delete handlers
    listEl.querySelectorAll('.delete-file-btn').forEach(btn => {
        btn.addEventListener('click', handleDeleteFile);
    });

    // Attach inline PDF page range picker handlers
    listEl.querySelectorAll('.pdf-page-start-input, .pdf-page-end-input').forEach((inp) => {
        inp.addEventListener('change', handlePdfPageRangeChange);
        inp.addEventListener('click', (e) => e.stopPropagation());
    });

    // Drag-and-drop + keyboard reordering of the document queue
    wireFileReorder(listEl);

    updateSelectedFilesBudgetStatusUI(state.sourceBudgetSummary || null);
    
    // Hide file-actions div when documents are selected
    fileActionsDiv?.classList.add('hidden');
}

function moveSelectedFile(listEl, from, to, focusHandle = false) {
    if (from === to || from < 0 || to < 0 || from >= state.currentFiles.length || to >= state.currentFiles.length) return;
    const prev = captureFlipPositions(listEl, '[data-flip-key]');
    const [moved] = state.currentFiles.splice(from, 1);
    state.currentFiles.splice(to, 0, moved);
    renderSelectedFilesList();
    playFlipAnimations(listEl, '[data-flip-key]', prev);
    if (focusHandle) listEl.querySelector(`.file-reorder-handle[data-file-index="${to}"]`)?.focus();
    rebuildAllSelectedFilesContent().then(() => validateAllInputs()).catch(() => {});
}

function wireFileReorder(listEl) {
    let dragFrom = -1;
    listEl.querySelectorAll('.file-reorder-item').forEach((li) => {
        li.addEventListener('dragstart', (e) => {
            dragFrom = Number(li.dataset.fileIndex);
            li.classList.add('is-dragging');
            if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', String(dragFrom));
            }
        });
        li.addEventListener('dragend', () => {
            dragFrom = -1;
            listEl.querySelectorAll('.is-dragging, .is-drag-over').forEach((n) => n.classList.remove('is-dragging', 'is-drag-over'));
        });
        li.addEventListener('dragover', (e) => {
            if (dragFrom < 0) return; // external file drags are handled by the homepage overlay
            e.preventDefault();
            e.stopPropagation();
            li.classList.add('is-drag-over');
        });
        li.addEventListener('dragleave', () => li.classList.remove('is-drag-over'));
        li.addEventListener('drop', (e) => {
            if (dragFrom < 0) return;
            e.preventDefault();
            e.stopPropagation();
            const to = Number(li.dataset.fileIndex);
            const from = dragFrom;
            dragFrom = -1;
            moveSelectedFile(listEl, from, to);
        });
    });
    listEl.querySelectorAll('.file-reorder-handle').forEach((h) => {
        h.addEventListener('click', (e) => e.stopPropagation());
        h.addEventListener('keydown', (e) => {
            const i = Number(h.dataset.fileIndex);
            if (e.key === 'ArrowUp') { e.preventDefault(); moveSelectedFile(listEl, i, i - 1, true); }
            else if (e.key === 'ArrowDown') { e.preventDefault(); moveSelectedFile(listEl, i, i + 1, true); }
        });
    });
}

// Handle file deletion with confirmation
async function handleDeleteFile(event) {
    event.stopPropagation();
    const fileIndex = parseInt(event.target.getAttribute('data-file-index'), 10);
    const fileName = sanitizeSourceFileName(state.currentFiles[fileIndex]?.name, 'this file');
    
    const confirmed = await customConfirm(`Remove "${fileName}" from the list?`);
    if (!confirmed) return;
    
    // Remove the file from currentFiles
    state.currentFiles.splice(fileIndex, 1);
    
    // If no files left, reset the UI
    if (state.currentFiles.length === 0) {
        resetAppFiles();
        showToast('All documents removed.', 2000, 'neutral');
        return;
    }
    
    // Re-render the list
    renderSelectedFilesList();
    
    // Update file content by re-processing remaining files
    showLoadingOverlay('Updating Documents...', `Re-processing ${state.currentFiles.length} remaining document(s)...`);
    state.fileContent = '';
    state.fileHash = '';
    validateAllInputs();
    
    // Re-process all remaining files using fast memory cache
    try {
        await rebuildAllSelectedFilesContent();
        renderSelectedFilesList();
        
        // Update header display
        if (fileNameDisplay) {
            fileNameDisplay.textContent = state.currentFiles.length === 1
                ? sanitizeSourceFileName(state.currentFiles[0].name)
                : `${state.currentFiles.length} Documents Selected`;
        }

        // Keep Quiz Name input empty unless the user manually typed one so blank triggers AI title generation
        if (!editQuizNameInput?.value?.trim()) {
            state.currentFileName = '';
        }
        validateAllInputs();
        hideLoadingOverlay();
        showToast(`"${fileName}" removed.`, 2000, 'neutral');
    } catch (err) {
        console.error('File processing error:', err);
        hideLoadingOverlay();
        showToast(`Error: ${err.message}`, 4000, 'error');
        state.fileContent = '';
    }
}

export async function handleFileSelect(event) {
    const fileNameDisplay = document.getElementById('file-name');

    const files = event.target?.files;
    if (!files || files.length === 0) {
        return;
    }

    if (!isAppOnline()) {
        if (event.target) event.target.value = '';
        await customAlert(
            'An internet connection is required to upload documents and generate quizzes. Please reconnect and try again.',
            'Internet Connection Required',
            'OK'
        );
        return;
    }

    const rawFiles = Array.from(files);
    const invalidFiles = rawFiles.filter(f => !isDocumentFile(f));
    if (invalidFiles.length > 0) {
        const invalidNames = invalidFiles.map(f => sanitizeSourceFileName(f.name)).join(', ');
        showToast(`Only document files are allowed (.pdf, .docx, .doc, .pptx, .ppt, .txt, .md, .rtf, .odt, .csv, .html). Skipped: ${invalidNames}`, 4500, 'warning');
    }

    const extValidFiles = rawFiles.filter(f => isDocumentFile(f));
    if (extValidFiles.length === 0) {
        if (event.target) event.target.value = '';
        return;
    }

    const isAddMore = event.target?.id === 'add-more-files-input';
    const existingFiles = isAddMore && Array.isArray(state.currentFiles) ? state.currentFiles : [];
    const existingBytes = existingFiles.reduce((sum, f) => sum + (Number(f?.size) || 0), 0);

    const validFiles = [];
    const rejectedReasons = [];
    let runningBytes = existingBytes;

    for (const f of extValidFiles) {
        const safeName = sanitizeSourceFileName(f.name);
        if (existingFiles.length + validFiles.length >= MAX_SELECTED_DOCUMENT_COUNT) {
            rejectedReasons.push(`${safeName} (max ${MAX_SELECTED_DOCUMENT_COUNT} documents allowed)`);
            continue;
        }
        if (f.size > MAX_SINGLE_DOCUMENT_BYTES) {
            rejectedReasons.push(`${safeName} (exceeds 25 MB limit)`);
            continue;
        }
        if (runningBytes + f.size > MAX_TOTAL_DOCUMENTS_BYTES) {
            rejectedReasons.push(`${safeName} (exceeds 50 MB total upload limit)`);
            continue;
        }
        const magicCheck = await validateFileMagicBytes(f).catch(() => ({ valid: false, reason: 'Unreadable file.' }));
        if (!magicCheck.valid) {
            rejectedReasons.push(`${safeName} (${magicCheck.reason || 'invalid file format'})`);
            continue;
        }
        runningBytes += f.size;
        validFiles.push(f);
    }

    if (rejectedReasons.length > 0) {
        showToast(`Skipped invalid or oversized file(s): ${rejectedReasons.join('; ')}`, 5500, 'warning');
    }
    if (validFiles.length === 0) {
        if (event.target) event.target.value = '';
        return;
    }

    if (!isAddMore) {
        resetAdvancedOptions();
    }

    showLoadingOverlay(
        'Processing Documents...',
        isAddMore ? 'Extracting and appending additional documents...' : 'Extracting text and analyzing documents...'
    );

    try {
        const newFiles = validFiles;

        // If clicking "Add More", append new files to existing files (prevent duplicate entries)
        if (isAddMore && Array.isArray(state.currentFiles) && state.currentFiles.length > 0) {
            const filesToAppend = newFiles.filter(nf => 
                !state.currentFiles.some(ef => ef.name === nf.name && ef.size === nf.size && ef.lastModified === nf.lastModified)
            );
            state.currentFiles = [...state.currentFiles, ...filesToAppend];
        } else {
            state.currentFiles = newFiles;
        }

        await rebuildAllSelectedFilesContent();
        
        // Keep Quiz Name input empty unless the user manually typed one so blank triggers AI title generation
        const existingCustomName = editQuizNameInput?.value?.trim() || '';
        state.currentFileName = existingCustomName;

        if (fileNameDisplay) {
            const displayHeaderName = state.currentFiles.length === 1 
                ? sanitizeSourceFileName(state.currentFiles[0].name)
                : `${state.currentFiles.length} Documents Selected`;
            fileNameDisplay.textContent = displayHeaderName;
        }

        if (selectedFilesContainerLocal) selectedFilesContainerLocal.classList.remove('hidden');
        if (renameContainer) renameContainer.classList.remove('hidden');
        const customizeSection = document.getElementById('customize-section');
        const customizeContent = document.getElementById('customize-content');
        if (customizeSection) customizeSection.classList.remove('hidden');
        if (customizeContent) customizeContent.classList.remove('hidden');
        elements.cancelCustomizeBtn?.classList.remove('hidden');
        updateResumeButtonVisibility();
        setHistoryVisibility(false);

        // Ensure quiz configuration selectors are visible and clean for new generation
        document.getElementById('quiz-custom-summary-banner')?.remove();
        document.getElementById('quiz-type-group')?.classList.remove('hidden');
        document.getElementById('ui-mode-group')?.classList.remove('hidden');
        document.getElementById('question-count-group')?.classList.remove('hidden');
        document.getElementById('difficulty-group')?.classList.remove('hidden');
        handleCustomTypeChange();

        renderSelectedFilesList();

        // Reset input value so selecting the same document again can fire change
        if (event.target) event.target.value = '';
        
        // Ensure generate button unlocks context properly
        const generateBtn = document.getElementById('generate-quiz-btn');
        if (generateBtn) generateBtn.disabled = false;

        validateAllInputs();
        pushSubState('#customize');

        hideLoadingOverlay();
        showToast(isAddMore ? 'Additional documents added successfully!' : 'Documents processed successfully!', 3000, 'success');

    } catch (err) {
        console.error("Document analysis break:", err);
        hideLoadingOverlay();
        showToast(`Error: ${err.message || 'Failed to read document scope'}`, 4000, 'error');
    }
}

export function resetAppFiles() {
    clearSubState('#customize');
    state.fileContent = '';
    state.fileHash = '';
    state.currentFileName = '';
    state.currentFiles = [];
    state.sourceBudgetSummary = null;
    updateSelectedFilesBudgetStatusUI(null);
    if (fileUploadInput) fileUploadInput.value = '';
    if (addMoreFilesInputLocal) addMoreFilesInputLocal.value = '';
    resetFileNameDisplay();
    if (statusMessage) {
        statusMessage.textContent = '';
        statusMessage.className = 'hidden text-center text-gray-400 mt-4 text-sm h-5 break-words max-w-full';
    }
    renameContainer?.classList.add('hidden');
    selectedFilesContainerLocal?.classList.add('hidden');
    if (elements.selectedFilesContainer) elements.selectedFilesContainer.classList.add('hidden');
    document.getElementById('selected-files-container')?.classList.add('hidden');
    if (selectedFilesListLocal) selectedFilesListLocal.innerHTML = '';
    if (elements.selectedFilesList) elements.selectedFilesList.innerHTML = '';
    fileActionsDiv?.classList.remove('hidden');
    elements.cancelCustomizeBtn?.classList.add('hidden');
    setHistoryVisibility(true);
    document.getElementById('customize-section')?.classList.add('hidden');
    document.getElementById('customize-content')?.classList.add('hidden');
    resetAdvancedOptions();
    validateAllInputs();
    window.history.replaceState({ view: 'start' }, '', '#home');
    updateResumeButtonVisibility();
}

export async function handleQuizImport(event, _ageVerifiedBypass = false) {

    const file = event.target.files[0];
    if (!file) return;

    if (!_ageVerifiedBypass) {
        const { requireAgeVerification } = await import('../helpers/compliance.js');
        const allowed = await requireAgeVerification('import_quiz', () => handleQuizImport(event, true));
        if (!allowed) return;
        return;
    }

    const lowerName = file.name.toLowerCase();
    const isValidExt = lowerName.endsWith('.json') || lowerName.endsWith('.txt') || lowerName.endsWith('.nodal');
    if (!isValidExt) {
        showToast('Requires .json, .txt, or .nodal quiz file', 3500, 'error');
        return;
    }
    if (file.size > MAX_QUIZ_IMPORT_BYTES) {
        showToast('Quiz import file exceeds the 5 MB size limit. Export a smaller file and try again.', 4500, 'error');
        if (event.target) event.target.value = '';
        return;
    }
    const importMagicCheck = await validateFileMagicBytes(file).catch(() => ({ valid: false, reason: 'Unable to inspect file.' }));
    if (!importMagicCheck.valid) {
        showToast(`Invalid quiz file: ${importMagicCheck.reason || 'File format check failed.'}`, 4500, 'error');
        if (event.target) event.target.value = '';
        return;
    }

    showLoadingOverlay('Importing Quiz...', `Reading "${file.name}"...`);

    const reader = new FileReader();
    reader.onload = async (e) => {
        try {
            const rawContent = e.target.result;
            const { data } = decryptImportedQuizText(rawContent);
            if (!data?.questions?.length || !data.questions.every(q => q?.question && (q.answer !== undefined && q.answer !== null && q.answer !== ''))) {
                throw new Error('Invalid quiz structure.');
            }

            // Normalize questions and boolean answers
            const normalizedQuestions = data.questions.map(q => {
                let answer = q.answer;
                if (typeof answer === 'boolean') {
                    answer = answer ? 'True' : 'False';
                } else if (typeof answer === 'string') {
                    answer = answer.trim();
                }

                let type = q.type || 'multiple-choice';
                let options = Array.isArray(q.options) ? [...q.options] : [];

                if (type === 'true-or-false' || type === 'tf' || (options.length === 2 && options.every(o => typeof o === 'string' && ['true', 'false'].includes(o.trim().toLowerCase())))) {
                    type = 'true-or-false';
                    options = ['True', 'False'];
                }

                return {
                    ...q,
                    type,
                    options,
                    answer,
                    explanation: q.explanation || ''
                };
            });

            // Normalize config time and counts
            const config = { ...data.config };
            if (config.isTimed && config.totalTime) {
                if (config.totalTime <= 120) {
                    config.totalTime = config.totalTime * 60;
                }
            }

            if (config.tf === undefined) {
                const tfQuestionsCount = normalizedQuestions.filter(q => 
                    q.type === 'true-or-false' || 
                    (Array.isArray(q.options) && q.options.length === 2 && q.options.every(o => typeof o === 'string' && ['true', 'false'].includes(o.trim().toLowerCase())))
                ).length;
                config.tf = tfQuestionsCount;
                if (config.mc !== undefined && config.mc >= config.tf && config.tf > 0) {
                    config.mc = config.mc - config.tf;
                }
            }

            const importedId = data.quizId || (typeof CryptoJS !== 'undefined' && CryptoJS.SHA256 
                ? CryptoJS.SHA256(JSON.stringify(normalizedQuestions) + JSON.stringify(config) + (data.fileName || file.name)).toString()
                : `quiz_${Date.now()}`);
            
            if (state.quizHistory[importedId]) {
                hideLoadingOverlay();
                const importAnyway = await customConfirm(
                    'A similar quiz already exists in your history. Do you want to import it anyway? (This will overwrite the existing one)',
                    'Duplicate Detected',
                    'Overwrite & Import',
                    'Cancel'
                );
                
                if (!importAnyway) {
                    importQuizInput.value = '';
                    statusMessage.textContent = 'Import cancelled.';
                    statusMessage.className = 'text-center text-gray-400 mt-4 text-sm h-5';
                    return;
                }
                showLoadingOverlay('Importing Quiz...', `Saving "${file.name}"...`);
            }

            state.questions = normalizedQuestions;
            if (!config.uiMode) {
                config.uiMode = document.querySelector('input[name="ui_mode"]:checked')?.value || 'modern';
            }
            state.currentQuizConfig = config;
            const rawImportedName = data.fileName || file.name || 'Imported Quiz';
            state.currentFileName = rawImportedName.length > 250 ? rawImportedName.slice(0, 250) : rawImportedName;
            state.currentQuizKey = importedId;
            state.isTimedQuiz = state.currentQuizConfig.isTimed || false;
            state.totalQuizTime = state.currentQuizConfig.totalTime || 0;
            state.isAttemptLimited = state.currentQuizConfig.isAttemptLimited || false;
            state.maxAttempts = state.currentQuizConfig.maxAttempts || 3;

            const { saveQuizToDB, refreshHistory, closeAiPromptModal, closePasteJsonModal, closeImportChoiceModal, syncHistoryWithCloud, openImportedQuizModal, ensureStorageCacheAllowed, checkStorageQuota, showQuotaReachedModal } = await import('../helpers.js');
            if (!(await ensureStorageCacheAllowed('import and save this quiz'))) {
                hideLoadingOverlay();
                importQuizInput.value = '';
                return;
            }
            const importQuota = checkStorageQuota({
                questions: state.questions,
                fileName: state.currentFileName,
                config: state.currentQuizConfig,
                timestamp: Date.now()
            }, state.currentQuizKey);
            if (!importQuota.allowed) {
                hideLoadingOverlay();
                importQuizInput.value = '';
                await showQuotaReachedModal('storage', importQuota);
                return;
            }
            if (typeof closeAiPromptModal === 'function') closeAiPromptModal(true);
            if (typeof closePasteJsonModal === 'function') closePasteJsonModal(true);
            if (typeof closeImportChoiceModal === 'function') closeImportChoiceModal(true);

            const savedOk = saveQuizToDB(state.currentQuizKey, { questions: state.questions, fileName: state.currentFileName, config: state.currentQuizConfig });
            if (!savedOk) {
                hideLoadingOverlay();
                importQuizInput.value = '';
                return;
            }

            // Restore takes and statistics if bundled in the imported JSON
            if (Array.isArray(data.takes) && data.takes.length > 0) {
                const allTakes = { ...(getAllQuizTakesDb() || {}) };
                const existing = Array.isArray(allTakes[state.currentQuizKey]) ? allTakes[state.currentQuizKey] : [];
                const merged = [...existing];
                data.takes.forEach(newTake => {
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
                merged.sort((a, b) => (a.completedAt || a.timestamp || 0) - (b.completedAt || b.timestamp || 0));
                merged.forEach((t, idx) => { t.takeNumber = idx + 1; });
                allTakes[state.currentQuizKey] = merged;
                persistQuizTakesDb(allTakes);
            }
            if (isAnyCloudAccountSignedIn() && isAppOnline()) {
                try {
                    await syncHistoryWithCloud(false);
                } catch (syncErr) {
                    console.warn("Import sync warning:", syncErr);
                }
            }
            refreshHistory();

            hideLoadingOverlay();
            showToast(`Imported "${state.currentFileName}" successfully!`, 3000, 'success');
            logAuditEvent('quiz_imported', {
                source: 'file',
                fileName: state.currentFileName,
                questionCount: state.questions.length,
                takesCount: Array.isArray(data.takes) ? data.takes.length : 0
            }, { targetId: state.currentQuizKey }).catch(() => {});
            if (statusMessage) {
                statusMessage.textContent = '';
                statusMessage.classList.add('hidden');
            }
            if (state.pendingHostAfterCreate) {
                state.pendingHostAfterCreate = false;
                showView('live-hub');
                const { openHostLiveSetup } = await import('../liveMultiplayer.js');
                await openHostLiveSetup(state.currentQuizKey);
            } else {
                showView('start', false);
                openImportedQuizModal(state.currentQuizKey);
            }
        } catch (err) {
            console.error('Import Err:', err);
            hideLoadingOverlay();
            showView('start', false);
            statusMessage.textContent = `Import Err: ${err.message}`;
            statusMessage.className = 'text-center text-red-400 mt-4 text-sm h-5';
            showToast(`Import failed: ${err.message}`, 4000, 'error');
        } finally {
            importQuizInput.value = '';
        }
    };
    reader.onerror = () => {
        hideLoadingOverlay();
        showView('start', false);
        statusMessage.textContent = 'Read file error.';
        statusMessage.className = 'text-center text-red-400 mt-4 text-sm h-5';
        showToast('Failed to read quiz file.', 3000, 'error');
        importQuizInput.value = '';
    };
    reader.readAsText(file);
}

export async function importQuizFromText(rawText, _ageVerifiedBypass = false) {

    if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
        showToast('Please paste valid quiz JSON text.', 3000, 'warning');
        return false;
    }

    if (!_ageVerifiedBypass) {
        const { requireAgeVerification } = await import('../helpers/compliance.js');
        let result = false;
        const allowed = await requireAgeVerification('import_quiz', async () => {
            result = await importQuizFromText(rawText, true);
        });
        return allowed ? result : false;
    }

    showLoadingOverlay('Importing Quiz...', 'Parsing pasted quiz JSON text...');

    try {
        let data = null;
        try {
            const decResult = decryptImportedQuizText(rawText);
            data = decResult.data;
        } catch (decErr) {
            const { cleanAndParseQuizJson } = await import('../aiService.js');
            data = cleanAndParseQuizJson(rawText, 'Pasted Quiz');
        }
        
        if (!data?.questions?.length) {
            throw new Error('No valid questions found in pasted JSON.');
        }

        // Check if raw text also had takes
        let takes = Array.isArray(data.takes) ? data.takes : [];
        if (!takes.length) {
            try {
                let cleaned = rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
                const firstBrace = cleaned.indexOf('{');
                const lastBrace = cleaned.lastIndexOf('}');
                if (firstBrace !== -1 && lastBrace > firstBrace) {
                    const parsedObj = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
                    if (Array.isArray(parsedObj?.takes)) {
                        takes = parsedObj.takes;
                    }
                }
            } catch (e) {}
        }

        const normalizedQuestions = (data.questions || []).map(q => {
            let answer = q.answer;
            if (typeof answer === 'boolean') {
                answer = answer ? 'True' : 'False';
            } else if (typeof answer === 'string') {
                answer = answer.trim();
            }

            let type = (q.type || 'multiple-choice').toString().trim().toLowerCase();
            let options = Array.isArray(q.options) ? [...q.options] : [];

            if (type === 'true-or-false' || type === 'tf' || (options.length === 2 && options.every(o => typeof o === 'string' && ['true', 'false'].includes(o.trim().toLowerCase())))) {
                type = 'true-or-false';
                options = ['True', 'False'];
            }

            return {
                ...q,
                type,
                options,
                answer,
                explanation: q.explanation || ''
            };
        });
        const config = { ...data.config };
        if (config.isTimed && config.totalTime) {
            if (config.totalTime <= 120) {
                config.totalTime = config.totalTime * 60;
            }
        }

        if (config.tf === undefined) {
            const tfQuestionsCount = normalizedQuestions.filter(q => 
                q.type === 'true-or-false' || 
                (Array.isArray(q.options) && q.options.length === 2 && q.options.every(o => typeof o === 'string' && ['true', 'false'].includes(o.trim().toLowerCase())))
            ).length;
            config.tf = tfQuestionsCount;
            if (config.mc !== undefined && config.mc >= config.tf && config.tf > 0) {
                config.mc = config.mc - config.tf;
            }
        }

        const importedId = data.quizId || (typeof CryptoJS !== 'undefined' && CryptoJS.SHA256 
            ? CryptoJS.SHA256(JSON.stringify(normalizedQuestions) + JSON.stringify(config) + (data.fileName || 'Pasted Quiz')).toString()
            : `quiz_${Date.now()}`);

        if (state.quizHistory[importedId]) {
            hideLoadingOverlay();
            const importAnyway = await customConfirm(
                'A similar quiz already exists in your history. Do you want to import it anyway? (This will overwrite the existing one)',
                'Duplicate Detected',
                'Overwrite & Import',
                'Cancel'
            );
            
            if (!importAnyway) {
                statusMessage.textContent = 'Import cancelled.';
                statusMessage.className = 'text-center text-gray-400 mt-4 text-sm h-5';
                return false;
            }
            showLoadingOverlay('Importing Quiz...', 'Saving quiz to history...');
        }

        state.questions = normalizedQuestions;
        if (!config.uiMode) {
            config.uiMode = document.querySelector('input[name="ui_mode"]:checked')?.value || 'modern';
        }
        state.currentQuizConfig = config;
        const rawImportedName = data.fileName || 'Pasted Quiz';
        state.currentFileName = rawImportedName.length > 250 ? rawImportedName.slice(0, 250) : rawImportedName;
        state.currentQuizKey = importedId;
        state.isTimedQuiz = state.currentQuizConfig.isTimed || false;
        state.totalQuizTime = state.currentQuizConfig.totalTime || 0;
        state.isAttemptLimited = state.currentQuizConfig.isAttemptLimited || false;
        state.maxAttempts = state.currentQuizConfig.maxAttempts || 3;

        const { saveQuizToDB, refreshHistory, closeAiPromptModal, closePasteJsonModal, closeImportChoiceModal, syncHistoryWithCloud, openImportedQuizModal, ensureStorageCacheAllowed, checkStorageQuota, showQuotaReachedModal } = await import('../helpers.js');
        if (!(await ensureStorageCacheAllowed('import and save this quiz'))) {
            hideLoadingOverlay();
            return false;
        }
        const pasteQuota = checkStorageQuota({
            questions: state.questions,
            fileName: state.currentFileName,
            config: state.currentQuizConfig,
            timestamp: Date.now()
        }, state.currentQuizKey);
        if (!pasteQuota.allowed) {
            hideLoadingOverlay();
            await showQuotaReachedModal('storage', pasteQuota);
            return false;
        }
        if (typeof closeAiPromptModal === 'function') closeAiPromptModal(true);
        if (typeof closePasteJsonModal === 'function') closePasteJsonModal(true);
        if (typeof closeImportChoiceModal === 'function') closeImportChoiceModal(true);

        const savedOk = saveQuizToDB(state.currentQuizKey, { questions: state.questions, fileName: state.currentFileName, config: state.currentQuizConfig });
        if (!savedOk) {
            hideLoadingOverlay();
            return false;
        }

        if (Array.isArray(takes) && takes.length > 0) {
            const allTakes = { ...(getAllQuizTakesDb() || {}) };
            const existing = Array.isArray(allTakes[state.currentQuizKey]) ? allTakes[state.currentQuizKey] : [];
            const merged = [...existing];
            takes.forEach(newTake => {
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
            merged.sort((a, b) => (a.completedAt || a.timestamp || 0) - (b.completedAt || b.timestamp || 0));
            merged.forEach((t, idx) => { t.takeNumber = idx + 1; });
            allTakes[state.currentQuizKey] = merged;
            persistQuizTakesDb(allTakes);
        }

        if (isAnyCloudAccountSignedIn() && isAppOnline()) {
            try {
                await syncHistoryWithCloud(false);
            } catch (syncErr) {
                console.warn("Import sync warning:", syncErr);
            }
        }
        refreshHistory();

        hideLoadingOverlay();
        showToast(`Imported "${state.currentFileName}" successfully!`, 3000, 'success');
        logAuditEvent('quiz_imported', {
            source: 'paste',
            fileName: state.currentFileName,
            questionCount: state.questions.length,
            takesCount: Array.isArray(takes) ? takes.length : 0
        }, { targetId: state.currentQuizKey }).catch(() => {});
        if (statusMessage) {
            statusMessage.textContent = '';
            statusMessage.classList.add('hidden');
        }
        if (state.pendingHostAfterCreate) {
            state.pendingHostAfterCreate = false;
            showView('live-hub');
            const { openHostLiveSetup } = await import('../liveMultiplayer.js');
            await openHostLiveSetup(state.currentQuizKey);
        } else {
            showView('start', false);
            openImportedQuizModal(state.currentQuizKey);
        }
        return true;
    } catch (err) {
        console.error('Text Import Err:', err);
        hideLoadingOverlay();
        showView('start', false);
        statusMessage.textContent = `Import Err: ${err.message}`;
        statusMessage.className = 'text-center text-red-400 mt-4 text-sm h-5';
        showToast(`Import failed: ${err.message}`, 4000, 'error');
        return false;
    }
}

export async function resumeQuiz(savedData) {
    state.questions = savedData.questions;
    state.currentQuizConfig = { ...savedData.config };
    if (state.currentQuizConfig.manualReveal !== undefined) {
        if (state.currentQuizConfig.showAnswersInSummaryOnly === undefined) {
            state.currentQuizConfig.showAnswersInSummaryOnly = !!state.currentQuizConfig.manualReveal;
        }
        delete state.currentQuizConfig.manualReveal;
    }
    state.currentQuizKey = savedData.key;
    state.currentFileName = savedData.fileName;
    state.score = savedData.score;
    state.userAnswers = savedData.answers;
    state.shuffledIndices = savedData.shuffledIndices;
    state.shuffledOptionsMap = savedData.shuffledOptionsMap || {};
    state.isTimedQuiz = state.currentQuizConfig.isTimed || false;
    state.totalQuizTime = state.currentQuizConfig.totalTime || 0;
    state.isAttemptLimited = state.currentQuizConfig.isAttemptLimited || false;
    state.maxAttempts = state.currentQuizConfig.maxAttempts || 3;
    state.currentAttempts = savedData.currentAttempts || 0;
    state.currentShuffledIndexPos = savedData.shuffledIndexPos || 0;
    state.answeredOriginalIndices = new Set(savedData.answeredIndices || []);
    state.skippedOriginalIndices = new Set(savedData.skippedIndices || []);
    state.currentSkippedItemIndex = savedData.skippedIndexPos || 0;
    state.inSkippedRound = savedData.inSkippedRound || false;
    state.currentSkippedArray = state.inSkippedRound ? Array.from(state.skippedOriginalIndices) : [];
    
    state.currentQuestionIndex = savedData.currentQuestionIndex !== undefined ? savedData.currentQuestionIndex : (savedData.shuffledIndexPos || 0);
    state.isReviewingUnanswered = savedData.isReviewingUnanswered || false;
    
    state.isQuizCompleted = false;
    showView('quiz');
    const isSummaryOnly = !!state.currentQuizConfig?.showAnswersInSummaryOnly;
    if (elements.muteSoundBtn) {
        elements.muteSoundBtn.classList.toggle('hidden', isSummaryOnly);
    }
    if (isSummaryOnly && elements.modernScoreStats) {
        elements.modernScoreStats.classList.add('hidden');
        elements.modernScoreStats.classList.remove('flex');
    }
    const { updateAttemptDisplay, displayNextQuestion, displayCurrentQuestion, startQuizTimer, stopQuizTimer } = await import('./quizExecution.js');
    updateAttemptDisplay();
    if (state.currentQuizConfig?.uiMode !== 'classic') {
        displayCurrentQuestion();
    } else {
        displayNextQuestion();
    }
    if (state.isTimedQuiz) {
        const resumeTime = savedData.timeRemaining !== undefined ? savedData.timeRemaining : state.totalQuizTime;
        startQuizTimer(resumeTime);
    } else {
        stopQuizTimer();
    }
}

export async function loadSharedQuiz(shareRef, forcedSource = 'auto', _ageVerifiedBypass = false) {

    if (!_ageVerifiedBypass) {
        const { requireAgeVerification } = await import('../helpers/compliance.js');
        await requireAgeVerification('open_shared_quiz', () => loadSharedQuiz(shareRef, forcedSource, true));
        return;
    }

    try {
        const {
            findExactQuizForSharedLink,
            extractShareId,
            openSharedQuizModal,
            customAlert,
            refreshHistory,
            syncHistoryWithCloud
        } = await import('../helpers.js');

        const trimmedRef = typeof shareRef === 'string' ? shareRef.trim() : '';
        const isUrl = /^https?:\/\//i.test(trimmedRef);
        const source = forcedSource !== 'auto' ? forcedSource : (isUrl ? 'legacy' : 'firebase');
        const shareId = source === 'firebase' ? trimmedRef : extractShareId(trimmedRef);
        const normalizedRefUrl = source === 'firebase'
            ? `${window.location.origin}${window.location.pathname}?s=${encodeURIComponent(shareId)}`
            : trimmedRef;

        // 1. Early local check: Check if user already has this exact quiz saved in history
        const earlyExact = findExactQuizForSharedLink(shareId, normalizedRefUrl);

        if (!isAppOnline()) {
            if (earlyExact) {
                // Offline, but the user has already saved this quiz in their account!
                state.pendingSharedQuiz = {
                    questions: earlyExact.quiz.questions,
                    config: earlyExact.quiz.config,
                    fileName: earlyExact.quiz.fileName || 'Shared Quiz',
                    shareId: shareId,
                    shareUrl: normalizedRefUrl,
                    existingKey: earlyExact.key,
                    existingQuiz: earlyExact.quiz,
                    isAlreadySaved: true
                };
                openSharedQuizModal();
                return;
            } else {
                clearActiveDeepLink();
                showToast('You are offline or unable to reach servers. Cannot load new shared quizzes.', 4000, 'warning');
                return;
            }
        }

        showLoadingOverlay('Opening Shared Quiz...', 'Retrieving quiz data from cloud...');

        // 2. Cross-compatible fetch from Firebase Firestore
        let data = null;
        try {
            if (source === 'firebase') {
                data = await withTimeout(firebaseAdapter.getSharedQuiz(shareId), LAZY_LOAD_TIMEOUT_MS, 'firebase', { reportFailure: true });
                if (!data) throw new Error('Link is invalid or has been removed.');
            } else {
                throw new Error('Legacy shared links are no longer supported.');
            }
        } catch (fetchErr) {
            const isNetErr = isLikelyNetworkError(fetchErr) || !isAppOnline();
            if (isNetErr && source === 'firebase') {
                reportNetworkFailure('firebase', 'shared_quiz_fetch_failed');
            }
            hideLoadingOverlay();
            clearActiveDeepLink();
            if (isNetErr) {
                await customAlert(
                    'Unable to reach servers in time. Switched to Offline Mode — please reconnect and open the link again.',
                    'Offline Mode',
                    'OK'
                );
            } else {
                await customAlert('The link you opened is either incorrect or expired.', 'Link Expired or Invalid', 'OK');
            }
            return;
        }

        // 3. Expiration Validation Logic & Decommissioning
        if (data.expiryTimestamp && Date.now() > data.expiryTimestamp) {
            const effectiveShareId = data.shareId || shareId;

            if (source === 'firebase') {
                if (getActiveAuthProvider() === 'firebase' && state.currentUser?.uid && data.ownerUid === state.currentUser.uid) {
                    await firebaseAdapter.deleteSharedQuiz(effectiveShareId).catch(() => {});
                }
            }


            // Decommission locally if present in current user's history
            const localMatch = earlyExact || findExactQuizForSharedLink(effectiveShareId, normalizedRefUrl);
            if (localMatch && localMatch.quiz && localMatch.quiz.share?.isShared) {
                localMatch.quiz.share = { isShared: false };
                localMatch.quiz.timestamp = Date.now();
                try {
                    persistQuizHistoryState();
                } catch (storageErr) {
                    console.warn('[Share] Failed to update local storage on expired link:', storageErr);
                }
                refreshHistory();
                if (isAnyCloudAccountSignedIn() && isAppOnline()) {
                    syncHistoryWithCloud().catch(() => {});
                }
            }

            hideLoadingOverlay();
            clearActiveDeepLink();
            await customAlert('The link you opened is either incorrect or expired.', 'Link Expired or Invalid', 'OK');
            return;
        }

        if (!data || !data.q || !data.c) {
            hideLoadingOverlay();
            clearActiveDeepLink();
            await customAlert('The link you opened is either incorrect or expired.', 'Link Expired or Invalid', 'OK');
            return;
        }

        const effectiveShareId = data.shareId || shareId;

        // 4. Check if this shared quiz is already saved in the user's account (strict exact match)
        const exactMatch = earlyExact || findExactQuizForSharedLink(effectiveShareId, normalizedRefUrl);

        // 5. Stage the shared quiz for user action modal selection
        state.pendingSharedQuiz = {
            questions: data.q,
            config: data.c,
            fileName: data.n || 'Shared Quiz',
            shareId: effectiveShareId,
            shareUrl: normalizedRefUrl,
            existingKey: exactMatch ? exactMatch.key : null,
            existingQuiz: exactMatch ? exactMatch.quiz : null,
            isAlreadySaved: !!exactMatch
        };

        hideLoadingOverlay();

        // 6. Open the shared quiz 3-option choice modal
        openSharedQuizModal();
        logAuditEvent('share_link_opened', {
            fileName: data.n || 'Shared Quiz',
            shareId: effectiveShareId,
            alreadySaved: Boolean(exactMatch)
        }, { targetId: effectiveShareId }).catch(() => {});

    } catch (e) {
        console.error('Shared Link Error:', e);
        hideLoadingOverlay();
        clearActiveDeepLink();
        const { customAlert } = await import('../helpers.js');
        await customAlert('The link you opened is either incorrect or expired.', 'Link Expired or Invalid', 'OK');
        if (elements.statusMessage) {
            elements.statusMessage.textContent = '';
            elements.statusMessage.classList.add('hidden');
        }
    }
}
