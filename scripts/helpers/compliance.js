// scripts/helpers/compliance.js
// Shared neutral age gate, age verification status, guest/upgrade flow,
// and guardian consent API helpers.

import {
    FIREBASE_SDK_VERSION,
    isFirebaseConfigured,
    getFirebaseAuth,
    getFirebaseFirestore,
    getFirebaseFirestoreModule
} from '../firebaseConfig.js';
import { formatEmailServiceError } from '../authOtp.js';
import { isAppOnline, withTimeout } from '../networkStatus.js';
import { getTurnstileToken } from './turnstile.js';

export const AGE_GATE_BLOCKED_KEY = 'nodal_age_gate_blocked_until';
export const AGE_GATE_BLOCK_DURATION_MS = 24 * 60 * 60 * 1000;
export const AGE_CONSENT_CACHE_KEY = 'nodal_age_consent_v1';
export const GUARDIAN_RESEND_COOLDOWN_SECONDS = 60;
export const AGE_BLOCKED_MESSAGE = "You're not eligible to use Nodal AI right now.";
export const NEUTRAL_AGE_GATE_PROMPT = 'Enter your birth month and year to continue.';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

let cachedAuthMod = null;
let cachedFsMod = null;

async function loadAuthMod() {
    if (!cachedAuthMod) {
        cachedAuthMod = await import(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-auth.js`);
    }
    return cachedAuthMod;
}

async function loadFsMod() {
    if (!cachedFsMod) {
        cachedFsMod = await getFirebaseFirestoreModule();
    }
    return cachedFsMod;
}

export function getAgeGateBlockedUntil() {
    try {
        const raw = localStorage.getItem(AGE_GATE_BLOCKED_KEY);
        if (!raw) return 0;
        const ts = Number(raw);
        if (!Number.isFinite(ts) || ts <= Date.now()) {
            localStorage.removeItem(AGE_GATE_BLOCKED_KEY);
            return 0;
        }
        return ts;
    } catch {
        return 0;
    }
}

export function isAgeGateBlocked() {
    return getAgeGateBlockedUntil() > Date.now();
}

export function setAgeGateBlocked(durationMs = AGE_GATE_BLOCK_DURATION_MS) {
    const until = Date.now() + durationMs;
    try {
        localStorage.setItem(AGE_GATE_BLOCKED_KEY, String(until));
    } catch {}
    return until;
}

export function isValidEmail(email) {
    return EMAIL_RE.test(String(email || '').trim());
}

export function computeAgeFromBirthMonthYear(rawMonth, rawYear, now = new Date()) {
    const monthStr = String(rawMonth ?? '').trim();
    const yearStr = String(rawYear ?? '').trim();

    if (!monthStr || !yearStr) {
        return {
            valid: false,
            error: NEUTRAL_AGE_GATE_PROMPT,
            age: null,
            bracket: null,
            birthMonth: null,
            birthYear: null
        };
    }

    const birthMonth = Number(monthStr);
    const birthYear = Number(yearStr);
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth() + 1;

    if (!Number.isInteger(birthMonth) || birthMonth < 1 || birthMonth > 12) {
        return {
            valid: false,
            error: 'Please select a valid birth month.',
            age: null,
            bracket: null,
            birthMonth: null,
            birthYear: null
        };
    }

    if (!Number.isInteger(birthYear) || birthYear < 1900 || birthYear > currentYear) {
        return {
            valid: false,
            error: 'Please enter a valid 4-digit birth year.',
            age: null,
            bracket: null,
            birthMonth: null,
            birthYear: null
        };
    }

    if (birthYear === currentYear && birthMonth > currentMonth) {
        return {
            valid: false,
            error: 'Please enter a valid birth month and year.',
            age: null,
            bracket: null,
            birthMonth: null,
            birthYear: null
        };
    }

    let age = currentYear - birthYear;
    if (currentMonth < birthMonth) {
        age -= 1;
    }

    let bracket = 'adult';
    if (age < 13) bracket = 'under13';
    else if (age < 18) bracket = 'minor';

    return {
        valid: true,
        age,
        bracket,
        birthMonth,
        birthYear
    };
}

export function formatAgeBracketLabel(bracket) {
    const norm = String(bracket || '').trim().toLowerCase();
    if (norm === 'adult' || norm === '18+' || norm === 'adult_verified') return 'Adult (18+)';
    if (norm === 'minor_parent_approved') return 'Teen (13–17, Parent/Guardian Approved)';
    if (norm === 'minor_guest_consented') return 'Guest (13–17, Guardian Approved)';
    if (norm === 'minor' || norm === '13-17') return 'Teen (13–17)';
    return 'Unverified';
}

export function formatComplianceDate(value) {
    if (!value) return '—';
    try {
        let dateObj = null;
        if (typeof value === 'object' && typeof value.toDate === 'function') {
            dateObj = value.toDate();
        } else if (typeof value === 'object' && typeof value.seconds === 'number') {
            dateObj = new Date(value.seconds * 1000);
        } else {
            const parsed = new Date(value);
            if (!Number.isNaN(parsed.getTime())) dateObj = parsed;
        }
        if (!dateObj || Number.isNaN(dateObj.getTime())) return '—';
        return dateObj.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    } catch {
        return '—';
    }
}

export function readCachedAgeVerification(expectedUid = null) {
    try {
        const raw = localStorage.getItem(AGE_CONSENT_CACHE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return null;
        if (expectedUid && parsed.uid && parsed.uid !== expectedUid) {
            return null;
        }
        return parsed;
    } catch {
        return null;
    }
}

export function writeCachedAgeVerification(record, uid = null) {
    try {
        if (!record || typeof record !== 'object') {
            localStorage.removeItem(AGE_CONSENT_CACHE_KEY);
            return;
        }
        const resolvedUid = uid || record.uid || null;
        localStorage.setItem(AGE_CONSENT_CACHE_KEY, JSON.stringify({
            uid: resolvedUid,
            status: record.status || 'unverified',
            ageVerified: Boolean(record.ageVerified),
            ageBracket: record.ageBracket || null,
            birthMonth: record.birthMonth ?? null,
            birthYear: record.birthYear ?? null,
            guardianEmail: record.guardianEmail || null,
            guardianName: record.guardianName || null,
            verifiedAt: record.verifiedAt || null,
            updatedAt: Date.now()
        }));
    } catch {}
}

function normalizeVerificationStatus({ claims = {}, docData = null, isAnonymous = false }) {
    const claimVerified = claims?.ageVerified === true;
    const claimBracket = claims?.ageBracket ? String(claims.ageBracket) : null;

    const docStatusRaw = String(docData?.status || '').trim().toLowerCase();
    const docBracket = docData?.ageBracket ? String(docData.ageBracket) : null;

    let status = 'unverified';
    if (claimVerified && (claimBracket === 'adult' || claimBracket === 'minor_parent_approved' || (!isAnonymous && claimBracket))) {
        status = 'verified';
    } else if (claimVerified && isAnonymous && claimBracket === 'minor_guest_consented') {
        status = 'verified';
    } else if (docStatusRaw === 'verified' || docStatusRaw === 'approved') {
        status = 'verified';
    } else if (docStatusRaw === 'pending_guardian' || docStatusRaw === 'pending') {
        status = 'pending_guardian';
    } else if (docStatusRaw === 'guardian_declined' || docStatusRaw === 'declined') {
        status = 'guardian_declined';
    } else if (claimVerified) {
        status = 'verified';
    }

    const ageBracket = claimBracket || docBracket || null;
    const ageVerified = status === 'verified' || claimVerified;

    return {
        status,
        ageVerified,
        ageBracket,
        birthMonth: docData?.birthMonth ?? claims?.birthMonth ?? null,
        birthYear: docData?.birthYear ?? claims?.birthYear ?? null,
        guardianEmail: docData?.guardianEmail || null,
        guardianName: docData?.guardianName || null,
        verifiedAt: docData?.verifiedAt || docData?.approvedAt || docData?.updatedAt || null,
        isAnonymous: Boolean(isAnonymous),
        rawClaim: { ageVerified: claimVerified, ageBracket: claimBracket },
        rawDoc: docData || null
    };
}

export async function getAgeVerificationState({ forceRefresh = false } = {}) {
    if (!isFirebaseConfigured()) {
        return {
            status: 'unverified',
            ageVerified: false,
            ageBracket: null,
            birthMonth: null,
            birthYear: null,
            guardianEmail: null,
            guardianName: null,
            verifiedAt: null,
            isAnonymous: false,
            rawClaim: null,
            rawDoc: null
        };
    }

    const online = isAppOnline();
    const auth = await getFirebaseAuth().catch(() => null);
    const user = auth?.currentUser || null;
    if (!user) {
        if (!online) {
            const cachedOffline = readCachedAgeVerification();
            if (cachedOffline && (cachedOffline.ageVerified || (cachedOffline.status && cachedOffline.status !== 'unverified'))) {
                return normalizeVerificationStatus({
                    claims: {},
                    docData: cachedOffline,
                    isAnonymous: false
                });
            }
        }
        return {
            status: 'unverified',
            ageVerified: false,
            ageBracket: null,
            birthMonth: null,
            birthYear: null,
            guardianEmail: null,
            guardianName: null,
            verifiedAt: null,
            isAnonymous: false,
            rawClaim: null,
            rawDoc: null
        };
    }

    let claims = {};
    if (online) {
        try {
            const tokenRes = await user.getIdTokenResult(Boolean(forceRefresh));
            claims = tokenRes?.claims || {};
        } catch {
            try {
                const fallbackRes = await user.getIdTokenResult(false);
                claims = fallbackRes?.claims || {};
            } catch {}
        }
    } else {
        try {
            const rawToken = user?.stsTokenManager?.accessToken;
            if (rawToken && typeof rawToken === 'string') {
                const parts = rawToken.split('.');
                if (parts.length >= 2) {
                    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
                    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
                    claims = JSON.parse(atob(padded)) || {};
                }
            }
        } catch {}
    }

    const cachedForUser = readCachedAgeVerification(user.uid);
    let docData = null;
    const hasCompleteCachedDetails = Boolean(
        cachedForUser &&
        cachedForUser.status === 'verified' &&
        (cachedForUser.birthYear || cachedForUser.verifiedAt)
    );

    // Fast-path: 0 extra Firestore reads for already-verified users with cached metadata (or anytime offline)
    if (!forceRefresh && claims?.ageVerified === true && (!online || hasCompleteCachedDetails)) {
        const fastNormalized = normalizeVerificationStatus({
            claims,
            docData: cachedForUser,
            isAnonymous: Boolean(user.isAnonymous)
        });
        writeCachedAgeVerification(fastNormalized, user.uid);
        return fastNormalized;
    }

    if (online) {
        try {
            const [db, { doc, getDoc }] = await Promise.all([getFirebaseFirestore(), loadFsMod()]);
            const snap = await withTimeout(
                getDoc(doc(db, 'users', user.uid, 'compliance', 'age')),
                3500,
                'firebase',
                { reportFailure: false }
            ).catch(() => null);
            if (snap && snap.exists()) {
                docData = snap.data() || null;
            }
        } catch {}
    }

    if (!docData) {
        if (cachedForUser && (cachedForUser.ageVerified || (cachedForUser.status && cachedForUser.status !== 'unverified'))) {
            docData = cachedForUser;
        }
    }

    const docStatusRaw = String(docData?.status || '').trim().toLowerCase();
    if (online && !forceRefresh && claims?.ageVerified !== true && (docStatusRaw === 'verified' || docStatusRaw === 'approved')) {
        try {
            const refreshedTokenRes = await user.getIdTokenResult(true);
            claims = refreshedTokenRes?.claims || claims;
        } catch {}
    }

    const normalized = normalizeVerificationStatus({
        claims,
        docData,
        isAnonymous: Boolean(user.isAnonymous)
    });

    if (normalized.status !== 'unverified' || normalized.ageVerified) {
        writeCachedAgeVerification(normalized, user.uid);
    }

    return normalized;
}

export async function refreshVerificationClaim() {
    if (!isFirebaseConfigured()) return getAgeVerificationState();
    const auth = await getFirebaseAuth().catch(() => null);
    if (auth?.currentUser) {
        await auth.currentUser.getIdToken(true).catch(() => null);
    }
    return getAgeVerificationState({ forceRefresh: false });
}

export async function getCurrentFirebaseClaims(forceRefresh = false) {
    if (!isFirebaseConfigured()) return null;
    const auth = await getFirebaseAuth().catch(() => null);
    if (!auth?.currentUser) return null;
    try {
        const tokenRes = await auth.currentUser.getIdTokenResult(Boolean(forceRefresh));
        return {
            uid: auth.currentUser.uid,
            isAnonymous: Boolean(auth.currentUser.isAnonymous),
            email: auth.currentUser.email || '',
            claims: tokenRes?.claims || {}
        };
    } catch {
        return {
            uid: auth.currentUser.uid,
            isAnonymous: Boolean(auth.currentUser.isAnonymous),
            email: auth.currentUser.email || '',
            claims: {}
        };
    }
}

export async function submitVerifyAge({
    birthMonth,
    birthYear,
    guardianConsent = false,
    guardianName = '',
    guardianEmail = '',
    isGuest = false
} = {}) {
    const auth = await getFirebaseAuth();
    const user = auth?.currentUser;
    if (!user) {
        throw Object.assign(new Error('Please sign in to verify your age.'), { code: 'unauthenticated' });
    }

    const idToken = await user.getIdToken(true).catch(() => user.getIdToken(false));
    const body = {
        birthMonth: Number(birthMonth),
        birthYear: Number(birthYear),
        isGuest: Boolean(isGuest)
    };
    if (guardianConsent) body.guardianAttestation = true;
    if (guardianName && String(guardianName).trim()) body.guardianName = String(guardianName).trim();
    if (guardianEmail && String(guardianEmail).trim()) body.guardianEmail = String(guardianEmail).trim().toLowerCase();
    const turnstileToken = await getTurnstileToken({ action: 'verify_age' });
    if (turnstileToken) body.cfTurnstileToken = turnstileToken;

    const res = await fetch('/api/compliance/verify-age', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
            'x-csrf-token': 'nodal-age-verification',
            ...(turnstileToken ? { 'x-turnstile-token': turnstileToken } : {})
        },
        body: JSON.stringify(body)
    });

    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
        if (res.status === 409) {
            await user.getIdToken(true).catch(() => null);
            const refreshed = await getAgeVerificationState({ forceRefresh: false });
            if (refreshed?.ageVerified === true) {
                writeCachedAgeVerification(refreshed);
                return { ...refreshed, alreadyVerified: true, payload };
            }
        }
        const msg = formatEmailServiceError(
            payload,
            payload?.message || payload?.error || 'Unable to verify age right now. Please try again.'
        );
        throw Object.assign(new Error(msg), {
            status: res.status,
            code: payload?.code || 'verify_age_failed',
            payload
        });
    }

    const emailWarning = payload?.emailSent === false || payload?.emailError || payload?.quotaExceeded
        ? formatEmailServiceError(payload?.emailError || payload, payload?.message || '')
        : null;

    await user.getIdToken(true).catch(() => null);
    const refreshed = await getAgeVerificationState({ forceRefresh: false });

    const merged = {
        ...refreshed,
        status: payload?.status || refreshed.status || (refreshed.ageVerified ? 'verified' : 'unverified'),
        ageBracket: payload?.ageBracket || refreshed.ageBracket || null,
        birthMonth: payload?.birthMonth ?? Number(birthMonth),
        birthYear: payload?.birthYear ?? Number(birthYear),
        guardianEmail: payload?.guardianEmail || (guardianEmail ? String(guardianEmail).trim().toLowerCase() : refreshed.guardianEmail),
        guardianName: payload?.guardianName || (guardianName ? String(guardianName).trim() : refreshed.guardianName),
        verifiedAt: payload?.verifiedAt || refreshed.verifiedAt || null,
        emailWarning,
        payload
    };
    merged.ageVerified = Boolean(payload?.ageVerified ?? (merged.status === 'verified'));

    writeCachedAgeVerification(merged);
    return merged;
}

export async function performGuestVerification({
    birthMonth,
    birthYear,
    guardianConsent = false,
    guardianName = ''
} = {}) {
    if (isAgeGateBlocked()) {
        return { blocked: true, ok: false, message: AGE_BLOCKED_MESSAGE };
    }

    const check = computeAgeFromBirthMonthYear(birthMonth, birthYear);
    if (!check.valid) {
        return { ok: false, blocked: false, message: check.error };
    }

    if (check.bracket === 'under13') {
        setAgeGateBlocked();
        return { ok: false, blocked: true, message: AGE_BLOCKED_MESSAGE };
    }

    if (check.bracket === 'minor' && !guardianConsent) {
        return {
            ok: false,
            blocked: false,
            requiresGuardianConsent: true,
            message: 'Please confirm that a parent or guardian has approved guest access.'
        };
    }

    const [auth, { signInAnonymously }] = await Promise.all([getFirebaseAuth(), loadAuthMod()]);
    let user = auth.currentUser;
    if (!user) {
        try {
            const cred = await signInAnonymously(auth);
            user = cred.user;
        } catch (err) {
            if (err?.code === 'auth/too-many-requests') {
                throw Object.assign(
                    new Error('Too many guest sign-ins from this network right now. Please wait a minute and try again, or sign in with an account.'),
                    { code: 'auth/too-many-requests' }
                );
            }
            throw err;
        }
    }

    const verification = await submitVerifyAge({
        birthMonth: check.birthMonth,
        birthYear: check.birthYear,
        guardianConsent: check.bracket === 'minor' ? Boolean(guardianConsent) : false,
        guardianName: check.bracket === 'minor' ? guardianName : '',
        isGuest: true
    });

    return { ok: true, blocked: false, verification, user, bracket: check.bracket };
}

export async function callUpgradeGuestCompliance() {
    const auth = await getFirebaseAuth().catch(() => null);
    const user = auth?.currentUser;
    if (!user || user.isAnonymous) {
        return { ok: false, skipped: true };
    }
    const idToken = await user.getIdToken(true).catch(() => user.getIdToken(false).catch(() => null));
    if (!idToken) {
        return { ok: false, skipped: true };
    }
    const res = await fetch('/api/compliance/upgrade-guest', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
            'x-csrf-token': 'nodal-age-verification'
        },
        body: JSON.stringify({})
    });
    const payload = await res.json().catch(() => ({}));
    await user.getIdToken(true).catch(() => null);
    clearCachedAgeVerification();
    return { ok: res.ok, status: res.status, payload };
}

export async function upgradeGuestWithEmail({
    email,
    password,
    displayName = '',
    username = '',
    ensureProfileDoc = null
} = {}) {
    const [auth, mod] = await Promise.all([getFirebaseAuth(), loadAuthMod()]);
    const {
        EmailAuthProvider,
        linkWithCredential,
        updateProfile,
        sendEmailVerification
    } = mod;

    const current = auth.currentUser;
    if (!current || !current.isAnonymous) {
        return { upgraded: false, previousClaim: null };
    }

    const tokenRes = await current.getIdTokenResult(false).catch(() => null);
    const previousClaim = tokenRes?.claims?.ageBracket || null;

    const credential = EmailAuthProvider.credential(email, password);
    const cred = await linkWithCredential(current, credential);

    if (displayName && displayName.trim()) {
        await updateProfile(cred.user, { displayName: displayName.trim() }).catch(() => {});
    }
    await sendEmailVerification(cred.user, {
        url: window.location.origin,
        handleCodeInApp: false
    }).catch(() => {});

    if (typeof ensureProfileDoc === 'function') {
        await ensureProfileDoc(cred.user, username).catch(() => {});
    }

    await cred.user.getIdToken(true).catch(() => null);
    // Ensure server-side compliance record/claims are downgraded if upgrading from minor_guest_consented
    await callUpgradeGuestCompliance().catch(() => null);
    return {
        upgraded: true,
        user: cred.user,
        previousClaim
    };
}

export function captureGuardianConsentFromUrl(hashOverride = null) {
    const rawHash = typeof hashOverride === 'string' ? hashOverride : (window.location.hash || '');
    const cleaned = rawHash.replace(/^#/, '');
    if (!cleaned.toLowerCase().startsWith('guardian-consent')) return null;

    const qIdx = cleaned.indexOf('?');
    if (qIdx === -1) {
        return { token: '' };
    }
    const queryStr = cleaned.slice(qIdx + 1);
    const params = new URLSearchParams(queryStr);
    const token = (params.get('token') || '').trim();

    try {
        window.history.replaceState(window.history.state, document.title, `${window.location.pathname}${window.location.search}#home`);
    } catch {}

    return { token };
}

export async function callGuardianActionApi({ token, verifyOnly = false, action = null } = {}) {
    const turnstileToken = await getTurnstileToken({
        action: verifyOnly ? 'guardian_check' : 'guardian_action'
    });
    const body = verifyOnly
        ? { token, verifyOnly: true, ...(turnstileToken ? { cfTurnstileToken: turnstileToken } : {}) }
        : { token, action, ...(turnstileToken ? { cfTurnstileToken: turnstileToken } : {}) };

    const res = await fetch('/api/compliance/guardian-action', {
        method: 'POST',
        credentials: 'omit',
        headers: {
            'Content-Type': 'application/json',
            'x-csrf-token': 'nodal-guardian-consent',
            ...(turnstileToken ? { 'x-turnstile-token': turnstileToken } : {})
        },
        body: JSON.stringify(body)
    });

    const payload = await res.json().catch(() => ({}));
    return { res, payload };
}

const GUEST_ACTIVITY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const GUEST_ACTIVITY_CONSENT_VERSION = 1;
const UNIFIED_AGE_MODAL_ID = 'nodal-unified-age-gate-modal';
const PENDING_GUARDIAN_MODAL_ID = 'nodal-pending-guardian-modal';

let unifiedGateState = {
    inFlight: false,
    onAllowed: null,
    actionType: '',
    isSignedInAccount: false
};

let pendingGuardianState = {
    inFlight: false,
    onAllowed: null,
    actionType: '',
    verification: null,
    cooldownTimer: null
};

function escapeGateHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Logs minimal, non-PII interaction records for verified anonymous guests only.
 * Fire-and-forget: never blocks UX and never runs before age verification passes.
 */
export function logVerifiedGuestAction(actionType, metadata = {}) {
    if (!actionType || !isFirebaseConfigured()) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

    (async () => {
        try {
            const auth = await getFirebaseAuth().catch(() => null);
            const user = auth?.currentUser;
            if (!user || !user.isAnonymous) return;

            const tokenRes = await user.getIdTokenResult(false).catch(() => null);
            if (tokenRes?.claims?.ageVerified !== true) return;

            const [db, fs] = await Promise.all([getFirebaseFirestore(), loadFsMod()]);
            const record = {
                actionType: String(actionType).slice(0, 64),
                timestamp: fs.serverTimestamp(),
                expiresAt: fs.Timestamp.fromMillis(Date.now() + GUEST_ACTIVITY_TTL_MS),
                consentVersion: GUEST_ACTIVITY_CONSENT_VERSION
            };
            if (metadata && typeof metadata === 'object') {
                const safeMeta = {};
                if (typeof metadata.source === 'string') safeMeta.source = metadata.source.slice(0, 32);
                if (Object.keys(safeMeta).length > 0) record.meta = safeMeta;
            }
            await fs.addDoc(fs.collection(db, 'users', user.uid, 'guestActivity'), record);
        } catch {
            // Fire-and-forget: never block user flows on guest activity log writes
        }
    })();
}

function setGateStatusBanner(el, msg, tone = 'error') {
    if (!el) return;
    if (!msg) {
        el.className = 'hidden rounded-xl px-3.5 py-2.5 text-xs leading-relaxed border';
        el.textContent = '';
        return;
    }
    const toneClass = tone === 'success'
        ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
        : tone === 'warning'
            ? 'bg-amber-500/10 border-amber-500/30 text-amber-200'
            : tone === 'neutral'
                ? 'age-consent-notice'
                : 'bg-rose-500/10 border-rose-500/30 text-rose-200';
    el.textContent = msg;
    el.className = `rounded-xl px-3.5 py-2.5 text-xs leading-relaxed border ${toneClass}`;
}

async function openGateModalElement(modal) {
    if (!modal) return;
    try {
        const { openModalWithAnimation } = await import('./modals.js');
        if (typeof openModalWithAnimation === 'function') {
            openModalWithAnimation(modal);
            return;
        }
    } catch {}
    modal.classList.remove('hidden');
}

async function closeGateModalElement(modal) {
    if (!modal) return;
    try {
        const { closeModalWithAnimation } = await import('./modals.js');
        if (typeof closeModalWithAnimation === 'function') {
            closeModalWithAnimation(modal);
            return;
        }
    } catch {}
    modal.classList.add('hidden');
}

function buildBirthMonthOptionsHtml() {
    const months = [
        'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'
    ];
    return '<option value="">Month</option>' + months
        .map((m, idx) => `<option value="${idx + 1}">${m}</option>`)
        .join('');
}

function ensurePendingGuardianModal() {
    let modal = document.getElementById(PENDING_GUARDIAN_MODAL_ID);
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = PENDING_GUARDIAN_MODAL_ID;
    modal.className = 'hidden fixed inset-0 z-[10060] flex items-end sm:items-center justify-center p-0 sm:p-4';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'nodal-pending-guardian-title');
    modal.innerHTML = `
        <div class="fixed inset-0 bg-black/70 backdrop-blur-sm"></div>
        <div class="relative w-full sm:max-w-md bg-gray-900 border border-gray-700/80 rounded-t-3xl sm:rounded-2xl shadow-2xl p-5 sm:p-6 space-y-4">
            <div class="w-10 h-1 rounded-full bg-gray-600/60 mx-auto sm:hidden"></div>
            <div class="flex items-start justify-between gap-3">
                <div>
                    <h3 id="nodal-pending-guardian-title" class="text-base sm:text-lg font-bold text-white">Waiting for Parent/Guardian Approval</h3>
                    <p class="text-xs text-gray-400 mt-1">We sent an approval link to <span id="nodal-pending-guardian-email" class="text-gray-200 font-medium">—</span>. Ask them to approve it to continue.</p>
                </div>
                <button type="button" id="nodal-pending-guardian-close-x" class="text-gray-400 hover:text-white p-1 rounded-lg" aria-label="Close">&times;</button>
            </div>
            <div id="nodal-pending-guardian-status" class="hidden rounded-xl px-3.5 py-2.5 text-xs leading-relaxed border"></div>
            <div class="flex flex-col sm:flex-row gap-2.5 pt-1">
                <button type="button" id="nodal-pending-guardian-check-btn" class="flex-1 px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold transition-colors">Check Status</button>
                <button type="button" id="nodal-pending-guardian-resend-btn" class="flex-1 px-4 py-2.5 rounded-xl bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-200 text-sm font-semibold transition-colors">Resend Email</button>
            </div>
            <button type="button" id="nodal-pending-guardian-close-btn" class="w-full px-4 py-2 rounded-xl text-xs font-medium text-gray-400 hover:text-gray-200 transition-colors">Close</button>
        </div>
    `;
    document.body.appendChild(modal);

    const closeModal = () => {
        if (!pendingGuardianState.inFlight) {
            pendingGuardianState.onAllowed = null;
            closeGateModalElement(modal);
        }
    };

    modal.querySelector('#nodal-pending-guardian-close-x').onclick = closeModal;
    modal.querySelector('#nodal-pending-guardian-close-btn').onclick = closeModal;
    modal.firstElementChild.onclick = closeModal;

    import('../bottomSheet.js').then(({ attachBottomSheetGestures }) => {
        attachBottomSheetGestures({
            modalContainer: modal,
            contentEl: modal.lastElementChild,
            backdropEl: modal.firstElementChild,
            canDismiss: () => !pendingGuardianState.inFlight,
            onClose: closeModal
        });
    }).catch(() => {});

    const statusEl = modal.querySelector('#nodal-pending-guardian-status');
    const checkBtn = modal.querySelector('#nodal-pending-guardian-check-btn');
    const resendBtn = modal.querySelector('#nodal-pending-guardian-resend-btn');

    checkBtn.onclick = async () => {
        if (pendingGuardianState.inFlight) return;
        pendingGuardianState.inFlight = true;
        checkBtn.disabled = true;
        const origLabel = checkBtn.textContent;
        checkBtn.textContent = 'Checking...';
        setGateStatusBanner(statusEl, '');
        try {
            const auth = await getFirebaseAuth().catch(() => null);
            if (auth?.currentUser) {
                await auth.currentUser.getIdToken(true).catch(() => null);
            }
            const refreshed = await getAgeVerificationState({ forceRefresh: true });
            pendingGuardianState.verification = refreshed;
            if (refreshed.ageVerified === true) {
                const cb = pendingGuardianState.onAllowed;
                const act = pendingGuardianState.actionType;
                pendingGuardianState.onAllowed = null;
                await closeGateModalElement(modal);
                logVerifiedGuestAction(act);
                if (typeof cb === 'function') await cb();
            } else {
                setGateStatusBanner(statusEl, 'Still waiting for parent/guardian approval. Please try again after they click the link.', 'neutral');
            }
        } catch (err) {
            setGateStatusBanner(statusEl, err?.message || 'Unable to check status right now.', 'error');
        } finally {
            pendingGuardianState.inFlight = false;
            checkBtn.disabled = false;
            checkBtn.textContent = origLabel;
        }
    };

    resendBtn.onclick = async () => {
        if (pendingGuardianState.inFlight) return;
        const v = pendingGuardianState.verification || {};
        if (!v.birthMonth || !v.birthYear || !v.guardianEmail) {
            setGateStatusBanner(statusEl, 'Open Account Settings to update or resend your parent/guardian approval email.', 'warning');
            return;
        }
        pendingGuardianState.inFlight = true;
        resendBtn.disabled = true;
        const origLabel = resendBtn.textContent;
        resendBtn.textContent = 'Sending...';
        setGateStatusBanner(statusEl, '');
        try {
            await submitVerifyAge({
                birthMonth: v.birthMonth,
                birthYear: v.birthYear,
                guardianEmail: v.guardianEmail,
                guardianName: v.guardianName || '',
                isGuest: false
            });
            setGateStatusBanner(statusEl, 'Approval email resent. Ask your parent or guardian to check their inbox.', 'success');
            let left = GUARDIAN_RESEND_COOLDOWN_SECONDS;
            clearInterval(pendingGuardianState.cooldownTimer);
            resendBtn.textContent = `Resend (${left}s)`;
            pendingGuardianState.cooldownTimer = setInterval(() => {
                left -= 1;
                if (left <= 0) {
                    clearInterval(pendingGuardianState.cooldownTimer);
                    pendingGuardianState.cooldownTimer = null;
                    resendBtn.disabled = false;
                    resendBtn.textContent = origLabel;
                } else {
                    resendBtn.textContent = `Resend (${left}s)`;
                }
            }, 1000);
        } catch (err) {
            setGateStatusBanner(statusEl, err?.message || 'Could not resend approval email right now.', 'error');
            resendBtn.disabled = false;
            resendBtn.textContent = origLabel;
        } finally {
            pendingGuardianState.inFlight = false;
        }
    };

    return modal;
}

