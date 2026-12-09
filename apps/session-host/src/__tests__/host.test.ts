import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionEventDraft } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';
import type { HarnessAdapter } from '../adapters/adapter.js';
import { CodexAdapter } from '../adapters/codex.js';
import { permissionBackstopMs, SessionHost } from '../host.js';
import { Journal } from '../journal.js';
import {
  AGENT_ID,
  captureLogs,
  delay,
  FAKE_ACP,
  FakeConsole,
  nextCommandId,
  startHost,
  type TestHarness,
} from './helpers.js';

const SESSION = 'console-session-1';
const SESSION_TWO = 'console-session-2';
const STREAM_TEXT = 'Streaming chat text arrives in several events.';

function payload<T>(event: SessionEventDraft): T {
  return event.payload as T;
}

async function waitForMessages(
  harness: TestHarness,
  sessionId: string,
  count: number,
): Promise<SessionEventDraft[]> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const messages = harness.console
      .eventFrames()
      .filter((event) => event.sessionId === sessionId && event.type === 'message');
    if (messages.length >= count) {
      return messages;
    }
    await delay(25);
  }
  throw new Error(`timed out waiting for ${count} message events`);
}

function eventAt(events: SessionEventDraft[], index: number): SessionEventDraft {
  const event = events[index];
  if (event === undefined) {
    throw new Error(`missing event at index ${index}`);
  }
  return event;
}

async function waitUntil(check: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    await delay(25);
  }
  throw new Error('timed out waiting for the condition');
}

async function createSession(harness: TestHarness, sessionId = SESSION): Promise<string> {
  harness.console.sendCommand(nextCommandId(), { kind: 'session_new', sessionId });
  const started = await harness.console.waitForEvent(
    (event) =>
      event.sessionId === sessionId &&
      event.type === 'lifecycle' &&
      payload<{ state: string }>(event).state === 'started',
  );
  return payload<{ harnessSessionId: string }>(started).harnessSessionId;
}

async function prompt(
  harness: TestHarness,
  sessionId = SESSION,
  text = 'question',
): Promise<string> {
  const id = nextCommandId();
  harness.console.sendCommand(id, { kind: 'prompt', sessionId, text });
  return id;
}

/** #376 — a harness whose adapter declares no `session/load`; the coalescing
 *  OpenCode adapter cannot express that with the fake ACP. */
function noResumeAdapter(): HarnessAdapter {
  return {
    key: 'no-resume',
    canResume: false,
    toEvents: () => [],
    toPermissionOptions: () => ['deny'],
    fromDecision: () => ({ outcome: { outcome: 'cancelled' } }),
    skillDir: () => undefined,
    beginTurn: () => undefined,
    endTurn: () => [],
    reset: () => undefined,
  };
}

const JOURNAL_DIR = join('.jukebox', 'session-host');

function lifecycleDraft(
  sessionId: string,
  hostEventId: string,
  state: 'turn_started' | 'turn_ended',
  reason?: string,
): SessionEventDraft {
  return {
    sessionId,
    hostEventId,
    type: 'lifecycle',
    at: new Date().toISOString(),
    payload: { state, ...(reason === undefined ? {} : { reason }) },
  };
}

/** #374 fix r5 — the journal a crashed incarnation leaves: no graceful stop,
 *  so no prompt_failed/harness_exited follow-up records. */
function seedJournal(
  home: string,
  records: Array<{ hostEventId: string; sessionId: string; event: SessionEventDraft }>,
): void {
  writeJournalLines(
    home,
    records.map((record) => ({ v: 1, ...record })),
  );
}

/** #374 fix r9 — raw journal lines, in append order. */
function writeJournalLines(home: string, lines: Array<Record<string, unknown>>): void {
  const dir = join(home, JOURNAL_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `journal-${AGENT_ID}.ndjson`),
    lines.map((line) => `${JSON.stringify(line)}\n`).join(''),
  );
}

/** #374 fix r9 — the replacement incarnation over the journal a killed host
 *  left. The console's outbox drain replays every un-ACKed command id on
 *  hello; the tests send that frame explicitly. */
async function startReplayHost(
  home: string,
  scenario = 'echo',
): Promise<{ console: FakeConsole; host: SessionHost; stop(): Promise<void> }> {
  const console = await FakeConsole.start();
  const logs = captureLogs();
  const host = new SessionHost({
    agentId: AGENT_ID,
    channelUrl: console.url(AGENT_ID),
    sessionCommand: [process.execPath, FAKE_ACP, scenario],
    home,
    log: logs.log,
    bootId: 'boot-replay',
    singleInstance: false,
  });
  host.start();
  await console.waitFor((frame) => frame.type === 'hello');
  return {
    console,
    host,
    stop: async () => {
      host.stop();
      await console.stop();
    },
  };
}

/** #374 fix r9 — the boot replay flush withholds live frames for its 50 ms
 *  window, so a command served during it can ACK before its events arrive:
 *  wait for the frames, not the ACK. */
async function waitForConsoleMessages(
  console: FakeConsole,
  sessionId: string,
  count: number,
): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (
      console
        .eventFrames()
        .filter((event) => event.sessionId === sessionId && event.type === 'message').length >=
      count
    ) {
      return;
    }
    await delay(25);
  }
  throw new Error(`timed out waiting for ${count} message events`);
}

/** The journal a replay host appended, read the way the next boot reads it:
 *  the completion record must already be durable when the ACK is sent. */
function commandPhase(home: string, commandId: string): 'started' | 'completed' | undefined {
  return Journal.open({ dir: join(home, JOURNAL_DIR), agentId: AGENT_ID }).commandState(commandId);
}

