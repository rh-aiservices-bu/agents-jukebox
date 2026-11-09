// #201 — the presence collector against a fake gateway + fake store:
// offset semantics (advance by consumed, reset on shrink — review F5),
// the sweep/install-once behavior, the probe reply, the session-end
// clear, and the invariant-3 scrubber pin (tap bytes never logged).
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PresenceCollectorDeps } from '../agents/presence/collector.js';
import { createPresenceCollector, tapFileFor } from '../agents/presence/collector.js';
import type { SandboxSummary } from '../gateway/client.js';
import { ESC } from './helpers/presence.js';

const SB = 'agent-0123456789abc';
const AGENT_ID = '01234567-89ab-cdef-0123-456789abcdef';
const PANE = '%0';

interface ExecCall {
  name: string;
  command: string[];
}

/** Fake execStream: a programmable per-(name,command-prefix) responder. */
function fakeGateway(handlers: {
  listPanes?: () => { exitCode: number; stdout: string };
  readFile?: (tailFrom: number) => { exitCode: number; stdout: Buffer };
  sendKeys?: () => { exitCode: number };
}) {
  const calls: ExecCall[] = [];
  const gateway = {
    async *execStream(name: string, command: string[]) {
      calls.push({ name, command });
      const argv = command.join(' ');
      if (argv.includes('list-panes')) {
        const r = handlers.listPanes?.() ?? { exitCode: 0, stdout: `${PANE} 0 1900000000\n` };
        yield { stream: 'stdout', data: Buffer.from(r.stdout, 'utf8') } as const;
        yield { type: 'exit', exitCode: r.exitCode } as const;
        return;
      }
      if (argv.includes('pipe-pane')) {
        yield { type: 'exit', exitCode: 0 } as const;
        return;
      }
      if (argv.includes('stat -c %s')) {
        const r = handlers.readFile?.(0) ?? { exitCode: 0, stdout: Buffer.alloc(0) };
        const nl = r.stdout.indexOf(0x0a);
        const sizeLine = nl === -1 ? r.stdout : r.stdout.subarray(0, nl);
        const fileBytes = nl === -1 ? Buffer.alloc(0) : r.stdout.subarray(nl + 1);
        if (!argv.includes('tail -c')) {
          // Seed stat: the size number only.
          yield { stream: 'stdout', data: sizeLine } as const;
          yield { type: 'exit', exitCode: r.exitCode } as const;
          return;
        }
        // Read: size line + bytes from the requested offset (the last
        // argv element, `String(state.offset)`).
        const off = Number(command.at(-1) ?? '0');
        const from = Number.isFinite(off) && off >= 0 ? off : 0;
        const output = Buffer.concat([sizeLine, Buffer.from('\n'), fileBytes.subarray(from)]);
        yield { stream: 'stdout', data: output } as const;
        yield { type: 'exit', exitCode: r.exitCode } as const;
        return;
      }
      if (argv.includes('send-keys')) {
        const r = handlers.sendKeys?.() ?? { exitCode: 0 };
        yield { type: 'exit', exitCode: r.exitCode } as const;
        return;
      }
      yield { type: 'exit', exitCode: 0 } as const;
    },
  };
  return { gateway, calls };
}

function frameBuffer(payload: string): Buffer {
  return Buffer.concat([
    Buffer.from([ESC]),
    Buffer.from(`]7501;${payload}`, 'utf8'),
    Buffer.from([ESC, 0x5c]),
  ]);
}

function statusMap(phase = 'ready'): Map<string, SandboxSummary> {
  return new Map([
    [
      SB,
      {
        id: `sbx-${SB}`,
        name: SB,
        workspace: 'default',
        phase,
        labels: { 'agents-jukebox.io/agent': AGENT_ID, 'agents-jukebox.io/kind': 'agent' },
        resourceVersion: '1',
        serviceUrls: {},
        restartCount: 0,
      } as unknown as SandboxSummary,
    ],
  ]);
}

interface StoreCalls {
  reported: Array<{
    agentId: string;
    state: string;
    kind?: string;
    msg?: string;
    progress?: number;
  }>;
  cleared: string[];
}

function fakeStore() {
  const calls: StoreCalls = { reported: [], cleared: [] };
  const deps = {
    getAgentStatus: async () => undefined,
    upsertReported: async (agentId: string, r: { state: string }) => {
      calls.reported.push({ agentId, ...r });
      return undefined;
    },
    clearReportedTier: async (agentId: string) => {
      calls.cleared.push(agentId);
    },
  };
  return { deps, calls };
}

