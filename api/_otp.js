// api/_otp.js
// Email OTP verification helpers using Resend, Firestore (otpChallenges), and Web Crypto
// for Cloudflare Workers.

import {
    commitFirestoreWrites,
    deleteFirestoreDoc,
    getFirestoreDoc,
    getFirestoreDocWithMeta,
    isFirebaseServerConfigured,
    patchFirestoreDoc,
    setFirestoreDoc,
    toFirestoreValue
} from './_firebaseServer.js';
import { sendResendEmail } from './_resend.js';

export const OTP_ALLOWED_ACTIONS = Object.freeze([
    'login',
    'admin_login',
    'change_email',
    'change_password',
    'link_provider',
    'unlink_provider'
]);

export const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_PROOF_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const ADMIN_OTP_COOKIE_NAME = 'nodal_admin_otp';
export const ADMIN_OTP_SESSION_TTL_SECONDS = 12 * 60 * 60; // 12 hours
export const USER_OTP_COOKIE_NAME = 'nodal_user_otp';
export const USER_OTP_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

const OTP_COLLECTION = 'otpChallenges';

const ACTION_LABELS = Object.freeze({
    login: 'Sign in to Nodal AI',
    admin_login: 'Sign in to Nodal AI Admin Console',
    change_email: 'Confirm email address change',
    change_password: 'Confirm password change',
    link_provider: 'Confirm linking a sign-in method',
    unlink_provider: 'Confirm unlinking a sign-in method'
});

function getEnv(name, env = null) {
    if (env && env[name] !== undefined && env[name] !== null && env[name] !== '') {
        return env[name];
    }
    if (typeof process !== 'undefined' && process.env && process.env[name] !== undefined && process.env[name] !== '') {
        return process.env[name];
    }
    if (typeof globalThis !== 'undefined' && globalThis.__CF_ENV__ && globalThis.__CF_ENV__[name] !== undefined) {
        return globalThis.__CF_ENV__[name];
    }
    return undefined;
}

function getOtpSecret(env = null) {
    const secret = getEnv('OTP_SECRET', env);
    if (!secret || typeof secret !== 'string' || !secret.trim()) {
        const err = new Error('OTP_SECRET is not configured on the server.');
        err.status = 503;
        err.code = 'SERVER_NOT_CONFIGURED';
        throw err;
    }
    return secret.trim();
}

function getFirebasePrivateKeySecret(env = null) {
    const rawSa = getEnv('FIREBASE_SERVICE_ACCOUNT_JSON', env);
    if (typeof rawSa === 'string' && rawSa.trim().startsWith('{')) {
        try {
            const parsed = JSON.parse(rawSa);
            if (typeof parsed?.private_key === 'string' && parsed.private_key.trim()) {
                return parsed.private_key.trim();
            }
        } catch {
            // ignore malformed JSON
        }
    }
    const rawPk = getEnv('FIREBASE_PRIVATE_KEY', env);
    if (typeof rawPk === 'string' && rawPk.trim()) {
        return rawPk.trim();
    }
    return '';
}