describe('session host (#352)', () => {
  it('runs a full turn: message, tools, usage, idle, turn end, command acks', async () => {
    const harness = await startHost('full');
    try {
      const harnessSessionId = await createSession(harness);
      expect(harnessSessionId).toMatch(/^ses_fake_/);
      const promptId = await prompt(harness, SESSION, 'hello');

      const ended = await harness.console.waitForEvent(
        (event) =>
          event.sessionId === SESSION &&
          event.type === 'lifecycle' &&
          payload<{ state: string }>(event).state === 'turn_ended',
      );
      const events = harness.console.eventFrames().filter((event) => event.sessionId === SESSION);
      expect(events.map((event) => event.type)).toEqual([
        'lifecycle',
        'status',
        'lifecycle',
        'message',
        'tool',
        'tool',
        'usage',
        'status',
        'lifecycle',
      ]);
      expect(payload<{ text: string }>(eventAt(events, 3))).toMatchObject({
        role: 'agent',
        text: 'Hello!',
        final: true,
      });
      expect(payload<{ totalTokens: number }>(eventAt(events, 6))).toMatchObject({
        inputTokens: 3,
        outputTokens: 4,
        totalTokens: 7,
      });
      expect(payload<{ state: string; reason: string }>(ended)).toMatchObject({
        state: 'turn_ended',
        reason: 'end_turn',
      });
      expect(new Set(events.map((event) => event.hostEventId)).size).toBe(events.length);
      const acks = harness.console.frames.filter(
        (frame) => frame.type === 'command_ack' && frame.id === promptId,
      );
      expect(acks).toHaveLength(1);
    } finally {
      await harness.stop();
    }
  });

  it('streams a tool-free answer in several message events before the turn ends', async () => {
    const harness = await startHost('stream');
    try {
      await createSession(harness);
      await prompt(harness, SESSION, 'stream');
      await waitForMessages(harness, SESSION, 2);
      harness.console.sendCommand(nextCommandId(), { kind: 'cancel', sessionId: SESSION });
      const ended = await harness.console.waitForEvent(
        (event) =>
          event.sessionId === SESSION &&
          event.type === 'lifecycle' &&
          payload<{ state: string }>(event).state === 'turn_ended',
      );
      expect(payload<{ reason: string }>(ended).reason).toBe('cancelled');

      const events = harness.console.eventFrames().filter((event) => event.sessionId === SESSION);
      const messages = events.filter((event) => event.type === 'message');
      expect(
        messages.filter((event) => payload<{ final: boolean }>(event).final === false).length,
      ).toBeGreaterThanOrEqual(2);
      const finals = messages.filter((event) => payload<{ final: boolean }>(event).final);
      expect(finals).toHaveLength(1);
      const finalMessage = finals[0];
      if (finalMessage === undefined) {
        throw new Error('missing final message');
      }
      expect(messages.at(-1)).toBe(finalMessage);
      for (const message of messages) {
        expect(payload<{ role: string }>(message).role).toBe('agent');
        expect(payload<{ messageId?: string }>(message).messageId).toBe('stream-1');
      }
      expect(messages.map((event) => payload<{ text: string }>(event).text).join('')).toBe(
        STREAM_TEXT,
      );

      const finalIndex = events.indexOf(finalMessage);
      const idleIndex = events.findIndex(
        (event) => event.type === 'status' && payload<{ state: string }>(event).state === 'idle',
      );
      const endedIndex = events.indexOf(ended);
      expect(finalIndex).toBeLessThan(idleIndex);
      expect(finalIndex).toBeLessThan(endedIndex);
      expect(events.slice(endedIndex + 1).filter((event) => event.type === 'message')).toHaveLength(
        0,
      );
    } finally {
      await harness.stop();
    }
  });

  it('finalizes the held tail before the harness exit lifecycle event', async () => {
    const harness = await startHost('crash');
    try {
      await createSession(harness);
      await prompt(harness, SESSION, 'crash');
      // One cadence slice is out; the rest is still held when the harness dies.
      await waitForMessages(harness, SESSION, 1);
      harness.console.sendCommand(nextCommandId(), { kind: 'cancel', sessionId: SESSION });
      const ended = await harness.console.waitForEvent(
        (event) =>
          event.sessionId === SESSION &&
          event.type === 'lifecycle' &&
          payload<{ state: string }>(event).state === 'ended',
      );
      expect(payload<{ reason: string }>(ended).reason).toBe('harness_exited');

      const events = harness.console.eventFrames().filter((event) => event.sessionId === SESSION);
      const messages = events.filter((event) => event.type === 'message');
      expect(
        messages.map((event) => (event.type === 'message' ? event.payload.text : '')).join(''),
      ).toBe('text before crash');
      const finals = messages.filter(
        (event) => event.type === 'message' && event.payload.final === true,
      );
      expect(finals).toHaveLength(1);
      const finalMessage = finals[0];
      if (finalMessage === undefined) {
        throw new Error('missing final message');
      }
      expect(messages.at(-1)).toBe(finalMessage);
      const endedIndex = events.indexOf(ended);
      expect(events.indexOf(finalMessage)).toBeLessThan(endedIndex);
      expect(events.slice(endedIndex + 1).filter((event) => event.type === 'message')).toHaveLength(
        0,
      );
    } finally {
      await harness.stop();
    }
  });

  it('finalizes the held tail on a failed prompt and starts the next turn clean', async () => {
    const harness = await startHost('fail');
    try {
      await createSession(harness);
      await prompt(harness, SESSION, 'fail');
      const error = await harness.console.waitForEvent(
        (event) =>
          event.sessionId === SESSION &&
          event.type === 'status' &&
          payload<{ detail?: string }>(event).detail === 'prompt_failed',
      );
      // A surviving cadence timer would fire inside this window.
      await delay(400);
      let events = harness.console.eventFrames().filter((event) => event.sessionId === SESSION);
      let errorIndex = events.indexOf(error);
      expect(errorIndex).toBeGreaterThan(-1);
      expect(events.slice(errorIndex + 1).filter((event) => event.type === 'message')).toHaveLength(
        0,
      );
      const first = events.slice(0, errorIndex).filter((event) => event.type === 'message');
      expect(
        first.map((event) => (event.type === 'message' ? event.payload.text : '')).join(''),
      ).toBe('partial answer');
      const firstFinals = first.filter(
        (event) => event.type === 'message' && event.payload.final === true,
      );
      expect(firstFinals).toHaveLength(1);
      expect(first.at(-1)).toBe(firstFinals[0]);

      // #374 fix r3 — a recoverable prompt failure is terminal: the turn end
      // is emitted (fixed code only), after the error status, so the console
      // never keeps the session classified as a turn in progress.
      const failedTurnEnd = events.at(-1);
      expect(failedTurnEnd?.type).toBe('lifecycle');
      expect(
        failedTurnEnd && payload<{ state: string; reason?: string }>(failedTurnEnd),
      ).toMatchObject({
        state: 'turn_ended',
        reason: 'prompt_failed',
      });

      await prompt(harness, SESSION, 'recover');
      // The failed turn's terminal event already exists; wait for the second
      // one, the recovered turn's own turn_ended.
      await waitUntil(
        () =>
          harness.console
            .eventFrames()
            .filter(
              (event) =>
                event.sessionId === SESSION &&
                event.type === 'lifecycle' &&
                payload<{ state: string }>(event).state === 'turn_ended',
            ).length >= 2,
      );
      events = harness.console.eventFrames().filter((event) => event.sessionId === SESSION);
      errorIndex = events.indexOf(error);
      const after = events.slice(errorIndex + 1).filter((event) => event.type === 'message');
      expect(
        after.map((event) => (event.type === 'message' ? event.payload.text : '')).join(''),
      ).toBe('second answer');
      const afterFinals = after.filter(
        (event) => event.type === 'message' && event.payload.final === true,
      );
      expect(afterFinals).toHaveLength(1);
      expect(after.at(-1)).toBe(afterFinals[0]);
    } finally {
      await harness.stop();
    }
  });

  it('drops a chunk that arrives after the turn ended', async () => {
    const harness = await startHost('late-chunk');
    try {
      await createSession(harness);
      await prompt(harness, SESSION, 'late');
      const ended = await harness.console.waitForEvent(
        (event) =>
          event.sessionId === SESSION &&
          event.type === 'lifecycle' &&
          payload<{ state: string }>(event).state === 'turn_ended',
      );
      // The fake sends the late chunk before this tool marker, so observing it
      // proves the chunk was ingested (and dropped).
      await harness.console.waitForEvent(
        (event) => event.sessionId === SESSION && event.type === 'tool',
      );
      await delay(300);
      const events = harness.console.eventFrames().filter((event) => event.sessionId === SESSION);
      const messages = events.filter((event) => event.type === 'message');
      expect(messages).toHaveLength(1);
      expect(messages[0]?.type === 'message' ? messages[0].payload : undefined).toMatchObject({
        role: 'agent',
        text: 'answer',
        final: true,
        messageId: 'late-1',
      });
      const endedIndex = events.indexOf(ended);
      expect(events.slice(endedIndex + 1).filter((event) => event.type === 'message')).toHaveLength(
        0,
      );
    } finally {
      await harness.stop();
    }
  });

  it('offers the three options, answers allow_once, and never offers allow_always', async () => {
    const harness = await startHost('permission');
    try {
      await createSession(harness);
      await prompt(harness);
      const requested = await harness.console.waitForEvent(
        (event) =>
          event.type === 'permission' && payload<{ state: string }>(event).state === 'requested',
      );
      const request = payload<{ requestId: string; options: string[] }>(requested);
      expect(request.options).toEqual(['allow_once', 'allow_session', 'deny']);
      expect(
        harness.console
          .eventFrames()
          .some(
            (event) =>
              event.type === 'status' && payload<{ state: string }>(event).state === 'blocked',
          ),
      ).toBe(true);
      harness.console.sendCommand(nextCommandId(), {
        kind: 'permission_decision',
        sessionId: SESSION,
        requestId: request.requestId,
        decision: 'allow_once',
      });
      const ended = await harness.console.waitForEvent(
        (event) =>
          event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'turn_ended',
      );
      expect(payload<{ reason: string }>(ended).reason).toBe('selected:once');
      // The console records the decision durably (with `decidedBy`); the host
      // must not append a second `decided` event for it.
      expect(
        harness.console
          .eventFrames()
          .filter(
            (event) =>
              event.type === 'permission' && payload<{ state: string }>(event).state === 'decided',
          ),
      ).toHaveLength(0);
    } finally {
      await harness.stop();
    }
  });

  it('auto-answers a second request of an allow_session tool kind', async () => {
    const harness = await startHost('permission-session');
    try {
      await createSession(harness);
      await prompt(harness);
      const requested = await harness.console.waitForEvent(
        (event) =>
          event.type === 'permission' && payload<{ state: string }>(event).state === 'requested',
      );
      harness.console.sendCommand(nextCommandId(), {
        kind: 'permission_decision',
        sessionId: SESSION,
        requestId: payload<{ requestId: string }>(requested).requestId,
        decision: 'allow_session',
      });
      const ended = await harness.console.waitForEvent(
        (event) =>
          event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'turn_ended',
      );
      expect(payload<{ reason: string }>(ended).reason).toBe('selected:once,once');
      const requestedEvents = harness.console
        .eventFrames()
        .filter(
          (event) =>
            event.type === 'permission' && payload<{ state: string }>(event).state === 'requested',
        );
      expect(requestedEvents).toHaveLength(1);
      const decided = harness.console
        .eventFrames()
        .filter(
          (event) =>
            event.type === 'permission' && payload<{ state: string }>(event).state === 'decided',
        );
      // Only the auto-answered second ask: that one never reached the
      // console, so it has no other record; the console decision does not.
      expect(decided).toHaveLength(1);
    } finally {
      await harness.stop();
    }
  });

  it('does not claim a running turn when a decision answers an ended turn', async () => {
    const harness = await startHost('permission-abandon');
    try {
      await createSession(harness);
      await prompt(harness);
      const requested = await harness.console.waitForEvent(
        (event) =>
          event.type === 'permission' && payload<{ state: string }>(event).state === 'requested',
      );
      await harness.console.waitForEvent(
        (event) =>
          event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'turn_ended',
      );
      const workingBefore = harness.console
        .eventFrames()
        .filter(
          (event) =>
            event.type === 'status' && payload<{ state: string }>(event).state === 'working',
        ).length;
      harness.console.sendCommand(nextCommandId(), {
        kind: 'permission_decision',
        sessionId: SESSION,
        requestId: payload<{ requestId: string }>(requested).requestId,
        decision: 'allow_once',
      });
      await delay(150);
      const workingAfter = harness.console
        .eventFrames()
        .filter(
          (event) =>
            event.type === 'status' && payload<{ state: string }>(event).state === 'working',
        ).length;
      // The ACP reply still goes out; the console simply gets no new
      // `working` status (which would leave the composer stuck).
      expect(workingAfter).toBe(workingBefore);
    } finally {
      await harness.stop();
    }
  });

  it('the backstop is the setting + 30 s (non-default values move it in lockstep)', () => {
    expect(permissionBackstopMs(2)).toBe(32_000);
    expect(permissionBackstopMs(1)).toBe(31_000);
    expect(permissionBackstopMs(300)).toBe(330_000);
    expect(permissionBackstopMs(600)).toBe(630_000);
    expect(permissionBackstopMs(120)).toBe(150_000);
  });

  it('answers the backstop deny, emits no expired event, and ignores a later console decision', async () => {
    const harness = await startHost('permission-hang', { permissionBackstopMs: 200 });
    try {
      await createSession(harness);
      await prompt(harness);
      const requested = await harness.console.waitForEvent(
        (event) =>
          event.type === 'permission' && payload<{ state: string }>(event).state === 'requested',
      );
      const ended = await harness.console.waitForEvent(
        (event) =>
          event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'turn_ended',
      );
      expect(payload<{ reason: string }>(ended).reason).toBe('selected:reject');
      expect(
        harness.console
          .eventFrames()
          .filter(
            (event) =>
              event.type === 'permission' && payload<{ state: string }>(event).state === 'expired',
          ),
      ).toHaveLength(0);

      // The console's own decision arrives after the host answered: one
      // unknown-status, no second ACP reply, no decided event.
      const promptReplies = harness.console.frames.filter(
        (frame) =>
          frame.type === 'event' &&
          frame.event.type === 'lifecycle' &&
          payload<{ state: string }>(frame.event).state === 'turn_ended',
      );
      harness.console.sendCommand(nextCommandId(), {
        kind: 'permission_decision',
        sessionId: SESSION,
        requestId: payload<{ requestId: string }>(requested).requestId,
        decision: 'deny',
      });
      await harness.console.waitFor(
        (frame) =>
          frame.type === 'event' &&
          frame.event.type === 'status' &&
          payload<{ detail?: string }>(frame.event).detail === 'unknown_permission_request',
      );
      await delay(100);
      expect(
        harness.console.frames.filter(
          (frame) =>
            frame.type === 'event' &&
            frame.event.type === 'lifecycle' &&
            payload<{ state: string }>(frame.event).state === 'turn_ended',
        ),
      ).toHaveLength(promptReplies.length);
      expect(
        harness.console
          .eventFrames()
          .filter(
            (event) =>
              event.type === 'permission' && payload<{ state: string }>(event).state === 'decided',
          ),
      ).toHaveLength(0);
    } finally {
      await harness.stop();
    }
  });

  it('a no-reject harness answers deny with a cancelled tool call and ends the turn', async () => {
    const harness = await startHost('permission-no-reject');
    try {
      await createSession(harness);
      await prompt(harness);
      const requested = await harness.console.waitForEvent(
        (event) =>
          event.type === 'permission' && payload<{ state: string }>(event).state === 'requested',
      );
      // No reject option exists, so the adapter still offers `deny`.
      expect(payload<{ options: string[] }>(requested).options).toEqual(['allow_once', 'deny']);
      harness.console.sendCommand(nextCommandId(), {
        kind: 'permission_decision',
        sessionId: SESSION,
        requestId: payload<{ requestId: string }>(requested).requestId,
        decision: 'deny',
      });
      const ended = await harness.console.waitForEvent(
        (event) =>
          event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'turn_ended',
      );
      expect(payload<{ reason: string }>(ended).reason).toBe('cancelled');
    } finally {
      await harness.stop();
    }
  });

  it('implements fs/write_text_file and emits a file event', async () => {
    const harness = await startHost('fs');
    try {
      await createSession(harness);
      await prompt(harness);
      const ended = await harness.console.waitForEvent(
        (event) =>
          event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'turn_ended',
      );
      expect(payload<{ reason: string }>(ended).reason).toBe('write:{}');
      expect(readFileSync(join(harness.home, 'written.txt'), 'utf8')).toBe('written-content');
      const fileEvents = harness.console.eventFrames().filter((event) => event.type === 'file');
      expect(payload<{ path: string; change: string }>(eventAt(fileEvents, 0))).toMatchObject({
        path: join(harness.home, 'written.txt'),
        change: 'created',
      });
    } finally {
      await harness.stop();
    }
  });

  it('cancels a mid-turn prompt and ends with stopReason cancelled', async () => {
    const harness = await startHost('cancel');
    try {
      await createSession(harness);
      await prompt(harness);
      await harness.console.waitForEvent(
        (event) => event.type === 'status' && payload<{ state: string }>(event).state === 'working',
      );
      harness.console.sendCommand(nextCommandId(), { kind: 'cancel', sessionId: SESSION });
      const ended = await harness.console.waitForEvent(
        (event) =>
          event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'turn_ended',
      );
      expect(payload<{ reason: string }>(ended).reason).toBe('cancelled');
      expect(
        harness.console
          .eventFrames()
          .some(
            (event) =>
              event.type === 'status' && payload<{ state: string }>(event).state === 'idle',
          ),
      ).toBe(true);
    } finally {
      await harness.stop();
    }
  });

  it('suppresses session/load replay and emits exactly one resumed event', async () => {
    const harness = await startHost('history');
    try {
      harness.console.sendCommand(nextCommandId(), {
        kind: 'session_load',
        sessionId: SESSION,
        harnessSessionId: 'ses_old',
      });
      const resumed = await harness.console.waitForEvent(
        (event) =>
          event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'resumed',
      );
      expect(payload<{ harnessSessionId: string }>(resumed).harnessSessionId).toBe('ses_old');
      expect(payload<{ continuesFrom?: string }>(resumed).continuesFrom).toBeUndefined();
      await delay(100);
      expect(
        harness.console.eventFrames().filter((event) => event.sessionId === SESSION),
      ).toHaveLength(1);
      await prompt(harness);
      const ended = await harness.console.waitForEvent(
        (event) =>
          event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'turn_ended',
      );
      expect(payload<{ reason: string }>(ended).reason).toBe('end_turn');
      expect(
        harness.console
          .eventFrames()
          .some(
            (event) =>
              event.type === 'message' && payload<{ text: string }>(event).text === 'after-load',
          ),
      ).toBe(true);
    } finally {
      await harness.stop();
    }
  });

  it('starts a new session carrying continuesFrom when the adapter cannot resume (#376)', async () => {
    const harness = await startHost('full', { adapter: noResumeAdapter() });
    try {
      const id = nextCommandId();
      harness.console.sendCommand(id, {
        kind: 'session_load',
        sessionId: SESSION,
        harnessSessionId: 'ses_old',
      });
      const started = await harness.console.waitForEvent(
        (event) =>
          event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'started',
      );
      const body = payload<{ harnessSessionId: string; continuesFrom?: string }>(started);
      expect(body.harnessSessionId).toMatch(/^ses_fake_/);
      expect(body.harnessSessionId).not.toBe('ses_old');
      expect(body.continuesFrom).toBe('ses_old');
      expect(
        harness.console
          .eventFrames()
          .some(
            (event) =>
              event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'resumed',
          ),
      ).toBe(false);
      await harness.console.waitFor((frame) => frame.type === 'command_ack' && frame.id === id);
      expect(harness.logs.lines.some((line) => line.code === 'session_load_unsupported')).toBe(
        true,
      );
    } finally {
      await harness.stop();
    }
  });

  it('falls back to a new session when the harness no longer knows the session (#376)', async () => {
    const harness = await startHost('load-fail');
    try {
      const id = nextCommandId();
      harness.console.sendCommand(id, {
        kind: 'session_load',
        sessionId: SESSION,
        harnessSessionId: 'ses_gone',
      });
      const started = await harness.console.waitForEvent(
        (event) =>
          event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'started',
      );
      const body = payload<{ harnessSessionId: string; continuesFrom?: string }>(started);
      expect(body.harnessSessionId).toMatch(/^ses_fake_/);
      expect(body.continuesFrom).toBe('ses_gone');
      expect(
        harness.console
          .eventFrames()
          .some(
            (event) =>
              event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'resumed',
          ),
      ).toBe(false);
      // A failed load is the fallback path, never a command failure.
      expect(
        harness.console
          .eventFrames()
          .some(
            (event) =>
              event.type === 'status' && payload<{ commandId?: string }>(event).commandId === id,
          ),
      ).toBe(false);
      await harness.console.waitFor((frame) => frame.type === 'command_ack' && frame.id === id);
      expect(harness.logs.lines.some((line) => line.code === 'session_load_failed')).toBe(true);

      // The replacement session is usable: the following prompt ends a turn.
      await prompt(harness, SESSION, 'after the fallback');
      const ended = await harness.console.waitForEvent(
        (event) =>
          event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'turn_ended',
      );
      expect(payload<{ reason: string }>(ended).reason).toBe('end_turn');
    } finally {
      await harness.stop();
    }
  });

  it('a Hermes session/load that answers {} falls back to a new session (#378)', async () => {
    // The fake harness always answers session/load with {}; the Hermes
    // adapter's isLoadResultValid turns that into the fresh-session path.
    const harness = await startHost('history', { harness: 'hmbox' });
    try {
      const id = nextCommandId();
      harness.console.sendCommand(id, {
        kind: 'session_load',
        sessionId: SESSION,
        harnessSessionId: 'ses_old',
      });
      const started = await harness.console.waitForEvent(
        (event) =>
          event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'started',
      );
      const body = payload<{ harnessSessionId: string; continuesFrom?: string }>(started);
      expect(body.harnessSessionId).toMatch(/^ses_fake_/);
      expect(body.continuesFrom).toBe('ses_old');
      expect(
        harness.console
          .eventFrames()
          .some(
            (event) =>
              event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'resumed',
          ),
      ).toBe(false);
      await harness.console.waitFor((frame) => frame.type === 'command_ack' && frame.id === id);
      expect(harness.logs.lines.some((line) => line.code === 'session_load_failed')).toBe(true);
    } finally {
      await harness.stop();
    }
  });

  it('loads once and no-ops a repeated session_load on a live host (#376)', async () => {
    const harness = await startHost('history');
    try {
      const first = nextCommandId();
      harness.console.sendCommand(first, {
        kind: 'session_load',
        sessionId: SESSION,
        harnessSessionId: 'ses_old',
      });
      await harness.console.waitForEvent(
        (event) =>
          event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'resumed',
      );
      const second = nextCommandId();
      harness.console.sendCommand(second, {
        kind: 'session_load',
        sessionId: SESSION,
        harnessSessionId: 'ses_old',
      });
      await harness.console.waitFor((frame) => frame.type === 'command_ack' && frame.id === second);
      await delay(100);
      expect(
        harness.console
          .eventFrames()
          .filter(
            (event) =>
              event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'resumed',
          ),
      ).toHaveLength(1);
      expect(harness.console.eventFrames()).toHaveLength(1);
    } finally {
      await harness.stop();
    }
  });

  it('acknowledges a session_new with continuesFrom on a live host without emitting (#376)', async () => {
    const harness = await startHost('full');
    try {
      await createSession(harness);
      const startedCount = harness.console
        .eventFrames()
        .filter(
          (event) =>
            event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'started',
        ).length;
      const id = nextCommandId();
      harness.console.sendCommand(id, {
        kind: 'session_new',
        sessionId: SESSION,
        continuesFrom: 'ses_other',
      });
      await harness.console.waitFor((frame) => frame.type === 'command_ack' && frame.id === id);
      await delay(100);
      expect(
        harness.console
          .eventFrames()
          .filter(
            (event) =>
              event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'started',
          ),
      ).toHaveLength(startedCount);
    } finally {
      await harness.stop();
    }
  });

  it('serializes concurrent session setup commands (#376)', async () => {
    const harness = await startHost('history');
    try {
      const first = nextCommandId();
      const second = nextCommandId();
      harness.console.sendCommand(first, {
        kind: 'session_load',
        sessionId: SESSION,
        harnessSessionId: 'ses_old',
      });
      harness.console.sendCommand(second, {
        kind: 'session_load',
        sessionId: SESSION,
        harnessSessionId: 'ses_old',
      });
      for (const id of [first, second]) {
        await harness.console.waitFor((frame) => frame.type === 'command_ack' && frame.id === id);
      }
      await delay(100);
      expect(
        harness.console
          .eventFrames()
          .filter(
            (event) =>
              event.sessionId === SESSION &&
              event.type === 'lifecycle' &&
              payload<{ state: string }>(event).state === 'resumed',
          ),
      ).toHaveLength(1);

      // A load racing a continuesFrom start for the same console session: the
      // second command joins the setup chain, then sees the binding.
      const load = nextCommandId();
      const start = nextCommandId();
      harness.console.sendCommand(load, {
        kind: 'session_load',
        sessionId: SESSION_TWO,
        harnessSessionId: 'ses_old2',
      });
      harness.console.sendCommand(start, {
        kind: 'session_new',
        sessionId: SESSION_TWO,
        continuesFrom: 'ses_old2',
      });
      for (const id of [load, start]) {
        await harness.console.waitFor((frame) => frame.type === 'command_ack' && frame.id === id);
      }
      await delay(100);
      const events = harness.console
        .eventFrames()
        .filter((event) => event.sessionId === SESSION_TWO && event.type === 'lifecycle');
      expect(
        events.filter((event) => payload<{ state: string }>(event).state === 'resumed'),
      ).toHaveLength(1);
      expect(
        events.filter((event) => payload<{ state: string }>(event).state === 'started'),
      ).toHaveLength(0);
    } finally {
      await harness.stop();
    }
  });

  it('still echoes started for a create-route session_new without continuesFrom (#376)', async () => {
    const harness = await startHost('full');
    try {
      const harnessSessionId = await createSession(harness);
      const id = nextCommandId();
      harness.console.sendCommand(id, { kind: 'session_new', sessionId: SESSION });
      await harness.console.waitFor((frame) => frame.type === 'command_ack' && frame.id === id);
      const started = harness.console
        .eventFrames()
        .filter(
          (event) =>
            event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'started',
        );
      expect(started).toHaveLength(2);
      for (const event of started) {
        expect(payload<{ harnessSessionId?: string; continuesFrom?: string }>(event)).toEqual({
          state: 'started',
          harnessSessionId,
        });
      }
    } finally {
      await harness.stop();
    }
  });

  it('answers a command it cannot run with a status error carrying the command id', async () => {
    const harness = await startHost('full');
    try {
      const id = 'cancel-unloaded';
      harness.console.sendCommand(id, { kind: 'cancel', sessionId: 'missing-session' });
      const event = await harness.console.waitForEvent(
        (candidate) =>
          candidate.type === 'status' &&
          payload<{ detail?: string }>(candidate).detail === 'session_not_loaded',
      );
      expect(payload<{ commandId?: string }>(event).commandId).toBe(id);
      await harness.console.waitFor((frame) => frame.type === 'command_ack' && frame.id === id);
    } finally {
      await harness.stop();
    }
  });

  it('runs two sessions and keeps their events separately tagged', async () => {
    const harness = await startHost('full');
    try {
      const first = await createSession(harness, SESSION);
      const second = await createSession(harness, SESSION_TWO);
      expect(first).not.toBe(second);
      await prompt(harness, SESSION, 'one');
      await prompt(harness, SESSION_TWO, 'two');
      await harness.console.waitForEvent(
        (event) =>
          event.sessionId === SESSION_TWO &&
          event.type === 'lifecycle' &&
          payload<{ state: string }>(event).state === 'turn_ended',
      );
      const sessionOne = harness.console
        .eventFrames()
        .filter((event) => event.sessionId === SESSION);
      const sessionTwo = harness.console
        .eventFrames()
        .filter((event) => event.sessionId === SESSION_TWO);
      expect(sessionOne.some((event) => event.type === 'message')).toBe(true);
      expect(sessionTwo.some((event) => event.type === 'message')).toBe(true);
      for (const event of [...sessionOne, ...sessionTwo]) {
        expect([SESSION, SESSION_TWO]).toContain(event.sessionId);
      }
    } finally {
      await harness.stop();
    }
  });

  it('pauses on a full journal, emits one journal_full, and loses no event after acks', async () => {
    const harness = await startHost('flood', { journalMaxBytes: 600 });
    try {
      await createSession(harness);
      await prompt(harness);
      await harness.console.waitForEvent(
        (event) =>
          event.type === 'status' && payload<{ detail?: string }>(event).detail === 'journal_full',
      );
      let ended = false;
      for (let attempt = 0; attempt < 100 && !ended; attempt += 1) {
        const last = harness.console.eventFrames().at(-1);
        if (last !== undefined) {
          harness.console.ack(last.sessionId, last.hostEventId, 1);
        }
        try {
          await harness.console.waitForEvent(
            (event) =>
              event.type === 'lifecycle' &&
              payload<{ state: string }>(event).state === 'turn_ended',
            100,
          );
          ended = true;
        } catch {
          await delay(50);
        }
      }
      expect(ended).toBe(true);
      expect(harness.console.eventFrames().filter((event) => event.type === 'tool')).toHaveLength(
        50,
      );
    } finally {
      await harness.stop();
    }
  });

  it('resends journaled events after a reconnect with their original ids', async () => {
    const harness = await startHost('full');
    try {
      await createSession(harness);
      await prompt(harness);
      await harness.console.waitForEvent(
        (event) =>
          event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'turn_ended',
      );
      const before = harness.console.eventFrames().map((event) => event.hostEventId);
      expect(before.length).toBeGreaterThan(0);
      harness.console.closeAll();
      await harness.console.waitForConnection(2, 15_000);
      const deadline = Date.now() + 15_000;
      while (harness.console.eventFrames().length < before.length * 2 && Date.now() < deadline) {
        await delay(50);
      }
      const after = harness.console.eventFrames().map((event) => event.hostEventId);
      expect(after.slice(0, before.length)).toEqual(before);
      expect(after.slice(before.length, before.length * 2)).toEqual(before);
    } finally {
      await harness.stop();
    }
  });

  it('a console revoked frame is terminal for that session after a replay and keeps the channel', async () => {
    const harness = await startHost('full');
    try {
      await createSession(harness, SESSION);
      await prompt(harness, SESSION, 'one');
      await harness.console.waitForEvent(
        (event) =>
          event.sessionId === SESSION &&
          event.type === 'lifecycle' &&
          payload<{ state: string }>(event).state === 'turn_ended',
      );
      await createSession(harness, SESSION_TWO);
      await prompt(harness, SESSION_TWO, 'two');
      await harness.console.waitForEvent(
        (event) =>
          event.sessionId === SESSION_TWO &&
          event.type === 'lifecycle' &&
          payload<{ state: string }>(event).state === 'turn_ended',
      );
      const sessionTwoIds = harness.console
        .eventFrames()
        .filter((event) => event.sessionId === SESSION_TWO)
        .map((event) => event.hostEventId);
      expect(sessionTwoIds.length).toBeGreaterThan(0);

      // Reconnect: the host replays both sessions' unacknowledged events.
      harness.console.closeAll();
      await harness.console.waitForConnection(2, 15_000);
      const replayStart = harness.console.frames.length;
      await waitUntil(() =>
        harness.console.frames
          .slice(replayStart)
          .some((frame) => frame.type === 'event' && frame.event.sessionId === SESSION),
      );
      // The console answers the deleted session's replay with its terminal
      // frame (the row is gone). The channel must stay the same connection.
      harness.console.send({
        type: 'revoked',
        sessionId: SESSION,
        reason: 'session_not_found',
      });
      await delay(100);
      expect(harness.console.connectionCount).toBe(2);

      // A command already in flight for the revoked session is acked, never
      // executed, and emits nothing.
      const beforeGhost = harness.console.eventFrames().length;
      const ghostCommand = nextCommandId();
      harness.console.sendCommand(ghostCommand, {
        kind: 'prompt',
        sessionId: SESSION,
        text: 'ghost',
      });
      await harness.console.waitFor(
        (frame) => frame.type === 'command_ack' && frame.id === ghostCommand,
      );
      await delay(100);
      expect(harness.console.eventFrames()).toHaveLength(beforeGhost);

      // The next reconnect replays the other session only: the revoked
      // session's journal lines are gone, so there is no replay loop.
      const beforeReconnect = harness.console.frames.length;
      harness.console.closeAll();
      await harness.console.waitForConnection(3, 15_000);
      await waitUntil(
        () =>
          harness.console.frames
            .slice(beforeReconnect)
            .filter((frame) => frame.type === 'event' && frame.event.sessionId === SESSION_TWO)
            .length === sessionTwoIds.length,
      );
      const replayed = harness.console.frames.slice(beforeReconnect);
      expect(
        replayed.filter((frame) => frame.type === 'event' && frame.event.sessionId === SESSION),
      ).toEqual([]);
      expect(
        replayed
          .flatMap((frame) => (frame.type === 'event' ? [frame.event.hostEventId] : []))
          .filter((hostEventId) => sessionTwoIds.includes(hostEventId)),
      ).toEqual(sessionTwoIds);
      expect(harness.console.connectionCount).toBe(3);
    } finally {
      await harness.stop();
    }
  });

  it('a prompt queued before a revoke never executes after the session is dropped (#362 acceptance fix)', async () => {
    const harness = await startHost('revoke-queue');
    try {
      await createSession(harness);
      const firstPrompt = await prompt(harness, SESSION, 'first');
      // The first turn reached the harness and is hanging there, so the
      // second command is guaranteed to sit behind it in the session chain.
      await waitUntil(() => {
        try {
          return readFileSync(join(harness.home, 'prompts.log'), 'utf8') === '1\n';
        } catch {
          return false;
        }
      });
      const queuedPrompt = await prompt(harness, SESSION, 'queued');
      await delay(50);
      harness.console.send({ type: 'revoked', sessionId: SESSION, reason: 'session_deleted' });

      // The revoke cancels the running turn; both commands are acked, but a
      // second marker line would prove the queued prompt executed.
      await harness.console.waitFor(
        (frame) => frame.type === 'command_ack' && frame.id === firstPrompt,
      );
      await harness.console.waitFor(
        (frame) => frame.type === 'command_ack' && frame.id === queuedPrompt,
      );
      await delay(300);
      expect(readFileSync(join(harness.home, 'prompts.log'), 'utf8')).toBe('1\n');
      expect(
        harness.logs.lines.some(
          (line) => line.code === 'command_dropped_revoked' && line.commandId === queuedPrompt,
        ),
      ).toBe(true);
    } finally {
      await harness.stop();
    }
  });

  it('re-executes a command journaled started but never completed, exactly once (#374 fix r9)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jukebox-r9-started-'));
    // The journal a host killed between the start record and the execution
    // leaves; the console's outbox row is still undelivered, so its drain
    // replays the frame on the next hello. The old rule acked that replay
    // without running anything — the accepted message was lost.
    writeJournalLines(home, [{ v: 1, commandId: 'prompt-1', state: 'started' }]);
    const replay = await startReplayHost(home);
    try {
      replay.console.sendCommand('prompt-1', {
        kind: 'prompt',
        sessionId: SESSION,
        text: 'replayed',
        harnessSessionId: 'ses_fake_1',
      });
      await replay.console.waitFor(
        (frame) => frame.type === 'command_ack' && frame.id === 'prompt-1',
      );
      await waitForConsoleMessages(replay.console, SESSION, 1);
      const frames = replay.console.eventFrames();
      expect(
        frames.filter(
          (event) =>
            event.type === 'lifecycle' &&
            payload<{ state: string }>(event).state === 'turn_started',
        ),
      ).toHaveLength(1);
      expect(
        frames.flatMap((event) => (event.type === 'message' ? [event.payload.text] : [])),
      ).toEqual(['replayed']);
      // The completion record precedes the ACK: a kill now cannot double-run it.
      expect(commandPhase(home, 'prompt-1')).toBe('completed');
    } finally {
      await replay.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('re-acks a completed command whose ACK was lost and never re-executes it (#374 fix r9)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jukebox-r9-completed-'));
    // The host ran the command, journaled `completed`, and died before the
    // ACK: the console still replays it, the host must only ack.
    writeJournalLines(home, [
      { v: 1, commandId: 'prompt-1', state: 'started' },
      { v: 1, commandId: 'prompt-1', state: 'completed' },
    ]);
    const replay = await startReplayHost(home);
    try {
      replay.console.sendCommand('prompt-1', {
        kind: 'prompt',
        sessionId: SESSION,
        text: 'already ran',
        harnessSessionId: 'ses_fake_1',
      });
      await replay.console.waitFor(
        (frame) => frame.type === 'command_ack' && frame.id === 'prompt-1',
      );
      await delay(200);
      const frames = replay.console.eventFrames();
      expect(frames.filter((event) => event.type === 'message')).toHaveLength(0);
      expect(
        frames.filter(
          (event) =>
            event.type === 'lifecycle' &&
            payload<{ state: string }>(event).state === 'turn_started',
        ),
      ).toHaveLength(0);
      // The replay did not wedge the host: a fresh command still runs.
      replay.console.sendCommand('new-after', { kind: 'session_new', sessionId: SESSION_TWO });
      await replay.console.waitForEvent(
        (event) =>
          event.sessionId === SESSION_TWO &&
          event.type === 'lifecycle' &&
          payload<{ state: string }>(event).state === 'started',
      );
    } finally {
      await replay.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('replays started commands in their recorded order (#374 fix r9)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jukebox-r9-order-'));
    writeJournalLines(home, [
      { v: 1, commandId: 'prompt-a', state: 'started' },
      { v: 1, commandId: 'prompt-b', state: 'started' },
    ]);
    const replay = await startReplayHost(home);
    try {
      replay.console.sendCommand('prompt-a', {
        kind: 'prompt',
        sessionId: SESSION,
        text: 'first',
        harnessSessionId: 'ses_fake_1',
      });
      replay.console.sendCommand('prompt-b', {
        kind: 'prompt',
        sessionId: SESSION,
        text: 'second',
        harnessSessionId: 'ses_fake_1',
      });
      await replay.console.waitFor(
        (frame) => frame.type === 'command_ack' && frame.id === 'prompt-b',
      );
      await waitForConsoleMessages(replay.console, SESSION, 2);
      expect(
        replay.console
          .eventFrames()
          .flatMap((event) => (event.type === 'message' ? [event.payload.text] : [])),
      ).toEqual(['first', 'second']);
      expect(commandPhase(home, 'prompt-a')).toBe('completed');
      expect(commandPhase(home, 'prompt-b')).toBe('completed');
    } finally {
      await replay.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('never starts a command twice while its first execution is in flight (#374 fix r9)', async () => {
    const harness = await startHost('cancel');
    try {
      await createSession(harness);
      const promptId = nextCommandId();
      const command = { kind: 'prompt' as const, sessionId: SESSION, text: 'slow' };
      harness.console.sendCommand(promptId, command);
      await harness.console.waitForEvent(
        (event) =>
          event.sessionId === SESSION &&
          event.type === 'lifecycle' &&
          payload<{ state: string }>(event).state === 'turn_started',
      );
      // The console's reconnect drain replays the still-un-ACKed id: the
      // in-flight run owns it, so no second turn may start.
      harness.console.sendCommand(promptId, command);
      await delay(300);
      expect(
        harness.console
          .eventFrames()
          .filter(
            (event) =>
              event.sessionId === SESSION &&
              event.type === 'lifecycle' &&
              payload<{ state: string }>(event).state === 'turn_started',
          ),
      ).toHaveLength(1);
      harness.console.sendCommand(nextCommandId(), { kind: 'cancel', sessionId: SESSION });
      await harness.console.waitFor(
        (frame) => frame.type === 'command_ack' && frame.id === promptId,
      );
      // Exactly one ACK for the id, and the completion is durable first.
      expect(
        harness.console.frames.filter(
          (frame) => frame.type === 'command_ack' && frame.id === promptId,
        ),
      ).toHaveLength(1);
      expect(commandPhase(harness.home, promptId)).toBe('completed');
    } finally {
      await harness.stop();
    }
  });

  it('a boot ends the turns a crashed incarnation left open, once per session (#374 fix r5)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jukebox-boot-turns-'));
    const logs = captureLogs();
    const ENDED = 'console-session-ended';
    seedJournal(home, [
      {
        hostEventId: 'old-1',
        sessionId: SESSION,
        event: lifecycleDraft(SESSION, 'old-1', 'turn_started'),
      },
      {
        hostEventId: 'old-2',
        sessionId: SESSION_TWO,
        event: lifecycleDraft(SESSION_TWO, 'old-2', 'turn_started'),
      },
      {
        hostEventId: 'old-3',
        sessionId: ENDED,
        event: lifecycleDraft(ENDED, 'old-3', 'turn_started'),
      },
      {
        hostEventId: 'old-4',
        sessionId: ENDED,
        event: lifecycleDraft(ENDED, 'old-4', 'turn_ended', 'end_turn'),
      },
    ]);
    const boot = async (bootId: string) => {
      const console = await FakeConsole.start();
      const host = new SessionHost({
        agentId: AGENT_ID,
        channelUrl: console.url(AGENT_ID),
        sessionCommand: [process.execPath, FAKE_ACP, 'full'],
        home,
        log: logs.log,
        bootId,
        singleInstance: false,
      });
      host.start();
      await console.waitFor((frame) => frame.type === 'hello');
      return { host, console };
    };
    const restartedTurns = (console: FakeConsole): SessionEventDraft[] =>
      console
        .eventFrames()
        .filter(
          (event) =>
            event.type === 'lifecycle' &&
            payload<{ state: string }>(event).state === 'turn_ended' &&
            payload<{ reason?: string }>(event).reason === 'host_restart',
        );

    // The first boot after the crash: one terminal event for each open turn,
    // none for the session whose last lifecycle event already ended.
    const first = await boot('boot-one');
    try {
      await waitUntil(() => restartedTurns(first.console).length >= 2);
      await delay(100);
      const emitted = restartedTurns(first.console);
      expect(emitted.map((event) => event.sessionId).sort()).toEqual([SESSION, SESSION_TWO].sort());
      for (const event of emitted) {
        expect(event.hostEventId.startsWith('boot-one-')).toBe(true);
      }
    } finally {
      first.host.stop();
      await first.console.stop();
    }

    // Nothing was acked: the second boot replays the same events with their
    // original ids and appends no second terminal event for any session.
    const second = await boot('boot-two');
    try {
      await waitUntil(() => restartedTurns(second.console).length >= 2);
      await delay(100);
      const replayed = restartedTurns(second.console);
      expect(replayed).toHaveLength(2);
      for (const event of replayed) {
        expect(event.hostEventId.startsWith('boot-one-')).toBe(true);
      }
      expect(
        readFileSync(join(home, JOURNAL_DIR, `journal-${AGENT_ID}.ndjson`), 'utf8'),
      ).not.toContain('boot-two-');
    } finally {
      second.host.stop();
      await second.console.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('a boot ends an ACKed turn its crashed incarnation left open (#374 fix r6)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jukebox-boot-acked-'));
    const logs = captureLogs();
    const journalPath = join(home, JOURNAL_DIR, `journal-${AGENT_ID}.ndjson`);
    // 'revoke-queue' hangs the first prompt, so the turn stays open.
    const boot = async (bootId: string) => {
      const console = await FakeConsole.start();
      const host = new SessionHost({
        agentId: AGENT_ID,
        channelUrl: console.url(AGENT_ID),
        sessionCommand: [process.execPath, FAKE_ACP, 'revoke-queue'],
        home,
        log: logs.log,
        bootId,
        singleInstance: false,
      });
      host.start();
      await console.waitFor((frame) => frame.type === 'hello');
      return { host, console };
    };
    const restartedTurns = (console: FakeConsole): SessionEventDraft[] =>
      console
        .eventFrames()
        .filter(
          (event) =>
            event.type === 'lifecycle' &&
            payload<{ state: string }>(event).state === 'turn_ended' &&
            payload<{ reason?: string }>(event).reason === 'host_restart',
        );

    // Incarnation one starts a turn and the console persists and ACKs it: the
    // ACK trims the journal's event line, so only the ownership record can
    // tell the next process the turn was open.
    const first = await boot('inc-one');
    first.console.sendCommand('new-1', { kind: 'session_new', sessionId: SESSION });
    await first.console.waitForEvent(
      (event) =>
        event.sessionId === SESSION &&
        event.type === 'lifecycle' &&
        payload<{ state: string }>(event).state === 'started',
    );
    first.console.sendCommand('prompt-1', { kind: 'prompt', sessionId: SESSION, text: 'hang' });
    const started = await first.console.waitForEvent(
      (event) =>
        event.sessionId === SESSION &&
        event.type === 'lifecycle' &&
        payload<{ state: string }>(event).state === 'turn_started',
    );
    first.console.ack(SESSION, started.hostEventId);
    await waitUntil(() => !readFileSync(journalPath, 'utf8').includes(started.hostEventId));
    first.host.stop();
    await first.console.stop();
    expect(readFileSync(journalPath, 'utf8')).toContain('"hostId":"inc-one"');

    // Incarnation two ends the inherited turn with the STARTING incarnation's
    // id, so the idle evidence can pair the end with that start.
    const second = await boot('inc-two');
    try {
      const ended = await second.console.waitForEvent(
        (event) =>
          event.sessionId === SESSION &&
          event.type === 'lifecycle' &&
          payload<{ state: string }>(event).state === 'turn_ended' &&
          payload<{ reason?: string }>(event).reason === 'host_restart',
      );
      expect(payload<{ hostId?: string }>(ended).hostId).toBe('inc-one');
      expect(readFileSync(journalPath, 'utf8')).toContain('"open":false');
    } finally {
      second.host.stop();
      await second.console.stop();
    }

    // A third boot sees the closed record: it appends nothing and replays the
    // one unacknowledged end with its original id.
    const third = await boot('inc-three');
    try {
      await waitUntil(() => restartedTurns(third.console).length >= 1);
      await delay(200);
      const replayed = restartedTurns(third.console);
      expect(replayed).toHaveLength(1);
      expect(replayed[0]?.hostEventId.startsWith('inc-two-')).toBe(true);
      expect(readFileSync(journalPath, 'utf8')).not.toContain('inc-three-');
    } finally {
      third.host.stop();
      await third.console.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('sends the boot replay before a live event produced inside its window (#374 fix r6)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jukebox-boot-order-'));
    const logs = captureLogs();
    writeJournalLines(home, [
      // #374 fix r6 — the ownership record the ACKed incarnation leaves.
      { v: 1, turn: { sessionId: SESSION, hostId: 'inc-dead', open: true } },
      {
        v: 1,
        hostEventId: 'old-1',
        sessionId: SESSION,
        event: lifecycleDraft(SESSION, 'old-1', 'turn_started'),
      },
    ]);
    const console = await FakeConsole.start();
    const host = new SessionHost({
      agentId: AGENT_ID,
      channelUrl: console.url(AGENT_ID),
      sessionCommand: [process.execPath, FAKE_ACP, 'hang'],
      home,
      log: logs.log,
      bootId: 'inc-boot',
      resendDelayMs: 500,
      singleInstance: false,
    });
    host.start();
    try {
      await console.waitFor((frame) => frame.type === 'hello');
      // A live event produced inside the replay window: a cancel for a
      // session the host has not loaded answers with a status event in the
      // same tick as the command frame, far inside the 500 ms flush delay.
      console.sendCommand('cancel-1', { kind: 'cancel', sessionId: SESSION_TWO });
      const live = await console.waitForEvent(
        (event) =>
          event.sessionId === SESSION_TWO &&
          event.type === 'status' &&
          payload<{ detail?: string }>(event).detail === 'session_not_loaded',
      );
      await console.waitForEvent(
        (event) =>
          event.type === 'lifecycle' &&
          payload<{ reason?: string }>(event).reason === 'host_restart',
      );
      const events = console.eventFrames();
      const replayStart = events.findIndex((event) => event.hostEventId === 'old-1');
      const replayEnd = events.findIndex(
        (event) =>
          event.type === 'lifecycle' &&
          payload<{ reason?: string }>(event).reason === 'host_restart',
      );
      const liveIndex = events.findIndex((event) => event.hostEventId === live.hostEventId);
      expect(replayStart).toBeGreaterThanOrEqual(0);
      expect(replayEnd).toBeGreaterThan(replayStart);
      // The live frame went out with the flush, after the older replay: the
      // console's seq order stayed the host's emission order.
      expect(liveIndex).toBeGreaterThan(replayEnd);
      expect(events[liveIndex]?.type).toBe('status');
    } finally {
      host.stop();
      await console.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('never ends a turn whose ownership record is this incarnation’s (#374 fix r6)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jukebox-boot-self-'));
    const logs = captureLogs();
    writeJournalLines(home, [
      { v: 1, turn: { sessionId: SESSION, hostId: 'inc-self', open: true } },
      {
        v: 1,
        hostEventId: 'old-1',
        sessionId: SESSION,
        event: lifecycleDraft(SESSION, 'old-1', 'turn_started'),
      },
    ]);
    const console = await FakeConsole.start();
    const host = new SessionHost({
      agentId: AGENT_ID,
      channelUrl: console.url(AGENT_ID),
      sessionCommand: [process.execPath, FAKE_ACP, 'hang'],
      home,
      log: logs.log,
      bootId: 'inc-self',
      singleInstance: false,
    });
    host.start();
    try {
      await console.waitForEvent((event) => event.hostEventId === 'old-1');
      await delay(100);
      expect(
        console
          .eventFrames()
          .filter(
            (event) =>
              event.type === 'lifecycle' &&
              payload<{ reason?: string }>(event).reason === 'host_restart',
          ),
      ).toHaveLength(0);
    } finally {
      host.stop();
      await console.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('never logs prompt/answer/tool content or the channel token', async () => {
    process.env.JUKEBOX_CHANNEL_TOKEN = 'TOKEN_SENTINEL_352';
    const harness = await startHost('full');
    try {
      await createSession(harness);
      await prompt(harness, SESSION, 'PROMPT_SENTINEL_352');
      await harness.console.waitForEvent(
        (event) =>
          event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'turn_ended',
      );
      const text = JSON.stringify(harness.logs.lines);
      for (const secret of [
        'PROMPT_SENTINEL_352',
        'Hello!',
        'tool-output',
        'secret-input',
        'TOKEN_SENTINEL_352',
        'authorization',
      ]) {
        expect(text).not.toContain(secret);
      }
    } finally {
      await harness.stop();
      delete process.env.JUKEBOX_CHANNEL_TOKEN;
    }
  });
  it('runs the first prompt after a slow session/new instead of answering session_not_loaded (#450)', async () => {
    const harness = await startHost('slow-new');
    try {
      // Sent back to back, as the console's first turn does: no wait for the
      // `started` lifecycle between them.
      harness.console.sendCommand(nextCommandId(), { kind: 'session_new', sessionId: SESSION });
      harness.console.sendCommand(nextCommandId(), {
        kind: 'prompt',
        sessionId: SESSION,
        text: 'first',
      });
      const failure = harness.console
        .eventFrames()
        .find(
          (event) =>
            event.type === 'status' &&
            payload<{ detail?: string }>(event).detail === 'session_not_loaded',
        );
      expect(failure).toBeUndefined();
      const messages = await waitForMessages(harness, SESSION, 1);
      // The turn ran after the load: its agent chunk arrived.
      expect(payload<{ text: string }>(eventAt(messages, 0)).text).toBe('ok');
      expect(
        harness.console
          .eventFrames()
          .filter(
            (event) =>
              event.type === 'status' &&
              payload<{ detail?: string }>(event).detail === 'session_not_loaded',
          ),
      ).toHaveLength(0);
    } finally {
      await harness.stop();
    }
  });
});

