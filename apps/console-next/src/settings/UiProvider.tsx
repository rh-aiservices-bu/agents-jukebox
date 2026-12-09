/**
 * The UI context (#522): settings, the theme index and the live theme. Theme
 * switching writes the saved id, fetches the document once (cached by file),
 * merges it over the boot-time base theme and applies it — one DOM, no
 * layout change. The terminal palette is re-applied on a terminal-mode change
 * without touching the app theme.
 */
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from 'react';
import { applyTerminalPalette, applyTheme, mergeTheme, type Theme } from '../theme/contract';
import { indexEntry, loadTheme, type ThemeIndexEntry } from '../theme/load';
import {
  type DockPanel,
  type Settings,
  type SidebarGrouping,
  saveSettings,
  type TerminalMode,
} from './store';

export interface UiContextValue {
  settings: Settings;
  themeIndex: ThemeIndexEntry[];
  theme: Theme;
  setTheme: (id: string) => void;
  setGrouping: (grouping: SidebarGrouping) => void;
  setTerminalMode: (mode: TerminalMode) => void;
  setDock: (dock: DockPanel | null) => void;
}

export const UiContext = createContext<UiContextValue | undefined>(undefined);

export interface UiProviderProps {
  children: ReactNode;
  initialSettings: Settings;
  initialTheme: Theme;
  /** The Red Hat base every theme merges over, independent of the saved
   *  selection. */
  baseTheme: Theme;
  initialThemeIndex: ThemeIndexEntry[];
  /** Test seam; the production loader is `loadTheme`. */
  loadThemeFile?: (entry: ThemeIndexEntry) => Promise<unknown>;
}

export function UiProvider(props: UiProviderProps): ReactNode {
  const { children, initialSettings, initialTheme, baseTheme, initialThemeIndex } = props;
  const loadThemeFile = props.loadThemeFile ?? loadTheme;
  const [settings, setSettings] = useState<Settings>(initialSettings);
  const [theme, setThemeState] = useState<Theme>(initialTheme);
  const cache = useRef(new Map<string, Promise<unknown>>());
  const baseRef = useRef<Theme>(baseTheme);

  const setTheme = useCallback(
    (id: string) => {
      const entry = indexEntry(initialThemeIndex, id);
      if (entry === undefined) {
        return;
      }
      const next: Settings = { ...settings, theme: id };
      setSettings(next);
      saveSettings(next);
      let pending = cache.current.get(entry.file);
      if (pending === undefined) {
        pending = loadThemeFile(entry);
        cache.current.set(entry.file, pending);
      }
      void pending
        .then((raw) => {
          const merged = mergeTheme(baseRef.current, raw);
          merged.id = entry.id;
          merged.name = entry.name;
          setThemeState(merged);
          applyTheme(merged, next.terminalMode);
        })
        .catch(() => {
          // The current theme stays applied; the picker still offers the
          // saved id. A reselect must retry, so the failed promise is not
          // cached for the rest of the session.
          cache.current.delete(entry.file);
          console.warn(`#522 theme ${id} could not be loaded; keeping the current theme`);
        });
    },
    [initialThemeIndex, loadThemeFile, settings],
  );

  const setGrouping = useCallback(
    (sidebarGrouping: SidebarGrouping) => {
      const next: Settings = { ...settings, sidebarGrouping };
      setSettings(next);
      saveSettings(next);
    },
    [settings],
  );

  const setTerminalMode = useCallback(
    (terminalMode: TerminalMode) => {
      const next: Settings = { ...settings, terminalMode };
      setSettings(next);
      saveSettings(next);
      applyTerminalPalette(theme, terminalMode);
    },
    [settings, theme],
  );

  const setDock = useCallback(
    (dock: DockPanel | null) => {
      const next: Settings = { ...settings, dock };
      setSettings(next);
      saveSettings(next);
    },
    [settings],
  );

  const value = useMemo<UiContextValue>(
    () => ({
      settings,
      themeIndex: initialThemeIndex,
      theme,
      setTheme,
      setGrouping,
      setTerminalMode,
      setDock,
    }),
    [settings, initialThemeIndex, theme, setTheme, setGrouping, setTerminalMode, setDock],
  );

  return <UiContext.Provider value={value}>{children}</UiContext.Provider>;
}

export function useUi(): UiContextValue {
  const value = useContext(UiContext);
  if (value === undefined) {
    throw new Error('useUi must be used inside UiProvider');
  }
  return value;
}
