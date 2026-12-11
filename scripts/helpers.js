export function safeJsonParse(raw, fallback = null) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

export function getStorageItem(key, fallback = null) {
  try {
    const val = localStorage.getItem(key);
    return val !== null ? val : fallback;
  } catch (_) {
    return fallback;
  }
}

export function setStorageItem(key, value) {
  try {
    localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
    return true;
  } catch (_) {
    return false;
  }
}

export function removeStorageItem(key) {
  try {
    localStorage.removeItem(key);
  } catch (_) {}
}

export function showStatusToast(message, isError = false) {
  const banner = document.getElementById('migrationError');
  const log = document.getElementById('autoSyncStatus');
  if (isError && banner) {
    banner.textContent = message;
    banner.style.display = 'block';
  } else if (log) {
    log.textContent = message;
  }
}