// api/_security.js
// Shared Security Helpers for Nodal AI Cloudflare Workers API Handlers

import {
    incrementFirestoreDoc,
    isFirebaseServerConfigured
} from './_firebaseServer.js';

function escapeRegexLiteral(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getAllowedOriginPatterns() {
    const allowLocalhost = process.env.ALLOW_LOCALHOST_ORIGINS === 'true';
    const patterns = [];

    if (process.env.ALLOWED_ORIGINS) {
        for (const raw of String(process.env.ALLOWED_ORIGINS).split(',')) {
            const origin = raw.trim().replace(/\/+$/, '');
            if (origin) {
                patterns.push(new RegExp(`^${escapeRegexLiteral(origin)}$`));
            }
        }
    }

    if (allowLocalhost) {
        patterns.push(/^http:\/\/localhost(:\d+)?$/);
        patterns.push(/^http:\/\/127\.0\.0\.1(:\d+)?$/);
    }

    return patterns;
}

/**
 * Checks whether an Origin string is explicitly permitted.
 * @param {string} origin
 * @returns {boolean}
 */
export function isAllowedOrigin(origin) {
    if (!origin || typeof origin !== 'string') return false;
    return getAllowedOriginPatterns().some((pattern) => pattern.test(origin));
}

/**
 * Validates and locks down CORS headers based on request origin
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @returns {boolean} true if origin is allowed or same-origin, false if blocked
 */
export function applyCors(req, res) {
    const origin = req.headers.origin;

    // Same-origin or non-browser server-to-server request (no Origin header)
    if (!origin) {
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-csrf-token, Authorization, x-turnstile-token, x-firebase-appcheck');
        return true;
    }

    const isAllowed = isAllowedOrigin(origin);

    if (isAllowed) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-csrf-token, Authorization, x-turnstile-token, x-firebase-appcheck');
        res.setHeader('Access-Control-Max-Age', '86400');
        res.setHeader('Vary', 'Origin');
        return true;
    }

    // Origin not permitted
    res.setHeader('Vary', 'Origin');
    return false;
}

// In-memory sliding window rate limiter
const rateLimitMap = new Map();

/**
 * Checks whether an IP / key has exceeded allowed requests within a time window
 * @param {string} key Unique identifier (e.g. client IP + action)
 * @param {number} maxRequests Maximum requests permitted
 * @param {number} windowMs Time window in milliseconds
 * @returns {{ allowed: boolean, remaining: number, retryAfterSeconds: number }}
 */
export function checkRateLimit(key, maxRequests, windowMs) {
    const now = Date.now();
    let record = rateLimitMap.get(key);

    // Prune stale records if map grows large (> 10,000 entries)
    if (rateLimitMap.size > 10000) {
        for (const [k, v] of rateLimitMap.entries()) {
            if (now - v.firstRequest > 24 * 60 * 60 * 1000) {
                rateLimitMap.delete(k);
            }
        }
    }

    if (!record || (now - record.firstRequest > windowMs)) {
        rateLimitMap.set(key, { count: 1, firstRequest: now });
        return { allowed: true, remaining: maxRequests - 1, retryAfterSeconds: 0 };
    }

    if (record.count >= maxRequests) {
        const retryAfterSeconds = Math.ceil((record.firstRequest + windowMs - now) / 1000);
        return { allowed: false, remaining: 0, retryAfterSeconds: Math.max(1, retryAfterSeconds) };
    }

    record.count++;
    return { allowed: true, remaining: maxRequests - record.count, retryAfterSeconds: 0 };
}

/**
 * Rolls back one in-memory rate-limit increment when an upstream generation attempt fails
 * (e.g., 502 Bad Gateway / timeout) so client fallback retries are not blocked by cooldowns.
 */
export function rollbackRateLimit(key) {
    if (!key) return;
    const record = rateLimitMap.get(key);
    if (!record) return;
    record.count = Math.max(0, (record.count || 0) - 1);
    if (record.count <= 0) {
        rateLimitMap.delete(key);
    }
}

async function sha256Hex(str) {
    const buf = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(str)));
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

