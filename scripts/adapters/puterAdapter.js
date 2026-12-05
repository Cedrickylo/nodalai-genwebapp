// scripts/adapters/puterAdapter.js
// Transitional adapter wrapping legacy Puter browser APIs (puter.auth, puter.fs, puter.kv).

import { constants } from '../state.js';
import { decryptQuizData, NODAL_STORAGE_AES_KEY } from '../quiz/quizCrypto.js';
import { withTimeout } from '../networkStatus.js';

const KNOWN_NODAL_PUTER_FS_FILES = [
    'nodal_quiz_sync_v4.json',
    'nodal_quiz_sync_backup.json',
    'nodal_quiz_sync_v3.json',
    'nodal_quiz_sync_v2.json',
    'nodal_quiz_sync_v1.json',
    'nodal_quiz_sync.json'
];

const KNOWN_NODAL_PUTER_KV_KEYS = [
    constants.CLOUD_SYNC_KEY,
    'puter_quiz_sync_v3',
    'puter_quiz_sync_v2',
    'puter_quiz_sync_v1',
    'puter_quiz_sync',
    constants.GENERATION_LOG_CLOUD_KEY,
    'custom_display_name',
    'nodal_age_consent_v1',
    'nodal_cookie_consent_v1'
];

function getPuterSdk() {
    return (typeof window !== 'undefined' && window.puter) ? window.puter : (typeof puter !== 'undefined' ? puter : null);
}

function getBlobText(res) {
    if (typeof res === 'string') return Promise.resolve(res);
    if (res && typeof res.text === 'function') return res.text();
    return Promise.resolve(res ? JSON.stringify(res) : '');
}

function extractBaseName(nameOrPath) {
    return String(nameOrPath || '').split(/[\\/]/).pop().trim();
}

export function isNodalPuterFileName(fileName) {
    const baseName = extractBaseName(fileName);
    if (!baseName) return false;
    if (KNOWN_NODAL_PUTER_FS_FILES.includes(baseName)) return true;
    return /^nodal_quiz_sync.*\.json$/i.test(baseName)
        || /^quiz-.*\.json$/i.test(baseName)
        || /^nodal_/i.test(baseName);
}

function hasNonEmptyQuizPayloadObject(parsed) {
    if (!parsed || typeof parsed !== 'object') return false;
    if (parsed._isFsPointer) return false;
    const hasContainerKeys = ('items' in parsed) || ('takes' in parsed) || ('deletedKeys' in parsed);
    if (hasContainerKeys) {
        const itemsCount = parsed.items && typeof parsed.items === 'object' ? Object.keys(parsed.items).length : 0;
        const takesCount = parsed.takes && typeof parsed.takes === 'object' ? Object.keys(parsed.takes).length : 0;
        const deletedCount = parsed.deletedKeys && typeof parsed.deletedKeys === 'object' ? Object.keys(parsed.deletedKeys).length : 0;
        return itemsCount > 0 || takesCount > 0 || deletedCount > 0;
    }
    return Array.isArray(parsed) ? parsed.length > 0 : Object.keys(parsed).length > 0;
}

export function isNonEmptyNodalKvValue(key, rawValue) {
    if (rawValue === null || rawValue === undefined) return false;
    if (typeof rawValue === 'boolean' || typeof rawValue === 'number') return true;

    if (typeof rawValue === 'string') {
        const trimmed = rawValue.trim();
        if (!trimmed) return false;

        if (trimmed.startsWith('NODAL_ENC_v1:')) {
            const decrypted = decryptQuizData(trimmed, NODAL_STORAGE_AES_KEY, null);
            if (decrypted && typeof decrypted === 'object') {
                return hasNonEmptyQuizPayloadObject(decrypted);
            }
            // Cannot prove empty (e.g. opaque encrypted data), preserve returning user safety
            return true;
        }

        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (!parsed || typeof parsed !== 'object') return Boolean(parsed);
                if (parsed._isFsPointer) return false;
                if (key === constants.GENERATION_LOG_CLOUD_KEY) {
                    if (Array.isArray(parsed.timestamps)) return parsed.timestamps.length > 0;
                    if (Array.isArray(parsed)) return parsed.length > 0;
                    return Object.keys(parsed).length > 0;
                }
                return hasNonEmptyQuizPayloadObject(parsed);
            } catch {
                return true;
            }
        }

        return trimmed.length > 0;
    }

    if (typeof rawValue === 'object') {
        if (rawValue._isFsPointer) return false;
        if (key === constants.GENERATION_LOG_CLOUD_KEY) {
            if (Array.isArray(rawValue.timestamps)) return rawValue.timestamps.length > 0;
            if (Array.isArray(rawValue)) return rawValue.length > 0;
        }
        return hasNonEmptyQuizPayloadObject(rawValue);
    }

    return false;
}

