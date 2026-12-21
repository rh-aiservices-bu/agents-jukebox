import net from 'node:net';
import { type Duplex, Writable } from 'node:stream';
import { type Agent, agentSandboxName, TERM_CLOSE_REVOKED } from '@agents-jukebox/shared';
import { SdkError } from '@ai-openshell/sdk';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { HarnessStore } from '../admin/store.js';
import type { AgentRuntime } from '../agents/runtime.js';
import type { AgentStore } from '../agents/store.js';
import { createApp } from '../app.js';
import type { TermTicket, TicketStore } from '../auth/tickets.js';
import {
  type BackendConfig,
  DEFAULT_HARNESS_CATALOG,
  DEFAULT_PROVIDERS,
  DEFAULT_STATIC_DIR,
} from '../config.js';
import type { AgentWithShares } from '../db/index.js';
import type { GatewayClient, TermSessionControl, TermStreamEvent } from '../gateway/client.js';
import { buildLoggerOptions } from '../logging.js';
import { createShutdownHandler } from '../shutdown.js';
import { createTermAttachments } from '../term/attachments.js';
import {
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  createMemoryAgentStore,
  GROUP_MEMBER,
  NO_AGENT_LIMIT,
  OWNER,
  SHARED_USER,
  STRANGER,
  seedAgentFixture,
} from './helpers/agents.js';
import { TEST_ADMIN, TEST_PUBLIC_URL, testAuthDeps, withSession } from './helpers/auth.js';
import { type Deferred, deferred } from './helpers/deferred.js';
import { createMemoryHarnessStore } from './helpers/harnesses.js';
import { createFailingTicketStore } from './helpers/ticket-store.js';

