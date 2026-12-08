// ACP over stdio (#352; S19). One JSON-RPC 2.0 message per line on the child's
// stdin/stdout; the host owns stdin for the process lifetime (closing it kills
// the harness). stdout is paused when the journal is full, never dropped.
import { type ChildProcess, spawn } from 'node:child_process';

import type { Logger } from '../log.js';

export const ACP_MAX_LINE_BYTES = 4 * 1024 * 1024;

export interface AcpRpcErrorPayload {
  code: number;
  message: string;
  data?: unknown;
}

export class AcpRpcError extends Error {
  readonly code: number;

  constructor(payload: AcpRpcErrorPayload) {
    super(payload.message);
    this.name = 'AcpRpcError';
    this.code = payload.code;
  }
}

export interface AcpRawMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: AcpRpcErrorPayload;
}

export interface AcpClientHandlers {
  onNotification(method: string, params: unknown): void;
  onRequest(method: string, params: unknown, id: number | string): Promise<unknown>;
  onExit(info: { code: number | null; signal: NodeJS.Signals | null }): void;
  onProtocolError(code: string): void;
}

export interface AcpClientOptions {
  command: string[];
  cwd: string;
  log: Logger;
  handlers: AcpClientHandlers;
  maxLineBytes?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export class AcpClient {
  private readonly options: AcpClientOptions;
  private readonly maxLineBytes: number;
  private child: ChildProcess | undefined;
  private buffer = '';
  private nextRequestId = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private stopped = false;
  private exitNotified = false;

  constructor(options: AcpClientOptions) {
    this.options = options;
    this.maxLineBytes = options.maxLineBytes ?? ACP_MAX_LINE_BYTES;
  }

  get running(): boolean {
    return this.child !== undefined && this.child.exitCode === null && !this.stopped;
  }

  start(): void {
    if (this.child !== undefined) {
      return;
    }
    const [command, ...args] = this.options.command;
    if (command === undefined) {
      throw new Error('AcpClient: empty command');
    }
    const child = spawn(command, args, {
      cwd: this.options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.onStdout(chunk));
    // The child's stderr may carry conversation content: drain and discard it.
    child.stderr?.resume();
    child.stdin?.on('error', () => {
      // EPIPE after the child exits is expected; the exit handler reports it.
    });
    child.on('exit', (code, signal) => {
      this.childGone({ code, signal });
    });
    // #506 — a spawn failure (ENOENT/EACCES) is an 'error', never an 'exit';
    // the boot-time warm start makes that path routine, so an unhandled
    // EventEmitter error must not take the host and its channel down.
    child.on('error', () => {
      this.childGone({ code: null, signal: null });
    });
  }

  request(method: string, params: unknown): Promise<unknown> {
    const child = this.child;
    if (child?.stdin === null || child?.stdin === undefined) {
      return Promise.reject(new Error('acp_not_running'));
    }
    this.nextRequestId += 1;
    const id = this.nextRequestId;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    this.pending.set(id, { resolve, reject });
    this.write({ jsonrpc: '2.0', id, method, params });
    return promise;
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: '2.0', method, params });
  }

  reply(id: number | string, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result });
  }

  replyError(id: number | string, code: number, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  pause(): void {
    this.child?.stdout?.pause();
  }

  resume(): void {
    this.child?.stdout?.resume();
  }

  stop(): void {
    this.stopped = true;
    this.child?.kill('SIGTERM');
    this.child = undefined;
  }

  private write(message: unknown): void {
    const child = this.child;
    if (child?.stdin === null || child?.stdin === undefined || !child.stdin.writable) {
      return;
    }
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline === -1) {
        if (Buffer.byteLength(this.buffer, 'utf8') > this.maxLineBytes) {
          this.buffer = '';
          this.failProtocol('acp_line_too_large');
        }
        return;
      }
      const line = this.buffer.slice(0, newline).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length > 0) {
        this.onLine(line);
      }
      if (!this.running) {
        return;
      }
    }
  }

  private onLine(line: string): void {
    if (Buffer.byteLength(line, 'utf8') > this.maxLineBytes) {
      this.failProtocol('acp_line_too_large');
      return;
    }
    let message: AcpRawMessage;
    try {
      message = JSON.parse(line) as AcpRawMessage;
    } catch {
      this.options.log({ level: 'warn', code: 'acp_bad_json' });
      return;
    }
    if (typeof message !== 'object' || message === null) {
      this.options.log({ level: 'warn', code: 'acp_bad_message' });
      return;
    }
    if (message.id !== undefined && message.method === undefined) {
      this.onResponse(message);
      return;
    }
    if (message.method !== undefined) {
      void this.onIncoming(message.method, message.params, message.id);
      return;
    }
    this.options.log({ level: 'warn', code: 'acp_unknown_message' });
  }

  private onResponse(message: AcpRawMessage): void {
    if (typeof message.id !== 'number') {
      this.options.log({ level: 'warn', code: 'acp_unknown_response' });
      return;
    }
    const request = this.pending.get(message.id);
    if (request === undefined) {
      this.options.log({ level: 'warn', code: 'acp_unknown_response' });
      return;
    }
    this.pending.delete(message.id);
    if (message.error !== undefined) {
      request.reject(new AcpRpcError(message.error));
      return;
    }
    request.resolve(message.result);
  }

  private async onIncoming(
    method: string,
    params: unknown,
    id: number | string | undefined,
  ): Promise<void> {
    if (id === undefined) {
      this.options.handlers.onNotification(method, params);
      return;
    }
    try {
      const result = await this.options.handlers.onRequest(method, params, id);
      this.reply(id, result);
    } catch (error) {
      if (error instanceof AcpRpcError) {
        this.replyError(id, error.code, error.message);
      } else {
        this.replyError(id, -32603, 'internal error');
      }
    }
  }

  private failProtocol(code: string): void {
    this.options.log({ level: 'error', code });
    this.stopped = true;
    this.child?.kill('SIGTERM');
    this.child = undefined;
    this.options.handlers.onProtocolError(code);
    this.notifyExit({ code: null, signal: 'SIGTERM' });
  }

  private childGone(info: { code: number | null; signal: NodeJS.Signals | null }): void {
    this.child = undefined;
    for (const [, request] of this.pending) {
      request.reject(new Error('acp_exited'));
    }
    this.pending.clear();
    if (!this.stopped) {
      this.notifyExit(info);
    }
  }

  private notifyExit(info: { code: number | null; signal: NodeJS.Signals | null }): void {
    if (this.exitNotified) {
      return;
    }
    this.exitNotified = true;
    this.options.handlers.onExit(info);
  }
}
