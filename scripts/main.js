import { authProvider } from './authProvider.js';
import {
  isMigrationModeActive,
  handleNormalVisitFlow,
  extractNetlifyUrlPayload,
  mintMigrationTransferCode,
  redirectToNewDomain,
} from './domainMigration.js';
import { quizMigration } from './quiz/quizMigration.js';
import { cloudStorage } from './cloudStorage.js';

const els = {
  redirectOverlay: document.getElementById('redirectOverlay'),
  autoSyncStatus: document.getElementById('autoSyncStatus'),
  migrationCard: document.getElementById('migrationCard'),
  migrationError: document.getElementById('migrationError'),
  nodalStatusPill: document.getElementById('nodalStatusPill'),
  nodalAccountSummary: document.getElementById('nodalAccountSummary'),
  nodalAuthForms: document.getElementById('nodalAuthForms'),
  nodalEmailSignInForm: document.getElementById('nodalEmailSignInForm'),
  nodalEmailInput: document.getElementById('nodalEmailInput'),
  nodalPasswordInput: document.getElementById('nodalPasswordInput'),
  btnNodalEmailSignIn: document.getElementById('btnNodalEmailSignIn'),
  btnNodalGoogleSignIn: document.getElementById('btnNodalGoogleSignIn'),
  puterStatusPill: document.getElementById('puterStatusPill'),
  puterSyncSummary: document.getElementById('puterSyncSummary'),
  btnConnectPuter: document.getElementById('btnConnectPuter'),
  btnSyncAndContinue: document.getElementById('btnSyncAndContinue'),
  btnCancelRedirect: document.getElementById('btnCancelRedirect'),
  btnSignOutAll: document.getElementById('btnSignOutAll'),
};

let cachedLegacyBundle = null;

function showError(msg) {
  if (!els.migrationError) return;
  if (!msg) {
    els.migrationError.style.display = 'none';
    els.migrationError.textContent = '';
    return;
  }
  els.migrationError.textContent = msg;
  els.migrationError.style.display = 'block';
}

function registerServiceWorkerReset() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
}

async function refreshLegacyScanAndRender() {
  const firebaseUser = authProvider.getFirebaseUser();
  const puterUser = await authProvider.getPuterUser();

  // Update Nodal Account UI
  if (firebaseUser) {
    els.nodalStatusPill.textContent = 'Signed In';
    els.nodalStatusPill.classList.add('connected');
    els.nodalAccountSummary.textContent = `Signed in as ${firebaseUser.email || firebaseUser.uid}`;
    els.nodalAuthForms.classList.add('hidden');
    els.btnSyncAndContinue.disabled = false;
  } else {
    els.nodalStatusPill.textContent = 'Signed Out';
    els.nodalStatusPill.classList.remove('connected');
    els.nodalAccountSummary.textContent =
      'Sign in to your Nodal account to receive your migrated quizzes and history.';
    els.nodalAuthForms.classList.remove('hidden');
    els.btnSyncAndContinue.disabled = true;
  }

  // Scan local, Netlify, and Puter data
  const netlifyPayload = extractNetlifyUrlPayload();
  cachedLegacyBundle = await quizMigration.collectAllLocalAndLegacyData({
    includePuter: Boolean(puterUser),
    netlifyPayload,
  });

  if (puterUser) {
    els.puterStatusPill.textContent = 'Connected';
    els.puterStatusPill.classList.add('connected');
    els.btnConnectPuter.textContent = `Connected (${puterUser.username || 'Puter User'})`;
    els.btnConnectPuter.disabled = true;
  } else {
    els.puterStatusPill.textContent = 'Not Connected';
    els.puterStatusPill.classList.remove('connected');
    els.btnConnectPuter.textContent = 'Connect Puter Account';
    els.btnConnectPuter.disabled = false;
  }

  const total = cachedLegacyBundle.totalItems;
  els.puterSyncSummary.textContent =
    total > 0
      ? `Found ${cachedLegacyBundle.quizzes.length} quiz(zes) and ${cachedLegacyBundle.takes.length} history record(s) ready to sync.`
      : 'No un-synced local or Puter records found yet. Connect Puter if your data is stored there.';

  // If both Nodal and Puter are connected (or Netlify payload was present) and auto-sync hasn't run yet,
  // merge immediately so data is safe in Firebase even before clicking Continue.
  if (firebaseUser && total > 0) {
    try {
      await cloudStorage.mergeAndUploadBundle(firebaseUser, cachedLegacyBundle);
    } catch (e) {
      console.warn('[Main] Background pre-sync warning:', e);
    }
  }
}

