import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionEventDraft } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

import { permissionBackstopMs, SessionHost } from '../host.js';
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

describe('session host (#352)', () => {
  it('installs an offering skill under the adapter skill directory and answers skill_installed (#368)', async () => {
    const harness = await startHost('simple');
    const revision = 'b60085d2d3c5455499b1a3462e0bac480f6479b6';
    try {
      const skillFile = Buffer.from('---\nname: demo\n---\n');
      harness.console.sendCommand(`${'install-a'}:0`, {
        kind: 'install_skills',
        installId: 'install-a',
        skillId: 'demo',
        revision,
        chunkIndex: 0,
        chunks: 1,
        done: true,
        entry: { path: 'SKILL.md', mode: 0o644, bytesBase64: skillFile.toString('base64') },
      });
      const frame = await harness.console.waitFor((f) => f.type === 'skill_installed');
      expect(frame).toMatchObject({
        type: 'skill_installed',
        installId: 'install-a',
        skillId: 'demo',
        revision,
        ok: true,
      });
      const target = join(harness.home, '.config', 'opencode', 'skills', 'demo', 'SKILL.md');
      expect(readFileSync(target, 'utf8')).toBe(skillFile.toString('utf8'));
      expect(statSync(target).mode & 0o777).toBe(0o444);

      // A reconnect re-sends the same install with a new id: a no-op.
      harness.console.sendCommand('install-b:0', {
        kind: 'install_skills',
        installId: 'install-b',
        skillId: 'demo',
        revision,
        chunkIndex: 0,
        chunks: 1,
        done: true,
        entry: { path: 'SKILL.md', mode: 0o644, bytesBase64: skillFile.toString('base64') },
      });
      const repeated = await harness.console.waitFor(
        (f) => f.type === 'skill_installed' && f.installId === 'install-b',
      );
      expect(repeated).toMatchObject({ ok: true });
    } finally {
      await harness.stop();
    }
  });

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
      expect(payload<{ reason: string }>(ended)).toEqual({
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

      await prompt(harness, SESSION, 'recover');
      await harness.console.waitForEvent(
        (event) =>
          event.sessionId === SESSION &&
          event.type === 'lifecycle' &&
          payload<{ state: string }>(event).state === 'turn_ended',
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

  it('runs the first prompt after a slow session/new instead of answering session_not_loaded (#450)', async () => {
    const harness = await startHost('slow-new');
    try {
      // Sent back to back, as the console's first turn does: no wait for the
      // `started` lifecycle between them.
      harness.console.sendCommand(nextCommandId(), { kind: 'session_new', sessionId: SESSION });
      harness.console.sendCommand(nextCommandId(), { kind: 'prompt', sessionId: SESSION, text: 'first' });
      const failure = harness.console
        .eventFrames()
        .find((event) => event.type === 'status' && payload<{ detail?: string }>(event).detail === 'session_not_loaded');
      expect(failure).toBeUndefined();
      const messages = await waitForMessages(harness, SESSION, 1);
      // The turn ran after the load: its agent chunk arrived.
      expect(payload<{ text: string }>(eventAt(messages, 0)).text).toBe('ok');
      expect(harness.console.eventFrames().filter((event) => event.type === 'status' && payload<{ detail?: string }>(event).detail === 'session_not_loaded')).toHaveLength(0);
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

  it('replays a killed host journal but does not re-execute a replayed command id', async () => {
    const consoleOne = await FakeConsole.start();
    const home = mkdtempSync(join(tmpdir(), 'jukebox-restart-'));
    const logs = captureLogs();
    const hostOne = new SessionHost({
      agentId: AGENT_ID,
      channelUrl: consoleOne.url(AGENT_ID),
      sessionCommand: [process.execPath, FAKE_ACP, 'hang'],
      home,
      log: logs.log,
      bootId: 'boot-a',
      singleInstance: false,
    });
    hostOne.start();
    await consoleOne.waitFor((frame) => frame.type === 'hello');
    consoleOne.sendCommand('new-1', { kind: 'session_new', sessionId: SESSION });
    await consoleOne.waitForEvent(
      (event) =>
        event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'started',
    );
    const promptId = 'prompt-1';
    consoleOne.sendCommand(promptId, { kind: 'prompt', sessionId: SESSION, text: 'hang' });
    await consoleOne.waitForEvent(
      (event) =>
        event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'turn_started',
    );
    hostOne.stop();
    await consoleOne.stop();

    const consoleTwo = await FakeConsole.start();
    const hostTwo = new SessionHost({
      agentId: AGENT_ID,
      channelUrl: consoleTwo.url(AGENT_ID),
      sessionCommand: [process.execPath, FAKE_ACP, 'hang'],
      home,
      log: logs.log,
      bootId: 'boot-b',
      singleInstance: false,
    });
    hostTwo.start();
    try {
      await consoleTwo.waitFor((frame) => frame.type === 'hello');
      await consoleTwo.waitForEvent(
        (event) =>
          event.type === 'lifecycle' && payload<{ state: string }>(event).state === 'turn_started',
      );
      consoleTwo.sendCommand(promptId, { kind: 'prompt', sessionId: SESSION, text: 'hang' });
      await consoleTwo.waitFor((frame) => frame.type === 'command_ack' && frame.id === promptId);
      await delay(200);
      expect(
        consoleTwo
          .eventFrames()
          .filter(
            (event) =>
              event.type === 'lifecycle' &&
              payload<{ state: string }>(event).state === 'turn_started',
          ),
      ).toHaveLength(1);
    } finally {
      hostTwo.stop();
      await consoleTwo.stop();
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
});
