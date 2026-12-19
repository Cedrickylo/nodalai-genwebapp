// api/_liveStats.js
// Server-side 1-read pre-aggregated Live Quiz stats (`users/{uid}/stats/liveQuiz`),
// lazy one-time backfill, and idempotent atomic increment helpers.
// Zero new composite indexes required (single-doc reads + single-field equality queries).

import {
    getFirestoreDoc as defaultGetFirestoreDoc,
    getFirestoreDocWithMeta as defaultGetFirestoreDocWithMeta,
    setFirestoreDoc as defaultSetFirestoreDoc,
    listFirestoreCollection as defaultListFirestoreCollection,
    queryFirestoreCollection as defaultQueryFirestoreCollection,
    commitFirestoreWrites as defaultCommitFirestoreWrites,
    createFirestoreDocIfAbsent as defaultCreateFirestoreDocIfAbsent,
    incrementFirestoreDoc as defaultIncrementFirestoreDoc,
    toFirestoreValue
} from './_firebaseServer.js';

export const LIVE_QUIZ_STATS_SCHEMA_VERSION = 1;

const inFlightBackfills = new Map();

export function liveQuizStatsDocPath(uid) {
    return `users/${uid}/stats/liveQuiz`;
}

export function resolveLiveSeriesKey(recordOrRoom = {}) {
    if (recordOrRoom && typeof recordOrRoom.liveSeriesKey === 'string' && recordOrRoom.liveSeriesKey.trim()) {
        return recordOrRoom.liveSeriesKey.trim();
    }
    if (recordOrRoom && typeof recordOrRoom.sourceQuizKey === 'string' && recordOrRoom.sourceQuizKey.trim()) {
        const hostUid = String(recordOrRoom.hostUid || 'host').trim() || 'host';
        return `quiz:${hostUid}:${recordOrRoom.sourceQuizKey.trim()}`;
    }
    const code = String(recordOrRoom?.roomCode || 'LIVE').trim().toUpperCase() || 'LIVE';
    const createdAt = Number(recordOrRoom?.createdAt) || 0;
    return createdAt > 0 ? `room:${code}_${createdAt}` : `room:${code}_${String(recordOrRoom?.sessionId || '0')}`;
}

export function computeLiveQuizAccuracy(totalCorrect, totalAnswered) {
    const correct = Math.max(0, Number(totalCorrect) || 0);
    const answered = Math.max(0, Number(totalAnswered) || 0);
    return answered > 0 ? Math.round((correct / answered) * 100) : 0;
}

export function parseLiveQuizStatsDoc(doc) {
    if (!doc || typeof doc !== 'object') return null;
    const hostedCount = Math.max(0, Math.floor(Number(doc.hostedCount) || 0));
    const joinedCount = Math.max(0, Math.floor(Number(doc.joinedCount) || 0));
    const firstPlaceWins = Math.max(0, Math.floor(Number(doc.firstPlaceWins) || 0));
    const totalCorrect = Math.max(0, Math.floor(Number(doc.totalCorrect) || 0));
    const totalAnswered = Math.max(0, Math.floor(Number(doc.totalAnswered) || 0));
    const schemaVersion = Number(doc.schemaVersion) || LIVE_QUIZ_STATS_SCHEMA_VERSION;
    const backfilledAt = doc.backfilledAt === null || doc.backfilledAt === undefined
        ? null
        : (Number.isFinite(Number(doc.backfilledAt)) ? Number(doc.backfilledAt) : null);
    const updatedAt = Number.isFinite(Number(doc.updatedAt)) ? Number(doc.updatedAt) : Date.now();
    return {
        hostedCount,
        joinedCount,
        firstPlaceWins,
        totalCorrect,
        totalAnswered,
        accuracy: computeLiveQuizAccuracy(totalCorrect, totalAnswered),
        schemaVersion,
        backfilledAt,
        updatedAt
    };
}

