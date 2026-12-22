import { describe, expect, it } from 'vitest';
import {
  agentSessionEventsPath,
  agentSessionPermissionPath,
  agentSessionStreamPath,
  agentSessionsPath,
  channelPathFor,
  channelUrlFor,
  checkSessionEvent,
  checkSessionEventDraft,
  consoleChannelHostname,
  consoleChannelPort,
  isChatDeclared,
  isConsoleChannelHost,
  isSessionCommand,
  isSessionEvent,
  isSessionEventDraft,
  isSessionFrame,
  SESSION_CHANNEL_BINARIES,
  SESSION_COMMAND_TOKEN_PATTERN,
  SESSION_ENV_NAMES,
  SESSION_EVENT_PAYLOAD_MAX_BYTES,
  SESSION_FRAME_MAX_BYTES,
  SESSION_HOST_PATH,
  SESSION_MESSAGE_MAX_BYTES,
  GITHUB_ACCESS_RESOLUTIONS,
  SESSION_PROTOCOL_VERSION,
  type SessionCommand,
  type SessionEvent,
  type SessionEventDraft,
  type SessionFrame,
  sessionPayloadBytes,
} from '../sessions.js';

function event(overrides: Partial<SessionEvent> = {}): SessionEvent {
  return {
    sessionId: 's0000000-0000-4000-8000-000000000001',
    seq: 1,
    hostEventId: 'host-1',
    type: 'status',
    at: '2026-12-04T12:00:00.000Z',
    payload: { state: 'idle' },
    ...overrides,
  } as SessionEvent;
}

function draft(overrides: Partial<SessionEventDraft> = {}): SessionEventDraft {
  const { seq: _seq, ...rest } = event();
  return { ...rest, ...overrides } as SessionEventDraft;
}

describe('session event union (#351)', () => {
  it('round-trips all seven kinds', () => {
    const samples: SessionEvent[] = [
      event({
        type: 'message',
        payload: {
          role: 'agent',
          text: 'hi',
          final: true,
          messageId: 'm1',
          author: { sub: 'agent', name: 'Agent' },
        },
      }),
      event({
        type: 'tool',
        payload: { callId: 'c1', name: 'bash', state: 'finished', summary: 'ls', outcome: 'ok' },
      }),
      event({
        type: 'permission',
        payload: {
          requestId: 'r1',
          state: 'decided',
          options: ['allow_once', 'allow_session', 'deny'],
          decision: 'allow_once',
          decidedBy: 'alice',
          decidedByName: 'Alice',
          description: 'write a file',
        },
      }),
      event({ type: 'status', payload: { state: 'working', detail: 'turn started' } }),
      event({ type: 'file', payload: { path: 'a.txt', change: 'modified', bytes: 12 } }),
      event({
        type: 'usage',
        payload: { inputTokens: 1, outputTokens: 2, totalTokens: 3, model: 'm' },
      }),
      event({
        type: 'lifecycle',
        payload: { state: 'resumed', harnessSessionId: 'ses_1', reason: 'reconnect' },
      }),
      event({
        type: 'lifecycle',
        payload: { state: 'started', harnessSessionId: 'ses_2', continuesFrom: 'ses_1' },
      }),
    ];

    for (const sample of samples) {
      expect(checkSessionEvent(sample)).toEqual({ ok: true, event: sample });
      expect(isSessionEvent(sample)).toBe(true);
    }
    expect(new Set(samples.map((sample) => sample.type)).size).toBe(7);
  });

  it('accepts an optional thinking kind and rejects an unknown one', () => {
    const thinking = event({
      type: 'message',
      payload: { role: 'agent', text: 'weighing the options', final: false, kind: 'thinking' },
    });
    expect(checkSessionEvent(thinking).ok).toBe(true);

    expect(
      checkSessionEvent({
        ...thinking,
        payload: { ...thinking.payload, kind: 'reasoning' },
      }),
    ).toEqual({ ok: false, reason: 'invalid_shape' });
  });

  it('a decided permission without decidedByName still validates (events stored before the fix)', () => {
    const stored = event({
      type: 'permission',
      payload: { requestId: 'r1', state: 'decided', decision: 'deny', decidedBy: 'alice-sub' },
    });
    expect(checkSessionEvent(stored).ok).toBe(true);
  });

  it('accepts a payload of exactly the bound and rejects one byte more', () => {
    const empty = { role: 'agent', text: '', final: true } as const;
    const filler = 'x'.repeat(
      SESSION_EVENT_PAYLOAD_MAX_BYTES - sessionPayloadBytes({ payload: empty }),
    );
    const atBound = event({ type: 'message', payload: { ...empty, text: filler } });
    expect(sessionPayloadBytes(atBound)).toBe(SESSION_EVENT_PAYLOAD_MAX_BYTES);
    expect(checkSessionEvent(atBound).ok).toBe(true);

    const overBound = event({ type: 'message', payload: { ...empty, text: `${filler}x` } });
    expect(checkSessionEvent(overBound)).toEqual({ ok: false, reason: 'too_large' });
  });

  it('names an unknown type and a missing base field distinctly', () => {
    expect(checkSessionEvent({ ...event(), type: 'mystery', payload: {} })).toEqual({
      ok: false,
      reason: 'unknown_type',
    });

    const { sessionId: _sessionId, ...withoutSession } = event();
    expect(checkSessionEvent(withoutSession)).toEqual({ ok: false, reason: 'invalid_shape' });

    const { at: _at, ...withoutAt } = event();
    expect(checkSessionEvent(withoutAt)).toEqual({ ok: false, reason: 'invalid_shape' });

    expect(checkSessionEvent({ ...event(), payload: { state: 'sleeping' } })).toEqual({
      ok: false,
      reason: 'invalid_shape',
    });

    expect(
      checkSessionEvent({
        ...event(),
        type: 'lifecycle',
        payload: { state: 'started', harnessSessionId: 'ses_2', continuesFrom: 3 },
      }),
    ).toEqual({ ok: false, reason: 'invalid_shape' });
  });

  it('a draft has no seq: it passes the draft check and fails the event check', () => {
    const sample = draft();
    expect(isSessionEventDraft(sample)).toBe(true);
    expect(checkSessionEventDraft(sample)).toEqual({ ok: true, event: sample });
    expect(isSessionEvent(sample)).toBe(false);
    expect(checkSessionEvent(sample)).toEqual({ ok: false, reason: 'invalid_shape' });
  });
});

