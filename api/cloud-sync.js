// api/cloud-sync.js
// Server-authoritative quota, R2 storage tiering, audit logging, and Firestore cloud storage endpoint.
// Enforces Cloud Storage Quotas (50 MB Free / 250 MB Pro) and exposes verified server quota snapshots.

import {
    applyCors,
    validateCsrf,
    getClientIp,
    checkRateLimit as defaultCheckRateLimit,
    checkDistributedRateLimit as defaultCheckDistributedRateLimit,
    logSecurityEvent
} from './_security.js';
import {
    verifyIdToken as defaultVerifyIdToken,
    requireAdmin as defaultRequireAdmin,
    isFirebaseServerConfigured as defaultIsFirebaseServerConfigured,
    getFirestoreDoc as defaultGetFirestoreDoc,
    getFirestoreDocWithMeta as defaultGetFirestoreDocWithMeta,
    setFirestoreDoc as defaultSetFirestoreDoc,
    patchFirestoreDoc as defaultPatchFirestoreDoc,
    deleteFirestoreDoc as defaultDeleteFirestoreDoc,
    listFirestoreCollection as defaultListFirestoreCollection,
    queryFirestoreCollection as defaultQueryFirestoreCollection,
    commitFirestoreWrites as defaultCommitFirestoreWrites,
    createFirestoreDocIfAbsent as defaultCreateFirestoreDocIfAbsent,
    incrementFirestoreDoc as defaultIncrementFirestoreDoc,
    getAuthUser as defaultGetAuthUser,
    updateAuthUser as defaultUpdateAuthUser,
    revokeAuthUserSessions as defaultRevokeAuthUserSessions,
    getRtdbJson as defaultGetRtdbJson,
    deleteRtdbNode as defaultDeleteRtdbNode,
    writeSystemAuditLog as defaultWriteSystemAuditLog
} from './_firebaseServer.js';
import { requestAccountDeletion as defaultRequestAccountDeletion } from './_accountDeletion.js';
import {
    backfillLiveQuizStats as defaultBackfillLiveQuizStats,
    saveHostedLiveReportWithStats as defaultSaveHostedLiveReportWithStats,
    saveJoinedLiveRecordWithStats as defaultSaveJoinedLiveRecordWithStats
} from './_liveStats.js';
import {
    isValidShareId,
    verifyCronSecret as defaultVerifyCronSecret,
    resolveOrExpireSharedQuiz,
    sweepExpiredSharedQuizzes,
    isLiveRoomExpiredOnServer
} from './_expiredShares.js';
import {
    isR2Configured as defaultIsR2Configured,
    buildGeneratedQuizKey,
    buildQuizStatsKey,
    buildLiveStatsKey,
    buildLiveJoinedKey,
    buildLogArchiveKey,
    buildLiveQuizKey,
    getJson as defaultGetR2Json,
    putJson as defaultPutR2Json,
    deleteKey as defaultDeleteR2Key,
    deleteByPrefix as defaultDeleteR2ByPrefix,
    archiveJson as defaultArchiveR2Json,
    archiveAndDeleteSource as defaultArchiveAndDeleteR2Source
} from './_r2Storage.js';
import {
    buildAgeVerificationRequiredBody,
    isEffectiveAgeVerified
} from './_compliance.js';
import {
    ADMIN_OTP_COOKIE_NAME,
    checkUserOtpRequirement as defaultCheckUserOtpRequirement,
    parseCookies,
    verifyAdminOtpSessionToken as defaultVerifyAdminOtpSessionToken
} from './_otp.js';
import {
    ALLOWED_CLIENT_AUDIT_ACTIONS,
    sanitizeAuditDetails
} from './_audit.js';
import {
    TIER_LIMITS,
    encodeFirestoreDocId,
    decodeFirestoreDocId,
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
const FIRESTORE_SAFE_HOT_DOC_BYTES = 750 * 1024;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const LIVE_ROOM_CODE_REGEX = /^[A-Z0-9]{4,10}$/;
const SERVER_MANAGED_CLIENT_STRIP_KEYS = [
    '_id',
    'archivedToR2',
    'r2Key',
    'archivedAt',
    'storageTier',
    'pendingR2Archive',
    'latestR2Key'
];

function isSafeFirestoreDocId(rawId) {
    const id = String(rawId ?? '').trim();
    if (!id || id.length > 512) return false;
    if (id === '.' || id === '..') return false;
    if (id.startsWith('__') && id.endsWith('__')) return false;
    if (id.includes('/') || id.includes('\\') || id.includes('?') || id.includes('#')) return false;
    if (/[\x00-\x1f\x7f]/.test(id)) return false;
    return true;
}

function stripInternalDocFields(doc) {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return doc;
    const copy = { ...doc };
    delete copy._id;
    delete copy.r2Key;
    delete copy.latestR2Key;
    delete copy.pendingR2Archive;
    return copy;
}

function stripServerManagedFields(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
    const copy = { ...obj };
    for (const k of SERVER_MANAGED_CLIENT_STRIP_KEYS) {
        delete copy[k];
    }
    return copy;
}

function sanitizeTakeItems(rawItems) {
    const clean = sanitizeForServerFirestore(Array.isArray(rawItems) ? rawItems : []);
    if (!Array.isArray(clean)) return [];
    return clean.map((item) => (
        item && typeof item === 'object' && !Array.isArray(item)
            ? stripServerManagedFields(item)
            : item
    ));
}

function isOwnedR2Key(candidateKey, expectedPrefix) {
    const key = String(candidateKey || '').trim();
    if (!key || !expectedPrefix) return false;
    if (!key.startsWith(expectedPrefix)) return false;
    if (key.includes('..') || key.includes('\\') || /[\x00-\x1f\x7f]/.test(key)) return false;
    return true;
}

function extractRoomCodeFromLiveSession(rawSessionId, explicitRoomCode = '') {
    const direct = String(explicitRoomCode || '').trim().toUpperCase();
    if (LIVE_ROOM_CODE_REGEX.test(direct)) return direct;
    const prefix = String(rawSessionId || '').trim().split('_')[0].toUpperCase();
    return LIVE_ROOM_CODE_REGEX.test(prefix) ? prefix : '';
}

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

function parseTimestampMs(raw) {
    if (raw === null || raw === undefined || raw === '') return 0;
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (/^\d+$/.test(trimmed)) {
            const num = Number(trimmed);
            return Number.isFinite(num) ? num : 0;
        }
        const parsed = Date.parse(trimmed);
        return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
}

function buildLiveLeaderboard(playersMap = {}) {
    const playerEntries = Object.entries(playersMap || {}).filter(([, p]) => p && typeof p === 'object');
    return playerEntries
        .map(([pUid, p]) => {
            const answeredCount = Number(p.answeredCount) || 0;
            const correctCount = Number(p.correctCount) || 0;
            return {
                uid: pUid,
                nickname: String(p.nickname || 'Player'),
                score: Number(p.score) || 0,
                streak: Number(p.streak) || 0,
                bestStreak: Number(p.bestStreak) || Number(p.streak) || 0,
                correctCount,
                answeredCount,
                accuracyPct: answeredCount > 0 ? Math.round((correctCount / answeredCount) * 100) : 0,
                currentStep: Number(p.currentStep) || 0,
                isHost: Boolean(p.isHost),
                connected: p.connected !== false,
                joinedAt: Number(p.joinedAt) || 0
            };
        })
        .sort((a, b) => (
            (b.score - a.score) ||
            (b.correctCount - a.correctCount) ||
            (b.bestStreak - a.bestStreak) ||
            (a.joinedAt - b.joinedAt)
        ));
}

function extractRoomSessionId(code, room, now = Date.now()) {
    const rematchNum = Number(room?.rematchCount) || 0;
    const createdAt = Number(room?.createdAt) || now;
    return rematchNum > 0 ? `${code}_${createdAt}_r${rematchNum}` : `${code}_${createdAt}`;
}

function isClosedNonRehostableRoom(room) {
    if (!room || typeof room !== 'object') return false;
    const status = String(room.status || '').trim().toLowerCase();
    if (status === 'closed' || room.closed === true) {
        return room.canRehost !== true;
    }
    if (status === 'ended' && (room.canRehost === false || room.rehostable === false || room.allowRematch === false)) {
        return true;
    }
    return false;
}

function isAuthorizedForLiveArchive(uid, payload) {
    if (!uid) return false;
    if (!payload || typeof payload !== 'object') return false;
    const callerUid = String(uid);
    if (String(payload.hostUid || '') === callerUid) return true;
    if (Array.isArray(payload.participantUids) && payload.participantUids.map(String).includes(callerUid)) {
        return true;
    }
    if (Array.isArray(payload.leaderboard) && payload.leaderboard.some((p) => String(p?.uid || '') === callerUid)) {
        return true;
    }
    if (payload.players && typeof payload.players === 'object' && Object.prototype.hasOwnProperty.call(payload.players, callerUid)) {
        return true;
    }
    return false;
}

function redactLiveQuizForParticipant(liveQuiz, callerUid) {
    if (!liveQuiz || typeof liveQuiz !== 'object') return liveQuiz;
    if (String(liveQuiz.hostUid || '') === String(callerUid)) {
        return stripInternalDocFields(liveQuiz);
    }
    const copy = stripInternalDocFields(liveQuiz);
    const uidStr = String(callerUid);
    if (copy.answers && typeof copy.answers === 'object') {
        const ownAnswers = {};
        for (const [qIdx, perPlayer] of Object.entries(copy.answers)) {
            if (perPlayer && typeof perPlayer === 'object' && Object.prototype.hasOwnProperty.call(perPlayer, uidStr)) {
                ownAnswers[qIdx] = { [uidStr]: perPlayer[uidStr] };
            }
        }
        copy.answers = ownAnswers;
    }
    if (copy.revealedPerPlayer && typeof copy.revealedPerPlayer === 'object') {
        const ownReveals = {};
        for (const [step, perPlayer] of Object.entries(copy.revealedPerPlayer)) {
            if (perPlayer && typeof perPlayer === 'object' && Object.prototype.hasOwnProperty.call(perPlayer, uidStr)) {
                ownReveals[step] = { [uidStr]: perPlayer[uidStr] };
            }
        }
        copy.revealedPerPlayer = ownReveals;
    }
    return copy;
}

async function sweepOldQuizzesToR2({
    listFirestoreCollection,
    setFirestoreDoc,
    writeSystemAuditLog,
    archiveR2Json,
    isR2Configured,
    r2Context,
    now = Date.now(),
    maxUsers = 200,
    maxArchives = 100
}) {
    if (!isR2Configured(r2Context)) {
        return { ok: true, skipped: true, reason: 'r2_unbound', scanned: 0, archived: 0 };
    }

    let scanned = 0;
    let archived = 0;
    let usersScanned = 0;
    let capped = false;
    let userPageToken = '';

    do {
        const userPage = await listFirestoreCollection('users', { pageSize: 100, pageToken: userPageToken });
        const users = Array.isArray(userPage?.docs) ? userPage.docs : [];
        for (const userDoc of users) {
            if (usersScanned >= maxUsers || archived >= maxArchives) {
                capped = true;
                break;
            }
            const uid = String(userDoc?._id || userDoc?.uid || '').trim();
            if (!uid) continue;
            usersScanned++;

            let quizPageToken = '';
            do {
                const quizPage = await listFirestoreCollection(`users/${uid}/quizzes`, {
                    pageSize: 100,
                    pageToken: quizPageToken
                }).catch(() => ({ docs: [] }));
                const quizzes = Array.isArray(quizPage?.docs) ? quizPage.docs : [];

                for (const doc of quizzes) {
                    if (!doc?._id) continue;
                    scanned++;
                    if (doc.archivedToR2 === true) continue;

                    const docTs = parseTimestampMs(doc.updatedAt) || parseTimestampMs(doc.timestamp) || parseTimestampMs(doc.createdAt);
                    if (!docTs || (now - docTs) <= THIRTY_DAYS_MS) continue;

                    if (archived >= maxArchives) {
                        capped = true;
                        break;
                    }

                    const quizId = String(doc._quizKey || decodeFirestoreDocId(doc._id));
                    const r2Key = buildGeneratedQuizKey(uid, quizId);
                    const fullPayload = { ...doc };
                    delete fullPayload._id;

                    const archiveRes = await archiveR2Json(
                        r2Key,
                        fullPayload,
                        { uid, quizId, type: 'generated-quiz' },
                        { bucket: r2Context?.bucket || r2Context, env: r2Context?.env, verifyContent: true }
                    );
                    if (!archiveRes?.ok) continue;

                    const sizeBytes = Number(archiveRes.size) || measureUtf8Bytes(fullPayload);
                    const stubDoc = {
                        archivedToR2: true,
                        r2Key,
                        archivedAt: new Date(now).toISOString(),
                        sizeBytes,
                        _quizKey: quizId,
                        fileName: doc.fileName || doc.title || quizId,
                        config: doc.config ?? doc.c ?? {},
                        timestamp: doc.timestamp ?? docTs,
                        updatedAt: doc.updatedAt || new Date(docTs).toISOString()
                    };
                    if (doc.share !== undefined) stubDoc.share = doc.share;
                    if (doc.questionCount !== undefined || Array.isArray(doc.questions)) {
                        stubDoc.questionCount = Number.isFinite(Number(doc.questionCount))
                            ? Number(doc.questionCount)
                            : (Array.isArray(doc.questions) ? doc.questions.length : 0);
                    }

                    await setFirestoreDoc(`users/${uid}/quizzes/${doc._id}`, stubDoc);
                    archived++;
                }

                if (capped) break;
                quizPageToken = quizPage?.nextPageToken || '';
            } while (quizPageToken);

            if (capped) break;
        }
        if (capped) break;
        userPageToken = userPage?.nextPageToken || '';
    } while (userPageToken);

    if (archived > 0 && typeof writeSystemAuditLog === 'function') {
        writeSystemAuditLog({
            category: 'system',
            action: 'quizzes_r2_archived_sweep',
            severity: 'info',
            actorType: 'system',
            summary: `Archived ${archived} quiz${archived === 1 ? '' : 'zes'} (>30 days) to R2`,
            details: { scanned, archived, usersScanned, capped },
            source: 'server'
        }).catch(() => {});
    }

    return { ok: true, skipped: false, scanned, archived, usersScanned, capped };
}

async function sweepOldLiveReportsToR2({
    listFirestoreCollection,
    setFirestoreDoc,
    writeSystemAuditLog,
    getR2Json = defaultGetR2Json,
    archiveR2Json,
    isR2Configured,
    r2Context,
    now = Date.now(),
    maxUsers = 200,
    maxArchives = 100
}) {
    if (!isR2Configured(r2Context)) {
        return { ok: true, skipped: true, reason: 'r2_unbound', scanned: 0, archived: 0 };
    }

    let scanned = 0;
    let archived = 0;
    let usersScanned = 0;
    let capped = false;
    let userPageToken = '';

    do {
        const userPage = await listFirestoreCollection('users', { pageSize: 100, pageToken: userPageToken });
        const users = Array.isArray(userPage?.docs) ? userPage.docs : [];
        for (const userDoc of users) {
            if (usersScanned >= maxUsers || archived >= maxArchives) {
                capped = true;
                break;
            }
            const uid = String(userDoc?._id || userDoc?.uid || '').trim();
            if (!uid) continue;
            usersScanned++;

            let pageToken = '';
            do {
                const page = await listFirestoreCollection(`users/${uid}/liveReports`, {
                    pageSize: 100,
                    pageToken
                }).catch(() => ({ docs: [] }));
                const docs = Array.isArray(page?.docs) ? page.docs : [];

                for (const doc of docs) {
                    if (!doc?._id) continue;
                    scanned++;
                    if (doc.archivedToR2 === true && !doc.pendingR2Archive) continue;

                    const docTs = parseTimestampMs(doc.endedAt) || parseTimestampMs(doc.createdAt) || parseTimestampMs(doc.archivedAt);
                    const isPendingFailover = doc.pendingR2Archive === true;
                    if (!isPendingFailover && (!docTs || (now - docTs) <= THIRTY_DAYS_MS)) continue;

                    if (archived >= maxArchives) {
                        capped = true;
                        break;
                    }

                    const rawSessionId = String(doc.sessionId || decodeFirestoreDocId(doc._id));
                    const r2Key = buildLiveStatsKey(rawSessionId);
                    const existingR2 = await getR2Json(r2Key, r2Context).catch(() => null);
                    if (existingR2 && existingR2.hostUid && String(existingR2.hostUid) !== String(uid)) {
                        continue;
                    }
                    const fullPayload = { ...doc, hostUid: String(doc.hostUid || uid) };
                    delete fullPayload._id;
                    delete fullPayload.pendingR2Archive;

                    const archiveRes = await archiveR2Json(
                        r2Key,
                        fullPayload,
                        { sessionId: rawSessionId, hostUid: uid, type: 'live-stats' },
                        { bucket: r2Context?.bucket || r2Context, env: r2Context?.env, verifyContent: true }
                    );
                    if (!archiveRes?.ok) continue;

                    const sizeBytes = Number(archiveRes.size) || measureUtf8Bytes(fullPayload);
                    const stubDoc = sanitizeForServerFirestore({
                        sessionId: rawSessionId,
                        roomCode: doc.roomCode || null,
                        quizTitle: doc.quizTitle || 'Live Quiz',
                        hostUid: String(doc.hostUid || uid),
                        hostName: doc.hostName || 'Host',
                        sourceQuizKey: doc.sourceQuizKey || null,
                        liveSeriesKey: doc.liveSeriesKey || null,
                        rematchCount: Number(doc.rematchCount) || 0,
                        playerCount: doc.playerCount ?? null,
                        totalQuestions: doc.totalQuestions ?? null,
                        classAccuracyPct: doc.classAccuracyPct ?? 0,
                        topScore: doc.topScore ?? 0,
                        archivedToR2: true,
                        r2Key,
                        sizeBytes,
                        endedAt: doc.endedAt || null,
                        createdAt: doc.createdAt || null,
                        archivedAt: new Date(now).toISOString()
                    });

                    await setFirestoreDoc(`users/${uid}/liveReports/${doc._id}`, stubDoc);
                    archived++;
                }

                if (capped) break;
                pageToken = page?.nextPageToken || '';
            } while (pageToken);

            if (capped) break;
        }
        if (capped) break;
        userPageToken = userPage?.nextPageToken || '';
    } while (userPageToken);

    if (archived > 0 && typeof writeSystemAuditLog === 'function') {
        writeSystemAuditLog({
            category: 'system',
            action: 'live_reports_r2_archived_sweep',
            severity: 'info',
            actorType: 'system',
            summary: `Archived ${archived} hosted live report${archived === 1 ? '' : 's'} (>30 days or failover) to R2`,
            details: { scanned, archived, usersScanned, capped },
            source: 'server'
        }).catch(() => {});
    }

    return { ok: true, skipped: false, scanned, archived, usersScanned, capped };
}

async function sweepOldLiveJoinedToR2({
    listFirestoreCollection,
    setFirestoreDoc,
    writeSystemAuditLog,
    archiveR2Json,
    isR2Configured,
    r2Context,
    now = Date.now(),
    maxUsers = 200,
    maxArchives = 100
}) {
    if (!isR2Configured(r2Context)) {
        return { ok: true, skipped: true, reason: 'r2_unbound', scanned: 0, archived: 0 };
    }

    let scanned = 0;
    let archived = 0;
    let usersScanned = 0;
    let capped = false;
    let userPageToken = '';

    do {
        const userPage = await listFirestoreCollection('users', { pageSize: 100, pageToken: userPageToken });
        const users = Array.isArray(userPage?.docs) ? userPage.docs : [];
        for (const userDoc of users) {
            if (usersScanned >= maxUsers || archived >= maxArchives) {
                capped = true;
                break;
            }
            const uid = String(userDoc?._id || userDoc?.uid || '').trim();
            if (!uid) continue;
            usersScanned++;

            let pageToken = '';
            do {
                const page = await listFirestoreCollection(`users/${uid}/liveJoinedHistory`, {
                    pageSize: 100,
                    pageToken
                }).catch(() => ({ docs: [] }));
                const docs = Array.isArray(page?.docs) ? page.docs : [];

                for (const doc of docs) {
                    if (!doc?._id) continue;
                    scanned++;
                    if (doc.archivedToR2 === true && !doc.pendingR2Archive) continue;

                    const docTs = parseTimestampMs(doc.endedAt) || parseTimestampMs(doc.createdAt) || parseTimestampMs(doc.savedAt);
                    const isPendingFailover = doc.pendingR2Archive === true;
                    if (!isPendingFailover && (!docTs || (now - docTs) <= THIRTY_DAYS_MS)) continue;

                    if (archived >= maxArchives) {
                        capped = true;
                        break;
                    }

                    const rawSessionId = String(doc.sessionId || decodeFirestoreDocId(doc._id));
                    const r2Key = buildLiveJoinedKey(uid, rawSessionId);
                    const fullPayload = { ...doc };
                    delete fullPayload._id;
                    delete fullPayload.pendingR2Archive;

                    const archiveRes = await archiveR2Json(
                        r2Key,
                        fullPayload,
                        { sessionId: rawSessionId, uid, type: 'live-joined' },
                        { bucket: r2Context?.bucket || r2Context, env: r2Context?.env, verifyContent: true }
                    );
                    if (!archiveRes?.ok) continue;

                    const sizeBytes = Number(archiveRes.size) || measureUtf8Bytes(fullPayload);
                    const stubDoc = sanitizeForServerFirestore({
                        sessionId: rawSessionId,
                        roomCode: doc.roomCode || null,
                        quizTitle: doc.quizTitle || 'Live Quiz',
                        hostUid: doc.hostUid || null,
                        hostName: doc.hostName || null,
                        participantUid: String(doc.participantUid || uid),
                        participantName: doc.participantName || doc.nickname || null,
                        nickname: doc.nickname || doc.participantName || null,
                        sourceQuizKey: doc.sourceQuizKey || null,
                        liveSeriesKey: doc.liveSeriesKey || null,
                        rematchCount: Number(doc.rematchCount) || 0,
                        score: Number(doc.score) || 0,
                        correctCount: Number(doc.correctCount) || 0,
                        answeredCount: Number(doc.answeredCount) || 0,
                        totalQuestions: Number(doc.totalQuestions) || (Array.isArray(doc.answerReview) ? doc.answerReview.length : 0),
                        accuracyPct: Number(doc.accuracyPct) || 0,
                        rank: Number(doc.rank) || 0,
                        playerCount: Number(doc.playerCount) || 0,
                        bestStreak: Number(doc.bestStreak) || 0,
                        durationMs: doc.durationMs ?? doc.elapsedMs ?? null,
                        didParticipate: doc.didParticipate !== false,
                        endedAt: doc.endedAt || null,
                        createdAt: doc.createdAt || null,
                        savedAt: doc.savedAt || null,
                        archivedToR2: true,
                        r2Key,
                        sizeBytes,
                        archivedAt: new Date(now).toISOString()
                    });

                    await setFirestoreDoc(`users/${uid}/liveJoinedHistory/${doc._id}`, stubDoc);
                    archived++;
                }

                if (capped) break;
                pageToken = page?.nextPageToken || '';
            } while (pageToken);

            if (capped) break;
        }
        if (capped) break;
        userPageToken = userPage?.nextPageToken || '';
    } while (userPageToken);

    if (archived > 0 && typeof writeSystemAuditLog === 'function') {
        writeSystemAuditLog({
            category: 'system',
            action: 'live_joined_r2_archived_sweep',
            severity: 'info',
            actorType: 'system',
            summary: `Archived ${archived} taken live record${archived === 1 ? '' : 's'} (>30 days) to R2`,
            details: { scanned, archived, usersScanned, capped },
            source: 'server'
        }).catch(() => {});
    }

    return { ok: true, skipped: false, scanned, archived, usersScanned, capped };
}

async function sweepOldSoloTakesToR2({
    listFirestoreCollection,
    setFirestoreDoc,
    writeSystemAuditLog,
    archiveR2Json,
    isR2Configured,
    r2Context,
    now = Date.now(),
    maxUsers = 200,
    maxArchives = 100
}) {
    if (!isR2Configured(r2Context)) {
        return { ok: true, skipped: true, reason: 'r2_unbound', scanned: 0, archived: 0 };
    }

    let scanned = 0;
    let archived = 0;
    let usersScanned = 0;
    let capped = false;
    let userPageToken = '';

    do {
        const userPage = await listFirestoreCollection('users', { pageSize: 100, pageToken: userPageToken });
        const users = Array.isArray(userPage?.docs) ? userPage.docs : [];
        for (const userDoc of users) {
            if (usersScanned >= maxUsers || archived >= maxArchives) {
                capped = true;
                break;
            }
            const uid = String(userDoc?._id || userDoc?.uid || '').trim();
            if (!uid) continue;
            usersScanned++;

            let pageToken = '';
            do {
                const page = await listFirestoreCollection(`users/${uid}/takes`, {
                    pageSize: 100,
                    pageToken
                }).catch(() => ({ docs: [] }));
                const docs = Array.isArray(page?.docs) ? page.docs : [];

                for (const doc of docs) {
                    if (!doc?._id || !Array.isArray(doc.items) || doc.items.length === 0) continue;
                    scanned++;

                    const oldHotTakes = [];
                    const keepIdxMap = new Map();
                    doc.items.forEach((t, idx) => {
                        if (!t || typeof t !== 'object') return;
                        if (t.archivedToR2 === true && !t.pendingR2Archive) return;
                        const ts = parseTimestampMs(t.completedAt) || parseTimestampMs(t.timestamp) || parseTimestampMs(doc.updatedAt);
                        if (t.pendingR2Archive === true || (ts && (now - ts) > THIRTY_DAYS_MS)) {
                            oldHotTakes.push({ idx, take: t });
                            keepIdxMap.set(idx, t);
                        }
                    });

                    if (oldHotTakes.length === 0) continue;
                    if (archived >= maxArchives) {
                        capped = true;
                        break;
                    }

                    const quizId = String(doc._quizKey || decodeFirestoreDocId(doc._id));
                    const batchId = `archive_${now}`;
                    const r2Key = buildQuizStatsKey(uid, quizId, batchId);
                    const archivePayload = {
                        uid,
                        quizId,
                        attemptId: batchId,
                        archivedAt: new Date(now).toISOString(),
                        items: oldHotTakes.map((entry) => entry.take)
                    };

                    const archiveRes = await archiveR2Json(
                        r2Key,
                        archivePayload,
                        { uid, quizId, attemptId: batchId, type: 'quiz-stats-archive' },
                        { bucket: r2Context?.bucket || r2Context, env: r2Context?.env, verifyContent: true }
                    );
                    if (!archiveRes?.ok) continue;

                    const nextItems = doc.items.map((t, idx) => {
                        if (!keepIdxMap.has(idx)) return t;
                        return sanitizeForServerFirestore({
                            id: t.id || `take_${idx + 1}`,
                            takeNumber: Number(t.takeNumber) || (idx + 1),
                            fileName: t.fileName || null,
                            score: Number(t.score) || 0,
                            totalQuestions: Number(t.totalQuestions) || (Array.isArray(t.questions) ? t.questions.length : 0),
                            percentage: Number(t.percentage) || 0,
                            timestamp: t.timestamp || t.completedAt || null,
                            completedAt: t.completedAt || t.timestamp || null,
                            formattedDate: t.formattedDate || null,
                            archivedToR2: true,
                            r2Key
                        });
                    });

                    const nextDoc = {
                        ...doc,
                        items: nextItems,
                        latestR2Key: r2Key,
                        updatedAt: doc.updatedAt || new Date(now).toISOString()
                    };
                    delete nextDoc._id;
                    await setFirestoreDoc(`users/${uid}/takes/${doc._id}`, nextDoc);
                    archived++;
                }

                if (capped) break;
                pageToken = page?.nextPageToken || '';
            } while (pageToken);

            if (capped) break;
        }
        if (capped) break;
        userPageToken = userPage?.nextPageToken || '';
    } while (userPageToken);

    if (archived > 0 && typeof writeSystemAuditLog === 'function') {
        writeSystemAuditLog({
            category: 'system',
            action: 'solo_takes_r2_archived_sweep',
            severity: 'info',
            actorType: 'system',
            summary: `Archived >30-day solo takes across ${archived} quiz take bundle${archived === 1 ? '' : 's'} to R2`,
            details: { scanned, archived, usersScanned, capped },
            source: 'server'
        }).catch(() => {});
    }

    return { ok: true, skipped: false, scanned, archived, usersScanned, capped };
}

async function sweepOldAuditLogsToR2({
    listFirestoreCollection,
    deleteFirestoreDoc,
    writeSystemAuditLog,
    archiveAndDeleteR2Source,
    isR2Configured,
    r2Context,
    now = Date.now(),
    maxPages = 10,
    maxArchives = 200
}) {
    if (!isR2Configured(r2Context)) {
        return { ok: true, skipped: true, reason: 'r2_unbound', scanned: 0, archivedDeleted: 0 };
    }

    let scanned = 0;
    let archivedDeleted = 0;
    let capped = false;
    let pageToken = '';

    for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
        const page = await listFirestoreCollection('systemAuditLogs', { pageSize: 100, pageToken });
        const docs = Array.isArray(page?.docs) ? page.docs : [];
        scanned += docs.length;

        for (const doc of docs) {
            if (!doc?._id) continue;
            const logTs = parseTimestampMs(doc.createdAtMs) || parseTimestampMs(doc.createdAt) || now;
            const isPendingFailover = doc.pendingR2Archive === true;
            if (!isPendingFailover && (!logTs || (now - logTs) <= THIRTY_DAYS_MS)) continue;

            if (archivedDeleted >= maxArchives) {
                capped = true;
                break;
            }

            const r2Key = buildLogArchiveKey(logTs, doc._id);
            const cleanLog = { ...doc };
            delete cleanLog._id;
            cleanLog.id = doc._id;

            const result = await archiveAndDeleteR2Source(
                {
                    key: r2Key,
                    data: cleanLog,
                    metadata: {
                        logId: doc._id,
                        category: doc.category || 'system',
                        action: doc.action || 'unknown'
                    },
                    verifyContent: true,
                    deleteSource: () => deleteFirestoreDoc(`systemAuditLogs/${doc._id}`)
                },
                { bucket: r2Context?.bucket || r2Context, env: r2Context?.env }
            );
            if (result?.deletedSource) {
                archivedDeleted++;
            }
        }

        if (capped || !page?.nextPageToken) break;
        pageToken = page.nextPageToken;
        if (pageIdx === maxPages - 1 && pageToken) {
            capped = true;
        }
    }

    if (archivedDeleted > 0 && typeof writeSystemAuditLog === 'function') {
        writeSystemAuditLog({
            category: 'system',
            action: 'audit_logs_r2_archived_sweep',
            severity: 'info',
            actorType: 'system',
            summary: `Archived and pruned ${archivedDeleted} audit log${archivedDeleted === 1 ? '' : 's'} (>30 days) to R2`,
            details: { scanned, archivedDeleted, capped },
            source: 'server'
        }).catch(() => {});
    }

    return { ok: true, skipped: false, scanned, archivedDeleted, capped };
}

