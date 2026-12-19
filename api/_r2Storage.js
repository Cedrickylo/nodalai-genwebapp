// api/_r2Storage.js
// Cloudflare R2 storage helper for QUIZ_R2_BUCKET with safe local/dev fallback,
// canonical key builders, idempotent writes, and write-before-delete verification.

const ARCHIVE_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function isR2BucketLike(candidate) {
    return Boolean(
        candidate &&
        typeof candidate === 'object' &&
        typeof candidate.get === 'function' &&
        typeof candidate.put === 'function' &&
        typeof candidate.delete === 'function'
    );
}

/**
 * Resolves the Cloudflare R2 bucket binding from an explicit bucket, request/env context,
 * Worker globals, or process.env. Returns null when unbound (local/dev fallback).
 */
export function resolveR2Bucket(bucketOrEnv = null) {
    if (isR2BucketLike(bucketOrEnv)) return bucketOrEnv;
    if (isR2BucketLike(bucketOrEnv?.r2Bucket)) return bucketOrEnv.r2Bucket;
    if (isR2BucketLike(bucketOrEnv?.QUIZ_R2_BUCKET)) return bucketOrEnv.QUIZ_R2_BUCKET;
    if (isR2BucketLike(bucketOrEnv?.env?.QUIZ_R2_BUCKET)) return bucketOrEnv.env.QUIZ_R2_BUCKET;
    if (isR2BucketLike(bucketOrEnv?.bucket)) return bucketOrEnv.bucket;

    if (typeof globalThis !== 'undefined') {
        if (isR2BucketLike(globalThis.__QUIZ_R2_BUCKET)) return globalThis.__QUIZ_R2_BUCKET;
        if (isR2BucketLike(globalThis.__CF_ENV__?.QUIZ_R2_BUCKET)) return globalThis.__CF_ENV__.QUIZ_R2_BUCKET;
    }

    if (typeof process !== 'undefined' && process.env && isR2BucketLike(process.env.QUIZ_R2_BUCKET)) {
        return process.env.QUIZ_R2_BUCKET;
    }

    return null;
}

export function isR2Configured(bucketOrEnv = null) {
    return Boolean(resolveR2Bucket(bucketOrEnv));
}

export function normalizeR2Key(key) {
    const clean = String(key || '').trim().replace(/^\/+/, '').replace(/\/+$/, '');
    if (!clean) {
        throw new Error('R2 object key must be a non-empty string.');
    }
    const segments = clean.split('/');
    for (const seg of segments) {
        if (!seg || seg === '.' || seg === '..') {
            throw new Error(`Invalid R2 object key: "${key}".`);
        }
    }
    return clean;
}

function sanitizeKeySegment(value, label = 'segment') {
    const raw = String(value ?? '').trim();
    if (!raw || raw === '.' || raw === '..') {
        throw new Error(`R2 key ${label} is required.`);
    }
    return encodeURIComponent(raw);
}

export function formatArchiveDate(dateInput = new Date()) {
    if (typeof dateInput === 'string') {
        const trimmed = dateInput.trim();
        if (ARCHIVE_DATE_REGEX.test(trimmed)) return trimmed;
        const parsed = new Date(trimmed);
        if (!Number.isNaN(parsed.getTime())) {
            return parsed.toISOString().slice(0, 10);
        }
        throw new Error(`Invalid archive date: "${dateInput}". Expected YYYY-MM-DD.`);
    }
    const dateObj = dateInput instanceof Date ? dateInput : new Date(dateInput);
    if (Number.isNaN(dateObj.getTime())) {
        throw new Error('Invalid archive date value.');
    }
    return dateObj.toISOString().slice(0, 10);
}

// --- Canonical R2 Key Builders ---

export function buildGeneratedQuizKey(uid, quizId) {
    return `users/${sanitizeKeySegment(uid, 'uid')}/generated-quizzes/${sanitizeKeySegment(quizId, 'quizId')}.json`;
}

export function buildQuizStatsKey(uid, quizId, attemptId) {
    return `stats/quiz/${sanitizeKeySegment(uid, 'uid')}/${sanitizeKeySegment(quizId, 'quizId')}/${sanitizeKeySegment(attemptId, 'attemptId')}.json`;
}

export function buildLiveStatsKey(sessionId) {
    return `stats/live/${sanitizeKeySegment(sessionId, 'sessionId')}.json`;
}

export function buildLiveJoinedKey(uid, sessionId) {
    return `stats/live-joined/${sanitizeKeySegment(uid, 'uid')}/${sanitizeKeySegment(sessionId, 'sessionId')}.json`;
}

export function buildLogArchiveKey(dateOrTimestamp, logId) {
    const dateStr = formatArchiveDate(dateOrTimestamp ?? new Date());
    return `logs/archive/${dateStr}/${sanitizeKeySegment(logId, 'logId')}.json`;
}

