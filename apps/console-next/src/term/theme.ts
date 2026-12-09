/**
 * The terminal palette bridge (#522): a theme's terminal palette (data, not
 * code) becomes an xterm `ITheme`. `follow` reads the app theme's own mode; a
 * theme may ship only one palette, and the loader has already filled the
 * other from the base theme.
 */
import type { ITheme } from '@xterm/xterm';
import { paletteModeFor, type TerminalPalette, type Theme } from '../theme/contract';

export function xtermTheme(palette: TerminalPalette): ITheme {
  const ansi = palette.ansi;
  return {
    background: palette.background,
    foreground: palette.foreground,
    cursor: palette.cursor,
    cursorAccent: palette.background,
    selectionBackground: palette.selection,
    black: ansi[0] ?? palette.foreground,
    red: ansi[1] ?? palette.foreground,
    green: ansi[2] ?? palette.foreground,
    yellow: ansi[3] ?? palette.foreground,
    blue: ansi[4] ?? palette.foreground,
    magenta: ansi[5] ?? palette.foreground,
    cyan: ansi[6] ?? palette.foreground,
    white: ansi[7] ?? palette.foreground,
    brightBlack: ansi[8] ?? palette.foreground,
    brightRed: ansi[9] ?? palette.foreground,
    brightGreen: ansi[10] ?? palette.foreground,
    brightYellow: ansi[11] ?? palette.foreground,
    brightBlue: ansi[12] ?? palette.foreground,
    brightMagenta: ansi[13] ?? palette.foreground,
    brightCyan: ansi[14] ?? palette.foreground,
    brightWhite: ansi[15] ?? palette.foreground,
  };
}

export function paletteFor(
  theme: Theme,
  terminalMode: 'follow' | 'dark' | 'light',
): TerminalPalette {
  return theme.terminal[paletteModeFor(theme, terminalMode)];
}
