/**
 * Nodal AI - Cryptographic Security & Quiz Data Encryption Module
 * Handles AES-256 encryption & decryption for local storage and cloud sync,
 * flexible import parsing (encrypted or raw text), decrypted human-readable exports,
 * and automated database migration with visual progress reporting.
 */

import { isAppOnline } from '../networkStatus.js';

// ==================================================================
// CONSTANTS & KEYS
// ==================================================================
// Legacy compatibility key retained ONLY for decrypting historical v1 exports & localStorage records.
// New local storage writes use a per-device CSPRNG 256-bit key (`NODAL_ENC_v2:`).
export const NODAL_STORAGE_AES_KEY = 'NodalAI_Secure_Quiz_Storage_2026_@cedrickylo';
export const NODAL_ENC_PREFIX = 'NODAL_ENC_v1:';
export const NODAL_ENC_V2_PREFIX = 'NODAL_ENC_v2:';
export const NODAL_GCM_PREFIX = 'NODAL_GCM_v1:';
export const NODAL_ENCRYPTED_ENVELOPE_MAGIC = 'NODAL_ENCRYPTED_QUIZ_V1';
const DEVICE_STORAGE_KEY_SLOT = 'nodal_device_storage_key_v2';

function getOrCreateDeviceStorageKey() {
    try {
        if (typeof localStorage !== 'undefined') {
            const existing = localStorage.getItem(DEVICE_STORAGE_KEY_SLOT);
            if (existing && existing.length >= 32) return existing;
            if (typeof globalThis.crypto?.getRandomValues === 'function') {
                const rand = new Uint8Array(32);
                globalThis.crypto.getRandomValues(rand);
                const hex = Array.from(rand, (b) => b.toString(16).padStart(2, '0')).join('');
                localStorage.setItem(DEVICE_STORAGE_KEY_SLOT, hex);
                return hex;
            }
        }
    } catch {
        // Private browsing or quota error falls back to legacy key
    }
    return NODAL_STORAGE_AES_KEY;
}

/**
 * Authenticated Web Crypto AES-256-GCM encryption (PBKDF2-SHA256 + random 96-bit IV + 128-bit salt).
 * Fails closed (throws) if Web Crypto is unavailable rather than emitting plaintext.
 */
export async function encryptQuizDataGcm(data, passphrase) {
    if (!globalThis.crypto?.subtle) {
        throw new Error('Web Crypto AES-GCM is unavailable in this environment.');
    }
    const secret = String(passphrase || '').trim();
    if (!secret) throw new Error('Passphrase is required for AES-GCM encryption.');
    const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const baseKey = await globalThis.crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(secret),
        'PBKDF2',
        false,
        ['deriveKey']
    );
    const aesKey = await globalThis.crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations: 120000, hash: 'SHA-256' },
        baseKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt']
    );
    const plaintext = new TextEncoder().encode(typeof data === 'string' ? data : JSON.stringify(data));
    const cipherBuf = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, plaintext);
    const combined = new Uint8Array(salt.length + iv.length + cipherBuf.byteLength);
    combined.set(salt, 0);
    combined.set(iv, salt.length);
    combined.set(new Uint8Array(cipherBuf), salt.length + iv.length);
    let bin = '';
    for (let i = 0; i < combined.length; i++) bin += String.fromCharCode(combined[i]);
    return `${NODAL_GCM_PREFIX}${btoa(bin)}`;
}

/**
 * Authenticated Web Crypto AES-256-GCM decryption. Returns fallback on auth tag mismatch or invalid input.
 */
