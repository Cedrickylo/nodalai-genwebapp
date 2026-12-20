// api/_firebaseServer.js
// Zero-dependency Firebase server utilities using standard Web Crypto (crypto.subtle)
// and native fetch() for Cloudflare Workers without firebase-admin/gRPC dependencies.

import { buildSystemAuditRecord, inferAdminActionSeverity } from './_audit.js';

const FIREBASE_JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const IDENTITY_TOOLKIT_BASE = 'https://identitytoolkit.googleapis.com/v1';

let jwksCache = { keys: [], expiresAt: 0 };
let oauthTokenCache = { accessToken: null, expiresAt: 0 };

function getEnv(name, env = null) {
    if (env && env[name] !== undefined) return env[name];
    if (typeof process !== 'undefined' && process.env && process.env[name] !== undefined) {
        return process.env[name];
    }
    return undefined;
}

function tryParseServiceAccountJson(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === 'string') return JSON.parse(parsed);
        if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
    try {
        let candidate = trimmed;
        if (
            (candidate.startsWith('"') && candidate.endsWith('"') && candidate.length >= 2) ||
            (candidate.startsWith("'") && candidate.endsWith("'") && candidate.length >= 2)
        ) {
            candidate = candidate.slice(1, -1);
        }
        candidate = candidate.replace(/\\"/g, '"');
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
    return null;
}

function getServiceAccountCredentials(env = null) {
    const rawJson = getEnv('FIREBASE_SERVICE_ACCOUNT_JSON', env);
    if (rawJson) {
        const parsed = tryParseServiceAccountJson(rawJson);
        if (parsed?.project_id && parsed?.client_email && parsed?.private_key) {
            return {
                projectId: parsed.project_id,
                clientEmail: parsed.client_email,
                privateKey: String(parsed.private_key).replace(/\\n/g, '\n')
            };
        }
    }

    const projectId = getEnv('FIREBASE_PROJECT_ID', env);
    const clientEmail = getEnv('FIREBASE_CLIENT_EMAIL', env);
    const privateKey = getEnv('FIREBASE_PRIVATE_KEY', env);
    if (!projectId) return null;

    return {
        projectId,
        clientEmail: clientEmail || null,
        privateKey: privateKey ? String(privateKey).replace(/\\n/g, '\n') : null
    };
}

export function isFirebaseServerConfigured(env = null) {
    const creds = getServiceAccountCredentials(env);
    return Boolean(creds && creds.projectId && creds.clientEmail && creds.privateKey);
}

function base64UrlToUint8Array(b64u) {
    const padded = b64u.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64u.length % 4)) % 4);
    const binStr = atob(padded);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
    return bytes;
}

function uint8ArrayToBase64Url(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function encodeJsonBase64Url(obj) {
    const bytes = new TextEncoder().encode(JSON.stringify(obj));
    return uint8ArrayToBase64Url(bytes);
}

function decodeBase64UrlJson(b64u) {
    const bytes = base64UrlToUint8Array(b64u);
    return JSON.parse(new TextDecoder().decode(bytes));
}

function pemToArrayBuffer(pem) {
    const body = pem
        .replace(/-----BEGIN [A-Z ]+-----/g, '')
        .replace(/-----END [A-Z ]+-----/g, '')
        .replace(/\s+/g, '');
    const binStr = atob(body);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
    return bytes.buffer;
}

async function getFirebasePublicKeys(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && jwksCache.keys.length && now < jwksCache.expiresAt) {
        return jwksCache.keys;
    }

    const res = await fetch(FIREBASE_JWKS_URL);
    if (!res.ok) {
        throw new Error(`Failed to fetch Firebase public JWKS (${res.status})`);
    }
    const cacheControl = res.headers.get('cache-control') || '';
    const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
    const ttlMs = maxAgeMatch ? Number(maxAgeMatch[1]) * 1000 : 3600 * 1000;
    const data = await res.json();
    jwksCache = {
        keys: Array.isArray(data?.keys) ? data.keys : [],
        expiresAt: now + ttlMs
    };
    return jwksCache.keys;
}

/**
 * Verifies a Firebase Auth ID token using Web Crypto RS256 and Google's public JWKS.
 * Accepts either a raw JWT string or an HTTP Request with `Authorization: Bearer <token>`.
 */
