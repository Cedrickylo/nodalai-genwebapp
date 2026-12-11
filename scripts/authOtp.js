// scripts/authOtp.js
// Client-side OTP flow coordinator for security-sensitive actions.

import { firebaseAdapter } from './adapters/firebaseAdapter.js';
import { closeModalWithAnimation, openModalWithAnimation } from './helpers.js';

let activeOtpResolve = null;
let activeOtpReject = null;
let resendTimerInterval = null;

export function promptOtpVerification({ email, securityAction = 'login', idToken = null }) {
    return new Promise(async (resolve, reject) => {
        activeOtpResolve = resolve;
        activeOtpReject = reject;

        const overlay = document.getElementById('otp-modal-overlay');
        const targetEmailEl = document.getElementById('otp-target-email');
        const codeInput = document.getElementById('otp-code-input');
        const feedback = document.getElementById('otp-feedback');
        const closeBtn = document.getElementById('otp-modal-close-btn');
        const form = document.getElementById('otp-verification-form');
        const resendBtn = document.getElementById('otp-resend-btn');
        const timerText = document.getElementById('otp-timer-text');

        if (!overlay || !codeInput) {
            return reject(new Error('OTP modal elements not found.'));
        }

        if (targetEmailEl) targetEmailEl.textContent = email;
        codeInput.value = '';
        if (feedback) {
            feedback.classList.add('hidden');
            feedback.textContent = '';
        }

        let activeChallengeId = null;

        const getOtpRequestHeaders = async () => {
            const token = idToken || (await firebaseAdapter.getIdToken().catch(() => null));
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
                headers: await getOtpRequestHeaders(),
                body: JSON.stringify({
                    operation: 'send',
                    email,
                    action: securityAction
                })
            });
            const sendData = await sendRes.json().catch(() => ({}));
            if (!sendRes.ok) {
                const err = new Error(sendData.error || `Failed to dispatch verification code (${sendRes.status}).`);
                err.status = sendRes.status;
                return reject(err);
            }
            activeChallengeId = sendData.challengeId || null;
        } catch (err) {
            return reject(err);
        }

        // Ensure OTP modal always sits above #firstLaunchAuthScreen and #loading-overlay
        overlay.style.zIndex = '650';
        openModalWithAnimation(overlay);
        setTimeout(() => codeInput.focus(), 50);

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
                        headers: await getOtpRequestHeaders(),
                        body: JSON.stringify({ operation: 'send', email, action: securityAction })
                    });
                    const resendData = await resendRes.json().catch(() => ({}));
                    if (!resendRes.ok) {
                        if (feedback) {
                            feedback.className = 'text-xs text-center p-2 rounded-lg bg-red-900/40 text-red-300 border border-red-700/60';
                            feedback.textContent = resendData.error || 'Failed to resend verification code.';
                            feedback.classList.remove('hidden');
                        }
                        resendBtn.classList.remove('hidden');
                        timerText.classList.add('hidden');
                        return;
                    }
                    activeChallengeId = resendData.challengeId || activeChallengeId;
                    startResendCountdown(60);
                } catch {
                    resendBtn.classList.remove('hidden');
                    timerText.classList.add('hidden');
                }
            };
        }

        if (closeBtn) {
            closeBtn.onclick = () => {
                closeModalWithAnimation(overlay);
                clearInterval(resendTimerInterval);
                if (activeOtpReject) {
                    const cancelErr = new Error('OTP verification cancelled.');
                    cancelErr.cancelled = true;
                    activeOtpReject(cancelErr);
                }
            };
        }

        if (form) {
            form.onsubmit = async (e) => {
                e.preventDefault();
                const code = codeInput.value.trim();
                if (!code || code.length !== 6) {
                    if (feedback) {
                        feedback.className = 'text-xs text-center p-2 rounded-lg bg-red-900/40 text-red-300 border border-red-700/60';
                        feedback.textContent = 'Please enter a valid 6-digit code.';
                        feedback.classList.remove('hidden');
                    }
                    return;
                }

                try {
                    const verifyRes = await fetch('/api/otp', {
                        method: 'POST',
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
                    clearInterval(resendTimerInterval);
                    if (activeOtpResolve) activeOtpResolve(verifyData);
                } catch (err) {
                    if (feedback) {
                        feedback.className = 'text-xs text-center p-2 rounded-lg bg-red-900/40 text-red-300 border border-red-700/60';
                        feedback.textContent = err?.message || 'Verification failed.';
                        feedback.classList.remove('hidden');
                    }
                }
            };
        }
    });
}