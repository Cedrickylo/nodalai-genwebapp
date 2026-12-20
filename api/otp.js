// api/otp.js
// Email OTP send & verify endpoint using Resend, Firestore, and api/_security.js protections.

import {
    applyCors,
    checkDistributedRateLimit,
    getClientIp,
    logSecurityEvent,
    rollbackRateLimit,
    validateCsrf,
    verifyBotProtection
} from './_security.js';
import { requireAdmin, requireAuth } from './_firebaseServer.js';
import {
    buildAdminOtpCookieHeader,
    buildClearAdminOtpCookieHeader,
    buildClearUserOtpCookieHeader,
    buildUserOtpCookieHeader,
    createAdminOtpSessionToken,
    createAndSendOtpChallenge,
    createUserOtpSessionToken,
    isValidEmail,
    isValidOtpAction,
    isValidOtpCode,
    normalizeEmail,
    OTP_ALLOWED_ACTIONS,
    verifyOtpChallenge
} from './_otp.js';
import { buildEmailErrorResponsePayload, isResendEmailErrorCode } from './_resend.js';

const SEND_IP_MAX = 10;
const SEND_IP_WINDOW_MS = 15 * 60 * 1000;

const SEND_EMAIL_MAX = 5;
const SEND_EMAIL_WINDOW_MS = 15 * 60 * 1000;

const SEND_COOLDOWN_MAX = 1;
const SEND_COOLDOWN_WINDOW_MS = 60 * 1000;

const VERIFY_IP_MAX = 20;
const VERIFY_IP_WINDOW_MS = 15 * 60 * 1000;

const VERIFY_CHALLENGE_MAX = 10;
const VERIFY_CHALLENGE_WINDOW_MS = 15 * 60 * 1000;

const VERIFY_EMAIL_MAX = 15;
const VERIFY_EMAIL_WINDOW_MS = 15 * 60 * 1000;

function parseBody(req) {
    if (!req.body) return {};
    if (typeof req.body === 'string') {
        try {
            return JSON.parse(req.body);
        } catch {
            return {};
        }
    }
    return typeof req.body === 'object' ? req.body : {};
}

function sendRateLimited(res, retryAfterSeconds, message) {
    const retry = Math.max(1, Number(retryAfterSeconds) || 60);
    res.setHeader('Retry-After', String(retry));
    return res.status(429).json({
        error: message,
        retryAfterSeconds: retry
    });
}

