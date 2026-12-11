import * as fbAdapter from './adapters/firebaseAdapter.js';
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
  if (fbAdapter.firebaseAdapter?.db) return fbAdapter.firebaseAdapter.db;
  return getApps().length > 0 ? getFirestore(getApp()) : getFirestore();
}

function sanitizeDocId(rawId, prefix) {
  const cleaned = String(rawId || '')
    .trim()
    .replace(/\//g, '_');
  return cleaned || `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

// Strips `undefined` values and non-plain prototypes so Firestore setDoc never rejects the payload
function sanitizeForFirestore(obj) {
  return JSON.parse(JSON.stringify(obj));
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

    const db = resolveFirestoreDb();
    const uid = firebaseUser.uid;
    let uploadedCount = 0;

    for (const quiz of quizzes) {
      if (!quiz || typeof quiz !== 'object') continue;
      const docId = sanitizeDocId(quiz.id || quiz.quizId, 'quiz');
      const cleanQuiz = sanitizeForFirestore({ ...quiz, id: docId });

      await setDoc(
        doc(db, 'users', uid, 'quizzes', docId),
        { ...cleanQuiz, updatedAt: serverTimestamp() },
        { merge: true }
      );
      uploadedCount++;
    }

    for (const take of takes) {
      if (!take || typeof take !== 'object') continue;
      const docId = sanitizeDocId(take.id || take.takeId, 'take');
      const cleanTake = sanitizeForFirestore({ ...take, id: docId });

      await setDoc(
        doc(db, 'users', uid, 'takes', docId),
        { ...cleanTake, updatedAt: serverTimestamp() },
        { merge: true }
      );
      uploadedCount++;
    }

    if (profile && typeof profile === 'object' && Object.keys(profile).length > 0) {
      const cleanProfile = sanitizeForFirestore(profile);
      await setDoc(
        doc(db, 'users', uid),
        { ...cleanProfile, lastMigratedAt: serverTimestamp() },
        { merge: true }
      );
    }

    return { synced: true, uploadedCount };
  }
}

export const cloudStorage = new CloudStorage();