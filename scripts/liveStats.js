// scripts/liveStats.js
// Client-side 1-read Live Quiz stats helper (`users/{uid}/stats/liveQuiz`)
// and one-time lazy backfill trigger (writes remain server-authoritative via /api/cloud-sync).

import {
    isFirebaseConfigured,
    loadFirebaseConfig,
    getFirebaseFirestore,
    getFirebaseFirestoreModule
} from './firebaseConfig.js';
import { firebaseAdapter } from './adapters/firebaseAdapter.js';
import {
    isAppOnline,
    withTimeout,
    reportNetworkFailure,
    isLikelyNetworkError,
    LAZY_LOAD_TIMEOUT_MS
} from './networkStatus.js';

export const LIVE_QUIZ_STATS_SCHEMA_VERSION = 1;

const inFlightBackfills = new Map();

export function computeLiveQuizAccuracy(totalCorrect, totalAnswered) {
    const correct = Math.max(0, Number(totalCorrect) || 0);
    const answered = Math.max(0, Number(totalAnswered) || 0);
    return answered > 0 ? Math.round((correct / answered) * 100) : 0;
}

export function parseLiveQuizStats(doc) {
    if (!doc || typeof doc !== 'object') return null;
    const hostedCount = Math.max(0, Math.floor(Number(doc.hostedCount) || 0));
    const joinedCount = Math.max(0, Math.floor(Number(doc.joinedCount) || 0));
    const firstPlaceWins = Math.max(0, Math.floor(Number(doc.firstPlaceWins) || 0));
    const totalCorrect = Math.max(0, Math.floor(Number(doc.totalCorrect) || 0));
    const totalAnswered = Math.max(0, Math.floor(Number(doc.totalAnswered) || 0));
    return {
        hostedCount,
        joinedCount,
        firstPlaceWins,
        totalCorrect,
        totalAnswered,
        accuracy: computeLiveQuizAccuracy(totalCorrect, totalAnswered),
        schemaVersion: Number(doc.schemaVersion) || LIVE_QUIZ_STATS_SCHEMA_VERSION,
        backfilledAt: doc.backfilledAt === null || doc.backfilledAt === undefined
            ? null
            : (Number.isFinite(Number(doc.backfilledAt)) ? Number(doc.backfilledAt) : null),
        updatedAt: Number.isFinite(Number(doc.updatedAt)) ? Number(doc.updatedAt) : Date.now()
    };
}

/**
 * Reads ONLY `users/{uid}/stats/liveQuiz` (1 single Firestore read).
 * Returns the parsed stats object (including computed `accuracy`) or `null` if not initialized yet.
 */
export async function getLiveQuizStats(uid) {
    const cleanUid = String(uid || '').trim();
    if (!cleanUid || !isAppOnline()) return null;
    await loadFirebaseConfig();
    if (!isFirebaseConfigured() || !isAppOnline()) return null;

    const [db, fsMod] = await Promise.all([
        getFirebaseFirestore(),
        getFirebaseFirestoreModule()
    ]);
    try {
        const snap = await withTimeout(
            fsMod.getDoc(fsMod.doc(db, 'users', cleanUid, 'stats', 'liveQuiz')),
            LAZY_LOAD_TIMEOUT_MS,
            'firebase',
            { reportFailure: true }
        );
        if (!snap.exists()) return null;
        return parseLiveQuizStats(snap.data());
    } catch (err) {
        if (isLikelyNetworkError(err)) {
            reportNetworkFailure('firebase', 'live_stats_failed');
        }
        throw err;
    }
}

/**
 * Triggers a one-time server-side lazy backfill of `users/{uid}/stats/liveQuiz` when missing.
 * Deduplicates simultaneous calls per uid with an in-flight promise guard.
 */
export async function backfillLiveQuizStats(uid) {
    const cleanUid = String(uid || '').trim();
    if (!cleanUid || !isAppOnline()) return null;

    if (inFlightBackfills.has(cleanUid)) {
        return inFlightBackfills.get(cleanUid);
    }

    const promise = (async () => {
        const token = await firebaseAdapter.getIdToken?.().catch(() => null);
        if (!token || !isAppOnline()) return null;

        const backfillTimeoutMs = Math.max(LAZY_LOAD_TIMEOUT_MS, 15000);
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), backfillTimeoutMs) : null;
        let response;
        try {
            response = await fetch('/api/cloud-sync', {
                method: 'POST',
                credentials: 'same-origin',
                headers: {
                    'Content-Type': 'application/json',
                    'x-csrf-token': 'nodal-cloud-sync',
                    Authorization: `Bearer ${token}`
                },
                body: JSON.stringify({ action: 'backfillLiveQuizStats' }),
                ...(controller ? { signal: controller.signal } : {})
            });
        } catch (fetchErr) {
            if (fetchErr?.name === 'AbortError' || isLikelyNetworkError(fetchErr)) {
                reportNetworkFailure('firebase', 'live_stats_backfill_failed');
            }
            throw fetchErr;
        } finally {
            if (timer !== null) clearTimeout(timer);
        }
        if (!response.ok) {
            const errData = await response.json().catch(() => ({}));
            throw new Error(errData?.error || `Failed to backfill live quiz stats (${response.status})`);
        }
        const data = await response.json().catch(() => ({}));
        return parseLiveQuizStats(data?.stats || null);
    })();

    inFlightBackfills.set(cleanUid, promise);
    try {
        return await promise;
    } finally {
        if (inFlightBackfills.get(cleanUid) === promise) {
            inFlightBackfills.delete(cleanUid);
        }
    }
}