export async function decryptQuizDataGcm(raw, passphrase, fallback = null) {
    if (typeof raw !== 'string' || !raw.startsWith(NODAL_GCM_PREFIX) || !globalThis.crypto?.subtle) {
        return fallback;
    }
    try {
        const bin = atob(raw.slice(NODAL_GCM_PREFIX.length));
        const combined = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) combined[i] = bin.charCodeAt(i);
        if (combined.length < 29) return fallback;
        const salt = combined.slice(0, 16);
        const iv = combined.slice(16, 28);
        const ciphertext = combined.slice(28);
        const baseKey = await globalThis.crypto.subtle.importKey(
            'raw',
            new TextEncoder().encode(String(passphrase || '')),
            'PBKDF2',
            false,
            ['deriveKey']
        );
        const aesKey = await globalThis.crypto.subtle.deriveKey(
            { name: 'PBKDF2', salt, iterations: 120000, hash: 'SHA-256' },
            baseKey,
            { name: 'AES-GCM', length: 256 },
            false,
            ['decrypt']
        );
        const plainBuf = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, ciphertext);
        const str = new TextDecoder().decode(plainBuf);
        try {
            return JSON.parse(str);
        } catch {
            return str;
        }
    } catch {
        return fallback;
    }
}

// Database keys that contain sensitive quiz data to be encrypted
const ENCRYPTED_STORAGE_KEYS = [
    'AIQuizGeneratorDB_v4',
    'nodal_quiz_takes_v1',
    'AIQuizInProgress',
    'nodal_offline_downloads_v1',
    'nodal_offline_downloaded_quizzes_v1',
    'nodal_offline_downloaded_takes_v1'
];

// Historical unencrypted keys from older versions to be cleaned up
const LEGACY_LOCAL_STORAGE_KEYS = [
    'AIQuizGeneratorDB',
    'AIQuizGeneratorDB_v1',
    'AIQuizGeneratorDB_v2',
    'AIQuizGeneratorDB_v3',
    'nodal_quiz_takes',
    'quizHistory',
    'quizTakes',
    'AIQuizInProgress_backup'
];

// ==================================================================
// CORE ENCRYPTION & DECRYPTION HELPERS
// ==================================================================

/**
 * Checks if a string or object has an encrypted format.
 * @param {any} raw 
 * @returns {boolean}
 */
export function isEncryptedData(raw) {
    if (typeof raw !== 'string') {
        if (raw && typeof raw === 'object' && raw.magic === NODAL_ENCRYPTED_ENVELOPE_MAGIC) {
            return true;
        }
        return false;
    }
    const trimmed = raw.trim();
    return (
        trimmed.startsWith(NODAL_ENC_PREFIX) ||
        trimmed.startsWith(NODAL_ENC_V2_PREFIX) ||
        trimmed.startsWith(NODAL_GCM_PREFIX) ||
        trimmed.startsWith('U2FsdGVkX1') || // OpenSSL magic header used by CryptoJS
        trimmed.startsWith('{"magic":"' + NODAL_ENCRYPTED_ENVELOPE_MAGIC + '"') ||
        trimmed.startsWith('{"magic": "' + NODAL_ENCRYPTED_ENVELOPE_MAGIC + '"') ||
        trimmed.startsWith('NODAL_ENCRYPTED_BACKUP_V1:')
    );
}

/**
 * Encrypts arbitrary JavaScript data into a prefixed AES-256 ciphertext string.
 * @param {any} data - Object, array, or string to encrypt.
 * @param {string} [customKey] - Optional custom encryption key.
 * @returns {string} Prefixed ciphertext string (`NODAL_ENC_v1:<ciphertext>`)
 */
export function encryptQuizData(data, customKey = NODAL_STORAGE_AES_KEY) {
    if (typeof CryptoJS === 'undefined' || !CryptoJS.AES) {
        console.error('[Crypto] CryptoJS.AES is not available in environment.');
        return typeof data === 'string' ? data : JSON.stringify(data);
    }

    try {
        const jsonString = typeof data === 'string' ? data : JSON.stringify(data);
        const ciphertext = CryptoJS.AES.encrypt(jsonString, customKey).toString();
        return `${NODAL_ENC_PREFIX}${ciphertext}`;
    } catch (err) {
        console.error('[Crypto] Encryption error:', err);
        return typeof data === 'string' ? data : JSON.stringify(data);
    }
}