export async function verifyIdToken(tokenOrReq, env = null, options = {}) {
    let token = typeof tokenOrReq === 'string' ? tokenOrReq : null;
    if (!token && tokenOrReq && tokenOrReq.headers) {
        const authHeader = typeof tokenOrReq.headers.get === 'function'
            ? tokenOrReq.headers.get('authorization')
            : (tokenOrReq.headers.authorization || tokenOrReq.headers.Authorization);
        if (authHeader && /^Bearer\s+/i.test(authHeader)) {
            token = authHeader.replace(/^Bearer\s+/i, '').trim();
        }
    }

    if (!token) {
        const err = new Error('Missing Firebase ID token.');
        err.status = 401;
        throw err;
    }

    const parts = token.split('.');
    if (parts.length !== 3) {
        const err = new Error('Malformed Firebase ID token.');
        err.status = 401;
        throw err;
    }

    const [headerB64, payloadB64, sigB64] = parts;
    let header;
    let payload;
    try {
        header = decodeBase64UrlJson(headerB64);
        payload = decodeBase64UrlJson(payloadB64);
    } catch {
        const err = new Error('Malformed Firebase ID token encoding.');
        err.status = 401;
        throw err;
    }

    if (!header || typeof header !== 'object' || !payload || typeof payload !== 'object') {
        const err = new Error('Malformed Firebase ID token structure.');
        err.status = 401;
        throw err;
    }

    if (header.alg !== 'RS256' || !header.kid) {
        const err = new Error('Unsupported token algorithm or missing key ID.');
        err.status = 401;
        throw err;
    }

    const projectId = getEnv('FIREBASE_PROJECT_ID', env) || getServiceAccountCredentials(env)?.projectId;
    if (!projectId) {
        const err = new Error('FIREBASE_PROJECT_ID is not configured on the server.');
        err.status = 500;
        throw err;
    }

    let keys = await getFirebasePublicKeys(false);
    let jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk) {
        keys = await getFirebasePublicKeys(true);
        jwk = keys.find((k) => k.kid === header.kid);
    }
    if (!jwk) {
        const err = new Error('Firebase signing key not found.');
        err.status = 401;
        throw err;
    }

    const cryptoKey = await globalThis.crypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify']
    );

    const signedBytes = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const sigBytes = base64UrlToUint8Array(sigB64);
    const validSig = await globalThis.crypto.subtle.verify(
        'RSASSA-PKCS1-v1_5',
        cryptoKey,
        sigBytes,
        signedBytes
    );

    if (!validSig) {
        const err = new Error('Invalid Firebase ID token signature.');
        err.status = 401;
        throw err;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp <= nowSec) {
        const err = new Error('Firebase ID token expired.');
        err.status = 401;
        throw err;
    }
    if (!payload.iat || payload.iat > nowSec + 300) {
        const err = new Error('Firebase ID token issued in the future.');
        err.status = 401;
        throw err;
    }
    if (payload.aud !== projectId) {
        const err = new Error('Firebase ID token audience mismatch.');
        err.status = 401;
        throw err;
    }
    if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
        const err = new Error('Firebase ID token issuer mismatch.');
        err.status = 401;
        throw err;
    }
    if (!payload.sub || typeof payload.sub !== 'string') {
        const err = new Error('Firebase ID token missing subject UID.');
        err.status = 401;
        throw err;
    }

    const checkRevoked = Boolean(options?.checkRevoked);
    const getAuthUserFn = options?.getAuthUser || getAuthUser;
    if (checkRevoked && isFirebaseServerConfigured(env)) {
        const authUser = await getAuthUserFn(payload.sub, env);
        if (!authUser || authUser.disabled) {
            const err = new Error('Account is disabled or no longer exists.');
            err.status = 401;
            err.revoked = true;
            throw err;
        }
        const validSinceSec = Number(authUser.validSince || 0);
        const authTimeSec = Number(payload.auth_time || payload.iat || 0);
        if (validSinceSec > 0 && authTimeSec < validSinceSec) {
            const err = new Error('Session has been revoked. Please sign in again.');
            err.status = 401;
            err.revoked = true;
            throw err;
        }
        let liveClaims = {};
        if (authUser.customAttributes) {
            try {
                liveClaims = typeof authUser.customAttributes === 'object'
                    ? authUser.customAttributes
                    : (JSON.parse(authUser.customAttributes) || {});
            } catch {
                liveClaims = {};
            }
        }
        return {
            ...payload,
            uid: payload.sub,
            role: liveClaims.role || 'user',
            plan: liveClaims.plan || 'free',
            ...(liveClaims.ageVerified !== undefined ? { ageVerified: liveClaims.ageVerified } : {}),
            ...(liveClaims.ageBracket !== undefined ? { ageBracket: liveClaims.ageBracket } : {}),
            ...(liveClaims.consentVersion !== undefined ? { consentVersion: liveClaims.consentVersion } : {})
        };
    }

    return {
        ...payload,
        uid: payload.sub,
        role: payload.role || 'user',
        plan: payload.plan || 'free'
    };
}

export async function requireAuth(req, env = null, options = {}) {
    return verifyIdToken(req, env, options);
}