describe('#379 file frames', () => {
  it('a file_put round trip journals and sends one file event (change uploaded)', async () => {
    const harness = await startHost('echo');
    try {
      const body = Buffer.from('from the console');
      harness.console.send({
        type: 'file_put_begin',
        transferId: 'file-1',
        sessionId: SESSION,
        path: 'uploads/notes.txt',
        bytes: body.length,
        limits: { maxBytes: 4096 },
      });
      await harness.console.waitFor(
        (frame) => frame.type === 'file_result' && frame.transferId === 'file-1',
      );
      harness.console.send({
        type: 'file_chunk',
        transferId: 'file-1',
        chunkIndex: 0,
        data: body.toString('base64'),
      });
      harness.console.send({
        type: 'file_put_end',
        transferId: 'file-1',
        sha256: createHash('sha256').update(body).digest('hex'),
      });
      const event = await harness.console.waitForEvent((draft) => draft.type === 'file');
      expect(event).toMatchObject({
        sessionId: SESSION,
        payload: { path: 'uploads/notes.txt', change: 'uploaded', bytes: body.length },
      });
      expect(readFileSync(join(harness.home, 'uploads', 'notes.txt'))).toEqual(body);
    } finally {
      await harness.stop();
    }
  });
});

describe('SessionHost — memory status across a reconnect (#381 r3)', () => {
  it('resends the last memory status after the hello, not only on change', async () => {
    const harness = await startHost('echo', { memoryDir: '.hermes' });
    try {
      const statuses = () =>
        harness.console.frames.filter((frame) => frame.type === 'memory_status');
      // The init status lands on the first connection; let it settle.
      await waitUntil(() => statuses().length >= 1);
      await delay(100);
      const before = statuses().length;
      harness.console.closeAll();
      await harness.console.waitForConnection(2);
      await waitUntil(() => statuses().length > before);
      expect(statuses().at(-1)).toMatchObject({ type: 'memory_status', state: 'ready' });
    } finally {
      await harness.stop();
    }
  });
});

