// api/_r2Storage.js
// Cloudflare R2 Object Storage integration helper module for Nodal AI.
// Handles Hot -> Cold tiering of quizzes (>30d), stats, closed live rooms,
// and system audit log archives with write-before-delete guarantees.

export function getR2Bucket(env = null) {
    if (env?.QUIZ_R2_BUCKET) return env.QUIZ_R2_BUCKET;
    if (typeof globalThis !== 'undefined' && globalThis.__CF_ENV__?.QUIZ_R2_BUCKET) {
        return globalThis.__CF_ENV__.QUIZ_R2_BUCKET;
    }
    if (typeof process !== 'undefined' && process.env?.QUIZ_R2_BUCKET) {
        return process.env.QUIZ_R2_BUCKET;
    }
    return null;
}

export function isR2Configured(env = null) {
    const bucket = getR2Bucket(env);
    return Boolean(bucket && typeof bucket.put === 'function' && typeof bucket.get === 'function');
}

/**
 * Puts a JSON object into R2 and verifies write completion.
 */
export async function putR2Json(key, data, metadata = {}, env = null) {
    const bucket = getR2Bucket(env);
    if (!bucket) {
        return { ok: false, skipped: true, error: 'R2 bucket binding not configured.' };
    }

    const cleanKey = String(key || '').trim().replace(/^\/+/, '');
    if (!cleanKey) throw new Error('Invalid R2 key');

    const jsonString = typeof data === 'string' ? data : JSON.stringify(data);
    const sizeBytes = new TextEncoder().encode(jsonString).length;

    const customMetadata = {
        sizeBytes: String(sizeBytes),
        savedAt: String(Date.now()),
        ...metadata
    };

    const obj = await bucket.put(cleanKey, jsonString, {
        httpMetadata: {
            contentType: 'application/json; charset=utf-8'
        },
        customMetadata
    });

    return {
        ok: true,
        key: cleanKey,
        sizeBytes,
        etag: obj?.etag || null,
        uploadedAt: Date.now()
    };
}

/**
 * Reads a JSON object from R2.
 */
export async function getR2Json(key, env = null) {
    const bucket = getR2Bucket(env);
    if (!bucket) return null;

    const cleanKey = String(key || '').trim().replace(/^\/+/, '');
    if (!cleanKey) return null;

    const object = await bucket.get(cleanKey);
    if (!object) return null;

    const text = await object.text();
    try {
        return {
            key: cleanKey,
            data: JSON.parse(text),
            metadata: object.customMetadata || {},
            sizeBytes: object.size
        };
    } catch {
        return {
            key: cleanKey,
            data: text,
            metadata: object.customMetadata || {},
            sizeBytes: object.size
        };
    }
}

/**
 * Deletes an object from R2.
 */
export async function deleteR2Object(key, env = null) {
    const bucket = getR2Bucket(env);
    if (!bucket) return false;

    const cleanKey = String(key || '').trim().replace(/^\/+/, '');
    if (!cleanKey) return false;

    await bucket.delete(cleanKey);
    return true;
}

/**
 * Sweeps quizzes older than 30 days from Firestore to R2.
 * Replaces Firestore document with lightweight pointer to preserve history lists.
 */