describe('session frames and commands (#351)', () => {
  it('validates every frame kind', () => {
    const frames: SessionFrame[] = [
      { type: 'hello', protocol: SESSION_PROTOCOL_VERSION, agentId: 'a1' },
      { type: 'event', event: draft() },
      { type: 'ack', sessionId: 's1', upTo: 3, hostEventId: 'host-3' },
      { type: 'ack', sessionId: 's1', upTo: 0, hostEventId: '' },
      { type: 'revoked', sessionId: 's1', reason: 'session_deleted' },
      { type: 'revoked', sessionId: 's1', reason: 'session_not_found' },
      {
        type: 'command',
        id: '00000000-0000-4000-8000-000000000001',
        command: { kind: 'prompt', sessionId: 's1', text: 'hi' },
      },
      { type: 'command_ack', id: '00000000-0000-4000-8000-000000000001' },
      {
        type: 'github_access_request',
        requestId: '00000000-0000-4000-8000-000000000002',
        repository: 'owner/repo',
      },
      {
        type: 'github_access_reply',
        requestId: '00000000-0000-4000-8000-000000000002',
        state: 'pending',
      },
      {
        type: 'github_access_reply',
        requestId: '00000000-0000-4000-8000-000000000002',
        state: 'needs_grant',
      },
    ];
    for (const frame of frames) {
      expect(isSessionFrame(frame)).toBe(true);
    }
  });

  it('accepts every github access resolution and rejects a stray one', () => {
    const id = '00000000-0000-4000-8000-000000000002';
    for (const state of GITHUB_ACCESS_RESOLUTIONS) {
      expect(isSessionFrame({ type: 'github_access_reply', requestId: id, state })).toBe(true);
    }
    expect(isSessionFrame({ type: 'github_access_reply', requestId: id, state: 'granted' })).toBe(
      false,
    );
    expect(
      isSessionFrame({ type: 'github_access_request', requestId: id, repository: 'Owner/Repo' }),
    ).toBe(false);
    expect(
      isSessionFrame({
        type: 'github_access_request',
        requestId: id,
        repository: 'owner/repo/extra',
      }),
    ).toBe(false);
    expect(
      isSessionFrame({ type: 'github_access_request', requestId: id, repository: '../etc' }),
    ).toBe(false);
  });

  it('rejects a malformed frame and an unknown discriminator', () => {
    expect(isSessionFrame({ type: 'hello', protocol: '1', agentId: 'a1' })).toBe(false);
    expect(isSessionFrame({ type: 'ack', sessionId: 's1', upTo: -1, hostEventId: 'h' })).toBe(
      false,
    );
    expect(isSessionFrame({ type: 'event', event: { ...draft(), type: 'mystery' } })).toBe(false);
    expect(isSessionFrame({ type: 'revoked', sessionId: 's1', reason: 'owner' })).toBe(false);
    expect(isSessionFrame({ type: 'revoked', sessionId: '', reason: 'session_deleted' })).toBe(
      false,
    );
    expect(isSessionFrame({ type: 'mystery' })).toBe(false);
    expect(isSessionFrame(null)).toBe(false);
  });

  it('validates all five command kinds and their fields', () => {
    const commands: SessionCommand[] = [
      { kind: 'session_new', sessionId: 's1' },
      { kind: 'session_new', sessionId: 's1', continuesFrom: 'ses_1' },
      { kind: 'session_load', sessionId: 's1', harnessSessionId: 'ses_1' },
      { kind: 'prompt', sessionId: 's1', harnessSessionId: 'ses_1', text: 'hi' },
      { kind: 'cancel', sessionId: 's1' },
      { kind: 'permission_decision', sessionId: 's1', requestId: 'r1', decision: 'deny' },
    ];
    for (const command of commands) {
      expect(isSessionCommand(command)).toBe(true);
    }
    expect(isSessionCommand({ kind: 'session_new' })).toBe(false);
    expect(isSessionCommand({ kind: 'session_new', sessionId: 's1', continuesFrom: 7 })).toBe(
      false,
    );
    expect(
      isSessionCommand({
        kind: 'permission_decision',
        sessionId: 's1',
        requestId: 'r1',
        decision: 'always',
      }),
    ).toBe(false);
    expect(isSessionCommand({ kind: 'prompt', sessionId: 's1', text: 42 })).toBe(false);
  });

  it('requires string identities on install commands and results', () => {
    const revision = 'a'.repeat(40);
    const command = {
      kind: 'install_skills',
      installId: 'install-1',
      skillId: 'demo',
      revision,
      chunkIndex: 0,
      chunks: 1,
      done: true,
      entry: { path: 'SKILL.md', mode: 0o644, bytesBase64: '' },
    };
    expect(isSessionCommand(command)).toBe(true);
    expect(isSessionCommand({ ...command, skillId: ['demo'] })).toBe(false);
    expect(isSessionCommand({ ...command, revision: 0 })).toBe(false);
    expect(isSessionCommand({ ...command, installId: ['install-1'] })).toBe(false);

    const result = {
      type: 'skill_installed',
      installId: 'install-1',
      skillId: 'demo',
      revision,
      ok: true,
    };
    expect(isSessionFrame(result)).toBe(true);
    expect(isSessionFrame({ ...result, skillId: ['demo'] })).toBe(false);
    expect(isSessionFrame({ ...result, revision: 0 })).toBe(false);
    expect(isSessionFrame({ ...result, installId: {} })).toBe(false);
  });
});