export async function requireAdmin(req, env = null, options = {}) {
    const decoded = await verifyIdToken(req, env, { ...options, checkRevoked: true });
    if (decoded.role !== 'admin') {
        const err = new Error('Forbidden: Admin privileges required.');
        err.status = 403;
        throw err;
    }
    return decoded;
}

/**
 * Mints a short-lived Google OAuth2 access token using the Service Account private key.
 */
export async function getServiceAccountAccessToken(env = null) {
    const now = Date.now();
    if (oauthTokenCache.accessToken && now < oauthTokenCache.expiresAt - 60000) {
        return oauthTokenCache.accessToken;
    }

    const creds = getServiceAccountCredentials(env);
    if (!creds?.clientEmail || !creds?.privateKey) {
        throw new Error('Firebase Service Account credentials are not configured.');
    }

    const iatSec = Math.floor(now / 1000);
    const expSec = iatSec + 3600;
    const header = encodeJsonBase64Url({ alg: 'RS256', typ: 'JWT' });
    const claimSet = encodeJsonBase64Url({
        iss: creds.clientEmail,
        scope: [
            'https://www.googleapis.com/auth/datastore',
            'https://www.googleapis.com/auth/identitytoolkit',
            'https://www.googleapis.com/auth/firebase.database',
            'https://www.googleapis.com/auth/userinfo.email'
        ].join(' '),
        aud: GOOGLE_OAUTH_TOKEN_URL,
        exp: expSec,
        iat: iatSec
    });

    const signingInput = `${header}.${claimSet}`;
    const privateKey = await globalThis.crypto.subtle.importKey(
        'pkcs8',
        pemToArrayBuffer(creds.privateKey),
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const sigBuf = await globalThis.crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        privateKey,
        new TextEncoder().encode(signingInput)
    );
    const assertion = `${signingInput}.${uint8ArrayToBase64Url(new Uint8Array(sigBuf))}`;

    const res = await fetch(GOOGLE_OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion
        })
    });

    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Failed to exchange Service Account token (${res.status}): ${text}`);
    }

    const json = await res.json();
    oauthTokenCache = {
        accessToken: json.access_token,
        expiresAt: now + (Number(json.expires_in || 3600) * 1000)
    };
    return oauthTokenCache.accessToken;
}

const FIREBASE_CUSTOM_TOKEN_AUDIENCE =
    'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit';

/**
 * Mints a Firebase custom auth token for the given uid using the Service Account private key.
 * Compatible with Firebase Auth signInWithCustomToken().
 */
export async function createCustomToken(uid, developerClaims = null, env = null) {
    if (!uid || typeof uid !== 'string' || uid.length > 128) {
        throw new Error('uid must be a non-empty string with at most 128 characters.');
    }
    const creds = getServiceAccountCredentials(env);
    if (!creds?.clientEmail || !creds?.privateKey) {
        throw new Error('Firebase Service Account credentials are not configured.');
    }

    const iatSec = Math.floor(Date.now() / 1000);
    const payload = {
        iss: creds.clientEmail,
        sub: creds.clientEmail,
        aud: FIREBASE_CUSTOM_TOKEN_AUDIENCE,
        iat: iatSec,
        exp: iatSec + 3600,
        uid
    };
    if (developerClaims && typeof developerClaims === 'object' && Object.keys(developerClaims).length > 0) {
        payload.claims = developerClaims;
    }

    const header = encodeJsonBase64Url({ alg: 'RS256', typ: 'JWT' });
    const claimSet = encodeJsonBase64Url(payload);
    const signingInput = `${header}.${claimSet}`;

    const privateKey = await globalThis.crypto.subtle.importKey(
        'pkcs8',
        pemToArrayBuffer(creds.privateKey),
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const sigBuf = await globalThis.crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        privateKey,
        new TextEncoder().encode(signingInput)
    );
    return `${signingInput}.${uint8ArrayToBase64Url(new Uint8Array(sigBuf))}`;
}

// --- Firestore REST Value Converters ---

export function toFirestoreValue(val) {
    if (val === null || val === undefined) return { nullValue: null };
    if (typeof val === 'boolean') return { booleanValue: val };
    if (typeof val === 'number') {
        return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
    }
    if (typeof val === 'string') return { stringValue: val };
    if (val instanceof Date) return { timestampValue: val.toISOString() };
    if (Array.isArray(val)) {
        return { arrayValue: { values: val.map((item) => toFirestoreValue(item)) } };
    }
    if (typeof val === 'object') {
        const fields = {};
        for (const [k, v] of Object.entries(val)) {
            if (v !== undefined) fields[k] = toFirestoreValue(v);
        }
        return { mapValue: { fields } };
    }
    return { stringValue: String(val) };
}

export function fromFirestoreValue(fv) {
    if (!fv || typeof fv !== 'object') return null;
    if ('nullValue' in fv) return null;
    if ('booleanValue' in fv) return Boolean(fv.booleanValue);
    if ('integerValue' in fv) return Number(fv.integerValue);
    if ('doubleValue' in fv) return Number(fv.doubleValue);
    if ('stringValue' in fv) return fv.stringValue;
    if ('timestampValue' in fv) return fv.timestampValue;
    if ('arrayValue' in fv) {
        return (fv.arrayValue?.values || []).map((v) => fromFirestoreValue(v));
    }
    if ('mapValue' in fv) {
        const obj = {};
        const fields = fv.mapValue?.fields || {};
        for (const [k, v] of Object.entries(fields)) {
            obj[k] = fromFirestoreValue(v);
        }
        return obj;
    }
    return null;
}

function unwrapFirestoreDoc(doc) {
    if (!doc) return null;
    const obj = {};
    for (const [k, v] of Object.entries(doc.fields || {})) {
        obj[k] = fromFirestoreValue(v);
    }
    const nameParts = String(doc.name || '').split('/');
    obj._id = nameParts[nameParts.length - 1] || null;
    return obj;
}

async function firestoreBaseUrl(env = null) {
    const creds = getServiceAccountCredentials(env);
    if (!creds?.projectId) throw new Error('FIREBASE_PROJECT_ID is not configured.');
    return `https://firestore.googleapis.com/v1/projects/${creds.projectId}/databases/(default)/documents`;
}