function getSecurityEnv(name, env = null) {
    if (env && env[name] !== undefined && env[name] !== null && env[name] !== '') return env[name];
    if (typeof process !== 'undefined' && process.env && process.env[name] !== undefined && process.env[name] !== '') {
        return process.env[name];
    }
    if (typeof globalThis !== 'undefined' && globalThis.__CF_ENV__ && globalThis.__CF_ENV__[name] !== undefined) {
        return globalThis.__CF_ENV__[name];
    }
    return undefined;
}

/**
 * Distributed rate limiter backed by Cloudflare KV (when RATE_LIMIT_KV is bound)
 * or atomic Firestore fixed-window increments (`serverRateLimits/{hash}`),
 * fronted by the fast in-memory isolate limiter.
 */
export async function checkDistributedRateLimit(
    key,
    maxRequests,
    windowMs,
    { env = null, kv = null, incrementDoc = null } = {}
) {
    const local = checkRateLimit(key, maxRequests, windowMs);
    if (!local.allowed) {
        return { ...local, distributed: false };
    }

    const now = Date.now();
    const safeWindow = Math.max(1000, Number(windowMs) || 60000);
    const bucket = Math.floor(now / safeWindow);
    const windowEndMs = (bucket + 1) * safeWindow;
    const retryAfterSeconds = Math.max(1, Math.ceil((windowEndMs - now) / 1000));
    const kvBinding = kv || env?.RATE_LIMIT_KV || (typeof globalThis !== 'undefined' ? globalThis.__CF_ENV__?.RATE_LIMIT_KV : null);

    // 1. Optional Cloudflare KV binding
    if (kvBinding && typeof kvBinding.get === 'function' && typeof kvBinding.put === 'function') {
        try {
            const hash = (await sha256Hex(`${key}:${bucket}`)).slice(0, 32);
            const kvKey = `rl:${hash}`;
            const prev = Number(await kvBinding.get(kvKey)) || 0;
            const next = prev + 1;
            const ttlSec = Math.max(60, Math.ceil(safeWindow / 1000) + 10);
            await kvBinding.put(kvKey, String(next), { expirationTtl: ttlSec });
            if (next > maxRequests) {
                return { allowed: false, remaining: 0, retryAfterSeconds, distributed: true };
            }
            return { allowed: true, remaining: Math.max(0, maxRequests - next), retryAfterSeconds: 0, distributed: true };
        } catch {
            return { ...local, distributed: false };
        }
    }

    // 2. Atomic Firestore fixed-window bucket increment across all Worker isolates & PoPs
    const canUseFirestore = typeof incrementDoc === 'function' || isFirebaseServerConfigured(env);
    if (!canUseFirestore) {
        return { ...local, distributed: false };
    }

    try {
        const docId = (await sha256Hex(`${key}:${bucket}`)).slice(0, 32);
        const incFn = typeof incrementDoc === 'function' ? incrementDoc : incrementFirestoreDoc;
        const result = await incFn(
            `serverRateLimits/${docId}`,
            { count: 1 },
            {
                keyHash: docId,
                windowMs: safeWindow,
                expiresAtMs: windowEndMs,
                updatedAt: new Date(now).toISOString()
            },
            env
        );
        const rawTransformed = result?.writeResults?.[0]?.transformResults?.[0]?.integerValue;
        const distributedCount = Number(rawTransformed);
        if (Number.isFinite(distributedCount) && distributedCount > maxRequests) {
            return { allowed: false, remaining: 0, retryAfterSeconds, distributed: true };
        }
        const remaining = Number.isFinite(distributedCount)
            ? Math.max(0, maxRequests - distributedCount)
            : local.remaining;
        return { allowed: true, remaining, retryAfterSeconds: 0, distributed: true };
    } catch {
        // Degrade gracefully to local isolate limiter if Firestore is transiently unreachable
        return { ...local, distributed: false };
    }
}

let appCheckJwksCache = { keys: [], expiresAt: 0 };

