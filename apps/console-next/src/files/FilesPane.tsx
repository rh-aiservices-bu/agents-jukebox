/**
 * The dock's Files panel (#522). Scope is the existing session Files API:
 * `uploads/` in and `outputs/` out. Opening the pane never starts the agent
 * and never fetches while it is stopped. A drop or a picked file is an
 * explicit action: on a stopped agent it starts the agent, waits for the
 * session channel (useWakeUpload), then uploads; rendering never starts
 * anything. Limits come from the list response; every failure goes through
 * the shared mapper, and a `files_unsupported` 409 hides the entry for the
 * agent.
 */
import { startAgent } from '@agents-jukebox/client-logic/agentApi';
import { ApiError } from '@agents-jukebox/client-logic/api';
import {
  createSession,
  downloadFileUrl,
  FILE_TOO_LARGE_MESSAGE,
  FILES_UNSUPPORTED_MESSAGE,
  listFiles,
  mapSessionError,
  TOO_MANY_FILES_MESSAGE,
  uploadFile,
} from '@agents-jukebox/client-logic/sessionApi';
import type {
  AgentSummary,
  FileLimitsInfo,
  FileListResponse,
  SessionFileDir,
} from '@agents-jukebox/shared';
import {
  type ChangeEvent,
  type DragEvent,
  type ReactElement,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useAgentsContext } from '../data/agents';
import { useWakeUpload, WAKE_UPLOAD_COPY, type WakeUploadTarget } from '../lib/useWakeUpload';

export interface FilesPaneProps {
  agent: AgentSummary;
  sessionId: string | undefined;
  /** Bumped after a chat turn reports file activity or an upload lands. */
  refreshKey: number;
  onOpenFile: (dir: SessionFileDir, name: string) => void;
  onUploaded?: () => void;
  onFilesUnsupported?: () => void;
  /** Reports the deployment limits the list response carries so the chat
   *  composer can refuse an over-limit attach before streaming it. */
  onLimits?: (limits: FileLimitsInfo) => void;
}

