// scripts/authOtp.js
// Client-side OTP flow coordinator for security-sensitive actions.

import { firebaseAdapter } from './adapters/firebaseAdapter.js';
import { attachBottomSheetGestures } from './bottomSheet.js';
import { closeModalWithAnimation, openModalWithAnimation, isModalBackdropClick } from './helpers.js';
import { isReducedMotionPreferred } from './helpers/uiMotion.js';
import { getTurnstileToken } from './helpers/turnstile.js';

let activeOtpResolve = null;
let activeOtpReject = null;
let resendTimerInterval = null;
let activeEscapeHandler = null;
let activeOverlayObserver = null;
let activeOtpInputAbort = null;
let activeAutoSubmitTimer = null;
let activeSuccessCloseTimer = null;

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
        if (activeAutoSubmitTimer) {
            clearTimeout(activeAutoSubmitTimer);
            activeAutoSubmitTimer = null;
        }
        if (activeSuccessCloseTimer) {
            clearTimeout(activeSuccessCloseTimer);
            activeSuccessCloseTimer = null;
        }
        if (activeOtpInputAbort) {
            activeOtpInputAbort.abort();
            activeOtpInputAbort = null;
        }
        if (activeEscapeHandler) {
            document.removeEventListener('keydown', activeEscapeHandler);
            activeEscapeHandler = null;
        }
        if (activeOverlayObserver) {
            activeOverlayObserver.disconnect();
            activeOverlayObserver = null;
        }

        let settled = false;
        let isVerifying = false;
        let isVerifiedSuccess = false;
        activeOtpResolve = resolve;
        activeOtpReject = reject;

        const overlay = document.getElementById('otp-modal-overlay');
        const targetEmailEl = document.getElementById('otp-target-email');
        const codeInput = document.getElementById('otp-code-input');
        const digitGroup = document.getElementById('otp-digit-group');
        const digitInputs = digitGroup ? Array.from(digitGroup.querySelectorAll('.otp-digit-input')) : [];
        const digitSlots = digitGroup ? Array.from(digitGroup.querySelectorAll('.otp-digit-slot')) : [];
        const feedback = document.getElementById('otp-feedback');
        const closeBtn = document.getElementById('otp-modal-close-btn');
        const form = document.getElementById('otp-verification-form');
        const submitBtn = document.getElementById('otp-submit-btn');
        const resendBtn = document.getElementById('otp-resend-btn');
        const timerText = document.getElementById('otp-timer-text');

        const cleanupListeners = () => {
            clearInterval(resendTimerInterval);
            if (activeAutoSubmitTimer) {
                clearTimeout(activeAutoSubmitTimer);
                activeAutoSubmitTimer = null;
            }
            if (activeSuccessCloseTimer) {
                clearTimeout(activeSuccessCloseTimer);
                activeSuccessCloseTimer = null;
            }
            if (activeOtpInputAbort) {
                activeOtpInputAbort.abort();
                activeOtpInputAbort = null;
            }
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

        const hasSegmentedInputs = digitInputs.length === 6 && digitSlots.length === 6;
        const lastSlotValues = ['', '', '', '', '', ''];

        const syncHiddenCode = () => {
            if (hasSegmentedInputs) {
                codeInput.value = digitInputs.map((el) => el.value).join('');
            }
        };

        const clearAutoSubmitTimer = () => {
            if (activeAutoSubmitTimer) {
                clearTimeout(activeAutoSubmitTimer);
                activeAutoSubmitTimer = null;
            }
        };

        const clearErrorState = () => {
            if (digitGroup) {
                digitGroup.classList.remove('otp-group--error', 'otp-group--shake');
            }
            digitInputs.forEach((el) => el.setAttribute('aria-invalid', 'false'));
        };

        const setInputsDisabled = (disabled) => {
            digitInputs.forEach((el) => {
                el.disabled = Boolean(disabled);
            });
            if (!hasSegmentedInputs) {
                codeInput.disabled = Boolean(disabled);
            }
        };

        const animateDigitPlace = (slotEl, delayMs = 0) => {
            if (!slotEl || isReducedMotionPreferred()) return;
            const run = () => {
                slotEl.classList.remove('otp-digit-enter');
                void slotEl.offsetWidth;
                slotEl.classList.add('otp-digit-enter');
                if (slotEl._enterTimer) clearTimeout(slotEl._enterTimer);
                slotEl._enterTimer = setTimeout(() => {
                    slotEl._enterTimer = null;
                    slotEl.classList.remove('otp-digit-enter');
                }, 200);
            };
            if (delayMs > 0) {
                setTimeout(run, delayMs);
            } else {
                run();
            }
        };

        const animateDigitRemove = (slotEl, removedChar) => {
            if (!slotEl || !removedChar || isReducedMotionPreferred()) return;
            slotEl.querySelectorAll('.otp-digit-exit-ghost').forEach((g) => g.remove());
            const ghost = document.createElement('span');
            ghost.className = 'otp-digit-exit-ghost';
            ghost.setAttribute('aria-hidden', 'true');
            ghost.textContent = removedChar;
            slotEl.appendChild(ghost);
            const cleanupGhost = () => ghost.remove();
            ghost.addEventListener('animationend', cleanupGhost, { once: true });
            setTimeout(cleanupGhost, 220);
        };

        const setSlotDigit = (idx, nextChar, { animate = true, delayMs = 0 } = {}) => {
            if (!hasSegmentedInputs || idx < 0 || idx >= 6) return;
            const clean = String(nextChar || '').replace(/\D/g, '').slice(0, 1);
            const prev = lastSlotValues[idx];
            const inputEl = digitInputs[idx];
            const slotEl = digitSlots[idx];

            inputEl.value = clean;
            lastSlotValues[idx] = clean;
            slotEl.classList.toggle('is-filled', Boolean(clean));

            if (animate) {
                if (clean && clean !== prev) {
                    animateDigitPlace(slotEl, delayMs);
                } else if (!clean && prev) {
                    animateDigitRemove(slotEl, prev);
                }
            }
        };

        const resetOtpBoxes = ({ animateRemove = false } = {}) => {
            clearAutoSubmitTimer();
            clearErrorState();
            if (digitGroup) {
                digitGroup.classList.remove('otp-group--success');
            }
            setInputsDisabled(false);
            if (hasSegmentedInputs) {
                for (let i = 0; i < 6; i++) {
                    setSlotDigit(i, '', { animate: animateRemove });
                }
            }
            codeInput.value = '';
        };

        const focusSlot = (idx) => {
            if (!hasSegmentedInputs) {
                codeInput.focus();
                return;
            }
            const clamped = Math.max(0, Math.min(5, idx));
            const target = digitInputs[clamped];
            if (target && !target.disabled) {
                try {
                    target.focus({ preventScroll: true });
                } catch {
                    target.focus();
                }
            }
        };

        const resetSubmitButtonUi = () => {
            if (!submitBtn) return;
            submitBtn.disabled = false;
            submitBtn.classList.remove('is-verified');
            submitBtn.textContent = 'Verify Code';
        };

        const setSubmitVerifyingUi = () => {
            if (!submitBtn) return;
            submitBtn.disabled = true;
            submitBtn.classList.remove('is-verified');
            submitBtn.innerHTML = `
                <svg class="w-4 h-4 animate-spin shrink-0" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="3"></circle>
                    <path class="opacity-90" fill="currentColor" d="M4 12a8 8 0 018-8v3a5 5 0 00-5 5H4z"></path>
                </svg>
                <span>Verifying...</span>
            `;
        };

        const setSubmitVerifiedUi = () => {
            if (!submitBtn) return;
            submitBtn.disabled = true;
            submitBtn.classList.add('is-verified');
            submitBtn.innerHTML = `
                <svg class="otp-success-check-svg w-5 h-5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <polyline class="otp-success-check-path" points="20 6 9 17 4 12"></polyline>
                </svg>
                <span>Verified</span>
            `;
        };

        const triggerErrorState = (message) => {
            clearAutoSubmitTimer();
            if (digitGroup) {
                digitGroup.classList.remove('otp-group--success', 'otp-group--shake');
                void digitGroup.offsetWidth;
                digitGroup.classList.add('otp-group--error', 'otp-group--shake');
            }
            digitInputs.forEach((el) => el.setAttribute('aria-invalid', 'true'));
            if (feedback && message) {
                feedback.className = 'text-xs text-center p-2 rounded-lg bg-red-900/40 text-red-300 border border-red-700/60';
                feedback.textContent = message;
                feedback.classList.remove('hidden');
            }
            if (hasSegmentedInputs) {
                const firstEmpty = digitInputs.findIndex((el) => !el.value);
                focusSlot(firstEmpty !== -1 ? firstEmpty : 5);
            }
        };

        const maybeAutoSubmit = () => {
            clearAutoSubmitTimer();
            if (settled || isVerifying || isVerifiedSuccess || !form) return;
            const code = codeInput.value.trim();
            if (!/^\d{6}$/.test(code)) return;
            const delay = isReducedMotionPreferred() ? 0 : 120;
            activeAutoSubmitTimer = setTimeout(() => {
                activeAutoSubmitTimer = null;
                if (settled || isVerifying || isVerifiedSuccess) return;
                if (/^\d{6}$/.test(codeInput.value.trim())) {
                    if (typeof form.requestSubmit === 'function') {
                        form.requestSubmit();
                    } else {
                        form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
                    }
                }
            }, delay);
        };

        if (targetEmailEl) targetEmailEl.textContent = email;
        resetOtpBoxes({ animateRemove: false });
        resetSubmitButtonUi();
        if (feedback) {
            feedback.classList.add('hidden');
            feedback.textContent = '';
        }

        let activeChallengeId = null;

        const getOtpRequestHeaders = async (turnstileToken = '') => {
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
            if (turnstileToken) {
                headers['x-turnstile-token'] = turnstileToken;
            }
            return headers;
        };

        // Request server to send OTP
        try {
            const sendTurnstileToken = await getTurnstileToken({ action: `otp_send_${securityAction}` });
            const sendRes = await fetch('/api/otp', {
                method: 'POST',
                credentials: 'same-origin',
                headers: await getOtpRequestHeaders(sendTurnstileToken),
                body: JSON.stringify({
                    operation: 'send',
                    email,
                    action: securityAction,
                    ...(sendTurnstileToken ? { cfTurnstileToken: sendTurnstileToken } : {})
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

        // Bind segmented 6-box OTP keyboard/input/paste listeners with clean AbortController teardown
        if (hasSegmentedInputs) {
            activeOtpInputAbort = new AbortController();
            const { signal } = activeOtpInputAbort;

            const fillDigitsFrom = (startIdx, rawDigits) => {
                const digits = String(rawDigits || '').replace(/\D/g, '').slice(0, 6);
                if (!digits) return;
                clearErrorState();
                const start = (digits.length >= 6) ? 0 : startIdx;
                for (let offset = 0; offset < digits.length && (start + offset) < 6; offset++) {
                    setSlotDigit(start + offset, digits[offset], {
                        animate: true,
                        delayMs: offset * 28
                    });
                }
                syncHiddenCode();
                const nextEmpty = digitInputs.findIndex((el) => !el.value);
                if (nextEmpty !== -1) {
                    focusSlot(nextEmpty);
                } else {
                    focusSlot(Math.min(5, start + digits.length - 1));
                }
                maybeAutoSubmit();
            };

            digitInputs.forEach((inputEl, idx) => {
                inputEl.addEventListener('focus', () => {
                    if (inputEl.value) {
                        requestAnimationFrame(() => {
                            try { inputEl.select(); } catch {}
                        });
                    }
                }, { signal });

                inputEl.addEventListener('keydown', (e) => {
                    if (isVerifying || isVerifiedSuccess) {
                        if (e.key !== 'Escape' && e.key !== 'Tab') e.preventDefault();
                        return;
                    }
                    if (e.key === 'Backspace') {
                        e.preventDefault();
                        clearAutoSubmitTimer();
                        clearErrorState();
                        if (lastSlotValues[idx]) {
                            setSlotDigit(idx, '', { animate: true });
                            syncHiddenCode();
                            focusSlot(idx);
                        } else if (idx > 0) {
                            setSlotDigit(idx - 1, '', { animate: true });
                            syncHiddenCode();
                            focusSlot(idx - 1);
                        }
                        return;
                    }
                    if (e.key === 'Delete') {
                        e.preventDefault();
                        clearAutoSubmitTimer();
                        clearErrorState();
                        if (lastSlotValues[idx]) {
                            setSlotDigit(idx, '', { animate: true });
                            syncHiddenCode();
                        }
                        return;
                    }
                    if (e.key === 'ArrowLeft') {
                        e.preventDefault();
                        focusSlot(idx - 1);
                        return;
                    }
                    if (e.key === 'ArrowRight') {
                        e.preventDefault();
                        focusSlot(idx + 1);
                        return;
                    }
                    if (e.key === 'Home') {
                        e.preventDefault();
                        focusSlot(0);
                        return;
                    }
                    if (e.key === 'End') {
                        e.preventDefault();
                        focusSlot(5);
                        return;
                    }
                    if (e.key.length === 1 && !/\d/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
                        e.preventDefault();
                    }
                }, { signal });

                inputEl.addEventListener('input', () => {
                    if (isVerifying || isVerifiedSuccess) {
                        inputEl.value = lastSlotValues[idx];
                        return;
                    }
                    clearAutoSubmitTimer();
                    clearErrorState();
                    const rawDigits = String(inputEl.value || '').replace(/\D/g, '');
                    if (!rawDigits) {
                        const hadPrev = Boolean(lastSlotValues[idx]);
                        setSlotDigit(idx, '', { animate: true });
                        syncHiddenCode();
                        if (!hadPrev && idx > 0) {
                            setSlotDigit(idx - 1, '', { animate: true });
                            syncHiddenCode();
                            focusSlot(idx - 1);
                        }
                        return;
                    }
                    if (rawDigits.length === 1) {
                        setSlotDigit(idx, rawDigits, { animate: true });
                        syncHiddenCode();
                        if (idx < 5) {
                            focusSlot(idx + 1);
                        }
                        maybeAutoSubmit();
                        return;
                    }
                    // Multi-digit input (paste fallback or OS autocomplete="one-time-code")
                    fillDigitsFrom(idx, rawDigits);
                }, { signal });

                inputEl.addEventListener('paste', (e) => {
                    if (isVerifying || isVerifiedSuccess) {
                        e.preventDefault();
                        return;
                    }
                    const pastedText = e.clipboardData?.getData('text') || '';
                    const digits = pastedText.replace(/\D/g, '').slice(0, 6);
                    e.preventDefault();
                    if (!digits) return;
                    fillDigitsFrom(idx, digits);
                }, { signal });
            });
        }

        // Ensure OTP modal always sits above #firstLaunchAuthScreen, login card, and overlays
        overlay.style.zIndex = '650';
        openModalWithAnimation(overlay);
        if (overlay.classList.contains('hidden')) {
            overlay.classList.remove('hidden');
        }
        setTimeout(() => focusSlot(0), 50);

        const cancelVerification = () => {
            if (settled || isVerifiedSuccess) return;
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
            if (!settled && !isVerifiedSuccess && overlay.classList.contains('hidden')) {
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
                if (isVerifying || isVerifiedSuccess) return;
                resendBtn.classList.add('hidden');
                timerText.classList.remove('hidden');
                timerText.textContent = 'Sending...';
                try {
                    const resendTurnstileToken = await getTurnstileToken({ action: `otp_resend_${securityAction}` });
                    const resendRes = await fetch('/api/otp', {
                        method: 'POST',
                        credentials: 'same-origin',
                        headers: await getOtpRequestHeaders(resendTurnstileToken),
                        body: JSON.stringify({
                            operation: 'send',
                            email,
                            action: securityAction,
                            ...(resendTurnstileToken ? { cfTurnstileToken: resendTurnstileToken } : {})
                        })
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
                    resetOtpBoxes({ animateRemove: true });
                    focusSlot(0);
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
                if (isVerifying || isVerifiedSuccess || settled) return;
                clearAutoSubmitTimer();
                syncHiddenCode();
                const code = codeInput.value.trim();
                if (!/^\d{6}$/.test(code)) {
                    triggerErrorState('Please enter a valid 6-digit code.');
                    return;
                }

                isVerifying = true;
                clearErrorState();
                setInputsDisabled(true);
                setSubmitVerifyingUi();

                try {
                    const verifyTurnstileToken = await getTurnstileToken({ action: `otp_verify_${securityAction}` });
                    const verifyRes = await fetch('/api/otp', {
                        method: 'POST',
                        credentials: 'same-origin',
                        headers: await getOtpRequestHeaders(verifyTurnstileToken),
                        body: JSON.stringify({
                            operation: 'verify',
                            challengeId: activeChallengeId,
                            email,
                            action: securityAction,
                            code,
                            ...(verifyTurnstileToken ? { cfTurnstileToken: verifyTurnstileToken } : {})
                        })
                    });

                    const verifyData = await verifyRes.json().catch(() => ({}));
                    if (!verifyRes.ok) {
                        isVerifying = false;
                        setInputsDisabled(false);
                        resetSubmitButtonUi();
                        triggerErrorState(verifyData.error || 'Incorrect verification code. Please try again.');
                        return;
                    }

                    // Show animated checkmark confirmation before closing modal
                    isVerifying = false;
                    isVerifiedSuccess = true;
                    if (feedback) {
                        feedback.classList.add('hidden');
                        feedback.textContent = '';
                    }
                    if (digitGroup) {
                        digitGroup.classList.remove('otp-group--error', 'otp-group--shake');
                        digitGroup.classList.add('otp-group--success');
                    }
                    setSubmitVerifiedUi();

                    const confirmDelayMs = isReducedMotionPreferred() ? 280 : 720;
                    activeSuccessCloseTimer = setTimeout(() => {
                        activeSuccessCloseTimer = null;
                        closeModalWithAnimation(overlay);
                        finishResolve(verifyData);
                    }, confirmDelayMs);
                } catch (err) {
                    isVerifying = false;
                    setInputsDisabled(false);
                    resetSubmitButtonUi();
                    triggerErrorState(err?.message || 'Verification failed. Please try again.');
                } finally {
                    if (!settled && !isVerifiedSuccess && !isVerifying) {
                        setInputsDisabled(false);
                        resetSubmitButtonUi();
                    }
                }
            };
        }
    });
}