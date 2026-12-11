import * as puterAdapter from '../adapters/puterAdapter.js';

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

function tryParseJson(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'object') return val;
  if (typeof val !== 'string') return val;

  const trimmed = val.trim();
  if (!trimmed) return null;

  // Only attempt JSON.parse if it looks like JSON object, array, quoted string, boolean, or number
  const first = trimmed[0];
  if (first === '{' || first === '[' || first === '"') {
    try {
      return JSON.parse(trimmed);
    } catch (_) {
      return trimmed;
    }
  }
  return trimmed;
}

class QuizMigration {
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
        const id =
          t.id ||
          t.takeId ||
          `${sourceLabel}_take_${t.quizId || 'q'}_${t.completedAt || t.timestamp || Date.now()}`;
        takesMap.set(String(id), { ...t, id: String(id), _migratedFrom: sourceLabel });
      });

      if (raw.profile && typeof raw.profile === 'object') {
        profileData = { ...profileData, ...raw.profile };
      }
      if (raw.settings && typeof raw.settings === 'object') {
        profileData.settings = { ...(profileData.settings || {}), ...raw.settings };
      }
    };

    if (netlifyPayload) {
      ingestBundle(netlifyPayload, 'netlify_url');
    }

    ingestBundle(this._extractFromLocalStorage(), 'local_storage');
    ingestBundle(await this._extractFromIndexedDB(), 'indexed_db');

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

        const parsed = tryParseJson(localStorage.getItem(key));
        if (!parsed || typeof parsed !== 'object') continue;

        if (Array.isArray(parsed)) {
          if (key.toLowerCase().includes('history') || key.toLowerCase().includes('take')) {
            takes.push(...parsed);
          } else {
            quizzes.push(...parsed);
          }
        } else {
          if (Array.isArray(parsed.quizzes)) quizzes.push(...parsed.quizzes);
          if (Array.isArray(parsed.takes)) takes.push(...parsed.takes);
          if (Array.isArray(parsed.history)) takes.push(...parsed.history);
          if (key.toLowerCase().includes('profile') || key.toLowerCase().includes('setting')) {
            profile = { ...profile, ...parsed };
          }
        }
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
    const quizzes = [];
    const takes = [];
    let profile = {};

    const collectObjectOrArray = (keyHint, val) => {
      const parsed = tryParseJson(val);
      if (!parsed) return;

      if (typeof parsed === 'string') {
        const lowerKey = (keyHint || '').toLowerCase();
        if (lowerKey.includes('name') || lowerKey.includes('user')) {
          profile[keyHint] = parsed;
        }
        return;
      }

      if (typeof parsed !== 'object') return;

      const lowerKey = (keyHint || '').toLowerCase();

      if (Array.isArray(parsed)) {
        if (lowerKey.includes('history') || lowerKey.includes('take') || lowerKey.includes('attempt')) {
          takes.push(...parsed);
        } else {
          quizzes.push(...parsed);
        }
        return;
      }

      if (Array.isArray(parsed.quizzes)) quizzes.push(...parsed.quizzes);
      if (Array.isArray(parsed.savedQuizzes)) quizzes.push(...parsed.savedQuizzes);
      if (Array.isArray(parsed.takes)) takes.push(...parsed.takes);
      if (Array.isArray(parsed.history)) takes.push(...parsed.history);
      if (Array.isArray(parsed.quizHistory)) takes.push(...parsed.quizHistory);

      // Single quiz object
      if (Array.isArray(parsed.questions) && parsed.questions.length > 0) {
        quizzes.push(parsed);
        return;
      }

      // Single take/attempt object
      if (parsed.quizId && (parsed.score !== undefined || parsed.answers || parsed.results)) {
        takes.push(parsed);
        return;
      }

      // Map/Dictionary of quizzes or takes keyed by ID (e.g. { "q_1": { questions: [...] } })
      const values = Object.values(parsed);
      if (values.length > 0 && values.every((v) => v && typeof v === 'object')) {
        values.forEach((item) => {
          if (Array.isArray(item.questions)) quizzes.push(item);
          else if (item.quizId && (item.score !== undefined || item.answers)) takes.push(item);
        });
      }

      if (lowerKey.includes('profile') || lowerKey.includes('setting') || lowerKey.includes('pref')) {
        profile = { ...profile, ...parsed };
      }
    };

    try {
      // 1. Check puterAdapter methods directly
      const quizLoaders = [
        puterAdapter.loadQuizzes,
        puterAdapter.getQuizzes,
        puterAdapter.listQuizzes,
        puterAdapter.fetchQuizzes,
      ].filter((fn) => typeof fn === 'function');

      for (const fn of quizLoaders) {
        try {
          const res = await fn();
          collectObjectOrArray('quizzes', res);
        } catch (_) {}
      }

      const historyLoaders = [
        puterAdapter.loadHistory,
        puterAdapter.getHistory,
        puterAdapter.loadTakes,
        puterAdapter.getTakes,
      ].filter((fn) => typeof fn === 'function');

      for (const fn of historyLoaders) {
        try {
          const res = await fn();
          collectObjectOrArray('history', res);
        } catch (_) {}
      }

      // 2. Scan all Puter KV entries (with values)
      if (window.puter?.kv && typeof window.puter.kv.list === 'function') {
        const entries = await window.puter.kv.list(true);
        for (const entry of entries) {
          try {
            const key = typeof entry === 'string' ? entry : entry?.key;
            if (!key) continue;

            const rawVal =
              typeof entry === 'object' && entry !== null && 'value' in entry
                ? entry.value
                : await window.puter.kv.get(key);

            collectObjectOrArray(key, rawVal);
          } catch (keyErr) {
            console.warn('[QuizMigration] Skipping Puter KV key:', entry, keyErr);
          }
        }
      }
    } catch (err) {
      console.warn('[QuizMigration] Puter extraction warning:', err);
    }

    return { quizzes, takes, profile };
  }
}

export const quizMigration = new QuizMigration();