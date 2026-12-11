import { authProvider } from './authProvider.js';
import { quizMigration } from './quiz/quizMigration.js';
import { cloudStorage } from './cloudStorage.js';

export const NEW_DOMAIN_ORIGIN = 'https://nodal.cedrickylo.cc';
export const MIGRATION_FLAG_KEY = 'nodal_legacy_migration_mode';
export const MIGRATION_TS_KEY = 'nodal_legacy_migration_ts';

export function setMigrationModeFlag(enabled) {
  try {
    if (enabled) {
      sessionStorage.setItem(MIGRATION_FLAG_KEY, '1');
      localStorage.setItem(MIGRATION_TS_KEY, String(Date.now()));
      window.__NODAL_MIGRATION_ACTIVE__ = true;
    } else {
      sessionStorage.removeItem(MIGRATION_FLAG_KEY);
      localStorage.removeItem(MIGRATION_TS_KEY);
      window.__NODAL_MIGRATION_ACTIVE__ = false;
    }
  } catch (_) {}
}

export function isMigrationModeActive() {
  if (window.__NODAL_MIGRATION_ACTIVE__) return true;

  const combined = `${window.location.search || ''}&${window.location.hash || ''}&${window.location.pathname || ''}`.toLowerCase();

  const hasMigrationKeyword =
    combined.includes('puter') ||
    combined.includes('migrat') ||
    combined.includes('legacy') ||
    combined.includes('netlify') ||
    combined.includes('transfer');

  const fromNetlify =
    Boolean(document.referrer) &&
    document.referrer.toLowerCase().includes('cedrickylo-nodal.netlify.app');

  let storedSignal = false;
  try {
    if (sessionStorage.getItem(MIGRATION_FLAG_KEY) === '1') {
      storedSignal = true;
    } else {
      const ts = Number(localStorage.getItem(MIGRATION_TS_KEY) || 0);
      if (ts && Date.now() - ts < 15 * 60 * 1000) {
        storedSignal = true;
      } else if (ts) {
        localStorage.removeItem(MIGRATION_TS_KEY);
      }
    }
  } catch (_) {}

  if (hasMigrationKeyword || fromNetlify || storedSignal) {
    setMigrationModeFlag(true);
    return true;
  }
  return false;
}

function isStandalonePwa() {
  return Boolean(
    window.matchMedia?.('(display-mode: standalone)').matches ||
      window.matchMedia?.('(display-mode: minimal-ui)').matches ||
      window.matchMedia?.('(display-mode: fullscreen)').matches ||
      window.navigator?.standalone === true
  );
}

async function unregisterOldServiceWorkers() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const registrations = await navigator.serviceWorker.getRegistrations();
    await Promise.all(registrations.map((reg) => reg.unregister()));
  } catch (_) {}
}

export function extractNetlifyUrlPayload() {
  const params = new URLSearchParams(window.location.search);
  const hashParams = new URLSearchParams((window.location.hash || '').replace(/^#/, ''));

  const rawPayload =
    params.get('legacyPayload') ||
    params.get('legacyData') ||
    hashParams.get('legacyPayload') ||
    hashParams.get('legacyData');

  if (!rawPayload) return null;

  try {
    return JSON.parse(decodeURIComponent(rawPayload));
  } catch (_) {
    try {
      return JSON.parse(atob(rawPayload));
    } catch (err) {
      console.warn('[DomainMigration] Failed to parse Netlify URL payload:', err);
      return null;
    }
  }
}

/**
 * Matches nodal.cedrickylo.cc's exact /api/migrate-session contract:
 * POST /api/migrate-session with header 'x-csrf-token': 'nodal-domain-migration'
 */
export async function mintMigrationTransferCode(firebaseUser, extraMetadata = {}) {
  const idToken = firebaseUser ? await firebaseUser.getIdToken(true) : null;
  if (!idToken) {
    throw new Error('Firebase session token unavailable.');
  }

  const response = await fetch('/api/migrate-session', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-csrf-token': 'nodal-domain-migration',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({
      action: 'create',
      sourceOrigin: window.location.origin,
      uid: firebaseUser.uid,
      email: firebaseUser.email || null,
      ...extraMetadata,
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.code) {
    throw new Error(data?.error || `Failed to mint migration code (${response.status})`);
  }
  return data.code;
}

/**
 * Redirects to https://nodal.cedrickylo.cc/#migrate=<code>(&pwa=1).
 * When migrateCode is present, automatically signs out both Firebase and Puter
 * on the old domain so no stale session remains behind.
 */
export async function redirectToNewDomain({ migrateCode = null, autoSignOut = true } = {}) {
  setMigrationModeFlag(false);

  if (!migrateCode) {
    window.location.replace(`${NEW_DOMAIN_ORIGIN}/`);
    return;
  }

  const isPwa = isStandalonePwa();

  if (autoSignOut) {
    try {
      await authProvider.signOutAll();
    } catch (err) {
      console.warn('[DomainMigration] Non-fatal post-migration signOut warning:', err);
    }

    // Clear leftover local caches/keys on the old domain
    try {
      const keysToRemove = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && (k.startsWith('nodal_') || k.startsWith('puter.') || k === 'savedQuizzes' || k === 'quizHistory')) {
          keysToRemove.push(k);
        }
      }
      keysToRemove.forEach((k) => localStorage.removeItem(k));
    } catch (_) {}
  }

  if (isPwa) {
    await unregisterOldServiceWorkers();
  }

  const pwaSuffix = isPwa ? '&pwa=1' : '';
  window.location.replace(
    `${NEW_DOMAIN_ORIGIN}/#migrate=${encodeURIComponent(migrateCode)}${pwaSuffix}`
  );
}

/**
 * Handles normal visits (not in explicit migration mode):
 * - Signed out -> immediate redirect to https://nodal.cedrickylo.cc/
 * - Signed in (Firebase or Puter) -> auto-sync all local/IndexedDB/Puter data to Firebase/Nodal,
 *   mint one-time transfer code, and redirect to https://nodal.cedrickylo.cc/#migrate=<code>
 */
export async function handleNormalVisitFlow(onStatusUpdate = () => {}) {
  if (isMigrationModeActive()) {
    return 'ENTER_MIGRATION_UI';
  }

  await authProvider.init();

  const firebaseUser = authProvider.getFirebaseUser();
  const puterUser = await authProvider.getPuterUser();

  if (!firebaseUser && !puterUser) {
    onStatusUpdate('No active session found. Redirecting to Nodal AI...');
    await redirectToNewDomain();
    return;
  }

  try {
    onStatusUpdate('Active session detected. Extracting local and legacy records...');
    const netlifyPayload = extractNetlifyUrlPayload();
    const extractedBundle = await quizMigration.collectAllLocalAndLegacyData({
      includePuter: Boolean(puterUser),
      netlifyPayload,
    });

    if (firebaseUser) {
      onStatusUpdate('Syncing data to your Nodal cloud account...');
      await cloudStorage.mergeAndUploadBundle(firebaseUser, extractedBundle);

      onStatusUpdate('Generating secure session handoff...');
      const migrateCode = await mintMigrationTransferCode(firebaseUser, {
        migratedItemsCount: extractedBundle.totalItems,
      });
      await redirectToNewDomain({ migrateCode });
      return;
    }

    // Active Puter session without Firebase session -> open Migration UI to link Nodal account
    setMigrationModeFlag(true);
    return 'ENTER_MIGRATION_UI';
  } catch (error) {
    console.error('[DomainMigration] Auto-sync error on normal visit:', error);
    setMigrationModeFlag(true);
    return 'ENTER_MIGRATION_UI';
  }
}