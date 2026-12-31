/**
 * Light and dark themes. public/theme.js sets data-theme on <html> before first
 * paint; this module owns changes after that. The choice is saved only when the
 * person toggles, so until then the app follows the system.
 */
export type Theme = 'light' | 'dark';

const STORAGE_KEY = 'clausroom.theme';

export function currentTheme(): Theme {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

export function saveTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // Storage unavailable: the theme still applies in this tab.
  }
}
