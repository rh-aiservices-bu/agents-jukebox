// #201 — the OSC 7501 parser fixtures and the read-time resolver's
// lifetime table. The parser is the ONE frame decoder (agents/presence/
// parser.ts); every spec § Syntax rule has a named `it`.
import { describe, expect, it } from 'vitest';
import {
  APP_MAX,
  extractFrames,
  KEY_MAX,
  MSG_MAX_DECODED,
  REPORT_MAX_BYTES,
  TITLE_MAX_DECODED,
} from '../agents/presence/parser.js';
import { resolvePresence } from '../agents/presence/resolve.js';
import type { AgentStatusRow } from '../db/stores/agent-status-store.js';

const ESC = 0x1b;
const ST = Buffer.from([ESC, 0x5c]); // ESC \
const BEL = Buffer.from([0x07]);
const ESCB = Buffer.from([ESC]);

function frame(payload: string, terminator: Buffer = ST): Buffer {
  return Buffer.concat([ESCB, Buffer.from(`]7501;${payload}`, 'utf8'), terminator]);
}

function b64(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64');
}

describe('extractFrames — framing', () => {
  it('parses a valid root report', () => {
    const buf = frame('state=working:app=omp');
    const { reports, consumed } = extractFrames(buf);
    expect(reports).toEqual([{ state: 'working', app: 'omp', probe: false }]);
    expect(consumed).toBe(buf.length);
  });

  it('accepts BEL as a terminator', () => {
    const { reports, consumed } = extractFrames(frame('state=done', BEL));
    expect(reports).toEqual([{ state: 'done', probe: false }]);
    expect(consumed).toBe(frame('state=done', BEL).length);
  });

  it('carries an incomplete tail unconsumed and completes it on the next call', () => {
    // The collector re-reads from the stored OFFSET: the second call gets
    // the full bytes from 0 again (nothing was consumed from an
    // unterminated frame). Cut mid-payload, feed again whole.
    const full = frame('state=working:progress=40');
    const splitAt = 12; // inside the payload, after ']7501;state'
    const first = extractFrames(full.subarray(0, splitAt));
    expect(first.reports).toEqual([]);
    expect(first.consumed).toBe(0);
    // The tap file grows; the next poll re-reads from offset 0 (nothing
    // consumed) and now sees the complete frame.
    const grown = Buffer.concat([full, frame('state=idle')]);
    const second = extractFrames(grown);
    expect(second.reports).toEqual([
      { state: 'working', progress: 40, probe: false },
      { state: 'idle', probe: false },
    ]);
    expect(second.consumed).toBe(grown.length);
  });

  it('reports offset math across two calls with a shared buffer prefix', () => {
    const a = frame('state=idle');
    const b = frame('state=working');
    const all = Buffer.concat([a, b]);
    const first = extractFrames(all.subarray(0, a.length));
    const second = extractFrames(all.subarray(first.consumed));
    expect(first.reports).toEqual([{ state: 'idle', probe: false }]);
    expect(second.reports).toEqual([{ state: 'working', probe: false }]);
    expect(first.consumed + second.consumed).toBe(all.length);
  });

  it('skips OSC 133, OSC 0 and plain bytes past (Decision #9)', () => {
    const noise = Buffer.from('plain output bytes', 'utf8');
    const osc133 = Buffer.concat([ESCB, Buffer.from(']133;A', 'utf8'), ST]);
    const osc0 = Buffer.concat([ESCB, Buffer.from(']0;title', 'utf8'), BEL]);
    const good = frame('state=idle');
    const all = Buffer.concat([noise, osc133, osc0, good]);
    const { reports, consumed } = extractFrames(all);
    expect(reports).toEqual([{ state: 'idle', probe: false }]);
    expect(consumed).toBe(all.length);
  });

  it('keeps the tail when the buffer ends inside a later frame header', () => {
    const a = frame('state=idle');
    const partial = Buffer.concat([ESCB, Buffer.from(']7501;state=', 'utf8')]);
    const { reports, consumed } = extractFrames(Buffer.concat([a, partial]));
    expect(reports).toEqual([{ state: 'idle', probe: false }]);
    expect(consumed).toBe(a.length);
  });
});

