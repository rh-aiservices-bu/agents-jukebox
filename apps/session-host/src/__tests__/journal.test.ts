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
    journal.appendCommand('cmd-1');

    journal.acknowledge('s1', 2, second.hostEventId);
    expect(journal.pendingEvents('s1').map((record) => record.hostEventId)).toEqual([
      third.hostEventId,
    ]);
    expect(journal.pendingEvents('s2').map((record) => record.hostEventId)).toEqual([
      other.hostEventId,
    ]);
    expect(journal.hasCommand('cmd-1')).toBe(true);
    expect(first.hostEventId).not.toBe(second.hostEventId);

    const reopened = Journal.open({ dir, agentId: 'a1', bootId: 'other-boot' });
    expect(reopened.pendingEvents('s1').map((record) => record.hostEventId)).toEqual([
      third.hostEventId,
    ]);
    expect(reopened.pendingEvents('s2').map((record) => record.hostEventId)).toEqual([
      other.hostEventId,
    ]);
    expect(reopened.hasCommand('cmd-1')).toBe(true);
  });

  it('revokes only one session’s events and keeps the other session and command ids', () => {
    const dir = tempDir();
    const journal = Journal.open({ dir, agentId: 'a1', bootId: 'boot' });
    const first = journal.appendEvent(draft('s1', journal.nextHostEventId()));
    const second = journal.appendEvent(draft('s1', journal.nextHostEventId()));
    const other = journal.appendEvent(draft('s2', journal.nextHostEventId()));
    journal.appendCommand('cmd-1');

    journal.revoke('s1');
    expect(journal.pendingEvents('s1')).toEqual([]);
    expect(journal.pendingEvents('s2').map((record) => record.hostEventId)).toEqual([
      other.hostEventId,
    ]);
    expect(journal.hasCommand('cmd-1')).toBe(true);

    // The rewrite is durable: a restart must not replay the revoked session.
    const reopened = Journal.open({ dir, agentId: 'a1', bootId: 'other-boot' });
    expect(reopened.pendingEvents('s1')).toEqual([]);
    expect(reopened.pendingEvents('s2').map((record) => record.hostEventId)).toEqual([
      other.hostEventId,
    ]);
    expect(reopened.hasCommand('cmd-1')).toBe(true);
    expect(first.hostEventId).not.toBe(second.hostEventId);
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