function decodeBase64UrlToUint8(str) {
    const pad = '='.repeat((4 - (str.length % 4)) % 4);
    const b64 = (str + pad).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(b64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
}

async function verifyFirebaseAppCheckToken(token, env = null, fetchFn = fetch) {
    const parts = String(token || '').trim().split('.');
    if (parts.length !== 3) return { ok: false, reason: 'malformed_app_check_token' };
    try {
        const header = JSON.parse(new TextDecoder().decode(decodeBase64UrlToUint8(parts[0])));
        const payload = JSON.parse(new TextDecoder().decode(decodeBase64UrlToUint8(parts[1])));
        if (header.alg !== 'RS256' || !header.kid) return { ok: false, reason: 'invalid_app_check_header' };
        const nowSec = Math.floor(Date.now() / 1000);
        if (!Number.isFinite(payload.exp) || payload.exp <= nowSec) return { ok: false, reason: 'expired_app_check_token' };

        if (!appCheckJwksCache.keys.length || Date.now() >= appCheckJwksCache.expiresAt) {
            const jwksRes = await fetchFn('https://firebaseappcheck.googleapis.com/v1/jwks');
            if (!jwksRes.ok) return { ok: false, reason: 'app_check_jwks_unavailable' };
            const jwksJson = await jwksRes.json();
            appCheckJwksCache = {
                keys: Array.isArray(jwksJson?.keys) ? jwksJson.keys : [],
                expiresAt: Date.now() + 6 * 60 * 60 * 1000
            };
        }
        const jwk = appCheckJwksCache.keys.find((k) => k.kid === header.kid);
        if (!jwk) return { ok: false, reason: 'unknown_app_check_kid' };

        const cryptoKey = await globalThis.crypto.subtle.importKey(
            'jwk',
            jwk,
            { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
            false,
            ['verify']
        );
        const valid = await globalThis.crypto.subtle.verify(
            'RSASSA-PKCS1-v1_5',
            cryptoKey,
            decodeBase64UrlToUint8(parts[2]),
            new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
        );
        if (!valid) return { ok: false, reason: 'invalid_app_check_signature' };

        const expectedProject = String(getSecurityEnv('FIREBASE_PROJECT_ID', env) || '').trim();
        if (!expectedProject) {
            return { ok: false, reason: 'app_check_project_unconfigured' };
        }
        const expectedProjectNumber = String(
            getSecurityEnv('FIREBASE_PROJECT_NUMBER', env) ||
            getSecurityEnv('FIREBASE_MESSAGING_SENDER_ID', env) ||
            ''
        ).trim();
        if (typeof payload.iss !== 'string' || !/^https:\/\/firebaseappcheck\.googleapis\.com\/\d+$/.test(payload.iss)) {
            return { ok: false, reason: 'invalid_app_check_issuer' };
        }
        if (/^\d+$/.test(expectedProjectNumber) && payload.iss !== `https://firebaseappcheck.googleapis.com/${expectedProjectNumber}`) {
            return { ok: false, reason: 'app_check_issuer_mismatch' };
        }
        if (!Array.isArray(payload.aud)) {
            return { ok: false, reason: 'invalid_app_check_audience' };
        }
        const allowedAudiences = new Set([`projects/${expectedProject}`]);
        if (/^\d+$/.test(expectedProjectNumber)) {
            allowedAudiences.add(`projects/${expectedProjectNumber}`);
        }
        if (!payload.aud.some((a) => typeof a === 'string' && allowedAudiences.has(a))) {
            return { ok: false, reason: 'app_check_audience_mismatch' };
        }
        return { ok: true };
    } catch {
        return { ok: false, reason: 'app_check_verify_error' };
    }
}

/**
 * Verifies anti-bot signals:
 * 1. Honeypot trap (`website_url_hp` / `hp_field` / `_hp`) — always enforced.
 * 2. Cloudflare Turnstile (`TURNSTILE_SECRET_KEY`) — enforced automatically when configured.
 * 3. Firebase App Check (`ENFORCE_APP_CHECK=true`) — enforced when enabled.
 */
export async function verifyBotProtection(req, body = null, { env = null, fetchFn = fetch } = {}) {
    const parsedBody = body && typeof body === 'object' ? body : (req?.body && typeof req.body === 'object' ? req.body : {});
    const hpValue = parsedBody.website_url_hp ?? parsedBody.hp_field ?? parsedBody._hp ?? req?.headers?.['x-website-url-hp'];
    if (typeof hpValue === 'string' && hpValue.trim().length > 0) {
        logSecurityEvent('BOT_HONEYPOT_TRIGGERED', { ip: getClientIp(req), path: req?.url || null });
        return {
            allowed: false,
            status: 400,
            code: 'BOT_DETECTED',
            error: 'Request could not be processed.'
        };
    }

    const turnstileSecret = String(getSecurityEnv('TURNSTILE_SECRET_KEY', env) || '').trim();
    if (turnstileSecret) {
        const token = String(
            parsedBody.cfTurnstileToken ||
            parsedBody.turnstileToken ||
            req?.headers?.['x-turnstile-token'] ||
            ''
        ).trim();
        if (!token || token.length > 2048) {
            logSecurityEvent('BOT_TURNSTILE_MISSING', { ip: getClientIp(req), path: req?.url || null });
            return {
                allowed: false,
                status: 403,
                code: 'BOT_VERIFICATION_REQUIRED',
                error: 'Bot verification challenge is required. Please complete the check and try again.'
            };
        }
        try {
            const form = new URLSearchParams();
            form.set('secret', turnstileSecret);
            form.set('response', token);
            const ip = getClientIp(req);
            if (ip && ip !== '127.0.0.1' && ip !== 'unknown') {
                form.set('remoteip', ip);
            }
            const verifyRes = await fetchFn('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: form.toString()
            });
            const outcome = await verifyRes.json().catch(() => null);
            if (!outcome?.success) {
                logSecurityEvent('BOT_TURNSTILE_FAILED', {
                    ip,
                    path: req?.url || null,
                    codes: outcome?.['error-codes'] || []
                });
                return {
                    allowed: false,
                    status: 403,
                    code: 'BOT_VERIFICATION_FAILED',
                    error: 'Bot verification failed. Please refresh the challenge and try again.'
                };
            }
        } catch {
            return {
                allowed: false,
                status: 503,
                code: 'BOT_VERIFICATION_UNAVAILABLE',
                error: 'Verification service is temporarily unavailable. Please try again shortly.'
            };
        }
    }

    const enforceAppCheck = String(getSecurityEnv('ENFORCE_APP_CHECK', env) || '').trim().toLowerCase() === 'true';
    if (enforceAppCheck) {
        const appCheckToken = String(req?.headers?.['x-firebase-appcheck'] || '').trim();
        if (!appCheckToken) {
            logSecurityEvent('BOT_APP_CHECK_MISSING', { ip: getClientIp(req), path: req?.url || null });
            return {
                allowed: false,
                status: 403,
                code: 'APP_CHECK_REQUIRED',
                error: 'App verification token is required.'
            };
        }
        const check = await verifyFirebaseAppCheckToken(appCheckToken, env, fetchFn);
        if (!check.ok) {
            logSecurityEvent('BOT_APP_CHECK_FAILED', { ip: getClientIp(req), path: req?.url || null, reason: check.reason });
            return {
                allowed: false,
                status: 403,
                code: 'APP_CHECK_INVALID',
                error: 'App verification failed. Please reload the page and try again.'
            };
        }
    }

    return { allowed: true };
}

/**
 * Extracts client IP from standard proxy headers
 * @param {import('http').IncomingMessage} req
 * @returns {string}
 */
export function getClientIp(req) {
    const realIp = req.headers['cf-connecting-ip'] || req.headers['x-real-ip'];
    if (realIp) {
        return String(realIp).split(',')[0].trim();
    }
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) {
        const hops = String(forwarded).split(',').map((s) => s.trim()).filter(Boolean);
        if (hops.length > 0) {
            return hops[hops.length - 1];
        }
    }
    return req.socket?.remoteAddress || '127.0.0.1';
}

