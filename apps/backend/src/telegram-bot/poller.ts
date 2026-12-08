// The bot's two loops (#390, M28 28.5; the `sessions/retention.ts`
// start/stop shape). One AbortController; `stop()` aborts it and awaits both
// loops, so SIGTERM never waits on a long poll.
//
// Updates: a startup `offset:-1` drain (a restart deliberately drops the
// pre-restart backlog — a lost code is re-minted), then long polling in
// memory only, with a 5 s abortable backoff on a thrown error. A code-shaped
// DM is a claim attempt and carries the spike's per-Telegram-account window
// (5 per rolling 10 minutes, S24 Q1): an over-limit attempt gets the fixed
// throttled reply without a console call. That window is in-memory and
// pod-local — the bot is the chart's singleton (`replicas: 1`,
// `strategy: Recreate`), so a restart forgets it early; the console route's
// own 10/min bucket remains the cross-restart bound. Feed: one console read
// every `feedIntervalSeconds`, sequential sends with a fixed 50 ms gap
// between chats (Telegram's ~30 users/s bulk ceiling), one `retry_after`
// retry, at-most-once (the cursor already advanced; the console is truth).
//
// Every log line carries ids, `kind` and a fixed error code only — never
// message text, an agent name, a console URL, the bot token or the service
// token (invariants 3 and 9).

import {
  normalizeTelegramLinkCode,
  TELEGRAM_FEED_LIMIT_DEFAULT,
  TELEGRAM_USERNAME_PATTERN,
  type TelegramFeedItem,
} from '@agents-jukebox/shared';

import type { TelegramConsoleApi } from './console-client.js';
import {
  CLAIM_LIMIT,
  LINK_CODE_ACCEPTED,
  LINK_CODE_INVALID,
  LINK_EXISTS,
  permissionMessage,
  STATUS_LINKED,
  STATUS_NONE,
  STATUS_PENDING,
  THROTTLED,
  turnFinishedMessage,
} from './messages.js';
import {
  isAbortError,
  type TelegramApi,
  TelegramApiError,
  type TelegramUpdate,
} from './telegram-client.js';

