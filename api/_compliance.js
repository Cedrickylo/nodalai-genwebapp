// api/_compliance.js
// Option A COPPA & Minor Protection compliance helpers for Cloudflare Workers.
// Zero Node-only dependencies; uses Web Crypto + Firebase REST helpers + centralized Resend helper.

import {
    deleteFirestoreDoc as defaultDeleteFirestoreDoc,
    deleteFirestoreSubcollection as defaultDeleteFirestoreSubcollection,
    getAuthUser as defaultGetAuthUser,
    getFirestoreDoc as defaultGetFirestoreDoc,
    setCustomUserClaims as defaultSetCustomUserClaims
} from './_firebaseServer.js';
import {
    constantTimeEqual,
    escapeHtml,
    generateDeletionToken,
    hashTokenSha256,
    isValidEmail,
    resolveAppOrigin,
    sanitizePlainText,
    sendResendEmail
} from './_accountDeletion.js';

export const PENDING_GUARDIAN_CONSENTS_COLLECTION = 'pendingGuardianConsents';
export const COMPLIANCE_SUBCOLLECTION = 'compliance';
export const AGE_DOC_ID = 'age';
export const CONSENT_VERSION = 1;
export const GUARDIAN_CONSENT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const GUEST_COMPLIANCE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds
export const MIN_BIRTH_YEAR = 1900;
export const VALID_TOKEN_REGEX = /^[A-Za-z0-9_-]{20,128}$/;

export {
    constantTimeEqual,
    generateDeletionToken as generateComplianceToken,
    hashTokenSha256,
    isValidEmail,
    resolveAppOrigin,
    sanitizePlainText,
    sendResendEmail
};

export function ageDocPath(uid) {
    return `users/${uid}/${COMPLIANCE_SUBCOLLECTION}/${AGE_DOC_ID}`;
}

export function pendingGuardianConsentDocPath(uid) {
    return `${PENDING_GUARDIAN_CONSENTS_COLLECTION}/${uid}`;
}

export function isAnonymousDecodedToken(decoded) {
    if (!decoded || typeof decoded !== 'object') return false;
    const provider = String(decoded?.firebase?.sign_in_provider || '').toLowerCase();
    return provider === 'anonymous' || Boolean(decoded?.isAnonymous);
}

/**
 * Returns true only when the decoded Firebase token has valid age verification
 * for its current account type. Guest-only self-attestation (`minor_guest_consented`)
 * is rejected once an account has been upgraded to a non-anonymous identity.
 */
export function isEffectiveAgeVerified(decoded) {
    if (!decoded || typeof decoded !== 'object') return false;
    if (decoded.ageVerified !== true) return false;
    if (decoded.ageBracket === 'minor_guest_consented' && !isAnonymousDecodedToken(decoded)) {
        return false;
    }
    return true;
}

/**
 * Validates birthMonth/birthYear and calculates exact UTC age strictly in-memory.
 * Data Minimization: birthMonth is NEVER returned, stored, or logged.
 */
export function evaluateBirthDateUtc(birthMonthRaw, birthYearRaw, nowMs = Date.now()) {
    if (
        birthMonthRaw === null ||
        birthMonthRaw === undefined ||
        birthMonthRaw === '' ||
        typeof birthMonthRaw === 'boolean' ||
        birthYearRaw === null ||
        birthYearRaw === undefined ||
        birthYearRaw === '' ||
        typeof birthYearRaw === 'boolean'
    ) {
        return { valid: false, error: 'Please provide a valid birth month and year.' };
    }

    const birthMonth = typeof birthMonthRaw === 'number' ? birthMonthRaw : Number(birthMonthRaw);
    const birthYear = typeof birthYearRaw === 'number' ? birthYearRaw : Number(birthYearRaw);

    const now = new Date(nowMs);
    const currentYear = now.getUTCFullYear();
    const currentMonth = now.getUTCMonth() + 1; // 1..12

    if (
        !Number.isInteger(birthMonth) ||
        birthMonth < 1 ||
        birthMonth > 12 ||
        !Number.isInteger(birthYear) ||
        birthYear < MIN_BIRTH_YEAR ||
        birthYear > currentYear ||
        (birthYear === currentYear && birthMonth > currentMonth)
    ) {
        return { valid: false, error: 'Please provide a valid birth month and year.' };
    }

    let age = currentYear - birthYear;
    if (currentMonth < birthMonth) {
        age -= 1;
    }

    return { valid: true, age, birthYear };
}

export function maskEmail(email) {
    const normalized = String(email || '').trim().toLowerCase();
    const atIdx = normalized.indexOf('@');
    if (atIdx <= 0) return '***';
    const local = normalized.slice(0, atIdx);
    const domain = normalized.slice(atIdx + 1);
    const visible = local.slice(0, 1);
    return `${visible}***@${domain}`;
}

export function parseCustomAttributes(raw) {
    if (!raw) return {};
    if (typeof raw === 'object' && !Array.isArray(raw)) return { ...raw };
    if (typeof raw === 'string') {
        try {
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...parsed } : {};
        } catch {
            return {};
        }
    }
    return {};
}

/**
 * Merges compliance claims into existing Firebase Auth custom claims
 * via Identity Toolkit REST API without wiping admin/role/plan/tier claims.
 */
