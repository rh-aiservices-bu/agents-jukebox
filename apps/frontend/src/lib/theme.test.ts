import { renderHook } from '@testing-library/react';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyTheme,
  DARK_THEME_CLASS,
  readInitialTheme,
  THEME_STORAGE_KEY,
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
