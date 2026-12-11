import * as fbAdapter from './adapters/firebaseAdapter.js';
import { getCsrfHeaders } from './domainMigration.js';
import {
  getApps,
  getApp,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  getFirestore,
  doc,
  setDoc,
  serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

function resolveFirestoreDb() {
  if (typeof fbAdapter.getFirebaseDb === 'function') return fbAdapter.getFirebaseDb();
  if (typeof fbAdapter.getDb === 'function') return fbAdapter.getDb();
  if (fbAdapter.db) return fbAdapter.db;
  if (fbAdapter.default?.db) return fbAdapter.default.db;
  return getApps().length > 0 ? getFirestore(getApp()) : getFirestore();
}

class CloudStorage {
  async mergeAndUploadBundle(firebaseUser, bundle) {
    if (!firebaseUser) {
      throw new Error('Cannot upload cloud data without an authenticated Nodal user.');
    }

    const { quizzes = [], takes = [], profile = {} } = bundle || {};
    const hasData =
      quizzes.length > 0 || takes.length > 0 || Object.keys(profile).length > 0;

    if (!hasData) {
      return { synced: true, uploadedCount: 0 };
    }

    // 1. Try /api/cloud-sync with CSRF + Bearer headers
    try {
      const idToken = await firebaseUser.getIdToken();
      const headers = await getCsrfHeaders({ Authorization: `Bearer ${idToken}` });

      const response = await fetch('/api/cloud-sync', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          action: 'sync',
          uid: firebaseUser.uid,
          quizzes,
          takes,
          profile,
          migratedAt: new Date().toISOString(),
        }),
      });

      if (response.ok) {
        const resData = await response.json().catch(() => ({}));
        return { synced: true, uploadedCount: quizzes.length + takes.length, ...resData };
      }
    } catch (_) {}

    // 2. Direct Firestore write (uses the same Firebase project & user auth token)
    const db = resolveFirestoreDb();
    const uid = firebaseUser.uid;

    for (const quiz of quizzes) {
      await setDoc(
        doc(db, 'users', uid, 'quizzes', String(quiz.id)),
        { ...quiz, updatedAt: serverTimestamp() },
        { merge: true }
      );
    }

    for (const take of takes) {
      await setDoc(
        doc(db, 'users', uid, 'takes', String(take.id)),
        { ...take, updatedAt: serverTimestamp() },
        { merge: true }
      );
    }

    if (Object.keys(profile).length > 0) {
      await setDoc(
        doc(db, 'users', uid),
        { ...profile, lastMigratedAt: serverTimestamp() },
        { merge: true }
      );
    }

    return { synced: true, uploadedCount: quizzes.length + takes.length };
  }
}

export const cloudStorage = new CloudStorage();