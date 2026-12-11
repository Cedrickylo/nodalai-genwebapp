import crypto from 'crypto';
import * as fbServer from './_firebaseServer.js';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

const ALLOWED_ORIGINS = new Set([
  'https://nodal.cedrickylo.cc',
  'https://cedrickylo-nodal.netlify.app',
  process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '',
  process.env.OLD_DOMAIN_ORIGIN || '',
].filter(Boolean));

const CODE_TTL_MS = 10 * 60 * 1000;
const COLLECTION = 'migration_sessions';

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

function applyCors(req, res) {
  const origin = req.headers.origin || '';
  if (
    ALLOWED_ORIGINS.has(origin) ||
    origin.endsWith('.vercel.app') ||
    origin.endsWith('.cedrickylo.cc')
  ) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function generateOneTimeCode() {
  return crypto.randomBytes(24).toString('base64url');
}

export default async function handler(req, res) {
  applyCors(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { auth, db, FieldValue: FV } = resolveServerInstances();
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const action = body.action || 'create';

    if (action === 'create') {
      const authHeader = req.headers.authorization || '';
      const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

      if (!idToken) {
        return res.status(401).json({ error: 'Missing Firebase Bearer token.' });
      }

      const decoded = await auth.verifyIdToken(idToken);
      const uid = decoded.uid;

      if (body.uid && body.uid !== uid) {
        return res.status(403).json({ error: 'UID mismatch with verified token.' });
      }

      const code = generateOneTimeCode();
      const expiresAt = Date.now() + CODE_TTL_MS;

      const customToken = await auth.createCustomToken(uid, {
        migratedFrom: body.sourceOrigin || 'legacy-domain',
      });

      await db.collection(COLLECTION).doc(code).set({
        code,
        uid,
        email: decoded.email || body.email || null,
        customToken,
        sourceOrigin: body.sourceOrigin || null,
        migratedItemsCount: Number(body.migratedItemsCount || 0),
        used: false,
        expiresAt,
        createdAt: FV.serverTimestamp(),
      });

      return res.status(200).json({ ok: true, code, expiresAt });
    }

    if (action === 'redeem') {
      const code = String(body.code || '').trim();
      if (!code) {
        return res.status(400).json({ error: 'Missing migration code.' });
      }

      const docRef = db.collection(COLLECTION).doc(code);
      const snap = await docRef.get();

      if (!snap.exists) {
        return res.status(404).json({ error: 'Invalid or unknown migration code.' });
      }

      const session = snap.data();

      if (session.used) {
        return res.status(410).json({ error: 'Migration code has already been redeemed.' });
      }

      if (Date.now() > Number(session.expiresAt || 0)) {
        await docRef.delete().catch(() => {});
        return res.status(410).json({ error: 'Migration code has expired.' });
      }

      await docRef.update({
        used: true,
        customToken: FV.delete(),
        redeemedAt: FV.serverTimestamp(),
      });

      return res.status(200).json({
        ok: true,
        uid: session.uid,
        email: session.email,
        customToken: session.customToken,
        migratedItemsCount: session.migratedItemsCount || 0,
      });
    }

    return res.status(400).json({ error: `Unsupported action: ${action}` });
  } catch (err) {
    console.error('[api/_migrateSession] Error:', err);
    return res.status(500).json({
      error: err?.message || 'Internal migration session error.',
    });
  }
}