describe('extractFrames — pair grammar', () => {
  it('skips a malformed pair and keeps the report (the one per-pair exception)', () => {
    const { reports } = extractFrames(frame('state=working:noequals:app=omp'));
    expect(reports).toEqual([{ state: 'working', app: 'omp', probe: false }]);
  });

  it('ignores unknown keys', () => {
    const { reports } = extractFrames(frame('state=idle:future=whatever'));
    expect(reports).toEqual([{ state: 'idle', probe: false }]);
  });

  it('last-wins on a repeated key', () => {
    const { reports } = extractFrames(frame('state=idle:state=working'));
    expect(reports).toEqual([{ state: 'working', probe: false }]);
  });

  it('ignores a report with an unknown state', () => {
    const { reports } = extractFrames(frame('state=napping'));
    expect(reports).toEqual([]);
  });

  it('ignores a report with no state pair', () => {
    const { reports } = extractFrames(frame('app=omp'));
    expect(reports).toEqual([]);
  });

  it('parses and ignores a child record (id= present, Decision #1)', () => {
    const { reports } = extractFrames(frame('id=child-1:state=working'));
    expect(reports).toEqual([]);
  });

  it('clear resets regardless of other pairs (Decision #10)', () => {
    // Short-circuit BEFORE kind/progress/msg validation: even an invalid
    // pair alongside the clear still clears.
    expect(extractFrames(frame('state=clear:app=omp')).reports).toEqual([
      { state: 'clear', probe: false },
    ]);
    expect(extractFrames(frame('state=clear:kind=permission:progress=50')).reports).toEqual([
      { state: 'clear', probe: false },
    ]);
    expect(extractFrames(frame('state=clear:msg=!!!bad-base64')).reports).toEqual([
      { state: 'clear', probe: false },
    ]);
    expect(extractFrames(frame('state=clear:title=!!!bad')).reports).toEqual([
      { state: 'clear', probe: false },
    ]);
  });

  it('retains a trailing ESC for the next poll (frame split at the ESC boundary)', () => {
    const first = extractFrames(Buffer.from('prefix\x1b'));
    expect(first.consumed).toBe('prefix'.length); // ESC kept
    // The collector re-reads from the retained offset: the ESC comes
    // back with the rest of the frame on the next poll.
    const second = extractFrames(Buffer.from('\x1b]7501;state=working\x07'));
    expect(second.reports).toEqual([{ state: 'working', probe: false }]);
  });

  it('retains a trailing `ESC ]` for the next poll', () => {
    const first = extractFrames(Buffer.from('\x1b]'));
    expect(first.consumed).toBe(0);
    const second = extractFrames(Buffer.from('\x1b]7501;state=idle\x07'));
    expect(second.reports).toEqual([{ state: 'idle', probe: false }]);
  });

  it('an over-long OSC digit run is noise and never pins consumed', () => {
    const { reports, consumed } = extractFrames(Buffer.from('\x1b]1234567890'));
    expect(reports).toEqual([]);
    expect(consumed).toBeGreaterThan(0); // the ESC is skipped, the run is eaten
  });

  it('flags the probe form (7501;?)', () => {
    const { reports } = extractFrames(frame('?'));
    expect(reports).toEqual([{ probe: true, state: 'clear' }]);
  });
});