/** #506 — the fake harness's per-process start log (one line per spawn). */
function acpStarts(harness: TestHarness): number {
  try {
    return readFileSync(join(harness.home, 'acp-init.log'), 'utf8')
      .split('\n')
      .filter((line) => line.length > 0).length;
  } catch {
    return 0;
  }
}

describe('#506 warm ACP session', () => {
  it('opens exactly one ACP session at hello and the first console open adopts it', async () => {
    const harness = await startHost('full');
    try {
      await waitUntil(() => harness.logs.lines.some((line) => line.code === 'acp_warm_ready'));
      expect(harness.console.eventFrames()).toHaveLength(0);
      expect(existsSync(join(harness.home, JOURNAL_DIR, `journal-${AGENT_ID}.ndjson`))).toBe(false);

      const harnessSessionId = await createSession(harness);
      expect(harnessSessionId).toBe('ses_fake_1');
      const started = harness.console
        .eventFrames()
        .filter(
          (event) =>
            event.sessionId === SESSION &&
            event.type === 'lifecycle' &&
            payload<{ state: string }>(event).state === 'started',
        );
      expect(started).toHaveLength(1);
      const adopted = harness.logs.lines.filter((line) => line.code === 'acp_warm_adopted');
      expect(adopted).toHaveLength(1);
      expect(adopted[0]?.sessionId).toBe(SESSION);
      expect(harness.logs.lines.filter((line) => line.code === 'acp_warm_ready')).toHaveLength(1);
      expect(acpStarts(harness)).toBe(1);
      expect(harness.logs.lines.some((line) => line.code === 'acp_unknown_session')).toBe(false);
    } finally {
      await harness.stop();
    }
  });

  it('adopts an in-flight warm-up instead of issuing a second session/new', async () => {
    const harness = await startHost('slow-new');
    try {
      // Sent back to back, as the console's first turn does: no wait for the
      // `started` lifecycle between them.
      harness.console.sendCommand(nextCommandId(), { kind: 'session_new', sessionId: SESSION });
      harness.console.sendCommand(nextCommandId(), {
        kind: 'prompt',
        sessionId: SESSION,
        text: 'first',
      });
      const started = await harness.console.waitForEvent(
        (event) =>
          event.sessionId === SESSION &&
          event.type === 'lifecycle' &&
          payload<{ state: string }>(event).state === 'started',
      );
      expect(payload<{ harnessSessionId: string }>(started).harnessSessionId).toBe('ses_fake_1');
      const messages = await waitForMessages(harness, SESSION, 1);
      expect(payload<{ text: string }>(eventAt(messages, 0)).text).toBe('ok');
      expect(acpStarts(harness)).toBe(1);
    } finally {
      await harness.stop();
    }
  });

  it('two concurrent first opens claim one warm session between them', async () => {
    const harness = await startHost('slow-new');
    try {
      harness.console.sendCommand(nextCommandId(), { kind: 'session_new', sessionId: SESSION });
      harness.console.sendCommand(nextCommandId(), {
        kind: 'session_new',
        sessionId: SESSION_TWO,
      });
      await waitUntil(
        () =>
          harness.console
            .eventFrames()
            .filter(
              (event) =>
                event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'started',
            ).length === 2,
      );
      const ids = harness.console
        .eventFrames()
        .filter(
          (event) =>
            event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'started',
        )
        .map((event) => payload<{ harnessSessionId: string }>(event).harnessSessionId)
        .sort();
      expect(ids).toEqual(['ses_fake_1', 'ses_fake_2']);
      for (const sessionId of [SESSION, SESSION_TWO]) {
        expect(
          harness.console
            .eventFrames()
            .filter(
              (event) =>
                event.sessionId === sessionId &&
                event.type === 'lifecycle' &&
                payload<{ state: string }>(event).state === 'started',
            ),
        ).toHaveLength(1);
      }
      expect(harness.logs.lines.filter((line) => line.code === 'acp_warm_adopted')).toHaveLength(1);
    } finally {
      await harness.stop();
    }
  });

  it('a reconnect does not warm again', async () => {
    const harness = await startHost('full');
    try {
      await waitUntil(() => harness.logs.lines.some((line) => line.code === 'acp_warm_ready'));
      harness.console.closeAll();
      await harness.console.waitForConnection(2);
      const harnessSessionId = await createSession(harness);
      expect(harnessSessionId).toBe('ses_fake_1');
      expect(harness.logs.lines.filter((line) => line.code === 'acp_warm_ready')).toHaveLength(1);
      expect(acpStarts(harness)).toBe(1);
    } finally {
      await harness.stop();
    }
  });

  it('a failed warm-up does not block the channel and the first open retries', async () => {
    const harness = await startHost('new-fail-once');
    try {
      await waitUntil(() => harness.logs.lines.some((line) => line.code === 'acp_warm_failed'));
      expect(harness.console.eventFrames()).toHaveLength(0);

      const id = nextCommandId();
      harness.console.sendCommand(id, { kind: 'session_new', sessionId: SESSION });
      const started = await harness.console.waitForEvent(
        (event) =>
          event.sessionId === SESSION &&
          event.type === 'lifecycle' &&
          payload<{ state: string }>(event).state === 'started',
      );
      // The warm-up failed; the console's own session/new is the retry.
      expect(payload<{ harnessSessionId: string }>(started).harnessSessionId).toBe('ses_fake_2');
      await harness.console.waitFor((frame) => frame.type === 'command_ack' && frame.id === id);
      expect(
        harness.console
          .eventFrames()
          .some(
            (event) =>
              event.type === 'status' &&
              payload<{ detail?: string }>(event).detail === 'session_new_failed',
          ),
      ).toBe(false);
      expect(harness.logs.lines.some((line) => line.code === 'acp_warm_adopted')).toBe(false);
    } finally {
      await harness.stop();
    }
  });

  it('a boot-time initialize failure is retried by the first open', async () => {
    const harness = await startHost('init-fail-once');
    try {
      await waitUntil(() => harness.logs.lines.some((line) => line.code === 'acp_warm_failed'));
      expect(
        harness.logs.lines.filter((line) => line.code === 'acp_initialize_failed'),
      ).toHaveLength(1);

      const harnessSessionId = await createSession(harness);
      expect(harnessSessionId).toMatch(/^ses_fake_/);
      expect(
        harness.console
          .eventFrames()
          .some(
            (event) =>
              event.sessionId === SESSION &&
              event.type === 'status' &&
              payload<{ state: string }>(event).state === 'error',
          ),
      ).toBe(false);
      expect(acpStarts(harness)).toBe(2);
    } finally {
      await harness.stop();
    }
  });

  it('a warm session whose harness exits is never adopted', async () => {
    const harness = await startHost('exit-after-new');
    try {
      await waitUntil(() => harness.logs.lines.some((line) => line.code === 'acp_warm_ready'));
      await waitUntil(() => harness.logs.lines.some((line) => line.code === 'acp_exited'));

      const harnessSessionId = await createSession(harness);
      expect(harnessSessionId).toMatch(/^ses_fake_/);
      expect(harness.logs.lines.some((line) => line.code === 'acp_warm_adopted')).toBe(false);
      expect(harness.console.connectionCount).toBe(1);
      expect(acpStarts(harness)).toBe(2);
    } finally {
      await harness.stop();
    }
  });

  it('skill delivery discards an unclaimed warm-up and the first session starts a fresh harness', async () => {
    const harness = await startHost('full');
    try {
      await waitUntil(() => harness.logs.lines.some((line) => line.code === 'acp_warm_ready'));
      harness.console.sendCommand(nextCommandId(), {
        kind: 'install_skills',
        installId: 'install-1',
        skillId: 'demo',
        revision: 'b60085d2d3c5455499b1a3462e0bac480f6479b6',
        chunkIndex: 0,
        chunks: 1,
        done: true,
        entry: {
          path: 'SKILL.md',
          mode: 0o644,
          bytesBase64: Buffer.from('---\nname: demo\n').toString('base64'),
        },
      });
      await harness.console.waitFor(
        (frame) => frame.type === 'skill_installed' && frame.installId === 'install-1' && frame.ok,
      );
      expect(harness.logs.lines.some((line) => line.code === 'acp_warm_cancelled')).toBe(true);
      expect(harness.logs.lines.some((line) => line.code === 'acp_warm_adopted')).toBe(false);

      const harnessSessionId = await createSession(harness);
      expect(harnessSessionId).toMatch(/^ses_fake_/);
      expect(acpStarts(harness)).toBe(2);
    } finally {
      await harness.stop();
    }
  });

  it('a resume loads the stored session and leaves the warm for the next fresh session', async () => {
    const harness = await startHost('history');
    try {
      await waitUntil(() => harness.logs.lines.some((line) => line.code === 'acp_warm_ready'));
      const loadId = nextCommandId();
      harness.console.sendCommand(loadId, {
        kind: 'session_load',
        sessionId: SESSION,
        harnessSessionId: 'ses_old',
      });
      const resumed = await harness.console.waitForEvent(
        (event) =>
          event.sessionId === SESSION &&
          event.type === 'lifecycle' &&
          payload<{ state: string }>(event).state === 'resumed',
      );
      expect(payload<{ harnessSessionId: string }>(resumed).harnessSessionId).toBe('ses_old');
      await harness.console.waitFor((frame) => frame.type === 'command_ack' && frame.id === loadId);
      await delay(100);
      expect(
        harness.console.eventFrames().filter((event) => event.sessionId === SESSION),
      ).toHaveLength(1);

      // The resume left the warm untouched: the next fresh session adopts it.
      expect(await createSession(harness, SESSION_TWO)).toBe('ses_fake_1');
      expect(harness.logs.lines.filter((line) => line.code === 'acp_warm_adopted')).toHaveLength(1);
      expect(
        harness.console.eventFrames().filter((event) => event.sessionId === SESSION),
      ).toHaveLength(1);
    } finally {
      await harness.stop();
    }
  });

  it('an update for the unclaimed warm session is dropped silently', async () => {
    const harness = await startHost('warm-update');
    try {
      await waitUntil(() => harness.logs.lines.some((line) => line.code === 'acp_warm_ready'));
      await delay(100);
      expect(harness.logs.lines.some((line) => line.code === 'acp_unknown_session')).toBe(false);
      expect(harness.console.eventFrames()).toHaveLength(0);
      expect(await createSession(harness)).toBe('ses_fake_1');
    } finally {
      await harness.stop();
    }
  });

  it('a spawn failure at hello leaves the host connected', async () => {
    const harness = await startHost('full', {
      sessionCommand: ['/nonexistent/jukebox-harness'],
    });
    try {
      // The spawn error is surfaced as an exit (§5.2), so onAcpExit clears the
      // slot first: the warm's own catch then sees a dead slot and logs
      // nothing more. The failure's evidence is the exit plus the initialize
      // log, never an event.
      await waitUntil(
        () =>
          harness.logs.lines.some((line) => line.code === 'acp_exited') &&
          harness.logs.lines.some((line) => line.code === 'acp_initialize_failed'),
      );
      expect(harness.console.eventFrames()).toHaveLength(0);
      expect(harness.console.connectionCount).toBe(1);

      const id = nextCommandId();
      harness.console.sendCommand(id, { kind: 'session_new', sessionId: SESSION });
      await harness.console.waitForEvent(
        (event) =>
          event.sessionId === SESSION &&
          event.type === 'status' &&
          payload<{ detail?: string }>(event).detail === 'acp_initialize_failed',
      );
      await harness.console.waitFor((frame) => frame.type === 'command_ack' && frame.id === id);
      expect(harness.console.connectionCount).toBe(1);
    } finally {
      await harness.stop();
    }
  });
});