async function getAdminOtpSecret(env = null) {
    const explicitAdminSecret = getEnv('ADMIN_OTP_SECRET', env);
    if (typeof explicitAdminSecret === 'string' && explicitAdminSecret.trim()) {
        return explicitAdminSecret.trim();
    }
    const otpSecret = getEnv('OTP_SECRET', env);
    if (typeof otpSecret === 'string' && otpSecret.trim()) {
        return otpSecret.trim();
    }

    // Derive an HMAC key strictly from a dedicated secret or Firebase private key + domain salt (never RESEND_API_KEY)
    const sourceSecret = getFirebasePrivateKeySecret(env);
    if (!sourceSecret) {
        const err = new Error('Admin OTP signing secret is not configured on the server.');
        err.status = 503;
        err.code = 'SERVER_NOT_CONFIGURED';
        throw err;
    }

    const baseKey = await globalThis.crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(sourceSecret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const derivedBuf = await globalThis.crypto.subtle.sign(
        'HMAC',
        baseKey,
        new TextEncoder().encode('nodal-admin-otp-v1')
    );
    return uint8ArrayToHex(new Uint8Array(derivedBuf));
}

async function getUserOtpSessionSecret(env = null) {
    let baseSecret = '';
    const otpSecret = getEnv('OTP_SECRET', env);
    if (typeof otpSecret === 'string' && otpSecret.trim()) {
        baseSecret = otpSecret.trim();
    } else {
        baseSecret = await getAdminOtpSecret(env);
    }
    const baseKey = await globalThis.crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(baseSecret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const derivedBuf = await globalThis.crypto.subtle.sign(
        'HMAC',
        baseKey,
        new TextEncoder().encode('nodal-user-otp-session-v1')
    );
    return uint8ArrayToHex(new Uint8Array(derivedBuf));
}

function getResendConfig(env = null) {
    const apiKey = getEnv('RESEND_API_KEY', env);
    const fromEmail = getEnv('OTP_FROM_EMAIL', env);
    if (!apiKey || !String(apiKey).trim()) {
        const err = new Error('RESEND_API_KEY is not configured on the server.');
        err.status = 503;
        err.code = 'SERVER_NOT_CONFIGURED';
        throw err;
    }
    if (!fromEmail || !String(fromEmail).trim()) {
        const err = new Error('OTP_FROM_EMAIL is not configured on the server.');
        err.status = 503;
        err.code = 'SERVER_NOT_CONFIGURED';
        throw err;
    }
    return {
        apiKey: String(apiKey).trim(),
        fromEmail: String(fromEmail).trim()
    };
}

export function normalizeEmail(email) {
    return String(email || '').trim().toLowerCase();
}

export function isValidEmail(email) {
    const normalized = normalizeEmail(email);
    if (!normalized || normalized.length > 254) return false;
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized);
}

export function isValidOtpAction(action) {
    return OTP_ALLOWED_ACTIONS.includes(String(action || '').trim());
}

export function isValidOtpCode(code) {
    return /^\d{6}$/.test(String(code || '').trim());
}

function uint8ArrayToHex(bytes) {
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
}

function uint8ArrayToBase64Url(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
        bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToUint8Array(b64u) {
    const padded = b64u.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64u.length % 4)) % 4);
    const binStr = atob(padded);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) {
        bytes[i] = binStr.charCodeAt(i);
    }
    return bytes;
}

function encodeJsonBase64Url(obj) {
    return uint8ArrayToBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
}

function decodeBase64UrlJson(b64u) {
    const bytes = base64UrlToUint8Array(b64u);
    return JSON.parse(new TextDecoder().decode(bytes));
}

function constantTimeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
        diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }
    return diff === 0;
}

/**
 * Generates a cryptographically random 6-digit OTP code without modulo bias.
 */
export function generateOtpCode() {
    const maxUnbiased = 4294967296 - (4294967296 % 1000000);
    const buf = new Uint32Array(1);
    while (true) {
        globalThis.crypto.getRandomValues(buf);
        if (buf[0] < maxUnbiased) {
            return String(buf[0] % 1000000).padStart(6, '0');
        }
    }
}

export function generateChallengeId() {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
    }
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return uint8ArrayToHex(bytes);
}

/**
 * Hashes an OTP code with HMAC-SHA256 keyed by the server OTP secret, scoped to challengeId, email, and action.
 */
export async function hashOtpCode({ challengeId, email, action, code }, env = null) {
    const secret = await getAdminOtpSecret(env);
    const normalizedEmail = normalizeEmail(email);
    const cleanAction = String(action || '').trim();
    const cleanCode = String(code || '').trim();
    const key = await importHmacKey(secret, ['sign']);
    const message = `${challengeId}:${normalizedEmail}:${cleanAction}:${cleanCode}`;
    const sig = await globalThis.crypto.subtle.sign(
        'HMAC',
        key,
        new TextEncoder().encode(message)
    );
    return uint8ArrayToHex(new Uint8Array(sig));
}

async function importHmacKey(secret, usages) {
    return globalThis.crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        usages
    );
}

/**
 * Creates a short-lived HMAC-SHA256 signed verification proof token.
 */