function isNotFoundError(err) {
    const msg = String(err?.message || err?.code || err?.status || err || '').toLowerCase();
    return msg.includes('404')
        || msg.includes('not found')
        || msg.includes('does not exist')
        || msg.includes('enoent')
        || msg.includes('subject_does_not_exist');
}

export async function checkExistingNodalAccountData(sdkOverride = null) {
    const sdk = sdkOverride || getPuterSdk();
    try {
        if (!sdk?.auth?.isSignedIn?.()) {
            return { hasNodalData: false, checkedSuccessfully: false, reasons: ['not_signed_in'] };
        }
    } catch {
        return { hasNodalData: false, checkedSuccessfully: false, reasons: ['not_signed_in'] };
    }

    let anyProbeSucceeded = false;
    const reasons = [];

    // 1. KV probe
    const keySet = new Set(KNOWN_NODAL_PUTER_KV_KEYS);
    if (typeof sdk.kv?.list === 'function') {
        try {
            const listed = await withTimeout(sdk.kv.list(), 4000, 'puter');
            if (Array.isArray(listed)) {
                anyProbeSucceeded = true;
                for (const entry of listed) {
                    const k = typeof entry === 'string' ? entry : entry?.key;
                    if (typeof k === 'string' && k.trim()) {
                        keySet.add(k.trim());
                    }
                }
            }
        } catch {
            // Fall through to individual known-key gets
        }
    }

    if (typeof sdk.kv?.get === 'function') {
        const keys = Array.from(keySet);
        const kvResults = await Promise.allSettled(
            keys.map((key) => withTimeout(sdk.kv.get(key), 4000, 'puter'))
        );
        kvResults.forEach((res, idx) => {
            const key = keys[idx];
            if (res.status === 'fulfilled') {
                anyProbeSucceeded = true;
                if (isNonEmptyNodalKvValue(key, res.value)) {
                    reasons.push(`kv:${key}`);
                }
            } else if (isNotFoundError(res.reason)) {
                anyProbeSucceeded = true;
            }
        });
    }

    // 2. FS probe
    let readdirOk = false;
    if (typeof sdk.fs?.readdir === 'function') {
        try {
            const items = await withTimeout(sdk.fs.readdir('./'), 4500, 'puter');
            if (Array.isArray(items)) {
                readdirOk = true;
                anyProbeSucceeded = true;
                for (const item of items) {
                    if (item?.is_dir === true) continue;
                    const rawName = item?.name || item?.path || (typeof item === 'string' ? item : '');
                    const baseName = extractBaseName(rawName);
                    if (!baseName || !isNodalPuterFileName(baseName)) continue;

                    if (/^nodal_quiz_sync.*\.json$/i.test(baseName) && typeof sdk.fs.read === 'function') {
                        try {
                            const rawItem = await withTimeout(sdk.fs.read(baseName), 4000, 'puter');
                            const rawText = await getBlobText(rawItem);
                            if (isNonEmptyNodalKvValue(constants.CLOUD_SYNC_KEY, rawText)) {
                                reasons.push(`fs:${baseName}`);
                            }
                        } catch {
                            if (typeof item?.size === 'number' && item.size > 30) {
                                reasons.push(`fs:${baseName}`);
                            }
                        }
                    } else if (item?.size === undefined || item.size > 0) {
                        reasons.push(`fs:${baseName}`);
                    }
                }
            }
        } catch {
            readdirOk = false;
        }
    }

    if (!readdirOk && typeof sdk.fs?.read === 'function') {
        for (const fileName of ['nodal_quiz_sync_v4.json', 'nodal_quiz_sync_backup.json']) {
            try {
                const rawItem = await withTimeout(sdk.fs.read(fileName), 4000, 'puter');
                anyProbeSucceeded = true;
                const rawText = await getBlobText(rawItem);
                if (isNonEmptyNodalKvValue(constants.CLOUD_SYNC_KEY, rawText)) {
                    reasons.push(`fs:${fileName}`);
                }
            } catch (readErr) {
                if (isNotFoundError(readErr)) {
                    anyProbeSucceeded = true;
                }
            }
        }
    }

    return {
        hasNodalData: reasons.length > 0,
        checkedSuccessfully: anyProbeSucceeded,
        reasons
    };
}

