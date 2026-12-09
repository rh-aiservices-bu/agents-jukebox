// #390 — the bot's env loader: token files by PATH only, the console origin,
// the mode gate and the two bounds. Every error names a KEY or a PATH, never
// a value (invariant 3).

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { loadTelegramBotConfig } from '../telegram-bot/config.js';

const dir = mkdtempSync(join(tmpdir(), 'telegram-bot-config-'));
const TOKEN = 'a'.repeat(43);

function tokenFile(name: string, content = TOKEN): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

const BOT_PATH = tokenFile('bot-token');
const SERVICE_PATH = tokenFile('service-token');

function env(overrides: Record<string, string | undefined> = {}): Record<string, string> {
  return {
    TELEGRAM_BOT_TOKEN_PATH: BOT_PATH,
    TELEGRAM_SERVICE_TOKEN_PATH: SERVICE_PATH,
    JUKEBOX_CONSOLE_URL: 'http://agents-jukebox-console:3000',
    TELEGRAM_CHANNEL_MODE: 'notifications',
    ...(overrides as Record<string, string>),
  };
}

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('loadTelegramBotConfig (#390)', () => {
  it('accepts the defaults and never exposes a token in the result', () => {
    const config = loadTelegramBotConfig(env());
    expect(config.pollTimeoutSeconds).toBe(25);
    expect(config.feedIntervalSeconds).toBe(3);
    expect(config.consoleUrl).toBe('http://agents-jukebox-console:3000');
    expect(config.botToken).toBe(TOKEN);
    expect(config.serviceToken).toBe(TOKEN);
  });

  it('refuses a missing token path, naming the key and never a value', () => {
    const cases: Array<[Record<string, string | undefined>, string]> = [
      [{ TELEGRAM_BOT_TOKEN_PATH: undefined }, 'TELEGRAM_BOT_TOKEN_PATH'],
      [{ TELEGRAM_SERVICE_TOKEN_PATH: undefined }, 'TELEGRAM_SERVICE_TOKEN_PATH'],
    ];
    for (const [override, key] of cases) {
      let message = '';
      try {
        loadTelegramBotConfig(env(override));
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain(key);
      expect(message).not.toContain(TOKEN);
    }
  });

  it('refuses a 42-character token file and accepts 43 and 64', () => {
    const short = tokenFile('short-token', 'a'.repeat(42));
    expect(() => loadTelegramBotConfig(env({ TELEGRAM_BOT_TOKEN_PATH: short }))).toThrow(
      /TELEGRAM_BOT_TOKEN_PATH/,
    );
    expect(() =>
      loadTelegramBotConfig(env({ TELEGRAM_BOT_TOKEN_PATH: tokenFile('ok43', 'b'.repeat(43)) })),
    ).not.toThrow();
    expect(() =>
      loadTelegramBotConfig(env({ TELEGRAM_BOT_TOKEN_PATH: tokenFile('ok64', 'c'.repeat(64)) })),
    ).not.toThrow();
    // The refused value never appears in the error.
    try {
      loadTelegramBotConfig(env({ TELEGRAM_BOT_TOKEN_PATH: short }));
    } catch (err) {
      expect((err as Error).message).not.toContain('a'.repeat(42));
    }
  });

  it('validates JUKEBOX_CONSOLE_URL as an http(s) origin with no path or credentials', () => {
    for (const value of [
      'https://console.example',
      'http://agents-jukebox-console:3000',
      'https://console.example/',
    ]) {
      expect(loadTelegramBotConfig(env({ JUKEBOX_CONSOLE_URL: value })).consoleUrl).toBe(
        new URL(value).origin,
      );
    }
    for (const value of [
      'https://console.example/path',
      'https://console.example?x=1',
      'https://console.example#f',
      'https://user:pass@console.example',
      'ftp://console.example',
      'not a url',
    ]) {
      expect(() => loadTelegramBotConfig(env({ JUKEBOX_CONSOLE_URL: value })), value).toThrow(
        /JUKEBOX_CONSOLE_URL/,
      );
    }
  });

  it('requires TELEGRAM_CHANNEL_MODE=notifications', () => {
    expect(() => loadTelegramBotConfig(env({ TELEGRAM_CHANNEL_MODE: undefined }))).toThrow(
      /TELEGRAM_CHANNEL_MODE/,
    );
    expect(() => loadTelegramBotConfig(env({ TELEGRAM_CHANNEL_MODE: 'full' }))).toThrow(
      /TELEGRAM_CHANNEL_MODE/,
    );
    expect(() =>
      loadTelegramBotConfig(env({ TELEGRAM_CHANNEL_MODE: 'notifications' })),
    ).not.toThrow();
  });

  it('bounds the poll timeout 1..50 and the feed interval 1..60', () => {
    for (const value of ['0', '51', 'x']) {
      expect(() => loadTelegramBotConfig(env({ TELEGRAM_POLL_TIMEOUT_SECONDS: value }))).toThrow(
        /TELEGRAM_POLL_TIMEOUT_SECONDS/,
      );
    }
    expect(
      loadTelegramBotConfig(env({ TELEGRAM_POLL_TIMEOUT_SECONDS: '1' })).pollTimeoutSeconds,
    ).toBe(1);
    expect(
      loadTelegramBotConfig(env({ TELEGRAM_POLL_TIMEOUT_SECONDS: '50' })).pollTimeoutSeconds,
    ).toBe(50);
    for (const value of ['0', '61', 'x']) {
      expect(() => loadTelegramBotConfig(env({ TELEGRAM_FEED_INTERVAL_SECONDS: value }))).toThrow(
        /TELEGRAM_FEED_INTERVAL_SECONDS/,
      );
    }
  });
});
