/**
 * Fake session event stream + event builders for the #359 chat tests — the
 * browser's `EventSource` does not exist in happy-dom, so every chat test
 * injects this factory instead. Types come from `@agents-jukebox/shared`;
 * only the structural seam types come from the hook.
 */
import type {
  PermissionOption,
  SessionEvent,
  SessionGithubEvent,
  SessionLifecycleEvent,
  SessionMessageEvent,
  SessionPermissionEvent,
  SessionStatusEvent,
  SessionToolEvent,
} from '@agents-jukebox/shared';
import type { SessionStreamFactory, SessionStreamSource } from '../useSessionStream';

const SESSION_ID = 'session-1';
const AT = '2026-12-05T00:00:00.000Z';

function base(seq: number): { sessionId: string; seq: number; hostEventId: string; at: string } {
  return { sessionId: SESSION_ID, seq, hostEventId: `host-${seq}`, at: AT };
}

export class FakeSessionStream implements SessionStreamSource {
  readonly url: string;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  closed = false;
  private readonly revokedListeners = new Set<(event: MessageEvent<string>) => void>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: 'revoked', listener: (event: MessageEvent<string>) => void): void {
    if (type === 'revoked') {
      this.revokedListeners.add(listener);
    }
  }

  removeEventListener(type: 'revoked', listener: (event: MessageEvent<string>) => void): void {
    if (type === 'revoked') {
      this.revokedListeners.delete(listener);
    }
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.onopen?.(new Event('open'));
  }

  emit(event: SessionEvent): void {
    this.emitRaw(JSON.stringify(event));
  }

  emitRaw(data: string): void {
    this.onmessage?.({ data } as MessageEvent<string>);
  }

  fail(): void {
    this.onerror?.(new Event('error'));
  }

  emitRevoked(reason: 'revoked' | 'shutdown'): void {
    const event = {
      data: JSON.stringify({ sessionId: SESSION_ID, reason }),
    } as MessageEvent<string>;
    for (const listener of [...this.revokedListeners]) {
      listener(event);
    }
  }
}

export interface FakeStreams {
  /** Stable identity for the hook's effect deps. */
  factory: SessionStreamFactory;
  sources: FakeSessionStream[];
  current(): FakeSessionStream | undefined;
}

export function fakeStreams(): FakeStreams {
  const sources: FakeSessionStream[] = [];
  const factory: SessionStreamFactory = (url) => {
    const source = new FakeSessionStream(url);
    sources.push(source);
    return source;
  };
  return { factory, sources, current: () => sources[sources.length - 1] };
}

export interface MessageEventOptions {
  seq: number;
  role: SessionMessageEvent['payload']['role'];
  text: string;
  final: boolean;
  author?: SessionMessageEvent['payload']['author'];
  messageId?: string;
  kind?: SessionMessageEvent['payload']['kind'];
}

export function messageEvent(options: MessageEventOptions): SessionMessageEvent {
  return {
    ...base(options.seq),
    type: 'message',
    payload: {
      role: options.role,
      text: options.text,
      final: options.final,
      author: options.author,
      messageId: options.messageId,
      kind: options.kind,
    },
  };
}

export interface ToolEventOptions {
  seq: number;
  callId: string;
  name: string;
  state: SessionToolEvent['payload']['state'];
  summary?: string;
  outcome?: SessionToolEvent['payload']['outcome'];
}

export function toolEvent(options: ToolEventOptions): SessionToolEvent {
  return {
    ...base(options.seq),
    type: 'tool',
    payload: {
      callId: options.callId,
      name: options.name,
      state: options.state,
      summary: options.summary,
      outcome: options.outcome,
    },
  };
}

export interface StatusEventOptions {
  seq: number;
  state: SessionStatusEvent['payload']['state'];
}

export function statusEvent(options: StatusEventOptions): SessionStatusEvent {
  return {
    ...base(options.seq),
    type: 'status',
    payload: { state: options.state },
  };
}

export interface PermissionEventOptions {
  seq: number;
  requestId: string;
  state: SessionPermissionEvent['payload']['state'];
  description?: string;
  options?: PermissionOption[];
  decision?: PermissionOption;
  decidedBy?: string;
  decidedByName?: string;
}

export function permissionEvent(options: PermissionEventOptions): SessionPermissionEvent {
  return {
    ...base(options.seq),
    type: 'permission',
    payload: {
      requestId: options.requestId,
      state: options.state,
      description: options.description,
      options: options.options,
      decision: options.decision,
      decidedBy: options.decidedBy,
      decidedByName: options.decidedByName,
    },
  };
}

export interface GithubEventOptions {
  seq: number;
  requestId: string;
  repository: string;
  state: SessionGithubEvent['payload']['state'];
}

export function githubEvent(options: GithubEventOptions): SessionGithubEvent {
  return {
    ...base(options.seq),
    type: 'github',
    payload: {
      requestId: options.requestId,
      repository: options.repository,
      state: options.state,
    },
  };
}

export interface LifecycleEventOptions {
  seq: number;
  state: SessionLifecycleEvent['payload']['state'];
  continuesFrom?: string;
}

export function lifecycleEvent(options: LifecycleEventOptions): SessionLifecycleEvent {
  return {
    ...base(options.seq),
    type: 'lifecycle',
    payload: {
      state: options.state,
      ...(options.continuesFrom === undefined ? {} : { continuesFrom: options.continuesFrom }),
    },
  };
}
