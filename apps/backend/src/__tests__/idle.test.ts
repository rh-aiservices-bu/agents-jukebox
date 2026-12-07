// #374 — the idle rule and the sweep shell, over in-memory fakes. The pure
// timing contract (`effectiveIdleMinutes`, `idleSinceOf`, `decideIdleStop`)
// and the sweep's ordering/counters are pinned here; the SQL (guarded
// intent, candidate filters, deadline idempotency) is covered against real
// PostgreSQL in idle-store.integration.test.ts and the extended
// agent-runtime-store.integration.test.ts.
import type { AgentStatus, Harness } from '@agents-jukebox/shared';
import { describe, expect, it, type Mock, vi } from 'vitest';
import type {
  DesiredStateResult,
  IdleStopGuard,
  LifecycleActor,
} from '../db/stores/agent-runtime-store.js';
import type { IdleCandidate } from '../db/stores/idle-store.js';
import {
  createIdleStopSweeper,
  decideIdleStop,
  effectiveIdleMinutes,
  IDLE_PROMPT_GRACE_MS,
  IDLE_STALE_WORD_GRACE_MS,
  IDLE_WARNING_GRACE_MS,
  type IdleEvidence,
  type IdleStopSweeper,
  type IdleSweepResult,
  idleSinceOf,
  RECONCILE_IDLE_INTERVAL_MS,
  refinedIdleClass,
} from '../reconciler/idle.js';

const T = new Date('2026-01-01T00:00:00.000Z');
const MINUTE = 60_000;
const at = (minutes: number): Date => new Date(T.getTime() + minutes * MINUTE);

const AGENT_A = 'a0000000-0000-4000-8000-000000000001';
const AGENT_B = 'b0000000-0000-4000-8000-000000000002';

function evidence(over: Partial<IdleEvidence> = {}): IdleEvidence {
  return {
    sessionState: 'idle',
    reportedState: null,
    manifestState: null,
    lastActivityAt: T,
    runningSince: null,
    hasActiveTurn: false,
    terminalAttached: false,
    pendingPermission: false,
    undeliveredPrompt: false,
    ...over,
  };
}

/** The rule at the suite's fixed instant unless a case supplies its own. */
function idleAt(
  className: Parameters<typeof idleSinceOf>[0],
  ev: IdleEvidence,
  now: Date = T,
): Date | undefined {
  return idleSinceOf(className, ev, now);
}

function candidate(over: Partial<IdleCandidate> = {}): IdleCandidate {
  return {
    agentId: AGENT_A,
    harness: 'ccbox',
    observedState: 'running',
    appliedGeneration: 1,
    idleStopAt: null,
    keepRunningUntil: null,
    offeringIdleStopMinutes: null,
    sessionState: 'idle',
    reportedState: null,
    manifestState: null,
    lastActivityAt: T,
    runningSince: null,
    hasActiveTurn: false,
    provisionedInterfaces: null,
    hasPendingPermission: false,
    hasUndeliveredPrompt: false,
    ...over,
  };
}

describe('effectiveIdleMinutes (D5)', () => {
  it('takes the admin value, shortened only by the offering', () => {
    expect(effectiveIdleMinutes(30, 10)).toBe(10);
    expect(effectiveIdleMinutes(30, 45)).toBe(30);
    expect(effectiveIdleMinutes(30, null)).toBe(30);
    expect(effectiveIdleMinutes(30, 0)).toBe(30);
    expect(effectiveIdleMinutes(0, 10)).toBe(0);
    expect(effectiveIdleMinutes(0, null)).toBe(0);
  });
});