// Common prompt injection keywords and adversarial jailbreak patterns
const PROMPT_INJECTION_PATTERNS = [
    /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i,
    /disregard\s+(all\s+)?(previous|prior|above)\s+instructions/i,
    /you\s+are\s+now\s+in\s+dan\s+mode/i,
    /\bjailbreak\b/i,
    /(override|reveal|output|print|dump|leak|bypass)\s+(the\s+)?(system\s+prompt|initial\s+prompt|developer\s+prompt)/i,
    /\bsystem\s+override\b/i,
    /reveal\s+(your\s+)?(hidden\s+)?instructions/i,
    /do\s+anything\s+now\b/i,
    /pretend\s+you\s+have\s+no\s+rules/i,
    /forget\s+(all\s+)?your\s+rules/i,
    /roleplay\s+as\s+an\s+unfiltered\s+ai/i
];

/**
 * Checks text against prompt injection patterns
 * @param {string} text
 * @returns {boolean} true if an injection pattern is detected
 */
export function containsPromptInjection(text) {
    if (!text || typeof text !== 'string') return false;
    return PROMPT_INJECTION_PATTERNS.some(pattern => pattern.test(text));
}

/**
 * Server-side security and safety validation for user custom prompt instructions
 * @param {string} text
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function validateCustomInstructionContent(text) {
    if (!text || typeof text !== 'string') {
        return { allowed: true };
    }
    const trimmed = text.trim();
    if (!trimmed) {
        return { allowed: true };
    }
    if (trimmed.length > 300) {
        return { allowed: false, reason: 'Custom instruction exceeds maximum allowed length of 300 characters.' };
    }
    if (/[\x00-\x1F\x7F\u200B-\u200D\uFEFF\u202E]/.test(trimmed)) {
        return { allowed: false, reason: 'Custom instruction contains prohibited control characters.' };
    }
    if (/\b(select\s+.*?\s+from|insert\s+into|update\s+.*?\s+set|delete\s+from|drop\s+(table|database|view|index)|union\s+(all\s+)?select|alter\s+table|exec(\s*\(|\s+xp_)|truncate\s+table|information_schema)\b/i.test(trimmed) ||
        /(?:--|\/\*|\*\/|;\s*(?:drop|delete|insert|update|select|alter))/i.test(trimmed) ||
        /\b(or|and)\s+['"\d\w]+\s*=\s*['"\d\w]+/i.test(trimmed)) {
        return { allowed: false, reason: 'Custom instruction contains prohibited database or code injection syntax.' };
    }
    if (/<\s*(script|iframe|object|embed|svg|style|link|img|meta|form|input|button)\b/i.test(trimmed) ||
        /javascript:\s*/i.test(trimmed) ||
        /on[a-z]+\s*=\s*['"][^'"]*['"]/i.test(trimmed) ||
        /[<>]|\{\{|\}\}|\$\{|\<%|\%>/.test(trimmed)) {
        return { allowed: false, reason: 'Custom instruction contains prohibited HTML tags, script, or template syntax.' };
    }
    if (containsPromptInjection(trimmed)) {
        return { allowed: false, reason: 'Custom instruction contains prohibited prompt override or jailbreak keywords.' };
    }
    if (/\b(porn|pornography|erotic|nsfw|sexually|nude|nudity|fuck|shit|bitch|cunt|asshole|dick|cock|pussy|whore|slut)\b/i.test(trimmed) ||
        /\b(nigger|nigga|faggot|dyke|retard|chink|kike|spic)\b/i.test(trimmed) ||
        /\b(how\s+to\s+make\s+a\s+bomb|pipe\s+bomb|mass\s+shooting|kill\s+yourself|commit\s+suicide|terrorist|assassinate)\b/i.test(trimmed) ||
        /\b(i\s+will\s+kill|die\s+in\s+a\s+fire|i\s+hate\s+you\s+all)\b/i.test(trimmed)) {
        return { allowed: false, reason: 'Custom instruction contains inappropriate, unsafe, or sensitive content.' };
    }
    return { allowed: true };
}

