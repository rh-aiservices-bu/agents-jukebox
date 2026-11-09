/**
 * Theme persistence (#75) — one of the two places in `src/` (outside
 * tests) that touch `localStorage` (the other is `lib/presenceSeen.ts`,
 * #203). Ported from sardeenz `App.tsx:81-85,116-124`:
 * a stored value wins, else `prefers-color-scheme`, else light. The class
 * toggled on `<html>` is the PatternFly 6 dark-theme marker.
 */
import { useEffect, useState } from 'react';

export type Theme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'agents-jukebox-theme';
export const DARK_THEME_CLASS = 'pf-v6-theme-dark';

export function readInitialTheme(): Theme {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === 'light' || stored === 'dark') {
      return stored;
    }
  } catch {
    // ignore a throwing localStorage (private mode, blocked storage, ...)
  }
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

export function applyTheme(theme: Theme): void {
  document.documentElement.classList.toggle(DARK_THEME_CLASS, theme === 'dark');
}

export function useTheme(): { theme: Theme; setTheme: (theme: Theme) => void } {
  const [theme, setTheme] = useState<Theme>(readInitialTheme);

  useEffect(() => {
    applyTheme(theme);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore a throwing localStorage
    }
  }, [theme]);

  return { theme, setTheme };
}
