/**
 * Theme contract (#522, M36/S25). A theme is data: two built-in JSON files
 * carry every colour, font stack, radius and the terminal palettes, and this
 * module validates a theme, merges a partial one over the base theme and
 * applies it as `--aj-*` custom properties on one DOM.
 *
 * Erasable TypeScript only: `scripts/lint-theme.mjs` and
 * `scripts/check-contrast.mjs` import this file directly under Node's type
 * stripping, so no enum/namespace/parameter property may appear here.
 *
 * The contract has two colour roles. Text tokens are held to the 4.5:1
 * floor by `TEXT_PAIRS`; fill/edge tokens (accent, line, selectedEdge) are
 * deliberately not checked — a button fill is not text, and a blanket check
 * would warn on the shipped Red Hat palette and teach people to ignore it.
 */

export type ThemeMode = 'dark' | 'light';

export interface TerminalPalette {
  background: string;
  foreground: string;
  cursor: string;
  selection: string;
  ansi: string[];
}

export interface Theme {
  id: string;
  name: string;
  mode: ThemeMode;
  color: Record<string, string>;
  font: Record<string, string>;
  shape: Record<string, string>;
  terminal: Record<ThemeMode, TerminalPalette>;
  syntax: Record<string, string>;
  avatar: string[];
}

export const THEME_ID_PATTERN = /^[a-z0-9-]{1,32}$/;

const COLOR_KEYS = [
  'bg',
  'surface',
  'surfaceAlt',
  'raised',
  'line',
  'controlLine',
  'text',
  'textMuted',
  'accent',
  'accentMark',
  'onAccent',
  'link',
  'selectedBg',
  'selectedEdge',
  'okBg',
  'okText',
  'warnBg',
  'warnLine',
  'dangerText',
  'idle',
] as const;
const FONT_KEYS = ['text', 'display', 'mono', 'baseSize'] as const;
const SHAPE_KEYS = ['control', 'item', 'card', 'cardShadow', 'workspaceInset'] as const;
const SYNTAX_KEYS = ['keyword', 'string', 'number', 'comment', 'function'] as const;
const PALETTE_MODES: ThemeMode[] = ['dark', 'light'];

/** `#rgb`, `#rrggbb` or `#rrggbbaa`; anything else (a keyword, `rgb()`, a
 *  truncated hex) falls back to the base theme's value. */
