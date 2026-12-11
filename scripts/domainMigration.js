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

/**
 * Extracts legacy Netlify migration payload from URL query or hash if present.
 */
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
    const decoded = decodeURIComponent(rawPayload);
    return JSON.parse(decoded);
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
 * Reads any CSRF cookie set by the backend or primes it via GET /api/firebase-config
 */
export async function getCsrfHeaders(extraHeaders = {}) {
  const readCsrfCookie = () => {
    const match = document.cookie.match(/(?:^|;\s*)(?:csrf[_-]?token|XSRF-TOKEN|_csrf)=([^;]+)/i);
    return match ? decodeURIComponent(match[1]) : null;
  };

  let csrfToken = readCsrfCookie();

  if (!csrfToken) {
    try {
      const primeResp = await fetch('/api/firebase-config', {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
      });
      csrfToken =
        primeResp.headers.get('x-csrf-token') ||
        primeResp.headers.get('csrf-token') ||
        readCsrfCookie();

      if (!csrfToken) {
        const body = await primeResp.clone().json().catch(() => null);
        csrfToken = body?.csrfToken || null;
      }
    } catch (_) {}
  }

  const headers = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    ...extraHeaders,
  };

  if (csrfToken) {
    headers['X-CSRF-Token'] = csrfToken;
    headers['X-XSRF-TOKEN'] = csrfToken;
  }

  return headers;
}

/**
 * Mints a one-time transfer code via POST /api/migrate-session (action: 'create')
 */
export async function mintMigrationTransferCode(firebaseUser, extraMetadata = {}) {
  const idToken = firebaseUser ? await firebaseUser.getIdToken(true) : null;

  const headers = await getCsrfHeaders(
    idToken ? { Authorization: `Bearer ${idToken}` } : {}
  );

  const response = await fetch('/api/migrate-session', {
    method: 'POST',
    credentials: 'include',
    headers,
    body: JSON.stringify({
      action: 'create',
      sourceOrigin: window.location.origin,
      uid: firebaseUser?.uid || null,
      email: firebaseUser?.email || null,
      ...extraMetadata,
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Failed to mint migration code (${response.status}): ${errText}`);
  }

  const data = await response.json();
  if (!data || !data.code) {
    throw new Error('Server did not return a valid migration code.');
  }
  return data.code;
}

export function redirectToNewDomain(params = {}) {
  setMigrationModeFlag(false);
  const url = new URL('/', NEW_DOMAIN_ORIGIN);
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  });
  window.location.replace(url.toString());
}

/**
 * Handles normal visits (not in explicit migration mode):
 * - Signed out -> immediate redirect to https://nodal.cedrickylo.cc/
 * - Signed in (Firebase or Puter) -> auto-sync all local/IndexedDB/Puter data to Firebase/Nodal,
 *   mint one-time transfer code, and redirect to https://nodal.cedrickylo.cc/?migrateCode=<code>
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
    redirectToNewDomain();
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
      redirectToNewDomain({ migrateCode });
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