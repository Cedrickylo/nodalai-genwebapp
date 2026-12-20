// scripts/adminPage.js
// Standalone Admin Console module (/admin via admin.html).
// Uses an isolated named app instance ('nodal-admin') with session-only persistence
// so admin credentials never mix with standard Nodal AI user sessions.

import { FIREBASE_SDK_VERSION, loadFirebaseConfig, getFirebaseConfig } from './firebaseConfig.js';
import { showToastNotification } from './deleteNotification.js';
import { promptOtpVerification } from './authOtp.js';
import { syncSlidingTabIndicator, animateNumberCounter, triggerDirectionalSlide, morphButtonIconToCheck } from './helpers/uiMotion.js';

const ADMIN_TAB_ORDER = ['users', 'live', 'deletions', 'pending-deletions', 'audit'];
const ADMIN_ANIMATED_METRIC_IDS = new Set([
    'admin-metric-total', 'admin-metric-pro', 'admin-metric-migrations', 'admin-metric-rooms',
    'admin-metric-active', 'admin-metric-disabled', 'admin-metric-verified', 'admin-metric-admins'
]);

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
let activeUserChip = 'all'; // 'all' | 'active' | 'disabled' | 'pending_deletion' | 'pro' | 'free' | 'admin'
let activePendingDeletionFilter = 'all'; // 'all' | 'expedited' | 'overdue'
let activeAuditActionType = 'all'; // 'all' | 'deletions' | 'account_changes' | 'tier_changes' | 'admin_actions'
let activeDetailUserUid = null;
let liveSearchQuery = '';
let deletionsSearchQuery = '';
let auditNextBeforeMs = null;
let auditHasMore = false;
let auditTotalMatched = 0;
let userSearchDebounce = null;
let auditSearchDebounce = null;

function sanitizeCsvCell(raw) {
    const str = raw === null || raw === undefined ? '' : String(raw);
    const neutralized = /^[\t\r ]*[=+\-@]/.test(str) ? `'${str}` : str;
    return `"${neutralized.replace(/"/g, '""')}"`;
}

function downloadCsv(filename, headers, rows) {
    const lines = [
        headers.map(sanitizeCsvCell).join(','),
        ...rows.map((row) => row.map(sanitizeCsvCell).join(','))
    ];
    const csvContent = `\uFEFF${lines.join('\r\n')}`;
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
}

function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatProviderLabel(providerId) {
    switch (String(providerId || '').toLowerCase()) {
        case 'password': return 'Email & Password';
        case 'google.com': return 'Google';
        case 'github.com': return 'GitHub';
        case 'apple.com': return 'Apple';
        default: return String(providerId || 'Unknown');
    }
}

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

function renderStatusPill(label, dotTone = 'neutral') {
    const dotClass = dotTone && dotTone !== 'neutral' ? ` admin-status-dot-${dotTone}` : '';
    return `<span class="admin-pill"><span class="admin-status-dot${dotClass}" aria-hidden="true"></span><span>${escapeHtml(label)}</span></span>`;
}

let adminLockedScrollY = null;
const adminTabScrollY = new Map();

function lockAdminScroll(locked) {
    const isLocking = Boolean(locked);
    const wasLocked = document.documentElement.classList.contains('scroll-locked');
    if (isLocking && !wasLocked) {
        adminLockedScrollY = window.scrollY || document.documentElement.scrollTop || 0;
        document.documentElement.classList.add('scroll-locked');
    } else if (!isLocking && wasLocked) {
        document.documentElement.classList.remove('scroll-locked');
        if (typeof adminLockedScrollY === 'number' && Number.isFinite(adminLockedScrollY)) {
            const restoreY = adminLockedScrollY;
            adminLockedScrollY = null;
            window.scrollTo({ top: restoreY, left: 0, behavior: 'instant' });
            requestAnimationFrame(() => window.scrollTo({ top: restoreY, left: 0, behavior: 'instant' }));
        }
    }
}

let activeMenuCleanup = null;

function closeRowActionMenu() {
    if (typeof activeMenuCleanup === 'function') {
        activeMenuCleanup();
        activeMenuCleanup = null;
    }
    const popover = document.getElementById('admin-action-menu');
    const sheet = document.getElementById('admin-actions-sheet');
    if (popover) {
        popover.classList.add('hidden');
        popover.innerHTML = '';
    }
    if (sheet) {
        sheet.classList.add('hidden');
        const body = document.getElementById('admin-actions-sheet-body');
        if (body) body.innerHTML = '';
        lockAdminScroll(false);
    }
}

function openRowActionMenu(triggerEl, { title = 'Actions', subtitle = '', items = [] }) {
    closeRowActionMenu();
    if (!items.length) return;

    const isMobile = window.matchMedia('(max-width: 767px)').matches;
    const renderButtons = (isSheet) => {
        let addedDangerDivider = false;
        return items.map((item, idx) => {
            let dividerHtml = '';
            if (item.danger && !addedDangerDivider && idx > 0) {
                addedDangerDivider = true;
                dividerHtml = isSheet
                    ? '<div class="border-t border-white/10 my-2" role="separator"></div>'
                    : '<div class="border-t border-[var(--admin-border)] my-1" role="separator"></div>';
            }
            const cls = isSheet
                ? `w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl text-sm font-medium text-left transition cursor-pointer ${item.danger ? 'admin-btn-danger' : 'admin-surface-elevated admin-text-primary hover:opacity-90'} ${item.disabled ? 'opacity-45 cursor-not-allowed' : ''}`
                : `admin-action-menu-item${item.danger ? ' is-danger' : ''}`;
            const disabledReason = item.disabledReason || (item.disabled ? 'Unavailable for your own active admin account' : '');
            const titleAttr = disabledReason ? ` title="${escapeHtml(disabledReason)}"` : '';
            const reasonHint = isSheet && item.disabled && disabledReason
                ? `<span class="text-[11px] admin-text-muted ml-2 shrink-0">${escapeHtml(disabledReason)}</span>`
                : '';
            return `${dividerHtml}<button type="button" class="${cls}" data-menu-idx="${idx}" ${item.disabled ? 'disabled aria-disabled="true"' : ''}${titleAttr} role="menuitem"><span>${escapeHtml(item.label)}</span>${reasonHint}</button>`;
        }).join('');
    };

    const bindClicks = (container) => {
        container.onclick = (e) => {
            const btn = e.target.closest('[data-menu-idx]');
            if (!btn || btn.disabled) return;
            const item = items[Number(btn.dataset.menuIdx)];
            closeRowActionMenu();
            if (item && typeof item.onSelect === 'function') {
                item.onSelect();
            }
        };
    };

    if (isMobile) {
        const sheet = document.getElementById('admin-actions-sheet');
        const titleEl = document.getElementById('admin-actions-sheet-title');
        const subEl = document.getElementById('admin-actions-sheet-subtitle');
        const bodyEl = document.getElementById('admin-actions-sheet-body');
        const closeBtn = document.getElementById('admin-actions-sheet-close');
        if (!sheet || !bodyEl) return;
        if (titleEl) titleEl.textContent = title;
        if (subEl) subEl.textContent = subtitle;
        bodyEl.innerHTML = renderButtons(true);
        bindClicks(bodyEl);
        sheet.classList.remove('hidden');
        lockAdminScroll(true);

        const onBackdrop = (e) => {
            if (e.target === sheet) closeRowActionMenu();
        };
        const onKey = (e) => {
            if (e.key === 'Escape') closeRowActionMenu();
        };
        sheet.addEventListener('click', onBackdrop);
        if (closeBtn) closeBtn.onclick = closeRowActionMenu;
        document.addEventListener('keydown', onKey);
        activeMenuCleanup = () => {
            sheet.removeEventListener('click', onBackdrop);
            document.removeEventListener('keydown', onKey);
            if (closeBtn) closeBtn.onclick = null;
        };
        return;
    }

    const popover = document.getElementById('admin-action-menu');
    if (!popover) return;
    popover.innerHTML = renderButtons(false);
    bindClicks(popover);
    popover.classList.remove('hidden');

    const rect = triggerEl.getBoundingClientRect();
    const popRect = popover.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - popRect.width - 8, rect.right - popRect.width));
    const top = rect.bottom + 6 + popRect.height <= window.innerHeight - 8
        ? rect.bottom + 6
        : Math.max(8, rect.top - popRect.height - 6);
    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;

    const onDocClick = (e) => {
        if (!popover.contains(e.target) && !triggerEl.contains(e.target)) {
            closeRowActionMenu();
        }
    };
    const onKey = (e) => {
        if (e.key === 'Escape') closeRowActionMenu();
    };
    setTimeout(() => {
        document.addEventListener('click', onDocClick);
        document.addEventListener('keydown', onKey);
    }, 0);
    activeMenuCleanup = () => {
        document.removeEventListener('click', onDocClick);
        document.removeEventListener('keydown', onKey);
    };
}

