// api/_audit.js
// Shared audit-log schema, action allowlist, sanitization, and severity utilities.
// Underscore-prefixed so Vercel does NOT count it as a separate serverless function.

export const AUDIT_CATEGORIES = Object.freeze([
    'auth',
    'account',
    'quiz',
    'ai',
    'live',
    'share',
    'offline',
    'data',
    'security',
    'admin'
]);

const VALID_SEVERITIES = new Set(['info', 'warning', 'error', 'critical']);
const VALID_ACTOR_TYPES = new Set(['user', 'guest', 'admin', 'system']);

export const ALLOWED_CLIENT_AUDIT_ACTIONS = Object.freeze({
    // Authentication
    user_signup: { category: 'auth', defaultSeverity: 'info', label: 'User Signed Up' },
    user_login: { category: 'auth', defaultSeverity: 'info', label: 'User Signed In' },
    user_login_failed: { category: 'auth', defaultSeverity: 'warning', label: 'Sign-In Failed' },
    user_logout: { category: 'auth', defaultSeverity: 'info', label: 'User Signed Out' },
    password_reset_requested: { category: 'auth', defaultSeverity: 'info', label: 'Password Reset Requested' },
    email_verification_sent: { category: 'auth', defaultSeverity: 'info', label: 'Verification Email Sent' },
    email_verified: { category: 'auth', defaultSeverity: 'info', label: 'Email Verified' },
    admin_login: { category: 'admin', defaultSeverity: 'info', label: 'Admin Signed In' },
    admin_logout: { category: 'admin', defaultSeverity: 'info', label: 'Admin Signed Out' },

    // Account Changes
    username_changed: { category: 'account', defaultSeverity: 'info', label: 'Username Changed' },
    display_name_changed: { category: 'account', defaultSeverity: 'info', label: 'Display Name Changed' },
    email_change_requested: { category: 'account', defaultSeverity: 'warning', label: 'Email Change Requested' },
    email_changed: { category: 'account', defaultSeverity: 'warning', label: 'Email Changed' },
    password_changed: { category: 'account', defaultSeverity: 'warning', label: 'Password Changed' },
    password_added: { category: 'account', defaultSeverity: 'info', label: 'Password Added' },
    oauth_linked: { category: 'account', defaultSeverity: 'info', label: 'OAuth Linked' },
    oauth_unlinked: { category: 'account', defaultSeverity: 'warning', label: 'OAuth Unlinked' },
    puter_migration_completed: { category: 'account', defaultSeverity: 'info', label: 'Puter Migrated to Nodal' },
    consent_updated: { category: 'account', defaultSeverity: 'info', label: 'Privacy Consent Updated' },

    // Quiz Operations
    quiz_created: { category: 'quiz', defaultSeverity: 'info', label: 'Quiz Created' },
    quiz_modified: { category: 'quiz', defaultSeverity: 'info', label: 'Quiz Modified' },
    quiz_deleted: { category: 'quiz', defaultSeverity: 'warning', label: 'Quiz Deleted' },
    quiz_takes_deleted: { category: 'quiz', defaultSeverity: 'warning', label: 'Quiz Retake History Deleted' },
    quiz_taken: { category: 'quiz', defaultSeverity: 'info', label: 'Quiz Completed' },
    quiz_imported: { category: 'quiz', defaultSeverity: 'info', label: 'Quiz Imported' },
    quiz_exported: { category: 'quiz', defaultSeverity: 'info', label: 'Quiz Exported' },
    backup_exported: { category: 'data', defaultSeverity: 'info', label: 'Backup Exported' },
    backup_imported: { category: 'data', defaultSeverity: 'info', label: 'Backup Imported' },
    history_cleared: { category: 'quiz', defaultSeverity: 'warning', label: 'History Cleared' },

    // AI Generation (Client Fallback / Offline Failure)
    ai_puter_generate: { category: 'ai', defaultSeverity: 'info', label: 'Puter AI Triggered' },
    gemini_generate_failed: { category: 'ai', defaultSeverity: 'error', label: 'Gemini Request Failed' },

    // Live Multiplayer
    live_room_created: { category: 'live', defaultSeverity: 'info', label: 'Live Room Created' },
    live_room_started: { category: 'live', defaultSeverity: 'info', label: 'Live Quiz Started' },
    live_room_joined: { category: 'live', defaultSeverity: 'info', label: 'Live Room Joined' },
    live_room_ended: { category: 'live', defaultSeverity: 'info', label: 'Live Session Ended' },
    live_room_host_action: { category: 'live', defaultSeverity: 'warning', label: 'Host Room Action' },
    live_report_deleted: { category: 'live', defaultSeverity: 'warning', label: 'Hosted Live Report Deleted' },
    live_joined_deleted: { category: 'live', defaultSeverity: 'warning', label: 'Joined Live Record Deleted' },

    // Sharing
    share_link_created: { category: 'share', defaultSeverity: 'info', label: 'Share Link Created' },
    share_link_disabled: { category: 'share', defaultSeverity: 'info', label: 'Share Link Disabled' },
    share_link_opened: { category: 'share', defaultSeverity: 'info', label: 'Shared Quiz Opened' },

    // Offline Downloads
    offline_quiz_downloaded: { category: 'offline', defaultSeverity: 'info', label: 'Offline Quiz Downloaded' },
    offline_quiz_renewed: { category: 'offline', defaultSeverity: 'info', label: 'Offline Quiz Renewed' },
    offline_quiz_removed: { category: 'offline', defaultSeverity: 'info', label: 'Offline Download Removed' }
});