function normalizeValidatedPathSegments(pathOrSegments, { allowEmpty = false, label = 'Firestore' } = {}) {
    const rawSegments = Array.isArray(pathOrSegments)
        ? pathOrSegments.map((s) => String(s ?? ''))
        : String(pathOrSegments || '').replace(/^\/+|\/+$/g, '').split('/');
    const segments = rawSegments.filter((s) => s.length > 0);
    if (!allowEmpty && segments.length === 0) {
        throw new Error(`Invalid ${label} path: path must not be empty.`);
    }
    for (const seg of segments) {
        if (
            seg === '.' ||
            seg === '..' ||
            seg.includes('/') ||
            seg.includes('\\') ||
            seg.includes('?') ||
            seg.includes('#') ||
            /[\x00-\x1f\x7f]/.test(seg)
        ) {
            throw new Error(`Invalid ${label} path segment.`);
        }
    }
    return segments;
}

export function encodeFirestoreRestPath(pathOrSegments) {
    const segments = normalizeValidatedPathSegments(pathOrSegments, { label: 'Firestore' });
    return segments.map((s) => encodeURIComponent(String(s))).join('/');
}

export async function getFirestoreDoc(docPath, env = null) {
    const [base, token] = await Promise.all([firestoreBaseUrl(env), getServiceAccountAccessToken(env)]);
    const res = await fetch(`${base}/${encodeFirestoreRestPath(docPath)}`, {
        headers: { Authorization: `Bearer ${token}` }
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Firestore GET ${docPath} failed (${res.status})`);
    return unwrapFirestoreDoc(await res.json());
}

export async function getFirestoreDocWithMeta(docPath, env = null) {
    const [base, token] = await Promise.all([firestoreBaseUrl(env), getServiceAccountAccessToken(env)]);
    const res = await fetch(`${base}/${encodeFirestoreRestPath(docPath)}`, {
        headers: { Authorization: `Bearer ${token}` }
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Firestore GET ${docPath} failed (${res.status})`);
    const raw = await res.json();
    return {
        data: unwrapFirestoreDoc(raw),
        updateTime: raw?.updateTime || null
    };
}

/**
 * Fetches up to N Firestore documents in batched chunks of 100 via documents:batchGet,
 * eliminating N+1 sequential getFirestoreDoc loops.
 */
export async function batchGetFirestoreDocs(docPaths = [], env = null) {
    const cleanPaths = Array.from(new Set((Array.isArray(docPaths) ? docPaths : []).filter(Boolean)));
    if (cleanPaths.length === 0) return [];
    const creds = getServiceAccountCredentials(env);
    if (!creds?.projectId) throw new Error('FIREBASE_PROJECT_ID is not configured.');
    const token = await getServiceAccountAccessToken(env);
    const url = `https://firestore.googleapis.com/v1/projects/${creds.projectId}/databases/(default)/documents:batchGet`;

    const foundDocs = [];
    for (let i = 0; i < cleanPaths.length; i += 100) {
        const chunk = cleanPaths.slice(i, i + 100);
        const documents = chunk.map((p) => buildFirestoreDocResourceName(creds.projectId, p));
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ documents })
        });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`Firestore batchGet failed (${res.status}): ${text}`);
        }
        const entries = await res.json();
        if (Array.isArray(entries)) {
            for (const entry of entries) {
                if (entry?.found) {
                    const unwrapped = unwrapFirestoreDoc(entry.found);
                    if (unwrapped) foundDocs.push(unwrapped);
                }
            }
        }
    }
    return foundDocs;
}