export function formatAdminActionMeta(action) {
    const map = {
        disable_user: { label: 'Account Disabled', dotTone: 'danger' },
        enable_user: { label: 'Account Enabled', dotTone: 'success' },
        revoke_sessions: { label: 'Sessions Revoked', dotTone: 'warning' },
        set_plan: { label: 'Plan Updated', dotTone: 'accent' },
        set_quota: { label: 'Quota Updated', dotTone: 'info' },
        set_role: { label: 'Role Updated', dotTone: 'accent' },
        cli_set_role: { label: 'CLI Role Update', dotTone: 'accent' },
        cli_create_admin: { label: 'CLI Admin Created', dotTone: 'accent' },
        reset_cooldown: { label: 'Cooldown Reset', dotTone: 'info' },
        delete_user: { label: 'Account Deleted', dotTone: 'danger' },
        lock_room: { label: 'Room Locked', dotTone: 'warning' },
        unlock_room: { label: 'Room Unlocked', dotTone: 'success' },
        pause_room: { label: 'Live Quiz Paused', dotTone: 'warning' },
        resume_room: { label: 'Live Quiz Resumed', dotTone: 'success' },
        advance_phase: { label: 'Phase Advanced', dotTone: 'accent' },
        broadcast_notice: { label: 'Notice Broadcast', dotTone: 'info' },
        kick_player: { label: 'Player Removed', dotTone: 'danger' },
        end_session: { label: 'Live Session Ended', dotTone: 'danger' },
        delete_room: { label: 'Room Deleted', dotTone: 'danger' },
        approve_deletion_request: { label: 'Deletion Approved', dotTone: 'danger' },
        complete_deletion_request: { label: 'Deletion Completed', dotTone: 'success' },
        reject_deletion_request: { label: 'Deletion Rejected', dotTone: 'warning' },
        admin_cancel_deletion: { label: 'Deletion Cancelled', dotTone: 'success' },
        account_deletion_scheduled: { label: 'Deletion Scheduled', dotTone: 'danger' },
        account_deletion_cancelled: { label: 'Deletion Cancelled', dotTone: 'success' },
        account_deletion_expedite_requested: { label: 'Expedite Requested', dotTone: 'warning' },
        account_permanently_deleted: { label: 'Account Purged', dotTone: 'danger' },
        admin_login: { label: 'Admin Signed In', dotTone: 'accent' },
        admin_logout: { label: 'Admin Signed Out', dotTone: 'neutral' },
        admin_access_denied: { label: 'Admin Access Denied', dotTone: 'danger' },
        user_signup: { label: 'User Signed Up', dotTone: 'success' },
        user_login: { label: 'User Signed In', dotTone: 'success' },
        user_login_failed: { label: 'Sign-In Failed', dotTone: 'warning' },
        user_logout: { label: 'User Signed Out', dotTone: 'neutral' },
        password_reset_requested: { label: 'Password Reset Sent', dotTone: 'info' },
        email_verification_sent: { label: 'Verification Email Sent', dotTone: 'info' },
        email_verified: { label: 'Email Verified', dotTone: 'success' },
        username_changed: { label: 'Username Changed', dotTone: 'info' },
        display_name_changed: { label: 'Display Name Changed', dotTone: 'info' },
        email_change_requested: { label: 'Email Change Requested', dotTone: 'warning' },
        email_changed: { label: 'Email Changed', dotTone: 'warning' },
        password_changed: { label: 'Password Changed', dotTone: 'warning' },
        password_added: { label: 'Password Added', dotTone: 'info' },
        oauth_linked: { label: 'OAuth Linked', dotTone: 'accent' },
        oauth_unlinked: { label: 'OAuth Unlinked', dotTone: 'warning' },
        puter_migration_completed: { label: 'Puter Migrated to Nodal', dotTone: 'info' },
        consent_updated: { label: 'Privacy Consent Updated', dotTone: 'neutral' },
        quiz_created: { label: 'Quiz Created', dotTone: 'success' },
        quiz_modified: { label: 'Quiz Modified', dotTone: 'info' },
        quiz_deleted: { label: 'Quiz Deleted', dotTone: 'danger' },
        quiz_takes_deleted: { label: 'Retake History Deleted', dotTone: 'danger' },
        quiz_taken: { label: 'Quiz Completed', dotTone: 'accent' },
        quiz_imported: { label: 'Quiz Imported', dotTone: 'info' },
        quiz_exported: { label: 'Quiz Exported', dotTone: 'neutral' },
        backup_exported: { label: 'Backup Exported', dotTone: 'neutral' },
        backup_imported: { label: 'Backup Imported', dotTone: 'info' },
        history_cleared: { label: 'History Cleared', dotTone: 'warning' },
        cloud_sync_completed: { label: 'Cloud Sync Completed', dotTone: 'success' },
        data_deletion_requested: { label: 'Data Deletion Requested', dotTone: 'danger' },
        account_deleted: { label: 'Account Data Deleted', dotTone: 'danger' },
        storage_quota_exceeded: { label: 'Storage Quota Reached', dotTone: 'warning' },
        gemini_generate_success: { label: 'Gemini AI Generated', dotTone: 'accent' },
        gemini_generate_failed: { label: 'Gemini AI Failed', dotTone: 'danger' },
        gemini_quota_exceeded: { label: 'Gemini Quota Exceeded', dotTone: 'warning' },
        gemini_security_blocked: { label: 'Gemini Prompt Blocked', dotTone: 'danger' },
        ai_puter_generate: { label: 'Puter AI Triggered', dotTone: 'info' },
        live_room_created: { label: 'Live Room Created', dotTone: 'accent' },
        live_room_started: { label: 'Live Quiz Started', dotTone: 'success' },
        live_room_joined: { label: 'Live Room Joined', dotTone: 'info' },
        live_room_ended: { label: 'Live Session Ended', dotTone: 'neutral' },
        live_room_host_action: { label: 'Host Room Action', dotTone: 'warning' },
        live_session_archived: { label: 'Live Report Archived', dotTone: 'accent' },
        live_report_deleted: { label: 'Hosted Live Report Deleted', dotTone: 'danger' },
        live_joined_deleted: { label: 'Joined Live Record Deleted', dotTone: 'danger' },
        share_link_created: { label: 'Share Link Created', dotTone: 'info' },
        share_link_disabled: { label: 'Share Link Disabled', dotTone: 'warning' },
        share_link_opened: { label: 'Shared Quiz Opened', dotTone: 'info' },
        share_link_shortened: { label: 'Share Link Shortened', dotTone: 'info' },
        offline_quiz_downloaded: { label: 'Offline Quiz Saved', dotTone: 'info' },
        offline_quiz_renewed: { label: 'Offline Quiz Renewed', dotTone: 'info' },
        offline_quiz_removed: { label: 'Offline Quiz Removed', dotTone: 'neutral' }
    };
    return map[action] || {
        label: String(action || 'System Event').replace(/_/g, ' '),
        dotTone: 'neutral'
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
    if (!isoOrMs && !rawMs) return '<span class="admin-text-muted">Never</span>';
    const ts = typeof rawMs === 'number' && Number.isFinite(rawMs) ? rawMs : (typeof isoOrMs === 'string' ? Date.parse(isoOrMs) : 0);
    if (!Number.isFinite(ts) || ts <= 0) return '<span class="admin-text-muted">Never</span>';
    const diff = Date.now() - ts;
    const relative = diff < 0 ? 'just now'
        : diff < 60000 ? 'just now'
        : diff < 3600000 ? `${Math.floor(diff / 60000)}m ago`
        : diff < 86400000 ? `${Math.floor(diff / 3600000)}h ago`
        : diff < 604800000 ? `${Math.floor(diff / 86400000)}d ago`
        : `${Math.floor(diff / 604800000)}w ago`;
    const exact = escapeHtml(formatDateTime(ts));
    return `<span class="admin-text-secondary admin-tabular font-medium" title="${exact}">${relative}</span>`;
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

function renderSafeModalHtml(targetEl, rawHtml) {
    targetEl.replaceChildren();
    const allowedTags = new Set(['STRONG', 'B', 'EM', 'I', 'BR', 'P', 'SPAN', 'CODE', 'DIV']);
    const allowedAttrs = new Set(['class']);
    const tpl = document.createElement('template');
    tpl.innerHTML = String(rawHtml || '');
    const sanitizeNode = (node) => {
        if (node.nodeType === Node.TEXT_NODE) {
            return document.createTextNode(node.textContent || '');
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return null;
        if (!allowedTags.has(node.tagName)) {
            return document.createTextNode(node.textContent || '');
        }
        const cleanEl = document.createElement(node.tagName.toLowerCase());
        for (const attr of Array.from(node.attributes)) {
            if (allowedAttrs.has(attr.name.toLowerCase())) {
                cleanEl.setAttribute(attr.name, attr.value);
            }
        }
        for (const child of Array.from(node.childNodes)) {
            const safeChild = sanitizeNode(child);
            if (safeChild) cleanEl.appendChild(safeChild);
        }
        return cleanEl;
    };
    for (const child of Array.from(tpl.content.childNodes)) {
        const safeChild = sanitizeNode(child);
        if (safeChild) targetEl.appendChild(safeChild);
    }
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
        renderSafeModalHtml(msgEl, messageHtml || '');
        confirmBtn.textContent = confirmText;
        cancelBtn.textContent = cancelText;
        cancelBtn.classList.toggle('hidden', !showCancel);
        confirmBtn.className = isDestructive
            ? 'admin-btn admin-btn-danger px-4 py-2 text-xs sm:text-sm'
            : 'admin-btn admin-btn-primary px-4 py-2 text-xs sm:text-sm';

        const cleanup = (result) => {
            modal.classList.add('hidden');
            lockAdminScroll(false);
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
        lockAdminScroll(true);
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

function setHealthDot(dotId, tone) {
    const dot = document.getElementById(dotId);
    if (!dot) return;
    dot.className = `admin-status-dot${tone ? ` admin-status-dot-${tone}` : ''}`;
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
        'admin-metric-admins': data?.adminCount ?? '—',
        'admin-health-pending': data?.pendingAccountDeletionsCount ?? '—',
        'admin-health-overdue': data?.overdueDeletionsCount ?? '—',
        'admin-health-errors': data?.recentErrorEventsCount ?? '—'
    };
    for (const [id, val] of Object.entries(map)) {
        const el = document.getElementById(id);
        if (!el) continue;
        if (ADMIN_ANIMATED_METRIC_IDS.has(id) && typeof val === 'number' && Number.isFinite(val)) {
            animateNumberCounter(el, val, { formatLocale: true });
        } else {
            el.textContent = String(val);
        }
    }
    const pendingCount = Number(data?.pendingAccountDeletionsCount) || 0;
    const overdueCount = Number(data?.overdueDeletionsCount) || 0;
    const errorCount = Number(data?.recentErrorEventsCount) || 0;
    setHealthDot('admin-health-pending-dot', pendingCount > 0 ? 'warning' : 'success');
    setHealthDot('admin-health-overdue-dot', overdueCount > 0 ? 'danger' : 'success');
    setHealthDot('admin-health-errors-dot', errorCount > 0 ? 'danger' : 'success');

    const delBadge = document.getElementById('admin-deletions-count-badge');
    if (delBadge && typeof data?.pendingDeletionRequests === 'number') {
        delBadge.textContent = String(data.pendingDeletionRequests);
    }
    const pendingBadge = document.getElementById('admin-pending-deletions-count-badge');
    if (pendingBadge && typeof data?.pendingAccountDeletionsCount === 'number') {
        pendingBadge.textContent = String(data.pendingAccountDeletionsCount);
        pendingBadge.classList.toggle('hidden', data.pendingAccountDeletionsCount === 0);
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

    const desktopRows = loadedUsers.map((user) => {
        const isBusy = busyUserUids.has(user.uid);
        const primaryName = escapeHtml(user.displayName || user.email || user.username || 'Nodal User');
        const usernameText = user.username ? `@${escapeHtml(user.username)}` : 'No username';
        const emailText = escapeHtml(user.email || 'No email');
        const uidSafe = escapeHtml(user.uid);
        const effQuota = user.effectiveQuota || {
            maxStorageLabel: user.plan === 'pro' ? '250 MB' : '50 MB',
            maxGenerationsPerWindow: user.plan === 'pro' ? 25 : 5,
            shortTermMax: 1,
            isCustom: false
        };
        const quotaSummaryText = `${escapeHtml(effQuota.maxStorageLabel)} · ${effQuota.maxGenerationsPerWindow}/3h · ${effQuota.shortTermMax}/3m`;
        const statusPill = user.pendingDeletion
            ? renderStatusPill('Pending Deletion', 'danger')
            : (user.disabled ? renderStatusPill('Disabled', 'danger') : renderStatusPill('Active', 'success'));
        const rolePill = user.role === 'admin' ? renderStatusPill('Admin', 'accent') : '';
        const planPill = user.plan === 'pro' ? renderStatusPill('Pro', 'warning') : renderStatusPill('Free', 'neutral');
        const migPill = user.migratedFromPuter ? renderStatusPill(`Puter (${Number(user.importedQuizCount) || 0})`, 'info') : '';

        return `
            <tr class="admin-clickable-row ${isBusy ? 'opacity-50 pointer-events-none' : ''}" data-admin-uid="${uidSafe}">
                <td>
                    <div class="min-w-0">
                        <div class="flex items-center gap-1.5 flex-wrap">
                            <span class="font-semibold admin-text-primary truncate max-w-[14rem]">${primaryName}</span>
                            ${rolePill}
                        </div>
                        <div class="text-xs admin-text-muted truncate max-w-[16rem]" title="${emailText}">${emailText} · <span class="font-mono">${usernameText}</span></div>
                    </div>
                </td>
                <td>
                    <div class="flex items-center gap-1.5 flex-wrap">
                        ${statusPill}
                        ${user.emailVerified ? '' : renderStatusPill('Unverified', 'neutral')}
                    </div>
                </td>
                <td>
                    <div class="flex items-center gap-1.5 flex-wrap">
                        ${planPill}
                        ${migPill}
                    </div>
                    <div class="text-[11px] admin-text-muted admin-tabular mt-0.5">${quotaSummaryText}${effQuota.isCustom ? ' · Custom' : ''}</div>
                </td>
                <td class="whitespace-nowrap">
                    <div class="text-xs">${formatLastOnline(user.lastOnlineAt, user.lastOnlineAtMs)}</div>
                    <div class="text-[11px] admin-text-muted" title="Joined ${escapeHtml(formatDateTime(user.createdAt))}">Joined ${escapeHtml(formatDateTime(user.createdAt))}</div>
                </td>
                <td class="text-right whitespace-nowrap">
                    <div class="inline-flex items-center justify-end gap-1.5">
                        <button type="button" ${isBusy ? 'disabled' : ''} class="admin-edit-quota-btn admin-btn" data-uid="${uidSafe}">Edit Quota</button>
                        <button type="button" ${isBusy ? 'disabled' : ''} class="admin-user-more-btn admin-btn px-2" data-uid="${uidSafe}" aria-label="More actions for ${primaryName}" title="More actions">⋯</button>
                    </div>
                </td>
            </tr>
        `;
    }).join('');

    const mobileCards = loadedUsers.map((user) => {
        const isBusy = busyUserUids.has(user.uid);
        const primaryName = escapeHtml(user.displayName || user.email || user.username || 'Nodal User');
        const usernameText = user.username ? `@${escapeHtml(user.username)}` : 'No username';
        const emailText = escapeHtml(user.email || 'No email');
        const uidSafe = escapeHtml(user.uid);
        const effQuota = user.effectiveQuota || {
            maxStorageLabel: user.plan === 'pro' ? '250 MB' : '50 MB',
            maxGenerationsPerWindow: user.plan === 'pro' ? 25 : 5,
            shortTermMax: 1,
            isCustom: false
        };
        const statusPill = user.pendingDeletion
            ? renderStatusPill('Pending Deletion', 'danger')
            : (user.disabled ? renderStatusPill('Disabled', 'danger') : renderStatusPill('Active', 'success'));
        const planPill = user.plan === 'pro' ? renderStatusPill('Pro', 'warning') : renderStatusPill('Free', 'neutral');
        const rolePill = user.role === 'admin' ? renderStatusPill('Admin', 'accent') : '';

        return `
            <div class="admin-card admin-clickable-row space-y-2.5 ${isBusy ? 'opacity-50 pointer-events-none' : ''}" data-admin-uid="${uidSafe}">
                <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                        <p class="text-sm font-semibold admin-text-primary truncate">${primaryName}</p>
                        <p class="text-xs admin-text-muted truncate">${emailText} · <span class="font-mono">${usernameText}</span></p>
                    </div>
                    <div class="flex items-center gap-1 shrink-0">
                        ${rolePill}
                        ${planPill}
                        ${statusPill}
                    </div>
                </div>
                <div class="flex items-center justify-between gap-2 text-[11px] admin-text-muted admin-tabular">
                    <span>${escapeHtml(effQuota.maxStorageLabel)} · ${effQuota.maxGenerationsPerWindow}/3h${effQuota.isCustom ? ' (Custom)' : ''}</span>
                    <span>Active ${formatLastOnline(user.lastOnlineAt, user.lastOnlineAtMs)}</span>
                </div>
                <div class="flex items-center justify-end gap-2 pt-2 border-t border-[var(--admin-border)]">
                    <button type="button" ${isBusy ? 'disabled' : ''} class="admin-edit-quota-btn admin-btn flex-1" data-uid="${uidSafe}">Edit Quota</button>
                    <button type="button" ${isBusy ? 'disabled' : ''} class="admin-user-more-btn admin-btn" data-uid="${uidSafe}" aria-label="Actions for ${primaryName}">⋯ Actions</button>
                </div>
            </div>
        `;
    }).join('');

    listEl.innerHTML = `
        <div class="hidden md:block admin-table-wrap">
            <table class="admin-table">
                <thead>
                    <tr>
                        <th>User</th>
                        <th>Status</th>
                        <th>Plan &amp; Quota</th>
                        <th>Activity</th>
                        <th class="text-right">Actions</th>
                    </tr>
                </thead>
                <tbody>${desktopRows}</tbody>
            </table>
        </div>
        <div class="md:hidden space-y-2.5">${mobileCards}</div>
    `;
}

function getAuditSeverityDotTone(severity) {
    switch (String(severity || 'info').toLowerCase()) {
        case 'critical':
        case 'error':
            return 'danger';
        case 'warning':
            return 'warning';
        default:
            return 'info';
    }
}

function getAuditActorDotTone(actorType) {
    switch (String(actorType || 'guest').toLowerCase()) {
        case 'admin':
            return 'accent';
        case 'user':
            return 'success';
        case 'system':
            return 'info';
        default:
            return 'neutral';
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

    const buildChips = (entry, actorType) => {
        const chips = [];
        if (entry.actorEmail) {
            const safe = escapeHtml(entry.actorEmail);
            chips.push(`<button type="button" class="admin-audit-chip admin-btn px-2 py-0.5 text-[11px] font-mono" data-audit-filter-value="${safe}" title="Filter logs by ${safe}">${safe}</button>`);
        }
        if (entry.actorUsername) {
            const safe = escapeHtml(entry.actorUsername);
            chips.push(`<button type="button" class="admin-audit-chip admin-btn px-2 py-0.5 text-[11px] font-mono" data-audit-filter-value="${safe}" title="Filter logs by @${safe}">@${safe}</button>`);
        }
        if (entry.actorUid) {
            const safe = escapeHtml(entry.actorUid);
            chips.push(`<button type="button" class="admin-audit-chip admin-btn px-2 py-0.5 text-[11px] font-mono" data-audit-filter-value="${safe}" title="Filter logs by UID ${safe}">UID: ${safe}</button>`);
        } else if (actorType === 'guest') {
            chips.push('<span class="admin-pill text-[11px]">Guest</span>');
        }
        if (entry.targetUid && entry.targetUid !== entry.actorUid) {
            const safe = escapeHtml(entry.targetUid);
            chips.push(`<button type="button" class="admin-audit-chip admin-btn px-2 py-0.5 text-[11px] font-mono" data-audit-filter-value="${safe}" title="Filter logs by Target UID ${safe}">Target: ${safe}</button>`);
        }
        if (entry.targetId) {
            const safe = escapeHtml(entry.targetId);
            chips.push(`<button type="button" class="admin-audit-chip admin-btn px-2 py-0.5 text-[11px] font-mono" data-audit-filter-value="${safe}" title="Filter logs by Target ${safe}">${safe}</button>`);
        }
        return chips;
    };

    const desktopRows = loadedLogs.map((entry) => {
        const meta = formatAdminActionMeta(entry.action);
        const category = escapeHtml(String(entry.category || 'data').toUpperCase());
        const severity = String(entry.severity || 'info').toLowerCase();
        const actorType = String(entry.actorType || (entry.actorUid ? 'user' : 'guest')).toLowerCase();
        const actorTypeLabel = actorType.charAt(0).toUpperCase() + actorType.slice(1);
        const when = escapeHtml(formatDateTime(entry.createdAtMs || entry.timestamp));
        const summary = escapeHtml(entry.summary || meta.label);
        const chips = buildChips(entry, actorType);
        const hasDetails = entry.details && typeof entry.details === 'object' && Object.keys(entry.details).length > 0;
        const prettyDetails = hasDetails ? escapeHtml(JSON.stringify(entry.details, null, 2)) : '';

        return `
            <tr>
                <td class="whitespace-nowrap">
                    <div class="flex items-center gap-1.5 flex-wrap">
                        ${renderStatusPill(meta.label, meta.dotTone)}
                    </div>
                    <div class="flex items-center gap-1.5 mt-1 text-[10px] admin-text-muted">
                        <span>${category}</span>
                        <span>·</span>
                        ${renderStatusPill(severity, getAuditSeverityDotTone(severity))}
                    </div>
                </td>
                <td>
                    <div class="space-y-1">
                        <div>${renderStatusPill(actorTypeLabel, getAuditActorDotTone(actorType))}</div>
                        ${chips.length ? `<div class="flex flex-wrap gap-1">${chips.join('')}</div>` : ''}
                    </div>
                </td>
                <td>
                    <p class="text-xs admin-text-primary font-medium break-words max-w-md">${summary}</p>
                    ${hasDetails ? `
                        <details class="text-[11px] mt-1">
                            <summary class="admin-text-muted hover:admin-text-primary cursor-pointer select-none">View details</summary>
                            <pre class="admin-surface-elevated mt-1.5 p-2 rounded-lg font-mono text-[11px] admin-text-secondary overflow-x-auto whitespace-pre-wrap break-all max-w-md">${prettyDetails}</pre>
                        </details>
                    ` : ''}
                </td>
                <td class="whitespace-nowrap text-xs admin-text-muted admin-tabular">${when}</td>
            </tr>
        `;
    }).join('');

    const mobileCards = loadedLogs.map((entry) => {
        const meta = formatAdminActionMeta(entry.action);
        const category = escapeHtml(String(entry.category || 'data').toUpperCase());
        const severity = String(entry.severity || 'info').toLowerCase();
        const actorType = String(entry.actorType || (entry.actorUid ? 'user' : 'guest')).toLowerCase();
        const actorTypeLabel = actorType.charAt(0).toUpperCase() + actorType.slice(1);
        const when = escapeHtml(formatDateTime(entry.createdAtMs || entry.timestamp));
        const summary = escapeHtml(entry.summary || meta.label);
        const chips = buildChips(entry, actorType);
        const hasDetails = entry.details && typeof entry.details === 'object' && Object.keys(entry.details).length > 0;
        const prettyDetails = hasDetails ? escapeHtml(JSON.stringify(entry.details, null, 2)) : '';

        return `
            <div class="admin-card space-y-2">
                <div class="flex items-center justify-between gap-2 flex-wrap">
                    <div class="flex items-center gap-1.5 flex-wrap">
                        ${renderStatusPill(meta.label, meta.dotTone)}
                        ${renderStatusPill(actorTypeLabel, getAuditActorDotTone(actorType))}
                        ${severity !== 'info' ? renderStatusPill(severity, getAuditSeverityDotTone(severity)) : ''}
                    </div>
                    <span class="text-[11px] admin-text-muted admin-tabular">${when}</span>
                </div>
                <p class="text-xs admin-text-primary font-medium break-words">${summary} <span class="admin-text-muted">(${category})</span></p>
                ${chips.length ? `<div class="flex flex-wrap items-center gap-1">${chips.join('')}</div>` : ''}
                ${hasDetails ? `
                    <details class="text-[11px]">
                        <summary class="admin-text-muted hover:admin-text-primary cursor-pointer select-none">View details</summary>
                        <pre class="admin-surface-elevated mt-1.5 p-2 rounded-lg font-mono text-[11px] admin-text-secondary overflow-x-auto whitespace-pre-wrap break-all">${prettyDetails}</pre>
                    </details>
                ` : ''}
            </div>
        `;
    }).join('');

    listEl.innerHTML = `
        <div class="hidden md:block admin-table-wrap">
            <table class="admin-table">
                <thead>
                    <tr>
                        <th>Event</th>
                        <th>Actor</th>
                        <th>Summary</th>
                        <th>When</th>
                    </tr>
                </thead>
                <tbody>${desktopRows}</tbody>
            </table>
        </div>
        <div class="md:hidden space-y-2.5">${mobileCards}</div>
    `;
}

function getAdminSkeletonHint(key, { max = 10, fallback = 4 } = {}) {
    try {
        const raw = localStorage.getItem(key);
        if (raw === null || raw === '') return fallback;
        const parsed = parseInt(raw, 10);
        if (!Number.isFinite(parsed) || parsed < 0) return fallback;
        if (parsed === 0) return 0;
        return Math.min(max, Math.max(1, parsed));
    } catch {
        return fallback;
    }
}

function saveAdminSkeletonHint(key, count, { max = 10 } = {}) {
    try {
        const normalized = Number.isFinite(count) ? Math.min(max, Math.max(0, Math.round(count))) : 0;
        localStorage.setItem(key, String(normalized));
    } catch {}
}

function buildAdminResponsiveTableSkeletonHtml({ headers, rowCols, mobileCardHtml, count }) {
    if (count <= 0) {
        return `<div class="admin-empty"><div class="admin-skeleton-bar h-3.5 w-44 mx-auto"></div></div>`;
    }
    const thHtml = headers.map((h) => `<th${h.right ? ' class="text-right"' : ''}>${h.label}</th>`).join('');
    const trHtml = Array.from({ length: count }, (_, idx) => {
        const tds = rowCols.map((col, ci) => `<td${col.right ? ' class="text-right"' : ''}><div class="admin-skeleton-bar ${col.cls[(idx + ci) % col.cls.length]}${col.right ? ' ml-auto' : ''}"></div></td>`).join('');
        return `<tr>${tds}</tr>`;
    }).join('');
    const cardsHtml = Array.from({ length: count }, () => mobileCardHtml).join('');
    return `
        <div class="admin-skeleton-desktop-table admin-table-wrap">
            <table class="admin-table">
                <thead><tr>${thHtml}</tr></thead>
                <tbody>${trHtml}</tbody>
            </table>
        </div>
        <div class="admin-skeleton-mobile-cards">${cardsHtml}</div>
    `;
}

function populateAdminSkeleton(kind, skelEl) {
    if (!skelEl) return;
    if (kind === 'users') {
        const count = getAdminSkeletonHint('nodal_skeleton_hint_admin_users', { max: 8, fallback: 5 });
        skelEl.innerHTML = buildAdminResponsiveTableSkeletonHtml({
            count,
            headers: [
                { label: 'User' },
                { label: 'Status' },
                { label: 'Plan &amp; Quota' },
                { label: 'Activity' },
                { label: 'Actions', right: true }
            ],
            rowCols: [
                { cls: ['h-4 w-44', 'h-4 w-36'] },
                { cls: ['h-5 w-16 rounded-full', 'h-5 w-20 rounded-full'] },
                { cls: ['h-4 w-28', 'h-4 w-24'] },
                { cls: ['h-4 w-20', 'h-4 w-24'] },
                { cls: ['h-7 w-28 rounded-lg'], right: true }
            ],
            mobileCardHtml: `
                <div class="admin-card space-y-2.5">
                    <div class="flex items-start justify-between gap-2">
                        <div class="space-y-1.5 flex-1 min-w-0">
                            <div class="admin-skeleton-bar h-4 w-36"></div>
                            <div class="admin-skeleton-bar h-3 w-48 max-w-full"></div>
                        </div>
                        <div class="admin-skeleton-bar h-5 w-16 rounded-full shrink-0"></div>
                    </div>
                    <div class="flex items-center justify-between gap-2">
                        <div class="admin-skeleton-bar h-3 w-28"></div>
                        <div class="admin-skeleton-bar h-3 w-20"></div>
                    </div>
                    <div class="flex items-center gap-2 pt-2 border-t border-[var(--admin-border)]">
                        <div class="admin-skeleton-bar h-8 flex-1 rounded-lg"></div>
                        <div class="admin-skeleton-bar h-8 w-24 rounded-lg"></div>
                    </div>
                </div>
            `
        });
        return;
    }
    if (kind === 'deletions') {
        const count = getAdminSkeletonHint('nodal_skeleton_hint_admin_deletions', { max: 8, fallback: 3 });
        skelEl.innerHTML = buildAdminResponsiveTableSkeletonHtml({
            count,
            headers: [
                { label: 'Request' },
                { label: 'Account' },
                { label: 'Status' },
                { label: 'Submitted' },
                { label: 'Actions', right: true }
            ],
            rowCols: [
                { cls: ['h-4 w-28', 'h-4 w-24'] },
                { cls: ['h-4 w-40', 'h-4 w-36'] },
                { cls: ['h-5 w-20 rounded-full', 'h-5 w-16 rounded-full'] },
                { cls: ['h-4 w-24', 'h-4 w-28'] },
                { cls: ['h-7 w-24 rounded-lg'], right: true }
            ],
            mobileCardHtml: `
                <div class="admin-card space-y-2.5">
                    <div class="flex items-start justify-between gap-2">
                        <div class="space-y-1.5 flex-1 min-w-0">
                            <div class="admin-skeleton-bar h-4 w-32"></div>
                            <div class="admin-skeleton-bar h-3 w-44 max-w-full"></div>
                        </div>
                        <div class="admin-skeleton-bar h-5 w-16 rounded-full shrink-0"></div>
                    </div>
                    <div class="flex items-center justify-between gap-2">
                        <div class="admin-skeleton-bar h-3 w-20"></div>
                        <div class="admin-skeleton-bar h-3 w-24"></div>
                    </div>
                </div>
            `
        });
        return;
    }
    if (kind === 'pending') {
        const count = getAdminSkeletonHint('nodal_skeleton_hint_admin_pending', { max: 8, fallback: 3 });
        skelEl.innerHTML = buildAdminResponsiveTableSkeletonHtml({
            count,
            headers: [
                { label: 'Account' },
                { label: 'Status' },
                { label: 'Countdown' },
                { label: 'Scheduled' },
                { label: 'Action', right: true }
            ],
            rowCols: [
                { cls: ['h-4 w-40', 'h-4 w-36'] },
                { cls: ['h-5 w-20 rounded-full', 'h-5 w-16 rounded-full'] },
                { cls: ['h-4 w-20', 'h-4 w-24'] },
                { cls: ['h-4 w-28', 'h-4 w-24'] },
                { cls: ['h-7 w-36 rounded-lg'], right: true }
            ],
            mobileCardHtml: `
                <div class="admin-card space-y-2.5">
                    <div class="flex items-start justify-between gap-2">
                        <div class="space-y-1.5 flex-1 min-w-0">
                            <div class="admin-skeleton-bar h-4 w-32"></div>
                            <div class="admin-skeleton-bar h-3 w-44 max-w-full"></div>
                        </div>
                        <div class="admin-skeleton-bar h-5 w-16 rounded-full shrink-0"></div>
                    </div>
                    <div class="flex items-center justify-between gap-2">
                        <div class="admin-skeleton-bar h-3.5 w-20"></div>
                        <div class="admin-skeleton-bar h-3 w-24"></div>
                    </div>
                    <div class="flex items-center gap-2 pt-2 border-t border-[var(--admin-border)]">
                        <div class="admin-skeleton-bar h-8 flex-1 rounded-lg"></div>
                        <div class="admin-skeleton-bar h-8 flex-1 rounded-lg"></div>
                    </div>
                </div>
            `
        });
        return;
    }
    if (kind === 'audit') {
        const count = getAdminSkeletonHint('nodal_skeleton_hint_admin_audit', { max: 8, fallback: 5 });
        skelEl.innerHTML = buildAdminResponsiveTableSkeletonHtml({
            count,
            headers: [
                { label: 'Event' },
                { label: 'Actor' },
                { label: 'Summary' },
                { label: 'When' }
            ],
            rowCols: [
                { cls: ['h-4 w-32', 'h-4 w-36'] },
                { cls: ['h-5 w-16 rounded-full', 'h-5 w-20 rounded-full'] },
                { cls: ['h-4 w-64', 'h-4 w-52'] },
                { cls: ['h-4 w-24', 'h-4 w-28'] }
            ],
            mobileCardHtml: `
                <div class="admin-card space-y-2">
                    <div class="flex items-center justify-between gap-2">
                        <div class="admin-skeleton-bar h-5 w-24 rounded-full"></div>
                        <div class="admin-skeleton-bar h-3 w-20"></div>
                    </div>
                    <div class="admin-skeleton-bar h-4 w-4/5"></div>
                    <div class="admin-skeleton-bar h-3 w-1/2"></div>
                </div>
            `
        });
        return;
    }
    if (kind === 'live') {
        const count = getAdminSkeletonHint('nodal_skeleton_hint_admin_live', { max: 6, fallback: 3 });
        if (count <= 0) {
            skelEl.innerHTML = `<div class="admin-empty"><div class="admin-skeleton-bar h-3.5 w-44 mx-auto"></div></div>`;
            return;
        }
        skelEl.innerHTML = Array.from({ length: count }, () => `
            <div class="admin-card space-y-2.5">
                <div class="flex items-start justify-between gap-2">
                    <div class="space-y-1.5 flex-1 min-w-0">
                        <div class="admin-skeleton-bar h-4 w-48 max-w-full"></div>
                        <div class="admin-skeleton-bar h-3 w-36"></div>
                    </div>
                    <div class="admin-skeleton-bar h-5 w-16 rounded-full shrink-0"></div>
                </div>
                <div class="flex items-center gap-2">
                    <div class="admin-skeleton-bar h-7 w-24 rounded-lg"></div>
                    <div class="admin-skeleton-bar h-7 w-24 rounded-lg"></div>
                </div>
            </div>
        `).join('');
    }
}

function setAdminPanelLoading(panelId, skelEl, isLoading, kind = null) {
    const panel = document.getElementById(panelId);
    if (isLoading && skelEl && kind) {
        populateAdminSkeleton(kind, skelEl);
    }
    if (panel) {
        panel.setAttribute('data-loading', isLoading ? 'true' : 'false');
    }
    if (skelEl) {
        skelEl.classList.toggle('hidden', !isLoading);
    }
}

async function loadAdminUsers({ append = false } = {}) {
    const skel = document.getElementById('admin-users-skeleton');
    if (!append) {
        setAdminPanelLoading('admin-users-panel', skel, true, 'users');
    }

    const search = (document.getElementById('admin-user-search')?.value || '').trim();
    const migration = document.getElementById('admin-filter-migration')?.value || 'all';
    const plan = activeUserChip === 'pro' ? 'pro' : (activeUserChip === 'free' ? 'free' : 'all');
    const role = activeUserChip === 'admin' ? 'admin' : 'all';
    const status = (activeUserChip === 'active' || activeUserChip === 'disabled' || activeUserChip === 'pending_deletion')
        ? activeUserChip
        : 'all';

    const params = new URLSearchParams({
        pageSize: '50',
        plan,
        migration,
        status,
        role
    });
    if (search) params.set('search', search);
    if (append && nextPageToken) params.set('pageToken', nextPageToken);

    try {
        const data = await fetchAdminJson(`/api/admin/users?${params.toString()}`);
        const pageUsers = Array.isArray(data?.users) ? data.users : [];
        loadedUsers = append ? [...loadedUsers, ...pageUsers] : pageUsers;
        nextPageToken = data?.nextPageToken || null;
        if (!append) {
            saveAdminSkeletonHint('nodal_skeleton_hint_admin_users', loadedUsers.length, { max: 8 });
        }
        renderUsersList();
    } finally {
        setAdminPanelLoading('admin-users-panel', skel, false);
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

    const statusDotMap = {
        lobby: 'info',
        active: 'success',
        question: 'success',
        reveal: 'warning',
        leaderboard: 'accent',
        finished: 'neutral'
    };

    listEl.innerHTML = filteredSessions.map((room) => {
        const codeSafe = escapeHtml(room.roomCode);
        const titleSafe = escapeHtml(room.quizTitle || 'Untitled Live Quiz');
        const hostSafe = escapeHtml(room.hostName || room.hostUid || 'Host');
        const statusDot = statusDotMap[room.status] || 'info';
        const isBusy = busyRoomCodes.has(room.roomCode);
        const isFinished = room.status === 'finished';
        const qLabel = room.totalQuestions > 0
            ? `Q${Math.min(room.totalQuestions, room.currentQuestionIndex + 1)}/${room.totalQuestions}`
            : '0 Qs';
        const modeChips = [
            room.pacingMode === 'self_paced' ? 'Self-Paced' : 'Wait-All',
            room.questionOrderMode === 'per_player' ? 'Per-Player' : null,
            room.hostParticipating ? 'Host Playing' : null,
            room.archivedOnly ? 'Archived' : null,
            room.paused ? (room.pausedBy === 'admin' ? 'Paused (Admin)' : 'Paused (Host)') : null
        ].filter(Boolean);

        const playersHtml = room.players.length > 0
            ? room.players.map((p) => {
                const pUid = escapeHtml(p.uid);
                const pName = escapeHtml(p.nickname || 'Player');
                return `
                    <div class="admin-surface-elevated flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs">
                        <div class="flex items-center gap-2 min-w-0">
                            <span class="admin-status-dot ${p.connected ? 'admin-status-dot-success' : ''}" title="${p.connected ? 'Connected' : 'Offline'}" aria-hidden="true"></span><span class="sr-only">${p.connected ? 'Connected' : 'Offline'}</span>
                            <span class="font-medium admin-text-primary truncate">${pName}</span>
                            ${p.isHost ? '<span class="admin-pill text-[10px]">Host</span>' : ''}
                            <span class="font-mono admin-text-muted admin-tabular shrink-0">${Number(p.score) || 0}</span>
                        </div>
                        ${(p.isHost || isFinished) ? '' : `<button type="button" ${isBusy ? 'disabled' : ''} class="admin-kick-player-btn admin-btn admin-btn-danger px-2 py-0.5 text-[11px] shrink-0" data-room="${codeSafe}" data-player-uid="${pUid}" data-player-name="${pName}">Kick</button>`}
                    </div>
                `;
            }).join('')
            : '<p class="text-[11px] admin-text-muted italic">No players in room yet.</p>';

        return `
            <div class="admin-card space-y-3 ${isBusy ? 'opacity-50 pointer-events-none' : ''}">
                <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div class="min-w-0 space-y-1">
                        <div class="flex items-center gap-2 flex-wrap">
                            <span class="font-mono text-xs font-bold px-2 py-0.5 rounded-md admin-surface-elevated admin-text-primary">${codeSafe}</span>
                            <span class="text-sm sm:text-base font-semibold admin-text-primary break-words">${titleSafe}</span>
                            ${renderStatusPill(room.status, statusDot)}
                            ${room.locked ? renderStatusPill('Locked', 'warning') : ''}
                            ${modeChips.map((c) => `<span class="admin-pill text-[10px]">${escapeHtml(c)}</span>`).join('')}
                        </div>
                        <p class="text-xs admin-text-muted admin-tabular">Host: <span class="admin-text-secondary font-medium">${hostSafe}</span> · ${qLabel} (${room.questionDurationSec}s) · <strong class="admin-text-primary">${room.connectedCount}</strong>/${room.playerCount} online · ${escapeHtml(formatDateTime(room.createdAt))}</p>
                        ${room.adminNotice?.message ? `<p class="text-[11px] admin-text-secondary admin-surface-elevated rounded-lg px-2.5 py-1">Active Notice: ${escapeHtml(room.adminNotice.message)}</p>` : ''}
                    </div>
                    <div class="flex items-center gap-1.5 self-start shrink-0">
                        <button type="button" class="admin-copy-room-btn admin-btn" data-room="${codeSafe}">Copy Code</button>
                        <button type="button" ${isBusy ? 'disabled' : ''} class="admin-room-more-btn admin-btn px-2.5" data-room="${codeSafe}" aria-label="Room actions for ${codeSafe}">⋯ Actions</button>
                    </div>
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">${playersHtml}</div>
            </div>
        `;
    }).join('');
}

async function loadAdminLiveSessions({ silent = false } = {}) {
    const skel = document.getElementById('admin-live-skeleton');
    if (!silent) {
        setAdminPanelLoading('admin-live-panel', skel, true, 'live');
    }
    try {
        const data = await fetchAdminJson('/api/admin/live-sessions');
        loadedLiveSessions = Array.isArray(data?.sessions) ? data.sessions : [];
        saveAdminSkeletonHint('nodal_skeleton_hint_admin_live', loadedLiveSessions.length, { max: 6 });
        renderLiveSessionsList();
    } finally {
        setAdminPanelLoading('admin-live-panel', skel, false);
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

    const prevSessions = loadedLiveSessions.map((s) => ({ ...s }));
    // Optimistically update live room state in the UI before the server answers
    if (action === 'delete_room') {
        loadedLiveSessions = loadedLiveSessions.filter((s) => s.roomCode !== roomCode);
    } else {
        loadedLiveSessions = loadedLiveSessions.map((s) => {
            if (s.roomCode !== roomCode) return s;
            if (action === 'lock_room') return { ...s, locked: true };
            if (action === 'unlock_room') return { ...s, locked: false };
            if (action === 'pause_room') return { ...s, paused: true };
            if (action === 'resume_room') return { ...s, paused: false };
            if (action === 'end_session') return { ...s, status: 'finished' };
            return s;
        });
    }
    busyRoomCodes.add(roomCode);
    renderLiveSessionsList();
    try {
        await fetchAdminJson('/api/admin/live-actions', {
            method: 'POST',
            body: JSON.stringify(payload)
        });
        showToast(`${formatAdminActionMeta(action).label} succeeded.`, 'success');
        // Refresh full metrics & tables asynchronously in the background
        loadAllDashboardData().catch(() => {});
    } catch (err) {
        loadedLiveSessions = prevSessions;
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

    const desktopRows = filtered.map((reqItem) => {
        const id = reqItem.requestId || reqItem._id || '';
        const safeId = escapeHtml(id);
        const status = String(reqItem.status || 'pending').toLowerCase();
        const isPending = status === 'pending';
        const isBusy = busyDeletionIds.has(id);
        const statusTone = status === 'completed' ? 'success' : (status === 'rejected' ? 'warning' : 'danger');
        const emailText = escapeHtml(reqItem.email || 'No email');
        const usernameText = reqItem.username ? `@${escapeHtml(reqItem.username)}` : 'Guest / Unlinked';
        const isIdentityVerified = Boolean(reqItem.uid || reqItem.identityVerified);

        return `
            <tr class="${isBusy ? 'opacity-50 pointer-events-none' : ''}">
                <td>
                    <div class="font-mono text-xs font-semibold admin-text-primary">${safeId}</div>
                    <div class="text-[11px] admin-text-muted">${isIdentityVerified ? 'Signed-In Verified' : 'Unverified Request'}</div>
                </td>
                <td>
                    <div class="text-xs font-medium admin-text-primary truncate max-w-[14rem]" title="${emailText}">${emailText}</div>
                    <div class="text-[11px] admin-text-muted truncate max-w-[14rem]">${usernameText}${reqItem.uid ? ` · ${escapeHtml(reqItem.uid)}` : ''}</div>
                    ${reqItem.reason ? `<div class="text-[11px] admin-text-secondary mt-0.5 line-clamp-1" title="${escapeHtml(reqItem.reason)}">${escapeHtml(reqItem.reason)}</div>` : ''}
                </td>
                <td>${renderStatusPill(status.charAt(0).toUpperCase() + status.slice(1), statusTone)}</td>
                <td class="whitespace-nowrap text-xs admin-text-muted admin-tabular">${escapeHtml(formatDateTime(reqItem.createdAt))}</td>
                <td class="text-right whitespace-nowrap">
                    ${isPending ? `
                        <button type="button" ${isBusy ? 'disabled' : ''} class="admin-del-more-btn admin-btn px-2.5" data-request-id="${safeId}" aria-label="Actions for request ${safeId}">⋯ Actions</button>
                    ` : '<span class="text-xs admin-text-muted">—</span>'}
                </td>
            </tr>
        `;
    }).join('');

    const mobileCards = filtered.map((reqItem) => {
        const id = reqItem.requestId || reqItem._id || '';
        const safeId = escapeHtml(id);
        const status = String(reqItem.status || 'pending').toLowerCase();
        const isPending = status === 'pending';
        const isBusy = busyDeletionIds.has(id);
        const statusTone = status === 'completed' ? 'success' : (status === 'rejected' ? 'warning' : 'danger');
        const emailText = escapeHtml(reqItem.email || 'No email');
        const usernameText = reqItem.username ? `@${escapeHtml(reqItem.username)}` : 'Guest / Unlinked';
        const isIdentityVerified = Boolean(reqItem.uid || reqItem.identityVerified);

        return `
            <div class="admin-card space-y-2 ${isBusy ? 'opacity-50 pointer-events-none' : ''}">
                <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                        <p class="text-sm font-semibold admin-text-primary truncate">${emailText}</p>
                        <p class="text-[11px] admin-text-muted font-mono truncate">${safeId} · ${usernameText}</p>
                    </div>
                    ${renderStatusPill(status.charAt(0).toUpperCase() + status.slice(1), statusTone)}
                </div>
                <div class="flex items-center justify-between gap-2 text-[11px] admin-text-muted">
                    <span>${isIdentityVerified ? 'Verified' : 'Unverified'}</span>
                    <span class="admin-tabular">${escapeHtml(formatDateTime(reqItem.createdAt))}</span>
                </div>
                ${reqItem.reason ? `<p class="text-xs admin-text-secondary admin-surface-elevated rounded-lg px-2.5 py-1.5 break-words">${escapeHtml(reqItem.reason)}</p>` : ''}
                ${reqItem.resolutionNote ? `<p class="text-[11px] admin-text-muted">Note: ${escapeHtml(reqItem.resolutionNote)}</p>` : ''}
                ${isPending ? `
                    <div class="flex items-center justify-end gap-2 pt-2 border-t border-[var(--admin-border)]">
                        <button type="button" ${isBusy ? 'disabled' : ''} class="admin-del-more-btn admin-btn w-full" data-request-id="${safeId}">⋯ Actions</button>
                    </div>
                ` : ''}
            </div>
        `;
    }).join('');

    listEl.innerHTML = `
        <div class="hidden md:block admin-table-wrap">
            <table class="admin-table">
                <thead>
                    <tr>
                        <th>Request</th>
                        <th>Account</th>
                        <th>Status</th>
                        <th>Submitted</th>
                        <th class="text-right">Actions</th>
                    </tr>
                </thead>
                <tbody>${desktopRows}</tbody>
            </table>
        </div>
        <div class="md:hidden space-y-2.5">${mobileCards}</div>
    `;
}

async function loadAdminDeletionRequests({ silent = false } = {}) {
    const skel = document.getElementById('admin-deletions-skeleton');
    if (!silent) {
        setAdminPanelLoading('admin-deletions-panel', skel, true, 'deletions');
    }
    try {
        const data = await fetchAdminJson('/api/admin/deletion-requests');
        loadedDeletionRequests = Array.isArray(data?.requests) ? data.requests : [];
        saveAdminSkeletonHint('nodal_skeleton_hint_admin_deletions', loadedDeletionRequests.length, { max: 8 });
        renderDeletionRequestsList();
    } finally {
        setAdminPanelLoading('admin-deletions-panel', skel, false);
    }
}

function formatDeletionCountdown(scheduledDeleteAt) {
    const targetMs = Number(scheduledDeleteAt || 0);
    if (!targetMs || !Number.isFinite(targetMs)) {
        return { text: 'Unavailable', isOverdue: false };
    }
    const diffMs = targetMs - Date.now();
    if (diffMs <= 0) {
        return { text: 'Overdue', isOverdue: true };
    }
    const totalMinutes = Math.floor(diffMs / 60000);
    const days = Math.floor(totalMinutes / (60 * 24));
    const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
    const minutes = totalMinutes % 60;
    const text = days > 0 ? `${days}d ${hours}h left` : `${hours}h ${minutes}m left`;
    return { text, isOverdue: false };
}

function updatePendingDeletionsCountdownsInPlace() {
    const listEl = document.getElementById('admin-pending-deletions-list');
    if (!listEl) return;
    listEl.querySelectorAll('[data-countdown-at]').forEach((el) => {
        const ts = Number(el.getAttribute('data-countdown-at') || 0);
        const { text, isOverdue } = formatDeletionCountdown(ts);
        el.textContent = text;
        el.classList.toggle('font-bold', isOverdue);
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

    const nowMs = Date.now();
    const filtered = loadedPendingDeletions.filter((item) => {
        if (activePendingDeletionFilter === 'expedited') return item.expeditedRequested === true;
        if (activePendingDeletionFilter === 'overdue') {
            const ts = Number(item.scheduledDeleteAt || 0);
            return ts > 0 && ts <= nowMs;
        }
        return true;
    });

    if (!filtered.length) {
        listEl.innerHTML = '';
        if (emptyEl) {
            emptyEl.textContent = activePendingDeletionFilter === 'expedited'
                ? 'No expedited deletion requests right now.'
                : (activePendingDeletionFilter === 'overdue'
                    ? 'No overdue account deletions right now.'
                    : 'No accounts currently scheduled for deletion.');
            emptyEl.classList.remove('hidden');
        }
        return;
    }
    if (emptyEl) emptyEl.classList.add('hidden');

    const desktopRows = filtered.map((item) => {
        const uid = String(item.uid || '');
        const safeUid = escapeHtml(uid);
        const emailText = escapeHtml(item.email || 'No email');
        const displayNameText = escapeHtml(item.displayName || 'Unnamed User');
        const isBusy = busyPendingDeletionUids.has(uid);
        const isExpedited = item.expeditedRequested === true;
        const scheduledMs = Number(item.scheduledDeleteAt || 0);
        const countdown = formatDeletionCountdown(scheduledMs);
        const scheduledStr = scheduledMs ? escapeHtml(formatDateTime(scheduledMs)) : 'Unknown';

        return `
            <tr class="${isBusy ? 'opacity-50 pointer-events-none' : ''}">
                <td>
                    <div class="font-semibold admin-text-primary truncate max-w-[14rem]">${displayNameText}</div>
                    <div class="text-xs admin-text-muted truncate max-w-[16rem]" title="${emailText}">${emailText}</div>
                    <div class="text-[11px] admin-text-muted font-mono truncate max-w-[16rem]">${safeUid}</div>
                </td>
                <td>
                    ${isExpedited ? renderStatusPill('Expedited', 'warning') : renderStatusPill('Pending Deletion', 'danger')}
                </td>
                <td class="whitespace-nowrap">
                    <span class="text-xs font-semibold admin-text-primary admin-tabular" data-countdown-at="${scheduledMs}" title="Scheduled: ${scheduledStr}">${escapeHtml(countdown.text)}</span>
                </td>
                <td class="whitespace-nowrap text-xs admin-text-muted admin-tabular">${scheduledStr}</td>
                <td class="text-right whitespace-nowrap">
                    <div class="inline-flex items-center justify-end gap-1.5">
                        <button type="button" ${isBusy ? 'disabled' : ''} class="admin-pending-cancel-btn admin-btn" data-uid="${safeUid}" data-email="${emailText}">Cancel &amp; Restore</button>
                        <button type="button" ${isBusy ? 'disabled' : ''} class="admin-pending-delete-now-btn admin-btn admin-btn-danger" data-uid="${safeUid}" data-email="${emailText}">
                            ${isBusy ? 'Processing…' : 'Delete Now'}
                        </button>
                    </div>
                </td>
            </tr>
        `;
    }).join('');

    const mobileCards = filtered.map((item) => {
        const uid = String(item.uid || '');
        const safeUid = escapeHtml(uid);
        const emailText = escapeHtml(item.email || 'No email');
        const displayNameText = escapeHtml(item.displayName || 'Unnamed User');
        const isBusy = busyPendingDeletionUids.has(uid);
        const isExpedited = item.expeditedRequested === true;
        const scheduledMs = Number(item.scheduledDeleteAt || 0);
        const countdown = formatDeletionCountdown(scheduledMs);
        const scheduledStr = scheduledMs ? escapeHtml(formatDateTime(scheduledMs)) : 'Unknown';

        return `
            <div class="admin-card space-y-2.5 ${isBusy ? 'opacity-50 pointer-events-none' : ''}">
                <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                        <p class="text-sm font-semibold admin-text-primary truncate">${displayNameText}</p>
                        <p class="text-xs admin-text-muted truncate">${emailText}</p>
                    </div>
                    ${isExpedited ? renderStatusPill('Expedited', 'warning') : renderStatusPill('Pending', 'danger')}
                </div>
                <div class="flex items-center justify-between gap-2 text-xs admin-text-muted admin-tabular">
                    <span class="font-semibold admin-text-primary" data-countdown-at="${scheduledMs}" title="Scheduled: ${scheduledStr}">${escapeHtml(countdown.text)}</span>
                    <span class="text-[11px]">${scheduledStr}</span>
                </div>
                <div class="flex items-center gap-2 pt-2 border-t border-[var(--admin-border)]">
                    <button type="button" ${isBusy ? 'disabled' : ''} class="admin-pending-cancel-btn admin-btn flex-1" data-uid="${safeUid}" data-email="${emailText}">Cancel &amp; Restore</button>
                    <button type="button" ${isBusy ? 'disabled' : ''} class="admin-pending-delete-now-btn admin-btn admin-btn-danger flex-1" data-uid="${safeUid}" data-email="${emailText}">
                        ${isBusy ? 'Processing…' : 'Delete Now'}
                    </button>
                </div>
            </div>
        `;
    }).join('');

    listEl.innerHTML = `
        <div class="hidden md:block admin-table-wrap">
            <table class="admin-table">
                <thead>
                    <tr>
                        <th>Account</th>
                        <th>Status</th>
                        <th>Countdown</th>
                        <th>Scheduled</th>
                        <th class="text-right">Action</th>
                    </tr>
                </thead>
                <tbody>${desktopRows}</tbody>
            </table>
        </div>
        <div class="md:hidden space-y-2.5">${mobileCards}</div>
    `;
}

async function loadAdminPendingDeletions({ silent = false } = {}) {
    const skel = document.getElementById('admin-pending-deletions-skeleton');
    if (!silent) {
        setAdminPanelLoading('admin-pending-deletions-panel', skel, true, 'pending');
    }
    try {
        const data = await fetchAdminJson('/api/admin/pending-deletions');
        loadedPendingDeletions = Array.isArray(data?.pendingDeletions) ? data.pendingDeletions : [];
        saveAdminSkeletonHint('nodal_skeleton_hint_admin_pending', loadedPendingDeletions.length, { max: 8 });
        renderPendingDeletionsList();
    } finally {
        setAdminPanelLoading('admin-pending-deletions-panel', skel, false);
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
        await loadAllDashboardData();
    } catch (err) {
        showToast(err?.message || 'Failed to execute permanent deletion.', 'error');
    } finally {
        busyPendingDeletionUids.delete(uid);
        renderPendingDeletionsList();
    }
}

async function executeCancelPendingDeletion(uid, email = '') {
    if (!uid || busyPendingDeletionUids.has(uid)) return;
    const label = email && email !== 'No email' ? `${email} (${uid})` : uid;
    const reason = await showModal({
        title: 'Cancel Scheduled Deletion & Restore',
        messageHtml: `Cancel the 30-day deletion for <strong>${escapeHtml(label)}</strong>, re-enable Auth, and restore the account?`,
        confirmText: 'Cancel & Restore',
        inputPlaceholder: 'Reason note (optional, logged in audit)...'
    });
    if (reason === null || reason === false) return;

    busyPendingDeletionUids.add(uid);
    renderPendingDeletionsList();
    try {
        await fetchAdminJson('/api/admin/cancel-deletion', {
            method: 'POST',
            body: JSON.stringify({
                uid,
                ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim() } : {})
            })
        });
        loadedPendingDeletions = loadedPendingDeletions.filter((item) => item.uid !== uid);
        showToast('Scheduled deletion cancelled and account restored.', 'success');
        await loadAllDashboardData();
        if (activeDetailUserUid === uid) {
            openUserDetailDialog(uid);
        }
    } catch (err) {
        showToast(err?.message || 'Failed to cancel scheduled deletion.', 'error');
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
    if (!append) {
        auditNextBeforeMs = null;
        auditHasMore = false;
        setAdminPanelLoading('admin-audit-panel', skel, true, 'audit');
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
        actionType: activeAuditActionType,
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
            saveAdminSkeletonHint('nodal_skeleton_hint_admin_audit', loadedLogs.length, { max: 8 });
        }
        renderAuditLogs();
    } finally {
        setAdminPanelLoading('admin-audit-panel', skel, false);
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
    activeAuditActionType = 'all';
    document.querySelectorAll('.admin-audit-type-btn').forEach((b) => {
        const active = (b.dataset.auditActionType || 'all') === 'all';
        b.classList.toggle('admin-btn-primary', active);
        b.classList.toggle('admin-text-muted', !active);
        b.setAttribute('aria-pressed', String(active));
    });
    if (searchEl) searchEl.value = String(query || '').trim();
    setAdminTab('audit');
}

async function loadAllDashboardData() {
    if (!currentAdminUser) return;
    showStatusBanner('');
    const kpiSection = document.getElementById('admin-kpi-section');
    const kpiSkeleton = document.getElementById('admin-kpi-skeleton');
    if (kpiSection) kpiSection.setAttribute('data-loading', 'true');
    if (kpiSkeleton) kpiSkeleton.classList.remove('hidden');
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
    } finally {
        if (kpiSection) kpiSection.setAttribute('data-loading', 'false');
        if (kpiSkeleton) kpiSkeleton.classList.add('hidden');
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
    } else if (action === 'disable_user' || action === 'enable_user') {
        const isDisable = action === 'disable_user';
        const reason = await showModal({
            title: isDisable ? 'Disable Account' : 'Re-enable Account',
            messageHtml: isDisable
                ? `Disable account <strong>${escapeHtml(label)}</strong> and revoke all active sessions?`
                : `Re-enable account <strong>${escapeHtml(label)}</strong> so the user can sign in again?`,
            confirmText: isDisable ? 'Disable Account' : 'Re-enable Account',
            isDestructive: isDisable,
            inputPlaceholder: 'Reason note (optional, logged in audit)...'
        });
        if (reason === null || reason === false) return;
        if (typeof reason === 'string' && reason.trim()) {
            extra = { ...extra, reason: reason.trim() };
        }
    } else if (action === 'set_role') {
        const ok = await showModal({
            title: 'Update Account Role',
            messageHtml: `Change role of <strong>${escapeHtml(label)}</strong> to <strong>${escapeHtml(extra.role)}</strong>?`,
            confirmText: 'Confirm',
            isDestructive: extra.role === 'admin'
        });
        if (!ok) return;
    }

    const prevUsers = loadedUsers.map((u) => ({ ...u }));
    // Optimistically patch the targeted user row before server responds
    if (action === 'delete_user') {
        loadedUsers = loadedUsers.filter((u) => u.uid !== uid);
    } else {
        loadedUsers = loadedUsers.map((u) => {
            if (u.uid !== uid) return u;
            if (action === 'disable_user') return { ...u, disabled: true, status: 'disabled' };
            if (action === 'enable_user') return { ...u, disabled: false, status: 'active' };
            if (action === 'set_plan' && extra.plan) return { ...u, plan: String(extra.plan).toLowerCase() };
            if (action === 'set_role' && extra.role) return { ...u, role: String(extra.role).toLowerCase() };
            return u;
        });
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
        if (activeDetailUserUid === uid && action === 'delete_user') {
            closeUserDetailDialog();
        }
        // Reconcile full dashboard metrics asynchronously without blocking the UI
        loadAllDashboardData()
            .then(() => {
                if (activeDetailUserUid === uid && action !== 'delete_user') {
                    openUserDetailDialog(uid);
                }
            })
            .catch(() => {});
    } catch (err) {
        loadedUsers = prevUsers;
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

function closeUserDetailDialog() {
    const dialog = document.getElementById('admin-user-detail-dialog');
    activeDetailUserUid = null;
    if (dialog && dialog.open) {
        dialog.close();
    }
}

async function openUserDetailDialog(uid) {
    if (!uid) return;
    const dialog = document.getElementById('admin-user-detail-dialog');
    const titleEl = document.getElementById('admin-user-detail-title');
    const subtitleEl = document.getElementById('admin-user-detail-subtitle');
    const bodyEl = document.getElementById('admin-user-detail-body');
    const footerEl = document.getElementById('admin-user-detail-footer');
    if (!dialog || !bodyEl || !footerEl) return;

    activeDetailUserUid = uid;
    const cached = loadedUsers.find((u) => u.uid === uid);
    if (titleEl) titleEl.textContent = cached?.displayName || cached?.email || 'User Snapshot';
    if (subtitleEl) subtitleEl.textContent = uid;
    bodyEl.innerHTML = `
        <div class="space-y-2.5" aria-hidden="true">
            <div class="admin-skeleton-row"></div>
            <div class="admin-skeleton-row"></div>
            <div class="admin-skeleton-row"></div>
        </div>
    `;
    footerEl.innerHTML = '';

    if (!dialog.open) {
        dialog.showModal();
    }

    try {
        const data = await fetchAdminJson(`/api/admin/user-detail?uid=${encodeURIComponent(uid)}`);
        if (activeDetailUserUid !== uid) return;
        const user = data?.user || cached || { uid };
        const storage = data?.storage || {};
        const pending = data?.pendingDeletion || null;
        const logs = Array.isArray(data?.recentAuditLogs) ? data.recentAuditLogs : [];

        if (titleEl) titleEl.textContent = user.displayName || user.email || user.username || 'User Snapshot';
        if (subtitleEl) subtitleEl.textContent = `${user.email || 'No email'} · ${uid}`;

        const statusPill = user.pendingDeletion
            ? renderStatusPill('Pending Deletion', 'danger')
            : (user.disabled ? renderStatusPill('Disabled', 'danger') : renderStatusPill('Active', 'success'));
        const planPill = user.plan === 'pro' ? renderStatusPill('Pro', 'warning') : renderStatusPill('Free', 'neutral');
        const rolePill = user.role === 'admin' ? renderStatusPill('Admin', 'accent') : renderStatusPill('User', 'neutral');
        const verifiedPill = user.emailVerified ? renderStatusPill('Verified', 'info') : renderStatusPill('Unverified', 'neutral');

        const providersHtml = Array.isArray(user.providerIds) && user.providerIds.length
            ? user.providerIds.map((p) => `<span class="admin-pill">${escapeHtml(formatProviderLabel(p))}</span>`).join('')
            : '<span class="text-xs admin-text-muted">None recorded</span>';

        const r2Text = storage.r2Configured
            ? `${formatBytes(storage.r2Bytes)} (${Number(storage.r2ObjectCount) || 0} objects)`
            : 'R2 unbound';
        const effQuota = user.effectiveQuota || { maxStorageLabel: user.plan === 'pro' ? '250 MB' : '50 MB', maxGenerationsPerWindow: user.plan === 'pro' ? 25 : 5, shortTermMax: 1 };

        const pendingHtml = pending ? (() => {
            const countdown = formatDeletionCountdown(pending.scheduledDeleteAt);
            return `
                <div class="rounded-xl border border-[var(--admin-danger-border)] bg-[var(--admin-danger-soft)] p-3 space-y-1 text-xs">
                    <div class="flex items-center justify-between gap-2 font-semibold admin-text-primary">
                        <span>Scheduled 30-Day Deletion${pending.expeditedRequested ? ' (Expedited)' : ''}</span>
                        <span class="admin-tabular">${escapeHtml(countdown.text)}</span>
                    </div>
                    <p class="admin-text-secondary">Scheduled purge: ${escapeHtml(formatDateTime(pending.scheduledDeleteAt))}</p>
                </div>
            `;
        })() : '';

        const disabledReasonHtml = user.disabledReason
            ? `<div class="admin-surface-elevated rounded-xl p-3 text-xs"><span class="font-semibold admin-text-secondary">Disable Note:</span> <span class="admin-text-primary">${escapeHtml(user.disabledReason)}</span></div>`
            : '';

        const logsHtml = logs.length
            ? logs.map((entry) => {
                const meta = formatAdminActionMeta(entry.action);
                return `
                    <div class="admin-surface-elevated rounded-lg px-3 py-2 space-y-1">
                        <div class="flex items-center justify-between gap-2">
                            ${renderStatusPill(meta.label, meta.dotTone)}
                            <span class="text-[11px] admin-text-muted admin-tabular">${escapeHtml(formatDateTime(entry.createdAtMs || entry.timestamp))}</span>
                        </div>
                        <p class="text-xs admin-text-secondary break-words">${escapeHtml(entry.summary || meta.label)}</p>
                    </div>
                `;
            }).join('')
            : '<p class="text-xs admin-text-muted italic">No recent audit entries recorded for this account.</p>';

        bodyEl.innerHTML = `
            <div class="flex flex-wrap items-center gap-1.5">
                ${statusPill}
                ${planPill}
                ${rolePill}
                ${verifiedPill}
            </div>
            ${pendingHtml}
            ${disabledReasonHtml}
            <div class="grid grid-cols-2 gap-2.5 text-xs">
                <div class="admin-surface-elevated rounded-xl p-3">
                    <p class="text-xs admin-text-muted font-medium">Last Online</p>
                    <p class="mt-1 font-medium">${formatLastOnline(user.lastOnlineAt, user.lastOnlineAtMs)}</p>
                </div>
                <div class="admin-surface-elevated rounded-xl p-3">
                    <p class="text-xs admin-text-muted font-medium">Last Sign-In</p>
                    <p class="mt-1 admin-text-primary admin-tabular">${escapeHtml(formatDateTime(user.lastSignInAt))}</p>
                </div>
                <div class="admin-surface-elevated rounded-xl p-3">
                    <p class="text-xs admin-text-muted font-medium">Synced Quizzes</p>
                    <p class="mt-1 font-bold text-sm admin-text-primary admin-tabular">${Number(storage.firestoreQuizCount) || 0}</p>
                </div>
                <div class="admin-surface-elevated rounded-xl p-3">
                    <p class="text-xs admin-text-muted font-medium">R2 Cloud Storage</p>
                    <p class="mt-1 font-medium admin-text-primary admin-tabular">${escapeHtml(r2Text)}</p>
                </div>
                <div class="admin-surface-elevated rounded-xl p-3">
                    <p class="text-xs admin-text-muted font-medium">Effective Quota</p>
                    <p class="mt-1 admin-text-primary admin-tabular">${escapeHtml(effQuota.maxStorageLabel)} · ${effQuota.maxGenerationsPerWindow}/3h</p>
                </div>
                <div class="admin-surface-elevated rounded-xl p-3">
                    <p class="text-xs admin-text-muted font-medium">Joined</p>
                    <p class="mt-1 admin-text-primary admin-tabular">${escapeHtml(formatDateTime(user.createdAt))}</p>
                </div>
            </div>
            <div class="space-y-1.5">
                <p class="text-xs admin-text-muted font-medium">Linked Sign-In Providers</p>
                <div class="flex flex-wrap gap-1.5">${providersHtml}</div>
            </div>
            <div class="space-y-2">
                <div class="flex items-center justify-between gap-2">
                    <p class="text-xs admin-text-muted font-medium">Recent Audit Entries</p>
                    <button type="button" id="admin-detail-view-logs-btn" class="admin-btn px-2 py-1 text-[11px]">View All Logs</button>
                </div>
                <div class="space-y-1.5">${logsHtml}</div>
            </div>
        `;

        const isSelf = uid === (currentAdminUser?.uid || '');
        const toggleDisabledAction = user.disabled ? 'enable_user' : 'disable_user';
        const toggleDisabledLabel = user.disabled ? 'Re-enable Account' : 'Disable Account';
        footerEl.innerHTML = `
            ${pending ? `<button type="button" id="admin-detail-cancel-del-btn" class="admin-btn">Cancel Pending Deletion</button>` : ''}
            <button type="button" id="admin-detail-quota-btn" class="admin-btn">Edit Quota</button>
            ${!pending ? `<button type="button" id="admin-detail-toggle-disable-btn" ${isSelf ? 'disabled' : ''} class="admin-btn ${user.disabled ? '' : 'admin-btn-danger'}">${escapeHtml(toggleDisabledLabel)}</button>` : ''}
        `;

        document.getElementById('admin-detail-view-logs-btn')?.addEventListener('click', () => {
            closeUserDetailDialog();
            openAuditLogsWithSearch(uid);
        });
        document.getElementById('admin-detail-quota-btn')?.addEventListener('click', () => {
            closeUserDetailDialog();
            openQuotaModal(user);
        });
        document.getElementById('admin-detail-toggle-disable-btn')?.addEventListener('click', () => {
            executeAdminAction(toggleDisabledAction, uid, user.email || '');
        });
        document.getElementById('admin-detail-cancel-del-btn')?.addEventListener('click', () => {
            executeCancelPendingDeletion(uid, user.email || '');
        });
    } catch (err) {
        if (activeDetailUserUid !== uid) return;
        bodyEl.innerHTML = `<div class="admin-empty">${escapeHtml(err?.message || 'Unable to load user details.')}</div>`;
    }
}

let activeQuotaTargetUser = null;

function closeQuotaModal() {
    const modal = document.getElementById('admin-quota-modal');
    if (modal) modal.classList.add('hidden');
    lockAdminScroll(false);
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
    lockAdminScroll(true);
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
    closeRowActionMenu();
    const prevTab = activeAdminTab;
    const nextTab = (tabName === 'audit' || tabName === 'live' || tabName === 'deletions' || tabName === 'pending-deletions') ? tabName : 'users';
    if (prevTab && prevTab !== nextTab) {
        adminTabScrollY.set(prevTab, window.scrollY || document.documentElement.scrollTop || 0);
    }
    activeAdminTab = nextTab;
    const tabMap = {
        users: { tab: document.getElementById('admin-tab-users'), panel: document.getElementById('admin-users-panel') },
        live: { tab: document.getElementById('admin-tab-live'), panel: document.getElementById('admin-live-panel') },
        deletions: { tab: document.getElementById('admin-tab-deletions'), panel: document.getElementById('admin-deletions-panel') },
        'pending-deletions': { tab: document.getElementById('admin-tab-pending-deletions'), panel: document.getElementById('admin-pending-deletions-panel') },
        audit: { tab: document.getElementById('admin-tab-audit'), panel: document.getElementById('admin-audit-panel') }
    };

    for (const [key, { tab, panel }] of Object.entries(tabMap)) {
        const isActive = key === activeAdminTab;
        if (tab) {
            tab.className = 'admin-tab-btn';
            tab.setAttribute('aria-selected', String(isActive));
        }
        if (panel) panel.classList.toggle('hidden', !isActive);
    }

    const activeTabEl = tabMap[activeAdminTab]?.tab;
    const tabListEl = activeTabEl?.parentElement;
    if (tabListEl) {
        tabListEl.dataset.slidingTabs = 'true';
        syncSlidingTabIndicator(tabListEl, activeTabEl, { mode: 'underline' });
    }
    if (prevTab !== nextTab) {
        const dir = ADMIN_TAB_ORDER.indexOf(nextTab) >= ADMIN_TAB_ORDER.indexOf(prevTab) ? 'forward' : 'backward';
        triggerDirectionalSlide(tabMap[nextTab]?.panel, dir);
    }

    if (prevTab !== nextTab) {
        const savedY = adminTabScrollY.get(nextTab);
        if (typeof savedY === 'number' && Number.isFinite(savedY)) {
            requestAnimationFrame(() => window.scrollTo({ top: savedY, left: 0, behavior: 'instant' }));
        }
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
    try {
        const savedTheme = localStorage.getItem('nodal-theme') || localStorage.getItem('theme');
        if (savedTheme && ['editorial', 'studio', 'paper', 'classic'].includes(savedTheme)) {
            document.documentElement.dataset.theme = savedTheme;
        }
        const savedReduceMotion = localStorage.getItem('nodal_reduce_motion')
            || localStorage.getItem('nodal-reduce-motion')
            || localStorage.getItem('reduceMotion');
        const prefersOsReduced = typeof window.matchMedia === 'function'
            && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (savedReduceMotion === 'on' || savedReduceMotion === 'true' || (!savedReduceMotion && prefersOsReduced)) {
            document.documentElement.classList.add('reduce-motion');
        }
    } catch {}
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
    const filterMigration = document.getElementById('admin-filter-migration');
    const usersExportCsvBtn = document.getElementById('admin-users-export-csv-btn');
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
    const auditExportCsvBtn = document.getElementById('admin-audit-export-csv-btn');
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
    const syncPendingFilterPills = () => {
        document.querySelectorAll('.admin-pending-filter-btn').forEach((b) => {
            const active = (b.dataset.pendingFilter || 'all') === activePendingDeletionFilter;
            b.classList.toggle('admin-btn-primary', active);
            b.classList.toggle('admin-text-muted', !active);
            b.setAttribute('aria-pressed', String(active));
        });
    };
    syncPendingFilterPills();
    document.querySelectorAll('.admin-pending-filter-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            activePendingDeletionFilter = btn.dataset.pendingFilter || 'all';
            syncPendingFilterPills();
            renderPendingDeletionsList();
        });
    });

    if (pendingDeletionsList) {
        pendingDeletionsList.onclick = (e) => {
            const cancelBtn = e.target.closest('.admin-pending-cancel-btn');
            if (cancelBtn && !cancelBtn.disabled) {
                const uid = cancelBtn.dataset.uid || '';
                const email = cancelBtn.dataset.email || '';
                if (uid) executeCancelPendingDeletion(uid, email);
                return;
            }
            const btn = e.target.closest('.admin-pending-delete-now-btn');
            if (!btn || btn.disabled) return;
            const uid = btn.dataset.uid || '';
            const email = btn.dataset.email || '';
            if (uid) {
                executePendingDeletionNow(uid, email);
            }
        };
    }

    const syncDeletionFilterPills = () => {
        document.querySelectorAll('.admin-deletion-filter-btn').forEach((b) => {
            const active = (b.dataset.delFilter || 'all') === activeDeletionFilter;
            b.classList.toggle('admin-btn-primary', active);
            b.classList.toggle('admin-text-muted', !active);
            b.setAttribute('aria-pressed', String(active));
        });
    };
    syncDeletionFilterPills();
    document.querySelectorAll('.admin-deletion-filter-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            activeDeletionFilter = btn.dataset.delFilter || 'all';
            syncDeletionFilterPills();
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
            const moreBtn = e.target.closest('.admin-del-more-btn');
            if (moreBtn && !moreBtn.disabled) {
                const reqId = moreBtn.dataset.requestId || '';
                const reqItem = loadedDeletionRequests.find((r) => (r.requestId || r._id || '') === reqId);
                if (!reqItem) return;
                const email = reqItem.email || '';
                const isVerified = Boolean(reqItem.uid || reqItem.identityVerified);
                openRowActionMenu(moreBtn, {
                    title: email || reqId,
                    subtitle: `Request ${reqId}`,
                    items: [
                        {
                            label: 'Mark Completed',
                            onSelect: () => executeDeletionRequestAction('mark_completed', reqId, email, isVerified)
                        },
                        {
                            label: 'Reject Request',
                            onSelect: () => executeDeletionRequestAction('reject_request', reqId, email, isVerified)
                        },
                        {
                            label: 'Approve & Purge Account',
                            danger: true,
                            onSelect: () => executeDeletionRequestAction('approve_and_delete', reqId, email, isVerified)
                        }
                    ]
                });
                return;
            }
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

    const syncLiveFilterPills = () => {
        document.querySelectorAll('.admin-live-filter-btn').forEach((b) => {
            const active = (b.dataset.liveFilter || 'all') === activeLiveFilter;
            b.classList.toggle('admin-btn-primary', active);
            b.classList.toggle('admin-text-muted', !active);
            b.setAttribute('aria-pressed', String(active));
        });
    };
    syncLiveFilterPills();
    document.querySelectorAll('.admin-live-filter-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            activeLiveFilter = btn.dataset.liveFilter || 'all';
            syncLiveFilterPills();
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
                    morphButtonIconToCheck(copyBtn);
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
            const moreBtn = e.target.closest('.admin-room-more-btn');
            if (moreBtn && !moreBtn.disabled) {
                const code = moreBtn.dataset.room || '';
                const room = loadedLiveSessions.find((r) => r.roomCode === code);
                if (!room) return;
                const isFinished = room.status === 'finished';
                const items = [
                    { label: 'View Room Logs', onSelect: () => openAuditLogsWithSearch(code) }
                ];
                if (!isFinished) {
                    items.push(
                        { label: 'Advance Phase', onSelect: () => executeLiveRoomAction('advance_phase', code) },
                        { label: room.paused ? 'Resume Quiz' : 'Pause Quiz', onSelect: () => executeLiveRoomAction(room.paused ? 'resume_room' : 'pause_room', code) },
                        { label: room.locked ? 'Unlock Join' : 'Lock Join', onSelect: () => executeLiveRoomAction(room.locked ? 'unlock_room' : 'lock_room', code) },
                        { label: 'Send Notice', onSelect: () => executeLiveRoomAction('broadcast_notice', code) },
                        { label: 'End Session', danger: true, onSelect: () => executeLiveRoomAction('end_session', code) }
                    );
                }
                if (!room.archivedOnly) {
                    items.push({ label: 'Delete Room', danger: true, onSelect: () => executeLiveRoomAction('delete_room', code) });
                }
                openRowActionMenu(moreBtn, {
                    title: room.quizTitle || `Room ${code}`,
                    subtitle: `Code: ${code}`,
                    items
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
    if (filterMigration) filterMigration.onchange = triggerFilterLoad;
    const syncUserFilterChips = () => {
        document.querySelectorAll('.admin-user-chip-btn').forEach((b) => {
            const active = (b.dataset.userChip || 'all') === activeUserChip;
            b.classList.toggle('admin-btn-primary', active);
            b.classList.toggle('admin-text-muted', !active);
            b.setAttribute('aria-pressed', String(active));
        });
    };
    syncUserFilterChips();
    document.querySelectorAll('.admin-user-chip-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            activeUserChip = btn.dataset.userChip || 'all';
            syncUserFilterChips();
            triggerFilterLoad();
        });
    });
    if (usersExportCsvBtn) {
        usersExportCsvBtn.onclick = () => {
            const headers = ['UID', 'Email', 'Display Name', 'Username', 'Status', 'Role', 'Plan', 'Email Verified', 'Last Online', 'Joined'];
            const rows = (loadedUsers || []).map((u) => [
                u.uid || '',
                u.email || '',
                u.displayName || '',
                u.username ? `@${u.username}` : '',
                u.pendingDeletion ? 'pending_deletion' : (u.disabled ? 'disabled' : 'active'),
                u.role || 'user',
                u.plan || 'free',
                u.emailVerified ? 'yes' : 'no',
                u.lastOnlineAt || '',
                u.createdAt ? new Date(u.createdAt).toISOString() : ''
            ]);
            const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
            downloadCsv(`nodal-users-${stamp}.csv`, headers, rows);
            showToast(`Exported ${rows.length} user rows as CSV.`, 'success');
        };
    }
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
    const syncAuditTypeChips = () => {
        document.querySelectorAll('.admin-audit-type-btn').forEach((b) => {
            const active = (b.dataset.auditActionType || 'all') === activeAuditActionType;
            b.classList.toggle('admin-btn-primary', active);
            b.classList.toggle('admin-text-muted', !active);
            b.setAttribute('aria-pressed', String(active));
        });
    };

    // Wire empty-state reset CTAs across all 5 Admin panels
    document.querySelectorAll('[data-admin-reset]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const target = btn.dataset.adminReset;
            if (target === 'users') {
                if (searchInput) searchInput.value = '';
                if (filterMigration) filterMigration.value = 'all';
                document.querySelector('.admin-user-chip-btn[data-user-chip="all"]')?.click();
            } else if (target === 'live') {
                if (liveSearchInput) { liveSearchInput.value = ''; liveSearchInput.dispatchEvent(new Event('input')); }
                document.querySelector('.admin-live-filter-btn[data-live-filter="all"]')?.click();
            } else if (target === 'deletions') {
                if (deletionsSearchInput) { deletionsSearchInput.value = ''; deletionsSearchInput.dispatchEvent(new Event('input')); }
                document.querySelector('.admin-deletion-filter-btn[data-del-filter="all"]')?.click();
            } else if (target === 'pending-deletions') {
                document.querySelector('.admin-pending-filter-btn[data-pending-filter="all"]')?.click();
            } else if (target === 'audit') {
                auditResetBtn?.click();
            }
        });
    });
    syncAuditTypeChips();
    document.querySelectorAll('.admin-audit-type-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            activeAuditActionType = btn.dataset.auditActionType || 'all';
            syncAuditTypeChips();
            triggerAuditFilterLoad();
        });
    });
    if (auditResetBtn) {
        auditResetBtn.onclick = () => {
            if (auditSearchInput) auditSearchInput.value = '';
            if (auditCategorySelect) auditCategorySelect.value = 'all';
            if (auditActorSelect) auditActorSelect.value = 'all';
            if (auditSeveritySelect) auditSeveritySelect.value = 'all';
            if (auditRangeSelect) auditRangeSelect.value = 'all';
            activeAuditActionType = 'all';
            syncAuditTypeChips();
            triggerAuditFilterLoad();
        };
    }
    if (auditExportCsvBtn) {
        auditExportCsvBtn.onclick = () => {
            const headers = ['Timestamp', 'Action', 'Category', 'Severity', 'Actor Type', 'Actor Email', 'Actor UID', 'Target UID', 'Target ID', 'Summary'];
            const rows = (loadedLogs || []).map((entry) => [
                entry.timestamp || (entry.createdAtMs ? new Date(entry.createdAtMs).toISOString() : ''),
                entry.action || '',
                entry.category || '',
                entry.severity || 'info',
                entry.actorType || '',
                entry.actorEmail || '',
                entry.actorUid || '',
                entry.targetUid || '',
                entry.targetId || '',
                entry.summary || ''
            ]);
            const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
            downloadCsv(`nodal-audit-logs-${stamp}.csv`, headers, rows);
            showToast(`Exported ${rows.length} audit rows as CSV.`, 'success');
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
                    morphButtonIconToCheck(copyBtn);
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
            const moreBtn = e.target.closest('.admin-user-more-btn');
            if (moreBtn && !moreBtn.disabled) {
                const uid = moreBtn.dataset.uid || '';
                const user = loadedUsers.find((u) => u.uid === uid);
                if (!user) return;
                const isSelf = user.uid === (currentAdminUser?.uid || '');
                const email = user.email || '';
                const toggleDisabledAction = user.disabled ? 'enable_user' : 'disable_user';
                const toggleDisabledLabel = user.disabled ? 'Enable Account' : 'Disable Account';
                const togglePlanTarget = user.plan === 'pro' ? 'free' : 'pro';
                const togglePlanLabel = user.plan === 'pro' ? 'Set Free Plan' : 'Grant Pro Plan';
                const toggleRoleTarget = user.role === 'admin' ? 'user' : 'admin';
                const toggleRoleLabel = user.role === 'admin' ? 'Remove Admin' : 'Make Admin';

                openRowActionMenu(moreBtn, {
                    title: user.displayName || user.email || 'User Actions',
                    subtitle: user.email || uid,
                    items: [
                        {
                            label: togglePlanLabel,
                            onSelect: () => executeAdminAction('set_plan', uid, email, { plan: togglePlanTarget })
                        },
                        {
                            label: 'Reset Cooldown',
                            onSelect: () => executeAdminAction('reset_cooldown', uid, email)
                        },
                        {
                            label: 'Revoke Sessions',
                            onSelect: () => executeAdminAction('revoke_sessions', uid, email)
                        },
                        {
                            label: toggleRoleLabel,
                            disabled: isSelf && user.role === 'admin',
                            onSelect: () => executeAdminAction('set_role', uid, email, { role: toggleRoleTarget })
                        },
                        {
                            label: 'View Audit Logs',
                            onSelect: () => openAuditLogsWithSearch(uid)
                        },
                        {
                            label: 'Copy UID',
                            onSelect: async () => {
                                if (navigator.clipboard?.writeText) {
                                    await navigator.clipboard.writeText(uid).catch(() => {});
                                    showToast('Copied UID', 'success');
                                }
                            }
                        },
                        {
                            label: toggleDisabledLabel,
                            danger: !user.disabled,
                            disabled: isSelf,
                            onSelect: () => executeAdminAction(toggleDisabledAction, uid, email)
                        },
                        {
                            label: 'Delete Account',
                            danger: true,
                            disabled: isSelf,
                            onSelect: () => executeAdminAction('delete_user', uid, email)
                        }
                    ]
                });
                return;
            }
            const actionBtn = e.target.closest('.admin-user-action-btn');
            if (actionBtn && !actionBtn.disabled) {
                const action = actionBtn.dataset.action;
                const uid = actionBtn.dataset.uid;
                const email = actionBtn.dataset.email || '';
                const extra = {};
                if (actionBtn.dataset.plan) extra.plan = actionBtn.dataset.plan;
                if (actionBtn.dataset.role) extra.role = actionBtn.dataset.role;
                await executeAdminAction(action, uid, email, extra);
                return;
            }
            if (e.target.closest('button, a, input, select')) return;
            const rowOrCard = e.target.closest('[data-admin-uid]');
            if (rowOrCard) {
                const uid = rowOrCard.dataset.adminUid || '';
                if (uid) openUserDetailDialog(uid);
            }
        };
    }

    const detailDialog = document.getElementById('admin-user-detail-dialog');
    const detailCloseBtn = document.getElementById('admin-user-detail-close-btn');
    if (detailCloseBtn) {
        detailCloseBtn.onclick = closeUserDetailDialog;
    }
    if (detailDialog) {
        detailDialog.addEventListener('close', () => {
            activeDetailUserUid = null;
            detailDialog.returnValue = '';
        });
        if (!('closedBy' in HTMLDialogElement.prototype)) {
            const outside = (e) => {
                const r = detailDialog.getBoundingClientRect();
                return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
            };
            let pressedOutside = false;
            detailDialog.addEventListener('pointerdown', (e) => {
                pressedOutside = outside(e);
            });
            detailDialog.addEventListener('pointerup', (e) => {
                if (pressedOutside && outside(e)) closeUserDetailDialog();
            });
        }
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
