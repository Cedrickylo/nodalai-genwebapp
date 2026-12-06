// api/cloud-sync.js
// Server-authoritative quota & Firestore cloud storage endpoint.
// Enforces Cloud Storage Quotas (50 MB Free / 250 MB Pro) and exposes verified server quota snapshots.

import {
    applyCors,
    validateCsrf,
    getClientIp,
    logSecurityEvent
} from './_security.js';
import {
    verifyIdToken as defaultVerifyIdToken,
    isFirebaseServerConfigured as defaultIsFirebaseServerConfigured,
    getFirestoreDoc as defaultGetFirestoreDoc,
    setFirestoreDoc as defaultSetFirestoreDoc,
    deleteFirestoreDoc as defaultDeleteFirestoreDoc,
    listFirestoreCollection as defaultListFirestoreCollection,
    deleteUserFirestoreTree as defaultDeleteUserFirestoreTree
} from './_firebaseServer.js';
import {
    TIER_LIMITS,
    GENERATION_WINDOW_MS,
    encodeFirestoreDocId,
    sanitizeForServerFirestore,
    measureUtf8Bytes,
    hashClientIp,
    resolveCallerQuotaTier,
    evaluateGenerationTimestamps,
    sumLedgerFromDocBytes,
    getOrReconcileUserStorageLedger,
    reconcileUserStorageLedger,
    formatStorageStatus
} from './_quotas.js';

function buildQuotaExceededBody(tierInfo, usedBytes, projectedBytes) {
    return {
        error: `Cloud Storage Full (${tierInfo.maxStorageLabel})`,
        code: 'STORAGE_QUOTA_EXCEEDED',
        tier: tierInfo.tier,
        label: tierInfo.label,
        usedBytes,
        projectedBytes,
        maxBytes: tierInfo.maxStorageBytes,
        maxStorageLabel: tierInfo.maxStorageLabel,
        message: `Your ${tierInfo.label} account has reached its ${tierInfo.maxStorageLabel} cloud storage quota. Delete older quizzes in History to free up cloud space.`
    };
}