export interface TelegramPollerLog {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export interface TelegramPollerDeps {
  api: TelegramApi;
  console: TelegramConsoleApi;
  log: TelegramPollerLog;
  pollTimeoutSeconds: number;
  feedIntervalSeconds: number;
  /** TEST SEAM; default aborts on the stop signal. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** TEST SEAM; the claim-attempt window's clock (default `Date.now`). */
  now?: () => number;
}

export interface TelegramPoller {
  start(): void;
  stop(): Promise<void>;
  runUpdatesOnce(signal?: AbortSignal): Promise<void>;
  runFeedOnce(signal?: AbortSignal): Promise<void>;
}

const FEED_SEND_GAP_MS = 50;
const UPDATES_BACKOFF_MS = 5000;
/** S24 Q1: 5 claim attempts per Telegram account per rolling 10 minutes. */
const CLAIM_ATTEMPT_LIMIT = 5;
const CLAIM_ATTEMPT_WINDOW_MS = 10 * 60_000;
/** The map's memory bound: accounts with no attempt in the window age out. */
const CLAIM_ATTEMPT_ACCOUNT_CAP = 10_000;

function abortError(): Error {
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  // ES2022 lib: no Promise.withResolvers typings (the db/connection.ts note).
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function errorCodeOf(err: unknown): string | number {
  if (err instanceof TelegramApiError) {
    return err.errorCode ?? 'network';
  }
  return 'network';
}

export function createTelegramPoller(deps: TelegramPollerDeps): TelegramPoller {
  const controller = new AbortController();
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  // In-memory only: a restart drains from the newest again (deliberate).
  let offset: number | undefined;
  let running: Promise<void>[] = [];
  // telegramUserId → the timestamps (ms) of its code-shaped DMs still inside
  // the rolling window. In-memory and pod-local by design (the bot is the
  // chart's singleton); a restart forgets it early, which is why the console
  // route's 10/min bucket stays the cross-restart bound.
  const claimAttempts = new Map<string, number[]>();

  /** Records one claim attempt, or refuses when the rolling window is full.
   *  The map is capped: fully aged-out accounts are dropped first, then the
   *  oldest inserted ones, so a flood of distinct accounts cannot grow it
   *  without bound. */
  function claimAttemptAllowed(telegramUserId: string, at: number): boolean {
    const windowStart = at - CLAIM_ATTEMPT_WINDOW_MS;
    const attempts = (claimAttempts.get(telegramUserId) ?? []).filter(
      (stamp) => stamp > windowStart,
    );
    if (attempts.length >= CLAIM_ATTEMPT_LIMIT) {
      // Keep the pruned list: the window frees up as the old attempts age out.
      claimAttempts.set(telegramUserId, attempts);
      return false;
    }
    attempts.push(at);
    claimAttempts.set(telegramUserId, attempts);
    if (claimAttempts.size > CLAIM_ATTEMPT_ACCOUNT_CAP) {
      for (const [id, stamps] of claimAttempts) {
        if ((stamps[stamps.length - 1] ?? 0) <= windowStart) {
          claimAttempts.delete(id);
        }
      }
      for (const id of claimAttempts.keys()) {
        if (claimAttempts.size <= CLAIM_ATTEMPT_ACCOUNT_CAP) break;
        claimAttempts.delete(id);
      }
    }
    return true;
  }

  async function reply(chatId: string, text: string, signal: AbortSignal): Promise<void> {
    try {
      await deps.api.sendMessage({ chatId, text, signal });
    } catch (err) {
      if (isAbortError(err)) return;
      deps.log.warn({ chatId, code: errorCodeOf(err) }, 'telegram reply failed');
    }
  }

  async function handleUpdate(update: TelegramUpdate, signal: AbortSignal): Promise<void> {
    const message = update.message;
    if (message === undefined) return;
    const from = message.from;
    if (from === undefined || from.is_bot === true) return;
    if (message.chat.type !== 'private') return;
    const chatId = String(message.chat.id);
    const telegramUserId = String(from.id);
    const code = normalizeTelegramLinkCode(message.text ?? '');
    if (code !== undefined) {
      if (!claimAttemptAllowed(telegramUserId, now())) {
        // The spike's per-account cap (S24 Q1): the console's 429 shape is
        // this fixed reply, and the console is never called — a hostile DM
        // flood cannot consume its shared claim bucket.
        deps.log.warn({ chatId, code: 'claim_attempt_cap' }, 'telegram claim attempt cap');
        await reply(chatId, THROTTLED, signal);
        return;
      }
      const outcome = await deps.console.claimLinkCode({
        telegramUserId,
        ...(from.username !== undefined && TELEGRAM_USERNAME_PATTERN.test(from.username)
          ? { telegramUsername: from.username }
          : {}),
        code,
      });
      switch (outcome) {
        case 'claimed':
          await reply(chatId, LINK_CODE_ACCEPTED, signal);
          break;
        case 'not_found':
        case 'invalid':
          await reply(chatId, LINK_CODE_INVALID, signal);
          break;
        case 'already_linked':
          await reply(chatId, LINK_EXISTS, signal);
          break;
        case 'claim_limit':
          await reply(chatId, CLAIM_LIMIT, signal);
          break;
        case 'rate_limited':
          await reply(chatId, THROTTLED, signal);
          break;
        case 'unavailable':
          deps.log.warn(
            { chatId, code: 'console_unavailable' },
            'telegram claim: console unavailable',
          );
          break;
      }
      return;
    }
    const status = await deps.console.linkStatus(telegramUserId);
    if (status === undefined) {
      deps.log.warn(
        { chatId, code: 'console_unavailable' },
        'telegram status: console unavailable',
      );
      return;
    }
    const text = status.pending ? STATUS_PENDING : status.linked ? STATUS_LINKED : STATUS_NONE;
    await reply(chatId, text, signal);
  }

  async function runUpdatesOnce(signal: AbortSignal = controller.signal): Promise<void> {
    const updates = await deps.api.getUpdates({
      ...(offset === undefined ? {} : { offset }),
      timeoutSeconds: deps.pollTimeoutSeconds,
      signal,
    });
    for (const update of updates) {
      offset = update.update_id + 1;
      await handleUpdate(update, signal);
      if (signal.aborted) return;
    }
  }

  async function updatesLoop(signal: AbortSignal): Promise<void> {
    try {
      const drained = await deps.api.getUpdates({ offset: -1, timeoutSeconds: 0, signal });
      for (const update of drained) {
        offset = update.update_id + 1;
      }
    } catch (err) {
      if (signal.aborted || isAbortError(err)) return;
      deps.log.warn({ code: errorCodeOf(err) }, 'telegram getUpdates failed');
      try {
        await sleep(UPDATES_BACKOFF_MS, signal);
      } catch {
        return;
      }
    }
    while (!signal.aborted) {
      try {
        await runUpdatesOnce(signal);
      } catch (err) {
        if (signal.aborted || isAbortError(err)) return;
        deps.log.warn({ code: errorCodeOf(err) }, 'telegram getUpdates failed; backing off');
        try {
          await sleep(UPDATES_BACKOFF_MS, signal);
        } catch {
          return;
        }
      }
    }
  }

  async function sendFeedItem(
    chatId: string,
    item: TelegramFeedItem,
    signal: AbortSignal,
  ): Promise<void> {
    const text =
      item.kind === 'permission_requested'
        ? permissionMessage(item.agentName)
        : turnFinishedMessage(item.agentName);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await deps.api.sendMessage({ chatId, text, buttonUrl: item.consoleUrl, signal });
        return;
      } catch (err) {
        if (isAbortError(err)) return;
        const retryAfter = err instanceof TelegramApiError ? err.retryAfterSeconds : undefined;
        if (attempt === 0 && retryAfter !== undefined) {
          try {
            await sleep(retryAfter * 1000, signal);
          } catch {
            return;
          }
          continue;
        }
        if (retryAfter !== undefined) {
          deps.log.warn(
            { chatId, notificationId: item.notificationId, kind: item.kind, code: 'throttled' },
            'telegram notification throttled',
          );
          return;
        }
        if (err instanceof TelegramApiError && err.errorCode === 403) {
          deps.log.warn(
            { chatId, notificationId: item.notificationId, kind: item.kind, code: 'forbidden' },
            'telegram notification forbidden',
          );
          return;
        }
        deps.log.warn(
          {
            chatId,
            notificationId: item.notificationId,
            kind: item.kind,
            code: errorCodeOf(err),
          },
          'telegram notification failed',
        );
        return;
      }
    }
  }

