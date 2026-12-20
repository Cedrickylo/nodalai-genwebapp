// scripts/deleteNotification.js
// Unified top-right slide-in notification stack for optimistic 5-second Undo deletions
// and website-wide toast notifications (main app + Admin Console).
// Imports only ./state.js to avoid circular ESM dependencies across helpers, storageBreakdown, liveMultiplayer, quizOffline, and adminPage.

import { state } from './state.js';
import { pulseRestoredItem, isReducedMotionPreferred } from './helpers/uiMotion.js';

const STACK_CONTAINER_ID = 'optimistic-delete-toast-stack';
const MAX_REGULAR_TOASTS = 2;
const DEFAULT_COOLDOWN_MS = 4500;

const NOTIFICATION_GROUP_RULES = [
    { group: 'cloud-sync', pattern: /\b(sync|syncing|synced|up to date)\b/ },
    { group: 'offline-downloads', pattern: /\b(saved offline|renewed offline|offline access|offline download)\b/ },
    { group: 'network-status', pattern: /\b(offline|no internet|internet connection|servers? unreachable|connection.*restored|reconnecting|back online)\b/ },
    { group: 'audio-mute', pattern: /\b(muted|unmuted|live sounds)\b/ },
    { group: 'clipboard', pattern: /\b(copied|clipboard)\b/ },
    { group: 'quiz-save', pattern: /\b(progress saved|changes saved|quiz saved)\b/ },
    { group: 'live-timer-extend', pattern: /\+10\s*seconds?\s*added/ },
    { group: 'live-host-role', pattern: /\b(host-only|host-player)\b/ },
    { group: 'live-moderation', pattern: /\b(removed .* from lobby|allow(ed)? .* to rejoin|removed players can now rejoin)\b/ },
    { group: 'ai-generation-status', pattern: /\b(ai service|ai response|malformed|more unique questions|generation timed out)\b/ },
    { group: 'quiz-feedback', pattern: /\b(incorrect response|attempts remaining|time's up|attempts exceeded)\b/ }
];

export function inferNotificationGroup(title, message, explicitGroup) {
    const explicit = String(explicitGroup ?? '').trim();
    if (explicit) return explicit;
    const combined = `${String(title ?? '')} ${String(message ?? '')}`.trim().toLowerCase();
    if (!combined) return null;
    for (const rule of NOTIFICATION_GROUP_RULES) {
        if (rule.pattern.test(combined)) {
            return rule.group;
        }
    }
    return null;
}

const TYPE_META = {
    success: {
        chip: 'Success',
        chipClass: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25',
        borderClass: 'border-white/[0.12]',
        barClass: 'bg-emerald-400/80',
        defaultDurationMs: 3000,
        role: 'status'
    },
    error: {
        chip: 'Error',
        chipClass: 'bg-rose-500/10 text-rose-300 border-rose-500/25',
        borderClass: 'border-rose-500/30',
        barClass: 'bg-rose-400/80',
        defaultDurationMs: 5000,
        role: 'alert'
    },
    warning: {
        chip: 'Warning',
        chipClass: 'bg-amber-500/10 text-amber-300 border-amber-500/25',
        borderClass: 'border-white/[0.12]',
        barClass: 'bg-amber-400/80',
        defaultDurationMs: 4500,
        role: 'status'
    },
    info: {
        chip: 'Info',
        chipClass: 'bg-blue-500/10 text-blue-300 border-blue-500/25',
        borderClass: 'border-white/[0.12]',
        barClass: 'bg-blue-400/80',
        defaultDurationMs: 4000,
        role: 'status'
    },
    neutral: {
        chip: 'Notice',
        chipClass: 'bg-white/[0.06] text-gray-300 border-white/[0.1]',
        borderClass: 'border-white/[0.12]',
        barClass: 'bg-gray-400',
        defaultDurationMs: 3500,
        role: 'status'
    }
};

const activeRegularToasts = [];
const deferredModalToastQueue = [];
const pendingDelayedToasts = new Map();
const recentToastTimestamps = new Map();
let listeningForModalClose = false;

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function normalizeToastType(rawType) {
    const key = String(rawType || '').trim().toLowerCase();
    if (key === 'danger' || key === 'err') return 'error';
    if (key === 'warn') return 'warning';
    if (Object.prototype.hasOwnProperty.call(TYPE_META, key)) return key;
    return 'success';
}

function announceNotification(text, { hasActions = false } = {}) {
    try {
        if (typeof document !== 'undefined' && typeof document.ariaNotify === 'function') {
            const clean = String(text || '').trim();
            if (!clean) return;
            const msg = hasActions ? `${clean}. Actions available` : clean;
            document.ariaNotify(msg);
        }
    } catch {}
}

function ensureToastStack() {
    if (typeof document === 'undefined') return null;
    let stack = document.getElementById(STACK_CONTAINER_ID);
    if (!stack && document.body && typeof document.createElement === 'function') {
        stack = document.createElement('div');
        stack.id = STACK_CONTAINER_ID;
        stack.setAttribute('role', 'region');
        stack.setAttribute('aria-label', 'Notifications');
        stack.setAttribute('aria-live', 'polite');
        stack.setAttribute('aria-relevant', 'additions removals');
        stack.className = 'optimistic-delete-toast-stack';
        document.body.appendChild(stack);
    } else if (stack && typeof stack.setAttribute === 'function') {
        stack.setAttribute('role', 'region');
        stack.setAttribute('aria-label', 'Notifications');
    }
    return stack;
}

function insertCardIntoStack(stack, cardEl, { pinTop = false } = {}) {
    if (!stack || !cardEl) return;
    if (pinTop) {
        if (typeof stack.prepend === 'function') {
            stack.prepend(cardEl);
        } else {
            stack.appendChild(cardEl);
        }
        return;
    }

    // Keep active Undo delete cards pinned at the top; insert new regular toasts right below them.
    const children = Array.from(stack.children || []);
    const firstNonPinned = children.find((el) => {
        const isDeleteCard = typeof el.getAttribute === 'function'
            ? el.getAttribute('data-notif-kind') === 'delete' && el.getAttribute('data-delete-active') === 'true'
            : false;
        return !isDeleteCard;
    });

    if (firstNonPinned && typeof stack.insertBefore === 'function') {
        stack.insertBefore(cardEl, firstNonPinned);
    } else if (!firstNonPinned && children.length === 0 && typeof stack.prepend === 'function') {
        stack.prepend(cardEl);
    } else {
        stack.appendChild(cardEl);
    }
}

function restoreFocusFromDismissedCard(stack, cardEl, priorFocusEl) {
    try {
        if (typeof document === 'undefined' || !cardEl) return;
        const active = document.activeElement;
        const focusInside = Boolean(active && typeof cardEl.contains === 'function' && cardEl.contains(active));
        if (!focusInside) return;

        if (stack) {
            const remainingCards = Array.from(stack.children || []).filter(
                (el) => el !== cardEl && !(typeof el.hasAttribute === 'function' && el.hasAttribute('data-closing'))
            );
            for (const sibling of remainingCards) {
                const nextBtn = sibling.querySelector?.('button:not(.hidden):not([disabled])');
                if (nextBtn && typeof nextBtn.focus === 'function') {
                    nextBtn.focus();
                    return;
                }
            }
        }

        if (priorFocusEl && priorFocusEl !== document.body && typeof priorFocusEl.focus === 'function') {
            if (priorFocusEl.isConnected !== false) {
                priorFocusEl.focus();
            }
        }
    } catch {}
}

function findOpenNativeModalDialog() {
    try {
        if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
        const dialogs = document.querySelectorAll('dialog[open]');
        for (const dlg of dialogs) {
            if (typeof dlg.matches === 'function' && dlg.matches(':modal')) {
                return dlg;
            }
        }
    } catch {}
    return null;
}

function flushDeferredModalToasts() {
    if (findOpenNativeModalDialog()) return;
    while (deferredModalToastQueue.length > 0) {
        const nextOpts = deferredModalToastQueue.shift();
        pushNotification({ ...nextOpts, _bypassModalCheck: true });
    }
}

function watchNativeModalClose(dialogEl) {
    if (!dialogEl || listeningForModalClose) return;
    listeningForModalClose = true;
    const onSettled = () => {
        listeningForModalClose = false;
        setTimeout(flushDeferredModalToasts, 0);
    };
    if (typeof dialogEl.addEventListener === 'function') {
        dialogEl.addEventListener('close', onSettled, { once: true });
        dialogEl.addEventListener('cancel', onSettled, { once: true });
    } else {
        setTimeout(onSettled, 500);
    }
}

function buildCountdownIconHtml() {
    return `
        <span class="w-5 h-5 text-amber-400 flex items-center justify-center shrink-0" aria-hidden="true">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
            </svg>
        </span>
    `;
}

function buildSpinnerIconHtml() {
    return `
        <span class="w-5 h-5 text-blue-400 flex items-center justify-center shrink-0" aria-hidden="true">
            <svg class="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 12a9 9 0 1 1-6.219-8.56"></path>
            </svg>
        </span>
    `;
}

function buildSuccessIconHtml() {
    return `
        <span class="w-5 h-5 text-emerald-400 flex items-center justify-center shrink-0" aria-hidden="true">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="20 6 9 17 4 12"></polyline>
            </svg>
        </span>
    `;
}

function buildRestoredIconHtml() {
    return `
        <span class="w-5 h-5 text-gray-300 flex items-center justify-center shrink-0" aria-hidden="true">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 7v6h6"></path>
                <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"></path>
            </svg>
        </span>
    `;
}

function buildErrorIconHtml() {
    return `
        <span class="w-5 h-5 text-rose-400 flex items-center justify-center shrink-0" aria-hidden="true">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="10"></circle>
                <line x1="12" y1="8" x2="12" y2="12"></line>
                <line x1="12" y1="16" x2="12.01" y2="16"></line>
            </svg>
        </span>
    `;
}

function buildWarningIconHtml() {
    return `
        <span class="w-5 h-5 text-amber-400 flex items-center justify-center shrink-0" aria-hidden="true">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
                <line x1="12" y1="9" x2="12" y2="13"></line>
                <line x1="12" y1="17" x2="12.01" y2="17"></line>
            </svg>
        </span>
    `;
}

function buildInfoIconHtml() {
    return `
        <span class="w-5 h-5 text-blue-400 flex items-center justify-center shrink-0" aria-hidden="true">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="10"></circle>
                <line x1="12" y1="16" x2="12" y2="12"></line>
                <line x1="12" y1="8" x2="12.01" y2="8"></line>
            </svg>
        </span>
    `;
}

function buildNeutralIconHtml() {
    return `
        <span class="w-5 h-5 text-gray-400 flex items-center justify-center shrink-0" aria-hidden="true">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path>
                <path d="M13.73 21a2 2 0 0 1-3.46 0"></path>
            </svg>
        </span>
    `;
}

function buildTypeIconHtml(normType) {
    switch (normType) {
        case 'error':
            return buildErrorIconHtml();
        case 'warning':
            return buildWarningIconHtml();
        case 'info':
            return buildInfoIconHtml();
        case 'neutral':
            return buildNeutralIconHtml();
        case 'success':
        default:
            return buildSuccessIconHtml();
    }
}

function swapNotificationIcon(iconWrap, nextHtml) {
    if (!iconWrap) return;
    if (iconWrap._iconSwapTimer) {
        clearTimeout(iconWrap._iconSwapTimer);
        iconWrap._iconSwapTimer = null;
    }
    iconWrap.querySelectorAll?.('.optimistic-delete-icon-leaving').forEach((el) => el.remove());

    if (isReducedMotionPreferred() || !iconWrap.firstElementChild || typeof document === 'undefined' || typeof document.createElement !== 'function') {
        iconWrap.innerHTML = nextHtml;
        return;
    }

    const prevContent = Array.from(iconWrap.childNodes);
    const outgoing = document.createElement('span');
    outgoing.className = 'optimistic-delete-icon-layer optimistic-delete-icon-leaving';
    outgoing.setAttribute('aria-hidden', 'true');
    prevContent.forEach((node) => outgoing.appendChild(node));

    const incoming = document.createElement('span');
    incoming.className = 'optimistic-delete-icon-layer optimistic-delete-icon-entering';
    incoming.setAttribute('aria-hidden', 'true');
    incoming.innerHTML = nextHtml;

    iconWrap.appendChild(outgoing);
    iconWrap.appendChild(incoming);

    iconWrap._iconSwapTimer = setTimeout(() => {
        iconWrap._iconSwapTimer = null;
        outgoing.remove();
        if (incoming.isConnected) {
            incoming.classList.remove('optimistic-delete-icon-entering');
        }
    }, 220);
}

function resolveRegularToastDuration(normType, explicitDurationMs, combinedLength) {
    const num = Number(explicitDurationMs);
    if (Number.isFinite(num) && num > 0) {
        return Math.max(50, num);
    }
    const base = TYPE_META[normType]?.defaultDurationMs || 3000;
    if (combinedLength > 90) {
        return Math.min(7500, Math.max(base, 3500 + Math.round((combinedLength - 60) * 32)));
    }
    return base;
}

function buildBodyHtml(safeTitle, safeMessage) {
    if (safeTitle) {
        return `
            <p class="optimistic-delete-title m-0 text-xs sm:text-sm font-medium text-white leading-snug break-words line-clamp-2" title="${escapeHtml(safeTitle)}">${escapeHtml(safeTitle)}</p>
            ${safeMessage ? `<p class="optimistic-delete-subtitle m-0 text-xs text-gray-400 leading-relaxed break-words line-clamp-3" title="${escapeHtml(safeMessage)}">${escapeHtml(safeMessage)}</p>` : ''}
        `;
    }
    return `
        <p class="optimistic-delete-title m-0 text-xs sm:text-sm font-medium text-white leading-snug break-words line-clamp-3" title="${escapeHtml(safeMessage)}">${escapeHtml(safeMessage)}</p>
    `;
}

function pruneRecentToastTimestamps(now) {
    if (recentToastTimestamps.size <= 100) return;
    for (const [key, ts] of recentToastTimestamps.entries()) {
        if (now - ts > 60000) {
            recentToastTimestamps.delete(key);
        }
    }
}

/**
 * Cancels any pending delayed notification matching the given group or dedupeKey.
 */
export function cancelPendingNotification(groupOrKey) {
    const key = String(groupOrKey ?? '').trim();
    if (!key) return false;
    let cancelled = false;
    const direct = pendingDelayedToasts.get(key);
    if (direct) {
        clearTimeout(direct.timerId);
        pendingDelayedToasts.delete(key);
        cancelled = true;
    }
    for (const [entryKey, entry] of pendingDelayedToasts.entries()) {
        if (entry.group === key || entry.dedupeKey === key) {
            clearTimeout(entry.timerId);
            pendingDelayedToasts.delete(entryKey);
            cancelled = true;
        }
    }
    return cancelled;
}

/**
 * Cancels any pending delayed notification in `group` and closes any currently visible toast in that group.
 */
export function dismissNotificationGroup(group) {
    const safeGroup = String(group ?? '').trim();
    if (!safeGroup) return 0;
    cancelPendingNotification(safeGroup);
    let closedCount = 0;
    const matches = activeRegularToasts.filter((entry) => !entry.isClosing && entry.group === safeGroup);
    for (const entry of matches) {
        entry.close(0);
        closedCount += 1;
    }
    return closedCount;
}

/**
 * Pushes a standard notification card into the unified top-right frosted stack.
 * Supports semantic icons, separate category chip row, optional title + detail lines,
 * hover/focus pause, in-place group replacement, optional delayMs, cooldownMs deduplication,
 * and max-2 passive regular card eviction (never evicting instant/action or delete cards).
 */
export function pushNotification({
    message = '',
    title = '',
    type = 'success',
    chipLabel = '',
    durationMs = null,
    group = '',
    delayMs = 0,
    cooldownMs = DEFAULT_COOLDOWN_MS,
    instant = false,
    hasActions = false,
    actions = null,
    _bypassModalCheck = false
} = {}) {
    const safeMessage = String(message ?? '').trim();
    const safeTitle = String(title ?? '').trim();
    if (!safeMessage && !safeTitle) return null;

    const normType = normalizeToastType(type);
    const meta = TYPE_META[normType] || TYPE_META.success;
    const resolvedChip = String(chipLabel || meta.chip).trim() || meta.chip;
    const combinedLen = safeTitle.length + safeMessage.length;
    const waitMs = resolveRegularToastDuration(normType, durationMs, combinedLen);
    const safeGroup = inferNotificationGroup(safeTitle, safeMessage, group) || '';
    const resolvedHasActions = Boolean(hasActions || (Array.isArray(actions) && actions.length > 0));
    const isInstantOrAction = Boolean(instant || resolvedHasActions);
    const dedupeKey = `${normType}::${safeTitle}::${safeMessage}`;

    // Cancel any pending delayed toast in the same group or with the same dedupeKey.
    if (!resolvedHasActions) {
        if (safeGroup) {
            cancelPendingNotification(safeGroup);
        }
        cancelPendingNotification(dedupeKey);
    }

    const effectiveDelayMs = isInstantOrAction ? 0 : Math.max(0, Number(delayMs) || 0);
    if (effectiveDelayMs > 0 && !_bypassModalCheck) {
        const pendingKey = safeGroup || dedupeKey;
        cancelPendingNotification(pendingKey);
        const timerId = setTimeout(() => {
            pendingDelayedToasts.delete(pendingKey);
            pushNotification({
                message: safeMessage,
                title: safeTitle,
                type: normType,
                chipLabel: resolvedChip,
                durationMs: waitMs,
                group: safeGroup,
                delayMs: 0,
                cooldownMs,
                instant,
                hasActions: resolvedHasActions,
                actions
            });
        }, effectiveDelayMs);
        pendingDelayedToasts.set(pendingKey, { timerId, group: safeGroup, dedupeKey });
        return null;
    }

    if (!_bypassModalCheck) {
        const openModal = findOpenNativeModalDialog();
        if (openModal) {
            const queuedItem = {
                message: safeMessage,
                title: safeTitle,
                type: normType,
                chipLabel: resolvedChip,
                durationMs: waitMs,
                group: safeGroup,
                dedupeKey,
                delayMs: 0,
                cooldownMs,
                instant,
                hasActions: resolvedHasActions,
                actions
            };
            if (!resolvedHasActions) {
                const existingQueueIdx = deferredModalToastQueue.findIndex(
                    (entry) =>
                        !entry.hasActions &&
                        ((safeGroup && entry.group === safeGroup) || entry.dedupeKey === dedupeKey)
                );
                if (existingQueueIdx !== -1) {
                    deferredModalToastQueue[existingQueueIdx] = queuedItem;
                } else {
                    deferredModalToastQueue.push(queuedItem);
                }
            } else {
                deferredModalToastQueue.push(queuedItem);
            }
            watchNativeModalClose(openModal);
            return null;
        }
    }

    const now = Date.now();
    pruneRecentToastTimestamps(now);

    // If an existing non-closing, non-action regular toast matches the same group or dedupeKey,
    // mutate it in-place and reset its countdown instead of creating a second card.
    const existingMatch = !resolvedHasActions
        ? activeRegularToasts.find(
            (entry) =>
                !entry.isClosing &&
                !entry.hasActions &&
                ((safeGroup && entry.group === safeGroup) || entry.dedupeKey === dedupeKey)
        )
        : null;
    if (existingMatch) {
        recentToastTimestamps.set(dedupeKey, now);
        existingMatch.updateContent({
            title: safeTitle,
            message: safeMessage,
            type: normType,
            chipLabel: resolvedChip,
            durationMs: waitMs,
            dedupeKey,
            group: safeGroup
        });
        return existingMatch;
    }

    // Suppress duplicate passive toasts within cooldownMs.
    if (!isInstantOrAction) {
        const effectiveCooldown = cooldownMs === null || cooldownMs === undefined
            ? DEFAULT_COOLDOWN_MS
            : Math.max(0, Number(cooldownMs) || 0);
        if (effectiveCooldown > 0) {
            const lastShown = recentToastTimestamps.get(dedupeKey);
            if (lastShown !== undefined && (now - lastShown) < effectiveCooldown) {
                return null;
            }
        }
    }

    // Evict oldest visible passive regular toast(s) if we are already at MAX_REGULAR_TOASTS.
    // Never count or evict instant/action cards against the passive cap.
    if (!isInstantOrAction) {
        const livePassive = activeRegularToasts.filter((entry) => !entry.isClosing && !entry.isProtected);
        while (livePassive.length >= MAX_REGULAR_TOASTS) {
            const oldest = livePassive.shift();
            oldest?.close(0);
        }
    }

    const priorFocusEl = typeof document !== 'undefined' ? document.activeElement : null;
    const stack = ensureToastStack();
    let cardEl = null;

    if (stack && typeof document.createElement === 'function') {
        cardEl = document.createElement('div');
        cardEl.className = `optimistic-delete-toast relative overflow-hidden rounded-xl border ${meta.borderClass} text-gray-100`;
        cardEl.setAttribute('role', meta.role);
        cardEl.setAttribute('data-notif-kind', 'toast');
        cardEl.setAttribute('data-toast-type', normType);
        if (safeGroup) cardEl.setAttribute('data-toast-group', safeGroup);

        const bodyHtml = buildBodyHtml(safeTitle, safeMessage);
        const progressHtml = resolvedHasActions
            ? `
            <div class="optimistic-delete-progress-wrap h-0.5 w-full bg-white/[0.06] overflow-hidden" aria-hidden="true">
                <div class="delete-toast-progress-bar h-full w-full ${meta.barClass}" style="animation-duration: ${waitMs}ms;"></div>
            </div>`
            : '';

        const bodyClass = safeTitle && safeMessage
            ? 'optimistic-delete-body space-y-0.5'
            : 'optimistic-delete-body';

        cardEl.innerHTML = `
            <div class="px-3.5 py-3 flex items-center gap-3">
                <div class="optimistic-delete-icon shrink-0">${buildTypeIconHtml(normType)}</div>
                <div class="min-w-0 flex-1">
                    <div class="${bodyClass}">${bodyHtml}</div>
                </div>
                <div class="flex items-center gap-1 shrink-0 self-center">
                    <button type="button" class="optimistic-delete-dismiss-btn w-7 h-7 rounded-md hover:bg-white/[0.08] text-gray-400 hover:text-white inline-flex items-center justify-center transition-colors cursor-pointer" aria-label="Dismiss notification" title="Dismiss">
                        <svg class="w-3.5 h-3.5 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                    </button>
                </div>
            </div>${progressHtml}
        `;
        insertCardIntoStack(stack, cardEl, { pinTop: false });
    }

    recentToastTimestamps.set(dedupeKey, now);

    const spokenText = safeTitle && safeMessage
        ? `${safeTitle}. ${safeMessage}`
        : (safeTitle || safeMessage);
    announceNotification(spokenText, { hasActions: resolvedHasActions });

    const dismissBtn = cardEl?.querySelector?.('.optimistic-delete-dismiss-btn') || null;
    const progressBar = cardEl?.querySelector?.('.delete-toast-progress-bar') || null;

    let timerId = null;
    let remainingMs = waitMs;
    let startedAt = Date.now();
    let isHovered = false;
    let isPaused = false;

    const record = {
        cardEl,
        type: normType,
        group: safeGroup,
        dedupeKey,
        hasActions: resolvedHasActions,
        isProtected: isInstantOrAction,
        lastShownAt: now,
        isClosing: false,
        get isPaused() {
            return isPaused;
        },
        close: () => {},
        refresh: () => {},
        updateContent: () => {},
        pause: () => {},
        resume: () => {}
    };

    const removeFromActiveList = () => {
        const idx = activeRegularToasts.indexOf(record);
        if (idx !== -1) activeRegularToasts.splice(idx, 1);
    };

    const hasFocusInsideCard = () => {
        try {
            return Boolean(
                cardEl &&
                typeof document !== 'undefined' &&
                document.activeElement &&
                typeof cardEl.contains === 'function' &&
                cardEl.contains(document.activeElement)
            );
        } catch {
            return false;
        }
    };

    const performExitAndRemove = async ({ restoreFocus = false } = {}) => {
        if (record.isClosing) return;
        record.isClosing = true;
        if (timerId) {
            clearTimeout(timerId);
            timerId = null;
        }
        removeFromActiveList();

        if (!cardEl) return;
        if (restoreFocus) {
            restoreFocusFromDismissedCard(stack, cardEl, priorFocusEl);
        }
        cardEl.setAttribute('data-closing', '');
        if (typeof cardEl.getAnimations === 'function') {
            const animations = cardEl.getAnimations();
            if (animations.length > 0) {
                await Promise.race([
                    Promise.allSettled(animations.map((a) => a.finished)),
                    new Promise((r) => setTimeout(r, 480))
                ]);
            }
        }
        cardEl?.remove?.();
        if (stack && stack.children?.length === 0) {
            stack.remove?.();
        }
    };

    const scheduleTimer = (ms) => {
        if (timerId) clearTimeout(timerId);
        remainingMs = Math.max(50, ms);
        startedAt = Date.now();
        timerId = setTimeout(() => {
            if (isHovered || hasFocusInsideCard()) {
                pauseTimer();
                return;
            }
            performExitAndRemove({ restoreFocus: false });
        }, remainingMs);
    };

    const pauseTimer = () => {
        if (record.isClosing || isPaused) return;
        isPaused = true;
        if (timerId) {
            clearTimeout(timerId);
            timerId = null;
        }
        const elapsed = Math.max(0, Date.now() - startedAt);
        remainingMs = Math.max(250, remainingMs - elapsed);
        progressBar?.classList?.add?.('is-paused');
    };

    const resumeTimer = () => {
        if (record.isClosing || !isPaused) return;
        if (isHovered || hasFocusInsideCard()) return;
        isPaused = false;
        progressBar?.classList?.remove?.('is-paused');
        scheduleTimer(remainingMs);
    };

    record.pause = pauseTimer;
    record.resume = resumeTimer;
    record.close = (delayMs = 0, { restoreFocus = false } = {}) => {
        if (record.isClosing) return;
        if (delayMs > 0) {
            scheduleTimer(delayMs);
        } else {
            performExitAndRemove({ restoreFocus });
        }
    };
    record.refresh = (nextDurationMs = waitMs) => {
        if (record.isClosing) return;
        record.lastShownAt = Date.now();
        remainingMs = Math.max(50, nextDurationMs);
        if (progressBar) {
            progressBar.classList?.remove?.('is-paused');
            if (progressBar.style) {
                progressBar.style.animation = 'none';
                void progressBar.offsetWidth;
                progressBar.style.animation = '';
                progressBar.style.animationDuration = `${remainingMs}ms`;
            }
            if (isPaused) {
                progressBar.classList?.add?.('is-paused');
            }
        }
        if (!isPaused) {
            scheduleTimer(remainingMs);
        }
    };
    record.updateContent = ({
        title: nextTitleRaw = '',
        message: nextMessageRaw = '',
        type: nextTypeRaw = 'success',
        chipLabel: nextChipRaw = '',
        durationMs: nextDurationMs = waitMs,
        dedupeKey: nextDedupeKey = '',
        group: nextGroupRaw = ''
    } = {}) => {
        if (record.isClosing) return;
        const prevType = record.type;
        const prevMeta = TYPE_META[prevType] || TYPE_META.success;
        const prevDedupeKey = record.dedupeKey;

        const nextType = normalizeToastType(nextTypeRaw);
        const nextMeta = TYPE_META[nextType] || TYPE_META.success;
        const nextTitle = String(nextTitleRaw ?? '').trim();
        const nextMessage = String(nextMessageRaw ?? '').trim();
        const nextChip = String(nextChipRaw || nextMeta.chip).trim() || nextMeta.chip;
        const nextWaitMs = resolveRegularToastDuration(nextType, nextDurationMs, nextTitle.length + nextMessage.length);
        const nextGroup = String(nextGroupRaw ?? record.group ?? '').trim();

        record.type = nextType;
        record.group = nextGroup;
        record.dedupeKey = nextDedupeKey || `${nextType}::${nextTitle}::${nextMessage}`;

        if (cardEl) {
            if (cardEl.classList) {
                cardEl.classList.remove(...prevMeta.borderClass.split(/\s+/).filter(Boolean));
                cardEl.classList.add(...nextMeta.borderClass.split(/\s+/).filter(Boolean));
            }
            cardEl.setAttribute('role', nextMeta.role);
            cardEl.setAttribute('data-toast-type', nextType);
            if (nextGroup) {
                cardEl.setAttribute('data-toast-group', nextGroup);
            } else {
                cardEl.removeAttribute?.('data-toast-group');
            }

            const iconEl = cardEl.querySelector?.('.optimistic-delete-icon');
            if (iconEl && nextType !== prevType) {
                swapNotificationIcon(iconEl, buildTypeIconHtml(nextType));
            }

            const chipEl = cardEl.querySelector?.('.optimistic-delete-chip');
            if (chipEl) {
                if (chipEl.classList) {
                    chipEl.classList.remove(...prevMeta.chipClass.split(/\s+/).filter(Boolean));
                    chipEl.classList.add(...nextMeta.chipClass.split(/\s+/).filter(Boolean));
                }
                chipEl.textContent = nextChip;
            }

            const bodyEl = cardEl.querySelector?.('.optimistic-delete-body');
            if (bodyEl) {
                bodyEl.className = nextTitle && nextMessage
                    ? 'optimistic-delete-body space-y-0.5'
                    : 'optimistic-delete-body';
                bodyEl.innerHTML = buildBodyHtml(nextTitle, nextMessage);
            }
        }

        if (progressBar) {
            if (progressBar.classList) {
                progressBar.classList.remove(...prevMeta.barClass.split(/\s+/).filter(Boolean));
                progressBar.classList.add(...nextMeta.barClass.split(/\s+/).filter(Boolean));
            } else {
                progressBar.className = `delete-toast-progress-bar h-full w-full ${nextMeta.barClass}`;
            }
        }

        if (record.dedupeKey !== prevDedupeKey) {
            const nextSpoken = nextTitle && nextMessage
                ? `${nextTitle}. ${nextMessage}`
                : (nextTitle || nextMessage);
            announceNotification(nextSpoken, { hasActions: record.hasActions });
        }

        record.refresh(nextWaitMs);
    };

    if (cardEl && typeof cardEl.addEventListener === 'function') {
        cardEl.addEventListener('mouseenter', () => {
            isHovered = true;
            pauseTimer();
        });
        cardEl.addEventListener('mouseleave', () => {
            isHovered = false;
            resumeTimer();
        });
        cardEl.addEventListener('focusin', () => {
            pauseTimer();
        });
        cardEl.addEventListener('focusout', () => {
            setTimeout(() => {
                if (!hasFocusInsideCard() && !isHovered) {
                    resumeTimer();
                }
            }, 0);
        });
    }

    if (dismissBtn && typeof dismissBtn.addEventListener === 'function') {
        dismissBtn.addEventListener('click', () => {
            record.close(0, { restoreFocus: true });
        });
    }

    activeRegularToasts.push(record);
    scheduleTimer(waitMs);
    return record;
}

/**
 * Backwards-compatible normalizer for showToast(...) across the main app and Admin Console.
 * Supports:
 *   showToast(msg)
 *   showToast(msg, 4000, 'warning')
 *   showToast(msg, 'warning')
 *   showToast(msg, { type, title, duration, chipLabel })
 */
export function showToastNotification(message, durationOrTypeOrOptions = 3000, maybeType = 'success') {
    if (
        durationOrTypeOrOptions &&
        typeof durationOrTypeOrOptions === 'object' &&
        !Array.isArray(durationOrTypeOrOptions)
    ) {
        const {
            type = 'success',
            title = '',
            duration = null,
            durationMs = null,
            chipLabel = '',
            group = '',
            delayMs = 0,
            cooldownMs = DEFAULT_COOLDOWN_MS,
            instant = false,
            hasActions = false,
            actions = null
        } = durationOrTypeOrOptions;
        return pushNotification({
            message,
            title,
            type,
            chipLabel,
            durationMs: durationMs ?? duration,
            group,
            delayMs,
            cooldownMs,
            instant,
            hasActions,
            actions
        });
    }

    if (typeof durationOrTypeOrOptions === 'string') {
        return pushNotification({
            message,
            type: durationOrTypeOrOptions,
            durationMs: typeof maybeType === 'number' ? maybeType : null
        });
    }

    const explicitDuration = typeof durationOrTypeOrOptions === 'number' ? durationOrTypeOrOptions : null;
    const resolvedType = typeof maybeType === 'string' ? maybeType : 'success';
    return pushNotification({
        message,
        type: resolvedType,
        durationMs: explicitDuration
    });
}

/**
 * Hides an item optimistically right away, shows an independent top-right slide-in notification
 * with a 5-second countdown + Undo button, and defers actual deletion until the countdown ends.
 */
export async function scheduleOptimisticDelete({
    title = 'Item',
    itemLabel = '',
    durationMs = 5000,
    trackKeys = [],
    applyOptimistic,
    commit,
    rollback,
    restoredSelector = ''
} = {}) {
    if (!(state.pendingOptimisticDeletes instanceof Set)) {
        state.pendingOptimisticDeletes = new Set();
    }
    const cleanKeys = Array.from(new Set((Array.isArray(trackKeys) ? trackKeys : [trackKeys]).filter(Boolean).map(String)));
    if (cleanKeys.some((k) => state.pendingOptimisticDeletes.has(k))) {
        return { started: false, promise: Promise.resolve({ status: 'skipped' }) };
    }

    cleanKeys.forEach((k) => state.pendingOptimisticDeletes.add(k));

    const safeTitle = String(title || 'Item').trim() || 'Item';
    const safeLabel = String(itemLabel || '').trim();
    const waitMs = Math.max(50, Number(durationMs) || 5000);
    const initialSeconds = Math.max(1, Math.ceil(waitMs / 1000));

    try {
        await Promise.resolve(applyOptimistic?.());
    } catch (err) {
        cleanKeys.forEach((k) => state.pendingOptimisticDeletes.delete(k));
        throw err;
    }

    const priorFocusEl = typeof document !== 'undefined' ? document.activeElement : null;
    const stack = ensureToastStack();
    let cardEl = null;
    if (stack && typeof document.createElement === 'function') {
        cardEl = document.createElement('div');
        cardEl.className = 'optimistic-delete-toast relative overflow-hidden rounded-xl border border-white/[0.12] text-gray-100';
        cardEl.setAttribute('role', 'status');
        cardEl.setAttribute('data-notif-kind', 'delete');
        cardEl.setAttribute('data-delete-active', 'true');
        cardEl.innerHTML = `
            <div class="px-3.5 py-3 flex items-center gap-3">
                <div class="optimistic-delete-icon shrink-0">${buildCountdownIconHtml()}</div>
                <div class="min-w-0 flex-1 space-y-0.5">
                    <p class="optimistic-delete-title m-0 text-xs sm:text-sm font-medium text-white leading-snug break-words line-clamp-2" title="${escapeHtml(safeTitle)}">Deleting "${escapeHtml(safeTitle)}"</p>
                    <p class="optimistic-delete-subtitle m-0 text-xs text-gray-400 font-normal tabular-nums">Deleting in ${initialSeconds}s</p>
                </div>
                <div class="flex items-center gap-1.5 shrink-0 self-center">
                    <button type="button" class="optimistic-delete-undo-btn px-2.5 py-1 rounded-md bg-white/[0.08] hover:bg-white/[0.14] text-white border border-white/[0.12] text-xs font-medium transition-colors cursor-pointer">Undo</button>
                    <button type="button" class="optimistic-delete-dismiss-btn hidden w-7 h-7 rounded-md hover:bg-white/[0.08] text-gray-400 hover:text-white inline-flex items-center justify-center transition-colors cursor-pointer" aria-label="Dismiss notification" title="Dismiss">
                        <svg class="w-3.5 h-3.5 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                    </button>
                </div>
            </div>
            <div class="optimistic-delete-progress-wrap h-0.5 w-full bg-white/[0.06] overflow-hidden" aria-hidden="true">
                <div class="delete-toast-progress-bar h-full w-full bg-amber-400/80" style="animation-duration: ${waitMs}ms;"></div>
            </div>
        `;
        insertCardIntoStack(stack, cardEl, { pinTop: true });
    }

    announceNotification(`Deleting "${safeTitle}". Deleting in ${initialSeconds}s`, { hasActions: true });

    const iconWrap = cardEl?.querySelector('.optimistic-delete-icon') || null;
    const titleEl = cardEl?.querySelector('.optimistic-delete-title') || null;
    const subtitleEl = cardEl?.querySelector('.optimistic-delete-subtitle') || null;
    const undoBtn = cardEl?.querySelector('.optimistic-delete-undo-btn') || null;
    const dismissBtn = cardEl?.querySelector('.optimistic-delete-dismiss-btn') || null;
    const progressWrap = cardEl?.querySelector('.optimistic-delete-progress-wrap') || null;

    let settled = false;
    let commitTimer = null;
    let countdownInterval = null;
    let autoCloseTimer = null;
    let deferredCloseDelayMs = null;
    let isClosing = false;

    const hasFocusInsideCard = () => {
        try {
            return Boolean(
                cardEl &&
                typeof document !== 'undefined' &&
                document.activeElement &&
                typeof cardEl.contains === 'function' &&
                cardEl.contains(document.activeElement)
            );
        } catch {
            return false;
        }
    };

    const performExitAndRemove = async ({ restoreFocus = false } = {}) => {
        if (!cardEl || isClosing) return;
        isClosing = true;
        if (autoCloseTimer) {
            clearTimeout(autoCloseTimer);
            autoCloseTimer = null;
        }
        if (restoreFocus) {
            restoreFocusFromDismissedCard(stack, cardEl, priorFocusEl);
        }
        cardEl.setAttribute('data-closing', '');
        if (typeof cardEl.getAnimations === 'function') {
            const animations = cardEl.getAnimations();
            if (animations.length > 0) {
                await Promise.race([
                    Promise.allSettled(animations.map((a) => a.finished)),
                    new Promise((r) => setTimeout(r, 480))
                ]);
            }
        }
        cardEl?.remove?.();
        if (stack && stack.children?.length === 0) {
            stack.remove?.();
        }
    };

    const closeCard = (delayMs = 0, { restoreFocus = false } = {}) => {
        if (!cardEl || isClosing) return;
        if (autoCloseTimer) {
            clearTimeout(autoCloseTimer);
            autoCloseTimer = null;
        }
        if (delayMs > 0) {
            if (hasFocusInsideCard()) {
                deferredCloseDelayMs = delayMs;
                return;
            }
            deferredCloseDelayMs = null;
            autoCloseTimer = setTimeout(() => {
                if (hasFocusInsideCard()) {
                    deferredCloseDelayMs = 900;
                    return;
                }
                performExitAndRemove({ restoreFocus: false });
            }, delayMs);
        } else {
            deferredCloseDelayMs = null;
            performExitAndRemove({ restoreFocus });
        }
    };

    if (cardEl && typeof cardEl.addEventListener === 'function') {
        cardEl.addEventListener('focusin', () => {
            if (autoCloseTimer) {
                clearTimeout(autoCloseTimer);
                autoCloseTimer = null;
                if (deferredCloseDelayMs === null) {
                    deferredCloseDelayMs = 1200;
                }
            }
        });
        cardEl.addEventListener('focusout', () => {
            setTimeout(() => {
                if (deferredCloseDelayMs !== null && !hasFocusInsideCard() && !isClosing) {
                    const nextDelay = deferredCloseDelayMs;
                    deferredCloseDelayMs = null;
                    closeCard(nextDelay);
                }
            }, 0);
        });
    }

    if (dismissBtn) {
        dismissBtn.addEventListener('click', () => closeCard(0, { restoreFocus: true }));
    }

    let resolveLifecycle;
    const promise = new Promise((resolve) => {
        resolveLifecycle = resolve;
    });

    const clearPendingTimers = () => {
        if (commitTimer) {
            clearTimeout(commitTimer);
            commitTimer = null;
        }
        if (countdownInterval) {
            clearInterval(countdownInterval);
            countdownInterval = null;
        }
    };

    const handleUndo = async () => {
        if (settled) return;
        settled = true;
        clearPendingTimers();
        cleanKeys.forEach((k) => state.pendingOptimisticDeletes.delete(k));
        cardEl?.setAttribute?.('data-delete-active', 'false');

        if (undoBtn) {
            undoBtn.disabled = true;
            undoBtn.classList.add('hidden');
        }
        if (progressWrap) progressWrap.classList.add('hidden');

        try {
            await Promise.resolve(rollback?.());
        } catch (rbErr) {
            console.error('[DeleteNotification] Undo rollback error:', rbErr);
        }

        try {
            const sel = typeof restoredSelector === 'function' ? restoredSelector() : restoredSelector;
            if (sel) {
                requestAnimationFrame(() => {
                    const nodes = typeof sel === 'string' ? document.querySelectorAll(sel) : (Array.isArray(sel) ? sel : [sel]);
                    nodes.forEach((n) => pulseRestoredItem(n));
                });
            }
        } catch {}

        if (cardEl) {
            cardEl.classList.remove('border-rose-500/30');
            cardEl.classList.add('border-white/[0.12]');
        }
        if (iconWrap) swapNotificationIcon(iconWrap, buildRestoredIconHtml());
        if (titleEl) titleEl.textContent = `Restored "${safeTitle}"`;
        if (subtitleEl) {
            subtitleEl.textContent = 'Deletion cancelled';
            subtitleEl.className = 'optimistic-delete-subtitle m-0 text-xs text-gray-400 font-normal';
        }
        if (dismissBtn) dismissBtn.classList.remove('hidden');

        announceNotification(`Restored "${safeTitle}". Deletion cancelled`);
        closeCard(1800);
        resolveLifecycle({ status: 'undone' });
    };

    if (undoBtn) {
        undoBtn.addEventListener('click', handleUndo);
    }

    let deadline = Date.now() + waitMs;
    const tickIntervalMs = waitMs >= 1000 ? 250 : Math.max(20, Math.floor(waitMs / 4));
    countdownInterval = setInterval(() => {
        if (settled || !subtitleEl || isCountdownPaused) return;
        const remSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
        subtitleEl.textContent = `Deleting in ${remSec}s`;
    }, tickIntervalMs);

    const runCommit = async () => {
        if (settled) return;
        settled = true;
        clearPendingTimers();
        cardEl?.setAttribute?.('data-delete-active', 'false');

        if (undoBtn) {
            undoBtn.disabled = true;
            undoBtn.classList.add('hidden');
        }
        if (progressWrap) progressWrap.classList.add('hidden');
        if (iconWrap) swapNotificationIcon(iconWrap, buildSpinnerIconHtml());
        if (titleEl) titleEl.textContent = `Deleting "${safeTitle}"...`;
        if (subtitleEl) {
            subtitleEl.textContent = 'Removing permanently...';
            subtitleEl.className = 'optimistic-delete-subtitle m-0 text-xs text-gray-400 font-normal';
        }

        try {
            await Promise.resolve(commit?.());
            cleanKeys.forEach((k) => state.pendingOptimisticDeletes.delete(k));

            if (cardEl) {
                cardEl.classList.remove('border-rose-500/30');
                cardEl.classList.add('border-white/[0.12]');
            }
            if (iconWrap) swapNotificationIcon(iconWrap, buildSuccessIconHtml());
            if (titleEl) titleEl.textContent = `Deleted "${safeTitle}"`;
            if (subtitleEl) {
                subtitleEl.textContent = 'Removed permanently';
                subtitleEl.className = 'optimistic-delete-subtitle m-0 text-xs text-gray-400 font-normal';
            }
            if (dismissBtn) dismissBtn.classList.remove('hidden');

            announceNotification(`Deleted "${safeTitle}". Removed permanently`);
            closeCard(2200);
            resolveLifecycle({ status: 'deleted' });
        } catch (err) {
            console.error('[DeleteNotification] Commit failed, rolling back:', err);
            cleanKeys.forEach((k) => state.pendingOptimisticDeletes.delete(k));

            try {
                await Promise.resolve(rollback?.());
            } catch (rbErr) {
                console.error('[DeleteNotification] Failure rollback error:', rbErr);
            }

            if (cardEl) {
                cardEl.classList.remove('border-white/[0.12]');
                cardEl.classList.add('border-rose-500/30');
            }
            if (iconWrap) swapNotificationIcon(iconWrap, buildErrorIconHtml());
            if (titleEl) titleEl.textContent = `Failed to delete "${safeTitle}"`;
            if (subtitleEl) {
                subtitleEl.textContent = 'Item restored.';
                subtitleEl.className = 'optimistic-delete-subtitle m-0 text-xs text-rose-300 font-normal';
            }
            if (dismissBtn) dismissBtn.classList.remove('hidden');

            announceNotification(`Failed to delete "${safeTitle}". Item restored`);
            closeCard(4500);
            resolveLifecycle({ status: 'failed', error: err });
        }
    };

    // Pause/resume the countdown (timer + progress bar) while hovered or focused
    let isCountdownPaused = false;
    let remainingMs = waitMs;
    const progressBarEl = cardEl?.querySelector?.('.delete-toast-progress-bar') || null;
    const pauseCountdown = () => {
        if (settled || isCountdownPaused || !commitTimer) return;
        isCountdownPaused = true;
        remainingMs = Math.max(50, deadline - Date.now());
        clearTimeout(commitTimer);
        commitTimer = null;
        progressBarEl?.classList?.add('is-paused');
    };
    const resumeCountdown = () => {
        if (settled || !isCountdownPaused) return;
        if (cardEl?.matches?.(':hover') || hasFocusInsideCard()) return;
        isCountdownPaused = false;
        deadline = Date.now() + remainingMs;
        commitTimer = setTimeout(runCommit, remainingMs);
        progressBarEl?.classList?.remove('is-paused');
    };
    if (cardEl && typeof cardEl.addEventListener === 'function') {
        cardEl.addEventListener('pointerenter', pauseCountdown);
        cardEl.addEventListener('pointerleave', () => resumeCountdown());
        cardEl.addEventListener('focusin', pauseCountdown);
        cardEl.addEventListener('focusout', () => setTimeout(resumeCountdown, 0));
    }
    commitTimer = setTimeout(runCommit, waitMs);

    return {
        started: true,
        promise,
        undo: handleUndo
    };
}
