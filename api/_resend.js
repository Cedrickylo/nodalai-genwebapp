// api/_resend.js
// Centralized Resend REST API email helper with quota header monitoring,
// deterministic idempotent single retry on 429 rate_limit_exceeded,
// and structured safe error classification for Cloudflare Workers.

export const RESEND_API_URL = 'https://api.resend.com/emails';
export const RESEND_USER_AGENT = 'NodalAI/1.0';
export const RESEND_DAILY_WARN_THRESHOLD = 85;
export const RESEND_MONTHLY_WARN_THRESHOLD = 2700;

export const EMAIL_ERROR_CODES = new Set([
    'EMAIL_RATE_LIMITED',
    'EMAIL_DAILY_LIMIT',
    'EMAIL_MONTHLY_LIMIT',
    'EMAIL_INVALID_INPUT',
    'EMAIL_SERVICE_UNAVAILABLE',
    'EMAIL_PROVIDER_ERROR'
]);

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

export function getResendConfig(env = null) {
    const apiKey = getEnv('RESEND_API_KEY', env);
    const fromEmail = getEnv('OTP_FROM_EMAIL', env) || getEnv('RESEND_FROM_EMAIL', env);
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

export function getNextUtcMidnightIso(nowMs = Date.now()) {
    const now = new Date(nowMs);
    return new Date(Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() + 1,
        0, 0, 0, 0
    )).toISOString();
}

export function getNextMonthlyResetIso(env = null, nowMs = Date.now()) {
    const raw = getEnv('RESEND_MONTHLY_RESET_DAY', env);
    if (raw === undefined || raw === null || String(raw).trim() === '') return null;
    const day = Number(raw);
    if (!Number.isInteger(day) || day < 1 || day > 28) return null;
    const now = new Date(nowMs);
    let year = now.getUTCFullYear();
    let month = now.getUTCMonth();
    const candidate = new Date(Date.UTC(year, month, day, 0, 0, 0, 0));
    if (candidate.getTime() <= nowMs) {
        month += 1;
        if (month > 11) {
            month = 0;
            year += 1;
        }
        return new Date(Date.UTC(year, month, day, 0, 0, 0, 0)).toISOString();
    }
    return candidate.toISOString();
}

function logQuotaHeaders(headers) {
    if (!headers || typeof headers.get !== 'function') return;
    const dailyRaw = headers.get('x-resend-daily-quota');
    const monthlyRaw = headers.get('x-resend-monthly-quota');
    const daily = dailyRaw !== null && dailyRaw !== '' ? Number(dailyRaw) : NaN;
    const monthly = monthlyRaw !== null && monthlyRaw !== '' ? Number(monthlyRaw) : NaN;

    if (Number.isFinite(daily) && daily >= RESEND_DAILY_WARN_THRESHOLD) {
        console.warn(`[resend] Daily quota warning: x-resend-daily-quota=${daily} (threshold ${RESEND_DAILY_WARN_THRESHOLD}/100)`);
    }
    if (Number.isFinite(monthly) && monthly >= RESEND_MONTHLY_WARN_THRESHOLD) {
        console.warn(`[resend] Monthly quota warning: x-resend-monthly-quota=${monthly} (threshold ${RESEND_MONTHLY_WARN_THRESHOLD}/3000)`);
    }
}

function parseRetryAfterSeconds(headers) {
    if (!headers || typeof headers.get !== 'function') return 1;
    const retryAfter = headers.get('retry-after');
    if (retryAfter !== null && retryAfter !== '') {
        const numeric = Number(retryAfter);
        if (Number.isFinite(numeric) && numeric >= 0) {
            return Math.max(1, Math.ceil(numeric));
        }
        const dateMs = Date.parse(retryAfter);
        if (Number.isFinite(dateMs)) {
            return Math.max(1, Math.ceil((dateMs - Date.now()) / 1000));
        }
    }
    const resetHeader = headers.get('ratelimit-reset');
    if (resetHeader !== null && resetHeader !== '') {
        const resetNum = Number(resetHeader);
        if (Number.isFinite(resetNum) && resetNum >= 0) {
            return Math.max(1, Math.ceil(resetNum));
        }
    }
    return 1;
}

function createEmailError({ code, status, message, retryAt = null, retryAfterSeconds = null, scope = null }) {
    const err = new Error(message);
    err.code = code;
    err.status = status;
    err.httpStatus = status;
    if (retryAt !== null) err.retryAt = retryAt;
    if (retryAfterSeconds !== null) err.retryAfterSeconds = retryAfterSeconds;
    if (scope !== null) err.scope = scope;
    return err;
}

