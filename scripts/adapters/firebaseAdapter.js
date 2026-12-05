// scripts/adapters/firebaseAdapter.js
// Adapter backed by Firebase Auth + Cloud Firestore (+ Anonymous Auth for Stage 3 guests).

import {
    FIREBASE_SDK_VERSION,
    isFirebaseConfigured,
    getFirebaseAuth,
    getFirebaseFirestore
} from '../firebaseConfig.js';

let cachedAuthModule = null;
let cachedFirestoreModule = null;
let currentFirebaseUser = null;
let cachedClaims = { role: 'user', plan: 'free' };

export function encodeFirestoreDocId(key) {
    return encodeURIComponent(String(key ?? '')).replace(/\./g, '%2E');
}

export function decodeFirestoreDocId(id) {
    try {
        return decodeURIComponent(String(id ?? '').replace(/%2E/gi, '.'));
    } catch {
        return String(id ?? '');
    }
}

export function sanitizeForFirestore(value) {
    if (value === undefined) return null;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return null;
    }
}

export function formatFirebaseAuthError(err) {
    const code = err?.code || '';
    switch (code) {
        case 'firebase/not-configured':
            return 'Firebase is not configured on this environment yet.';
        case 'auth/invalid-credential':
        case 'auth/wrong-password':
        case 'auth/user-not-found':
            return 'Incorrect email or password. Please check your credentials and try again.';
        case 'auth/email-already-in-use':
            return 'An account with this email already exists. Try signing in instead.';
        case 'auth/weak-password':
            return 'Password must be at least 6 characters long.';
        case 'auth/invalid-email':
            return 'Please enter a valid email address.';
        case 'auth/popup-closed-by-user':
        case 'auth/cancelled-popup-request':
            return 'Google sign-in window was closed before completing.';
        case 'auth/popup-blocked':
            return 'Sign-in popup was blocked by your browser. Please allow popups and retry.';
        case 'auth/too-many-requests':
            return 'Too many failed attempts. Please wait a moment and try again.';
        case 'auth/network-request-failed':
            return 'Network error while reaching authentication servers. Please check your connection.';
        case 'auth/user-disabled':
            return 'This account has been disabled by an administrator.';
        default:
            return err?.message || 'Authentication failed. Please try again.';
    }
}

function formatByteSize(bytes) {
    if (!bytes || bytes <= 0) return '0 KB';
    const kb = bytes / 1024;
    if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
    return `${(kb / 1024).toFixed(2)} MB`;
}

async function authMod() {
    if (!cachedAuthModule) {
        cachedAuthModule = await import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-auth.js`);
    }
    return cachedAuthModule;
}

async function fsMod() {
    if (!cachedFirestoreModule) {
        cachedFirestoreModule = await import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-firestore.js`);
    }
    return cachedFirestoreModule;
}

function normalizeFirebaseUser(user, claims = cachedClaims) {
    if (!user) return null;
    return {
        uid: user.uid,
        email: user.email || null,
        displayName: user.displayName || (user.email ? user.email.split('@')[0] : 'Nodal User'),
        provider: 'firebase',
        emailVerified: Boolean(user.emailVerified),
        isAnonymous: Boolean(user.isAnonymous),
        role: claims?.role || 'user',
        plan: claims?.plan || 'free',
        raw: user
    };
}