// #384 — the per-harness ACP authenticate. The adapter declares the method;
// the one startAcp path sends it, so both the warm-up and a console open do.
describe('ACP authenticate (#384)', () => {
  function codexAdapter(): HarnessAdapter {
    return new CodexAdapter({
      nextHostEventId: () => `host-${nextCommandId()}`,
      emit: () => undefined,
      env: { CODEX_API_KEY: 'test-key' },
    });
  }

  /** The fake agent records every handshake message in the host home; the
   *  warm-up sends `session/new` last, so its line means the start settled. */
  async function handshake(home: string): Promise<string[]> {
    const path = join(home, 'acp-handshake.log');
    await waitUntil(() => existsSync(path) && readFileSync(path, 'utf8').includes('session/new\n'));
    return readFileSync(path, 'utf8').trim().split('\n');
  }

  it('sends authenticate after initialize and before session/new when declared', async () => {
    const harness = await startHost('full', { adapter: codexAdapter() });
    try {
      await createSession(harness);
      expect(await handshake(harness.home)).toEqual([
        'initialize',
        'authenticate codex-api-key',
        'session/new',
      ]);
    } finally {
      await harness.stop();
    }
  });

  it('sends no authenticate when the adapter declares none', async () => {
    const harness = await startHost('full');
    try {
      await createSession(harness);
      expect(await handshake(harness.home)).toEqual(['initialize', 'session/new']);
    } finally {
      await harness.stop();
    }
  });

  it('sends no authenticate for ccbox (the Claude Code adapter declares none)', async () => {
    const harness = await startHost('full', { harness: 'ccbox' });
    try {
      await createSession(harness);
      expect(await handshake(harness.home)).toEqual(['initialize', 'session/new']);
    } finally {
      await harness.stop();
    }
  });

  it('sends no authenticate for qcbox but selects its Ask Permissions mode (#386)', async () => {
    const harness = await startHost('full', { harness: 'qcbox' });
    try {
      await createSession(harness);
      expect(await handshake(harness.home)).toEqual([
        'initialize',
        'session/new',
        'session/set_mode default',
      ]);
    } finally {
      await harness.stop();
    }
  });

  it('sends no authenticate or set_mode for ompbox (omp uses the existing credentials)', async () => {
    const harness = await startHost('full', { harness: 'ompbox' });
    try {
      await createSession(harness);
      expect(await handshake(harness.home)).toEqual(['initialize', 'session/new']);
    } finally {
      await harness.stop();
    }
  });

  it('sends no set_mode for a harness that does not declare one', async () => {
    const harness = await startHost('full', { harness: 'ocbox' });
    try {
      await createSession(harness);
      expect(await handshake(harness.home)).toEqual(['initialize', 'session/new']);
    } finally {
      await harness.stop();
    }
  });

  it('an authenticate refusal fails the open like an initialize failure', async () => {
    const harness = await startHost('auth-fail', { adapter: codexAdapter() });
    try {
      // The warm-up pays the same authenticate first; wait until it settled
      // so the console open starts its own harness (the deterministic path
      // the console sees after a failed warm-up).
      await waitUntil(() => harness.logs.lines.some((line) => line.code === 'acp_warm_failed'));
      harness.console.sendCommand(nextCommandId(), { kind: 'session_new', sessionId: SESSION });
      const event = await harness.console.waitForEvent(
        (frame) =>
          frame.sessionId === SESSION &&
          frame.type === 'status' &&
          payload<{ detail?: string }>(frame).detail === 'acp_initialize_failed',
      );
      expect(payload<{ state: string }>(event).state).toBe('error');
    } finally {
      await harness.stop();
    }
  });
});
