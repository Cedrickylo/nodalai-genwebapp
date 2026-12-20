// api/admin/deletion-requests.js
// GET / POST /api/admin/deletion-requests — Review and process user GDPR/CCPA data deletion requests.

import { guardAdminRequest } from './_adminGuard.js';
import {
    listFirestoreCollection as defaultListFirestoreCollection,
    getFirestoreDoc as defaultGetFirestoreDoc,
    patchFirestoreDoc as defaultPatchFirestoreDoc,
    getAuthUser as defaultGetAuthUser,
    getAuthUserByEmail as defaultGetAuthUserByEmail,
    deleteUserFirestoreTree as defaultDeleteUserFirestoreTree,
    deleteAuthUser as defaultDeleteAuthUser,
    writeAdminAuditLog as defaultWriteAdminAuditLog
} from '../_firebaseServer.js';
import { deleteByPrefix as defaultDeleteR2ByPrefix } from '../_r2Storage.js';
import { permanentlyDeleteUserAccount as defaultPermanentlyDeleteUserAccount } from '../_accountDeletion.js';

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

export async function handleAdminDeletionRequests(req, res, deps = {}) {
    const isPost = req.method === 'POST';
    const guard = await guardAdminRequest(req, res, {
        allowedMethod: isPost ? 'POST' : 'GET',
        requireCsrf: isPost,
        requireServiceAccount: true,
        rateKey: isPost ? 'admin_deletion_actions' : 'admin_deletion_list',
        maxPerMin: isPost ? 30 : 60,
        deps
    });
    if (!guard.ok) return;

    const listFirestoreCollectionFn = deps.listFirestoreCollection || defaultListFirestoreCollection;
    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    const patchFirestoreDocFn = deps.patchFirestoreDoc || defaultPatchFirestoreDoc;
    const getAuthUserFn = deps.getAuthUser || defaultGetAuthUser;
    const getAuthUserByEmailFn = deps.getAuthUserByEmail || defaultGetAuthUserByEmail;
    const deleteUserFirestoreTreeFn = deps.deleteUserFirestoreTree || defaultDeleteUserFirestoreTree;
    const deleteAuthUserFn = deps.deleteAuthUser || defaultDeleteAuthUser;
    const deleteR2ByPrefixFn = deps.deleteR2ByPrefix || defaultDeleteR2ByPrefix;
    const writeAdminAuditLogFn = deps.writeAdminAuditLog || defaultWriteAdminAuditLog;
    const r2Context = deps.r2Bucket || req.r2Bucket || req.env || process.env;

    if (!isPost) {
        try {
            const page = await listFirestoreCollectionFn('dataDeletionRequests', { pageSize: 100 });
            const requests = (page?.docs || [])
                .map((d) => ({
                    requestId: d.receiptId || d._id || null,
                    receiptId: d.receiptId || d._id || null,
                    email: d.email || null,
                    username: d.username || null,
                    uid: d.uid || null,
                    identityVerified: Boolean(d.identityVerified || d.uid),
                    status: d.status || 'pending',
                    reason: d.reason || null,
                    resolutionNote: d.resolutionNote || null,
                    createdAt: d.createdAt || null,
                    updatedAt: d.updatedAt || null,
                    resolvedAt: d.resolvedAt || null,
                    resolvedBy: d.resolvedBy || null
                }))
                .sort((a, b) => {
                    const rank = (s) => (s === 'pending' ? 0 : 1);
                    const rDiff = rank(a.status) - rank(b.status);
                    if (rDiff !== 0) return rDiff;
                    return Date.parse(b.createdAt || '') - Date.parse(a.createdAt || '');
                });
            const pendingCount = requests.filter((r) => r.status === 'pending').length;
            return res.status(200).json({ requests, pendingCount });
        } catch (err) {
            console.error('[api/admin/deletion-requests] GET error:', err);
            return res.status(500).json({ error: 'Failed to load data deletion requests.' });
        }
    }

    const admin = guard.admin;
    const body = parseBody(req.body);
    const action = String(body.action || '').trim();
    const requestId = String(body.requestId || '').trim();
    const note = String(body.note || '').trim().slice(0, 500);

    if (!['approve_and_delete', 'mark_completed', 'reject_request'].includes(action)) {
        return res.status(400).json({ error: `Unsupported deletion request action: ${action || '(none)'}` });
    }
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(requestId)) {
        return res.status(400).json({ error: 'Valid requestId is required.' });
    }

    try {
        const reqDoc = await getFirestoreDocFn(`dataDeletionRequests/${requestId}`);
        if (!reqDoc) {
            return res.status(404).json({ error: 'Deletion request not found.' });
        }

        const nowIso = new Date().toISOString();
        let resolvedUid = reqDoc.uid || null;
        let deletedAccount = false;

        if (action === 'approve_and_delete') {
            const isVerifiedReq = Boolean(reqDoc.uid || reqDoc.identityVerified);
            if (!isVerifiedReq && body.confirmUnverifiedIdentity !== true) {
                return res.status(400).json({
                    error: 'This request was submitted without authentication. Verify email ownership out-of-band before purging.'
                });
            }
            if (!resolvedUid && reqDoc.email) {
                const authUser = await getAuthUserByEmailFn(reqDoc.email).catch(() => null);
                resolvedUid = authUser?.localId || authUser?.uid || null;
            }
            if (resolvedUid && resolvedUid === admin.uid) {
                return res.status(400).json({ error: 'You cannot approve a deletion request for your own active admin account.' });
            }
            if (resolvedUid) {
                const targetAuth = await getAuthUserFn(resolvedUid).catch(() => null);
                let targetClaims = {};
                if (targetAuth?.customAttributes) {
                    try {
                        targetClaims = typeof targetAuth.customAttributes === 'object'
                            ? targetAuth.customAttributes
                            : (JSON.parse(targetAuth.customAttributes) || {});
                    } catch {}
                }
                if (targetClaims.role === 'admin') {
                    return res.status(403).json({
                        error: 'Admin accounts cannot be purged via the deletion request queue. Demote the admin first.'
                    });
                }
                const purgeFn = deps.permanentlyDeleteUserAccount || defaultPermanentlyDeleteUserAccount;
                await purgeFn(req.env || null, resolvedUid, {
                    reason: 'admin_expedited',
                    actorUid: admin.uid,
                    actorEmail: admin.email || null,
                    knownUsername: reqDoc.username || null,
                    skipAuditLog: true,
                    r2Bucket: r2Context,
                    deps: {
                        ...deps,
                        deleteUserFirestoreTree: deleteUserFirestoreTreeFn,
                        deleteR2ByPrefix: deleteR2ByPrefixFn,
                        deleteAuthUser: deleteAuthUserFn
                    }
                });
                deletedAccount = true;
            }
            await patchFirestoreDocFn(`dataDeletionRequests/${requestId}`, {
                status: 'completed',
                resolvedAt: nowIso,
                resolvedByUid: admin.uid,
                resolvedByEmail: admin.email || null,
                deletedUid: resolvedUid || null,
                deletedAccount,
                ...(note ? { resolutionNote: note } : {}),
                updatedAt: nowIso
            });
            await writeAdminAuditLogFn({
                actorUid: admin.uid,
                actorEmail: admin.email || null,
                action: 'approve_deletion_request',
                targetUid: resolvedUid || requestId,
                details: { requestId, email: reqDoc.email || null, deletedAccount, identityVerified: isVerifiedReq }
            }).catch(() => {});
            return res.status(200).json({ ok: true, status: 'completed', deletedAccount, deletedUid: resolvedUid });
        }

        if (action === 'mark_completed') {
            await patchFirestoreDocFn(`dataDeletionRequests/${requestId}`, {
                status: 'completed',
                resolvedAt: nowIso,
                resolvedByUid: admin.uid,
                resolvedByEmail: admin.email || null,
                ...(note ? { resolutionNote: note } : {}),
                updatedAt: nowIso
            });
            await writeAdminAuditLogFn({
                actorUid: admin.uid,
                actorEmail: admin.email || null,
                action: 'complete_deletion_request',
                targetUid: reqDoc.uid || requestId,
                details: { requestId, email: reqDoc.email || null }
            }).catch(() => {});
            return res.status(200).json({ ok: true, status: 'completed' });
        }

        await patchFirestoreDocFn(`dataDeletionRequests/${requestId}`, {
            status: 'rejected',
            resolvedAt: nowIso,
            resolvedByUid: admin.uid,
            resolvedByEmail: admin.email || null,
            ...(note ? { resolutionNote: note } : {}),
            updatedAt: nowIso
        });
        await writeAdminAuditLogFn({
            actorUid: admin.uid,
            actorEmail: admin.email || null,
            action: 'reject_deletion_request',
            targetUid: reqDoc.uid || requestId,
            details: { requestId, email: reqDoc.email || null, note: note || null }
        }).catch(() => {});
        return res.status(200).json({ ok: true, status: 'rejected' });
    } catch (err) {
        console.error('[api/admin/deletion-requests] POST error:', err);
        return res.status(500).json({ error: 'Failed to process deletion request.' });
    }
}

export default async function handler(req, res) {
    return handleAdminDeletionRequests(req, res);
}