function clearClientPuterMarkers() {
    const clearStore = (store) => {
        if (!store || typeof store.length !== 'number') return;
        const toRemove = [];
        for (let i = 0; i < store.length; i++) {
            const k = store.key(i);
            if (!k) continue;
            if (k === 'nodal_cloud_encrypted_v1' || /^puter[._-]/i.test(k)) {
                toRemove.push(k);
            }
        }
        toRemove.forEach((k) => {
            try {
                store.removeItem(k);
            } catch {}
        });
    };

    try {
        if (typeof localStorage !== 'undefined') clearStore(localStorage);
    } catch {}
    try {
        if (typeof sessionStorage !== 'undefined') clearStore(sessionStorage);
    } catch {}
}

export async function clearNodalAccountAssociation(sdkOverride = null) {
    const sdk = sdkOverride || getPuterSdk();
    let isSignedIn = false;
    try {
        isSignedIn = Boolean(sdk?.auth?.isSignedIn?.());
    } catch {
        isSignedIn = false;
    }

    if (!isSignedIn) {
        clearClientPuterMarkers();
        return {
            cleared: true,
            deletedFiles: 0,
            deletedKeys: 0,
            signedOut: true,
            errors: []
        };
    }

    let deletedFiles = 0;
    let deletedKeys = 0;
    const errors = [];

    // 1. Delete all Nodal AI & JSON/backup files in app FS root
    const filesToDelete = new Set(KNOWN_NODAL_PUTER_FS_FILES);
    if (typeof sdk.fs?.readdir === 'function') {
        try {
            const items = await withTimeout(sdk.fs.readdir('./'), 5000, 'puter');
            if (Array.isArray(items)) {
                for (const item of items) {
                    if (item?.is_dir === true) continue;
                    const rawName = item?.name || item?.path || (typeof item === 'string' ? item : '');
                    const baseName = extractBaseName(rawName);
                    if (!baseName) continue;
                    if (isNodalPuterFileName(baseName) || /\.(json|nodal)$/i.test(baseName)) {
                        filesToDelete.add(baseName);
                    }
                }
            }
        } catch (err) {
            errors.push(`fs.readdir: ${err?.message || err}`);
        }
    }

    for (const fileName of filesToDelete) {
        try {
            if (typeof sdk.fs?.delete === 'function') {
                await withTimeout(sdk.fs.delete(fileName), 4000, 'puter');
                deletedFiles++;
            } else if (typeof sdk.fs?.unlink === 'function') {
                await withTimeout(sdk.fs.unlink(fileName), 4000, 'puter');
                deletedFiles++;
            }
        } catch (err) {
            if (!isNotFoundError(err)) {
                errors.push(`fs.delete(${fileName}): ${err?.message || err}`);
            }
        }
    }

    // 2. Delete all app-scoped Nodal KV records
    const keysToDelete = new Set(KNOWN_NODAL_PUTER_KV_KEYS);
    if (typeof sdk.kv?.list === 'function') {
        try {
            const listed = await withTimeout(sdk.kv.list(), 4000, 'puter');
            if (Array.isArray(listed)) {
                for (const entry of listed) {
                    const k = typeof entry === 'string' ? entry : entry?.key;
                    if (typeof k === 'string' && k.trim()) {
                        keysToDelete.add(k.trim());
                    }
                }
            }
        } catch (err) {
            errors.push(`kv.list: ${err?.message || err}`);
        }
    }

    for (const key of keysToDelete) {
        try {
            if (typeof sdk.kv?.del === 'function') {
                await withTimeout(sdk.kv.del(key), 4000, 'puter');
                deletedKeys++;
            } else if (typeof sdk.kv?.delete === 'function') {
                await withTimeout(sdk.kv.delete(key), 4000, 'puter');
                deletedKeys++;
            } else if (typeof sdk.kv?.set === 'function') {
                await withTimeout(sdk.kv.set(key, ''), 4000, 'puter');
                deletedKeys++;
            }
        } catch (err) {
            if (!isNotFoundError(err)) {
                errors.push(`kv.del(${key}): ${err?.message || err}`);
            }
        }
    }

    if (typeof sdk.kv?.flush === 'function') {
        await withTimeout(sdk.kv.flush(), 4000, 'puter').catch(() => {});
    }

    // 3. Disconnect / sign out Puter session
    try {
        if (typeof sdk.auth?.signOut === 'function') {
            await withTimeout(sdk.auth.signOut(), 4000, 'puter');
        }
    } catch (err) {
        errors.push(`auth.signOut: ${err?.message || err}`);
    }

    // 4. Clear Puter-only client markers (preserve Nodal & Firebase keys)
    clearClientPuterMarkers();

    let stillSignedIn = false;
    try {
        stillSignedIn = Boolean(sdk?.auth?.isSignedIn?.());
    } catch {
        stillSignedIn = false;
    }

    return {
        cleared: true,
        deletedFiles,
        deletedKeys,
        signedOut: !stillSignedIn,
        errors
    };
}

