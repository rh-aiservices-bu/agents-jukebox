/**
 * The terminal engine seam (#522): xterm 6 with everything switched on —
 * WebGL (falling back to the default renderer on load failure or context
 * loss), web-links, unicode 11, search and fit. The seam exists so the
 * engine can be swapped without touching the socket or the view.
 *
 * A palette change writes `term.options.theme` in place; the emulator, its
 * scrollback and the websocket are never recreated (the ADR-013 amendment's
 * rule, restated for this workspace).
 */
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { type ITheme, Terminal } from '@xterm/xterm';

export const TERMINAL_FONT_FAMILY = "'JetBrains Mono', 'Red Hat Mono', monospace";
export const TERMINAL_FONT_SIZE = 13;

/** The addon list, exported for the tests and for documentation. */
export const TERMINAL_ADDONS = ['fit', 'webgl', 'web-links', 'unicode11', 'search'] as const;

export interface EngineOptions {
  fontFamily?: string;
  fontSize?: number;
  theme: ITheme;
}

export interface EngineSize {
  cols: number;
  rows: number;
}

export interface TerminalEngine {
  write(data: string | Uint8Array): void;
  /** Fits to the host and returns the new geometry. */
  fit(): EngineSize;
  /** Applies a palette to the existing emulator. */
  setTheme(theme: ITheme): void;
  onData(listener: (data: string) => void): { dispose: () => void };
  getSelection(): string;
  findNext(term: string): void;
  findPrevious(term: string): void;
  size(): EngineSize;
  dispose(): void;
}

export function createEngine(host: HTMLElement, options: EngineOptions): TerminalEngine {
  const terminal = new Terminal({
    fontFamily: options.fontFamily ?? TERMINAL_FONT_FAMILY,
    fontSize: options.fontSize ?? TERMINAL_FONT_SIZE,
    cursorBlink: true,
    cursorStyle: 'bar',
    lineHeight: 1.25,
    // Built-in box-drawing glyphs: the harness TUIs' frames stay crisp.
    customGlyphs: true,
    scrollback: 5000,
    theme: options.theme,
  });
  terminal.open(host);

  const fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);
  fitAddon.fit();

  // The WebGL renderer is an upgrade, never a requirement: a load failure or
  // a lost context falls back to xterm's default renderer without throwing.
  let webgl: WebglAddon | null = null;
  try {
    const addon = new WebglAddon();
    addon.onContextLoss(() => {
      addon.dispose();
    });
    terminal.loadAddon(addon);
    webgl = addon;
  } catch {
    // Default renderer.
  }

  terminal.loadAddon(new WebLinksAddon());

  try {
    terminal.loadAddon(new Unicode11Addon());
    terminal.unicode.activeVersion = '11';
  } catch {
    // Unicode 11 is unavailable; xterm's default width table stays.
  }

  const searchAddon = new SearchAddon();
  terminal.loadAddon(searchAddon);

  return {
    write(data) {
      terminal.write(data);
    },
    fit() {
      fitAddon.fit();
      return { cols: terminal.cols, rows: terminal.rows };
    },
    setTheme(theme) {
      // In place: never recreate the emulator on a palette change. The write
      // alone repaints only new cells — a live check showed the WebGL canvas
      // staying dark while the surrounding surface went light — so drop the
      // renderer's cached atlas and repaint the viewport.
      terminal.options.theme = theme;
      webgl?.clearTextureAtlas();
      terminal.refresh(0, terminal.rows - 1);
    },
    onData(listener) {
      return terminal.onData(listener);
    },
    getSelection() {
      return terminal.getSelection();
    },
    findNext(term) {
      searchAddon.findNext(term);
    },
    findPrevious(term) {
      searchAddon.findPrevious(term);
    },
    size() {
      return { cols: terminal.cols, rows: terminal.rows };
    },
    dispose() {
      terminal.dispose();
    },
  };
}
