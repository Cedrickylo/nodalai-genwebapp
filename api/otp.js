// api/otp.js
// Handles OTP request and verification for security-sensitive operations.
import { applyCors, validateCsrf, getClientIp, checkRateLimit } from './_security.js';
import { getFirestoreDoc, setFirestoreDoc, deleteFirestoreDoc, patchFirestoreDoc } from './_firebaseServer.js';
import { generateOtpCode, hashOtp, sendOtpEmail, OTP_EXPIRY_MS, MAX_VERIFICATION_ATTEMPTS } from './_otp.js';

export default async function handleOtp(req, res) {
    const corsAllowed = applyCors(req, res);
    if (!corsAllowed) {
        return res.status(403).json({ error: 'Forbidden: Origin not permitted.' });
    }

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method Not Allowed' });
    }

    if (!validateCsrf(req)) {
        return res.status(403).json({ error: 'Forbidden: Missing CSRF header.' });
    }

    const clientIp = getClientIp(req);
    const body = req.body || {};
    const action = String(body.action || '').trim();

    if (action === 'send-otp') {
        const email = String(body.email || '').trim().toLowerCase();
        const securityAction = String(body.securityAction || 'login').trim();

        if (!email || !email.includes('@')) {
            return res.status(400).json({ error: 'Valid email address required.' });
        }

        // Rate limit by IP and email
        const ipRate = checkRateLimit(`otp_send_ip_${clientIp}`, 5, 15 * 60 * 1000);
        if (!ipRate.allowed) {
            res.setHeader('Retry-After', String(ipRate.retryAfterSeconds));
            return res.status(429).json({ error: 'Too many OTP requests. Please wait a few minutes.' });
        }

        const emailRate = checkRateLimit(`otp_send_email_${email}`, 3, 15 * 60 * 1000);
        if (!emailRate.allowed) {
            res.setHeader('Retry-After', String(emailRate.retryAfterSeconds));
            return res.status(429).json({ error: 'Too many verification emails sent to this address. Please wait.' });
        }

        const code = generateOtpCode();
        const codeHash = hashOtp(code);
        const challengeId = Buffer.from(`${email}_${securityAction}`).toString('hex');
        const now = Date.now();

        await setFirestoreDoc(`otp_challenges/${challengeId}`, {
            email,
            securityAction,
            codeHash,
            createdAtMs: now,
            expiresAtMs: now + OTP_EXPIRY_MS,
            attemptsLeft: MAX_VERIFICATION_ATTEMPTS
        });

        try {
            await sendOtpEmail({ toEmail: email, code, action: securityAction });
            return res.status(200).json({
                ok: true,
                message: 'Verification code sent.',
                expiresInSeconds: Math.floor(OTP_EXPIRY_MS / 1000)
            });
        } catch (err) {
            console.error('[OTP] Dispatch error:', err);
            return res.status(502).json({ error: 'Failed to send verification email. Please try again later.' });
        }
    }

    if (action === 'verify-otp') {
        const email = String(body.email || '').trim().toLowerCase();
        const securityAction = String(body.securityAction || 'login').trim();
        const code = String(body.code || '').trim();

        if (!email || !code) {
            return res.status(400).json({ error: 'Email and verification code are required.' });
        }

        const challengeId = Buffer.from(`${email}_${securityAction}`).toString('hex');
        const challenge = await getFirestoreDoc(`otp_challenges/${challengeId}`);

        if (!challenge) {
            return res.status(400).json({ error: 'No active verification challenge found. Please request a new code.' });
        }

        const now = Date.now();
        if (challenge.expiresAtMs && challenge.expiresAtMs < now) {
            await deleteFirestoreDoc(`otp_challenges/${challengeId}`).catch(() => {});
            return res.status(400).json({ error: 'Verification code has expired. Please request a new one.' });
        }

        if (challenge.attemptsLeft <= 0) {
            await deleteFirestoreDoc(`otp_challenges/${challengeId}`).catch(() => {});
            return res.status(400).json({ error: 'Maximum attempts exceeded. Please request a new verification code.' });
        }

        const computedHash = hashOtp(code);
        if (computedHash !== challenge.codeHash) {
            const nextAttempts = challenge.attemptsLeft - 1;
            if (nextAttempts <= 0) {
                await deleteFirestoreDoc(`otp_challenges/${challengeId}`).catch(() => {});
                return res.status(400).json({ error: 'Incorrect code. Maximum attempts exceeded. Please request a new code.' });
            }
            await patchFirestoreDoc(`otp_challenges/${challengeId}`, { attemptsLeft: nextAttempts }).catch(() => {});
            return res.status(400).json({ error: `Incorrect code. ${nextAttempts} attempts remaining.`, attemptsLeft: nextAttempts });
        }

        // Single-use invalidation
        await deleteFirestoreDoc(`otp_challenges/${challengeId}`).catch(() => {});

        return res.status(200).json({
            ok: true,
            verified: true,
            message: 'Verification successful.'
        });
    }

    return res.status(400).json({ error: 'Unsupported action.' });
}
