// scripts/adminPage.js
// Standalone Admin Console module (/admin via admin.html).
// Uses an isolated named app instance ('nodal-admin') with session-only persistence
// so admin credentials never mix with standard Nodal AI user sessions.

import { FIREBASE_SDK_VERSION, loadFirebaseConfig, getFirebaseConfig } from './firebaseConfig.js';
import { showToastNotification } from './deleteNotification.js';
import { promptOtpVerification } from './authOtp.js';

let adminAuth = null;
let currentAdminUser = null;
let isPendingAdminOtp = false;
let adminSignOutHelper = null;
let activeAdminTab = 'users';
let nextPageToken = null;
let loadedUsers = [];
let loadedLiveSessions = [];
let loadedDeletionRequests = [];
let loadedPendingDeletions = [];
let loadedLogs = [];
let busyUserUids = new Set();
let busyRoomCodes = new Set();
let busyDeletionIds = new Set();
let busyPendingDeletionUids = new Set();
let livePollInterval = null;
let pendingDeletionsCountdownTimer = null;
let activeLiveFilter = 'all'; // 'all' | 'running' | 'finished'
let activeDeletionFilter = 'all'; // 'all' | 'pending' | 'completed' | 'rejected'
let liveSearchQuery = '';
let deletionsSearchQuery = '';
let auditNextBeforeMs = null;
let auditHasMore = false;
let auditTotalMatched = 0;
let userSearchDebounce = null;
let auditSearchDebounce = null;

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function buildAdminAuthHeaders(idToken, includeJson = false) {
    const headers = {
        'x-csrf-token': 'nodal-admin-action'
    };
    if (idToken) {
        headers.Authorization = `Bearer ${idToken}`;
    }
    if (includeJson) {
        headers['Content-Type'] = 'application/json';
    }
    return headers;
}

