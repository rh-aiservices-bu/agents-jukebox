/**
 * Theme loading (#522): the built-in index plus the optional
 * `themes/extra/index.json` a chart ConfigMap mounts beside it, entry
 * validation and the merge that turns a document into a complete `Theme`.
 * A third theme needs no rebuild: drop its file and index entry under
 * `public/themes/extra/` (or mount the ConfigMap) and reload.
 */
import { themeAssetUrl } from '../app/paths';
import { mergeTheme, type Theme } from './contract';

export interface ThemeIndexEntry {
  id: string;
  name: string;
  file: string;
}

export const BUILTIN_INDEX = 'themes/index.json';
export const EXTRA_INDEX = 'themes/extra/index.json';
export const BASE_THEME_ID = 'redhat';

const THEME_ID = /^[a-z0-9-]{1,32}$/;

function isEntry(value: unknown): value is ThemeIndexEntry {
  if (typeof value !== 'object' || value === null) return false;
  if (!('id' in value) || typeof value.id !== 'string' || !THEME_ID.test(value.id)) return false;
  if (!('name' in value) || typeof value.name !== 'string' || value.name.trim() === '')
    return false;
  if (!('file' in value) || typeof value.file !== 'string') return false;
  return (
    value.file.startsWith('themes/') && !value.file.includes('..') && !value.file.includes('://')
  );
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
  if (!response.ok) {
    throw new Error(`theme file ${url}: HTTP ${response.status}`);
  }
  return response.json();
}

/** Built-in entries first; an extra entry with a built-in id is dropped
 *  (built-in wins), a malformed entry is skipped, never fetched. */
export async function loadThemeIndex(
  fetchFn: (url: string) => Promise<unknown> = fetchJson,
): Promise<ThemeIndexEntry[]> {
  const results = await Promise.allSettled([
    fetchFn(themeAssetUrl(BUILTIN_INDEX)),
    fetchFn(themeAssetUrl(EXTRA_INDEX)),
  ]);
  const entries: ThemeIndexEntry[] = [];
  for (const result of results) {
    if (result.status !== 'fulfilled') continue;
    const value: unknown = result.value;
    if (typeof value !== 'object' || value === null || !('themes' in value)) continue;
    const list = value.themes;
    if (!Array.isArray(list)) continue;
    for (const candidate of list) {
      if (!isEntry(candidate)) continue;
      if (entries.some((existing) => existing.id === candidate.id)) continue;
      entries.push(candidate);
    }
  }
  return entries;
}

export function indexEntry(
  index: readonly ThemeIndexEntry[],
  id: string,
): ThemeIndexEntry | undefined {
  return index.find((entry) => entry.id === id);
}

/** Fetch one theme document (never from cache — a mounted theme swap is
 *  picked up on reload). */
export async function loadTheme(entry: ThemeIndexEntry): Promise<unknown> {
  return fetchJson(themeAssetUrl(entry.file));
}

/**
 * Boot-time theme resolution: load the index, the base theme (Red Hat) and
 * the saved theme, merging the saved document over the base. Unknown or
 * unreadable saved ids fall back to the base. Throws only when no built-in
 * theme can be read (main.tsx renders the one unthemed failure message).
 */
export interface LoadedInitialTheme {
  theme: Theme;
  index: ThemeIndexEntry[];
  base: Theme;
}

export async function loadInitialTheme(
  savedId: string | undefined,
  fetchFn: (url: string) => Promise<unknown> = fetchJson,
): Promise<LoadedInitialTheme> {
  const index = await loadThemeIndex(fetchFn);
  if (index.length === 0) {
    throw new Error('no theme files');
  }
  const baseEntry = index.find((entry) => entry.id === BASE_THEME_ID) ?? index[0];
  if (baseEntry === undefined) {
    throw new Error('no theme files');
  }
  const baseRaw: unknown = await fetchFn(themeAssetUrl(baseEntry.file));
  const base = mergeTheme(completeFrom(baseRaw, baseEntry.id), baseRaw);
  const selectedEntry = (savedId !== undefined && indexEntry(index, savedId)) || baseEntry;
  const selectedRaw = await fetchFn(themeAssetUrl(selectedEntry.file));
  const theme = mergeTheme(base, selectedRaw);
  // A partial or invalid document must not change the identity the caller
  // came for: the selected index entry is authoritative for id/name.
  theme.id = selectedEntry.id;
  if (
    typeof selectedRaw === 'object' &&
    selectedRaw !== null &&
    'name' in selectedRaw &&
    typeof selectedRaw.name === 'string'
  ) {
    theme.name = selectedRaw.name;
  }
  return { theme, index, base };
}

/** The merge base for the first document: the contract's shape with empty
 *  sections, so `mergeTheme` fills everything from the document itself. */
function completeFrom(raw: unknown, id: string): Theme {
  const mode =
    typeof raw === 'object' && raw !== null && 'mode' in raw && raw.mode === 'light'
      ? 'light'
      : 'dark';
  return {
    id,
    name: id,
    mode,
    color: {},
    font: {},
    shape: {},
    terminal: {
      dark: { background: '', foreground: '', cursor: '', selection: '', ansi: [] },
      light: { background: '', foreground: '', cursor: '', selection: '', ansi: [] },
    },
    syntax: {},
    avatar: ['#000000'],
  };
}