export function computeLiveQuizStatsFromRecords(uid, hostedRecords = [], joinedRecords = [], now = Date.now()) {
    const currentUid = String(uid || '');
    const hostedSeries = new Set();
    for (const rec of (Array.isArray(hostedRecords) ? hostedRecords : [])) {
        if (!rec || typeof rec !== 'object') continue;
        if (currentUid && rec.hostUid && String(rec.hostUid) !== currentUid) continue;
        hostedSeries.add(resolveLiveSeriesKey(rec));
    }

    const joinedSeries = new Set();
    let firstPlaceWins = 0;
    let totalCorrect = 0;
    let totalAnswered = 0;
    for (const rec of (Array.isArray(joinedRecords) ? joinedRecords : [])) {
        if (!rec || typeof rec !== 'object') continue;
        if (rec.didParticipate === false) continue;
        if (currentUid && rec.participantUid && String(rec.participantUid) !== currentUid) continue;
        joinedSeries.add(resolveLiveSeriesKey(rec));
        if (Number(rec.rank) === 1) firstPlaceWins += 1;
        totalCorrect += Math.max(0, Math.floor(Number(rec.correctCount) || 0));
        totalAnswered += Math.max(0, Math.floor(Number(rec.answeredCount) || 0));
    }

    return {
        hostedCount: hostedSeries.size,
        joinedCount: joinedSeries.size,
        firstPlaceWins,
        totalCorrect,
        totalAnswered,
        schemaVersion: LIVE_QUIZ_STATS_SCHEMA_VERSION,
        backfilledAt: now,
        updatedAt: now
    };
}

async function listAllCollectionDocs(colPath, listFirestoreCollectionFn, env) {
    const all = [];
    let pageToken = '';
    do {
        const page = await listFirestoreCollectionFn(colPath, { pageSize: 100, pageToken }, env)
            .catch(() => ({ docs: [], nextPageToken: null }));
        if (Array.isArray(page?.docs)) {
            all.push(...page.docs);
        }
        pageToken = page?.nextPageToken || '';
    } while (pageToken);
    return all;
}

function toFirestoreFields(dataObj) {
    const fields = {};
    for (const [k, v] of Object.entries(dataObj || {})) {
        if (v !== undefined) {
            fields[k] = toFirestoreValue(v);
        }
    }
    return fields;
}

function buildStatsIncrementWrite(docPath, increments = {}, setFields = {}) {
    const fields = toFirestoreFields(setFields);
    const fieldPaths = Object.keys(fields);
    const updateTransforms = [];
    for (const [k, delta] of Object.entries(increments || {})) {
        const n = Math.floor(Number(delta) || 0);
        if (!Number.isFinite(n) || n === 0) continue;
        updateTransforms.push({
            fieldPath: k,
            increment: { integerValue: String(n) }
        });
    }
    return {
        update: { name: docPath, fields },
        updateMask: { fieldPaths },
        ...(updateTransforms.length > 0 ? { updateTransforms } : {})
    };
}

export async function getLiveQuizStats(uid, deps = {}) {
    const cleanUid = String(uid || '').trim();
    if (!cleanUid) return null;
    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    const env = deps.env || null;
    const doc = await getFirestoreDocFn(liveQuizStatsDocPath(cleanUid), env).catch(() => null);
    return parseLiveQuizStatsDoc(doc);
}

