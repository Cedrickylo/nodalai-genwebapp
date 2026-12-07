// scripts/cloudStorage.js
// Unified cloud storage router delegating reads/writes to the active provider adapter.

import { state } from './state.js';
import { getActiveAuthProvider } from './authProvider.js';
import { puterAdapter } from './adapters/puterAdapter.js';
import { firebaseAdapter } from './adapters/firebaseAdapter.js';

export function getActiveStorageAdapter() {
    const provider = getActiveAuthProvider();
    if (provider === 'firebase') return firebaseAdapter;
    if (provider === 'puter') return puterAdapter;
    return null;
}

export function isCloudSyncAvailable() {
    return Boolean(getActiveStorageAdapter());
}

function getUid() {
    return state.currentUser?.uid || null;
}

export async function loadUserLibrary() {
    const adapter = getActiveStorageAdapter();
    if (!adapter) return {};
    return adapter.loadUserLibrary(getUid());
}

export async function saveQuiz(quizId, quizData) {
    const adapter = getActiveStorageAdapter();
    if (!adapter) return false;
    return adapter.saveQuiz(getUid(), quizId, quizData);
}

export async function deleteQuiz(quizId, options = {}) {
    const adapter = getActiveStorageAdapter();
    if (!adapter) return false;
    return adapter.deleteQuiz(getUid(), quizId, options);
}

export async function saveTakes(quizId, takesArray) {
    const adapter = getActiveStorageAdapter();
    if (!adapter || typeof adapter.saveTakes !== 'function') return false;
    return adapter.saveTakes(getUid(), quizId, takesArray);
}

export async function deleteTakes(options = {}) {
    const adapter = getActiveStorageAdapter();
    if (!adapter || typeof adapter.deleteTakes !== 'function') return false;
    return adapter.deleteTakes(getUid(), options);
}

export async function deleteLiveReports(options = {}) {
    const adapter = getActiveStorageAdapter();
    if (!adapter || typeof adapter.deleteLiveReports !== 'function') return false;
    return adapter.deleteLiveReports(getUid(), options);
}

export async function deleteLiveJoinedRecords(options = {}) {
    const adapter = getActiveStorageAdapter();
    if (!adapter || typeof adapter.deleteLiveJoinedRecords !== 'function') return false;
    return adapter.deleteLiveJoinedRecords(getUid(), options);
}

export async function loadMeta(docName) {
    const adapter = getActiveStorageAdapter();
    if (!adapter || typeof adapter.loadMeta !== 'function') return null;
    return adapter.loadMeta(getUid(), docName);
}

export async function saveMeta(docName, data) {
    const adapter = getActiveStorageAdapter();
    if (!adapter || typeof adapter.saveMeta !== 'function') return false;
    return adapter.saveMeta(getUid(), docName, data);
}

export async function deleteRemoteAccountData() {
    const adapter = getActiveStorageAdapter();
    if (!adapter || typeof adapter.deleteRemoteAccountData !== 'function') return false;
    await adapter.deleteRemoteAccountData(getUid());
    return true;
}