function ensureUnifiedAgeGateModal() {
    let modal = document.getElementById(UNIFIED_AGE_MODAL_ID);
    if (modal) return modal;

    const currentYear = new Date().getFullYear();
    modal = document.createElement('div');
    modal.id = UNIFIED_AGE_MODAL_ID;
    modal.className = 'hidden fixed inset-0 z-[10060] flex items-end sm:items-center justify-center p-0 sm:p-4';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'nodal-unified-age-title');
    modal.innerHTML = `
        <div class="fixed inset-0 bg-black/70 backdrop-blur-sm"></div>
        <div class="relative w-full sm:max-w-md bg-gray-900 border border-gray-700/80 rounded-t-3xl sm:rounded-2xl shadow-2xl p-5 sm:p-6 space-y-4">
            <div class="w-10 h-1 rounded-full bg-gray-600/60 mx-auto sm:hidden"></div>
            <div class="flex items-start justify-between gap-3">
                <div>
                    <h3 id="nodal-unified-age-title" class="text-base sm:text-lg font-bold text-white">Verify Your Age</h3>
                    <p id="nodal-unified-age-prompt" class="text-xs text-gray-400 mt-1">${escapeGateHtml(NEUTRAL_AGE_GATE_PROMPT)}</p>
                </div>
                <button type="button" id="nodal-unified-age-close-x" class="text-gray-400 hover:text-white p-1 rounded-lg" aria-label="Close">&times;</button>
            </div>
            <form id="nodal-unified-age-form" class="space-y-3.5" novalidate>
                <div id="nodal-unified-age-inputs" class="space-y-3">
                    <div class="grid grid-cols-2 gap-3">
                        <label class="block space-y-1">
                            <span class="text-[11px] font-medium text-gray-300">Birth Month</span>
                            <select id="nodal-unified-birth-month" class="w-full px-3 py-2.5 rounded-xl bg-gray-800 border border-gray-700 text-sm text-white focus:outline-none focus:border-blue-500">
                                ${buildBirthMonthOptionsHtml()}
                            </select>
                        </label>
                        <label class="block space-y-1">
                            <span class="text-[11px] font-medium text-gray-300">Birth Year</span>
                            <input id="nodal-unified-birth-year" type="number" inputmode="numeric" min="1900" max="${currentYear}" placeholder="YYYY" class="w-full px-3 py-2.5 rounded-xl bg-gray-800 border border-gray-700 text-sm text-white focus:outline-none focus:border-blue-500">
                        </label>
                    </div>
                    <div id="nodal-unified-minor-guest" class="hidden space-y-2.5 rounded-xl bg-gray-800/70 border border-gray-700/70 p-3">
                        <label class="flex items-start gap-2.5 text-xs text-gray-200 cursor-pointer">
                            <input id="nodal-unified-guardian-cb" type="checkbox" class="mt-0.5 rounded border-gray-600 bg-gray-900 text-blue-500 focus:ring-blue-500">
                            <span>I confirm that a parent or legal guardian has approved my guest session.</span>
                        </label>
                        <div class="space-y-1">
                            <label for="nodal-unified-guardian-name-guest" class="block text-[11px] font-medium text-gray-300">Parent / Guardian Name (Optional)</label>
                            <input id="nodal-unified-guardian-name-guest" type="text" maxlength="80" placeholder="Optional" class="w-full px-3 py-2 rounded-lg bg-gray-900 border border-gray-700 text-xs text-white focus:outline-none focus:border-blue-500">
                        </div>
                    </div>
                    <div id="nodal-unified-minor-account" class="hidden space-y-2.5 rounded-xl bg-gray-800/70 border border-gray-700/70 p-3">
                        <p class="text-[11px] text-gray-300">Accounts for users aged 13–17 require parent/guardian email approval.</p>
                        <div class="space-y-1">
                            <label for="nodal-unified-guardian-name-acct" class="block text-[11px] font-medium text-gray-300">Parent / Guardian Name (Optional)</label>
                            <input id="nodal-unified-guardian-name-acct" type="text" maxlength="80" placeholder="Optional" class="w-full px-3 py-2 rounded-lg bg-gray-900 border border-gray-700 text-xs text-white focus:outline-none focus:border-blue-500">
                        </div>
                        <div class="space-y-1">
                            <label for="nodal-unified-guardian-email" class="block text-[11px] font-medium text-gray-300">Parent / Guardian Email Address</label>
                            <input id="nodal-unified-guardian-email" type="email" autocomplete="email" maxlength="160" placeholder="parent@example.com" class="w-full px-3 py-2 rounded-lg bg-gray-900 border border-gray-700 text-xs text-white focus:outline-none focus:border-blue-500">
                        </div>
                    </div>
                </div>
                <div id="nodal-unified-age-status" class="hidden rounded-xl px-3.5 py-2.5 text-xs leading-relaxed border"></div>
                <div class="flex items-center justify-end gap-2.5 pt-1">
                    <button type="button" id="nodal-unified-age-cancel-btn" class="px-4 py-2.5 rounded-xl text-xs font-semibold text-gray-400 hover:text-gray-200 transition-colors">Cancel</button>
                    <button type="submit" id="nodal-unified-age-submit-btn" class="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold transition-colors">Continue</button>
                </div>
            </form>
        </div>
    `;
    document.body.appendChild(modal);

    const closeModal = () => {
        if (!unifiedGateState.inFlight) {
            unifiedGateState.onAllowed = null;
            closeGateModalElement(modal);
        }
    };

    modal.querySelector('#nodal-unified-age-close-x').onclick = closeModal;
    modal.querySelector('#nodal-unified-age-cancel-btn').onclick = closeModal;
    modal.firstElementChild.onclick = closeModal;

    import('../bottomSheet.js').then(({ attachBottomSheetGestures }) => {
        attachBottomSheetGestures({
            modalContainer: modal,
            contentEl: modal.lastElementChild,
            backdropEl: modal.firstElementChild,
            canDismiss: () => !unifiedGateState.inFlight,
            onClose: closeModal
        });
    }).catch(() => {});

    const form = modal.querySelector('#nodal-unified-age-form');
    const promptEl = modal.querySelector('#nodal-unified-age-prompt');
    const inputsEl = modal.querySelector('#nodal-unified-age-inputs');
    const monthEl = modal.querySelector('#nodal-unified-birth-month');
    const yearEl = modal.querySelector('#nodal-unified-birth-year');
    const minorGuestEl = modal.querySelector('#nodal-unified-minor-guest');
    const minorAcctEl = modal.querySelector('#nodal-unified-minor-account');
    const guardianCb = modal.querySelector('#nodal-unified-guardian-cb');
    const guardianNameGuest = modal.querySelector('#nodal-unified-guardian-name-guest');
    const guardianNameAcct = modal.querySelector('#nodal-unified-guardian-name-acct');
    const guardianEmailEl = modal.querySelector('#nodal-unified-guardian-email');
    const statusEl = modal.querySelector('#nodal-unified-age-status');
    const submitBtn = modal.querySelector('#nodal-unified-age-submit-btn');

    const syncMinorFields = () => {
        const m = String(monthEl?.value || '').trim();
        const y = String(yearEl?.value || '').trim();
        if (!m || y.length !== 4) {
            minorGuestEl.classList.add('hidden');
            minorAcctEl.classList.add('hidden');
            return;
        }
        const check = computeAgeFromBirthMonthYear(m, y);
        const isMinor = check.valid && check.bracket === 'minor';
        minorGuestEl.classList.toggle('hidden', !isMinor || unifiedGateState.isSignedInAccount);
        minorAcctEl.classList.toggle('hidden', !isMinor || !unifiedGateState.isSignedInAccount);
    };

    monthEl.addEventListener('change', syncMinorFields);
    yearEl.addEventListener('input', syncMinorFields);

    form.onsubmit = async (e) => {
        e.preventDefault();
        if (unifiedGateState.inFlight) return;
        setGateStatusBanner(statusEl, '');

        if (isAgeGateBlocked()) {
            promptEl.classList.add('hidden');
            inputsEl.classList.add('hidden');
            submitBtn.classList.add('hidden');
            setGateStatusBanner(statusEl, AGE_BLOCKED_MESSAGE, 'neutral');
            return;
        }

        const check = computeAgeFromBirthMonthYear(monthEl.value, yearEl.value);
        if (!check.valid) {
            setGateStatusBanner(statusEl, check.error, 'warning');
            return;
        }
        if (check.bracket === 'under13') {
            setAgeGateBlocked();
            promptEl.classList.add('hidden');
            inputsEl.classList.add('hidden');
            submitBtn.classList.add('hidden');
            setGateStatusBanner(statusEl, AGE_BLOCKED_MESSAGE, 'neutral');
            return;
        }

        syncMinorFields();

        if (!unifiedGateState.isSignedInAccount && check.bracket === 'minor' && !guardianCb.checked) {
            setGateStatusBanner(statusEl, 'Please confirm that a parent or guardian has approved guest access.', 'warning');
            return;
        }
        if (unifiedGateState.isSignedInAccount && check.bracket === 'minor' && !isValidEmail(guardianEmailEl.value)) {
            setGateStatusBanner(statusEl, 'Please enter a valid parent or guardian email address.', 'warning');
            return;
        }

        unifiedGateState.inFlight = true;
        submitBtn.disabled = true;
        const origLabel = submitBtn.textContent;
        submitBtn.textContent = 'Verifying...';
        try {
            if (!unifiedGateState.isSignedInAccount) {
                const res = await performGuestVerification({
                    birthMonth: check.birthMonth,
                    birthYear: check.birthYear,
                    guardianConsent: check.bracket === 'minor' ? Boolean(guardianCb.checked) : false,
                    guardianName: check.bracket === 'minor' ? guardianNameGuest.value.trim() : ''
                });
                if (res.blocked) {
                    promptEl.classList.add('hidden');
                    inputsEl.classList.add('hidden');
                    submitBtn.classList.add('hidden');
                    setGateStatusBanner(statusEl, res.message || AGE_BLOCKED_MESSAGE, 'neutral');
                    return;
                }
                if (!res.ok) {
                    setGateStatusBanner(statusEl, res.message || 'Unable to verify right now.', 'warning');
                    return;
                }
                try { sessionStorage.setItem('nodal_guest_session', 'true'); } catch {}
                const cb = unifiedGateState.onAllowed;
                const act = unifiedGateState.actionType;
                unifiedGateState.onAllowed = null;
                await closeGateModalElement(modal);
                logVerifiedGuestAction(act);
                if (typeof cb === 'function') await cb();
            } else {
                const merged = await submitVerifyAge({
                    birthMonth: check.birthMonth,
                    birthYear: check.birthYear,
                    guardianName: check.bracket === 'minor' ? guardianNameAcct.value.trim() : '',
                    guardianEmail: check.bracket === 'minor' ? guardianEmailEl.value.trim() : '',
                    isGuest: false
                });
                const cb = unifiedGateState.onAllowed;
                const act = unifiedGateState.actionType;
                unifiedGateState.onAllowed = null;
                await closeGateModalElement(modal);
                if (merged.ageVerified === true) {
                    if (typeof cb === 'function') await cb();
                } else if (merged.status === 'pending_guardian') {
                    openPendingGuardianModal(merged, act, cb);
                }
            }
        } catch (err) {
            setGateStatusBanner(statusEl, err?.message || 'Unable to verify age right now. Please try again.', 'error');
        } finally {
            unifiedGateState.inFlight = false;
            submitBtn.disabled = false;
            submitBtn.textContent = origLabel;
        }
    };

    return modal;
}

