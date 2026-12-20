/**
 * Nodal AI — Two-Axis Appearance Manager (Display Mode × Workspace Theme)
 *
 * Axis 1 — Display Mode (`data-mode`, `localStorage: nodal_color_mode`):
 *   - 'system' (default, stored as absent key) — follows OS/browser `prefers-color-scheme`
 *   - 'light'  — explicit light mode override
 *   - 'dark'   — explicit dark mode override
 *
 * Axis 2 — Workspace Theme (`data-theme`, `localStorage: nodal_theme_preset`):
 *   - 'modern'   (default) — Modern Light / Modern Dark
 *   - 'matcha'   — Matcha Desk (21st.dev Sage Garden, dual-mode)
 *   - 'sienna'   — Sienna Paper (21st.dev Vintage Paper, dual-mode)
 *   - 'iris'     — Iris Studio (21st.dev Violet Dusk Linen, dual-mode)
 *   - 'notebook' — Notebook (21st.dev Notebook — Ruled Study Sketchbook, dual-mode)
 *   - 'arcade'   — Retro Arcade (21st.dev Retro Arcade — Solarized 3D Keycap Console, dual-mode)
 *   - 'clay'     — Clay Soft (21st.dev Claymorphism — Sculpted 3D Tactile Soft UI, dual-mode)
 *   - 'seaglass' — Sea Glass (21st.dev Sea Glass — Frosted Translucent Glassmorphism, dual-mode)
 */

import { isStorageCacheAllowed } from './deviceAndSw.js';
import { syncSlidingTabIndicator, isReducedMotionPreferred } from './uiMotion.js';

export const COLOR_MODE_STORAGE_KEY = 'nodal_color_mode';
export const THEME_PRESET_STORAGE_KEY = 'nodal_theme_preset';

export const VALID_COLOR_MODES = Object.freeze(['system', 'light', 'dark']);
export const VALID_THEME_PRESETS = Object.freeze([
    'modern',
    'matcha',
    'sienna',
    'iris',
    'notebook',
    'arcade',
    'clay',
    'seaglass'
]);

export const THEME_CANVAS_COLORS = Object.freeze({
    modern:   { light: '#f6f7f9', dark: '#0f1115' },
    matcha:   { light: '#f7f6f2', dark: '#0f1411' },
    sienna:   { light: '#f5f1e6', dark: '#241e1a' },
    iris:     { light: '#f6f6fe', dark: '#0c0b14' },
    notebook: { light: '#f9f9f6', dark: '#252422' },
    arcade:   { light: '#fdf6e3', dark: '#002b36' },
    clay:     { light: '#e7e5e4', dark: '#1e1b18' },
    seaglass: { light: '#f2f7f7', dark: '#10171b' }
});

const THEME_FONT_STYLESHEETS = Object.freeze({
    notebook: 'https://fonts.googleapis.com/css2?family=Architects+Daughter&family=Fira+Code:wght@400;500;600&display=swap',
    arcade: 'https://fonts.googleapis.com/css2?family=Outfit:wght@500;600;700;800&family=Space+Mono:wght@400;700&display=swap',
    seaglass: 'https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&family=Tomorrow:wght@500;600;700&display=swap'
});

function ensureThemeFontsLoaded(theme) {
    if (typeof document === 'undefined' || !document.head) return;
    const href = THEME_FONT_STYLESHEETS[theme];
    if (!href) return;
    if (document.head.querySelector(`link[data-theme-font="${theme}"]`)) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.dataset.themeFont = theme;
    document.head.appendChild(link);
}

let currentMode = 'system';
let currentTheme = 'modern';
let isInitialized = false;
let themeTransitionTimer = null;
let activeViewTransition = null;

function triggerFallbackThemeTransition() {
    if (typeof document === 'undefined' || !document.documentElement) return;
    if (isReducedMotionPreferred()) return;
    const root = document.documentElement;
    if (themeTransitionTimer) {
        clearTimeout(themeTransitionTimer);
        themeTransitionTimer = null;
    }
    root.classList.add('theme-transitioning');
    themeTransitionTimer = setTimeout(() => {
        root.classList.remove('theme-transitioning');
        themeTransitionTimer = null;
    }, 170);
}

