/**
 * Sandboxed preview (#522). Generated/listed files only: text, Markdown,
 * images and CSV render directly; HTML goes into the served sandbox shell
 * (`sandbox="allow-scripts"`, no allow-same-origin, its own `sandbox` CSP with
 * every external origin blocked). The app posts only to its own
 * `contentWindow` and accepts messages only from it. The agent is started by
 * an explicit action, never by opening the pane.
 */
import { ApiError, errorFromJson } from '@agents-jukebox/client-logic/api';
import { downloadFileUrl, mapSessionError } from '@agents-jukebox/client-logic/sessionApi';
import type { AgentSummary } from '@agents-jukebox/shared';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { themeAssetUrl } from '../app/paths';
import { MARKDOWN_COMPONENTS, MARKDOWN_REHYPE_PLUGINS } from '../chat/sanitize';
import { parseCsv } from '../lib/csv';
import { isPreviewTooLarge, rendererFor, usesExternalContent } from '../lib/preview';

export interface PreviewFile {
  dir: 'uploads' | 'outputs';
  name: string;
}

export interface PreviewPaneProps {
  agent: AgentSummary;
  file: PreviewFile | null;
  /** Refetch trigger after a turn or an upload reported file activity. */
  refreshKey?: number;
  /** Explicit user action (the Start button); never called on render. */
  onStart?: () => Promise<void>;
}

type PreviewState =
  | { phase: 'empty' }
  | { phase: 'stopped' }
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'text'; text: string }
  | { phase: 'markdown'; text: string }
  | { phase: 'csv'; text: string }
  | { phase: 'image'; url: string }
  | { phase: 'html'; html: string };

const TOO_LARGE_MESSAGE = 'This file is too large to preview.';
const BINARY_MESSAGE = 'This file type has no preview. Download it to open it.';
const EXTERNAL_BLOCKED_MESSAGE =
  'This page uses external content (a CDN or a remote file), which is blocked in the preview.';
const REMARK_PLUGINS = [remarkGfm];