export function openPendingGuardianModal(verification, actionType, onAllowed) {
    const modal = ensurePendingGuardianModal();
    pendingGuardianState.verification = verification || null;
    pendingGuardianState.actionType = actionType || '';
    pendingGuardianState.onAllowed = onAllowed || null;
    const emailEl = modal.querySelector('#nodal-pending-guardian-email');
    const statusEl = modal.querySelector('#nodal-pending-guardian-status');
    if (emailEl) emailEl.textContent = verification?.guardianEmail || 'your parent/guardian';
    setGateStatusBanner(statusEl, '');
    openGateModalElement(modal);
}

function openUnifiedAgeGateModal({ isSignedInAccount = false, actionType = '', onAllowed = null } = {}) {
    const modal = ensureUnifiedAgeGateModal();
    unifiedGateState.isSignedInAccount = Boolean(isSignedInAccount);
    unifiedGateState.actionType = actionType || '';
    unifiedGateState.onAllowed = onAllowed || null;

    const promptEl = modal.querySelector('#nodal-unified-age-prompt');
    const inputsEl = modal.querySelector('#nodal-unified-age-inputs');
    const submitBtn = modal.querySelector('#nodal-unified-age-submit-btn');
    const statusEl = modal.querySelector('#nodal-unified-age-status');
    const monthEl = modal.querySelector('#nodal-unified-birth-month');
    const yearEl = modal.querySelector('#nodal-unified-birth-year');
    const minorGuestEl = modal.querySelector('#nodal-unified-minor-guest');
    const minorAcctEl = modal.querySelector('#nodal-unified-minor-account');
    const guardianCb = modal.querySelector('#nodal-unified-guardian-cb');
    const guardianNameGuest = modal.querySelector('#nodal-unified-guardian-name-guest');
    const guardianNameAcct = modal.querySelector('#nodal-unified-guardian-name-acct');
    const guardianEmailEl = modal.querySelector('#nodal-unified-guardian-email');

    if (monthEl) monthEl.value = '';
    if (yearEl) yearEl.value = '';
    if (guardianCb) guardianCb.checked = false;
    if (guardianNameGuest) guardianNameGuest.value = '';
    if (guardianNameAcct) guardianNameAcct.value = '';
    if (guardianEmailEl) guardianEmailEl.value = '';
    if (minorGuestEl) minorGuestEl.classList.add('hidden');
    if (minorAcctEl) minorAcctEl.classList.add('hidden');

    if (isAgeGateBlocked()) {
        if (promptEl) promptEl.classList.add('hidden');
        if (inputsEl) inputsEl.classList.add('hidden');
        if (submitBtn) submitBtn.classList.add('hidden');
        setGateStatusBanner(statusEl, AGE_BLOCKED_MESSAGE, 'neutral');
    } else {
        if (promptEl) promptEl.classList.remove('hidden');
        if (inputsEl) inputsEl.classList.remove('hidden');
        if (submitBtn) {
            submitBtn.classList.remove('hidden');
            submitBtn.disabled = false;
        }
        setGateStatusBanner(statusEl, '');
    }

    openGateModalElement(modal);
}

