/**
 * Sandbox lifecycle store (#28) — a plain `useSyncExternalStore` module, no
 * state/routing library (`apps/frontend/AGENTS.md:5`). Polls
 * `GET /api/sandboxes` every 5 s while at least one component is subscribed;
 * drives the panel's Stop/Delete through the #28 proxies. The `stopUnavailable`
 * flag is the D7 fallback: when the stop route is absent (a post-merge leg
 * removes it), a stop POST 404s with Fastify's route-not-found body (no
 * `error.code`), the store latches `stopUnavailable`, and the panel renders
 * the Stop button disabled with a "stop unavailable" Tooltip.
 *
 * The summary/detail/log types below are structural mirrors of the backend
 * facade's `SandboxSummary`/`SandboxDetail`/`LogLine` — `apps/frontend` has no
 * dependency on the backend package, so they are declared here (documented as
 * the mirror), not imported.
 */
import { useSyncExternalStore } from 'react';

// Gateway-owned SandboxPhaseName union (SandboxPhaseName — SDK client.d.ts).
export type SandboxPhase =
  | 'unspecified'
  | 'provisioning'
  | 'ready'
  | 'error'
  | 'deleting'
  | 'unknown'
  | 'stopping'
  | 'stopped'
  | 'starting'
  | 'completed';

// Mirror of the facade's `SandboxSummary` (client.ts) — the list route returns
// exactly this shape, so the store mirrors it field-for-field (the Template
// column reads `createdFromWorkloadTemplate?.name`).
export interface SandboxSummary {
  id: string;
  name: string;
  workspace: string;
  phase: SandboxPhase;
  labels: Record<string, string>;
  exitCode?: number;
  createdFromWorkloadTemplate?: { name: string; resourceVersion: string };
  serviceUrls: Record<string, string>;
  restartCount: number;
}

// Mirror of the facade's `SandboxDetail` — the summary plus the restart/
// provenance timestamps the detail tab shows.
export interface SandboxDetail extends SandboxSummary {
  nextRestartAtMs?: number;
  mainProcessStartedAtMs?: number;
}

// Mirror of the facade's `LogLine` — `eventTime` is already ISO 8601 (the
// backend converts the wire `Timestamp`).
export interface LogLine {
  eventTime?: string;
  level: string;
  target: string;
  message: string;
  source: string;
  fields: Record<string, string>;
}

export const POLL_INTERVAL_MS = 5_000;

// Phase → PatternFly `Label` color (presentation, D7a). PF6 `Badge` has no
// color prop, so the colored status chip is a `Label` (verified dist).
export function phaseBadge(phase: SandboxPhase): { color: 'green' | 'blue' | 'red' | 'grey' } {
  if (phase === 'ready') {
    return { color: 'green' };
  }
  if (
    phase === 'provisioning' ||
    phase === 'starting' ||
    phase === 'stopping' ||
    phase === 'deleting'
  ) {
    return { color: 'blue' };
  }
  if (phase === 'completed' || phase === 'stopped' || phase === 'error') {
    return { color: 'red' };
  }
  return { color: 'grey' };
}

// Terminal phases for the UI (D7a: a stopped sandbox is terminal). The panel
// disables Stop/Delete for these plus `deleting` (a transitional phase where
// the target is already leaving). Presentation mirror — frontend modules
// cannot import the backend's `TERMINAL_PHASES` (a different package), so the
// small gateway-owned union is declared here. `Record<string, true>` matches
// the backend's `TERMINAL_PHASES` (clone.ts:19) — a static string-keyed lookup.
export const TERMINAL_UI_PHASES: Record<string, true> = {
  completed: true,
  error: true,
  stopped: true,
};
/** The interval handle; the DOM `window.setInterval` overload pins it to `number`. */
type PollTimer = number;
let timer: PollTimer | null = null;

export interface SandboxStoreState {
  sandboxes: SandboxSummary[];
  error?: string;
  loading: boolean;
  stopUnavailable: boolean;
}

const subscribers = new Set<() => void>();

let state: SandboxStoreState = {
  sandboxes: [],
  loading: true,
  stopUnavailable: false,
};

function emitChange(): void {
  for (const listener of subscribers) {
    listener();
  }
}

function setState(next: SandboxStoreState): void {
  state = next;
  emitChange();
}