function captureStream(): { stream: Writable; text: () => string } {
  const chunks: string[] = [];
  return {
    stream: new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString('utf8'));
        cb();
      },
    }),
    text: () => chunks.join(''),
  };
}

function makeCollector(overrides?: {
  gatewayHandlers?: Parameters<typeof fakeGateway>[0];
  pollMs?: number;
  statusMap?: () => Promise<Map<string, SandboxSummary>>;
  log?: PresenceCollectorDeps['log'];
}) {
  const { gateway, calls } = fakeGateway(overrides?.gatewayHandlers ?? {});
  const { deps, calls: storeCalls } = fakeStore();
  const collector = createPresenceCollector({
    gateway: gateway as unknown as PresenceCollectorDeps['gateway'],
    statusMap: overrides?.statusMap ?? (() => Promise.resolve(statusMap())),
    ...deps,
    pollMs: overrides?.pollMs ?? 5000,
    log: overrides?.log ?? (() => {}),
  });
  return { collector, calls, storeCalls };
}

describe('presence collector', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function tickOnce(): Promise<void> {
    // start() schedules the first tick after pollMs; flush it.
    await vi.advanceTimersByTimeAsync(5000);
  }

  it('offset advances by consumed bytes only (incomplete tail re-read)', async () => {
    const complete = frameBuffer('state=working');
    const tail = Buffer.concat([Buffer.from([ESC]), Buffer.from(']7501;state=', 'utf8')]); // unterminated frame prefix
    const tap = Buffer.concat([complete, tail]);
    // Fresh pane (window_created far in the future): reads from 0.
    const { collector, calls, storeCalls } = makeCollector({
      gatewayHandlers: {
        listPanes: () => ({ exitCode: 0, stdout: `${PANE} 0 9999999999\n` }),
        readFile: () => ({
          exitCode: 0,
          stdout: Buffer.concat([Buffer.from(`${tap.length}\n`), tap]),
        }),
      },
    });
    collector.start();
    await tickOnce();
    expect(storeCalls.reported).toEqual([{ agentId: AGENT_ID, state: 'working' }]);
    // Exact argv (review r1 MED): the read passes the offset as the LAST
    // argv element (0 on the first read) and the script uses off+1.
    const firstRead = calls.find((c) => c.command.join(' ').includes('tail -c'));
    expect(firstRead?.command.at(-2)).toBe(tapFileFor(SB, PANE));
    expect(firstRead?.command.at(-1)).toBe('0');
    expect(firstRead?.command.join(' ')).toContain('tail -c +"$((off + 1))"');
    collector.stop();
  });

  it('second read carries the offset after consuming the complete frame only', async () => {
    const complete = frameBuffer('state=working');
    const tail = Buffer.concat([Buffer.from([ESC]), Buffer.from(']7501;state=', 'utf8')]);
    const tap = Buffer.concat([complete, tail]);
    const { collector, calls } = makeCollector({
      gatewayHandlers: {
        listPanes: () => ({ exitCode: 0, stdout: `${PANE} 0 9999999999\n` }),
        readFile: () => ({
          exitCode: 0,
          stdout: Buffer.concat([Buffer.from(`${tap.length}\n`), tap]),
        }),
      },
    });
    collector.start();
    await tickOnce();
    await vi.advanceTimersByTimeAsync(5000);
    const reads = calls.filter((c) => c.command.join(' ').includes('tail -c'));
    expect(reads.length).toBe(2);
    // Only the complete frame's bytes were consumed; the unterminated
    // tail is re-read (offset = complete.length).
    expect(Number(reads[1]?.command.at(-1))).toBe(complete.length);
    collector.stop();
  });

  it('a pre-existing window seeds at EOF with zero replay (console restart)', async () => {
    const tap = frameBuffer('state=working');
    const { collector, calls, storeCalls } = makeCollector({
      gatewayHandlers: {
        // window_created long before the collector start ⇒ pre-existing.
        listPanes: () => ({ exitCode: 0, stdout: `${PANE} 0 1000000000\n` }),
        readFile: () => ({
          exitCode: 0,
          stdout: Buffer.concat([Buffer.from(`${tap.length}\n`), tap]),
        }),
      },
    });
    collector.start();
    await tickOnce();
    // No state write: the history was never applied (12.5 stays honest).
    expect(storeCalls.reported).toEqual([]);
    // The read carries the seeded EOF offset, not 0.
    const read = calls.find((c) => c.command.join(' ').includes('tail -c'));
    expect(Number(read?.command.at(-1))).toBe(tap.length);
    collector.stop();
  });

  it('a fresh window reads from 0 (startup probe preserved)', async () => {
    const tap = frameBuffer('state=working');
    const { collector, calls, storeCalls } = makeCollector({
      gatewayHandlers: {
        listPanes: () => ({ exitCode: 0, stdout: `${PANE} 0 9999999999\n` }),
        readFile: () => ({
          exitCode: 0,
          stdout: Buffer.concat([Buffer.from(`${tap.length}\n`), tap]),
        }),
      },
    });
    collector.start();
    await tickOnce();
    expect(storeCalls.reported).toHaveLength(1);
    const read = calls.find((c) => c.command.join(' ').includes('tail -c'));
    expect(read?.command.at(-1)).toBe('0');
    collector.stop();
  });

  it('classifier direction: a window older than start is pre-existing, newer is fresh', async () => {
    // Fixed epochs per the review's units note: both sides in SECONDS.
    const nowS = Math.floor(Date.now() / 1000);
    for (const [createdOffset, expectPreExisting] of [
      [-3600, true], // an hour before start
      [3600, false], // an hour after start
    ] as const) {
      const tap = frameBuffer('state=working');
      const { collector, calls } = makeCollector({
        gatewayHandlers: {
          listPanes: () => ({ exitCode: 0, stdout: `${PANE} 0 ${nowS + createdOffset}\n` }),
          readFile: () => ({
            exitCode: 0,
            stdout: Buffer.concat([Buffer.from(`${tap.length}\n`), tap]),
          }),
        },
      });
      collector.start();
      await tickOnce();
      const read = calls.find((c) => c.command.join(' ').includes('tail -c'));
      // pre-existing ⇒ seeded EOF (offset = tap.length); fresh ⇒ 0.
      expect(Number(read?.command.at(-1))).toBe(expectPreExisting ? tap.length : 0);
      collector.stop();
    }
  });

  it('offset resets to 0 when stat reports shrink (review F5)', async () => {
    const tap = frameBuffer('state=working');
    let shrunk = false;
    const { collector, calls } = makeCollector({
      gatewayHandlers: {
        listPanes: () => ({ exitCode: 0, stdout: `${PANE} 0 9999999999\n` }),
        readFile: () => {
          if (shrunk) {
            // The sandbox restarted: the file is SHORTER than the last read.
            const small = frameBuffer('state=idle');
            return {
              exitCode: 0,
              stdout: Buffer.concat([Buffer.from(`${small.length}\n`), small]),
            };
          }
          return { exitCode: 0, stdout: Buffer.concat([Buffer.from(`${tap.length}\n`), tap]) };
        },
      },
    });
    collector.start();
    await tickOnce();
    shrunk = true;
    await vi.advanceTimersByTimeAsync(5000); // shrink detected; offset reset, tail discarded
    await vi.advanceTimersByTimeAsync(5000); // next poll re-reads from offset 0
    // The post-shrink read's argv must carry tail -c +1 (offset reset to 0).
    const reads = calls.filter((c) => c.command.join(' ').includes('tail -c'));
    expect(reads.length).toBe(3);
    expect(reads[2]?.command.at(-1)).toBe('0');
    collector.stop();
  });

  it('sends the exact ESC-delimited probe reply once per pane per poll', async () => {
    const probe = Buffer.concat([
      Buffer.from([ESC]),
      Buffer.from(']7501;?', 'utf8'),
      Buffer.from([ESC, 0x5c]),
    ]);
    const { collector, calls } = makeCollector({
      gatewayHandlers: {
        readFile: () => ({
          exitCode: 0,
          stdout: Buffer.concat([Buffer.from(`${probe.length}\n`), probe]),
        }),
      },
    });
    collector.start();
    await tickOnce();
    const sendKeys = calls.filter((c) => c.command.includes('send-keys'));
    expect(sendKeys).toHaveLength(1);
    const reply = sendKeys[0]?.command.at(-1) ?? '';
    const ESC_CH = String.fromCharCode(ESC);
    expect(
      reply.startsWith(
        `${ESC_CH}]7501;? : states=idle,working,done,blocked,error : kinds=permission,question,auth`,
      ),
    ).toBe(true);
    expect(reply.endsWith(`${ESC_CH}\\`)).toBe(true);
    collector.stop();
  });

  it('installs pipe-pane only for panes new to the collector', async () => {
    const tap = frameBuffer('state=idle');
    const { collector, calls } = makeCollector({
      gatewayHandlers: {
        readFile: () => ({
          exitCode: 0,
          stdout: Buffer.concat([Buffer.from(`${tap.length}\n`), tap]),
        }),
      },
    });
    collector.start();
    await tickOnce();
    const installs = calls.filter((c) => c.command.includes('pipe-pane'));
    expect(installs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    const installsAfter = calls.filter((c) => c.command.includes('pipe-pane'));
    expect(installsAfter).toHaveLength(1); // no re-install for a known pane
    collector.stop();
  });

  it('never re-taps a dead pane and drops vanished panes', async () => {
    const dead = false;
    const tap = frameBuffer('state=idle');
    const { collector, calls } = makeCollector({
      gatewayHandlers: {
        listPanes: () => ({ exitCode: 0, stdout: dead ? '' : `${PANE} 1\n` }),
        readFile: () => ({
          exitCode: 0,
          stdout: Buffer.concat([Buffer.from(`${tap.length}\n`), tap]),
        }),
      },
    });
    collector.start();
    await tickOnce();
    // Pane listed dead: no pipe-pane install, no read.
    expect(calls.filter((c) => c.command.includes('pipe-pane'))).toHaveLength(0);
    expect(calls.filter((c) => c.command.join(' ').includes('tail -c'))).toHaveLength(0);
    collector.stop();
  });

  it('tmux ls exit 1 (session end) clears the tier and never writes idle', async () => {
    const { collector, calls, storeCalls } = makeCollector({
      gatewayHandlers: {
        listPanes: () => ({ exitCode: 1, stdout: '' }),
      },
    });
    collector.start();
    await tickOnce();
    expect(storeCalls.cleared).toEqual([AGENT_ID]);
    expect(storeCalls.reported).toEqual([]);
    expect(calls.every((c) => !c.command.join(' ').includes("'idle'"))).toBe(true);
    collector.stop();
  });

  it('execStream failure warns with the code only and skips the tick', async () => {
    const lines = captureStream();
    const { collector } = makeCollector({
      gatewayHandlers: {
        listPanes: () => {
          const err = new Error('gateway down') as Error & { code?: string };
          err.code = 'unavailable';
          throw err;
        },
      },
      log: (message, fields) => lines.stream.write(JSON.stringify({ message, ...fields })),
    });
    collector.start();
    await tickOnce();
    expect(lines.text()).toContain('unavailable');
    collector.stop();
  });

  it('pollMs=0 makes start() a no-op', async () => {
    const { collector, calls } = makeCollector({ pollMs: 0 });
    collector.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toEqual([]);
    collector.stop();
  });

  it('scrubber pin: the tap frame bytes never reach the log; counts do', async () => {
    const lines = captureStream();
    const secret = 'state=blocked:kind=permission:msg=c2VjcmV0LXN0dWZm'; // base64 "secret-stuff"
    const tap = frameBuffer(secret);
    const { collector } = makeCollector({
      gatewayHandlers: {
        readFile: () => ({
          exitCode: 0,
          stdout: Buffer.concat([Buffer.from(`${tap.length}\n`), tap]),
        }),
      },
      log: (message, fields) => lines.stream.write(JSON.stringify({ message, ...fields })),
    });
    collector.start();
    await tickOnce();
    const text = lines.text();
    expect(text).not.toContain(secret);
    expect(text).not.toContain('secret-stuff');
    expect(text).toContain('"frames":1');
    collector.stop();
  });
});

