import { puterAdapter } from '../adapters/puterAdapter.js';

const LEGACY_STORAGE_KEYS = [
  'savedQuizzes',
  'quizHistory',
  'nodal_quizzes',
  'nodal_history',
  'nodal_profile',
  'nodal_settings',
];

const LEGACY_IDB_NAMES = [
  'NodalDB',
  'QuizAppDB',
  'nodal-offline-db',
  'cedrickylo-nodal-db',
];

class QuizMigration {
  /**
   * Collects all quizzes, takes/history, and profile settings from:
   * 1. Incoming Netlify migration URL/hash payload
   * 2. LocalStorage (both Nodal and legacy Netlify keys)
   * 3. IndexedDB stores
   * 4. Legacy Puter KV & Puter FS (if connected)
   */
  async collectAllLocalAndLegacyData({ includePuter = true, netlifyPayload = null } = {}) {
    const quizzesMap = new Map();
    const takesMap = new Map();
    let profileData = {};

    const ingestBundle = (raw, sourceLabel) => {
      if (!raw || typeof raw !== 'object') return;

      const quizzes = Array.isArray(raw.quizzes)
        ? raw.quizzes
        : Array.isArray(raw.savedQuizzes)
        ? raw.savedQuizzes
        : [];

      quizzes.forEach((q) => {
        if (!q || typeof q !== 'object') return;
        const id = q.id || q.quizId || `${sourceLabel}_${q.title || 'quiz'}_${q.createdAt || Date.now()}`;
        quizzesMap.set(String(id), { ...q, id: String(id), _migratedFrom: sourceLabel });
      });

      const takes = Array.isArray(raw.takes)
        ? raw.takes
        : Array.isArray(raw.history)
        ? raw.history
        : Array.isArray(raw.quizHistory)
        ? raw.quizHistory
        : [];

      takes.forEach((t) => {
        if (!t || typeof t !== 'object') return;
        const id = t.id || t.takeId || `${sourceLabel}_take_${t.quizId || 'q'}_${t.completedAt || t.timestamp || Date.now()}`;
        takesMap.set(String(id), { ...t, id: String(id), _migratedFrom: sourceLabel });
      });

      if (raw.profile && typeof raw.profile === 'object') {
        profileData = { ...profileData, ...raw.profile };
      }
      if (raw.settings && typeof raw.settings === 'object') {
        profileData.settings = { ...(profileData.settings || {}), ...raw.settings };
      }
    };

    // 1. Netlify URL/Hash Payload
    if (netlifyPayload) {
      ingestBundle(netlifyPayload, 'netlify_url');
    }

    // 2. LocalStorage Extraction
    const localBundle = this._extractFromLocalStorage();
    ingestBundle(localBundle, 'local_storage');

    // 3. IndexedDB Extraction
    const idbBundle = await this._extractFromIndexedDB();
    ingestBundle(idbBundle, 'indexed_db');

    // 4. Puter KV & FS Extraction
    let puterExtractedCount = 0;
    if (includePuter) {
      const puterBundle = await this._extractFromPuter();
      puterExtractedCount =
        (puterBundle.quizzes?.length || 0) + (puterBundle.takes?.length || 0);
      ingestBundle(puterBundle, 'puter_legacy');
    }

    const quizzes = Array.from(quizzesMap.values());
    const takes = Array.from(takesMap.values());

    return {
      quizzes,
      takes,
      profile: profileData,
      puterExtractedCount,
      totalItems: quizzes.length + takes.length,
    };
  }

  _extractFromLocalStorage() {
    const quizzes = [];
    const takes = [];
    let profile = {};

    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key) continue;

        const isRelevant =
          LEGACY_STORAGE_KEYS.includes(key) ||
          key.startsWith('nodal_') ||
          key.startsWith('quiz_') ||
          key.startsWith('netlify_');

        if (!isRelevant) continue;

        const rawVal = localStorage.getItem(key);
        if (!rawVal) continue;