const SENSITIVE_KEY_PATTERN = /(password|passwd|pwd|secret|token|idtoken|apikey|authorization|cookie|credential|rawtext|questions|answers|prompt)/i;

export function inferAdminActionSeverity(action) {
    const a = String(action || '').toLowerCase();
    if (['delete_user', 'delete_room', 'approve_deletion_request'].includes(a)) {
        return 'critical';
    }
    if ([
        'disable_user',
        'revoke_sessions',
        'set_role',
        'cli_set_role',
        'end_session',
        'kick_player',
        'lock_room',
        'pause_room',
        'reject_deletion_request'
    ].includes(a)) {
        return 'warning';
    }
    return 'info';
}

function sanitizeValue(val, depth = 0) {
    if (val === null || val === undefined) return null;
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') return Number.isFinite(val) ? val : null;
    if (typeof val === 'string') {
        return val.length > 240 ? `${val.slice(0, 237)}...` : val;
    }
    if (depth >= 3) {
        return '[truncated]';
    }
    if (Array.isArray(val)) {
        return val.slice(0, 15).map((item) => sanitizeValue(item, depth + 1));
    }
    if (typeof val === 'object') {
        const out = {};
        const entries = Object.entries(val).slice(0, 25);
        for (const [k, v] of entries) {
            if (!k || SENSITIVE_KEY_PATTERN.test(k)) continue;
            const clean = sanitizeValue(v, depth + 1);
            if (clean !== undefined) out[String(k).slice(0, 64)] = clean;
        }
        return out;
    }
    return String(val).slice(0, 240);
}

export function sanitizeAuditDetails(rawDetails = {}) {
    if (!rawDetails || typeof rawDetails !== 'object') return {};
    const sanitized = sanitizeValue(rawDetails, 0);
    const obj = (sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)) ? sanitized : {};
    try {
        const str = JSON.stringify(obj);
        if (str.length <= 2048) return obj;
        // Trim keys until under 2 KB
        const compact = {};
        let len = 2;
        for (const [k, v] of Object.entries(obj)) {
            const entryStr = JSON.stringify({ [k]: v });
            if (len + entryStr.length > 1950) {
                compact._truncated = true;
                break;
            }
            compact[k] = v;
            len += entryStr.length;
        }
        return compact;
    } catch {
        return {};
    }
}

export function buildSystemAuditRecord({
    category = 'data',
    action = 'unknown_action',
    severity = 'info',
    actorType = 'guest',
    actorUid = null,
    actorEmail = null,
    actorUsername = null,
    targetUid = null,
    targetId = null,
    summary = '',
    details = {},
    source = 'server',
    ipHash = null,
    createdAtMs = null
} = {}) {
    const now = Date.now();
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    const rawTs = Number(createdAtMs);
    const resolvedCreatedAtMs = (
        Number.isFinite(rawTs) &&
        rawTs >= (now - thirtyDaysMs) &&
        rawTs <= (now + 5 * 60 * 1000)
    )
        ? Math.floor(rawTs)
        : now;

    const cleanCategory = AUDIT_CATEGORIES.includes(category) ? category : 'data';
    const cleanSeverity = VALID_SEVERITIES.has(severity) ? severity : 'info';
    const cleanActorType = VALID_ACTOR_TYPES.has(actorType) ? actorType : 'guest';
    const cleanAction = String(action || 'event').trim().toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 64) || 'event';

    return {
        category: cleanCategory,
        action: cleanAction,
        severity: cleanSeverity,
        actorType: cleanActorType,
        actorUid: actorUid ? String(actorUid).slice(0, 128) : null,
        actorEmail: actorEmail ? String(actorEmail).trim().slice(0, 180) : null,
        actorUsername: actorUsername ? String(actorUsername).trim().replace(/^@+/, '').slice(0, 64) : null,
        targetUid: targetUid ? String(targetUid).slice(0, 128) : null,
        targetId: targetId ? String(targetId).slice(0, 160) : null,
        summary: String(summary || cleanAction.replace(/_/g, ' ')).trim().slice(0, 280),
        details: sanitizeAuditDetails(details),
        source: source === 'client' ? 'client' : 'server',
        ipHash: ipHash ? String(ipHash).slice(0, 32) : null,
        timestamp: new Date(resolvedCreatedAtMs).toISOString(),
        createdAtMs: resolvedCreatedAtMs
    };
}
