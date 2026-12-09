/**
 * The chat composer (#522): a 1–6 row textarea, Enter sends, Shift+Enter is a
 * newline, an IME-composing Enter never sends. Send is disabled while the
 * session is not live, a send is in flight, or the draft is empty; Cancel
 * appears only while a turn runs. Attach (button or drop) uploads to
 * `uploads/` through the shared XHR path — a stopped agent shows the mapped
 * `agent_not_running` copy and is never started from here (the wake-on-action
 * rule: a render or an attach is not a Start).
 */
import {
  AGENT_NOT_RUNNING_MESSAGE,
  FILE_TOO_LARGE_MESSAGE,
  FILE_TRANSFER_BUSY_MESSAGE,
  mapSessionError,
  TOO_MANY_FILES_MESSAGE,
  uploadFile,
} from '@agents-jukebox/client-logic/sessionApi';
import {
  type DragEvent,
  type KeyboardEvent,
  type ReactElement,
  useEffect,
  useRef,
  useState,
} from 'react';

export interface ComposerProps {
  agentId: string;
  sessionId: string | undefined;
  value: string;
  onChange: (value: string) => void;
  onSend: () => Promise<void>;
  onCancel: () => void;
  disabled: boolean;
  sending: boolean;
  turnRunning: boolean;
  cancelling: boolean;
  running: boolean;
  /** Bumped after a successful upload so the Files pane refetches. */
  onUploaded?: () => void;
  /** The deployment limits from the last files list, when known. */
  maxFileBytes?: number;
  maxPerRequest?: number;
}

const NO_SESSION_MESSAGE = 'Open or start a conversation before attaching a file.';

export function Composer(props: ComposerProps): ReactElement {
  const {
    agentId,
    sessionId,
    value,
    onChange,
    onSend,
    onCancel,
    disabled,
    sending,
    turnRunning,
    cancelling,
    running,
    onUploaded,
    maxFileBytes,
    maxPerRequest,
  } = props;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const wasSendingRef = useRef(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadNote, setUploadNote] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (wasSendingRef.current && !sending) {
      textareaRef.current?.focus();
    }
    wasSendingRef.current = sending;
  }, [sending]);

  const submit = (): void => {
    void onSend().then(
      () => textareaRef.current?.focus(),
      () => textareaRef.current?.focus(),
    );
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };

  const upload = async (files: File[]): Promise<void> => {
    if (files.length === 0 || uploading) return;
    setUploadError(null);
    setUploadNote(null);
    if (sessionId === undefined) {
      setUploadError(NO_SESSION_MESSAGE);
      return;
    }
    if (!running) {
      setUploadError(AGENT_NOT_RUNNING_MESSAGE);
      return;
    }
    if (maxPerRequest !== undefined && files.length > maxPerRequest) {
      setUploadError(TOO_MANY_FILES_MESSAGE);
      return;
    }
    if (maxFileBytes !== undefined && files.some((file) => file.size > maxFileBytes)) {
      setUploadError(FILE_TOO_LARGE_MESSAGE);
      return;
    }
    setUploading(true);
    try {
      for (const file of files) {
        await uploadFile({
          agentId,
          path: file.name,
          sessionId,
          count: files.length,
          file,
          onProgress: (loaded, total) => {
            setUploadNote(
              `Uploading ${file.name}: ${total > 0 ? Math.round((loaded / total) * 100) : 0}%`,
            );
          },
        });
      }
      setUploadNote(`${files.length} file${files.length === 1 ? '' : 's'} uploaded to uploads/`);
      onUploaded?.();
    } catch (err) {
      setUploadError(mapSessionError(err));
    } finally {
      setUploading(false);
    }
  };

  const onDrop = (event: DragEvent<HTMLFormElement>): void => {
    event.preventDefault();
    setDragging(false);
    void upload([...event.dataTransfer.files]);
  };

  const busy = uploading || sending;
  return (
    <form
      className={`composer${dragging ? ' composer-drop' : ''}`}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      <label className="sr-only" htmlFor="aj-next-prompt">
        Message the agent
      </label>
      <textarea
        id="aj-next-prompt"
        ref={textareaRef}
        rows={1}
        placeholder="Message the agent…"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={handleKeyDown}
        disabled={disabled || sending}
      />
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        aria-label="Attach files"
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = '';
          void upload(files);
        }}
      />
      <button
        type="button"
        className="btn btn-quiet btn-small"
        disabled={uploading}
        onClick={() => fileInputRef.current?.click()}
      >
        Attach
      </button>
      {turnRunning ? (
        <button
          type="button"
          className="btn btn-quiet btn-small"
          aria-label="Cancel the running turn"
          disabled={cancelling}
          onClick={onCancel}
        >
          Cancel
        </button>
      ) : null}
      <button
        type="submit"
        className="btn btn-primary"
        disabled={disabled || busy || value.trim() === ''}
      >
        Send
      </button>
      {uploading ? <span className="composer-status">{FILE_TRANSFER_BUSY_MESSAGE}</span> : null}
      {uploadNote !== null ? (
        <span className="composer-status" role="status">
          {uploadNote}
        </span>
      ) : null}
      {uploadError !== null ? (
        <span className="composer-status warn-line" role="alert">
          {uploadError}
        </span>
      ) : null}
    </form>
  );
}
