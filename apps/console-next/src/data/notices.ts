/**
 * App-level notices (#522): the shell renders them, so a message outlives the
 * view that raised it. The wake-upload queue reports a cancelled queue here —
 * kept in the view, the notice vanished with the dock or the tab, and an
 * unmount hid the only explanation for the dropped file. A plain module store
 * (like the agent polling store) rather than a context: the message belongs
 * to the shell, and a view may unmount while it reports.
 */
import { useSyncExternalStore } from 'react';

type Listener = () => void;

const listeners = new Set<Listener>();
let notice: string | null = null;

function emit(): void {
  for (const listener of listeners) listener();
}

export function getNotice(): string | null {
  return notice;
}

export function subscribeNotices(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Replaces the notice; the shell shows one at a time. */
export function notifyNotice(message: string): void {
  notice = message;
  emit();
}

export function dismissNotice(): void {
  if (notice === null) return;
  notice = null;
  emit();
}

export function useNotice(): string | null {
  return useSyncExternalStore(subscribeNotices, getNotice);
}
