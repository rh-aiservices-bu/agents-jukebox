// The console's Telegram channel env loader (#390, M28 28.5). Its own
// loader, mirroring `maas-proxy/config.ts`: fail-loud, and every message
// names the KEY, never a value (a misconfigured operator can paste a
// credential into the wrong key — invariant 3).
//
// `TELEGRAM_CHANNEL_MODE` absent/empty = the channel is off: the console
// registers no channel route and the SPA renders nothing. Present must be
// exactly `notifications`; full conversation is a separately reviewed
// follow-up and fails boot rather than pretending.

import { TELEGRAM_USERNAME_PATTERN } from '@agents-jukebox/shared';

export interface TelegramChannelConsoleConfig {
  /** TELEGRAM_BOT_USERNAME, non-secret; absent = no t.me link in the SPA. */
  botUsername?: string;
  /** TELEGRAM_CHANNEL_NOTIFICATIONS_RETENTION_DAYS, 1..365, default 7. */
  notificationsRetentionDays: number;
}

/** The bound the console's retention sweep uses with the channel off (the
 *  chart then projects no `TELEGRAM_*` env): leftover `channel_notifications`
 *  rows must still expire after the documented default. */
export const TELEGRAM_NOTIFICATIONS_RETENTION_DAYS_DEFAULT = 7;
const NOTIFICATIONS_RETENTION_DAYS_MIN = 1;
const NOTIFICATIONS_RETENTION_DAYS_MAX = 365;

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

/** undefined = the channel is off. */
export function loadTelegramChannelConfig(
  env: Record<string, string | undefined>,
): TelegramChannelConsoleConfig | undefined {
  const mode = (env.TELEGRAM_CHANNEL_MODE ?? '').trim();
  if (mode.length === 0) {
    return undefined;
  }
  if (mode !== 'notifications') {
    throw new Error(
      'TELEGRAM_CHANNEL_MODE must be "notifications" (full conversation is not implemented)',
    );
  }
  // The gate reads the file itself (`loadAuthConfig`); this loader only
  // enforces the pairing, so an enabled channel can never boot without the
  // credential the service routes require.
  if ((env.TELEGRAM_CHANNEL_SERVICE_TOKEN_PATH ?? '').trim().length === 0) {
    throw new Error(
      'TELEGRAM_CHANNEL_SERVICE_TOKEN_PATH is required when TELEGRAM_CHANNEL_MODE is set',
    );
  }
  const config: TelegramChannelConsoleConfig = {
    notificationsRetentionDays: boundedIntEnv(
      env,
      'TELEGRAM_CHANNEL_NOTIFICATIONS_RETENTION_DAYS',
      TELEGRAM_NOTIFICATIONS_RETENTION_DAYS_DEFAULT,
      NOTIFICATIONS_RETENTION_DAYS_MIN,
      NOTIFICATIONS_RETENTION_DAYS_MAX,
    ),
  };
  const botUsername = (env.TELEGRAM_BOT_USERNAME ?? '').trim();
  if (botUsername.length > 0) {
    if (!TELEGRAM_USERNAME_PATTERN.test(botUsername)) {
      throw new Error(
        'TELEGRAM_BOT_USERNAME must be a Telegram bot username: a letter, then 4-31 letters/digits/underscores',
      );
    }
    config.botUsername = botUsername;
  }
  return config;
}