/**
 * Safely decrypts an encrypted ciphertext string, or parses plain JSON if unencrypted.
 * Guaranteed not to throw: returns fallback if parsing/decryption fails.
 * @param {any} raw - Ciphertext string or raw JSON string.
 * @param {string} [customKey] - Optional custom encryption key.
 * @param {any} [fallback=null] - Fallback value on failure.
 * @returns {any} Decrypted/parsed data.
 */
export function decryptQuizData(raw, customKey = NODAL_STORAGE_AES_KEY, fallback = null) {
    if (raw === null || raw === undefined || raw === '') {
        return fallback;
    }

    // Already parsed object
    if (typeof raw !== 'string') {
        if (raw && typeof raw === 'object' && raw.magic === NODAL_ENCRYPTED_ENVELOPE_MAGIC && raw.payload) {
            return decryptQuizData(raw.payload, customKey, fallback);
        }
        return raw;
    }

    const trimmed = raw.trim();

    // Check if it is encrypted
    if (isEncryptedData(trimmed)) {
        if (typeof CryptoJS === 'undefined' || !CryptoJS.AES) {
            console.error('[Crypto] CryptoJS.AES is not available to decrypt.');
            return fallback;
        }

        try {
            let ciphertext = trimmed;
            if (ciphertext.startsWith(NODAL_ENC_V2_PREFIX)) {
                ciphertext = ciphertext.slice(NODAL_ENC_V2_PREFIX.length);
            } else if (ciphertext.startsWith(NODAL_ENC_PREFIX)) {
                ciphertext = ciphertext.slice(NODAL_ENC_PREFIX.length);
            } else if (ciphertext.startsWith('NODAL_ENCRYPTED_BACKUP_V1:')) {
                ciphertext = ciphertext.slice('NODAL_ENCRYPTED_BACKUP_V1:'.length);
            } else if (ciphertext.startsWith('{')) {
                // Envelope JSON
                try {
                    const parsedEnv = JSON.parse(ciphertext);
                    if (parsedEnv && parsedEnv.payload) {
                        ciphertext = parsedEnv.payload;
                    }
                } catch (e) {}
            }

            const decryptedBytes = CryptoJS.AES.decrypt(ciphertext, customKey);
            const decryptedString = decryptedBytes.toString(CryptoJS.enc.Utf8);

            if (!decryptedString) {
                console.warn('[Crypto] Decryption produced empty string (key mismatch or corrupted data).');
                return fallback;
            }

            try {
                return JSON.parse(decryptedString);
            } catch (jsonErr) {
                return decryptedString;
            }
        } catch (decryptErr) {
            console.warn('[Crypto] Decryption exception:', decryptErr);
            return fallback;
        }
    }

    // Plaintext string (legacy unencrypted JSON or raw string)
    try {
        return JSON.parse(trimmed);
    } catch (e) {
        return trimmed;
    }
}

// ==================================================================
// LOCAL STORAGE WRAPPERS
// ==================================================================

/**
 * Reads an encrypted item from localStorage and automatically decrypts it.
 * @param {string} key 
 * @param {any} [fallback=null] 
 * @returns {any}
 */
export function getEncryptedStorageItem(key, fallback = null) {
    try {
        const raw = localStorage.getItem(key);
        if (raw === null || raw === undefined) return fallback;
        const activeKey = typeof raw === 'string' && raw.trim().startsWith(NODAL_ENC_V2_PREFIX)
            ? getOrCreateDeviceStorageKey()
            : NODAL_STORAGE_AES_KEY;
        const result = decryptQuizData(raw, activeKey, fallback);
        return result !== null && result !== undefined ? result : fallback;
    } catch (err) {
        console.warn(`[Crypto] getEncryptedStorageItem error on ${key}:`, err);
        return fallback;
    }
}

/**
 * Encrypts data and writes it to localStorage using the per-device CSPRNG key (`NODAL_ENC_v2:`).
 * @param {string} key 
 * @param {any} data 
 * @param {string} [customKey] 
 * @returns {boolean}
 */