describe('channel constants and the endpoint predicate (#351)', () => {
  it('pins the shared caps and the host binary', () => {
    expect(SESSION_EVENT_PAYLOAD_MAX_BYTES).toBe(245_760);
    expect(SESSION_FRAME_MAX_BYTES).toBe(262_144);
    expect(SESSION_MESSAGE_MAX_BYTES).toBe(32_768);
    expect(SESSION_PROTOCOL_VERSION).toBe(3);
    expect(SESSION_HOST_PATH).toBe('/usr/local/bin/jukebox-session-host');
    expect(SESSION_CHANNEL_BINARIES).toEqual([SESSION_HOST_PATH]);
    expect(SESSION_ENV_NAMES).toEqual({
      channelUrl: 'JUKEBOX_CHANNEL_URL',
      agentId: 'JUKEBOX_AGENT_ID',
      sessionCommand: 'JUKEBOX_SESSION_COMMAND',
      permissionTimeout: 'JUKEBOX_PERMISSION_TIMEOUT_S',
      harnessKey: 'JUKEBOX_HARNESS',
    });
  });

  it('builds wss:// for https and ws:// only for a loopback origin', () => {
    expect(channelUrlFor('https://console.example', 'a1')).toBe(
      'wss://console.example/agent-channel/a1',
    );
    expect(channelUrlFor('https://console.example:8443', 'a/b')).toBe(
      'wss://console.example:8443/agent-channel/a%2Fb',
    );
    expect(channelUrlFor('http://localhost:3000', 'a1')).toBe(
      'ws://localhost:3000/agent-channel/a1',
    );
    expect(channelUrlFor('http://127.0.0.1:3000', 'a1')).toBe(
      'ws://127.0.0.1:3000/agent-channel/a1',
    );
    expect(() => channelUrlFor('http://console.example', 'a1')).toThrow(/loopback/);
    expect(() => channelUrlFor('not a url', 'a1')).toThrow();
  });

  it('derives the console host and endpoint port from AUTH_PUBLIC_URL', () => {
    expect(consoleChannelHostname('https://Console.Example:8443')).toBe('console.example');
    expect(consoleChannelHostname('not a url')).toBeUndefined();
    expect(consoleChannelPort('https://console.example')).toBe(443);
    expect(consoleChannelPort('https://console.example:8443')).toBe(8443);
    expect(consoleChannelPort('not a url')).toBeUndefined();
  });

  it('matches only the console host across case, port, IPv6 and a trailing dot', () => {
    const origin = 'https://console.example';
    expect(isConsoleChannelHost('console.example', origin)).toBe(true);
    expect(isConsoleChannelHost('Console.Example.', origin)).toBe(true);
    expect(isConsoleChannelHost(' console.example:8443 ', origin)).toBe(true);
    expect(isConsoleChannelHost('other.example', origin)).toBe(false);
    expect(isConsoleChannelHost('console.example', 'not a url')).toBe(false);
    expect(isConsoleChannelHost('[::1]:8443', 'https://[::1]')).toBe(true);
  });

  it('builds session API paths with encoded ids and the after cursor', () => {
    expect(agentSessionsPath('a/b')).toBe('/api/agents/a%2Fb/sessions');
    expect(agentSessionEventsPath('a1', 's1')).toBe('/api/agents/a1/sessions/s1/events');
    expect(agentSessionEventsPath('a1', 's1', 0)).toBe('/api/agents/a1/sessions/s1/events?after=0');
    expect(agentSessionStreamPath('a1', 's1', 7)).toBe('/api/agents/a1/sessions/s1/stream?after=7');
    expect(agentSessionPermissionPath('a1', 's1', 'r/1')).toBe(
      '/api/agents/a1/sessions/s1/permissions/r%2F1',
    );
    expect(channelPathFor('a1')).toBe('/agent-channel/a1');
  });

  it('accepts only bare words and flags as a session command token', () => {
    for (const token of ['opencode', 'acp', '-x', '--model', '--flag=value', 'a/b:c@d']) {
      expect(SESSION_COMMAND_TOKEN_PATTERN.test(token)).toBe(true);
    }
    for (const token of ['a b', 'name=value', '$(rm)', 'a;b', '--flag=two words']) {
      expect(SESSION_COMMAND_TOKEN_PATTERN.test(token)).toBe(false);
    }
  });

  it('isChatDeclared needs chat plus a valid non-empty command', () => {
    expect(
      isChatDeclared({ interfaces: ['terminal', 'chat'], sessionCommand: ['opencode', 'acp'] }),
    ).toBe(true);
    expect(isChatDeclared({ interfaces: ['terminal'], sessionCommand: ['opencode', 'acp'] })).toBe(
      false,
    );
    expect(isChatDeclared({ interfaces: ['chat'], sessionCommand: [] })).toBe(false);
    expect(
      isChatDeclared({ interfaces: ['chat'], sessionCommand: ['opencode', 'bad token'] }),
    ).toBe(false);
    expect(isChatDeclared({ interfaces: ['chat'], sessionCommand: null })).toBe(false);
  });
});