export async function backfillLiveQuizStats(uid, deps = {}) {
    const cleanUid = String(uid || '').trim();
    if (!cleanUid) return null;
    const excludeHostedDocId = deps.excludeHostedDocId ? String(deps.excludeHostedDocId) : '';
    const excludeJoinedDocId = deps.excludeJoinedDocId ? String(deps.excludeJoinedDocId) : '';
    const flightKey = `${cleanUid}|${excludeHostedDocId}|${excludeJoinedDocId}`;

    if (inFlightBackfills.has(flightKey)) {
        return inFlightBackfills.get(flightKey);
    }

    const promise = (async () => {
        const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
        const listFirestoreCollectionFn = deps.listFirestoreCollection || defaultListFirestoreCollection;
        const createFirestoreDocIfAbsentFn = deps.createFirestoreDocIfAbsent || defaultCreateFirestoreDocIfAbsent;
        const env = deps.env || null;
        const statsPath = liveQuizStatsDocPath(cleanUid);

        const existing = await getFirestoreDocFn(statsPath, env).catch(() => null);
        if (existing) {
            return parseLiveQuizStatsDoc(existing);
        }

        const [rawHosted, rawJoined] = await Promise.all([
            listAllCollectionDocs(`users/${cleanUid}/liveReports`, listFirestoreCollectionFn, env),
            listAllCollectionDocs(`users/${cleanUid}/liveJoinedHistory`, listFirestoreCollectionFn, env)
        ]);

        const hosted = excludeHostedDocId
            ? rawHosted.filter((d) => String(d?._id || '') !== excludeHostedDocId)
            : rawHosted;
        const joined = excludeJoinedDocId
            ? rawJoined.filter((d) => String(d?._id || '') !== excludeJoinedDocId)
            : rawJoined;

        const now = Number.isFinite(Number(deps.now)) ? Number(deps.now) : Date.now();
        const computed = computeLiveQuizStatsFromRecords(cleanUid, hosted, joined, now);
        const createRes = await createFirestoreDocIfAbsentFn(statsPath, computed, env);
        if (!createRes?.created) {
            const raced = await getFirestoreDocFn(statsPath, env).catch(() => null);
            return parseLiveQuizStatsDoc(raced) || parseLiveQuizStatsDoc(computed);
        }
        return parseLiveQuizStatsDoc(computed);
    })();

    inFlightBackfills.set(flightKey, promise);
    try {
        return await promise;
    } finally {
        if (inFlightBackfills.get(flightKey) === promise) {
            inFlightBackfills.delete(flightKey);
        }
    }
}

async function hasExistingSeriesDoc(colPath, seriesKey, excludeDocId, { queryFirestoreCollectionFn, currentUid, kind, env }) {
    if (!seriesKey) return false;
    const matches = await queryFirestoreCollectionFn(
        colPath,
        {
            where: [{ field: 'liveSeriesKey', op: 'EQUAL', value: seriesKey }],
            limit: 5
        },
        env
    ).catch(() => []);
    return (Array.isArray(matches) ? matches : []).some((doc) => {
        if (!doc || typeof doc !== 'object') return false;
        if (excludeDocId && String(doc._id || '') === String(excludeDocId)) return false;
        if (kind === 'joined') {
            if (doc.didParticipate === false) return false;
            if (currentUid && doc.participantUid && String(doc.participantUid) !== String(currentUid)) return false;
        } else if (kind === 'hosted') {
            if (currentUid && doc.hostUid && String(doc.hostUid) !== String(currentUid)) return false;
        }
        return true;
    });
}

async function loadExistingDocMeta(docPath, deps) {
    const env = deps.env || null;
    if (typeof deps.getFirestoreDocWithMeta === 'function') {
        return deps.getFirestoreDocWithMeta(docPath, env).catch(() => null);
    }
    if (typeof deps.getFirestoreDoc === 'function') {
        const data = await deps.getFirestoreDoc(docPath, env).catch(() => null);
        return data ? { data, updateTime: null } : null;
    }
    return defaultGetFirestoreDocWithMeta(docPath, env).catch(() => null);
}

/**
 * Saves a hosted live report doc (`users/{uid}/liveReports/{docId}`) and atomically increments
 * `users/{uid}/stats/liveQuiz.hostedCount` (+1 only for a new liveSeriesKey) guarded by
 * `hostedStatsCounted: true` so retries, reloads, and Wave 34a reused rooms never double-count.
 */
