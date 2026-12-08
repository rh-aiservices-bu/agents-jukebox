import { once } from 'node:events';
import { chmodSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  Harness,
  SessionCommand,
  SessionCommandFrame,
  SessionEventDraft,
  SessionFrame,
} from '@agents-jukebox/shared';
import { WebSocket, WebSocketServer } from 'ws';
import type { HarnessAdapter } from '../adapters/adapter.js';
import { SessionHost } from '../host.js';
import type { LogFields, Logger } from '../log.js';

export const AGENT_ID = 'a0000000-0000-4000-8000-000000000352';
export const FAKE_ACP = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));

export interface CapturedLogs {
  lines: LogFields[];
  log: Logger;
}

export function captureLogs(): CapturedLogs {
  const lines: LogFields[] = [];
  return { lines, log: (fields) => lines.push(fields) };
}

export class FakeConsole {
  readonly frames: SessionFrame[] = [];
  connectionCount = 0;
  private readonly server: WebSocketServer;
  private readonly sockets: WebSocket[] = [];
  private readonly waiters: Array<{
    predicate: (frame: SessionFrame) => boolean;
    resolve: (frame: SessionFrame) => void;
  }> = [];
  private readonly connectionWaiters: Array<() => void> = [];

  private constructor(server: WebSocketServer) {
    this.server = server;
    server.on('connection', (socket) => {
      this.connectionCount += 1;
      this.sockets.push(socket);
      socket.on('message', (data: WebSocket.RawData) => {
        const frame = JSON.parse(data.toString()) as SessionFrame;
        this.frames.push(frame);
        for (const waiter of [...this.waiters]) {
          if (waiter.predicate(frame)) {
            this.waiters.splice(this.waiters.indexOf(waiter), 1);
            waiter.resolve(frame);
          }
        }
      });
      for (const wake of this.connectionWaiters.splice(0)) {
        wake();
      }
    });
  }

  static async start(): Promise<FakeConsole> {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(server, 'listening');
    return new FakeConsole(server);
  }

  url(agentId: string): string {
    const address = this.server.address();
    if (typeof address !== 'object' || address === null) {
      throw new Error('fake console has no port');
    }
    return `ws://127.0.0.1:${address.port}/agent-channel/${agentId}`;
  }

  send(frame: SessionFrame): void {
    const socket = this.sockets.at(-1);
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(frame));
    }
  }

  waitFor(predicate: (frame: SessionFrame) => boolean, timeoutMs = 10_000): Promise<SessionFrame> {
    const found = this.frames.find(predicate);
    if (found !== undefined) {
      return Promise.resolve(found);
    }
    const { promise, resolve, reject } = Promise.withResolvers<SessionFrame>();
    const timer = setTimeout(() => {
      reject(new Error('timeout waiting for a frame'));
    }, timeoutMs);
    this.waiters.push({
      predicate,
      resolve: (frame) => {
        clearTimeout(timer);
        resolve(frame);
      },
    });
    return promise;
  }

  waitForConnection(count: number, timeoutMs = 10_000): Promise<void> {
    if (this.connectionCount >= count) {
      return Promise.resolve();
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const timer = setTimeout(
      () => reject(new Error('timeout waiting for a connection')),
      timeoutMs,
    );
    this.connectionWaiters.push(() => {
      clearTimeout(timer);
      resolve();
    });
    return promise;
  }

  eventFrames(): SessionEventDraft[] {
    return this.frames.flatMap((frame) => (frame.type === 'event' ? [frame.event] : []));
  }

  waitForEvent(
    predicate: (event: SessionEventDraft) => boolean,
    timeoutMs = 10_000,
  ): Promise<SessionEventDraft> {
    return this.waitFor(
      (frame) => frame.type === 'event' && predicate(frame.event),
      timeoutMs,
    ).then((frame) => (frame.type === 'event' ? frame.event : Promise.reject(new Error('event'))));
  }

  sendCommand(id: string, command: SessionCommand): void {
    const frame: SessionCommandFrame = { type: 'command', id, command };
    this.send(frame);
  }

  ack(sessionId: string, hostEventId: string, upTo = 1): void {
    this.send({ type: 'ack', sessionId, upTo, hostEventId });
  }

  closeAll(): void {
    for (const socket of this.sockets) {
      socket.terminate();
    }
  }

  async stop(): Promise<void> {
    this.closeAll();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

export interface TestHarness {
  host: SessionHost;
  home: string;
  console: FakeConsole;
  logs: CapturedLogs;
  stop(): Promise<void>;
}

export interface StartHostOptions {
  /** #378 — the harness key the composed env would carry. */
  harness?: Harness;
  permissionTimeoutS?: number;
  permissionBackstopMs?: number;
  journalMaxBytes?: number;
  bootId?: string;
  /** #376 — production builds the catalog adapter; tests inject one to reach
   *  the canResume=false fallback. */
  adapter?: HarnessAdapter;
  /** #381 r3 — the home-relative memory directory (defaults to `.hermes` for
   *  an hmbox host); tests pass it explicitly for an adapter-neutral host. */
  memoryDir?: string;
  /** #506 — a broken harness argv (spawn failure) for the warm-up bounds. */
  sessionCommand?: string[];
}

export async function startHost(
  scenario: string,
  options: StartHostOptions = {},
): Promise<TestHarness> {
  const console = await FakeConsole.start();
  const home = mkdtempSync(join(tmpdir(), 'jukebox-session-host-'));
  const logs = captureLogs();
  const host = new SessionHost({
    agentId: AGENT_ID,
    channelUrl: console.url(AGENT_ID),
    sessionCommand: [process.execPath, FAKE_ACP, scenario],
    home,
    log: logs.log,
    singleInstance: false,
    ...options,
  });
  host.start();
  await console.waitFor((frame) => frame.type === 'hello');
  return {
    host,
    home,
    console,
    logs,
    stop: async () => {
      host.stop();
      await console.stop();
      // #368 — installed skills are read-only; unlock before removing.
      makeWritable(home);
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function makeWritable(directory: string): void {
  try {
    chmodSync(directory, 0o755);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        makeWritable(join(directory, entry.name));
      }
    }
  } catch {
    // Already gone.
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let commandCounter = 0;

export function nextCommandId(): string {
  commandCounter += 1;
  return `cmd-${commandCounter}`;
}