async function sweepAndArchiveLiveRooms({
    getRtdbJson,
    deleteRtdbNode,
    writeSystemAuditLog,
    archiveR2Json,
    isR2Configured,
    r2Context,
    now = Date.now(),
    maxDeletes = 200
}) {
    if (typeof getRtdbJson !== 'function' || typeof deleteRtdbNode !== 'function') {
        return {
            ok: true,
            skipped: true,
            scanned: 0,
            archivedDeleted: 0,
            expiredDeleted: 0,
            orphanedKeysDeleted: 0,
            capped: false
        };
    }

    let rawSessions = null;
    try {
        rawSessions = await getRtdbJson('liveSessions');
    } catch {
        return {
            ok: true,
            skipped: true,
            scanned: 0,
            archivedDeleted: 0,
            expiredDeleted: 0,
            orphanedKeysDeleted: 0,
            capped: false
        };
    }

    const rawKeys = await getRtdbJson('liveSessionKeys', { shallow: true }).catch(() => null);
    const sessionsMap = rawSessions && typeof rawSessions === 'object' ? rawSessions : {};
    const keysMap = rawKeys && typeof rawKeys === 'object' ? rawKeys : {};
    const r2Available = isR2Configured(r2Context);

    let scanned = 0;
    let archivedDeleted = 0;
    let expiredDeleted = 0;
    let orphanedKeysDeleted = 0;
    let capped = false;
    const activeCodes = new Set();
    const deletedKeyCodes = new Set();

    for (const [rawCode, room] of Object.entries(sessionsMap)) {
        const code = String(rawCode || '').trim().toUpperCase();
        scanned++;
        if (!LIVE_ROOM_CODE_REGEX.test(code)) {
            if (code) activeCodes.add(code);
            continue;
        }

        const isExpired = isLiveRoomExpiredOnServer(room, now);
        const isClosed = isClosedNonRehostableRoom(room);
        if (!isExpired && !isClosed) {
            activeCodes.add(code);
            continue;
        }

        if (archivedDeleted + expiredDeleted + orphanedKeysDeleted >= maxDeletes) {
            capped = true;
            activeCodes.add(code);
            continue;
        }

        if (r2Available && room && typeof room === 'object') {
            const sessionId = extractRoomSessionId(code, room, now);
            const playersMap = room.players && typeof room.players === 'object' ? room.players : {};
            const participantUids = Object.keys(playersMap);
            const leaderboard = buildLiveLeaderboard(playersMap);
            const liveStatsKey = buildLiveStatsKey(sessionId);
            const liveQuizKey = buildLiveQuizKey(sessionId);
            const archivedAt = new Date(now).toISOString();

            const liveStatsPayload = {
                sessionId,
                roomCode: code,
                hostUid: String(room.hostUid || ''),
                participantUids,
                quizTitle: String(room.quizTitle || 'Live Quiz'),
                totalQuestions: Number(room.totalQuestions) || (Array.isArray(room.questionsPublic) ? room.questionsPublic.length : 0),
                playerCount: leaderboard.length,
                leaderboard,
                createdAt: Number(room.createdAt) || now,
                endedAt: Number(room.endedAt) || now,
                archivedAt
            };

            const liveQuizPayload = {
                ...room,
                sessionId,
                roomCode: code,
                hostUid: String(room.hostUid || ''),
                participantUids,
                archivedAt
            };

            const [statsRes, quizRes] = await Promise.all([
                archiveR2Json(
                    liveStatsKey,
                    liveStatsPayload,
                    { sessionId, roomCode: code, hostUid: room.hostUid || '', type: 'live-stats' },
                    { bucket: r2Context?.bucket || r2Context, env: r2Context?.env, verifyContent: true }
                ),
                archiveR2Json(
                    liveQuizKey,
                    liveQuizPayload,
                    { sessionId, roomCode: code, hostUid: room.hostUid || '', type: 'live-quiz' },
                    { bucket: r2Context?.bucket || r2Context, env: r2Context?.env, verifyContent: true }
                )
            ]);

            if (!statsRes?.ok || !quizRes?.ok) {
                activeCodes.add(code);
                continue;
            }

            await Promise.all([
                deleteRtdbNode(`liveSessionKeys/${code}`).catch(() => {}),
                deleteRtdbNode(`liveSessions/${code}`)
            ]);
            deletedKeyCodes.add(code);
            archivedDeleted++;
        } else if (isExpired) {
            await Promise.all([
                deleteRtdbNode(`liveSessionKeys/${code}`).catch(() => {}),
                deleteRtdbNode(`liveSessions/${code}`)
            ]);
            deletedKeyCodes.add(code);
            expiredDeleted++;
        } else {
            activeCodes.add(code);
        }
    }

    for (const rawCode of Object.keys(keysMap)) {
        const code = String(rawCode || '').trim().toUpperCase();
        if (!LIVE_ROOM_CODE_REGEX.test(code) || activeCodes.has(code) || deletedKeyCodes.has(code)) continue;
        if (archivedDeleted + expiredDeleted + orphanedKeysDeleted >= maxDeletes) {
            capped = true;
            break;
        }
        await deleteRtdbNode(`liveSessionKeys/${code}`).catch(() => {});
        orphanedKeysDeleted++;
    }

    if ((archivedDeleted > 0 || expiredDeleted > 0 || orphanedKeysDeleted > 0) && typeof writeSystemAuditLog === 'function') {
        writeSystemAuditLog({
            action: 'live_rooms_expired_sweep',
            category: 'system',
            actorType: 'system',
            details: {
                scanned,
                archivedDeleted,
                expiredDeleted,
                orphanedKeysDeleted,
                capped
            }
        }).catch(() => {});
    }

    return {
        ok: true,
        skipped: false,
        scanned,
        archivedDeleted,
        expiredDeleted,
        orphanedKeysDeleted,
        capped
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
    const getFirestoreDocWithMetaFn = deps.getFirestoreDocWithMeta || defaultGetFirestoreDocWithMeta;
    const setFirestoreDocFn = deps.setFirestoreDoc || defaultSetFirestoreDoc;
    const patchFirestoreDocFn = deps.patchFirestoreDoc || defaultPatchFirestoreDoc;
    const deleteFirestoreDocFn = deps.deleteFirestoreDoc || defaultDeleteFirestoreDoc;
    const listFirestoreCollectionFn = deps.listFirestoreCollection || defaultListFirestoreCollection;
    const queryFirestoreCollectionFn = deps.queryFirestoreCollection || defaultQueryFirestoreCollection;
    const commitFirestoreWritesFn = deps.commitFirestoreWrites || defaultCommitFirestoreWrites;
    const createFirestoreDocIfAbsentFn = deps.createFirestoreDocIfAbsent || defaultCreateFirestoreDocIfAbsent;
    const incrementFirestoreDocFn = deps.incrementFirestoreDoc || defaultIncrementFirestoreDoc;
    const backfillLiveQuizStatsFn = deps.backfillLiveQuizStats || defaultBackfillLiveQuizStats;
    const saveHostedLiveReportWithStatsFn = deps.saveHostedLiveReportWithStats || defaultSaveHostedLiveReportWithStats;
    const saveJoinedLiveRecordWithStatsFn = deps.saveJoinedLiveRecordWithStats || defaultSaveJoinedLiveRecordWithStats;
    const getAuthUserFn = deps.getAuthUser || defaultGetAuthUser;
    const updateAuthUserFn = deps.updateAuthUser || defaultUpdateAuthUser;
    const revokeAuthUserSessionsFn = deps.revokeAuthUserSessions || defaultRevokeAuthUserSessions;
    const requestAccountDeletionFn = deps.requestAccountDeletion || defaultRequestAccountDeletion;
    const getRtdbJsonFn = deps.getRtdbJson || defaultGetRtdbJson;
    const deleteRtdbNodeFn = deps.deleteRtdbNode || defaultDeleteRtdbNode;
    const writeSystemAuditLogFn = deps.writeSystemAuditLog || defaultWriteSystemAuditLog;
    const checkRateLimitFn = deps.checkRateLimit || defaultCheckRateLimit;

    const isR2ConfiguredFn = deps.isR2Configured || defaultIsR2Configured;
    const getR2JsonFn = deps.getR2Json || defaultGetR2Json;
    const putR2JsonFn = deps.putR2Json || defaultPutR2Json;
    const deleteR2KeyFn = deps.deleteR2Key || defaultDeleteR2Key;
    const deleteR2ByPrefixFn = deps.deleteR2ByPrefix || defaultDeleteR2ByPrefix;
    const archiveR2JsonFn = deps.archiveR2Json || defaultArchiveR2Json;
    const archiveAndDeleteR2SourceFn = deps.archiveAndDeleteR2Source || defaultArchiveAndDeleteR2Source;
    const r2Context = deps.r2Bucket || req.r2Bucket || req.env || process.env;

    const serverConfigured = Boolean(isFirebaseServerConfiguredFn());
    const quotaDeps = {
        verifyIdToken: verifyIdTokenFn,
        isFirebaseServerConfigured: isFirebaseServerConfiguredFn,
        getFirestoreDoc: getFirestoreDocFn,
        setFirestoreDoc: setFirestoreDocFn,
        listFirestoreCollection: listFirestoreCollectionFn
    };
    const liveStatsDeps = {
        getFirestoreDoc: getFirestoreDocFn,
        getFirestoreDocWithMeta: deps.getFirestoreDocWithMeta || (deps.getFirestoreDoc ? undefined : getFirestoreDocWithMetaFn),
        setFirestoreDoc: setFirestoreDocFn,
        listFirestoreCollection: listFirestoreCollectionFn,
        queryFirestoreCollection: queryFirestoreCollectionFn,
        commitFirestoreWrites: deps.commitFirestoreWrites || (deps.setFirestoreDoc ? undefined : commitFirestoreWritesFn),
        createFirestoreDocIfAbsent: createFirestoreDocIfAbsentFn,
        incrementFirestoreDoc: incrementFirestoreDocFn,
        env: req.env || process.env
    };

    // Route audit/activity logs directly to R2 first; fail over to Firestore (pendingR2Archive: true) only if R2 is unavailable
    const writeAuditLogR2First = async (entry) => {
        const nowMs = Date.now();
        const logId = `log_${nowMs}_${Math.random().toString(36).slice(2, 10)}`;
        const normalizedEntry = {
            ...(entry && typeof entry === 'object' ? entry : {}),
            id: logId,
            createdAtMs: nowMs,
            createdAt: new Date(nowMs).toISOString()
        };
        if (isR2ConfiguredFn(r2Context) || typeof deps.putR2Json === 'function') {
            try {
                const r2Key = buildLogArchiveKey(nowMs, logId);
                const putRes = await putR2JsonFn(
                    r2Key,
                    normalizedEntry,
                    {
                        logId,
                        category: normalizedEntry.category || 'system',
                        action: normalizedEntry.action || 'unknown',
                        type: 'audit-log'
                    },
                    { bucket: r2Context?.bucket || r2Context, env: r2Context?.env }
                ).catch(() => null);
                if (putRes?.ok) {
                    return { ok: true, source: 'r2', r2Key, id: logId };
                }
            } catch {}
        }
        return writeSystemAuditLogFn({ ...normalizedEntry, pendingR2Archive: true }).catch(() => null);
    };

    const recordUserAuditAndTouchOnline = async (targetUid, entry, touchOnline = true) => {
        const resLog = await writeAuditLogR2First(entry).catch(() => null);
        if (touchOnline && targetUid && serverConfigured) {
            const touchMs = Date.now();
            await patchFirestoreDocFn(`users/${targetUid}`, {
                lastOnlineAtMs: touchMs,
                lastOnlineAt: new Date(touchMs).toISOString()
            }).catch(() => {});
        }
        return resLog;
    };

    // GET: Cron cleanup, on-demand shared/R2 quiz & stats retrieval, or authoritative server quota snapshot
    if (req.method === 'GET') {
        const cronAction = String(req.query?.cron || '').trim();
        if (cronAction === 'cleanup-expired-shares') {
            let authorized = Boolean(verifyCronSecretFn(req));
            if (!authorized) {
                try {
                    const adminUser = await requireAdminFn(req);
                    if (adminUser?.uid) {
                        const verifyAdminOtpFn = deps.verifyAdminOtpSessionToken || defaultVerifyAdminOtpSessionToken;
                        const cookies = parseCookies(req.headers?.cookie || req.headers?.Cookie || '');
                        const otpCookieToken = cookies[ADMIN_OTP_COOKIE_NAME] || '';
                        const otpCheck = await verifyAdminOtpFn(
                            otpCookieToken,
                            {
                                expectedUid: adminUser.uid,
                                expectedAuthTime: Number(adminUser.auth_time || 0)
                            },
                            req.env || null
                        );
                        authorized = Boolean(otpCheck?.valid);
                    }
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
            const [summary, liveRooms, quizArchiving, liveReportArchiving, liveJoinedArchiving, soloTakesArchiving, auditArchiving] = await Promise.all([
                sweepExpiredSharedQuizzes({
                    listFirestoreCollection: listFirestoreCollectionFn,
                    queryFirestoreCollection: queryFirestoreCollectionFn,
                    getFirestoreDoc: getFirestoreDocFn,
                    deleteFirestoreDoc: deleteFirestoreDocFn,
                    patchFirestoreDoc: patchFirestoreDocFn,
                    writeSystemAuditLog: writeAuditLogR2First
                }),
                sweepAndArchiveLiveRooms({
                    getRtdbJson: getRtdbJsonFn,
                    deleteRtdbNode: deleteRtdbNodeFn,
                    writeSystemAuditLog: writeAuditLogR2First,
                    archiveR2Json: archiveR2JsonFn,
                    isR2Configured: isR2ConfiguredFn,
                    r2Context
                }).catch((err) => ({
                    ok: false,
                    skipped: false,
                    error: err?.message || 'Live room sweep failed.'
                })),
                sweepOldQuizzesToR2({
                    listFirestoreCollection: listFirestoreCollectionFn,
                    setFirestoreDoc: setFirestoreDocFn,
                    writeSystemAuditLog: writeAuditLogR2First,
                    archiveR2Json: archiveR2JsonFn,
                    isR2Configured: isR2ConfiguredFn,
                    r2Context
                }).catch((err) => ({ ok: false, error: err?.message })),
                sweepOldLiveReportsToR2({
                    listFirestoreCollection: listFirestoreCollectionFn,
                    setFirestoreDoc: setFirestoreDocFn,
                    writeSystemAuditLog: writeAuditLogR2First,
                    getR2Json: getR2JsonFn,
                    archiveR2Json: archiveR2JsonFn,
                    isR2Configured: isR2ConfiguredFn,
                    r2Context
                }).catch((err) => ({ ok: false, error: err?.message })),
                sweepOldLiveJoinedToR2({
                    listFirestoreCollection: listFirestoreCollectionFn,
                    setFirestoreDoc: setFirestoreDocFn,
                    writeSystemAuditLog: writeAuditLogR2First,
                    archiveR2Json: archiveR2JsonFn,
                    isR2Configured: isR2ConfiguredFn,
                    r2Context
                }).catch((err) => ({ ok: false, error: err?.message })),
                sweepOldSoloTakesToR2({
                    listFirestoreCollection: listFirestoreCollectionFn,
                    setFirestoreDoc: setFirestoreDocFn,
                    writeSystemAuditLog: writeAuditLogR2First,
                    archiveR2Json: archiveR2JsonFn,
                    isR2Configured: isR2ConfiguredFn,
                    r2Context
                }).catch((err) => ({ ok: false, error: err?.message })),
                sweepOldAuditLogsToR2({
                    listFirestoreCollection: listFirestoreCollectionFn,
                    deleteFirestoreDoc: deleteFirestoreDocFn,
                    writeSystemAuditLog: writeAuditLogR2First,
                    archiveAndDeleteR2Source: archiveAndDeleteR2SourceFn,
                    isR2Configured: isR2ConfiguredFn,
                    r2Context
                }).catch((err) => ({ ok: false, error: err?.message }))
            ]);
            return res.status(200).json({
                ...summary,
                liveRooms,
                quizArchiving,
                liveReportArchiving,
                liveJoinedArchiving,
                soloTakesArchiving,
                auditArchiving
            });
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
            let sharedDecoded = null;
            try {
                sharedDecoded = await verifyIdTokenFn(req, req.env || null, { checkRevoked: true });
            } catch {
                sharedDecoded = null;
            }
            if (!sharedDecoded || (sharedDecoded.role !== 'admin' && !isEffectiveAgeVerified(sharedDecoded))) {
                return res.status(403).json(buildAgeVerificationRequiredBody(sharedDecoded));
            }
            const sharedOtpCheck = await (deps.checkUserOtpRequirement || defaultCheckUserOtpRequirement)(req, sharedDecoded, req.env || null, deps);
            if (!sharedOtpCheck.ok) {
                return res.status(sharedOtpCheck.status || 403).json(sharedOtpCheck.body);
            }
            const result = await resolveOrExpireSharedQuiz(rawShareId, {
                getFirestoreDoc: getFirestoreDocFn,
                deleteFirestoreDoc: deleteFirestoreDocFn,
                patchFirestoreDoc: patchFirestoreDocFn,
                writeSystemAuditLog: writeSystemAuditLogFn,
                getR2Json: getR2JsonFn,
                r2Bucket: deps.r2Bucket || req.r2Bucket || null,
                env: req.env || process.env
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
        if (caller.uid && caller.decoded) {
            const getOtpCheck = await (deps.checkUserOtpRequirement || defaultCheckUserOtpRequirement)(req, caller.decoded, req.env || null, deps);
            if (!getOtpCheck.ok) {
                return res.status(getOtpCheck.status || 403).json(getOtpCheck.body);
            }
        }

        // Authenticated on-demand quiz fetch (transparently resolves R2-archived quizzes without re-writing to Firestore)
        if (req.query?.quizId !== undefined && String(req.query?.quizStats || '') !== '1' && String(req.query?.quizTakes || '') !== '1') {
            if (!caller.uid) {
                return res.status(401).json({ error: 'Unauthorized: Sign in required to read saved quizzes.' });
            }
            if (caller.role !== 'admin' && !isEffectiveAgeVerified(caller.decoded)) {
                return res.status(403).json(buildAgeVerificationRequiredBody(caller.decoded));
            }
            if (!serverConfigured) {
                return res.status(503).json({ error: 'Cloud storage unavailable.' });
            }
            const quizId = String(req.query.quizId || '').trim();
            if (!quizId) {
                return res.status(400).json({ error: 'Missing quizId.' });
            }
            const docId = encodeFirestoreDocId(quizId);
            const doc = await getFirestoreDocFn(`users/${caller.uid}/quizzes/${docId}`).catch(() => null);
            if (!doc) {
                return res.status(404).json({ error: 'Quiz not found.' });
            }
            res.setHeader('Cache-Control', 'no-store');
            if (doc.archivedToR2 === true || (!Array.isArray(doc.questions) && doc.r2Key)) {
                if (!isR2ConfiguredFn(r2Context) && typeof deps.getR2Json !== 'function') {
                    return res.status(503).json({ error: 'Archive storage (R2) is temporarily unavailable.', code: 'R2_UNAVAILABLE' });
                }
                const expectedPrefix = `users/${encodeURIComponent(caller.uid)}/generated-quizzes/`;
                const candidateR2Key = String(doc.r2Key || '').trim();
                const r2Key = isOwnedR2Key(candidateR2Key, expectedPrefix)
                    ? candidateR2Key
                    : buildGeneratedQuizKey(caller.uid, quizId);
                let r2Quiz = null;
                try {
                    r2Quiz = await getR2JsonFn(r2Key, r2Context);
                } catch {
                    return res.status(503).json({ error: 'Archive storage (R2) is temporarily unavailable.', code: 'R2_UNAVAILABLE' });
                }
                if (!r2Quiz) {
                    return res.status(404).json({ error: 'Archived quiz payload not found in R2.' });
                }
                res.setHeader('Cache-Control', 'private, max-age=300');
                return res.status(200).json({
                    ok: true,
                    source: 'r2',
                    archivedToR2: true,
                    quiz: stripInternalDocFields(r2Quiz)
                });
            }
            return res.status(200).json({ ok: true, source: 'firestore', archivedToR2: false, quiz: stripInternalDocFields(doc) });
        }

        // Authenticated R2 read endpoint: archived >30-day solo quiz takes
        if (String(req.query?.quizTakes || '') === '1') {
            if (!caller.uid) {
                return res.status(401).json({ error: 'Unauthorized: Sign in required to read archived takes.' });
            }
            if (caller.role !== 'admin' && !isEffectiveAgeVerified(caller.decoded)) {
                return res.status(403).json(buildAgeVerificationRequiredBody(caller.decoded));
            }
            const quizId = String(req.query?.quizId || '').trim();
            if (!quizId) {
                return res.status(400).json({ error: 'Missing quizId.' });
            }
            if (!serverConfigured) {
                return res.status(503).json({ error: 'Cloud storage unavailable.' });
            }
            const docId = encodeFirestoreDocId(quizId);
            const takesDoc = await getFirestoreDocFn(`users/${caller.uid}/takes/${docId}`).catch(() => null);
            if (!takesDoc) {
                return res.status(404).json({ error: 'Takes document not found.' });
            }
            const expectedTakesPrefix = `stats/quiz/${encodeURIComponent(caller.uid)}/`;
            const requestedR2Key = String(req.query?.r2Key || '').trim();
            const allowedKeys = new Set();
            if (isOwnedR2Key(takesDoc.latestR2Key, expectedTakesPrefix)) {
                allowedKeys.add(String(takesDoc.latestR2Key).trim());
            }
            if (Array.isArray(takesDoc.items)) {
                takesDoc.items.forEach((it) => {
                    if (isOwnedR2Key(it?.r2Key, expectedTakesPrefix)) {
                        allowedKeys.add(String(it.r2Key).trim());
                    }
                });
            }
            const targetKey = requestedR2Key && allowedKeys.has(requestedR2Key)
                ? requestedR2Key
                : (isOwnedR2Key(takesDoc.latestR2Key, expectedTakesPrefix)
                    ? String(takesDoc.latestR2Key).trim()
                    : Array.from(allowedKeys)[0] || '');
            if (!targetKey) {
                return res.status(200).json({ ok: true, source: 'firestore', items: Array.isArray(takesDoc.items) ? takesDoc.items : [] });
            }
            if (!isOwnedR2Key(targetKey, expectedTakesPrefix)) {
                return res.status(403).json({ error: 'Forbidden: Archived takes key does not belong to this account.' });
            }
            if (!isR2ConfiguredFn(r2Context) && typeof deps.getR2Json !== 'function') {
                return res.status(503).json({ error: 'Archive storage (R2) is temporarily unavailable.', code: 'R2_UNAVAILABLE' });
            }
            let archivedPayload = null;
            try {
                archivedPayload = await getR2JsonFn(targetKey, r2Context);
            } catch {
                return res.status(503).json({ error: 'Archive storage (R2) is temporarily unavailable.', code: 'R2_UNAVAILABLE' });
            }
            if (!archivedPayload || !Array.isArray(archivedPayload.items)) {
                return res.status(404).json({ error: 'Archived quiz takes not found in R2.' });
            }
            res.setHeader('Cache-Control', 'private, max-age=300');
            return res.status(200).json({ ok: true, source: 'r2', items: archivedPayload.items });
        }

        // Authenticated R2 read endpoint: archived >30-day taken live quiz record
        if (String(req.query?.liveJoined || '') === '1') {
            if (!caller.uid) {
                return res.status(401).json({ error: 'Unauthorized: Sign in required to read archived live session.' });
            }
            if (caller.role !== 'admin' && !isEffectiveAgeVerified(caller.decoded)) {
                return res.status(403).json(buildAgeVerificationRequiredBody(caller.decoded));
            }
            const sessionId = String(req.query?.sessionId || '').trim();
            if (!sessionId) {
                return res.status(400).json({ error: 'Missing sessionId.' });
            }
            if (!serverConfigured) {
                return res.status(503).json({ error: 'Cloud storage unavailable.' });
            }
            const docId = encodeFirestoreDocId(sessionId);
            const joinedDoc = await getFirestoreDocFn(`users/${caller.uid}/liveJoinedHistory/${docId}`).catch(() => null);
            if (!joinedDoc) {
                return res.status(404).json({ error: 'Taken live record not found.' });
            }
            if (!joinedDoc.archivedToR2 && Array.isArray(joinedDoc.answerReview) && joinedDoc.answerReview.length > 0) {
                res.setHeader('Cache-Control', 'no-store');
                return res.status(200).json({ ok: true, source: 'firestore', record: stripInternalDocFields(joinedDoc) });
            }
            if (!isR2ConfiguredFn(r2Context) && typeof deps.getR2Json !== 'function') {
                return res.status(503).json({ error: 'Archive storage (R2) is temporarily unavailable.', code: 'R2_UNAVAILABLE' });
            }
            const expectedJoinedPrefix = `stats/live-joined/${encodeURIComponent(caller.uid)}/`;
            const candidateJoinedKey = String(joinedDoc.r2Key || '').trim();
            const r2Key = isOwnedR2Key(candidateJoinedKey, expectedJoinedPrefix)
                ? candidateJoinedKey
                : buildLiveJoinedKey(caller.uid, sessionId);
            let r2Record = null;
            try {
                r2Record = await getR2JsonFn(r2Key, r2Context);
            } catch {
                return res.status(503).json({ error: 'Archive storage (R2) is temporarily unavailable.', code: 'R2_UNAVAILABLE' });
            }
            if (!r2Record) {
                return res.status(404).json({ error: 'Archived taken live record not found in R2.' });
            }
            res.setHeader('Cache-Control', 'private, max-age=300');
            return res.status(200).json({ ok: true, source: 'r2', record: stripInternalDocFields(r2Record) });
        }

        // Authenticated R2 read endpoint: standard quiz attempt stats
        if (String(req.query?.quizStats || '') === '1') {
            if (!caller.uid) {
                return res.status(401).json({ error: 'Unauthorized: Sign in required to read quiz statistics.' });
            }
            if (caller.role !== 'admin' && !isEffectiveAgeVerified(caller.decoded)) {
                return res.status(403).json(buildAgeVerificationRequiredBody(caller.decoded));
            }
            const targetUid = String(req.query?.uid || caller.uid).trim();
            if (targetUid !== caller.uid) {
                return res.status(403).json({ error: 'Forbidden: Only the quiz owner can access these statistics.' });
            }
            const quizId = String(req.query?.quizId || '').trim();
            const attemptId = String(req.query?.attemptId || '').trim();
            if (!quizId || !attemptId) {
                return res.status(400).json({ error: 'Missing quizId or attemptId.' });
            }
            if (!isR2ConfiguredFn(r2Context) && typeof deps.getR2Json !== 'function') {
                return res.status(503).json({ error: 'R2 storage is not configured.' });
            }
            const statsKey = buildQuizStatsKey(caller.uid, quizId, attemptId);
            const stats = await getR2JsonFn(statsKey, r2Context).catch(() => null);
            if (!stats) {
                return res.status(404).json({ error: 'Quiz attempt statistics not found.' });
            }
            res.setHeader('Cache-Control', 'private, max-age=300');
            return res.status(200).json({ ok: true, source: 'r2', stats: stripInternalDocFields(stats) });
        }

        // Authenticated R2 read endpoint: live quiz statistics (host or participant only)
        if (String(req.query?.liveStats || '') === '1') {
            if (!caller.uid) {
                return res.status(401).json({ error: 'Unauthorized: Sign in required to read live statistics.' });
            }
            if (caller.role !== 'admin' && !isEffectiveAgeVerified(caller.decoded)) {
                return res.status(403).json(buildAgeVerificationRequiredBody(caller.decoded));
            }
            const sessionId = String(req.query?.sessionId || '').trim();
            if (!sessionId) {
                return res.status(400).json({ error: 'Missing sessionId.' });
            }
            if (!isR2ConfiguredFn(r2Context) && typeof deps.getR2Json !== 'function') {
                return res.status(503).json({ error: 'Archive storage (R2) is temporarily unavailable.', code: 'R2_UNAVAILABLE' });
            }
            const statsKey = buildLiveStatsKey(sessionId);
            let stats = null;
            try {
                stats = await getR2JsonFn(statsKey, r2Context);
            } catch {
                return res.status(503).json({ error: 'Archive storage (R2) is temporarily unavailable.', code: 'R2_UNAVAILABLE' });
            }
            if (!stats) {
                return res.status(404).json({ error: 'Live statistics not found.' });
            }
            if (!isAuthorizedForLiveArchive(caller.uid, stats)) {
                return res.status(403).json({ error: 'Forbidden: Only the host or participants can access these live statistics.' });
            }
            res.setHeader('Cache-Control', 'private, max-age=300');
            return res.status(200).json({ ok: true, source: 'r2', stats: stripInternalDocFields(stats) });
        }

        // Authenticated R2 read endpoint: archived live quiz (host or participant only)
        if (String(req.query?.liveQuiz || '') === '1') {
            if (!caller.uid) {
                return res.status(401).json({ error: 'Unauthorized: Sign in required to read archived live quizzes.' });
            }
            if (caller.role !== 'admin' && !isEffectiveAgeVerified(caller.decoded)) {
                return res.status(403).json(buildAgeVerificationRequiredBody(caller.decoded));
            }
            const sessionId = String(req.query?.sessionId || '').trim();
            if (!sessionId) {
                return res.status(400).json({ error: 'Missing sessionId.' });
            }
            if (!isR2ConfiguredFn(r2Context) && typeof deps.getR2Json !== 'function') {
                return res.status(503).json({ error: 'R2 storage is not configured.' });
            }
            const liveQuizKey = buildLiveQuizKey(sessionId);
            const liveQuiz = await getR2JsonFn(liveQuizKey, r2Context).catch(() => null);
            if (!liveQuiz) {
                return res.status(404).json({ error: 'Archived live quiz not found.' });
            }
            if (!isAuthorizedForLiveArchive(caller.uid, liveQuiz)) {
                return res.status(403).json({ error: 'Forbidden: Only the host or participants can access this archived live quiz.' });
            }
            res.setHeader('Cache-Control', 'no-store');
            return res.status(200).json({
                ok: true,
                source: 'r2',
                liveQuiz: redactLiveQuizForParticipant(liveQuiz, caller.uid)
            });
        }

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

        const auditMaxPerMin = tokenActor ? 60 : 10;
        const auditRate = checkRateLimitFn(`audit_${tokenActor ? tokenActor.uid : clientIp}`, auditMaxPerMin, 60 * 1000);
        if (!auditRate.allowed) {
            res.setHeader('Retry-After', String(auditRate.retryAfterSeconds));
            return res.status(429).json({ error: 'Too many audit events.' });
        }
        if (!serverConfigured) {
            return res.status(200).json({ ok: true, accepted: 0, skipped: true });
        }

        const maxBatch = tokenActor ? 50 : 3;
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

        const written = await Promise.all(writeTasks);
        const acceptedCount = written.filter(Boolean).length;

        if (acceptedCount > 0 && tokenActor?.uid && serverConfigured) {
            patchFirestoreDocFn(`users/${tokenActor.uid}`, {
                lastOnlineAtMs: nowMs,
                lastOnlineAt: new Date(nowMs).toISOString()
            }).catch(() => {});
        }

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

    const postOtpCheck = await (deps.checkUserOtpRequirement || defaultCheckUserOtpRequirement)(req, decoded, req.env || null, deps);
    if (!postOtpCheck.ok) {
        logSecurityEvent('USER_OTP_REQUIRED', { ip: clientIp, uid: decoded.uid, route: 'cloud-sync', action, reason: postOtpCheck.reason });
        return res.status(postOtpCheck.status || 403).json(postOtpCheck.body);
    }

    if (!serverConfigured) {
        return res.status(503).json({
            error: 'Cloud Storage Server Unavailable',
            code: 'SERVER_NOT_CONFIGURED',
            message: 'Server-side Firebase Service Account credentials are not configured.'
        });
    }

    const caller = await resolveCallerQuotaTier(req, { ...quotaDeps, decoded });
    const uid = caller.uid || decoded.uid;
    const actorEmail = decoded.email || null;
    const tierInfo = caller.tierInfo;

    const writeRateCheck = await (deps.checkRateLimit
        ? deps.checkRateLimit(`cloud_sync_post:${uid}`, 120, 60_000)
        : defaultCheckDistributedRateLimit(`cloud_sync_post:${uid}`, 120, 60_000, { env: req.env || null }));
    if (!writeRateCheck.allowed) {
        res.setHeader('Retry-After', String(writeRateCheck.retryAfterSeconds));
        return res.status(429).json({
            error: 'Too many cloud sync requests. Please wait a moment and try again.',
            retryAfterSeconds: writeRateCheck.retryAfterSeconds
        });
    }

    if (action === 'deleteAccountData') {
        try {
            const deletionResult = await requestAccountDeletionFn(
                req.env || null,
                uid,
                {
                    email: actorEmail,
                    displayName: decoded.name || null,
                    ipHash: shortIpHash,
                    appOrigin: req.headers?.origin || null,
                    deps: {
                        getAuthUser: getAuthUserFn,
                        updateAuthUser: updateAuthUserFn,
                        revokeAuthUserSessions: revokeAuthUserSessionsFn,
                        getFirestoreDoc: getFirestoreDocFn,
                        setFirestoreDoc: setFirestoreDocFn,
                        patchFirestoreDoc: patchFirestoreDocFn,
                        deleteFirestoreDoc: deleteFirestoreDocFn,
                        writeSystemAuditLog: writeSystemAuditLogFn,
                        ...(deps.sendResendEmail ? { sendResendEmail: deps.sendResendEmail } : {})
                    }
                }
            );
            logSecurityEvent('ACCOUNT_DELETION_SCHEDULED', {
                uid,
                scheduledDeleteAt: deletionResult.scheduledDeleteAt
            });
            return res.status(200).json(deletionResult);
        } catch (delErr) {
            const status = Number(delErr?.status) || 500;
            console.error('[api/cloud-sync] deleteAccountData scheduling error:', delErr);
            return res.status(status).json({
                error: status < 500 ? delErr.message : 'Failed to schedule account deletion.'
            });
        }
    }

    // Enforce Option A age verification on all protected cloud-sync POST mutations
    // (account deletion and audit logging remain permitted above)
    if (!isEffectiveAgeVerified(decoded)) {
        return res.status(403).json(buildAgeVerificationRequiredBody(decoded));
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
        if (projectedBytes > tierInfo.maxStorageBytes && projectedBytes >= ledger.totalBytes) {
            logSecurityEvent('CLOUD_STORAGE_QUOTA_BLOCKED', {
                uid,
                tier: tierInfo.tier,
                usedBytes: ledger.totalBytes,
                projectedBytes,
                maxBytes: tierInfo.maxStorageBytes
            });
            recordUserAuditAndTouchOnline(uid, {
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
            const quizId = String(body.quizId || '').trim();
            const cleanQuiz = stripServerManagedFields(sanitizeForServerFirestore(body.quizData));
            if (!quizId || quizId.length > 512 || !cleanQuiz || typeof cleanQuiz !== 'object' || Array.isArray(cleanQuiz)) {
                return res.status(400).json({ error: 'Invalid quizId or quizData.' });
            }
            const docId = encodeFirestoreDocId(quizId);
            if (!isSafeFirestoreDocId(docId)) {
                return res.status(400).json({ error: 'Invalid quizId.' });
            }
            const payload = { ...cleanQuiz, _quizKey: quizId, updatedAt: new Date().toISOString() };
            if (typeof payload.fileName === 'string') payload.fileName = payload.fileName.trim().slice(0, 250);
            if (typeof payload.title === 'string') payload.title = payload.title.trim().slice(0, 250);
            nextDocBytes[`quizzes/${docId}`] = measureUtf8Bytes(payload);

            const quotaErr = assertQuotaAllowsProjected();
            if (quotaErr) return res.status(413).json(quotaErr);

            await setFirestoreDocFn(`users/${uid}/quizzes/${docId}`, payload);
            const updatedLedger = await checkAndCommitLedger();
            recordUserAuditAndTouchOnline(uid, {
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
            const rawQuizId = String(body.quizId || '').trim();
            const rawDocId = String(body.docId || '').trim();
            if (!rawQuizId && !rawDocId) {
                return res.status(400).json({ error: 'Missing quizId or docId.' });
            }
            if (rawDocId && !isSafeFirestoreDocId(rawDocId)) {
                return res.status(400).json({ error: 'Invalid docId.' });
            }
            const docId = rawDocId || encodeFirestoreDocId(rawQuizId);
            if (!isSafeFirestoreDocId(docId)) {
                return res.status(400).json({ error: 'Invalid docId.' });
            }
            const resolvedQuizId = rawQuizId || decodeFirestoreDocId(docId);
            delete nextDocBytes[`quizzes/${docId}`];
            delete nextDocBytes[`takes/${docId}`];

            const existingDeletedMeta = await getFirestoreDocFn(`users/${uid}/meta/deletedKeys`).catch(() => null);
            const nextDeletedMap = {
                ...(existingDeletedMeta?.map && typeof existingDeletedMeta.map === 'object' ? existingDeletedMeta.map : {}),
                [resolvedQuizId]: Date.now()
            };

            await Promise.all([
                deleteFirestoreDocFn(`users/${uid}/quizzes/${docId}`),
                deleteFirestoreDocFn(`users/${uid}/takes/${docId}`).catch(() => {}),
                deleteR2KeyFn(buildGeneratedQuizKey(uid, resolvedQuizId), r2Context).catch(() => null),
                deleteR2ByPrefixFn(`stats/quiz/${encodeURIComponent(uid)}/${encodeURIComponent(resolvedQuizId)}/`, r2Context).catch(() => null),
                setFirestoreDocFn(`users/${uid}/meta/deletedKeys`, {
                    map: sanitizeForServerFirestore(nextDeletedMap) || {},
                    updatedAt: new Date().toISOString()
                }).catch(() => {})
            ]);
            const updatedLedger = await checkAndCommitLedger();
            recordUserAuditAndTouchOnline(uid, {
                category: 'quiz',
                action: 'quiz_deleted',
                severity: 'warning',
                actorType: 'user',
                actorUid: uid,
                actorEmail,
                targetUid: uid,
                targetId: resolvedQuizId,
                summary: `Deleted quiz ${resolvedQuizId} from cloud library`,
                details: { quizId: resolvedQuizId, docId },
                source: 'server',
                ipHash: shortIpHash
            }).catch(() => {});
            return res.status(200).json({ ok: true, storage: formatStorageStatus(updatedLedger, tierInfo) });
        }

        if (action === 'deleteTakes') {
            const rawQuizId = String(body.quizId || '').trim();
            const rawDocId = String(body.docId || '').trim();
            if (!rawQuizId && !rawDocId) {
                return res.status(400).json({ error: 'Missing quizId or docId.' });
            }
            if (rawDocId && !isSafeFirestoreDocId(rawDocId)) {
                return res.status(400).json({ error: 'Invalid docId.' });
            }
            const docId = rawDocId || encodeFirestoreDocId(rawQuizId);
            if (!isSafeFirestoreDocId(docId)) {
                return res.status(400).json({ error: 'Invalid docId.' });
            }
            const resolvedQuizId = rawQuizId || decodeFirestoreDocId(docId);
            delete nextDocBytes[`takes/${docId}`];

            await Promise.all([
                deleteFirestoreDocFn(`users/${uid}/takes/${docId}`),
                deleteR2ByPrefixFn(`stats/quiz/${encodeURIComponent(uid)}/${encodeURIComponent(resolvedQuizId)}/`, r2Context).catch(() => null)
            ]);
            const updatedLedger = await checkAndCommitLedger();
            recordUserAuditAndTouchOnline(uid, {
                category: 'quiz',
                action: 'quiz_takes_deleted',
                severity: 'warning',
                actorType: 'user',
                actorUid: uid,
                actorEmail,
                targetUid: uid,
                targetId: resolvedQuizId,
                summary: `Deleted retake history for ${resolvedQuizId}`,
                details: { quizId: resolvedQuizId, docId },
                source: 'server',
                ipHash: shortIpHash
            }).catch(() => {});
            return res.status(200).json({ ok: true, storage: formatStorageStatus(updatedLedger, tierInfo) });
        }

        if (action === 'deleteLiveReports') {
            const rawDocIds = Array.isArray(body.docIds) ? body.docIds : [];
            const rawSessionIds = Array.isArray(body.sessionIds) ? body.sessionIds : [];
            for (const rawId of rawDocIds) {
                const candidate = String(rawId || '').trim();
                if (candidate && !isSafeFirestoreDocId(candidate)) {
                    return res.status(400).json({ error: 'Invalid docId.' });
                }
            }
            const targetDocIds = Array.from(new Set([
                ...rawDocIds.map((id) => String(id || '').trim()),
                ...rawSessionIds.map((sid) => String(sid || '').trim()).filter(Boolean).map((sid) => encodeFirestoreDocId(sid))
            ].filter((id) => isSafeFirestoreDocId(id)))).slice(0, 50);

            if (targetDocIds.length === 0) {
                return res.status(400).json({ error: 'Missing sessionIds or docIds.' });
            }

            await Promise.all(targetDocIds.map(async (docId) => {
                await deleteFirestoreDocFn(`users/${uid}/liveReports/${docId}`);
                delete nextDocBytes[`liveReports/${docId}`];
                const sessionId = decodeFirestoreDocId(docId);
                if (sessionId) {
                    const liveStatsKey = buildLiveStatsKey(sessionId);
                    const storedStats = await getR2JsonFn(liveStatsKey, r2Context).catch(() => null);
                    if (storedStats && String(storedStats.hostUid || '') === String(uid)) {
                        await deleteR2KeyFn(liveStatsKey, r2Context).catch(() => null);
                    }
                }
            }));
            const updatedLedger = await checkAndCommitLedger();
            recordUserAuditAndTouchOnline(uid, {
                category: 'live',
                action: 'live_report_deleted',
                severity: 'warning',
                actorType: 'user',
                actorUid: uid,
                actorEmail,
                targetUid: uid,
                targetId: targetDocIds.length === 1 ? decodeFirestoreDocId(targetDocIds[0]) : null,
                summary: targetDocIds.length === 1
                    ? `Deleted hosted live report (${decodeFirestoreDocId(targetDocIds[0])})`
                    : `Deleted ${targetDocIds.length} hosted live reports`,
                details: { count: targetDocIds.length, docIds: targetDocIds.slice(0, 10) },
                source: 'server',
                ipHash: shortIpHash
            }).catch(() => {});
            return res.status(200).json({ ok: true, deletedDocIds: targetDocIds, storage: formatStorageStatus(updatedLedger, tierInfo) });
        }

        if (action === 'deleteLiveJoinedRecords') {
            const rawDocIds = Array.isArray(body.docIds) ? body.docIds : [];
            const rawSessionIds = Array.isArray(body.sessionIds) ? body.sessionIds : [];
            for (const rawId of rawDocIds) {
                const candidate = String(rawId || '').trim();
                if (candidate && !isSafeFirestoreDocId(candidate)) {
                    return res.status(400).json({ error: 'Invalid docId.' });
                }
            }
            const targetDocIds = Array.from(new Set([
                ...rawDocIds.map((id) => String(id || '').trim()),
                ...rawSessionIds.map((sid) => String(sid || '').trim()).filter(Boolean).map((sid) => encodeFirestoreDocId(sid))
            ].filter((id) => isSafeFirestoreDocId(id)))).slice(0, 50);

            if (targetDocIds.length === 0) {
                return res.status(400).json({ error: 'Missing sessionIds or docIds.' });
            }

            await Promise.all(targetDocIds.map(async (docId) => {
                const rawSid = decodeFirestoreDocId(docId);
                if (isR2ConfiguredFn(r2Context) || typeof deps.deleteR2Key === 'function') {
                    await deleteR2KeyFn(buildLiveJoinedKey(uid, rawSid), r2Context).catch(() => {});
                }
                await deleteFirestoreDocFn(`users/${uid}/liveJoinedHistory/${docId}`);
                delete nextDocBytes[`liveJoinedHistory/${docId}`];
            }));
            const updatedLedger = await checkAndCommitLedger();
            recordUserAuditAndTouchOnline(uid, {
                category: 'live',
                action: 'live_joined_deleted',
                severity: 'warning',
                actorType: 'user',
                actorUid: uid,
                actorEmail,
                targetUid: uid,
                targetId: targetDocIds.length === 1 ? decodeFirestoreDocId(targetDocIds[0]) : null,
                summary: targetDocIds.length === 1
                    ? `Deleted joined live quiz record (${decodeFirestoreDocId(targetDocIds[0])})`
                    : `Deleted ${targetDocIds.length} joined live quiz records`,
                details: { count: targetDocIds.length, docIds: targetDocIds.slice(0, 10) },
                source: 'server',
                ipHash: shortIpHash
            }).catch(() => {});
            return res.status(200).json({ ok: true, deletedDocIds: targetDocIds, storage: formatStorageStatus(updatedLedger, tierInfo) });
        }

        if (action === 'deleteActiveLiveRoom') {
            const roomCode = String(body.roomCode || '').trim().toUpperCase();
            if (!/^[A-Z0-9]{4,10}$/.test(roomCode)) {
                return res.status(400).json({ error: 'Invalid roomCode.' });
            }

            const [room, keyData] = await Promise.all([
                getRtdbJsonFn(`liveSessions/${roomCode}`).catch(() => null),
                getRtdbJsonFn(`liveSessionKeys/${roomCode}`).catch(() => null)
            ]);

            if (!room || typeof room !== 'object') {
                return res.status(200).json({ ok: true, alreadyDeleted: true, archivedPlayers: 0 });
            }

            if (String(room.hostUid || '') !== String(uid)) {
                return res.status(403).json({
                    error: 'Forbidden: Only the room host can delete this live room.'
                });
            }

            const playersMap = room.players && typeof room.players === 'object' ? room.players : {};
            const playerEntries = Object.entries(playersMap).filter(([, p]) => p && typeof p === 'object');
            const leaderboard = buildLiveLeaderboard(playersMap);
            const participantUids = Object.keys(playersMap);

            const rawQuestions = room.questionsPublic;
            const questions = Array.isArray(rawQuestions)
                ? rawQuestions
                : (rawQuestions && typeof rawQuestions === 'object'
                    ? Object.keys(rawQuestions).sort((a, b) => Number(a) - Number(b)).map((k) => rawQuestions[k])
                    : []);
            const totalQuestions = Number(room.totalQuestions) || questions.length;
            const rematchNum = Number(room.rematchCount) || 0;
            const createdAt = Number(room.createdAt) || Date.now();
            const endedAt = Number(room.endedAt) || Date.now();
            const sessionId = rematchNum > 0 ? `${roomCode}_${createdAt}_r${rematchNum}` : `${roomCode}_${createdAt}`;
            const liveSeriesKey = (typeof room.liveSeriesKey === 'string' && room.liveSeriesKey.trim())
                ? room.liveSeriesKey.trim()
                : (room.sourceQuizKey
                    ? `quiz:${room.hostUid || 'host'}:${String(room.sourceQuizKey).trim()}`
                    : `room:${roomCode}_${createdAt}`);
            const roomStarted = String(room.status || 'lobby') !== 'lobby';
            const keyAnswers = keyData?.answers || {};

            let archivedPlayers = 0;
            const nowIso = new Date().toISOString();
            const archiveTargets = playerEntries.filter(([, p]) => (
                roomStarted || (Number(p.answeredCount) || 0) > 0 || (Number(p.score) || 0) > 0
            ));

            if (isR2ConfiguredFn(r2Context)) {
                const liveStatsKey = buildLiveStatsKey(sessionId);
                const liveQuizKey = buildLiveQuizKey(sessionId);
                await Promise.all([
                    archiveR2JsonFn(
                        liveStatsKey,
                        {
                            sessionId,
                            roomCode,
                            hostUid: String(room.hostUid || uid),
                            participantUids,
                            quizTitle: String(room.quizTitle || 'Live Quiz'),
                            totalQuestions,
                            playerCount: leaderboard.length,
                            leaderboard,
                            createdAt,
                            endedAt,
                            archivedAt: nowIso
                        },
                        { sessionId, roomCode, hostUid: String(room.hostUid || uid), type: 'live-stats' },
                        { bucket: r2Context?.bucket || r2Context, env: r2Context?.env, verifyContent: true }
                    ).catch(() => null),
                    archiveR2JsonFn(
                        liveQuizKey,
                        {
                            ...room,
                            sessionId,
                            roomCode,
                            hostUid: String(room.hostUid || uid),
                            participantUids,
                            archivedAt: nowIso
                        },
                        { sessionId, roomCode, hostUid: String(room.hostUid || uid), type: 'live-quiz' },
                        { bucket: r2Context?.bucket || r2Context, env: r2Context?.env, verifyContent: true }
                    ).catch(() => null)
                ]);
            }

            await Promise.all(archiveTargets.map(async ([playerUid, p]) => {
                try {
                    const userDoc = await getFirestoreDocFn(`users/${playerUid}`).catch(() => null);
                    if (!userDoc) return;

                    const docId = encodeFirestoreDocId(sessionId);
                    const existingJoined = await getFirestoreDocFn(`users/${playerUid}/liveJoinedHistory/${docId}`).catch(() => null);
                    if (existingJoined) return;

                    const rankIdx = leaderboard.findIndex((entry) => entry.uid === playerUid);
                    const rank = rankIdx >= 0 ? rankIdx + 1 : 0;
                    const answeredCount = Number(p.answeredCount) || 0;
                    const correctCount = Number(p.correctCount) || 0;
                    const accuracyPct = answeredCount > 0 ? Math.round((correctCount / answeredCount) * 100) : 0;

                    const answerReview = questions.map((_, step) => {
                        const canonicalIdx = (room.questionOrderMode === 'per_player' && Array.isArray(p.questionOrder) && step < p.questionOrder.length)
                            ? (Number.isFinite(Number(p.questionOrder[step])) ? Number(p.questionOrder[step]) : step)
                            : step;
                        const q = questions[canonicalIdx] || {};
                        const ans = room.answers?.[canonicalIdx]?.[playerUid] || null;
                        const rev = room.revealedAnswer?.[canonicalIdx]
                            || room.revealedPerPlayer?.[step]?.[playerUid]
                            || keyAnswers?.[canonicalIdx]
                            || null;
                        const correctAnswer = (Array.isArray(rev?.correctAnswer)
                            ? rev.correctAnswer.join(', ')
                            : String(rev?.correctAnswer ?? '—')).slice(0, 300);
                        const userChoice = (ans
                            ? (Array.isArray(ans.choice) ? ans.choice.join(', ') : String(ans.choice))
                            : 'No answer').slice(0, 300);
                        return {
                            step: step + 1,
                            prompt: String(q?.prompt || '').slice(0, 300),
                            userChoice,
                            correctAnswer,
                            isCorrect: typeof ans?.isCorrect === 'boolean' ? ans.isCorrect : null,
                            pointsAwarded: Number(ans?.pointsAwarded) || 0,
                            explanation: String(rev?.explanation || '').slice(0, 500)
                        };
                    });

                    const joinedPayload = sanitizeForServerFirestore({
                        sessionId,
                        roomCode,
                        participantUid: String(playerUid),
                        didParticipate: true,
                        hostUid: String(room.hostUid || ''),
                        sourceQuizKey: room.sourceQuizKey || null,
                        liveSeriesKey,
                        rematchCount: rematchNum,
                        quizTitle: String(room.quizTitle || 'Live Quiz'),
                        hostName: String(room.hostName || 'Host'),
                        nickname: String(p.nickname || 'Participant'),
                        totalQuestions,
                        rank,
                        playerCount: leaderboard.length,
                        score: Number(p.score) || 0,
                        correctCount,
                        answeredCount,
                        accuracyPct,
                        bestStreak: Number(p.bestStreak) || Number(p.streak) || 0,
                        topLeaderboard: leaderboard.slice(0, 10),
                        answerReview,
                        endedAt,
                        createdAt,
                        savedAt: nowIso
                    });

                    const joinedBytes = measureUtf8Bytes(joinedPayload);
                    if (joinedBytes > 64 * 1024) {
                        return;
                    }

                    const pLedger = await getFirestoreDocFn(`users/${playerUid}/meta/storageQuota`).catch(() => null);
                    const pMaxBytes = userDoc?.subscription?.plan === 'pro'
                        ? TIER_LIMITS.pro.maxStorageBytes
                        : TIER_LIMITS.free.maxStorageBytes;
                    if (pLedger && pLedger.docBytes && typeof pLedger.docBytes === 'object') {
                        const pNextDocBytes = {
                            ...pLedger.docBytes,
                            [`liveJoinedHistory/${docId}`]: joinedBytes
                        };
                        const pSummary = sumLedgerFromDocBytes(pNextDocBytes);
                        if (pSummary.totalBytes > pMaxBytes) {
                            return;
                        }
                        await setFirestoreDocFn(`users/${playerUid}/liveJoinedHistory/${docId}`, joinedPayload);
                        await setFirestoreDocFn(`users/${playerUid}/meta/storageQuota`, {
                            totalBytes: pSummary.totalBytes,
                            quizCount: pSummary.quizCount,
                            docBytes: pNextDocBytes,
                            reconciledAt: pLedger.reconciledAt || Date.now(),
                            updatedAt: nowIso
                        }).catch(() => {});
                    } else {
                        const existingTotal = Number(pLedger?.totalBytes) || 0;
                        if (existingTotal + joinedBytes > pMaxBytes) {
                            return;
                        }
                        await setFirestoreDocFn(`users/${playerUid}/liveJoinedHistory/${docId}`, joinedPayload);
                    }
                    archivedPlayers++;
                } catch (archiveErr) {
                    console.warn(`[cloud-sync] Failed to preserve joined record for ${playerUid} in room ${roomCode}:`, archiveErr);
                }
            }));

            await Promise.all([
                deleteRtdbNodeFn(`liveSessionKeys/${roomCode}`),
                deleteRtdbNodeFn(`liveSessions/${roomCode}`)
            ]);

            recordUserAuditAndTouchOnline(uid, {
                category: 'live',
                action: 'live_room_ended',
                severity: 'info',
                actorType: 'user',
                actorUid: uid,
                actorEmail,
                targetUid: uid,
                targetId: roomCode,
                summary: `Host deleted active live room ${roomCode} (preserved ${archivedPlayers} participant record${archivedPlayers === 1 ? '' : 's'})`,
                details: { roomCode, deletedByHost: true, archivedPlayers },
                source: 'server',
                ipHash: shortIpHash
            }).catch(() => {});

            return res.status(200).json({ ok: true, roomCode });
        }

        // Direct-to-R2 Standard Quiz Attempt Telemetry (keeps only lightweight summary counters in Firestore)
        if (action === 'saveQuizStats') {
            const quizId = String(body.quizId || '').trim();
            const attemptId = String(body.attemptId || `${Date.now()}`).trim();
            const statsData = stripServerManagedFields(sanitizeForServerFirestore(body.statsData));
            if (!quizId || quizId.length > 512 || !attemptId || attemptId.length > 128 || !statsData || typeof statsData !== 'object' || Array.isArray(statsData)) {
                return res.status(400).json({ error: 'Invalid quizId or statsData.' });
            }
            const docId = encodeFirestoreDocId(quizId);
            if (!isSafeFirestoreDocId(docId)) {
                return res.status(400).json({ error: 'Invalid quizId.' });
            }
            const r2Key = buildQuizStatsKey(uid, quizId, attemptId);
            const nowIso = new Date().toISOString();
            const r2Payload = {
                ...statsData,
                uid,
                quizId,
                attemptId,
                savedAt: nowIso
            };

            const existingSummary = await getFirestoreDocFn(`users/${uid}/takes/${docId}`).catch(() => null);
            const prevCount = Number(existingSummary?.attemptCount) || (Array.isArray(existingSummary?.items) ? existingSummary.items.length : 0);
            const score = Number(statsData.score ?? statsData.percentage ?? 0) || 0;
            const prevBest = Number(existingSummary?.bestScore) || 0;
            const r2WillWrite = Boolean(isR2ConfiguredFn(r2Context) || typeof deps.putR2Json === 'function');
            let r2Size = measureUtf8Bytes(r2Payload);

            const summaryDoc = sanitizeForServerFirestore({
                _quizKey: quizId,
                attemptCount: prevCount + 1,
                lastScore: score,
                bestScore: Math.max(prevBest, score),
                lastAttemptAt: nowIso,
                latestAttemptId: attemptId,
                latestR2Key: r2Key,
                archivedToR2: r2WillWrite,
                sizeBytes: (Number(existingSummary?.sizeBytes) || 0) + r2Size,
                updatedAt: nowIso
            });

            nextDocBytes[`takes/${docId}`] = r2WillWrite
                ? Math.max(measureUtf8Bytes(summaryDoc), summaryDoc.sizeBytes)
                : measureUtf8Bytes(summaryDoc);

            const quotaErr = assertQuotaAllowsProjected();
            if (quotaErr) return res.status(413).json(quotaErr);

            let r2WriteOk = false;
            if (r2WillWrite) {
                const putRes = await putR2JsonFn(
                    r2Key,
                    r2Payload,
                    { uid, quizId, attemptId, type: 'quiz-stats' },
                    { bucket: r2Context?.bucket || r2Context, env: r2Context?.env }
                );
                r2WriteOk = Boolean(putRes?.ok);
                if (putRes?.size) r2Size = Number(putRes.size) || r2Size;
                summaryDoc.archivedToR2 = r2WriteOk;
                summaryDoc.sizeBytes = (Number(existingSummary?.sizeBytes) || 0) + r2Size;
                nextDocBytes[`takes/${docId}`] = r2WriteOk
                    ? Math.max(measureUtf8Bytes(summaryDoc), summaryDoc.sizeBytes)
                    : measureUtf8Bytes(summaryDoc);
            }

            await setFirestoreDocFn(`users/${uid}/takes/${docId}`, summaryDoc);
            const updatedLedger = await checkAndCommitLedger();
            recordUserAuditAndTouchOnline(uid, {
                category: 'quiz',
                action: 'quiz_taken',
                severity: 'info',
                actorType: 'user',
                actorUid: uid,
                actorEmail,
                targetUid: uid,
                targetId: quizId,
                summary: `Recorded quiz attempt telemetry (${quizId})`,
                details: { quizId, attemptId, r2Key: r2WriteOk ? r2Key : null },
                source: 'server',
                ipHash: shortIpHash
            }).catch(() => {});

            return res.status(200).json({
                ok: true,
                r2Key: r2WriteOk ? r2Key : null,
                storage: formatStorageStatus(updatedLedger, tierInfo)
            });
        }

        // Direct-to-R2 Finished/Closed Live Quiz Stats (never bulky stats in Firestore/RTDB)
        if (action === 'backfillLiveQuizStats') {
            const stats = await backfillLiveQuizStatsFn(uid, liveStatsDeps);
            return res.status(200).json({ ok: true, stats });
        }

        if (action === 'saveLiveStats') {
            const statsData = stripServerManagedFields(sanitizeForServerFirestore(body.statsData));
            if (!statsData || typeof statsData !== 'object' || Array.isArray(statsData)) {
                return res.status(400).json({ error: 'Invalid statsData.' });
            }
            if (statsData.hostUid && String(statsData.hostUid) !== String(uid)) {
                return res.status(403).json({ error: 'Forbidden: hostUid must match the authenticated user.' });
            }
            const rawSessionId = String(body.sessionId || statsData.sessionId || `${statsData.roomCode || 'room'}_${Date.now()}`).trim();
            if (!rawSessionId || rawSessionId.length > 256) {
                return res.status(400).json({ error: 'Invalid sessionId.' });
            }
            const docId = encodeFirestoreDocId(rawSessionId);
            if (!isSafeFirestoreDocId(docId)) {
                return res.status(400).json({ error: 'Invalid sessionId.' });
            }
            const r2Key = buildLiveStatsKey(rawSessionId);
            const nowIso = new Date().toISOString();
            const participantUids = Array.isArray(statsData.participantUids)
                ? statsData.participantUids.map(String)
                : (Array.isArray(statsData.leaderboard) ? statsData.leaderboard.map((p) => String(p?.uid || '')).filter(Boolean) : []);

            const r2Payload = {
                ...statsData,
                sessionId: rawSessionId,
                hostUid: String(uid),
                sourceQuizKey: statsData.sourceQuizKey || null,
                liveSeriesKey: statsData.liveSeriesKey || null,
                rematchCount: Number(statsData.rematchCount) || 0,
                participantUids,
                archivedAt: nowIso
            };

            const candidateRoomCode = extractRoomCodeFromLiveSession(rawSessionId, statsData.roomCode);
            const [existingR2Stats, existingR2LiveQuiz, activeRtdbRoom] = await Promise.all([
                getR2JsonFn(r2Key, r2Context).catch(() => null),
                getR2JsonFn(buildLiveQuizKey(rawSessionId), r2Context).catch(() => null),
                candidateRoomCode ? getRtdbJsonFn(`liveSessions/${candidateRoomCode}`).catch(() => null) : Promise.resolve(null)
            ]);
            if (
                (existingR2Stats && existingR2Stats.hostUid && String(existingR2Stats.hostUid) !== String(uid)) ||
                (existingR2LiveQuiz && existingR2LiveQuiz.hostUid && String(existingR2LiveQuiz.hostUid) !== String(uid)) ||
                (activeRtdbRoom && activeRtdbRoom.hostUid && String(activeRtdbRoom.hostUid) !== String(uid))
            ) {
                return res.status(403).json({
                    error: 'Forbidden: Only the original host can overwrite this live statistics record.'
                });
            }

            const r2WillWrite = Boolean(isR2ConfiguredFn(r2Context) || typeof deps.putR2Json === 'function');
            let r2Size = measureUtf8Bytes(r2Payload);

            const lightweightMeta = sanitizeForServerFirestore({
                sessionId: rawSessionId,
                roomCode: statsData.roomCode || null,
                quizTitle: statsData.quizTitle || 'Live Quiz',
                hostUid: String(uid),
                sourceQuizKey: statsData.sourceQuizKey || null,
                liveSeriesKey: statsData.liveSeriesKey || null,
                rematchCount: Number(statsData.rematchCount) || 0,
                participantUids,
                playerCount: Number(statsData.playerCount ?? participantUids.length) || 0,
                totalQuestions: Number(statsData.totalQuestions) || 0,
                archivedToR2: r2WillWrite,
                r2Key: r2WillWrite ? r2Key : null,
                sizeBytes: r2Size,
                endedAt: statsData.endedAt || Date.now(),
                createdAt: statsData.createdAt || Date.now(),
                archivedAt: nowIso
            });

            nextDocBytes[`liveReports/${docId}`] = r2WillWrite
                ? Math.max(measureUtf8Bytes(lightweightMeta), r2Size)
                : measureUtf8Bytes(lightweightMeta);

            const quotaErr = assertQuotaAllowsProjected();
            if (quotaErr) return res.status(413).json(quotaErr);

            let r2WriteOk = false;
            if (r2WillWrite) {
                const putRes = await putR2JsonFn(
                    r2Key,
                    r2Payload,
                    { sessionId: rawSessionId, hostUid: uid, type: 'live-stats' },
                    { bucket: r2Context?.bucket || r2Context, env: r2Context?.env }
                );
                r2WriteOk = Boolean(putRes?.ok);
                if (putRes?.size) r2Size = Number(putRes.size) || r2Size;
                lightweightMeta.archivedToR2 = r2WriteOk;
                lightweightMeta.r2Key = r2WriteOk ? r2Key : null;
                lightweightMeta.sizeBytes = r2Size;
                nextDocBytes[`liveReports/${docId}`] = r2WriteOk
                    ? Math.max(measureUtf8Bytes(lightweightMeta), r2Size)
                    : measureUtf8Bytes(lightweightMeta);
            }

            const statsResult = await saveHostedLiveReportWithStatsFn(uid, docId, lightweightMeta, liveStatsDeps);
            nextDocBytes[`liveReports/${docId}`] = r2WillWrite
                ? Math.max(measureUtf8Bytes(statsResult?.payload || lightweightMeta), r2Size)
                : measureUtf8Bytes(statsResult?.payload || lightweightMeta);
            const updatedLedger = await checkAndCommitLedger();
            recordUserAuditAndTouchOnline(uid, {
                category: 'live',
                action: 'live_report_archived',
                severity: 'info',
                actorType: 'user',
                actorUid: uid,
                actorEmail,
                targetUid: uid,
                targetId: statsData.roomCode || rawSessionId,
                summary: `Saved live quiz stats to R2 (${statsData.roomCode || rawSessionId})`,
                details: { roomCode: statsData.roomCode || null, sessionId: rawSessionId, r2Key: r2WriteOk ? r2Key : null },
                source: 'server',
                ipHash: shortIpHash
            }).catch(() => {});

            return res.status(200).json({
                ok: true,
                sessionId: docId,
                r2Key: r2WriteOk ? r2Key : null,
                storage: formatStorageStatus(updatedLedger, tierInfo)
            });
        }

        if (action === 'saveTakes') {
            const quizId = String(body.quizId || '');
            if (!quizId) {
                return res.status(400).json({ error: 'Missing quizId.' });
            }
            const docId = encodeFirestoreDocId(quizId);
            const cleanItems = sanitizeTakeItems(body.takesArray);
            const nowIso = new Date().toISOString();

            const r2WillWrite = Boolean((isR2ConfiguredFn(r2Context) || typeof deps.putR2Json === 'function') && cleanItems.length > 0);
            const attemptId = r2WillWrite ? String(body.attemptId || Date.now()) : null;
            const r2Key = r2WillWrite ? buildQuizStatsKey(uid, quizId, attemptId) : null;

            const payload = {
                items: cleanItems,
                _quizKey: quizId,
                latestR2Key: r2Key,
                updatedAt: nowIso
            };
            nextDocBytes[`takes/${docId}`] = measureUtf8Bytes(payload);

            const quotaErr = assertQuotaAllowsProjected();
            if (quotaErr) return res.status(413).json(quotaErr);

            let r2WriteOk = false;
            if (r2WillWrite) {
                const putRes = await putR2JsonFn(
                    r2Key,
                    { uid, quizId, attemptId, items: cleanItems, updatedAt: nowIso },
                    { uid, quizId, attemptId, type: 'quiz-stats' },
                    { bucket: r2Context?.bucket || r2Context, env: r2Context?.env }
                ).catch(() => null);
                r2WriteOk = Boolean(putRes?.ok);
                if (!r2WriteOk) {
                    payload.latestR2Key = null;
                    nextDocBytes[`takes/${docId}`] = measureUtf8Bytes(payload);
                }
            }

            await setFirestoreDocFn(`users/${uid}/takes/${docId}`, payload);
            const updatedLedger = await checkAndCommitLedger();
            recordUserAuditAndTouchOnline(uid, {
                category: 'quiz',
                action: 'quiz_taken',
                severity: 'info',
                actorType: 'user',
                actorUid: uid,
                actorEmail,
                targetUid: uid,
                targetId: quizId,
                summary: `Recorded quiz take (${cleanItems.length} total takes)`,
                details: { quizId, takeCount: cleanItems.length, r2Key: r2WriteOk ? r2Key : null },
                source: 'server',
                ipHash: shortIpHash
            }).catch(() => {});
            return res.status(200).json({ ok: true, r2Key: r2WriteOk ? r2Key : null, storage: formatStorageStatus(updatedLedger, tierInfo) });
        }

        if (action === 'saveLiveReport') {
            const reportData = stripServerManagedFields(sanitizeForServerFirestore(body.reportData));
            if (!reportData || typeof reportData !== 'object' || Array.isArray(reportData)) {
                return res.status(400).json({ error: 'Invalid reportData.' });
            }
            if (reportData.hostUid && String(reportData.hostUid) !== String(uid)) {
                return res.status(403).json({ error: 'Forbidden: hostUid must match the authenticated user.' });
            }
            const rawSessionId = String(reportData.sessionId || `${reportData.roomCode || 'room'}_${Date.now()}`).trim();
            if (!rawSessionId || rawSessionId.length > 256) {
                return res.status(400).json({ error: 'Invalid sessionId.' });
            }
            const sessionId = encodeFirestoreDocId(rawSessionId);
            if (!isSafeFirestoreDocId(sessionId)) {
                return res.status(400).json({ error: 'Invalid sessionId.' });
            }
            const nowIso = new Date().toISOString();
            const fullReport = {
                ...reportData,
                sessionId: rawSessionId,
                hostUid: String(uid),
                archivedToR2: false,
                storageTier: 'hot',
                savedAt: nowIso
            };

            const r2Key = buildLiveStatsKey(rawSessionId);
            const projectedSizeBytes = measureUtf8Bytes(fullReport);
            const r2Available = Boolean(isR2ConfiguredFn(r2Context) || typeof deps.putR2Json === 'function');
            // Keep <=30-day hosted live reports HOT in Firebase; offload immediately to R2 only if a single session nears Firestore's 1 MiB limit
            const shouldOffloadOversizedToR2 = Boolean(r2Available && projectedSizeBytes > FIRESTORE_SAFE_HOT_DOC_BYTES);

            const candidateReportRoomCode = extractRoomCodeFromLiveSession(rawSessionId, reportData.roomCode);
            const [existingR2Report, existingR2LiveQuiz, activeRtdbRoom] = await Promise.all([
                getR2JsonFn(r2Key, r2Context).catch(() => null),
                getR2JsonFn(buildLiveQuizKey(rawSessionId), r2Context).catch(() => null),
                candidateReportRoomCode ? getRtdbJsonFn(`liveSessions/${candidateReportRoomCode}`).catch(() => null) : Promise.resolve(null)
            ]);
            if (
                (existingR2Report && existingR2Report.hostUid && String(existingR2Report.hostUid) !== String(uid)) ||
                (existingR2LiveQuiz && existingR2LiveQuiz.hostUid && String(existingR2LiveQuiz.hostUid) !== String(uid)) ||
                (activeRtdbRoom && activeRtdbRoom.hostUid && String(activeRtdbRoom.hostUid) !== String(uid))
            ) {
                return res.status(403).json({
                    error: 'Forbidden: Only the original host can overwrite this live report.'
                });
            }

            let payload = shouldOffloadOversizedToR2
                ? sanitizeForServerFirestore({
                    sessionId: rawSessionId,
                    roomCode: reportData.roomCode || null,
                    quizTitle: reportData.quizTitle || 'Live Quiz',
                    hostUid: String(uid),
                    hostName: reportData.hostName || 'Host',
                    sourceQuizKey: reportData.sourceQuizKey || null,
                    liveSeriesKey: reportData.liveSeriesKey || null,
                    rematchCount: Number(reportData.rematchCount) || 0,
                    playerCount: reportData.playerCount ?? null,
                    totalQuestions: reportData.totalQuestions ?? null,
                    classAccuracyPct: reportData.classAccuracyPct ?? 0,
                    topScore: reportData.topScore ?? 0,
                    archivedToR2: true,
                    r2Key,
                    sizeBytes: projectedSizeBytes,
                    endedAt: reportData.endedAt || null,
                    createdAt: reportData.createdAt || null,
                    archivedAt: nowIso
                })
                : fullReport;

            nextDocBytes[`liveReports/${sessionId}`] = shouldOffloadOversizedToR2
                ? Math.max(measureUtf8Bytes(payload), Number(payload.sizeBytes) || 0)
                : projectedSizeBytes;

            const quotaErr = assertQuotaAllowsProjected();
            if (quotaErr) return res.status(413).json(quotaErr);

            let r2WriteOk = false;
            if (shouldOffloadOversizedToR2) {
                const putRes = await putR2JsonFn(
                    r2Key,
                    { ...fullReport, archivedToR2: true, archivedAt: nowIso },
                    { sessionId: rawSessionId, hostUid: uid, type: 'live-stats' },
                    { bucket: r2Context?.bucket || r2Context, env: r2Context?.env }
                ).catch(() => null);
                if (putRes?.ok) {
                    r2WriteOk = true;
                    const actualSizeBytes = Number(putRes.size) || projectedSizeBytes;
                    payload.sizeBytes = actualSizeBytes;
                    nextDocBytes[`liveReports/${sessionId}`] = Math.max(measureUtf8Bytes(payload), actualSizeBytes);
                } else {
                    // Failover to Firestore with pendingR2Archive so recovery sweep moves it to R2
                    payload = { ...fullReport, pendingR2Archive: true };
                    nextDocBytes[`liveReports/${sessionId}`] = measureUtf8Bytes(payload);
                }
            }

            const statsResult = await saveHostedLiveReportWithStatsFn(uid, sessionId, payload, liveStatsDeps);
            nextDocBytes[`liveReports/${sessionId}`] = r2WriteOk
                ? Math.max(measureUtf8Bytes(statsResult?.payload || payload), Number(payload.sizeBytes) || 0)
                : measureUtf8Bytes(statsResult?.payload || payload);
            const updatedLedger = await checkAndCommitLedger();
            recordUserAuditAndTouchOnline(uid, {
                category: 'live',
                action: 'live_report_archived',
                severity: 'info',
                actorType: 'user',
                actorUid: uid,
                actorEmail,
                targetUid: uid,
                targetId: reportData.roomCode || sessionId,
                summary: `Saved hosted live quiz report (${reportData.roomCode || sessionId})`,
                details: { roomCode: reportData.roomCode || null, sessionId, playerCount: reportData.playerCount || null, r2Key: r2WriteOk ? r2Key : null, storageTier: r2WriteOk ? 'cold' : 'hot' },
                source: 'server',
                ipHash: shortIpHash
            }).catch(() => {});
            return res.status(200).json({ ok: true, sessionId, r2Key: r2WriteOk ? r2Key : null, storageTier: r2WriteOk ? 'cold' : 'hot', storage: formatStorageStatus(updatedLedger, tierInfo) });
        }

        if (action === 'saveJoinedLiveRecord') {
            const recordData = stripServerManagedFields(sanitizeForServerFirestore(body.recordData));
            if (!recordData || typeof recordData !== 'object' || Array.isArray(recordData)) {
                return res.status(400).json({ error: 'Invalid recordData.' });
            }
            const rawJoinedSessionId = String(recordData.sessionId || `${recordData.roomCode || 'room'}_${Date.now()}`).trim();
            if (!rawJoinedSessionId || rawJoinedSessionId.length > 256) {
                return res.status(400).json({ error: 'Invalid sessionId.' });
            }
            const sessionId = encodeFirestoreDocId(rawJoinedSessionId);
            if (!isSafeFirestoreDocId(sessionId)) {
                return res.status(400).json({ error: 'Invalid sessionId.' });
            }
            const payload = {
                ...recordData,
                savedAt: new Date().toISOString()
            };
            nextDocBytes[`liveJoinedHistory/${sessionId}`] = measureUtf8Bytes(payload);

            const quotaErr = assertQuotaAllowsProjected();
            if (quotaErr) return res.status(413).json(quotaErr);

            const statsResult = await saveJoinedLiveRecordWithStatsFn(uid, sessionId, payload, liveStatsDeps);
            nextDocBytes[`liveJoinedHistory/${sessionId}`] = measureUtf8Bytes(statsResult?.payload || payload);
            const updatedLedger = await checkAndCommitLedger();
            recordUserAuditAndTouchOnline(uid, {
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
                const cleanQuiz = stripServerManagedFields(sanitizeForServerFirestore(quiz));
                if (!cleanQuiz || typeof cleanQuiz !== 'object' || Array.isArray(cleanQuiz)) continue;
                const docId = encodeFirestoreDocId(key);
                if (!isSafeFirestoreDocId(docId)) continue;
                const payload = { ...cleanQuiz, _quizKey: String(key), updatedAt: nowIso };
                if (typeof payload.fileName === 'string') payload.fileName = payload.fileName.trim().slice(0, 250);
                if (typeof payload.title === 'string') payload.title = payload.title.trim().slice(0, 250);
                nextDocBytes[`quizzes/${docId}`] = measureUtf8Bytes(payload);
                quizWrites.push({ docId, payload });
            }

            for (const [key, takesArr] of Object.entries(takes)) {
                if (!Array.isArray(takesArr) || takesArr.length === 0) continue;
                const cleanTakes = sanitizeTakeItems(takesArr);
                const docId = encodeFirestoreDocId(key);
                if (!isSafeFirestoreDocId(docId)) continue;
                const payload = { items: cleanTakes, _quizKey: String(key), updatedAt: nowIso };
                nextDocBytes[`takes/${docId}`] = measureUtf8Bytes(payload);
                takeWrites.push({ docId, payload });
            }

            for (const delKey of deleteKeys.slice(0, 500)) {
                if (!(delKey in items)) {
                    const delDocId = encodeFirestoreDocId(delKey);
                    if (!isSafeFirestoreDocId(delDocId)) continue;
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
                    recordUserAuditAndTouchOnline(uid, {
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
                    recordUserAuditAndTouchOnline(uid, {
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
                    recordUserAuditAndTouchOnline(uid, {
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
