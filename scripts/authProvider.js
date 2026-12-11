import * as fbAdapter from './adapters/firebaseAdapter.js';
import * as puterAdapter from './adapters/puterAdapter.js';
import * as fbConfigMod from './firebaseConfig.js';
import {
  initializeApp,
  getApps,
  getApp,
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js';
import {
  getAuth,
  signInWithEmailAndPassword,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js';

class AuthProvider {
  constructor() {
    this.initialized = false;
    this.app = null;
    this.auth = null;
    this.firebaseUser = null;
    this.puterUser = null;
    this.listeners = new Set();
  }

  async _ensureFirebaseApp() {
    if (getApps().length > 0) {
      this.app = getApp();
      return this.app;
    }

    // 1. Prefer firebaseConfig.js's built-in getFirebaseApp() (uses SDK 11.6.0 & multi-endpoint fallback)
    if (typeof fbConfigMod.getFirebaseApp === 'function') {
      try {
        this.app = await fbConfigMod.getFirebaseApp();
        if (this.app) return this.app;
      } catch (e) {
        console.warn('[AuthProvider] fbConfigMod.getFirebaseApp warning:', e);
      }
    }

    // 2. Try any initializer exported by firebaseAdapter.js
    const adapterInits = [
      fbAdapter.initFirebase,
      fbAdapter.initializeFirebase,
      fbAdapter.ensureFirebaseInitialized,
      fbAdapter.init,
      fbAdapter.default?.initFirebase,
      fbAdapter.default?.init,
    ].filter((fn) => typeof fn === 'function');

    for (const fn of adapterInits) {
      try {
        await fn();
        if (getApps().length > 0) {
          this.app = getApp();
          return this.app;
        }
      } catch (e) {
        console.warn('[AuthProvider] Adapter init attempt warning:', e);
      }
    }

    // 3. Try config loaders from scripts/firebaseConfig.js
    let config =
      fbConfigMod.firebaseConfig ||
      fbConfigMod.FIREBASE_CONFIG ||
      fbConfigMod.default ||
      window.__NODAL_FIREBASE_CONFIG__ ||
      window.__FIREBASE_CONFIG__ ||
      null;

    if (!config || !config.apiKey) {
      const configLoaders = [
        fbConfigMod.loadFirebaseConfig,
        fbConfigMod.getFirebaseConfig,
        fbConfigMod.fetchFirebaseConfig,
      ].filter((fn) => typeof fn === 'function');

      for (const loader of configLoaders) {
        try {
          const loaded = await loader();
          if (loaded && loaded.apiKey) {
            config = loaded;
            break;
          }
        } catch (_) {}
      }
    }

    // 4. Fallback: try local /api/firebase-config, then nodal.cedrickylo.cc directly
    if (!config || !config.apiKey) {
      const endpoints = [
        '/api/firebase-config',
        'https://nodal.cedrickylo.cc/api/firebase-config',
      ];
      for (const url of endpoints) {
        try {
          const resp = await fetch(url, { cache: 'no-store' });
          if (!resp.ok) continue;
          const data = await resp.json();
          const candidate = data?.config || data?.firebaseConfig || data;
          if (candidate && candidate.apiKey) {
            config = candidate;
            break;
          }
        } catch (_) {}
      }
    }

    if (!config || !config.apiKey) {
      throw new Error('Firebase configuration is missing apiKey.');
    }

    this.app = getApps().length > 0 ? getApp() : initializeApp(config);
    return this.app;
  }

  async _resolveAuth() {
    if (this.auth) return this.auth;

    if (typeof fbConfigMod.getFirebaseAuth === 'function') {
      try {
        const a = await fbConfigMod.getFirebaseAuth();
        if (a) {
          this.auth = a;
          return this.auth;
        }
      } catch (_) {}
    }

    if (typeof fbAdapter.getFirebaseAuth === 'function') {
      const a = await fbAdapter.getFirebaseAuth();
      if (a) {
        this.auth = a;
        return this.auth;
      }
    }

    if (fbAdapter.auth) {
      this.auth = fbAdapter.auth;
      return this.auth;
    }

    const app = getApps().length > 0 ? getApp() : this.app;
    this.auth = app ? getAuth(app) : getAuth();
    return this.auth;
  }

  async init() {
    if (this.initialized) return;

    await this._ensureFirebaseApp();
    const auth = await this._resolveAuth();

    this.firebaseUser = await new Promise((resolve) => {
      const unsub = auth.onAuthStateChanged((user) => {
        unsub();
        resolve(user || null);
      });
    });

    auth.onAuthStateChanged((user) => {
      this.firebaseUser = user || null;
      this._notify();
    });

    this.puterUser = await this._fetchPuterUserSafe();
    this.initialized = true;
  }

  async _fetchPuterUserSafe() {
    try {
      if (typeof puterAdapter.getPuterUser === 'function') {
        return await puterAdapter.getPuterUser();
      }
      if (typeof puterAdapter.getCurrentUser === 'function') {
        return await puterAdapter.getCurrentUser();
      }
      if (puterAdapter.default && typeof puterAdapter.default.getCurrentUser === 'function') {
        return await puterAdapter.default.getCurrentUser();
      }
      if (window.puter?.auth?.isSignedIn?.()) {
        return await window.puter.auth.getUser();
      }
    } catch (_) {}
    return null;
  }

  onChange(callback) {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  _notify() {
    this.listeners.forEach((cb) => {
      try {
        cb({ firebaseUser: this.firebaseUser, puterUser: this.puterUser });
      } catch (e) {
        console.error('[AuthProvider] Listener error:', e);
      }
    });
  }

  getFirebaseUser() {
    return this.firebaseUser;
  }

  async getPuterUser(forceRefresh = false) {
    if (!forceRefresh && this.puterUser) return this.puterUser;
    this.puterUser = await this._fetchPuterUserSafe();
    return this.puterUser;
  }

  async signInWithEmail(email, password) {
    await this._ensureFirebaseApp();
    const fn =
      fbAdapter.signInWithEmail ||
      fbAdapter.loginWithEmail ||
      fbAdapter.default?.signInWithEmail;

    let cred;
    if (typeof fn === 'function') {
      cred = await fn(email, password);
    } else {
      const auth = await this._resolveAuth();
      cred = await signInWithEmailAndPassword(auth, email, password);
    }

    this.firebaseUser = cred?.user || cred;
    this._notify();
    return this.firebaseUser;
  }

  async signInWithGoogle() {
    await this._ensureFirebaseApp();
    const fn =
      fbAdapter.signInWithProvider ||
      fbAdapter.signInWithGoogle ||
      fbAdapter.default?.signInWithGoogle;

    let cred;
    if (typeof fn === 'function') {
      cred = await fn('google');
    } else {
      const auth = await this._resolveAuth();
      cred = await signInWithPopup(auth, new GoogleAuthProvider());
    }

    this.firebaseUser = cred?.user || cred;
    this._notify();
    return this.firebaseUser;
  }

  async signInWithPuter() {
    try {
      sessionStorage.setItem('nodal_legacy_migration_mode', '1');
    } catch (_) {}

    const fn =
      puterAdapter.signInPuter ||
      puterAdapter.signIn ||
      puterAdapter.default?.signIn;

    if (typeof fn === 'function') {
      this.puterUser = await fn();
    } else if (window.puter?.auth?.signIn) {
      await window.puter.auth.signIn();
      this.puterUser = await window.puter.auth.getUser();
    } else {
      throw new Error('Puter SDK is not available in this browser.');
    }

    this._notify();
    return this.puterUser;
  }

  async signOutAll() {
    try {
      const fbOut = fbAdapter.signOutFirebase || fbAdapter.signOut || fbAdapter.default?.signOut;
      if (typeof fbOut === 'function') {
        await fbOut();
      } else if (getApps().length > 0) {
        const auth = await this._resolveAuth();
        await signOut(auth);
      }
    } catch (e) {
      console.warn('[AuthProvider] Firebase signOut warning:', e);
    }

    try {
      const puterOut = puterAdapter.signOutPuter || puterAdapter.signOut || puterAdapter.default?.signOut;
      if (typeof puterOut === 'function') {
        await puterOut();
      } else if (window.puter?.auth?.signOut) {
        await window.puter.auth.signOut();
      }
    } catch (e) {
      console.warn('[AuthProvider] Puter signOut warning:', e);
    }

    this.firebaseUser = null;
    this.puterUser = null;
    this._notify();
  }
}

export const authProvider = new AuthProvider();