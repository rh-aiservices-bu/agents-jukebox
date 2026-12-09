/**
 * Drop-to-wake (#522, S25 § 4). A file gesture is an explicit action, so a
 * stopped agent is started from the gesture handler (never from an effect)
 * and the upload continues once the polled agent reports `running` with a
 * live session channel (`channelState === 'connected'`; an absent field — a
 * read without the phase — falls back to `running`). The wait is bounded
 * like the chat's wake: this path has no server-supplied deadline.
 *
 * A gesture is bound to the view target it was made on — agent, session and
 * destination directory — at drop time. Every queue is stamped with the
 * generation it was created in: a target change, a newer gesture, a timeout, a
 * refusal, a handoff or an unmount advances it, and every asynchronous callback
 * (the start, the wait's timer) compares that stamp before writing state, so
 * an obsolete request can never clear the current queue, replace the current
 * view's error or gate the new view.
 *
 * A queue is never dropped silently: the single `dropQueue` helper cancels its
 * timer, clears it and reports it through the app-level notice store at the
 * drop site, so the message survives the view that dropped it (navigation, a
 * closed dock, a tab switch, an unmount) and a refusal or timeout that lands
 * just before React runs a passive cleanup is still reported. The unmount
 * cleanup only drops a queue that still belongs to its own generation, and
 * dropping an already-dropped queue is a no-op, so no path can lose the
 * message or announce it twice.
 */
import {
  mapLifecycleError,
  SESSION_CHANNEL_UNAVAILABLE_MESSAGE,
  startAgent,
} from '@agents-jukebox/client-logic/agentApi';
import type { AgentChannelState, SessionFileDir } from '@agents-jukebox/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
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
  /** The generation this queue was created in; callbacks compare this stamp,
   *  never the mutable current value. */
  generation: number;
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
  // The newest queue's generation. A gesture stamps its queue with the next
  // value and every drop advances it; a callback from a superseded queue writes
  // no state at all.
  const generation = useRef(0);
  const pendingRef = useRef<PendingUpload | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const ready = running && (channelState === undefined || channelState === 'connected');

  // The one exit for a dropped queue, used at every drop site so the notice is
  // emitted where the queue is dropped — never later in a passive cleanup that
  // a refusal or timer can beat. A queue that is no longer current (already
  // dropped, superseded or handed off) is a no-op: an old callback can neither
  // drop the queue that replaced it nor announce the same drop twice.
  const dropQueue = useCallback((queued: PendingUpload | null, message: string): boolean => {
    if (
      queued === null ||
      pendingRef.current !== queued ||
      queued.generation !== generation.current
    ) {
      return false;
    }
    pendingRef.current = null;
    generation.current += 1;
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    setPending(null);
    setStarting(false);
    notifyNotice(message);
    return true;
  }, []);

  const request = (files: File[]): void => {
    if (files.length === 0 || pendingRef.current !== null) return;
    setError(null);
    const captured: WakeUploadTarget = { agentId, sessionId, dir };
    if (ready) {
      void uploadRef.current(files, captured);
      return;
    }
    const generationAtGesture = generation.current + 1;
    generation.current = generationAtGesture;
    const queued: PendingUpload = {
      files,
      target: captured,
      generation: generationAtGesture,
    };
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
        // The refusal drops its own queue and reports it here; a superseded
        // refusal is a no-op and must not clear or repaint the current queue.
        const message = mapLifecycleError(err);
        if (dropQueue(queued, message)) setError(message);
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
    if (pending === null || pendingRef.current !== pending) return;
    const captured = pending.target;
    if (captured.agentId !== agentId || captured.sessionId !== sessionId || captured.dir !== dir) {
      if (dropQueue(pending, WAKE_UPLOAD_TARGET_CHANGED_MESSAGE)) setError(null);
      return;
    }
    if (starting) return;
    if (channelState === 'unavailable') {
      if (dropQueue(pending, SESSION_CHANNEL_UNAVAILABLE_MESSAGE)) {
        setError(SESSION_CHANNEL_UNAVAILABLE_MESSAGE);
      }
      return;
    }
    if (!running) return;
    if (channelState !== undefined && channelState !== 'connected') return;
    // The queue becomes the upload: clear it without a notice, advance the
    // generation and drop the timer so the start callbacks and the wait are
    // inert from here on.
    generation.current += 1;
    pendingRef.current = null;
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    setPending(null);
    void uploadRef.current(pending.files, captured);
  }, [pending, starting, running, channelState, agentId, sessionId, dir, dropQueue]);

  // The chat bounds its wake with the server's wait; this gesture has no
  // server-supplied bound, so the same two-minute fallback applies. The
  // callback carries its queue and the queue carries its stamp: a timer that
  // fires after a drop — even before React runs the effect cleanup — compares
  // against its own generation and writes nothing.
  useEffect(() => {
    if (pending === null || pendingRef.current !== pending) return;
    const queued = pending;
    const timerId = setTimeout(
      () => {
        if (dropQueue(queued, WAKE_UPLOAD_TIMEOUT_MESSAGE)) {
          setError(WAKE_UPLOAD_TIMEOUT_MESSAGE);
        }
      },
      Math.max(0, deadline.current - Date.now()),
    );
    timer.current = timerId;
    return () => {
      clearTimeout(timerId);
      if (timer.current === timerId) timer.current = null;
    };
  }, [pending, dropQueue]);

  // The queue belongs to this mount: leaving the view drops it and says so
  // through the shell, because the view can no longer show it. Only a queue
  // that still belongs to its own generation is dropped; a queue a refusal or
  // the timer already dropped announced itself at that drop site, so this
  // cleanup adds nothing.
  useEffect(() => {
    return () => {
      const queued = pendingRef.current;
      if (queued === null || queued.generation !== generation.current) return;
      dropQueue(queued, WAKE_UPLOAD_CANCELLED_MESSAGE);
    };
  }, [dropQueue]);

  const clear = (): void => setError(null);

  return { waking: pending !== null, error, request, clear };
}
