import crypto from 'node:crypto';
import { encodeFirestoreDocId } from './_quotas.js';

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
        getFirestoreDoc,
        deleteFirestoreDoc,
        patchFirestoreDoc,
        writeSystemAuditLog
    } = deps;

    const maxPages = Math.max(1, Number(options.maxPages) || 10);
    const maxDeletes = Math.max(1, Number(options.maxDeletes) || 200);
    const pageSize = Math.max(1, Math.min(200, Number(options.pageSize) || 100));
    const now = typeof deps.now === 'function' ? deps.now() : Date.now();

    let scanned = 0;
    let expiredDeleted = 0;
    let ownerQuizzesUpdated = 0;
    let capped = false;
    let pageToken = '';

    for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
        const page = await listFirestoreCollection('sharedQuizzes', { pageSize, pageToken });
        const docs = Array.isArray(page?.docs) ? page.docs : [];
        scanned += docs.length;

        for (const doc of docs) {
            if (expiredDeleted >= maxDeletes) {
                capped = true;
                break;
            }
            const docId = String(doc?._id || doc?.shareId || '').trim();
            if (!docId || !isShareDocExpired(doc, now)) continue;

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
        }

        if (capped || !page?.nextPageToken) {
            break;
        }
        pageToken = page.nextPageToken;
        if (pageIdx === maxPages - 1 && pageToken) {
            capped = true;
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
