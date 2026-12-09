import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, loadSettings, SETTINGS_KEY, saveSettings } from './store';

beforeEach(() => {
  localStorage.clear();
});

describe('settings store', () => {
  it('returns the defaults with no stored value', () => {
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(DEFAULT_SETTINGS).toEqual({
      theme: 'redhat',
      sidebarGrouping: 'agent',
      terminalMode: 'dark',
      dock: null,
    });
  });

  it('round-trips the four enum values', () => {
    saveSettings({
      theme: 'daylight',
      sidebarGrouping: 'recent',
      terminalMode: 'light',
      dock: 'preview',
    });
    expect(loadSettings()).toEqual({
      theme: 'daylight',
      sidebarGrouping: 'recent',
      terminalMode: 'light',
      dock: 'preview',
    });
  });

  it('drops unknown keys and invalid values', () => {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        theme: 'Not A Theme!',
        sidebarGrouping: 'sideways',
        terminalMode: 'sepia',
        dock: 'wide',
        messageText: 'secret conversation content',
        fileName: 'private.csv',
      }),
    );
    const settings = loadSettings();
    expect(settings).toEqual(DEFAULT_SETTINGS);
  });

  it('accepts an extra theme id and a null dock', () => {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        theme: 'my-extra',
        sidebarGrouping: 'agent',
        terminalMode: 'follow',
        dock: null,
      }),
    );
    expect(loadSettings()).toEqual({
      theme: 'my-extra',
      sidebarGrouping: 'agent',
      terminalMode: 'follow',
      dock: null,
    });
  });

  it('writes exactly one key with the four documented fields (invariant 9)', () => {
    saveSettings({
      theme: 'redhat',
      sidebarGrouping: 'agent',
      terminalMode: 'dark',
      dock: 'files',
    });
    expect(Object.keys(localStorage)).toEqual([SETTINGS_KEY]);
    const parsed = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') as Record<
      string,
      unknown
    >;
    expect(Object.keys(parsed)).toEqual(['theme', 'sidebarGrouping', 'terminalMode', 'dock']);
    expect(localStorage.getItem(SETTINGS_KEY)).not.toContain('message');
  });

  it('recovers from corrupt storage', () => {
    localStorage.setItem(SETTINGS_KEY, '{not json');
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });
});