  async function runFeedOnce(signal: AbortSignal = controller.signal): Promise<void> {
    const feed = await deps.console.feed(TELEGRAM_FEED_LIMIT_DEFAULT);
    if (feed === undefined) {
      deps.log.warn({ code: 'console_unavailable' }, 'telegram feed unavailable');
      return;
    }
    let firstChat = true;
    for (const chat of feed.chats) {
      if (!firstChat) {
        try {
          await sleep(FEED_SEND_GAP_MS, signal);
        } catch {
          return;
        }
      }
      firstChat = false;
      for (const item of chat.items) {
        if (signal.aborted) return;
        await sendFeedItem(chat.telegramUserId, item, signal);
      }
    }
  }

  async function feedLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await sleep(deps.feedIntervalSeconds * 1000, signal);
      } catch {
        return;
      }
      if (signal.aborted) return;
      try {
        await runFeedOnce(signal);
      } catch (err) {
        if (signal.aborted || isAbortError(err)) return;
        deps.log.warn({ code: errorCodeOf(err) }, 'telegram feed tick failed');
      }
    }
  }

  return {
    start() {
      if (running.length > 0) return;
      const signal = controller.signal;
      running = [updatesLoop(signal), feedLoop(signal)];
    },
    async stop() {
      controller.abort();
      await Promise.allSettled(running);
      running = [];
    },
    runUpdatesOnce,
    runFeedOnce,
  };
}