export async function createOtpProofToken(
    { challengeId, email, action, uid = null },
    env = null,
    ttlMs = OTP_PROOF_TTL_MS
) {
    const secret = await getAdminOtpSecret(env);
    const nowSec = Math.floor(Date.now() / 1000);
    const payload = {
        typ: 'otp_proof',
        jti: String(challengeId),
        email: normalizeEmail(email),
        action: String(action || '').trim(),
        uid: uid ? String(uid) : null,
        iat: nowSec,
        exp: nowSec + Math.max(60, Math.floor(ttlMs / 1000))
    };

    const payloadB64 = encodeJsonBase64Url(payload);
    const key = await importHmacKey(secret, ['sign']);
    const sigBuf = await globalThis.crypto.subtle.sign(
        'HMAC',
        key,
        new TextEncoder().encode(payloadB64)
    );
    const sigB64 = uint8ArrayToBase64Url(new Uint8Array(sigBuf));
    return `${payloadB64}.${sigB64}`;
}

/**
 * Verifies a short-lived OTP proof token for sensitive security actions.
 * @returns {Promise<{ valid: boolean, payload?: object, reason?: string }>}
 */
export async function verifyOtpProofToken(
    token,
    { expectedAction = null, expectedEmail = null, expectedUid = null } = {},
    env = null
) {
    if (!token || typeof token !== 'string') {
        return { valid: false, reason: 'Missing OTP verification token.' };
    }
    const parts = token.trim().split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
        return { valid: false, reason: 'Malformed OTP verification token.' };
    }

    const [payloadB64, sigB64] = parts;
    let secret;
    try {
        secret = await getAdminOtpSecret(env);
    } catch (err) {
        return { valid: false, reason: err?.message || 'OTP secret not configured.' };
    }

    let sigBytes;
    try {
        sigBytes = base64UrlToUint8Array(sigB64);
    } catch {
        return { valid: false, reason: 'Malformed OTP verification signature.' };
    }

    const key = await importHmacKey(secret, ['verify']);
    const sigOk = await globalThis.crypto.subtle.verify(
        'HMAC',
        key,
        sigBytes,
        new TextEncoder().encode(payloadB64)
    );
    if (!sigOk) {
        return { valid: false, reason: 'Invalid OTP verification signature.' };
    }

    let payload;
    try {
        payload = decodeBase64UrlJson(payloadB64);
    } catch {
        return { valid: false, reason: 'Malformed OTP verification payload.' };
    }

    if (!payload || payload.typ !== 'otp_proof') {
        return { valid: false, reason: 'Invalid OTP verification token type.' };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.exp || Number(payload.exp) <= nowSec) {
        return { valid: false, reason: 'OTP verification token has expired.' };
    }

    if (expectedAction && payload.action !== expectedAction) {
        return { valid: false, reason: 'OTP verification token action mismatch.' };
    }
    if (expectedEmail && normalizeEmail(payload.email) !== normalizeEmail(expectedEmail)) {
        return { valid: false, reason: 'OTP verification token email mismatch.' };
    }
    if (expectedUid && (!payload.uid || payload.uid !== String(expectedUid))) {
        return { valid: false, reason: 'OTP verification token account mismatch.' };
    }

    return { valid: true, payload };
}

/**
 * Parses an HTTP Cookie header string into a key-value map.
 */
export function parseCookies(cookieHeader) {
    const cookies = {};
    if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
    for (const part of cookieHeader.split(';')) {
        const eqIdx = part.indexOf('=');
        if (eqIdx <= 0) continue;
        const name = part.slice(0, eqIdx).trim();
        if (!name) continue;
        const rawVal = part.slice(eqIdx + 1).trim();
        try {
            cookies[name] = decodeURIComponent(rawVal);
        } catch {
            cookies[name] = rawVal;
        }
    }
    return cookies;
}

/**
 * Returns true ONLY for plain HTTP local development origins (localhost / 127.0.0.1).
 * Defaults to false (so Secure is always set in production and ambiguous cases).
 */
