import net from 'node:net';
import { SdkError } from '@nvidia/openshell-sdk';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { AgentRuntime } from '../agents/runtime.js';
import type { AgentStore } from '../agents/store.js';
import { createApp } from '../app.js';
import type { TicketStore } from '../auth/tickets.js';
import { type BackendConfig, DEFAULT_HARNESS_CATALOG, DEFAULT_PROVIDERS } from '../config.js';
import type { GatewayClient, TermSessionControl, TermStreamEvent } from '../gateway/client.js';
import {
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  createMemoryAgentStore,
  GROUP_MEMBER,
  NO_AGENT_LIMIT,
  OWNER,
  SHARED_USER,
  seedAgentFixture,
} from './helpers/agents.js';
import {
  TEST_ADMIN,
  TEST_PUBLIC_URL,
  TEST_USER,
  testAuthDeps,
  withSession,
} from './helpers/auth.js';

const SANDBOX = 'sb-1';

// FakeSession mirrors the facade TermSessionControl contract: an async-
// iterable output queue plus the control operations. Test state is observed
// through event promises (waitForWrites / waitForResizes / done), never
// wall-clock sleeps (ts-no-test-timers).
class FakeSession {
  readonly writes: Buffer[] = [];
  readonly resizes: Array<{ cols: number; rows: number }> = [];
  cancelCalls = 0;
  done: Promise<number>;
  lastExitCode: number | undefined;
  private readonly values: TermStreamEvent[] = [];
  private ended = false;
  private pendingReject: unknown;
  private readonly doneSettlers: Array<(result: { code: number } | { error: unknown }) => void> =
    [];
  private doneSettled = false;
  private readonly writeWaiters: Array<() => void> = [];
  private readonly resizeWaiters: Array<() => void> = [];

  constructor() {
    this.done = new Promise<number>((resolve, reject) => {
      const settle = (result: { code: number } | { error: unknown }): void => {
        if ('code' in result) resolve(result.code);
        else reject(result.error);
      };
      this.doneSettlers.push(settle);
    });
  }

  private notifyDone(result: { code: number } | { error: unknown }): void {
    if (this.doneSettled) return;
    this.doneSettled = true;
    for (const settle of this.doneSettlers) settle(result);
  }

  push(event: TermStreamEvent): void {
    if ('type' in event) this.lastExitCode = event.exitCode;
    if (this.nextWaiter) {
      const waiter = this.nextWaiter;
      this.nextWaiter = null;
      waiter.resolve({ value: event, done: false });
    } else {
      this.values.push(event);
    }
  }

  end(): void {
    this.endWith(undefined);
  }

  endWith(error: unknown): void {
    this.ended = true;
    if (error === undefined) {
      this.notifyDone({ code: this.lastExitCode ?? 0 });
    } else {
      this.pendingReject = error;
      this.notifyDone({ error });
    }
    if (this.nextWaiter) {
      const waiter = this.nextWaiter;
      this.nextWaiter = null;
      if (error === undefined) {
        waiter.resolve({ value: undefined as unknown as TermStreamEvent, done: true });
      } else {
        // Mirror ExecOutputQueue: ending with an error rejects the consumer.
        waiter.reject(error);
      }
    }
  }

  write(data: Buffer): void {
    this.writes.push(data);
    for (const fn of this.writeWaiters.splice(0)) fn();
  }

  resize(cols: number, rows: number): void {
    this.resizes.push({ cols, rows });
    for (const fn of this.resizeWaiters.splice(0)) fn();
  }

  closeInput(): void {
    // Deliberately unrecorded: the real facade pairs closeInput with cancel,
    // and the cases assert on cancel().
  }

  cancel(): void {
    this.cancelCalls += 1;
    this.endWith(new SdkError('canceled', 'exec cancelled'));
  }

  waitForWrites(count: number): Promise<void> {
    if (this.writes.length >= count) return Promise.resolve();
    return new Promise((resolve) => {
      const check = (): void => {
        if (this.writes.length >= count) resolve();
        else this.writeWaiters.push(check);
      };
      this.writeWaiters.push(check);
    });
  }

  waitForResizes(count: number): Promise<void> {
    if (this.resizes.length >= count) return Promise.resolve();
    return new Promise((resolve) => {
      const check = (): void => {
        if (this.resizes.length >= count) resolve();
        else this.resizeWaiters.push(check);
      };
      this.resizeWaiters.push(check);
    });
  }

  private nextWaiter: {
    resolve: (result: IteratorResult<TermStreamEvent>) => void;
    reject: (error: unknown) => void;
  } | null = null;

  [Symbol.asyncIterator](): AsyncIterator<TermStreamEvent> {
    return {
      next: (): Promise<IteratorResult<TermStreamEvent>> => {
        if (this.pendingReject !== undefined) {
          const error = this.pendingReject;
          this.pendingReject = undefined;
          return Promise.reject(error);
        }
        if (this.values.length > 0) {
          const value = this.values.shift();
          if (value === undefined) {
            return Promise.resolve({
              value: undefined as unknown as TermStreamEvent,
              done: true,
            });
          }
          return Promise.resolve({ value, done: false });
        }
        if (this.ended) {
          return Promise.resolve({
            value: undefined as unknown as TermStreamEvent,
            done: true,
          });
        }
        return new Promise((resolve, reject) => {
          this.nextWaiter = {
            resolve: (result) => resolve(result),
            reject: (error) => reject(error),
          };
        });
      },
      return: (): Promise<IteratorResult<TermStreamEvent>> => {
        this.ended = true;
        this.notifyDone({ code: this.lastExitCode ?? 0 });
        return Promise.resolve({
          value: undefined as unknown as TermStreamEvent,
          done: true,
        });
      },
    };
  }
}

interface FakeGatewayOptions {
  lsExit: number;
  recipeExit?: number;
  execError?: unknown;
  // #81 F5 — bootstrap-race cases consume one exit code per call, in
  // order, falling back to lsExit/recipeExit once the sequence is spent.
  lsExitSequence?: number[];
  recipeExitSequence?: number[];
}

class FakeGateway {
  readonly sessions: FakeSession[] = [];
  readonly lsCalls: string[][] = [];
  readonly recipeCalls: string[][] = [];
  readonly attachCalls: Array<{ name: string; command: string[]; options?: unknown }> = [];
  private readonly lsExit: number;
  private readonly recipeExit: number;
  private readonly execError: unknown;
  private readonly lsExitSequence: number[];
  private readonly recipeExitSequence: number[];
  private readonly attachWaiters: Array<() => void> = [];

