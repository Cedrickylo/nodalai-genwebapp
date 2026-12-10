// scripts/authOtp.js
// Client-side OTP flow coordinator for security-sensitive actions.

let activeOtpResolve = null;
let activeOtpReject = null;
let resendTimerInterval = null;

export function promptOtpVerification({ email, securityAction = 'login' }) {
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

        // Request server to send OTP
        try {
            const sendRes = await fetch('/api/otp', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-csrf-token': 'nodal-cloud-sync'
                },
                body: JSON.stringify({
                    action: 'send-otp',
                    email,
                    securityAction
                })
            });
            const sendData = await sendRes.json();
            if (!sendRes.ok) {
                return reject(new Error(sendData.error || 'Failed to dispatch verification code.'));
            }
        } catch (err) {
            return reject(err);
        }

        overlay.classList.remove('hidden');
        codeInput.focus();

        // Resend countdown
        let secondsLeft = 60;
        if (resendBtn && timerText) {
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

            resendBtn.onclick = async () => {
                resendBtn.classList.add('hidden');
                timerText.classList.remove('hidden');
                timerText.textContent = 'Sending...';
                try {
                    await fetch('/api/otp', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'x-csrf-token': 'nodal-cloud-sync'
                        },
                        body: JSON.stringify({ action: 'send-otp', email, securityAction })
                    });
                    secondsLeft = 60;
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
                } catch {
                    resendBtn.classList.remove('hidden');
                    timerText.classList.add('hidden');
                }
            };
        }

        closeBtn.onclick = () => {
            overlay.classList.add('hidden');
            clearInterval(resendTimerInterval);
            if (activeOtpReject) activeOtpReject(new Error('OTP verification cancelled.'));
        };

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
                    headers: {
                        'Content-Type': 'application/json',
                        'x-csrf-token': 'nodal-cloud-sync'
                    },
                    body: JSON.stringify({
                        action: 'verify-otp',
                        email,
                        securityAction,
                        code
                    })
                });

                const verifyData = await verifyRes.json();
                if (!verifyRes.ok) {
                    if (feedback) {
                        feedback.className = 'text-xs text-center p-2 rounded-lg bg-red-900/40 text-red-300 border border-red-700/60';
                        feedback.textContent = verifyData.error || 'Verification failed.';
                        feedback.classList.remove('hidden');
                    }
                    return;
                }

                overlay.classList.add('hidden');
                clearInterval(resendTimerInterval);
                if (activeOtpResolve) activeOtpResolve(true);
            } catch (err) {
                if (feedback) {
                    feedback.className = 'text-xs text-center p-2 rounded-lg bg-red-900/40 text-red-300 border border-red-700/60';
                    feedback.textContent = err?.message || 'Verification failed.';
                    feedback.classList.remove('hidden');
                }
            }
        };
    });
}
