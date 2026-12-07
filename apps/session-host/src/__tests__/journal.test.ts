import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionEventDraft } from '@agents-jukebox/shared';
import { afterEach, describe, expect, it } from 'vitest';

import { Journal } from '../journal.js';

const homes: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'jukebox-journal-'));
  homes.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of homes.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function draft(sessionId: string, hostEventId: string): SessionEventDraft {
  return {
    sessionId,
    hostEventId,
    type: 'status',
    at: '2026-12-04T12:00:00.000Z',
    payload: { state: 'working' },
  };
}

describe('journal (#352)', () => {
  it('appends, reloads and trims one session through an ack, preserving the others', () => {
    const dir = tempDir();
    const journal = Journal.open({ dir, agentId: 'a1', bootId: 'boot' });
    const first = journal.appendEvent(draft('s1', journal.nextHostEventId()));
    const other = journal.appendEvent(draft('s2', journal.nextHostEventId()));
    const second = journal.appendEvent(draft('s1', journal.nextHostEventId()));
    const third = journal.appendEvent(draft('s1', journal.nextHostEventId()));
    journal.appendCommandStarted('cmd-1');
    journal.appendCommandCompleted('cmd-2');

    journal.acknowledge('s1', 2, second.hostEventId);
    expect(journal.pendingEvents('s1').map((record) => record.hostEventId)).toEqual([
      third.hostEventId,
    ]);
    expect(journal.pendingEvents('s2').map((record) => record.hostEventId)).toEqual([
      other.hostEventId,
    ]);
    expect(journal.commandState('cmd-1')).toBe('started');
    expect(journal.commandState('cmd-2')).toBe('completed');
    expect(first.hostEventId).not.toBe(second.hostEventId);

    const reopened = Journal.open({ dir, agentId: 'a1', bootId: 'other-boot' });
    expect(reopened.pendingEvents('s1').map((record) => record.hostEventId)).toEqual([
      third.hostEventId,
    ]);
    expect(reopened.pendingEvents('s2').map((record) => record.hostEventId)).toEqual([
      other.hostEventId,
    ]);
    expect(reopened.commandState('cmd-1')).toBe('started');
    expect(reopened.commandState('cmd-2')).toBe('completed');
  });

  it('reads a pre-r9 command record as started and the last phase as current (#374 fix r9)', () => {
    const dir = tempDir();
    const path = join(dir, 'journal-a1.ndjson');
    writeFileSync(
      path,
      `${[
        JSON.stringify({ v: 1, commandId: 'legacy-1' }),
        JSON.stringify({ v: 1, commandId: 'cmd-1', state: 'started' }),
        JSON.stringify({ v: 1, commandId: 'cmd-1', state: 'completed' }),
      ].join('\n')}\n`,
    );
    const journal = Journal.open({ dir, agentId: 'a1', bootId: 'boot' });
    // The pre-r9 record was written before execution under the at-most-once
    // rule; the replay re-executes it instead of presuming it ran.
    expect(journal.commandState('legacy-1')).toBe('started');
    expect(journal.commandState('cmd-1')).toBe('completed');
    expect(journal.commandState('never-seen')).toBeUndefined();
    journal.appendCommandStarted('cmd-2');
    expect(Journal.open({ dir, agentId: 'a1', bootId: 'boot-2' }).commandState('cmd-2')).toBe(
      'started',
    );
  });

  it('revokes only one session’s events and keeps the other session and command phases', () => {
    const dir = tempDir();
    const journal = Journal.open({ dir, agentId: 'a1', bootId: 'boot' });
    const first = journal.appendEvent(draft('s1', journal.nextHostEventId()));
    const second = journal.appendEvent(draft('s1', journal.nextHostEventId()));
    const other = journal.appendEvent(draft('s2', journal.nextHostEventId()));
    journal.appendCommandStarted('cmd-1');

    journal.revoke('s1');
    expect(journal.pendingEvents('s1')).toEqual([]);
    expect(journal.pendingEvents('s2').map((record) => record.hostEventId)).toEqual([
      other.hostEventId,
    ]);
    expect(journal.commandState('cmd-1')).toBe('started');

    // The rewrite is durable: a restart must not replay the revoked session.
    const reopened = Journal.open({ dir, agentId: 'a1', bootId: 'other-boot' });
    expect(reopened.pendingEvents('s1')).toEqual([]);
    expect(reopened.pendingEvents('s2').map((record) => record.hostEventId)).toEqual([
      other.hostEventId,
    ]);
    expect(reopened.commandState('cmd-1')).toBe('started');
    expect(first.hostEventId).not.toBe(second.hostEventId);
  });

  it('keeps a turn-ownership record through the ack that trims its event (#374 fix r6)', () => {
    const dir = tempDir();
    const journal = Journal.open({ dir, agentId: 'a1', bootId: 'boot-a' });
    journal.appendTurn('s1', 'boot-a', true);
    const start = journal.appendEvent(draft('s1', journal.nextHostEventId()));
    journal.appendTurn('s1', 'boot-a', false);
    journal.appendTurn('s1', 'boot-a', true);

    // The console ACKs the persisted start: its event line goes, the record
    // stays, and the bytes it occupies never count against the event cap.
    journal.acknowledge('s1', 1, start.hostEventId);
    expect(journal.pendingEvents('s1')).toEqual([]);
    expect(journal.pendingBytes()).toBe(0);

    // A restart parses the records; the latest per session is the evidence.
    const reopened = Journal.open({ dir, agentId: 'a1', bootId: 'boot-b' });
    expect(reopened.incarnationId).toBe('boot-b');
    expect(reopened.latestTurns().get('s1')).toEqual({ hostId: 'boot-a', open: true });

    reopened.revoke('s1');
    expect(reopened.latestTurns().has('s1')).toBe(false);
    expect(Journal.open({ dir, agentId: 'a1' }).latestTurns().size).toBe(0);
  });

  it('is a no-op for an ack whose hostEventId is no longer in the journal', () => {
    const dir = tempDir();
    const journal = Journal.open({ dir, agentId: 'a1', bootId: 'boot' });
    const record = journal.appendEvent(draft('s1', journal.nextHostEventId()));
    journal.acknowledge('s1', 1, record.hostEventId);
    journal.acknowledge('s1', 1, record.hostEventId);
    expect(journal.pendingEvents()).toEqual([]);
  });

  it('truncates a corrupt tail and skips unparsable complete lines', () => {
    const dir = tempDir();
    const path = join(dir, 'journal-a1.ndjson');
    const good = JSON.stringify({
      v: 1,
      hostEventId: 'boot-1',
      sessionId: 's1',
      event: draft('s1', 'boot-1'),
    });
    writeFileSync(path, `${good}\nnot-json\n{"v":1,"hostEventId":"boot-2"`);
    const journal = Journal.open({ dir, agentId: 'a1', bootId: 'new' });
    expect(journal.pendingEvents().map((record) => record.hostEventId)).toEqual(['boot-1']);
    const text = readFileSync(path, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    expect(text).toContain('boot-1');
    expect(text).not.toContain('not-json');
  });

  it('reports the cap from unacked event bytes', () => {
    const dir = tempDir();
    const journal = Journal.open({ dir, agentId: 'a1', maxBytes: 200, bootId: 'boot' });
    expect(journal.isFull()).toBe(false);
    journal.appendEvent(draft('s1', journal.nextHostEventId()));
    expect(journal.pendingBytes()).toBeGreaterThan(0);
    journal.appendEvent(draft('s1', journal.nextHostEventId()));
    expect(journal.isFull()).toBe(true);
  });
});