  constructor(options: FakeGatewayOptions) {
    this.lsExit = options.lsExit;
    this.recipeExit = options.recipeExit ?? 0;
    this.execError = options.execError;
    this.lsExitSequence = options.lsExitSequence ?? [];
    this.recipeExitSequence = options.recipeExitSequence ?? [];
  }

  private record(command: string[]): 'ls' | 'recipe' | 'other' {
    if (command[command.length - 1] === 'ls') {
      this.lsCalls.push(command);
      return 'ls';
    }
    if (command[0] === 'setsid') {
      this.recipeCalls.push(command);
      return 'recipe';
    }
    return 'other';
  }

  async *execStream(_name: string, command: string[]): AsyncGenerator<TermStreamEvent> {
    const kind = this.record(command);
    const exitCode =
      kind === 'ls'
        ? this.lsExitSequence.length > 0
          ? (this.lsExitSequence.shift() as number)
          : this.lsExit
        : kind === 'recipe'
          ? this.recipeExitSequence.length > 0
            ? (this.recipeExitSequence.shift() as number)
            : this.recipeExit
          : 0;
    yield { type: 'exit', exitCode };
  }

  async execInteractive(
    name: string,
    command: string[],
    options?: { tty?: boolean; cols?: number; rows?: number },
  ): Promise<TermSessionControl> {
    if (this.execError !== undefined) throw this.execError;
    this.attachCalls.push({ name, command, options });
    for (const fn of this.attachWaiters.splice(0)) fn();
    const session = new FakeSession();
    this.sessions.push(session);
    void session.done.then(
      (code) => {
        this.lastSettledCode = code;
      },
      (error: unknown) => {
        this.lastSettledError = error;
      },
    );
    return {
      output: session,
      write: (data: Buffer) => {
        session.write(data);
      },
      resize: (cols: number, rows: number) => {
        session.resize(cols, rows);
      },
      closeInput: () => {
        session.closeInput();
      },
      cancel: () => {
        session.cancel();
      },
      done: session.done,
      get exitCode() {
        return session.lastExitCode;
      },
    };
  }

  lastSettledCode: number | undefined;
  lastSettledError: unknown;

  waitForAttach(count: number): Promise<void> {
    if (this.attachCalls.length >= count) return Promise.resolve();
    return new Promise((resolve) => {
      const check = (): void => {
        if (this.attachCalls.length >= count) resolve();
        else this.attachWaiters.push(check);
      };
      this.attachWaiters.push(check);
    });
  }
}

/** Holds every bootstrap exec (`tmux ls`, recipe) until `release()` — keeps
 * the bridge parked in its async bootstrap after the 101 so a test can act
 * on the client side during that window. */
class GatedGateway extends FakeGateway {
  private releaseGate: () => void = () => {};
  private readonly gate = new Promise<void>((resolve) => {
    this.releaseGate = resolve;
  });

  release(): void {
    this.releaseGate();
  }

  override async *execStream(name: string, command: string[]): AsyncGenerator<TermStreamEvent> {
    await this.gate;
    yield* super.execStream(name, command);
  }
}

const toGatewayClient = (fake: FakeGateway): GatewayClient =>
  ({
    createClone: vi.fn(),
    getStatus: vi.fn(),
    deleteAndWait: vi.fn(),
    createAgentSandbox: vi.fn(),
    listCloneSweepCandidates: vi.fn(),
    listSandboxes: vi.fn(),
    getSandbox: vi.fn(),
    getSandboxLogs: vi.fn(),
    stopSandbox: vi.fn(),
    deleteSandbox: vi.fn(),
    execInteractive: (
      name: string,
      command: string[],
      options?: { tty?: boolean; cols?: number; rows?: number },
    ) => fake.execInteractive(name, command, options),
    execStream: (name: string, command: string[]) => fake.execStream(name, command),
  }) as unknown as GatewayClient;

function makeConfig(): BackendConfig {
  return {
    gateway: 'https://127.0.0.1:18080',
    clientCert: Buffer.alloc(0),
    clientKey: Buffer.alloc(0),
    workspace: 'default',
    cloneTemplate: 'repos-clone',
    sharedEnvConfigMap: 'agents-jukebox-shared-env',
    gitProviderName: 'git-provider',
    reposRoot: '/tmp/term-test-repos',
    harnessCatalog: { ...DEFAULT_HARNESS_CATALOG },
    providers: { ...DEFAULT_PROVIDERS },
    reposPvcClaim: 'repos-pvc',
    port: 3000,
    termMaxFrameBytes: 512,
    termStdinWatermarkBytes: 64,
    termIdleCloseMs: 50,
    cloneSweepIntervalMs: 60_000,
    cloneOrphanAgeMs: 600_000,
  };
}

const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.restoreAllMocks();
});

const ticketStoreByPort = new Map<number, TicketStore>();

async function startApp(
  fake: FakeGateway,
  configOverrides: Partial<BackendConfig> = {},
  opts?: {
    agents?: { store: AgentStore; runtime: AgentRuntime };
    now?: () => number;
  },
): Promise<{ app: FastifyInstance; port: number; tickets: TicketStore }> {
  const auth = await testAuthDeps({ now: opts?.now });
  const app = await createApp({
    term: { gateway: toGatewayClient(fake), config: { ...makeConfig(), ...configOverrides } },
    auth,
    agents: opts?.agents
      ? {
          store: opts.agents.store,
          volumes: createFakeAgentVolumes(),
          limits: NO_AGENT_LIMIT,
          runtime: opts.agents.runtime,
        }
      : undefined,
  });
  apps.push(app);
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const port = Number(address.split(':').pop());
  ticketStoreByPort.set(port, auth.tickets);
  return { app, port, tickets: auth.tickets };
}

/** Mints a per-agent ticket through the real route (blueprint §5 helper),
 * asserting it minted — the agent must be `running` in the fake runtime. */
async function mintAgentTicket(
  app: FastifyInstance,
  user: Parameters<typeof withSession>[1],
  agentId: string,
): Promise<string> {
  const res = await withSession(
    app,
    user,
  )({ method: 'POST', url: `/api/agents/${agentId}/term/ticket`, payload: {} });
  if (res.statusCode !== 200) {
    throw new Error(`mintAgentTicket: expected 200, got ${res.statusCode}: ${res.body}`);
  }
  return res.json().ticket as string;
}

