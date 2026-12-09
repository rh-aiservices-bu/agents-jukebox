import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  applyTheme,
  contrastRatio,
  findTokenViolations,
  mergeTheme,
  sanitizeTheme,
  TEXT_PAIRS,
  type Theme,
  themeTokens,
} from './contract';

const redhat = JSON.parse(readFileSync('public/themes/redhat.json', 'utf8')) as Theme;
const daylight = JSON.parse(readFileSync('public/themes/daylight.json', 'utf8')) as Theme;

describe('mergeTheme', () => {
  it('falls back for a missing token', () => {
    const merged = mergeTheme(redhat, { color: { text: undefined } });
    expect(merged.color.text).toBe(redhat.color.text);
  });

  it.each(['red', '#12', 'rgba(0,0,0,1)'])('falls back for the invalid colour %s', (value) => {
    const merged = mergeTheme(redhat, { color: { text: value } });
    expect(merged.color.text).toBe(redhat.color.text);
  });

  it('falls back for an invalid mode', () => {
    const merged = mergeTheme(redhat, { mode: 'sepia' });
    expect(merged.mode).toBe('dark');
  });

  it('takes valid overlay values and keeps the rest', () => {
    const merged = mergeTheme(redhat, { color: { accent: '#123456' }, name: 'Extra' });
    expect(merged.color.accent).toBe('#123456');
    expect(merged.color.text).toBe(redhat.color.text);
    expect(merged.name).toBe('Extra');
  });

  it('falls back to the base palette when only one terminal palette is provided', () => {
    const merged = mergeTheme(redhat, {
      terminal: {
        light: {
          background: '#abcdef',
          foreground: '#111111',
          cursor: '#222222',
          selection: '#333333',
          ansi: redhat.terminal.light.ansi,
        },
      },
    });
    expect(merged.terminal.light.background).toBe('#abcdef');
    expect(merged.terminal.dark.background).toBe(redhat.terminal.dark.background);
  });

  it('sanitizeTheme merges untrusted data over the base', () => {
    const merged = sanitizeTheme({ color: { bg: 'not-a-colour' } }, daylight);
    expect(merged.color.bg).toBe(daylight.color.bg);
    expect(merged.mode).toBe('light');
  });
});

describe('themeTokens', () => {
  it('covers both built-in themes', () => {
    const redhatTokens = themeTokens(redhat);
    const daylightTokens = themeTokens(daylight);
    expect(redhatTokens.size).toBeGreaterThan(40);
    for (const token of redhatTokens) {
      expect(daylightTokens.has(token)).toBe(true);
    }
  });

  it('provides every --aj token the stylesheet uses, in both themes', () => {
    const css = readFileSync('src/styles/app.css', 'utf8');
    const used = new Set(
      [...css.matchAll(/var\((--aj-[a-z0-9-]+)/g)].map((match) => match[1] ?? ''),
    );
    expect(used.size).toBeGreaterThan(25);
    for (const theme of [redhat, daylight]) {
      const provided = themeTokens(theme);
      for (const token of used) {
        expect(provided.has(token), `${theme.id} lacks ${token}`).toBe(true);
      }
    }
  });
});

describe('contrast', () => {
  it.each([
    ['redhat', redhat],
    ['daylight', daylight],
  ])('%s passes every declared text pair at 4.5:1', (_name, theme) => {
    const themeTyped = theme as Theme;
    for (const [foreground, background] of TEXT_PAIRS) {
      const ratio = contrastRatio(
        themeTyped.color[foreground] ?? '',
        themeTyped.color[background] ?? '',
      );
      expect(ratio, `${foreground}/${background}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('computes 21:1 for white on black and 0 for an unparsable value', () => {
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 0);
    expect(contrastRatio('red', '#000000')).toBe(0);
  });
});

describe('findTokenViolations', () => {
  it('flags injected literals', () => {
    const css = [
      '.a { color: #ff0000; }',
      '.b { background: rgb(1, 2, 3); }',
      '.c { font-family: "Arial"; }',
      '.d { border-radius: 7px; }',
    ].join('\n');
    const findings = findTokenViolations('app.css', css);
    expect(findings).toHaveLength(4);
    expect(findings[0]).toContain('app.css:1');
  });

  it('passes token-only CSS', () => {
    const css = [
      '.a { color: var(--aj-text); }',
      '.b { font-family: var(--aj-font-text); }',
      '.c { border-radius: var(--aj-shape-card); }',
    ].join('\n');
    expect(findTokenViolations('app.css', css)).toEqual([]);
  });
});

describe('applyTheme', () => {
  it('writes the tokens, the mode and color-scheme on one DOM', () => {
    const root = document.createElement('div');
    applyTheme(daylight, 'dark', root);
    expect(root.dataset.mode).toBe('light');
    expect(root.dataset.theme).toBe('daylight');
    expect(root.style.getPropertyValue('--aj-text')).toBe(daylight.color.text);
    expect(root.style.getPropertyValue('--aj-term-bg')).toBe(daylight.terminal.dark.background);
    expect(root.style.colorScheme).toBe('light');
  });

  it('warns once for a low-contrast text pair, naming the pair only', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const broken: Theme = { ...redhat, id: 'broken', color: { ...redhat.color, text: '#151515' } };
    const root = document.createElement('div');
    applyTheme(broken, 'dark', root);
    applyTheme(broken, 'dark', root);
    const calls = warn.mock.calls.map((call) => String(call[0]));
    expect(calls.filter((line) => line.includes('text/bg'))).toHaveLength(1);
    for (const line of calls) {
      expect(line).not.toContain('Hello');
    }
    warn.mockRestore();
  });
});

describe('xtermTheme', () => {
  it('maps the palette to all sixteen ANSI slots and the four surface colours', async () => {
    const { xtermTheme } = await import('../term/theme');
    const theme = xtermTheme(redhat.terminal.dark);
    expect(theme.background).toBe(redhat.terminal.dark.background);
    expect(theme.foreground).toBe(redhat.terminal.dark.foreground);
    expect(theme.cursor).toBe(redhat.terminal.dark.cursor);
    expect(theme.selectionBackground).toBe(redhat.terminal.dark.selection);
    const slots = [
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
    for (const [index, slot] of slots.entries()) {
      expect(theme[slot]).toBe(redhat.terminal.dark.ansi[index]);
    }
  });
});
