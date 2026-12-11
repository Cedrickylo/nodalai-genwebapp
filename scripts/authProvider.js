import * as fbAdapter from './adapters/firebaseAdapter.js';
import * as puterAdapter from './adapters/puterAdapter.js';
import * as fbConfigMod from './firebaseConfig.js';
import {
  initializeApp,
  getApps,
  getApp,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  getAuth,
  signInWithEmailAndPassword,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';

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

    // 1. Try any initializer exported by firebaseAdapter.js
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

    // 2. Try config loader from scripts/firebaseConfig.js
    let config =
      fbConfigMod.firebaseConfig ||
      fbConfigMod.FIREBASE_CONFIG ||
      fbConfigMod.default ||
      window.__FIREBASE_CONFIG__ ||
      null;

    if (!config || !config.apiKey) {
      const configLoaders = [
        fbConfigMod.getFirebaseConfig,
        fbConfigMod.loadFirebaseConfig,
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

    // 3. Fallback: fetch /api/firebase-config directly
    if (!config || !config.apiKey) {
      const resp = await fetch('/api/firebase-config', { cache: 'no-store' });
      if (!resp.ok) {
        throw new Error(`Failed to fetch /api/firebase-config (${resp.status})`);
      }
      const data = await resp.json();
      config = data?.firebaseConfig || data?.config || data;
    }

    if (!config || !config.apiKey) {
      throw new Error('Firebase configuration is missing apiKey.');
    }

    this.app = getApps().length > 0 ? getApp() : initializeApp(config);
    return this.app;
  }

  _resolveAuth() {
    if (this.auth) return this.auth;
    if (typeof fbAdapter.getFirebaseAuth === 'function') {
      const a = fbAdapter.getFirebaseAuth();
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
    const auth = this._resolveAuth();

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
      const auth = this._resolveAuth();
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
      const auth = this._resolveAuth();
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
        await signOut(this._resolveAuth());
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