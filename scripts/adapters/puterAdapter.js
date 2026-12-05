// scripts/adapters/puterAdapter.js
// Transitional adapter wrapping legacy Puter browser APIs (puter.auth, puter.fs, puter.kv).

import { constants } from '../state.js';

function getPuterSdk() {
    return (typeof window !== 'undefined' && window.puter) ? window.puter : (typeof puter !== 'undefined' ? puter : null);
}

function getBlobText(res) {
    if (typeof res === 'string') return Promise.resolve(res);
    if (res && typeof res.text === 'function') return res.text();
    return Promise.resolve(res ? JSON.stringify(res) : '');
}

export const puterAdapter = {
    provider: 'puter',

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
