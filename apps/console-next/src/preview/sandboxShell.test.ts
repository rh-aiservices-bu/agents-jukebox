/**
 * The served preview shell (#522) is a security boundary: it accepts render
 * messages ONLY from its parent, writes only string HTML, never forwards a
 * blocked URL, and announces load. This suite extracts the inline script from
 * the shipped `public/sandbox.html` and runs it against a fake window and
 * document, so the shipped bytes are what is tested.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const HTML = readFileSync(resolve(process.cwd(), 'public/sandbox.html'), 'utf8');

interface ShellHarness {
  listeners: Map<string, (event: unknown) => void>;
  parent: { postMessage: ReturnType<typeof vi.fn> };
  document: {
    open: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
  window: { parent: { postMessage: ReturnType<typeof vi.fn> } };
}

function runShell(): ShellHarness {
  const match = /<script>([\s\S]*?)<\/script>/.exec(HTML);
  if (match?.[1] === undefined) throw new Error('sandbox.html has no inline script');
  const listeners = new Map<string, (event: unknown) => void>();
  const parent = { postMessage: vi.fn() };
  const document = { open: vi.fn(), write: vi.fn(), close: vi.fn() };
  const addEventListener = (type: string, listener: (event: unknown) => void): void => {
    listeners.set(type, listener);
  };
  const window = { parent };
  const run = new Function('addEventListener', 'document', 'parent', 'window', match[1]) as (
    add: typeof addEventListener,
    doc: typeof document,
    p: typeof parent,
    w: typeof window,
  ) => void;
  run(addEventListener, document, parent, window);
  return { listeners, parent, document, window };
}

describe('preview sandbox shell', () => {
  it('announces preview-ready on load', () => {
    const shell = runShell();
    expect(shell.parent.postMessage).toHaveBeenCalledWith({ type: 'preview-ready' }, '*');
  });

  it('renders a string document from the parent', () => {
    const shell = runShell();
    const message = shell.listeners.get('message');
    expect(message).toBeDefined();
    message?.({ source: shell.window.parent, data: { type: 'render', html: '<p>ok</p>' } });
    expect(shell.document.open).toHaveBeenCalledTimes(1);
    expect(shell.document.write).toHaveBeenCalledWith('<p>ok</p>');
    expect(shell.document.close).toHaveBeenCalledTimes(1);
  });

  it('ignores a message from another source', () => {
    const shell = runShell();
    shell.listeners.get('message')?.({ source: {}, data: { type: 'render', html: '<p>no</p>' } });
    expect(shell.document.write).not.toHaveBeenCalled();
  });

  it('ignores a non-string html payload', () => {
    const shell = runShell();
    shell.listeners.get('message')?.({
      source: shell.window.parent,
      data: { type: 'render', html: { toString: () => '<p>no</p>' } },
    });
    shell.listeners.get('message')?.({ source: shell.window.parent, data: { type: 'other' } });
    shell.listeners.get('message')?.({ source: shell.window.parent, data: null });
    expect(shell.document.write).not.toHaveBeenCalled();
  });

  it('registers no CSP listener: document.write drops the shell window listeners', () => {
    // Verified in Chromium: `document.open()/write()/close()` replaces the
    // document and its listeners, so a listener registered here never sees a
    // violation from the written page. The app decides the notice from the
    // source instead (`usesExternalContent`), and the shell never forwards a
    // blocked URL.
    const shell = runShell();
    expect(shell.listeners.has('securitypolicyviolation')).toBe(false);
    expect(HTML).not.toContain('preview-blocked-external');
  });

  it('embeds no external origin in the shell itself', () => {
    expect(HTML).not.toMatch(/https?:\/\//);
    expect(HTML).not.toContain('<iframe');
    expect(HTML).not.toContain('allow-same-origin');
  });

  it('ships the shell but never the hostile fixture', () => {
    expect(existsSync(resolve(process.cwd(), 'public/sandbox.html'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'public/hostile.html'))).toBe(false);
    expect(existsSync(resolve(process.cwd(), 'test-fixtures/hostile.html'))).toBe(true);
  });
});