export function isLocalHttpRequest(req) {
    const headers = req?.headers || {};
    const forwardedProto = String(headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    const cfVisitor = String(headers['cf-visitor'] || '').toLowerCase();
    const origin = String(headers.origin || '').trim().toLowerCase();
    const host = String(headers.host || '').trim().toLowerCase();
    const reqUrl = String(req?.url || '').trim().toLowerCase();

    if (
        forwardedProto === 'https'
        || cfVisitor.includes('"https"')
        || origin.startsWith('https://')
        || reqUrl.startsWith('https://')
    ) {
        return false;
    }

    if (
        origin.startsWith('http://localhost')
        || origin.startsWith('http://127.0.0.1')
        || reqUrl.startsWith('http://localhost')
        || reqUrl.startsWith('http://127.0.0.1')
    ) {
        return true;
    }

    if (/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host) && forwardedProto !== 'https') {
        return true;
    }

    return false;
}

/**
 * Creates an HMAC-SHA256 signed session cookie token bound to an admin UID and Firebase auth_time.
 */
export async function createAdminOtpSessionToken(
    { uid, authTime },
    env = null,
    ttlSeconds = ADMIN_OTP_SESSION_TTL_SECONDS
) {
    const cleanUid = String(uid || '').trim();
    const numericAuthTime = Math.floor(Number(authTime));
    if (!cleanUid) {
        const err = new Error('Admin UID is required for OTP session token.');
        err.status = 400;
        throw err;
    }
    if (!Number.isFinite(numericAuthTime) || numericAuthTime <= 0) {
        const err = new Error('Valid Firebase auth_time is required for OTP session token.');
        err.status = 401;
        throw err;
    }

    const secret = await getAdminOtpSecret(env);
    const nowSec = Math.floor(Date.now() / 1000);
    const lifetimeSec = Math.max(60, Math.floor(Number(ttlSeconds) || ADMIN_OTP_SESSION_TTL_SECONDS));
    const payload = {
        typ: 'admin_otp_session',
        uid: cleanUid,
        authTime: numericAuthTime,
        iat: nowSec,
        exp: nowSec + lifetimeSec
    };

    const payloadB64 = encodeJsonBase64Url(payload);
    const key = await importHmacKey(secret, ['sign']);
    const sigBuf = await globalThis.crypto.subtle.sign(
        'HMAC',
        key,
        new TextEncoder().encode(payloadB64)
    );
    const sigB64 = uint8ArrayToBase64Url(new Uint8Array(sigBuf));
    return `${payloadB64}.${sigB64}`;
}

/**
 * Verifies the HMAC-SHA256 signed nodal_admin_otp cookie against expected UID, auth_time, and expiration.
 * @returns {Promise<{ valid: boolean, payload?: object, reason?: string }>}
 */
export async function verifyAdminOtpSessionToken(
    token,
    { expectedUid, expectedAuthTime } = {},
    env = null
) {
    if (!token || typeof token !== 'string') {
        return { valid: false, reason: 'Missing admin OTP cookie.' };
    }
    const parts = token.trim().split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
        return { valid: false, reason: 'Malformed admin OTP cookie.' };
    }

    const [payloadB64, sigB64] = parts;
    let secret;
    try {
        secret = await getAdminOtpSecret(env);
    } catch (err) {
        return { valid: false, reason: err?.message || 'OTP secret not configured.' };
    }

    let sigBytes;
    try {
        sigBytes = base64UrlToUint8Array(sigB64);
    } catch {
        return { valid: false, reason: 'Malformed admin OTP signature.' };
    }

    const key = await importHmacKey(secret, ['verify']);
    const sigOk = await globalThis.crypto.subtle.verify(
        'HMAC',
        key,
        sigBytes,
        new TextEncoder().encode(payloadB64)
    );
    if (!sigOk) {
        return { valid: false, reason: 'Invalid admin OTP signature.' };
    }

    let payload;
    try {
        payload = decodeBase64UrlJson(payloadB64);
    } catch {
        return { valid: false, reason: 'Malformed admin OTP payload.' };
    }

    if (!payload || payload.typ !== 'admin_otp_session') {
        return { valid: false, reason: 'Invalid admin OTP cookie type.' };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(Number(payload.exp)) || Number(payload.exp) <= nowSec) {
        return { valid: false, reason: 'Admin OTP session has expired.' };
    }

    if (!expectedUid || typeof payload.uid !== 'string' || payload.uid !== String(expectedUid)) {
        return { valid: false, reason: 'Admin OTP session UID mismatch.' };
    }

    const expectedAuthSec = Math.floor(Number(expectedAuthTime));
    const tokenAuthSec = Math.floor(Number(payload.authTime));
    if (
        !Number.isFinite(expectedAuthSec)
        || expectedAuthSec <= 0
        || !Number.isFinite(tokenAuthSec)
        || tokenAuthSec !== expectedAuthSec
    ) {
        return { valid: false, reason: 'Admin OTP session auth_time mismatch.' };
    }

    return { valid: true, payload };
}

