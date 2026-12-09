// #390 — the Bot API client against a local fake (`127.0.0.1:0`): the URL
// shape, the getUpdates body, the error code/retry_after parsing and the
// token/URL-free messages. No test ever reaches api.telegram.org.

import { createServer, type Server } from 'node:http';

import { afterEach, describe, expect, it } from 'vitest';

import { createTelegramApi, TelegramApiError } from '../telegram-bot/telegram-client.js';

const TOKEN = '123456:bot-token-for-tests';

interface Captured {
  method: string;
  url: string;
  body: Record<string, unknown>;
}

let server: Server | undefined;
const captured: Captured[] = [];
let handlers: Array<(body: Record<string, unknown>) => unknown> = [];
/** A sentinel: the handler answers non-JSON text, not a JSON string. */
const RAW_NON_JSON = Symbol('raw-non-json');

afterEach(async () => {
  await new Promise<void>((resolve) => {
    if (server === undefined) {
      resolve();
      return;
    }
    server.close(() => resolve());
    server = undefined;
  });
  captured.length = 0;
  handlers = [];
});

async function start(): Promise<{ baseUrl: string }> {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      captured.push({ method: String(req.method), url: req.url ?? '', body });
      const handler = handlers.shift();
      const reply = handler === undefined ? { ok: true, result: true } : handler(body);
      if (reply === RAW_NON_JSON) {
        res.setHeader('content-type', 'text/plain');
        res.end('not-json');
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => {
    server?.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('no port');
  }
  return { baseUrl: `http://127.0.0.1:${address.port}` };
}

describe('telegram api client (#390)', () => {
  it('getMe hits /bot<token>/getMe and parses the result', async () => {
    const { baseUrl } = await start();
    handlers.push(() => ({ ok: true, result: { id: 7, username: 'agents_jukebox_bot' } }));
    const api = createTelegramApi({ token: TOKEN, apiBaseUrl: baseUrl });
    expect(await api.getMe()).toEqual({ id: 7, username: 'agents_jukebox_bot' });
    expect(captured[0]?.url).toBe(`/bot${TOKEN}/getMe`);
    expect(captured[0]?.method).toBe('POST');
  });

  it('getUpdates sends allowed_updates and timeout; offset only when set', async () => {
    const { baseUrl } = await start();
    handlers.push(
      () => ({
        ok: true,
        result: [
          {
            update_id: 11,
            message: {
              message_id: 1,
              chat: { id: 5, type: 'private' },
              text: 'hi',
              from: { id: 5 },
            },
          },
        ],
      }),
      () => ({ ok: true, result: [] }),
    );
    const api = createTelegramApi({ token: TOKEN, apiBaseUrl: baseUrl });
    const first = await api.getUpdates({ timeoutSeconds: 20 });
    expect(first).toHaveLength(1);
    expect(first[0]?.update_id).toBe(11);
    expect(first[0]?.message?.from?.id).toBe(5);
    expect(captured[0]?.body).toEqual({ timeout: 20, allowed_updates: ['message'] });

    await api.getUpdates({ offset: 12, timeoutSeconds: 5 });
    expect(captured[1]?.body).toEqual({ offset: 12, timeout: 5, allowed_updates: ['message'] });
  });

  it('a 401 body becomes TelegramApiError with the numeric code and no description or URL', async () => {
    const { baseUrl } = await start();
    handlers.push(() => ({ ok: false, error_code: 401, description: 'Unauthorized: bad token' }));
    const api = createTelegramApi({ token: TOKEN, apiBaseUrl: baseUrl });
    let error: unknown;
    try {
      await api.getMe();
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(TelegramApiError);
    expect((error as TelegramApiError).errorCode).toBe(401);
    const message = (error as Error).message;
    expect(message).toBe('telegram api error 401');
    expect(message).not.toContain(TOKEN);
    expect(message).not.toContain(baseUrl);
    expect(message).not.toContain('Unauthorized');
  });

  it('parses parameters.retry_after on a 429', async () => {
    const { baseUrl } = await start();
    handlers.push(() => ({
      ok: false,
      error_code: 429,
      description: 'Too Many Requests',
      parameters: { retry_after: 2 },
    }));
    const api = createTelegramApi({ token: TOKEN, apiBaseUrl: baseUrl });
    try {
      await api.getMe();
      throw new Error('expected a throw');
    } catch (err) {
      expect(err).toBeInstanceOf(TelegramApiError);
      expect((err as TelegramApiError).errorCode).toBe(429);
      expect((err as TelegramApiError).retryAfterSeconds).toBe(2);
    }
  });

  it('a network failure or a non-JSON body is a fixed-message error with no URL', async () => {
    const { baseUrl } = await start();
    handlers.push(() => RAW_NON_JSON);
    const api = createTelegramApi({ token: TOKEN, apiBaseUrl: baseUrl });
    let message = '';
    try {
      await api.getMe();
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe('telegram api error');
    expect(message).not.toContain(TOKEN);
    expect(message).not.toContain(baseUrl);

    const offline = createTelegramApi({
      token: TOKEN,
      apiBaseUrl: 'http://127.0.0.1:1',
    });
    await expect(offline.getMe()).rejects.toThrow(/^telegram api error$/);
  });

  it('never carries the token or the API host in an error message', async () => {
    const { baseUrl } = await start();
    handlers.push(() => ({ ok: false, error_code: 400, description: `bad ${TOKEN}` }));
    const api = createTelegramApi({ token: TOKEN, apiBaseUrl: baseUrl });
    try {
      await api.getMe();
      throw new Error('expected a throw');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).not.toContain(TOKEN);
      expect(message).not.toContain('api.telegram.org');
      expect(message).not.toContain(baseUrl);
    }
  });
});