describe('extractFrames — caps and validation', () => {
  it('discards a whole report over REPORT_MAX_BYTES', () => {
    const payload = `state=working:app=${'x'.repeat(REPORT_MAX_BYTES)}`;
    const buf = frame(payload);
    const { reports } = extractFrames(buf);
    expect(reports).toEqual([]);
  });

  it('discards a report with a key over KEY_MAX', () => {
    const { reports } = extractFrames(frame(`state=idle:${'k'.repeat(KEY_MAX + 1)}=v`));
    expect(reports).toEqual([]);
  });

  it('discards invalid base64 in msg', () => {
    const { reports } = extractFrames(frame('state=blocked:kind=permission:msg=!!!not-base64'));
    expect(reports).toEqual([]);
  });

  it('discards a decoded msg over MSG_MAX_DECODED', () => {
    const tooLong = b64('m'.repeat(MSG_MAX_DECODED + 1));
    const { reports } = extractFrames(frame(`state=blocked:kind=question:msg=${tooLong}`));
    expect(reports).toEqual([]);
  });

  it('discards a decoded msg with a control character', () => {
    const { reports } = extractFrames(frame(`state=blocked:kind=auth:msg=${b64('a\nb')}`));
    expect(reports).toEqual([]);
  });

  it('discards a decoded title with a C1 control character (the parser is stricter than the shared helper)', () => {
    // NEL (U+0085) is C1: the shared C0+DEL `hasControlChar` accepts it, the
    // parser's own predicate must not — a decoded OSC 7501 frame is a
    // display surface (#185).
    const { reports } = extractFrames(frame(`state=idle:title=${b64('a\u0085b')}`));
    expect(reports).toEqual([]);
  });

  it('discards a decoded title over TITLE_MAX_DECODED', () => {
    const { reports } = extractFrames(
      frame(`state=idle:title=${b64('t'.repeat(TITLE_MAX_DECODED + 1))}`),
    );
    expect(reports).toEqual([]);
  });

  it('discards an app over APP_MAX', () => {
    const { reports } = extractFrames(frame(`state=idle:app=${'a'.repeat(APP_MAX + 1)}`));
    expect(reports).toEqual([]);
  });

  it('discards kind without state=blocked', () => {
    const { reports } = extractFrames(frame(`state=working:kind=permission:msg=${b64('ok')}`));
    expect(reports).toEqual([]);
  });

  it('discards an unknown kind word', () => {
    const { reports } = extractFrames(frame('state=blocked:kind=other'));
    expect(reports).toEqual([]);
  });

  it('keeps blocked kind=permission + msg (base64)', () => {
    const { reports } = extractFrames(
      frame(`state=blocked:kind=permission:msg=${b64('Allow /usr/bin/curl?')}:app=omp`),
    );
    expect(reports).toEqual([
      {
        state: 'blocked',
        kind: 'permission',
        msg: 'Allow /usr/bin/curl?',
        app: 'omp',
        probe: false,
      },
    ]);
  });

  it('keeps the V3-verbatim kind=question payload shape', () => {
    // V3 observed: blocked + kind=question + base64 msg, root record, app=omp.
    const { reports } = extractFrames(
      frame(`state=blocked:kind=question:msg=${b64('Which fix should I apply?')}:app=omp`),
    );
    expect(reports).toEqual([
      {
        state: 'blocked',
        kind: 'question',
        msg: 'Which fix should I apply?',
        app: 'omp',
        probe: false,
      },
    ]);
  });

  it('discards progress outside working/blocked', () => {
    const { reports } = extractFrames(frame('state=done:progress=50'));
    expect(reports).toEqual([]);
  });

  it('discards progress out of 0-100', () => {
    const { reports } = extractFrames(frame('state=working:progress=101'));
    expect(reports).toEqual([]);
  });

  it('keeps progress with working and blocked', () => {
    for (const state of ['working', 'blocked'] as const) {
      const { reports } = extractFrames(frame(`state=${state}:progress=42`));
      expect(reports).toEqual([{ state, progress: 42, probe: false }]);
    }
  });

  it('app caps at exactly APP_MAX', () => {
    const { reports } = extractFrames(frame(`state=idle:app=${'a'.repeat(APP_MAX)}`));
    expect(reports).toEqual([{ state: 'idle', app: 'a'.repeat(APP_MAX), probe: false }]);
  });
});

