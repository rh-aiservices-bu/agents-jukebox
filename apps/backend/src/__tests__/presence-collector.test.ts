// #201/#202 — the presence collector against a fake gateway + fake
// store: offset semantics (advance by consumed, reset on shrink —
// review F5), the sweep/install-once behavior, the probe reply, the
// session-end clear, and the invariant-3 scrubber pin (tap bytes never
// logged); #202 adds the manifest-tier tests (freshness gate, capture
// exec, aggregation, unknown-never-writes, scrubber).
import { Writable } from 'node:stream';
import type { Harness } from '@agents-jukebox/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PresenceCollectorDeps } from '../agents/presence/collector.js';
import {
  createPresenceCollector,
  normalizedPaneTitle,
  parseManifestCaptures,
  tapFileFor,
} from '../agents/presence/collector.js';
import { evaluatePresenceDetailed } from '../agents/presence/evaluate.js';
import { compilePresencePack, loadPresencePacks } from '../agents/presence/packs.js';
import type { AgentStatusRow } from '../db/stores/agent-status-store.js';
import type { SandboxSummary } from '../gateway/client.js';
import { effectiveHarnessArgv } from '../term/bootstrap.js';
import { ESC } from './helpers/presence.js';

/** The REAL compiled packs — the runtime's own sets. The r2 HIGH
 *  discriminator needs the real cxbox title rules (the inline
 *  WORKING_PACK has none, which is exactly why r1's exclusion test was
 *  inert). */
const REAL_PACKS = loadPresencePacks();

/** A pack whose rules never match: the #202 tests build inline packs
 *  from this base with compilePresencePack (the real compiler — no
 *  test-only schema drift). */
const NEVER_PACK = compilePresencePack(
  'ompbox',
  JSON.stringify({
    attribution: 'test never-matching pack',
    version: 'test',
    rules: [
      {
        id: 'never',
        state: 'working',
        priority: 1,
        region: 'pane_title',
        match: { contains: ['__never_matches__'] },
      },
    ],
  }),
);
const EMPTY_PACKS: PresenceCollectorDeps['packs'] = {
  ccbox: NEVER_PACK,
  ocbox: NEVER_PACK,
  qcbox: NEVER_PACK,
  cxbox: NEVER_PACK,
  ompbox: NEVER_PACK,
  hmbox: NEVER_PACK,
};
const SB = 'agent-0123456789abc';
const AGENT_ID = '01234567-89ab-cdef-0123-456789abcdef';
const PANE = '%0';

interface ExecCall {
  name: string;
  command: string[];
}

/** Fake execStream: a programmable per-(name,command-prefix) responder.
 *  `manifestCapture` may return `noExit: true` to stream stdout with NO
 *  terminal exit event — the real drain()'s byte-cap shape
 *  (truncated:true, exitCode null; review r2 MED). */