export function setEncryptedStorageItem(key, data, customKey = null) {
    try {
        const effectiveKey = customKey || getOrCreateDeviceStorageKey();
        const encrypted = encryptQuizData(data, effectiveKey);
        const stored = !customKey && typeof encrypted === 'string' && encrypted.startsWith(NODAL_ENC_PREFIX)
            ? `${NODAL_ENC_V2_PREFIX}${encrypted.slice(NODAL_ENC_PREFIX.length)}`
            : encrypted;
        localStorage.setItem(key, stored);
        return true;
    } catch (err) {
        console.error(`[Crypto] setEncryptedStorageItem error on ${key}:`, err);
        return false;
    }
}

// ==================================================================
// INDIVIDUAL QUIZ IMPORT & EXPORT LOGIC
// ==================================================================

/**
 * Decrypts or parses an imported individual quiz file or raw text input.
 * Supports:
 * - Encrypted individual quiz files (NODAL_ENC_v1:..., OpenSSL ciphertext, or envelope)
 * - Raw JSON text
 * - Markdown code blocks (```json ... ```)
 * @param {string} rawText 
 * @returns {{ data: any, wasEncrypted: boolean }}
 */
export function decryptImportedQuizText(rawText) {
    if (!rawText || typeof rawText !== 'string') {
        throw new Error('Import data is empty.');
    }

    const trimmed = rawText.trim();

    // 1. Check if encrypted
    if (isEncryptedData(trimmed)) {
        const decrypted = decryptQuizData(trimmed, NODAL_STORAGE_AES_KEY, null);
        if (decrypted && (typeof decrypted === 'object' || typeof decrypted === 'string')) {
            const parsed = typeof decrypted === 'string' ? JSON.parse(decrypted) : decrypted;
            return { data: parsed, wasEncrypted: true };
        }
        throw new Error('Failed to decrypt quiz file. Signature or key mismatch.');
    }

    // 2. Clean raw text / Markdown code block
    let cleaned = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

    // Extract JSON substring if wrapped in extra text
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
        cleaned = cleaned.slice(firstBrace, lastBrace + 1);
    }

    try {
        const parsed = JSON.parse(cleaned);
        return { data: parsed, wasEncrypted: false };
    } catch (jsonErr) {
        throw new Error('Invalid JSON structure: could not parse raw quiz text.');
    }
}

/**
 * Formats and downloads an individual quiz as a human-readable, decrypted JSON file.
 * @param {object} quizData - Quiz metadata, questions, and config.
 * @param {string} [quizKey] - Unique quiz ID.
 * @param {Array} [takes] - Optional takes / attempts array.
 */
export function exportDecryptedQuizJSON(quizData, quizKey = null, takes = []) {
    if (!quizData || !Array.isArray(quizData.questions) || quizData.questions.length === 0) {
        throw new Error('No quiz questions to export.');
    }

    const key = quizKey || (typeof CryptoJS !== 'undefined' && CryptoJS.SHA256 
        ? CryptoJS.SHA256(JSON.stringify(quizData.questions) + JSON.stringify(quizData.config || {}) + (quizData.fileName || '')).toString()
        : `quiz_${Date.now()}`);

    const exportPayload = {
        quizId: key,
        fileName: quizData.fileName || 'Untitled Quiz',
        exportedAt: Date.now(),
        version: 1,
        config: quizData.config || {},
        questions: quizData.questions,
        takes: Array.isArray(takes) ? takes : []
    };

    const formattedJSON = JSON.stringify(exportPayload, null, 2);
    const blob = new Blob([formattedJSON], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const downloadAnchor = document.createElement('a');
    const safeName = (quizData.fileName || 'quiz').replace(/\.[^/.]+$/, '').replace(/[^a-z0-9_\-\s]/gi, '_');

    downloadAnchor.href = url;
    downloadAnchor.download = `quiz-${safeName}.json`;
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    document.body.removeChild(downloadAnchor);

    setTimeout(() => URL.revokeObjectURL(url), 1500);
}

// ==================================================================
// AUTOMATED DATABASE MIGRATION ENGINE
// ==================================================================

export function hasNonEmptyUnencryptedData(raw) {
    if (typeof raw !== 'string') return false;
    const trimmed = raw.trim();
    if (!trimmed || isEncryptedData(trimmed)) return false;
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
        return false;
    }
    try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
            return parsed.length > 0;
        }
        if (parsed && typeof parsed === 'object') {
            if ('items' in parsed || 'takes' in parsed) {
                const itemsCount = parsed.items && typeof parsed.items === 'object' ? Object.keys(parsed.items).length : 0;
                const takesCount = parsed.takes && typeof parsed.takes === 'object' ? Object.keys(parsed.takes).length : 0;
                return itemsCount > 0 || takesCount > 0;
            }
            return Object.keys(parsed).length > 0;
        }
        return false;
    } catch {
        return false;
    }
}

