// api/_otp.js
// Server-authoritative email OTP generation, hashing, rate-limiting, and verification via Resend.
import crypto from 'node:crypto';
import { getFirestoreDoc, setFirestoreDoc, deleteFirestoreDoc } from './_firebaseServer.js';

export const OTP_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
export const MAX_VERIFICATION_ATTEMPTS = 5;

export function hashOtp(code, secret = process.env.OTP_SECRET || 'default_otp_secret') {
    return crypto.createHmac('sha256', secret).update(String(code).trim()).digest('hex');
}

export function generateOtpCode() {
    return String(crypto.randomInt(100000, 1000000)); // 6-digit code
}

export async function sendOtpEmail({ toEmail, code, action = 'login' }) {
    const apiKey = (process.env.RESEND_API_KEY || '').trim();
    const fromEmail = (process.env.OTP_FROM_EMAIL || 'Nodal AI <nodal@nodal.cedrickylo.cc>').trim();

    if (!apiKey) {
        throw new Error('RESEND_API_KEY is not configured on the server.');
    }

    const actionTitles = {
        login: 'Verification Code for Sign In',
        change_email: 'Verification Code for Email Change',
        change_password: 'Verification Code for Password Change',
        link_provider: 'Verification Code for Linking Account',
        unlink_provider: 'Verification Code for Unlinking Account'
    };

    const subject = actionTitles[action] || 'Your Nodal AI Verification Code';

    const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 32px 24px; background-color: #0f172a; color: #f8fafc; border-radius: 16px; border: 1px solid #1e293b;">
        <div style="text-align: center; margin-bottom: 24px;">
            <h2 style="color: #38bdf8; margin: 0; font-size: 24px;">Nodal AI Security</h2>
            <p style="color: #94a3b8; font-size: 14px; margin-top: 6px;">${subject}</p>
        </div>
        <div style="background-color: #1e293b; border-radius: 12px; padding: 24px; text-align: center; margin: 24px 0;">
            <span style="font-size: 36px; font-weight: 700; letter-spacing: 6px; color: #ffffff; font-family: monospace;">${code}</span>
        </div>
        <p style="color: #cbd5e1; font-size: 14px; line-height: 1.5;">This verification code will expire in <strong>10 minutes</strong>. If you did not initiate this request, you can safely ignore this email.</p>
        <div style="margin-top: 32px; border-top: 1px solid #334155; padding-top: 16px; text-align: center; font-size: 12px; color: #64748b;">
            &copy; ${new Date().getFullYear()} Nodal AI. All rights reserved.
        </div>
    </div>
    `;

    const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            from: fromEmail,
            to: [toEmail],
            subject: `[${code}] ${subject}`,
            html
        })
    });

    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Resend email dispatch failed (${res.status}): ${errText}`);
    }

    return res.json().catch(() => ({ ok: true }));
}