// --- resolver: the lifetime table (spec-exact) ------------------------------

function row(partial: Partial<AgentStatusRow>): AgentStatusRow {
  return {
    agentId: `${'a'.repeat(8)}-1111-1111-1111-111111111111`,
    reportedState: null,
    reportedKind: null,
    reportedMsg: null,
    reportedProgress: null,
    reportedApp: null,
    reportedAt: null,
    manifestState: null,
    manifestAt: null,
    sessionState: null,
    sessionKind: null,
    lastActivityAt: null,
    seenAt: null,
    ...partial,
  };
}

const NOW = new Date('2026-11-08T12:00:00.000Z');
const FRESH = new Date(NOW.getTime() - 1000).toISOString();
const OLD = new Date(NOW.getTime() - 60_000).toISOString();
const MID = new Date(NOW.getTime() - 30_000).toISOString();

describe('resolvePresence — lifetimes', () => {
  const VOLATILE_MS = 15_000; // 3 × 5000

  it('returns null for a non-running pod (read-time clear)', () => {
    expect(
      resolvePresence(
        row({ reportedState: 'working', reportedAt: FRESH }),
        'off',
        NOW,
        VOLATILE_MS,
      ),
    ).toBeNull();
    expect(
      resolvePresence(
        row({ reportedState: 'done', reportedAt: FRESH }),
        'starting',
        NOW,
        VOLATILE_MS,
      ),
    ).toBeNull();
    expect(
      resolvePresence(
        row({ reportedState: 'error', reportedAt: FRESH }),
        'error',
        NOW,
        VOLATILE_MS,
      ),
    ).toBeNull();
  });

  it('returns null for no row and for an empty row', () => {
    expect(resolvePresence(undefined, 'running', NOW, VOLATILE_MS)).toBeNull();
    expect(resolvePresence(row({}), 'running', NOW, VOLATILE_MS)).toBeNull();
  });

  it('working/blocked die on session-end clear (reportedState NULL after clear)', () => {
    // The collector's session-end path calls clearReportedTier, so the row
    // reads reported_state NULL — the resolver sees no reported tier.
    expect(
      resolvePresence(row({ reportedState: null, reportedAt: null }), 'running', NOW, VOLATILE_MS),
    ).toBeNull();
  });

  it('working/blocked die on a new report (state word replaced, stamp moves)', () => {
    expect(
      resolvePresence(
        row({ reportedState: 'done', reportedAt: FRESH }),
        'running',
        NOW,
        VOLATILE_MS,
      ),
    ).toMatchObject({ state: 'done' });
  });

  it('done/error survive exit and are never aged (stale window passes)', () => {
    for (const state of ['done', 'error'] as const) {
      const p = resolvePresence(
        row({ reportedState: state, reportedAt: OLD }),
        'running',
        NOW,
        VOLATILE_MS,
      );
      expect(p).toMatchObject({ state, lastActivityAt: OLD });
      expect(p?.stale).toBeUndefined();
    }
  });

  it('idle ages with the volatile window (stale ⇒ null per the plan)', () => {
    expect(
      resolvePresence(row({ reportedState: 'idle', reportedAt: OLD }), 'running', NOW, VOLATILE_MS),
    ).toBeNull();
    expect(
      resolvePresence(
        row({ reportedState: 'idle', reportedAt: FRESH }),
        'running',
        NOW,
        VOLATILE_MS,
      ),
    ).toMatchObject({ state: 'idle' });
  });

  it('working/blocked resolve to null past the window (unknown, not falsely working)', () => {
    const p = resolvePresence(
      row({ reportedState: 'working', reportedAt: OLD, reportedProgress: 10 }),
      'running',
      NOW,
      VOLATILE_MS,
    );
    expect(p).toBeNull();
  });

  it('builds the wire shape: kind/msg/progress ride, app does not, stale only when true', () => {
    const p = resolvePresence(
      row({
        reportedState: 'blocked',
        reportedKind: 'permission',
        reportedMsg: 'Allow?',
        reportedProgress: null,
        reportedApp: 'omp',
        reportedAt: FRESH,
        lastActivityAt: FRESH,
      }),
      'running',
      NOW,
      VOLATILE_MS,
    );
    expect(p).toEqual({
      state: 'blocked',
      kind: 'permission',
      msg: 'Allow?',
      lastActivityAt: FRESH,
    });
    expect(JSON.stringify(p)).not.toContain('omp');
  });

  // #204 (12.5) — the wire stamp is the STATE-WORD-CHANGE stamp
  // (`last_activity_at`), not the tier's report time: a row whose stamp
  // is old while the report is fresh (same word re-reported) surfaces
  // the stamp on both tiers. Volatile AGING stays keyed on the report
  // time — the stamp says how long the state has HELD, the window
  // measures report freshness.
  it('surfaces the last_activity_at STAMP as lastActivityAt on both tiers (a fresh report does not refresh the age)', () => {
    const stamped = row({
      reportedState: 'working',
      reportedAt: FRESH, // the report keeps arriving (aging input)
      lastActivityAt: OLD, // the state word has not changed for 60 s
    });
    expect(resolvePresence(stamped, 'running', NOW, VOLATILE_MS)).toMatchObject({
      state: 'working',
      lastActivityAt: OLD, // the stamp, NOT reportedAt
    });
    const manifestStamped = row({
      reportedState: null, // reported tier absent → manifest tier
      manifestState: 'working',
      manifestAt: FRESH, // the manifest verdict is fresh (aging input)
      lastActivityAt: OLD, // the manifest word has not changed for 60 s
    });
    expect(resolvePresence(manifestStamped, 'running', NOW, VOLATILE_MS)).toMatchObject({
      state: 'working',
      lastActivityAt: OLD, // the stamp, NOT manifestAt
    });
  });

  it("surfaces the MANIFEST tier's own entry time after a tier hand-off (never the always-fresh report time)", () => {
    // Review r2's live failure scenario: reported `working` stamped t0 →
    // collector dies → manifest sweep writes `idle` at t−30s. The r2
    // writer stamps the word change, so the row's shared stamp IS the
    // manifest verdict's entry time (MID) while every sweep keeps
    // refreshing `manifestAt` (FRESH). The pre-r2 shapes were the leak
    // (the dead reported stamp OLD surfaced) or the always-fresh
    // manifestAt fallback ("just now" forever) — MID discriminates
    // against both.
    const handed = row({
      reportedState: 'working', // stale (60 s > the 15 s window)
      reportedAt: OLD,
      lastActivityAt: MID, // the manifest word's OWN entry time (r2 writer)
      manifestState: 'idle', // the manifest word changed at t−30s
      manifestAt: FRESH, // the sweep refreshed the report time after
    });
    expect(resolvePresence(handed, 'running', NOW, VOLATILE_MS)).toMatchObject({
      state: 'idle',
      lastActivityAt: MID, // the stamp — NOT manifestAt's FRESH
    });
  });

  it('falls back to the tier report time when the stamp is NULL (rows predating a stamp)', () => {
    // Pre-12.2 rows carry no stamp: the projection falls back to the
    // tier's report time (never `now`). A `clear` cannot reach this
    // path — it keeps the stamp and nulls the report time, and the
    // reported tier then resolves null anyway (no report = no state).
    const reportedFallback = row({
      reportedState: 'done', // non-volatile: no aging gate
      reportedAt: OLD,
      lastActivityAt: null,
    });
    expect(resolvePresence(reportedFallback, 'running', NOW, VOLATILE_MS)).toMatchObject({
      state: 'done',
      lastActivityAt: OLD, // reportedAt, the pre-stamp fallback
    });
    const manifestFallback = row({
      reportedState: null, // reported tier absent → manifest tier
      manifestState: 'idle', // volatile, so it must be inside the window to surface
      manifestAt: FRESH,
      lastActivityAt: null,
    });
    expect(resolvePresence(manifestFallback, 'running', NOW, VOLATILE_MS)).toMatchObject({
      state: 'idle',
      lastActivityAt: FRESH, // manifestAt, the pre-stamp fallback
    });
  });

  it('ages volatile states on the REPORT time even when the stamp is fresh (the stamp never keeps a dead report alive)', () => {
    // A working state that stopped reporting: reported_at is 60 s past
    // the window, but the stamp (entered moments ago) is fresh — the
    // report is dead and must age to null regardless of the stamp.
    expect(
      resolvePresence(
        row({ reportedState: 'working', reportedAt: OLD, lastActivityAt: FRESH }),
        'running',
        NOW,
        VOLATILE_MS,
      ),
    ).toBeNull();
    expect(
      resolvePresence(
        row({ reportedState: 'idle', reportedAt: OLD, lastActivityAt: FRESH }),
        'running',
        NOW,
        VOLATILE_MS,
      ),
    ).toBeNull();
  });

  it('fresh reported tier wins over the manifest tier; the manifest tier ages at the volatile window (r1 MED-2)', () => {
    const both = row({
      reportedState: 'idle',
      reportedAt: FRESH,
      manifestState: 'working',
      manifestAt: OLD,
    });
    expect(resolvePresence(both, 'running', NOW, VOLATILE_MS)).toMatchObject({ state: 'idle' });
    // A FRESH manifest verdict still falls through a stale report.
    const staleReported = row({
      reportedState: 'idle',
      reportedAt: OLD,
      manifestState: 'working',
      manifestAt: FRESH,
    });
    expect(resolvePresence(staleReported, 'running', NOW, VOLATILE_MS)).toMatchObject({
      state: 'working',
    });
    // An AGED manifest verdict resolves to null — "unknown, not falsely
    // working": the screen that produced it is gone (harness exited /
    // dialog dismissed) and only the session-end clear is faster.
    const agedManifest = row({
      reportedState: 'idle',
      reportedAt: OLD,
      manifestState: 'working',
      manifestAt: OLD,
    });
    expect(resolvePresence(agedManifest, 'running', NOW, VOLATILE_MS)).toBeNull();
    const noManifest = row({ reportedState: 'idle', reportedAt: OLD });
    expect(resolvePresence(noManifest, 'running', NOW, VOLATILE_MS)).toBeNull();
  });

  it('EVERY manifest state ages — the heuristic done/error included (#229) — and a null manifestAt never resurrects', () => {
    for (const state of ['idle', 'working', 'blocked', 'done', 'error'] as const) {
      expect(
        resolvePresence(
          row({ manifestState: state, manifestAt: FRESH }),
          'running',
          NOW,
          VOLATILE_MS,
        ),
      ).toMatchObject({ state });
      expect(
        resolvePresence(
          row({ manifestState: state, manifestAt: OLD }),
          'running',
          NOW,
          VOLATILE_MS,
        ),
      ).toBeNull();
    }
    // A manifest row with a null timestamp (stub-written) has no
    // evidence instant — never wire-worthy.
    expect(
      resolvePresence(
        row({ manifestState: 'working', manifestAt: null }),
        'running',
        NOW,
        VOLATILE_MS,
      ),
    ).toBeNull();
  });

  it('stale report with null reportedAt resolves to null, not fresh', () => {
    const p = resolvePresence(
      row({ reportedState: 'working', reportedAt: null }),
      'running',
      NOW,
      VOLATILE_MS,
    );
    expect(p).toBeNull();
  });

  it("manifest 'unknown' (013 CHECK, not in the wire union) resolves to null", () => {
    expect(
      resolvePresence(
        row({ manifestState: 'unknown', manifestAt: FRESH }),
        'running',
        NOW,
        VOLATILE_MS,
      ),
    ).toBeNull();
    // Stale reported + unknown manifest must resurrect NOTHING.
    expect(
      resolvePresence(
        row({
          reportedState: 'working',
          reportedAt: OLD,
          manifestState: 'unknown',
          manifestAt: FRESH,
        }),
        'running',
        NOW,
        VOLATILE_MS,
      ),
    ).toBeNull();
  });
});

