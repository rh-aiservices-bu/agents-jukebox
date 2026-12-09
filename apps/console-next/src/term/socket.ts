/**
 * The terminal transport (#522), ported from the classic console's
 * `term/Terminal.tsx` (which cannot be imported: it pulls PatternFly). Every
 * connection mints a fresh 30 s ticket through the shared agent route, then
 * opens the `/term/<agentId>` websocket on the same origin.
 *
 * Close handling: 4403 (access removed), 4409 (not running), 4404 (sandbox
 * gone) and 4400/1009 (protocol error) are terminal; 1000 is a deliberate
 * close; anything else retries with a fresh ticket, exponential backoff
 * 1 s → 15 s, five attempts, the budget reset only after the socket stayed
 * open 15 s. The constants mirror the classic client (#152's rule).
 */
import { getAgentTermTicket } from '@agents-jukebox/client-logic/agentApi';
import { ApiError } from '@agents-jukebox/client-logic/api';
import {
  agentTermPath,
  TERM_CLOSE_AGENT_NOT_RUNNING,
  TERM_CLOSE_INVALID_FRAME,
  TERM_CLOSE_NOT_FOUND,
  TERM_CLOSE_REVOKED,
} from '@agents-jukebox/shared';

export const SOCKET_RECONNECT_BASE_MS = 1_000;
export const SOCKET_RECONNECT_MAX_MS = 15_000;
export const SOCKET_RECONNECT_MAX_ATTEMPTS = 5;
export const SOCKET_STABLE_MS = SOCKET_RECONNECT_MAX_MS;

export type TerminalSocketStatus =
  | { kind: 'connecting' }
  | { kind: 'live' }
  | { kind: 'reconnecting'; attempt: number }
  | { kind: 'not-running' }
  | { kind: 'not-found' }
  | { kind: 'revoked' }
  | { kind: 'closed'; reason: string }
  | { kind: 'error'; message: string };

export interface SocketLike {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  send(data: string): void;
  close(): void;
}

export type MintTicket = (agentId: string) => Promise<{ ticket: string }>;
export type SocketFactory = (url: string) => SocketLike;

export interface TerminalSocketOptions {
  agentId: string;
  getSize: () => { cols: number; rows: number };
  onOutput: (bytes: Uint8Array) => void;
  onStatus: (status: TerminalSocketStatus) => void;
  /** Test seams; production uses the shared ticket route and `WebSocket`. */
  mintTicket?: MintTicket;
  socketFactory?: SocketFactory;
}

