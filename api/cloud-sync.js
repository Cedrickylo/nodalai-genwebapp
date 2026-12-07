// api/cloud-sync.js
// Server-authoritative quota & Firestore cloud storage endpoint.
// Enforces Cloud Storage Quotas (50 MB Free / 250 MB Pro) and exposes verified server quota snapshots.

import {
    applyCors,
    validateCsrf,
    getClientIp,
    checkRateLimit as defaultCheckRateLimit,
    logSecurityEvent
} from './_security.js';
import {
    verifyIdToken as defaultVerifyIdToken,
    requireAdmin as defaultRequireAdmin,
    isFirebaseServerConfigured as defaultIsFirebaseServerConfigured,
    getFirestoreDoc as defaultGetFirestoreDoc,
    setFirestoreDoc as defaultSetFirestoreDoc,
    patchFirestoreDoc as defaultPatchFirestoreDoc,
    deleteFirestoreDoc as defaultDeleteFirestoreDoc,
    listFirestoreCollection as defaultListFirestoreCollection,
    deleteUserFirestoreTree as defaultDeleteUserFirestoreTree,
    getRtdbJson as defaultGetRtdbJson,
    deleteRtdbNode as defaultDeleteRtdbNode,
    writeSystemAuditLog as defaultWriteSystemAuditLog
} from './_firebaseServer.js';
import {
    isValidShareId,
    verifyCronSecret as defaultVerifyCronSecret,
    resolveOrExpireSharedQuiz,
    sweepExpiredSharedQuizzes,
    sweepExpiredLiveRooms
} from './_expiredShares.js';
import {
    ALLOWED_CLIENT_AUDIT_ACTIONS,
    sanitizeAuditDetails
} from './_audit.js';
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
    buildUserStorageBreakdown,
    formatStorageStatus
} from './_quotas.js';

const GUEST_ALLOWED_AUDIT_ACTIONS = new Set([
    'user_login_failed',
    'share_link_opened',
    'consent_updated',
    'gemini_generate_failed',
    'live_room_joined'
]);