function getOsPrefersDark() {
    try {
        return typeof window !== 'undefined'
            && typeof window.matchMedia === 'function'
            && window.matchMedia('(prefers-color-scheme: dark)').matches;
    } catch {
        return true;
    }
}

export function normalizeColorMode(value) {
    if (value === 'light' || value === 'dark' || value === 'system') return value;
    return 'system';
}

export function normalizeThemePreset(value) {
    if (typeof value === 'string' && VALID_THEME_PRESETS.includes(value)) return value;
    return 'modern';
}

export function resolveColorMode(mode) {
    if (mode === 'light' || mode === 'dark') return mode;
    return getOsPrefersDark() ? 'dark' : 'light';
}

function readStoredAppearance() {
    let mode = 'system';
    let theme = 'modern';
    try {
        const storedMode = localStorage.getItem(COLOR_MODE_STORAGE_KEY);
        const storedTheme = localStorage.getItem(THEME_PRESET_STORAGE_KEY);

        if (storedMode === 'light' || storedMode === 'dark') {
            mode = storedMode;
        } else if (!storedMode) {
            // One-time graceful fallback for legacy single-axis keys
            const legacy = localStorage.getItem('nodal_theme')
                || localStorage.getItem('nodal-theme')
                || localStorage.getItem('theme');
            if (legacy === 'paper' || legacy === 'light') {
                mode = 'light';
            } else if (legacy === 'classic' || legacy === 'editorial' || legacy === 'studio' || legacy === 'dark') {
                mode = 'dark';
            }
        }

        if (storedTheme && VALID_THEME_PRESETS.includes(storedTheme)) {
            theme = storedTheme;
        }
    } catch {
        // Storage blocked — fall back safely to system + modern
    }
    return { mode, theme };
}

function persistAppearance(mode, theme) {
    if (!isStorageCacheAllowed()) return;
    try {
        if (mode === 'system') {
            localStorage.removeItem(COLOR_MODE_STORAGE_KEY);
        } else {
            localStorage.setItem(COLOR_MODE_STORAGE_KEY, mode);
        }
        localStorage.setItem(THEME_PRESET_STORAGE_KEY, theme);
        // Clean up legacy single-axis keys once new keys are persisted
        localStorage.removeItem('nodal_theme');
        localStorage.removeItem('nodal-theme');
    } catch {
        // Ignore quota / blocked-storage errors; UI state still applies live
    }
}

function updateHeadMeta(mode, resolvedMode, theme) {
    if (typeof document === 'undefined') return;

    let colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');
    if (!colorSchemeMeta && document.head) {
        colorSchemeMeta = document.createElement('meta');
        colorSchemeMeta.name = 'color-scheme';
        document.head.prepend(colorSchemeMeta);
    }
    if (colorSchemeMeta) {
        colorSchemeMeta.content = mode === 'system' ? 'light dark' : mode;
    }

    const canvasHex = THEME_CANVAS_COLORS[theme]?.[resolvedMode] || THEME_CANVAS_COLORS.modern[resolvedMode];
    let themeColorMeta = document.querySelector('meta[name="theme-color"]');
    if (!themeColorMeta && document.head) {
        themeColorMeta = document.createElement('meta');
        themeColorMeta.name = 'theme-color';
        document.head.appendChild(themeColorMeta);
    }
    if (themeColorMeta) {
        themeColorMeta.content = canvasHex;
    }
}

export function getThemeState() {
    const resolvedMode = resolveColorMode(currentMode);
    return {
        mode: currentMode,
        resolvedMode,
        theme: currentTheme,
        osMode: getOsPrefersDark() ? 'dark' : 'light'
    };
}