function decodeBase64(data: string): Uint8Array | null {
  let binary: string;
  try {
    binary = atob(data);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export class TerminalSocket {
  private readonly options: TerminalSocketOptions;
  private readonly mintTicket: MintTicket;
  private readonly socketFactory: SocketFactory;
  private disposed = false;
  private generation = 0;
  private attempt = 0;
  private socket: SocketLike | null = null;
  private open = false;
  private sawTerminalFrame = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private stableTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: TerminalSocketOptions) {
    this.options = options;
    this.mintTicket = options.mintTicket ?? ((agentId) => getAgentTermTicket(agentId));
    this.socketFactory =
      options.socketFactory ?? ((url) => new WebSocket(url) as unknown as SocketLike);
  }

  connect(): void {
    this.attempt = 0;
    this.openSocket();
  }

  reconnect(): void {
    this.clearTimers();
    this.detachAndClose();
    this.attempt = 0;
    this.openSocket();
  }

  sendInput(data: string): void {
    this.send({ type: 'input', data });
  }

  sendResize(cols: number, rows: number): void {
    this.send({ type: 'resize', cols, rows });
  }

  dispose(): void {
    this.disposed = true;
    this.generation += 1;
    this.clearTimers();
    this.detachAndClose();
  }

  private send(frame: { type: string; [key: string]: unknown }): void {
    if (!this.open || this.socket === null) return;
    this.socket.send(JSON.stringify(frame));
  }

  private clearTimers(): void {
    clearTimeout(this.retryTimer);
    clearTimeout(this.stableTimer);
  }

  private detachAndClose(): void {
    const socket = this.socket;
    this.socket = null;
    this.open = false;
    if (socket === null) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.close();
  }

  private status(status: TerminalSocketStatus): void {
    if (!this.disposed) this.options.onStatus(status);
  }

  private scheduleRetry(isCurrent: () => boolean): void {
    if (!isCurrent()) return;
    if (this.attempt < SOCKET_RECONNECT_MAX_ATTEMPTS) {
      this.attempt += 1;
      this.status({ kind: 'reconnecting', attempt: this.attempt });
      const delay = Math.min(
        SOCKET_RECONNECT_BASE_MS * 2 ** (this.attempt - 1),
        SOCKET_RECONNECT_MAX_MS,
      );
      clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => {
        if (isCurrent()) this.openSocket();
      }, delay);
    } else {
      this.status({ kind: 'closed', reason: 'connection lost' });
    }
  }

  private handleFrame(raw: string, isCurrent: () => boolean): void {
    if (!isCurrent()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || !('type' in parsed)) return;
    switch (parsed.type) {
      case 'output': {
        if (!('data' in parsed) || typeof parsed.data !== 'string') return;
        const bytes = decodeBase64(parsed.data);
        if (bytes !== null) this.options.onOutput(bytes);
        return;
      }
      case 'exit': {
        if (!('code' in parsed) || typeof parsed.code !== 'number') return;
        const overflow = 'reason' in parsed && parsed.reason === 'stdin-overflow';
        this.sawTerminalFrame = true;
        this.clearTimers();
        this.status({
          kind: 'closed',
          reason: overflow
            ? `exited with code ${parsed.code} (stdin overflow)`
            : `exited with code ${parsed.code}`,
        });
        return;
      }
      case 'closed': {
        if (!('reason' in parsed) || typeof parsed.reason !== 'string') return;
        this.sawTerminalFrame = true;
        this.clearTimers();
        this.status({ kind: 'closed', reason: parsed.reason });
        return;
      }
      case 'error': {
        if (!('message' in parsed) || typeof parsed.message !== 'string') return;
        this.sawTerminalFrame = true;
        this.clearTimers();
        this.status({ kind: 'error', message: parsed.message });
        return;
      }
      default:
        return;
    }
  }

  private openSocket(): void {
    if (this.disposed) return;
    this.clearTimers();
    this.detachAndClose();
    this.sawTerminalFrame = false;
    this.status({ kind: 'connecting' });
    const myGeneration = ++this.generation;
    const isCurrent = (): boolean => !this.disposed && myGeneration === this.generation;

    void (async (): Promise<void> => {
      let ticket: string;
      try {
        const body = await this.mintTicket(this.options.agentId);
        ticket = body.ticket;
      } catch (err) {
        if (!isCurrent()) return;
        if (err instanceof ApiError) {
          if (err.status === 401) {
            this.status({ kind: 'error', message: 'not signed in — reload to sign in' });
            return;
          }
          if (err.status === 404 && err.code === 'agent_not_found') {
            this.status({ kind: 'not-found' });
            return;
          }
          if (err.status === 409 && err.code === 'agent_not_running') {
            this.status({ kind: 'not-running' });
            return;
          }
        }
        this.scheduleRetry(isCurrent);
        return;
      }
      if (!isCurrent()) return;

      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const url = new URL(
        `${protocol}://${window.location.host}${agentTermPath(this.options.agentId)}`,
      );
      url.searchParams.set('ticket', ticket);
      const socket = this.socketFactory(url.toString());
      this.socket = socket;

      socket.onopen = () => {
        if (!isCurrent()) return;
        this.open = true;
        this.status({ kind: 'live' });
        const size = this.options.getSize();
        this.sendResize(size.cols, size.rows);
        clearTimeout(this.stableTimer);
        this.stableTimer = setTimeout(() => {
          if (isCurrent() && this.open) this.attempt = 0;
        }, SOCKET_STABLE_MS);
      };
      socket.onmessage = (event) => {
        this.handleFrame(String(event.data), isCurrent);
      };
      socket.onclose = (event) => {
        if (!isCurrent()) return;
        this.open = false;
        this.socket = null;
        clearTimeout(this.stableTimer);
        if (event.code === TERM_CLOSE_REVOKED) {
          this.status({ kind: 'revoked' });
          return;
        }
        if (this.sawTerminalFrame) return;
        if (event.code === TERM_CLOSE_AGENT_NOT_RUNNING) {
          this.status({ kind: 'not-running' });
          return;
        }
        if (event.code === TERM_CLOSE_NOT_FOUND) {
          this.status({ kind: 'not-found' });
          return;
        }
        if (event.code === TERM_CLOSE_INVALID_FRAME || event.code === 1009) {
          this.status({
            kind: 'error',
            message: 'The terminal connection was rejected (protocol error).',
          });
          return;
        }
        if (event.code === 1000) {
          this.status({ kind: 'closed', reason: 'connection closed' });
          return;
        }
        this.scheduleRetry(isCurrent);
      };
    })();
  }
}
