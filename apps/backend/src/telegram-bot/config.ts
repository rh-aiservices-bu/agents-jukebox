// The Telegram bot's own env loader (#390, M28 28.5). Deliberately not
// `config.ts`: this process has no DB, no gateway and no SPA. It reads the
// two token FILES itself (`readFileSync`, never `db/connection.ts`, so the
// process pulls no `pg`) and fails loud naming the KEY and the PATH only —
// never the content (invariant 3).

import { readFileSync } from 'node:fs';

export interface TelegramBotConfig {
  /** TELEGRAM_BOT_TOKEN_PATH, >= 43 chars. */
  botToken: string;
  /** TELEGRAM_SERVICE_TOKEN_PATH, >= 43 chars (the SAME Secret key the
   *  console projects; both sides hash-compare it). */
  serviceToken: string;
  /** JUKEBOX_CONSOLE_URL, http(s) origin, no trailing slash. */
  consoleUrl: string;
  /** TELEGRAM_POLL_TIMEOUT_SECONDS, 1..50, default 25. */
  pollTimeoutSeconds: number;
  /** TELEGRAM_FEED_INTERVAL_SECONDS, 1..60, default 3. */
  feedIntervalSeconds: number;
}

const TOKEN_MIN_LENGTH = 43; // base64 of 32 random bytes
const POLL_TIMEOUT_DEFAULT = 25;
const POLL_TIMEOUT_MIN = 1;
const POLL_TIMEOUT_MAX = 50;
const FEED_INTERVAL_DEFAULT = 3;
const FEED_INTERVAL_MIN = 1;
const FEED_INTERVAL_MAX = 60;

const PLAIN_INT_PATTERN = /^[0-9]+$/;

function boundedIntEnv(
  env: Record<string, string | undefined>,
  key: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw === '') {
    return defaultValue;
  }
  const value = Number(raw);
  if (!PLAIN_INT_PATTERN.test(raw) || value < min || value > max) {
    // Key and accepted window only: the raw value can be a credential a
    // misconfigured operator pasted into the wrong key (invariant 3).
    throw new Error(`${key} is not an integer between ${min} and ${max}`);
  }
  return value;
}

/** Reads one token file. Errors name the env var and the PATH, never the
 *  content; a too-short value is refused without echoing it. */
function readTokenFile(env: Record<string, string | undefined>, key: string): string {
  const path = (env[key] ?? '').trim();
  if (path.length === 0) {
    throw new Error(`${key} is required (a mounted Secret file path)`);
  }
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch {
    throw new Error(`${key} file ${path} is not readable`);
  }
  const token = content.trim();
  if (token.length === 0) {
    throw new Error(`${key} file ${path} is empty`);
  }
  if (token.length < TOKEN_MIN_LENGTH) {
    throw new Error(
      `${key} file ${path} must contain at least ${TOKEN_MIN_LENGTH} characters (32 random bytes in base64)`,
    );
  }
  return token;
}

function parseConsoleUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('JUKEBOX_CONSOLE_URL is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('JUKEBOX_CONSOLE_URL must use http: or https:');
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('JUKEBOX_CONSOLE_URL must not carry credentials');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error('JUKEBOX_CONSOLE_URL must not carry a query or fragment');
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new Error('JUKEBOX_CONSOLE_URL must be an origin, with no path');
  }
  return url.origin;
}

export function loadTelegramBotConfig(env: Record<string, string | undefined>): TelegramBotConfig {
  const botToken = readTokenFile(env, 'TELEGRAM_BOT_TOKEN_PATH');
  const serviceToken = readTokenFile(env, 'TELEGRAM_SERVICE_TOKEN_PATH');
  const consoleUrlRaw = (env.JUKEBOX_CONSOLE_URL ?? '').trim();
  if (consoleUrlRaw.length === 0) {
    throw new Error('JUKEBOX_CONSOLE_URL is required (the in-cluster console Service origin)');
  }
  const consoleUrl = parseConsoleUrl(consoleUrlRaw);
  // The chart always sets it. A bot started without it, or with `full` (the
  // not-implemented mode), refuses to boot rather than run half-configured.
  const mode = (env.TELEGRAM_CHANNEL_MODE ?? '').trim();
  if (mode !== 'notifications') {
    throw new Error(
      'TELEGRAM_CHANNEL_MODE must be "notifications" (full conversation is not implemented)',
    );
  }
  return {
    botToken,
    serviceToken,
    consoleUrl,
    pollTimeoutSeconds: boundedIntEnv(
      env,
      'TELEGRAM_POLL_TIMEOUT_SECONDS',
      POLL_TIMEOUT_DEFAULT,
      POLL_TIMEOUT_MIN,
      POLL_TIMEOUT_MAX,
    ),
    feedIntervalSeconds: boundedIntEnv(
      env,
      'TELEGRAM_FEED_INTERVAL_SECONDS',
      FEED_INTERVAL_DEFAULT,
      FEED_INTERVAL_MIN,
      FEED_INTERVAL_MAX,
    ),
  };
}