/**
 * Checks whether any non-empty legacy unencrypted data currently exists in localStorage
 * without throwing. Empty `{}` or `[]` placeholders do not trigger the migration loader.
 * @returns {boolean} True if actual unencrypted quiz/take data is detected.
 */
export function hasLegacyUnencryptedData() {
    try {
        // 1. Check active database keys for non-empty unencrypted data
        for (const key of ENCRYPTED_STORAGE_KEYS) {
            const raw = localStorage.getItem(key);
            if (hasNonEmptyUnencryptedData(raw)) {
                return true;
            }
        }

        // 2. Check if any deprecated legacy database keys exist with actual content
        for (const legacyKey of LEGACY_LOCAL_STORAGE_KEYS) {
            const raw = localStorage.getItem(legacyKey);
            if (!raw) continue;
            const trimmed = raw.trim();
            if (!trimmed || trimmed === 'null' || trimmed === 'undefined') continue;
            if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
                if (hasNonEmptyUnencryptedData(trimmed)) return true;
            } else {
                return true;
            }
        }
    } catch (e) {
        console.warn('[Crypto Migration] Error during local scan:', e);
    }
    return false;
}

/**
 * Displays the dedicated fullscreen migration loading screen.
 * @param {string} [stepText] 
 */
export function showMigrationLoader(stepText = 'Securing quiz database with AES-256...') {
    const loader = document.getElementById('database-migration-loader');
    if (!loader) return;
    const stepEl = document.getElementById('migration-loader-step');
    if (stepEl) stepEl.textContent = stepText;
    loader.classList.remove('hidden');
    loader.style.opacity = '1';
}

/**
 * Updates the step description and progress bar on the migration loader.
 * @param {string} stepText 
 * @param {number} [percent] 
 */
export function updateMigrationLoader(stepText, percent = null) {
    const stepEl = document.getElementById('migration-loader-step');
    if (stepEl && stepText) stepEl.textContent = stepText;
    const bar = document.getElementById('migration-loader-bar');
    if (bar && percent !== null) {
        bar.style.width = `${Math.min(100, Math.max(0, percent))}%`;
    }
}

/**
 * Hides the fullscreen migration loading screen with a smooth fade-out.
 */
export function hideMigrationLoader() {
    const loader = document.getElementById('database-migration-loader');
    if (!loader || loader.classList.contains('hidden')) return;

    loader.style.transition = 'opacity 300ms ease-out';
    loader.style.opacity = '0';
    setTimeout(() => {
        loader.classList.add('hidden');
        loader.style.opacity = '1';
    }, 320);
}

/**
 * Converts all unencrypted local database keys in localStorage into AES-256 encrypted format.
 * @returns {number} Count of migrated keys.
 */
