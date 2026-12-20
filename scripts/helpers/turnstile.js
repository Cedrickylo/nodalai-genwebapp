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
            const err = new Error('Timed out loading Cloudflare Turnstile verification script.');
            err.status = 403;
            err.code = 'BOT_VERIFICATION_TIMEOUT';
            finish(reject, err);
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
                    const err = new Error('Cloudflare Turnstile API unavailable after script load.');
                    err.status = 403;
                    err.code = 'BOT_VERIFICATION_UNAVAILABLE';
                    finish(reject, err);
                }
            }, { once: true });
            existing.addEventListener('error', () => {
                scriptLoadPromise = null;
                const err = new Error('Failed to load Cloudflare Turnstile verification script.');
                err.status = 403;
                err.code = 'BOT_VERIFICATION_UNAVAILABLE';
                finish(reject, err);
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
                const err = new Error('Cloudflare Turnstile API unavailable after script load.');
                err.status = 403;
                err.code = 'BOT_VERIFICATION_UNAVAILABLE';
                finish(reject, err);
            }
        };
        script.onerror = () => {
            scriptLoadPromise = null;
            const err = new Error('Failed to load Cloudflare Turnstile verification script.');
            err.status = 403;
            err.code = 'BOT_VERIFICATION_UNAVAILABLE';
            finish(reject, err);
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
        interactiveCardEl.setAttribute('aria-labelledby', 'nodal-turnstile-title');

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

    return {
        wrapper: hostWrapperEl,
        mount: hostMountEl,
        card: interactiveCardEl,
        cancelBtn: interactiveCancelBtn
    };
}

function showInteractiveChallenge(els, onCancel) {
    if (!els) return () => {};
    let active = true;

    const handleKeyDown = (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
        }
    };

    els.cancelBtn.onclick = () => onCancel();
    els.wrapper.classList.add('is-interactive');
    document.addEventListener('keydown', handleKeyDown);

    return () => {
        if (!active) return;
        active = false;
        els.cancelBtn.onclick = null;
        document.removeEventListener('keydown', handleKeyDown);
        els.wrapper.classList.remove('is-interactive');
    };
}

function runTurnstileAttempt(siteKey, { action = 'submit', signal = null, forceVisible = false } = {}) {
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
            const err = new Error('Verification service is temporarily unavailable.');
            err.status = 403;
            err.code = 'BOT_VERIFICATION_UNAVAILABLE';
            return reject(err);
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
            err.status = 403;
            err.code = 'BOT_VERIFICATION_TIMEOUT';
            finishReject(err);
        }, CHALLENGE_TIMEOUT_MS);

        const openChallengeUi = () => {
            if (settled) return;
            hideInteractive = showInteractiveChallenge(els, () => {
                const cancelErr = new Error('Human verification was cancelled.');
                cancelErr.status = 403;
                cancelErr.code = 'BOT_VERIFICATION_CANCELLED';
                cancelErr.cancelled = true;
                finishReject(cancelErr);
            });
        };

        const safeAction = String(action || 'submit').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'submit';

        try {
            els.mount.textContent = '';
            if (forceVisible) {
                openChallengeUi();
            }

            // Use execution: 'render' so Turnstile manages its own lifecycle cleanly
            // inside an opacity:1, positive z-index host (avoids anti-clickjacking 600010 errors).
            widgetId = turnstile.render(els.mount, {
                sitekey: siteKey,
                action: safeAction,
                execution: 'render',
                appearance: forceVisible ? 'always' : 'interaction-only',
                retry: 'never',
                theme: document.documentElement?.getAttribute('data-resolved-mode') === 'light' ? 'light' : 'dark',
                callback: (token) => {
                    finishResolve(token);
                },
                'before-interactive-callback': () => {
                    openChallengeUi();
                },
                'after-interactive-callback': () => {
                    try { hideInteractive(); } catch {}
                    hideInteractive = () => {};
                },
                'expired-callback': () => {
                    const err = new Error('Verification token expired. Please try again.');
                    err.status = 403;
                    err.code = 'BOT_VERIFICATION_EXPIRED';
                    finishReject(err);
                },
                'error-callback': (errCode) => {
                    const err = new Error('Human verification could not be completed. Please try again.');
                    err.status = 403;
                    err.code = 'BOT_VERIFICATION_FAILED';
                    err.turnstileErrorCode = errCode ? String(errCode) : null;
                    finishReject(err);
                }
            });
        } catch (renderErr) {
            if (renderErr && !renderErr.status) renderErr.status = 403;
            finishReject(renderErr);
        }
    });
}

async function runSingleTurnstileChallenge(siteKey, { action = 'submit', signal = null } = {}) {
    try {
        return await runTurnstileAttempt(siteKey, { action, signal, forceVisible: false });
    } catch (err) {
        const codeStr = String(err?.turnstileErrorCode || '');
        const shouldRetryVisible =
            !signal?.aborted &&
            !err?.cancelled &&
            err?.code === 'BOT_VERIFICATION_FAILED' &&
            (codeStr.startsWith('600') || codeStr.startsWith('300'));
        if (!shouldRetryVisible) {
            throw err;
        }
        // Fallback once to a clearly visible Turnstile widget so users with DevTools
        // or strict browser privacy settings can complete the challenge interactively.
        return await runTurnstileAttempt(siteKey, { action, signal, forceVisible: true });
    }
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