/** Auto-mints a ticket for the sandbox named in `path` via the app's ticket
 * store (blueprint §4 term.test.ts update), unless `ticketOverride` is
 * given: `null` connects with no ticket query param at all, a string uses
 * it verbatim (e.g. a stale/foreign/reused ticket). */
function connect(
  port: number,
  path = `/term/${SANDBOX}`,
  ticketOverride?: string | null,
): Promise<WebSocket> {
  let url = `ws://127.0.0.1:${port}${path}`;
  if (ticketOverride !== null) {
    let ticket = ticketOverride;
    if (ticket === undefined) {
      const sandboxName = path.slice('/term/'.length);
      const tickets = ticketStoreByPort.get(port);
      ticket = tickets?.issue({ kind: 'sandbox', sandbox: sandboxName, sub: TEST_USER.sub }).ticket;
    }
    if (ticket !== undefined) {
      url += `?ticket=${encodeURIComponent(ticket)}`;
    }
  }
  const ws = new WebSocket(url, { headers: { origin: TEST_PUBLIC_URL } });
  return new Promise((resolve, reject) => {
    ws.on('open', () => resolve(ws));
    ws.on('error', (err) => reject(err));
  });
}

function sendJson(ws: WebSocket, payload: unknown): void {
  ws.send(JSON.stringify(payload));
}

function waitForFrame(ws: WebSocket, type: string): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const onMessage = (data: Buffer): void => {
      const frame = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      if (frame.type !== type) return;
      ws.off('message', onMessage);
      resolve(frame);
    };
    ws.on('message', onMessage);
  });
}

function waitForClose(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    ws.on('close', (code: number) => resolve(code));
  });
}

