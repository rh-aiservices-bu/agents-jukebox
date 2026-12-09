// The Telegram Bot API client (#390, M28 28.5): plain `fetch`, no
// dependency, and no logger — the token is in the URL path by Telegram's
// design, so this module must never put a URL, a response description or the
// token into an error message or a log line (invariant 3). Errors carry the
// numeric `error_code` and `retry_after` only.
//
// `apiBaseUrl` and `fetchImpl` are TEST SEAMS (a local fake Bot API); they
// are never chart values.

export class TelegramApiError extends Error {
  readonly errorCode: number | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(errorCode: number | undefined, retryAfterSeconds: number | undefined) {
    super(errorCode === undefined ? 'telegram api error' : `telegram api error ${errorCode}`);
    this.name = 'TelegramApiError';
    this.errorCode = errorCode;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface TelegramMessage {
  message_id: number;
  from?: { id: number; is_bot?: boolean; username?: string };
  chat: { id: number; type: string };
  text?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

export interface TelegramApi {
  getMe(): Promise<{ id: number; username: string }>;
  getUpdates(input: {
    offset?: number;
    timeoutSeconds: number;
    signal?: AbortSignal;
  }): Promise<TelegramUpdate[]>;
  sendMessage(input: {
    chatId: string;
    text: string;
    buttonUrl?: string;
    signal?: AbortSignal;
  }): Promise<void>;
}

const API_BASE_DEFAULT = 'https://api.telegram.org';
const SEND_TIMEOUT_MS = 15_000;

interface TelegramApiEnvelope<T> {
  ok?: boolean;
  result?: T;
  error_code?: number;
  parameters?: { retry_after?: number };
}

/** An abort carries `name: 'AbortError'`; the poller ends its loop silently
 *  on one. A guarded read, never an unchecked cast. */
export function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
}

/** The request deadline, optionally chained to the caller's stop signal.
 *  `AbortSignal.any` exists on current Node; the timeout alone is the
 *  fallback. */
function deadline(timeoutMs: number, signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (signal === undefined) {
    return timeout;
  }
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout;
}

export function createTelegramApi(opts: {
  token: string;
  /** TEST SEAM only; never a chart value. */
  apiBaseUrl?: string;
  /** TEST SEAM only. */
  fetchImpl?: typeof fetch;
}): TelegramApi {
  const apiBaseUrl = opts.apiBaseUrl ?? API_BASE_DEFAULT;
  const fetchImpl = opts.fetchImpl ?? fetch;

  async function call<T>(
    method: string,
    body: Record<string, unknown>,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    let response: Response;
    try {
      response = await fetchImpl(`${apiBaseUrl}/bot${opts.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: deadline(timeoutMs, signal),
      });
    } catch (err) {
      // Preserve an abort (the poller's stop) by name so the loop can end
      // silently; every other transport failure is the fixed-message error.
      if (isAbortError(err)) {
        throw err;
      }
      throw new TelegramApiError(undefined, undefined);
    }
    let parsed: TelegramApiEnvelope<T> | undefined;
    try {
      parsed = (await response.json()) as TelegramApiEnvelope<T>;
    } catch {
      throw new TelegramApiError(response.status === 200 ? undefined : response.status, undefined);
    }
    const envelope =
      parsed !== null && typeof parsed === 'object'
        ? (parsed as TelegramApiEnvelope<T>)
        : undefined;
    if (!response.ok || envelope?.ok !== true) {
      const retryAfter = envelope?.parameters?.retry_after;
      throw new TelegramApiError(
        typeof envelope?.error_code === 'number'
          ? envelope.error_code
          : response.ok
            ? undefined
            : response.status,
        typeof retryAfter === 'number' ? retryAfter : undefined,
      );
    }
    return envelope.result as T;
  }

  return {
    getMe: () => call<{ id: number; username: string }>('getMe', {}, SEND_TIMEOUT_MS, undefined),
    getUpdates: (input) =>
      call<TelegramUpdate[]>(
        'getUpdates',
        {
          ...(input.offset === undefined ? {} : { offset: input.offset }),
          timeout: input.timeoutSeconds,
          allowed_updates: ['message'],
        },
        (input.timeoutSeconds + 15) * 1000,
        input.signal,
      ),
    async sendMessage(input) {
      await call<unknown>(
        'sendMessage',
        {
          chat_id: input.chatId,
          text: input.text,
          disable_web_page_preview: true,
          ...(input.buttonUrl === undefined
            ? {}
            : {
                reply_markup: {
                  inline_keyboard: [[{ text: 'Open console', url: input.buttonUrl }]],
                },
              }),
        },
        SEND_TIMEOUT_MS,
        input.signal,
      );
    },
  };
}