export async function sweepOldQuizzesToR2(deps = {}, options = {}) {
    const {
        listFirestoreCollection,
        listFirestoreCollectionGroup,
        getFirestoreDoc,
        patchFirestoreDoc,
        writeSystemAuditLog,
        env = null
    } = deps;

    if (!isR2Configured(env)) {
        return { ok: false, skipped: true, reason: 'R2 bucket binding not configured.' };
    }

    const now = typeof deps.now === 'function' ? deps.now() : Date.now();
    const thirtyDaysAgoMs = now - (30 * 24 * 60 * 60 * 1000);
    const maxMigrate = Math.max(1, Number(options.maxMigrate) || 100);

    let scanned = 0;
    let migrated = 0;

    let candidateDocs = [];
    if (typeof listFirestoreCollectionGroup === 'function') {
        try {
            candidateDocs = await listFirestoreCollectionGroup('quizzes', 200, env);
        } catch (err) {
            console.warn('[R2Sweep] listFirestoreCollectionGroup failed:', err?.message || err);
        }
    }

    for (const doc of candidateDocs) {
        if (migrated >= maxMigrate) break;
        scanned++;

        if (doc.archivedToR2) continue; // Idempotency check

        const docTs = Number(doc.timestamp || doc.createdAt || 0);
        if (!docTs || docTs > thirtyDaysAgoMs) continue; // Under 30 days old

        const uid = doc._parentUid || doc.ownerUid || doc.uid;
        const quizId = doc._id || doc.id || doc.quizKey;
        if (!uid || !quizId) continue;

        const r2Key = `users/${uid}/generated-quizzes/${quizId}.json`;
        const payloadToArchive = {
            id: quizId,
            ownerUid: uid,
            title: doc.title || doc.fileName || 'Archived Quiz',
            fileName: doc.fileName || null,
            questions: doc.questions || doc.q || [],
            config: doc.config || doc.c || {},
            timestamp: docTs,
            migratedAt: now
        };

        const putResult = await putR2Json(r2Key, payloadToArchive, { uid, quizId }, env);
        if (!putResult.ok) {
            console.error(`[R2Sweep] Failed to put quiz ${quizId} to R2:`, putResult.error);
            continue;
        }

        // Write-before-delete guarantee: replace heavy question body with pointer
        const docPath = `users/${uid}/quizzes/${quizId}`;
        await patchFirestoreDoc(docPath, {
            archivedToR2: true,
            r2Key,
            archivedAt: now,
            sizeBytes: putResult.sizeBytes,
            fileName: doc.fileName || doc.title || 'Archived Quiz',
            title: doc.title || doc.fileName || 'Archived Quiz',
            questionCount: Array.isArray(doc.questions) ? doc.questions.length : (Array.isArray(doc.q) ? doc.q.length : 0),
            config: doc.config || doc.c || {},
            timestamp: docTs,
            questions: [], // Free hot space
            q: []
        }, env);

        migrated++;
    }

    if (migrated > 0 && typeof writeSystemAuditLog === 'function') {
        writeSystemAuditLog({
            action: 'quizzes_archived_to_r2',
            category: 'system',
            actorType: 'system',
            details: { scanned, migrated }
        }, env).catch(() => {});
    }

    return { ok: true, scanned, migrated };
}

/**
 * Sweeps system audit logs older than 30 days from Firestore to R2.
 */
export async function sweepOldAuditLogsToR2(deps = {}, options = {}) {
    const {
        listFirestoreCollection,
        deleteFirestoreDoc,
        writeSystemAuditLog,
        env = null
    } = deps;

    if (!isR2Configured(env)) {
        return { ok: false, skipped: true, reason: 'R2 bucket binding not configured.' };
    }

    const now = typeof deps.now === 'function' ? deps.now() : Date.now();
    const thirtyDaysAgoMs = now - (30 * 24 * 60 * 60 * 1000);
    const maxLogs = Math.max(1, Number(options.maxLogs) || 200);

    let pageToken = '';
    let scanned = 0;
    let archived = 0;

    const page = await listFirestoreCollection('systemAuditLogs', { pageSize: maxLogs, pageToken }, env);
    const docs = Array.isArray(page?.docs) ? page.docs : [];
    scanned = docs.length;

    for (const doc of docs) {
        const docId = doc._id || doc.id;
        if (!docId) continue;

        const ts = Number(doc.createdAtMs || doc.timestamp || 0);
        if (!ts || ts > thirtyDaysAgoMs) continue;

        const dateStr = new Date(ts).toISOString().slice(0, 10);
        const r2Key = `logs/archive/${dateStr}/${docId}.json`;

        const putResult = await putR2Json(r2Key, doc, { docId }, env);
        if (!putResult.ok) continue;

        // Delete Firestore document only after verified R2 upload
        await deleteFirestoreDoc(`systemAuditLogs/${docId}`, env);
        archived++;
    }

    return { ok: true, scanned, archived };
}