export function buildAdminOtpCookieHeader(token, req, maxAgeSeconds = ADMIN_OTP_SESSION_TTL_SECONDS) {
    const safeAge = Math.max(0, Math.floor(Number(maxAgeSeconds) || 0));
    const parts = [
        `${ADMIN_OTP_COOKIE_NAME}=${encodeURIComponent(String(token || ''))}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Strict',
        `Max-Age=${safeAge}`
    ];
    if (safeAge === 0) {
        parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    }
    if (!isLocalHttpRequest(req)) {
        parts.push('Secure');
    }
    return parts.join('; ');
}

export function buildClearAdminOtpCookieHeader(req) {
    return buildAdminOtpCookieHeader('', req, 0);
}

/**
 * Creates a signed HMAC-SHA256 user OTP session token bound to uid + Firebase auth_time.
 * Uses a domain-separated key derived from OTP_SECRET so user cookies can never verify as admin cookies.
 */
export async function createUserOtpSessionToken(
    { uid, authTime },
    env = null,
    ttlSeconds = USER_OTP_SESSION_TTL_SECONDS
) {
    const cleanUid = String(uid || '').trim();
    const numericAuthTime = Math.floor(Number(authTime));
    if (!cleanUid) {
        const err = new Error('User UID is required for OTP session token.');
        err.status = 400;
        throw err;
    }
    if (!Number.isFinite(numericAuthTime) || numericAuthTime <= 0) {
        const err = new Error('Valid Firebase auth_time is required for OTP session token.');
        err.status = 401;
        throw err;
    }

    const secret = await getUserOtpSessionSecret(env);
    const nowSec = Math.floor(Date.now() / 1000);
    const lifetimeSec = Math.max(60, Math.floor(Number(ttlSeconds) || USER_OTP_SESSION_TTL_SECONDS));
    const payload = {
        typ: 'user_otp_session',
        uid: cleanUid,
        authTime: numericAuthTime,
        iat: nowSec,
        exp: nowSec + lifetimeSec
    };

    const payloadB64 = encodeJsonBase64Url(payload);
    const key = await importHmacKey(secret, ['sign']);
    const sigBuf = await globalThis.crypto.subtle.sign(
        'HMAC',
        key,
        new TextEncoder().encode(payloadB64)
    );
    const sigB64 = uint8ArrayToBase64Url(new Uint8Array(sigBuf));
    return `${payloadB64}.${sigB64}`;
}

/**
 * Verifies the HMAC-SHA256 signed nodal_user_otp cookie against expected UID, auth_time, and expiration.
 */
export async function verifyUserOtpSessionToken(
    token,
    { expectedUid, expectedAuthTime } = {},
    env = null
) {
    if (!token || typeof token !== 'string') {
        return { valid: false, reason: 'Missing user OTP session cookie.' };
    }
    const parts = token.trim().split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
        return { valid: false, reason: 'Malformed user OTP session cookie.' };
    }

    const [payloadB64, sigB64] = parts;
    let secret;
    try {
        secret = await getUserOtpSessionSecret(env);
    } catch (err) {
        return { valid: false, reason: err?.message || 'OTP secret not configured.' };
    }

    let sigBytes;
    try {
        sigBytes = base64UrlToUint8Array(sigB64);
    } catch {
        return { valid: false, reason: 'Malformed user OTP cookie signature.' };
    }

    const key = await importHmacKey(secret, ['verify']);
    const sigOk = await globalThis.crypto.subtle.verify(
        'HMAC',
        key,
        sigBytes,
        new TextEncoder().encode(payloadB64)
    );
    if (!sigOk) {
        return { valid: false, reason: 'Invalid user OTP cookie signature.' };
    }

    let payload;
    try {
        payload = decodeBase64UrlJson(payloadB64);
    } catch {
        return { valid: false, reason: 'Malformed user OTP cookie payload.' };
    }

    if (!payload || payload.typ !== 'user_otp_session') {
        return { valid: false, reason: 'Invalid user OTP cookie type.' };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(Number(payload.exp)) || Number(payload.exp) <= nowSec) {
        return { valid: false, reason: 'User OTP session has expired.' };
    }

    if (!expectedUid || typeof payload.uid !== 'string' || payload.uid !== String(expectedUid)) {
        return { valid: false, reason: 'User OTP session UID mismatch.' };
    }

    const expectedAuthSec = Math.floor(Number(expectedAuthTime));
    const tokenAuthSec = Math.floor(Number(payload.authTime));
    if (
        !Number.isFinite(expectedAuthSec)
        || expectedAuthSec <= 0
        || !Number.isFinite(tokenAuthSec)
        || tokenAuthSec !== expectedAuthSec
    ) {
        return { valid: false, reason: 'User OTP session auth_time mismatch.' };
    }

    return { valid: true, payload };
}

export function buildUserOtpCookieHeader(token, req, maxAgeSeconds = USER_OTP_SESSION_TTL_SECONDS) {
    const safeAge = Math.max(0, Math.floor(Number(maxAgeSeconds) || 0));
    const parts = [
        `${USER_OTP_COOKIE_NAME}=${encodeURIComponent(String(token || ''))}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Strict',
        `Max-Age=${safeAge}`
    ];
    if (safeAge === 0) {
        parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    }
    if (!isLocalHttpRequest(req)) {
        parts.push('Secure');
    }
    return parts.join('; ');
}