export function buildFirestoreDocResourceName(projectId, docPath) {
    const segments = normalizeValidatedPathSegments(docPath, { label: 'Firestore' });
    return `projects/${projectId}/databases/(default)/documents/${segments.join('/')}`;
}

export async function commitFirestoreWrites(writes = [], env = null) {
    if (!Array.isArray(writes) || writes.length === 0) return { writeResults: [] };
    const creds = getServiceAccountCredentials(env);
    if (!creds?.projectId) throw new Error('FIREBASE_PROJECT_ID is not configured.');
    const token = await getServiceAccountAccessToken(env);
    const url = `https://firestore.googleapis.com/v1/projects/${creds.projectId}/databases/(default)/documents:commit`;
    const normalizedWrites = writes.map((w) => {
        if (!w || typeof w !== 'object') return w;
        const copy = { ...w };
        if (copy.update?.name && !String(copy.update.name).startsWith('projects/')) {
            copy.update = {
                ...copy.update,
                name: buildFirestoreDocResourceName(creds.projectId, copy.update.name)
            };
        }
        if (copy.transform?.document && !String(copy.transform.document).startsWith('projects/')) {
            copy.transform = {
                ...copy.transform,
                document: buildFirestoreDocResourceName(creds.projectId, copy.transform.document)
            };
        }
        if (copy.delete && !String(copy.delete).startsWith('projects/')) {
            copy.delete = buildFirestoreDocResourceName(creds.projectId, copy.delete);
        }
        return copy;
    });
    const res = await fetch(url, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ writes: normalizedWrites })
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        const err = new Error(`Firestore COMMIT failed (${res.status}): ${text}`);
        err.status = res.status;
        if (text.includes('ALREADY_EXISTS')) err.code = 'ALREADY_EXISTS';
        else if (text.includes('FAILED_PRECONDITION')) err.code = 'FAILED_PRECONDITION';
        throw err;
    }
    return res.json();
}

export async function createFirestoreDocIfAbsent(docPath, dataObj, env = null) {
    const fields = {};
    for (const [k, v] of Object.entries(dataObj || {})) {
        if (v !== undefined) {
            fields[k] = toFirestoreValue(v);
        }
    }
    try {
        await commitFirestoreWrites([
            {
                update: { name: docPath, fields },
                currentDocument: { exists: false }
            }
        ], env);
        return { created: true };
    } catch (err) {
        if (err?.code === 'ALREADY_EXISTS' || err?.code === 'FAILED_PRECONDITION' || err?.status === 409) {
            return { created: false };
        }
        throw err;
    }
}

export async function incrementFirestoreDoc(docPath, increments = {}, setFields = {}, env = null) {
    const fields = {};
    const fieldPaths = [];
    for (const [k, v] of Object.entries(setFields || {})) {
        if (v !== undefined) {
            fields[k] = toFirestoreValue(v);
            fieldPaths.push(k);
        }
    }
    const updateTransforms = [];
    for (const [k, delta] of Object.entries(increments || {})) {
        const n = Number(delta);
        if (!Number.isFinite(n) || n === 0) continue;
        updateTransforms.push({
            fieldPath: k,
            increment: Number.isInteger(n) ? { integerValue: String(n) } : { doubleValue: n }
        });
    }
    if (fieldPaths.length === 0 && updateTransforms.length === 0) {
        return { ok: true, noop: true };
    }
    const write = {
        update: { name: docPath, fields },
        updateMask: { fieldPaths },
        ...(updateTransforms.length > 0 ? { updateTransforms } : {})
    };
    const commitRes = await commitFirestoreWrites([write], env);
    return { ok: true, writeResults: commitRes?.writeResults || [] };
}

export async function setFirestoreDoc(docPath, dataObj, env = null) {
    const [base, token] = await Promise.all([firestoreBaseUrl(env), getServiceAccountAccessToken(env)]);
    const fields = {};
    for (const [k, v] of Object.entries(dataObj || {})) {
        if (v !== undefined) {
            fields[k] = toFirestoreValue(v);
        }
    }
    const res = await fetch(`${base}/${encodeFirestoreRestPath(docPath)}`, {
        method: 'PATCH',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ fields })
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Firestore SET ${docPath} failed (${res.status}): ${text}`);
    }
    return unwrapFirestoreDoc(await res.json());
}

export async function patchFirestoreDoc(docPath, dataObj, env = null) {
    const [base, token] = await Promise.all([firestoreBaseUrl(env), getServiceAccountAccessToken(env)]);
    const fields = {};
    const updateMask = [];
    for (const [k, v] of Object.entries(dataObj || {})) {
        if (v !== undefined) {
            fields[k] = toFirestoreValue(v);
            updateMask.push(`updateMask.fieldPaths=${encodeURIComponent(k)}`);
        }
    }
    const qs = updateMask.length ? `?${updateMask.join('&')}` : '';
    const res = await fetch(`${base}/${encodeFirestoreRestPath(docPath)}${qs}`, {
        method: 'PATCH',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ fields })
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Firestore PATCH ${docPath} failed (${res.status}): ${text}`);
    }
    return unwrapFirestoreDoc(await res.json());
}

