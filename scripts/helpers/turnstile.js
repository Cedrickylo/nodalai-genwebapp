// scripts/helpers/turnstile.js
// Lazy, single-use Cloudflare Turnstile token coordinator for protected API endpoints.
// Automatically no-ops when TURNSTILE_SITE_KEY is not configured in /api/firebase-config.

import { getTurnstileSiteKey, loadTurnstileSiteKey } from '../firebaseConfig.js';

const TURNSTILE_SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const SCRIPT_LOAD_TIMEOUT_MS = 12000;
const CHALLENGE_TIMEOUT_MS = 90000;

let scriptLoadPromise = null;
let tokenQueue = Promise.resolve();
let hostWrapperEl = null;
let hostMountEl = null;
let interactiveDialogEl = null;
let interactiveDialogSlotEl = null;
let interactiveBackdropEl = null;
let interactiveCardEl = null;
let interactiveCancelBtn = null;

function createAbortError(message = 'Verification cancelled.') {
    if (typeof DOMException !== 'undefined') {
        return new DOMException(message, 'AbortError');
    }
    const err = new Error(message);
    err.name = 'AbortError';
    return err;
}

function loadTurnstileScript() {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
        return Promise.resolve(null);
    }
    if (window.turnstile && typeof window.turnstile.render === 'function') {
        return Promise.resolve(window.turnstile);
    }
    if (scriptLoadPromise) {
        return scriptLoadPromise;
    }

    scriptLoadPromise = new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            fn(val);
        };

        const timer = setTimeout(() => {
            scriptLoadPromise = null;
            finish(reject, new Error('Timed out loading Cloudflare Turnstile verification script.'));
        }, SCRIPT_LOAD_TIMEOUT_MS);

        const existing = document.querySelector(`script[src^="${TURNSTILE_SCRIPT_SRC.split('?')[0]}"]`);
        if (existing) {
            if (window.turnstile && typeof window.turnstile.render === 'function') {
                return finish(resolve, window.turnstile);
            }
            existing.addEventListener('load', () => {
                if (window.turnstile && typeof window.turnstile.render === 'function') {
                    finish(resolve, window.turnstile);
                } else {
                    scriptLoadPromise = null;
                    finish(reject, new Error('Cloudflare Turnstile API unavailable after script load.'));
                }
            }, { once: true });
            existing.addEventListener('error', () => {
                scriptLoadPromise = null;
                finish(reject, new Error('Failed to load Cloudflare Turnstile verification script.'));
            }, { once: true });
            return;
        }

        const script = document.createElement('script');
        script.src = TURNSTILE_SCRIPT_SRC;
        script.async = true;
        script.defer = true;
        script.referrerPolicy = 'strict-origin-when-cross-origin';
        script.onload = () => {
            if (window.turnstile && typeof window.turnstile.render === 'function') {
                finish(resolve, window.turnstile);
            } else {
                scriptLoadPromise = null;
                finish(reject, new Error('Cloudflare Turnstile API unavailable after script load.'));
            }
        };
        script.onerror = () => {
            scriptLoadPromise = null;
            finish(reject, new Error('Failed to load Cloudflare Turnstile verification script.'));
        };
        (document.head || document.documentElement).appendChild(script);
    });

    return scriptLoadPromise;
}

