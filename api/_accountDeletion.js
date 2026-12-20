// api/_accountDeletion.js
// Shared 30-day scheduled account deletion, CSPRNG token hashing, Resend email templates,
// and permanent purge helpers for Nodal AI Cloudflare Workers.

import {
    deleteAuthUser as defaultDeleteAuthUser,
    deleteFirestoreDoc as defaultDeleteFirestoreDoc,
    deleteFirestoreSubcollection as defaultDeleteFirestoreSubcollection,
    deleteUserFirestoreTree as defaultDeleteUserFirestoreTree,
    getAuthUser as defaultGetAuthUser,
    getFirestoreDoc as defaultGetFirestoreDoc,
    isFirebaseServerConfigured as defaultIsFirebaseServerConfigured,
    listFirestoreCollection as defaultListFirestoreCollection,
    patchFirestoreDoc as defaultPatchFirestoreDoc,
    queryFirestoreCollection as defaultQueryFirestoreCollection,
    revokeAuthUserSessions as defaultRevokeAuthUserSessions,
    setFirestoreDoc as defaultSetFirestoreDoc,
    updateAuthUser as defaultUpdateAuthUser,
    writeSystemAuditLog as defaultWriteSystemAuditLog
} from './_firebaseServer.js';
import {
    deleteByPrefix as defaultDeleteR2ByPrefix,
    deleteKey as defaultDeleteR2Key,
    getJson as defaultGetR2Json
} from './_r2Storage.js';
import { decodeFirestoreDocId } from './_quotas.js';
import { sendResendEmail as sendResendEmailShared } from './_resend.js';

export const DELETION_COLLECTION = 'pendingAccountDeletions';
export const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_APP_ORIGIN = 'https://nodal.cedrickylo.cc';
export const DEFAULT_ADMIN_NOTIFY_EMAIL = 'support@nodal.cedrickylo.cc';

const VALID_UID_REGEX = /^[a-zA-Z0-9:_-]{1,128}$/;
const VALID_TOKEN_REGEX = /^[A-Za-z0-9_-]{20,128}$/;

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

export function isValidEmail(email) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized || normalized.length > 254) return false;
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized);
}

export function escapeHtml(value) {
    return String(value ?? '')
        .replace(/[\u0000-\u001F\u007F]/g, '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function sanitizePlainText(value, maxLen = 200) {
    return String(value ?? '')
        .replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ')
        .trim()
        .slice(0, maxLen);
}

function uint8ArrayToBase64Url(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
        bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function uint8ArrayToHex(bytes) {
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
}

/**
 * Generates a unique per-email requestId (UUID v4 when available, else 16-byte hex).
 */
export function generateRequestId() {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
    }
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return uint8ArrayToHex(bytes);
}

/**
 * Generates a 32-byte CSPRNG token encoded as URL-safe base64url.
 */
export function generateDeletionToken() {
    const bytes = new Uint8Array(32);
    globalThis.crypto.getRandomValues(bytes);
    return uint8ArrayToBase64Url(bytes);
}

/**
 * Computes the SHA-256 hex digest of a raw token.
 */
export async function hashTokenSha256(token) {
    const digest = await globalThis.crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(String(token || ''))
    );
    return uint8ArrayToHex(new Uint8Array(digest));
}

/**
 * Constant-time string comparison to avoid timing side channels on token hashes.
 */
export function constantTimeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
        diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }
    return diff === 0;
}

export function resolveAppOrigin(env = null, fallbackOrigin = null) {
    const raw =
        getEnv('APP_ORIGIN', env) ||
        fallbackOrigin ||
        DEFAULT_APP_ORIGIN;
    const trimmed = String(raw || '').trim().replace(/\/+$/, '');
    if (!trimmed) return DEFAULT_APP_ORIGIN;
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    return `https://${trimmed}`;
}

function extractEmailAddress(raw) {
    const str = String(raw || '').trim();
    if (!str) return '';
    const angleMatch = str.match(/<([^>]+)>/);
    const candidate = (angleMatch ? angleMatch[1] : str).trim();
    return isValidEmail(candidate) ? candidate : '';
}

export function getAdminNotificationEmail(env = null) {
    const candidates = [
        getEnv('ADMIN_NOTIFICATION_EMAIL', env),
        getEnv('ADMIN_EMAIL', env),
        getEnv('SUPPORT_EMAIL', env),
        getEnv('CONTACT_EMAIL', env),
        extractEmailAddress(getEnv('OTP_FROM_EMAIL', env)),
        DEFAULT_ADMIN_NOTIFY_EMAIL
    ];
    for (const candidate of candidates) {
        const clean = extractEmailAddress(candidate);
        if (clean) return clean;
    }
    return DEFAULT_ADMIN_NOTIFY_EMAIL;
}