export function buildLiveQuizKey(sessionId) {
    return `live-quizzes/${sanitizeKeySegment(sessionId, 'sessionId')}.json`;
}

export const R2_KEY_BUILDERS = {
    generatedQuiz: buildGeneratedQuizKey,
    quizStats: buildQuizStatsKey,
    liveStats: buildLiveStatsKey,
    liveJoined: buildLiveJoinedKey,
    logArchive: buildLogArchiveKey,
    liveQuiz: buildLiveQuizKey
};

function normalizeCustomMetadata(metadata) {
    if (!metadata || typeof metadata !== 'object') return {};
    const out = {};
    for (const [k, v] of Object.entries(metadata)) {
        if (v === undefined || v === null) continue;
        const cleanKey = String(k || '').trim();
        if (!cleanKey) continue;
        out[cleanKey] = typeof v === 'string' ? v : String(v);
    }
    return out;
}

/**
 * Checks object metadata in R2. Returns null if the key does not exist or R2 is unbound.
 */
export async function headKey(key, bucketOrEnv = null) {
    const cleanKey = normalizeR2Key(key);
    const bucket = resolveR2Bucket(bucketOrEnv);
    if (!bucket) return null;
    if (typeof bucket.head !== 'function') {
        const obj = await bucket.get(cleanKey);
        return obj || null;
    }
    const head = await bucket.head(cleanKey);
    return head || null;
}

/**
 * Reads and parses a JSON object from R2. Returns null if missing or R2 is unbound.
 */
export async function getJson(key, bucketOrEnv = null) {
    const cleanKey = normalizeR2Key(key);
    const bucket = resolveR2Bucket(bucketOrEnv);
    if (!bucket) return null;

    const obj = await bucket.get(cleanKey);
    if (!obj) return null;

    if (typeof obj.json === 'function') {
        return await obj.json();
    }
    const text = typeof obj.text === 'function' ? await obj.text() : String(obj.body ?? '');
    if (!text) return null;
    return JSON.parse(text);
}

/**
 * Writes a JSON payload to R2. Safely no-ops when QUIZ_R2_BUCKET is unbound.
 * Supports `options.skipIfExists` / `options.ifAbsent` for idempotency and `options.verify` for post-write head verification.
 */
export async function putJson(key, data, metadata = {}, options = {}) {
    if (data === undefined) {
        throw new Error('putJson requires a defined JSON-serializable payload.');
    }

    const cleanKey = normalizeR2Key(key);
    const bucket = resolveR2Bucket(options?.bucket || options?.env || options);
    if (!bucket) {
        return {
            ok: false,
            skipped: true,
            fallback: true,
            reason: 'r2_unbound',
            key: cleanKey
        };
    }

    if (options?.skipIfExists || options?.ifAbsent) {
        const existing = await headKey(cleanKey, bucket);
        if (existing) {
            return {
                ok: true,
                skipped: true,
                fallback: false,
                reason: 'already_exists',
                key: cleanKey,
                etag: existing.etag || existing.httpEtag || null,
                size: Number(existing.size ?? 0),
                head: existing
            };
        }
    }

    const serialized = JSON.stringify(data);
    const customMetadata = normalizeCustomMetadata(metadata);
    const putOptions = {
        httpMetadata: {
            contentType: 'application/json; charset=utf-8'
        }
    };
    if (Object.keys(customMetadata).length > 0) {
        putOptions.customMetadata = customMetadata;
    }

    const putResult = await bucket.put(cleanKey, serialized, putOptions);
    if (!putResult) {
        throw new Error(`R2 put returned an empty result for key "${cleanKey}".`);
    }

    if (options?.verify) {
        const verifiedHead = await headKey(cleanKey, bucket);
        if (!verifiedHead) {
            throw new Error(`R2 write verification failed for key "${cleanKey}".`);
        }
    }

    return {
        ok: true,
        skipped: false,
        fallback: false,
        key: cleanKey,
        etag: putResult.etag || putResult.httpEtag || null,
        size: Number(putResult.size ?? serialized.length)
    };
}

/**
 * Deletes an object from R2. Safely no-ops when QUIZ_R2_BUCKET is unbound.
 */
export async function deleteKey(key, bucketOrEnv = null) {
    const cleanKey = normalizeR2Key(key);
    const bucket = resolveR2Bucket(bucketOrEnv);
    if (!bucket) {
        return {
            ok: false,
            deleted: false,
            skipped: true,
            fallback: true,
            reason: 'r2_unbound',
            key: cleanKey
        };
    }

    await bucket.delete(cleanKey);
    return {
        ok: true,
        deleted: true,
        skipped: false,
        fallback: false,
        key: cleanKey
    };
}

/**
 * Deletes all objects in R2 matching a prefix using paginated list + batch delete.
 * Safely no-ops when QUIZ_R2_BUCKET is unbound.
 */