export async function saveHostedLiveReportWithStats(uid, docId, payload, deps = {}) {
    const cleanUid = String(uid || '').trim();
    const docPath = `users/${cleanUid}/liveReports/${docId}`;
    const statsPath = liveQuizStatsDocPath(cleanUid);
    const env = deps.env || null;
    const now = Number.isFinite(Number(deps.now)) ? Number(deps.now) : Date.now();
    const setFirestoreDocFn = deps.setFirestoreDoc || defaultSetFirestoreDoc;
    const queryFirestoreCollectionFn = deps.queryFirestoreCollection || defaultQueryFirestoreCollection;
    const commitFirestoreWritesFn = deps.commitFirestoreWrites || defaultCommitFirestoreWrites;
    const incrementFirestoreDocFn = deps.incrementFirestoreDoc || defaultIncrementFirestoreDoc;
    const useAtomicCommit = typeof deps.commitFirestoreWrites === 'function' || !deps.setFirestoreDoc;

    const liveSeriesKey = resolveLiveSeriesKey({ ...payload, hostUid: payload?.hostUid || cleanUid });
    const existingMeta = await loadExistingDocMeta(docPath, deps);
    const existingDoc = existingMeta?.data || null;

    const nextPayload = {
        ...payload,
        liveSeriesKey,
        hostedStatsCounted: true
    };

    if (existingDoc?.hostedStatsCounted === true) {
        await setFirestoreDocFn(docPath, nextPayload, env);
        return { counted: false, alreadyCounted: true, hostedDelta: 0, payload: nextPayload };
    }

    // Ensure stats doc exists before incrementing so pre-existing records are included once
    await backfillLiveQuizStats(cleanUid, { ...deps, excludeHostedDocId: docId, now });

    const matchesOwner = !nextPayload.hostUid || String(nextPayload.hostUid) === cleanUid;
    const isExistingSeries = matchesOwner
        ? await hasExistingSeriesDoc(`users/${cleanUid}/liveReports`, liveSeriesKey, docId, {
            queryFirestoreCollectionFn,
            currentUid: cleanUid,
            kind: 'hosted',
            env
        })
        : true;
    const hostedDelta = (matchesOwner && !isExistingSeries) ? 1 : 0;

    if (useAtomicCommit) {
        const docWrite = {
            update: { name: docPath, fields: toFirestoreFields(nextPayload) },
            currentDocument: existingMeta?.updateTime
                ? { updateTime: existingMeta.updateTime }
                : { exists: false }
        };
        const writes = [docWrite];
        if (hostedDelta > 0) {
            writes.push(
                buildStatsIncrementWrite(
                    statsPath,
                    { hostedCount: hostedDelta },
                    { schemaVersion: LIVE_QUIZ_STATS_SCHEMA_VERSION, updatedAt: now }
                )
            );
        }
        try {
            await commitFirestoreWritesFn(writes, env);
            return { counted: true, alreadyCounted: false, hostedDelta, payload: nextPayload };
        } catch (err) {
            if (err?.code === 'ALREADY_EXISTS' || err?.code === 'FAILED_PRECONDITION' || err?.status === 409) {
                return { counted: false, alreadyCounted: true, hostedDelta: 0, conflict: true, payload: nextPayload };
            }
            throw err;
        }
    }

    await setFirestoreDocFn(docPath, nextPayload, env);
    if (hostedDelta > 0) {
        await incrementFirestoreDocFn(
            statsPath,
            { hostedCount: hostedDelta },
            { schemaVersion: LIVE_QUIZ_STATS_SCHEMA_VERSION, updatedAt: now },
            env
        );
    }
    return { counted: true, alreadyCounted: false, hostedDelta, payload: nextPayload };
}

/**
 * Saves a joined live record (`users/{uid}/liveJoinedHistory/{docId}`) and atomically increments
 * `users/{uid}/stats/liveQuiz` (`joinedCount` +1 for new liveSeriesKey, `totalCorrect`,
 * `totalAnswered`, `firstPlaceWins` +1 if rank === 1) guarded by `statsCounted: true`.
 */
