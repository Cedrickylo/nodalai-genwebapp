import {
  FIREBASE_SDK_VERSION,
  getFirebaseFirestore,
} from './firebaseConfig.js';

function sanitizeDocId(rawId, prefix) {
  const cleaned = String(rawId || '')
    .trim()
    .replace(/\//g, '_');
  return cleaned || `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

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

    const db = await getFirebaseFirestore();
    const { doc, setDoc, serverTimestamp } = await import(
      `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-firestore.js`
    );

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