export default async function handler(req, res, context = {}) {
    const env = context?.env || req?.env || null;

    if (!applyCors(req, res)) {
        return res.status(403).json({ error: 'Origin not allowed.' });
    }

    if (req.method === 'OPTIONS') {
        return res.status(204).end();
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed. Use POST.' });
    }

    if (!validateCsrf(req)) {
        return res.status(403).json({ error: 'Invalid CSRF token or origin.' });
    }

    const body = parseBody(req);
    const operation = String(body.operation || body.mode || req.query?.operation || '').trim().toLowerCase();
    const rawAction = String(body.action || '').trim();
    const clientIp = getClientIp(req);

    if (operation === 'logout_admin' || rawAction === 'logout_admin') {
        try {
            res.setHeader('Set-Cookie', buildClearAdminOtpCookieHeader(req));
        } catch {
            res.setHeader('Set-Cookie', 'nodal_admin_otp=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
        }
        logSecurityEvent('ADMIN_OTP_COOKIE_CLEARED', { clientIp });
        return res.status(200).json({ ok: true, cleared: true });
    }

    if (operation === 'logout_user' || rawAction === 'logout_user') {
        try {
            res.setHeader('Set-Cookie', buildClearUserOtpCookieHeader(req));
        } catch {
            res.setHeader('Set-Cookie', 'nodal_user_otp=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
        }
        logSecurityEvent('USER_OTP_COOKIE_CLEARED', { clientIp });
        return res.status(200).json({ ok: true, cleared: true });
    }

    const isAdminLoginAction = rawAction === 'admin_login';
    let decoded;
    try {
        decoded = isAdminLoginAction
            ? await requireAdmin(req, env)
            : await requireAuth(req, env, { checkRevoked: true });
    } catch (authError) {
        return res.status(authError?.status || 401).json({
            error: authError?.message || 'Authentication required.'
        });
    }
    const uid = decoded.uid;

    if (operation === 'send' || operation === 'request') {
        const action = String(body.action || '').trim();
        if (!isValidOtpAction(action)) {
            return res.status(400).json({
                error: `Invalid action. Must be one of: ${OTP_ALLOWED_ACTIONS.join(', ')}.`
            });
        }

        const tokenEmail = decoded.email ? normalizeEmail(decoded.email) : '';
        const suppliedEmail = body.email ? normalizeEmail(body.email) : '';
        let email;
        if (action === 'change_email') {
            email = suppliedEmail;
        } else {
            if (!tokenEmail) {
                return res.status(403).json({ error: 'Authenticated account does not have an email address.' });
            }
            if (suppliedEmail && suppliedEmail !== tokenEmail) {
                return res.status(403).json({ error: 'Email does not match authenticated account.' });
            }
            email = tokenEmail;
        }

        if (!isValidEmail(email)) {
            return res.status(400).json({ error: 'Please provide a valid email address.' });
        }

        const botCheck = await verifyBotProtection(req, body, { env });
        if (!botCheck.allowed) {
            return res.status(botCheck.status || 403).json({
                ok: false,
                code: botCheck.code,
                error: botCheck.error
            });
        }

        const ipKey = `otp:send:ip:${clientIp}`;
        const ipLimit = await checkDistributedRateLimit(ipKey, SEND_IP_MAX, SEND_IP_WINDOW_MS, { env });
        if (!ipLimit.allowed) {
            logSecurityEvent('OTP_SEND_RATE_LIMITED_IP', { clientIp, action });
            return sendRateLimited(
                res,
                ipLimit.retryAfterSeconds,
                'Too many verification code requests from this IP. Please try again later.'
            );
        }

        const emailKey = `otp:send:email:${email}`;
        const emailLimit = await checkDistributedRateLimit(emailKey, SEND_EMAIL_MAX, SEND_EMAIL_WINDOW_MS, { env });
        if (!emailLimit.allowed) {
            rollbackRateLimit(ipKey);
            logSecurityEvent('OTP_SEND_RATE_LIMITED_EMAIL', { clientIp, email, action });
            return sendRateLimited(
                res,
                emailLimit.retryAfterSeconds,
                'Too many verification code requests for this email. Please try again later.'
            );
        }

        const cooldownKey = `otp:send:cooldown:${email}:${action}`;
        const cooldownLimit = await checkDistributedRateLimit(cooldownKey, SEND_COOLDOWN_MAX, SEND_COOLDOWN_WINDOW_MS, { env });
        if (!cooldownLimit.allowed) {
            rollbackRateLimit(ipKey);
            rollbackRateLimit(emailKey);
            return sendRateLimited(
                res,
                cooldownLimit.retryAfterSeconds,
                `Please wait ${cooldownLimit.retryAfterSeconds}s before requesting another verification code.`
            );
        }

        try {
            const result = await createAndSendOtpChallenge(
                { email, action, uid, ip: clientIp },
                env
            );
            logSecurityEvent('OTP_SENT', {
                clientIp,
                email,
                action,
                challengeId: result.challengeId,
                uid: uid || null
            });
            return res.status(200).json({
                ok: true,
                challengeId: result.challengeId,
                email: result.email,
                action: result.action,
                expiresAt: result.expiresAt,
                expiresInSeconds: result.expiresInSeconds
            });
        } catch (err) {
            rollbackRateLimit(ipKey);
            rollbackRateLimit(emailKey);
            rollbackRateLimit(cooldownKey);
            logSecurityEvent('OTP_SEND_ERROR', {
                clientIp,
                email,
                action,
                message: err?.message || String(err)
            });
            const status = err?.status || 500;
            if (isResendEmailErrorCode(err?.code)) {
                if (err.retryAfterSeconds) {
                    res.setHeader('Retry-After', String(err.retryAfterSeconds));
                }
                return res.status(status).json(buildEmailErrorResponsePayload(err));
            }
            if (status === 503 || err?.code === 'SERVER_NOT_CONFIGURED') {
                return res.status(503).json({
                    ok: false,
                    error: 'Verification service is temporarily unavailable.',
                    code: 'SERVER_NOT_CONFIGURED'
                });
            }
            return res.status(status).json({
                ok: false,
                error: status >= 500
                    ? 'Failed to send verification code.'
                    : (err?.message || 'Failed to send verification code.')
            });
        }
    }

    if (operation === 'verify') {
        const challengeId = String(body.challengeId || '').trim();
        const action = String(body.action || '').trim();
        const code = String(body.code || '').trim();

        if (!challengeId || !/^[a-zA-Z0-9-]{8,128}$/.test(challengeId)) {
            return res.status(400).json({ error: 'Invalid challengeId.' });
        }
        if (!isValidOtpAction(action)) {
            return res.status(400).json({
                error: `Invalid action. Must be one of: ${OTP_ALLOWED_ACTIONS.join(', ')}.`
            });
        }
        if (!isValidOtpCode(code)) {
            return res.status(400).json({ error: 'Verification code must be a 6-digit number.' });
        }

        const tokenEmail = decoded.email ? normalizeEmail(decoded.email) : '';
        const suppliedEmail = body.email ? normalizeEmail(body.email) : null;
        let email = suppliedEmail;
        if (action !== 'change_email') {
            if (!tokenEmail) {
                return res.status(403).json({ error: 'Authenticated account does not have an email address.' });
            }
            if (suppliedEmail !== null && suppliedEmail !== tokenEmail) {
                return res.status(403).json({ error: 'Email does not match authenticated account.' });
            }
            email = tokenEmail;
        } else if (email !== null && !isValidEmail(email)) {
            return res.status(400).json({ error: 'Invalid email address.' });
        }

        const botCheck = await verifyBotProtection(req, body, { env });
        if (!botCheck.allowed) {
            return res.status(botCheck.status || 403).json({
                ok: false,
                code: botCheck.code,
                error: botCheck.error
            });
        }

        const ipKey = `otp:verify:ip:${clientIp}`;
        const ipLimit = await checkDistributedRateLimit(ipKey, VERIFY_IP_MAX, VERIFY_IP_WINDOW_MS, { env });
        if (!ipLimit.allowed) {
            logSecurityEvent('OTP_VERIFY_RATE_LIMITED_IP', { clientIp, challengeId, action });
            return sendRateLimited(
                res,
                ipLimit.retryAfterSeconds,
                'Too many verification attempts from this IP. Please try again later.'
            );
        }

        const challengeKey = `otp:verify:challenge:${challengeId}`;
        const challengeLimit = await checkDistributedRateLimit(challengeKey, VERIFY_CHALLENGE_MAX, VERIFY_CHALLENGE_WINDOW_MS, { env });
        if (!challengeLimit.allowed) {
            logSecurityEvent('OTP_VERIFY_RATE_LIMITED_CHALLENGE', { clientIp, challengeId, action });
            return sendRateLimited(
                res,
                challengeLimit.retryAfterSeconds,
                'Too many verification attempts for this challenge. Please request a new code.'
            );
        }

        if (email) {
            const emailKey = `otp:verify:email:${email}`;
            const emailLimit = await checkDistributedRateLimit(emailKey, VERIFY_EMAIL_MAX, VERIFY_EMAIL_WINDOW_MS, { env });
            if (!emailLimit.allowed) {
                logSecurityEvent('OTP_VERIFY_RATE_LIMITED_EMAIL', { clientIp, email, action });
                return sendRateLimited(
                    res,
                    emailLimit.retryAfterSeconds,
                    'Too many verification attempts for this email. Please try again later.'
                );
            }
        }

        try {
            const result = await verifyOtpChallenge(
                { challengeId, email, action, code, uid },
                env
            );

            if (!result.ok) {
                logSecurityEvent('OTP_VERIFY_FAILED', {
                    clientIp,
                    challengeId,
                    action,
                    email: email || null,
                    reason: result.securityReason || result.error,
                    remainingAttempts: result.remainingAttempts
                });
                return res.status(result.status || 400).json({
                    ok: false,
                    error: result.error,
                    ...(result.code ? { code: result.code } : {}),
                    ...(result.remainingAttempts !== undefined
                        ? { remainingAttempts: result.remainingAttempts }
                        : {})
                });
            }

            let userOtpVerified = false;
            if (result.action === 'admin_login') {
                const authTime = Number(decoded.auth_time || 0);
                if (!Number.isFinite(authTime) || authTime <= 0) {
                    return res.status(401).json({
                        error: 'Invalid Firebase authentication timestamp for admin session.'
                    });
                }
                const adminCookieToken = await createAdminOtpSessionToken(
                    { uid: decoded.uid, authTime },
                    env
                );
                res.setHeader('Set-Cookie', buildAdminOtpCookieHeader(adminCookieToken, req));
            } else if (decoded?.uid && decoded.role !== 'admin') {
                const authTime = Number(decoded.auth_time || 0);
                if (Number.isFinite(authTime) && authTime > 0) {
                    const userCookieToken = await createUserOtpSessionToken(
                        { uid: decoded.uid, authTime },
                        env
                    );
                    res.setHeader('Set-Cookie', buildUserOtpCookieHeader(userCookieToken, req));
                    userOtpVerified = true;
                }
            }

            logSecurityEvent('OTP_VERIFY_SUCCESS', {
                clientIp,
                challengeId: result.challengeId,
                action: result.action,
                email: result.email,
                uid: uid || null
            });

            return res.status(200).json({
                ok: true,
                challengeId: result.challengeId,
                email: result.email,
                action: result.action,
                ...(result.action === 'admin_login' ? { adminOtpVerified: true } : {}),
                ...(userOtpVerified ? { userOtpVerified: true } : {}),
                verificationToken: result.verificationToken,
                expiresInSeconds: result.expiresInSeconds
            });
        } catch (err) {
            logSecurityEvent('OTP_VERIFY_ERROR', {
                clientIp,
                challengeId,
                action,
                message: err?.message || String(err)
            });
            const status = err?.status || 500;
            if (status === 503 || err?.code === 'SERVER_NOT_CONFIGURED') {
                return res.status(503).json({
                    error: 'Verification service is temporarily unavailable.',
                    code: 'SERVER_NOT_CONFIGURED'
                });
            }
            return res.status(status).json({
                error: status >= 500
                    ? 'Failed to verify code.'
                    : (err?.message || 'Failed to verify code.')
            });
        }
    }

    return res.status(400).json({
        error: 'Invalid OTP operation. Expected "send" or "verify".'
    });
}
