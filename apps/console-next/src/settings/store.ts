/**
 * User settings (#522). Exactly one key, four enum values: the theme id, the
 * sidebar grouping, the terminal mode and the dock panel. Nothing else is
 * ever written — no message text, no session title, no file name and no dock
 * width (invariant 9). Unknown keys and invalid values are dropped on load.
 */
export const SETTINGS_KEY = 'aj-next.settings';

export type SidebarGrouping = 'agent' | 'recent';
export type TerminalMode = 'follow' | 'dark' | 'light';
export type DockPanel = 'files' | 'preview';
export type Settings = {
  theme: string;
  sidebarGrouping: SidebarGrouping;
  terminalMode: TerminalMode;
  dock: DockPanel | null;
};

export const DEFAULT_SETTINGS: Settings = {
  theme: 'redhat',
  sidebarGrouping: 'agent',
  terminalMode: 'dark',
  dock: null,
};

const THEME_ID = /^[a-z0-9-]{1,32}$/;

function isGrouping(value: unknown): value is SidebarGrouping {
  return value === 'agent' || value === 'recent';
}

function isTerminalMode(value: unknown): value is TerminalMode {
  return value === 'follow' || value === 'dark' || value === 'light';
}

function isDock(value: unknown): value is DockPanel | null {
  return value === 'files' || value === 'preview' || value === null;
}

/** A fresh settings object; corrupt storage or a missing key is the default. */
export function loadSettings(storage: Storage = localStorage): Settings {
  let parsed: unknown;
  try {
    const raw = storage.getItem(SETTINGS_KEY);
    if (raw === null) return { ...DEFAULT_SETTINGS };
    parsed = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { ...DEFAULT_SETTINGS };
  }
  const source = parsed as Record<string, unknown>;
  const settings: Settings = { ...DEFAULT_SETTINGS };
  if (typeof source.theme === 'string' && THEME_ID.test(source.theme)) {
    settings.theme = source.theme;
  }
  if (isGrouping(source.sidebarGrouping)) {
    settings.sidebarGrouping = source.sidebarGrouping;
  }
  if (isTerminalMode(source.terminalMode)) {
    settings.terminalMode = source.terminalMode;
  }
  if ('dock' in source && isDock(source.dock)) {
    settings.dock = source.dock;
  }
  return settings;
}

/** Write exactly the four settings keys, in the documented order. */
export function saveSettings(settings: Settings, storage: Storage = localStorage): void {
  const value: Settings = {
    theme: settings.theme,
    sidebarGrouping: settings.sidebarGrouping,
    terminalMode: settings.terminalMode,
    dock: settings.dock,
  };
  storage.setItem(SETTINGS_KEY, JSON.stringify(value));
}