export async function mergeCustomUserClaims(uid, patchClaims, env = null, deps = {}) {
    const getAuthUserFn = deps.getAuthUser || defaultGetAuthUser;
    const setCustomUserClaimsFn = deps.setCustomUserClaims || defaultSetCustomUserClaims;

    const authUser = await getAuthUserFn(uid, env);
    if (!authUser) {
        const err = new Error('Auth user not found while updating compliance claims.');
        err.status = 404;
        throw err;
    }
    const existing = parseCustomAttributes(authUser.customAttributes);
    const merged = { ...existing, ...(patchClaims || {}) };
    await setCustomUserClaimsFn(uid, merged, env);
    return merged;
}

/**
 * Deletes users/{uid}/compliance/age, users/{uid}/guestActivity, and pendingGuardianConsents/{uid}.
 */
export async function deleteUserComplianceRecords(uid, env = null, deps = {}) {
    const cleanUid = String(uid || '').trim();
    if (!cleanUid) return { ok: true, deletedGuestActivity: 0 };

    const deleteFirestoreDocFn = deps.deleteFirestoreDoc || defaultDeleteFirestoreDoc;
    const deleteFirestoreSubcollectionFn = deps.deleteFirestoreSubcollection || defaultDeleteFirestoreSubcollection;

    const [, , guestActivityRes] = await Promise.all([
        deleteFirestoreDocFn(ageDocPath(cleanUid), env).catch(() => null),
        deleteFirestoreDocFn(pendingGuardianConsentDocPath(cleanUid), env).catch(() => null),
        deleteFirestoreSubcollectionFn(`users/${cleanUid}/guestActivity`, env).catch(() => ({ deletedCount: 0 }))
    ]);

    return { ok: true, deletedGuestActivity: Number(guestActivityRes?.deletedCount) || 0 };
}

export function buildGuardianApprovalEmail({ guardianName, minorDisplayName, approvalUrl, expiresAt }) {
    const safeGuardianText = sanitizePlainText(guardianName || 'Parent or Guardian', 100);
    const safeGuardianHtml = escapeHtml(guardianName || 'Parent or Guardian');
    const safeMinorText = sanitizePlainText(minorDisplayName || 'a student', 100);
    const safeMinorHtml = escapeHtml(minorDisplayName || 'a student');
    const formattedExpiry = new Date(Number(expiresAt) || Date.now()).toUTCString();
    const safeExpiryHtml = escapeHtml(formattedExpiry);

    const subject = 'Parent/Guardian Approval Needed for a Nodal AI Account';
    const text = [
        `Hi ${safeGuardianText},`,
        '',
        `${safeMinorText} requested to create or use a Nodal AI account and listed you as their parent or legal guardian.`,
        '',
        'Please review this request and choose Approve or Decline using the link below (expires in 7 days):',
        approvalUrl,
        '',
        `Link expires: ${formattedExpiry}`,
        '',
        'Opening the link will not automatically approve the account. If you did not expect this email, you can ignore it or decline the request.'
    ].join('\n');

    const html = `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #111827; line-height: 1.5;">
  <h2 style="margin: 0 0 12px; font-size: 20px; font-weight: 700;">Parent/Guardian Approval Request</h2>
  <p style="margin: 0 0 12px; font-size: 14px; color: #374151;">Hi ${safeGuardianHtml},</p>
  <p style="margin: 0 0 12px; font-size: 14px; color: #374151;">
    <strong>${safeMinorHtml}</strong> requested permission to use a Nodal AI account and provided your email address for parent or legal guardian consent.
  </p>
  <p style="margin: 0 0 20px;">
    <a href="${escapeHtml(approvalUrl)}" style="display: inline-block; background: #111827; color: #ffffff; text-decoration: none; font-weight: 600; font-size: 14px; padding: 12px 20px; border-radius: 8px;">
      Review Request
    </a>
  </p>
  <p style="margin: 0 0 12px; font-size: 12px; color: #4b5563;">
    Or copy this link into your browser:<br />
    <span style="word-break: break-all;">${escapeHtml(approvalUrl)}</span>
  </p>
  <p style="margin: 0; font-size: 12px; color: #6b7280;">
    This link expires on ${safeExpiryHtml}. Opening it will not automatically approve the account. If you do not recognize this request, you can ignore this email or decline it.
  </p>
</div>`.trim();

    return { subject, text, html };
}

export async function resolveMinorDisplayName(uid, env = null, deps = {}) {
    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    const getAuthUserFn = deps.getAuthUser || defaultGetAuthUser;
    const [profile, authUser] = await Promise.all([
        getFirestoreDocFn(`users/${uid}`, env).catch(() => null),
        getAuthUserFn(uid, env).catch(() => null)
    ]);
    const raw = profile?.displayName || authUser?.displayName || profile?.username || 'Student';
    return sanitizePlainText(raw, 80) || 'Student';
}

export function buildAgeVerificationRequiredBody(decoded) {
    return {
        ok: false,
        code: 'AGE_VERIFICATION_REQUIRED',
        error: 'Age verification is required before accessing this resource.',
        ageBracket: decoded?.ageBracket || null
    };
}

export function parseJsonBody(rawBody) {
    if (!rawBody) return {};
    if (typeof rawBody === 'string') {
        try {
            const parsed = JSON.parse(rawBody);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
            return {};
        }
    }
    return typeof rawBody === 'object' ? rawBody : {};
}