export async function saveJoinedLiveRecordWithStats(uid, docId, payload, deps = {}) {
    const cleanUid = String(uid || '').trim();
    const docPath = `users/${cleanUid}/liveJoinedHistory/${docId}`;
    const statsPath = liveQuizStatsDocPath(cleanUid);
    const env = deps.env || null;
    const now = Number.isFinite(Number(deps.now)) ? Number(deps.now) : Date.now();
    const setFirestoreDocFn = deps.setFirestoreDoc || defaultSetFirestoreDoc;
    const queryFirestoreCollectionFn = deps.queryFirestoreCollection || defaultQueryFirestoreCollection;
    const commitFirestoreWritesFn = deps.commitFirestoreWrites || defaultCommitFirestoreWrites;
    const incrementFirestoreDocFn = deps.incrementFirestoreDoc || defaultIncrementFirestoreDoc;
    const useAtomicCommit = typeof deps.commitFirestoreWrites === 'function' || !deps.setFirestoreDoc;

    const liveSeriesKey = resolveLiveSeriesKey({ ...payload, participantUid: payload?.participantUid || cleanUid });
    const existingMeta = await loadExistingDocMeta(docPath, deps);
    const existingDoc = existingMeta?.data || null;

    if (payload?.didParticipate === false) {
        const skippedPayload = { ...payload, liveSeriesKey };
        await setFirestoreDocFn(docPath, skippedPayload, env);
        return { counted: false, skipped: true, deltas: null, payload: skippedPayload };
    }

    const nextPayload = {
        ...payload,
        liveSeriesKey,
        statsCounted: true
    };

    if (existingDoc?.statsCounted === true) {
        await setFirestoreDocFn(docPath, nextPayload, env);
        return { counted: false, alreadyCounted: true, deltas: null, payload: nextPayload };
    }

    await backfillLiveQuizStats(cleanUid, { ...deps, excludeJoinedDocId: docId, now });

    const matchesOwner = !nextPayload.participantUid || String(nextPayload.participantUid) === cleanUid;
    const isExistingSeries = matchesOwner
        ? await hasExistingSeriesDoc(`users/${cleanUid}/liveJoinedHistory`, liveSeriesKey, docId, {
            queryFirestoreCollectionFn,
            currentUid: cleanUid,
            kind: 'joined',
            env
        })
        : true;

    const deltas = {
        joinedCount: (matchesOwner && !isExistingSeries) ? 1 : 0,
        firstPlaceWins: (matchesOwner && Number(nextPayload.rank) === 1) ? 1 : 0,
        totalCorrect: matchesOwner ? Math.max(0, Math.floor(Number(nextPayload.correctCount) || 0)) : 0,
        totalAnswered: matchesOwner ? Math.max(0, Math.floor(Number(nextPayload.answeredCount) || 0)) : 0
    };
    const hasIncrement = deltas.joinedCount > 0 || deltas.firstPlaceWins > 0 || deltas.totalCorrect > 0 || deltas.totalAnswered > 0;

    if (useAtomicCommit) {
        const docWrite = {
            update: { name: docPath, fields: toFirestoreFields(nextPayload) },
            currentDocument: existingMeta?.updateTime
                ? { updateTime: existingMeta.updateTime }
                : { exists: false }
        };
        const writes = [docWrite];
        if (hasIncrement) {
            writes.push(
                buildStatsIncrementWrite(
                    statsPath,
                    deltas,
                    { schemaVersion: LIVE_QUIZ_STATS_SCHEMA_VERSION, updatedAt: now }
                )
            );
        }
        try {
            await commitFirestoreWritesFn(writes, env);
            return { counted: true, alreadyCounted: false, deltas, payload: nextPayload };
        } catch (err) {
            if (err?.code === 'ALREADY_EXISTS' || err?.code === 'FAILED_PRECONDITION' || err?.status === 409) {
                return { counted: false, alreadyCounted: true, deltas: null, conflict: true, payload: nextPayload };
            }
            throw err;
        }
    }

    await setFirestoreDocFn(docPath, nextPayload, env);
    if (hasIncrement) {
        await incrementFirestoreDocFn(
            statsPath,
            deltas,
            { schemaVersion: LIVE_QUIZ_STATS_SCHEMA_VERSION, updatedAt: now },
            env
        );
    }
    return { counted: true, alreadyCounted: false, deltas, payload: nextPayload };
}