export function buildClearUserOtpCookieHeader(req) {
    return buildUserOtpCookieHeader('', req, 0);
}

/**
 * Enforces server-side Email OTP session cookie for email/password (`password` provider) non-admin accounts.
 * OAuth, anonymous guest, custom-token migrated, and admin (guarded separately by nodal_admin_otp) sessions pass.
 */
export async function checkUserOtpRequirement(req, decoded, env = null, deps = {}) {
    if (!decoded || typeof decoded !== 'object' || !decoded.uid) {
        return { ok: true };
    }
    if (decoded.role === 'admin') {
        return { ok: true };
    }
    const provider = String(decoded?.firebase?.sign_in_provider || '').toLowerCase();
    if (provider !== 'password') {
        return { ok: true };
    }
    const verifyFn = deps.verifyUserOtpSessionToken || verifyUserOtpSessionToken;
    const cookies = parseCookies(req?.headers?.cookie || req?.headers?.Cookie || '');
    const cookieToken = cookies[USER_OTP_COOKIE_NAME] || '';
    const check = await verifyFn(
        cookieToken,
        {
            expectedUid: decoded.uid,
            expectedAuthTime: Number(decoded.auth_time || 0)
        },
        env
    );
    if (!check?.valid) {
        return {
            ok: false,
            status: 403,
            reason: check?.reason || 'Email OTP verification required.',
            body: {
                ok: false,
                code: 'USER_OTP_REQUIRED',
                error: 'Email OTP verification is required to complete sign-in.'
            }
        };
    }
    return { ok: true };
}

function buildOtpEmailContent({ code, action }) {
    const actionLabel = ACTION_LABELS[action] || 'Verify your Nodal AI account';
    const subject = `${code} is your Nodal AI verification code`;
    const text = [
        `${actionLabel}`,
        '',
        `Your 6-digit verification code is: ${code}`,
        '',
        'This code expires in 10 minutes and can only be used once.',
        'If you did not request this code, you can safely ignore this email.'
    ].join('\n');

    const html = `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #111827;">
  <h2 style="margin: 0 0 12px; font-size: 20px; font-weight: 700;">Nodal AI Verification</h2>
  <p style="margin: 0 0 16px; font-size: 14px; color: #4b5563;">${actionLabel}</p>
  <div style="background: #f3f4f6; border-radius: 10px; padding: 18px; text-align: center; margin: 20px 0;">
    <span style="font-size: 32px; font-weight: 700; letter-spacing: 6px; color: #111827;">${code}</span>
  </div>
  <p style="margin: 0 0 8px; font-size: 13px; color: #6b7280;">This code expires in <strong>10 minutes</strong> and can only be used once.</p>
  <p style="margin: 0; font-size: 12px; color: #9ca3af;">If you did not request this code, you can safely ignore this email.</p>
</div>`.trim();

    return { subject, text, html };
}

