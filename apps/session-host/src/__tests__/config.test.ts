import { describe, expect, it } from 'vitest';

import { ConfigError, readConfig } from '../config.js';

const BASE = {
  JUKEBOX_AGENT_ID: 'a1',
  JUKEBOX_CHANNEL_URL: 'wss://console.example/agent-channel/a1',
  JUKEBOX_SESSION_COMMAND: '["opencode","acp"]',
  HOME: '/tmp/session-host-home',
  JUKEBOX_CHANNEL_TOKEN: 'openshell:resolve:env:1_JUKEBOX_CHANNEL_TOKEN',
};

describe('composed env (#352)', () => {
  it('parses the composed values and carries the provider placeholder', () => {
    const config = readConfig(BASE);
    expect(config).toEqual({
      agentId: 'a1',
      channelUrl: 'wss://console.example/agent-channel/a1',
      sessionCommand: ['opencode', 'acp'],
      home: '/tmp/session-host-home',
      permissionTimeoutS: 300,
      journalMaxBytes: 67_108_864,
      harness: 'ocbox',
      channelToken: 'openshell:resolve:env:1_JUKEBOX_CHANNEL_TOKEN',
    });
    // The supervisor's placeholder is the only token shape this process sees.
    expect(config.channelToken).toMatch(/^openshell:resolve:env:/);
  });

  it('omits the token when the supervisor injected none', () => {
    const { JUKEBOX_CHANNEL_TOKEN: _omit, ...noToken } = BASE;
    expect(readConfig(noToken).channelToken).toBeUndefined();
  });

  it('accepts overrides and rejects a URL whose agent does not match', () => {
    const config = readConfig({
      ...BASE,
      JUKEBOX_PERMISSION_TIMEOUT_S: '120',
      JUKEBOX_JOURNAL_MAX_BYTES: '1024',
    });
    expect(config.permissionTimeoutS).toBe(120);
    expect(config.journalMaxBytes).toBe(1024);
    expect(() =>
      readConfig({ ...BASE, JUKEBOX_CHANNEL_URL: 'wss://console.example/agent-channel/a2' }),
    ).toThrow(ConfigError);
  });

  it('parses JUKEBOX_HARNESS and rejects an unknown key (#378)', () => {
    expect(readConfig({ ...BASE, JUKEBOX_HARNESS: 'hmbox' }).harness).toBe('hmbox');
    // Absent or empty is a pre-#378 console: keep the OpenCode behaviour.
    expect(readConfig({ ...BASE, JUKEBOX_HARNESS: '' }).harness).toBe('ocbox');
    expect(() => readConfig({ ...BASE, JUKEBOX_HARNESS: 'foobox' })).toThrow(ConfigError);
  });

  it('rejects missing fields and a non-JSON command', () => {
    expect(() => readConfig({ ...BASE, JUKEBOX_AGENT_ID: '' })).toThrow(ConfigError);
    expect(() => readConfig({ ...BASE, JUKEBOX_SESSION_COMMAND: 'opencode acp' })).toThrow(
      ConfigError,
    );
    expect(() => readConfig({ ...BASE, JUKEBOX_PERMISSION_TIMEOUT_S: '0' })).toThrow(ConfigError);
  });
});
