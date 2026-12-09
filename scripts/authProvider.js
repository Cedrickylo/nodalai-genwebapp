// scripts/authProvider.js
// Unified auth facade managing Firebase and Guest sessions,
// plus conditional feature gates (e.g., requiring Nodal Account for Live Multiplayer).

import { state } from './state.js';
import { isFirebaseConfigured } from './firebaseConfig.js';
import { firebaseAdapter } from './adapters/firebaseAdapter.js';

/**
 * Resolves the currently active auth provider:
 * 'firebase' | 'guest'
 */
export function getActiveAuthProvider() {
    if (isFirebaseConfigured() && firebaseAdapter.isSignedIn()) {
        return 'firebase';
    }
    if (state.authProvider === 'firebase' && firebaseAdapter.isSignedIn()) {
        return 'firebase';
    }
    return 'guest';
}

export async function syncActiveProviderState() {
    const provider = getActiveAuthProvider();
    state.authProvider = provider;
    if (provider === 'firebase') {
        state.currentUser = await firebaseAdapter.getCurrentUser();
    } else {
        state.currentUser = null;
    }
    return { provider: state.authProvider, user: state.currentUser };
}

export function isAnyCloudAccountSignedIn() {
    return getActiveAuthProvider() !== 'guest';
}

export async function getCurrentUser() {
    const provider = getActiveAuthProvider();
    if (provider === 'firebase') return firebaseAdapter.getCurrentUser();
    return null;
}

export async function getAuthIdToken(forceRefresh = false) {
    if (getActiveAuthProvider() !== 'firebase') return null;
    return firebaseAdapter.getIdToken(forceRefresh);
}

export async function signOutActiveProvider() {
    const provider = getActiveAuthProvider();
    if (provider === 'firebase') {
        await firebaseAdapter.signOut();
    }
    state.authProvider = 'guest';
    state.currentUser = null;
}

/**
 * Conditional access gate for Firebase-only capabilities (Live Multiplayer, Subscriptions).
 * @param {'live_multiplayer_host'|'live_multiplayer_join'|'subscriptions'} featureKey
 */
export function checkFeatureAccess(featureKey) {
    const provider = getActiveAuthProvider();

    if (featureKey === 'live_multiplayer_host' || featureKey === 'subscriptions') {
        if (provider === 'firebase') {
            return { allowed: true, reason: 'ok' };
        }
        return {
            allowed: false,
            reason: 'auth_required',
            feature: featureKey,
            title: 'Sign In Required',
            message: 'Sign in with a Nodal Account to use this feature.',
            primaryAction: 'open_firebase_signin'
        };
    }

    if (featureKey === 'live_multiplayer_join') {
        if (provider === 'firebase') {
            return { allowed: true, reason: 'ok' };
        }
        // Signed-out classroom guests join via Firebase Anonymous Auth
        return { allowed: true, reason: 'anonymous_guest' };
    }

    return { allowed: true, reason: 'ok' };
}