        try {
          const parsed = JSON.parse(rawVal);
          if (Array.isArray(parsed)) {
            if (key.toLowerCase().includes('history') || key.toLowerCase().includes('take')) {
              takes.push(...parsed);
            } else {
              quizzes.push(...parsed);
            }
          } else if (parsed && typeof parsed === 'object') {
            if (Array.isArray(parsed.quizzes)) quizzes.push(...parsed.quizzes);
            if (Array.isArray(parsed.takes)) takes.push(...parsed.takes);
            if (Array.isArray(parsed.history)) takes.push(...parsed.history);
            if (key.toLowerCase().includes('profile') || key.toLowerCase().includes('setting')) {
              profile = { ...profile, ...parsed };
            }
          }
        } catch (_) {}
      }
    } catch (e) {
      console.warn('[QuizMigration] LocalStorage scan error:', e);
    }

    return { quizzes, takes, profile };
  }

  async _extractFromIndexedDB() {
    const quizzes = [];
    const takes = [];

    if (typeof indexedDB === 'undefined') return { quizzes, takes };

    let dbNames = [...LEGACY_IDB_NAMES];
    if (typeof indexedDB.databases === 'function') {
      try {
        const dbs = await indexedDB.databases();
        dbs.forEach((d) => {
          if (d.name && !dbNames.includes(d.name)) dbNames.push(d.name);
        });
      } catch (_) {}
    }

    for (const dbName of dbNames) {
      try {
        const records = await this._readAllStoresFromDB(dbName);
        records.forEach(({ storeName, items }) => {
          const lower = storeName.toLowerCase();
          if (lower.includes('history') || lower.includes('take') || lower.includes('result')) {
            takes.push(...items);
          } else if (lower.includes('quiz')) {
            quizzes.push(...items);
          }
        });
      } catch (_) {}
    }

    return { quizzes, takes };
  }

  _readAllStoresFromDB(dbName) {
    return new Promise((resolve) => {
      const req = indexedDB.open(dbName);
      req.onerror = () => resolve([]);
      req.onupgradeneeded = () => {
        // Do not create empty DBs if it didn't exist
        req.transaction.abort();
        resolve([]);
      };
      req.onsuccess = () => {
        const db = req.result;
        const storeNames = Array.from(db.objectStoreNames || []);
        if (!storeNames.length) {
          db.close();
          return resolve([]);
        }

        const results = [];
        let pending = storeNames.length;

        storeNames.forEach((storeName) => {
          try {
            const tx = db.transaction(storeName, 'readonly');
            const store = tx.objectStore(storeName);
            const getAllReq = store.getAll();
            getAllReq.onsuccess = () => {
              results.push({ storeName, items: getAllReq.result || [] });
              if (--pending === 0) {
                db.close();
                resolve(results);
              }
            };
            getAllReq.onerror = () => {
              if (--pending === 0) {
                db.close();
                resolve(results);
              }
            };
          } catch (_) {
            if (--pending === 0) {
              db.close();
              resolve(results);
            }
          }
        });
      };
    });
  }

  async _extractFromPuter() {
    try {
      if (typeof puterAdapter.exportAllUserData === 'function') {
        return await puterAdapter.exportAllUserData();
      }

      // Direct Puter KV + FS fallback extraction if adapter method name differs
      if (!window.puter) return { quizzes: [], takes: [], profile: {} };

      const quizzes = [];
      const takes = [];
      let profile = {};

      // 1. Puter KV
      if (window.puter.kv && typeof window.puter.kv.list === 'function') {
        const keys = await window.puter.kv.list();
        for (const k of keys) {
          const val = await window.puter.kv.get(k);
          if (!val) continue;
          const parsed = typeof val === 'string' ? JSON.parse(val) : val;
          if (Array.isArray(parsed)) {
            if (k.toLowerCase().includes('history') || k.toLowerCase().includes('take')) {
              takes.push(...parsed);
            } else {
              quizzes.push(...parsed);
            }
          } else if (parsed && typeof parsed === 'object') {
            if (Array.isArray(parsed.quizzes)) quizzes.push(...parsed.quizzes);
            if (Array.isArray(parsed.takes)) takes.push(...parsed.takes);
            if (Array.isArray(parsed.history)) takes.push(...parsed.history);
            if (k.toLowerCase().includes('profile') || k.toLowerCase().includes('settings')) {
              profile = { ...profile, ...parsed };
            }
          }
        }
      }

      // 2. Puter FS (/nodal or app directory JSON backups)
      if (window.puter.fs && typeof window.puter.fs.readdir === 'function') {
        const candidateDirs = ['nodal', 'nodal-ai', '.'];
        for (const dir of candidateDirs) {
          try {
            const entries = await window.puter.fs.readdir(dir);
            for (const entry of entries) {
              if (entry.name && entry.name.endsWith('.json')) {
                const fileBlob = await window.puter.fs.read(`${dir}/${entry.name}`);
                const text = await fileBlob.text();
                const parsed = JSON.parse(text);
                if (Array.isArray(parsed.quizzes)) quizzes.push(...parsed.quizzes);
                if (Array.isArray(parsed.takes)) takes.push(...parsed.takes);
                if (Array.isArray(parsed.history)) takes.push(...parsed.history);
              }
            }
          } catch (_) {}
        }
      }

      return { quizzes, takes, profile };
    } catch (err) {
      console.warn('[QuizMigration] Puter extraction warning:', err);
      return { quizzes: [], takes: [], profile: {} };
    }
  }
}

export const quizMigration = new QuizMigration();