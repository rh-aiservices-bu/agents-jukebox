// NDJSON journal (#352). One line per unacknowledged event, command phase or
// turn-ownership record, appended before the frame is sent so a disconnect or
// a host restart can replay it. Events are trimmed by the host's own
// `hostEventId` on `ack`, never by a console sequence number. A full journal
// pauses the child (host.ts) rather than dropping an event; a corrupt tail is
// truncated at the last complete line and counted, never treated as content.
//
// #374 fix r9 — a command is journaled twice: `started` before it runs (a
// crash after it leaves the command owed a replay, so a replayed id is
// re-executed, at-least-once) and `completed` after it returned and before
// its `command_ack` (a crash in that window replays the id and only re-acks
// it, never runs it twice). A pre-r9 record carries no phase and was written
// before execution under the old at-most-once rule; it is read as `started`,
// so the replay re-executes it rather than presuming it ran.
//
// #374 fix r6 — a turn-ownership record (`turn: { sessionId, hostId, open }`)
// is appended when a turn starts and again when it ends, and survives the
// event trim an ACK performs: the console ACKs a persisted `turn_started`, so
// an event-only journal forgets the turn the console still sees open. The
// latest record per session is the boot rule's evidence — an `open` record
// from another incarnation is dead, an `open` record of this one is live.
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import type { SessionEventDraft } from '@agents-jukebox/shared';

import { type Logger, silentLogger } from './log.js';

export const DEFAULT_JOURNAL_MAX_BYTES = 67_108_864;
const JOURNAL_VERSION = 1;

export interface JournalEventRecord {
  v: typeof JOURNAL_VERSION;
  hostEventId: string;
  sessionId: string;
  event: SessionEventDraft;
}

/** #374 fix r9 — a command's durable execution phase: `started` is written
 *  before the command runs, `completed` after it returned and before the
 *  `command_ack` that retires the console's outbox row. */
export type CommandPhase = 'started' | 'completed';

interface CommandRecord {
  v: typeof JOURNAL_VERSION;
  commandId: string;
  state: CommandPhase;
}

/** #374 fix r6 — the owning incarnation of a session's latest turn. `open`
 *  is true between `turn_started` and its `turn_ended`; `hostId` is the boot
 *  id of the incarnation that started the turn (the closing marker repeats
 *  it, so the record keeps identifying the same turn). */
export interface JournalTurnRecord {
  v: typeof JOURNAL_VERSION;
  turn: { sessionId: string; hostId: string; open: boolean };
}

type JournalRecord = JournalEventRecord | CommandRecord | JournalTurnRecord;

export interface JournalOptions {
  dir: string;
  agentId: string;
  maxBytes?: number;
  log?: Logger;
  bootId?: string;
}

/** Unique per process, so ids never repeat across a restart. */
function newBootId(): string {
  return randomBytes(8).toString('hex');
}

export class Journal {
  readonly dir: string;
  readonly path: string;
  private readonly log: Logger;
  private readonly maxBytes: number;
  private readonly bootId: string;
  private records: JournalRecord[] = [];
  private eventRecords: JournalEventRecord[] = [];
  private commandStates = new Map<string, CommandPhase>();
  private counter = 0;
  private pendingByteCount = 0;

  private constructor(dir: string, path: string, options: JournalOptions) {
    this.dir = dir;
    this.path = path;
    this.log = options.log ?? silentLogger;
    this.maxBytes = options.maxBytes ?? DEFAULT_JOURNAL_MAX_BYTES;
    this.bootId = options.bootId ?? newBootId();
    this.load();
  }

  static open(options: JournalOptions): Journal {
    mkdirSync(options.dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(options.dir, 0o700);
    } catch {
      // Best effort: an existing directory owned by another uid is still usable.
    }
    return new Journal(
      options.dir,
      join(options.dir, `journal-${options.agentId}.ndjson`),
      options,
    );
  }

  nextHostEventId(): string {
    this.counter += 1;
    return `${this.bootId}-${this.counter}`;
  }

  /** #374 fix r6 — this process's incarnation id, the turn-ownership stamp. */
  get incarnationId(): string {
    return this.bootId;
  }

