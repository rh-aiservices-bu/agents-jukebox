// Composed environment (#352). The four SESSION_ENV_NAMES values plus HOME
// and the journal cap are read, and `JUKEBOX_CHANNEL_TOKEN` when the
// supervisor injected it: its value is the `openshell:resolve:env:` placeholder
// that the egress proxy substitutes in the WebSocket handshake (S18). The real
// secret never reaches this process.
import { homedir } from 'node:os';

import { DEFAULT_JOURNAL_MAX_BYTES } from './journal.js';

export interface HostConfig {
  agentId: string;
  channelUrl: string;
  sessionCommand: string[];
  home: string;
  permissionTimeoutS: number;
  journalMaxBytes: number;
  /** The provider placeholder; absent in tests and non-provider runs. */
  channelToken?: string;
}

export class ConfigError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = 'ConfigError';
    this.code = code;
  }
}

export function readConfig(env: NodeJS.ProcessEnv): HostConfig {
  const agentId = required(env, 'JUKEBOX_AGENT_ID');
  const channelUrl = required(env, 'JUKEBOX_CHANNEL_URL');
  const sessionCommand = parseCommand(required(env, 'JUKEBOX_SESSION_COMMAND'));
  validateChannelUrl(channelUrl, agentId);
  const channelToken = env.JUKEBOX_CHANNEL_TOKEN;
  return {
    agentId,
    channelUrl,
    sessionCommand,
    home: env.HOME ?? homedir(),
    permissionTimeoutS: positiveInt(env, 'JUKEBOX_PERMISSION_TIMEOUT_S', 300),
    journalMaxBytes: positiveInt(env, 'JUKEBOX_JOURNAL_MAX_BYTES', DEFAULT_JOURNAL_MAX_BYTES),
    ...(channelToken === undefined || channelToken.length === 0 ? {} : { channelToken }),
  };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim().length === 0) {
    throw new ConfigError(`missing_${name.toLowerCase()}`);
  }
  return value;
}

function parseCommand(raw: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ConfigError('invalid_session_command');
  }
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((token) => typeof token === 'string' && token.length > 0)
  ) {
    throw new ConfigError('invalid_session_command');
  }
  return value;
}

function validateChannelUrl(raw: string, agentId: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError('invalid_channel_url');
  }
  if (url.protocol !== 'wss:' && url.protocol !== 'ws:') {
    throw new ConfigError('invalid_channel_url');
  }
  const match = /^\/agent-channel\/([^/]+)$/.exec(url.pathname);
  if (match === null || decodeURIComponent(match[1] ?? '') !== agentId) {
    throw new ConfigError('channel_url_agent_mismatch');
  }
}

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim().length === 0) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`invalid_${name.toLowerCase()}`);
  }
  return value;
}
