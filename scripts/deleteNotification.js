// scripts/deleteNotification.js
// Top-right slide-in optimistic delete notification stack with 5-second countdown and Undo support.
// Imports only ./state.js to avoid circular ESM dependencies across helpers, storageBreakdown, liveMultiplayer, and quizOffline.

import { state } from './state.js';

const STACK_CONTAINER_ID = 'optimistic-delete-toast-stack';

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function ensureToastStack() {
    if (typeof document === 'undefined') return null;
    let stack = document.getElementById(STACK_CONTAINER_ID);
    if (!stack && document.body && typeof document.createElement === 'function') {
        stack = document.createElement('div');
        stack.id = STACK_CONTAINER_ID;
        stack.setAttribute('aria-live', 'polite');
        stack.setAttribute('aria-relevant', 'additions removals');
        stack.className = 'optimistic-delete-toast-stack';
        document.body.appendChild(stack);
    }
    return stack;
}

function buildCountdownIconHtml() {
    return `
        <span class="w-8 h-8 rounded-lg bg-amber-500/15 border border-amber-500/35 text-amber-300 flex items-center justify-center shrink-0" aria-hidden="true">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
            </svg>
        </span>
    `;
}

function buildSpinnerIconHtml() {
    return `
        <span class="w-8 h-8 rounded-lg bg-blue-500/15 border border-blue-500/35 text-blue-300 flex items-center justify-center shrink-0" aria-hidden="true">
            <svg class="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 12a9 9 0 1 1-6.219-8.56"></path>
            </svg>
        </span>
    `;
}

function buildSuccessIconHtml() {
    return `
        <span class="w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 flex items-center justify-center shrink-0" aria-hidden="true">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="20 6 9 17 4 12"></polyline>
            </svg>
        </span>
    `;
}

function buildRestoredIconHtml() {
    return `
        <span class="w-8 h-8 rounded-lg bg-blue-500/15 border border-blue-500/35 text-blue-300 flex items-center justify-center shrink-0" aria-hidden="true">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 7v6h6"></path>
                <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"></path>
            </svg>
        </span>
    `;
}

