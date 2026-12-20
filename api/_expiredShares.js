import crypto from 'node:crypto';
import { encodeFirestoreDocId } from './_quotas.js';
import {
    buildGeneratedQuizKey,
    normalizeR2Key,
    getJson as getR2JsonDefault,
    isR2Configured
} from './_r2Storage.js';

export const SHARE_ID_REGEX = /^[a-zA-Z0-9_-]{6,32}$/;
export const LIVE_ROOM_INACTIVITY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LIVE_ROOM_CODE_REGEX = /^[A-Z0-9]{4,10}$/;

export function isValidShareId(shareId) {
    return SHARE_ID_REGEX.test(String(shareId || '').trim());
}

export function isShareDocExpired(doc, now = Date.now()) {
    if (!doc || typeof doc !== 'object') return false;
    const raw = doc.expiryTimestamp;
    if (raw === undefined || raw === null) return false;
    const ts = Number(raw);
    return Number.isFinite(ts) && ts > 0 && ts <= now;
}

export function verifyCronSecret(req, env = process.env) {
    const secret = String(env?.CRON_SECRET || '').trim();
    if (!secret) return false;

    const authHeader = String(req?.headers?.authorization || req?.headers?.Authorization || '').trim();
    if (!authHeader.toLowerCase().startsWith('bearer ')) return false;
    const token = authHeader.slice(7).trim();
    if (!token) return false;

    const expectedBuf = Buffer.from(secret, 'utf8');
    const providedBuf = Buffer.from(token, 'utf8');
    if (expectedBuf.length !== providedBuf.length) return false;

    try {
        return crypto.timingSafeEqual(expectedBuf, providedBuf);
    } catch {
        return false;
    }
}

function extractQuizPayloadFromR2Object(raw, fallbackDoc = {}) {
    if (!raw || typeof raw !== 'object') return null;
    const source = raw.quiz && typeof raw.quiz === 'object' ? raw.quiz : raw;
    const questions = Array.isArray(source.q)
        ? source.q
        : (Array.isArray(source.questions) ? source.questions : null);
    if (!questions) return null;

    return {
        n: source.n || source.title || fallbackDoc.n || 'Shared Quiz',
        c: source.c || source.config || fallbackDoc.c || {},
        q: questions
    };
}

function isOwnerScopedQuizR2Key(r2Key, ownerUid) {
    const cleanOwnerUid = String(ownerUid || '').trim();
    if (!cleanOwnerUid || cleanOwnerUid === '.' || cleanOwnerUid === '..') return false;
    let normalized;
    try {
        normalized = normalizeR2Key(r2Key);
    } catch {
        return false;
    }
    const expectedPrefix = `users/${encodeURIComponent(cleanOwnerUid)}/generated-quizzes/`;
    return normalized.startsWith(expectedPrefix) && normalized.length > expectedPrefix.length;
}

function getCandidateR2QuizKeys(doc = {}) {
    const keys = [];
    const ownerUid = String(doc?.ownerUid || '').trim();
    if (!ownerUid || ownerUid === '.' || ownerUid === '..') return keys;

    const explicitKey = String(doc?.r2Key || '').trim();
    if (explicitKey && isOwnerScopedQuizR2Key(explicitKey, ownerUid)) {
        keys.push(normalizeR2Key(explicitKey));
    }

    const quizId = String(doc?.quizId || '').trim();
    const quizKey = String(doc?.quizKey || '').trim();

    if (quizId) {
        try {
            const candidate = buildGeneratedQuizKey(ownerUid, quizId);
            if (!keys.includes(candidate)) keys.push(candidate);
        } catch { /* ignore invalid quizId */ }
    }
    if (quizKey && quizKey !== quizId) {
        try {
            const candidate = buildGeneratedQuizKey(ownerUid, quizKey);
            if (!keys.includes(candidate)) keys.push(candidate);
        } catch { /* ignore invalid quizKey */ }
    }
    return keys;
}

/**
 * Helper hook for sharing an R2-archived quiz: reads the quiz payload from R2
 * on demand without copying the full question payload back into Firestore.
 */
export async function resolveR2QuizPayloadForShare(doc = {}, deps = {}) {
    const getR2Json = typeof deps.getR2Json === 'function' ? deps.getR2Json : getR2JsonDefault;
    const r2Context = deps.r2Bucket || deps.env || null;
    const candidateKeys = getCandidateR2QuizKeys(doc);

    for (const key of candidateKeys) {
        const raw = await getR2Json(key, r2Context).catch(() => null);
        const extracted = extractQuizPayloadFromR2Object(raw, doc);
        if (extracted) {
            return {
                found: true,
                source: 'r2',
                r2Key: key,
                n: extracted.n,
                c: extracted.c,
                q: extracted.q
            };
        }
    }

    return {
        found: false,
        source: null,
        r2Key: candidateKeys[0] || null,
        n: doc?.n || 'Shared Quiz',
        c: doc?.c || {},
        q: Array.isArray(doc?.q) ? doc.q : []
    };
}