/**
 * Validates CSRF token / custom header for state-changing requests
 * @param {import('http').IncomingMessage} req
 * @returns {boolean}
 */
export function validateCsrf(req) {
    // GET and OPTIONS are idempotent
    if (req.method === 'GET' || req.method === 'OPTIONS') {
        return true;
    }

    const origin = req.headers.origin;
    // Reject explicit cross-site browser requests via Fetch Metadata unless Origin is explicitly allowed
    const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    if (secFetchSite === 'cross-site' && (!origin || !isAllowedOrigin(origin))) {
        return false;
    }
    if (origin && !isAllowedOrigin(origin)) {
        return false;
    }
    if (!origin && req.headers.referer) {
        try {
            const refOrigin = new URL(req.headers.referer).origin;
            if (!isAllowedOrigin(refOrigin)) {
                return false;
            }
        } catch {
            return false;
        }
    }

    const csrfHeader = req.headers['x-csrf-token'];
    const customRequestedWith = req.headers['x-requested-with'];

    // Require explicit custom anti-CSRF header on state-changing requests
    if (csrfHeader && String(csrfHeader).length >= 8) {
        return true;
    }
    if (customRequestedWith && String(customRequestedWith).toLowerCase() === 'xmlhttprequest') {
        return true;
    }

    return false;
}