/**
 * Sends a 6-digit OTP email via Resend REST API.
 */
export async function sendOtpEmail({ to, code, action, idempotencyKey = null }, env = null) {
    const normalizedTo = normalizeEmail(to);
    const { subject, text, html } = buildOtpEmailContent({ code, action });
    return sendResendEmail(
        {
            to: normalizedTo,
            subject,
            text,
            html,
            idempotencyKey
        },
        env
    );
}

/**
 * Creates a hashed OTP challenge in Firestore (`otpChallenges/{challengeId}`) and emails the code via Resend.
 */
export async function createAndSendOtpChallenge(
    { email, action, uid = null, ip = '' },
    env = null
) {
    if (!isFirebaseServerConfigured(env)) {
        const err = new Error('Firebase server credentials are not configured.');
        err.status = 503;
        err.code = 'SERVER_NOT_CONFIGURED';
        throw err;
    }

    const normalizedEmail = normalizeEmail(email);
    const cleanAction = String(action || '').trim();
    if (!isValidEmail(normalizedEmail)) {
        const err = new Error('Please provide a valid email address.');
        err.status = 400;
        throw err;
    }
    if (!isValidOtpAction(cleanAction)) {
        const err = new Error('Invalid OTP action.');
        err.status = 400;
        throw err;
    }

    const challengeId = generateChallengeId();
    const code = generateOtpCode();
    const codeHash = await hashOtpCode(
        { challengeId, email: normalizedEmail, action: cleanAction, code },
        env
    );

    const now = Date.now();
    const expiresAtMs = now + OTP_TTL_MS;
    const docPath = `${OTP_COLLECTION}/${challengeId}`;

    await setFirestoreDoc(
        docPath,
        {
            challengeId,
            email: normalizedEmail,
            action: cleanAction,
            uid: uid ? String(uid) : null,
            codeHash,
            attempts: 0,
            maxAttempts: OTP_MAX_ATTEMPTS,
            used: false,
            verifiedAt: null,
            createdAt: new Date(now).toISOString(),
            createdAtMs: now,
            expiresAt: new Date(expiresAtMs).toISOString(),
            expiresAtMs,
            requestIp: ip ? String(ip) : null
        },
        env
    );

    try {
        await sendOtpEmail(
            { to: normalizedEmail, code, action: cleanAction, idempotencyKey: `otp-${challengeId}` },
            env
        );
    } catch (sendErr) {
        // Best-effort cleanup so failed email sends do not leave orphaned challenges
        await deleteFirestoreDoc(docPath, env).catch(() => {});
        throw sendErr;
    }

    return {
        challengeId,
        email: normalizedEmail,
        action: cleanAction,
        expiresAt: new Date(expiresAtMs).toISOString(),
        expiresInSeconds: Math.floor(OTP_TTL_MS / 1000)
    };
}

/**
 * Verifies an OTP challenge from Firestore, enforcing expiry, max attempts, action scoping, and single-use invalidation.
 */
