import * as fbServer from './_firebaseServer.js';
import { getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

const MAX_BATCH_OPS = 450;

function resolveServerInstances() {
  if (typeof fbServer.initFirebaseAdmin === 'function') fbServer.initFirebaseAdmin();
  if (typeof fbServer.ensureAdminInitialized === 'function') fbServer.ensureAdminInitialized();
  if (typeof fbServer.getFirebaseAdmin === 'function') fbServer.getFirebaseAdmin();

  const auth =
    (typeof fbServer.getAdminAuth === 'function' && fbServer.getAdminAuth()) ||
    fbServer.adminAuth ||
    fbServer.auth ||
    getAuth();

  const db =
    (typeof fbServer.getAdminDb === 'function' && fbServer.getAdminDb()) ||
    fbServer.adminDb ||
    fbServer.db ||
    getFirestore();

  return { auth, db, FieldValue: fbServer.FieldValue || FieldValue };
}

function sanitizeRecord(record, fallbackPrefix) {
  if (!record || typeof record !== 'object') return null;
  const clean = JSON.parse(JSON.stringify(record));
  const id = String(
    clean.id ||
      clean.quizId ||
      clean.takeId ||
      `${fallbackPrefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  ).replace(/\//g, '_');

  clean.id = id;
  return { id, data: clean };
}

async function commitInChunks(db, operations) {
  for (let i = 0; i < operations.length; i += MAX_BATCH_OPS) {
    const chunk = operations.slice(i, i + MAX_BATCH_OPS);
    const batch = db.batch();
    for (const op of chunk) {
      batch.set(op.ref, op.data, { merge: true });
    }
    await batch.commit();
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const authHeader = req.headers.authorization || '';
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

    if (!idToken) {
      return res.status(401).json({ error: 'Missing Authorization Bearer token.' });
    }

    const { auth, db, FieldValue: FV } = resolveServerInstances();

    const decoded = await auth.verifyIdToken(idToken);
    const uid = decoded.uid;

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};

    if (body.uid && body.uid !== uid) {
      return res.status(403).json({ error: 'Authenticated UID does not match payload UID.' });
    }

    const quizzes = Array.isArray(body.quizzes) ? body.quizzes : [];
    const takes = Array.isArray(body.takes) ? body.takes : [];
    const profile = body.profile && typeof body.profile === 'object' ? body.profile : {};

    const userDocRef = db.collection('users').doc(uid);
    const operations = [];

    let quizzesCount = 0;
    for (const rawQuiz of quizzes) {
      const sanitized = sanitizeRecord(rawQuiz, 'quiz');
      if (!sanitized) continue;
      operations.push({
        ref: userDocRef.collection('quizzes').doc(sanitized.id),
        data: {
          ...sanitized.data,
          updatedAt: FV.serverTimestamp(),
        },
      });
      quizzesCount++;
    }

    let takesCount = 0;
    for (const rawTake of takes) {
      const sanitized = sanitizeRecord(rawTake, 'take');
      if (!sanitized) continue;
      operations.push({
        ref: userDocRef.collection('takes').doc(sanitized.id),
        data: {
          ...sanitized.data,
          updatedAt: FV.serverTimestamp(),
        },
      });
      takesCount++;
    }

    const cleanProfile = JSON.parse(JSON.stringify(profile));
    operations.push({
      ref: userDocRef,
      data: {
        ...cleanProfile,
        lastMigratedAt: FV.serverTimestamp(),
        migrationSummary: {
          quizzesCount,
          takesCount,
          migratedAt: body.migratedAt || new Date().toISOString(),
        },
      },
    });

    await commitInChunks(db, operations);

    return res.status(200).json({
      ok: true,
      synced: true,
      uploadedCount: quizzesCount + takesCount,
      quizzesCount,
      takesCount,
    });
  } catch (err) {
    console.error('[api/cloud-sync] Error:', err);
    return res.status(500).json({
      error: err?.message || 'Failed to merge migration bundle into cloud storage.',
    });
  }
}