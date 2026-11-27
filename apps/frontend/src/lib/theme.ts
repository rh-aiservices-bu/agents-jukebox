/**
 * Theme persistence (#75) — one of the two places in `src/` (outside
 * tests) that touch `localStorage` (the other is `lib/presenceSeen.ts`,
 * #203). Ported from sardeenz `App.tsx:81-85,116-124`:
 * a stored value wins, else `prefers-color-scheme`, else light. The class
 * toggled on `<html>` is the PatternFly 6 dark-theme marker.
 *
 * #260 — this module is also the theme source for the rest of the console:
 * `ThemeContext` (`App` mounts the provider) carries the applied theme, and
 * `readTerminalTheme()` resolves the xterm palette from PatternFly tokens for
 * whatever `pf-v6-theme-dark` state the class holds (ADR-013: PF tokens,
 * never colour literals).
 */
import type { ITheme } from '@xterm/xterm';
import { createContext, useContext, useLayoutEffect, useState } from 'react';

export type Theme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'agents-jukebox-theme';
export const DARK_THEME_CLASS = 'pf-v6-theme-dark';

/**
 * #260 — the applied console theme, above the router that renders the Agent
 * pages. The `'light'` default deliberately deviates from the "undefined
 * context + throwing hook" convention (`contexts/ConnectionContext.tsx:36-44`):
 * only `AgentPage` renders `Terminal` (always inside `App`), while the term
 * tests render `<Terminal>` bare — a total default keeps those renders
 * working and matches what an un-themed xterm looks like anyway.
 */
export const ThemeContext = createContext<Theme>('light');

export function useAppTheme(): Theme {
  return useContext(ThemeContext);
}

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

/**
 * #260 — the xterm palette in PatternFly 6.6.1 tokens, one
 * `[primary, fallback]` chain per `ITheme` slot. Verified present in the
 * bundled `@patternfly/patternfly/patternfly.css` (the base `:root` block and
 * the `:root:where(.pf-v6-theme-dark)` remap at :8403); `getPropertyValue`
 * resolves a `var()` chain to its final value, so one read per slot suffices.
 *
 * Deliberate duplicates: `white`/`brightWhite` share the regular text token —
 * PF has a single "regular" text token, and a literal white slot would be
 * invisible on the light surface. Omitted on purpose:
 * `selectionInactiveBackground`, the scrollbar trio and `extendedAnsi` — xterm
 * derives them from the slots below (defaults to `selectionBackground`,
 * colours scrollbars from `foreground`, builds the 16–255 cube from the base
 * palette) and PF has no token for them.
 */
const TERMINAL_THEME_TOKENS = {
  // The content-surface token `Card`/`Table` use, over the Page's
  // `secondary` background.
  background: [
    '--pf-t--global--background--color--primary--default',
    '--pf-t--global--background--color--secondary--default',
  ],
  // The one body-text token.
  foreground: ['--pf-t--global--text--color--regular', '--pf-t--global--text--color--100'],
  cursor: ['--pf-t--global--color--brand--default', '--pf-t--global--text--color--regular'],
  // A block cursor paints the glyph in the surface colour.
  cursorAccent: [
    '--pf-t--global--background--color--primary--default',
    '--pf-t--global--background--color--secondary--default',
  ],
  // xterm converts an opaque value to 30 % alpha itself.
  selectionBackground: [
    '--pf-t--global--background--color--highlight--default',
    '--pf-t--global--background--color--highlight--100',
  ],
  selectionForeground: [
    '--pf-t--global--text--color--on-highlight',
    '--pf-t--global--text--color--regular',
  ],
  // No PF "terminal black": the dim end of the legible text ramp stays
  // readable on both surfaces.
  black: ['--pf-t--global--text--color--subtle', '--pf-t--global--text--color--200'],
  red: [
    '--pf-t--global--color--status--danger--default',
    '--pf-t--global--text--color--status--danger--default',
  ],
  green: [
    '--pf-t--global--color--status--success--default',
    '--pf-t--global--text--color--status--success--default',
  ],
  yellow: [
    '--pf-t--global--color--status--warning--default',
    '--pf-t--global--text--color--status--warning--default',
  ],
  blue: [
    '--pf-t--global--color--nonstatus--blue--default',
    '--pf-t--global--text--color--link--default',
  ],
  magenta: [
    '--pf-t--global--color--nonstatus--purple--default',
    '--pf-t--global--color--nonstatus--red--default',
  ],
  cyan: [
    '--pf-t--global--color--nonstatus--teal--default',
    '--pf-t--global--color--nonstatus--blue--default',
  ],
  white: ['--pf-t--global--text--color--regular', '--pf-t--global--text--color--100'],
  brightBlack: ['--pf-t--global--text--color--disabled', '--pf-t--global--text--color--subtle'],
  // PF's hover step is one step *away* from the surface in both themes
  // (darker in light, lighter in dark): exactly "bright".
  brightRed: [
    '--pf-t--global--color--status--danger--hover',
    '--pf-t--global--color--status--danger--default',
  ],
  brightGreen: [
    '--pf-t--global--color--status--success--hover',
    '--pf-t--global--color--status--success--default',
  ],
  brightYellow: [
    '--pf-t--global--color--status--warning--hover',
    '--pf-t--global--color--status--warning--default',
  ],
  brightBlue: [
    '--pf-t--global--color--nonstatus--blue--hover',
    '--pf-t--global--color--nonstatus--blue--default',
  ],
  brightMagenta: [
    '--pf-t--global--color--nonstatus--purple--hover',
    '--pf-t--global--color--nonstatus--purple--default',
  ],
  brightCyan: [
    '--pf-t--global--color--nonstatus--teal--hover',
    '--pf-t--global--color--nonstatus--teal--default',
  ],
  brightWhite: ['--pf-t--global--text--color--regular', '--pf-t--global--text--color--100'],
} as const;

/**
 * #260 — the xterm palette for the theme class currently applied to `<html>`.
 * Every slot resolves through its token chain; a slot whose primary and
 * fallback both resolve empty is **omitted** so xterm keeps its built-in
 * value for it (never a fabricated colour, never a throw — a bare render
 * without PF CSS returns `{}`).
 */
export function readTerminalTheme(): ITheme {
  const style = getComputedStyle(document.documentElement);
  const pick = (names: readonly string[]): string | undefined => {
    for (const name of names) {
      const value = style.getPropertyValue(name).trim();
      if (value !== '') {
        return value;
      }
    }
    return undefined;
  };
  const theme: ITheme = {};
  for (const key of Object.keys(TERMINAL_THEME_TOKENS) as Array<
    keyof typeof TERMINAL_THEME_TOKENS
  >) {
    const value = pick(TERMINAL_THEME_TOKENS[key]);
    if (value !== undefined) {
      theme[key] = value;
    }
  }
  return theme;
}

export function useTheme(): { theme: Theme; setTheme: (theme: Theme) => void } {
  const [theme, setTheme] = useState<Theme>(readInitialTheme);

  // #260 — a layout effect, not a passive one: the class must be on `<html>`
  // before any child passive effect reads tokens (a child's `useEffect` runs
  // before the parent's), which also removes the dark deep-link flash.
  useLayoutEffect(() => {
    applyTheme(theme);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore a throwing localStorage
    }
  }, [theme]);

  return { theme, setTheme };
}