export const puterAdapter = {
    provider: 'puter',
    isNodalPuterFileName,
    isNonEmptyNodalKvValue,
    checkExistingNodalAccountData,
    clearNodalAccountAssociation,

    isAvailable() {
        const sdk = getPuterSdk();
        return Boolean(sdk && sdk.auth);
    },

    isSignedIn() {
        const sdk = getPuterSdk();
        try {
            return Boolean(sdk && sdk.auth && sdk.auth.isSignedIn());
        } catch {
            return false;
        }
    },

    async getCurrentUser() {
        if (!this.isSignedIn()) return null;
        const sdk = getPuterSdk();
        try {
            const raw = await sdk.auth.getUser();
            if (!raw) return null;
            return {
                uid: raw.uuid || raw.username || 'puter-user',
                email: raw.email || null,
                displayName: raw.username || 'Puter User',
                provider: 'puter',
                emailVerified: Boolean(raw.email_confirmed),
                role: 'user',
                plan: 'free',
                raw
            };
        } catch {
            return null;
        }
    },

    async signIn() {
        const sdk = getPuterSdk();
        if (!sdk?.auth?.signIn) {
            throw new Error('Puter SDK is unavailable.');
        }
        return sdk.auth.signIn();
    },

    async signOut() {
        const sdk = getPuterSdk();
        if (sdk?.auth?.signOut) {
            await sdk.auth.signOut();
        }
    },

    async readFile(fileName) {
        const sdk = getPuterSdk();
        if (!sdk?.fs?.read) return null;
        const blobOrStr = await sdk.fs.read(fileName);
        return getBlobText(blobOrStr);
    },

    async writeFile(fileName, contentString) {
        const sdk = getPuterSdk();
        if (!sdk?.fs?.write) return false;
        await sdk.fs.write(fileName, contentString, { overwrite: true, dedupe_name: false });
        return true;
    },

    async deleteFile(fileName) {
        const sdk = getPuterSdk();
        if (!sdk?.fs) return false;
        if (typeof sdk.fs.delete === 'function') {
            await sdk.fs.delete(fileName);
            return true;
        }
        if (typeof sdk.fs.unlink === 'function') {
            await sdk.fs.unlink(fileName);
            return true;
        }
        return false;
    },

    async listFiles(dir = './') {
        const sdk = getPuterSdk();
        if (!sdk?.fs?.readdir) return [];
        const items = await sdk.fs.readdir(dir);
        return Array.isArray(items) ? items : [];
    },

    async kvGet(key) {
        const sdk = getPuterSdk();
        if (!sdk?.kv?.get) return null;
        return sdk.kv.get(key);
    },

    async kvSet(key, value) {
        const sdk = getPuterSdk();
        if (!sdk?.kv?.set) return false;
        await sdk.kv.set(key, value);
        return true;
    },

    async kvDelete(key) {
        const sdk = getPuterSdk();
        if (!sdk?.kv) return false;
        if (typeof sdk.kv.del === 'function') {
            await sdk.kv.del(key);
            return true;
        }
        if (typeof sdk.kv.delete === 'function') {
            await sdk.kv.delete(key);
            return true;
        }
        if (typeof sdk.kv.set === 'function') {
            await sdk.kv.set(key, '');
            return true;
        }
        return false;
    },

    async loadUserLibrary() {
        const raw = await this.kvGet(constants.CLOUD_SYNC_KEY);
        if (!raw) return {};
        return typeof raw === 'string' ? JSON.parse(raw) : raw;
    },

    async saveQuiz(_uid, quizId, quizData) {
        const lib = await this.loadUserLibrary().catch(() => ({}));
        lib[quizId] = quizData;
        return this.kvSet(constants.CLOUD_SYNC_KEY, JSON.stringify(lib));
    },

    async deleteQuiz(_uid, quizId) {
        const lib = await this.loadUserLibrary().catch(() => ({}));
        if (quizId in lib) {
            delete lib[quizId];
            await this.kvSet(constants.CLOUD_SYNC_KEY, JSON.stringify(lib));
        }
        return true;
    },

    async loadMeta(_uid, docName) {
        if (docName === 'cooldown') {
            const raw = await this.kvGet(constants.GENERATION_LOG_CLOUD_KEY);
            return raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
        }
        const raw = await this.kvGet(`nodal_meta_${docName}`);
        return raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
    },

    async saveMeta(_uid, docName, data) {
        const key = docName === 'cooldown' ? constants.GENERATION_LOG_CLOUD_KEY : `nodal_meta_${docName}`;
        return this.kvSet(key, JSON.stringify(data));
    }
};
