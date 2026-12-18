// api/admin/execute-deletion.js
// POST /api/admin/execute-deletion — Admin-only immediate purge for an account in pendingAccountDeletions/{uid}.

import { guardAdminRequest } from './_adminGuard.js';
import {
    getAuthUser as defaultGetAuthUser,
    getFirestoreDoc as defaultGetFirestoreDoc
} from '../_firebaseServer.js';
import {
    DELETION_COLLECTION,
    isValidEmail,
    permanentlyDeleteUserAccount as defaultPermanentlyDeleteUserAccount,
    sendFinalDeletionEmail as defaultSendFinalDeletionEmail
} from '../_accountDeletion.js';

function parseBody(rawBody) {
    if (!rawBody) return {};
    if (typeof rawBody === 'string') {
        try {
            return JSON.parse(rawBody);
        } catch {
            return {};
        }
    }
    return typeof rawBody === 'object' ? rawBody : {};
}

function parseClaims(rawAttrs) {
    if (!rawAttrs) return {};
    if (typeof rawAttrs === 'object') return rawAttrs;
    try {
        return JSON.parse(rawAttrs) || {};
    } catch {
        return {};
    }
}

export async function handleAdminExecuteDeletion(req, res, deps = {}) {
    const guard = await guardAdminRequest(req, res, {
        allowedMethod: 'POST',
        requireCsrf: true,
        requireServiceAccount: true,
        rateKey: 'admin_execute_deletion',
        maxPerMin: 30,
        deps
    });
    if (!guard.ok) return;

    const admin = guard.admin;
    const env = deps.env || req.env || null;
    const body = parseBody(req.body);
    const uid = String(body.uid || '').trim();

    if (!/^[a-zA-Z0-9:_-]{1,128}$/.test(uid)) {
        return res.status(400).json({ error: 'Valid uid is required.' });
    }
    if (uid === admin.uid) {
        return res.status(400).json({ error: 'You cannot execute deletion on your own active admin account.' });
    }

    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    const getAuthUserFn = deps.getAuthUser || defaultGetAuthUser;
    const purgeFn = deps.permanentlyDeleteUserAccount || defaultPermanentlyDeleteUserAccount;
    const sendFinalEmailFn = deps.sendFinalDeletionEmail || defaultSendFinalDeletionEmail;

    try {
        const pendingDoc = await getFirestoreDocFn(`${DELETION_COLLECTION}/${uid}`, env);
        if (!pendingDoc) {
            return res.status(404).json({ error: 'Pending account deletion record not found.' });
        }
        if (pendingDoc.status && pendingDoc.status !== 'pending') {
            return res.status(409).json({ error: 'This pending deletion record is no longer active.' });
        }

        const targetAuth = await getAuthUserFn(uid, env).catch(() => null);
        const targetClaims = parseClaims(targetAuth?.customAttributes);
        if (targetClaims.role === 'admin') {
            return res.status(403).json({
                error: 'Admin accounts cannot be purged here. Demote the admin account first.'
            });
        }

        const purgeRes = await purgeFn(env, uid, {
            reason: 'admin_expedited',
            actorUid: admin.uid,
            actorEmail: admin.email || null,
            email: pendingDoc.email || null,
            displayName: pendingDoc.displayName || null,
            r2Bucket: deps.r2Bucket || req.r2Bucket || req.env || process.env,
            deps
        });

        const notifyEmail = purgeRes?.email || pendingDoc.email || null;
        if (isValidEmail(notifyEmail)) {
            await sendFinalEmailFn(
                env,
                {
                    email: notifyEmail,
                    displayName: purgeRes?.displayName || pendingDoc.displayName || null
                },
                { deps }
            ).catch((mailErr) => {
                console.warn(`[api/admin/execute-deletion] Final email failed for ${uid}:`, mailErr?.message || mailErr);
            });
        }

        return res.status(200).json({ ok: true, uid });
    } catch (err) {
        console.error('[api/admin/execute-deletion] POST error:', err);
        return res.status(500).json({ error: 'Failed to execute permanent account deletion.' });
    }
}

export default async function handler(req, res) {
    return handleAdminExecuteDeletion(req, res);
}