const HEX_COLOUR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function isHexColour(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOUR.test(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

export function kebab(value: string): string {
  return value.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`);
}

/** A neutral fallback used only when both the theme and the base theme lack
 *  a palette (an imposing case: the base is always complete). */
const NEUTRAL_PALETTE: Record<ThemeMode, TerminalPalette> = {
  dark: {
    background: '#151515',
    foreground: '#f2f2f2',
    cursor: '#ffffff',
    selection: '#4d4d4d',
    ansi: [
      '#151515',
      '#f0561d',
      '#7fb35d',
      '#f5c12e',
      '#73bcf7',
      '#b58be0',
      '#63bdbd',
      '#e0e0e0',
      '#707070',
      '#f89b9b',
      '#afdc8f',
      '#ffe072',
      '#a6d6ff',
      '#d0b6f2',
      '#9ad8d8',
      '#ffffff',
    ],
  },
  light: {
    background: '#ffffff',
    foreground: '#151515',
    cursor: '#c00000',
    selection: '#e0e0e0',
    ansi: [
      '#151515',
      '#b1380b',
      '#3d7317',
      '#96640f',
      '#0066cc',
      '#5e40be',
      '#147878',
      '#4d4d4d',
      '#707070',
      '#c00000',
      '#63993d',
      '#b98412',
      '#4394e5',
      '#876fd4',
      '#37a3a3',
      '#151515',
    ],
  },
};

function mergeRecord(
  base: Record<string, string>,
  overlay: unknown,
  keys: readonly string[],
  validate: (value: unknown) => boolean,
): Record<string, string> {
  const source =
    typeof overlay === 'object' && overlay !== null && !Array.isArray(overlay)
      ? (overlay as Record<string, unknown>)
      : {};
  const merged: Record<string, string> = {};
  for (const key of keys) {
    const candidate = source[key];
    const baseValue = base[key];
    merged[key] =
      validate(candidate) && typeof candidate === 'string'
        ? candidate
        : (baseValue ?? '');
  }
  return merged;
}

function mergePalette(base: TerminalPalette, overlay: unknown): TerminalPalette {
  if (typeof overlay !== 'object' || overlay === null || Array.isArray(overlay)) {
    return { ...base, ansi: [...base.ansi] };
  }
  const source = overlay as Record<string, unknown>;
  const ansiCandidate = source.ansi;
  const ansi =
    Array.isArray(ansiCandidate) &&
    ansiCandidate.length === 16 &&
    ansiCandidate.every((entry) => isHexColour(entry))
      ? [...(ansiCandidate as string[])]
      : [...base.ansi];
  return {
    background: isHexColour(source.background) ? source.background : base.background,
    foreground: isHexColour(source.foreground) ? source.foreground : base.foreground,
    cursor: isHexColour(source.cursor) ? source.cursor : base.cursor,
    selection: isHexColour(source.selection) ? source.selection : base.selection,
    ansi,
  };
}

function asSource(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Merge a (possibly partial) theme over the base theme. A missing OR invalid
 * value falls back to the base; a palette the overlay does not carry falls
 * back to the base's palette of that mode; an invalid `mode` falls back too.
 */
export function mergeTheme(base: Theme, overlay: unknown): Theme {
  const source = asSource(overlay);
  const terminalSource = asSource(source.terminal);
  const avatarCandidate = source.avatar;
  const avatar =
    Array.isArray(avatarCandidate) &&
    avatarCandidate.length > 0 &&
    avatarCandidate.every((entry) => isHexColour(entry))
      ? [...(avatarCandidate as string[])]
      : [...base.avatar];
  return {
    id: typeof source.id === 'string' && THEME_ID_PATTERN.test(source.id) ? source.id : base.id,
    name: isText(source.name) ? source.name : base.name,
    mode: source.mode === 'dark' || source.mode === 'light' ? source.mode : base.mode,
    color: mergeRecord(base.color, source.color, COLOR_KEYS, isHexColour),
    font: mergeRecord(base.font, source.font, FONT_KEYS, isText),
    shape: mergeRecord(base.shape, source.shape, SHAPE_KEYS, isText),
    terminal: {
      dark: mergePalette(base.terminal.dark, terminalSource.dark),
      light: mergePalette(base.terminal.light, terminalSource.light),
    },
    syntax: mergeRecord(base.syntax, source.syntax, SYNTAX_KEYS, isHexColour),
    avatar,
  };
}

/** Validate a complete theme document against the contract. Returns the
 *  contract's token names supplied when valid, else a list of problems. */
export function validateTheme(theme: unknown): { ok: true; theme: Theme } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const source = asSource(theme);
  if (!THEME_ID_PATTERN.test(String(source.id ?? ''))) {
    errors.push('id must match /^[a-z0-9-]{1,32}$/');
  }
  if (!isText(source.name)) {
    errors.push('name is required');
  }
  if (source.mode !== 'dark' && source.mode !== 'light') {
    errors.push('mode must be "dark" or "light"');
  }
  const color = asSource(source.color);
  for (const key of COLOR_KEYS) {
    if (!isHexColour(color[key])) {
      errors.push(`color.${key} must be a hex colour`);
    }
  }
  for (const key of FONT_KEYS) {
    if (!isText(asSource(source.font)[key])) {
      errors.push(`font.${key} is required`);
    }
  }
  for (const key of SHAPE_KEYS) {
    if (!isText(asSource(source.shape)[key])) {
      errors.push(`shape.${key} is required`);
    }
  }
  for (const key of SYNTAX_KEYS) {
    if (!isHexColour(asSource(source.syntax)[key])) {
      errors.push(`syntax.${key} must be a hex colour`);
    }
  }
  const terminal = asSource(source.terminal);
  for (const mode of PALETTE_MODES) {
    const palette = asSource(terminal[mode]);
    for (const key of ['background', 'foreground', 'cursor', 'selection']) {
      if (!isHexColour(palette[key])) {
        errors.push(`terminal.${mode}.${key} must be a hex colour`);
      }
    }
    const ansi = palette.ansi;
    if (!Array.isArray(ansi) || ansi.length !== 16 || !ansi.every((entry) => isHexColour(entry))) {
      errors.push(`terminal.${mode}.ansi must be 16 hex colours`);
    }
  }
  if (!Array.isArray(source.avatar) || source.avatar.length === 0 || !source.avatar.every((entry) => isHexColour(entry))) {
    errors.push('avatar must be a non-empty array of hex colours');
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, theme: source as unknown as Theme };
}

/** Merge an untrusted theme document over the base; missing or invalid
 *  values fall back rather than reaching CSS. */
export function sanitizeTheme(raw: unknown, base: Theme): Theme {
  return mergeTheme(base, raw);
}

/** Every CSS custom property a theme provides. Both terminal palettes are
 *  included: the stylesheet may use any `--aj-term-*` token regardless of
 *  the selected terminal mode. */
export function themeTokens(theme: Theme): Set<string> {
  const tokens = new Set<string>();
  for (const key of Object.keys(theme.color)) tokens.add(`--aj-${kebab(key)}`);
  for (const key of Object.keys(theme.font)) tokens.add(`--aj-font-${kebab(key)}`);
  for (const key of Object.keys(theme.shape)) tokens.add(`--aj-shape-${kebab(key)}`);
  for (const key of Object.keys(theme.syntax)) tokens.add(`--aj-syntax-${kebab(key)}`);
  theme.avatar.forEach((_value, index) => tokens.add(`--aj-avatar-${index}`));
  for (const mode of PALETTE_MODES) {
    const palette = theme.terminal[mode];
    tokens.add('--aj-term-bg');
    tokens.add('--aj-term-fg');
    tokens.add('--aj-term-cursor');
    tokens.add('--aj-term-selection');
    palette.ansi.forEach((_value, index) => tokens.add(`--aj-term-ansi-${index}`));
  }
  return tokens;
}

/** The palette a terminal mode selects: `follow` reads the theme's own mode. */
export function paletteModeFor(theme: Theme, terminalMode: 'follow' | 'dark' | 'light'): ThemeMode {
  return terminalMode === 'follow' ? theme.mode : terminalMode;
}

export function terminalPalette(theme: Theme, terminalMode: 'follow' | 'dark' | 'light'): TerminalPalette {
  return theme.terminal[paletteModeFor(theme, terminalMode)];
}

function setPalette(root: HTMLElement, palette: TerminalPalette): void {
  const set = (name: string, value: string): void => {
    root.style.setProperty(`--aj-${name}`, value);
  };
  set('term-bg', palette.background);
  set('term-fg', palette.foreground);
  set('term-cursor', palette.cursor);
  set('term-selection', palette.selection);
  palette.ansi.forEach((value, index) => set(`term-ansi-${index}`, value));
}

export function applyTerminalPalette(
  theme: Theme,
  terminalMode: 'follow' | 'dark' | 'light',
  root: HTMLElement = document.documentElement,
): void {
  setPalette(root, terminalPalette(theme, terminalMode));
}

const warnedPairs = new Set<string>();

/**
 * Apply a theme to one DOM: clear every `--aj-*` property, then emit the
 * theme's tokens, `data-mode`, `data-theme` and `color-scheme`. The
 * structure never changes — a theme changes the look only.
 */
export function applyTheme(
  theme: Theme,
  terminalMode: 'follow' | 'dark' | 'light' = 'follow',
  root: HTMLElement = document.documentElement,
): void {
  const style = root.style;
  for (let index = style.length - 1; index >= 0; index -= 1) {
    const name = style.item(index);
    if (name.startsWith('--aj-')) {
      style.removeProperty(name);
    }
  }
  root.dataset.mode = theme.mode;
  root.dataset.theme = theme.id;
  style.colorScheme = theme.mode;
  const set = (name: string, value: string): void => {
    style.setProperty(`--aj-${name}`, value);
  };
  for (const [key, value] of Object.entries(theme.color)) set(kebab(key), value);
  for (const [key, value] of Object.entries(theme.font)) set(`font-${kebab(key)}`, value);
  for (const [key, value] of Object.entries(theme.shape)) set(`shape-${kebab(key)}`, value);
  for (const [key, value] of Object.entries(theme.syntax)) set(`syntax-${kebab(key)}`, value);
  theme.avatar.forEach((value, index) => set(`avatar-${index}`, value));
  setPalette(root, terminalPalette(theme, terminalMode));

  for (const [foreground, background] of TEXT_PAIRS) {
    const ratio = contrastRatio(theme.color[foreground] ?? '', theme.color[background] ?? '');
    if (ratio < 4.5) {
      const pair = `${foreground}/${background}`;
      if (!warnedPairs.has(pair)) {
        warnedPairs.add(pair);
        // Token names only — never page content (invariant 9).
        console.warn(
          `#522 theme ${theme.id}: text pair ${pair} has contrast ${ratio.toFixed(2)}:1 (below 4.5:1)`,
        );
      }
    }
  }
}