// GET /api/sandboxes → replace the row set with the fresh summaries (the
// route returns the whole bare array). Same-origin via the Vite proxy.
async function fetchList(): Promise<void> {
  try {
    const res = await fetch('/api/sandboxes');
    if (!res.ok) {
      setState({
        ...state,
        sandboxes: [],
        error: await errorText(res, 'failed to load sandboxes'),
        loading: false,
      });
      return;
    }
    const sandboxes = (await res.json()) as SandboxSummary[];
    setState({ sandboxes, loading: false, stopUnavailable: state.stopUnavailable });
  } catch {
    setState({
      ...state,
      sandboxes: [],
      error: 'failed to load sandboxes',
      loading: false,
    });
  }
}

// The D5 shape carries `error.message`; the backend no longer emits any bare
// `{error:string}` arm (#32 unified the repo-list) — the structured arm is the
// only shape, else the fixed message.
async function errorText(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: string; code?: string } | string };
    const error =
      body.error !== undefined && typeof body.error === 'object' && body.error !== null
        ? body.error
        : undefined;
    if (error !== undefined && typeof error.message === 'string') {
      return error.message;
    }
  } catch {
    // non-JSON body — fall through to the fixed message
  }
  return fallback;
}

function startPolling(): void {
  if (timer !== null) {
    return;
  }
  void fetchList();
  timer = window.setInterval(() => {
    void fetchList();
  }, POLL_INTERVAL_MS);
}

function stopPolling(): void {
  if (timer !== null) {
    window.clearInterval(timer);
    timer = null;
  }
}

function subscribe(listener: () => void): () => void {
  subscribers.add(listener);
  if (subscribers.size === 1) {
    startPolling();
  }
  return () => {
    subscribers.delete(listener);
    if (subscribers.size === 0) {
      stopPolling();
    }
  };
}

function getSnapshot(): SandboxStoreState {
  return state;
}

export function useSandboxes(): SandboxStoreState {
  return useSyncExternalStore(subscribe, getSnapshot);
}

// Manual / post-action refresh.
export function refresh(): Promise<void> {
  return fetchList();
}

// POST /api/sandboxes/<name>/stop, then refresh. A 404 with a route-not-found
// body (no `error.code === 'sandbox_not_found'`) latches stopUnavailable and
// skips the refresh (D7 fallback — the route is gone, so there is nothing to
// refresh). A genuine sandbox_not_found 404 (the route IS present, the target
// is gone) still refreshes to drop the stale row.
export async function stop(name: string): Promise<void> {
  const res = await fetch(`/api/sandboxes/${name}/stop`, { method: 'POST' });
  if (res.status === 404) {
    let sandboxNotFound = false;
    try {
      const body = (await res.json()) as {
        error?: { code?: string } | string;
      };
      const error = body.error !== undefined && typeof body.error === 'object' ? body.error : null;
      sandboxNotFound = error !== null && error.code === 'sandbox_not_found';
    } catch {
      // non-JSON 404 — treat as a missing route
    }
    if (!sandboxNotFound) {
      setState({ ...state, stopUnavailable: true });
      return;
    }
  }
  await refresh();
}

// POST /api/sandboxes/<name>/start (202 = the resume RPC admitted), then
// refresh so the stopped row moves back to its live phase. #64: supersedes
// the D7 no-resume line — a stopped sandbox's CR persists and the gateway's
// startSandbox RPC returns it to ready without a re-launch.
export async function start(name: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`/api/sandboxes/${name}/start`, { method: 'POST' });
  } catch {
    setState({ ...state, error: `start ${name} failed` });
    return;
  }
  if (!res.ok) {
    const detail = await errorText(res, `HTTP ${res.status}`);
    setState({ ...state, error: `start ${name} failed (${detail})` });
    return;
  }
  await refresh();
}

// DELETE /api/sandboxes/<name> (204 = success, including the idempotent
// absent-target 204), then refresh to drop the row. A non-204 DELETE or a
// fetch failure surfaces as the panel's error text and returns early so the
// error persists (a refresh would confirm the sandbox is still present and
// drop the error key with it).
export async function remove(name: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`/api/sandboxes/${name}`, { method: 'DELETE' });
  } catch {
    setState({ ...state, error: `delete ${name} failed` });
    return;
  }
  if (!res.ok) {
    const detail = await errorText(res, `HTTP ${res.status}`);
    setState({ ...state, error: `delete ${name} failed (${detail})` });
    return;
  }
  await refresh();
}