export const firebaseAdapter = {
    provider: 'firebase',

    isAvailable() {
        return isFirebaseConfigured();
    },

    isSignedIn() {
        return Boolean(isFirebaseConfigured() && currentFirebaseUser && !currentFirebaseUser.isAnonymous);
    },

    getCurrentUserSync() {
        return currentFirebaseUser && !currentFirebaseUser.isAnonymous
            ? normalizeFirebaseUser(currentFirebaseUser, cachedClaims)
            : null;
    },

    async getCurrentUser() {
        if (!isFirebaseConfigured()) return null;
        const auth = await getFirebaseAuth();
        currentFirebaseUser = auth.currentUser;
        if (!currentFirebaseUser) return null;
        try {
            const tokenRes = await currentFirebaseUser.getIdTokenResult();
            cachedClaims = {
                role: tokenRes?.claims?.role || 'user',
                plan: tokenRes?.claims?.plan || 'free'
            };
        } catch {
            cachedClaims = { role: 'user', plan: 'free' };
        }
        return normalizeFirebaseUser(currentFirebaseUser, cachedClaims);
    },

    async getIdToken(forceRefresh = false) {
        if (!isFirebaseConfigured()) return null;
        const auth = await getFirebaseAuth();
        if (!auth.currentUser) return null;
        return auth.currentUser.getIdToken(forceRefresh);
    },

    async onAuthStateChange(callback) {
        if (!isFirebaseConfigured()) return () => {};
        const [auth, { onAuthStateChanged }] = await Promise.all([getFirebaseAuth(), authMod()]);
        return onAuthStateChanged(auth, async (user) => {
            currentFirebaseUser = user || null;
            if (!user || user.isAnonymous) {
                cachedClaims = { role: 'user', plan: 'free' };
                callback(null);
                return;
            }
            const normalized = await this.getCurrentUser();
            callback(normalized);
        });
    },

    async ensureUserProfileDoc(user) {
        if (!user || user.isAnonymous || !isFirebaseConfigured()) return;
        const [db, { doc, getDoc, setDoc, serverTimestamp }] = await Promise.all([
            getFirebaseFirestore(),
            fsMod()
        ]);
        const ref = doc(db, 'users', user.uid);
        const snap = await getDoc(ref);
        if (!snap.exists()) {
            await setDoc(ref, {
                email: user.email || null,
                displayName: user.displayName || (user.email ? user.email.split('@')[0] : 'Nodal User'),
                authProvider: 'firebase',
                role: 'user',
                status: 'active',
                subscription: {
                    plan: 'free',
                    status: 'none',
                    provider: null,
                    customerId: null,
                    currentPeriodEnd: null
                },
                migration: {
                    from: null,
                    completedAt: null,
                    importedQuizCount: 0
                },
                createdAt: serverTimestamp(),
                lastActiveAt: serverTimestamp()
            });
        } else {
            await setDoc(ref, { lastActiveAt: serverTimestamp() }, { merge: true });
        }
    },

    async updateDisplayName(displayName) {
        const cleanName = String(displayName || '').trim();
        if (!cleanName) return null;
        const [auth, db, { updateProfile }, { doc, setDoc, serverTimestamp }] = await Promise.all([
            getFirebaseAuth(),
            getFirebaseFirestore(),
            authMod(),
            fsMod()
        ]);
        if (!auth.currentUser) throw new Error('Not signed in to Firebase.');
        await updateProfile(auth.currentUser, { displayName: cleanName });
        await setDoc(
            doc(db, 'users', auth.currentUser.uid),
            { displayName: cleanName, lastActiveAt: serverTimestamp() },
            { merge: true }
        );
        currentFirebaseUser = auth.currentUser;
        return this.getCurrentUser();
    },

    async signInWithEmail(email, password) {
        const [auth, { signInWithEmailAndPassword }] = await Promise.all([getFirebaseAuth(), authMod()]);
        const cred = await signInWithEmailAndPassword(auth, email, password);
        currentFirebaseUser = cred.user;
        await this.ensureUserProfileDoc(cred.user);
        return this.getCurrentUser();
    },

    async signUpWithEmail(email, password, displayName = '') {
        const [auth, { createUserWithEmailAndPassword, updateProfile }] = await Promise.all([
            getFirebaseAuth(),
            authMod()
        ]);
        const cred = await createUserWithEmailAndPassword(auth, email, password);
        if (displayName && displayName.trim()) {
            await updateProfile(cred.user, { displayName: displayName.trim() });
        }
        currentFirebaseUser = cred.user;
        await this.ensureUserProfileDoc(cred.user);
        return this.getCurrentUser();
    },

    async signInWithGoogle() {
        const [auth, { GoogleAuthProvider, signInWithPopup }] = await Promise.all([getFirebaseAuth(), authMod()]);
        const provider = new GoogleAuthProvider();
        const cred = await signInWithPopup(auth, provider);
        currentFirebaseUser = cred.user;
        await this.ensureUserProfileDoc(cred.user);
        return this.getCurrentUser();
    },

    async signInAnonymouslyForGuest() {
        const [auth, { signInAnonymously }] = await Promise.all([getFirebaseAuth(), authMod()]);
        if (auth.currentUser) {
            currentFirebaseUser = auth.currentUser;
            return this.getCurrentUser();
        }
        const cred = await signInAnonymously(auth);
        currentFirebaseUser = cred.user;
        return normalizeFirebaseUser(cred.user, { role: 'guest', plan: 'free' });
    },

    async sendPasswordReset(email) {
        const [auth, { sendPasswordResetEmail }] = await Promise.all([getFirebaseAuth(), authMod()]);
        await sendPasswordResetEmail(auth, email);
    },

    async signOut() {
        if (!isFirebaseConfigured()) return;
        const [auth, { signOut }] = await Promise.all([getFirebaseAuth(), authMod()]);
        await signOut(auth);
        currentFirebaseUser = null;
        cachedClaims = { role: 'user', plan: 'free' };
    },

    async loadUserLibrary(uid) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) return {};
        const [db, { collection, getDocs }] = await Promise.all([getFirebaseFirestore(), fsMod()]);
        const snap = await getDocs(collection(db, 'users', targetUid, 'quizzes'));
        const result = {};
        snap.forEach((docSnap) => {
            const raw = docSnap.data() || {};
            const key = raw._quizKey || decodeFirestoreDocId(docSnap.id);
            const clean = { ...raw };
            delete clean._quizKey;
            delete clean.updatedAt;
            result[key] = clean;
        });
        return result;
    },

    async saveQuiz(uid, quizId, quizData) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) throw new Error('No Firebase UID available');
        const [db, { doc, setDoc, serverTimestamp }] = await Promise.all([getFirebaseFirestore(), fsMod()]);
        const cleanData = sanitizeForFirestore(quizData) || {};
        await setDoc(
            doc(db, 'users', targetUid, 'quizzes', encodeFirestoreDocId(quizId)),
            { ...cleanData, _quizKey: String(quizId), updatedAt: serverTimestamp() },
            { merge: true }
        );
        return true;
    },

    async deleteQuiz(uid, quizId) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) return false;
        const [db, { doc, deleteDoc }] = await Promise.all([getFirebaseFirestore(), fsMod()]);
        const docId = encodeFirestoreDocId(quizId);
        await deleteDoc(doc(db, 'users', targetUid, 'quizzes', docId));
        await deleteDoc(doc(db, 'users', targetUid, 'takes', docId)).catch(() => {});
        return true;
    },

    async loadTakes(uid) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) return {};
        const [db, { collection, getDocs }] = await Promise.all([getFirebaseFirestore(), fsMod()]);
        const snap = await getDocs(collection(db, 'users', targetUid, 'takes'));
        const takes = {};
        snap.forEach((docSnap) => {
            const raw = docSnap.data() || {};
            const key = raw._quizKey || decodeFirestoreDocId(docSnap.id);
            takes[key] = Array.isArray(raw.items) ? raw.items : [];
        });
        return takes;
    },

    async saveTakes(uid, quizId, takesArray) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) throw new Error('No Firebase UID available');
        const [db, { doc, setDoc, serverTimestamp }] = await Promise.all([getFirebaseFirestore(), fsMod()]);
        const cleanItems = sanitizeForFirestore(Array.isArray(takesArray) ? takesArray : []) || [];
        await setDoc(
            doc(db, 'users', targetUid, 'takes', encodeFirestoreDocId(quizId)),
            { items: cleanItems, _quizKey: String(quizId), updatedAt: serverTimestamp() },
            { merge: true }
        );
        return true;
    },

    async loadMeta(uid, docName) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) return null;
        const [db, { doc, getDoc }] = await Promise.all([getFirebaseFirestore(), fsMod()]);
        const snap = await getDoc(doc(db, 'users', targetUid, 'meta', String(docName)));
        if (!snap.exists()) return null;
        const data = { ...snap.data() };
        delete data.updatedAt;
        return data;
    },

    async saveMeta(uid, docName, data) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) throw new Error('No Firebase UID available');
        const [db, { doc, setDoc, serverTimestamp }] = await Promise.all([getFirebaseFirestore(), fsMod()]);
        const cleanData = sanitizeForFirestore(data) || {};
        await setDoc(
            doc(db, 'users', targetUid, 'meta', String(docName)),
            { ...cleanData, updatedAt: serverTimestamp() },
            { merge: true }
        );
        return true;
    },

    async syncFullState(uid, { items = {}, takes = {}, deletedKeys = {} } = {}) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) throw new Error('No Firebase UID available');
        const [db, { doc, writeBatch, serverTimestamp }] = await Promise.all([getFirebaseFirestore(), fsMod()]);

        const ops = [];

        for (const [key, quiz] of Object.entries(items || {})) {
            const cleanQuiz = sanitizeForFirestore(quiz);
            if (!cleanQuiz || typeof cleanQuiz !== 'object') continue;
            ops.push({
                type: 'set',
                ref: doc(db, 'users', targetUid, 'quizzes', encodeFirestoreDocId(key)),
                data: { ...cleanQuiz, _quizKey: key, updatedAt: serverTimestamp() }
            });
        }

        for (const [key, takesArr] of Object.entries(takes || {})) {
            if (!Array.isArray(takesArr) || takesArr.length === 0) continue;
            const cleanTakes = sanitizeForFirestore(takesArr) || [];
            ops.push({
                type: 'set',
                ref: doc(db, 'users', targetUid, 'takes', encodeFirestoreDocId(key)),
                data: { items: cleanTakes, _quizKey: key, updatedAt: serverTimestamp() }
            });
        }

        const cleanDeleted = sanitizeForFirestore(deletedKeys || {}) || {};
        ops.push({
            type: 'set',
            ref: doc(db, 'users', targetUid, 'meta', 'deletedKeys'),
            data: { map: cleanDeleted, updatedAt: serverTimestamp() }
        });

        for (const delKey of Object.keys(cleanDeleted)) {
            if (!(delKey in (items || {}))) {
                const delDocId = encodeFirestoreDocId(delKey);
                ops.push({ type: 'delete', ref: doc(db, 'users', targetUid, 'quizzes', delDocId) });
                ops.push({ type: 'delete', ref: doc(db, 'users', targetUid, 'takes', delDocId) });
            }
        }

        for (let i = 0; i < ops.length; i += 400) {
            const chunk = ops.slice(i, i + 400);
            const batch = writeBatch(db);
            for (const op of chunk) {
                if (op.type === 'delete') {
                    batch.delete(op.ref);
                } else {
                    batch.set(op.ref, op.data);
                }
            }
            await batch.commit();
        }
        return true;
    },

    estimateStorageUsage(items = {}, takes = {}) {
        try {
            const jsonStr = JSON.stringify({ items: items || {}, takes: takes || {} });
            const totalBytes = typeof Blob !== 'undefined' ? new Blob([jsonStr]).size : jsonStr.length;
            const quizCount = items && typeof items === 'object' ? Object.keys(items).length : 0;
            return {
                totalBytes,
                formatted: formatByteSize(totalBytes),
                fileCount: quizCount,
                isOffline: false
            };
        } catch {
            return { totalBytes: 0, formatted: '0 KB', fileCount: 0, isOffline: false };
        }
    },

    async deleteCurrentAuthUser() {
        if (!isFirebaseConfigured()) return { deleted: false };
        const [auth, { deleteUser }] = await Promise.all([getFirebaseAuth(), authMod()]);
        if (!auth.currentUser) return { deleted: false };
        try {
            await deleteUser(auth.currentUser);
            currentFirebaseUser = null;
            cachedClaims = { role: 'user', plan: 'free' };
            return { deleted: true, requiresRecentLogin: false };
        } catch (err) {
            if (err?.code === 'auth/requires-recent-login') {
                return { deleted: false, requiresRecentLogin: true };
            }
            throw err;
        }
    },

    async deleteRemoteAccountData(uid) {
        const targetUid = uid || currentFirebaseUser?.uid;
        if (!targetUid) return;
        const [db, { collection, getDocs, writeBatch, doc }] = await Promise.all([
            getFirebaseFirestore(),
            fsMod()
        ]);
        const subcollections = ['quizzes', 'takes', 'meta', 'liveReports'];
        for (const sub of subcollections) {
            const snap = await getDocs(collection(db, 'users', targetUid, sub));
            let batch = writeBatch(db);
            let opCount = 0;
            for (const docSnap of snap.docs) {
                batch.delete(docSnap.ref);
                opCount++;
                if (opCount >= 400) {
                    await batch.commit();
                    batch = writeBatch(db);
                    opCount = 0;
                }
            }
            if (opCount > 0) await batch.commit();
        }
        const userRef = doc(db, 'users', targetUid);
        const batch = writeBatch(db);
        batch.delete(userRef);
        await batch.commit();
    }
};
