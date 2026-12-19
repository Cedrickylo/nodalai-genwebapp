// scripts/authOtp.js
// Client-side OTP flow coordinator for security-sensitive actions.

import { firebaseAdapter } from './adapters/firebaseAdapter.js';
import { attachBottomSheetGestures } from './bottomSheet.js';
import { closeModalWithAnimation, openModalWithAnimation, isModalBackdropClick } from './helpers.js';

let activeOtpResolve = null;
let activeOtpReject = null;
let resendTimerInterval = null;
let activeEscapeHandler = null;
let activeOverlayObserver = null;

function formatLocalDateTime(isoString, includeTime = true) {
    if (!isoString) return '';
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return '';
    const options = includeTime
        ? { dateStyle: 'medium', timeStyle: 'short' }
        : { dateStyle: 'long' };
    try {
        return new Intl.DateTimeFormat(undefined, options).format(date);
    } catch {
        return date.toLocaleString();
    }
}

export function formatEmailServiceError(errOrPayload, fallback = 'Email delivery is temporarily unavailable. Please try again shortly.') {
    const code = String(errOrPayload?.code || '').trim();
    const retryAt = errOrPayload?.retryAt || null;

    if (code === 'EMAIL_DAILY_LIMIT') {
        const formatted = formatLocalDateTime(retryAt, true);
        if (formatted) {
            return `Our daily email limit has been reached. Please try again tomorrow (available after ${formatted}), or sign in using your connected sign-in options if you've already set them up.`;
        }
        return "Our daily email limit has been reached. Please try again tomorrow, or sign in using your connected sign-in options if you've already set them up.";
    } else if (code === 'EMAIL_MONTHLY_LIMIT') {
        const formatted = formatLocalDateTime(retryAt, false);
        const when = formatted ? `on ${formatted}` : 'at the next monthly reset';
        return `Our monthly email limit has been reached. Email sign-in will be available again ${when}. For now, please sign in using your connected sign-in options if you've already set them up.`;
    } else if (code === 'EMAIL_RATE_LIMITED') {
        return 'Too many email requests at once. Please wait a few seconds and try again.';
    } else if (code === 'EMAIL_SERVICE_UNAVAILABLE' || code === 'EMAIL_PROVIDER_ERROR') {
        return "Email delivery is temporarily unavailable. Please try again shortly or use your connected sign-in options if you've already set them up.";
    } else if (code === 'EMAIL_INVALID_INPUT') {
        return 'Please enter a valid email address.';
    }
    return errOrPayload?.error || errOrPayload?.message || fallback;
}