function captureFirstFrameAndClose(
  port: number,
  path = `/term/${SANDBOX}`,
): {
  frame: Promise<Record<string, unknown>>;
  closeCode: Promise<number>;
} {
  const sandboxName = path.slice('/term/'.length);
  const tickets = ticketStoreByPort.get(port);
  const ticket = tickets?.issue({
    kind: 'sandbox',
    sandbox: sandboxName,
    sub: TEST_USER.sub,
  }).ticket;
  const url =
    ticket === undefined
      ? `ws://127.0.0.1:${port}${path}`
      : `ws://127.0.0.1:${port}${path}?ticket=${encodeURIComponent(ticket)}`;
  const ws = new WebSocket(url, { headers: { origin: TEST_PUBLIC_URL } });
  let frameResolve: (f: Record<string, unknown>) => void = () => {};
  let closeResolve: (c: number) => void = () => {};
  const frame = new Promise<Record<string, unknown>>((resolve) => {
    frameResolve = resolve;
  });
  const closeCode = new Promise<number>((resolve) => {
    closeResolve = resolve;
  });
  ws.on('message', (data: Buffer) => {
    try {
      frameResolve(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    } catch {
      // ignore malformed
    }
  });
  ws.on('close', (code: number) => closeResolve(code));
  return { frame, closeCode };
}

describe('term bridge /term/<sandbox> (real http + ws transport)', () => {
  it('case 1: relays output chunks as base64 frames and writes input to the exec', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { port } = await startApp(fake);
    const ws = await connect(port);
    const session = fake.sessions[0];
    if (session === undefined) throw new Error('no session attached');

    const outputFrame = waitForFrame(ws, 'output');
    session.push({ stream: 'stdout', data: Buffer.from('ok\n', 'utf8') });
    const frame = await outputFrame;
    expect(frame.data).toBe(Buffer.from('ok\n', 'utf8').toString('base64'));

    sendJson(ws, { type: 'input', data: 'ls\n' });
    await session.waitForWrites(1);
    expect(session.writes[0]?.toString('utf8')).toBe('ls\n');
    ws.close();
  });

  it('case 2: bootstraps the exact tmux recipe on ls-exit-1 and attaches with tty; skips recipe on ls-exit-0', async () => {
    const fresh = new FakeGateway({ lsExit: 1, recipeExit: 0 });
    const a1 = await startApp(fresh);
    await connect(a1.port);
    await fresh.waitForAttach(1);
    expect(fresh.lsCalls[0]).toEqual(['tmux', '-L', 'jukebox-sb-1', 'ls']);
    expect(fresh.recipeCalls[0]).toEqual([
      'setsid',
      'tmux',
      '-L',
      'jukebox-sb-1',
      '-f',
      '/dev/null',
      'new-session',
      '-d',
      '-s',
      'sb-1',
    ]);
    const attach = fresh.attachCalls[0];
    expect(attach?.name).toBe(SANDBOX);
    expect(attach?.command).toEqual([
      'tmux',
      '-L',
      'jukebox-sb-1',
      '-f',
      '/dev/null',
      'attach-session',
      '-t',
      '=sb-1:',
    ]);
    expect(attach?.options).toEqual({ tty: true, cols: 0, rows: 0 });

    const existing = new FakeGateway({ lsExit: 0 });
    const a2 = await startApp(existing);
    await connect(a2.port);
    await existing.waitForAttach(1);
    expect(existing.recipeCalls.length).toBe(0);
    expect(existing.lsCalls.length).toBe(1);
  });

  it('case 2b: a worker sandbox name starts the harness wrapper; re-attach never restarts it', async () => {
    const workerName = 'ccbox-myrepo';
    const fresh = new FakeGateway({ lsExit: 1, recipeExit: 0 });
    const a1 = await startApp(fresh);
    await connect(a1.port, `/term/${workerName}`);
    await fresh.waitForAttach(1);
    expect(fresh.lsCalls[0]).toEqual(['tmux', '-L', `jukebox-${workerName}`, 'ls']);
    expect(fresh.recipeCalls[0]).toEqual([
      'setsid',
      'tmux',
      '-L',
      `jukebox-${workerName}`,
      '-f',
      '/dev/null',
      'new-session',
      '-d',
      '-s',
      workerName,
      '-c',
      '/sandbox/repos/myrepo',
      '--',
      'bash',
      '-lc',
      expect.stringContaining('claude'),
    ]);
    const attach = fresh.attachCalls[0];
    expect(attach?.command).toEqual([
      'tmux',
      '-L',
      `jukebox-${workerName}`,
      '-f',
      '/dev/null',
      'attach-session',
      '-t',
      `=${workerName}:`,
    ]);

    // Re-attach (ls exits 0, a server already exists): no recipe runs again.
    const existing = new FakeGateway({ lsExit: 0 });
    const a2 = await startApp(existing);
    await connect(a2.port, `/term/${workerName}`);
    await existing.waitForAttach(1);
    expect(existing.recipeCalls.length).toBe(0);
    expect(existing.lsCalls.length).toBe(1);
  });

  it('case 3: unknown sandbox closes 4404; shape-invalid name closes 4404 before any gateway call', async () => {
    const notFound = new FakeGateway({
      lsExit: 0,
      execError: new SdkError('not_found', 'nope'),
    });
    const a1 = await startApp(notFound);
    const ws = await connect(a1.port);
    expect(await waitForClose(ws)).toBe(4404);

    const shape = new FakeGateway({ lsExit: 0 });
    const a2 = await startApp(shape);
    const ws2 = await connect(a2.port, '/term/BAD_NAME');
    expect(await waitForClose(ws2)).toBe(4404);
    expect(shape.lsCalls.length).toBe(0);
    expect(shape.recipeCalls.length).toBe(0);
    expect(shape.attachCalls.length).toBe(0);
  });

  it('case 4: malformed frames close 4400, oversized frames close 1009 (ws maxPayload), zero exec writes', async () => {
    const bad = [
      'not json',
      '{"type":"bogus"}',
      '{"type":"input"}',
      '{"type":"input","data":123}',
      '{"type":"resize","cols":"wide","rows":24}',
    ];
    for (const raw of bad) {
      const fake = new FakeGateway({ lsExit: 0 });
      const { port } = await startApp(fake);
      const ws = await connect(port);
      const session = fake.sessions[0];
      if (session === undefined) throw new Error('no session attached');
      ws.send(raw);
      expect(await waitForClose(ws), `raw=${raw}`).toBe(4400);
      expect(session.writes.length).toBe(0);
    }

    // Oversized frame: the ws maxPayload layer (termMaxFrameBytes = 512 in
    // the test config) closes 1009 before the JSON-level 4400 check runs.
    const big = new FakeGateway({ lsExit: 0 });
    const a3 = await startApp(big);
    const ws3 = await connect(a3.port);
    const session3 = big.sessions[0];
    if (session3 === undefined) throw new Error('no session attached');
    ws3.send(JSON.stringify({ type: 'input', data: 'x'.repeat(600) }));
    expect(await waitForClose(ws3)).toBe(1009);
    expect(session3.writes.length).toBe(0);
  });

  it('case 5: stdin watermark flood closes 4400', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { port } = await startApp(fake);
    const ws = await connect(port);
    const session = fake.sessions[0];
    if (session === undefined) throw new Error('no session attached');
    sendJson(ws, { type: 'input', data: 'x'.repeat(100) });
    expect(await waitForClose(ws)).toBe(4400);
    expect(session.writes.length).toBe(0);
  });

  it('case 6: resize frames propagate; invalid bounds close 4400', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { port } = await startApp(fake);
    const ws = await connect(port);
    const session = fake.sessions[0];
    if (session === undefined) throw new Error('no session attached');
    sendJson(ws, { type: 'resize', cols: 120, rows: 40 });
    await session.waitForResizes(1);
    expect(session.resizes).toEqual([{ cols: 120, rows: 40 }]);
    ws.close();

    const invalid = [
      { type: 'resize', cols: 0, rows: 24 },
      { type: 'resize', cols: 501, rows: 24 },
      { type: 'resize', cols: 1.5, rows: 24 },
    ];
    for (const frame of invalid) {
      const fake2 = new FakeGateway({ lsExit: 0 });
      const a2 = await startApp(fake2);
      const ws2 = await connect(a2.port);
      const session2 = fake2.sessions[0];
      if (session2 === undefined) throw new Error('no session attached');
      ws2.send(JSON.stringify(frame));
      expect(await waitForClose(ws2)).toBe(4400);
      expect(session2.resizes.length).toBe(0);
    }
  });

  it('case 7: exit 74 emits exit frame with stdin-overflow reason; exit 0 emits none', async () => {
    const flood = new FakeGateway({ lsExit: 0 });
    const a1 = await startApp(flood);
    const ws = await connect(a1.port);
    const session = flood.sessions[0];
    if (session === undefined) throw new Error('no session attached');
    const exitFrame = waitForFrame(ws, 'exit');
    session.push({ type: 'exit', exitCode: 74 });
    const frame = await exitFrame;
    expect(frame.code).toBe(74);
    expect(frame.reason).toBe('stdin-overflow');
    expect(await waitForClose(ws)).toBe(1000);

    const clean = new FakeGateway({ lsExit: 0 });
    const a2 = await startApp(clean);
    const ws2 = await connect(a2.port);
    const session2 = clean.sessions[0];
    if (session2 === undefined) throw new Error('no session attached');
    const exit2 = waitForFrame(ws2, 'exit');
    session2.push({ type: 'exit', exitCode: 0 });
    const frame2 = await exit2;
    expect(frame2.code).toBe(0);
    expect(frame2).not.toHaveProperty('reason');
  });

  it('case 8: idle timeout closes 1000 after closed/idle frame; reconnect re-attaches a fresh session', async () => {
    const fake = new FakeGateway({ lsExit: 1 });
    const { port } = await startApp(fake);
    const ws = await connect(port);
    const closedFrame = waitForFrame(ws, 'closed');
    const closeCode = waitForClose(ws);
    const frame = await closedFrame;
    expect(frame.reason).toBe('idle');
    expect(await closeCode).toBe(1000);
    expect(fake.sessions[0]?.cancelCalls).toBe(1);

    await connect(port);
    await fake.waitForAttach(2);
    expect(fake.sessions.length).toBe(2);
  });

  it('case 9: socket death cancels the exec and settles done best-effort', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { port } = await startApp(fake);
    const ws = await connect(port);
    const session = fake.sessions[0];
    if (session === undefined) throw new Error('no session attached');
    ws.close();
    await waitForClose(ws);
    expect(session.cancelCalls).toBe(1);
    await expect(session.done).rejects.toMatchObject({ code: 'canceled' });
  });

  it('case 10: session frames — invalid closes 4400, own name is a no-op, other is in-band error without close', async () => {
    const invalid = new FakeGateway({ lsExit: 0 });
    const a1 = await startApp(invalid);
    const ws = await connect(a1.port);
    ws.send(JSON.stringify({ type: 'session', name: 'BAD!' }));
    expect(await waitForClose(ws)).toBe(4400);

    const own = new FakeGateway({ lsExit: 0 });
    const a2 = await startApp(own);
    const ws2 = await connect(a2.port);
    const session2 = own.sessions[0];
    if (session2 === undefined) throw new Error('no session attached');
    // The no-op is proven by the socket still relaying input afterwards.
    ws2.send(JSON.stringify({ type: 'session', name: SANDBOX }));
    ws2.send(JSON.stringify({ type: 'input', data: 'ok' }));
    await session2.waitForWrites(1);
    ws2.close();

    const other = new FakeGateway({ lsExit: 0 });
    const a3 = await startApp(other);
    const ws3 = await connect(a3.port);
    const session3 = other.sessions[0];
    if (session3 === undefined) throw new Error('no session attached');
    const errFrame = waitForFrame(ws3, 'error');
    ws3.send(JSON.stringify({ type: 'session', name: 'other' }));
    const frame = await errFrame;
    expect(frame.code).toBe('session_unsupported');
    // The in-band error must NOT close the socket: input still relays.
    ws3.send(JSON.stringify({ type: 'input', data: 'ok' }));
    await session3.waitForWrites(1);
    ws3.close();
  });

  it('case 11: non-SDK bootstrap error surfaces a fixed message without the exception text', async () => {
    const fake = new FakeGateway({
      lsExit: 0,
      execError: new Error('boom https://127.0.0.1:18080 secret'),
    });
    // The bridge sends the error frame + closes during a handshake race:
    // the fake's execInteractive throws on the first await tick, so both
    // events can arrive before the client's 'open' resolves. Capture them
    // from a client whose listeners attach before the handshake completes.
    const { port } = await startApp(fake);
    const captured = captureFirstFrameAndClose(port);
    const frame = await captured.frame;
    const closeCode = await captured.closeCode;
    expect(frame.code).toBe('internal');
    expect(typeof frame.message).toBe('string');
    expect(String(frame.message)).not.toContain('secret');
    expect(String(frame.message)).not.toContain('https://127.0.0.1:18080');
    expect(closeCode).toBe(1011);
  });

  it('case 12: detach frame cancels the exec, closes 1000, and tmux survives (no destructive call)', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { port } = await startApp(fake);
    const ws = await connect(port);
    const session = fake.sessions[0];
    if (session === undefined) throw new Error('no session attached');
    sendJson(ws, { type: 'detach' });
    expect(await waitForClose(ws)).toBe(1000);
    // Channel-level cancel only (same closing-guard path as case 8): the
    // exec is canceled, nothing targets the tmux session, and no in-band
    // error frame is emitted — the done promise rejects `canceled`, not a
    // gateway error.
    expect(session.cancelCalls).toBe(1);
    expect(fake.lsCalls.length).toBe(1);
    expect(fake.recipeCalls.length).toBe(0);
    await expect(session.done).rejects.toMatchObject({ code: 'canceled' });
  });

  it('case 13: upgrade without a ticket is rejected (no 101)', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { port } = await startApp(fake);
    await expect(connect(port, `/term/${SANDBOX}`, null)).rejects.toThrow(
      /Unexpected server response: 401/,
    );
    expect(fake.attachCalls.length).toBe(0);
  });

  it('case 14: a ticket minted for another sandbox is rejected', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { port, tickets } = await startApp(fake);
    const foreign = tickets.issue({
      kind: 'sandbox',
      sandbox: 'other-sandbox',
      sub: TEST_USER.sub,
    }).ticket;
    await expect(connect(port, `/term/${SANDBOX}`, foreign)).rejects.toThrow(
      /Unexpected server response: 401/,
    );
    expect(fake.attachCalls.length).toBe(0);
  });

  it('case 15: a reused ticket is rejected on the second upgrade', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { port, tickets } = await startApp(fake);
    const ticket = tickets.issue({ kind: 'sandbox', sandbox: SANDBOX, sub: TEST_USER.sub }).ticket;
    const ws1 = await connect(port, `/term/${SANDBOX}`, ticket);
    ws1.close();
    await waitForClose(ws1);
    await expect(connect(port, `/term/${SANDBOX}`, ticket)).rejects.toThrow(
      /Unexpected server response: 401/,
    );
  });

  it('case 16: a foreign Origin header is rejected before the ticket is consumed', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { port, tickets } = await startApp(fake);
    const ticket = tickets.issue({ kind: 'sandbox', sandbox: SANDBOX, sub: TEST_USER.sub }).ticket;
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/term/${SANDBOX}?ticket=${encodeURIComponent(ticket)}`,
      { headers: { origin: 'https://evil.test' } },
    );
    const err = await new Promise<Error>((resolve) => {
      ws.on('error', (e: Error) => resolve(e));
    });
    expect(err.message).toMatch(/Unexpected server response: 403/);
    expect(fake.attachCalls.length).toBe(0);
    // The ticket was never consumed — origin is checked first. consume()
    // deletes on lookup, so a second consume() call on an un-consumed
    // ticket still returns it.
    expect(tickets.consume(ticket)).toEqual({
      kind: 'sandbox',
      sandbox: SANDBOX,
      sub: TEST_USER.sub,
      expiresAt: expect.any(Number),
    });
  });

  it('case 17: POST /api/term/ticket — 200 admin, 403 non-admin, 401 anonymous, 400 bad name', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const auth = await testAuthDeps();
    const app = await createApp({
      term: { gateway: toGatewayClient(fake), config: makeConfig() },
      auth,
    });
    apps.push(app);

    const ok = await withSession(
      app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/term/ticket',
      payload: { sandbox: SANDBOX },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().ticket).toBeTypeOf('string');

    // D9: /api/term/ticket is admin-only (no per-sandbox ownership check
    // exists today — the F5 gap).
    const forbidden = await withSession(app)({
      method: 'POST',
      url: '/api/term/ticket',
      payload: { sandbox: SANDBOX },
    });
    expect(forbidden.statusCode).toBe(403);

    const anon = await app.inject({
      method: 'POST',
      url: '/api/term/ticket',
      payload: { sandbox: SANDBOX },
    });
    expect(anon.statusCode).toBe(401);

    const bad = await withSession(
      app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/term/ticket',
      payload: { sandbox: 'BAD NAME' },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('invalid_name');
  });

  it('M1 regression: an unparsable absolute-form upgrade target closes the socket instead of crashing the process', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { port } = await startApp(fake);

    // Absolute-form request-target with a malformed IPv6 host (no closing
    // `]`): `new URL(req.url, 'http://localhost')` throws for this target,
    // and the raw 'upgrade' listener ran outside any try/catch — an
    // uncaught throw there crashed the whole process (the `new URL()` parse
    // at the top of the upgrade handler).
    const response = await new Promise<Buffer>((resolve, reject) => {
      const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
        socket.write(
          'GET http://[::1/term/sb-1?ticket=x HTTP/1.1\r\n' +
            'Host: 127.0.0.1\r\n' +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
            'Sec-WebSocket-Version: 13\r\n\r\n',
        );
      });
      const chunks: Buffer[] = [];
      socket.on('data', (chunk) => chunks.push(chunk));
      socket.on('close', () => resolve(Buffer.concat(chunks)));
      socket.on('error', reject);
    });
    // Never a successful handshake (101); either no bytes (destroyed
    // before any response) or a plain HTTP rejection — never a crash.
    expect(response.toString('utf8')).not.toMatch(/^HTTP\/1\.1 101/);

    // The server (and the process it runs in) must still be alive and
    // serving requests afterward.
    const health = await new Promise<Buffer>((resolve, reject) => {
      const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
        socket.write('GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
      });
      const chunks: Buffer[] = [];
      socket.on('data', (chunk) => chunks.push(chunk));
      socket.on('end', () => resolve(Buffer.concat(chunks)));
      socket.on('error', reject);
    });
    expect(health.toString('utf8')).toMatch(/^HTTP\/1\.1 200/);
  });

  it('M2 regression: a TCP reset while the 401/403 rejection is written never crashes the process', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { port } = await startApp(fake);
    const uncaught = recordUncaught();
    try {
      // Node strips its own socket 'error' listener before emitting
      // 'upgrade'; writing the rejection to a peer that has already reset
      // raised an unhandled ECONNRESET/EPIPE and killed the process.
      for (let i = 0; i < 50; i++) {
        await upgradeThenReset(port, `/term/${SANDBOX}?ticket=bogus`);
      }
      for (let i = 0; i < 50; i++) {
        await upgradeThenReset(
          port,
          `/term/${SANDBOX}?ticket=bogus`,
          'Origin: https://evil.test\r\n',
        );
      }
      expect(await rawHealth(port)).toMatch(/^HTTP\/1\.1 200/);
      expect(uncaught.errors).toEqual([]);
    } finally {
      uncaught.stop();
    }
    expect(fake.attachCalls.length).toBe(0);
  });

  it('M2 regression: a protocol-violating frame during the async bootstrap never crashes the process', async () => {
    const fake = new GatedGateway({ lsExit: 0 });
    const { port, tickets } = await startApp(fake);
    const uncaught = recordUncaught();
    try {
      // Valid ticket → 101, then the bridge awaits the (gated) tmux
      // bootstrap; a reserved-opcode frame sent in that window makes the
      // server WebSocket emit 'error' before runSession attaches handlers.
      // Also the shape-invalid-name path (101 then close 4404).
      for (const name of [SANDBOX, 'BAD!']) {
        const ticket = tickets.issue({
          kind: 'sandbox',
          sandbox: SANDBOX,
          sub: TEST_USER.sub,
        }).ticket;
        const reply = await upgradeThenSend(
          port,
          `/term/${name}?ticket=${encodeURIComponent(ticket)}`,
          // FIN + reserved opcode 0x3, masked, empty payload.
          Buffer.from([0x83, 0x80, 1, 2, 3, 4]),
        );
        expect(reply).toMatch(/^HTTP\/1\.1 101/);
      }
      fake.release();
      expect(await rawHealth(port)).toMatch(/^HTTP\/1\.1 200/);
      expect(uncaught.errors).toEqual([]);
    } finally {
      uncaught.stop();
    }
  });

  it('M2 regression: a client reset during the async bootstrap cancels the attached exec (no leak)', async () => {
    const fake = new GatedGateway({ lsExit: 0 });
    // Long idle timeout: only the reset itself may trigger the cancel.
    const { app, port, tickets } = await startApp(fake, { termIdleCloseMs: 600_000 });
    let serverSocketClosed: () => void = () => {};
    const closed = new Promise<void>((resolve) => {
      serverSocketClosed = resolve;
    });
    app.server.prependListener('upgrade', (_req, socket) => {
      socket.once('close', () => serverSocketClosed());
    });
    const ticket = tickets.issue({ kind: 'sandbox', sandbox: SANDBOX, sub: TEST_USER.sub }).ticket;
    const reply = await upgradeThenReset(
      port,
      `/term/${SANDBOX}?ticket=${encodeURIComponent(ticket)}`,
      '',
      'after-101',
    );
    expect(reply).toMatch(/^HTTP\/1\.1 101/);
    // Let the server observe the reset and the WebSocket emit 'close'
    // before the bootstrap resumes.
    await closed;
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    fake.release();
    await fake.waitForAttach(1);
    const session = fake.sessions[0];
    if (session === undefined) throw new Error('no session attached');
    await vi.waitFor(() => expect(session.cancelCalls).toBe(1));
    await expect(session.done).rejects.toMatchObject({ code: 'canceled' });
  });
});

describe('term bridge /term/:agentId (per-agent, #81)', () => {
  async function setupRunning(fake: FakeGateway): Promise<{
    app: FastifyInstance;
    port: number;
    tickets: TicketStore;
    store: AgentStore;
    runtime: ReturnType<typeof createFakeAgentRuntime>;
    agentA: Awaited<ReturnType<typeof seedAgentFixture>>['agentA'];
    agentB: Awaited<ReturnType<typeof seedAgentFixture>>['agentB'];
  }> {
    const store = createMemoryAgentStore();
    const { agentA, agentB } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    const { app, port, tickets } = await startApp(fake, {}, { agents: { store, runtime } });
    return { app, port, tickets, store, runtime, agentA, agentB };
  }

  it('case 1: owner happy path — bootstraps the agent harness and relays frames', async () => {
    const fake = new FakeGateway({ lsExit: 1, recipeExit: 0 });
    const { app, port, agentA } = await setupRunning(fake);
    const ticket = await mintAgentTicket(app, OWNER, agentA.id);
    const ws = await connect(port, `/term/${agentA.id}`, ticket);
    await fake.waitForAttach(1);

    expect(fake.lsCalls[0]).toEqual(['tmux', '-L', `jukebox-${agentA.sandboxName}`, 'ls']);
    expect(fake.recipeCalls[0]).toEqual([
      'setsid',
      'tmux',
      '-L',
      `jukebox-${agentA.sandboxName}`,
      '-f',
      '/dev/null',
      'new-session',
      '-d',
      '-s',
      agentA.sandboxName,
      '-c',
      '/sandbox/home',
      '--',
      'bash',
      '-lc',
      expect.stringContaining('claude'),
    ]);
    const attach = fake.attachCalls[0];
    expect(attach?.name).toBe(agentA.sandboxName);
    expect(attach?.command).toEqual([
      'tmux',
      '-L',
      `jukebox-${agentA.sandboxName}`,
      '-f',
      '/dev/null',
      'attach-session',
      '-t',
      `=${agentA.sandboxName}:`,
    ]);
    expect(attach?.options).toMatchObject({ tty: true });

    const session = fake.sessions[0];
    if (session === undefined) throw new Error('no session attached');
    sendJson(ws, { type: 'input', data: 'ls\n' });
    await session.waitForWrites(1);
    expect(session.writes[0]?.toString('utf8')).toBe('ls\n');

    const outputFrame = waitForFrame(ws, 'output');
    session.push({ stream: 'stdout', data: Buffer.from('ok\n', 'utf8') });
    const frame = await outputFrame;
    expect(frame.data).toBe(Buffer.from('ok\n', 'utf8').toString('base64'));
    ws.close();
  });

  it('case 2: shared user, group member and admin all reach the same session', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { app, port, agentA } = await setupRunning(fake);
    for (const user of [OWNER, SHARED_USER, GROUP_MEMBER, TEST_ADMIN]) {
      const ticket = await mintAgentTicket(app, user, agentA.id);
      await connect(port, `/term/${agentA.id}`, ticket);
    }
    await fake.waitForAttach(4);
    expect(fake.attachCalls.length).toBe(4);
    for (const call of fake.attachCalls) {
      expect(call.name).toBe(agentA.sandboxName);
      expect(call.command).toEqual(fake.attachCalls[0]?.command);
    }
  });

  it('case 3: bootstrap race — the recipe loser re-checks ls and attaches without an error frame', async () => {
    const fake = new FakeGateway({
      lsExit: 0,
      lsExitSequence: [1, 1, 0],
      recipeExitSequence: [0, 1],
    });
    const { app, port, agentA } = await setupRunning(fake);
    const [ticket1, ticket2] = await Promise.all([
      mintAgentTicket(app, OWNER, agentA.id),
      mintAgentTicket(app, SHARED_USER, agentA.id),
    ]);
    const results = await Promise.all([
      connect(port, `/term/${agentA.id}`, ticket1),
      connect(port, `/term/${agentA.id}`, ticket2),
    ]);
    await fake.waitForAttach(2);
    expect(fake.attachCalls.length).toBe(2);
    for (const ws of results) {
      expect(ws.readyState).toBe(WebSocket.OPEN);
    }
  });

  it('case 4: no ticket is rejected (no 101), zero attach', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { port, agentA } = await setupRunning(fake);
    await expect(connect(port, `/term/${agentA.id}`, null)).rejects.toThrow(
      /Unexpected server response: 401/,
    );
    expect(fake.attachCalls.length).toBe(0);
  });

  it('case 5: an expired ticket is rejected', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    let now = 1_000_000;
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    const { app, port } = await startApp(fake, {}, { agents: { store, runtime }, now: () => now });
    const ticket = await mintAgentTicket(app, OWNER, agentA.id);
    now += 30_001;
    await expect(connect(port, `/term/${agentA.id}`, ticket)).rejects.toThrow(
      /Unexpected server response: 401/,
    );
    expect(fake.attachCalls.length).toBe(0);
  });

  it('case 6: a reused agent ticket is rejected on the second upgrade', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { app, port, agentA } = await setupRunning(fake);
    const ticket = await mintAgentTicket(app, OWNER, agentA.id);
    const ws1 = await connect(port, `/term/${agentA.id}`, ticket);
    ws1.close();
    await waitForClose(ws1);
    await expect(connect(port, `/term/${agentA.id}`, ticket)).rejects.toThrow(
      /Unexpected server response: 401/,
    );
  });

  it('case 7: a ticket bound elsewhere is rejected', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { app, port, tickets, agentA, agentB } = await setupRunning(fake);
    const ticketForA = await mintAgentTicket(app, OWNER, agentA.id);
    await expect(connect(port, `/term/${agentB.id}`, ticketForA)).rejects.toThrow(
      /Unexpected server response: 401/,
    );

    const legacyTicket = tickets.issue({
      kind: 'sandbox',
      sandbox: 'sb-1',
      sub: TEST_USER.sub,
    }).ticket;
    await expect(connect(port, `/term/${agentA.id}`, legacyTicket)).rejects.toThrow(
      /Unexpected server response: 401/,
    );

    const ticketForB = await mintAgentTicket(app, TEST_ADMIN, agentB.id);
    await expect(connect(port, '/term/sb-1', ticketForB)).rejects.toThrow(
      /Unexpected server response: 401/,
    );
    expect(fake.attachCalls.length).toBe(0);
  });

  it('case 8: a share revoked (or the agent deleted) after mint gets 404 at upgrade', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { app, port, store, agentA } = await setupRunning(fake);
    const ticket = await mintAgentTicket(app, SHARED_USER, agentA.id);
    await store.replaceShares(agentA.id, [], OWNER.sub);
    await expect(connect(port, `/term/${agentA.id}`, ticket)).rejects.toThrow(
      /Unexpected server response: 404/,
    );
    expect(fake.attachCalls.length).toBe(0);

    const ticket2 = await mintAgentTicket(app, OWNER, agentA.id);
    await store.deleteAgent(agentA.id);
    await expect(connect(port, `/term/${agentA.id}`, ticket2)).rejects.toThrow(
      /Unexpected server response: 404/,
    );
    expect(fake.attachCalls.length).toBe(0);
  });

  it('case 9: stopped between mint and upgrade — opens then closes 4409, zero attach', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    runtime.statusOf = vi
      .fn()
      .mockResolvedValueOnce('running')
      .mockResolvedValue('off') as typeof runtime.statusOf;
    const { app, port } = await startApp(fake, {}, { agents: { store, runtime } });
    const ticket = await mintAgentTicket(app, OWNER, agentA.id);
    const ws = await connect(port, `/term/${agentA.id}`, ticket);
    expect(await waitForClose(ws)).toBe(4409);
    expect(fake.lsCalls.length).toBe(0);
    expect(fake.attachCalls.length).toBe(0);
  });

  it('case 10: status projection throws at upgrade — in-band internal error, close 1011', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    runtime.statusOf = vi
      .fn()
      .mockResolvedValueOnce('running')
      .mockRejectedValue(new Error('gateway unreachable')) as typeof runtime.statusOf;
    const { app, port } = await startApp(fake, {}, { agents: { store, runtime } });
    const ticket = await mintAgentTicket(app, OWNER, agentA.id);
    // Listeners are attached BEFORE 'open': the server sends the error
    // frame and closes as soon as the socket is handed over, with no
    // client action to wait on first — attaching after `await connect()`
    // races losing messages emitted before the listener existed.
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/term/${agentA.id}?ticket=${encodeURIComponent(ticket)}`,
      { headers: { origin: TEST_PUBLIC_URL } },
    );
    const errFrame = waitForFrame(ws, 'error');
    const closeCode = waitForClose(ws);
    const frame = await errFrame;
    expect(frame.code).toBe('internal');
    expect(frame.message).toBe('terminal exec failed');
    expect(await closeCode).toBe(1011);
  });

  it('case 11: a store failure at upgrade answers raw 500; the app stays alive', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    const { app, port } = await startApp(fake, {}, { agents: { store, runtime } });
    const ticket = await mintAgentTicket(app, OWNER, agentA.id);
    // The upgrade listener's single getAgentWithShares call (the
    // re-authorization read, F2) fails — never the mint-time read, which
    // already happened above through the real route.
    store.getAgentWithShares = (async () => {
      throw new Error('db unreachable');
    }) as typeof store.getAgentWithShares;
    await expect(connect(port, `/term/${agentA.id}`, ticket)).rejects.toThrow(
      /Unexpected server response: 500/,
    );
    expect(fake.attachCalls.length).toBe(0);
    expect(await rawHealth(port)).toMatch(/^HTTP\/1\.1 200/);
  });

  it('case 12: a client reset during the async authorization lookup leaks nothing', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    const { app, port } = await startApp(fake, {}, { agents: { store, runtime } });
    const ticket = await mintAgentTicket(app, OWNER, agentA.id);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = store.getAgentWithShares.bind(store);
    store.getAgentWithShares = (async (id: string) => {
      await gate;
      return original(id);
    }) as typeof store.getAgentWithShares;

    // Destroy the server's own socket reference directly instead of
    // racing a real TCP RST round-trip: deterministic, and exercises the
    // exact `socket.destroyed` check upgradeAgent makes after the await.
    let serverSocketClosed: () => void = () => {};
    const closed = new Promise<void>((resolve) => {
      serverSocketClosed = resolve;
    });
    app.server.prependListener('upgrade', (_req, socket) => {
      socket.once('close', () => serverSocketClosed());
      socket.destroy();
    });

    const client = new WebSocket(
      `ws://127.0.0.1:${port}/term/${agentA.id}?ticket=${encodeURIComponent(ticket)}`,
      { headers: { origin: TEST_PUBLIC_URL } },
    );
    client.on('error', () => {});
    await closed;
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fake.attachCalls.length).toBe(0);
    expect(await rawHealth(port)).toMatch(/^HTTP\/1\.1 200/);
  });

  it('case 13: a foreign Origin is rejected before the agent ticket is consumed', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { app, port, tickets, agentA } = await setupRunning(fake);
    const ticket = await mintAgentTicket(app, OWNER, agentA.id);
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/term/${agentA.id}?ticket=${encodeURIComponent(ticket)}`,
      { headers: { origin: 'https://evil.test' } },
    );
    const err = await new Promise<Error>((resolve) => {
      ws.on('error', (e: Error) => resolve(e));
    });
    expect(err.message).toMatch(/Unexpected server response: 403/);
    expect(fake.attachCalls.length).toBe(0);
    expect(tickets.consume(ticket)).toMatchObject({ kind: 'agent', agentId: agentA.id });
  });

  it('case 14: resize frames propagate over the agent path; an invalid frame closes 4400', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { app, port, agentA } = await setupRunning(fake);
    const ticket = await mintAgentTicket(app, OWNER, agentA.id);
    const ws = await connect(port, `/term/${agentA.id}`, ticket);
    const session = fake.sessions[0];
    if (session === undefined) throw new Error('no session attached');
    sendJson(ws, { type: 'resize', cols: 100, rows: 30 });
    await session.waitForResizes(1);
    expect(session.resizes).toEqual([{ cols: 100, rows: 30 }]);
    ws.close();

    const ticket2 = await mintAgentTicket(app, OWNER, agentA.id);
    const ws2 = await connect(port, `/term/${agentA.id}`, ticket2);
    ws2.send('not json');
    expect(await waitForClose(ws2)).toBe(4400);
  });
});

const RAW_UPGRADE_HEADERS =
  'Host: 127.0.0.1\r\n' +
  'Upgrade: websocket\r\n' +
  'Connection: Upgrade\r\n' +
  'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
  'Sec-WebSocket-Version: 13\r\n';

/** Collects process-level uncaught exceptions for the duration of a test. */
function recordUncaught(): { errors: unknown[]; stop: () => void } {
  const errors: unknown[] = [];
  const onError = (err: unknown): void => {
    errors.push(err);
  };
  process.on('uncaughtException', onError);
  return { errors, stop: () => process.off('uncaughtException', onError) };
}

/** Raw upgrade request followed by a TCP RST (SO_LINGER 0) — immediately
 * after the request is flushed, or once the 101 arrives (`after-101`).
 * Resolves with whatever bytes arrived before the reset. */
function upgradeThenReset(
  port: number,
  path: string,
  extraHeaders = '',
  when: 'after-write' | 'after-101' = 'after-write',
): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
      socket.setNoDelay(true);
      socket.write(`GET ${path} HTTP/1.1\r\n${RAW_UPGRADE_HEADERS}${extraHeaders}\r\n`, () => {
        if (when === 'after-write') socket.resetAndDestroy();
      });
    });
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      if (when === 'after-101' && Buffer.concat(chunks).includes('\r\n\r\n')) {
        socket.resetAndDestroy();
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

/** Raw upgrade request; once the response head arrives, sends `frame` and
 * resolves with the response head when the server closes the connection. */
function upgradeThenSend(port: number, path: string, frame: Buffer): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let sent = false;
    const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
      socket.write(`GET ${path} HTTP/1.1\r\n${RAW_UPGRADE_HEADERS}\r\n`);
    });
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      if (!sent && Buffer.concat(chunks).includes('\r\n\r\n')) {
        sent = true;
        socket.write(frame);
      }
    });
    socket.on('end', () => socket.end());
    socket.on('error', () => {});
    socket.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

/** Plain `GET /api/health` over a fresh raw connection; resolves the response. */
function rawHealth(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
      socket.write('GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    });
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
  });
}