export async function deleteFirestoreDoc(docPath, env = null) {
    const [base, token] = await Promise.all([firestoreBaseUrl(env), getServiceAccountAccessToken(env)]);
    const res = await fetch(`${base}/${encodeFirestoreRestPath(docPath)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok && res.status !== 404) {
        throw new Error(`Firestore DELETE ${docPath} failed (${res.status})`);
    }
    return true;
}

export async function listFirestoreCollection(colPath, { pageSize = 50, pageToken = '', orderBy = '' } = {}, env = null) {
    const [base, token] = await Promise.all([firestoreBaseUrl(env), getServiceAccountAccessToken(env)]);
    const params = new URLSearchParams({ pageSize: String(pageSize) });
    if (pageToken) params.set('pageToken', pageToken);
    if (orderBy) params.set('orderBy', orderBy);
    const res = await fetch(`${base}/${encodeFirestoreRestPath(colPath)}?${params}`, {
        headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok) throw new Error(`Firestore LIST ${colPath} failed (${res.status})`);
    const json = await res.json();
    return {
        docs: (json.documents || []).map(unwrapFirestoreDoc),
        nextPageToken: json.nextPageToken || null
    };
}

export async function listFirestoreCollectionGroup(collectionId, limit = 100, env = null) {
    const [base, token] = await Promise.all([firestoreBaseUrl(env), getServiceAccountAccessToken(env)]);
    const res = await fetch(`${base}:runQuery`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            structuredQuery: {
                from: [{ collectionId: String(collectionId || ''), allDescendants: true }],
                limit: Math.max(1, Math.min(300, Number(limit) || 100))
            }
        })
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Firestore runQuery ${collectionId} failed (${res.status}): ${text}`);
    }
    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows)) return [];
    const docs = [];
    for (const row of rows) {
        if (!row?.document) continue;
        const unwrapped = unwrapFirestoreDoc(row.document);
        if (unwrapped) {
            const pathParts = String(row.document.name || '').split('/');
            const usersIdx = pathParts.indexOf('users');
            if (usersIdx >= 0 && pathParts[usersIdx + 1]) {
                unwrapped._parentUid = pathParts[usersIdx + 1];
            }
            docs.push(unwrapped);
        }
    }
    return docs;
}

export async function queryFirestoreCollection(
    colPath,
    { where = [], orderBy = [], limit = 100 } = {},
    env = null
) {
    const [base, token] = await Promise.all([firestoreBaseUrl(env), getServiceAccountAccessToken(env)]);
    const cleanPath = String(colPath || '').replace(/^\/+|\/+$/g, '');
    const segments = cleanPath.split('/').filter(Boolean);
    const collectionId = segments[segments.length - 1] || '';
    const parentSegments = segments.slice(0, -1);
    const queryBase = parentSegments.length
        ? `${base}/${encodeFirestoreRestPath(parentSegments)}:runQuery`
        : `${base}:runQuery`;

    const structuredQuery = {
        from: [{ collectionId }],
        limit: Math.max(1, Math.min(300, Number(limit) || 100))
    };

    const filters = (Array.isArray(where) ? where : [])
        .filter((f) => f && f.field)
        .map((f) => ({
            fieldFilter: {
                field: { fieldPath: String(f.field) },
                op: String(f.op || 'EQUAL'),
                value: toFirestoreValue(f.value)
            }
        }));

    if (filters.length === 1) {
        structuredQuery.where = filters[0];
    } else if (filters.length > 1) {
        structuredQuery.where = {
            compositeFilter: {
                op: 'AND',
                filters
            }
        };
    }

    const orders = (Array.isArray(orderBy) ? orderBy : [])
        .filter((o) => o && o.field)
        .map((o) => ({
            field: { fieldPath: String(o.field) },
            direction: String(o.direction || 'ASCENDING').toUpperCase() === 'DESCENDING' ? 'DESCENDING' : 'ASCENDING'
        }));
    if (orders.length > 0) {
        structuredQuery.orderBy = orders;
    }

    const res = await fetch(queryBase, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ structuredQuery })
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Firestore query ${colPath} failed (${res.status}): ${text}`);
    }
    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows)) return [];
    const docs = [];
    for (const row of rows) {
        if (!row?.document) continue;
        const unwrapped = unwrapFirestoreDoc(row.document);
        if (unwrapped) docs.push(unwrapped);
    }
    return docs;
}

export async function createFirestoreDoc(colPath, dataObj, docId = null, env = null) {
    const [base, token] = await Promise.all([firestoreBaseUrl(env), getServiceAccountAccessToken(env)]);
    const fields = {};
    for (const [k, v] of Object.entries(dataObj || {})) {
        if (v !== undefined) {
            fields[k] = toFirestoreValue(v);
        }
    }
    const qs = docId ? `?documentId=${encodeURIComponent(docId)}` : '';
    const res = await fetch(`${base}/${encodeFirestoreRestPath(colPath)}${qs}`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ fields })
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Firestore CREATE ${colPath} failed (${res.status}): ${text}`);
    }
    return unwrapFirestoreDoc(await res.json());
}

