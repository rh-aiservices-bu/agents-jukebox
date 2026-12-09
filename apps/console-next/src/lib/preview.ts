/**
 * Preview dispatch (#522): which renderer a listed file gets. Generated or
 * listed files only — HTML always goes through the sandboxed frame, never the
 * app DOM. Pure, tested.
 */
export const PREVIEW_MAX_BYTES = 5 * 1024 * 1024;
export const PREVIEW_MAX_ROWS = 500;
export const PREVIEW_MAX_COLUMNS = 40;

export type PreviewRenderer = 'text' | 'markdown' | 'image' | 'csv' | 'html' | 'none';

const MARKDOWN: Record<string, true> = { md: true, markdown: true };
const IMAGE: Record<string, true> = {
  png: true,
  jpg: true,
  jpeg: true,
  gif: true,
  webp: true,
  avif: true,
  bmp: true,
  ico: true,
  svg: true,
};
const CSV: Record<string, true> = { csv: true };
const HTML: Record<string, true> = { html: true, htm: true };
const TEXT: Record<string, true> = {
  txt: true,
  log: true,
  json: true,
  jsonl: true,
  yaml: true,
  yml: true,
  toml: true,
  ini: true,
  conf: true,
  cfg: true,
  tsv: true,
  sql: true,
  xml: true,
  css: true,
  js: true,
  jsx: true,
  ts: true,
  tsx: true,
  py: true,
  sh: true,
  bash: true,
  rs: true,
  go: true,
  java: true,
  c: true,
  h: true,
  cpp: true,
  rb: true,
  php: true,
  diff: true,
  patch: true,
};

export function rendererFor(name: string): PreviewRenderer {
  const dot = name.lastIndexOf('.');
  const extension = dot === -1 ? '' : name.slice(dot + 1).toLowerCase();
  if (HTML[extension] === true) return 'html';
  if (CSV[extension] === true) return 'csv';
  if (MARKDOWN[extension] === true) return 'markdown';
  if (IMAGE[extension] === true) return 'image';
  if (TEXT[extension] === true) return 'text';
  return 'none';
}

/** A `Content-Length` or decoded length above the cap is not previewed. */
export function isPreviewTooLarge(bytes: number): boolean {
  return bytes > PREVIEW_MAX_BYTES;
}

/**
 * The preview frame blocks every external origin (`default-src 'none'`), but
 * the parent cannot observe the frame's CSP violations: the shell fills the
 * frame with `document.write`, which drops the window listeners registered
 * before it (verified in Chromium — a listener added inside the written
 * document fires, the shell's never does). So the "external content is
 * blocked" notice is decided from the document source: any absolute http(s)
 * reference cannot load in the frame.
 */
const EXTERNAL_REFERENCE = /https?:\/\//i;

export function usesExternalContent(html: string): boolean {
  return EXTERNAL_REFERENCE.test(html);
}