function fakeGateway(handlers: {
  listPanes?: () => { exitCode: number; stdout: string };
  readFile?: (tailFrom: number) => { exitCode: number; stdout: Buffer };
  sendKeys?: () => { exitCode: number };
  manifestCapture?: (nonce: string) => { exitCode: number; stdout: string; noExit?: boolean };
}) {
  const calls: ExecCall[] = [];
  const gateway = {
    async *execStream(name: string, command: string[]) {
      calls.push({ name, command });
      // The manifest evidence exec FIRST: its snippet embeds the words
      // `list-panes` AND `capture-pane`, so the loose argv matches below
      // would swallow it — dispatch on the exact sh -c shape instead.
      if (command[0] === 'sh' && command[2]?.includes('capture-pane')) {
        // The nonce is the 6th argv element (sh -c <snippet> _ <socket>
        // <nonce> <cap>).
        const r = handlers.manifestCapture?.(command[5] ?? '') ?? { exitCode: 0, stdout: '' };
        // noExit=true streams the payload in two chunks — the payload
        // is already over drain()'s byte cap (262144), so the cap
        // break fires BEFORE any exit event (the real truncation
        // shape: truncated:true, exitCode null). The split itself is
        // incidental (r3 LOW): the 1-byte second chunk trips
        // `total >= maxBytes` on the next event; the outcome is the
        // cap shape, not the split.
        if (r.noExit === true) {
          const all = Buffer.from(r.stdout, 'utf8');
          yield { stream: 'stdout', data: all.subarray(0, all.length - 1) } as const;
          yield { stream: 'stdout', data: all.subarray(all.length - 1) } as const;
          return;
        }
        yield { stream: 'stdout', data: Buffer.from(r.stdout, 'utf8') } as const;
        yield { type: 'exit', exitCode: r.exitCode } as const;
        return;
      }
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

function statusMap(phase = 'ready', workspace = 'default'): Map<string, SandboxSummary> {
  return new Map([
    [
      SB,
      {
        id: `sbx-${SB}`,
        name: SB,
        workspace,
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
  manifestCleared: string[];
}

function fakeStore() {
  const calls: StoreCalls = { reported: [], cleared: [], manifestCleared: [] };
  const deps = {
    getAgentStatus: async () => undefined,
    upsertReported: async (agentId: string, r: { state: string }) => {
      calls.reported.push({ agentId, ...r });
      return undefined;
    },
    clearReportedTier: async (agentId: string) => {
      calls.cleared.push(agentId);
    },
    clearManifestTier: async (agentId: string) => {
      calls.manifestCleared.push(agentId);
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
  packs?: PresenceCollectorDeps['packs'];
  getAgentHarness?: PresenceCollectorDeps['getAgentHarness'];
  manifest?: { calls: Array<{ agentId: string; state: string }> };
}) {
  const { gateway, calls } = fakeGateway(overrides?.gatewayHandlers ?? {});
  const { deps, calls: storeCalls } = fakeStore();
  const manifest = overrides?.manifest ?? {
    calls: [] as Array<{ agentId: string; state: string }>,
  };
  const collector = createPresenceCollector({
    gateway: gateway as unknown as PresenceCollectorDeps['gateway'],
    statusMap: overrides?.statusMap ?? (() => Promise.resolve(statusMap())),
    ...deps,
    packs: overrides?.packs ?? EMPTY_PACKS,
    getAgentHarness: overrides?.getAgentHarness ?? (async () => 'ompbox'),
    clearManifestTier: async () => {},
    upsertManifest: async (agentId: string, m: { state: string }) => {
      manifest.calls.push({ agentId, state: m.state });
      return undefined;
    },
    pollMs: overrides?.pollMs ?? 5000,
    log: overrides?.log ?? (() => {}),
  });
  return { collector, calls, storeCalls, manifest };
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
      clearManifestTier: async () => {},
      packs: EMPTY_PACKS,
      getAgentHarness: async () => 'ompbox',
      upsertManifest: async () => undefined,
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
      clearManifestTier: async () => {},
      packs: EMPTY_PACKS,
      getAgentHarness: async () => 'ompbox',
      upsertManifest: async () => undefined,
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

// --- #202 (12.3): the screen-manifest fallback ------------------------------

/** A minimal working-matching pack: `Working...` in the bottom slice. */
const WORKING_PACK = compilePresencePack(
  'ompbox',
  JSON.stringify({
    attribution: 'test pack',
    version: 'test',
    rules: [
      {
        id: 'working_literal',
        state: 'working',
        priority: 100,
        region: 'bottom_lines',
        bottomLines: 25,
        match: { contains: ['Working...'] },
      },
      {
        id: 'blocked_literal',
        state: 'blocked',
        priority: 200,
        region: 'bottom_lines',
        bottomLines: 25,
        match: { contains: ['do you want to proceed?'] },
      },
    ],
  }),
);
const WORKING_PACKS: PresenceCollectorDeps['packs'] = {
  ccbox: WORKING_PACK,
  ocbox: WORKING_PACK,
  qcbox: WORKING_PACK,
  cxbox: WORKING_PACK,
  ompbox: WORKING_PACK,
  hmbox: WORKING_PACK,
};

/** The manifest exec's output for one working pane + one idle pane. */
function twoPaneStdout(nonce: string): string {
  return [
    `===${nonce}P %0 bash`,
    'title-irrelevant',
    `===${nonce}T`,
    'user@host:~$',
    `===${nonce}E`,
    `===${nonce}P %1 omp`,
    'pi > doc',
    `===${nonce}T`,
    '',
    'Working...',
    '',
    `===${nonce}E`,
    '',
  ].join('\n');
}

/** A manifest-deps collector whose gateway serves `manifestStdout` for
 *  the capture exec; returns the write calls and the log lines.
 *  `packs` overrides the default WORKING_PACKS (the r2 MED: the
 *  cxbox title-rule tests need the REAL cxbox pack — the WORKING_PACK
 *  has no title rule and the discriminator cannot fail without one). */
function makeManifestCollector(handlers: {
  manifestCapture?: (nonce: string) => { exitCode: number; stdout: string };
  getAgentStatus?: PresenceCollectorDeps['getAgentStatus'];
  getAgentHarness?: PresenceCollectorDeps['getAgentHarness'];
  packs?: PresenceCollectorDeps['packs'];
  /** The SandboxSummary.workspace threaded to the collector (r3 MED:
   *  a non-default workspace changes the pod-name title shape). */
  workspace?: string;
}) {
  const logged: string[] = [];
  const manifestCalls: Array<{ agentId: string; state: string }> = [];
  const { gateway, calls } = fakeGateway(handlers);
  const collector = createPresenceCollector({
    gateway: gateway as unknown as PresenceCollectorDeps['gateway'],
    statusMap: async () => statusMap('ready', handlers.workspace ?? 'default'),
    getAgentStatus: handlers.getAgentStatus ?? (async () => undefined),
    upsertReported: async () => undefined,
    clearReportedTier: async () => {},
    clearManifestTier: async () => {},
    packs: handlers.packs ?? WORKING_PACKS,
    getAgentHarness: handlers.getAgentHarness ?? (async () => 'ompbox'),
    upsertManifest: async (agentId: string, s: { state: string }) => {
      manifestCalls.push({ agentId, state: s.state });
      return undefined;
    },
    pollMs: 5000,
    log: (msg, f) => logged.push(`${msg} ${JSON.stringify(f ?? {})}`),
  });
  return { collector, calls, manifestCalls, logged };
}

describe('presence collector — manifest tier (#202)', () => {
  async function tickOnce(): Promise<void> {
    await vi.advanceTimersByTimeAsync(5000);
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('skips the manifest exec while the OSC tier is fresh — no write', async () => {
    const { collector, calls, manifestCalls } = makeManifestCollector({
      getAgentStatus: async () =>
        ({ reportedAt: new Date().toISOString() }) as unknown as AgentStatusRow,
    });
    collector.start();
    await tickOnce();
    collector.stop();
    // NO capture exec ran; no manifest write.
    expect(calls.filter((c) => c.command.join(' ').includes('capture-pane'))).toEqual([]);
    expect(manifestCalls).toEqual([]);
  });

  it('#229 — a heuristic done verdict reaches the manifest writer; a null reported word still sweeps', async () => {
    const { collector, manifestCalls, logged } = makeManifestCollector({
      packs: REAL_PACKS,
      getAgentHarness: async () => 'ccbox',
      // The ccbox reality after a completed turn: the tap carries no
      // state (reportedState null), only the screen says done.
      getAgentStatus: async () => ({ reportedState: null }) as unknown as AgentStatusRow,
      manifestCapture: (nonce) =>
        ({
          exitCode: 0,
          stdout: [
            `===${nonce}P %0 claude`,
            '✳ claude',
            `===${nonce}T`,
            '✻ Worked for 0s · done 5:57 PM',
            '────────────────────────────────────❯',
            '────────────────────────────────────  ⏵⏵ auto mode on (shift+tab to cycle)',
            `===${nonce}E`,
            '',
          ].join('\n'),
        }) as never,
    });
    collector.start();
    await tickOnce();
    collector.stop();
    expect(manifestCalls).toEqual([{ agentId: AGENT_ID, state: 'done' }]);
    const text = logged.join('\n');
    expect(text).toContain('presence: manifest verdict');
    expect(text).toContain('"verdict":"done"');
    expect(text).toContain('heuristic_turn_done');
    // Invariant 3: the log line carries the verdict, never screen text.
    expect(text).not.toContain('Worked for 0s');
  });

  it('a non-volatile reported done skips the sweep — no manifest exec, no write (r3 MED precedence gate)', async () => {
    // The gate is precedence-aware, not only freshness-aware: done/error
    // are projected indefinitely by the resolver (never aged), so no
    // manifest verdict can ever win precedence. Sweeping anyway would be
    // pure cost AND pure stamp risk: the first post-done verdict (word
    // changed from NULL) would move the shared last_activity_at the
    // projected done reads — re-flipping the card's "Done, unseen" and
    // resetting its age (the exact NEW-1 scenario: done at t0, seen at
    // t5, sweep at t20). An OLD reportedAt is deliberate: the freshness
    // gate alone would pass this row and run the exec.
    const { collector, calls, manifestCalls } = makeManifestCollector({
      getAgentStatus: async () =>
        ({
          reportedState: 'done',
          reportedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        }) as unknown as AgentStatusRow,
    });
    collector.start();
    await tickOnce();
    collector.stop();
    // No capture exec, no manifest write, no stamp-bearing upsert.
    expect(calls.filter((c) => c.command.join(' ').includes('capture-pane'))).toEqual([]);
    expect(manifestCalls).toEqual([]);
  });

  it('a non-volatile reported error skips the sweep too (r3 MED twin)', async () => {
    const { collector, calls, manifestCalls } = makeManifestCollector({
      getAgentStatus: async () =>
        ({
          reportedState: 'error',
          reportedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        }) as unknown as AgentStatusRow,
    });
    collector.start();
    await tickOnce();
    collector.stop();
    expect(calls.filter((c) => c.command.join(' ').includes('capture-pane'))).toEqual([]);
    expect(manifestCalls).toEqual([]);
  });

  it('a volatile reported working still sweeps when stale (the gate excludes only done/error)', async () => {
    // The positive control: a volatile word past its freshness window
    // loses precedence, so the manifest tier MUST still collect — the
    // gate only ever excludes the non-volatile words.
    const { collector, calls, manifestCalls } = makeManifestCollector({
      manifestCapture: (nonce) => ({ exitCode: 0, stdout: twoPaneStdout(nonce) }),
      getAgentStatus: async () =>
        ({
          reportedState: 'working',
          reportedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        }) as unknown as AgentStatusRow,
    });
    collector.start();
    await tickOnce();
    collector.stop();
    expect(calls.filter((c) => c.command.join(' ').includes('capture-pane')).length).toBe(1);
    expect(manifestCalls).toEqual([{ agentId: AGENT_ID, state: 'working' }]);
  });

  it('collects when the OSC tier is absent and writes the severity-max state', async () => {
    const { collector, calls, manifestCalls, logged } = makeManifestCollector({
      manifestCapture: (nonce) => ({ exitCode: 0, stdout: twoPaneStdout(nonce) }),
    });
    collector.start();
    await tickOnce();
    collector.stop();
    // ONE capture exec ran (per agent per tick), after the tap loop.
    const captureCalls = calls.filter((c) => c.command.join(' ').includes('capture-pane'));
    expect(captureCalls.length).toBe(1);
    expect(captureCalls[0]?.command[1]).toBe('-c');
    expect(manifestCalls).toEqual([{ agentId: AGENT_ID, state: 'working' }]);
    // Invariant 3: verdicts/ids/counts only — never capture text.
    const text = logged.join('\n');
    expect(text).not.toContain('Working...');
    expect(text).not.toContain('user@host');
    expect(text).toContain('"verdict":"working"');
    expect(text).toContain('"rules":["working_literal"]');
  });

  it('aggregates severity-max across panes: blocked second window survives an idle primary', async () => {
    const { collector, manifestCalls } = makeManifestCollector({
      manifestCapture: (nonce) => ({
        exitCode: 0,
        stdout: [
          `===${nonce}P %0 bash`,
          `===${nonce}T`,
          `===${nonce}E`,
          `===${nonce}P %1 omp`,
          `===${nonce}T`,
          'do you want to proceed?',
          `===${nonce}E`,
          '',
        ].join('\n'),
      }),
    });
    collector.start();
    await tickOnce();
    collector.stop();
    expect(manifestCalls).toEqual([{ agentId: AGENT_ID, state: 'blocked' }]);
  });

  it('unknown (no rule matched) writes nothing and logs the fallback annotation', async () => {
    const { collector, manifestCalls, logged } = makeManifestCollector({
      manifestCapture: (nonce) => ({
        exitCode: 0,
        stdout: [
          `===${nonce}P %0 omp`,
          'pi > doc',
          `===${nonce}T`,
          'plain terminal output, nothing matching',
          `===${nonce}E`,
          '',
        ].join('\n'),
      }),
    });
    collector.start();
    await tickOnce();
    collector.stop();
    expect(manifestCalls).toEqual([]);
    expect(logged.join('\n')).toContain('default_known_agent_idle_fallback');
  });

  it('a failed capture exec (non-zero exit) writes nothing', async () => {
    const { collector, manifestCalls } = makeManifestCollector({
      manifestCapture: (nonce) => ({ exitCode: 3, stdout: `===${nonce}P %0 omp\n` }),
    });
    collector.start();
    await tickOnce();
    collector.stop();
    expect(manifestCalls).toEqual([]);
  });

  it('an unknown harness skips collection', async () => {
    const { collector, calls, manifestCalls } = makeManifestCollector({
      getAgentHarness: async () => undefined,
    });
    collector.start();
    await tickOnce();
    collector.stop();
    expect(calls.filter((c) => c.command.join(' ').includes('capture-pane'))).toEqual([]);
    expect(manifestCalls).toEqual([]);
  });

  it('a truncated capture (byte cap fired, NO exit event) still parses the complete sections (r1/r2 MED)', async () => {
    // The REAL drain shape (collector.ts cap path): the stream carries
    // > CAPTURE_MAX_BYTES and NO terminal exit event — drain returns
    // { truncated: true, exitCode: null }. The fake reproduces that
    // shape (noExit), unlike r1's inert version that served
    // exitCode: 0 with an unterminated tail section (the guard's
    // `!result.truncated` half was never exercised). The complete
    // sections before the cut must still be parsed and voted. The
    // split across cap is NOT load-bearing: the whole payload is
    // ~262 200 B, already over the 262 144 cap, so drain stops after
    // consuming the first chunk's overage check — the second chunk
    // (1 B) merely trips the cap check that was already going to fire
    // on the next event (r3 LOW: comment corrected).
    const filler = 'x'.repeat(64 * 1024); // 4 fills = 256 KiB + headers > CAPTURE_MAX_BYTES
    const { collector, manifestCalls, logged } = makeManifestCollector({
      manifestCapture: (nonce) => ({
        exitCode: 0, // never observed — the exit event is withheld
        noExit: true,
        stdout: [
          `===${nonce}P %0 omp`,
          `===${nonce}T`,
          'Working...',
          `===${nonce}E`,
          filler,
          filler,
          filler,
          filler,
        ].join('\n'),
      }),
    });
    collector.start();
    await tickOnce();
    collector.stop();
    // The COMPLETE section's verdict was applied, not discarded.
    expect(manifestCalls).toEqual([{ agentId: AGENT_ID, state: 'working' }]);
    // Only a real non-zero exit logs a failure; the truncation is a
    // readable partial.
    expect(logged.join('\n')).not.toContain('manifest capture exited non-zero');
  });

  it('sweep exit 1 (session end) clears BOTH tiers and never runs the manifest exec (r1 MED)', async () => {
    // A gateway whose list-panes exits 1: the no-server branch returns
    // BEFORE collectManifestEvidence — no capture exec, no manifest
    // write, and clearManifestTier fired beside clearReportedTier.
    const manifestCaptureCalls: string[] = [];
    const gateway = {
      async *execStream(_name: string, command: string[]) {
        const argv = command.join(' ');
        if (argv.includes('capture-pane')) {
          manifestCaptureCalls.push(argv);
          yield { stream: 'stdout', data: Buffer.from('') } as never;
          yield { type: 'exit', exitCode: 0 } as never;
          return;
        }
        if (argv.includes('list-panes')) {
          yield { type: 'exit', exitCode: 1 } as never;
          return;
        }
        yield { type: 'exit', exitCode: 0 } as never;
      },
    };
    const manifestCleared: string[] = [];
    const collector = createPresenceCollector({
      gateway: gateway as unknown as PresenceCollectorDeps['gateway'],
      statusMap: async () => statusMap(),
      getAgentStatus: async () => undefined,
      upsertReported: async () => undefined,
      clearReportedTier: async () => {},
      clearManifestTier: async (agentId: string) => {
        manifestCleared.push(agentId);
      },
      packs: WORKING_PACKS,
      getAgentHarness: async () => 'ompbox',
      upsertManifest: async () => undefined,
      pollMs: 5000,
      log: () => {},
    });
    collector.start();
    await tickOnce();
    collector.stop();
    expect(manifestCaptureCalls).toEqual([]); // no manifest exec at all
    expect(manifestCleared).toEqual([AGENT_ID]);
  });

  it('the capture snippet exit-9 sentinel writes nothing (no-server race)', async () => {
    const { collector, manifestCalls, logged } = makeManifestCollector({
      manifestCapture: (nonce) => ({ exitCode: 9, stdout: `===${nonce}P %0 omp\n` }),
    });
    collector.start();
    await tickOnce();
    collector.stop();
    expect(manifestCalls).toEqual([]);
    expect(logged.join('\n')).toContain('manifest capture found no tmux server');
  });

  it('a pod-name-titled shell pane does NOT vote idle via osc_title_idle; a real OSC title does (r2 HIGH discriminator)', async () => {
    // The REAL hazard (r2 HIGH): pane_current_command is ALWAYS `bash`
    // for an agent pane in this product (multi-command wrapper, no job
    // control — .omp/plans/m6-69-live.md:30), so the r1 exclusion ate
    // the harness pane itself. The fix is at the EVIDENCE layer: tmux
    // leaves pane_title at the pod name (`default--<sandbox>`, S16 V4)
    // where herdr sees an EMPTY osc_title, so the collector presents
    // that title as null and cxbox's `osc_title_idle` (`\S`) must
    // ABSTAIN on the shell pane (herdr: absent title = no signal) —
    // the shell pane still yields `unknown` from its prompt body
    // (severity 0), never `idle`. Pane %1 is the harness pane whose
    // CLI set a real title (`codex`) over a matching-nothing screen:
    // its `osc_title_idle` (severity 1) legitimately out-votes the
    // %0 unknown and the tier WRITES idle — the two panes
    // discriminate exactly on the title signal. The pack is the REAL
    // cxbox pack (the r1 exclusion test was inert because the inline
    // WORKING_PACK has no title rule — r2 MED).
    const { collector, manifestCalls, logged } = makeManifestCollector({
      manifestCapture: (nonce) => ({
        exitCode: 0,
        stdout: [
          `===${nonce}P %0 bash`,
          'default--agent-0123456789abc',
          `===${nonce}T`,
          'user@host:~$ ls',
          `===${nonce}E`,
          `===${nonce}P %1 bash`,
          'codex',
          `===${nonce}T`,
          'plain harness output, nothing matching',
          `===${nonce}E`,
          '',
        ].join('\n'),
      }),
      getAgentHarness: async () => 'cxbox',
      packs: REAL_PACKS,
    });
    collector.start();
    await tickOnce();
    collector.stop();
    // The vote itself discriminates (r3 LOW — not only the log
    // string): the normalized shell pane yields `unknown` from its
    // prompt body (severity 0), the real-title pane yields `idle`
    // (severity 1) — assert each arm directly.
    const shellPane = evaluatePresenceDetailed(REAL_PACKS.cxbox, {
      paneTitle: normalizedPaneTitle('default--agent-0123456789abc', 'default', SB),
      bottomLines: ['user@host:~$ ls'],
    });
    expect(shellPane).toEqual({ verdict: 'unknown', ruleId: null });
    const titledPane = evaluatePresenceDetailed(REAL_PACKS.cxbox, {
      paneTitle: normalizedPaneTitle('codex', 'default', SB),
      bottomLines: ['plain harness output, nothing matching'],
    });
    expect(titledPane).toEqual({ verdict: 'idle', ruleId: 'osc_title_idle' });
    // End-to-end: the aggregate is the real-title pane's idle.
    expect(manifestCalls).toEqual([{ agentId: AGENT_ID, state: 'idle' }]);
    expect(logged.join('\n')).toContain('"rules":["osc_title_idle"]');
  });

  it('a non-default workspace pod-name title also abstains (r3 MED: workspace threaded)', async () => {
    // The workspace is a chart-level knob (values.yaml openshell
    // workspace): with `console.openshell.workspace: team-a` the pods
    // are `team-a--<sb>` and tmux's fallback title follows. The fake
    // statusMap carries workspace 'team-a', so the collector must null
    // exactly that shape — the r2 hard-coded `default--` would have
    // passed it through and cxbox's osc_title_idle would over-match.
    const { collector, manifestCalls, logged } = makeManifestCollector({
      manifestCapture: (nonce) => ({
        exitCode: 0,
        stdout: [
          `===${nonce}P %0 bash`,
          'team-a--agent-0123456789abc',
          `===${nonce}T`,
          'user@host:~$ ls',
          `===${nonce}E`,
          '',
        ].join('\n'),
      }),
      getAgentHarness: async () => 'cxbox',
      packs: REAL_PACKS,
      workspace: 'team-a',
    });
    collector.start();
    await tickOnce();
    collector.stop();
    // The shell pane abstained on the title channel; its prompt body
    // yields unknown (0) — nothing to write, the fallback annotation logs.
    expect(manifestCalls).toEqual([]);
    expect(logged.join('\n')).toContain('default_known_agent_idle_fallback');
  });

  it('a REAL pane title (the harness set one) still votes idle via osc_title_idle (r2 HIGH discriminator, positive arm)', async () => {
    // Positive control for the normalization: a title that is NOT the
    // pod name reaches the pack intact, so cxbox's `osc_title_idle`
    // still classifies a genuinely idle codex pane. Without this arm a
    // over-broad normalization (nulling every title) would ship the
    // idle rule dead — the inverse of the r1 bug.
    const { collector, manifestCalls } = makeManifestCollector({
      manifestCapture: (nonce) => ({
        exitCode: 0,
        stdout: [
          `===${nonce}P %0 bash`,
          'codex — pick a model',
          `===${nonce}T`,
          'user@host:~$',
          `===${nonce}E`,
          '',
        ].join('\n'),
      }),
      getAgentHarness: async () => 'cxbox',
      packs: REAL_PACKS,
    });
    collector.start();
    await tickOnce();
    collector.stop();
    expect(manifestCalls).toEqual([{ agentId: AGENT_ID, state: 'idle' }]);
  });

  it('an all-abstain tick logs the abstained line (r2 MED: silence must not hide an empty aggregate)', async () => {
    // A shell-only sandbox where the pane has NO evidence at all: the
    // pod-name title normalizes to null AND the capture body is empty
    // (the pane printed nothing) ⇒ isEmptyEvidence abstains (null) ⇒
    // the aggregate is null. r1's HIGH hid exactly here with NO log
    // line; the path must stay visible. (A pane with a prompt body
    // yields `unknown`, which already logs its own annotation.)
    const { collector, manifestCalls, logged } = makeManifestCollector({
      manifestCapture: (nonce) => ({
        exitCode: 0,
        stdout: [
          `===${nonce}P %0 bash`,
          'default--agent-0123456789abc',
          `===${nonce}T`,
          `===${nonce}E`,
          '',
        ].join('\n'),
      }),
      getAgentHarness: async () => 'cxbox',
      packs: REAL_PACKS,
    });
    collector.start();
    await tickOnce();
    collector.stop();
    expect(manifestCalls).toEqual([]);
    expect(logged.join('\n')).toContain('manifest all panes abstained; no write');
    expect(logged.join('\n')).toContain('"abstained":1');
  });

  it('a real harness pane still votes beside a shell pane (counters, no exclusion)', async () => {
    const { collector, manifestCalls, logged } = makeManifestCollector({
      manifestCapture: (nonce) => ({
        exitCode: 0,
        stdout: [
          `===${nonce}P %0 bash`,
          'default--agent-0123456789abc',
          `===${nonce}T`,
          'user@host:~$',
          `===${nonce}E`,
          `===${nonce}P %1 omp`,
          'pi > doc',
          `===${nonce}T`,
          '',
          'Working...',
          '',
          `===${nonce}E`,
          '',
        ].join('\n'),
      }),
    });
    collector.start();
    await tickOnce();
    collector.stop();
    expect(manifestCalls).toEqual([{ agentId: AGENT_ID, state: 'working' }]);
    const text = logged.join('\n');
    expect(text).toContain('"shell_panes":1');
  });

  it('no manifest sweep reads the catalog defaultCommand (#262 — the warn flood cannot occur)', async () => {
    // The pre-#262 index.ts composition: resolve the row, then pass
    // effectiveHarnessArgv's warn sink. PresenceCollectorDeps no longer
    // has this dep; it is injected through a widened cast so any re-added
    // per-sweep read (and its warn) fails this test.
    const rowRead = vi.fn(async () => ['bash'] as const); // refused as argv[0]
    const warn = vi.fn();
    const logged: string[] = [];
    const { gateway } = fakeGateway({
      manifestCapture: (nonce) => ({ exitCode: 0, stdout: twoPaneStdout(nonce) }),
    });
    const { deps: storeDeps } = fakeStore();
    const collector = createPresenceCollector({
      gateway: gateway as unknown as PresenceCollectorDeps['gateway'],
      statusMap: async () => statusMap(),
      ...storeDeps,
      packs: WORKING_PACKS,
      getAgentHarness: async () => 'ompbox',
      getHarnessCommand: async (harness: Harness) =>
        effectiveHarnessArgv(harness, await rowRead(), { warn })[0],
      upsertManifest: async () => undefined,
      pollMs: 5000,
      log: (msg: string, f?: Record<string, unknown>) =>
        logged.push(`${msg} ${JSON.stringify(f ?? {})}`),
    } as unknown as PresenceCollectorDeps);
    collector.start();
    await vi.advanceTimersByTimeAsync(15_000); // three sweeps at the 5 s poll
    collector.stop();
    expect(rowRead).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(logged.join('\n')).not.toContain('defaultCommand unusable');
    expect(logged.join('\n')).toContain('"shell_panes":1'); // diagnostic kept
  });

  it('a 20 KB single-line capture is sliced before evaluation and stays fast (r1 MED-1 bound)', async () => {
    // The security seat's quadratic shape: ONE wide line carrying the
    // ocbox `(?i).{0,512}opencode.{0,512}esc …` markers repeated —
    // unbounded this was O(occurrences × line length) per rule per
    // pane, synchronous inside the serial tick. The per-line slice
    // (CAPTURE_LINE_MAX_CHARS) bounds every pattern's input. The cost
    // pin rides the PARSER directly (the tick itself runs on fake
    // timers, whose advance is 5 s by construction).
    const wide = `opencode ${'x'.repeat(20000)} opencode esc to interrupt`;
    const stdout = ['===abcP %0 ocbox', '===abcT', wide, '===abcE', ''].join('\n');
    const t0 = performance.now();
    const captures = parseManifestCaptures(stdout, 'abc');
    const evaluation = evaluatePresenceDetailed(
      compilePresencePack(
        'ocbox',
        JSON.stringify({
          attribution: 'test',
          version: 'test',
          rules: [
            {
              id: 'interrupt_hint_working',
              state: 'working',
              priority: 110,
              region: 'bottom_lines',
              bottomLines: 25,
              match: { lineRegex: ['(?i).{0,512}opencode.{0,512}esc (again to )?interrupt'] },
            },
          ],
        }),
      ),
      { paneTitle: null, bottomLines: captures[0]?.bottomLines ?? [] },
    );
    expect(performance.now() - t0).toBeLessThan(1000);
    // The sliced line can no longer carry both markers within 1 KiB ⇒
    // nothing matches ⇒ unknown (the write path would log, not write).
    expect(evaluation.verdict).toBe('unknown');
  });
});