/**
 * Helper hook for creating a `sharedQuizzes` Firestore document when sharing an
 * R2-archived quiz: resolves metadata from R2 if needed and returns a lightweight
 * Firestore pointer record without storing the full `q` array back in Firestore.
 */
export async function buildR2BackedShareRecord(input = {}, deps = {}) {
    const shareId = String(input.shareId || '').trim();
    if (!isValidShareId(shareId)) {
        throw new Error('Invalid shareId for shared quiz record.');
    }

    const ownerUid = input.ownerUid ? String(input.ownerUid).trim() : null;
    const quizKey = input.quizKey ? String(input.quizKey).trim() : null;
    const quizId = input.quizId ? String(input.quizId).trim() : null;
    const resolvedFromR2 = input.skipR2Read
        ? null
        : await resolveR2QuizPayloadForShare(
            {
                r2Key: input.r2Key,
                ownerUid,
                quizId,
                quizKey,
                n: input.n,
                c: input.c,
                q: input.q
            },
            deps
        );

    const r2Key = String(input.r2Key || resolvedFromR2?.r2Key || '').trim();
    if (!r2Key) {
        throw new Error('R2 key or owner/quiz identifiers are required for an R2-backed share.');
    }

    const title = String(input.n || resolvedFromR2?.n || 'Shared Quiz');
    const config = input.c && typeof input.c === 'object'
        ? input.c
        : (resolvedFromR2?.c && typeof resolvedFromR2.c === 'object' ? resolvedFromR2.c : {});
    const questionCount = Number.isFinite(Number(input.questionCount))
        ? Number(input.questionCount)
        : (Array.isArray(resolvedFromR2?.q) ? resolvedFromR2.q.length : 0);

    return {
        shareId,
        ownerUid,
        quizKey,
        quizId,
        r2Key,
        storage: 'r2',
        n: title,
        c: config,
        questionCount,
        expiryTimestamp: input.expiryTimestamp ?? null,
        createdAt: input.createdAt ?? Date.now()
    };
}

export async function clearOwnerQuizShareFlag(ownerUid, quizKey, shareId, deps = {}, now = Date.now()) {
    const uid = String(ownerUid || '').trim();
    const key = String(quizKey || '').trim();
    const expectedShareId = String(shareId || '').trim();
    if (!uid || !key || !expectedShareId) return false;

    const { getFirestoreDoc, patchFirestoreDoc } = deps;
    if (typeof getFirestoreDoc !== 'function' || typeof patchFirestoreDoc !== 'function') {
        return false;
    }

    const docPath = `users/${uid}/quizzes/${encodeFirestoreDocId(key)}`;
    try {
        const quizDoc = await getFirestoreDoc(docPath);
        if (!quizDoc || typeof quizDoc !== 'object') return false;
        if (quizDoc.share?.shareId !== expectedShareId) return false;

        await patchFirestoreDoc(docPath, {
            share: { isShared: false },
            timestamp: now
        });
        return true;
    } catch {
        return false;
    }
}

