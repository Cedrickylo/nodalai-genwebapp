import { authProvider } from './authProvider.js';
import { quizMigration } from './quiz/quizMigration.js';
import { cloudStorage } from './cloudStorage.js';

export const NEW_DOMAIN_ORIGIN = 'https://nodal.cedrickylo.cc';
export const MIGRATION_FLAG_KEY = 'nodal_legacy_migration_mode';

function setMigrationModeFlag(enabled) {
  try {
    if (enabled) {
      sessionStorage.setItem(MIGRATION_FLAG_KEY, '1');
    } else {
      sessionStorage.removeItem(MIGRATION_FLAG_KEY);
    }
  } catch (_) {}
}

export function isMigrationModeActive() {
  if (window.__NODAL_MIGRATION_ACTIVE__) return true;

  const params = new URLSearchParams(window.location.search);
  const hash = window.location.hash || '';

  const puterSignal =
    params.get('puterMigration') === '1' ||
    params.get('mode') === 'puter-login' ||
    params.has('puter.auth.token') ||
    hash.includes('puter');

  const netlifySignal =
    params.has('netlifyMigration') ||
    params.has('legacyPayload') ||
    params.has('fromNetlify') ||
    hash.includes('netlifyMigration=') ||
    hash.includes('legacyData=') ||
    (document.referrer && document.referrer.includes('cedrickylo-nodal.netlify.app'));

  let storedSignal = false;
  try {
    storedSignal = sessionStorage.getItem(MIGRATION_FLAG_KEY) === '1';
  } catch (_) {}

  if (puterSignal || netlifySignal || storedSignal) {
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
 * Mints a one-time transfer code via POST /api/migrate-session (action: 'create')
 */
export async function mintMigrationTransferCode(firebaseUser, extraMetadata = {}) {
  const idToken = firebaseUser ? await firebaseUser.getIdToken(true) : null;

  const headers = {
    'Content-Type': 'application/json',
  };
  if (idToken) {
    headers['Authorization'] = `Bearer ${idToken}`;
  }

  const response = await fetch('/api/migrate-session', {
    method: 'POST',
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
 * - Signed out & no local legacy data -> immediate redirect to https://nodal.cedrickylo.cc/
 * - Signed in (Firebase or Puter) -> auto-sync all local/IndexedDB/Puter data to Firebase/Nodal,
 *   mint one-time transfer code, and redirect to https://nodal.cedrickylo.cc/?migrateCode=<code>
 */
export async function handleNormalVisitFlow(onStatusUpdate = () => {}) {
  await authProvider.init();

  const firebaseUser = authProvider.getFirebaseUser();
  const puterUser = await authProvider.getPuterUser();

  if (!firebaseUser && !puterUser) {
    onStatusUpdate('No active session found. Redirecting to Nodal AI...');
    redirectToNewDomain();
    return;
  }

  // Signed in (Firebase or Puter): preserve session & sync everything before redirecting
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

    // User only has an active Puter session and is not signed into Firebase yet:
    // Switch into Migration Mode so they can link their Nodal/Firebase account without losing Puter data.
    setMigrationModeFlag(true);
    window.__NODAL_MIGRATION_ACTIVE__ = true;
    return 'ENTER_MIGRATION_UI';
  } catch (error) {
    console.error('[DomainMigration] Auto-sync error on normal visit:', error);
    // Fallback to Migration UI so user can manually complete sync instead of dropping data
    setMigrationModeFlag(true);
    window.__NODAL_MIGRATION_ACTIVE__ = true;
    return 'ENTER_MIGRATION_UI';
  }
}