describe('idleSinceOf (D4 evidence)', () => {
  it('chat: an idle or errored session word counts; a recent working/blocked word blocks', () => {
    expect(idleAt('chat', evidence({ sessionState: 'idle' }))).toEqual(T);
    // #374 fix r3 — a failed turn is terminal: the period runs from the
    // error stamp instead of blocking forever.
    expect(idleAt('chat', evidence({ sessionState: 'error' }))).toEqual(T);
    for (const state of ['working', 'blocked']) {
      expect(idleAt('chat', evidence({ sessionState: state }))).toBeUndefined();
    }
  });

  it('fix r4: a working/blocked word with no live turn marker ages past the stale-word grace', () => {
    // Inside the grace the word still counts as in progress.
    expect(
      idleAt(
        'chat',
        evidence({ sessionState: 'working', lastActivityAt: T }),
        new Date(T.getTime() + IDLE_STALE_WORD_GRACE_MS - 1),
      ),
    ).toBeUndefined();
    // At the grace (two sweeps) it is stale: the clock starts at the word.
    expect(
      idleAt(
        'chat',
        evidence({ sessionState: 'working', lastActivityAt: T }),
        new Date(T.getTime() + IDLE_STALE_WORD_GRACE_MS),
      ),
    ).toEqual(T);
    expect(
      idleAt(
        'terminal',
        evidence({ sessionState: 'blocked', lastActivityAt: T }),
        new Date(T.getTime() + IDLE_STALE_WORD_GRACE_MS),
      ),
    ).toEqual(T);
    // The grace is never narrower than one sweep interval (a status write in
    // flight always gets at least one full cadence).
    expect(IDLE_STALE_WORD_GRACE_MS).toBeGreaterThanOrEqual(RECONCILE_IDLE_INTERVAL_MS);
  });

  it('fix r4: a live turn marker never ages, so a long turn is never stopped', () => {
    // Five minutes under a two-minute policy: the marker (turn_started with
    // no turn_ended in this run) outranks every ACK and every period. A
    // status word this old with no marker would already be idle evidence.
    expect(
      idleAt(
        'chat',
        evidence({ hasActiveTurn: true, sessionState: 'working', lastActivityAt: at(-5) }),
        at(30),
      ),
    ).toBeUndefined();
    expect(
      idleAt(
        'terminal',
        evidence({ hasActiveTurn: true, sessionState: 'blocked', lastActivityAt: at(-5) }),
        at(120),
      ),
    ).toBeUndefined();
  });

  it('chat fix r2: a cleared tier is idle from the run start (never-used agent)', () => {
    // No session, no activity, no run start: not evidence.
    expect(idleAt('chat', evidence({ sessionState: null, lastActivityAt: null }))).toBeUndefined();
    // A fresh chat agent: the run start alone starts the clock.
    expect(
      idleAt('chat', evidence({ sessionState: null, lastActivityAt: null, runningSince: T })),
    ).toEqual(T);
    // A stale activity stamp from a previous run never makes the agent
    // older than the current run.
    expect(
      idleAt('chat', evidence({ sessionState: null, lastActivityAt: at(-10), runningSince: T })),
    ).toEqual(T);
  });

  it('fix r2: any session active turn blocks chat and terminal', () => {
    for (const className of ['chat', 'terminal'] as const) {
      expect(idleAt(className, evidence({ hasActiveTurn: true }))).toBeUndefined();
    }
  });

  it('fix r2: an idle stamp older than this run is clamped to the run start', () => {
    expect(idleAt('chat', evidence({ lastActivityAt: at(-5), runningSince: T }))).toEqual(T);
    expect(idleAt('terminal', evidence({ lastActivityAt: at(-5), runningSince: T }))).toEqual(T);
  });

  it('terminal: the M12 precedence without aging', () => {
    expect(idleAt('terminal', evidence({ sessionState: null, reportedState: 'idle' }))).toEqual(T);
    // A reported working blocks even when the manifest says idle.
    expect(
      idleAt(
        'terminal',
        evidence({ sessionState: null, reportedState: 'working', manifestState: 'idle' }),
      ),
    ).toBeUndefined();
    // Reported absent falls through to the manifest.
    expect(
      idleAt(
        'terminal',
        evidence({ sessionState: null, reportedState: null, manifestState: 'idle' }),
      ),
    ).toEqual(T);
    expect(
      idleAt(
        'terminal',
        evidence({ sessionState: null, reportedState: null, manifestState: 'working' }),
      ),
    ).toBeUndefined();
    // A stray live session tier wins over the other tiers.
    expect(
      idleAt('terminal', evidence({ sessionState: 'working', reportedState: 'idle' })),
    ).toBeUndefined();
    // No row at all is not evidence.
    expect(
      idleAt(
        'terminal',
        evidence({ sessionState: null, reportedState: null, manifestState: null }),
      ),
    ).toBeUndefined();
  });

  it('web never stops, whatever the evidence', () => {
    expect(idleAt('web', evidence())).toBeUndefined();
  });

  it.each([
    ['terminalAttached', { terminalAttached: true }],
    ['pendingPermission', { pendingPermission: true }],
    ['undeliveredPrompt', { undeliveredPrompt: true }],
  ] as const)('the exclude condition %s blocks chat and terminal', (_name, over) => {
    for (const className of ['chat', 'terminal'] as const) {
      expect(idleAt(className, evidence(over))).toBeUndefined();
    }
  });

  it('an idle word without the activity stamp is not evidence', () => {
    expect(idleAt('chat', evidence({ lastActivityAt: null }))).toBeUndefined();
    expect(
      idleAt('terminal', evidence({ lastActivityAt: null, sessionState: null })),
    ).toBeUndefined();
  });
});