export async function resolveOrExpireSharedQuiz(shareId, deps = {}) {
    const cleanId = String(shareId || '').trim();
    if (!isValidShareId(cleanId)) {
        return {
            status: 400,
            body: { error: 'Invalid share ID.', expired: false }
        };
    }

    const { getFirestoreDoc, deleteFirestoreDoc, patchFirestoreDoc, writeSystemAuditLog } = deps;
    const now = typeof deps.now === 'function' ? deps.now() : Date.now();
    const doc = await getFirestoreDoc(`sharedQuizzes/${cleanId}`);
    if (!doc || typeof doc !== 'object') {
        return {
            status: 404,
            body: { error: 'Link is invalid or has been removed.', expired: false }
        };
    }

    if (isShareDocExpired(doc, now)) {
        await deleteFirestoreDoc(`sharedQuizzes/${cleanId}`);
        const ownerUpdated = await clearOwnerQuizShareFlag(
            doc.ownerUid,
            doc.quizKey,
            cleanId,
            { getFirestoreDoc, patchFirestoreDoc },
            now
        );

        if (typeof writeSystemAuditLog === 'function') {
            writeSystemAuditLog({
                action: 'share_link_expired_deleted',
                category: 'system',
                actorType: 'system',
                targetId: cleanId,
                targetUid: doc.ownerUid || null,
                details: {
                    trigger: 'on_demand_access',
                    ownerQuizUpdated: ownerUpdated
                }
            }).catch(() => {});
        }

        return {
            status: 410,
            body: { error: 'The link you opened has expired.', expired: true }
        };
    }

    const hasInlineQuestions = Array.isArray(doc.q) && doc.q.length > 0;
    const isR2Pointer = Boolean(doc.r2Key || doc.storage === 'r2' || doc.archivedToR2);
    const shouldCheckR2 = isR2Pointer || (!hasInlineQuestions && Boolean(doc.ownerUid && (doc.quizId || doc.quizKey)));

    if (!hasInlineQuestions && shouldCheckR2) {
        const hasR2Reader = typeof deps.getR2Json === 'function' || isR2Configured(deps.r2Bucket || deps.env || null);
        if (hasR2Reader) {
            const r2Resolved = await resolveR2QuizPayloadForShare(doc, deps);
            if (r2Resolved.found) {
                return {
                    status: 200,
                    body: {
                        shareId: doc.shareId || cleanId,
                        n: r2Resolved.n || doc.n || 'Shared Quiz',
                        c: r2Resolved.c || doc.c || {},
                        q: r2Resolved.q,
                        expiryTimestamp: doc.expiryTimestamp ?? null
                    }
                };
            }
        }
        if (isR2Pointer) {
            return {
                status: 404,
                body: { error: 'Shared quiz payload is no longer available.', expired: false }
            };
        }
    }

    return {
        status: 200,
        body: {
            shareId: doc.shareId || cleanId,
            n: doc.n || 'Shared Quiz',
            c: doc.c || {},
            q: Array.isArray(doc.q) ? doc.q : [],
            expiryTimestamp: doc.expiryTimestamp ?? null
        }
    };
}

export async function sweepExpiredSharedQuizzes(deps = {}, options = {}) {
    const {
        listFirestoreCollection,
        queryFirestoreCollection,
        getFirestoreDoc,
        deleteFirestoreDoc,
        patchFirestoreDoc,
        writeSystemAuditLog
    } = deps;

    const maxPages = Math.max(1, Number(options.maxPages) || 10);
    const maxDeletes = Math.max(1, Number(options.maxDeletes) || 200);
    const pageSize = Math.max(1, Math.min(200, Number(options.pageSize) || 100));
    const now = typeof deps.now === 'function' ? deps.now() : Date.now();
    const CONCURRENCY = 6;

    let scanned = 0;
    let expiredDeleted = 0;
    let ownerQuizzesUpdated = 0;
    let capped = false;
    let pageToken = '';

    const processExpiredBatch = async (docs) => {
        const eligible = [];
        for (const doc of docs) {
            if (expiredDeleted + eligible.length >= maxDeletes) {
                capped = true;
                break;
            }
            const docId = String(doc?._id || doc?.shareId || '').trim();
            if (!docId || !isShareDocExpired(doc, now)) continue;
            eligible.push({ doc, docId });
        }

        for (let i = 0; i < eligible.length; i += CONCURRENCY) {
            const slice = eligible.slice(i, i + CONCURRENCY);
            await Promise.all(slice.map(async ({ doc, docId }) => {
                await deleteFirestoreDoc(`sharedQuizzes/${docId}`);
                expiredDeleted++;
                if (doc.ownerUid && doc.quizKey) {
                    const updated = await clearOwnerQuizShareFlag(
                        doc.ownerUid,
                        doc.quizKey,
                        docId,
                        { getFirestoreDoc, patchFirestoreDoc },
                        now
                    );
                    if (updated) ownerQuizzesUpdated++;
                }
            }));
        }
    };

    // Fast indexed query path: fetch only expired shares (expiryTimestamp <= now) instead of full collection scan
    let usedIndexedQuery = false;
    if (typeof queryFirestoreCollection === 'function') {
        try {
            const expiredDocs = await queryFirestoreCollection('sharedQuizzes', {
                where: [{ field: 'expiryTimestamp', op: 'LESS_THAN_OR_EQUAL', value: now }],
                limit: maxDeletes
            });
            if (Array.isArray(expiredDocs)) {
                usedIndexedQuery = true;
                scanned = expiredDocs.length;
                await processExpiredBatch(expiredDocs);
                if (expiredDocs.length >= maxDeletes) capped = true;
            }
        } catch {
            usedIndexedQuery = false;
        }
    }

    if (!usedIndexedQuery) {
        for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
            const page = await listFirestoreCollection('sharedQuizzes', { pageSize, pageToken });
            const docs = Array.isArray(page?.docs) ? page.docs : [];
            scanned += docs.length;

            await processExpiredBatch(docs);

            if (capped || !page?.nextPageToken) {
                break;
            }
            pageToken = page.nextPageToken;
            if (pageIdx === maxPages - 1 && pageToken) {
                capped = true;
            }
        }
    }

    if (expiredDeleted > 0 && typeof writeSystemAuditLog === 'function') {
        writeSystemAuditLog({
            action: 'share_links_expired_sweep',
            category: 'system',
            actorType: 'system',
            details: {
                scanned,
                expiredDeleted,
                ownerQuizzesUpdated,
                capped
            }
        }).catch(() => {});
    }

    return {
        ok: true,
        scanned,
        expiredDeleted,
        ownerQuizzesUpdated,
        capped
    };
}