const STOPPED_COPY =
  'Files live in the session host. Opening this pane does not start the agent — Start, or dropping a file, does.';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function FilesPane(props: FilesPaneProps): ReactElement {
  const { agent, sessionId, refreshKey, onOpenFile, onUploaded, onFilesUnsupported, onLimits } =
    props;
  const { refresh: refreshAgents } = useAgentsContext();
  const agentId = agent.id;
  const running = agent.status === 'running';
  const [uploads, setUploads] = useState<FileListResponse | null>(null);
  const [outputs, setOutputs] = useState<FileListResponse | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [nonce, setNonce] = useState(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const noteFailure = (err: unknown): string => {
    if (err instanceof ApiError && err.code === 'files_unsupported') {
      setUnsupported(true);
      onFilesUnsupported?.();
      return FILES_UNSUPPORTED_MESSAGE;
    }
    return mapSessionError(err);
  };

  // A stopped agent is never queried: the list route needs the session
  // channel. Running + the refresh triggers are the whole fetch contract.
  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey and nonce are deliberate refetch triggers the body never reads; onLimits is the parent's stable setter.
  useEffect(() => {
    if (!running || unsupported) {
      setUploads(null);
      setOutputs(null);
      return;
    }
    let cancelled = false;
    setListError(null);
    void Promise.allSettled([listFiles(agentId, 'uploads'), listFiles(agentId, 'outputs')]).then(
      ([uploadResult, outputResult]) => {
        if (cancelled) return;
        if (uploadResult.status === 'fulfilled') {
          setUploads(uploadResult.value);
        } else {
          setListError(noteFailure(uploadResult.reason));
        }
        if (outputResult.status === 'fulfilled') {
          setOutputs(outputResult.value);
        } else {
          setListError(noteFailure(outputResult.reason));
        }
        // The deployment limits the Files route enforces: the composer gets
        // them from here so an over-limit attach is refused before streaming.
        const learned =
          uploadResult.status === 'fulfilled'
            ? uploadResult.value.limits
            : outputResult.status === 'fulfilled'
              ? outputResult.value.limits
              : undefined;
        if (learned !== undefined) onLimits?.(learned);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [running, unsupported, agentId, refreshKey, nonce]);

  const limits = uploads?.limits ?? outputs?.limits;

  // The target captured at gesture time: a later navigation must never
  // retarget a pending upload to another agent or conversation.
  const transfer = async (files: File[], target: WakeUploadTarget): Promise<void> => {
    setBusy(true);
    try {
      const targetSession = target.sessionId ?? (await createSession(target.agentId)).id;
      for (const file of files) {
        await uploadFile({
          agentId: target.agentId,
          path: file.name,
          sessionId: targetSession,
          count: files.length,
          file,
          onProgress: (loaded, total) => {
            setNote(
              `Uploading ${file.name}: ${total > 0 ? Math.round((loaded / total) * 100) : 0}%`,
            );
          },
        });
      }
      setNote(`${files.length} file${files.length === 1 ? '' : 's'} uploaded to ${target.dir}/`);
      await refreshAgents();
      onUploaded?.();
      setNonce((value) => value + 1);
    } catch (err) {
      setActionError(noteFailure(err));
    } finally {
      setBusy(false);
    }
  };

  const wake = useWakeUpload({
    target: { agentId, sessionId, dir: 'uploads' },
    running,
    channelState: agent.channelState,
    onUpload: transfer,
  });

  const requestUpload = (files: File[]): void => {
    if (files.length === 0 || busy || wake.waking) return;
    setActionError(null);
    setNote(null);
    wake.clear();
    if (limits !== undefined && files.length > limits.maxPerRequest) {
      setActionError(TOO_MANY_FILES_MESSAGE);
      return;
    }
    if (limits !== undefined && files.some((file) => file.size > limits.maxFileBytes)) {
      setActionError(FILE_TOO_LARGE_MESSAGE);
      return;
    }
    wake.request(files);
  };

  const start = async (): Promise<void> => {
    setBusy(true);
    setActionError(null);
    wake.clear();
    try {
      await startAgent(agentId);
      await refreshAgents();
    } catch (err) {
      setActionError(noteFailure(err));
    } finally {
      setBusy(false);
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setDragging(false);
    requestUpload([...event.dataTransfer.files]);
  };

  const onPick = (event: ChangeEvent<HTMLInputElement>): void => {
    const files = [...(event.target.files ?? [])];
    event.target.value = '';
    requestUpload(files);
  };

  const renderSection = (
    dir: SessionFileDir,
    response: FileListResponse | null,
  ): ReactElement[] => {
    const entries = response?.entries ?? [];
    return [
      <div className="file-section" key={dir}>
        <h4>
          {dir} <span className="tag">{dir === 'uploads' ? 'in' : 'out'}</span>
        </h4>
        {response?.truncated === true ? (
          <p className="muted" role="status">
            Showing the first {entries.length} files; the rest do not fit one listing.
          </p>
        ) : null}
        {entries.length === 0 ? (
          <p className="muted">No files in {dir}/ yet.</p>
        ) : (
          entries.map((entry) =>
            dir === 'outputs' ? (
              <div className="file" key={entry.name}>
                <a
                  href={downloadFileUrl(agentId, `${dir}/${entry.name}`)}
                  download={entry.name}
                  title={`Download ${entry.name}`}
                >
                  {entry.name}
                </a>
                <span className="meta">{formatBytes(entry.bytes)}</span>
                <button
                  type="button"
                  className="btn btn-quiet btn-small"
                  onClick={() => onOpenFile(dir, entry.name)}
                >
                  Preview
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="file"
                key={entry.name}
                onClick={() => onOpenFile(dir, entry.name)}
              >
                {entry.name}
                <span className="meta">{formatBytes(entry.bytes)}</span>
              </button>
            ),
          )
        )}
      </div>,
    ];
  };

  const shownError = actionError ?? wake.error;

  return (
    <div className="files-pane">
      <div className="preview-toolbar">
        <span className="muted">Upload files or download the agent&apos;s outputs.</span>
        <span className="grow" />
        <button
          type="button"
          className="btn btn-quiet btn-small"
          disabled={busy || wake.waking || !running || unsupported}
          onClick={() => setNonce((value) => value + 1)}
        >
          Refresh
        </button>
      </div>
      {unsupported ? (
        <div className="preview-notice" role="alert">
          {FILES_UNSUPPORTED_MESSAGE}
        </div>
      ) : (
        <>
          {listError !== null ? (
            <div className="error-banner" role="alert">
              {listError}
            </div>
          ) : null}
          {shownError !== null ? (
            <div className="error-banner" role="alert">
              {shownError}
            </div>
          ) : null}
          {note !== null ? (
            <p className="muted" role="status">
              {note}
            </p>
          ) : wake.waking ? (
            <p className="muted" role="status">
              {WAKE_UPLOAD_COPY}
            </p>
          ) : null}
          {running ? (
            <>
              {renderSection('uploads', uploads)}
              {renderSection('outputs', outputs)}
            </>
          ) : (
            <div className="stopped">
              <h4>Agent is stopped</h4>
              <p>{STOPPED_COPY}</p>
              <button
                type="button"
                className="btn btn-primary btn-small"
                disabled={busy || wake.waking}
                onClick={() => void start()}
              >
                Start
              </button>
            </div>
          )}
          {/* biome-ignore lint/a11y/useSemanticElements: drag-and-drop is a pointer gesture on a div; the nested Choose file button is the keyboard path, and a button cannot contain its own file input. */}
          <div
            className="dropzone"
            role="group"
            aria-label="Drop files to upload"
            data-active={dragging ? 'true' : 'false'}
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
          >
            Drop a file to upload to uploads/
            <br />
            <span className="muted">
              {running ? 'or' : 'a drop starts the agent, waits for its channel, then uploads'}
            </span>
            <br />
            <label className="btn btn-quiet btn-small">
              Choose file
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                aria-label="Choose files to upload"
                disabled={busy || wake.waking}
                onChange={onPick}
              />
            </label>
          </div>
        </>
      )}
    </div>
  );
}
