// scripts/authProvider.js
// Unified auth facade managing Firebase, transitional Puter, and Guest sessions,
// plus conditional feature gates (e.g., requiring Firebase migration for Live Multiplayer).

import { state, TRANSITION_CONFIG } from './state.js';
import { isFirebaseConfigured } from './firebaseConfig.js';
import { puterAdapter } from './adapters/puterAdapter.js';
import { firebaseAdapter } from './adapters/firebaseAdapter.js';

/**
 * Resolves the currently active auth provider:
 * 'firebase' | 'puter' | 'guest'
 */
export function getActiveAuthProvider() {
    if (isFirebaseConfigured() && firebaseAdapter.isSignedIn()) {
        return 'firebase';
    }
    if (
        TRANSITION_CONFIG.mode !== 'deprecated' &&
        TRANSITION_CONFIG.allowLegacyPuterLogin &&
        puterAdapter.isSignedIn()
    ) {
        return 'puter';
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
    } else if (provider === 'puter') {
        state.currentUser = await puterAdapter.getCurrentUser();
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
    if (provider === 'puter') return puterAdapter.getCurrentUser();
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
    } else if (provider === 'puter') {
        await puterAdapter.signOut();
    }
    state.authProvider = 'guest';
    state.currentUser = null;
}

/**
 * Conditional access gate for Firebase-only capabilities (Live Multiplayer, Subscriptions).
 * Blocks legacy Puter accounts cleanly and directs them to the Stage 2 Migration Wizard.
 * @param {'live_multiplayer_host'|'live_multiplayer_join'|'subscriptions'} featureKey
 */
export function checkFeatureAccess(featureKey) {
    const provider = getActiveAuthProvider();

    if (featureKey === 'live_multiplayer_host' || featureKey === 'subscriptions') {
        if (provider === 'firebase') {
            return { allowed: true, reason: 'ok' };
        }
        if (provider === 'puter') {
            const label = featureKey === 'subscriptions' ? 'Subscriptions' : 'Live Multiplayer';
            return {
                allowed: false,
                reason: 'migration_required',
                feature: featureKey,
                title: `Upgrade Your Account for ${label}`,
                message: `${label} runs on Nodal AI's new Firebase platform. Legacy Puter accounts cannot access this feature directly—migrate your quizzes and stats in one click with zero data loss.`,
                primaryAction: 'open_migration_wizard'
            };
        }
        return {
            allowed: false,
            reason: 'auth_required',
            feature: featureKey,
            title: 'Sign In Required',
            message: 'Sign in with a Nodal (Firebase) account to use this feature.',
            primaryAction: 'open_firebase_signin'
        };
    }

    if (featureKey === 'live_multiplayer_join') {
        if (provider === 'firebase') {
            return { allowed: true, reason: 'ok' };
        }
        if (provider === 'puter' && !TRANSITION_CONFIG.allowLiveMultiplayerForPuter) {
            return {
                allowed: false,
                reason: 'migration_required',
                feature: featureKey,
                title: 'Transition Account Required for Live Multiplayer',
                message: 'Live Multiplayer is powered by our new Firebase backend. Transition your legacy Puter account to Firebase to join live sessions under your profile.',
                primaryAction: 'open_migration_wizard'
            };
        }
        // Signed-out classroom guests join via Firebase Anonymous Auth in Stage 3
        return { allowed: true, reason: 'anonymous_guest' };
    }

    return { allowed: true, reason: 'ok' };
}