function classifyResendError({ status, parsed, rawBody, headers, env }) {
    const name = String(parsed?.name || '').trim().toLowerCase();
    const providerMessage = String(parsed?.message || '').trim();
    const retryAfterSeconds = parseRetryAfterSeconds(headers);

    if (status === 429 && name === 'rate_limit_exceeded') {
        return createEmailError({
            code: 'EMAIL_RATE_LIMITED',
            status: 429,
            retryAfterSeconds,
            message: 'Email service is briefly busy. Please wait a few seconds and try again.'
        });
    } else if (status === 429 && name === 'daily_quota_exceeded') {
        return createEmailError({
            code: 'EMAIL_DAILY_LIMIT',
            status: 503,
            retryAt: getNextUtcMidnightIso(),
            scope: 'daily',
            message: 'Our daily email limit has been reached. Please try again tomorrow.'
        });
    } else if (status === 429 && name === 'monthly_quota_exceeded') {
        return createEmailError({
            code: 'EMAIL_MONTHLY_LIMIT',
            status: 503,
            retryAt: getNextMonthlyResetIso(env),
            scope: 'monthly',
            message: 'Our monthly email limit has been reached.'
        });
    } else if (status === 400 || status === 422) {
        console.warn('[resend] Validation error:', { status, name, message: providerMessage || 'unknown' });
        return createEmailError({
            code: 'EMAIL_INVALID_INPUT',
            status: 400,
            message: 'Please enter a valid email address.'
        });
    } else if (status === 401 || status === 403) {
        console.error('[resend] Auth/domain configuration error:', {
            status,
            name,
            message: providerMessage || rawBody || 'unauthorized'
        });
        return createEmailError({
            code: 'EMAIL_SERVICE_UNAVAILABLE',
            status: 503,
            message: 'Email delivery is temporarily unavailable.'
        });
    } else if (status >= 500) {
        console.error('[resend] Provider server error:', { status, name, message: providerMessage || 'server_error' });
        return createEmailError({
            code: 'EMAIL_PROVIDER_ERROR',
            status: 503,
            message: 'Email delivery is temporarily unavailable.'
        });
    }

    console.error('[resend] Unexpected error response:', { status, name, message: providerMessage || 'unexpected' });
    return createEmailError({
        code: 'EMAIL_PROVIDER_ERROR',
        status: 503,
        message: 'Email delivery is temporarily unavailable.'
    });
}

async function generateIdempotencyKey({ to, subject, providedKey }) {
    if (providedKey && String(providedKey).trim()) {
        return String(providedKey).trim().slice(0, 200);
    }
    const seed = `${to}|${subject}|${Math.floor(Date.now() / 60000)}`;
    if (globalThis.crypto?.subtle?.digest) {
        const digest = await globalThis.crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(seed)
        );
        const bytes = new Uint8Array(digest);
        let hex = '';
        for (let i = 0; i < 16; i++) hex += bytes[i].toString(16).padStart(2, '0');
        return `nodal-${hex}`;
    }
    return `nodal-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isResendEmailErrorCode(code) {
    return EMAIL_ERROR_CODES.has(String(code || ''));
}

export function buildEmailErrorResponsePayload(err) {
    const payload = {
        ok: false,
        code: err?.code || 'EMAIL_PROVIDER_ERROR',
        error: err?.message || 'Email delivery is temporarily unavailable.'
    };
    if (err?.retryAt !== undefined && err?.retryAt !== null) {
        payload.retryAt = err.retryAt;
    }
    if (err?.retryAfterSeconds !== undefined && err?.retryAfterSeconds !== null) {
        payload.retryAfterSeconds = err.retryAfterSeconds;
    }
    return payload;
}

/**
 * Sends an email via the Resend REST API with quota header monitoring,
 * deterministic idempotent single retry on 429 rate_limit_exceeded,
 * and structured safe errors.
 */
export async function sendResendEmail(
    { to, subject, text = '', html = '', idempotencyKey = null },
    env = null
) {
    const { apiKey, fromEmail } = getResendConfig(env);
    const normalizedTo = String(to || '').trim().toLowerCase();
    const resolvedKey = await generateIdempotencyKey({
        to: normalizedTo,
        subject: String(subject || ''),
        providedKey: idempotencyKey
    });

    const requestBody = JSON.stringify({
        from: fromEmail,
        to: [normalizedTo],
        subject: String(subject || ''),
        text: String(text || ''),
        html: String(html || '')
    });

    const doFetch = () => fetch(RESEND_API_URL, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'User-Agent': RESEND_USER_AGENT,
            'Idempotency-Key': resolvedKey
        },
        body: requestBody
    });

    let res;
    try {
        res = await doFetch();
    } catch (netErr) {
        console.error('[resend] Network/timeout failure:', netErr?.message || String(netErr));
        throw createEmailError({
            code: 'EMAIL_PROVIDER_ERROR',
            status: 503,
            message: 'Email delivery is temporarily unavailable.'
        });
    }

    logQuotaHeaders(res.headers);

    if (res.ok) {
        return res.json().catch(() => ({}));
    }

    const rawBody = await res.text().catch(() => '');
    let parsed = null;
    try {
        parsed = rawBody ? JSON.parse(rawBody) : null;
    } catch {
        parsed = null;
    }

    const errName = String(parsed?.name || '').trim().toLowerCase();
    if (res.status === 429 && errName === 'rate_limit_exceeded') {
        const retryAfterSeconds = parseRetryAfterSeconds(res.headers);
        const delayMs = Math.min(Number(retryAfterSeconds || 1), 2) * 1000;
        await sleep(delayMs);

        let retryRes;
        try {
            retryRes = await doFetch();
        } catch (retryNetErr) {
            console.error('[resend] Network/timeout failure on retry:', retryNetErr?.message || String(retryNetErr));
            throw createEmailError({
                code: 'EMAIL_PROVIDER_ERROR',
                status: 503,
                message: 'Email delivery is temporarily unavailable.'
            });
        }

        logQuotaHeaders(retryRes.headers);

        if (retryRes.ok) {
            return retryRes.json().catch(() => ({}));
        }

        const retryRawBody = await retryRes.text().catch(() => '');
        let retryParsed = null;
        try {
            retryParsed = retryRawBody ? JSON.parse(retryRawBody) : null;
        } catch {
            retryParsed = null;
        }

        throw classifyResendError({
            status: retryRes.status,
            parsed: retryParsed,
            rawBody: retryRawBody,
            headers: retryRes.headers,
            env
        });
    }

    throw classifyResendError({
        status: res.status,
        parsed,
        rawBody,
        headers: res.headers,
        env
    });
}