export async function deleteFirestoreSubcollection(colPath, env = null) {
    let deletedCount = 0;
    let pageToken = '';
    const cleanCol = colPath.replace(/^\/+/, '');
    do {
        const page = await listFirestoreCollection(colPath, { pageSize: 200, pageToken }, env);
        const deleteWrites = (page.docs || [])
            .filter((doc) => Boolean(doc?._id))
            .map((doc) => ({ delete: `${cleanCol}/${doc._id}` }));
        if (deleteWrites.length > 0) {
            await commitFirestoreWrites(deleteWrites, env);
            deletedCount += deleteWrites.length;
        }
        pageToken = page.nextPageToken || '';
    } while (pageToken);
    return { deletedCount };
}

export async function deleteUserFirestoreTree(uid, knownUsername = null, env = null) {
    let username = knownUsername;
    if (username === null) {
        const profile = await getFirestoreDoc(`users/${uid}`, env).catch(() => null);
        username = profile?.username || null;
    }

    const subcollections = [
        `users/${uid}/quizzes`,
        `users/${uid}/takes`,
        `users/${uid}/meta`,
        `users/${uid}/compliance`,
        `users/${uid}/guestActivity`,
        `users/${uid}/liveReports`,
        `users/${uid}/liveJoinedHistory`,
        `users/${uid}/stats`
    ];
    const results = await Promise.all(
        subcollections.map((subPath) => deleteFirestoreSubcollection(subPath, env))
    );
    const deletedSubdocs = results.reduce((sum, r) => sum + (r?.deletedCount || 0), 0);

    if (username) {
        const normalizedUsername = String(username).trim().toLowerCase();
        if (normalizedUsername) {
            const unameDoc = await getFirestoreDoc(`usernames/${normalizedUsername}`, env).catch(() => null);
            if (unameDoc?.uid === uid) {
                await deleteFirestoreDoc(`usernames/${normalizedUsername}`, env);
            }
        }
    }

    await deleteFirestoreDoc(`users/${uid}`, env);
    return { deletedSubdocs, deletedUsername: username || null };
}

function rtdbNodeUrl(nodePath, shallow = false, env = null) {
    const rawDbUrl = getEnv('FIREBASE_DATABASE_URL', env);
    if (!rawDbUrl) return null;
    const dbUrl = String(rawDbUrl).replace(/\/+$/, '');
    const segments = normalizeValidatedPathSegments(nodePath, { label: 'RTDB' });
    const encodedPath = segments.map((s) => encodeURIComponent(String(s))).join('/');
    return shallow ? `${dbUrl}/${encodedPath}.json?shallow=true` : `${dbUrl}/${encodedPath}.json`;
}