function getResendConfig(env = null) {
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

export async function sendResendEmail({ to, subject, text, html, idempotencyKey = null }, env = null) {
    const normalizedTo = String(to || '').trim().toLowerCase();
    if (!isValidEmail(normalizedTo)) {
        const err = new Error('Valid recipient email is required.');
        err.status = 400;
        err.code = 'EMAIL_INVALID_INPUT';
        throw err;
    }

    return sendResendEmailShared(
        {
            to: normalizedTo,
            subject: sanitizePlainText(subject, 240),
            text: String(text || ''),
            html: String(html || ''),
            idempotencyKey
        },
        env
    );
}

function formatUtcDate(tsMs) {
    const d = new Date(Number(tsMs) || Date.now());
    return `${d.toUTCString()}`;
}

function buildDeletionScheduledEmail({ displayName, email, uid, scheduledDeleteAt, cancelUrl, expediteUrl }) {
    const safeNameText = sanitizePlainText(displayName || email || 'there', 100);
    const safeNameHtml = escapeHtml(displayName || email || 'there');
    const safeEmailHtml = escapeHtml(email);
    const safeUidHtml = escapeHtml(uid);
    const formattedDate = formatUtcDate(scheduledDeleteAt);
    const safeDateHtml = escapeHtml(formattedDate);

    const subject = 'Your account is scheduled for permanent deletion in 30 days';
    const text = [
        `Hi ${safeNameText},`,
        '',
        'Your Nodal AI account has been disabled and scheduled for permanent deletion.',
        `Scheduled permanent deletion date: ${formattedDate}`,
        '',
        'If you did not intend to delete your account or changed your mind, use this link to stop deletion and re-enable your account:',
        cancelUrl,
        '',
        'If you want our team to process permanent deletion sooner than 30 days, use this link to send an expedited deletion request:',
        expediteUrl,
        '',
        `Account: ${sanitizePlainText(email, 180)} (UID: ${sanitizePlainText(uid, 128)})`
    ].join('\n');

    const html = `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #111827; line-height: 1.5;">
  <h2 style="margin: 0 0 12px; font-size: 20px; font-weight: 700;">Account Deletion Scheduled (30 Days)</h2>
  <p style="margin: 0 0 12px; font-size: 14px; color: #374151;">Hi ${safeNameHtml},</p>
  <p style="margin: 0 0 12px; font-size: 14px; color: #374151;">
    Your Nodal AI account (<strong>${safeEmailHtml}</strong>, UID: <code>${safeUidHtml}</code>) has been <strong>disabled immediately</strong> and will be permanently deleted in <strong>30 days</strong> on:
  </p>
  <div style="background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 12px 16px; margin: 16px 0; font-size: 14px; color: #991b1b; font-weight: 600;">
    ${safeDateHtml}
  </div>
  <p style="margin: 0 0 16px; font-size: 14px; color: #374151;">
    Changed your mind? Click below to stop the deletion countdown and re-enable your account right away:
  </p>
  <p style="margin: 0 0 20px;">
    <a href="${escapeHtml(cancelUrl)}" style="display: inline-block; background: #111827; color: #ffffff; text-decoration: none; font-weight: 600; font-size: 14px; padding: 12px 20px; border-radius: 8px;">
      Stop Deletion &amp; Re-Enable Account
    </a>
  </p>
  <p style="margin: 0 0 12px; font-size: 13px; color: #4b5563;">
    Need your data erased sooner? You can request an expedited deletion review by our team:
  </p>
  <p style="margin: 0 0 20px;">
    <a href="${escapeHtml(expediteUrl)}" style="display: inline-block; background: #dc2626; color: #ffffff; text-decoration: none; font-weight: 600; font-size: 13px; padding: 10px 16px; border-radius: 8px;">
      Speed Up Deletion (Send Expedited Request)
    </a>
  </p>
  <p style="margin: 0; font-size: 12px; color: #6b7280;">
    If no action is taken, your profile, quizzes, takes, live reports, and stored assets will be permanently purged after ${safeDateHtml}.
  </p>
</div>`.trim();

    return { subject, text, html };
}

function buildDeletionCancelledEmail({ displayName, email }) {
    const safeNameText = sanitizePlainText(displayName || email || 'there', 100);
    const safeNameHtml = escapeHtml(displayName || email || 'there');
    const safeEmailHtml = escapeHtml(email);
    const subject = 'Account Deletion Cancelled — Your Nodal AI account is active again';
    const text = [
        `Hi ${safeNameText},`,
        '',
        'Your scheduled Nodal AI account deletion has been cancelled and your account is active again.',
        'You can now sign in normally.'
    ].join('\n');
    const html = `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; color: #111827; line-height: 1.5;">
  <h2 style="margin: 0 0 12px; font-size: 20px; font-weight: 700;">Account Deletion Cancelled</h2>
  <p style="margin: 0 0 12px; font-size: 14px; color: #374151;">Hi ${safeNameHtml},</p>
  <p style="margin: 0 0 12px; font-size: 14px; color: #374151;">
    Your scheduled account deletion for <strong>${safeEmailHtml}</strong> has been cancelled. Your Nodal AI account is active again and ready to use.
  </p>
</div>`.trim();
    return { subject, text, html };
}

function buildExpediteAdminNotificationEmail({ uid, email, displayName, scheduledDeleteAt, adminPendingUrl }) {
    const safeUid = sanitizePlainText(uid, 128);
    const safeEmail = sanitizePlainText(email, 180);
    const safeName = sanitizePlainText(displayName || '', 100);
    const formattedDate = formatUtcDate(scheduledDeleteAt);
    const subject = `Expedited Account Deletion Request: ${safeEmail || safeUid}`;
    const text = [
        'A user requested expedited permanent deletion of their Nodal AI account.',
        '',
        `UID: ${safeUid}`,
        `Email: ${safeEmail || '(unknown)'}`,
        ...(safeName ? [`Display Name: ${safeName}`] : []),
        `Originally Scheduled Deletion: ${formattedDate}`,
        '',
        `Review in Admin Pending Deletions: ${adminPendingUrl}`
    ].join('\n');
    const html = `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 540px; margin: 0 auto; padding: 24px; color: #111827; line-height: 1.5;">
  <h2 style="margin: 0 0 12px; font-size: 18px; font-weight: 700;">Expedited Account Deletion Requested</h2>
  <p style="margin: 0 0 12px; font-size: 14px; color: #374151;">
    A user has requested immediate/expedited deletion of their scheduled Nodal AI account:
  </p>
  <ul style="margin: 0 0 16px; padding-left: 20px; font-size: 14px; color: #111827;">
    <li><strong>UID:</strong> <code>${escapeHtml(uid)}</code></li>
    <li><strong>Email:</strong> ${escapeHtml(email || '(unknown)')}</li>
    ${displayName ? `<li><strong>Display Name:</strong> ${escapeHtml(displayName)}</li>` : ''}
    <li><strong>Originally Scheduled:</strong> ${escapeHtml(formattedDate)}</li>
  </ul>
  <p style="margin: 0;">
    <a href="${escapeHtml(adminPendingUrl)}" style="display: inline-block; background: #111827; color: #ffffff; text-decoration: none; font-weight: 600; font-size: 14px; padding: 10px 18px; border-radius: 8px;">
      Open Admin Pending Deletions
    </a>
  </p>
</div>`.trim();
    return { subject, text, html };
}

function buildFinalDeletionCompletedEmail({ displayName, email }) {
    const safeNameText = sanitizePlainText(displayName || email || 'there', 100);
    const safeNameHtml = escapeHtml(displayName || email || 'there');
    const safeEmailHtml = escapeHtml(email);
    const subject = 'Your Nodal AI Account Has Been Permanently Deleted';
    const text = [
        `Hi ${safeNameText},`,
        '',
        'Your Nodal AI account and associated cloud data have been permanently deleted.',
        'Thank you for using Nodal AI.'
    ].join('\n');
    const html = `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; color: #111827; line-height: 1.5;">
  <h2 style="margin: 0 0 12px; font-size: 20px; font-weight: 700;">Account Permanently Deleted</h2>
  <p style="margin: 0 0 12px; font-size: 14px; color: #374151;">Hi ${safeNameHtml},</p>
  <p style="margin: 0 0 12px; font-size: 14px; color: #374151;">
    Your Nodal AI account (<strong>${safeEmailHtml}</strong>) and all associated cloud data have been permanently deleted.
  </p>
</div>`.trim();
    return { subject, text, html };
}

async function purgeOwnedLiveReportR2Objects(uid, { listFirestoreCollection, getR2Json, deleteR2Key, r2Context, env }) {
    let pageToken = '';
    const CONCURRENCY = 6;
    do {
        const page = await listFirestoreCollection(
            `users/${uid}/liveReports`,
            { pageSize: 100, pageToken },
            env
        ).catch(() => ({ docs: [], nextPageToken: null }));

        const candidates = [];
        for (const doc of page.docs || []) {
            const sessionId = doc?.sessionId || decodeFirestoreDocId(doc?._id || '');
            const r2Key = typeof doc?.r2Key === 'string' && doc.r2Key.startsWith('stats/live/')
                ? doc.r2Key
                : (sessionId ? `stats/live/${encodeURIComponent(String(sessionId))}.json` : null);
            if (r2Key) candidates.push(r2Key);
        }

        for (let i = 0; i < candidates.length; i += CONCURRENCY) {
            const batch = candidates.slice(i, i + CONCURRENCY);
            await Promise.all(batch.map(async (r2Key) => {
                const stored = await getR2Json(r2Key, r2Context).catch(() => null);
                if (stored && (!stored.hostUid || String(stored.hostUid) === String(uid))) {
                    await deleteR2Key(r2Key, r2Context).catch(() => null);
                }
            }));
        }
        pageToken = page.nextPageToken || '';
    } while (pageToken);
}

/**
 * Step 1: Shared Permanent Purge Helper.
 * Purges all Firestore user docs (profile, quizzes, takes, meta, liveReports, liveJoinedHistory,
 * username reservation, and pendingAccountDeletions/{uid}), R2 objects under QUIZ_R2_BUCKET,
 * the Firebase Auth user record, and writes an immutable audit log entry.
 */
export async function permanentlyDeleteUserAccount(env, uid, opts = {}) {
    const cleanUid = String(uid || '').trim();
    if (!VALID_UID_REGEX.test(cleanUid)) {
        const err = new Error('Valid uid is required for permanent account deletion.');
        err.status = 400;
        throw err;
    }

    const deps = opts.deps || {};
    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    const listFirestoreCollectionFn = deps.listFirestoreCollection || defaultListFirestoreCollection;
    const deleteFirestoreDocFn = deps.deleteFirestoreDoc || defaultDeleteFirestoreDoc;
    const deleteFirestoreSubcollectionFn = deps.deleteFirestoreSubcollection || defaultDeleteFirestoreSubcollection;
    const deleteUserFirestoreTreeFn = deps.deleteUserFirestoreTree || defaultDeleteUserFirestoreTree;
    const deleteAuthUserFn = deps.deleteAuthUser || defaultDeleteAuthUser;
    const deleteR2ByPrefixFn = deps.deleteR2ByPrefix || defaultDeleteR2ByPrefix;
    const deleteR2KeyFn = deps.deleteR2Key || defaultDeleteR2Key;
    const getR2JsonFn = deps.getR2Json || defaultGetR2Json;
    const writeSystemAuditLogFn = deps.writeSystemAuditLog || defaultWriteSystemAuditLog;

    const r2Context = opts.r2Bucket || opts.r2Context || deps.r2Bucket || env || (typeof process !== 'undefined' ? process.env : {});

    const [userDoc, pendingDoc] = await Promise.all([
        getFirestoreDocFn(`users/${cleanUid}`, env).catch(() => null),
        getFirestoreDocFn(`${DELETION_COLLECTION}/${cleanUid}`, env).catch(() => null)
    ]);

    const knownUsername = opts.knownUsername !== undefined ? opts.knownUsername : (userDoc?.username ?? null);
    const resolvedEmail = opts.email || pendingDoc?.email || userDoc?.email || null;
    const resolvedDisplayName = opts.displayName || pendingDoc?.displayName || userDoc?.displayName || null;

    // Purge any hosted live stats R2 objects owned by uid before deleting the liveReports subcollection
    await purgeOwnedLiveReportR2Objects(cleanUid, {
        listFirestoreCollection: listFirestoreCollectionFn,
        getR2Json: getR2JsonFn,
        deleteR2Key: deleteR2KeyFn,
        r2Context,
        env
    }).catch(() => null);

    const [treeRes] = await Promise.all([
        deleteUserFirestoreTreeFn(cleanUid, knownUsername, env),
        deleteR2ByPrefixFn(`users/${encodeURIComponent(cleanUid)}/`, r2Context).catch(() => null),
        deleteR2ByPrefixFn(`stats/quiz/${encodeURIComponent(cleanUid)}/`, r2Context).catch(() => null)
    ]);

    await deleteFirestoreDocFn(`${DELETION_COLLECTION}/${cleanUid}`, env).catch(() => null);
    await deleteFirestoreDocFn(`users/${cleanUid}/compliance/age`, env).catch(() => null);
    await deleteFirestoreDocFn(`pendingGuardianConsents/${cleanUid}`, env).catch(() => null);
    await deleteFirestoreSubcollectionFn(`users/${cleanUid}/guestActivity`, env).catch(() => null);

    try {
        await deleteAuthUserFn(cleanUid, env);
    } catch (delAuthErr) {
        const msg = String(delAuthErr?.message || '');
        if (!msg.includes('USER_NOT_FOUND') && !msg.includes('404')) {
            throw delAuthErr;
        }
    }

    const reason = opts.reason === 'cron_30d_expired' ? 'cron_30d_expired' : 'admin_expedited';
    const actorUid = opts.actorUid || (reason === 'cron_30d_expired' ? 'system_cron' : null);
    const deletedSubdocs = Number(treeRes?.deletedSubdocs) || 0;
    const releasedUsername = treeRes?.deletedUsername || null;

    if (!opts.skipAuditLog) {
        await writeSystemAuditLogFn(
            {
                category: reason === 'admin_expedited' ? 'admin' : 'account',
                action: 'account_permanently_deleted',
                severity: 'critical',
                actorType: reason === 'cron_30d_expired' ? 'system' : 'admin',
                actorUid,
                actorEmail: opts.actorEmail || null,
                targetUid: cleanUid,
                targetId: cleanUid,
                summary: `Permanently deleted user account ${resolvedEmail || cleanUid} (${reason})`,
                details: {
                    uid: cleanUid,
                    reason,
                    actorUid,
                    email: resolvedEmail,
                    deletedSubdocs,
                    releasedUsername
                },
                source: 'server'
            },
            env
        ).catch(() => null);
    }

    return {
        ok: true,
        uid: cleanUid,
        reason,
        actorUid,
        email: resolvedEmail,
        displayName: resolvedDisplayName,
        deletedSubdocs,
        releasedUsername
    };
}

/**
 * Step 2: Schedule 30-day account deletion, disable Auth immediately, revoke sessions,
 * store SHA-256 hashed tokens in pendingAccountDeletions/{uid}, flag users/{uid},
 * and email cancel/expedite links via Resend.
 */
export async function requestAccountDeletion(env, uid, opts = {}) {
    const cleanUid = String(uid || '').trim();
    if (!VALID_UID_REGEX.test(cleanUid)) {
        const err = new Error('Valid user UID is required.');
        err.status = 400;
        throw err;
    }

    const deps = opts.deps || {};
    const getAuthUserFn = deps.getAuthUser || defaultGetAuthUser;
    const updateAuthUserFn = deps.updateAuthUser || defaultUpdateAuthUser;
    const revokeAuthUserSessionsFn = deps.revokeAuthUserSessions || defaultRevokeAuthUserSessions;
    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    const setFirestoreDocFn = deps.setFirestoreDoc || defaultSetFirestoreDoc;
    const patchFirestoreDocFn = deps.patchFirestoreDoc || defaultPatchFirestoreDoc;
    const deleteFirestoreDocFn = deps.deleteFirestoreDoc || defaultDeleteFirestoreDoc;
    const writeSystemAuditLogFn = deps.writeSystemAuditLog || defaultWriteSystemAuditLog;
    const sendEmailFn = deps.sendResendEmail || sendResendEmail;

    const [authUser, userDoc] = await Promise.all([
        getAuthUserFn(cleanUid, env).catch(() => null),
        getFirestoreDocFn(`users/${cleanUid}`, env).catch(() => null)
    ]);

    // Use verified Firebase Auth email only — never fall back to user-editable Firestore profile email
    const email = String(opts.email || authUser?.email || '').trim();
    if (!isValidEmail(email)) {
        const err = new Error('A valid account email address is required to schedule deletion.');
        err.status = 400;
        throw err;
    }

    const displayName = String(
        opts.displayName || userDoc?.displayName || authUser?.displayName || userDoc?.username || ''
    ).trim();

    const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    const scheduledDeleteAt = now + THIRTY_DAYS_MS;

    const requestId = generateRequestId();
    const cancelToken = generateDeletionToken();
    const expediteToken = generateDeletionToken();
    const [cancelTokenHash, expediteTokenHash] = await Promise.all([
        hashTokenSha256(cancelToken),
        hashTokenSha256(expediteToken)
    ]);

    // Immediately disable account and revoke active refresh tokens
    await updateAuthUserFn(cleanUid, { disableUser: true }, env);
    await revokeAuthUserSessionsFn(cleanUid, env);

    const pendingRecord = {
        uid: cleanUid,
        requestId,
        email,
        displayName,
        status: 'pending',
        requestedAt: now,
        scheduledDeleteAt,
        expiresAt: scheduledDeleteAt,
        cancelTokenHash,
        expediteTokenHash,
        cancelTokenUsedAt: null,
        expediteTokenUsedAt: null,
        expeditedRequested: false,
        expeditedAt: null
    };

    const previousAccountStatus = userDoc?.accountStatus ?? null;
    const previousScheduledDeleteAt = userDoc?.scheduledDeleteAt ?? null;
    const previousStatus = userDoc?.status ?? 'active';

    await setFirestoreDocFn(`${DELETION_COLLECTION}/${cleanUid}`, pendingRecord, env);
    await patchFirestoreDocFn(
        `users/${cleanUid}`,
        {
            accountStatus: 'pending_deletion',
            scheduledDeleteAt,
            status: 'disabled',
            updatedAt: new Date(now).toISOString()
        },
        env
    ).catch(() => null);

    const appOrigin = resolveAppOrigin(env, opts.appOrigin);
    const cancelUrl = `${appOrigin}/#account-deletion?action=cancel&token=${encodeURIComponent(cancelToken)}`;
    const expediteUrl = `${appOrigin}/#account-deletion?action=expedite&token=${encodeURIComponent(expediteToken)}`;
    const emailPayload = buildDeletionScheduledEmail({
        displayName,
        email,
        uid: cleanUid,
        scheduledDeleteAt,
        cancelUrl,
        expediteUrl
    });

    try {
        await sendEmailFn({ to: email, ...emailPayload, idempotencyKey: `del-req-${requestId}` }, env);
    } catch (emailErr) {
        // Roll back disable & pending deletion record so the user is not locked out without their cancel link
        await Promise.all([
            deleteFirestoreDocFn(`${DELETION_COLLECTION}/${cleanUid}`, env).catch(() => null),
            updateAuthUserFn(cleanUid, { disableUser: false }, env).catch(() => null),
            patchFirestoreDocFn(
                `users/${cleanUid}`,
                {
                    accountStatus: previousAccountStatus,
                    scheduledDeleteAt: previousScheduledDeleteAt,
                    status: previousStatus,
                    updatedAt: new Date().toISOString()
                },
                env
            ).catch(() => null)
        ]);
        throw emailErr;
    }

    await writeSystemAuditLogFn(
        {
            category: 'account',
            action: 'account_deletion_requested',
            severity: 'warning',
            actorType: 'user',
            actorUid: cleanUid,
            actorEmail: email,
            targetUid: cleanUid,
            targetId: cleanUid,
            summary: `User scheduled 30-day account deletion (${email})`,
            details: {
                uid: cleanUid,
                requestedAt: now,
                scheduledDeleteAt
            },
            source: 'server',
            ipHash: opts.ipHash || null
        },
        env
    ).catch(() => null);

    return {
        ok: true,
        scheduledDeleteAt,
        daysRemaining: 30
    };
}

/**
 * Step 3: Process POST email-link action ('cancel' | 'expedite') via SHA-256 token lookup.
 */
export async function executeAccountDeletionEmailAction(env, { action, token, verifyOnly = false }, opts = {}) {
    const cleanAction = String(action || '').trim().toLowerCase();
    const cleanToken = String(token || '').trim();
    const isVerifyOnly = Boolean(verifyOnly);

    const invalidOrExpiredResponse = () => ({
        ok: false,
        status: 410,
        body: {
            ok: false,
            code: 'LINK_INVALID_OR_EXPIRED',
            error: 'This link has expired or has already been used.'
        }
    });

    if (cleanAction !== 'cancel' && cleanAction !== 'expedite') {
        return {
            ok: false,
            status: 400,
            body: { error: 'Invalid action. Expected "cancel" or "expedite".' }
        };
    }
    if (!VALID_TOKEN_REGEX.test(cleanToken)) {
        return {
            ok: false,
            status: 400,
            body: { error: 'Invalid or malformed deletion token.' }
        };
    }

    const deps = opts.deps || {};
    const queryFirestoreCollectionFn = deps.queryFirestoreCollection || defaultQueryFirestoreCollection;
    const getAuthUserFn = deps.getAuthUser || defaultGetAuthUser;
    const updateAuthUserFn = deps.updateAuthUser || defaultUpdateAuthUser;
    const deleteFirestoreDocFn = deps.deleteFirestoreDoc || defaultDeleteFirestoreDoc;
    const patchFirestoreDocFn = deps.patchFirestoreDoc || defaultPatchFirestoreDoc;
    const writeSystemAuditLogFn = deps.writeSystemAuditLog || defaultWriteSystemAuditLog;
    const sendEmailFn = deps.sendResendEmail || sendResendEmail;

    const hashField = cleanAction === 'cancel' ? 'cancelTokenHash' : 'expediteTokenHash';
    const tokenHash = await hashTokenSha256(cleanToken);

    const matches = await queryFirestoreCollectionFn(
        DELETION_COLLECTION,
        {
            where: [{ field: hashField, op: 'EQUAL', value: tokenHash }],
            limit: 5
        },
        env
    );

    const matchedDoc = (matches || []).find((doc) => {
        const storedHash = typeof doc?.[hashField] === 'string' ? doc[hashField] : '';
        return storedHash.length === tokenHash.length && constantTimeEqual(storedHash, tokenHash);
    });

    if (!matchedDoc) {
        return invalidOrExpiredResponse();
    }

    const uid = String(matchedDoc.uid || matchedDoc._id || '').trim();
    if (!VALID_UID_REGEX.test(uid)) {
        return invalidOrExpiredResponse();
    }

    const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    const expiresAt = Number(matchedDoc.expiresAt || matchedDoc.scheduledDeleteAt || 0);
    if (matchedDoc.status !== 'pending' || now >= expiresAt) {
        return invalidOrExpiredResponse();
    }

    if (cleanAction === 'cancel') {
        if (matchedDoc.cancelTokenUsedAt !== null && matchedDoc.cancelTokenUsedAt !== undefined) {
            return invalidOrExpiredResponse();
        }
    }

    const authUser = await getAuthUserFn(uid, env).catch(() => null);
    if (!authUser || !authUser.disabled) {
        return invalidOrExpiredResponse();
    }

    if (cleanAction === 'expedite' && matchedDoc.expeditedRequested === true) {
        return {
            ok: true,
            status: 200,
            body: {
                ok: true,
                valid: true,
                action: 'expedite',
                alreadyExpedited: true,
                expeditedAt: matchedDoc.expeditedAt || null,
                scheduledDeleteAt: matchedDoc.scheduledDeleteAt || expiresAt || null,
                message: 'Your expedited deletion request has already been sent to the team.'
            }
        };
    }

    if (isVerifyOnly) {
        return {
            ok: true,
            status: 200,
            body: {
                ok: true,
                valid: true,
                action: cleanAction,
                scheduledDeleteAt: matchedDoc.scheduledDeleteAt || expiresAt || null
            }
        };
    }

    if (cleanAction === 'cancel') {
        // Burn pending deletion record first so neither cancel nor expedite link can be reused
        await deleteFirestoreDocFn(`${DELETION_COLLECTION}/${uid}`, env);
        await updateAuthUserFn(uid, { disableUser: false }, env);
        await patchFirestoreDocFn(
            `users/${uid}`,
            {
                accountStatus: null,
                scheduledDeleteAt: null,
                status: 'active',
                updatedAt: new Date(now).toISOString()
            },
            env
        ).catch(() => null);

        if (isValidEmail(matchedDoc.email)) {
            const emailPayload = buildDeletionCancelledEmail({
                displayName: matchedDoc.displayName,
                email: matchedDoc.email
            });
            await sendEmailFn({ to: matchedDoc.email, ...emailPayload }, env).catch((err) => {
                console.warn('[accountDeletion] Failed to send cancel confirmation email:', err?.message || err);
            });
        }

        await writeSystemAuditLogFn(
            {
                category: 'account',
                action: 'account_deletion_cancelled',
                severity: 'info',
                actorType: 'user',
                actorUid: uid,
                actorEmail: matchedDoc.email || null,
                targetUid: uid,
                targetId: uid,
                summary: `User cancelled 30-day account deletion (${matchedDoc.email || uid})`,
                details: { uid },
                source: 'server',
                ipHash: opts.ipHash || null
            },
            env
        ).catch(() => null);

        return {
            ok: true,
            status: 200,
            body: {
                ok: true,
                action: 'cancel',
                message: 'Account deletion cancelled. Your Nodal AI account is active again.'
            }
        };
    }

    // action === 'expedite' — mark expeditedRequested while keeping both token hashes intact until deletion, recovery, or expiry
    await patchFirestoreDocFn(
        `${DELETION_COLLECTION}/${uid}`,
        {
            expeditedRequested: true,
            expeditedAt: now
        },
        env
    );

    try {
        const appOrigin = resolveAppOrigin(env, opts.appOrigin);
        const adminPendingUrl = `${appOrigin}/admin.html#pending-deletions`;
        const teamEmail = getAdminNotificationEmail(env);
        if (isValidEmail(teamEmail)) {
            const notifyPayload = buildExpediteAdminNotificationEmail({
                uid,
                email: matchedDoc.email || '',
                displayName: matchedDoc.displayName || '',
                scheduledDeleteAt: matchedDoc.scheduledDeleteAt,
                adminPendingUrl
            });
            await sendEmailFn({ to: teamEmail, ...notifyPayload }, env);
        }
    } catch (mailErr) {
        console.warn('[accountDeletion] Failed to send expedite team notification email:', mailErr?.message || mailErr);
    }

    await writeSystemAuditLogFn(
        {
            category: 'account',
            action: 'account_deletion_expedite_requested',
            severity: 'warning',
            actorType: 'user',
            actorUid: uid,
            actorEmail: matchedDoc.email || null,
            targetUid: uid,
            targetId: uid,
            summary: `User requested expedited account deletion (${matchedDoc.email || uid})`,
            details: { uid, expeditedAt: now },
            source: 'server',
            ipHash: opts.ipHash || null
        },
        env
    ).catch(() => null);

    return {
        ok: true,
        status: 200,
        body: {
            ok: true,
            action: 'expedite',
            message: 'Your expedited deletion request has been sent to our team. You can still cancel until the deletion is executed.'
        }
    };
}

/**
 * Step 4a: List pending account deletions for Admin Console without exposing token hashes.
 */
export async function listPendingAccountDeletions(env, opts = {}) {
    const deps = opts.deps || {};
    const listFirestoreCollectionFn = deps.listFirestoreCollection || defaultListFirestoreCollection;
    const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();

    const rawDocs = [];
    let pageToken = '';
    do {
        const page = await listFirestoreCollectionFn(
            DELETION_COLLECTION,
            { pageSize: 100, pageToken },
            env
        );
        rawDocs.push(...(page?.docs || []));
        pageToken = page?.nextPageToken || '';
    } while (pageToken && rawDocs.length < 500);

    return rawDocs
        .filter((d) => d && d.status === 'pending')
        .map((d) => {
            const scheduledDeleteAt = Number(d.scheduledDeleteAt || 0);
            return {
                uid: d.uid || d._id,
                email: d.email || null,
                displayName: d.displayName || null,
                requestedAt: Number(d.requestedAt || 0) || null,
                scheduledDeleteAt: scheduledDeleteAt || null,
                remainingMs: Math.max(0, scheduledDeleteAt - now),
                expeditedRequested: Boolean(d.expeditedRequested),
                expeditedAt: d.expeditedAt ? Number(d.expeditedAt) : null
            };
        })
        .sort((a, b) => {
            const expDiff = (b.expeditedRequested ? 1 : 0) - (a.expeditedRequested ? 1 : 0);
            if (expDiff !== 0) return expDiff;
            return (Number(a.scheduledDeleteAt) || Infinity) - (Number(b.scheduledDeleteAt) || Infinity);
        });
}

/**
 * Step 4a-bis: Admin override to cancel a scheduled 30-day account deletion,
 * delete pendingAccountDeletions/{uid}, re-enable Auth, and log the admin action.
 */
export async function adminCancelPendingDeletion(env, uid, opts = {}) {
    const cleanUid = String(uid || '').trim();
    if (!VALID_UID_REGEX.test(cleanUid)) {
        const err = new Error('Valid uid is required.');
        err.status = 400;
        throw err;
    }

    const deps = opts.deps || {};
    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    const deleteFirestoreDocFn = deps.deleteFirestoreDoc || defaultDeleteFirestoreDoc;
    const updateAuthUserFn = deps.updateAuthUser || defaultUpdateAuthUser;
    const patchFirestoreDocFn = deps.patchFirestoreDoc || defaultPatchFirestoreDoc;
    const sendEmailFn = deps.sendResendEmail || sendResendEmail;
    const writeSystemAuditLogFn = deps.writeSystemAuditLog || defaultWriteSystemAuditLog;

    const pendingDoc = await getFirestoreDocFn(`${DELETION_COLLECTION}/${cleanUid}`, env);
    if (!pendingDoc) {
        const err = new Error('Pending account deletion record not found.');
        err.status = 404;
        throw err;
    }
    if (pendingDoc.status && pendingDoc.status !== 'pending') {
        const err = new Error('This pending deletion record is no longer active.');
        err.status = 409;
        throw err;
    }

    const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    const reason = sanitizePlainText(opts.reason || '', 240);

    await deleteFirestoreDocFn(`${DELETION_COLLECTION}/${cleanUid}`, env);
    await updateAuthUserFn(cleanUid, { disableUser: false }, env);
    await patchFirestoreDocFn(
        `users/${cleanUid}`,
        {
            accountStatus: null,
            scheduledDeleteAt: null,
            status: 'active',
            disabledReason: null,
            updatedAt: new Date(now).toISOString()
        },
        env
    ).catch(() => null);

    if (isValidEmail(pendingDoc.email)) {
        const emailPayload = buildDeletionCancelledEmail({
            displayName: pendingDoc.displayName,
            email: pendingDoc.email
        });
        await sendEmailFn({ to: pendingDoc.email, ...emailPayload }, env).catch((err) => {
            console.warn('[accountDeletion] Failed to send admin-cancel confirmation email:', err?.message || err);
        });
    }

    await writeSystemAuditLogFn(
        {
            category: 'admin',
            action: 'admin_cancel_deletion',
            severity: 'warning',
            actorType: 'admin',
            actorUid: opts.actorUid || null,
            actorEmail: opts.actorEmail || null,
            targetUid: cleanUid,
            targetId: cleanUid,
            summary: `Admin cancelled pending 30-day deletion and restored ${pendingDoc.email || cleanUid}`,
            details: {
                uid: cleanUid,
                email: pendingDoc.email || null,
                ...(reason ? { reason } : {})
            },
            source: 'server',
            ipHash: opts.ipHash || null
        },
        env
    ).catch(() => null);

    return {
        ok: true,
        uid: cleanUid,
        email: pendingDoc.email || null,
        displayName: pendingDoc.displayName || null
    };
}

/**
 * Step 4b helper: Send final deletion notification email (best-effort).
 */
export async function sendFinalDeletionEmail(env, { email, displayName }, opts = {}) {
    if (!isValidEmail(email)) return null;
    const sendEmailFn = opts.deps?.sendResendEmail || sendResendEmail;
    const payload = buildFinalDeletionCompletedEmail({ displayName, email });
    return sendEmailFn({ to: email, ...payload }, env);
}

/**
 * Step 5: Cron processor for expired 30-day pending account deletions.
 * Caps each run (default 20) and isolates failures per user.
 */
export async function processExpiredAccountDeletions(env, opts = {}) {
    const deps = opts.deps || {};
    const isConfiguredFn = deps.isFirebaseServerConfigured || defaultIsFirebaseServerConfigured;
    if (!isConfiguredFn(env)) {
        return { ok: true, skipped: true, reason: 'firebase_not_configured', processed: 0, deleted: 0, failed: 0 };
    }

    const queryFirestoreCollectionFn = deps.queryFirestoreCollection || defaultQueryFirestoreCollection;
    const sendEmailFn = deps.sendResendEmail || sendResendEmail;
    const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    const maxPerRun = Math.max(1, Math.min(50, Number(opts.maxPerRun) || 20));

    // Query using single-field index (scheduledDeleteAt <= now) to avoid requiring a composite index,
    // then filter status === 'pending' in memory.
    const candidates = await queryFirestoreCollectionFn(
        DELETION_COLLECTION,
        {
            where: [{ field: 'scheduledDeleteAt', op: 'LESS_THAN_OR_EQUAL', value: now }],
            orderBy: [{ field: 'scheduledDeleteAt', direction: 'ASCENDING' }],
            limit: Math.min(100, maxPerRun * 2)
        },
        env
    );

    const dueDocs = (candidates || [])
        .filter((d) => d && d.status === 'pending' && Number(d.scheduledDeleteAt || 0) <= now)
        .slice(0, maxPerRun);

    let deleted = 0;
    let failed = 0;
    const errors = [];

    for (const doc of dueDocs) {
        const uid = String(doc.uid || doc._id || '').trim();
        if (!VALID_UID_REGEX.test(uid)) {
            failed++;
            continue;
        }
        try {
            const purgeRes = await permanentlyDeleteUserAccount(env, uid, {
                reason: 'cron_30d_expired',
                actorUid: 'system_cron',
                email: doc.email || null,
                displayName: doc.displayName || null,
                r2Bucket: opts.r2Bucket || env?.QUIZ_R2_BUCKET,
                deps
            });
            deleted++;
            if (isValidEmail(purgeRes?.email || doc.email)) {
                await sendFinalDeletionEmail(
                    env,
                    {
                        email: purgeRes?.email || doc.email,
                        displayName: purgeRes?.displayName || doc.displayName
                    },
                    { deps: { sendResendEmail: sendEmailFn } }
                ).catch((mailErr) => {
                    console.warn(`[accountDeletion] Final email failed for ${uid}:`, mailErr?.message || mailErr);
                });
            }
        } catch (err) {
            failed++;
            errors.push({ uid, error: err?.message || 'Unknown error' });
            console.error(`[accountDeletion] Cron purge failed for ${uid}:`, err);
        }
    }

    return {
        ok: true,
        skipped: false,
        scanned: (candidates || []).length,
        due: dueDocs.length,
        deleted,
        failed,
        errors
    };
}
