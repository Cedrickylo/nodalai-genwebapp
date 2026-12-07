// scripts/auditLogger.js
// System-wide audit logger for all website users (signed-in, guests, and admins).
// Server-only while online: zero logs are stored on the user's device unless offline.
// When offline, logs are temporarily queued in localStorage and immediately uploaded + deleted upon reconnect.

import { isAppOnline } from './networkStatus.js';
import { getActiveAuthProvider, getAuthIdToken } from './authProvider.js';

export const PENDING_AUDIT_LOGS_KEY = 'nodal_pending_audit_logs_v1';
const MAX_OFFLINE_AUDIT_QUEUE = 50;

let inFlightFlush = null;

function readOfflineAuditQueue() {
    if (typeof localStorage === 'undefined') return [];
    try {
        const raw = localStorage.getItem(PENDING_AUDIT_LOGS_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function writeOfflineAuditQueue(queue) {
    if (typeof localStorage === 'undefined') return;
    try {
        if (!Array.isArray(queue) || queue.length === 0) {
            localStorage.removeItem(PENDING_AUDIT_LOGS_KEY);
            return;
        }
        const trimmed = queue.slice(-MAX_OFFLINE_AUDIT_QUEUE);
        localStorage.setItem(PENDING_AUDIT_LOGS_KEY, JSON.stringify(trimmed));
    } catch {}
}

function enqueueOfflineAuditEvent(eventPayload) {
    const queue = readOfflineAuditQueue();
    queue.push(eventPayload);
    writeOfflineAuditQueue(queue);
}

export function hasPendingOfflineAuditLogs() {
    return readOfflineAuditQueue().length > 0;
}

async function buildAuditHeaders(explicitToken = null) {
    const headers = {
        'Content-Type': 'application/json',
        'x-csrf-token': 'nodal-cloud-sync'
    };
    let token = explicitToken;
    if (!token && getActiveAuthProvider() === 'firebase') {
        token = await getAuthIdToken().catch(() => null);
    }
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }
    return headers;
}

/**
 * Emits a system-wide audit event.
 * - Online: sends directly to server (`POST /api/cloud-sync`) without touching device storage.
 * - Offline (or network error): temporarily queues in `nodal_pending_audit_logs_v1` until connection returns.
 */
export async function logAuditEvent(action, details = {}, options = {}) {
    if (!action) return false;

    const eventPayload = {
        action: String(action).trim().toLowerCase(),
        ...(options.targetId ? { targetId: String(options.targetId) } : {}),
        ...(options.targetUid ? { targetUid: String(options.targetUid) } : {}),
        ...(options.summary ? { summary: String(options.summary) } : {}),
        ...(options.severity ? { severity: String(options.severity) } : {}),
        ...(options.actorUsername ? { actorUsername: String(options.actorUsername) } : {}),
        details: (details && typeof details === 'object') ? details : {},
        clientCreatedAtMs: Date.now()
    };

    const forceQueue = Boolean(options.queueIfOffline !== false);
    const shouldSkipQueueOnFailure = Boolean(options.skipOfflineQueue);

    if (!isAppOnline()) {
        if (forceQueue && !shouldSkipQueueOnFailure) {
            enqueueOfflineAuditEvent(eventPayload);
        }
        return false;
    }

    try {
        const headers = await buildAuditHeaders(options.idToken || null);
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
        const res = await fetch('/api/cloud-sync', {
            method: 'POST',
            headers,
            body: JSON.stringify({
                action: 'auditLog',
                event: eventPayload
            }),
            signal: controller ? controller.signal : undefined
        }).finally(() => {
            if (timer !== null) clearTimeout(timer);
        });

        if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
            return res.ok;
        }
        if (forceQueue && !shouldSkipQueueOnFailure) {
            enqueueOfflineAuditEvent(eventPayload);
        }
        return false;
    } catch {
        if (forceQueue && !shouldSkipQueueOnFailure) {
            enqueueOfflineAuditEvent(eventPayload);
        }
        return false;
    }
}

/**
 * Uploads any offline-queued audit logs to the server and immediately deletes them from device storage.
 */
export async function flushPendingAuditLogs() {
    if (!isAppOnline()) return 0;
    const queue = readOfflineAuditQueue();
    if (queue.length === 0) return 0;

    if (inFlightFlush) return inFlightFlush;

    const run = (async () => {
        try {
            const currentQueue = readOfflineAuditQueue();
            if (currentQueue.length === 0) return 0;

            const batch = currentQueue.slice(0, 50);
            const headers = await buildAuditHeaders();
            const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
            const timer = controller ? setTimeout(() => controller.abort(), 7000) : null;

            const res = await fetch('/api/cloud-sync', {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    action: 'auditLogBatch',
                    events: batch
                }),
                signal: controller ? controller.signal : undefined
            }).finally(() => {
                if (timer !== null) clearTimeout(timer);
            });

            if (res.ok) {
                const latestQueue = readOfflineAuditQueue();
                const remaining = latestQueue.slice(batch.length);
                writeOfflineAuditQueue(remaining);
                if (remaining.length > 0 && isAppOnline()) {
                    // Drain any overflow items cleanly
                    setTimeout(() => { flushPendingAuditLogs().catch(() => {}); }, 250);
                }
                return batch.length;
            }
            return 0;
        } catch {
            return 0;
        }
    })();

    inFlightFlush = run;
    try {
        return await run;
    } finally {
        if (inFlightFlush === run) inFlightFlush = null;
    }
}