function buildErrorIconHtml() {
    return `
        <span class="w-8 h-8 rounded-lg bg-rose-500/15 border border-rose-500/40 text-rose-300 flex items-center justify-center shrink-0" aria-hidden="true">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="10"></circle>
                <line x1="12" y1="8" x2="12" y2="12"></line>
                <line x1="12" y1="16" x2="12.01" y2="16"></line>
            </svg>
        </span>
    `;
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
    rollback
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

    const stack = ensureToastStack();
    let cardEl = null;
    if (stack && typeof document.createElement === 'function') {
        cardEl = document.createElement('div');
        cardEl.className = 'optimistic-delete-toast delete-toast-in relative overflow-hidden rounded-xl border border-gray-700/80 bg-gray-900/95 backdrop-blur-md text-gray-100 shadow-2xl';
        cardEl.setAttribute('role', 'status');
        cardEl.innerHTML = `
            <div class="p-3.5 flex items-start gap-3">
                <div class="optimistic-delete-icon shrink-0">${buildCountdownIconHtml()}</div>
                <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-1.5 min-w-0">
                        ${safeLabel ? `<span class="text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded bg-gray-800 text-gray-300 border border-gray-700 shrink-0">${escapeHtml(safeLabel)}</span>` : ''}
                        <p class="optimistic-delete-title text-xs sm:text-sm font-semibold text-white truncate" title="${escapeHtml(safeTitle)}">Deleting "${escapeHtml(safeTitle)}"</p>
                    </div>
                    <p class="optimistic-delete-subtitle text-[11px] text-amber-300/95 mt-0.5 font-medium tabular-nums">Deleting in ${initialSeconds}s...</p>
                </div>
                <div class="flex items-center gap-1.5 shrink-0 self-center">
                    <button type="button" class="optimistic-delete-undo-btn px-2.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold transition-colors shadow cursor-pointer">Undo</button>
                    <button type="button" class="optimistic-delete-dismiss-btn hidden w-7 h-7 rounded-lg bg-gray-800/80 hover:bg-gray-700 text-gray-400 hover:text-white inline-flex items-center justify-center transition-colors cursor-pointer" aria-label="Dismiss notification" title="Dismiss">
                        <svg class="w-3.5 h-3.5 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                    </button>
                </div>
            </div>
            <div class="optimistic-delete-progress-wrap h-1 w-full bg-gray-800 overflow-hidden" aria-hidden="true">
                <div class="delete-toast-progress-bar h-full w-full bg-amber-400" style="animation-duration: ${waitMs}ms;"></div>
            </div>
        `;
        if (typeof stack.prepend === 'function') {
            stack.prepend(cardEl);
        } else {
            stack.appendChild(cardEl);
        }
    }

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

    const closeCard = (delayMs = 0) => {
        if (!cardEl) return;
        if (autoCloseTimer) clearTimeout(autoCloseTimer);
        const performRemove = () => {
            if (!cardEl) return;
            cardEl.classList.remove('delete-toast-in');
            cardEl.classList.add('delete-toast-out');
            setTimeout(() => {
                cardEl?.remove?.();
                if (stack && stack.children?.length === 0) {
                    stack.remove?.();
                }
            }, 220);
        };
        if (delayMs > 0) {
            autoCloseTimer = setTimeout(performRemove, delayMs);
        } else {
            performRemove();
        }
    };

    if (dismissBtn) {
        dismissBtn.addEventListener('click', () => closeCard(0));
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

        if (cardEl) {
            cardEl.classList.remove('border-gray-700/80');
            cardEl.classList.add('border-blue-500/45');
        }
        if (iconWrap) iconWrap.innerHTML = buildRestoredIconHtml();
        if (titleEl) titleEl.textContent = `Restored "${safeTitle}"`;
        if (subtitleEl) {
            subtitleEl.textContent = 'Deletion cancelled';
            subtitleEl.className = 'optimistic-delete-subtitle text-[11px] text-blue-300 mt-0.5 font-medium';
        }
        if (dismissBtn) dismissBtn.classList.remove('hidden');

        closeCard(1800);
        resolveLifecycle({ status: 'undone' });
    };

    if (undoBtn) {
        undoBtn.addEventListener('click', handleUndo);
    }

    const deadline = Date.now() + waitMs;
    const tickIntervalMs = waitMs >= 1000 ? 250 : Math.max(20, Math.floor(waitMs / 4));
    countdownInterval = setInterval(() => {
        if (settled || !subtitleEl) return;
        const remSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
        subtitleEl.textContent = `Deleting in ${remSec}s...`;
    }, tickIntervalMs);

    commitTimer = setTimeout(async () => {
        if (settled) return;
        settled = true;
        clearPendingTimers();

        if (undoBtn) {
            undoBtn.disabled = true;
            undoBtn.classList.add('hidden');
        }
        if (progressWrap) progressWrap.classList.add('hidden');
        if (iconWrap) iconWrap.innerHTML = buildSpinnerIconHtml();
        if (titleEl) titleEl.textContent = `Deleting "${safeTitle}"...`;
        if (subtitleEl) {
            subtitleEl.textContent = 'Removing permanently...';
            subtitleEl.className = 'optimistic-delete-subtitle text-[11px] text-gray-300 mt-0.5 font-medium';
        }

        try {
            await Promise.resolve(commit?.());
            cleanKeys.forEach((k) => state.pendingOptimisticDeletes.delete(k));

            if (cardEl) {
                cardEl.classList.remove('border-gray-700/80');
                cardEl.classList.add('border-emerald-500/45');
            }
            if (iconWrap) iconWrap.innerHTML = buildSuccessIconHtml();
            if (titleEl) titleEl.textContent = `Deleted "${safeTitle}"`;
            if (subtitleEl) {
                subtitleEl.textContent = 'Removed permanently';
                subtitleEl.className = 'optimistic-delete-subtitle text-[11px] text-emerald-300 mt-0.5 font-medium';
            }
            if (dismissBtn) dismissBtn.classList.remove('hidden');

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
                cardEl.classList.remove('border-gray-700/80');
                cardEl.classList.add('border-rose-500/55');
            }
            if (iconWrap) iconWrap.innerHTML = buildErrorIconHtml();
            if (titleEl) titleEl.textContent = `Failed to delete "${safeTitle}"`;
            if (subtitleEl) {
                subtitleEl.textContent = 'Item restored.';
                subtitleEl.className = 'optimistic-delete-subtitle text-[11px] text-rose-300 mt-0.5 font-medium';
            }
            if (dismissBtn) dismissBtn.classList.remove('hidden');

            closeCard(4500);
            resolveLifecycle({ status: 'failed', error: err });
        }
    }, waitMs);

    return {
        started: true,
        promise,
        undo: handleUndo
    };
}