  appendEvent(event: SessionEventDraft): JournalEventRecord {
    const record: JournalEventRecord = {
      v: JOURNAL_VERSION,
      hostEventId: event.hostEventId,
      sessionId: event.sessionId,
      event,
    };
    const line = `${JSON.stringify(record)}\n`;
    appendFileSync(this.path, line, { mode: 0o600 });
    this.records.push(record);
    this.eventRecords.push(record);
    this.pendingByteCount += Buffer.byteLength(line);
    return record;
  }

  /** #374 fix r9 — the provisional record, written BEFORE the command runs:
   *  a crash after it leaves the command owed a replay (at-least-once). */
  appendCommandStarted(commandId: string): void {
    this.appendCommand({ v: JOURNAL_VERSION, commandId, state: 'started' });
  }

  /** #374 fix r9 — written after the command returned and BEFORE its
   *  `command_ack`: a replay only re-acks a completed id. */
  appendCommandCompleted(commandId: string): void {
    this.appendCommand({ v: JOURNAL_VERSION, commandId, state: 'completed' });
  }

  /** The command's latest durable phase; undefined when never seen. */
  commandState(commandId: string): CommandPhase | undefined {
    return this.commandStates.get(commandId);
  }

  private appendCommand(record: CommandRecord): void {
    appendFileSync(this.path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    this.records.push(record);
    this.commandStates.set(record.commandId, record.state);
  }

  /** #374 fix r6 — appended before the turn's `turn_started` is journaled, so
   *  a crash between the two still leaves the turn owed an end (the marker's
   *  `hostId` is this incarnation). The closing record is appended after the
   *  `turn_ended` event, so a crash in between re-emits the end next boot
   *  instead of losing it. Never trimmed by an event ACK. */
  appendTurn(sessionId: string, hostId: string, open: boolean): void {
    const record: JournalTurnRecord = {
      v: JOURNAL_VERSION,
      turn: { sessionId, hostId, open },
    };
    appendFileSync(this.path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    this.records.push(record);
  }

  /** The latest turn-ownership record per session, in file order. */
  latestTurns(): ReadonlyMap<string, { hostId: string; open: boolean }> {
    const latest = new Map<string, { hostId: string; open: boolean }>();
    for (const record of this.records) {
      if ('turn' in record) {
        latest.set(record.turn.sessionId, {
          hostId: record.turn.hostId,
          open: record.turn.open,
        });
      }
    }
    return latest;
  }

  pendingEvents(sessionId?: string): readonly JournalEventRecord[] {
    return sessionId === undefined
      ? this.eventRecords
      : this.eventRecords.filter((record) => record.sessionId === sessionId);
  }

  pendingBytes(): number {
    return this.pendingByteCount;
  }

  isFull(): boolean {
    return this.pendingByteCount > this.maxBytes;
  }

  hasSpace(): boolean {
    return this.pendingByteCount < this.maxBytes;
  }

  /**
   * Drop the session's event lines up to and including `hostEventId`, in file
   * order, and rewrite the journal atomically. A target that is no longer
   * present is a no-op (an older ack racing a newer trim). Command phase
   * records and #374's turn-ownership records are never trimmed: the replay
   * rule needs them (a started id is re-executed, a completed one re-acked).
   */
  acknowledge(sessionId: string, _upTo: number, hostEventId: string): void {
    let found = false;
    let passed = false;
    const kept: JournalRecord[] = [];
    for (const record of this.records) {
      if ('commandId' in record || 'turn' in record) {
        kept.push(record);
        continue;
      }
      if (record.sessionId === sessionId) {
        if (record.hostEventId === hostEventId) {
          found = true;
          passed = true;
          continue;
        }
        if (!passed) {
          continue;
        }
      }
      kept.push(record);
    }
    if (!found) {
      return;
    }
    this.rewrite(kept);
  }

  /**
   * #362 — the console revoked this session (the owner deleted it, or a
   * connect/replay found its row gone). Drop every pending event for it so a
   * reconnect can never replay them again; command phase records stay (a
   * replay applies the r9 rule: re-execute a started id, re-ack a completed
   * one). A session with nothing pending is a no-op.
   */
  revoke(sessionId: string): void {
    const kept = this.records.filter((record) => {
      if ('commandId' in record) {
        return true;
      }
      if ('turn' in record) {
        return record.turn.sessionId !== sessionId;
      }
      return record.sessionId !== sessionId;
    });
    if (kept.length === this.records.length) {
      return;
    }
    this.rewrite(kept);
  }

  /** Test seam: the records currently on disk. */
  recordsOnDisk(): readonly JournalRecord[] {
    return this.records;
  }

  private rewrite(kept: JournalRecord[]): void {
    const body = kept.map((record) => `${JSON.stringify(record)}\n`).join('');
    const temp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(temp, body, { mode: 0o600 });
    renameSync(temp, this.path);
    this.records = kept;
    this.eventRecords = kept.filter(
      (record): record is JournalEventRecord => 'hostEventId' in record,
    );
    this.commandStates = new Map(
      kept.flatMap((record) =>
        'commandId' in record ? [[record.commandId, record.state] as const] : [],
      ),
    );
    // Only unacknowledged events count against the cap (command phases and
    // #374's turn records are never trimmed, so charging them would pause the
    // child for state that is not replayable content).
    this.pendingByteCount = this.eventRecords.reduce(
      (sum, record) => sum + Buffer.byteLength(`${JSON.stringify(record)}\n`),
      0,
    );
  }

  private load(): void {
    if (!existsSync(this.path)) {
      return;
    }
    let text = readFileSync(this.path, 'utf8');
    if (text.length > 0 && !text.endsWith('\n')) {
      // A crash mid-append leaves a partial line: truncate at the last newline.
      const lastNewline = text.lastIndexOf('\n');
      text = lastNewline === -1 ? '' : text.slice(0, lastNewline + 1);
      writeFileSync(this.path, text, { mode: 0o600 });
      this.log({ level: 'warn', code: 'journal_partial_line_truncated' });
    }
    let skipped = 0;
    for (const line of text.split('\n')) {
      if (line.length === 0) {
        continue;
      }
      const record = parseRecord(line);
      if (record === undefined) {
        skipped += 1;
        continue;
      }
      this.records.push(record);
      if ('commandId' in record) {
        this.commandStates.set(record.commandId, record.state);
      } else if ('turn' in record) {
        // #374 fix r6 — ownership records are not replayed events and never
        // count against the unacknowledged-event cap.
      } else {
        this.eventRecords.push(record);
        this.pendingByteCount += Buffer.byteLength(`${line}\n`);
      }
    }
    if (skipped > 0) {
      this.log({ level: 'warn', code: 'journal_corrupt_lines', bytes: skipped });
      // Drop the unparsable lines so the next start does not re-count them.
      this.rewrite(this.records);
    }
  }
}

function parseRecord(line: string): JournalRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (record.v !== JOURNAL_VERSION) {
    return undefined;
  }
  if (typeof record.commandId === 'string' && record.commandId.length > 0) {
    // A pre-r9 record has no phase; it was written before execution, so the
    // replay re-executes it (see the header comment).
    const state = record.state === undefined ? 'started' : record.state;
    if (state !== 'started' && state !== 'completed') {
      return undefined;
    }
    return { v: JOURNAL_VERSION, commandId: record.commandId, state };
  }
  const turn = record.turn;
  if (
    typeof turn === 'object' &&
    turn !== null &&
    typeof (turn as Record<string, unknown>).sessionId === 'string' &&
    (turn as Record<string, unknown>).sessionId !== '' &&
    typeof (turn as Record<string, unknown>).hostId === 'string' &&
    (turn as Record<string, unknown>).hostId !== '' &&
    typeof (turn as Record<string, unknown>).open === 'boolean'
  ) {
    const fields = turn as { sessionId: string; hostId: string; open: boolean };
    return {
      v: JOURNAL_VERSION,
      turn: { sessionId: fields.sessionId, hostId: fields.hostId, open: fields.open },
    };
  }
  if (
    typeof record.hostEventId === 'string' &&
    typeof record.sessionId === 'string' &&
    typeof record.event === 'object' &&
    record.event !== null
  ) {
    return {
      v: JOURNAL_VERSION,
      hostEventId: record.hostEventId,
      sessionId: record.sessionId,
      event: record.event as SessionEventDraft,
    };
  }
  return undefined;
}