export function formatAdminActionMeta(action) {
    const map = {
        // Admin governance
        disable_user: { label: 'Account Disabled', badgeClass: 'bg-red-500/20 text-red-300 border-red-500/30' },
        enable_user: { label: 'Account Enabled', badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30' },
        revoke_sessions: { label: 'Sessions Revoked', badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
        set_plan: { label: 'Plan Updated', badgeClass: 'bg-purple-500/20 text-purple-300 border-purple-500/30' },
        set_quota: { label: 'Quota Updated', badgeClass: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/30' },
        set_role: { label: 'Role Updated', badgeClass: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/30' },
        cli_set_role: { label: 'CLI Role Update', badgeClass: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/30' },
        cli_create_admin: { label: 'CLI Admin Created', badgeClass: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/30' },
        reset_cooldown: { label: 'Cooldown Reset', badgeClass: 'bg-blue-500/20 text-blue-300 border-blue-500/30' },
        delete_user: { label: 'Account Deleted', badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-500/30' },
        lock_room: { label: 'Room Locked', badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
        unlock_room: { label: 'Room Unlocked', badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30' },
        pause_room: { label: 'Live Quiz Paused', badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
        resume_room: { label: 'Live Quiz Resumed', badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30' },
        advance_phase: { label: 'Phase Advanced', badgeClass: 'bg-purple-500/20 text-purple-300 border-purple-500/30' },
        broadcast_notice: { label: 'Notice Broadcast', badgeClass: 'bg-blue-500/20 text-blue-300 border-blue-500/30' },
        kick_player: { label: 'Player Removed', badgeClass: 'bg-orange-500/20 text-orange-300 border-orange-500/30' },
        end_session: { label: 'Live Session Ended', badgeClass: 'bg-red-500/20 text-red-300 border-red-500/30' },
        delete_room: { label: 'Room Deleted', badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-500/30' },
        approve_deletion_request: { label: 'Deletion Approved', badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-500/30' },
        complete_deletion_request: { label: 'Deletion Completed', badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30' },
        reject_deletion_request: { label: 'Deletion Rejected', badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
        admin_login: { label: 'Admin Signed In', badgeClass: 'bg-purple-500/20 text-purple-300 border-purple-500/30' },
        admin_logout: { label: 'Admin Signed Out', badgeClass: 'bg-gray-700/70 text-gray-300 border-gray-600/60' },
        admin_access_denied: { label: 'Admin Access Denied', badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-500/30' },
        // Auth
        user_signup: { label: 'User Signed Up', badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30' },
        user_login: { label: 'User Signed In', badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30' },
        user_login_failed: { label: 'Sign-In Failed', badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
        user_logout: { label: 'User Signed Out', badgeClass: 'bg-gray-700/70 text-gray-300 border-gray-600/60' },
        password_reset_requested: { label: 'Password Reset Sent', badgeClass: 'bg-blue-500/20 text-blue-300 border-blue-500/30' },
        email_verification_sent: { label: 'Verification Email Sent', badgeClass: 'bg-blue-500/20 text-blue-300 border-blue-500/30' },
        email_verified: { label: 'Email Verified', badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30' },
        // Account changes
        username_changed: { label: 'Username Changed', badgeClass: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/30' },
        display_name_changed: { label: 'Display Name Changed', badgeClass: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/30' },
        email_change_requested: { label: 'Email Change Requested', badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
        email_changed: { label: 'Email Changed', badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
        password_changed: { label: 'Password Changed', badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
        password_added: { label: 'Password Added', badgeClass: 'bg-blue-500/20 text-blue-300 border-blue-500/30' },
        oauth_linked: { label: 'OAuth Linked', badgeClass: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/30' },
        oauth_unlinked: { label: 'OAuth Unlinked', badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
        puter_migration_completed: { label: 'Puter Migrated to Nodal', badgeClass: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/30' },
        consent_updated: { label: 'Privacy Consent Updated', badgeClass: 'bg-gray-700/70 text-gray-300 border-gray-600/60' },
        // Quiz & Data
        quiz_created: { label: 'Quiz Created', badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30' },
        quiz_modified: { label: 'Quiz Modified', badgeClass: 'bg-blue-500/20 text-blue-300 border-blue-500/30' },
        quiz_deleted: { label: 'Quiz Deleted', badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-500/30' },
        quiz_takes_deleted: { label: 'Retake History Deleted', badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-500/30' },
        quiz_taken: { label: 'Quiz Completed', badgeClass: 'bg-purple-500/20 text-purple-300 border-purple-500/30' },
        quiz_imported: { label: 'Quiz Imported', badgeClass: 'bg-blue-500/20 text-blue-300 border-blue-500/30' },
        quiz_exported: { label: 'Quiz Exported', badgeClass: 'bg-gray-700/70 text-gray-300 border-gray-600/60' },
        backup_exported: { label: 'Backup Exported', badgeClass: 'bg-gray-700/70 text-gray-300 border-gray-600/60' },
        backup_imported: { label: 'Backup Imported', badgeClass: 'bg-blue-500/20 text-blue-300 border-blue-500/30' },
        history_cleared: { label: 'History Cleared', badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
        cloud_sync_completed: { label: 'Cloud Sync Completed', badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30' },
        data_deletion_requested: { label: 'Data Deletion Requested', badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-500/30' },
        account_deleted: { label: 'Account Data Deleted', badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-500/30' },
        storage_quota_exceeded: { label: 'Storage Quota Reached', badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
        // AI
        gemini_generate_success: { label: 'Gemini AI Generated', badgeClass: 'bg-purple-500/20 text-purple-300 border-purple-500/30' },
        gemini_generate_failed: { label: 'Gemini AI Failed', badgeClass: 'bg-red-500/20 text-red-300 border-red-500/30' },
        gemini_quota_exceeded: { label: 'Gemini Quota Exceeded', badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
        gemini_security_blocked: { label: 'Gemini Prompt Blocked', badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-500/30' },
        ai_puter_generate: { label: 'Puter AI Triggered', badgeClass: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/30' },
        // Live & Sharing & Offline
        live_room_created: { label: 'Live Room Created', badgeClass: 'bg-purple-500/20 text-purple-300 border-purple-500/30' },
        live_room_started: { label: 'Live Quiz Started', badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30' },
        live_room_joined: { label: 'Live Room Joined', badgeClass: 'bg-blue-500/20 text-blue-300 border-blue-500/30' },
        live_room_ended: { label: 'Live Session Ended', badgeClass: 'bg-gray-700/70 text-gray-300 border-gray-600/60' },
        live_room_host_action: { label: 'Host Room Action', badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
        live_session_archived: { label: 'Live Report Archived', badgeClass: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/30' },
        live_report_deleted: { label: 'Hosted Live Report Deleted', badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-500/30' },
        live_joined_deleted: { label: 'Joined Live Record Deleted', badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-500/30' },
        share_link_created: { label: 'Share Link Created', badgeClass: 'bg-blue-500/20 text-blue-300 border-blue-500/30' },
        share_link_disabled: { label: 'Share Link Disabled', badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
        share_link_opened: { label: 'Shared Quiz Opened', badgeClass: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/30' },
        share_link_shortened: { label: 'Share Link Shortened', badgeClass: 'bg-blue-500/20 text-blue-300 border-blue-500/30' },
        offline_quiz_downloaded: { label: 'Offline Quiz Saved', badgeClass: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/30' },
        offline_quiz_renewed: { label: 'Offline Quiz Renewed', badgeClass: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/30' },
        offline_quiz_removed: { label: 'Offline Quiz Removed', badgeClass: 'bg-gray-700/70 text-gray-300 border-gray-600/60' }
    };
    return map[action] || {
        label: String(action || 'System Event').replace(/_/g, ' '),
        badgeClass: 'bg-gray-700/70 text-gray-300 border-gray-600/60'
    };
}

function formatDateTime(msOrIso) {
    if (!msOrIso) return '—';
    const ts = typeof msOrIso === 'number' ? msOrIso : Date.parse(msOrIso);
    if (!Number.isFinite(ts) || ts <= 0) return '—';
    try {
        return new Date(ts).toLocaleString(undefined, {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
            hour: 'numeric',
            minute: '2-digit'
        });
    } catch {
        return new Date(ts).toISOString();
    }
}

function formatLastOnline(isoOrMs, rawMs) {
    if (!isoOrMs && !rawMs) return '<span class="text-gray-500">Never</span>';
    const ts = typeof rawMs === 'number' && Number.isFinite(rawMs) ? rawMs : (typeof isoOrMs === 'string' ? Date.parse(isoOrMs) : 0);
    if (!Number.isFinite(ts) || ts <= 0) return '<span class="text-gray-500">Never</span>';
    const now = Date.now();
    const diff = now - ts;
    const relative = diff < 0 ? 'just now'
        : diff < 60000 ? 'just now'
        : diff < 3600000 ? `${Math.floor(diff / 60000)} min ago`
        : diff < 86400000 ? `${Math.floor(diff / 3600000)} hr ago`
        : diff < 604800000 ? `${Math.floor(diff / 86400000)} day ago`
        : `${Math.floor(diff / 604800000)} wk ago`;
    const exact = new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    return `<span class="text-cyan-300 font-medium" title="${exact}">${relative}</span>`;
}

function formatAdminLoginError(err) {
    if (err?.cancelled || err?.code === 'admin/otp-cancelled') {
        return 'Email verification was cancelled. Please sign in again to verify your identity.';
    }
    const code = err?.code || '';
    switch (code) {
        case 'ADMIN_OTP_REQUIRED':
        case 'admin/otp-required':
            return 'Email verification was not completed. Please sign in again and enter your 6-digit verification code.';
        case 'auth/invalid-credential':
        case 'auth/wrong-password':
        case 'auth/user-not-found':
            return 'Incorrect email or password.';
        case 'auth/invalid-email':
            return 'Please enter a valid email address.';
        case 'auth/too-many-requests':
            return 'Too many failed attempts. Please wait a moment and try again.';
        case 'auth/user-disabled':
            return 'This administrator account is currently disabled.';
        case 'admin/not-authorized':
            return 'Access Denied: This account does not have administrator privileges.';
        case 'admin/not-configured':
            return 'Admin Console authentication is not configured on this environment yet.';
        default:
            return err?.message || 'Unable to sign in to Admin Console.';
    }
}

function showToast(message, tone = 'info') {
    return showToastNotification(message, tone);
}

function showModal({ title, messageHtml, confirmText = 'Confirm', cancelText = 'Cancel', isDestructive = false, showCancel = true, inputPlaceholder = '', initialInputValue = '' }) {
    return new Promise((resolve) => {
        const modal = document.getElementById('admin-modal');
        const titleEl = document.getElementById('admin-modal-title');
        const msgEl = document.getElementById('admin-modal-message');
        const inputWrap = document.getElementById('admin-modal-input-wrap');
        const inputEl = document.getElementById('admin-modal-input');
        const confirmBtn = document.getElementById('admin-modal-confirm-btn');
        const cancelBtn = document.getElementById('admin-modal-cancel-btn');
        if (!modal || !titleEl || !msgEl || !confirmBtn || !cancelBtn) {
            resolve(null);
            return;
        }

        const hasPromptInput = Boolean(inputPlaceholder);
        if (inputWrap && inputEl) {
            inputWrap.classList.toggle('hidden', !hasPromptInput);
            inputEl.placeholder = inputPlaceholder || '';
            inputEl.value = initialInputValue || '';
        }

        titleEl.textContent = title || 'Notice';
        msgEl.innerHTML = messageHtml || '';
        confirmBtn.textContent = confirmText;
        cancelBtn.textContent = cancelText;
        cancelBtn.classList.toggle('hidden', !showCancel);
        confirmBtn.className = isDestructive
            ? 'px-4 py-2 rounded-xl text-xs sm:text-sm font-bold bg-red-600 hover:bg-red-500 text-white transition cursor-pointer'
            : 'px-4 py-2 rounded-xl text-xs sm:text-sm font-bold bg-purple-600 hover:bg-purple-500 text-white transition cursor-pointer';

        const cleanup = (result) => {
            modal.classList.add('hidden');
            confirmBtn.onclick = null;
            cancelBtn.onclick = null;
            modal.onclick = null;
            if (inputWrap && inputEl) {
                inputEl.onkeydown = null;
                inputWrap.classList.add('hidden');
            }
            resolve(result);
        };

        confirmBtn.onclick = () => cleanup(hasPromptInput ? (inputEl?.value || '') : true);
        cancelBtn.onclick = () => cleanup(hasPromptInput ? null : false);
        if (hasPromptInput && inputEl) {
            inputEl.onkeydown = (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    cleanup(inputEl.value || '');
                }
            };
        }
        modal.onclick = (e) => {
            if (e.target === modal && showCancel) cleanup(hasPromptInput ? null : false);
        };
        modal.classList.remove('hidden');
        if (hasPromptInput && inputEl) {
            setTimeout(() => inputEl.focus(), 40);
        }
    });
}

function showLoginError(message = '') {
    const el = document.getElementById('admin-login-error');
    if (!el) return;
    if (!message) {
        el.classList.add('hidden');
        el.textContent = '';
        return;
    }
    el.textContent = message;
    el.classList.remove('hidden');
}

function showStatusBanner(message = '', tone = 'error') {
    const el = document.getElementById('admin-status-banner');
    if (!el) return;
    if (!message) {
        el.classList.add('hidden');
        el.textContent = '';
        return;
    }
    const toneClass = tone === 'amber'
        ? 'bg-amber-950/40 border-amber-500/40 text-amber-200'
        : 'bg-red-950/40 border-red-500/40 text-red-200';
    el.className = `rounded-xl border px-4 py-3 text-xs sm:text-sm ${toneClass}`;
    el.textContent = message;
    el.classList.remove('hidden');
}

function switchPortalScreen(isAuthenticatedAdmin) {
    const authScreen = document.getElementById('admin-auth-screen');
    const dashScreen = document.getElementById('admin-dashboard-screen');
    if (authScreen) authScreen.classList.toggle('hidden', isAuthenticatedAdmin);
    if (dashScreen) dashScreen.classList.toggle('hidden', !isAuthenticatedAdmin);
}

async function getIsolatedAdminAuth() {
    if (adminAuth) return adminAuth;
    await loadFirebaseConfig();
    const cfg = getFirebaseConfig();
    if (!cfg || !cfg.apiKey || !cfg.projectId) {
        throw Object.assign(new Error('Admin authentication is not configured.'), { code: 'admin/not-configured' });
    }
    const [{ initializeApp, getApps, getApp }, { getAuth, setPersistence, browserSessionPersistence }] = await Promise.all([
        import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-app.js`),
        import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-auth.js`)
    ]);
    const app = getApps().some((a) => a.name === 'nodal-admin')
        ? getApp('nodal-admin')
        : initializeApp(cfg, 'nodal-admin');
    adminAuth = getAuth(app);
    await setPersistence(adminAuth, browserSessionPersistence).catch(() => {});
    return adminAuth;
}

function clearAdminClientState() {
    currentAdminUser = null;
    loadedUsers = [];
    loadedLiveSessions = [];
    loadedDeletionRequests = [];
    loadedPendingDeletions = [];
    loadedLogs = [];
    busyPendingDeletionUids.clear();
    updateLivePollingTimer();
    updatePendingDeletionsCountdownTimer();
}

async function clearAdminOtpSessionCookie() {
    await fetch('/api/admin/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: buildAdminAuthHeaders(null, false)
    }).catch(() => {});
}

async function verifyAdminServerSession(user) {
    if (!user) {
        throw Object.assign(new Error('Administrator session unavailable.'), { code: 'ADMIN_OTP_REQUIRED' });
    }
    const idToken = await user.getIdToken(false);
    const res = await fetch('/api/admin/session', {
        method: 'GET',
        credentials: 'same-origin',
        headers: buildAdminAuthHeaders(idToken, false)
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
        const err = new Error(payload?.error || `Admin verification failed (${res.status}).`);
        err.status = res.status;
        err.code = payload?.code || (res.status === 403 ? 'ADMIN_OTP_REQUIRED' : '');
        throw err;
    }
    return payload;
}

async function fetchAdminJson(url, options = {}, forceTokenRefresh = false) {
    if (!currentAdminUser) {
        throw new Error('Administrator session unavailable. Please sign in again.');
    }
    const idToken = await currentAdminUser.getIdToken(forceTokenRefresh);
    const headers = buildAdminAuthHeaders(idToken, Boolean(options.body));
    const res = await fetch(url, {
        ...options,
        credentials: 'same-origin',
        headers: {
            ...headers,
            ...(options.headers || {})
        }
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
        const err = new Error(payload?.error || `Admin request failed (${res.status})`);
        err.status = res.status;
        err.code = payload?.code || '';
        if (res.status === 403 && err.code === 'ADMIN_OTP_REQUIRED') {
            clearAdminClientState();
            switchPortalScreen(false);
            if (adminSignOutHelper) {
                await adminSignOutHelper().catch(() => {});
            }
            showLoginError(formatAdminLoginError({ code: 'ADMIN_OTP_REQUIRED' }));
        }
        throw err;
    }
    return payload;
}

function renderMetrics(data) {
    const map = {
        'admin-metric-total': data?.totalUsers ?? '—',
        'admin-metric-pro': data?.proSubscribers ?? '—',
        'admin-metric-migrations': data?.completedMigrations ?? '—',
        'admin-metric-rooms': data?.activeMultiplayerRooms ?? '—',
        'admin-metric-active': data?.activeUsers ?? '—',
        'admin-metric-disabled': data?.disabledUsers ?? '—',
        'admin-metric-verified': data?.verifiedUsers ?? '—',
        'admin-metric-admins': data?.adminCount ?? '—'
    };
    for (const [id, val] of Object.entries(map)) {
        const el = document.getElementById(id);
        if (el) el.textContent = String(val);
    }
    const delBadge = document.getElementById('admin-deletions-count-badge');
    if (delBadge && typeof data?.pendingDeletionRequests === 'number') {
        delBadge.textContent = String(data.pendingDeletionRequests);
    }
}

function renderUsersList() {
    const listEl = document.getElementById('admin-users-list');
    const emptyEl = document.getElementById('admin-users-empty');
    const loadMoreBtn = document.getElementById('admin-load-more-btn');
    if (!listEl) return;

    if (!loadedUsers.length) {
        listEl.innerHTML = '';
        if (emptyEl) emptyEl.classList.remove('hidden');
        if (loadMoreBtn) loadMoreBtn.classList.add('hidden');
        return;
    }

    if (emptyEl) emptyEl.classList.add('hidden');
    if (loadMoreBtn) loadMoreBtn.classList.toggle('hidden', !nextPageToken);

    const selfUid = currentAdminUser?.uid || '';

    listEl.innerHTML = loadedUsers.map((user) => {
        const isSelf = user.uid === selfUid;
        const isBusy = busyUserUids.has(user.uid);
        const primaryName = escapeHtml(user.displayName || user.email || user.username || 'Nodal User');
        const usernameText = user.username ? `@${escapeHtml(user.username)}` : 'No username';
        const emailText = escapeHtml(user.email || 'No email');
        const uidSafe = escapeHtml(user.uid);

        const roleBadge = user.role === 'admin'
            ? '<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-purple-500/20 text-purple-300 border border-purple-500/30">Admin</span>'
            : '';
        const statusBadge = user.disabled
            ? '<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-red-500/20 text-red-300 border border-red-500/30">Disabled</span>'
            : '<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">Active</span>';
        const planBadge = user.plan === 'pro'
            ? '<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/30">Pro</span>'
            : '<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-gray-700/70 text-gray-300 border border-gray-600/60">Free</span>';
        const verifiedBadge = user.emailVerified
            ? '<span class="px-2 py-0.5 rounded-full text-[11px] font-medium bg-blue-500/15 text-blue-300 border border-blue-500/25">Verified</span>'
            : '<span class="px-2 py-0.5 rounded-full text-[11px] font-medium bg-gray-800 text-gray-400 border border-gray-700">Unverified</span>';
        const migBadge = user.migratedFromPuter
            ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-medium bg-cyan-500/15 text-cyan-300 border border-cyan-500/25">Migrated (${Number(user.importedQuizCount) || 0})</span>`
            : '';
        const effQuota = user.effectiveQuota || {
            maxStorageLabel: user.plan === 'pro' ? '250 MB' : '50 MB',
            maxGenerationsPerWindow: user.plan === 'pro' ? 25 : 5,
            shortTermMax: 1,
            isCustom: false
        };
        const customQuotaBadge = effQuota.isCustom
            ? '<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-cyan-500/20 text-cyan-300 border border-cyan-500/35">Custom Quota</span>'
            : '';
        const quotaSummaryText = `${escapeHtml(effQuota.maxStorageLabel)} Cloud • ${effQuota.maxGenerationsPerWindow}/3h • ${effQuota.shortTermMax}/3m`;

        const disabledAttr = isBusy ? 'disabled' : '';
        const busyOpacity = isBusy ? 'opacity-60 pointer-events-none' : '';
        const toggleDisabledAction = user.disabled ? 'enable_user' : 'disable_user';
        const toggleDisabledLabel = user.disabled ? 'Enable' : 'Disable';
        const togglePlanTarget = user.plan === 'pro' ? 'free' : 'pro';
        const togglePlanLabel = user.plan === 'pro' ? 'Set Free' : 'Grant Pro';
        const toggleRoleTarget = user.role === 'admin' ? 'user' : 'admin';
        const toggleRoleLabel = user.role === 'admin' ? 'Remove Admin' : 'Make Admin';

        return `
            <div class="bg-gray-800/80 border border-gray-700/70 rounded-2xl p-4 space-y-3 ${busyOpacity}" data-admin-uid="${uidSafe}">
                <div class="min-w-0 space-y-1">
                    <div class="flex items-center gap-2 flex-wrap">
                        <span class="text-sm sm:text-base font-bold text-white break-words">${primaryName}</span>
                        ${roleBadge}
                        ${statusBadge}
                        ${planBadge}
                        ${verifiedBadge}
                        ${migBadge}
                        ${customQuotaBadge}
                    </div>
                    <p class="text-xs text-gray-300 break-all">${emailText} <span class="text-gray-500 mx-1">•</span> <span class="text-blue-300 font-mono">${usernameText}</span></p>
                    <div class="flex items-center gap-2 flex-wrap text-[11px] text-gray-400">
                        <span class="font-mono bg-gray-900/80 border border-gray-700/70 px-2 py-0.5 rounded">UID: ${uidSafe}</span>
                        <button type="button" class="admin-copy-uid-btn text-purple-300 hover:text-purple-200 underline bg-transparent border-0 p-0 cursor-pointer" data-uid="${uidSafe}">Copy UID</button>
                        <span class="px-2 py-0.5 rounded bg-gray-900/70 border border-gray-700/60 text-cyan-200 font-medium">Quota: ${quotaSummaryText}</span>
                        <span>Joined: ${escapeHtml(formatDateTime(user.createdAt))}</span>
                        <span>Last Sign-In: ${escapeHtml(formatDateTime(user.lastSignInAt))}</span>
                        <span class="last-online-cell" title="${escapeHtml(formatDateTime(user.lastOnlineAt))}">Last Online: ${formatLastOnline(user.lastOnlineAt, user.lastOnlineAtMs)}</span>
                    </div>
                </div>
                <div class="flex flex-wrap gap-2 pt-2 border-t border-gray-700/50">
                    <button type="button" ${isSelf ? 'disabled title="Cannot disable your active session"' : disabledAttr}
                        class="admin-user-action-btn px-3 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer ${user.disabled ? 'bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-200 border-emerald-500/40' : 'bg-amber-600/20 hover:bg-amber-600/30 text-amber-200 border-amber-500/40'} ${isSelf ? 'opacity-40 cursor-not-allowed' : ''}"
                        data-action="${toggleDisabledAction}" data-uid="${uidSafe}" data-email="${emailText}">
                        ${toggleDisabledLabel}
                    </button>
                    <button type="button" ${disabledAttr}
                        class="admin-user-action-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-purple-600/20 hover:bg-purple-600/30 text-purple-200 border border-purple-500/40 transition cursor-pointer"
                        data-action="set_plan" data-plan="${togglePlanTarget}" data-uid="${uidSafe}" data-email="${emailText}">
                        ${togglePlanLabel}
                    </button>
                    <button type="button" ${disabledAttr}
                        class="admin-edit-quota-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-cyan-600/20 hover:bg-cyan-600/30 text-cyan-200 border border-cyan-500/40 transition cursor-pointer"
                        data-uid="${uidSafe}">
                        Edit Quota
                    </button>
                    <button type="button" ${disabledAttr}
                        class="admin-user-action-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600/20 hover:bg-blue-600/30 text-blue-200 border border-blue-500/40 transition cursor-pointer"
                        data-action="reset_cooldown" data-uid="${uidSafe}" data-email="${emailText}">
                        Reset Cooldown
                    </button>
                    <button type="button" ${disabledAttr}
                        class="admin-user-action-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-gray-700/70 hover:bg-gray-600 text-gray-200 border border-gray-600 transition cursor-pointer"
                        data-action="revoke_sessions" data-uid="${uidSafe}" data-email="${emailText}">
                        Revoke Sessions
                    </button>
                    <button type="button" ${isSelf && user.role === 'admin' ? 'disabled title="Cannot demote your own admin role"' : disabledAttr}
                        class="admin-user-action-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-200 border border-indigo-500/40 transition cursor-pointer ${isSelf && user.role === 'admin' ? 'opacity-40 cursor-not-allowed' : ''}"
                        data-action="set_role" data-role="${toggleRoleTarget}" data-uid="${uidSafe}" data-email="${emailText}">
                        ${toggleRoleLabel}
                    </button>
                    <button type="button"
                        class="admin-view-logs-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-gray-700/60 hover:bg-gray-700 text-purple-200 border border-purple-500/40 transition cursor-pointer"
                        data-uid="${uidSafe}">
                        View Logs
                    </button>
                    <button type="button" ${isSelf ? 'disabled title="Cannot delete your own admin account"' : disabledAttr}
                        class="admin-user-action-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-red-600/20 hover:bg-red-600/30 text-red-200 border border-red-500/40 transition cursor-pointer ml-auto ${isSelf ? 'opacity-40 cursor-not-allowed' : ''}"
                        data-action="delete_user" data-uid="${uidSafe}" data-email="${emailText}">
                        Delete Account
                    </button>
                </div>
            </div>
        `;
    }).join('');
}

function getAuditSeverityBadgeClass(severity) {
    switch (String(severity || 'info').toLowerCase()) {
        case 'critical':
            return 'bg-rose-500/20 text-rose-300 border-rose-500/40';
        case 'error':
            return 'bg-red-500/20 text-red-300 border-red-500/30';
        case 'warning':
            return 'bg-amber-500/20 text-amber-300 border-amber-500/30';
        default:
            return 'bg-blue-500/15 text-blue-300 border-blue-500/30';
    }
}

function getAuditActorBadgeClass(actorType) {
    switch (String(actorType || 'guest').toLowerCase()) {
        case 'admin':
            return 'bg-purple-500/20 text-purple-200 border-purple-500/35';
        case 'user':
            return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
        case 'system':
            return 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30';
        default:
            return 'bg-gray-700/70 text-gray-300 border-gray-600/60';
    }
}

function renderAuditLogs() {
    const listEl = document.getElementById('admin-audit-list');
    const emptyEl = document.getElementById('admin-audit-empty');
    const countEl = document.getElementById('admin-audit-count');
    const loadMoreBtn = document.getElementById('admin-audit-load-more-btn');

    if (countEl) {
        countEl.textContent = loadedLogs.length
            ? `Showing ${loadedLogs.length} of ${Math.max(loadedLogs.length, auditTotalMatched)} matching events`
            : 'No matching events';
    }
    if (loadMoreBtn) {
        loadMoreBtn.classList.toggle('hidden', !auditHasMore || !auditNextBeforeMs);
    }
    if (!listEl) return;

    if (!loadedLogs.length) {
        listEl.innerHTML = '';
        if (emptyEl) emptyEl.classList.remove('hidden');
        return;
    }
    if (emptyEl) emptyEl.classList.add('hidden');

    listEl.innerHTML = loadedLogs.map((entry) => {
        const meta = formatAdminActionMeta(entry.action);
        const category = escapeHtml(String(entry.category || 'data').toUpperCase());
        const severity = String(entry.severity || 'info').toLowerCase();
        const actorType = String(entry.actorType || (entry.actorUid ? 'user' : 'guest')).toLowerCase();
        const actorTypeLabel = actorType.charAt(0).toUpperCase() + actorType.slice(1);
        const when = escapeHtml(formatDateTime(entry.createdAtMs || entry.timestamp));
        const summary = escapeHtml(entry.summary || meta.label);

        const chips = [];
        if (entry.actorEmail) {
            const safe = escapeHtml(entry.actorEmail);
            chips.push(`<button type="button" class="admin-audit-chip px-2 py-0.5 rounded bg-gray-900/80 hover:bg-gray-700 border border-gray-700 text-gray-200 font-mono text-[11px] cursor-pointer" data-audit-filter-value="${safe}" title="Filter logs by ${safe}">${safe}</button>`);
        }
        if (entry.actorUsername) {
            const safe = escapeHtml(entry.actorUsername);
            chips.push(`<button type="button" class="admin-audit-chip px-2 py-0.5 rounded bg-gray-900/80 hover:bg-gray-700 border border-gray-700 text-blue-300 font-mono text-[11px] cursor-pointer" data-audit-filter-value="${safe}" title="Filter logs by @${safe}">@${safe}</button>`);
        }
        if (entry.actorUid) {
            const safe = escapeHtml(entry.actorUid);
            chips.push(`<button type="button" class="admin-audit-chip px-2 py-0.5 rounded bg-gray-900/80 hover:bg-gray-700 border border-gray-700 text-purple-300 font-mono text-[11px] cursor-pointer" data-audit-filter-value="${safe}" title="Filter logs by UID ${safe}">Actor UID: ${safe}</button>`);
        } else if (actorType === 'guest') {
            chips.push('<span class="px-2 py-0.5 rounded bg-gray-900/60 border border-gray-700/60 text-gray-400 text-[11px]">Unauthenticated Guest</span>');
        }
        if (entry.targetUid && entry.targetUid !== entry.actorUid) {
            const safe = escapeHtml(entry.targetUid);
            chips.push(`<button type="button" class="admin-audit-chip px-2 py-0.5 rounded bg-gray-900/80 hover:bg-gray-700 border border-gray-700 text-cyan-300 font-mono text-[11px] cursor-pointer" data-audit-filter-value="${safe}" title="Filter logs by Target UID ${safe}">Target UID: ${safe}</button>`);
        }
        if (entry.targetId) {
            const safe = escapeHtml(entry.targetId);
            chips.push(`<button type="button" class="admin-audit-chip px-2 py-0.5 rounded bg-gray-900/80 hover:bg-gray-700 border border-gray-700 text-amber-300 font-mono text-[11px] cursor-pointer" data-audit-filter-value="${safe}" title="Filter logs by Target ${safe}">Target: ${safe}</button>`);
        }

        const hasDetails = entry.details && typeof entry.details === 'object' && Object.keys(entry.details).length > 0;
        const prettyDetails = hasDetails ? escapeHtml(JSON.stringify(entry.details, null, 2)) : '';

        return `
            <div class="bg-gray-800/75 border border-gray-700/60 rounded-xl p-3.5 space-y-2">
                <div class="flex items-center justify-between gap-2 flex-wrap">
                    <div class="flex items-center gap-1.5 flex-wrap">
                        <span class="px-2 py-0.5 rounded-full text-[11px] font-semibold border ${meta.badgeClass}">${escapeHtml(meta.label)}</span>
                        <span class="px-2 py-0.5 rounded-full text-[10px] font-bold tracking-wide border bg-gray-900/80 text-gray-300 border-gray-700">${category}</span>
                        <span class="px-2 py-0.5 rounded-full text-[10px] font-semibold border ${getAuditActorBadgeClass(actorType)}">${escapeHtml(actorTypeLabel)}</span>
                        <span class="px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase border ${getAuditSeverityBadgeClass(severity)}">${escapeHtml(severity)}</span>
                        ${entry.source === 'client' ? '<span class="px-1.5 py-0.5 rounded text-[10px] bg-gray-900/60 text-gray-400 border border-gray-700/50">Client</span>' : ''}
                    </div>
                    <span class="text-[11px] text-gray-400 shrink-0">${when}</span>
                </div>
                <p class="text-xs text-gray-100 font-medium break-words">${summary}</p>
                ${chips.length ? `<div class="flex flex-wrap items-center gap-1.5">${chips.join('')}</div>` : ''}
                ${hasDetails ? `
                    <details class="text-[11px]">
                        <summary class="text-gray-400 hover:text-gray-200 cursor-pointer select-none">View details</summary>
                        <pre class="mt-1.5 p-2.5 rounded-lg bg-gray-950/70 border border-gray-800 font-mono text-[11px] text-gray-300 overflow-x-auto whitespace-pre-wrap break-all">${prettyDetails}</pre>
                    </details>
                ` : ''}
            </div>
        `;
    }).join('');
}

async function loadAdminUsers({ append = false } = {}) {
    const skel = document.getElementById('admin-users-skeleton');
    const listEl = document.getElementById('admin-users-list');
    if (!append) {
        if (skel) skel.classList.remove('hidden');
        if (listEl) listEl.classList.add('hidden');
    }

    const search = (document.getElementById('admin-user-search')?.value || '').trim();
    const plan = document.getElementById('admin-filter-plan')?.value || 'all';
    const migration = document.getElementById('admin-filter-migration')?.value || 'all';
    const status = document.getElementById('admin-filter-status')?.value || 'all';

    const params = new URLSearchParams({
        pageSize: '50',
        plan,
        migration,
        status
    });
    if (search) params.set('search', search);
    if (append && nextPageToken) params.set('pageToken', nextPageToken);

    try {
        const data = await fetchAdminJson(`/api/admin/users?${params.toString()}`);
        const pageUsers = Array.isArray(data?.users) ? data.users : [];
        loadedUsers = append ? [...loadedUsers, ...pageUsers] : pageUsers;
        nextPageToken = data?.nextPageToken || null;
        renderUsersList();
    } finally {
        if (skel) skel.classList.add('hidden');
        if (listEl) listEl.classList.remove('hidden');
    }
}

function renderLiveSessionsList() {
    const listEl = document.getElementById('admin-live-list');
    const emptyEl = document.getElementById('admin-live-empty');
    const badgeEl = document.getElementById('admin-live-count-badge');
    if (badgeEl) badgeEl.textContent = String(loadedLiveSessions.length);
    if (!listEl) return;

    const q = liveSearchQuery.trim().toLowerCase();
    const filteredSessions = loadedLiveSessions.filter((room) => {
        const isFin = room.status === 'finished';
        if (activeLiveFilter === 'running' && isFin) return false;
        if (activeLiveFilter === 'finished' && !isFin) return false;
        if (q) {
            const playerTerms = Array.isArray(room.players)
                ? room.players.flatMap((p) => [p?.nickname, p?.uid])
                : [];
            const haystack = [
                room.roomCode,
                room.quizTitle,
                room.hostName,
                room.hostUid,
                room.status,
                ...playerTerms
            ]
                .filter(Boolean)
                .join(' ')
                .toLowerCase();
            if (!haystack.includes(q)) return false;
        }
        return true;
    });

    if (!filteredSessions.length) {
        listEl.innerHTML = '';
        if (emptyEl) {
            if (q) {
                emptyEl.textContent = 'No live quiz sessions match your search.';
            } else {
                emptyEl.textContent = activeLiveFilter === 'running'
                    ? 'No running live quiz sessions right now.'
                    : (activeLiveFilter === 'finished' ? 'No finished live quiz sessions yet.' : 'No live quiz sessions recorded yet.');
            }
            emptyEl.classList.remove('hidden');
        }
        return;
    }

    if (emptyEl) emptyEl.classList.add('hidden');

    const statusBadgeClassMap = {
        lobby: 'bg-blue-500/20 text-blue-300 border-blue-500/30',
        active: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30',
        question: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30',
        reveal: 'bg-amber-500/20 text-amber-300 border-amber-500/30',
        leaderboard: 'bg-purple-500/20 text-purple-300 border-purple-500/30',
        finished: 'bg-gray-700/70 text-gray-300 border-gray-600/60'
    };

    listEl.innerHTML = filteredSessions.map((room) => {
        const codeSafe = escapeHtml(room.roomCode);
        const titleSafe = escapeHtml(room.quizTitle || 'Untitled Live Quiz');
        const hostSafe = escapeHtml(room.hostName || room.hostUid || 'Host');
        const statusCls = statusBadgeClassMap[room.status] || statusBadgeClassMap.lobby;
        const isBusy = busyRoomCodes.has(room.roomCode);
        const isFinished = room.status === 'finished';
        const qLabel = room.totalQuestions > 0
            ? `Q${Math.min(room.totalQuestions, room.currentQuestionIndex + 1)} / ${room.totalQuestions}`
            : '0 questions';
        const modeChips = [
            room.pacingMode === 'self_paced' ? 'Self-Paced' : 'Wait-All',
            room.questionOrderMode === 'per_player' ? 'Per-Player Random' : null,
            room.hostParticipating ? 'Host Playing' : null,
            room.archivedOnly ? 'Archived Report' : null,
            room.paused ? (room.pausedBy === 'admin' ? 'Paused by Admin' : 'Paused by Host') : null
        ].filter(Boolean);

        const playersHtml = room.players.length > 0
            ? room.players.map((p) => {
                const pUid = escapeHtml(p.uid);
                const pName = escapeHtml(p.nickname || 'Player');
                return `
                    <div class="flex items-center justify-between gap-2 bg-gray-900/60 border border-gray-700/60 rounded-lg px-2.5 py-1.5 text-xs">
                        <div class="flex items-center gap-2 min-w-0">
                            <span class="w-2 h-2 rounded-full shrink-0 ${p.connected ? 'bg-emerald-400' : 'bg-gray-500'}" title="${p.connected ? 'Connected' : 'Offline'}" aria-hidden="true"></span><span class="sr-only">${p.connected ? 'Connected' : 'Offline'}</span>
                            <span class="font-medium text-white truncate">${pName}</span>
                            ${p.isHost ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-purple-500/25 text-purple-200 border border-purple-500/40 shrink-0">Host</span>' : ''}
                            <span class="font-mono text-purple-300 shrink-0">${Number(p.score) || 0} pts</span>
                        </div>
                        ${(p.isHost || isFinished) ? '' : `<button type="button" ${isBusy ? 'disabled' : ''} class="admin-kick-player-btn px-2 py-0.5 rounded bg-red-500/15 hover:bg-red-500/30 text-red-300 border border-red-500/30 text-[11px] font-semibold cursor-pointer shrink-0" data-room="${codeSafe}" data-player-uid="${pUid}" data-player-name="${pName}">Kick</button>`}
                    </div>
                `;
            }).join('')
            : '<p class="text-[11px] text-gray-400 italic">No players in room yet.</p>';

        return `
            <div class="bg-gray-800/80 border border-gray-700/70 rounded-2xl p-4 space-y-3 ${isBusy ? 'opacity-60 pointer-events-none' : ''}">
                <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div class="min-w-0 space-y-1">
                        <div class="flex items-center gap-2 flex-wrap">
                            <span class="font-mono text-sm font-bold px-2.5 py-0.5 rounded-lg bg-purple-500/20 text-purple-200 border border-purple-500/40">${codeSafe}</span>
                            <span class="text-sm sm:text-base font-bold text-white break-words">${titleSafe}</span>
                            <span class="px-2 py-0.5 rounded-full text-[11px] font-semibold uppercase border ${statusCls}">${escapeHtml(room.status)}</span>
                            ${room.locked ? '<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/30">Locked</span>' : ''}
                            ${modeChips.map((c) => `<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-gray-700/70 text-gray-200 border border-gray-600/70">${escapeHtml(c)}</span>`).join('')}
                        </div>
                        <p class="text-xs text-gray-300">Host: <span class="text-white font-medium">${hostSafe}</span> <span class="text-gray-500 mx-1">•</span> ${qLabel} (${room.questionDurationSec}s) <span class="text-gray-500 mx-1">•</span> Players: <strong>${room.connectedCount}</strong>/${room.playerCount} online <span class="text-gray-500 mx-1">•</span> Created ${escapeHtml(formatDateTime(room.createdAt))}</p>
                        ${room.adminNotice?.message ? `<p class="text-[11px] text-blue-300 bg-blue-950/40 border border-blue-500/30 rounded-lg px-2.5 py-1">Active Notice: ${escapeHtml(room.adminNotice.message)}</p>` : ''}
                    </div>
                    <div class="flex items-center gap-2 self-start shrink-0">
                        <button type="button" class="admin-room-logs-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-gray-800 hover:bg-gray-700 text-purple-200 border border-purple-500/40 transition cursor-pointer" data-room="${codeSafe}">Room Logs</button>
                        <button type="button" class="admin-copy-room-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-gray-700 hover:bg-gray-600 text-gray-200 border border-gray-600 transition cursor-pointer" data-room="${codeSafe}">Copy Code</button>
                    </div>
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">${playersHtml}</div>

                ${(!isFinished || !room.archivedOnly) ? `
                <div class="flex flex-wrap gap-2 pt-2 border-t border-gray-700/50">
                    ${!isFinished ? `
                        <button type="button" ${isBusy ? 'disabled' : ''} class="admin-live-action-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-purple-600/25 hover:bg-purple-600/40 text-purple-200 border border-purple-500/40 transition cursor-pointer" data-action="advance_phase" data-room="${codeSafe}">Advance Phase</button>
                        <button type="button" ${isBusy ? 'disabled' : ''} class="admin-live-action-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-600/20 hover:bg-amber-600/35 text-amber-200 border border-amber-500/40 transition cursor-pointer" data-action="${room.paused ? 'resume_room' : 'pause_room'}" data-room="${codeSafe}">${room.paused ? 'Resume' : 'Pause'}</button>
                        <button type="button" ${isBusy ? 'disabled' : ''} class="admin-live-action-btn px-3 py-1.5 rounded-lg text-xs font-semibold ${room.locked ? 'bg-emerald-600/20 hover:bg-emerald-600/35 text-emerald-200 border-emerald-500/40' : 'bg-amber-600/20 hover:bg-amber-600/35 text-amber-200 border-amber-500/40'} border transition cursor-pointer" data-action="${room.locked ? 'unlock_room' : 'lock_room'}" data-room="${codeSafe}">${room.locked ? 'Unlock Join' : 'Lock Join'}</button>
                        <button type="button" ${isBusy ? 'disabled' : ''} class="admin-live-action-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600/20 hover:bg-blue-600/35 text-blue-200 border border-blue-500/40 transition cursor-pointer" data-action="broadcast_notice" data-room="${codeSafe}">Send Notice</button>
                        <button type="button" ${isBusy ? 'disabled' : ''} class="admin-live-action-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-red-600/20 hover:bg-red-600/35 text-red-200 border border-red-500/40 transition cursor-pointer" data-action="end_session" data-room="${codeSafe}">End Session</button>
                    ` : ''}
                    ${!room.archivedOnly ? `<button type="button" ${isBusy ? 'disabled' : ''} class="admin-live-action-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-600/20 hover:bg-rose-600/35 text-rose-200 border border-rose-500/40 transition cursor-pointer ml-auto" data-action="delete_room" data-room="${codeSafe}">Delete Room</button>` : ''}
                </div>
                ` : ''}
            </div>
        `;
    }).join('');
}

async function loadAdminLiveSessions({ silent = false } = {}) {
    const skel = document.getElementById('admin-live-skeleton');
    const listEl = document.getElementById('admin-live-list');
    if (!silent) {
        if (skel) skel.classList.remove('hidden');
        if (listEl) listEl.classList.add('hidden');
    }
    try {
        const data = await fetchAdminJson('/api/admin/live-sessions');
        loadedLiveSessions = Array.isArray(data?.sessions) ? data.sessions : [];
        renderLiveSessionsList();
    } finally {
        if (skel) skel.classList.add('hidden');
        if (listEl) listEl.classList.remove('hidden');
    }
}

async function executeLiveRoomAction(action, roomCode, extra = {}) {
    if (!roomCode || busyRoomCodes.has(roomCode)) return;
    const payload = { action, roomCode, ...extra };

    if (action === 'broadcast_notice') {
        const msg = await showModal({
            title: `Broadcast Notice to Room ${escapeHtml(roomCode)}`,
            messageHtml: 'This announcement banner appears immediately to the host and all connected players.',
            confirmText: 'Send Notice',
            inputPlaceholder: 'Type announcement (max 240 characters)...'
        });
        if (!msg || !msg.trim()) return;
        payload.message = msg.trim();
    } else if (action === 'end_session' || action === 'delete_room') {
        const isDelete = action === 'delete_room';
        const ok = await showModal({
            title: isDelete ? `Delete Room ${escapeHtml(roomCode)}` : `End Live Session ${escapeHtml(roomCode)}`,
            messageHtml: isDelete
                ? `Delete room <strong>${escapeHtml(roomCode)}</strong> and clear all live session state permanently?`
                : `Force-end live session <strong>${escapeHtml(roomCode)}</strong> for the host and all players?`,
            confirmText: isDelete ? 'Delete Room' : 'End Session',
            isDestructive: true
        });
        if (!ok) return;
    } else if (action === 'kick_player') {
        const ok = await showModal({
            title: 'Remove Player',
            messageHtml: `Kick <strong>${escapeHtml(extra.playerName || extra.targetPlayerUid)}</strong> from room <strong>${escapeHtml(roomCode)}</strong>?`,
            confirmText: 'Remove Player',
            isDestructive: true
        });
        if (!ok) return;
    }

    busyRoomCodes.add(roomCode);
    renderLiveSessionsList();
    try {
        await fetchAdminJson('/api/admin/live-actions', {
            method: 'POST',
            body: JSON.stringify(payload)
        });
        showToast(`${formatAdminActionMeta(action).label} succeeded.`, 'success');
        await loadAllDashboardData();
    } catch (err) {
        await showModal({
            title: 'Live Control Failed',
            messageHtml: escapeHtml(err?.message || 'Unable to perform live room control action.'),
            confirmText: 'OK',
            showCancel: false
        });
    } finally {
        busyRoomCodes.delete(roomCode);
        renderLiveSessionsList();
    }
}

function renderDeletionRequestsList() {
    const listEl = document.getElementById('admin-deletions-list');
    const emptyEl = document.getElementById('admin-deletions-empty');
    const badgeEl = document.getElementById('admin-deletions-count-badge');
    if (badgeEl) {
        const pendingCount = loadedDeletionRequests.filter((r) => r.status === 'pending').length;
        badgeEl.textContent = String(pendingCount);
    }
    if (!listEl) return;

    const q = deletionsSearchQuery.trim().toLowerCase();
    const filtered = loadedDeletionRequests.filter((r) => {
        if (activeDeletionFilter !== 'all' && (r.status || 'pending') !== activeDeletionFilter) {
            return false;
        }
        if (q) {
            const haystack = [
                r.requestId,
                r._id,
                r.email,
                r.username,
                r.uid,
                r.reason,
                r.resolutionNote,
                r.status
            ]
                .filter(Boolean)
                .join(' ')
                .toLowerCase();
            if (!haystack.includes(q)) return false;
        }
        return true;
    });

    if (!filtered.length) {
        listEl.innerHTML = '';
        if (emptyEl) emptyEl.classList.remove('hidden');
        return;
    }
    if (emptyEl) emptyEl.classList.add('hidden');

    listEl.innerHTML = filtered.map((reqItem) => {
        const id = reqItem.requestId || reqItem._id || '';
        const safeId = escapeHtml(id);
        const status = String(reqItem.status || 'pending').toLowerCase();
        const isPending = status === 'pending';
        const isBusy = busyDeletionIds.has(id);
        const statusCls = status === 'completed'
            ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30'
            : (status === 'rejected'
                ? 'bg-amber-500/20 text-amber-300 border-amber-500/30'
                : 'bg-rose-500/20 text-rose-300 border-rose-500/30');
        const emailText = escapeHtml(reqItem.email || 'No email');
        const usernameText = reqItem.username ? `@${escapeHtml(reqItem.username)}` : 'Guest / Unlinked';
        const isIdentityVerified = Boolean(reqItem.uid || reqItem.identityVerified);
        const uidText = reqItem.uid ? escapeHtml(reqItem.uid) : 'Unauthenticated lookup';
        const verifiedBadge = isIdentityVerified
            ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">Signed-In Verified</span>'
            : '<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/35">Unverified Request</span>';

        return `
            <div class="bg-gray-800/80 border border-gray-700/70 rounded-2xl p-4 space-y-2.5 ${isBusy ? 'opacity-60 pointer-events-none' : ''}">
                <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="flex flex-wrap items-center gap-2 min-w-0">
                        <span class="font-mono text-xs font-bold px-2.5 py-0.5 rounded-lg bg-blue-500/15 text-blue-300 border border-blue-500/30">${safeId}</span>
                        <span class="px-2 py-0.5 rounded-full text-[11px] font-semibold uppercase border ${statusCls}">${escapeHtml(status)}</span>
                        ${verifiedBadge}
                        <span class="text-xs sm:text-sm font-bold text-white truncate">${emailText}</span>
                        <span class="text-xs text-gray-400">${usernameText}</span>
                    </div>
                    <span class="text-[11px] text-gray-400">${escapeHtml(formatDateTime(reqItem.createdAt))}</span>
                </div>
                <p class="text-[11px] text-gray-400 font-mono">UID: ${uidText}</p>
                ${reqItem.reason ? `<p class="text-xs text-gray-200 bg-gray-900/60 border border-gray-700/60 rounded-xl px-3 py-2">${escapeHtml(reqItem.reason)}</p>` : ''}
                ${reqItem.resolutionNote ? `<p class="text-[11px] text-amber-200/90">Admin note: ${escapeHtml(reqItem.resolutionNote)}</p>` : ''}
                ${isPending ? `
                <div class="flex flex-wrap gap-2 pt-2 border-t border-gray-700/50">
                    <button type="button" ${isBusy ? 'disabled' : ''} class="admin-del-action-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-600/25 hover:bg-rose-600/40 text-rose-200 border border-rose-500/40 transition cursor-pointer" data-action="approve_and_delete" data-request-id="${safeId}" data-email="${emailText}" data-verified="${isIdentityVerified ? '1' : '0'}">Approve &amp; Purge Account</button>
                    <button type="button" ${isBusy ? 'disabled' : ''} class="admin-del-action-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600/20 hover:bg-emerald-600/35 text-emerald-200 border border-emerald-500/40 transition cursor-pointer" data-action="mark_completed" data-request-id="${safeId}" data-email="${emailText}">Mark Completed</button>
                    <button type="button" ${isBusy ? 'disabled' : ''} class="admin-del-action-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-600/20 hover:bg-amber-600/35 text-amber-200 border border-amber-500/40 transition cursor-pointer" data-action="reject_request" data-request-id="${safeId}" data-email="${emailText}">Reject</button>
                </div>
                ` : ''}
            </div>
        `;
    }).join('');
}

async function loadAdminDeletionRequests({ silent = false } = {}) {
    const skel = document.getElementById('admin-deletions-skeleton');
    const listEl = document.getElementById('admin-deletions-list');
    if (!silent) {
        if (skel) skel.classList.remove('hidden');
        if (listEl) listEl.classList.add('hidden');
    }
    try {
        const data = await fetchAdminJson('/api/admin/deletion-requests');
        loadedDeletionRequests = Array.isArray(data?.requests) ? data.requests : [];
        renderDeletionRequestsList();
    } finally {
        if (skel) skel.classList.add('hidden');
        if (listEl) listEl.classList.remove('hidden');
    }
}

function formatDeletionCountdown(scheduledDeleteAt) {
    const targetMs = Number(scheduledDeleteAt || 0);
    if (!targetMs || !Number.isFinite(targetMs)) {
        return { text: 'Scheduled date unavailable', isOverdue: false };
    }
    const diffMs = targetMs - Date.now();
    if (diffMs <= 0) {
        return { text: 'Overdue — awaiting purge', isOverdue: true };
    }
    const totalMinutes = Math.floor(diffMs / 60000);
    const days = Math.floor(totalMinutes / (60 * 24));
    const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
    const minutes = totalMinutes % 60;
    return {
        text: `${days}d ${hours}h ${minutes}m remaining`,
        isOverdue: false
    };
}

function updatePendingDeletionsCountdownsInPlace() {
    const listEl = document.getElementById('admin-pending-deletions-list');
    if (!listEl) return;
    listEl.querySelectorAll('[data-countdown-at]').forEach((el) => {
        const ts = Number(el.getAttribute('data-countdown-at') || 0);
        const { text, isOverdue } = formatDeletionCountdown(ts);
        el.textContent = text;
        el.classList.toggle('text-rose-300', isOverdue);
        el.classList.toggle('text-amber-300', !isOverdue);
    });
}

function updatePendingDeletionsCountdownTimer() {
    if (pendingDeletionsCountdownTimer) {
        clearInterval(pendingDeletionsCountdownTimer);
        pendingDeletionsCountdownTimer = null;
    }
    if (activeAdminTab === 'pending-deletions' && currentAdminUser) {
        pendingDeletionsCountdownTimer = setInterval(() => {
            if (activeAdminTab === 'pending-deletions' && currentAdminUser) {
                updatePendingDeletionsCountdownsInPlace();
            }
        }, 60000);
    }
}

function renderPendingDeletionsList() {
    const listEl = document.getElementById('admin-pending-deletions-list');
    const emptyEl = document.getElementById('admin-pending-deletions-empty');
    const badgeEl = document.getElementById('admin-pending-deletions-count-badge');
    const count = loadedPendingDeletions.length;
    if (badgeEl) {
        badgeEl.textContent = String(count);
        badgeEl.classList.toggle('hidden', count === 0);
    }
    if (!listEl) return;

    if (!count) {
        listEl.innerHTML = '';
        if (emptyEl) emptyEl.classList.remove('hidden');
        return;
    }
    if (emptyEl) emptyEl.classList.add('hidden');

    listEl.innerHTML = loadedPendingDeletions.map((item) => {
        const uid = String(item.uid || '');
        const safeUid = escapeHtml(uid);
        const emailText = escapeHtml(item.email || 'No email');
        const displayNameText = escapeHtml(item.displayName || 'Unnamed User');
        const isBusy = busyPendingDeletionUids.has(uid);
        const isExpedited = item.expeditedRequested === true;
        const scheduledMs = Number(item.scheduledDeleteAt || 0);
        const countdown = formatDeletionCountdown(scheduledMs);
        const scheduledStr = scheduledMs ? escapeHtml(formatDateTime(scheduledMs)) : 'Unknown';
        const expeditedAtStr = item.expeditedRequestedAt ? escapeHtml(formatDateTime(item.expeditedRequestedAt)) : '';

        return `
            <div class="bg-gray-800/80 border ${isExpedited ? 'border-amber-500/50' : 'border-gray-700/70'} rounded-2xl p-4 space-y-2.5 ${isBusy ? 'opacity-70' : ''}">
                <div class="flex flex-wrap items-start justify-between gap-2">
                    <div class="min-w-0 space-y-1">
                        <div class="flex flex-wrap items-center gap-2">
                            <span class="text-xs sm:text-sm font-bold text-white truncate">${displayNameText}</span>
                            ${isExpedited ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wide bg-amber-500/20 text-amber-300 border border-amber-500/40">Expedited Requested${expeditedAtStr ? ` · ${expeditedAtStr}` : ''}</span>` : ''}
                        </div>
                        <p class="text-xs text-gray-300 break-all">${emailText}</p>
                        <p class="text-[11px] text-gray-400 font-mono break-all">UID: ${safeUid}</p>
                    </div>
                    <div class="flex flex-col sm:items-end gap-1 shrink-0">
                        <span class="text-xs font-bold ${countdown.isOverdue ? 'text-rose-300' : 'text-amber-300'}" data-countdown-at="${scheduledMs}">${escapeHtml(countdown.text)}</span>
                        <span class="text-[11px] text-gray-400">Scheduled: ${scheduledStr}</span>
                    </div>
                </div>
                <div class="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-gray-700/50">
                    <button type="button" ${isBusy ? 'disabled' : ''} class="admin-pending-delete-now-btn px-3.5 py-1.5 rounded-lg text-xs font-bold bg-rose-600/25 hover:bg-rose-600/45 text-rose-200 border border-rose-500/45 transition cursor-pointer inline-flex items-center gap-1.5 disabled:opacity-60 disabled:cursor-not-allowed" data-uid="${safeUid}" data-email="${emailText}">
                        ${isBusy ? '<span class="inline-block w-3.5 h-3.5 border-2 border-rose-200/40 border-t-rose-200 rounded-full animate-spin" aria-hidden="true"></span><span>Deleting...</span>' : '<span>Delete Now</span>'}
                    </button>
                </div>
            </div>
        `;
    }).join('');
}

async function loadAdminPendingDeletions({ silent = false } = {}) {
    const skel = document.getElementById('admin-pending-deletions-skeleton');
    const listEl = document.getElementById('admin-pending-deletions-list');
    if (!silent) {
        if (skel) skel.classList.remove('hidden');
        if (listEl) listEl.classList.add('hidden');
    }
    try {
        const data = await fetchAdminJson('/api/admin/pending-deletions');
        loadedPendingDeletions = Array.isArray(data?.pendingDeletions) ? data.pendingDeletions : [];
        renderPendingDeletionsList();
    } finally {
        if (skel) skel.classList.add('hidden');
        if (listEl) listEl.classList.remove('hidden');
    }
}

async function executePendingDeletionNow(uid, email = '') {
    if (!uid || busyPendingDeletionUids.has(uid)) return;
    const label = email && email !== 'No email' ? `${email} (${uid})` : uid;
    const ok = await showModal({
        title: 'Delete Account Immediately',
        messageHtml: `Account: <strong>${escapeHtml(label)}</strong><br><br>Permanently delete this account immediately without waiting for the 30-day countdown? This cannot be undone.`,
        confirmText: 'Delete Now',
        isDestructive: true
    });
    if (!ok) return;

    busyPendingDeletionUids.add(uid);
    renderPendingDeletionsList();
    try {
        await fetchAdminJson('/api/admin/execute-deletion', {
            method: 'POST',
            body: JSON.stringify({ uid })
        });
        loadedPendingDeletions = loadedPendingDeletions.filter((item) => item.uid !== uid);
        showToast('Account permanently deleted.', 'success');
    } catch (err) {
        showToast(err?.message || 'Failed to execute permanent deletion.', 'error');
    } finally {
        busyPendingDeletionUids.delete(uid);
        renderPendingDeletionsList();
    }
}

async function executeDeletionRequestAction(action, requestId, email = '', isVerified = true) {
    if (!requestId || busyDeletionIds.has(requestId)) return;
    let note = '';

    if (action === 'approve_and_delete') {
        const unverifiedWarning = !isVerified
            ? '<br><br><span class="text-amber-300 font-semibold">WARNING: This request was submitted WITHOUT authentication. Only proceed if you have verified ownership of this email address out-of-band.</span>'
            : '';
        const ok = await showModal({
            title: isVerified ? 'Approve & Purge Account' : 'Approve Unverified Deletion Request',
            messageHtml: `Approve deletion request <strong>${escapeHtml(requestId)}</strong> for <strong>${escapeHtml(email)}</strong> and permanently delete matching cloud account and quiz data?${unverifiedWarning}`,
            confirmText: isVerified ? 'Approve & Purge' : 'I Verified Email — Purge Account',
            isDestructive: true
        });
        if (!ok) return;
    } else if (action === 'reject_request') {
        const reason = await showModal({
            title: 'Reject Deletion Request',
            messageHtml: `Optional note for rejecting <strong>${escapeHtml(requestId)}</strong>:`,
            confirmText: 'Reject Request',
            isDestructive: true,
            inputPlaceholder: 'Reason (optional)...'
        });
        if (reason === null || reason === false) return;
        note = typeof reason === 'string' ? reason.trim() : '';
    }

    busyDeletionIds.add(requestId);
    renderDeletionRequestsList();
    try {
        await fetchAdminJson('/api/admin/deletion-requests', {
            method: 'POST',
            body: JSON.stringify({
                action,
                requestId,
                ...(action === 'approve_and_delete' && !isVerified ? { confirmUnverifiedIdentity: true } : {}),
                ...(note ? { note } : {})
            })
        });
        showToast('Deletion request updated.', 'success');
        await loadAllDashboardData();
    } catch (err) {
        await showModal({
            title: 'Request Update Failed',
            messageHtml: escapeHtml(err?.message || 'Unable to process deletion request.'),
            confirmText: 'OK',
            showCancel: false
        });
    } finally {
        busyDeletionIds.delete(requestId);
        renderDeletionRequestsList();
    }
}

async function loadAdminAuditLogs({ append = false } = {}) {
    const skel = document.getElementById('admin-audit-skeleton');
    const listEl = document.getElementById('admin-audit-list');
    if (!append) {
        auditNextBeforeMs = null;
        auditHasMore = false;
        if (skel) skel.classList.remove('hidden');
        if (listEl) listEl.classList.add('hidden');
    }

    const search = (document.getElementById('admin-audit-search')?.value || '').trim();
    const category = document.getElementById('admin-audit-category')?.value || 'all';
    const actorType = document.getElementById('admin-audit-actor-type')?.value || 'all';
    const severity = document.getElementById('admin-audit-severity')?.value || 'all';
    const range = document.getElementById('admin-audit-range')?.value || 'all';

    const params = new URLSearchParams({
        limit: '50',
        category,
        actorType,
        severity,
        range
    });
    if (search) params.set('search', search);
    if (append && auditNextBeforeMs) params.set('beforeMs', String(auditNextBeforeMs));

    try {
        const data = await fetchAdminJson(`/api/admin/audit-logs?${params.toString()}`);
        const pageLogs = Array.isArray(data?.logs) ? data.logs : [];
        loadedLogs = append ? [...loadedLogs, ...pageLogs] : pageLogs;
        auditHasMore = Boolean(data?.hasMore);
        auditNextBeforeMs = data?.nextBeforeMs || null;
        if (!append) {
            auditTotalMatched = Number(data?.totalMatched) || loadedLogs.length;
        }
        renderAuditLogs();
    } finally {
        if (skel) skel.classList.add('hidden');
        if (listEl) listEl.classList.remove('hidden');
    }
}

async function sendAdminPortalAuditEvent(action, details = {}, userOverride = null) {
    const user = userOverride || currentAdminUser;
    if (!user) return;
    try {
        const idToken = await user.getIdToken();
        if (!idToken) return;
        await fetch('/api/cloud-sync', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-csrf-token': 'nodal-cloud-sync',
                Authorization: `Bearer ${idToken}`
            },
            body: JSON.stringify({
                action: 'auditLog',
                event: {
                    action,
                    details,
                    clientCreatedAtMs: Date.now()
                }
            })
        }).catch(() => {});
    } catch {}
}

function openAuditLogsWithSearch(query = '') {
    const searchEl = document.getElementById('admin-audit-search');
    const catEl = document.getElementById('admin-audit-category');
    const actorEl = document.getElementById('admin-audit-actor-type');
    const sevEl = document.getElementById('admin-audit-severity');
    const rangeEl = document.getElementById('admin-audit-range');
    if (catEl) catEl.value = 'all';
    if (actorEl) actorEl.value = 'all';
    if (sevEl) sevEl.value = 'all';
    if (rangeEl) rangeEl.value = 'all';
    if (searchEl) searchEl.value = String(query || '').trim();
    setAdminTab('audit');
}

async function loadAllDashboardData() {
    if (!currentAdminUser) return;
    showStatusBanner('');
    try {
        const [metrics] = await Promise.all([
            fetchAdminJson('/api/admin/metrics'),
            loadAdminUsers({ append: false }),
            loadAdminLiveSessions({ silent: true }),
            loadAdminDeletionRequests({ silent: true }),
            activeAdminTab === 'audit' ? loadAdminAuditLogs() : Promise.resolve()
        ]);
        renderMetrics(metrics);
    } catch (err) {
        showStatusBanner(err?.message || 'Unable to load Admin Console data.', err?.status === 503 ? 'amber' : 'error');
    }
}

async function executeAdminAction(action, uid, email, extra = {}) {
    if (!uid || busyUserUids.has(uid)) return;
    const label = email && email !== 'No email' ? `${email} (${uid})` : uid;

    if (action === 'delete_user') {
        const ok = await showModal({
            title: 'Delete Account Permanently',
            messageHtml: `Permanently delete account <strong>${escapeHtml(label)}</strong>, all synced quizzes, take history, and username claim?<br><br>This cannot be undone.`,
            confirmText: 'Delete Account',
            isDestructive: true
        });
        if (!ok) return;
    } else if (action === 'disable_user') {
        const ok = await showModal({
            title: 'Disable Account',
            messageHtml: `Disable account <strong>${escapeHtml(label)}</strong> and revoke all active sessions?`,
            confirmText: 'Disable',
            isDestructive: true
        });
        if (!ok) return;
    } else if (action === 'set_role') {
        const ok = await showModal({
            title: 'Update Account Role',
            messageHtml: `Change role of <strong>${escapeHtml(label)}</strong> to <strong>${escapeHtml(extra.role)}</strong>?`,
            confirmText: 'Confirm',
            isDestructive: extra.role === 'admin'
        });
        if (!ok) return;
    }

    busyUserUids.add(uid);
    renderUsersList();

    try {
        await fetchAdminJson('/api/admin/user-actions', {
            method: 'POST',
            body: JSON.stringify({
                action,
                targetUid: uid,
                ...extra
            })
        });
        showToast(`${formatAdminActionMeta(action).label} succeeded.`, 'success');
        await loadAllDashboardData();
    } catch (err) {
        await showModal({
            title: 'Action Failed',
            messageHtml: escapeHtml(err?.message || 'Unable to execute admin action.'),
            confirmText: 'OK',
            showCancel: false
        });
    } finally {
        busyUserUids.delete(uid);
        renderUsersList();
    }
}

let activeQuotaTargetUser = null;

function closeQuotaModal() {
    const modal = document.getElementById('admin-quota-modal');
    if (modal) modal.classList.add('hidden');
    activeQuotaTargetUser = null;
}

function openQuotaModal(user) {
    if (!user?.uid) return;
    const modal = document.getElementById('admin-quota-modal');
    const userLabelEl = document.getElementById('admin-quota-user-label');
    const storageInput = document.getElementById('admin-quota-storage-mb');
    const genWindowInput = document.getElementById('admin-quota-gen-window');
    const shortTermInput = document.getElementById('admin-quota-short-term');
    if (!modal || !storageInput || !genWindowInput || !shortTermInput) return;

    activeQuotaTargetUser = user;
    const isPro = user.plan === 'pro';
    const defStorage = isPro ? 250 : 50;
    const defWindow = isPro ? 25 : 5;
    const defShort = 1;

    if (userLabelEl) {
        const identity = user.email || user.displayName || user.uid;
        userLabelEl.textContent = `${identity} • ${isPro ? 'Pro' : 'Free'} Plan (defaults: ${defStorage} MB, ${defWindow}/3h, ${defShort}/3m)`;
    }

    const overrides = user.quotaOverrides || {};
    storageInput.placeholder = `Plan default (${defStorage} MB)`;
    genWindowInput.placeholder = `Plan default (${defWindow})`;
    shortTermInput.placeholder = `Plan default (${defShort})`;
    storageInput.value = overrides.maxStorageMb != null ? String(overrides.maxStorageMb) : '';
    genWindowInput.value = overrides.maxGenerationsPerWindow != null ? String(overrides.maxGenerationsPerWindow) : '';
    shortTermInput.value = overrides.shortTermMax != null ? String(overrides.shortTermMax) : '';

    modal.classList.remove('hidden');
    storageInput.focus();
}

function updateLivePollingTimer() {
    if (livePollInterval) {
        clearInterval(livePollInterval);
        livePollInterval = null;
    }
    const autoCheck = document.getElementById('admin-live-autorefresh');
    if (activeAdminTab === 'live' && currentAdminUser && autoCheck?.checked) {
        livePollInterval = setInterval(() => {
            if (activeAdminTab === 'live' && currentAdminUser) {
                loadAdminLiveSessions({ silent: true }).catch(() => {});
            }
        }, 5000);
    }
}

function setAdminTab(tabName) {
    activeAdminTab = (tabName === 'audit' || tabName === 'live' || tabName === 'deletions' || tabName === 'pending-deletions') ? tabName : 'users';
    const tabMap = {
        users: { tab: document.getElementById('admin-tab-users'), panel: document.getElementById('admin-users-panel') },
        live: { tab: document.getElementById('admin-tab-live'), panel: document.getElementById('admin-live-panel') },
        deletions: { tab: document.getElementById('admin-tab-deletions'), panel: document.getElementById('admin-deletions-panel') },
        'pending-deletions': { tab: document.getElementById('admin-tab-pending-deletions'), panel: document.getElementById('admin-pending-deletions-panel') },
        audit: { tab: document.getElementById('admin-tab-audit'), panel: document.getElementById('admin-audit-panel') }
    };

    for (const [key, { tab, panel }] of Object.entries(tabMap)) {
        const isActive = key === activeAdminTab;
        const badgeFlex = (key === 'live' || key === 'deletions' || key === 'pending-deletions') ? ' inline-flex items-center justify-center gap-1.5' : '';
        if (tab) {
            tab.className = isActive
                ? `py-2 px-3 sm:px-4 rounded-lg text-xs sm:text-sm font-bold text-white bg-purple-600 transition cursor-pointer${badgeFlex}`
                : `py-2 px-3 sm:px-4 rounded-lg text-xs sm:text-sm font-semibold text-gray-300 hover:text-white transition cursor-pointer${badgeFlex}`;
            tab.setAttribute('aria-selected', String(isActive));
        }
        if (panel) panel.classList.toggle('hidden', !isActive);
    }

    updateLivePollingTimer();
    updatePendingDeletionsCountdownTimer();

    if (activeAdminTab === 'live' && currentAdminUser) {
        loadAdminLiveSessions({ silent: false }).catch((err) => {
            showStatusBanner(err?.message || 'Unable to load live sessions.');
        });
    } else if (activeAdminTab === 'deletions' && currentAdminUser) {
        loadAdminDeletionRequests({ silent: false }).catch((err) => {
            showStatusBanner(err?.message || 'Unable to load deletion requests.');
        });
    } else if (activeAdminTab === 'pending-deletions' && currentAdminUser) {
        loadAdminPendingDeletions({ silent: false }).catch((err) => {
            showStatusBanner(err?.message || 'Unable to load pending account deletions.');
        });
    } else if (activeAdminTab === 'audit' && currentAdminUser) {
        loadAdminAuditLogs().catch((err) => {
            showStatusBanner(err?.message || 'Unable to load audit logs.');
        });
    }
}

async function bootstrapAdminPage() {
    const loginForm = document.getElementById('admin-login-form');
    const emailInput = document.getElementById('admin-email-input');
    const passwordInput = document.getElementById('admin-password-input');
    const passwordToggleBtn = document.getElementById('admin-password-toggle-btn');
    const loginSubmitBtn = document.getElementById('admin-login-submit-btn');
    const actorEmailEl = document.getElementById('admin-actor-email');
    const refreshBtn = document.getElementById('admin-refresh-btn');
    const signOutBtn = document.getElementById('admin-signout-btn');
    const tabUsers = document.getElementById('admin-tab-users');
    const tabLive = document.getElementById('admin-tab-live');
    const tabDeletions = document.getElementById('admin-tab-deletions');
    const tabPendingDeletions = document.getElementById('admin-tab-pending-deletions');
    const tabAudit = document.getElementById('admin-tab-audit');
    const searchBtn = document.getElementById('admin-search-btn');
    const searchInput = document.getElementById('admin-user-search');
    const searchClearBtn = document.getElementById('admin-user-search-clear');
    const filterPlan = document.getElementById('admin-filter-plan');
    const filterMigration = document.getElementById('admin-filter-migration');
    const filterStatus = document.getElementById('admin-filter-status');
    const loadMoreBtn = document.getElementById('admin-load-more-btn');
    const liveRefreshBtn = document.getElementById('admin-live-refresh-btn');
    const liveAutoRefresh = document.getElementById('admin-live-autorefresh');
    const liveSearchInput = document.getElementById('admin-live-search');
    const liveSearchClearBtn = document.getElementById('admin-live-search-clear');
    const liveList = document.getElementById('admin-live-list');
    const deletionsRefreshBtn = document.getElementById('admin-deletions-refresh-btn');
    const deletionsSearchInput = document.getElementById('admin-deletions-search');
    const deletionsSearchClearBtn = document.getElementById('admin-deletions-search-clear');
    const deletionsList = document.getElementById('admin-deletions-list');
    const pendingDeletionsRefreshBtn = document.getElementById('admin-pending-deletions-refresh-btn');
    const pendingDeletionsList = document.getElementById('admin-pending-deletions-list');
    const auditRefreshBtn = document.getElementById('admin-audit-refresh-btn');
    const auditResetBtn = document.getElementById('admin-audit-reset-btn');
    const auditExportBtn = document.getElementById('admin-audit-export-btn');
    const auditSearchInput = document.getElementById('admin-audit-search');
    const auditSearchClearBtn = document.getElementById('admin-audit-search-clear');
    const auditCategorySelect = document.getElementById('admin-audit-category');
    const auditActorSelect = document.getElementById('admin-audit-actor-type');
    const auditSeveritySelect = document.getElementById('admin-audit-severity');
    const auditRangeSelect = document.getElementById('admin-audit-range');
    const auditLoadMoreBtn = document.getElementById('admin-audit-load-more-btn');
    const auditList = document.getElementById('admin-audit-list');
    const usersList = document.getElementById('admin-users-list');

    if (passwordToggleBtn && passwordInput) {
        passwordToggleBtn.onclick = () => {
            const willShow = passwordInput.type === 'password';
            passwordInput.type = willShow ? 'text' : 'password';
            passwordToggleBtn.setAttribute('aria-pressed', String(willShow));
            passwordToggleBtn.setAttribute('aria-label', willShow ? 'Hide password' : 'Show password');
            passwordToggleBtn.querySelector('.icon-eye-open')?.classList.toggle('hidden', willShow);
            passwordToggleBtn.querySelector('.icon-eye-off')?.classList.toggle('hidden', !willShow);
        };
    }

    if (tabUsers) tabUsers.onclick = () => setAdminTab('users');
    if (tabLive) tabLive.onclick = () => setAdminTab('live');
    if (tabDeletions) tabDeletions.onclick = () => setAdminTab('deletions');
    if (tabPendingDeletions) tabPendingDeletions.onclick = () => setAdminTab('pending-deletions');
    if (tabAudit) tabAudit.onclick = () => setAdminTab('audit');

    if (pendingDeletionsRefreshBtn) {
        pendingDeletionsRefreshBtn.onclick = () => {
            if (currentAdminUser) {
                loadAdminPendingDeletions({ silent: false }).catch((err) => {
                    showStatusBanner(err?.message || 'Unable to load pending account deletions.');
                });
            }
        };
    }
    if (pendingDeletionsList) {
        pendingDeletionsList.onclick = (e) => {
            const btn = e.target.closest('.admin-pending-delete-now-btn');
            if (!btn || btn.disabled) return;
            const uid = btn.dataset.uid || '';
            const email = btn.dataset.email || '';
            if (uid) {
                executePendingDeletionNow(uid, email);
            }
        };
    }

    document.querySelectorAll('.admin-deletion-filter-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            activeDeletionFilter = btn.dataset.delFilter || 'all';
            document.querySelectorAll('.admin-deletion-filter-btn').forEach((b) => {
                const active = (b.dataset.delFilter || 'all') === activeDeletionFilter;
                b.classList.toggle('bg-purple-600', active);
                b.classList.toggle('text-white', active);
                b.classList.toggle('text-gray-300', !active);
            });
            renderDeletionRequestsList();
        });
    });

    if (deletionsRefreshBtn) {
        deletionsRefreshBtn.onclick = () => {
            if (currentAdminUser) {
                loadAdminDeletionRequests({ silent: false }).catch((err) => {
                    showStatusBanner(err?.message || 'Unable to load deletion requests.');
                });
            }
        };
    }
    if (deletionsSearchInput) {
        deletionsSearchInput.oninput = () => {
            deletionsSearchQuery = deletionsSearchInput.value || '';
            renderDeletionRequestsList();
        };
    }
    if (deletionsSearchClearBtn && deletionsSearchInput) {
        deletionsSearchClearBtn.onclick = () => {
            deletionsSearchInput.value = '';
            deletionsSearchQuery = '';
            renderDeletionRequestsList();
            deletionsSearchInput.focus();
        };
    }

    if (deletionsList) {
        deletionsList.onclick = async (e) => {
            const btn = e.target.closest('.admin-del-action-btn');
            if (!btn || btn.disabled) return;
            await executeDeletionRequestAction(
                btn.dataset.action,
                btn.dataset.requestId,
                btn.dataset.email || '',
                btn.dataset.verified === '1'
            );
        };
    }

    document.querySelectorAll('.admin-live-filter-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            activeLiveFilter = btn.dataset.liveFilter || 'all';
            document.querySelectorAll('.admin-live-filter-btn').forEach((b) => {
                const active = (b.dataset.liveFilter || 'all') === activeLiveFilter;
                b.classList.toggle('bg-purple-600', active);
                b.classList.toggle('text-white', active);
                b.classList.toggle('text-gray-300', !active);
            });
            renderLiveSessionsList();
        });
    });

    if (liveRefreshBtn) {
        liveRefreshBtn.onclick = () => {
            if (currentAdminUser) {
                loadAdminLiveSessions({ silent: false }).catch((err) => {
                    showStatusBanner(err?.message || 'Unable to load live sessions.');
                });
            }
        };
    }
    if (liveAutoRefresh) {
        liveAutoRefresh.onchange = () => updateLivePollingTimer();
    }
    if (liveSearchInput) {
        liveSearchInput.oninput = () => {
            liveSearchQuery = liveSearchInput.value || '';
            renderLiveSessionsList();
        };
    }
    if (liveSearchClearBtn && liveSearchInput) {
        liveSearchClearBtn.onclick = () => {
            liveSearchInput.value = '';
            liveSearchQuery = '';
            renderLiveSessionsList();
            liveSearchInput.focus();
        };
    }
    if (liveList) {
        liveList.onclick = async (e) => {
            const roomLogsBtn = e.target.closest('.admin-room-logs-btn');
            if (roomLogsBtn) {
                const code = roomLogsBtn.dataset.room || '';
                if (code) openAuditLogsWithSearch(code);
                return;
            }
            const copyBtn = e.target.closest('.admin-copy-room-btn');
            if (copyBtn) {
                const code = copyBtn.dataset.room || '';
                if (code && navigator.clipboard?.writeText) {
                    await navigator.clipboard.writeText(code).catch(() => {});
                    showToast(`Copied room code ${code}`, 'success');
                }
                return;
            }
            const kickBtn = e.target.closest('.admin-kick-player-btn');
            if (kickBtn && !kickBtn.disabled) {
                await executeLiveRoomAction('kick_player', kickBtn.dataset.room, {
                    targetPlayerUid: kickBtn.dataset.playerUid,
                    playerName: kickBtn.dataset.playerName
                });
                return;
            }
            const actionBtn = e.target.closest('.admin-live-action-btn');
            if (actionBtn && !actionBtn.disabled) {
                await executeLiveRoomAction(actionBtn.dataset.action, actionBtn.dataset.room);
            }
        };
    }

    const triggerFilterLoad = () => {
        if (currentAdminUser) {
            loadAdminUsers({ append: false }).catch((err) => {
                showStatusBanner(err?.message || 'Unable to filter users.');
            });
        }
    };

    if (searchBtn) searchBtn.onclick = triggerFilterLoad;
    if (searchClearBtn && searchInput) {
        searchClearBtn.onclick = () => {
            searchInput.value = '';
            triggerFilterLoad();
            searchInput.focus();
        };
    }
    if (searchInput) {
        searchInput.oninput = () => {
            if (userSearchDebounce) clearTimeout(userSearchDebounce);
            userSearchDebounce = setTimeout(triggerFilterLoad, 300);
        };
        searchInput.onkeydown = (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                if (userSearchDebounce) clearTimeout(userSearchDebounce);
                triggerFilterLoad();
            }
        };
    }
    if (filterPlan) filterPlan.onchange = triggerFilterLoad;
    if (filterMigration) filterMigration.onchange = triggerFilterLoad;
    if (filterStatus) filterStatus.onchange = triggerFilterLoad;
    if (loadMoreBtn) {
        loadMoreBtn.onclick = () => {
            if (currentAdminUser && nextPageToken) {
                loadAdminUsers({ append: true }).catch(() => {});
            }
        };
    }
    if (refreshBtn) refreshBtn.onclick = () => loadAllDashboardData();

    const triggerAuditFilterLoad = () => {
        if (currentAdminUser) {
            loadAdminAuditLogs({ append: false }).catch((err) => {
                showStatusBanner(err?.message || 'Unable to filter audit logs.');
            });
        }
    };

    if (auditRefreshBtn) auditRefreshBtn.onclick = triggerAuditFilterLoad;
    if (auditCategorySelect) auditCategorySelect.onchange = triggerAuditFilterLoad;
    if (auditActorSelect) auditActorSelect.onchange = triggerAuditFilterLoad;
    if (auditSeveritySelect) auditSeveritySelect.onchange = triggerAuditFilterLoad;
    if (auditRangeSelect) auditRangeSelect.onchange = triggerAuditFilterLoad;
    if (auditSearchInput) {
        auditSearchInput.oninput = () => {
            if (auditSearchDebounce) clearTimeout(auditSearchDebounce);
            auditSearchDebounce = setTimeout(triggerAuditFilterLoad, 300);
        };
        auditSearchInput.onkeydown = (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                if (auditSearchDebounce) clearTimeout(auditSearchDebounce);
                triggerAuditFilterLoad();
            }
        };
    }
    if (auditSearchClearBtn && auditSearchInput) {
        auditSearchClearBtn.onclick = () => {
            auditSearchInput.value = '';
            triggerAuditFilterLoad();
            auditSearchInput.focus();
        };
    }
    if (auditResetBtn) {
        auditResetBtn.onclick = () => {
            if (auditSearchInput) auditSearchInput.value = '';
            if (auditCategorySelect) auditCategorySelect.value = 'all';
            if (auditActorSelect) auditActorSelect.value = 'all';
            if (auditSeveritySelect) auditSeveritySelect.value = 'all';
            if (auditRangeSelect) auditRangeSelect.value = 'all';
            triggerAuditFilterLoad();
        };
    }
    if (auditExportBtn) {
        auditExportBtn.onclick = () => {
            const payload = JSON.stringify(loadedLogs || [], null, 2);
            const blob = new Blob([payload], { type: 'application/json;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
            a.href = url;
            a.download = `nodal-audit-logs-${stamp}.json`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);
            showToast('Audit logs exported as JSON.', 'success');
        };
    }
    if (auditLoadMoreBtn) {
        auditLoadMoreBtn.onclick = () => {
            if (currentAdminUser && auditHasMore && auditNextBeforeMs) {
                loadAdminAuditLogs({ append: true }).catch(() => {});
            }
        };
    }
    if (auditList && auditSearchInput) {
        auditList.onclick = (e) => {
            const chip = e.target.closest('.admin-audit-chip');
            if (!chip) return;
            const val = chip.dataset.auditFilterValue || '';
            if (!val) return;
            auditSearchInput.value = val;
            triggerAuditFilterLoad();
        };
    }

    if (usersList) {
        usersList.onclick = async (e) => {
            const copyBtn = e.target.closest('.admin-copy-uid-btn');
            if (copyBtn) {
                const uid = copyBtn.dataset.uid || '';
                if (uid && navigator.clipboard?.writeText) {
                    await navigator.clipboard.writeText(uid).catch(() => {});
                    showToast('Copied UID', 'success');
                }
                return;
            }
            const viewLogsBtn = e.target.closest('.admin-view-logs-btn');
            if (viewLogsBtn) {
                const uid = viewLogsBtn.dataset.uid || '';
                if (uid) openAuditLogsWithSearch(uid);
                return;
            }
            const editQuotaBtn = e.target.closest('.admin-edit-quota-btn');
            if (editQuotaBtn && !editQuotaBtn.disabled) {
                const targetUid = editQuotaBtn.dataset.uid || '';
                const targetUser = loadedUsers.find((u) => u.uid === targetUid);
                if (targetUser) openQuotaModal(targetUser);
                return;
            }
            const actionBtn = e.target.closest('.admin-user-action-btn');
            if (!actionBtn || actionBtn.disabled) return;
            const action = actionBtn.dataset.action;
            const uid = actionBtn.dataset.uid;
            const email = actionBtn.dataset.email || '';
            const extra = {};
            if (actionBtn.dataset.plan) extra.plan = actionBtn.dataset.plan;
            if (actionBtn.dataset.role) extra.role = actionBtn.dataset.role;
            await executeAdminAction(action, uid, email, extra);
        };
    }

    const quotaModal = document.getElementById('admin-quota-modal');
    const quotaForm = document.getElementById('admin-quota-form');
    const quotaCancelBtn = document.getElementById('admin-quota-cancel-btn');
    const quotaResetBtn = document.getElementById('admin-quota-reset-btn');
    if (quotaCancelBtn) quotaCancelBtn.onclick = closeQuotaModal;
    if (quotaModal) {
        quotaModal.addEventListener('click', (e) => {
            if (e.target === quotaModal) closeQuotaModal();
        });
    }
    if (quotaResetBtn) {
        quotaResetBtn.onclick = async () => {
            const target = activeQuotaTargetUser;
            if (!target?.uid) return;
            closeQuotaModal();
            await executeAdminAction('set_quota', target.uid, target.email || '', { resetToDefault: true });
        };
    }
    if (quotaForm) {
        quotaForm.onsubmit = async (e) => {
            e.preventDefault();
            const target = activeQuotaTargetUser;
            if (!target?.uid) return;
            const storageRaw = document.getElementById('admin-quota-storage-mb')?.value?.trim() || '';
            const genWinRaw = document.getElementById('admin-quota-gen-window')?.value?.trim() || '';
            const shortRaw = document.getElementById('admin-quota-short-term')?.value?.trim() || '';
            const payload = {
                maxStorageMb: storageRaw === '' ? null : Number(storageRaw),
                maxGenerationsPerWindow: genWinRaw === '' ? null : Number(genWinRaw),
                shortTermMax: shortRaw === '' ? null : Number(shortRaw)
            };
            closeQuotaModal();
            await executeAdminAction('set_quota', target.uid, target.email || '', payload);
        };
    }

    try {
        const auth = await getIsolatedAdminAuth();
        const { signInWithEmailAndPassword, signOut, onAuthStateChanged } = await import(
            `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-auth.js`
        );
        adminSignOutHelper = () => signOut(auth);

        const completeAdminSignIn = async (user) => {
            switchPortalScreen(false);
            try {
                const tokenRes = await user.getIdTokenResult(true);
                if (tokenRes?.claims?.role !== 'admin') {
                    await signOut(auth).catch(() => {});
                    await clearAdminOtpSessionCookie();
                    clearAdminClientState();
                    switchPortalScreen(false);
                    showLoginError(formatAdminLoginError({ code: 'admin/not-authorized' }));
                    return false;
                }

                await verifyAdminServerSession(user);

                currentAdminUser = user;
                if (actorEmailEl) {
                    actorEmailEl.textContent = user.email || user.uid;
                }
                showLoginError('');
                switchPortalScreen(true);
                await loadAllDashboardData();
                return true;
            } catch (err) {
                await signOut(auth).catch(() => {});
                if (err?.code !== 'ADMIN_OTP_REQUIRED') {
                    await clearAdminOtpSessionCookie();
                }
                clearAdminClientState();
                switchPortalScreen(false);
                showLoginError(formatAdminLoginError(err));
                return false;
            }
        };

        onAuthStateChanged(auth, async (user) => {
            if (isPendingAdminOtp) return;
            if (!user) {
                clearAdminClientState();
                switchPortalScreen(false);
                return;
            }
            await completeAdminSignIn(user);
        });

        if (signOutBtn) {
            signOutBtn.onclick = async () => {
                if (currentAdminUser) {
                    await sendAdminPortalAuditEvent('admin_logout', {
                        uid: currentAdminUser.uid || ''
                    }, currentAdminUser).catch(() => {});
                }
                await clearAdminOtpSessionCookie();
                await signOut(auth).catch(() => {});
                clearAdminClientState();
                switchPortalScreen(false);
                showToast('Signed out of Admin Console.');
            };
        }

        if (loginForm) {
            loginForm.onsubmit = async (e) => {
                e.preventDefault();
                showLoginError('');
                const email = (emailInput?.value || '').trim();
                const password = passwordInput?.value || '';

                if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                    showLoginError(formatAdminLoginError({ code: 'auth/invalid-email' }));
                    emailInput?.focus();
                    return;
                }
                if (!password) {
                    showLoginError('Please enter your administrator password.');
                    passwordInput?.focus();
                    return;
                }

                if (loginSubmitBtn) {
                    loginSubmitBtn.disabled = true;
                    loginSubmitBtn.textContent = 'Verifying...';
                }
                try {
                    isPendingAdminOtp = true;
                    const cred = await signInWithEmailAndPassword(auth, email, password);
                    const tokenRes = await cred.user.getIdTokenResult(true);
                    if (tokenRes?.claims?.role !== 'admin') {
                        await signOut(auth).catch(() => {});
                        await clearAdminOtpSessionCookie();
                        clearAdminClientState();
                        switchPortalScreen(false);
                        throw Object.assign(new Error(), { code: 'admin/not-authorized' });
                    }
                    try {
                        if (loginSubmitBtn) {
                            loginSubmitBtn.textContent = 'Awaiting Email Verification...';
                        }
                        const idToken = await cred.user.getIdToken();
                        await promptOtpVerification({
                            email: cred.user.email,
                            securityAction: 'admin_login',
                            idToken,
                            getIdToken: () => cred.user.getIdToken()
                        });
                    } catch (otpErr) {
                        await signOut(auth).catch(() => {});
                        await clearAdminOtpSessionCookie();
                        clearAdminClientState();
                        switchPortalScreen(false);
                        throw otpErr;
                    }
                    const verified = await completeAdminSignIn(cred.user);
                    if (verified) {
                        sendAdminPortalAuditEvent('admin_login', { method: 'email' }, cred.user).catch(() => {});
                        if (passwordInput) passwordInput.value = '';
                    }
                } catch (err) {
                    showLoginError(formatAdminLoginError(err));
                } finally {
                    isPendingAdminOtp = false;
                    if (loginSubmitBtn) {
                        loginSubmitBtn.disabled = false;
                        loginSubmitBtn.textContent = 'Sign In to Admin Console';
                    }
                }
            };
        }
    } catch (initErr) {
        showLoginError(formatAdminLoginError(initErr));
    }
}

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bootstrapAdminPage);
    } else {
        bootstrapAdminPage();
    }
}