export function promptOtpVerification({ email, securityAction = 'login', idToken = null, getIdToken = null }) {
    return new Promise(async (resolve, reject) => {
        if (activeOtpReject) {
            const supersededErr = new Error('OTP verification superseded by a new request.');
            supersededErr.cancelled = true;
            try { activeOtpReject(supersededErr); } catch {}
        }
        clearInterval(resendTimerInterval);
        if (activeEscapeHandler) {
            document.removeEventListener('keydown', activeEscapeHandler);
            activeEscapeHandler = null;
        }
        if (activeOverlayObserver) {
            activeOverlayObserver.disconnect();
            activeOverlayObserver = null;
        }

        let settled = false;
        activeOtpResolve = resolve;
        activeOtpReject = reject;

        const overlay = document.getElementById('otp-modal-overlay');
        const targetEmailEl = document.getElementById('otp-target-email');
        const codeInput = document.getElementById('otp-code-input');
        const feedback = document.getElementById('otp-feedback');
        const closeBtn = document.getElementById('otp-modal-close-btn');
        const form = document.getElementById('otp-verification-form');
        const submitBtn = document.getElementById('otp-submit-btn');
        const resendBtn = document.getElementById('otp-resend-btn');
        const timerText = document.getElementById('otp-timer-text');

        const cleanupListeners = () => {
            clearInterval(resendTimerInterval);
            if (activeEscapeHandler) {
                document.removeEventListener('keydown', activeEscapeHandler);
                activeEscapeHandler = null;
            }
            if (activeOverlayObserver) {
                activeOverlayObserver.disconnect();
                activeOverlayObserver = null;
            }
            if (closeBtn) closeBtn.onclick = null;
            if (form) form.onsubmit = null;
            if (resendBtn) resendBtn.onclick = null;
            if (overlay) {
                overlay._onSheetCancel = null;
                overlay._onEscapeDismiss = null;
            }
        };

        const finishResolve = (value) => {
            if (settled) return;
            settled = true;
            cleanupListeners();
            activeOtpResolve = null;
            activeOtpReject = null;
            resolve(value);
        };

        const finishReject = (err) => {
            if (settled) return;
            settled = true;
            cleanupListeners();
            activeOtpResolve = null;
            activeOtpReject = null;
            reject(err);
        };

        if (!overlay || !codeInput) {
            return finishReject(new Error('OTP modal elements not found.'));
        }

        if (targetEmailEl) targetEmailEl.textContent = email;
        codeInput.value = '';
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Verify Code';
        }
        if (feedback) {
            feedback.classList.add('hidden');
            feedback.textContent = '';
        }

        let activeChallengeId = null;

        const getOtpRequestHeaders = async () => {
            const token = (typeof getIdToken === 'function' ? await getIdToken().catch(() => null) : null)
                || idToken
                || (await firebaseAdapter.getIdToken().catch(() => null));
            const headers = {
                'Content-Type': 'application/json',
                'x-csrf-token': 'nodal-cloud-sync'
            };
            if (token) {
                headers.Authorization = `Bearer ${token}`;
            }
            return headers;
        };

        // Request server to send OTP
        try {
            const sendRes = await fetch('/api/otp', {
                method: 'POST',
                credentials: 'same-origin',
                headers: await getOtpRequestHeaders(),
                body: JSON.stringify({
                    operation: 'send',
                    email,
                    action: securityAction
                })
            });
            const sendData = await sendRes.json().catch(() => ({}));
            if (!sendRes.ok) {
                const err = new Error(formatEmailServiceError(sendData, sendData.error || `Failed to dispatch verification code (${sendRes.status}).`));
                err.status = sendRes.status;
                if (sendData.code) err.code = sendData.code;
                if (sendData.retryAt) err.retryAt = sendData.retryAt;
                if (sendData.retryAfterSeconds !== undefined) err.retryAfterSeconds = sendData.retryAfterSeconds;
                return finishReject(err);
            }
            activeChallengeId = sendData.challengeId || null;
        } catch (err) {
            return finishReject(err);
        }

        // Hide any blocking loading overlay before opening OTP modal
        const loadingOverlay = document.getElementById('loading-overlay');
        if (loadingOverlay && !loadingOverlay.classList.contains('hidden')) {
            loadingOverlay.classList.add('hidden');
        }

        // Ensure OTP modal always sits above #firstLaunchAuthScreen, login card, and overlays
        overlay.style.zIndex = '650';
        openModalWithAnimation(overlay);
        if (overlay.classList.contains('hidden')) {
            overlay.classList.remove('hidden');
        }
        setTimeout(() => codeInput.focus(), 50);

        const cancelVerification = () => {
            if (settled) return;
            closeModalWithAnimation(overlay);
            const cancelErr = new Error('OTP verification cancelled.');
            cancelErr.cancelled = true;
            finishReject(cancelErr);
        };

        overlay._onSheetCancel = cancelVerification;
        overlay._onEscapeDismiss = cancelVerification;
        if (!overlay._sheetGesturesAttached) {
            overlay._sheetGesturesAttached = true;
            attachBottomSheetGestures({
                modalContainer: overlay,
                contentEl: overlay.lastElementChild,
                backdropEl: document.getElementById('otp-modal-backdrop'),
                onClose: () => {
                    if (typeof overlay._onSheetCancel === 'function') {
                        overlay._onSheetCancel();
                    }
                }
            });
            overlay.addEventListener('click', (e) => {
                if (isModalBackdropClick(e, overlay) && typeof overlay._onSheetCancel === 'function') {
                    overlay._onSheetCancel();
                }
            });
        }

        activeEscapeHandler = (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                cancelVerification();
            }
        };
        document.addEventListener('keydown', activeEscapeHandler);

        // If external modal manager hides the overlay (e.g. Esc handler), ensure promise rejects cleanly
        activeOverlayObserver = new MutationObserver(() => {
            if (!settled && overlay.classList.contains('hidden')) {
                const cancelErr = new Error('OTP verification cancelled.');
                cancelErr.cancelled = true;
                finishReject(cancelErr);
            }
        });
        activeOverlayObserver.observe(overlay, { attributes: true, attributeFilter: ['class'] });

        const startResendCountdown = (initialSeconds = 60) => {
            if (!resendBtn || !timerText) return;
            let secondsLeft = initialSeconds;
            resendBtn.classList.add('hidden');
            timerText.classList.remove('hidden');
            timerText.textContent = `Resend in ${secondsLeft}s`;
            clearInterval(resendTimerInterval);
            resendTimerInterval = setInterval(() => {
                secondsLeft--;
                if (secondsLeft <= 0) {
                    clearInterval(resendTimerInterval);
                    timerText.classList.add('hidden');
                    resendBtn.classList.remove('hidden');
                } else {
                    timerText.textContent = `Resend in ${secondsLeft}s`;
                }
            }, 1000);
        };

        startResendCountdown(60);

        if (resendBtn && timerText) {
            resendBtn.onclick = async () => {
                resendBtn.classList.add('hidden');
                timerText.classList.remove('hidden');
                timerText.textContent = 'Sending...';
                try {
                    const resendRes = await fetch('/api/otp', {
                        method: 'POST',
                        credentials: 'same-origin',
                        headers: await getOtpRequestHeaders(),
                        body: JSON.stringify({ operation: 'send', email, action: securityAction })
                    });
                    const resendData = await resendRes.json().catch(() => ({}));
                    if (!resendRes.ok) {
                        if (feedback) {
                            feedback.className = 'text-xs text-center p-2 rounded-lg bg-red-900/40 text-red-300 border border-red-700/60';
                            feedback.textContent = formatEmailServiceError(resendData, resendData.error || 'Failed to resend verification code.');
                            feedback.classList.remove('hidden');
                        }
                        resendBtn.classList.remove('hidden');
                        timerText.classList.add('hidden');
                        return;
                    }
                    activeChallengeId = resendData.challengeId || activeChallengeId;
                    if (feedback) {
                        feedback.className = 'text-xs text-center p-2 rounded-lg bg-emerald-900/35 text-emerald-300 border border-emerald-700/50';
                        feedback.textContent = 'A new verification code was sent to your email.';
                        feedback.classList.remove('hidden');
                    }
                    startResendCountdown(60);
                } catch {
                    resendBtn.classList.remove('hidden');
                    timerText.classList.add('hidden');
                }
            };
        }

        if (closeBtn) {
            closeBtn.onclick = cancelVerification;
        }

        if (form) {
            form.onsubmit = async (e) => {
                e.preventDefault();
                const code = codeInput.value.trim();
                if (!/^\d{6}$/.test(code)) {
                    if (feedback) {
                        feedback.className = 'text-xs text-center p-2 rounded-lg bg-red-900/40 text-red-300 border border-red-700/60';
                        feedback.textContent = 'Please enter a valid 6-digit code.';
                        feedback.classList.remove('hidden');
                    }
                    return;
                }

                if (submitBtn) {
                    submitBtn.disabled = true;
                    submitBtn.textContent = 'Verifying...';
                }
                try {
                    const verifyRes = await fetch('/api/otp', {
                        method: 'POST',
                        credentials: 'same-origin',
                        headers: await getOtpRequestHeaders(),
                        body: JSON.stringify({
                            operation: 'verify',
                            challengeId: activeChallengeId,
                            email,
                            action: securityAction,
                            code
                        })
                    });

                    const verifyData = await verifyRes.json().catch(() => ({}));
                    if (!verifyRes.ok) {
                        if (feedback) {
                            feedback.className = 'text-xs text-center p-2 rounded-lg bg-red-900/40 text-red-300 border border-red-700/60';
                            feedback.textContent = verifyData.error || 'Verification failed.';
                            feedback.classList.remove('hidden');
                        }
                        return;
                    }

                    closeModalWithAnimation(overlay);
                    finishResolve(verifyData);
                } catch (err) {
                    if (feedback) {
                        feedback.className = 'text-xs text-center p-2 rounded-lg bg-red-900/40 text-red-300 border border-red-700/60';
                        feedback.textContent = err?.message || 'Verification failed.';
                        feedback.classList.remove('hidden');
                    }
                } finally {
                    if (!settled && submitBtn) {
                        submitBtn.disabled = false;
                        submitBtn.textContent = 'Verify Code';
                    }
                }
            };
        }
    });
}