/**
 * Unified age-verification gate across all 6 protected flows.
 * Returns true if the user was already verified and onAllowed() was executed immediately.
 */
export async function requireAgeVerification(actionType, onAllowed, { forcePrompt = false } = {}) {
    if (!isFirebaseConfigured()) {
        if (typeof onAllowed === 'function') await onAllowed();
        return true;
    }

    const verification = await getAgeVerificationState({ forceRefresh: Boolean(forcePrompt) });
    if (!forcePrompt && verification.ageVerified === true) {
        logVerifiedGuestAction(actionType);
        if (typeof onAllowed === 'function') await onAllowed();
        return true;
    }

    if (verification.status === 'pending_guardian') {
        openPendingGuardianModal(verification, actionType, onAllowed);
        return false;
    }

    const auth = await getFirebaseAuth().catch(() => null);
    const user = auth?.currentUser || null;
    const isSignedInAccount = Boolean(user && !user.isAnonymous);
    openUnifiedAgeGateModal({ isSignedInAccount, actionType, onAllowed });
    return false;
}

/**
 * Routes 403 AGE_VERIFICATION_REQUIRED Worker API responses into the unified modal.
 */
export async function handleAgeVerificationRequiredResponse(actionType, onAllowed) {
    return requireAgeVerification(actionType, onAllowed, { forcePrompt: true });
}