export async function deleteByPrefix(prefix, bucketOrEnv = null) {
    const rawPrefix = String(prefix || '').trim().replace(/^\/+/, '');
    if (!rawPrefix) {
        throw new Error('R2 prefix must be a non-empty string.');
    }
    const segments = rawPrefix.split('/').filter(Boolean);
    for (const seg of segments) {
        if (seg === '.' || seg === '..') {
            throw new Error(`Invalid R2 prefix: "${prefix}".`);
        }
    }
    const cleanPrefix = rawPrefix;

    const bucket = resolveR2Bucket(bucketOrEnv);
    if (!bucket || typeof bucket.list !== 'function') {
        return {
            ok: false,
            deleted: 0,
            skipped: true,
            fallback: true,
            reason: 'r2_unbound',
            prefix: cleanPrefix
        };
    }

    let cursor = undefined;
    let deleted = 0;
    do {
        const listed = await bucket.list({ prefix: cleanPrefix, ...(cursor ? { cursor } : {}) });
        const objects = Array.isArray(listed?.objects) ? listed.objects : [];
        const keys = objects.map((obj) => obj?.key).filter(Boolean);
        if (keys.length > 0) {
            await bucket.delete(keys);
            deleted += keys.length;
        }
        cursor = listed?.truncated && listed?.cursor ? listed.cursor : undefined;
    } while (cursor);

    return {
        ok: true,
        deleted,
        skipped: false,
        fallback: false,
        prefix: cleanPrefix
    };
}

/**
 * Idempotently archives a JSON payload to R2: skips writing if `headKey(key)` already exists,
 * otherwise writes and verifies the object is readable/present in R2.
 */
export async function archiveJson(key, data, metadata = {}, options = {}) {
    const cleanKey = normalizeR2Key(key);
    const bucket = resolveR2Bucket(options?.bucket || options?.env || options);
    if (!bucket) {
        return {
            ok: false,
            archived: false,
            skipped: true,
            fallback: true,
            reason: 'r2_unbound',
            key: cleanKey
        };
    }

    const existing = await headKey(cleanKey, bucket);
    if (existing) {
        return {
            ok: true,
            archived: false,
            alreadyArchived: true,
            skipped: true,
            fallback: false,
            reason: 'already_archived',
            key: cleanKey,
            etag: existing.etag || existing.httpEtag || null,
            size: Number(existing.size ?? 0),
            head: existing
        };
    }

    const writeResult = await putJson(cleanKey, data, metadata, {
        ...options,
        bucket,
        skipIfExists: false,
        verify: true
    });

    if (options?.verifyContent) {
        const readBack = await getJson(cleanKey, bucket);
        if (readBack === null || readBack === undefined) {
            throw new Error(`R2 content verification failed for key "${cleanKey}".`);
        }
    }

    return {
        ok: true,
        archived: true,
        alreadyArchived: false,
        skipped: false,
        fallback: false,
        key: cleanKey,
        etag: writeResult.etag,
        size: writeResult.size
    };
}

/**
 * Verifies an archived R2 object exists (and optionally parses as valid JSON) before invoking
 * a source-deletion callback. Never deletes the source if R2 is unbound or verification fails.
 */
export async function archiveAndDeleteSource(
    { key, data, metadata = {}, deleteSource, verifyContent = false } = {},
    options = {}
) {
    const cleanKey = normalizeR2Key(key);
    const bucket = resolveR2Bucket(options?.bucket || options?.env || options);
    if (!bucket) {
        return {
            ok: false,
            archived: false,
            alreadyArchived: false,
            deletedSource: false,
            skipped: true,
            fallback: true,
            reason: 'r2_unbound',
            key: cleanKey
        };
    }

    const archiveResult = await archiveJson(cleanKey, data, metadata, {
        ...options,
        bucket,
        verifyContent
    });

    const verifiedHead = await headKey(cleanKey, bucket);
    if (!verifiedHead || Number(verifiedHead.size ?? 1) <= 0) {
        throw new Error(`Write-before-delete verification failed for key "${cleanKey}": object missing or empty.`);
    }

    if (verifyContent && archiveResult.alreadyArchived) {
        const readBack = await getJson(cleanKey, bucket);
        if (readBack === null || readBack === undefined) {
            throw new Error(`Write-before-delete content verification failed for key "${cleanKey}".`);
        }
    }

    let deletedSource = false;
    if (typeof deleteSource === 'function') {
        await deleteSource({
            key: cleanKey,
            etag: archiveResult.etag || verifiedHead.etag || null,
            alreadyArchived: Boolean(archiveResult.alreadyArchived)
        });
        deletedSource = true;
    }

    return {
        ok: true,
        archived: Boolean(archiveResult.archived),
        alreadyArchived: Boolean(archiveResult.alreadyArchived),
        deletedSource,
        fallback: false,
        key: cleanKey,
        etag: archiveResult.etag || verifiedHead.etag || null,
        size: Number(verifiedHead.size ?? archiveResult.size ?? 0)
    };
}