describe('refinedIdleClass (fix r2, provisioned interfaces)', () => {
  it('a web-only offering on a terminal-capable harness is web', () => {
    expect(refinedIdleClass('terminal', ['web'])).toBe('web');
    expect(refinedIdleClass('chat', ['web'])).toBe('web');
  });

  it('a catalog web-only harness stays web whatever the declaration', () => {
    expect(refinedIdleClass('web', ['terminal', 'chat'])).toBe('web');
    expect(refinedIdleClass('web', null)).toBe('web');
  });

  it('chat and terminal follow the provisioned declaration', () => {
    expect(refinedIdleClass('chat', ['chat', 'terminal', 'web'])).toBe('chat');
    expect(refinedIdleClass('chat', ['terminal', 'web'])).toBe('terminal');
    expect(refinedIdleClass('terminal', ['terminal', 'web'])).toBe('terminal');
    expect(refinedIdleClass('terminal', ['chat', 'web'])).toBe('web');
  });

  it('no declaration falls back to the catalog class', () => {
    expect(refinedIdleClass('chat', null)).toBe('chat');
    expect(refinedIdleClass('terminal', null)).toBe('terminal');
  });
});

describe('decideIdleStop (the timing contract)', () => {
  const base = {
    className: 'chat' as const,
    periodMinutes: 30,
    idleSince: T,
    keepRunningUntil: null,
    holdUntil: null,
  };

  it('stops exactly at the period', () => {
    expect(decideIdleStop({ ...base, now: at(30) })).toEqual({ action: 'stop', idleStopAt: null });
  });

  it('waits one millisecond before the period, publishing the deadline', () => {
    expect(decideIdleStop({ ...base, now: new Date(at(30).getTime() - 1) })).toEqual({
      action: 'wait',
      idleStopAt: at(30),
    });
  });

  it('stops past the period', () => {
    expect(decideIdleStop({ ...base, now: at(31) })).toEqual({ action: 'stop', idleStopAt: null });
  });

  it('period 0 disables the class (none, no deadline)', () => {
    expect(decideIdleStop({ ...base, now: at(31), periodMinutes: 0 })).toEqual({
      action: 'none',
      idleStopAt: null,
    });
  });

  it('keep-running waits at the switch expiry', () => {
    expect(decideIdleStop({ ...base, now: at(31), keepRunningUntil: at(40) })).toEqual({
      action: 'wait',
      idleStopAt: at(40),
    });
  });

  it('a hold waits at the hold expiry; exact expiry stops', () => {
    expect(decideIdleStop({ ...base, now: at(31), holdUntil: at(35) })).toEqual({
      action: 'hold',
      idleStopAt: at(35),
    });
    expect(decideIdleStop({ ...base, now: at(31), holdUntil: at(31) })).toEqual({
      action: 'stop',
      idleStopAt: null,
    });
  });

  it('no evidence or web -> none', () => {
    expect(decideIdleStop({ ...base, now: at(31), idleSince: undefined })).toEqual({
      action: 'none',
      idleStopAt: null,
    });
    expect(decideIdleStop({ ...base, now: at(31), className: 'web' })).toEqual({
      action: 'none',
      idleStopAt: null,
    });
  });
});

function committedState(agentId: string): DesiredStateResult {
  return {
    agentId,
    desiredState: 'stopped',
    observedState: 'running',
    appliedGeneration: 1,
    generation: 1,
    attempts: 0,
    lastError: null,
    chatComposed: false,
    channelState: null,
    stopReason: 'idle',
    idleStopAt: null,
    keepRunningUntil: null,
    committed: true,
  };
}

interface Setup {
  sweeper: IdleStopSweeper;
  sweep: () => Promise<IdleSweepResult>;
  setDeadline: Mock;
  intent: Mock;
  audit: Mock;
  readHold: Mock;
  classRead: Mock;
  warn: Mock;
  /** The deadline WRITES the fake store actually performed (idempotent). */
  deadlineWrites: Array<{ agentId: string; at: Date | null }>;
  lastDeadline(agentId: string): Date | null | undefined;
  setNow(now: Date): void;
}