export async function getRtdbJson(nodePath, { shallow = false } = {}, env = null) {
    if (!getEnv('FIREBASE_DATABASE_URL', env)) return null;
    const token = await getServiceAccountAccessToken(env);
    const url = rtdbNodeUrl(nodePath, shallow, env);
    if (!url) return null;
    const res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` }
    });
    if (res.status === 404) return null;
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`RTDB GET ${nodePath} failed (${res.status}): ${text}`);
    }
    return res.json().catch(() => null);
}

export async function patchRtdbJson(nodePath, dataObj, env = null) {
    if (!getEnv('FIREBASE_DATABASE_URL', env)) {
        throw new Error('FIREBASE_DATABASE_URL is not configured.');
    }
    const token = await getServiceAccountAccessToken(env);
    const url = rtdbNodeUrl(nodePath, false, env);
    const res = await fetch(url, {
        method: 'PATCH',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(dataObj || {})
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`RTDB PATCH ${nodePath} failed (${res.status}): ${text}`);
    }
    return res.json().catch(() => null);
}

export async function deleteRtdbNode(nodePath, env = null) {
    if (!getEnv('FIREBASE_DATABASE_URL', env)) {
        throw new Error('FIREBASE_DATABASE_URL is not configured.');
    }
    const token = await getServiceAccountAccessToken(env);
    const url = rtdbNodeUrl(nodePath, false, env);
    const res = await fetch(url, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok && res.status !== 404) {
        const text = await res.text().catch(() => '');
        throw new Error(`RTDB DELETE ${nodePath} failed (${res.status}): ${text}`);
    }
    return true;
}

export async function countRtdbChildren(nodePath, env = null) {
    try {
        const json = await getRtdbJson(nodePath, { shallow: true }, env);
        if (!json || typeof json !== 'object') return 0;
        return Object.keys(json).length;
    } catch {
        return 0;
    }
}

export async function writeSystemAuditLog(entry = {}, env = null) {
    try {
        if (!isFirebaseServerConfigured(env)) return null;
        const record = buildSystemAuditRecord(entry);
        return await createFirestoreDoc('systemAuditLogs', record, null, env);
    } catch (err) {
        console.warn('[SystemAudit] Failed to record audit log:', err?.message || err);
        return null;
    }
}

export async function writeAdminAuditLog(
    { actorUid, actorEmail = null, action, targetUid = null, details = {} },
    env = null
) {
    const cleanTargetId = details?.roomCode || details?.requestId || targetUid || null;
    const label = String(action || 'admin_action').replace(/_/g, ' ');
    return writeSystemAuditLog(
        {
            category: 'admin',
            action,
            severity: inferAdminActionSeverity(action),
            actorType: 'admin',
            actorUid: String(actorUid || 'unknown'),
            actorEmail: actorEmail || null,
            targetUid: targetUid ? String(targetUid) : null,
            targetId: cleanTargetId ? String(cleanTargetId) : null,
            summary: `Admin executed ${label}${cleanTargetId ? ` on ${cleanTargetId}` : ''}`,
            details: details && typeof details === 'object' ? details : {},
            source: 'server'
        },
        env
    );
}

// --- Identity Toolkit Auth Admin REST Helpers ---

async function callIdentityToolkit(endpointPath, body, env = null) {
    const creds = getServiceAccountCredentials(env);
    if (!creds?.projectId) throw new Error('FIREBASE_PROJECT_ID is not configured.');
    const token = await getServiceAccountAccessToken(env);
    const res = await fetch(`${IDENTITY_TOOLKIT_BASE}/projects/${creds.projectId}/${endpointPath}`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Identity Toolkit ${endpointPath} failed (${res.status}): ${text}`);
    }
    return res.json();
}

export async function getAuthUser(uid, env = null) {
    const res = await callIdentityToolkit('accounts:lookup', { localId: [uid] }, env);
    return res.users?.[0] || null;
}

export async function createAuthUser(
    { email, password, displayName = '', emailVerified = true },
    env = null
) {
    const payload = {
        email: String(email || '').trim(),
        password: String(password || ''),
        emailVerified: Boolean(emailVerified)
    };
    if (displayName && String(displayName).trim()) {
        payload.displayName = String(displayName).trim();
    }
    return callIdentityToolkit('accounts', payload, env);
}

export async function getAuthUserByEmail(email, env = null) {
    const res = await callIdentityToolkit('accounts:lookup', { email: [String(email).trim()] }, env);
    return res.users?.[0] || null;
}

export async function listAuthUsers({ maxResults = 50, nextPageToken = '' } = {}, env = null) {
    const creds = getServiceAccountCredentials(env);
    if (!creds?.projectId) throw new Error('FIREBASE_PROJECT_ID is not configured.');
    const token = await getServiceAccountAccessToken(env);
    const params = new URLSearchParams({ maxResults: String(maxResults) });
    if (nextPageToken) params.set('nextPageToken', nextPageToken);
    const res = await fetch(`${IDENTITY_TOOLKIT_BASE}/projects/${creds.projectId}/accounts:batchGet?${params}`, {
        headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok) throw new Error(`Identity Toolkit batchGet failed (${res.status})`);
    const json = await res.json();
    return {
        users: json.users || [],
        nextPageToken: json.nextPageToken || null
    };
}

export async function setCustomUserClaims(uid, claims, env = null) {
    return callIdentityToolkit('accounts:update', {
        localId: uid,
        customAttributes: JSON.stringify(claims || {})
    }, env);
}

export async function updateAuthUser(uid, fields, env = null) {
    return callIdentityToolkit('accounts:update', {
        localId: uid,
        ...fields
    }, env);
}

export async function revokeAuthUserSessions(uid, env = null) {
    return updateAuthUser(uid, { validSince: String(Math.floor(Date.now() / 1000)) }, env);
}

export async function deleteAuthUser(uid, env = null) {
    return callIdentityToolkit('accounts:delete', { localId: uid }, env);
}