/** The declared text pairs; `[foreground, background]` colour keys. */
export const TEXT_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['text', 'bg'],
  ['text', 'surface'],
  ['textMuted', 'bg'],
  ['textMuted', 'surfaceAlt'],
  ['link', 'bg'],
  ['link', 'surfaceAlt'],
  ['dangerText', 'bg'],
  ['onAccent', 'accent'],
  ['onAccent', 'accentMark'],
  ['okText', 'okBg'],
  ['warnLine', 'warnBg'],
  ['idle', 'bg'],
];

function channels(hex: string): [number, number, number] | null {
  if (!isHexColour(hex)) {
    return null;
  }
  let value = hex.slice(1);
  if (value.length === 3) {
    value = value
      .split('')
      .map((char) => `${char}${char}`)
      .join('');
  } else if (value.length === 8) {
    value = value.slice(0, 6);
  }
  return [
    Number.parseInt(value.slice(0, 2), 16) / 255,
    Number.parseInt(value.slice(2, 4), 16) / 255,
    Number.parseInt(value.slice(4, 6), 16) / 255,
  ];
}

function relativeLuminance(hex: string): number {
  const parsed = channels(hex);
  if (parsed === null) {
    return 0;
  }
  const linear = parsed.map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

/** WCAG contrast ratio; 0 when either value is not a hex colour. */
export function contrastRatio(a: string, b: string): number {
  const first = channels(a);
  const second = channels(b);
  if (first === null || second === null) {
    return 0;
  }
  const high = Math.max(relativeLuminance(a), relativeLuminance(b));
  const low = Math.min(relativeLuminance(a), relativeLuminance(b));
  return (high + 0.05) / (low + 0.05);
}

/**
 * Scan one file's text for theme-rule violations: a colour literal, a literal
 * `font-family`, or a pixel `border-radius`. Every finding names `file:line`.
 * The caller decides which files are exempt (the theme module itself,
 * `fonts.css`, tests).
 */
export function findTokenViolations(file: string, text: string): string[] {
  const findings: string[] = [];
  text.split('\n').forEach((line, index) => {
    const at = `${file}:${index + 1}`;
    // A 3/4-digit run of only digits is an issue reference (`#522`), not a
    // colour; any 6/8-digit run and any 3/4-digit run with a letter is a
    // colour literal.
    const colour = [...line.matchAll(/#([0-9a-fA-F]{3,8})\b/g)].some((match) => {
      const digits = match[1] ?? '';
      return digits.length > 4 || /[a-fA-F]/.test(digits);
    });
    if (colour) findings.push(`${at}: colour literal`);
    if (/\b(?:rgba?|hsla?)\(/.test(line)) findings.push(`${at}: colour literal`);
    if (/font-family:\s*(?!\s*var\()/.test(line)) findings.push(`${at}: literal font family`);
    if (/border-radius:\s*[0-9.]+px/.test(line)) findings.push(`${at}: literal pixel radius`);
  });
  return findings;
}