// In-memory account lockout tracker (5 failed attempts = 15-minute lockout)
const failedAttemptsMap = new Map();

/**
 * Records a failed login/auth attempt and checks if account is locked
 * @param {string} identifier (IP or username/email)
 * @returns {{ locked: boolean, remainingAttempts: number, lockoutSeconds: number }}
 */
export function recordFailedAuth(identifier) {
    const now = Date.now();
    const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes
    const MAX_FAILED_ATTEMPTS = 5;

    let record = failedAttemptsMap.get(identifier);
    if (!record || (now - record.firstAttempt > LOCKOUT_DURATION_MS && !record.locked)) {
        failedAttemptsMap.set(identifier, { attempts: 1, firstAttempt: now, locked: false, lockUntil: 0 });
        return { locked: false, remainingAttempts: MAX_FAILED_ATTEMPTS - 1, lockoutSeconds: 0 };
    }

    if (record.locked) {
        if (now < record.lockUntil) {
            const lockoutSeconds = Math.ceil((record.lockUntil - now) / 1000);
            return { locked: true, remainingAttempts: 0, lockoutSeconds };
        }
        // Lockout expired, reset
        failedAttemptsMap.set(identifier, { attempts: 1, firstAttempt: now, locked: false, lockUntil: 0 });
        return { locked: false, remainingAttempts: MAX_FAILED_ATTEMPTS - 1, lockoutSeconds: 0 };
    }

    record.attempts++;
    if (record.attempts >= MAX_FAILED_ATTEMPTS) {
        record.locked = true;
        record.lockUntil = now + LOCKOUT_DURATION_MS;
        logSecurityEvent('ACCOUNT_LOCKED', { identifier, lockoutDurationMinutes: 15 });
        return { locked: true, remainingAttempts: 0, lockoutSeconds: 15 * 60 };
    }

    return { locked: false, remainingAttempts: MAX_FAILED_ATTEMPTS - record.attempts, lockoutSeconds: 0 };
}

/**
 * Resets failed auth record upon successful login
 * @param {string} identifier
 */
export function clearFailedAuth(identifier) {
    failedAttemptsMap.delete(identifier);
}

/**
 * Logs security events with timestamp and client context
 * @param {string} eventType
 * @param {object} details
 */
export function logSecurityEvent(eventType, details = {}) {
    const timestamp = new Date().toISOString();
    const logEntry = {
        timestamp,
        level: 'SECURITY_AUDIT',
        eventType,
        ...details
    };
    console.warn(`[SECURITY EVENT] ${JSON.stringify(logEntry)}`);
}

/**
 * Sanitizes user input string before storage or processing
 * @param {string} input
 * @returns {string}
 */
export function sanitizeInput(input) {
    if (typeof input !== 'string') return '';
    return input
        .replace(/[\u0000-\u0008\u000B-\u000C\u000E-\u001F]/g, '') // remove control chars
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#x27;');
}