export function syncThemeControlsUi() {
    if (typeof document === 'undefined') return;
    const { mode, resolvedMode, theme, osMode } = getThemeState();
    const osLabel = osMode === 'dark' ? 'Dark' : 'Light';

    document.querySelectorAll('[data-appearance-mode-option]').forEach((btn) => {
        const opt = btn.getAttribute('data-appearance-mode-option');
        const active = opt === mode;
        btn.setAttribute('aria-checked', active ? 'true' : 'false');
        btn.setAttribute('tabindex', active ? '0' : '-1');
        btn.classList.toggle('is-active', active);
    });

    document.querySelectorAll('[data-appearance-system-badge]').forEach((el) => {
        el.textContent = osLabel;
    });

    document.querySelectorAll('[data-appearance-theme-option]').forEach((btn) => {
        const opt = btn.getAttribute('data-appearance-theme-option');
        const active = opt === theme;
        btn.setAttribute('aria-checked', active ? 'true' : 'false');
        btn.setAttribute('tabindex', active ? '0' : '-1');
        btn.classList.toggle('is-active', active);
    });

    document.querySelectorAll('[data-appearance-mode-group]').forEach((group) => {
        const activeBtn = group.querySelector('[data-appearance-mode-option].is-active');
        if (activeBtn && activeBtn.offsetWidth > 0) {
            group.dataset.slidingTabs = 'true';
            syncSlidingTabIndicator(group, activeBtn, { mode: 'pill' });
        }
    });

    document.querySelectorAll('[data-appearance-summary]').forEach((el) => {
        const themeNames = {
            modern: 'Modern',
            matcha: 'Matcha Desk',
            sienna: 'Sienna Paper',
            iris: 'Iris Studio',
            notebook: 'Notebook',
            arcade: 'Retro Arcade',
            clay: 'Clay Soft',
            seaglass: 'Sea Glass'
        };
        const modeDesc = mode === 'system'
            ? `System (${osLabel})`
            : (resolvedMode === 'dark' ? 'Dark' : 'Light');
        el.textContent = `${themeNames[theme] || 'Modern'} · ${modeDesc}`;
    });
}

export function applyAppearance(mode = currentMode, theme = currentTheme, { persist = false, animate = false } = {}) {
    const nextMode = normalizeColorMode(mode);
    const nextTheme = normalizeThemePreset(theme);
    const prevResolved = resolveColorMode(currentMode);
    const nextResolved = resolveColorMode(nextMode);
    const visualChanged = prevResolved !== nextResolved || currentTheme !== nextTheme;

    currentMode = nextMode;
    currentTheme = nextTheme;
    const resolvedMode = nextResolved;

    ensureThemeFontsLoaded(currentTheme);

    const commitDomUpdate = () => {
        if (typeof document !== 'undefined' && document.documentElement) {
            const root = document.documentElement;
            root.dataset.mode = currentMode;
            root.dataset.resolvedMode = resolvedMode;
            root.dataset.theme = currentTheme;
            updateHeadMeta(currentMode, resolvedMode, currentTheme);
        }
        syncThemeControlsUi();
    };

    const shouldAnimate = animate && visualChanged && !isReducedMotionPreferred() && typeof document !== 'undefined';
    if (shouldAnimate && typeof document.startViewTransition === 'function') {
        if (activeViewTransition && typeof activeViewTransition.skipTransition === 'function') {
            try { activeViewTransition.skipTransition(); } catch {}
        }
        try {
            const vt = document.startViewTransition(() => {
                commitDomUpdate();
            });
            activeViewTransition = vt;
            vt.finished?.finally?.(() => {
                if (activeViewTransition === vt) activeViewTransition = null;
            });
        } catch {
            commitDomUpdate();
        }
    } else {
        if (shouldAnimate) {
            triggerFallbackThemeTransition();
        }
        commitDomUpdate();
    }

    if (persist) {
        persistAppearance(currentMode, currentTheme);
    }

    if (typeof window !== 'undefined') {
        try {
            window.dispatchEvent(new CustomEvent('nodal:appearance-changed', {
                detail: { mode: currentMode, resolvedMode, theme: currentTheme }
            }));
        } catch {}
    }

    return getThemeState();
}

export function setColorMode(mode, { persist = true, animate = true } = {}) {
    return applyAppearance(mode, currentTheme, { persist, animate });
}

export function setThemePreset(theme, { persist = true, animate = true } = {}) {
    return applyAppearance(currentMode, theme, { persist, animate });
}

