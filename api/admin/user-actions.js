// api/admin/user-actions.js
// POST /api/admin/user-actions — Privileged user mutations with immutable audit logging.

import { guardAdminRequest } from './_adminGuard.js';
import {
    getAuthUser as defaultGetAuthUser,
    updateAuthUser as defaultUpdateAuthUser,
    revokeAuthUserSessions as defaultRevokeAuthUserSessions,
    setCustomUserClaims as defaultSetCustomUserClaims,
    deleteAuthUser as defaultDeleteAuthUser,
    patchFirestoreDoc as defaultPatchFirestoreDoc,
    deleteFirestoreDoc as defaultDeleteFirestoreDoc,
    deleteUserFirestoreTree as defaultDeleteUserFirestoreTree,
    writeAdminAuditLog as defaultWriteAdminAuditLog
} from '../_firebaseServer.js';
import { normalizeQuotaOverrides } from '../_quotas.js';
import { deleteByPrefix as defaultDeleteR2ByPrefix } from '../_r2Storage.js';
import { permanentlyDeleteUserAccount as defaultPermanentlyDeleteUserAccount } from '../_accountDeletion.js';

const SUPPORTED_ACTIONS = new Set([
    'disable_user',
    'enable_user',
    'revoke_sessions',
    'set_plan',
    'set_role',
    'set_quota',
    'reset_cooldown',
    'delete_user'
]);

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
    if (typeof rawAttrs === 'object') return { ...rawAttrs };
    try {
        return JSON.parse(rawAttrs) || {};
    } catch {
        return {};
    }
}