export async function handleCloudSync(req, res, deps = {}) {
    const corsAllowed = applyCors(req, res);
    if (!corsAllowed) {
        logSecurityEvent('CORS_BLOCKED', { origin: req.headers?.origin, ip: getClientIp(req), route: 'cloud-sync' });
        return res.status(403).json({ error: 'Forbidden: Origin not permitted.' });
    }

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    const verifyIdTokenFn = deps.verifyIdToken || defaultVerifyIdToken;
    const isFirebaseServerConfiguredFn = deps.isFirebaseServerConfigured || defaultIsFirebaseServerConfigured;
    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    const setFirestoreDocFn = deps.setFirestoreDoc || defaultSetFirestoreDoc;
    const deleteFirestoreDocFn = deps.deleteFirestoreDoc || defaultDeleteFirestoreDoc;
    const listFirestoreCollectionFn = deps.listFirestoreCollection || defaultListFirestoreCollection;
    const deleteUserFirestoreTreeFn = deps.deleteUserFirestoreTree || defaultDeleteUserFirestoreTree;

    const serverConfigured = Boolean(isFirebaseServerConfiguredFn());
    const quotaDeps = {
        verifyIdToken: verifyIdTokenFn,
        isFirebaseServerConfigured: isFirebaseServerConfiguredFn,
        getFirestoreDoc: getFirestoreDocFn,
        setFirestoreDoc: setFirestoreDocFn,
        listFirestoreCollection: listFirestoreCollectionFn
    };

    // GET: Return authoritative server quota snapshot (Generation Cooldown + Cloud Storage Usage)
    if (req.method === 'GET') {
        const caller = await resolveCallerQuotaTier(req, quotaDeps);
        const now = Date.now();

        if (caller.uid && serverConfigured) {
            const forceReconcile = String(req.query?.reconcile || '') === '1';
            const [cooldownDoc, ledger] = await Promise.all([
                getFirestoreDocFn(`users/${caller.uid}/meta/cooldown`).catch(() => null),
                forceReconcile
                    ? reconcileUserStorageLedger(caller.uid, quotaDeps)
                    : getOrReconcileUserStorageLedger(caller.uid, quotaDeps)
            ]);
            const generation = evaluateGenerationTimestamps(cooldownDoc?.timestamps || [], caller.tierInfo, now);
            const storage = formatStorageStatus(ledger, caller.tierInfo);
            return res.status(200).json({
                serverAuthoritative: true,
                tier: caller.tier,
                label: caller.tierInfo.label,
                hasCloudStorage: true,
                storage,
                generation
            });
        }

        // Guest: persistent cooldown lookup by hashed client IP (never fails due to missing cloud storage)
        let guestTimestamps = [];
        if (serverConfigured) {
            try {
                const ipHash = await hashClientIp(getClientIp(req));
                const guestDoc = await getFirestoreDocFn(`serverRateLimits/guest_gen_${ipHash}`).catch(() => null);
                guestTimestamps = Array.isArray(guestDoc?.timestamps) ? guestDoc.timestamps : [];
            } catch {}
        }
        const generation = evaluateGenerationTimestamps(guestTimestamps, TIER_LIMITS.guest, now);
        return res.status(200).json({
            serverAuthoritative: serverConfigured,
            tier: 'guest',
            label: TIER_LIMITS.guest.label,
            hasCloudStorage: false,
            storage: null,
            generation
        });
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method Not Allowed' });
    }

    if (!validateCsrf(req)) {
        logSecurityEvent('CSRF_REJECTED', { ip: getClientIp(req), route: 'cloud-sync' });
        return res.status(403).json({ error: 'Forbidden: Missing or invalid CSRF authentication.' });
    }

    // All POST writes require a verified, non-anonymous, non-admin Firebase Auth user
    let decoded;
    try {
        decoded = await verifyIdTokenFn(req);
    } catch (authErr) {
        return res.status(401).json({
            error: 'Unauthorized',
            message: authErr?.message || 'Valid Firebase authentication token required.'
        });
    }

    const signInProv = String(decoded?.firebase?.sign_in_provider || '').toLowerCase();
    if (!decoded?.uid || signInProv === 'anonymous' || decoded?.isAnonymous) {
        return res.status(401).json({
            error: 'Unauthorized',
            message: 'Guest sessions cannot write to cloud storage. Sign in to a Nodal Account first.'
        });
    }

    if (decoded.role === 'admin') {
        return res.status(403).json({
            error: 'Forbidden',
            message: 'Admin accounts cannot write personal library items.'
        });
    }

    if (!serverConfigured) {
        return res.status(503).json({
            error: 'Cloud Storage Server Unavailable',
            code: 'SERVER_NOT_CONFIGURED',
            message: 'Server-side Firebase Service Account credentials are not configured.'
        });
    }

    const caller = await resolveCallerQuotaTier(req, quotaDeps);
    const uid = caller.uid || decoded.uid;
    const tierInfo = caller.tierInfo;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const action = String(body.action || '').trim();

    if (action === 'deleteAccountData') {
        await deleteUserFirestoreTreeFn(uid, null);
        logSecurityEvent('SERVER_ACCOUNT_TREE_DELETED', { uid });
        return res.status(200).json({ ok: true });
    }

    const ledger = await getOrReconcileUserStorageLedger(uid, quotaDeps);
    const nextDocBytes = { ...(ledger.docBytes || {}) };

    const checkAndCommitLedger = async () => {
        const summary = sumLedgerFromDocBytes(nextDocBytes);
        const updatedLedger = {
            totalBytes: summary.totalBytes,
            quizCount: summary.quizCount,
            docBytes: nextDocBytes,
            reconciledAt: ledger.reconciledAt || Date.now(),
            updatedAt: new Date().toISOString()
        };
        await setFirestoreDocFn(`users/${uid}/meta/storageQuota`, updatedLedger);
        return updatedLedger;
    };

    const assertQuotaAllowsProjected = () => {
        const { totalBytes: projectedBytes } = sumLedgerFromDocBytes(nextDocBytes);
        // Reject if projected usage exceeds quota and does NOT strictly reduce usage
        if (projectedBytes > tierInfo.maxStorageBytes && projectedBytes >= ledger.totalBytes) {
            logSecurityEvent('CLOUD_STORAGE_QUOTA_BLOCKED', {
                uid,
                tier: tierInfo.tier,
                usedBytes: ledger.totalBytes,
                projectedBytes,
                maxBytes: tierInfo.maxStorageBytes
            });
            return buildQuotaExceededBody(tierInfo, ledger.totalBytes, projectedBytes);
        }
        return null;
    };

    try {
        if (action === 'saveQuiz') {
            const quizId = String(body.quizId || '');
            const cleanQuiz = sanitizeForServerFirestore(body.quizData);
            if (!quizId || !cleanQuiz || typeof cleanQuiz !== 'object') {
                return res.status(400).json({ error: 'Invalid quizId or quizData.' });
            }
            const docId = encodeFirestoreDocId(quizId);
            const payload = { ...cleanQuiz, _quizKey: quizId, updatedAt: new Date().toISOString() };
            nextDocBytes[`quizzes/${docId}`] = measureUtf8Bytes(payload);

            const quotaErr = assertQuotaAllowsProjected();
            if (quotaErr) return res.status(413).json(quotaErr);

            await setFirestoreDocFn(`users/${uid}/quizzes/${docId}`, payload);
            const updatedLedger = await checkAndCommitLedger();
            return res.status(200).json({ ok: true, storage: formatStorageStatus(updatedLedger, tierInfo) });
        }

        if (action === 'deleteQuiz') {
            const quizId = String(body.quizId || '');
            if (!quizId) {
                return res.status(400).json({ error: 'Missing quizId.' });
            }
            const docId = encodeFirestoreDocId(quizId);
            delete nextDocBytes[`quizzes/${docId}`];
            delete nextDocBytes[`takes/${docId}`];

            await Promise.all([
                deleteFirestoreDocFn(`users/${uid}/quizzes/${docId}`),
                deleteFirestoreDocFn(`users/${uid}/takes/${docId}`).catch(() => {})
            ]);
            const updatedLedger = await checkAndCommitLedger();
            return res.status(200).json({ ok: true, storage: formatStorageStatus(updatedLedger, tierInfo) });
        }

        if (action === 'saveTakes') {
            const quizId = String(body.quizId || '');
            if (!quizId) {
                return res.status(400).json({ error: 'Missing quizId.' });
            }
            const docId = encodeFirestoreDocId(quizId);
            const cleanItems = sanitizeForServerFirestore(Array.isArray(body.takesArray) ? body.takesArray : []) || [];
            const payload = { items: cleanItems, _quizKey: quizId, updatedAt: new Date().toISOString() };
            nextDocBytes[`takes/${docId}`] = measureUtf8Bytes(payload);

            const quotaErr = assertQuotaAllowsProjected();
            if (quotaErr) return res.status(413).json(quotaErr);

            await setFirestoreDocFn(`users/${uid}/takes/${docId}`, payload);
            const updatedLedger = await checkAndCommitLedger();
            return res.status(200).json({ ok: true, storage: formatStorageStatus(updatedLedger, tierInfo) });
        }

        if (action === 'saveLiveReport') {
            const reportData = body.reportData;
            if (!reportData || typeof reportData !== 'object') {
                return res.status(400).json({ error: 'Invalid reportData.' });
            }
            const sessionId = encodeFirestoreDocId(
                reportData.sessionId || `${reportData.roomCode || 'room'}_${Date.now()}`
            );
            const payload = {
                ...(sanitizeForServerFirestore(reportData) || {}),
                archivedAt: new Date().toISOString()
            };
            nextDocBytes[`liveReports/${sessionId}`] = measureUtf8Bytes(payload);

            const quotaErr = assertQuotaAllowsProjected();
            if (quotaErr) return res.status(413).json(quotaErr);

            await setFirestoreDocFn(`users/${uid}/liveReports/${sessionId}`, payload);
            const updatedLedger = await checkAndCommitLedger();
            return res.status(200).json({ ok: true, sessionId, storage: formatStorageStatus(updatedLedger, tierInfo) });
        }

        if (action === 'saveJoinedLiveRecord') {
            const recordData = body.recordData;
            if (!recordData || typeof recordData !== 'object') {
                return res.status(400).json({ error: 'Invalid recordData.' });
            }
            const sessionId = encodeFirestoreDocId(
                recordData.sessionId || `${recordData.roomCode || 'room'}_${Date.now()}`
            );
            const payload = {
                ...(sanitizeForServerFirestore(recordData) || {}),
                savedAt: new Date().toISOString()
            };
            nextDocBytes[`liveJoinedHistory/${sessionId}`] = measureUtf8Bytes(payload);

            const quotaErr = assertQuotaAllowsProjected();
            if (quotaErr) return res.status(413).json(quotaErr);

            await setFirestoreDocFn(`users/${uid}/liveJoinedHistory/${sessionId}`, payload);
            const updatedLedger = await checkAndCommitLedger();
            return res.status(200).json({ ok: true, sessionId, storage: formatStorageStatus(updatedLedger, tierInfo) });
        }

        if (action === 'sync') {
            const items = body.items && typeof body.items === 'object' ? body.items : {};
            const takes = body.takes && typeof body.takes === 'object' ? body.takes : {};
            const deletedKeys = body.deletedKeys && typeof body.deletedKeys === 'object' ? body.deletedKeys : {};
            const writeDeletedMeta = body.writeDeletedMeta !== false;
            const deleteKeys = Array.isArray(body.deleteKeys) ? body.deleteKeys : Object.keys(deletedKeys);

            const quizWrites = [];
            const takeWrites = [];
            const deleteDocPaths = [];

            const nowIso = new Date().toISOString();
            for (const [key, quiz] of Object.entries(items)) {
                const cleanQuiz = sanitizeForServerFirestore(quiz);
                if (!cleanQuiz || typeof cleanQuiz !== 'object') continue;
                const docId = encodeFirestoreDocId(key);
                const payload = { ...cleanQuiz, _quizKey: String(key), updatedAt: nowIso };
                nextDocBytes[`quizzes/${docId}`] = measureUtf8Bytes(payload);
                quizWrites.push({ docId, payload });
            }

            for (const [key, takesArr] of Object.entries(takes)) {
                if (!Array.isArray(takesArr) || takesArr.length === 0) continue;
                const cleanTakes = sanitizeForServerFirestore(takesArr) || [];
                const docId = encodeFirestoreDocId(key);
                const payload = { items: cleanTakes, _quizKey: String(key), updatedAt: nowIso };
                nextDocBytes[`takes/${docId}`] = measureUtf8Bytes(payload);
                takeWrites.push({ docId, payload });
            }

            for (const delKey of deleteKeys) {
                if (!(delKey in items)) {
                    const delDocId = encodeFirestoreDocId(delKey);
                    delete nextDocBytes[`quizzes/${delDocId}`];
                    delete nextDocBytes[`takes/${delDocId}`];
                    deleteDocPaths.push(`users/${uid}/quizzes/${delDocId}`);
                    deleteDocPaths.push(`users/${uid}/takes/${delDocId}`);
                }
            }

            if (quizWrites.length > 0 || takeWrites.length > 0) {
                const quotaErr = assertQuotaAllowsProjected();
                if (quotaErr) return res.status(413).json(quotaErr);
            }

            await Promise.all([
                ...quizWrites.map((w) => setFirestoreDocFn(`users/${uid}/quizzes/${w.docId}`, w.payload)),
                ...takeWrites.map((w) => setFirestoreDocFn(`users/${uid}/takes/${w.docId}`, w.payload)),
                ...deleteDocPaths.map((p) => deleteFirestoreDocFn(p).catch(() => {})),
                ...(writeDeletedMeta
                    ? [setFirestoreDocFn(`users/${uid}/meta/deletedKeys`, {
                        map: sanitizeForServerFirestore(deletedKeys) || {},
                        updatedAt: nowIso
                    })]
                    : [])
            ]);

            const updatedLedger = await checkAndCommitLedger();
            return res.status(200).json({ ok: true, storage: formatStorageStatus(updatedLedger, tierInfo) });
        }

        return res.status(400).json({ error: `Unsupported action: ${action || 'none'}` });
    } catch (err) {
        console.error('[cloud-sync] Server sync failure:', err);
        return res.status(500).json({
            error: 'Cloud Sync Error',
            message: err?.message || 'Failed to persist cloud changes.'
        });
    }
}

export default async function handler(req, res) {
    return handleCloudSync(req, res);
}