function handleRadioGroupKeydown(event, groupAttr, optionAttr, onSelect) {
    const keys = ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'];
    if (!keys.includes(event.key)) return;

    const group = event.target.closest(`[${groupAttr}]`);
    if (!group) return;
    const options = Array.from(group.querySelectorAll(`[${optionAttr}]`));
    const currentIndex = options.indexOf(event.target.closest(`[${optionAttr}]`));
    if (currentIndex === -1 || options.length === 0) return;

    event.preventDefault();
    let nextIndex = currentIndex;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        nextIndex = (currentIndex + 1) % options.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        nextIndex = (currentIndex - 1 + options.length) % options.length;
    } else if (event.key === 'Home') {
        nextIndex = 0;
    } else if (event.key === 'End') {
        nextIndex = options.length - 1;
    }

    const nextBtn = options[nextIndex];
    if (nextBtn) {
        nextBtn.focus();
        const val = nextBtn.getAttribute(optionAttr);
        if (val) onSelect(val);
    }
}

export function initThemeManager() {
    const initial = readStoredAppearance();
    applyAppearance(initial.mode, initial.theme, { persist: false });

    if (isInitialized || typeof window === 'undefined') return getThemeState();
    isInitialized = true;

    // Live OS color scheme listener (updates System mode live; NEVER clears explicit Light/Dark pins)
    try {
        const media = window.matchMedia?.('(prefers-color-scheme: dark)');
        if (media) {
            const onOsChange = () => {
                applyAppearance(currentMode, currentTheme, { persist: false, animate: true });
            };
            if (typeof media.addEventListener === 'function') {
                media.addEventListener('change', onOsChange);
            } else if (typeof media.addListener === 'function') {
                media.addListener(onOsChange);
            }
        }
    } catch {}

    // Cross-tab synchronization
    window.addEventListener('storage', (e) => {
        if (e.key === COLOR_MODE_STORAGE_KEY || e.key === THEME_PRESET_STORAGE_KEY || e.key === null) {
            const updated = readStoredAppearance();
            applyAppearance(updated.mode, updated.theme, { persist: false });
        }
    });

    // Delegated click & arrow-key support for all Account Appearance controls (signed-in & guest)
    document.addEventListener('click', (e) => {
        const modeBtn = e.target.closest?.('[data-appearance-mode-option]');
        if (modeBtn) {
            const modeVal = modeBtn.getAttribute('data-appearance-mode-option');
            if (modeVal) setColorMode(modeVal, { persist: true });
            return;
        }
        const themeBtn = e.target.closest?.('[data-appearance-theme-option]');
        if (themeBtn) {
            const themeVal = themeBtn.getAttribute('data-appearance-theme-option');
            if (themeVal) setThemePreset(themeVal, { persist: true });
        }
    });

    document.addEventListener('keydown', (e) => {
        if (e.target.closest?.('[data-appearance-mode-group]')) {
            handleRadioGroupKeydown(e, 'data-appearance-mode-group', 'data-appearance-mode-option', (val) => {
                setColorMode(val, { persist: true });
            });
            return;
        }
        if (e.target.closest?.('[data-appearance-theme-group]')) {
            handleRadioGroupKeydown(e, 'data-appearance-theme-group', 'data-appearance-theme-option', (val) => {
                setThemePreset(val, { persist: true });
            });
        }
    });

    // Sync sliding pill inside Display Mode segmented bar when Appearance <details> opens
    document.querySelectorAll('.account-appearance-disclosure').forEach((detailsEl) => {
        detailsEl.addEventListener('toggle', () => {
            if (detailsEl.open) {
                requestAnimationFrame(() => syncThemeControlsUi());
                setTimeout(() => syncThemeControlsUi(), 120);
            }
        });
    });

    // Re-sync Display Mode sliding pill on viewport resize (prevents stale offset across mobile/desktop widths)
    let resizeRaf = 0;
    window.addEventListener('resize', () => {
        if (resizeRaf) return;
        resizeRaf = requestAnimationFrame(() => {
            resizeRaf = 0;
            syncThemeControlsUi();
        });
    }, { passive: true });

    return getThemeState();
}