function setup(
  candidates: readonly IdleCandidate[],
  opts: {
    now?: Date;
    hold?: Date | Error;
    /** Per-harness class, or a thrower for the catalog-failure case. */
    idleClass?: (harness: Harness) => 'chat' | 'terminal' | 'web';
    idleClassError?: string;
    quotas?: { idleStopMinutes: number; idleStopTerminalMinutes: number };
    attached?: boolean;
    /** #374 fix r1 — flips the registry on while the hold exec runs: the
     *  attach lands after the sweep's evidence snapshot (the race the guard
     *  must catch). */
    attachDuringHold?: boolean;
    /** #374 fix r7 — records a detach while the hold exec runs: a terminal
     *  opened and dropped after the sweep's evidence snapshot, so the count
     *  is zero again and only the stamp shows it. */
    detachDuringHold?: Date;
    lastDetach?: Date;
    intent?: (
      agentId: string,
      desired: string,
      actor: LifecycleActor,
      guard?: IdleStopGuard,
    ) => DesiredStateResult | undefined;
  } = {},
): Setup {
  let now = opts.now ?? at(31);
  let attached = opts.attached === true;
  let lastDetach = opts.lastDetach;
  const deadlines = new Map<string, Date | null>();
  for (const c of candidates) {
    deadlines.set(c.agentId, c.idleStopAt);
  }
  const deadlineWrites: Array<{ agentId: string; at: Date | null }> = [];
  const same = (a: Date | null | undefined, b: Date | null): boolean =>
    a === null || a === undefined ? b === null : b !== null && a.getTime() === b.getTime();
  const setDeadline = vi.fn(async (agentId: string, value: Date | null) => {
    if (same(deadlines.get(agentId), value)) {
      return;
    }
    deadlines.set(agentId, value);
    deadlineWrites.push({ agentId, at: value });
  });
  const intent = vi.fn(
    async (agentId: string, _desired: string, _actor: LifecycleActor, _guard?: IdleStopGuard) =>
      opts.intent === undefined
        ? committedState(agentId)
        : opts.intent(agentId, _desired, _actor, _guard),
  );
  const audit = vi.fn();
  const readHold = vi.fn(async () => {
    if (opts.attachDuringHold === true) {
      attached = true;
    }
    if (opts.detachDuringHold !== undefined) {
      lastDetach = opts.detachDuringHold;
    }
    if (opts.hold instanceof Error) {
      throw opts.hold;
    }
    return opts.hold;
  });
  const classRead = vi.fn(async (harness: Harness) => {
    if (opts.idleClassError !== undefined) {
      throw new Error(opts.idleClassError);
    }
    return opts.idleClass?.(harness) ?? 'chat';
  });
  const warn = vi.fn();
  const sweeper = createIdleStopSweeper({
    store: {
      // Each sweep re-reads the persisted deadline, as the SQL store would.
      listIdleCandidates: async () =>
        candidates.map((c) => ({ ...c, idleStopAt: deadlines.get(c.agentId) ?? null })),
      setDeadline,
    },
    runtime: { idleClass: classRead, readIdleHold: readHold },
    intents: { setDesiredState: intent },
    quotas: {
      getQuotas: async () => ({
        maxAgentsPerUser: 0,
        maxRunningAgentsPerUser: 0,
        maxKeptVolumesPerUser: 0,
        idleStopMinutes: opts.quotas?.idleStopMinutes ?? 30,
        idleStopTerminalMinutes: opts.quotas?.idleStopTerminalMinutes ?? 120,
        maxKeepRunningMinutes: 480,
        updatedBy: null,
        updatedAt: null,
      }),
    },
    attachments: {
      count: () => (attached ? 1 : 0),
      lastDetachedAt: () => lastDetach,
    },
    audit,
    log: { info: vi.fn(), warn },
    attemptBound: 8,
    now: () => now,
  });
  return {
    sweeper,
    sweep: () => sweeper.sweep(),
    setDeadline,
    intent,
    audit,
    readHold,
    classRead,
    warn,
    deadlineWrites,
    lastDeadline: (agentId) => deadlines.get(agentId),
    setNow: (next) => {
      now = next;
    },
  };
}