export function PreviewPane(props: PreviewPaneProps): ReactElement {
  const { agent, file, refreshKey = 0, onStart } = props;
  const [state, setState] = useState<PreviewState>(
    file === null ? { phase: 'empty' } : { phase: 'loading' },
  );
  const [externalBlocked, setExternalBlocked] = useState(false);
  const [probe, setProbe] = useState<string | null>(null);
  const [frameLoaded, setFrameLoaded] = useState(false);
  const [starting, setStarting] = useState(false);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const dir = file?.dir;
  const name = file?.name;

  // biome-ignore lint/correctness/useExhaustiveDependencies: file is read through its primitive dir/name; agent identity changes on every poll, so depending on the object would refetch the file twice a second.
  useEffect(() => {
    setExternalBlocked(false);
    setProbe(null);
    setFrameLoaded(false);
    if (file === null) {
      setState({ phase: 'empty' });
      return;
    }
    if (agent.status !== 'running') {
      setState({ phase: 'stopped' });
      return;
    }
    const renderer = rendererFor(file.name);
    if (renderer === 'none') {
      setState({ phase: 'error', message: BINARY_MESSAGE });
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    let objectUrl: string | null = null;
    setState({ phase: 'loading' });

    void (async () => {
      let response: Response;
      try {
        response = await fetch(downloadFileUrl(agent.id, `${file.dir}/${file.name}`), {
          credentials: 'same-origin',
          signal: controller.signal,
        });
      } catch {
        if (!cancelled && !controller.signal.aborted) {
          setState({
            phase: 'error',
            message: mapSessionError(
              new ApiError(0, 'network_error', 'The server could not be reached.'),
            ),
          });
        }
        return;
      }
      if (!response.ok) {
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          body = undefined;
        }
        if (!cancelled) {
          setState({
            phase: 'error',
            message: mapSessionError(errorFromJson(response.status, body)),
          });
        }
        return;
      }
      const declared = Number(response.headers.get('content-length') ?? '');
      if (Number.isFinite(declared) && declared > 0 && isPreviewTooLarge(declared)) {
        if (!cancelled) setState({ phase: 'error', message: TOO_LARGE_MESSAGE });
        return;
      }
      const buffer = await response.arrayBuffer();
      if (cancelled) return;
      if (isPreviewTooLarge(buffer.byteLength)) {
        setState({ phase: 'error', message: TOO_LARGE_MESSAGE });
        return;
      }
      const contentType = response.headers.get('content-type') ?? '';
      if (renderer === 'image') {
        objectUrl = URL.createObjectURL(
          new Blob([buffer], { type: contentType.startsWith('image/') ? contentType : 'image/*' }),
        );
        setState({ phase: 'image', url: objectUrl });
        return;
      }
      const text = new TextDecoder().decode(buffer);
      if (renderer === 'markdown') setState({ phase: 'markdown', text });
      else if (renderer === 'csv') setState({ phase: 'csv', text });
      else if (renderer === 'html') {
        setState({ phase: 'html', html: text });
        // The frame's own violation events never reach the parent (see
        // `usesExternalContent`); decide from the source.
        if (usesExternalContent(text)) setExternalBlocked(true);
      } else setState({ phase: 'text', text });
    })();

    return () => {
      cancelled = true;
      controller.abort();
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl);
    };
  }, [agent.id, agent.status, dir, name, refreshKey]);

  // The shell accepts only its parent's messages; the app accepts only its own
  // frame's messages. The frame's origin is opaque, so the target is '*'.
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const frame = frameRef.current;
      if (frame === null || event.source !== frame.contentWindow) return;
      const data = event.data as { type?: unknown; out?: unknown } | null;
      if (data?.type === 'preview-probe') {
        setProbe(JSON.stringify(data.out ?? null, null, 2).slice(0, 4000));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // Post after the shell reports load; a new file remounts the frame.
  useEffect(() => {
    if (state.phase !== 'html' || !frameLoaded) return;
    frameRef.current?.contentWindow?.postMessage({ type: 'render', html: state.html }, '*');
  }, [state, frameLoaded]);

  const start = async (): Promise<void> => {
    if (onStart === undefined) return;
    setStarting(true);
    try {
      await onStart();
    } finally {
      setStarting(false);
    }
  };

  if (state.phase === 'empty') {
    return <p className="muted">Choose a file in Files to preview it here.</p>;
  }
  if (state.phase === 'stopped') {
    return (
      <div className="stopped">
        <h4>Agent is stopped</h4>
        <p>Start the agent to preview its files. Opening this pane does not start it.</p>
        {onStart === undefined ? null : (
          <button
            type="button"
            className="btn btn-primary btn-small"
            disabled={starting}
            onClick={() => void start()}
          >
            Start
          </button>
        )}
      </div>
    );
  }
  if (state.phase === 'loading') {
    return (
      <p className="muted" role="status">
        Loading the file…
      </p>
    );
  }
  if (state.phase === 'error') {
    return (
      <div>
        <div className="error-banner" role="alert">
          {state.message}
        </div>
        {file === null ? null : (
          <p>
            <a href={downloadFileUrl(agent.id, `${file.dir}/${file.name}`)} download={file.name}>
              Download {file.name}
            </a>
          </p>
        )}
      </div>
    );
  }
  if (state.phase === 'image') {
    return <img className="preview-image" src={state.url} alt={file?.name ?? 'Preview'} />;
  }
  if (state.phase === 'text') {
    return <pre className="preview-text">{state.text}</pre>;
  }
  if (state.phase === 'markdown') {
    return (
      <div className="preview-markdown">
        <Markdown
          remarkPlugins={REMARK_PLUGINS}
          rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
          skipHtml
          components={MARKDOWN_COMPONENTS}
        >
          {state.text}
        </Markdown>
      </div>
    );
  }
  if (state.phase === 'csv') {
    const table = parseCsv(state.text);
    // Content+position ids: stable within one parse and free of the
    // array-index key antipattern (a repeated cell keeps its own slot).
    const keyed = table.rows.map((row, rowIndex) => ({
      id: `${rowIndex}:${row.join('\u0001')}`,
      cells: row.map((cell, cellIndex) => ({ id: `${cellIndex}:${cell}`, cell })),
    }));
    const header = keyed[0];
    return (
      <div>
        {table.truncated ? (
          <p className="muted" role="status">
            Showing the first rows and columns of a larger table.
          </p>
        ) : null}
        <table className="preview-table">
          {header === undefined ? null : (
            <thead>
              <tr>
                {header.cells.map((cell) => (
                  <th key={cell.id}>{cell.cell}</th>
                ))}
              </tr>
            </thead>
          )}
          <tbody>
            {keyed.slice(1).map((row) => (
              <tr key={row.id}>
                {row.cells.map((cell) => (
                  <td key={cell.id}>{cell.cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  return (
    <div>
      <iframe
        key={`${dir ?? ''}/${name ?? ''}`}
        ref={frameRef}
        className="preview-frame"
        title="Sandboxed preview"
        sandbox="allow-scripts"
        src={themeAssetUrl('sandbox.html')}
        onLoad={() => setFrameLoaded(true)}
      />
      {externalBlocked ? (
        <p className="preview-notice" role="status">
          {EXTERNAL_BLOCKED_MESSAGE}
        </p>
      ) : null}
      {probe === null ? null : (
        <details className="probe">
          <summary>Sandbox diagnostics</summary>
          <pre>{probe}</pre>
        </details>
      )}
    </div>
  );
}