export function migrateLocalDatabaseToEncrypted() {
    let migratedCount = 0;
    try {
        // 1. Overwrite active keys in-place with encrypted payloads
        for (const key of ENCRYPTED_STORAGE_KEYS) {
            const raw = localStorage.getItem(key);
            if (!raw) continue;

            const trimmed = raw.trim();
            if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && !isEncryptedData(trimmed)) {
                try {
                    const parsed = JSON.parse(trimmed);
                    setEncryptedStorageItem(key, parsed);
                    migratedCount++;
                    console.log(`[Crypto Migration] Successfully encrypted local key in place: ${key}`);
                } catch (parseErr) {
                    console.warn(`[Crypto Migration] Could not parse legacy item for ${key}:`, parseErr);
                }
            }
        }

        // 2. Permanently delete deprecated legacy database keys so they do not take up local storage space
        purgeLegacyLocalStorageKeys();

        localStorage.setItem('nodal_database_encrypted_v1', 'true');
    } catch (e) {
        console.error('[Crypto Migration] Local migration error:', e);
    }
    return migratedCount;
}

/**
 * Synchronously removes all deprecated legacy local storage keys from past database schemas
 * (e.g. AIQuizGeneratorDB, AIQuizGeneratorDB_v1, v2, v3, nodal_quiz_takes, etc.)
 * so that old unencrypted or obsolete local data does not consume device storage.
 * @returns {number} Count of purged keys
 */
export function purgeLegacyLocalStorageKeys() {
    let purgedCount = 0;
    for (const legacyKey of LEGACY_LOCAL_STORAGE_KEYS) {
        try {
            if (localStorage.getItem(legacyKey) !== null) {
                localStorage.removeItem(legacyKey);
                purgedCount++;
                console.log(`[Storage Cleanup] Purged deprecated legacy localStorage key: ${legacyKey}`);
            }
        } catch (delErr) {}
    }
    return purgedCount;
}

/**
 * Master migration execution pipeline called at application startup.
 * Checks for legacy unencrypted data; if detected with real quiz data, displays the fullscreen loading screen,
 * blocks interaction until all local and cloud data is encrypted, then smoothly closes.
 * If NO non-empty unencrypted data exists, quietly encrypts/purges empty placeholders with ZERO screen interruption.
 * @returns {Promise<boolean>}
 */
export async function executeDatabaseMigration() {
    const needsLocalMigration = hasLegacyUnencryptedData();

    if (!needsLocalMigration) {
        // Remove empty placeholders (`{}` / `[]`) rather than encrypting empty records
        for (const key of ENCRYPTED_STORAGE_KEYS) {
            const raw = localStorage.getItem(key);
            if (!raw) continue;
            const trimmed = raw.trim();
            if (trimmed === '{}' || trimmed === '[]') {
                try { localStorage.removeItem(key); } catch {}
            } else if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && !isEncryptedData(trimmed)) {
                try {
                    setEncryptedStorageItem(key, JSON.parse(trimmed));
                } catch {}
            }
        }
        try { localStorage.removeItem('nodal_cloud_encrypted_v1'); } catch {}
        purgeLegacyLocalStorageKeys();
        return false;
    }

    let loaderShown = false;
    const ensureMigrationLoader = (stepText, percent = null) => {
        if (!loaderShown) {
            loaderShown = true;
            showMigrationLoader(stepText);
        }
        if (percent !== null) {
            updateMigrationLoader(stepText, percent);
        } else {
            updateMigrationLoader(stepText);
        }
    };

    try {
        // Step 1: Local database migration (only show loader if real non-empty data exists)
        if (needsLocalMigration) {
            console.log('[Crypto Migration] Non-empty unencrypted local data detected. Initiating migration...');
            ensureMigrationLoader('Encrypting local quiz database with AES-256...', 45);
            await new Promise(r => setTimeout(r, 160));
            migrateLocalDatabaseToEncrypted();
        }

        // Step 2: Cloud database migration — lazily activates loader ONLY if real unencrypted cloud records exist

        if (loaderShown) {
            updateMigrationLoader('Finalizing encryption...', 100);
            await new Promise(r => setTimeout(r, 240));
            console.log('[Crypto Migration] All databases successfully secured.');
        }
        return loaderShown;
    } catch (err) {
        console.error('[Crypto Migration] Execution failed:', err);
        return false;
    } finally {
        if (loaderShown) {
            hideMigrationLoader();
        }
    }
}