export function isLiveRoomExpiredOnServer(room, now = Date.now()) {
    if (!room || typeof room !== 'object') return false;
    const explicitExpiry = Number(room.expiresAt) || 0;
    const lastActivity = Number(room.lastActivityAt) || Number(room.settingsUpdatedAt) || Number(room.createdAt) || 0;
    if (lastActivity > 0) {
        return (now - lastActivity) > LIVE_ROOM_INACTIVITY_TTL_MS;
    }
    if (explicitExpiry > 0) {
        return now > explicitExpiry;
    }
    return false;
}

export async function sweepExpiredLiveRooms(deps = {}, options = {}) {
    const {
        getRtdbJson,
        deleteRtdbNode,
        writeSystemAuditLog
    } = deps;

    if (typeof getRtdbJson !== 'function' || typeof deleteRtdbNode !== 'function') {
        return {
            ok: true,
            skipped: true,
            scanned: 0,
            expiredDeleted: 0,
            orphanedKeysDeleted: 0,
            capped: false
        };
    }

    const maxDeletes = Math.max(1, Number(options.maxDeletes) || 200);
    const now = typeof deps.now === 'function' ? deps.now() : Date.now();

    let rawSessions = null;
    try {
        rawSessions = await getRtdbJson('liveSessions');
    } catch {
        return {
            ok: true,
            skipped: true,
            scanned: 0,
            expiredDeleted: 0,
            orphanedKeysDeleted: 0,
            capped: false
        };
    }

    const rawKeys = await getRtdbJson('liveSessionKeys', { shallow: true }).catch(() => null);
    const sessionsMap = rawSessions && typeof rawSessions === 'object' ? rawSessions : {};
    const keysMap = rawKeys && typeof rawKeys === 'object' ? rawKeys : {};

    let scanned = 0;
    let expiredDeleted = 0;
    let orphanedKeysDeleted = 0;
    let capped = false;
    const activeCodes = new Set();
    const deletedKeyCodes = new Set();

    for (const [rawCode, room] of Object.entries(sessionsMap)) {
        const code = String(rawCode || '').trim().toUpperCase();
        scanned++;
        if (LIVE_ROOM_CODE_REGEX.test(code) && isLiveRoomExpiredOnServer(room, now)) {
            if (expiredDeleted + orphanedKeysDeleted >= maxDeletes) {
                capped = true;
                activeCodes.add(code);
                continue;
            }
            await Promise.all([
                deleteRtdbNode(`liveSessionKeys/${code}`).catch(() => {}),
                deleteRtdbNode(`liveSessions/${code}`)
            ]);
            deletedKeyCodes.add(code);
            expiredDeleted++;
        } else if (code) {
            activeCodes.add(code);
        }
    }

    for (const rawCode of Object.keys(keysMap)) {
        const code = String(rawCode || '').trim().toUpperCase();
        if (!LIVE_ROOM_CODE_REGEX.test(code) || activeCodes.has(code) || deletedKeyCodes.has(code)) continue;
        if (expiredDeleted + orphanedKeysDeleted >= maxDeletes) {
            capped = true;
            break;
        }
        await deleteRtdbNode(`liveSessionKeys/${code}`).catch(() => {});
        orphanedKeysDeleted++;
    }

    if ((expiredDeleted > 0 || orphanedKeysDeleted > 0) && typeof writeSystemAuditLog === 'function') {
        writeSystemAuditLog({
            action: 'live_rooms_expired_sweep',
            category: 'system',
            actorType: 'system',
            details: {
                scanned,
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
        expiredDeleted,
        orphanedKeysDeleted,
        capped
    };
}
