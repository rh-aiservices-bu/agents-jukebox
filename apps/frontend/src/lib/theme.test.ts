import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { createElement, useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyTheme,
  DARK_THEME_CLASS,
  readInitialTheme,
  readTerminalTheme,
  THEME_STORAGE_KEY,
  type Theme,
  ThemeContext,
  useAppTheme,
  useTheme,
} from './theme';

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  document.documentElement.classList.remove(DARK_THEME_CLASS);
});

describe('readInitialTheme', () => {
  it('a stored dark value wins', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    expect(readInitialTheme()).toBe('dark');
  });

  it('a stored light value wins over a dark matchMedia', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'light');
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    expect(readInitialTheme()).toBe('light');
  });

  it('falls back to matchMedia when nothing is stored', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    expect(readInitialTheme()).toBe('dark');
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    expect(readInitialTheme()).toBe('light');
  });

  it('falls back to matchMedia on a garbage stored value', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'blue');
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    expect(readInitialTheme()).toBe('dark');
  });

  it('does not throw when localStorage.getItem throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(() => readInitialTheme()).not.toThrow();
  });
});

describe('applyTheme', () => {
  it('adds the dark class for dark and removes it for light', () => {
    applyTheme('dark');
    expect(document.documentElement.classList.contains(DARK_THEME_CLASS)).toBe(true);
    applyTheme('light');
    expect(document.documentElement.classList.contains(DARK_THEME_CLASS)).toBe(false);
  });
});

describe('useTheme', () => {
  it('setTheme updates the class and localStorage', () => {
    const { result } = renderHook(() => useTheme());
    act(() => result.current.setTheme('dark'));
    expect(document.documentElement.classList.contains(DARK_THEME_CLASS)).toBe(true);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    act(() => result.current.setTheme('light'));
    expect(document.documentElement.classList.contains(DARK_THEME_CLASS)).toBe(false);
  });

  it('does not throw when localStorage.setItem throws', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const { result } = renderHook(() => useTheme());
    expect(() => act(() => result.current.setTheme('dark'))).not.toThrow();
  });
});

const LIGHT_TOKENS: Record<string, string> = {
  '--pf-t--global--background--color--primary--default': 'rgb(255, 255, 255)',
  '--pf-t--global--text--color--regular': 'rgb(21, 21, 21)',
};
const DARK_TOKENS: Record<string, string> = {
  '--pf-t--global--background--color--primary--default': 'rgb(41, 41, 41)',
  '--pf-t--global--text--color--regular': 'rgb(255, 255, 255)',
};

// #260 — the 22 `ITheme` slots `readTerminalTheme` maps (the contract list;
// the token names themselves live in `theme.ts`).
const TERMINAL_THEME_KEYS = [
  'background',
  'foreground',
  'cursor',
  'cursorAccent',
  'selectionBackground',
  'selectionForeground',
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const;

function stubTokenStyle(values: Record<string, string>): void {
  vi.stubGlobal('getComputedStyle', () => ({
    getPropertyValue: (name: string) => values[name] ?? '',
  }));
}

describe('readTerminalTheme (#260)', () => {
  it('returns distinct background and foreground values for the light and dark classes', () => {
    vi.stubGlobal('getComputedStyle', () => ({
      getPropertyValue: (name: string) =>
        (document.documentElement.classList.contains(DARK_THEME_CLASS)
          ? DARK_TOKENS
          : LIGHT_TOKENS)[name] ?? '',
    }));
    expect(readTerminalTheme()).toMatchObject({
      background: 'rgb(255, 255, 255)',
      foreground: 'rgb(21, 21, 21)',
    });
    document.documentElement.classList.add(DARK_THEME_CLASS);
    expect(readTerminalTheme()).toMatchObject({
      background: 'rgb(41, 41, 41)',
      foreground: 'rgb(255, 255, 255)',
    });
  });

  it('returns every mapped ITheme slot and no other key when all tokens resolve', () => {
    vi.stubGlobal('getComputedStyle', () => ({
      getPropertyValue: (name: string) => (name.startsWith('--pf-t--') ? `value:${name}` : ''),
    }));
    const theme = readTerminalTheme();
    expect(Object.keys(theme).sort()).toEqual([...TERMINAL_THEME_KEYS].sort());
    // The primary token wins over its fallback.
    expect(theme.background).toBe('value:--pf-t--global--background--color--primary--default');
  });

  it('falls back to the named fallback token when the primary token is absent', () => {
    stubTokenStyle({
      '--pf-t--global--background--color--secondary--default': 'rgb(9, 9, 9)',
    });
    expect(readTerminalTheme()).toMatchObject({ background: 'rgb(9, 9, 9)' });
  });

  it('omits a slot when neither token resolves, and returns {} without PF CSS', () => {
    stubTokenStyle({ '--pf-t--global--text--color--regular': 'rgb(1, 2, 3)' });
    expect(() => readTerminalTheme()).not.toThrow();
    const theme = readTerminalTheme();
    expect(theme.foreground).toBe('rgb(1, 2, 3)');
    // `background`'s primary and fallback both resolve empty: the slot is
    // omitted, never fabricated.
    expect(Object.hasOwn(theme, 'background')).toBe(false);
    stubTokenStyle({});
    expect(readTerminalTheme()).toEqual({});
  });
});

describe('useTheme ordering (#260)', () => {
  type ThemeRecord = [Theme, boolean];

  function ThemeOrderProbe({ records }: { records: ThemeRecord[] }): null {
    const theme = useAppTheme();
    useEffect(() => {
      records.push([theme, document.documentElement.classList.contains(DARK_THEME_CLASS)]);
    }, [theme, records]);
    return null;
  }

  function ThemeHarness({ records }: { records: ThemeRecord[] }): ReturnType<typeof createElement> {
    const { theme, setTheme } = useTheme();
    return createElement(
      ThemeContext.Provider,
      { value: theme },
      createElement(ThemeOrderProbe, { records }),
      createElement('button', { type: 'button', onClick: () => setTheme('dark') }, 'dark'),
    );
  }

  it('applies the class before a child passive effect observes a flip', () => {
    const records: ThemeRecord[] = [];
    render(createElement(ThemeHarness, { records }));
    expect(records.at(-1)).toEqual(['light', false]);
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'dark' }));
    });
    expect(records.at(-1)).toEqual(['dark', true]);
  });
});