describe('resolvePresence — the session tier (#361)', () => {
  const VOLATILE_MS = 15_000;

  it('outranks a fresh reported tier and keeps the derived permission kind', () => {
    expect(
      resolvePresence(
        row({
          reportedState: 'done',
          reportedAt: FRESH,
          sessionState: 'blocked',
          sessionKind: 'permission',
        }),
        'running',
        NOW,
        VOLATILE_MS,
      ),
    ).toEqual({ state: 'blocked', kind: 'permission', lastActivityAt: NOW.toISOString() });
  });

  it('is not aged: an old last activity still wins (a long turn or hold is not idle)', () => {
    expect(
      resolvePresence(
        row({
          reportedState: 'idle',
          reportedAt: FRESH,
          sessionState: 'working',
          lastActivityAt: OLD,
        }),
        'running',
        NOW,
        VOLATILE_MS,
      ),
    ).toEqual({ state: 'working', lastActivityAt: OLD });
  });

  it('falls through to the reported tier when the session tier is cleared', () => {
    expect(
      resolvePresence(
        row({ reportedState: 'working', reportedAt: FRESH, sessionState: null, sessionKind: null }),
        'running',
        NOW,
        VOLATILE_MS,
      ),
    ).toEqual({ state: 'working', lastActivityAt: FRESH });
  });

  it('carries no kind for a blocked state that is not a permission hold', () => {
    expect(
      resolvePresence(
        row({ sessionState: 'blocked', sessionKind: null }),
        'running',
        NOW,
        VOLATILE_MS,
      ),
    ).toEqual({ state: 'blocked', lastActivityAt: NOW.toISOString() });
  });
});

