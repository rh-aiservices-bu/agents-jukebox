// Dial-out channel client (#352; S18/ADR-016). One WebSocket per agent. The
// supervisor injects `JUKEBOX_CHANNEL_TOKEN` as an `openshell:resolve:env:`
// placeholder and substitutes the real secret in the handshake (S18: the
// header must carry the placeholder; the proxy never adds one by itself). The
// real value never reaches this process and is never logged.
import {
  isSessionFrame,
  SESSION_CLOSE_PROTOCOL,
  SESSION_FRAME_MAX_BYTES,
  SESSION_HOST_FEATURES,
  SESSION_PROTOCOL_VERSION,
  type SessionFrame,
  type SessionHelloFrame,
  type SessionHostFeature,
} from '@agents-jukebox/shared';
import WebSocket from 'ws';

import type { Logger } from '../log.js';

export interface ChannelHandlers {
  /** The socket opened and `hello` was sent; resend the journal now. */
  onReady(): void;
  onFrame(frame: SessionFrame): void;
  /** Unrecoverable: protocol version refused (4410). */
  onFatal(code: string): void;
}

export interface ChannelOptions {
  url: string;
  agentId: string;
  /** `JUKEBOX_CHANNEL_TOKEN` placeholder; sent as `Authorization: Bearer`. */
  token?: string;
  log: Logger;
  handlers: ChannelHandlers;
  /** #381 — advertised capabilities; default is the full compile-time set. */
  features?: readonly SessionHostFeature[];
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  random?: () => number;
}

const OPEN = WebSocket.OPEN;

export class ChannelClient {
  private readonly options: ChannelOptions;
  private readonly pingIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly random: () => number;
  private socket: WebSocket | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private lastPong = 0;
  private attempts = 0;
  private stopped = false;
  private fatal = false;

  constructor(options: ChannelOptions) {
    this.options = options;
    this.pingIntervalMs = options.pingIntervalMs ?? 20_000;
    this.pongTimeoutMs = options.pongTimeoutMs ?? 40_000;
    this.backoffBaseMs = options.backoffBaseMs ?? 1_000;
    this.backoffMaxMs = options.backoffMaxMs ?? 15_000;
    this.random = options.random ?? Math.random;
  }

  start(): void {
    if (this.stopped) {
      return;
    }
    this.connect();
  }

  send(frame: SessionFrame): void {
    if (this.socket?.readyState === OPEN) {
      this.socket.send(JSON.stringify(frame));
    }
  }

  /** Send one frame and resolve when the socket flushed it (file-chunk
   *  backpressure). false when no OPEN socket accepted it or it closed
   *  mid-write. */
  sendAsync(frame: SessionFrame): Promise<boolean> {
    const socket = this.socket;
    if (socket === undefined || socket.readyState !== OPEN) {
      return Promise.resolve(false);
    }
    const payload = JSON.stringify(frame);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    try {
      // #488 — Node's write callback reports success as `null`; ws forwards
      // it verbatim, so `=== undefined` read every flushed chunk as a failure.
      socket.send(payload, (err?: Error | null) => {
        resolve(err == null && this.socket === socket);
      });
    } catch {
      resolve(false);
    }
    return promise;
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.socket?.close();
    this.socket = undefined;
  }

  get connected(): boolean {
    return this.socket?.readyState === OPEN;
  }

  private connect(): void {
    if (this.stopped || this.fatal) {
      return;
    }
    const socket = new WebSocket(this.options.url, {
      handshakeTimeout: 10_000,
      maxPayload: SESSION_FRAME_MAX_BYTES,
      ...(this.options.token === undefined
        ? {}
        : { headers: { authorization: `Bearer ${this.options.token}` } }),
    });
    this.socket = socket;

    socket.on('open', () => {
      this.lastPong = Date.now();
      const hello: SessionHelloFrame = {
        type: 'hello',
        protocol: SESSION_PROTOCOL_VERSION,
        agentId: this.options.agentId,
        features: [...(this.options.features ?? SESSION_HOST_FEATURES)],
      };
      socket.send(JSON.stringify(hello));
      this.startHeartbeat(socket);
      this.options.handlers.onReady();
    });

    socket.on('message', (data: WebSocket.RawData) => {
      let value: unknown;
      try {
        value = JSON.parse(data.toString());
      } catch {
        this.options.log({ level: 'warn', code: 'channel_bad_json' });
        socket.close();
        return;
      }
      if (!isSessionFrame(value)) {
        this.options.log({ level: 'warn', code: 'channel_invalid_frame' });
        socket.close();
        return;
      }
      // A valid console frame confirms the hello exchange; only then does the
      // backoff reset (an edge that accepts and immediately closes must not
      // keep the host at the 1 s base).
      this.attempts = 0;
      this.options.handlers.onFrame(value);
    });

    socket.on('pong', () => {
      this.lastPong = Date.now();
    });

    socket.on('error', () => {
      // A close event follows; the close handler owns the retry decision.
    });

    socket.on('close', (code: number) => {
      this.clearHeartbeat();
      this.socket = undefined;
      if (this.stopped) {
        return;
      }
      if (code === SESSION_CLOSE_PROTOCOL) {
        this.fatal = true;
        this.options.log({
          level: 'error',
          code: 'protocol_version_refused',
          agentId: this.options.agentId,
          closeCode: code,
        });
        this.options.handlers.onFatal('protocol_version_refused');
        return;
      }
      this.scheduleReconnect();
    });
  }

  private startHeartbeat(socket: WebSocket): void {
    this.clearHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (Date.now() - this.lastPong > this.pongTimeoutMs) {
        // Two unanswered pings: force a reconnect.
        socket.terminate();
        return;
      }
      try {
        socket.ping();
      } catch {
        socket.terminate();
      }
    }, this.pingIntervalMs);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.fatal || this.reconnectTimer !== undefined) {
      return;
    }
    const base = Math.min(this.backoffBaseMs * 2 ** this.attempts, this.backoffMaxMs);
    this.attempts += 1;
    const jitter = 0.8 + this.random() * 0.4;
    const delay = Math.round(base * jitter);
    this.options.log({ level: 'warn', code: 'channel_reconnecting', delayMs: delay });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private clearTimers(): void {
    this.clearHeartbeat();
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }
}
