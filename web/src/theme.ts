import { useSyncExternalStore } from 'react';
import { THEME_CHANGE } from './elements/cssColor';

/**
 * Light or dark.  Follows the system until someone picks one with the header's
 * toggle; the pick is kept in this browser's localStorage and applied as
 * data-theme on <html> (styles/tokens.css).  index.html applies a saved pick
 * before first paint, so there's no flash of the wrong theme.
 *
 * Canvas-drawing custom elements can't restyle themselves, so they listen for
 * THEME_CHANGE (on window) and redraw.
 */
export type Theme = 'light' | 'dark';

const STORAGE_KEY = 'theme';   // also read by the script in index.html
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');

const picked = (): Theme | null => {
    const t = document.documentElement.dataset.theme;
    return t === 'light' || t === 'dark' ? t : null;
};

/** The theme in effect: the pick, or the system's */
export const currentTheme = (): Theme => picked() ?? (systemDark.matches ? 'dark' : 'light');

export const setTheme = (theme: Theme) => {
    document.documentElement.dataset.theme = theme;
    try {
        localStorage.setItem(STORAGE_KEY, theme);
    } catch {
        // storage blocked (private window, say): the pick lasts for this page only
    }
    window.dispatchEvent(new Event(THEME_CHANGE));
};

// the system flipping matters only while nobody has picked
systemDark.addEventListener('change', () => {
    if (picked() === null) window.dispatchEvent(new Event(THEME_CHANGE));
});

/**
 * For a page in an iframe: keeps its data-theme in step with the app's. Always
 * set, even when following the system; the app's toggle arrives as a storage event.
 */
export const followTheme = () => {
    const apply = () => {
        let saved: string | null = null;
        try {
            saved = localStorage.getItem(STORAGE_KEY);
        } catch {
            // storage blocked: follow the system
        }
        const theme = saved === 'light' || saved === 'dark' ? saved : systemDark.matches ? 'dark' : 'light';
        document.documentElement.dataset.theme = theme;
    };
    apply();
    window.addEventListener('storage', apply);
    systemDark.addEventListener('change', apply);
};

const subscribe = (onChange: () => void) => {
    window.addEventListener(THEME_CHANGE, onChange);
    return () => window.removeEventListener(THEME_CHANGE, onChange);
};

export const useTheme = (): Theme => useSyncExternalStore(subscribe, currentTheme);