const MAX_CLOUD_SYNC_BODY_BYTES = Math.floor(2.5 * 1024 * 1024);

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
    const requireAdminFn = deps.requireAdmin || defaultRequireAdmin;
    const verifyCronSecretFn = deps.verifyCronSecret || defaultVerifyCronSecret;
    const isFirebaseServerConfiguredFn = deps.isFirebaseServerConfigured || defaultIsFirebaseServerConfigured;
    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    const setFirestoreDocFn = deps.setFirestoreDoc || defaultSetFirestoreDoc;
    const patchFirestoreDocFn = deps.patchFirestoreDoc || defaultPatchFirestoreDoc;
    const deleteFirestoreDocFn = deps.deleteFirestoreDoc || defaultDeleteFirestoreDoc;
    const listFirestoreCollectionFn = deps.listFirestoreCollection || defaultListFirestoreCollection;
    const deleteUserFirestoreTreeFn = deps.deleteUserFirestoreTree || defaultDeleteUserFirestoreTree;
    const getRtdbJsonFn = deps.getRtdbJson || defaultGetRtdbJson;
    const deleteRtdbNodeFn = deps.deleteRtdbNode || defaultDeleteRtdbNode;
    const writeSystemAuditLogFn = deps.writeSystemAuditLog || defaultWriteSystemAuditLog;
    const checkRateLimitFn = deps.checkRateLimit || defaultCheckRateLimit;

    const serverConfigured = Boolean(isFirebaseServerConfiguredFn());
    const quotaDeps = {
        verifyIdToken: verifyIdTokenFn,
        isFirebaseServerConfigured: isFirebaseServerConfiguredFn,
        getFirestoreDoc: getFirestoreDocFn,
        setFirestoreDoc: setFirestoreDocFn,
        listFirestoreCollection: listFirestoreCollectionFn
    };

    // GET: Cron cleanup, on-demand shared quiz resolution, or authoritative server quota snapshot
    if (req.method === 'GET') {
        const cronAction = String(req.query?.cron || '').trim();
        if (cronAction === 'cleanup-expired-shares') {
            let authorized = Boolean(verifyCronSecretFn(req));
            if (!authorized) {
                try {
                    const adminUser = await requireAdminFn(req);
                    authorized = Boolean(adminUser?.uid);
                } catch {
                    authorized = false;
                }
            }
            if (!authorized) {
                return res.status(401).json({ error: 'Unauthorized' });
            }
            if (!serverConfigured) {
                return res.status(503).json({ error: 'Firebase server credentials not configured.' });
            }
            const [summary, liveRooms] = await Promise.all([
                sweepExpiredSharedQuizzes({
                    listFirestoreCollection: listFirestoreCollectionFn,
                    getFirestoreDoc: getFirestoreDocFn,
                    deleteFirestoreDoc: deleteFirestoreDocFn,
                    patchFirestoreDoc: patchFirestoreDocFn,
                    writeSystemAuditLog: writeSystemAuditLogFn
                }),
                sweepExpiredLiveRooms({
                    getRtdbJson: getRtdbJsonFn,
                    deleteRtdbNode: deleteRtdbNodeFn,
                    writeSystemAuditLog: writeSystemAuditLogFn
                }).catch((err) => ({
                    ok: false,
                    skipped: false,
                    error: err?.message || 'Live room sweep failed.'
                }))
            ]);
            return res.status(200).json({ ...summary, liveRooms });
        }

        if (req.query?.sharedId !== undefined) {
            const rawShareId = String(req.query.sharedId || '').trim();
            if (!isValidShareId(rawShareId)) {
                return res.status(400).json({ error: 'Invalid share ID.', expired: false });
            }
            const shareReadRate = checkRateLimitFn(`shared_quiz_get_${getClientIp(req)}`, 30, 60 * 1000);
            if (!shareReadRate.allowed) {
                res.setHeader('Retry-After', String(shareReadRate.retryAfterSeconds));
                return res.status(429).json({ error: 'Too many requests. Please wait before trying again.' });
            }
            if (!serverConfigured) {
                return res.status(503).json({ error: 'Server shared quiz lookup unavailable.' });
            }
            const result = await resolveOrExpireSharedQuiz(rawShareId, {
                getFirestoreDoc: getFirestoreDocFn,
                deleteFirestoreDoc: deleteFirestoreDocFn,
                patchFirestoreDoc: patchFirestoreDocFn,
                writeSystemAuditLog: writeSystemAuditLogFn
            });
            res.setHeader('Cache-Control', 'no-store');
            return res.status(result.status).json(result.body);
        }

        let caller;
        try {
            caller = await resolveCallerQuotaTier(req, quotaDeps);
        } catch (authErr) {
            return res.status(401).json({
                error: 'Unauthorized',
                message: authErr?.message || 'Session is invalid or has been revoked.'
            });
        }
        const now = Date.now();

        if (caller.uid && serverConfigured) {
            const wantBreakdown = String(req.query?.breakdown || '') === '1';
            if (wantBreakdown) {
                const breakdownRate = checkRateLimitFn(`breakdown_${caller.uid}`, 15, 60 * 1000);
                if (!breakdownRate.allowed) {
                    res.setHeader('Retry-After', String(breakdownRate.retryAfterSeconds));
                    return res.status(429).json({
                        error: 'Too many breakdown requests. Please wait before refreshing storage breakdown.'
                    });
                }
                const [cooldownDoc, breakdownResult] = await Promise.all([
                    getFirestoreDocFn(`users/${caller.uid}/meta/cooldown`).catch(() => null),
                    buildUserStorageBreakdown(caller.uid, quotaDeps)
                ]);
                const generation = evaluateGenerationTimestamps(cooldownDoc?.timestamps || [], caller.tierInfo, now);
                const storage = formatStorageStatus(breakdownResult.ledger, caller.tierInfo);
                res.setHeader('Cache-Control', 'no-store');
                return res.status(200).json({
                    serverAuthoritative: true,
                    tier: caller.tier,
                    label: caller.tierInfo.label,
                    hasCloudStorage: true,
                    storage,
                    generation,
                    breakdown: {
                        totalBytes: breakdownResult.ledger.totalBytes,
                        itemCount: breakdownResult.items.length,
                        reconciledAt: breakdownResult.ledger.reconciledAt,
                        items: breakdownResult.items
                    }
                });
            }

            const forceReconcile = String(req.query?.reconcile || '') === '1';
            if (forceReconcile) {
                const reconcileRate = checkRateLimitFn(`reconcile_${caller.uid}`, 3, 60 * 1000);
                if (!reconcileRate.allowed) {
                    res.setHeader('Retry-After', String(reconcileRate.retryAfterSeconds));
                    return res.status(429).json({
                        error: 'Too many reconcile requests. Please wait before refreshing storage.'
                    });
                }
            }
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

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    let rawBodyBytes = 0;
    try {
        rawBodyBytes = req.body ? JSON.stringify(req.body).length : 0;
    } catch {
        return res.status(400).json({ error: 'Invalid request body.' });
    }
    if (rawBodyBytes > MAX_CLOUD_SYNC_BODY_BYTES) {
        return res.status(413).json({
            error: 'Payload Too Large',
            message: 'Request payload exceeds maximum permitted size.'
        });
    }
    const action = String(body.action || '').trim();
    const clientIp = getClientIp(req);
    const shortIpHash = (await hashClientIp(clientIp)).slice(0, 16);

    // System-Wide Client Audit Ingestion (supports signed-in users, constrained guests, admins, and offline-batched flushes)
    if (action === 'auditLog' || action === 'auditLogBatch') {
        let tokenActor = null;
        try {
            const authHdr = req.headers?.authorization || req.headers?.Authorization || '';
            if (String(authHdr).toLowerCase().startsWith('bearer ')) {
                const tok = await verifyIdTokenFn(req, null, { checkRevoked: true });
                if (tok?.uid && !tok?.isAnonymous && String(tok?.firebase?.sign_in_provider || '').toLowerCase() !== 'anonymous') {
                    tokenActor = {
                        uid: tok.uid,
                        email: tok.email || null,
                        actorType: tok.role === 'admin' ? 'admin' : 'user'
                    };
                }
            }
        } catch (authErr) {
            if (authErr?.revoked) {
                return res.status(401).json({ error: 'Unauthorized: Session has been revoked or disabled.' });
            }
        }

        const auditMaxPerMin = tokenActor ? 60 : 20;
        const auditRate = checkRateLimitFn(`audit_${tokenActor ? tokenActor.uid : clientIp}`, auditMaxPerMin, 60 * 1000);
        if (!auditRate.allowed) {
            res.setHeader('Retry-After', String(auditRate.retryAfterSeconds));
            return res.status(429).json({ error: 'Too many audit events.' });
        }
        if (!serverConfigured) {
            return res.status(200).json({ ok: true, accepted: 0, skipped: true });
        }

        const maxBatch = tokenActor ? 50 : 10;
        const rawEvents = action === 'auditLogBatch'
            ? (Array.isArray(body.events) ? body.events.slice(0, maxBatch) : [])
            : (body.event && typeof body.event === 'object' ? [body.event] : []);

        if (action === 'auditLog') {
            const singleAction = String(rawEvents[0]?.action || '').trim().toLowerCase();
            const singleMeta = ALLOWED_CLIENT_AUDIT_ACTIONS[singleAction];
            if (!singleMeta) {
                return res.status(400).json({ error: 'Unsupported audit action.' });
            }
            if (singleMeta.category === 'admin' && tokenActor?.actorType !== 'admin') {
                return res.status(403).json({ error: 'Forbidden: Admin privileges required for admin audit events.' });
            }
            if (!tokenActor && !GUEST_ALLOWED_AUDIT_ACTIONS.has(singleAction)) {
                return res.status(401).json({ error: 'Unauthorized: Authentication required for this audit action.' });
            }
        }

        const nowMs = Date.now();
        const oneDayMs = 24 * 60 * 60 * 1000;
        const writeTasks = [];
        for (const ev of rawEvents) {
            if (!ev || typeof ev !== 'object') continue;
            const evAction = String(ev.action || '').trim().toLowerCase();
            const meta = ALLOWED_CLIENT_AUDIT_ACTIONS[evAction];
            if (!meta) continue;
            if (meta.category === 'admin' && tokenActor?.actorType !== 'admin') continue;
            if (!tokenActor && !GUEST_ALLOWED_AUDIT_ACTIONS.has(evAction)) continue;

            const cleanDetails = sanitizeAuditDetails(ev.details || {});
            let clampedCreatedAtMs = null;
            if (tokenActor && ev.clientCreatedAtMs !== undefined && ev.clientCreatedAtMs !== null) {
                const rawClientMs = Number(ev.clientCreatedAtMs);
                if (Number.isFinite(rawClientMs) && rawClientMs >= (nowMs - oneDayMs) && rawClientMs <= (nowMs + 5 * 60 * 1000)) {
                    clampedCreatedAtMs = Math.floor(rawClientMs);
                }
            }

            writeTasks.push(
                writeSystemAuditLogFn({
                    category: meta.category,
                    action: evAction,
                    severity: meta.defaultSeverity,
                    actorType: tokenActor ? tokenActor.actorType : 'guest',
                    actorUid: tokenActor ? tokenActor.uid : null,
                    actorEmail: tokenActor ? tokenActor.email : null,
                    actorUsername: null,
                    targetUid: tokenActor ? tokenActor.uid : null,
                    targetId: ev.targetId ? String(ev.targetId).slice(0, 160) : null,
                    summary: meta.label,
                    details: cleanDetails,
                    source: 'client',
                    ipHash: shortIpHash,
                    createdAtMs: clampedCreatedAtMs
                }).catch(() => null)
            );
        }

        await Promise.all(writeTasks);
        return res.status(200).json({ ok: true, accepted: writeTasks.length });
    }

    // All remaining POST writes require a verified, non-anonymous, non-admin Firebase Auth user
    let decoded;
    try {
        decoded = await verifyIdTokenFn(req, null, { checkRevoked: true });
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
    const actorEmail = decoded.email || null;
    const tierInfo = caller.tierInfo;

    if (action === 'deleteAccountData') {
        await deleteUserFirestoreTreeFn(uid, null);
        logSecurityEvent('SERVER_ACCOUNT_TREE_DELETED', { uid });
        writeSystemAuditLogFn({
            category: 'account',
            action: 'account_deleted_self',
            severity: 'warning',
            actorType: 'user',
            actorUid: uid,
            actorEmail,
            targetUid: uid,
            summary: `User deleted cloud account data (${actorEmail || uid})`,
            details: { uid },
            source: 'server',
            ipHash: shortIpHash
        }).catch(() => {});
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
            writeSystemAuditLogFn({
                category: 'data',
                action: 'storage_quota_exceeded',
                severity: 'warning',
                actorType: 'user',
                actorUid: uid,
                actorEmail,
                targetUid: uid,
                summary: `Cloud storage quota exceeded (${tierInfo.maxStorageLabel})`,
                details: { tier: tierInfo.tier, usedBytes: ledger.totalBytes, projectedBytes, maxBytes: tierInfo.maxStorageBytes },
                source: 'server',
                ipHash: shortIpHash
            }).catch(() => {});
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
            writeSystemAuditLogFn({
                category: 'quiz',
                action: 'quiz_modified',
                severity: 'info',
                actorType: 'user',
                actorUid: uid,
                actorEmail,
                targetUid: uid,
                targetId: quizId,
                summary: `Saved quiz "${cleanQuiz.fileName || quizId}"`,
                details: {
                    quizId,
                    fileName: cleanQuiz.fileName || null,
                    questionCount: Array.isArray(cleanQuiz.questions) ? cleanQuiz.questions.length : 0
                },
                source: 'server',
                ipHash: shortIpHash
            }).catch(() => {});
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
            writeSystemAuditLogFn({
                category: 'quiz',
                action: 'quiz_deleted',
                severity: 'warning',
                actorType: 'user',
                actorUid: uid,
                actorEmail,
                targetUid: uid,
                targetId: quizId,
                summary: `Deleted quiz ${quizId} from cloud library`,
                details: { quizId },
                source: 'server',
                ipHash: shortIpHash
            }).catch(() => {});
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
            writeSystemAuditLogFn({
                category: 'quiz',
                action: 'quiz_taken',
                severity: 'info',
                actorType: 'user',
                actorUid: uid,
                actorEmail,
                targetUid: uid,
                targetId: quizId,
                summary: `Recorded quiz take (${cleanItems.length} total takes)`,
                details: { quizId, takeCount: cleanItems.length },
                source: 'server',
                ipHash: shortIpHash
            }).catch(() => {});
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
            writeSystemAuditLogFn({
                category: 'live',
                action: 'live_report_archived',
                severity: 'info',
                actorType: 'user',
                actorUid: uid,
                actorEmail,
                targetUid: uid,
                targetId: reportData.roomCode || sessionId,
                summary: `Archived hosted live quiz report (${reportData.roomCode || sessionId})`,
                details: { roomCode: reportData.roomCode || null, sessionId, playerCount: reportData.playerCount || null },
                source: 'server',
                ipHash: shortIpHash
            }).catch(() => {});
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
            writeSystemAuditLogFn({
                category: 'live',
                action: 'live_report_archived',
                severity: 'info',
                actorType: 'user',
                actorUid: uid,
                actorEmail,
                targetUid: uid,
                targetId: recordData.roomCode || sessionId,
                summary: `Saved joined live quiz record (${recordData.roomCode || sessionId})`,
                details: { roomCode: recordData.roomCode || null, sessionId },
                source: 'server',
                ipHash: shortIpHash
            }).catch(() => {});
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
            if (quizWrites.length > 0 || takeWrites.length > 0 || deleteDocPaths.length > 0) {
                const deletedCount = deleteKeys.filter((k) => !(k in items)).length;
                if (quizWrites.length > 0) {
                    writeSystemAuditLogFn({
                        category: 'quiz',
                        action: quizWrites.length === 1 ? 'quiz_modified' : 'quiz_synced',
                        severity: 'info',
                        actorType: 'user',
                        actorUid: uid,
                        actorEmail,
                        targetUid: uid,
                        targetId: quizWrites.length === 1 ? quizWrites[0].payload._quizKey : null,
                        summary: quizWrites.length === 1
                            ? `Synced quiz "${quizWrites[0].payload.fileName || quizWrites[0].payload._quizKey}"`
                            : `Synced ${quizWrites.length} quizzes to cloud`,
                        details: {
                            quizCount: quizWrites.length,
                            keys: quizWrites.slice(0, 5).map((w) => w.payload._quizKey)
                        },
                        source: 'server',
                        ipHash: shortIpHash
                    }).catch(() => {});
                }
                if (takeWrites.length > 0) {
                    writeSystemAuditLogFn({
                        category: 'quiz',
                        action: 'quiz_taken',
                        severity: 'info',
                        actorType: 'user',
                        actorUid: uid,
                        actorEmail,
                        targetUid: uid,
                        targetId: takeWrites.length === 1 ? takeWrites[0].payload._quizKey : null,
                        summary: `Synced quiz attempts for ${takeWrites.length} quiz${takeWrites.length === 1 ? '' : 'zes'}`,
                        details: {
                            quizCount: takeWrites.length,
                            keys: takeWrites.slice(0, 5).map((w) => w.payload._quizKey)
                        },
                        source: 'server',
                        ipHash: shortIpHash
                    }).catch(() => {});
                }
                if (deletedCount > 0) {
                    writeSystemAuditLogFn({
                        category: 'quiz',
                        action: 'quiz_deleted',
                        severity: 'warning',
                        actorType: 'user',
                        actorUid: uid,
                        actorEmail,
                        targetUid: uid,
                        summary: `Deleted ${deletedCount} quiz${deletedCount === 1 ? '' : 'zes'} during cloud sync`,
                        details: {
                            deletedCount,
                            keys: deleteKeys.slice(0, 5)
                        },
                        source: 'server',
                        ipHash: shortIpHash
                    }).catch(() => {});
                }
            }
            return res.status(200).json({ ok: true, storage: formatStorageStatus(updatedLedger, tierInfo) });
        }

        return res.status(400).json({ error: `Unsupported action: ${action || 'none'}` });
    } catch (err) {
        console.error('[cloud-sync] Server sync failure:', err);
        return res.status(500).json({
            error: 'Cloud Sync Error',
            message: 'Failed to persist cloud changes.'
        });
    }
}

export default async function handler(req, res) {
    return handleCloudSync(req, res);
}
