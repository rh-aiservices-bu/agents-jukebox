/**
 * The chat composer (#522): a 1–6 row textarea, Enter sends, Shift+Enter is a
 * newline, an IME-composing Enter never sends. Send is disabled while the
 * session is not live, a send is in flight, or the draft is empty; Cancel
 * appears only while a turn runs. Attach (button or drop) uploads to
 * `uploads/` through the shared XHR path. A stopped agent starts only from
 * an explicit gesture: the attach starts it, waits for the session channel
 * and then uploads (useWakeUpload); rendering the composer never starts
 * anything.
 */
import {
  FILE_TOO_LARGE_MESSAGE,
  FILE_TRANSFER_BUSY_MESSAGE,
  mapSessionError,
  TOO_MANY_FILES_MESSAGE,
  uploadFile,
} from '@agents-jukebox/client-logic/sessionApi';
import type { AgentChannelState } from '@agents-jukebox/shared';
import {
  type DragEvent,
  type KeyboardEvent,
  type ReactElement,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useWakeUpload, WAKE_UPLOAD_COPY, type WakeUploadTarget } from '../lib/useWakeUpload';

export interface ComposerProps {
  agentId: string;
  sessionId: string | undefined;
  value: string;
  onChange: (value: string) => void;
  onSend: () => Promise<void>;
  onCancel: () => void;
  /** #587 — the composer was touched (focus, first keystroke, or a click on
   *  a disabled composer): the parent wakes a stopped agent once. */
  onIntent?: () => void;
  disabled: boolean;
  sending: boolean;
  turnRunning: boolean;
  cancelling: boolean;
  running: boolean;
  /** The agent's chat-channel phase (#508); `undefined` = not carried. */
  channelState?: AgentChannelState | null;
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
    onIntent,
    disabled,
    sending,
    turnRunning,
    cancelling,
    running,
    channelState,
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

  // The target captured at gesture time: a later navigation must never
  // retarget a pending upload to another agent or conversation.
  const transfer = async (files: File[], target: WakeUploadTarget): Promise<void> => {
    const targetSession = target.sessionId;
    if (targetSession === undefined) {
      setUploadError(NO_SESSION_MESSAGE);
      return;
    }
    setUploading(true);
    try {
      for (const file of files) {
        await uploadFile({
          agentId: target.agentId,
          path: file.name,
          sessionId: targetSession,
          count: files.length,
          file,
          onProgress: (loaded, total) => {
            setUploadNote(
              `Uploading ${file.name}: ${total > 0 ? Math.round((loaded / total) * 100) : 0}%`,
            );
          },
        });
      }
      setUploadNote(
        `${files.length} file${files.length === 1 ? '' : 's'} uploaded to ${target.dir}/`,
      );
      onUploaded?.();
    } catch (err) {
      setUploadError(mapSessionError(err));
    } finally {
      setUploading(false);
    }
  };

  const wake = useWakeUpload({
    target: { agentId, sessionId, dir: 'uploads' },
    running,
    channelState,
    onUpload: transfer,
  });

  const upload = (files: File[]): void => {
    if (files.length === 0 || uploading || wake.waking) return;
    setUploadError(null);
    setUploadNote(null);
    wake.clear();
    if (sessionId === undefined) {
      setUploadError(NO_SESSION_MESSAGE);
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
    wake.request(files);
  };

  const onDrop = (event: DragEvent<HTMLFormElement>): void => {
    event.preventDefault();
    setDragging(false);
    upload([...event.dataTransfer.files]);
  };

  const busy = uploading || sending || wake.waking;
  const shownError = uploadError ?? wake.error;
  return (
    <form
      className={`composer${dragging ? ' composer-drop' : ''}`}
      // #587 — a click into the composer is intent even while the textarea
      // is disabled (no live session); the parent's once-guard dedupes with
      // the focus/keystroke path.
      onPointerDown={onIntent}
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
        onChange={(event) => {
          onIntent?.();
          onChange(event.target.value);
        }}
        onFocus={onIntent}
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
          upload(files);
        }}
      />
      <button
        type="button"
        className="btn btn-quiet btn-small"
        disabled={uploading || wake.waking}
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
      {uploading ? null : wake.waking ? (
        <span className="composer-status" role="status">
          {WAKE_UPLOAD_COPY}
        </span>
      ) : null}
      {uploadNote !== null ? (
        <span className="composer-status" role="status">
          {uploadNote}
        </span>
      ) : null}
      {shownError !== null ? (
        <span className="composer-status warn-line" role="alert">
          {shownError}
        </span>
      ) : null}
    </form>
  );
}
