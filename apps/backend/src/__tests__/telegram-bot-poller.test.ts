// #390 — the bot's loops: the startup drain and in-memory offset, the DM
// handler (a code → claim; anything else → status), the content-free feed
// send with one retry_after retry, 403 dropping, abort on stop, the 5 s
// backoff, and the "logs carry ids/kind/code only" rule.

import type { TelegramFeedResponse, TelegramLinkStatus } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

import type { LinkClaimOutcome, TelegramConsoleApi } from '../telegram-bot/console-client.js';
import {
  CLAIM_LIMIT,
  LINK_CODE_ACCEPTED,
  LINK_CODE_INVALID,
  LINK_EXISTS,
  STATUS_LINKED,
  STATUS_NONE,
  STATUS_PENDING,
  THROTTLED,
} from '../telegram-bot/messages.js';
import { createTelegramPoller, type TelegramPollerLog } from '../telegram-bot/poller.js';
import {
  type TelegramApi,
  TelegramApiError,
  type TelegramUpdate,
} from '../telegram-bot/telegram-client.js';

function messageUpdate(
  text: string,
  opts?: {
    chatType?: string;
    isBot?: boolean;
    username?: string;
    fromId?: number;
    chatId?: number;
  },
): TelegramUpdate {
  return {
    update_id: 1,
    message: {
      message_id: 1,
      from: {
        id: opts?.fromId ?? 424242,
        ...(opts?.isBot === undefined ? {} : { is_bot: opts.isBot }),
        ...(opts?.username === undefined ? {} : { username: opts.username }),
      },
      chat: { id: opts?.chatId ?? 424242, type: opts?.chatType ?? 'private' },
      text,
    },
  };
}

interface FakeApi {
  api: TelegramApi;
  updateCalls: Array<{ offset?: number; timeoutSeconds: number }>;
  sends: Array<{ chatId: string; text: string; buttonUrl: string | undefined }>;
  sendErrors: unknown[];
  queue(updates: TelegramUpdate[]): void;
  errorNext(err: unknown): void;
  holdAfterFirst(): void;
}