function ensureHostElements() {
    if (typeof document === 'undefined' || !document.body) return null;

    if (!hostWrapperEl) {
        hostWrapperEl = document.createElement('div');
        hostWrapperEl.id = 'nodal-turnstile-wrapper';
        hostWrapperEl.className = 'turnstile-host-wrapper';

        interactiveBackdropEl = document.createElement('div');
        interactiveBackdropEl.className = 'turnstile-fallback-backdrop';

        interactiveCardEl = document.createElement('div');
        interactiveCardEl.className = 'turnstile-challenge-card';

        const heading = document.createElement('h1');
        heading.id = 'nodal-turnstile-title';
        heading.className = 'turnstile-challenge-title';
        heading.textContent = 'Security Verification';

        const subtitle = document.createElement('p');
        subtitle.className = 'turnstile-challenge-subtitle';
        subtitle.textContent = 'Please complete the quick human verification check to continue.';

        hostMountEl = document.createElement('div');
        hostMountEl.id = 'nodal-turnstile-mount';
        hostMountEl.className = 'turnstile-mount-slot';

        const actions = document.createElement('div');
        actions.className = 'turnstile-challenge-actions';

        interactiveCancelBtn = document.createElement('button');
        interactiveCancelBtn.type = 'button';
        interactiveCancelBtn.className = 'turnstile-cancel-btn';
        interactiveCancelBtn.textContent = 'Cancel';

        actions.appendChild(interactiveCancelBtn);
        interactiveCardEl.appendChild(heading);
        interactiveCardEl.appendChild(subtitle);
        interactiveCardEl.appendChild(hostMountEl);
        interactiveCardEl.appendChild(actions);

        hostWrapperEl.appendChild(interactiveBackdropEl);
        hostWrapperEl.appendChild(interactiveCardEl);
        document.body.appendChild(hostWrapperEl);
    }

    if (!interactiveDialogEl && typeof HTMLDialogElement !== 'undefined' && typeof Element.prototype.moveBefore === 'function') {
        interactiveDialogEl = document.createElement('dialog');
        interactiveDialogEl.id = 'nodal-turnstile-dialog';
        interactiveDialogEl.className = 'turnstile-dialog';
        interactiveDialogEl.setAttribute('aria-labelledby', 'nodal-turnstile-title');
        interactiveDialogSlotEl = document.createElement('div');
        interactiveDialogSlotEl.className = 'turnstile-dialog-slot';
        interactiveDialogEl.appendChild(interactiveDialogSlotEl);
        document.body.appendChild(interactiveDialogEl);
    }

    return {
        wrapper: hostWrapperEl,
        mount: hostMountEl,
        card: interactiveCardEl,
        cancelBtn: interactiveCancelBtn,
        dialog: interactiveDialogEl,
        dialogSlot: interactiveDialogSlotEl
    };
}

function showInteractiveChallenge(els, onCancel) {
    if (!els) return () => {};
    let usingNativeDialog = false;

    const handleKeyDown = (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
        }
    };

    const handleDialogCancel = (e) => {
        e.preventDefault();
        onCancel();
    };

    els.cancelBtn.onclick = () => onCancel();

    if (els.dialog && els.dialogSlot && typeof els.dialogSlot.moveBefore === 'function') {
        try {
            els.dialogSlot.moveBefore(els.card, null);
            els.dialog.addEventListener('cancel', handleDialogCancel);
            if (!els.dialog.open) {
                els.dialog.showModal();
            }
            usingNativeDialog = true;
        } catch {
            usingNativeDialog = false;
        }
    }

    if (!usingNativeDialog) {
        els.wrapper.classList.add('is-interactive');
        document.addEventListener('keydown', handleKeyDown);
    }

    return () => {
        els.cancelBtn.onclick = null;
        document.removeEventListener('keydown', handleKeyDown);
        if (usingNativeDialog && els.dialog) {
            els.dialog.removeEventListener('cancel', handleDialogCancel);
            if (els.dialog.open) {
                els.dialog.returnValue = '';
                els.dialog.close();
            }
            try {
                if (typeof els.wrapper.moveBefore === 'function') {
                    els.wrapper.moveBefore(els.card, null);
                } else if (els.card.parentNode !== els.wrapper) {
                    els.wrapper.appendChild(els.card);
                }
            } catch {}
        }
        els.wrapper.classList.remove('is-interactive');
    };
}