export async function handleAdminUserActions(req, res, deps = {}) {
    const guard = await guardAdminRequest(req, res, {
        allowedMethod: 'POST',
        requireCsrf: true,
        requireServiceAccount: true,
        rateKey: 'admin_actions',
        maxPerMin: 30,
        deps
    });
    if (!guard.ok) return;

    const admin = guard.admin;
    const body = parseBody(req.body);
    const action = String(body.action || '').trim();
    const targetUid = String(body.targetUid || '').trim();

    if (!SUPPORTED_ACTIONS.has(action)) {
        res.status(400).json({ error: `Unsupported admin action: ${action || '(none)'}` });
        return;
    }
    if (!/^[a-zA-Z0-9:_-]{1,128}$/.test(targetUid)) {
        res.status(400).json({ error: 'Valid targetUid is required.' });
        return;
    }

    const isSelf = targetUid === admin.uid;
    if (isSelf && (action === 'disable_user' || action === 'delete_user')) {
        res.status(400).json({ error: `You cannot perform "${action}" on your own active admin account.` });
        return;
    }

    const getAuthUserFn = deps.getAuthUser || defaultGetAuthUser;
    const updateAuthUserFn = deps.updateAuthUser || defaultUpdateAuthUser;
    const revokeAuthUserSessionsFn = deps.revokeAuthUserSessions || defaultRevokeAuthUserSessions;
    const setCustomUserClaimsFn = deps.setCustomUserClaims || defaultSetCustomUserClaims;
    const deleteAuthUserFn = deps.deleteAuthUser || defaultDeleteAuthUser;
    const patchFirestoreDocFn = deps.patchFirestoreDoc || defaultPatchFirestoreDoc;
    const deleteFirestoreDocFn = deps.deleteFirestoreDoc || defaultDeleteFirestoreDoc;
    const deleteUserFirestoreTreeFn = deps.deleteUserFirestoreTree || defaultDeleteUserFirestoreTree;
    const deleteR2ByPrefixFn = deps.deleteR2ByPrefix || defaultDeleteR2ByPrefix;
    const writeAdminAuditLogFn = deps.writeAdminAuditLog || defaultWriteAdminAuditLog;
    const r2Context = deps.r2Bucket || req.r2Bucket || req.env || process.env;

    const nowIso = new Date().toISOString();
    const auditDetails = {};

    try {
        const cleanReason = String(body.reason || '')
            .replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ')
            .trim()
            .slice(0, 240);

        if (action === 'disable_user') {
            await updateAuthUserFn(targetUid, { disableUser: true });
            await revokeAuthUserSessionsFn(targetUid);
            await patchFirestoreDocFn(`users/${targetUid}`, {
                status: 'disabled',
                disabledReason: cleanReason || null,
                disabledBy: admin.email || admin.uid,
                disabledAt: nowIso,
                updatedAt: nowIso
            }).catch(() => null);
            auditDetails.status = 'disabled';
            if (cleanReason) auditDetails.reason = cleanReason;
        } else if (action === 'enable_user') {
            await updateAuthUserFn(targetUid, { disableUser: false });
            await patchFirestoreDocFn(`users/${targetUid}`, {
                status: 'active',
                disabledReason: null,
                reEnabledBy: admin.email || admin.uid,
                reEnabledAt: nowIso,
                updatedAt: nowIso
            }).catch(() => null);
            auditDetails.status = 'active';
            if (cleanReason) auditDetails.reason = cleanReason;
        } else if (action === 'revoke_sessions') {
            await revokeAuthUserSessionsFn(targetUid);
            auditDetails.revokedAt = nowIso;
        } else if (action === 'set_plan') {
            const plan = String(body.plan || '').trim().toLowerCase();
            if (!['free', 'pro'].includes(plan)) {
                res.status(400).json({ error: 'Invalid plan. Expected "free" or "pro".' });
                return;
            }
            const authUser = await getAuthUserFn(targetUid);
            if (!authUser) {
                res.status(404).json({ error: 'Target account not found.' });
                return;
            }
            const existingClaims = parseClaims(authUser.customAttributes);
            const nextClaims = {
                role: existingClaims.role || 'user',
                ...existingClaims,
                plan
            };
            await setCustomUserClaimsFn(targetUid, nextClaims);
            await patchFirestoreDocFn(`users/${targetUid}`, {
                subscription: {
                    plan,
                    status: plan === 'pro' ? 'active' : 'none',
                    provider: plan === 'pro' ? 'admin_grant' : null,
                    customerId: null,
                    currentPeriodEnd: null
                },
                updatedAt: nowIso
            }).catch(() => null);
            auditDetails.plan = plan;
        } else if (action === 'set_role') {
            const role = String(body.role || '').trim().toLowerCase();
            if (!['user', 'admin'].includes(role)) {
                res.status(400).json({ error: 'Invalid role. Expected "user" or "admin".' });
                return;
            }
            if (isSelf && role !== 'admin') {
                res.status(400).json({ error: 'You cannot remove your own admin role while signed in as admin.' });
                return;
            }
            const authUser = await getAuthUserFn(targetUid);
            if (!authUser) {
                res.status(404).json({ error: 'Target account not found.' });
                return;
            }
            const existingClaims = parseClaims(authUser.customAttributes);
            const nextClaims = {
                plan: existingClaims.plan || 'free',
                ...existingClaims,
                role
            };
            await setCustomUserClaimsFn(targetUid, nextClaims);
            await revokeAuthUserSessionsFn(targetUid);
            await patchFirestoreDocFn(`users/${targetUid}`, {
                role,
                updatedAt: nowIso
            }).catch(() => null);
            auditDetails.role = role;
        } else if (action === 'set_quota') {
            const authUser = await getAuthUserFn(targetUid);
            if (!authUser) {
                res.status(404).json({ error: 'Target account not found.' });
                return;
            }
            if (body.resetToDefault === true) {
                await patchFirestoreDocFn(`users/${targetUid}`, {
                    quotaOverrides: null,
                    updatedAt: nowIso
                });
                auditDetails.resetToDefault = true;
            } else {
                const validateOptionalRange = (rawVal, label, min, max, isInteger = true) => {
                    if (rawVal === undefined || rawVal === null || rawVal === '') {
                        return { ok: true, value: null };
                    }
                    const num = Number(rawVal);
                    if (!Number.isFinite(num) || num < min || num > max) {
                        return { ok: false, error: `${label} must be between ${min} and ${max}.` };
                    }
                    return {
                        ok: true,
                        value: isInteger ? Math.floor(num) : Math.round(num * 10) / 10
                    };
                };

                const sCheck = validateOptionalRange(body.maxStorageMb, 'Cloud Storage Quota (MB)', 1, 10240, false);
                const wCheck = validateOptionalRange(body.maxGenerationsPerWindow, 'Generations per 3 Hours', 1, 1000, true);
                const mCheck = validateOptionalRange(body.shortTermMax, 'Generations per 3 Minutes', 1, 100, true);

                if (!sCheck.ok || !wCheck.ok || !mCheck.ok) {
                    res.status(400).json({ error: sCheck.error || wCheck.error || mCheck.error });
                    return;
                }

                const overrides = normalizeQuotaOverrides({
                    maxStorageMb: sCheck.value,
                    maxGenerationsPerWindow: wCheck.value,
                    shortTermMax: mCheck.value,
                    updatedAt: nowIso,
                    updatedBy: admin.email || admin.uid
                });

                await patchFirestoreDocFn(`users/${targetUid}`, {
                    quotaOverrides: overrides,
                    updatedAt: nowIso
                });
                auditDetails.quotaOverrides = overrides || 'default';
            }
        } else if (action === 'reset_cooldown') {
            await deleteFirestoreDocFn(`users/${targetUid}/meta/cooldown`);
            auditDetails.cooldownReset = true;
        } else if (action === 'delete_user') {
            const purgeFn = deps.permanentlyDeleteUserAccount || defaultPermanentlyDeleteUserAccount;
            const purgeRes = await purgeFn(req.env || null, targetUid, {
                reason: 'admin_expedited',
                actorUid: admin.uid,
                actorEmail: admin.email || null,
                skipAuditLog: true,
                r2Bucket: r2Context,
                deps: {
                    ...deps,
                    deleteUserFirestoreTree: deleteUserFirestoreTreeFn,
                    deleteR2ByPrefix: deleteR2ByPrefixFn,
                    deleteAuthUser: deleteAuthUserFn
                }
            });
            auditDetails.deletedSubdocs = Number(purgeRes?.deletedSubdocs) || 0;
            if (purgeRes?.releasedUsername) {
                auditDetails.releasedUsername = purgeRes.releasedUsername;
            }
        }

        const auditDoc = await writeAdminAuditLogFn({
            actorUid: admin.uid,
            actorEmail: admin.email || null,
            action,
            targetUid,
            details: auditDetails
        }).catch((auditErr) => {
            console.warn('[api/admin/user-actions] Audit log warning:', auditErr);
            return null;
        });

        res.status(200).json({
            ok: true,
            action,
            targetUid,
            auditLogId: auditDoc?._id || null,
            details: auditDetails
        });
    } catch (err) {
        console.error(`[api/admin/user-actions] ${action} failed:`, err);
        res.status(500).json({ error: `Failed to execute "${action}".` });
    }
}

export default function handler(req, res) {
    return handleAdminUserActions(req, res);
}
