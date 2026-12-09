/**
 * Drop-to-wake (#522, S25 § 4). A file gesture is an explicit action, so a
 * stopped agent is started from the gesture handler (never from an effect)
 * and the upload continues once the polled agent reports `running` with a
 * live session channel (`channelState === 'connected'`; an absent field — a
 * read without the phase — falls back to `running`). The wait is bounded
 * like the chat's wake: this path has no server-supplied deadline.
 *
 * A gesture is bound to the view target it was made on — agent, session and
 * destination directory — at drop time. Every queue carries the generation it
 * was created in: a target change, a newer gesture, a timeout or an unmount
 * advances it, and every asynchronous callback (the start, the wait's timer)
 * checks its generation before writing state, so an obsolete request can never
 * clear the current queue, replace the current view's error or gate the new
 * view. A cancelled queue is reported through the app-level notice store —
 * the notice outlives the view that dropped it (navigation, a closed dock, a
 * tab switch) — while a start refusal or the wait's timeout stays a view
 * error.
 */
import {
  mapLifecycleError,
  SESSION_CHANNEL_UNAVAILABLE_MESSAGE,
  startAgent,
} from '@agents-jukebox/client-logic/agentApi';
import type { AgentChannelState, SessionFileDir } from '@agents-jukebox/shared';
import { useEffect, useRef, useState } from 'react';
import { notifyNotice } from '../data/notices';

export const WAKE_UPLOAD_TIMEOUT_MS = 120_000;
export const WAKE_UPLOAD_TIMEOUT_MESSAGE =
  'The agent did not start in time. Start it, then try the upload again.';
export const WAKE_UPLOAD_TARGET_CHANGED_MESSAGE =
  'The view changed before the upload started, so the file was not sent. Drop it again here.';
export const WAKE_UPLOAD_CANCELLED_MESSAGE =
  'The view closed before the upload started, so the file was not sent.';
export const WAKE_UPLOAD_COPY = 'Starting the agent to upload…';

/** The view a gesture belongs to; captured by `request`, never re-read. */
export interface WakeUploadTarget {
  agentId: string;
  sessionId: string | undefined;
  dir: SessionFileDir;
}

export interface WakeUploadOptions {
  /** The render's view target (the dock's agent/session/directory). */
  target: WakeUploadTarget;
  running: boolean;
  /** `undefined` = the read carries no channel phase (proceed on `running`). */
  channelState?: AgentChannelState | null;
  /** Receives the target captured at gesture time, not the current props. */
  onUpload: (files: File[], target: WakeUploadTarget) => Promise<void>;
}

export interface WakeUpload {
  /** True from the gesture until the upload starts, the start fails or the wait ends. */
  waking: boolean;
  /** The start/wait failure (fixed copy), cleared by the next gesture. A
   *  cancelled queue is an app-level notice, not a view error. */
  error: string | null;
  /** The gesture seam: starts the agent when needed, then hands the files on. */
  request: (files: File[]) => void;
  /** Drops a stale failure banner (a competing Start, a new gesture). */
  clear: () => void;
}

interface PendingUpload {
  files: File[];
  target: WakeUploadTarget;
}

export function useWakeUpload({
  target,
  running,
  channelState,
  onUpload,
}: WakeUploadOptions): WakeUpload {
  const { agentId, sessionId, dir } = target;
  const [pending, setPending] = useState<PendingUpload | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const deadline = useRef(0);
  const uploadRef = useRef(onUpload);
  uploadRef.current = onUpload;
  // The queue's generation. A gesture stamps its queue with the next value and
  // a target change, a timeout or an unmount advances it; a callback from a
  // superseded generation writes no state at all.
  const generation = useRef(0);
  const pendingRef = useRef<PendingUpload | null>(null);
  pendingRef.current = pending;

  const ready = running && (channelState === undefined || channelState === 'connected');

  const request = (files: File[]): void => {
    if (files.length === 0 || pending !== null) return;
    setError(null);
    const captured: WakeUploadTarget = { agentId, sessionId, dir };
    if (ready) {
      void uploadRef.current(files, captured);
      return;
    }
    const generationAtGesture = generation.current + 1;
    generation.current = generationAtGesture;
    const queued: PendingUpload = { files, target: captured };
    pendingRef.current = queued;
    deadline.current = Date.now() + WAKE_UPLOAD_TIMEOUT_MS;
    setPending(queued);
    if (running) return; // up, only the channel phase is missing
    setStarting(true);
    void startAgent(agentId).then(
      () => {
        // A superseded start must not clear the new view's starting flag.
        if (generation.current !== generationAtGesture) return;
        setStarting(false);
      },
      (err) => {
        // A superseded refusal must not clear or repaint the current queue.
        if (generation.current !== generationAtGesture) return;
        generation.current += 1;
        pendingRef.current = null;
        setStarting(false);
        setPending(null);
        setError(mapLifecycleError(err));
      },
    );
  };

  // The gesture already started the agent; this effect only continues the
  // upload once the poll reports the channel the Files route needs. The
  // captured target is compared first — even while the start is in flight —
  // so navigation discards the queue instead of handing it to whatever view
  // this hook now renders for; the notice goes to the shell so it survives
  // the view that dropped the file.
  useEffect(() => {
    if (pending === null) return;
    const captured = pending.target;
    if (captured.agentId !== agentId || captured.sessionId !== sessionId || captured.dir !== dir) {
      generation.current += 1;
      pendingRef.current = null;
      setPending(null);
      setStarting(false);
      setError(null);
      notifyNotice(WAKE_UPLOAD_TARGET_CHANGED_MESSAGE);
      return;
    }
    if (starting) return;
    if (channelState === 'unavailable') {
      generation.current += 1;
      pendingRef.current = null;
      setPending(null);
      setError(SESSION_CHANNEL_UNAVAILABLE_MESSAGE);
      return;
    }
    if (!running) return;
    if (channelState !== undefined && channelState !== 'connected') return;
    generation.current += 1;
    pendingRef.current = null;
    setPending(null);
    void uploadRef.current(pending.files, captured);
  }, [pending, starting, running, channelState, agentId, sessionId, dir]);

  // The chat bounds its wake with the server's wait; this gesture has no
  // server-supplied bound, so the same two-minute fallback applies. The timer
  // carries its queue's generation: once that queue is gone, firing late must
  // not erase the queue that replaced it.
  useEffect(() => {
    if (pending === null) return;
    const generationAtWait = generation.current;
    const timer = setTimeout(
      () => {
        if (generation.current !== generationAtWait) return;
        generation.current += 1;
        pendingRef.current = null;
        setPending(null);
        setStarting(false);
        setError(WAKE_UPLOAD_TIMEOUT_MESSAGE);
      },
      Math.max(0, deadline.current - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [pending]);

  // The queue belongs to this mount: leaving the view cancels it and says so
  // through the shell, because the view can no longer show it. The generation
  // bump turns any in-flight start or timer callback into a no-op, and the
  // next mount starts with no queue.
  useEffect(() => {
    return () => {
      if (pendingRef.current === null) return;
      generation.current += 1;
      pendingRef.current = null;
      notifyNotice(WAKE_UPLOAD_CANCELLED_MESSAGE);
    };
  }, []);

  const clear = (): void => setError(null);

  return { waking: pending !== null, error, request, clear };
}