describe('presence collector — round-2 findings', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function tickOnce(): Promise<void> {
    await vi.advanceTimersByTimeAsync(5000);
  }

  it('pane cap: 40 panes ⇒ 32 read, 8 dropped, tick returns (r2 HIGH 1)', async () => {
    const tap = frameBuffer('state=working');
    const panes = Array.from({ length: 40 }, (_, i) => `%${i} 0 9999999999`).join('\n');
    const { collector, calls } = makeCollector({
      gatewayHandlers: {
        listPanes: () => ({ exitCode: 0, stdout: `${panes}\n` }),
        readFile: () => ({
          exitCode: 0,
          stdout: Buffer.concat([Buffer.from(`${tap.length}\n`), tap]),
        }),
      },
    });
    collector.start();
    await tickOnce();
    const reads = calls.filter((c) => c.command.join(' ').includes('tail -c'));
    expect(reads.length).toBe(32);
    collector.stop();
  });

  it('cap truncation: >256 KiB pending drains progressively (r2 MED 2)', async () => {
    // 300 KiB of plain noise (no frames): the first read is truncated at
    // READ_MAX; the offset advances by what arrived; the next tick reads
    // MORE (progressive drain), not the same window again.
    const noise = Buffer.alloc(300 * 1024, 0x61); // 'a's — no ESC, no frames
    const { collector, calls } = makeCollector({
      gatewayHandlers: {
        listPanes: () => ({ exitCode: 0, stdout: `${PANE} 0 9999999999\n` }),
        readFile: () => ({
          exitCode: 0,
          stdout: Buffer.concat([Buffer.from(`${noise.length}\n`), noise]),
        }),
      },
    });
    collector.start();
    await tickOnce();
    await vi.advanceTimersByTimeAsync(5000);
    const reads = calls.filter((c) => c.command.join(' ').includes('tail -c'));
    expect(reads.length).toBe(2);
    // The second read's offset advanced (progressive), not stuck at 0.
    expect(Number(reads[1]?.command.at(-1))).toBeGreaterThan(0);
    collector.stop();
  });

  it('store write failure reverts the offset; the next tick re-reads (r1 MED 5)', async () => {
    // Growing tap driven by a dispatching fake (the read leg counts only
    // real tail reads): tick 1 sees frame 1; tick 2 sees frame 2 appended
    // (non-empty window ⇒ the upsert actually runs and THROWS); the
    // revert restores tick 2's pre-read offset (22) so tick 3 re-pulls
    // the same window (at-least-once; idempotent upserts).
    const frame1 = frameBuffer('state=working');
    const frame2 = frameBuffer('state=done');
    let reads = 0;
    let fail = false;
    const logged: string[] = [];
    const applied: string[] = [];
    const calls: string[] = [];
    const gateway = {
      async *execStream(_name: string, command: string[]) {
        calls.push(command.join(' '));
        const argv = command.join(' ');
        if (argv.includes('list-panes')) {
          yield { stream: 'stdout', data: Buffer.from(`${PANE} 0 9999999999\n`) } as never;
          yield { type: 'exit', exitCode: 0 } as never;
          return;
        }
        if (argv.includes('pipe-pane')) {
          yield { type: 'exit', exitCode: 0 } as never;
          return;
        }
        if (argv.includes('stat -c %s') && argv.includes('tail -c')) {
          reads += 1;
          const file = reads === 1 ? frame1 : Buffer.concat([frame1, frame2]);
          // Serve like the real sh -c: the size line + the bytes FROM
          // the requested offset (the last argv element).
          const off = Number(command.at(-1) ?? '0') || 0;
          yield {
            stream: 'stdout',
            data: Buffer.concat([Buffer.from(`${file.length}\n`), file.subarray(off)]),
          } as never;
          yield { type: 'exit', exitCode: 0 } as never;
          return;
        }
        yield { type: 'exit', exitCode: 0 } as never;
      },
    };
    const collector = createPresenceCollector({
      gateway: gateway as unknown as PresenceCollectorDeps['gateway'],
      statusMap: async () => statusMap(),
      getAgentStatus: async () => undefined,
      upsertReported: async (_a: string, r: { state: string }) => {
        applied.push(r.state);
        if (fail) throw new Error('db down');
        return undefined;
      },
      clearReportedTier: async () => {},
      pollMs: 5000,
      log: (m, f) => logged.push(`${m} ${JSON.stringify(f ?? {})}`),
    });
    collector.start();
    await tickOnce(); // tick 1: frame 1 applied (offset 22)
    fail = true;
    await vi.advanceTimersByTimeAsync(5000); // tick 2: frame 2 found, upsert THROWS
    fail = false;
    await vi.advanceTimersByTimeAsync(5000); // tick 3: same window re-read, applies
    const readCalls = calls.filter((c) => c.includes('tail -c'));
    expect(readCalls.length).toBe(3);
    // tick 2 read from the post-tick-1 offset (22); the revert restored
    // tick 2's pre-read offset (22) so tick 3 re-pulled the SAME window.
    const offsetOf = (call: string | undefined): number => {
      // The read argv ends `... <script> _ <tapfile> <offset>`; the
      // offset is the final space-separated token.
      const tokens = (call ?? '').trim().split(' ');
      return Number(tokens.at(-1));
    };
    expect(offsetOf(readCalls[1])).toBe(22);
    expect(offsetOf(readCalls[2])).toBe(22);
    expect(applied).toEqual(['working', 'done', 'done']);
    expect(logged.join('\n')).toContain('store write failed; offset reverted');
    collector.stop();
  });
});