// The seeded agent A (`seedAgentFixture`): the path segment a ticket binds,
// and the gateway sandbox name the FakeGateway sees / a session frame's
// "own name".
const AGENT_ID = 'a0000000-0000-4000-8000-000000000001';
const AGENT_SANDBOX = agentSandboxName(AGENT_ID);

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
  // #122 — when set, cancel() only counts the call (see FakeGatewayOptions).
  private readonly deferCancel: boolean;
  private readonly values: TermStreamEvent[] = [];
  private ended = false;
  private pendingReject: unknown;
  private readonly doneSettlers: Array<(result: { code: number } | { error: unknown }) => void> =
    [];
  private doneSettled = false;
  private readonly writeWaiters: Array<() => void> = [];
  private readonly resizeWaiters: Array<() => void> = [];

  constructor(deferCancel = false) {
    this.deferCancel = deferCancel;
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

  // #122 — rejects only `done`; the output pull stays pending and unfailed,
  // like a failure the output pump has not read yet (e.g. while it waits on
  // backpressure) when the peer leaves.
  failDone(error: unknown): void {
    this.notifyDone({ error });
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
    // #122 — a deferred cancel leaves `done` and the output pending, as an
    // SDK whose cancel settles later would; the case settles them with endWith().
    if (this.deferCancel) return;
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
  // #122 — cancel() only counts the call and leaves `done` and the output
  // pending until the case calls endWith(), like an SDK whose cancel
  // settles later.
  deferCancel?: boolean;
  // #122 — each attached session is already ended with this when the control
  // reaches the bridge: a `done` that failed before any local cancel.
  failOnAttach?: unknown;
}

class FakeGateway {
  readonly sessions: FakeSession[] = [];
  readonly lsCalls: string[][] = [];
  readonly recipeCalls: string[][] = [];
  execStreamCalls = 0;
  readonly execStreamSignals: Array<AbortSignal | undefined> = [];
  readonly attachCalls: Array<{ name: string; command: string[]; options?: unknown }> = [];
  private readonly lsExit: number;
  private readonly recipeExit: number;
  private readonly execError: unknown;
  private readonly lsExitSequence: number[];
  private readonly recipeExitSequence: number[];
  private readonly deferCancel: boolean;
  private readonly failOnAttach: unknown;
  private readonly attachWaiters: Array<() => void> = [];

  constructor(options: FakeGatewayOptions) {
    this.lsExit = options.lsExit;
    this.recipeExit = options.recipeExit ?? 0;
    this.execError = options.execError;
    this.lsExitSequence = options.lsExitSequence ?? [];
    this.recipeExitSequence = options.recipeExitSequence ?? [];
    this.deferCancel = options.deferCancel ?? false;
    this.failOnAttach = options.failOnAttach;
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

  /** #105 — the signal recorder is separate from the stream body so a
   * gated subclass can record before it waits and still emit exactly once. */
  protected recordExecStreamSignal(opts?: { signal?: AbortSignal }): void {
    this.execStreamSignals.push(opts?.signal);
  }

  async *execStream(
    _name: string,
    command: string[],
    opts?: { signal?: AbortSignal },
  ): AsyncGenerator<TermStreamEvent> {
    this.recordExecStreamSignal(opts);
    yield* this.emitExecStream(command);
  }

  protected async *emitExecStream(command: string[]): AsyncGenerator<TermStreamEvent> {
    this.execStreamCalls += 1;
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
    const session = new FakeSession(this.deferCancel);
    this.sessions.push(session);
    void session.done.then(
      (code) => {
        this.lastSettledCode = code;
      },
      (error: unknown) => {
        this.lastSettledError = error;
      },
    );
    if (this.failOnAttach !== undefined) session.endWith(this.failOnAttach);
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
  private readonly abortOnRelease: boolean;

  constructor(options: FakeGatewayOptions & { abortOnRelease?: boolean }) {
    super(options);
    this.abortOnRelease = options.abortOnRelease ?? false;
  }

  release(): void {
    this.releaseGate();
  }

  override async *execStream(
    _name: string,
    command: string[],
    opts?: { signal?: AbortSignal },
  ): AsyncGenerator<TermStreamEvent> {
    this.recordExecStreamSignal(opts);
    await this.gate;
    if (this.abortOnRelease && opts?.signal?.aborted === true) {
      throw new SdkError('canceled', 'exec aborted by client close');
    }
    yield* this.emitExecStream(command);
  }
}

const toGatewayClient = (fake: FakeGateway): GatewayClient =>
  ({
    deleteAndWait: vi.fn(),
    createAgentSandbox: vi.fn(),
    listSandboxes: vi.fn(),
    getSandbox: vi.fn(),
    stopSandbox: vi.fn(),
    execInteractive: (
      name: string,
      command: string[],
      options?: { tty?: boolean; cols?: number; rows?: number },
    ) => fake.execInteractive(name, command, options),
    execStream: (name: string, command: string[], opts?: { signal?: AbortSignal }) =>
      fake.execStream(name, command, opts),
  }) as unknown as GatewayClient;

function makeConfig(): BackendConfig {
  return {
    gateway: 'https://127.0.0.1:18080',
    clientCert: Buffer.alloc(0),
    clientKey: Buffer.alloc(0),
    workspace: 'default',
    sharedEnvConfigMap: 'agents-jukebox-shared-env',
    staticDir: DEFAULT_STATIC_DIR,
    harnessCatalog: { ...DEFAULT_HARNESS_CATALOG },
    providers: { ...DEFAULT_PROVIDERS },
    networkGlobalAllow: ['*'],
    networkPolicyPushMaxAgents: 100,
    networkPolicyPushBudgetMs: 45_000,
    port: 3000,
    termMaxFrameBytes: 512,
    termStdinWatermarkBytes: 64,
    termIdleCloseMs: 50,
    presencePollMs: 5000,
    sessionRetentionDays: 90,
    rpcTimeoutMs: 15_000,
    rpcCreateTimeoutMs: 30_000,
    readyDbTimeoutMs: 2000,
    credentialMaxPerAgent: 20, // #184
    termMaxSocketsPerAgent: 3,
    termMaxSocketsPerUser: 8,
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
    agents?: { store: AgentStore; runtime: AgentRuntime; harnessStore?: HarnessStore };
    now?: () => number;
    // #101 — replace the app's ticket store (a failing/holding consumer, or
    // a second app whose `consume` rejects while another app's `issue` works).
    tickets?: TicketStore;
    // #122 — capture stream for the app's logger (`captureLogs`); absent =
    // logging off, as before.
    logs?: Writable;
  },
): Promise<{ app: FastifyInstance; port: number; tickets: TicketStore }> {
  const auth = await testAuthDeps({ now: opts?.now, tickets: opts?.tickets });
  // Default: the seeded agents with a `running` fake runtime, so a case that
  // only exercises the session machinery needs no explicit agent wiring.
  let agents = opts?.agents;
  if (agents === undefined) {
    const store = createMemoryAgentStore();
    await seedAgentFixture(store);
    agents = { store, runtime: createFakeAgentRuntime({ statusOf: 'running' }) };
  }
  const app = await createApp({
    term: { gateway: toGatewayClient(fake), config: { ...makeConfig(), ...configOverrides } },
    auth,
    agents: {
      store: agents.store,
      volumes: createFakeAgentVolumes(),
      limits: NO_AGENT_LIMIT,
      runtime: agents.runtime,
      harnessStore: agents.harnessStore,
    },
    logger: opts?.logs === undefined ? false : buildLoggerOptions('debug', opts.logs),
  });
  apps.push(app);
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const port = Number(address.split(':').pop());
  ticketStoreByPort.set(port, auth.tickets);
  return { app, port, tickets: auth.tickets };
}

/** Mints a per-agent ticket through the real route (blueprint §4.5 helper),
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

async function autoTicket(port: number, path: string): Promise<string | undefined> {
  return (
    await ticketStoreByPort.get(port)?.issue({
      kind: 'agent',
      agentId: path.slice('/term/'.length),
      principal: { sub: OWNER.sub, groups: [], admin: false },
    })
  )?.ticket;
}

/** Auto-mints an owner-bound agent ticket for the id in `path` via the app's
 * ticket store (the minted principal owns agent A), unless `ticketOverride` is
 * given: `null` connects with no ticket query param at all, a string uses
 * it verbatim (e.g. a stale/foreign/reused ticket). */
async function connect(
  port: number,
  path = `/term/${AGENT_ID}`,
  ticketOverride?: string | null,
): Promise<WebSocket> {
  let url = `ws://127.0.0.1:${port}${path}`;
  if (ticketOverride !== null) {
    let ticket = ticketOverride;
    if (ticket === undefined) {
      ticket = await autoTicket(port, path);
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

async function captureFirstFrameAndClose(
  port: number,
  path = `/term/${AGENT_ID}`,
): Promise<{
  frame: Promise<Record<string, unknown>>;
  closeCode: Promise<number>;
}> {
  const ticket = await autoTicket(port, path);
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

describe('term bridge session machinery over /term/:agentId (real http + ws transport)', () => {
  it('case 2: skips the recipe on ls-exit-0 and attaches with tty', async () => {
    const existing = new FakeGateway({ lsExit: 0 });
    const { port } = await startApp(existing);
    await connect(port);
    await existing.waitForAttach(1);
    expect(existing.recipeCalls.length).toBe(0);
    expect(existing.lsCalls.length).toBe(1);
    expect(existing.lsCalls[0]).toEqual(['tmux', '-L', `jukebox-${AGENT_SANDBOX}`, 'ls']);
    const attach = existing.attachCalls[0];
    expect(attach?.name).toBe(AGENT_SANDBOX);
    expect(attach?.command).toEqual([
      'tmux',
      '-L',
      `jukebox-${AGENT_SANDBOX}`,
      '-f',
      '/dev/null',
      'attach-session',
      '-t',
      `=${AGENT_SANDBOX}:`,
    ]);
    expect(attach?.options).toEqual({ tty: true, cols: 0, rows: 0 });
  });

  // #180 — graceful shutdown: the term bridge's preClose hook closes every
  // attached socket with the bare RFC 6455 Going Away code, which the
  // frontend's close-code ladder treats as retryable (auto-reconnect).
  it('#180: graceful shutdown closes attached sockets with 1001', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { app, port } = await startApp(fake);
    const ws = await connect(port);
    const code = waitForClose(ws); // registered FIRST: no close event missed
    const exitSpy = vi.fn();
    const onShutdown = createShutdownHandler({
      app,
      reconciler: { stop() {} },
      presenceCollector: { stop() {} },
      permissionSweeper: { stop() {} },
      retentionSweeper: { stop() {} },
      graceMs: 500,
      exit: exitSpy,
    });
    // Capture the first invocation's promise; re-invoking onShutdown would
    // take the re-entrancy guard and exit(1).
    const draining = onShutdown('SIGTERM');
    expect(await code).toBe(1001);
    await draining;
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('case 3: a gateway not_found after the handshake closes 4404', async () => {
    const notFound = new FakeGateway({
      lsExit: 0,
      execError: new SdkError('not_found', 'nope'),
    });
    const { port } = await startApp(notFound);
    const ws = await connect(port);
    expect(await waitForClose(ws)).toBe(4404);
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
    ws2.send(JSON.stringify({ type: 'session', name: AGENT_SANDBOX }));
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
    const captured = await captureFirstFrameAndClose(port);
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

  it('case 13: a non-agent path never upgrades', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { app, port } = await startApp(fake);
    // No ticket at all.
    await expect(connect(port, '/term/sb-1', null)).rejects.toThrow(
      /Unexpected server response: 401/,
    );
    // A valid agent ticket for agent A, presented on a non-agent path.
    const ticket = await mintAgentTicket(app, OWNER, AGENT_ID);
    await expect(connect(port, '/term/sb-1', ticket)).rejects.toThrow(
      /Unexpected server response: 401/,
    );
    expect(fake.attachCalls.length).toBe(0);
    expect(fake.execStreamCalls).toBe(0);
  });

  it('case 17: POST /api/term/ticket is gone — 404 for an admin session with Origin', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { app } = await startApp(fake);
    const res = await withSession(
      app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/term/ticket',
      headers: { origin: TEST_PUBLIC_URL },
      payload: { sandbox: AGENT_SANDBOX },
    });
    expect(res.statusCode).toBe(404);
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
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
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
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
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
        await upgradeThenReset(port, `/term/${AGENT_ID}?ticket=bogus`);
      }
      for (let i = 0; i < 50; i++) {
        await upgradeThenReset(
          port,
          `/term/${AGENT_ID}?ticket=bogus`,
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
      const ticket = (
        await tickets.issue({
          kind: 'agent',
          agentId: AGENT_ID,
          principal: { sub: OWNER.sub, groups: [], admin: false },
        })
      ).ticket;
      const reply = await upgradeThenSend(
        port,
        `/term/${AGENT_ID}?ticket=${encodeURIComponent(ticket)}`,
        // FIN + reserved opcode 0x3, masked, empty payload.
        Buffer.from([0x83, 0x80, 1, 2, 3, 4]),
      );
      expect(reply).toMatch(/^HTTP\/1\.1 101/);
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
    const ticket = (
      await tickets.issue({
        kind: 'agent',
        agentId: AGENT_ID,
        principal: { sub: OWNER.sub, groups: [], admin: false },
      })
    ).ticket;
    const reply = await upgradeThenReset(
      port,
      `/term/${AGENT_ID}?ticket=${encodeURIComponent(ticket)}`,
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

  const abandonCases: Array<[string, FakeGatewayOptions & { abortOnRelease?: boolean }]> = [
    ['an abort rejection from the in-flight stream', { lsExit: 0, abortOnRelease: true }],
    ['a completed step with the socket already closed', { lsExit: 1, abortOnRelease: false }],
  ];
  it.each(abandonCases)(
    'a client reset during bootstrap abandons the remaining gateway calls (%s, #105)',
    async (_label, options) => {
      const fake = new GatedGateway(options);
      const logs = captureLogs();
      const { app, port, tickets } = await startApp(
        fake,
        { termIdleCloseMs: 600_000 },
        { logs: logs.stream },
      );
      const servers = captureServerSockets(app);
      const ticket = (
        await tickets.issue({
          kind: 'agent',
          agentId: AGENT_ID,
          principal: { sub: OWNER.sub, groups: [], admin: false },
        })
      ).ticket;
      const reply = await upgradeThenReset(
        port,
        `/term/${AGENT_ID}?ticket=${encodeURIComponent(ticket)}`,
        '',
        'after-101',
      );
      expect(reply).toMatch(/^HTTP\/1\.1 101/);
      await vi.waitFor(() => expect(fake.execStreamSignals).toHaveLength(1));
      const server = servers[0];
      if (server === undefined) throw new Error('no server socket captured');
      await whenClosed(server);
      // Two event-loop turns so ws has emitted its own 'close' and the
      // controller is aborted before the gate opens (the M2 pattern).
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      fake.release();
      await vi.waitFor(() =>
        expect(logs.records().some((r) => r.level === 20 && r.agentId === AGENT_ID)).toBe(true),
      );
      expect(fake.execStreamSignals[0]?.aborted).toBe(true);
      expect(fake.attachCalls).toEqual([]);
      expect(fake.sessions).toEqual([]);
      expect(logs.records().filter((r) => r.level >= 40)).toEqual([]);
    },
  );

  // #122 — how the bridge logs the end of a running exec, through the real
  // logger options (`captureLogs`). A case reads the records only at a
  // deterministic settle point (the captured upgrade socket's 'close' plus
  // two event-loop turns for ws's own 'close' handling, or an explicit
  // endWith() plus one turn), so a late or duplicate record cannot slip past
  // it. Records are matched by level and payload (`code`, `err.code`), never
  // by message wording. The idle close is pushed out of reach unless the case
  // is about it.
  describe('session end logging (#122)', () => {
    const LONG_IDLE: Partial<BackendConfig> = { termIdleCloseMs: 600_000 };
    let uncaught: ReturnType<typeof recordUncaught>;

    beforeEach(() => {
      uncaught = recordUncaught();
    });

    afterEach(() => {
      uncaught.stop();
    });

    const nextImmediate = (): Promise<void> =>
      new Promise<void>((resolve) => {
        setImmediate(resolve);
      });

    /** Resolves once the captured server socket has closed and the bridge's
     * 'close' handling, which ws runs on a later tick, is done. */
    async function serverSettled(socket: Duplex | undefined): Promise<void> {
      if (socket === undefined) throw new Error('no server socket captured');
      await whenClosed(socket);
      await nextImmediate();
      await nextImmediate();
    }

    /** An attached session on an app that logs into memory. */
    async function openLoggedSession(
      fake: FakeGateway,
      configOverrides: Partial<BackendConfig> = LONG_IDLE,
    ) {
      const logs = captureLogs();
      const { app, port } = await startApp(fake, configOverrides, { logs: logs.stream });
      const servers = captureServerSockets(app);
      const ws = await connect(port);
      const session = fake.sessions[0];
      if (session === undefined) throw new Error('no session attached');
      return { logs, servers, ws, session };
    }

    /** Every frame the client receives from now on. */
    function framesOf(ws: WebSocket): Array<Record<string, unknown>> {
      const frames: Array<Record<string, unknown>> = [];
      ws.on('message', (data: Buffer) => {
        frames.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
      });
      return frames;
    }

    /** A cancellation logged below warn: the downgrade #122 allows only for a
     * cancel the bridge asked for before `done` settled. */
    function isQuietCancel(record: LogRecord): boolean {
      return record.level < 40 && isCanceledRecord(record);
    }

    /** #122's contract for a cancel the bridge asked for: exactly one record
     * carries the canceled code, at debug (20) and without an error object;
     * nothing is logged at warn (40) or above. */
    function expectBridgeCancel(records: LogRecord[], label = ''): void {
      const cancels = records.filter(isCanceledRecord);
      expect(
        cancels.map((record) => record.level),
        label,
      ).toEqual([20]);
      expect(cancels[0], label).not.toHaveProperty('err');
      expect(
        records.filter((record) => record.level >= 40),
        label,
      ).toEqual([]);
    }

    /** A session that failed on its own stays an error: exactly one record
     * at error level (50) with the serialized error (`code` and stack), and
     * no quiet cancel. #105 — reportFailure keeps the first of the done
     * observer / output pump; the pump still emits its in-band error frame
     * and 1011 close. */
    function expectGenuineFailure(records: LogRecord[], code: string): void {
      const errors = records.filter((record) => record.level >= 40);
      expect(errors.length, code).toBe(1);
      for (const record of errors) {
        expect(record.level, code).toBe(50);
        expect(record.err?.code, code).toBe(code);
        expect(typeof record.err?.stack, code).toBe('string');
      }
      expect(records.filter(isQuietCancel), code).toEqual([]);
    }

    it('detach: the bridge-requested cancel logs once at debug without an error object; close 1000, no frame, tmux untouched', async () => {
      const fake = new FakeGateway({ lsExit: 0 });
      const { logs, servers, ws, session } = await openLoggedSession(fake);
      const frames = framesOf(ws);
      sendJson(ws, { type: 'detach' });
      expect(await waitForClose(ws)).toBe(1000);
      await serverSettled(servers[0]);
      expectBridgeCancel(logs.records());
      expect(frames).toEqual([]);
      expect(session.cancelCalls).toBe(1);
      // Only the bootstrap's `tmux ls` ran: nothing targets tmux after the detach.
      expect(fake.execStreamCalls).toBe(1);
      expect(uncaught.errors).toEqual([]);
    });

    it('idle close: closed/idle frame and close 1000 as before; the cancel logs once at debug, nothing at warn or above', async () => {
      const fake = new FakeGateway({ lsExit: 0 });
      // The test config's 50 ms idle close (makeConfig) ends this session.
      const { logs, servers, ws, session } = await openLoggedSession(fake, {});
      const closedFrame = waitForFrame(ws, 'closed');
      const closeCode = waitForClose(ws);
      expect((await closedFrame).reason).toBe('idle');
      expect(await closeCode).toBe(1000);
      await serverSettled(servers[0]);
      expectBridgeCancel(logs.records());
      expect(session.cancelCalls).toBe(1);
      expect(uncaught.errors).toEqual([]);
    });

    it('client close or drop: the cancel logs once at debug, nothing at warn or above', async () => {
      for (const leave of ['close', 'terminate'] as const) {
        const fake = new FakeGateway({ lsExit: 0 });
        const { logs, servers, ws, session } = await openLoggedSession(fake);
        if (leave === 'close') ws.close();
        else ws.terminate();
        await serverSettled(servers[0]);
        expectBridgeCancel(logs.records(), leave);
        expect(session.cancelCalls, leave).toBe(1);
      }
      expect(uncaught.errors).toEqual([]);
    });

    it('websocket error: the ws error stays one error record; the cancel it triggers logs once at debug, not twice', async () => {
      const fake = new FakeGateway({ lsExit: 0 });
      const { logs, servers, ws, session } = await openLoggedSession(fake);
      // Oversized frame (termMaxFrameBytes = 512): the server WebSocket emits
      // 'error' and then 'close', so the bridge's terminate path runs twice.
      ws.send(JSON.stringify({ type: 'input', data: 'x'.repeat(600) }));
      expect(await waitForClose(ws)).toBe(1009);
      await serverSettled(servers[0]);
      const records = logs.records();
      const cancels = records.filter(isCanceledRecord);
      expect(cancels.map((record) => record.level)).toEqual([20]);
      expect(cancels[0]).not.toHaveProperty('err');
      const errors = records.filter((record) => record.level >= 40);
      expect(errors.map((record) => record.level)).toEqual([50]);
      expect(typeof errors[0]?.err?.stack).toBe('string');
      expect(errors.filter(isCanceledRecord)).toEqual([]);
      expect(session.cancelCalls).toBe(1);
      expect(uncaught.errors).toEqual([]);
    });

    it('a non-canceled done failure that settles only after the socket closed stays one error-level record', async () => {
      const fake = new FakeGateway({ lsExit: 0, deferCancel: true });
      const { logs, servers, ws, session } = await openLoggedSession(fake);
      const frames = framesOf(ws);
      sendJson(ws, { type: 'detach' });
      expect(await waitForClose(ws)).toBe(1000);
      await serverSettled(servers[0]);
      // The detach asked for the cancel; `done` is still pending here.
      expect(session.cancelCalls).toBe(1);
      expect(logs.records().filter((record) => record.level >= 40)).toEqual([]);
      session.endWith(new SdkError('rpc', 'transport failed after close'));
      await nextImmediate();
      const records = logs.records();
      const errors = records.filter((record) => record.level >= 40);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ level: 50, err: { code: 'rpc' } });
      expect(typeof errors[0]?.err?.stack).toBe('string');
      expect(records.filter(isQuietCancel)).toEqual([]);
      // The guarded pump stays silent on the wire after a deliberate close.
      expect(frames).toEqual([]);
      expect(uncaught.errors).toEqual([]);
    });

    it('a canceled that settles only after the bridge cancel and the socket close is the bridge cancel: one debug record', async () => {
      const fake = new FakeGateway({ lsExit: 0, deferCancel: true });
      const { logs, servers, ws, session } = await openLoggedSession(fake);
      sendJson(ws, { type: 'detach' });
      expect(await waitForClose(ws)).toBe(1000);
      await serverSettled(servers[0]);
      expect(logs.records().filter(isCanceledRecord)).toEqual([]);
      session.endWith(new SdkError('canceled', 'exec cancelled'));
      await nextImmediate();
      expectBridgeCancel(logs.records());
      expect(uncaught.errors).toEqual([]);
    });

    it('a session that fails before any local cancel is logged at error level with the error, also with a gateway-side canceled', async () => {
      // `fromConnect` maps gRPC CANCELLED and DEADLINE_EXCEEDED to `canceled`
      // too, so the code alone never proves that the bridge asked for it.
      const failures = [
        new SdkError('rpc', 'stream reset'),
        new SdkError('canceled', 'deadline exceeded'),
      ];
      for (const failure of failures) {
        const fake = new FakeGateway({ lsExit: 0 });
        const { logs, servers, ws, session } = await openLoggedSession(fake);
        const errorFrame = waitForFrame(ws, 'error');
        const closeCode = waitForClose(ws);
        session.endWith(failure);
        expect((await errorFrame).code, failure.code).toBe(failure.code);
        expect(await closeCode, failure.code).toBe(1011);
        await serverSettled(servers[0]);
        expectGenuineFailure(logs.records(), failure.code);
        expect(session.cancelCalls, failure.code).toBe(1);
      }
      expect(uncaught.errors).toEqual([]);
    });

    it('a done already rejected canceled when the control arrives is logged at error level with the error; in-band error and close 1011', async () => {
      const fake = new FakeGateway({
        lsExit: 0,
        failOnAttach: new SdkError('canceled', 'deadline exceeded'),
      });
      const logs = captureLogs();
      const { app, port } = await startApp(fake, LONG_IDLE, { logs: logs.stream });
      const servers = captureServerSockets(app);
      // The bridge answers during the handshake race: listen before it completes.
      const captured = await captureFirstFrameAndClose(port);
      expect(await captured.frame).toMatchObject({ type: 'error', code: 'canceled' });
      expect(await captured.closeCode).toBe(1011);
      await serverSettled(servers[0]);
      expectGenuineFailure(logs.records(), 'canceled');
      expect(fake.sessions[0]?.cancelCalls).toBe(1);
      expect(uncaught.errors).toEqual([]);
    });

    it('a done that fails before any local cancel, with the output pull still pending, is logged at error level with the error after the peer leaves, also with a gateway-side canceled', async () => {
      // Only `done` fails (failDone), before any local cancel; the output pump
      // has not read the failure. Once the peer leaves, the bridge cancels and
      // the pump's catch stays silent, so only the done observer can keep this
      // an error. When it logs is not pinned, only that it is neither lost nor
      // logged quietly.
      const failures = [
        new SdkError('rpc', 'stream reset'),
        new SdkError('canceled', 'deadline exceeded'),
      ];
      for (const failure of failures) {
        const fake = new FakeGateway({ lsExit: 0 });
        const { logs, servers, ws, session } = await openLoggedSession(fake);
        const frames = framesOf(ws);
        session.failDone(failure);
        // One event-loop turn: every reaction to the settlement has run, and
        // no local cancel came first.
        await nextImmediate();
        expect(session.cancelCalls, failure.code).toBe(0);
        ws.close();
        await serverSettled(servers[0]);
        expectGenuineFailure(logs.records(), failure.code);
        expect(frames, failure.code).toEqual([]);
        expect(session.cancelCalls, failure.code).toBe(1);
      }
      expect(uncaught.errors).toEqual([]);
    });
  });
});

describe('term bridge /term/:agentId (per-agent, #81)', () => {
  async function setupRunning(
    fake: FakeGateway,
    harnessStore?: HarnessStore,
  ): Promise<{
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
    // #184 — the caps describe below overrides these; this setup opens up
    // to 4 sockets on ONE agent (case 2), so the caps are lifted here.
    const { app, port, tickets } = await startApp(
      fake,
      { termMaxSocketsPerAgent: 4, termMaxSocketsPerUser: 8 },
      { agents: { store, runtime, harnessStore } },
    );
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

  it('#198: bootstraps the catalog defaultCommand', async () => {
    const fake = new FakeGateway({ lsExit: 1, recipeExit: 0 });
    const harnessStore = createMemoryHarnessStore();
    await harnessStore.updateHarness('ccbox', { defaultCommand: ['claude', 'extra'] });
    const { app, port, agentA } = await setupRunning(fake, harnessStore);
    const ticket = await mintAgentTicket(app, OWNER, agentA.id);
    await connect(port, `/term/${agentA.id}`, ticket);
    await fake.waitForAttach(1);
    expect(fake.recipeCalls[0]?.at(-1)).toContain('claude extra;');
  });

  it('#198: a reserved-word catalog value falls back to the compiled word', async () => {
    const fake = new FakeGateway({ lsExit: 1, recipeExit: 0 });
    const harnessStore = createMemoryHarnessStore();
    await harnessStore.updateHarness('ccbox', { defaultCommand: ['while'] });
    const { app, port, agentA } = await setupRunning(fake, harnessStore);
    const ticket = await mintAgentTicket(app, OWNER, agentA.id);
    await connect(port, `/term/${agentA.id}`, ticket);
    await fake.waitForAttach(1);
    const script = fake.recipeCalls[0]?.at(-1) ?? '';
    expect(script).toContain('trap : INT; claude;');
    expect(script).not.toContain('trap : INT; while');
  });

  it('#198: a missing catalog row uses the compiled word', async () => {
    const fake = new FakeGateway({ lsExit: 1, recipeExit: 0 });
    const { app, port, agentA } = await setupRunning(
      fake,
      createMemoryHarnessStore({ seed: false }),
    );
    const ticket = await mintAgentTicket(app, OWNER, agentA.id);
    await connect(port, `/term/${agentA.id}`, ticket);
    await fake.waitForAttach(1);
    const script = fake.recipeCalls[0]?.at(-1) ?? '';
    expect(script).toContain('trap : INT; claude;');
    expect(script).not.toContain('claude extra');
  });

  it('#198: reads the catalog row only when a session is bootstrapped', async () => {
    const store = createMemoryHarnessStore();
    const getHarness = vi.fn(store.getHarness);

    const existing = new FakeGateway({ lsExit: 0 });
    const first = await setupRunning(existing, { ...store, getHarness });
    const firstTicket = await mintAgentTicket(first.app, OWNER, first.agentA.id);
    await connect(first.port, `/term/${first.agentA.id}`, firstTicket);
    await existing.waitForAttach(1);
    expect(getHarness).not.toHaveBeenCalled();

    const fresh = new FakeGateway({ lsExit: 1, recipeExit: 0 });
    const second = await setupRunning(fresh, { ...store, getHarness });
    const secondTicket = await mintAgentTicket(second.app, OWNER, second.agentA.id);
    await connect(second.port, `/term/${second.agentA.id}`, secondTicket);
    await fresh.waitForAttach(1);
    expect(getHarness).toHaveBeenCalledTimes(1);
    expect(getHarness).toHaveBeenCalledWith('ccbox');
  });

  it('#198: a store error keeps the internal close path', async () => {
    const fake = new FakeGateway({ lsExit: 1 });
    const store = createMemoryHarnessStore();
    const { port } = await setupRunning(fake, {
      ...store,
      getHarness: async () => {
        throw new Error('db down');
      },
    });
    const captured = await captureFirstFrameAndClose(port);
    expect(await captured.frame).toMatchObject({ type: 'error', code: 'internal' });
    expect(await captured.closeCode).toBe(1011);
    expect(fake.recipeCalls).toEqual([]);
  });

  it('case 2: owner, shared user and group member all reach the same session', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { app, port, agentA } = await setupRunning(fake);
    for (const user of [OWNER, SHARED_USER, GROUP_MEMBER]) {
      const ticket = await mintAgentTicket(app, user, agentA.id);
      await connect(port, `/term/${agentA.id}`, ticket);
    }
    await fake.waitForAttach(3);
    expect(fake.attachCalls.length).toBe(3);
    for (const call of fake.attachCalls) {
      expect(call.name).toBe(agentA.sandboxName);
      expect(call.command).toEqual(fake.attachCalls[0]?.command);
    }
  });

  it('case 2b: a non-owner admin ticket is refused at the upgrade with a raw 403 (#581)', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { port, tickets, agentA } = await setupRunning(fake);
    const issued = await tickets.issue({
      kind: 'agent',
      agentId: agentA.id,
      principal: { sub: TEST_ADMIN.sub, groups: [...TEST_ADMIN.groups], admin: true },
    });
    if (issued === undefined) throw new Error('ticket not issued');
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/term/${agentA.id}?ticket=${encodeURIComponent(issued.ticket)}`,
    );
    const err = await new Promise<Error>((resolve) => {
      ws.on('error', (e: Error) => resolve(e));
    });
    expect(err.message).toMatch(/Unexpected server response: 403/);
    expect(fake.attachCalls.length).toBe(0);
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
    const { app, port, agentA, agentB } = await setupRunning(fake);
    const ticketForA = await mintAgentTicket(app, OWNER, agentA.id);
    await expect(connect(port, `/term/${agentB.id}`, ticketForA)).rejects.toThrow(
      /Unexpected server response: 401/,
    );

    const ticketForB = await mintAgentTicket(app, STRANGER, agentB.id);
    await expect(connect(port, '/term/sb-1', ticketForB)).rejects.toThrow(
      /Unexpected server response: 401/,
    );
    expect(fake.attachCalls.length).toBe(0);
  });

  it('case 8: a share revoked (or the agent deleted) after mint gets 404 at upgrade', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const { app, port, store, agentA } = await setupRunning(fake);
    const ticket = await mintAgentTicket(app, SHARED_USER, agentA.id);
    await store.replaceShares(agentA.id, [], OWNER.sub, OWNER.sub);
    await expect(connect(port, `/term/${agentA.id}`, ticket)).rejects.toThrow(
      /Unexpected server response: 404/,
    );
    expect(fake.attachCalls.length).toBe(0);

    const ticket2 = await mintAgentTicket(app, OWNER, agentA.id);
    await store.deleteAgent(agentA.id, OWNER.sub);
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
    // racing a real TCP RST round-trip: deterministic. The socket is already
    // destroyed when the lookup helper runs, so it settles `gone` at entry
    // and the gated lookup's later resolve is a losing settlement that is
    // ignored. This does not reach the post-await `socket.destroyed`
    // re-check in upgradeAgent (a socket that dies after `done` wins).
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
    expect(await tickets.consume(ticket)).toEqual({
      kind: 'agent',
      agentId: agentA.id,
      principal: { sub: OWNER.sub, groups: expect.any(Array), admin: false },
      expiresAt: expect.any(Number),
    });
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

    // Invalid resize bounds (zero, oversize, non-integer) never reach the exec.
    const invalid = [
      { type: 'resize', cols: 0, rows: 24 },
      { type: 'resize', cols: 501, rows: 24 },
      { type: 'resize', cols: 1.5, rows: 24 },
    ];
    for (const frame of invalid) {
      const fake2 = new FakeGateway({ lsExit: 0 });
      const a2 = await setupRunning(fake2);
      const t = await mintAgentTicket(a2.app, OWNER, a2.agentA.id);
      const ws3 = await connect(a2.port, `/term/${a2.agentA.id}`, t);
      const session2 = fake2.sessions[0];
      if (session2 === undefined) throw new Error('no session attached');
      ws3.send(JSON.stringify(frame));
      expect(await waitForClose(ws3)).toBe(4400);
      expect(session2.resizes.length).toBe(0);
    }
  });

  // #152 — the upgrade's fresh-row re-authorization read is bounded. Only
  // setTimeout/clearTimeout are faked, and only after every ticket is minted
  // (minting goes through inject under real timers): real socket I/O,
  // setImmediate and microtasks keep running, so network events stay
  // separate from clock advancement. Never `vi.waitFor` while faked (it
  // advances the clock). Every case tears down through `release`, so a
  // failing assertion — including on code without the deadline — never
  // leaves a pending raw upgrade for `app.close()` to wait on.
  describe('authorization lookup deadline (#152)', () => {
    // Mirrors the documented 5 s contract of `term/term.ts`; the production
    // constant is module-private and deliberately not imported.
    const LOOKUP_DEADLINE_MS = 5_000;

    afterEach(() => {
      vi.useRealTimers();
    });

    const nextImmediate = (): Promise<void> =>
      new Promise<void>((resolve) => {
        setImmediate(resolve);
      });

    /** Advances the fake clock, then lets real socket I/O settle. */
    async function advance(ms: number): Promise<void> {
      await vi.advanceTimersByTimeAsync(ms);
      await nextImmediate();
    }

    function statusOfCount(runtime: ReturnType<typeof createFakeAgentRuntime>): number {
      return runtime.calls.filter((call) => call.op === 'statusOf').length;
    }

    /** A running agent and an owner ticket minted through the real route;
     * afterwards every lookup is held and every server-side upgrade socket
     * captured. */
    async function setupHanging() {
      const fake = new FakeGateway({ lsExit: 0 });
      const ctx = await setupRunning(fake);
      const ticket = await mintAgentTicket(ctx.app, OWNER, ctx.agentA.id);
      const statusOfAtMint = statusOfCount(ctx.runtime);
      const hold = holdUpgradeLookups(ctx.store);
      const servers = captureServerSockets(ctx.app);
      const clients: RawUpgrade[] = [];
      const path = `/term/${ctx.agentA.id}?ticket=${encodeURIComponent(ticket)}`;
      return { ...ctx, fake, ticket, path, statusOfAtMint, hold, servers, clients };
    }

    /** Real timers back, every client and captured server socket destroyed,
     * then every held lookup released (a late result for a dead socket). */
    async function release(h: {
      hold: HeldLookups;
      servers: Duplex[];
      clients: RawUpgrade[];
    }): Promise<void> {
      vi.useRealTimers();
      for (const client of h.clients) client.socket.destroy();
      for (const server of h.servers) server.destroy();
      await Promise.all(h.servers.map(whenClosed));
      h.hold.restore();
      for (const held of h.hold.held) held.resolve();
      await nextImmediate();
      await nextImmediate();
    }

    it('case 15: a hanging authorization lookup answers raw 503 at the 5 s deadline, never upgrades, and the ticket stays spent', async () => {
      const h = await setupHanging();
      let ws: WebSocket | undefined;
      try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const client = openRawUpgrade(h.port, h.path);
        h.clients.push(client);
        const lookup = await h.hold.waitForCall(0);
        const server = h.servers[0];
        if (server === undefined) throw new Error('upgrade socket not captured');

        await advance(LOOKUP_DEADLINE_MS - 1);
        expect(server.writableEnded).toBe(false);
        expect(server.destroyed).toBe(false);
        expect(client.bytes()).toBe('');
        await advance(1);
        expect(server.writableEnded).toBe(true);

        const response = parseRawResponse(await client.closed);
        expect(response.statusLine).toBe('HTTP/1.1 503 Service Unavailable');
        expect(response.headers).toContain('Connection: close');
        expect(response.headers).toContain('Content-Type: application/json');
        expect(response.headers).toContain(`Content-Length: ${Buffer.byteLength(response.body)}`);
        expect(JSON.parse(response.body)).toEqual({ error: { code: 'agent_lookup_timeout' } });
        expect(client.bytes()).not.toContain(h.ticket);
        expect(h.fake.execStreamCalls).toBe(0);
        expect(h.fake.attachCalls.length).toBe(0);
        expect(statusOfCount(h.runtime)).toBe(h.statusOfAtMint);
        expect(vi.getTimerCount()).toBe(0);

        // The timed-out upgrade consumed its ticket for good.
        const reuse = openRawUpgrade(h.port, h.path);
        h.clients.push(reuse);
        expect(parseRawResponse(await reuse.closed).statusLine).toBe('HTTP/1.1 401 Unauthorized');

        // A fresh ticket with a timely lookup still attaches, and the old
        // lookup settling afterwards adds nothing.
        vi.useRealTimers();
        h.hold.restore();
        const fresh = await mintAgentTicket(h.app, OWNER, h.agentA.id);
        ws = await connect(h.port, `/term/${h.agentA.id}`, fresh);
        await h.fake.waitForAttach(1);
        lookup.resolve();
        await nextImmediate();
        await nextImmediate();
        expect(h.fake.attachCalls.length).toBe(1);
        expect(await rawHealth(h.port)).toMatch(/^HTTP\/1\.1 200/);
      } finally {
        ws?.terminate();
        await release(h);
      }
    });

    it('case 16: a lookup that resolves after the deadline cannot resurrect the upgrade', async () => {
      const h = await setupHanging();
      const uncaught = recordUncaught();
      try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const client = openRawUpgrade(h.port, h.path);
        h.clients.push(client);
        const lookup = await h.hold.waitForCall(0);
        const server = h.servers[0];
        if (server === undefined) throw new Error('upgrade socket not captured');
        await advance(LOOKUP_DEADLINE_MS);
        expect(server.writableEnded).toBe(true);
        expect(parseRawResponse(await client.closed).statusLine).toBe(
          'HTTP/1.1 503 Service Unavailable',
        );

        // Agent A is allowed for its owner: this late row would authorize.
        lookup.resolve();
        await nextImmediate();
        await nextImmediate();
        expect(h.fake.execStreamCalls).toBe(0);
        expect(h.fake.attachCalls.length).toBe(0);
        expect(statusOfCount(h.runtime)).toBe(h.statusOfAtMint);
        expect(server.destroyed).toBe(true);
        expect(uncaught.errors).toEqual([]);
        vi.useRealTimers();
        expect(await rawHealth(h.port)).toMatch(/^HTTP\/1\.1 200/);
      } finally {
        await release(h);
        uncaught.stop();
      }
    });

    it('case 17: a lookup that rejects after the deadline is contained', async () => {
      const h = await setupHanging();
      const uncaught = recordUncaught();
      try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const client = openRawUpgrade(h.port, h.path);
        h.clients.push(client);
        const lookup = await h.hold.waitForCall(0);
        const server = h.servers[0];
        if (server === undefined) throw new Error('upgrade socket not captured');
        await advance(LOOKUP_DEADLINE_MS);
        expect(server.writableEnded).toBe(true);
        const response = await client.closed;
        expect(parseRawResponse(response).statusLine).toBe('HTTP/1.1 503 Service Unavailable');

        lookup.reject(new Error('db unreachable late'));
        await nextImmediate();
        await nextImmediate();
        expect(uncaught.errors).toEqual([]);
        expect(client.bytes()).toBe(response);
        expect(h.fake.execStreamCalls).toBe(0);
        expect(h.fake.attachCalls.length).toBe(0);
        vi.useRealTimers();
        expect(await rawHealth(h.port)).toMatch(/^HTTP\/1\.1 200/);
      } finally {
        await release(h);
        uncaught.stop();
      }
    });

    it('case 18: the server-side socket closing during a hanging lookup retires the deadline before it expires', async () => {
      const h = await setupHanging();
      const uncaught = recordUncaught();
      try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        h.clients.push(openRawUpgrade(h.port, h.path));
        const lookup = await h.hold.waitForCall(0);
        const server = h.servers[0];
        if (server === undefined) throw new Error('upgrade socket not captured');

        // Destroy the server's own socket reference instead of racing a real
        // TCP RST round-trip (same rationale as case 12): deterministic.
        // `whenClosed` waits for the actual 'close' event, which is what
        // retires the deadline, so the timer count is checked right after it.
        server.destroy();
        await whenClosed(server);
        expect(vi.getTimerCount()).toBe(0);
        expect(server.writableEnded).toBe(false);

        await advance(LOOKUP_DEADLINE_MS);
        expect(server.writableEnded).toBe(false);

        lookup.reject(new Error('late'));
        await nextImmediate();
        await nextImmediate();
        expect(uncaught.errors).toEqual([]);
        expect(h.fake.execStreamCalls).toBe(0);
        expect(h.fake.attachCalls.length).toBe(0);
        vi.useRealTimers();
        expect(await rawHealth(h.port)).toMatch(/^HTTP\/1\.1 200/);
      } finally {
        await release(h);
        uncaught.stop();
      }
    });

    it('case 19: real client resets racing the deadline write never crash or attach', async () => {
      const h = await setupHanging();
      const uncaught = recordUncaught();
      const resets = 20;
      const paths = await Promise.all(
        Array.from({ length: resets }, async () => {
          const { ticket } = await h.tickets.issue({
            kind: 'agent',
            agentId: h.agentA.id,
            principal: { sub: OWNER.sub, groups: [], admin: false },
          });
          return `/term/${h.agentA.id}?ticket=${encodeURIComponent(ticket)}`;
        }),
      );
      try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        for (const [i, path] of paths.entries()) {
          const client = openRawUpgrade(h.port, path);
          h.clients.push(client);
          await h.hold.waitForCall(i);
          // The deadline fires without waiting for the server to see the
          // RST: either the reset wins (the socket closes during the
          // lookup) or the 503 write races it (EPIPE/ECONNRESET lands on
          // the upgrade's 'error' handler).
          client.socket.resetAndDestroy();
          await vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS);
        }
        expect(h.servers.length).toBe(resets);
        await Promise.all(h.servers.map(whenClosed));
        expect(vi.getTimerCount()).toBe(0);

        for (const [i, held] of h.hold.held.entries()) {
          if (i % 2 === 0) held.resolve();
          else held.reject(new Error('late'));
        }
        await nextImmediate();
        await nextImmediate();
        expect(uncaught.errors).toEqual([]);
        expect(h.fake.attachCalls.length).toBe(0);
        expect(h.fake.execStreamCalls).toBe(0);
        vi.useRealTimers();
        expect(await rawHealth(h.port)).toMatch(/^HTTP\/1\.1 200/);
      } finally {
        await release(h);
        uncaught.stop();
      }
    });

    it('case 20: concurrent upgrades keep independent deadlines — a timely one stays attached past the deadline while a hanging one gets 503 on its own clock', async () => {
      const fake = new FakeGateway({ lsExit: 0 });
      const store = createMemoryAgentStore();
      const { agentA } = await seedAgentFixture(store);
      const runtime = createFakeAgentRuntime({ statusOf: 'running' });
      // Long idle close: the 50 ms test default must not end session B.
      const { app, port } = await startApp(
        fake,
        { termIdleCloseMs: 600_000 },
        { agents: { store, runtime } },
      );
      const ticketA = await mintAgentTicket(app, OWNER, agentA.id);
      const ticketB = await mintAgentTicket(app, OWNER, agentA.id);
      const h = {
        hold: holdUpgradeLookups(store),
        servers: captureServerSockets(app),
        clients: [] as RawUpgrade[],
      };
      let ws: WebSocket | undefined;
      try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        // t = 0: upgrade A reaches its lookup and hangs.
        const pathA = `/term/${agentA.id}?ticket=${encodeURIComponent(ticketA)}`;
        const clientA = openRawUpgrade(port, pathA);
        h.clients.push(clientA);
        await h.hold.waitForCall(0);
        const serverA = h.servers[0];
        if (serverA === undefined) throw new Error('upgrade socket not captured');
        await advance(2_500);

        // t = 2 500: upgrade B's lookup answers in time and B attaches.
        const pendingB = connect(port, `/term/${agentA.id}`, ticketB);
        (await h.hold.waitForCall(1)).resolve();
        ws = await pendingB;
        await fake.waitForAttach(1);

        // t = 5 000: only A's deadline has expired.
        await advance(2_500);
        expect(serverA.writableEnded).toBe(true);
        expect(parseRawResponse(await clientA.closed).statusLine).toBe(
          'HTTP/1.1 503 Service Unavailable',
        );

        // t = 10 000: past B's would-be deadline (7 500), B is still live.
        await advance(5_000);
        expect(ws.readyState).toBe(WebSocket.OPEN);
        const session = fake.sessions[0];
        if (session === undefined) throw new Error('no session attached');
        sendJson(ws, { type: 'input', data: 'ls\n' });
        await session.waitForWrites(1);
        expect(session.writes[0]?.toString('utf8')).toBe('ls\n');
        expect(session.cancelCalls).toBe(0);
      } finally {
        ws?.terminate();
        await release(h);
      }
    });

    it('case 21: early rejections, timely denial and store failures leave no deadline armed', async () => {
      const fake = new FakeGateway({ lsExit: 0 });
      const { app, port, store, agentA } = await setupRunning(fake);
      const path = `/term/${agentA.id}`;
      const sharedTicket = await mintAgentTicket(app, SHARED_USER, agentA.id);
      const rejectingTicket = await mintAgentTicket(app, OWNER, agentA.id);
      const throwingTicket = await mintAgentTicket(app, OWNER, agentA.id);
      await store.replaceShares(agentA.id, [], OWNER.sub, OWNER.sub);
      const originalLookup = store.getAgentWithShares;
      const servers = captureServerSockets(app);
      const clients: RawUpgrade[] = [];
      // A client that opens where a rejection is expected is still owned,
      // so a failing assertion cannot leave a live session behind.
      const accepted: WebSocket[] = [];
      const own = (pending: Promise<WebSocket>): Promise<WebSocket> =>
        pending.then((ws) => {
          accepted.push(ws);
          return ws;
        });
      try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

        // (a) No ticket: refused before any lookup starts.
        const noTicket = openRawUpgrade(port, path);
        clients.push(noTicket);
        expect(parseRawResponse(await noTicket.closed).statusLine).toBe(
          'HTTP/1.1 401 Unauthorized',
        );
        expect(vi.getTimerCount()).toBe(0);

        // (b) Share revoked after mint: the timely lookup denies.
        await expect(own(connect(port, path, sharedTicket))).rejects.toThrow(
          /Unexpected server response: 404/,
        );
        expect(vi.getTimerCount()).toBe(0);

        // (c) The lookup rejects in time.
        store.getAgentWithShares = (async () => {
          throw new Error('db unreachable');
        }) as typeof store.getAgentWithShares;
        await expect(own(connect(port, path, rejectingTicket))).rejects.toThrow(
          /Unexpected server response: 500/,
        );
        expect(vi.getTimerCount()).toBe(0);

        // (d) The lookup throws synchronously, before any promise exists.
        store.getAgentWithShares = ((_id: string) => {
          throw new Error('db unreachable');
        }) as typeof store.getAgentWithShares;
        await expect(own(connect(port, path, throwingTicket))).rejects.toThrow(
          /Unexpected server response: 500/,
        );
        expect(vi.getTimerCount()).toBe(0);

        expect(fake.attachCalls.length).toBe(0);
        vi.useRealTimers();
        expect(await rawHealth(port)).toMatch(/^HTTP\/1\.1 200/);
      } finally {
        vi.useRealTimers();
        store.getAgentWithShares = originalLookup;
        for (const ws of accepted) ws.terminate();
        for (const client of clients) client.socket.destroy();
        for (const server of servers) server.destroy();
        await Promise.all([...servers.map(whenClosed), ...clients.map((client) => client.closed)]);
      }
    });
  });

  // #101 — the ticket leg's async half: a store rejection, a consume that
  // never settles and a peer that closes mid-consume all answer the SAME raw
  // 401 as a missing ticket (fail closed, no new code), and invariant 4 is
  // asserted on the actual minted value, not just by review.
  describe('ticket store (#101)', () => {
    // Mirrors the documented 2 s contract of `term/term.ts`; the production
    // constant is module-private and deliberately not imported.
    const TICKET_DEADLINE_MS = 2_000;
    const GARBAGE_TICKET = 'garbage-ticket-value';

    afterEach(() => {
      vi.useRealTimers();
    });

    const nextImmediate = (): Promise<void> =>
      new Promise<void>((resolve) => {
        setImmediate(resolve);
      });

    /** Advances the fake clock, then lets real socket I/O settle. */
    async function advance(ms: number): Promise<void> {
      await vi.advanceTimersByTimeAsync(ms);
      await nextImmediate();
    }

    /** Holds every `tickets.consume` call; `started` is the event proof that
     * an upgrade reached its ticket consume. */
    function holdConsume(tickets: TicketStore): {
      pending: Deferred<TermTicket | undefined>;
      started: Promise<void>;
      restore(): void;
    } {
      const pending = deferred<TermTicket | undefined>();
      const started = deferred<void>();
      const spy = vi.spyOn(tickets, 'consume').mockImplementation(() => {
        started.resolve();
        return pending.promise;
      });
      return {
        pending,
        started: started.promise,
        restore: () => spy.mockRestore(),
      };
    }

    it('case 1: a ticket-consume rejection answers a raw 401, logs exactly one error, and the process keeps serving', async () => {
      const fake = new FakeGateway({ lsExit: 0 });
      const logs = captureLogs();
      const { port } = await startApp(
        fake,
        {},
        {
          tickets: createFailingTicketStore(new Error('db unreachable')),
          logs: logs.stream,
        },
      );
      const uncaught = recordUncaught();
      const client = openRawUpgrade(port, `/term/${AGENT_ID}?ticket=probe`);
      try {
        const response = parseRawResponse(await client.closed);
        expect(response.statusLine).toBe('HTTP/1.1 401 Unauthorized');
        expect(response.headers).toContain('Connection: close');
        // No auth detail, and the presented value is not echoed back.
        expect(JSON.parse(response.body)).toEqual({ error: { code: 'unauthenticated' } });
        expect(client.bytes()).not.toContain('probe');
        expect(fake.attachCalls.length).toBe(0);
        expect(uncaught.errors).toEqual([]);

        // Exactly one error record: the consume rejection is logged once,
        // and never with a `ticket` key.
        const errorRecords = logs.records().filter((record) => record.level === 50);
        expect(errorRecords).toHaveLength(1);
        expect(errorRecords[0]?.msg).toBe('term upgrade: ticket lookup failed');
        expect(logs.records().every((record) => !('ticket' in record))).toBe(true);
        expect(await rawHealth(port)).toMatch(/^HTTP\/1\.1 200/);
      } finally {
        client.socket.destroy();
        uncaught.stop();
      }
    });

    it('case 2: a consume that never settles answers a raw 401 at the 2 s deadline; a late rejection is absorbed', async () => {
      const fake = new FakeGateway({ lsExit: 0 });
      const { app, port, tickets } = await startApp(fake);
      const hold = holdConsume(tickets);
      const servers = captureServerSockets(app);
      const uncaught = recordUncaught();
      // Fake timers BEFORE the upgrade so the ticket deadline is the fake
      // clock's (the #152 case-15 ordering).
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const client = openRawUpgrade(port, `/term/${AGENT_ID}?ticket=${GARBAGE_TICKET}`);
      try {
        await hold.started;
        const server = servers[0];
        if (server === undefined) throw new Error('upgrade socket not captured');

        await advance(TICKET_DEADLINE_MS - 1);
        expect(server.writableEnded).toBe(false);
        await advance(1);
        expect(server.writableEnded).toBe(true);

        const response = parseRawResponse(await client.closed);
        expect(response.statusLine).toBe('HTTP/1.1 401 Unauthorized');
        expect(JSON.parse(response.body)).toEqual({ error: { code: 'unauthenticated' } });
        expect(vi.getTimerCount()).toBe(0);
        expect(fake.attachCalls.length).toBe(0);

        // The abandoned consume rejecting after the answer is absorbed.
        hold.pending.reject(new Error('late'));
        await nextImmediate();
        await nextImmediate();
        expect(uncaught.errors).toEqual([]);
        vi.useRealTimers();
        expect(await rawHealth(port)).toMatch(/^HTTP\/1\.1 200/);
      } finally {
        client.socket.destroy();
        hold.restore();
        for (const server of servers) server.destroy();
        uncaught.stop();
      }
    });

    it('case 3: a socket that closes during the ticket consume is destroyed and never written to', async () => {
      const fake = new FakeGateway({ lsExit: 0 });
      const { app, port, tickets } = await startApp(fake);
      const hold = holdConsume(tickets);
      const servers = captureServerSockets(app);
      const uncaught = recordUncaught();
      // Fake timers BEFORE the upgrade so the ticket deadline is the fake
      // clock's (the #152 case-18 ordering).
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const client = openRawUpgrade(port, `/term/${AGENT_ID}?ticket=${GARBAGE_TICKET}`);
      try {
        await hold.started;
        const server = servers[0];
        if (server === undefined) throw new Error('upgrade socket not captured');

        // Destroy the server's own socket reference instead of racing a real
        // TCP RST round-trip (the #152 case-18 rationale): deterministic.
        server.destroy();
        await whenClosed(server);
        // The consume-only 'close' listener retired the deadline.
        expect(vi.getTimerCount()).toBe(0);
        expect(server.writableEnded).toBe(false);

        await advance(TICKET_DEADLINE_MS);
        expect(server.writableEnded).toBe(false);
        expect(client.bytes()).toBe('');

        hold.pending.reject(new Error('late'));
        await nextImmediate();
        await nextImmediate();
        expect(uncaught.errors).toEqual([]);
        expect(fake.attachCalls.length).toBe(0);
        vi.useRealTimers();
        expect(await rawHealth(port)).toMatch(/^HTTP\/1\.1 200/);
      } finally {
        client.socket.destroy();
        hold.restore();
        for (const server of servers) server.destroy();
        uncaught.stop();
      }
    });

    it('case 4: no log record carries the minted ticket, a garbage ticket or the request target (invariant 4)', async () => {
      const fake = new FakeGateway({ lsExit: 0 });
      const logs = captureLogs();
      const { app, port } = await startApp(fake, {}, { logs: logs.stream });
      const ticket = await mintAgentTicket(app, OWNER, AGENT_ID);
      expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);

      // A real 101 with the minted value, then a raw 401 with a garbage one.
      const ws = await connect(port, `/term/${AGENT_ID}`, ticket);
      ws.close();
      await waitForClose(ws);
      const garbage = openRawUpgrade(port, `/term/${AGENT_ID}?ticket=${GARBAGE_TICKET}`);
      expect(parseRawResponse(await garbage.closed).statusLine).toBe('HTTP/1.1 401 Unauthorized');

      const serialized = JSON.stringify(logs.records());
      expect(serialized).not.toContain(ticket);
      expect(serialized).not.toContain(GARBAGE_TICKET);
      expect(serialized).not.toContain(`/term/${AGENT_ID}?ticket=`);
      expect(logs.records().every((record) => !('ticket' in record))).toBe(true);

      // A store outage: the rejection's one error record names neither the
      // presented value nor the request target.
      const failingLogs = captureLogs();
      const failing = await startApp(
        fake,
        {},
        {
          tickets: createFailingTicketStore(new Error('db down')),
          logs: failingLogs.stream,
        },
      );
      const presented = 'outage-presented-value';
      const probe = openRawUpgrade(failing.port, `/term/${AGENT_ID}?ticket=${presented}`);
      expect(parseRawResponse(await probe.closed).statusLine).toBe('HTTP/1.1 401 Unauthorized');
      const failingRecords = failingLogs.records();
      expect(failingRecords.filter((record) => record.level === 50)).toHaveLength(1);
      const failingSerialized = JSON.stringify(failingRecords);
      expect(failingSerialized).not.toContain(presented);
      expect(failingSerialized).not.toContain('?ticket=');
      expect(failingRecords.every((record) => !('ticket' in record))).toBe(true);
    });
  });

  // #150 — a share replacement or an agent deletion closes the attached
  // sockets it de-authorizes, inside the revoking request. The idle timer is
  // out of reach in every case here (`termIdleCloseMs` 600 s), so a close is
  // the revocation's, never an idle close, and no wall-clock wait is needed:
  // every case is driven by the route response and socket events.
  describe('live revocation (#150)', () => {
    const LONG_IDLE: Partial<BackendConfig> = { termIdleCloseMs: 600_000 };

    // Every client socket a case opens: terminated before the suite-level
    // `afterEach` closes the app (an open upgrade would keep `app.close()`
    // waiting).
    const liveSockets: WebSocket[] = [];
    afterEach(() => {
      for (const ws of liveSockets.splice(0)) ws.terminate();
    });

    const nextImmediate = (): Promise<void> =>
      new Promise<void>((resolve) => {
        setImmediate(resolve);
      });

    /** Event ticks only (no wall clock): the client's close event can beat
     *  the server's own ws 'close' handling (onTerminated → cancel) by a
     *  tick or two, so the cancel assertions wait for it to catch up. */
    async function waitForCancels(sessions: FakeSession[], count = 1): Promise<void> {
      for (let i = 0; i < 200; i += 1) {
        if (sessions.every((session) => session.cancelCalls === count)) return;
        await nextImmediate();
      }
    }

    /** A running agent A on an app the test fully owns. */
    async function setupRevocable(
      fake: FakeGateway,
      opts?: { logs?: Writable },
    ): Promise<{
      app: FastifyInstance;
      port: number;
      store: AgentStore;
      agentA: Agent;
    }> {
      const store = createMemoryAgentStore();
      const { agentA } = await seedAgentFixture(store);
      const runtime = createFakeAgentRuntime({ statusOf: 'running' });
      const { app, port } = await startApp(fake, LONG_IDLE, {
        agents: { store, runtime },
        logs: opts?.logs,
      });
      return { app, port, store, agentA };
    }

    /** Mint through the real route, connect, and wait for that socket's own
     * attach — so `fake.sessions[n]` is unambiguously this socket's. */
    async function attachAs(
      ctx: { app: FastifyInstance; port: number; agentA: Agent },
      fake: FakeGateway,
      user: Parameters<typeof withSession>[1],
    ): Promise<{ ws: WebSocket; session: FakeSession }> {
      const before = fake.attachCalls.length;
      const ticket = await mintAgentTicket(ctx.app, user, ctx.agentA.id);
      const ws = await connect(ctx.port, `/term/${ctx.agentA.id}`, ticket);
      liveSockets.push(ws);
      await fake.waitForAttach(before + 1);
      const session = fake.sessions[before];
      if (session === undefined) throw new Error('no session attached');
      return { ws, session };
    }

    /** The owner's shares replacement through the real route (Origin from
     * `withSession`, the unsafe-method gate). */
    function putShares(
      ctx: { app: FastifyInstance; agentA: Agent },
      shares: Array<{ principalType: 'user' | 'group'; principal: string }>,
    ) {
      return withSession(
        ctx.app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${ctx.agentA.id}/shares`,
        payload: { shares },
      });
    }

    /** Connect with both listeners attached from the first tick — a
     * revocation can close the socket before the caller can attach one. */
    function connectAwaitingClose(
      port: number,
      agentId: string,
      ticket: string,
    ): { ws: WebSocket; opened: Promise<void>; closeCode: Promise<number> } {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/term/${agentId}?ticket=${encodeURIComponent(ticket)}`,
        { headers: { origin: TEST_PUBLIC_URL } },
      );
      liveSockets.push(ws);
      const opened = new Promise<void>((resolve, reject) => {
        ws.on('open', () => resolve());
        ws.on('error', reject);
      });
      const closeCode = new Promise<number>((resolve) => {
        ws.on('close', (code: number) => resolve(code));
      });
      return { ws, opened, closeCode };
    }

    it('case 1: a share removal closes the affected live socket 4403 inside the PUT; the cancel stays quiet (#122)', async () => {
      const fake = new FakeGateway({ lsExit: 0 });
      const logs = captureLogs();
      const ctx = await setupRevocable(fake, { logs: logs.stream });
      const servers = captureServerSockets(ctx.app);
      const { ws, session } = await attachAs(ctx, fake, SHARED_USER);

      // Mid-session: the socket has already carried output (the frontend
      // hazard the close-code branch must survive).
      const output = waitForFrame(ws, 'output');
      session.push({ stream: 'stdout', data: Buffer.from('working\n', 'utf8') });
      await output;

      const closeCode = waitForClose(ws);
      const res = await putShares(ctx, []);
      expect(res.statusCode).toBe(200);
      expect(await closeCode).toBe(TERM_CLOSE_REVOKED);

      const server = servers[0];
      if (server === undefined) throw new Error('upgrade socket not captured');
      await whenClosed(server);
      await nextImmediate();
      await nextImmediate();
      expect(session.cancelCalls).toBe(1);

      // #122 — the bridge asked for the cancel: one debug record, nothing at
      // warn or above. #150 adds exactly one info close record, carrying the
      // agent id, the principal's sub and the close code — no terminal text.
      const records = logs.records();
      expect(records.filter(isCanceledRecord).map((record) => record.level)).toEqual([20]);
      expect(records.filter((record) => record.level >= 40)).toEqual([]);
      const revocations = records.filter((record) => record.closeCode === TERM_CLOSE_REVOKED);
      expect(revocations).toHaveLength(1);
      expect(revocations[0]?.level).toBe(30);
      expect(revocations[0]?.agentId).toBe(ctx.agentA.id);
      expect(revocations[0]?.sub).toBe(SHARED_USER.sub);
    });

    it('case 2: only the de-authorized sockets close — the owner and a still-shared principal stay attached, and a removed group share cuts its member', async () => {
      const fake = new FakeGateway({ lsExit: 0 });
      const ctx = await setupRevocable(fake);
      const owner = await attachAs(ctx, fake, OWNER);
      const shared = await attachAs(ctx, fake, SHARED_USER);
      const member = await attachAs(ctx, fake, GROUP_MEMBER);
      const memberClose = waitForClose(member.ws);

      // [user shared-sub, group team-a] -> [user shared-sub]: the group
      // share is gone, the user share is not.
      const res = await putShares(ctx, [{ principalType: 'user', principal: SHARED_USER.sub }]);
      expect(res.statusCode).toBe(200);
      expect(await memberClose).toBe(TERM_CLOSE_REVOKED);

      // The owner (owner_sub, never share-based) and the still-shared user
      // keep working sockets and keep their execs.
      expect(owner.ws.readyState).toBe(WebSocket.OPEN);
      expect(shared.ws.readyState).toBe(WebSocket.OPEN);
      sendJson(owner.ws, { type: 'input', data: 'o' });
      sendJson(shared.ws, { type: 'input', data: 's' });
      await owner.session.waitForWrites(1);
      await shared.session.waitForWrites(1);
      await waitForCancels([member.session]);
      expect(owner.session.cancelCalls).toBe(0);
      expect(shared.session.cancelCalls).toBe(0);
      expect(member.session.cancelCalls).toBe(1);

      // A later PUT that keeps the shared user is a no-op for it (and the
      // route still answers 200).
      const noop = await putShares(ctx, [{ principalType: 'user', principal: SHARED_USER.sub }]);
      expect(noop.statusCode).toBe(200);
      expect(shared.ws.readyState).toBe(WebSocket.OPEN);
      expect(shared.session.cancelCalls).toBe(0);
    });

    it('case 4: deleting the agent closes every attached socket 4403', async () => {
      const fake = new FakeGateway({ lsExit: 0 });
      const ctx = await setupRevocable(fake);
      const owner = await attachAs(ctx, fake, OWNER);
      const shared = await attachAs(ctx, fake, SHARED_USER);
      const ownerClose = waitForClose(owner.ws);
      const sharedClose = waitForClose(shared.ws);

      // The fake runtime's `remove` does not end the exec, so this pins the
      // re-decide path deterministically; on a real gateway the sandbox
      // removal usually ends the exec first and the exit path closes the
      // socket before this 4403 cut reaches it (api.md, DELETE route).
      const res = await withSession(
        ctx.app,
        OWNER,
      )({
        method: 'DELETE',
        url: `/api/agents/${ctx.agentA.id}?deleteData=true`,
      });
      expect(res.statusCode).toBe(204);
      // The row is gone, so decideAgentAccess refuses every principal.
      expect(await ownerClose).toBe(TERM_CLOSE_REVOKED);
      expect(await sharedClose).toBe(TERM_CLOSE_REVOKED);
      await waitForCancels([owner.session, shared.session]);
      expect(owner.session.cancelCalls).toBe(1);
      expect(shared.session.cancelCalls).toBe(1);
    });

    it('case 5: a failing re-check closes nothing and logs one warn; the next PUT still closes', async () => {
      const fake = new FakeGateway({ lsExit: 0 });
      const logs = captureLogs();
      const ctx = await setupRevocable(fake, { logs: logs.stream });
      const { ws, session } = await attachAs(ctx, fake, SHARED_USER);
      // Let the registration's own re-check finish before breaking the read.
      await nextImmediate();
      await nextImmediate();

      const original = ctx.store.getAgentWithShares;
      // The route's own authorization read (the first after the patch) must
      // still succeed; the re-check's read (the second) is the one failing.
      let reads = 0;
      ctx.store.getAgentWithShares = (async (id: string) => {
        reads += 1;
        if (reads === 2) throw new Error('db blip');
        return original(id);
      }) as typeof ctx.store.getAgentWithShares;
      const res = await putShares(ctx, []);
      // Fail-open: the write committed, the re-check failed; the route is
      // still a success and the socket is untouched.
      expect(res.statusCode).toBe(200);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      expect(session.cancelCalls).toBe(0);
      expect(logs.records().filter((record) => record.level === 40)).toHaveLength(1);

      ctx.store.getAgentWithShares = original;
      const closeCode = waitForClose(ws);
      const second = await putShares(ctx, []);
      expect(second.statusCode).toBe(200);
      expect(await closeCode).toBe(TERM_CLOSE_REVOKED);
      await waitForCancels([session]);
      expect(session.cancelCalls).toBe(1);
    });

    it('case 6: a socket that registers after the revoking request still closes — the registration re-check sees the fresh row', async () => {
      const fake = new FakeGateway({ lsExit: 0 });
      const ctx = await setupRevocable(fake);
      const ticket = await mintAgentTicket(ctx.app, SHARED_USER, ctx.agentA.id);
      // The upgrade's read still grants; every later read (the registry's
      // own registration re-check) returns the post-revocation row — the
      // interleaving the route's re-decide cannot see, because it ran
      // before this socket existed.
      const original = ctx.store.getAgentWithShares;
      let reads = 0;
      ctx.store.getAgentWithShares = (async (id: string) => {
        reads += 1;
        if (reads > 1) return { agent: ctx.agentA, shares: [] };
        return original(id);
      }) as typeof ctx.store.getAgentWithShares;

      const { opened, closeCode } = connectAwaitingClose(ctx.port, ctx.agentA.id, ticket);
      await opened;
      expect(await closeCode).toBe(TERM_CLOSE_REVOKED);

      // Nothing leaks: the bootstrap still finishes, and its fresh exec is
      // cancelled by the post-attach readyState check.
      await fake.waitForAttach(1);
      await nextImmediate();
      await nextImmediate();
      expect(fake.sessions[0]?.cancelCalls).toBe(1);
    });

    it('case 7: a peer that ignores the revocation close frame cannot write to the exec (#150 security)', async () => {
      const fake = new FakeGateway({ lsExit: 0 });
      const ctx = await setupRevocable(fake);
      const ticket = await mintAgentTicket(ctx.app, SHARED_USER, ctx.agentA.id);
      // A raw peer: the `ws` client would echo the close frame, which is the
      // cooperative case, not the one this case is about.
      const peer = rawTerminalPeer(
        ctx.port,
        `/term/${ctx.agentA.id}?ticket=${encodeURIComponent(ticket)}`,
      );
      try {
        await peer.head;
        await fake.waitForAttach(1);
        const session = fake.sessions[0];
        if (session === undefined) throw new Error('no session attached');

        // Baseline: while OPEN, input reaches the PTY.
        peer.send(JSON.stringify({ type: 'input', data: 'a' }));
        await session.waitForWrites(1);
        expect(session.writes.map((buffer) => buffer.toString('utf8'))).toEqual(['a']);

        const res = await putShares(ctx, []);
        expect(res.statusCode).toBe(200);
        // The bridge's 4403 close frame is on the wire; this peer does not
        // echo it, so the socket (and its exec) stays attached.
        for (let i = 0; i < 100 && !peer.bytes().includes(REVOKED_CLOSE_FRAME); i += 1) {
          await nextImmediate();
        }
        expect(peer.bytes().includes(REVOKED_CLOSE_FRAME)).toBe(true);
        expect(peer.socket.destroyed).toBe(false);

        // Frames sent after the close frame are dropped before the PTY.
        peer.send(JSON.stringify({ type: 'input', data: 'b' }));
        peer.send(JSON.stringify({ type: 'input', data: 'c' }));
        for (let i = 0; i < 100; i += 1) await nextImmediate();
        expect(session.writes.map((buffer) => buffer.toString('utf8'))).toEqual(['a']);
      } finally {
        peer.socket.destroy();
      }
    });
  });
});

const RAW_UPGRADE_HEADERS =
  'Host: 127.0.0.1\r\n' +
  'Upgrade: websocket\r\n' +
  'Connection: Upgrade\r\n' +
  'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
  'Sec-WebSocket-Version: 13\r\n';

/** Collects process-level uncaught exceptions and unhandled promise
 * rejections for the duration of a test. */
function recordUncaught(): { errors: unknown[]; stop: () => void } {
  const errors: unknown[] = [];
  const onError = (err: unknown): void => {
    errors.push(err);
  };
  process.on('uncaughtException', onError);
  process.on('unhandledRejection', onError);
  return {
    errors,
    stop: () => {
      process.off('uncaughtException', onError);
      process.off('unhandledRejection', onError);
    },
  };
}

/** The fields of a captured pino record the #122 and #150 cases read. */
interface LogRecord {
  level: number;
  msg?: unknown;
  code?: unknown;
  err?: { code?: unknown; stack?: unknown };
  // #150 — the revocation close record.
  agentId?: unknown;
  sub?: unknown;
  closeCode?: unknown;
}

/** #122 — the app's real logger options (`buildLoggerOptions`, the
 * production shape, at debug) writing into memory: one parsed record per
 * JSON line. */
function captureLogs(): { stream: Writable; records: () => LogRecord[] } {
  const records: LogRecord[] = [];
  let partial = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      const lines = `${partial}${chunk.toString('utf8')}`.split('\n');
      partial = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim().length > 0) records.push(JSON.parse(line) as LogRecord);
      }
      cb();
    },
  });
  return { stream, records: () => [...records] };
}

/** A record that reports the `canceled` code: the bridge's debug record
 * (`code`) or an error-level record's serialized error (`err.code`). */
function isCanceledRecord(record: LogRecord): boolean {
  return record.code === 'canceled' || record.err?.code === 'canceled';
}

/** One held `getAgentWithShares` call: `resolve` answers with the real
 * store's row, `reject` fails the lookup with `err`. */
interface HeldLookup {
  resolve(): void;
  reject(err: Error): void;
}

interface HeldLookups {
  held: HeldLookup[];
  /** Resolves once the n-th (0-based) call has started: the event proof
   * that an upgrade reached its authorization lookup. */
  waitForCall(n: number): Promise<HeldLookup>;
  restore(): void;
}

/** #152 — holds every `store.getAgentWithShares` call until the test settles
 * it. Install only after minting: the mint route reads the same store. */
function holdUpgradeLookups(store: AgentStore): HeldLookups {
  const original = store.getAgentWithShares;
  const read = original.bind(store);
  const held: HeldLookup[] = [];
  const waiters: Array<() => void> = [];
  store.getAgentWithShares = (id: string) =>
    new Promise<AgentWithShares | undefined>((resolve, reject) => {
      held.push({ resolve: () => resolve(read(id)), reject });
      for (const fn of waiters.splice(0)) fn();
    });
  return {
    held,
    waitForCall(n) {
      return new Promise((resolve) => {
        const check = (): void => {
          const call = held[n];
          if (call !== undefined) resolve(call);
          else waiters.push(check);
        };
        check();
      });
    },
    restore() {
      store.getAgentWithShares = original;
    },
  };
}

interface RawUpgrade {
  socket: net.Socket;
  /** Every byte received so far. */
  bytes(): string;
  /** Resolves with every byte received once the connection closes. */
  closed: Promise<string>;
}

/** Raw upgrade request (no Origin, accepted as absent) that only listens:
 * the test decides when, and whether, the socket goes away. */
function openRawUpgrade(port: number, path: string): RawUpgrade {
  const chunks: Buffer[] = [];
  const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
    socket.write(`GET ${path} HTTP/1.1\r\n${RAW_UPGRADE_HEADERS}\r\n`);
  });
  const bytes = (): string => Buffer.concat(chunks).toString('utf8');
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  socket.on('error', () => {});
  const closed = new Promise<string>((resolve) => {
    socket.on('close', () => resolve(bytes()));
  });
  return { socket, bytes, closed };
}

/** Every captured server-side upgrade socket's 'close' event, registered
 * at upgrade time — before anything can destroy it. */
const serverCloseEvents = new WeakMap<Duplex, Promise<void>>();

/** Every server-side upgrade socket, in arrival order. Observes only. */
function captureServerSockets(app: FastifyInstance): Duplex[] {
  const sockets: Duplex[] = [];
  app.server.prependListener('upgrade', (_req, socket: Duplex) => {
    sockets.push(socket);
    serverCloseEvents.set(
      socket,
      new Promise((resolve) => {
        socket.once('close', () => resolve());
      }),
    );
  });
  return sockets;
}

/** Resolves once a captured socket has emitted 'close' (already or later).
 * `destroyed`/`closed`/`closeEmitted` are set before a net.Socket emits
 * 'close', so only the event itself proves the close listeners ran. */
function whenClosed(socket: Duplex): Promise<void> {
  const closed = serverCloseEvents.get(socket);
  if (closed === undefined) throw new Error('socket was not captured at upgrade');
  return closed;
}

/** Splits a raw HTTP response into its status line, header block and body. */
function parseRawResponse(text: string): { statusLine: string; headers: string; body: string } {
  const headEnd = text.indexOf('\r\n\r\n');
  const head = headEnd === -1 ? text : text.slice(0, headEnd);
  const body = headEnd === -1 ? '' : text.slice(headEnd + 4);
  const lineEnd = head.indexOf('\r\n');
  return {
    statusLine: lineEnd === -1 ? head : head.slice(0, lineEnd),
    headers: lineEnd === -1 ? '' : head.slice(lineEnd + 2),
    body,
  };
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
    socket.on('data', (chunk: Buffer) => {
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
    socket.on('data', (chunk: Buffer) => {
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

/** One masked client text frame (RFC 6455 §5.3); short payloads only. */
function maskedTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length > 125) throw new Error('maskedTextFrame: payload too long');
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i += 1) {
    masked[i] = (masked[i] as number) ^ (mask[i % 4] as number);
  }
  return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]);
}

/** The bridge's close frame for TERM_CLOSE_REVOKED (0x1133). */
const REVOKED_CLOSE_FRAME = Buffer.from([0x88, 0x02, 0x11, 0x33]);

/** A raw websocket peer that can ignore the bridge's close frame (the `ws`
 * client always echoes it): it observes bytes and sends masked text frames
 * on demand, keeping the connection up until the caller destroys it. */
function rawTerminalPeer(
  port: number,
  path: string,
): {
  socket: net.Socket;
  head: Promise<void>;
  bytes: () => Buffer;
  send: (text: string) => void;
} {
  const chunks: Buffer[] = [];
  const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
    socket.write(`GET ${path} HTTP/1.1\r\n${RAW_UPGRADE_HEADERS}\r\n`);
  });
  const bytes = (): Buffer => Buffer.concat(chunks);
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  socket.on('error', () => {});
  const head = new Promise<void>((resolve) => {
    const check = (): void => {
      if (bytes().includes('\r\n\r\n')) resolve();
      else setImmediate(check);
    };
    check();
  });
  return {
    socket,
    head,
    bytes,
    send: (text: string) => socket.write(maskedTextFrame(text)),
  };
}

/** Plain `GET /api/health` over a fresh raw connection; resolves the response. */
function rawHealth(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
      socket.write('GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    });
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
  });
}
// #184 — connection caps: per-agent (admins included) and per-user
// (admins exempt, ADR-011/D2). Config overrides keep the counts tiny.
describe('term connection caps (#184)', () => {
  it('the (N+1)th socket on ONE agent answers raw 503 terminal_limit_reached, no 101; close frees the slot', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    const { app, port } = await startApp(
      fake,
      { termMaxSocketsPerAgent: 1, termMaxSocketsPerUser: 8 },
      { agents: { store, runtime } },
    );
    const t1 = await mintAgentTicket(app, OWNER, agentA.id);
    const ws1 = await connect(port, `/term/${agentA.id}`, t1);
    const t2 = await mintAgentTicket(app, SHARED_USER, agentA.id);
    await expect(connect(port, `/term/${agentA.id}`, t2)).rejects.toThrow(
      /Unexpected server response: 503/,
    );
    expect(fake.attachCalls.length).toBe(1);
    // Closing the tracked socket frees the slot.
    ws1.close();
    await waitForClose(ws1);
    const t3 = await mintAgentTicket(app, SHARED_USER, agentA.id);
    const ws3 = await connect(port, `/term/${agentA.id}`, t3);
    await fake.waitForAttach(2);
    expect(fake.attachCalls.length).toBe(2);
    ws3.close();
  });

  it('the (N+1)th socket for ONE sub across TWO agents 503s (per-user bound)', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const store = createMemoryAgentStore();
    const { agentA, agentB } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    const { app, port } = await startApp(
      fake,
      { termMaxSocketsPerAgent: 3, termMaxSocketsPerUser: 1 },
      { agents: { store, runtime } },
    );
    // agentB is STRANGER-owned; share it with SHARED_USER so ONE sub
    // (shared-sub) can open sockets on TWO agents — the per-user bound's
    // cross-agent shape.
    await store.replaceShares(
      agentB.id,
      [{ principalType: 'user', principal: SHARED_USER.sub }],
      STRANGER.sub,
      STRANGER.sub,
    );
    const tA = await mintAgentTicket(app, SHARED_USER, agentA.id);
    const wsA = await connect(port, `/term/${agentA.id}`, tA);
    const tB = await mintAgentTicket(app, SHARED_USER, agentB.id);
    await expect(connect(port, `/term/${agentB.id}`, tB)).rejects.toThrow(
      /Unexpected server response: 503/,
    );
    expect(fake.attachCalls.length).toBe(1);
    wsA.close();
  });

  it('an owner-admin keeps the per-user cap exemption (#581)', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const store = createMemoryAgentStore();
    const agentA = await store.createAgent({
      id: 'c0000000-0000-4000-8000-000000000003',
      name: 'agent-c',
      description: '',
      ownerSub: TEST_ADMIN.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: 'agent-c0000000-0000-4000-8000-000000000003',
      sharedVolumeName: null,
    });
    const agentB = await store.createAgent({
      id: 'd0000000-0000-4000-8000-000000000004',
      name: 'agent-d',
      description: '',
      ownerSub: TEST_ADMIN.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: 'agent-d0000000-0000-4000-8000-000000000004',
      sharedVolumeName: null,
    });
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    const { app, port } = await startApp(
      fake,
      { termMaxSocketsPerAgent: 1, termMaxSocketsPerUser: 1 },
      { agents: { store, runtime } },
    );
    // Two sockets for one owner-admin sub on two owned agents: the admin flag
    // is exempt from the per-user bound; #581 refuses only the non-owner admin.
    const tA = await mintAgentTicket(app, TEST_ADMIN, agentA.id);
    const wsA = await connect(port, `/term/${agentA.id}`, tA);
    const tB = await mintAgentTicket(app, TEST_ADMIN, agentB.id);
    const wsB = await connect(port, `/term/${agentB.id}`, tB);
    await fake.waitForAttach(2);
    // The per-agent cap still applies on the same agent.
    const tA2 = await mintAgentTicket(app, TEST_ADMIN, agentA.id);
    await expect(connect(port, `/term/${agentA.id}`, tA2)).rejects.toThrow(
      /Unexpected server response: 503/,
    );
    wsA.close();
    wsB.close();
  });

  it('a non-admin in the same cross-agent shape is refused by the per-user bound', async () => {
    const fake = new FakeGateway({ lsExit: 0 });
    const store = createMemoryAgentStore();
    const { agentA, agentB } = await seedAgentFixture(store);
    const runtime = createFakeAgentRuntime({ statusOf: 'running' });
    const { app, port } = await startApp(
      fake,
      { termMaxSocketsPerAgent: 3, termMaxSocketsPerUser: 1 },
      { agents: { store, runtime } },
    );
    await store.replaceShares(
      agentB.id,
      [{ principalType: 'user', principal: SHARED_USER.sub }],
      STRANGER.sub,
      STRANGER.sub,
    );
    const tA = await mintAgentTicket(app, SHARED_USER, agentA.id);
    const wsA = await connect(port, `/term/${agentA.id}`, tA);
    const tB = await mintAgentTicket(app, SHARED_USER, agentB.id);
    await expect(connect(port, `/term/${agentB.id}`, tB)).rejects.toThrow(
      /Unexpected server response: 503/,
    );
    expect(fake.attachCalls.length).toBe(1);
    wsA.close();
  });
});

// #374 — the one in-process attachment registry (shared by the term routes'
// per-agent cap and the reconciler's idle evidence).
describe('term attachments registry (#374)', () => {
  it('counts attaches, floors detaches at 0 and stamps the last detach', () => {
    const registry = createTermAttachments();
    expect(registry.count('agent-x')).toBe(0);
    expect(registry.lastDetachedAt('agent-x')).toBeUndefined();
    registry.attach('agent-x');
    registry.attach('agent-x');
    expect(registry.count('agent-x')).toBe(2);
    registry.detach('agent-x');
    expect(registry.count('agent-x')).toBe(1);
    const first = registry.lastDetachedAt('agent-x');
    expect(first).toBeInstanceOf(Date);
    registry.detach('agent-x');
    registry.detach('agent-x');
    expect(registry.count('agent-x')).toBe(0);
    const second = registry.lastDetachedAt('agent-x');
    expect(second?.getTime()).toBeGreaterThanOrEqual(first?.getTime() ?? 0);
    // A stray detach never goes negative and still stamps.
    registry.detach('agent-x');
    expect(registry.count('agent-x')).toBe(0);
  });
});