function fakeApi(): FakeApi {
  const updateCalls: Array<{ offset?: number; timeoutSeconds: number }> = [];
  const sends: Array<{ chatId: string; text: string; buttonUrl: string | undefined }> = [];
  const sendErrors: unknown[] = [];
  const queued: TelegramUpdate[][] = [];
  const errors: unknown[] = [];
  const hold = false;
  let holdAfterDrain = false;
  let calls = 0;
  const api: TelegramApi = {
    async getMe() {
      return { id: 1, username: 'agents_jukebox_bot' };
    },
    async getUpdates(input) {
      calls += 1;
      updateCalls.push({
        ...(input.offset === undefined ? {} : { offset: input.offset }),
        timeoutSeconds: input.timeoutSeconds,
      });
      if (hold || (holdAfterDrain && calls > 1)) {
        return new Promise<TelegramUpdate[]>((_resolve, reject) => {
          const onAbort = (): void => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (input.signal?.aborted === true) {
            onAbort();
            return;
          }
          input.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      // A macrotask per poll: an immediately-resolved promise would let the
      // update loop starve the event loop (and grow this call log without
      // bound).
      await yieldTurn();
      const err = errors.shift();
      if (err !== undefined) throw err;
      return queued.shift() ?? [];
    },
    async sendMessage(input) {
      sends.push({ chatId: input.chatId, text: input.text, buttonUrl: input.buttonUrl });
      const err = sendErrors.shift();
      if (err !== undefined) throw err;
    },
  };
  return {
    api,
    updateCalls,
    sends,
    sendErrors,
    queue(updates) {
      queued.push(updates);
    },
    errorNext(err) {
      errors.push(err);
    },
    holdAfterFirst() {
      holdAfterDrain = true;
    },
  };
}

function captureLog(): { log: TelegramPollerLog; lines: Array<Record<string, unknown>> } {
  const lines: Array<Record<string, unknown>> = [];
  return {
    lines,
    log: {
      info: (obj) => lines.push(obj),
      warn: (obj) => lines.push(obj),
      error: (obj) => lines.push(obj),
    },
  };
}

function makePoller(opts?: {
  claimOutcome?: LinkClaimOutcome;
  status?: TelegramLinkStatus | undefined;
  feed?: TelegramFeedResponse;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
}) {
  const api = fakeApi();
  const log = captureLog();
  const claims: Array<{ telegramUserId: string; telegramUsername?: string; code: string }> = [];
  const statusCalls: string[] = [];
  const consoleApi: TelegramConsoleApi = {
    async claimLinkCode(input) {
      claims.push(input);
      return opts?.claimOutcome ?? 'claimed';
    },
    async linkStatus(telegramUserId) {
      statusCalls.push(telegramUserId);
      return opts?.status;
    },
    async feed() {
      // Default to an empty feed so a start()-ed poller's feed loop does not
      // log (and accumulate) an unavailable line every turn.
      return opts !== undefined && 'feed' in opts ? opts.feed : { chats: [] };
    },
  };
  const sleeps: number[] = [];
  const sleep =
    opts?.sleep ??
    (async (ms: number) => {
      sleeps.push(ms);
      // Yield a macrotask per iteration (setImmediate, not a delay): an
      // already-resolved promise would let the loops starve the pair of
      // immediates this file awaits.
      await yieldTurn();
    });
  const poller = createTelegramPoller({
    api: api.api,
    console: consoleApi,
    log: log.log,
    pollTimeoutSeconds: 25,
    feedIntervalSeconds: 3,
    sleep,
    ...(opts?.now === undefined ? {} : { now: opts.now }),
  });
  return { poller, api, log, claims, statusCalls, sleeps };
}

function yieldTurn(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

async function waitFor(predicate: () => boolean, turns = 1000): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    if (predicate()) return;
    await yieldTurn();
  }
  throw new Error('waitFor exhausted its turns');
}

describe('telegram bot poller (#390)', () => {
  it('drains at startup with offset -1/timeout 0, then polls from lastUpdateId + 1', async () => {
    const { poller, api } = makePoller();
    api.queue([{ update_id: 40 } as TelegramUpdate]);
    poller.start();
    try {
      await waitFor(() => api.updateCalls.length >= 2);
    } finally {
      await poller.stop();
    }
    expect(api.updateCalls[0]).toEqual({ offset: -1, timeoutSeconds: 0 });
    expect(api.updateCalls[1]).toEqual({ offset: 41, timeoutSeconds: 25 });
  });

  it('claims a well-formed code from a private DM with the normalized code and the account id', async () => {
    const { poller, api, claims } = makePoller();
    api.queue([messageUpdate(' abcde-fgh1k ', { username: 'alice_tg' })]);
    await poller.runUpdatesOnce();
    expect(claims).toEqual([
      { telegramUserId: '424242', telegramUsername: 'alice_tg', code: 'ABCDEFGH1K' },
    ]);
    expect(api.sends).toEqual([
      { chatId: '424242', text: LINK_CODE_ACCEPTED, buttonUrl: undefined },
    ]);
  });

  it('maps every claim outcome to exactly one reply; unavailable replies nothing and logs a code', async () => {
    const cases: Array<[LinkClaimOutcome, string | undefined]> = [
      ['not_found', LINK_CODE_INVALID],
      ['invalid', LINK_CODE_INVALID],
      ['already_linked', LINK_EXISTS],
      ['claim_limit', CLAIM_LIMIT],
      ['rate_limited', THROTTLED],
      ['unavailable', undefined],
    ];
    for (const [outcome, expected] of cases) {
      const { poller, api, log } = makePoller({ claimOutcome: outcome });
      api.queue([messageUpdate('ABCDEFGH1K')]);
      await poller.runUpdatesOnce();
      if (expected === undefined) {
        expect(api.sends, outcome).toEqual([]);
        expect(
          log.lines.some((line) => line.code === 'console_unavailable'),
          outcome,
        ).toBe(true);
      } else {
        expect(
          api.sends.map((send) => send.text),
          outcome,
        ).toEqual([expected]);
      }
    }
  });

  it('caps claim attempts per Telegram account at 5 per 10 minutes and resets the window', async () => {
    let clock = 1_000_000;
    const { poller, api, claims, log } = makePoller({ now: () => clock });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      api.queue([messageUpdate('ABCDEFGH1K')]);
      await poller.runUpdatesOnce();
    }
    expect(claims).toHaveLength(5);

    // The sixth attempt inside the window is refused locally: no console
    // call, the fixed throttled reply and a fixed-code log line.
    api.queue([messageUpdate('ABCDEFGH1K')]);
    await poller.runUpdatesOnce();
    expect(claims).toHaveLength(5);
    expect(api.sends.at(-1)?.text).toBe(THROTTLED);
    expect(log.lines.some((line) => line.code === 'claim_attempt_cap')).toBe(true);

    // A different account has its own window.
    api.queue([messageUpdate('ABCDEFGH1K', { fromId: 777777, chatId: 777777 })]);
    await poller.runUpdatesOnce();
    expect(claims).toHaveLength(6);

    // The window is rolling: once the first attempts age out, the original
    // account may claim again.
    clock += 10 * 60_000 + 1;
    api.queue([messageUpdate('ABCDEFGH1K')]);
    await poller.runUpdatesOnce();
    expect(claims).toHaveLength(7);
  });

  it('a non-code DM reads the status: pending wins, then linked, then none; undefined replies nothing', async () => {
    const cases: Array<[TelegramLinkStatus | undefined, string | undefined]> = [
      [{ pending: true, linked: true }, STATUS_PENDING],
      [{ pending: false, linked: true }, STATUS_LINKED],
      [{ pending: false, linked: false }, STATUS_NONE],
      [undefined, undefined],
    ];
    for (const [status, expected] of cases) {
      const { poller, api, statusCalls } = makePoller({ status });
      api.queue([messageUpdate('hello')]);
      await poller.runUpdatesOnce();
      expect(statusCalls).toEqual(['424242']);
      if (expected === undefined) {
        expect(api.sends).toEqual([]);
      } else {
        expect(api.sends.map((send) => send.text)).toEqual([expected]);
      }
    }
  });

  it('ignores group/supergroup messages and messages from bots', async () => {
    for (const update of [
      messageUpdate('ABCDEFGH1K', { chatType: 'group' }),
      messageUpdate('ABCDEFGH1K', { chatType: 'supergroup' }),
      messageUpdate('ABCDEFGH1K', { isBot: true }),
    ]) {
      const { poller, api, claims, statusCalls } = makePoller();
      api.queue([update]);
      await poller.runUpdatesOnce();
      expect(claims).toEqual([]);
      expect(statusCalls).toEqual([]);
      expect(api.sends).toEqual([]);
    }
  });

  it('sends one fixed message per feed item, with the exact console URL button', async () => {
    const feed: TelegramFeedResponse = {
      chats: [
        {
          telegramUserId: '424242',
          cursor: '2',
          items: [
            {
              kind: 'permission_requested',
              notificationId: '1',
              agentId: 'a0000000-0000-4000-8000-000000000001',
              agentName: 'agent-a',
              sessionId: 's1',
              requestId: 'req-1',
              consoleUrl: 'https://console.test/agents/a?tab=chat&session=s1',
            },
            {
              kind: 'turn_finished',
              notificationId: '2',
              agentId: 'a0000000-0000-4000-8000-000000000001',
              agentName: 'agent-a',
              sessionId: 's1',
              consoleUrl: 'https://console.test/agents/a?tab=chat&session=s1',
            },
          ],
        },
      ],
    };
    const { poller, api } = makePoller({ feed });
    await poller.runFeedOnce();
    expect(api.sends).toEqual([
      {
        chatId: '424242',
        text: 'agent-a is waiting for your approval.',
        buttonUrl: 'https://console.test/agents/a?tab=chat&session=s1',
      },
      {
        chatId: '424242',
        text: 'agent-a has finished its turn.',
        buttonUrl: 'https://console.test/agents/a?tab=chat&session=s1',
      },
    ]);
  });

  it('honours retry_after once, then drops a second 429 with a throttled log', async () => {
    const feed: TelegramFeedResponse = {
      chats: [
        {
          telegramUserId: '424242',
          cursor: '1',
          items: [
            {
              kind: 'turn_finished',
              notificationId: '1',
              agentId: 'a',
              agentName: 'agent-a',
              sessionId: 's1',
              consoleUrl: 'https://console.test/x',
            },
          ],
        },
      ],
    };
    const retry = makePoller({ feed });
    retry.api.sendErrors.push(new TelegramApiError(429, 2));
    await retry.poller.runFeedOnce();
    expect(retry.sleeps).toContain(2000);
    expect(retry.api.sends).toHaveLength(2);

    const second = makePoller({ feed });
    second.api.sendErrors.push(new TelegramApiError(429, 2), new TelegramApiError(429, 2));
    await second.poller.runFeedOnce();
    expect(second.api.sends).toHaveLength(2);
    expect(second.log.lines.some((line) => line.code === 'throttled')).toBe(true);
  });

  it('drops a 403 send without a retry', async () => {
    const feed: TelegramFeedResponse = {
      chats: [
        {
          telegramUserId: '424242',
          cursor: '1',
          items: [
            {
              kind: 'turn_finished',
              notificationId: '1',
              agentId: 'a',
              agentName: 'agent-a',
              sessionId: 's1',
              consoleUrl: 'https://console.test/x',
            },
          ],
        },
      ],
    };
    const { poller, api, log, sleeps } = makePoller({ feed });
    api.sendErrors.push(new TelegramApiError(403, undefined));
    await poller.runFeedOnce();
    expect(api.sends).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(log.lines.some((line) => line.code === 'forbidden')).toBe(true);
  });

  it('an unavailable feed logs console_unavailable, throws nothing, and the next tick runs', async () => {
    const { poller, log } = makePoller({ feed: undefined });
    await poller.runFeedOnce();
    await poller.runFeedOnce();
    expect(log.lines.filter((line) => line.code === 'console_unavailable')).toHaveLength(2);
  });

  it('stop() aborts a long poll and no later getUpdates is issued', async () => {
    const { poller, api } = makePoller();
    api.holdAfterFirst();
    poller.start();
    await waitFor(() => api.updateCalls.length >= 2);
    await poller.stop();
    const calls = api.updateCalls.length;
    for (let i = 0; i < 20; i += 1) {
      await yieldTurn();
    }
    expect(api.updateCalls.length).toBe(calls);
  });

  it('a thrown getUpdates error logs a code, backs off 5 s and retries', async () => {
    const { poller, api, log, sleeps } = makePoller();
    api.errorNext(new TelegramApiError(401, undefined));
    poller.start();
    try {
      await waitFor(() => api.updateCalls.length >= 2);
    } finally {
      await poller.stop();
    }
    expect(sleeps).toContain(5000);
    expect(log.lines.some((line) => line.code === 401)).toBe(true);
  });

  it('a fresh poller drains at offset -1 again (no persistence)', async () => {
    for (let i = 0; i < 2; i += 1) {
      const { poller, api } = makePoller();
      poller.start();
      try {
        await waitFor(() => api.updateCalls.length >= 1);
      } finally {
        await poller.stop();
      }
      expect(api.updateCalls[0]?.offset).toBe(-1);
    }
  });

  it('logs carry ids/kind/code only — no message text, agent name, console URL or token', async () => {
    const feed: TelegramFeedResponse = {
      chats: [
        {
          telegramUserId: '424242',
          cursor: '1',
          items: [
            {
              kind: 'turn_finished',
              notificationId: '1',
              agentId: 'a',
              agentName: 'secret-agent-name',
              sessionId: 's1',
              consoleUrl: 'https://console.test/secret-console-url',
            },
          ],
        },
      ],
    };
    const { poller, api, log } = makePoller({ feed, claimOutcome: 'unavailable' });
    api.queue([messageUpdate('ABCDEFGH1K')]);
    await poller.runUpdatesOnce();
    api.sendErrors.push(new TelegramApiError(500, undefined));
    await poller.runFeedOnce();
    const json = JSON.stringify(log.lines);
    expect(json).not.toContain('secret-agent-name');
    expect(json).not.toContain('secret-console-url');
    expect(json).not.toContain('ABCDEFGH1K');
    expect(json).not.toContain('agents_jukebox_bot');
    expect(json).not.toContain('service-token');
    expect(log.lines.length).toBeGreaterThan(0);
  });
});