export async function verifyOtpChallenge(
    { challengeId, email = null, action, code, uid = null },
    env = null
) {
    if (!isFirebaseServerConfigured(env)) {
        return { ok: false, status: 503, code: 'SERVER_NOT_CONFIGURED', error: 'Firebase server credentials are not configured.' };
    }

    const cleanChallengeId = String(challengeId || '').trim();
    const cleanAction = String(action || '').trim();
    const cleanCode = String(code || '').trim();

    if (!cleanChallengeId || !/^[a-zA-Z0-9-]{8,128}$/.test(cleanChallengeId)) {
        return { ok: false, status: 400, error: 'Invalid challengeId.' };
    }
    if (!isValidOtpAction(cleanAction)) {
        return { ok: false, status: 400, error: 'Invalid OTP action.' };
    }
    if (!isValidOtpCode(cleanCode)) {
        return { ok: false, status: 400, error: 'Verification code must be a 6-digit number.' };
    }

    const docPath = `${OTP_COLLECTION}/${cleanChallengeId}`;
    const meta = await getFirestoreDocWithMeta(docPath, env);
    const challenge = meta?.data || null;
    if (!challenge) {
        return { ok: false, status: 404, error: 'Verification challenge not found or expired.' };
    }

    if (challenge.used === true) {
        return { ok: false, status: 400, error: 'This verification code has already been used.' };
    }

    if (challenge.action !== cleanAction) {
        return {
            ok: false,
            status: 403,
            error: 'Verification code is not valid for this action.',
            securityReason: 'action_mismatch'
        };
    }

    if (email && normalizeEmail(email) !== normalizeEmail(challenge.email)) {
        return {
            ok: false,
            status: 403,
            error: 'Verification code does not match this email address.',
            securityReason: 'email_mismatch'
        };
    }

    if (challenge.uid && challenge.uid !== String(uid || '')) {
        return {
            ok: false,
            status: 403,
            error: 'Verification code does not belong to this account.',
            securityReason: 'uid_mismatch'
        };
    }

    const now = Date.now();
    if (now > Number(challenge.expiresAtMs || 0)) {
        return { ok: false, status: 410, error: 'Verification code has expired. Please request a new code.' };
    }

    const attempts = Number(challenge.attempts || 0);
    const maxAttempts = Number(challenge.maxAttempts || OTP_MAX_ATTEMPTS);
    if (attempts >= maxAttempts) {
        return {
            ok: false,
            status: 429,
            error: 'Maximum verification attempts exceeded. Please request a new code.',
            remainingAttempts: 0
        };
    }

    const candidateHash = await hashOtpCode(
        {
            challengeId: cleanChallengeId,
            email: challenge.email,
            action: challenge.action,
            code: cleanCode
        },
        env
    );

    const isMatch = constantTimeEqual(candidateHash, String(challenge.codeHash || ''));
    const nextAttempts = attempts + 1;

    const writeAtomicChallengeUpdate = async (fieldsObj) => {
        if (meta?.updateTime) {
            const fields = {};
            const fieldPaths = [];
            for (const [k, v] of Object.entries(fieldsObj)) {
                fields[k] = toFirestoreValue(v);
                fieldPaths.push(k);
            }
            await commitFirestoreWrites(
                [
                    {
                        update: { name: docPath, fields },
                        updateMask: { fieldPaths },
                        currentDocument: { updateTime: meta.updateTime }
                    }
                ],
                env
            );
        } else {
            await patchFirestoreDoc(docPath, fieldsObj, env);
        }
    };

    if (!isMatch) {
        try {
            await writeAtomicChallengeUpdate({ attempts: nextAttempts });
        } catch (err) {
            if (err?.code === 'FAILED_PRECONDITION' || err?.status === 409) {
                return {
                    ok: false,
                    status: 409,
                    error: 'Verification is already in progress. Please try again.'
                };
            }
            throw err;
        }
        const remainingAttempts = Math.max(0, maxAttempts - nextAttempts);
        return {
            ok: false,
            status: remainingAttempts > 0 ? 400 : 429,
            error: remainingAttempts > 0
                ? 'Invalid verification code.'
                : 'Maximum verification attempts exceeded. Please request a new code.',
            remainingAttempts
        };
    }

    // Atomic single-use invalidation upon successful verification (prevents concurrent double-use)
    try {
        await writeAtomicChallengeUpdate({
            used: true,
            attempts: nextAttempts,
            verifiedAt: new Date(now).toISOString()
        });
    } catch (err) {
        if (err?.code === 'FAILED_PRECONDITION' || err?.status === 409) {
            return {
                ok: false,
                status: 409,
                error: 'This verification code was already used or is being verified.'
            };
        }
        throw err;
    }

    const effectiveUid = challenge.uid || (uid ? String(uid) : null);
    const verificationToken = await createOtpProofToken(
        {
            challengeId: cleanChallengeId,
            email: challenge.email,
            action: challenge.action,
            uid: effectiveUid
        },
        env,
        OTP_PROOF_TTL_MS
    );

    return {
        ok: true,
        status: 200,
        challengeId: cleanChallengeId,
        email: challenge.email,
        action: challenge.action,
        verificationToken,
        expiresInSeconds: Math.floor(OTP_PROOF_TTL_MS / 1000)
    };
}