describe('guardrail fixtures (r2): READ_MAX vs REPORT_MAX', () => {
  it('an 8 KiB window holding one complete frame parses it (8192 > 4112)', () => {
    // One real frame inside an 8192-byte window (padded with noise).
    const good = frame('state=working');
    const pad = Buffer.alloc(8192 - good.length, 0x61);
    const { reports, consumed } = extractFrames(Buffer.concat([good, pad]));
    expect(reports).toEqual([{ state: 'working', probe: false }]);
    // The frame parses; the trailing 'a' noise is consumed past too.
    expect(consumed).toBe(8192);
  });

  it('a 5000-byte unterminated frame is discarded by the growth rule, not pinned', () => {
    // > REPORT_MAX_BYTES(4096) of payload with no terminator: the scan
    // drops it once the window ends (the growth-discard path the
    // READ_MAX guardrail keeps reachable).
    const long = Buffer.concat([
      Buffer.from([ESC]),
      Buffer.from(']7501;state=working:'),
      Buffer.alloc(5000, 0x62),
    ]);
    const { reports, consumed } = extractFrames(long);
    expect(reports).toEqual([]);
    expect(consumed).toBe(long.length); // discarded whole, not retained
  });

  it('256 KiB in 100-byte increments never pins the offset', () => {
    // Simulate progressive 100-byte feeds of a >cap frame: each call
    // retains the tail (consumed stays at the last frame boundary) until
    // the growth rule discards it — never consumed == 0 forever.
    let buf = Buffer.alloc(0);
    let lastConsumed = -1;
    for (let i = 0; i < 2621; i += 1) {
      buf = Buffer.concat([buf, Buffer.alloc(100, 0x63)]);
      const { consumed } = extractFrames(
        Buffer.concat([Buffer.from([ESC]), Buffer.from(']7501;'), buf]),
      );
      if (i > 50) {
        // Once over the cap the growth-discard consumes everything.
        expect(consumed).toBeGreaterThan(0);
      }
      lastConsumed = consumed;
    }
    expect(lastConsumed).toBeGreaterThan(0);
  });
});