function runSingleTurnstileChallenge(siteKey, { action = 'submit', signal = null } = {}) {
    return new Promise(async (resolve, reject) => {
        if (signal?.aborted) {
            return reject(createAbortError());
        }

        let turnstile;
        try {
            turnstile = await loadTurnstileScript();
        } catch (loadErr) {
            return reject(loadErr);
        }

        if (signal?.aborted) {
            return reject(createAbortError());
        }
        if (!turnstile || typeof turnstile.render !== 'function') {
            return reject(new Error('Verification service is temporarily unavailable.'));
        }

        const els = ensureHostElements();
        if (!els) {
            return resolve('');
        }

        let settled = false;
        let widgetId = null;
        let hideInteractive = () => {};

        const cleanup = () => {
            clearTimeout(timeoutId);
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
            try { hideInteractive(); } catch {}
            hideInteractive = () => {};
            if (widgetId !== null && typeof turnstile.remove === 'function') {
                try { turnstile.remove(widgetId); } catch {}
            }
            widgetId = null;
            if (els.mount) {
                els.mount.textContent = '';
            }
        };

        const finishResolve = (token) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(String(token || ''));
        };

        const finishReject = (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
        };

        const onAbort = () => {
            finishReject(createAbortError());
        };

        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }

        const timeoutId = setTimeout(() => {
            const err = new Error('Bot verification timed out. Please try again.');
            err.code = 'BOT_VERIFICATION_TIMEOUT';
            finishReject(err);
        }, CHALLENGE_TIMEOUT_MS);

        const safeAction = String(action || 'submit').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'submit';

        try {
            els.mount.textContent = '';
            widgetId = turnstile.render(els.mount, {
                sitekey: siteKey,
                action: safeAction,
                execution: 'execute',
                appearance: 'interaction-only',
                theme: document.documentElement?.getAttribute('data-resolved-mode') === 'light' ? 'light' : 'dark',
                callback: (token) => {
                    finishResolve(token);
                },
                'before-interactive-callback': () => {
                    if (settled) return;
                    hideInteractive = showInteractiveChallenge(els, () => {
                        const cancelErr = new Error('Human verification was cancelled.');
                        cancelErr.code = 'BOT_VERIFICATION_CANCELLED';
                        cancelErr.cancelled = true;
                        finishReject(cancelErr);
                    });
                },
                'after-interactive-callback': () => {
                    try { hideInteractive(); } catch {}
                    hideInteractive = () => {};
                },
                'expired-callback': () => {
                    const err = new Error('Verification token expired. Please try again.');
                    err.code = 'BOT_VERIFICATION_EXPIRED';
                    finishReject(err);
                },
                'error-callback': (errCode) => {
                    const err = new Error('Human verification could not be completed. Please try again.');
                    err.code = 'BOT_VERIFICATION_FAILED';
                    err.turnstileErrorCode = errCode || null;
                    finishReject(err);
                }
            });

            if (typeof turnstile.execute === 'function') {
                turnstile.execute(widgetId);
            }
        } catch (renderErr) {
            finishReject(renderErr);
        }
    });
}

/**
 * Returns a fresh single-use Cloudflare Turnstile token when TURNSTILE_SITE_KEY is configured.
 * Returns '' immediately if Turnstile is not enabled on the Worker.
 *
 * @param {{ action?: string, signal?: AbortSignal|null }} [options]
 * @returns {Promise<string>}
 */
export async function getTurnstileToken({ action = 'submit', signal = null } = {}) {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
        return '';
    }
    if (signal?.aborted) {
        throw createAbortError();
    }

    // Optional manual/test override
    if (typeof window.__NODAL_TURNSTILE_TOKEN__ === 'string' && window.__NODAL_TURNSTILE_TOKEN__.trim()) {
        return window.__NODAL_TURNSTILE_TOKEN__.trim();
    }

    let siteKey = getTurnstileSiteKey();
    if (!siteKey) {
        siteKey = await loadTurnstileSiteKey().catch(() => '');
    }
    if (signal?.aborted) {
        throw createAbortError();
    }
    if (!siteKey) {
        return '';
    }

    const run = () => runSingleTurnstileChallenge(siteKey, { action, signal });
    const next = tokenQueue.then(run, run);
    tokenQueue = next.then(() => {}, () => {});
    return next;
}