describe('the sweep shell', () => {
  it('a due chat agent commits one guarded system stop and one audit line', async () => {
    const s = setup([candidate({ idleStopAt: at(30) })]);
    const result = await s.sweep();
    expect(result).toEqual({
      candidates: 1,
      stopped: 1,
      waiting: 0,
      held: 0,
      cleared: 0,
      failed: 0,
    });
    expect(s.intent).toHaveBeenCalledTimes(1);
    expect(s.intent).toHaveBeenCalledWith(
      AGENT_A,
      'stopped',
      { type: 'system', reason: 'idle' },
      {
        idleSince: T,
        // #374 fix r1 — two sweeps of delivered-prompt grace.
        promptGraceSince: new Date(at(31).getTime() - IDLE_PROMPT_GRACE_MS),
        // #374 fix r2 — the warning the sweep acted on (fix r4: the guard
        // takes no turn cutoff — a live turn marker never ages).
        warnUntil: at(30),
        attached: expect.any(Function),
        lastDetachedAt: expect.any(Function),
      },
    );
    const guard = s.intent.mock.calls[0]?.[3] as IdleStopGuard;
    expect(guard.attached()).toBe(false);
    expect(guard.lastDetachedAt()).toBeUndefined();
    // The grace must never be narrower than one sweep interval (fix r1: a
    // delivered prompt always gets at least one full cadence to report).
    expect(IDLE_PROMPT_GRACE_MS).toBeGreaterThanOrEqual(RECONCILE_IDLE_INTERVAL_MS);
    expect(s.audit).toHaveBeenCalledTimes(1);
    expect(s.audit).toHaveBeenCalledWith({ agentId: AGENT_A, status: 'stopping' });
  });

  it('fix r4: a failed turn older than the period stops; a marker-less working word ages', async () => {
    // A recoverably failed turn is terminal evidence: the clock runs from
    // the error stamp, so a failure older than the period may stop (the
    // warning deadline was published by an earlier sweep and has arrived).
    const failed = setup([
      candidate({
        sessionState: 'error',
        lastActivityAt: at(-31),
        idleStopAt: at(30),
      }),
    ]);
    const stopped = await failed.sweep();
    expect(stopped).toMatchObject({ candidates: 1, stopped: 1 });
    expect(failed.intent).toHaveBeenCalledTimes(1);

    // A recent working word with no turn marker is a turn in progress and
    // blocks.
    const working = setup([candidate({ sessionState: 'working', lastActivityAt: at(30) })], {
      now: at(30.5),
    });
    expect(await working.sweep()).toMatchObject({ candidates: 1, stopped: 0, cleared: 1 });
    expect(working.intent).not.toHaveBeenCalled();

    // A genuinely stuck `working` with no marker past the stale-word grace
    // is treated as idle and warns at the period from its last word.
    const stuck = setup([candidate({ sessionState: 'working', lastActivityAt: at(30) })]);
    expect(await stuck.sweep()).toMatchObject({ candidates: 1, stopped: 0, waiting: 1 });
    expect(stuck.lastDeadline(AGENT_A)).toEqual(at(60));
    expect(stuck.intent).not.toHaveBeenCalled();
  });

  it('fix r4: a five-minute live turn under a two-minute policy is never stopped', async () => {
    // A channel reconnect replay-ACKs the prompt (the outbox looks delivered,
    // so no prompt is pending) while the ACP turn is still running. The only
    // turn evidence is the lifecycle marker: the working word is five
    // minutes old under a two-minute chat policy, and the stop must never
    // fire — a long turn is never stopped.
    const s = setup(
      [
        candidate({
          sessionState: 'working',
          lastActivityAt: at(5),
          hasActiveTurn: true,
          idleStopAt: at(7),
          hasUndeliveredPrompt: false,
        }),
      ],
      {
        quotas: { idleStopMinutes: 2, idleStopTerminalMinutes: 120 },
        now: at(10),
      },
    );
    for (const now of [at(10), at(20), at(120)]) {
      s.setNow(now);
      const result = await s.sweep();
      expect(result).toMatchObject({ candidates: 1, stopped: 0 });
      expect(s.intent).not.toHaveBeenCalled();
      expect(s.readHold).not.toHaveBeenCalled();
      expect(s.lastDeadline(AGENT_A)).toBeNull();
    }
  });

  it('an attach during the hold exec aborts at the guarded write (fix r1)', async () => {
    const s = setup([candidate({ idleStopAt: at(30) })], {
      attachDuringHold: true,
      // The store re-reads the attachment predicate under its lock; here the
      // fake commits only when the guard still sees no socket.
      intent: (agentId, _desired, _actor, guard) => ({
        ...committedState(agentId),
        committed: guard?.attached() !== true,
      }),
    });
    const result = await s.sweep();
    expect(s.intent).toHaveBeenCalledTimes(1);
    const guard = s.intent.mock.calls[0]?.[3] as IdleStopGuard;
    expect(guard.attached()).toBe(true);
    expect(s.audit).not.toHaveBeenCalled();
    expect(result).toMatchObject({ candidates: 1, stopped: 0, waiting: 0, failed: 0 });
  });

  it('fix r7: a terminal that detaches during the hold exec delays the stop a period', async () => {
    // An arrived deadline with no attached socket at the sweep's read, then a
    // brief terminal opens and drops while the hold exec runs: the socket
    // count is zero again, so only the detach stamp shows the visit. The
    // guard reads the stamp under its lock and aborts the write.
    const s = setup([candidate({ idleStopAt: at(30) })], {
      detachDuringHold: at(30.5),
      // The store's guard predicate, mirrored: commit only when no socket is
      // attached AND no detach is newer than the idle-since stamp.
      intent: (agentId, _desired, _actor, guard) => {
        const detachedAt = guard?.lastDetachedAt();
        const freshDetach =
          guard !== undefined &&
          detachedAt !== undefined &&
          detachedAt.getTime() > guard.idleSince.getTime();
        return {
          ...committedState(agentId),
          committed: guard?.attached() !== true && !freshDetach,
        };
      },
    });
    const blocked = await s.sweep();
    expect(s.intent).toHaveBeenCalledTimes(1);
    expect(blocked).toMatchObject({ candidates: 1, stopped: 0, failed: 0 });
    expect(s.audit).not.toHaveBeenCalled();
    // Nothing committed: the arrived deadline stays visible for the UI.
    expect(s.lastDeadline(AGENT_A)).toEqual(at(30));

    // The next sweep starts the period at the detach: a full period out.
    s.setNow(at(31));
    await s.sweep();
    expect(s.lastDeadline(AGENT_A)).toEqual(at(60.5));

    // Silence since: the republished deadline arrives and the stop commits.
    s.setNow(at(60.5));
    const stopped = await s.sweep();
    expect(stopped.stopped).toBe(1);
    expect(s.audit).toHaveBeenCalledTimes(1);
  });

  it('fix r7: a detach older than the idle-since stamp still stops', async () => {
    const s = setup([candidate({ idleStopAt: at(30) })], { lastDetach: at(-5) });
    const result = await s.sweep();
    expect(result).toMatchObject({ candidates: 1, stopped: 1 });
    expect(s.audit).toHaveBeenCalledTimes(1);
  });

  it('a second sweep whose guarded write did not commit audits nothing', async () => {
    let commits = true;
    const s = setup([candidate({ idleStopAt: at(30) })], {
      intent: (agentId) =>
        commits ? committedState(agentId) : { ...committedState(agentId), committed: false },
    });
    await s.sweep();
    commits = false;
    await s.sweep();
    expect(s.intent).toHaveBeenCalledTimes(2);
    expect(s.audit).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['terminal socket attached', candidate({ idleStopAt: at(30) }), { attached: true }],
    ['pending permission', candidate({ idleStopAt: at(30), hasPendingPermission: true }), {}],
    ['undelivered prompt', candidate({ idleStopAt: at(30), hasUndeliveredPrompt: true }), {}],
    ['active turn in another session', candidate({ idleStopAt: at(30), hasActiveTurn: true }), {}],
  ] as const)(
    'the exclude condition %s writes no intent and clears the deadline',
    async (_n, c, o) => {
      const s = setup([c], o);
      const result = await s.sweep();
      expect(s.intent).not.toHaveBeenCalled();
      expect(s.audit).not.toHaveBeenCalled();
      expect(s.deadlineWrites).toEqual([{ agentId: AGENT_A, at: null }]);
      expect(result.cleared).toBe(1);
    },
  );

  it('a working word clears a stale deadline', async () => {
    const s = setup([
      candidate({ sessionState: 'working', lastActivityAt: at(31), idleStopAt: at(30) }),
    ]);
    await s.sweep();
    expect(s.intent).not.toHaveBeenCalled();
    expect(s.deadlineWrites).toEqual([{ agentId: AGENT_A, at: null }]);
  });

  it('holds: an active hold suppresses the stop and publishes its expiry', async () => {
    const s = setup([candidate({ idleStopAt: at(30) })], { hold: at(35) });
    const result = await s.sweep();
    expect(s.intent).not.toHaveBeenCalled();
    expect(result.held).toBe(1);
    expect(s.lastDeadline(AGENT_A)).toEqual(at(35));
  });

  it('a hold read failure defers, warns with a code and retries next sweep', async () => {
    const s = setup([candidate({ idleStopAt: at(30) })], { hold: new Error('gateway down') });
    await s.sweep();
    await s.sweep();
    expect(s.intent).not.toHaveBeenCalled();
    expect(s.readHold).toHaveBeenCalledTimes(2);
    expect(s.warn).toHaveBeenCalledWith(
      expect.stringContaining('idle hold read failed (unexpected_error)'),
      { agentId: AGENT_A },
    );
  });

  it('an expired/absent hold stops normally', async () => {
    const s = setup([candidate({ idleStopAt: at(30) })]);
    await s.sweep();
    expect(s.intent).toHaveBeenCalledTimes(1);
  });

  it('terminal-only agents use the terminal period, not the chat one', async () => {
    const notDue = setup([candidate({ harness: 'qcbox' })], {
      idleClass: () => 'terminal',
      quotas: { idleStopMinutes: 30, idleStopTerminalMinutes: 120 },
      now: new Date(at(120).getTime() - 1),
    });
    await notDue.sweep();
    expect(notDue.intent).not.toHaveBeenCalled();
    expect(notDue.lastDeadline(AGENT_A)).toEqual(at(120));

    const due = setup([candidate({ harness: 'qcbox', idleStopAt: at(120) })], {
      idleClass: () => 'terminal',
      quotas: { idleStopMinutes: 30, idleStopTerminalMinutes: 120 },
      now: at(120),
    });
    await due.sweep();
    expect(due.intent).toHaveBeenCalledTimes(1);
  });

  it('web-only agents never stop and never read the hold', async () => {
    const s = setup([candidate()], { idleClass: () => 'web', now: at(10 * 120) });
    const result = await s.sweep();
    expect(s.intent).not.toHaveBeenCalled();
    expect(s.readHold).not.toHaveBeenCalled();
    expect(result.cleared).toBe(1);
  });

  it('an admin period of 0 disables the class: no stop, no hold read', async () => {
    const s = setup([candidate()], { quotas: { idleStopMinutes: 0, idleStopTerminalMinutes: 0 } });
    const result = await s.sweep();
    expect(s.intent).not.toHaveBeenCalled();
    expect(s.readHold).not.toHaveBeenCalled();
    expect(result.cleared).toBe(1);
  });

  it('publishes the warning deadline and does not churn an unchanged one', async () => {
    const s = setup([candidate({ idleStopAt: at(30) })], { now: T });
    await s.sweep();
    expect(s.deadlineWrites).toEqual([]);
    const fresh = setup([candidate()], { now: T });
    await fresh.sweep();
    expect(fresh.deadlineWrites).toEqual([{ agentId: AGENT_A, at: at(30) }]);
    await fresh.sweep();
    expect(fresh.deadlineWrites).toHaveLength(1);
    expect(fresh.lastDeadline(AGENT_A)).toEqual(at(30));
  });

  it('a keep-running switch publishes its expiry instead of the period deadline', async () => {
    const s = setup([candidate({ keepRunningUntil: at(40) })]);
    const result = await s.sweep();
    expect(s.intent).not.toHaveBeenCalled();
    expect(result.waiting).toBe(1);
    expect(s.lastDeadline(AGENT_A)).toEqual(at(40));
  });

  it('the last terminal detach pushes the deadline past the activity stamp', async () => {
    const s = setup([candidate()], { lastDetach: at(10), now: at(20) });
    await s.sweep();
    expect(s.lastDeadline(AGENT_A)).toEqual(at(40));
  });

  it('a catalog read failure skips one agent and evaluates the rest', async () => {
    const s = setup(
      [candidate({ idleStopAt: at(30) }), candidate({ agentId: AGENT_B, harness: 'qcbox' })],
      {
        idleClass: (harness) => {
          if (harness === 'qcbox') {
            throw new Error('catalog down');
          }
          return 'chat';
        },
      },
    );
    const result = await s.sweep();
    expect(result.failed).toBe(1);
    expect(result.stopped).toBe(1);
    expect(s.audit).toHaveBeenCalledTimes(1);
    expect(s.audit).toHaveBeenCalledWith({ agentId: AGENT_A, status: 'stopping' as AgentStatus });
  });

  it('a vanished row counts failed and writes nothing', async () => {
    const s = setup([candidate({ idleStopAt: at(30) })], { intent: () => undefined });
    const result = await s.sweep();
    expect(result.failed).toBe(1);
    expect(s.audit).not.toHaveBeenCalled();
  });

  it('fix r2: a never-used chat agent warns at its start and stops at the period', async () => {
    const s = setup([candidate({ sessionState: null, lastActivityAt: null, runningSince: T })], {
      now: at(29),
    });
    await s.sweep();
    expect(s.intent).not.toHaveBeenCalled();
    expect(s.lastDeadline(AGENT_A)).toEqual(at(30));

    s.setNow(at(30));
    const result = await s.sweep();
    expect(result.stopped).toBe(1);
    expect(s.intent).toHaveBeenCalledTimes(1);
    const guard = s.intent.mock.calls[0]?.[3] as IdleStopGuard;
    expect(guard.idleSince).toEqual(T);
  });

  it('fix r2: an active turn in another session blocks the stop after a reconnect', async () => {
    // Session B last reported idle at at(5); session A's turn is still
    // running (its prompt was ACKed by the resumed channel, so the outbox
    // looks delivered).
    const active = candidate({
      sessionState: 'idle',
      lastActivityAt: at(5),
      hasActiveTurn: true,
      idleStopAt: at(35),
    });
    const s = setup([active], { now: at(40) });
    const blocked = await s.sweep();
    expect(s.intent).not.toHaveBeenCalled();
    expect(blocked.cleared).toBe(1);
    expect(s.lastDeadline(AGENT_A)).toBeNull();

    // All sessions idle: the decision is due, but a fresh warning comes
    // first (fix r2), then the stop.
    active.hasActiveTurn = false;
    await s.sweep();
    expect(s.intent).not.toHaveBeenCalled();
    const grace = new Date(at(40).getTime() + IDLE_WARNING_GRACE_MS);
    expect(s.lastDeadline(AGENT_A)).toEqual(grace);
    s.setNow(grace);
    const stopped = await s.sweep();
    expect(stopped.stopped).toBe(1);
    expect(s.intent).toHaveBeenCalledTimes(1);
  });

  it('fix r2: a terminal+web harness provisioned web-only never stops', async () => {
    const s = setup(
      [candidate({ harness: 'qcbox', provisionedInterfaces: ['web'], idleStopAt: at(30) })],
      { idleClass: () => 'terminal', now: at(10 * 120) },
    );
    const result = await s.sweep();
    expect(s.intent).not.toHaveBeenCalled();
    expect(s.readHold).not.toHaveBeenCalled();
    expect(result.cleared).toBe(1);
    expect(s.lastDeadline(AGENT_A)).toBeNull();
  });

  it('fix r2: a period shortened while idle publishes a deadline and defers', async () => {
    // Automatic stop was disabled, then a 2-minute chat period is enabled on
    // an agent idle for ten minutes: no deadline was ever published.
    const s = setup([candidate()], {
      quotas: { idleStopMinutes: 2, idleStopTerminalMinutes: 120 },
      now: at(10),
    });
    const first = await s.sweep();
    expect(s.intent).not.toHaveBeenCalled();
    expect(first.waiting).toBe(1);
    const grace = new Date(at(10).getTime() + IDLE_WARNING_GRACE_MS);
    expect(s.deadlineWrites).toEqual([{ agentId: AGENT_A, at: grace }]);

    // Inside the grace: still no stop, and the deadline does not churn.
    s.setNow(new Date(grace.getTime() - RECONCILE_IDLE_INTERVAL_MS));
    await s.sweep();
    expect(s.intent).not.toHaveBeenCalled();
    expect(s.deadlineWrites).toHaveLength(1);

    // At the published deadline: the warning arrived, the stop commits.
    s.setNow(grace);
    const last = await s.sweep();
    expect(last.stopped).toBe(1);
    expect(s.intent).toHaveBeenCalledTimes(1);
  });

  it('fix r2: a far-out published deadline is shortened to the grace', async () => {
    // A 30-minute period's deadline was published; the period is now 2 min
    // and already due. Stopping before the visible deadline would be
    // silent, so the deadline moves to now + grace.
    const s = setup([candidate({ idleStopAt: at(30) })], {
      quotas: { idleStopMinutes: 2, idleStopTerminalMinutes: 120 },
      now: at(10),
    });
    await s.sweep();
    expect(s.intent).not.toHaveBeenCalled();
    expect(s.lastDeadline(AGENT_A)).toEqual(new Date(at(10).getTime() + IDLE_WARNING_GRACE_MS));
  });
});