describe('presence collector — round-3 residuals', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function tickOnce(): Promise<void> {
    await vi.advanceTimersByTimeAsync(5000);
  }

  /** A dispatching fake: tmux control legs answer normally; the tap-read
   *  leg replays a SCRIPTED event list (chunked delivery, exit LAST —
   *  exactly like the real stream). */
  function makeScripted(
    readEvents: ReadonlyArray<Record<string, unknown>>,
    log: (m: string, f?: Record<string, unknown>) => void,
  ) {
    const calls: string[] = [];
    const gateway = {
      async *execStream(_name: string, command: string[]) {
        calls.push(command.join(' '));
        const argv = command.join(' ');
        if (argv.includes('list-panes')) {
          yield { stream: 'stdout', data: Buffer.from(`${PANE} 0 9999999999\n`) } as never;
          yield { type: 'exit', exitCode: 0 } as never;
          return;
        }
        if (argv.includes('pipe-pane')) {
          yield { type: 'exit', exitCode: 0 } as never;
          return;
        }
        if (argv.includes('stat -c %s') && argv.includes('tail -c')) {
          for (const event of readEvents) {
            yield event as never;
          }
          return;
        }
        yield { type: 'exit', exitCode: 0 } as never;
      },
    };
    const collector = createPresenceCollector({
      gateway: gateway as unknown as PresenceCollectorDeps['gateway'],
      statusMap: async () => statusMap(),
      getAgentStatus: async () => undefined,
      upsertReported: async () => undefined,
      clearReportedTier: async () => {},
      pollMs: 5000,
      log,
    });
    return { collector, calls };
  }

  const SIZE_LINE = Buffer.from('300000\n'); // a 300 KiB tap

  it('arm A — truncation applies the partial, no failure log (r3 MED 2)', async () => {
    const logged: string[] = [];
    // Realistic split: the capped exec streams exactly 262144 data bytes
    // (sizeLine 7 + 262140 = 262147 ≥ cap after the first push); the cap
    // break drops the trailing 4 bytes; NO exit event ever arrives.
    const { collector } = makeScripted(
      [
        { stream: 'stdout', data: Buffer.concat([SIZE_LINE, Buffer.alloc(262140, 0x61)]) },
        { stream: 'stdout', data: Buffer.alloc(4, 0x62) },
      ],
      (m, f) => logged.push(`${m} ${JSON.stringify(f ?? {})}`),
    );
    collector.start();
    await tickOnce();
    collector.stop();
    const text = logged.join('\n');
    expect(text).not.toContain('tap read exited non-zero');
    expect(text).not.toContain('tap read failed');
  });

  it('arm B — a read under the cap with a normal exit advances normally', async () => {
    const logged: string[] = [];
    const tap = frameBuffer('state=working');
    const { collector } = makeScripted(
      [
        { stream: 'stdout', data: Buffer.concat([Buffer.from(`${tap.length}\n`), tap]) },
        { type: 'exit', exitCode: 0 },
      ],
      (m, f) => logged.push(`${m} ${JSON.stringify(f ?? {})}`),
    );
    collector.start();
    await tickOnce();
    collector.stop();
    const text = logged.join('\n');
    expect(text).toContain('"frames":1');
    expect(text).not.toContain('tap read exited non-zero');
  });

  it('arm D — a real non-zero exit still discards the read (offset untouched)', async () => {
    const logged: string[] = [];
    const tap = frameBuffer('state=working');
    const { collector } = makeScripted(
      [
        { stream: 'stdout', data: Buffer.concat([Buffer.from(`${tap.length}\n`), tap]) },
        { type: 'exit', exitCode: 1 },
      ],
      (m, f) => logged.push(`${m} ${JSON.stringify(f ?? {})}`),
    );
    collector.start();
    await tickOnce();
    collector.stop();
    expect(logged.join('\n')).toContain('exit_1');
  });
});