function showMigrationCard() {
  els.redirectOverlay.classList.add('hidden');
  els.migrationCard.classList.remove('hidden');
}

function bindEvents() {
  els.nodalEmailSignInForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    showError('');
    els.btnNodalEmailSignIn.disabled = true;
    try {
      await authProvider.signInWithEmail(
        els.nodalEmailInput.value.trim(),
        els.nodalPasswordInput.value
      );
      await refreshLegacyScanAndRender();
    } catch (err) {
      showError(err?.message || 'Failed to sign in with email.');
    } finally {
      els.btnNodalEmailSignIn.disabled = false;
    }
  });

  els.btnNodalGoogleSignIn?.addEventListener('click', async () => {
    showError('');
    els.btnNodalGoogleSignIn.disabled = true;
    try {
      await authProvider.signInWithGoogle();
      await refreshLegacyScanAndRender();
    } catch (err) {
      showError(err?.message || 'Google sign-in failed.');
    } finally {
      els.btnNodalGoogleSignIn.disabled = false;
    }
  });

  els.btnConnectPuter?.addEventListener('click', async () => {
    showError('');
    els.btnConnectPuter.disabled = true;
    try {
      await authProvider.signInWithPuter();
      await refreshLegacyScanAndRender();
    } catch (err) {
      showError(err?.message || 'Puter login was cancelled or failed.');
      els.btnConnectPuter.disabled = false;
    }
  });

  els.btnSyncAndContinue?.addEventListener('click', async () => {
    showError('');
    const firebaseUser = authProvider.getFirebaseUser();
    if (!firebaseUser) {
      showError('Please sign in to your Nodal account first.');
      return;
    }

    els.btnSyncAndContinue.disabled = true;
    els.btnSyncAndContinue.textContent = 'Syncing & Preparing Redirect...';

    try {
      const puterUser = await authProvider.getPuterUser(true);
      const netlifyPayload = extractNetlifyUrlPayload();
      const latestBundle = await quizMigration.collectAllLocalAndLegacyData({
        includePuter: Boolean(puterUser),
        netlifyPayload,
      });

      await cloudStorage.mergeAndUploadBundle(firebaseUser, latestBundle);

      const migrateCode = await mintMigrationTransferCode(firebaseUser, {
        migratedItemsCount: latestBundle.totalItems,
      });

      await redirectToNewDomain({ migrateCode });
    } catch (err) {
      showError(err?.message || 'Sync failed. Please try again.');
      els.btnSyncAndContinue.disabled = false;
      els.btnSyncAndContinue.textContent = 'Sync & Continue to Nodal AI';
    }
  });

  els.btnCancelRedirect?.addEventListener('click', async () => {
    await redirectToNewDomain();
  });

  els.btnSignOutAll?.addEventListener('click', async () => {
    els.btnSignOutAll.disabled = true;
    await authProvider.signOutAll();
    await redirectToNewDomain();
  });
}

async function bootstrap() {
  registerServiceWorkerReset();
  bindEvents();

  if (!isMigrationModeActive()) {
    const result = await handleNormalVisitFlow((statusText) => {
      if (els.autoSyncStatus) els.autoSyncStatus.textContent = statusText;
    });

    if (result !== 'ENTER_MIGRATION_UI') {
      return;
    }
  }

  await authProvider.init();
  showMigrationCard();
  await refreshLegacyScanAndRender();
}

bootstrap();