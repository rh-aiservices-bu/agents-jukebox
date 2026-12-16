import type {
  SessionAcceptedResponse,
  SessionEventsResponse,
  SessionListResponse,
  SessionSummary,
} from '@agents-jukebox/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_GONE_MESSAGE, UNEXPECTED_ERROR_MESSAGE } from './agentApi';
import { ApiError } from './api';
import {
  ADMIN_METADATA_ONLY_MESSAGE,
  AGENT_NOT_RUNNING_MESSAGE,
  cancelTurn,
  createSession,
  deleteSession,
  downloadFileUrl,
  FILE_TOO_LARGE_MESSAGE,
  FILE_TRANSFER_BUSY_MESSAGE,
  FILE_TRANSFER_FAILED_MESSAGE,
  FILE_TRANSFER_TIMEOUT_MESSAGE,
  FILES_UNSUPPORTED_MESSAGE,
  INVALID_DECISION_MESSAGE,
  INVALID_FILE_MESSAGE,
  INVALID_MESSAGE_MESSAGE,
  INVALID_REQUEST_MESSAGE,
  listEvents,
  listFiles,
  listSessions,
  mapSessionError,
  OWNER_REQUIRED_MESSAGE,
  PERMISSION_DECIDED_MESSAGE,
  PERMISSION_GONE_MESSAGE,
  RATE_LIMITED_MESSAGE,
  RUNTIME_FAILED_MESSAGE,
  SESSION_ENDED_MESSAGE,
  SESSION_EXPIRED_MESSAGE,
  SESSION_GONE_MESSAGE,
  STREAM_LIMIT_MESSAGE,
  sendMessage,
  sessionStreamUrl,
  TOO_MANY_FILES_MESSAGE,
  uploadFile,
} from './sessionApi';
import { stubApi } from './testing';

function summary(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's',
    agentId: 'a',
    title: 'Conversation',
    state: 'active',
    createdBy: 'user-1',
    createdAt: '2026-12-05T00:00:00.000Z',
    lastEventAt: null,
    lastSeq: 0,
    ...over,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sessionApi routes', () => {
  it('listSessions GETs the collection and returns the envelope', async () => {
    const body: SessionListResponse = { sessions: [summary()] };
    const mock = stubApi({ 'GET /api/agents/a/sessions': { status: 200, body } });
    const result = await listSessions('a');
    const [url] = mock.mock.calls[0] as [string, RequestInit | undefined];
    expect(url).toBe('/api/agents/a/sessions');
    expect(result).toEqual(body);
  });

  it('listSessions appends ?limit=', async () => {
    const mock = stubApi({
      'GET /api/agents/a/sessions?limit=50': { status: 200, body: { sessions: [] } },
    });
    await listSessions('a', 50);
    const [url] = mock.mock.calls[0] as [string, RequestInit | undefined];
    expect(url).toBe('/api/agents/a/sessions?limit=50');
  });

  it('createSession POSTs an empty JSON body and returns the 201 summary', async () => {
    const body = summary();
    const mock = stubApi({ 'POST /api/agents/a/sessions': { status: 201, body } });
    const result = await createSession('a');
    const [url, init] = mock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/agents/a/sessions');
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{}');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(result).toEqual(body);
  });

  it('listEvents appends after and limit after the builder query', async () => {
    const body: SessionEventsResponse = { events: [], nextSeq: 7 };
    const mock = stubApi({
      'GET /api/agents/a/sessions/s/events?after=7&limit=500': { status: 200, body },
    });
    const result = await listEvents('a', 's', 7, 500);
    const [url] = mock.mock.calls[0] as [string, RequestInit | undefined];
    expect(url).toBe('/api/agents/a/sessions/s/events?after=7&limit=500');
    expect(result).toEqual(body);
  });

  it('listEvents without a cursor sends the bare path', async () => {
    const mock = stubApi({
      'GET /api/agents/a/sessions/s/events': { status: 200, body: { events: [], nextSeq: 0 } },
    });
    await listEvents('a', 's');
    const [url] = mock.mock.calls[0] as [string, RequestInit | undefined];
    expect(url).toBe('/api/agents/a/sessions/s/events');
  });

  it('sendMessage POSTs { text } and returns the accepted body with wake fields', async () => {
    const body: SessionAcceptedResponse = {
      sessionId: 's',
      seq: 4,
      agentStatus: 'starting',
      wakeTimeoutMs: 300_000,
    };
    const mock = stubApi({
      'POST /api/agents/a/sessions/s/messages': { status: 202, body },
    });
    const result = await sendMessage('a', 's', 'hello');
    const [url, init] = mock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/agents/a/sessions/s/messages');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ text: 'hello' });
    expect(result).toEqual(body);
  });

  it('cancelTurn POSTs with no body and no Content-Type', async () => {
    const mock = stubApi({
      'POST /api/agents/a/sessions/s/cancel': { status: 202, body: { sessionId: 's' } },
    });
    const result = await cancelTurn('a', 's');
    const [url, init] = mock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/agents/a/sessions/s/cancel');
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
    expect((init.headers as Record<string, string> | undefined)?.['Content-Type']).toBeUndefined();
    expect(result).toEqual({ sessionId: 's' });
  });

  it('deleteSession sends a bare DELETE with no body and no Content-Type', async () => {
    const mock = stubApi({ 'DELETE /api/agents/a/sessions/s': { status: 204 } });
    await expect(deleteSession('a', 's')).resolves.toBeUndefined();
    const [url, init] = mock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/agents/a/sessions/s');
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();
    expect((init.headers as Record<string, string> | undefined)?.['Content-Type']).toBeUndefined();
  });

  it('sessionStreamUrl builds the same-origin stream path with an optional cursor', () => {
    expect(sessionStreamUrl('a', 's')).toBe('/api/agents/a/sessions/s/stream');
    expect(sessionStreamUrl('a', 's', 3)).toBe('/api/agents/a/sessions/s/stream?after=3');
  });
});

describe('mapSessionError', () => {
  it.each([
    ['agent_not_running', AGENT_NOT_RUNNING_MESSAGE],
    ['session_ended', SESSION_ENDED_MESSAGE],
    ['session_not_found', SESSION_GONE_MESSAGE],
    ['agent_not_found', AGENT_GONE_MESSAGE],
    ['admin_metadata_only', ADMIN_METADATA_ONLY_MESSAGE],
    ['agent_owner_required', OWNER_REQUIRED_MESSAGE],
    ['rate_limited', RATE_LIMITED_MESSAGE],
    ['stream_limit_reached', STREAM_LIMIT_MESSAGE],
    ['invalid_message', INVALID_MESSAGE_MESSAGE],
    ['invalid_body', INVALID_REQUEST_MESSAGE],
    ['invalid_after', INVALID_REQUEST_MESSAGE],
    ['invalid_limit', INVALID_REQUEST_MESSAGE],
    ['agent_runtime_failed', RUNTIME_FAILED_MESSAGE],
    ['unauthenticated', SESSION_EXPIRED_MESSAGE],
    ['invalid_decision', INVALID_DECISION_MESSAGE],
    ['permission_request_not_found', PERMISSION_GONE_MESSAGE],
    ['permission_already_decided', PERMISSION_DECIDED_MESSAGE],
    // #379 — the Files codes.
    ['invalid_file_path', INVALID_FILE_MESSAGE],
    ['file_not_found', INVALID_FILE_MESSAGE],
    ['file_too_large', FILE_TOO_LARGE_MESSAGE],
    ['too_many_files', TOO_MANY_FILES_MESSAGE],
    ['file_transfer_busy', FILE_TRANSFER_BUSY_MESSAGE],
    ['file_transfer_failed', FILE_TRANSFER_FAILED_MESSAGE],
    ['file_transfer_timeout', FILE_TRANSFER_TIMEOUT_MESSAGE],
    ['files_unsupported', FILES_UNSUPPORTED_MESSAGE],
    ['file_length_required', INVALID_REQUEST_MESSAGE],
  ] as const)('%s maps to its fixed copy', (code, message) => {
    expect(mapSessionError(new ApiError(400, code, 'backend copy'))).toBe(message);
  });

  it('running_limit_reached surfaces the server copy (#375)', () => {
    expect(
      mapSessionError(
        new ApiError(409, 'running_limit_reached', 'at most 1 agent may run at once'),
      ),
    ).toBe('at most 1 agent may run at once');
  });

  it('network_error keeps the wrapper message', () => {
    expect(
      mapSessionError(new ApiError(0, 'network_error', 'The server could not be reached.')),
    ).toBe('The server could not be reached.');
  });

  it('an unknown ApiError code surfaces the backend message', () => {
    expect(mapSessionError(new ApiError(500, 'mystery', 'Backend copy.'))).toBe('Backend copy.');
  });

  it('a non-ApiError is unexpected', () => {
    expect(mapSessionError(new Error('boom'))).toBe(UNEXPECTED_ERROR_MESSAGE);
    expect(mapSessionError('boom')).toBe(UNEXPECTED_ERROR_MESSAGE);
  });
});

describe('sessionApi failures', () => {
  it('a 403 admin_metadata_only surfaces as an ApiError with code and message', async () => {
    stubApi({
      'GET /api/agents/a/sessions/s/events': {
        status: 403,
        body: { error: { code: 'admin_metadata_only', message: 'admin metadata only' } },
      },
    });
    const err = await listEvents('a', 's').catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 403,
      code: 'admin_metadata_only',
      message: 'admin metadata only',
    });
  });
});

// #379 — the Files client. The upload is the app's one XHR: the double lets a
// test drive the progress callback and the response, and a plain stub covers
// the JSON list.
class FakeXhr {
  static last: FakeXhr | undefined;
  url = '';
  method = '';
  headers: Record<string, string> = {};
  withCredentials = false;
  body: Blob | undefined;
  status = 0;
  responseText = '';
  upload: {
    onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void;
  } = {};
  onload: (() => void) | undefined;
  onerror: (() => void) | undefined;
  onabort: (() => void) | undefined;

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers[name] = value;
  }

  send(body: Blob): void {
    this.body = body;
    FakeXhr.last = this;
  }

  respond(status: number, body: unknown): void {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.onload?.();
  }
}

describe('sessionApi files (#379)', () => {
  it('listFiles GETs the agentFileListPath for the requested directory', async () => {
    const body = {
      dir: 'uploads' as const,
      entries: [{ name: 'a.txt', bytes: 3, modifiedAt: '2026-12-07T00:00:00.000Z' }],
      limits: { maxFileBytes: 1024, maxPerRequest: 20 },
    };
    const mock = stubApi({ 'GET /api/agents/a/files/list?dir=uploads': { status: 200, body } });
    const result = await listFiles('a', 'uploads');
    expect(result).toEqual(body);
    expect(mock.mock.calls[0]?.[0]).toBe('/api/agents/a/files/list?dir=uploads');
  });

  it('downloadFileUrl builds the same-origin download path', () => {
    expect(downloadFileUrl('a', 'outputs/r.txt')).toBe('/api/agents/a/files?path=outputs%2Fr.txt');
  });

  it('uploadFile posts application/octet-stream, reports progress and resolves the 201 body', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const progress: Array<[number, number]> = [];
    const blob = new Blob(['hello']);
    const pending = uploadFile({
      agentId: 'a',
      path: 'notes.txt',
      sessionId: 's',
      count: 3,
      file: blob,
      onProgress: (loaded, total) => progress.push([loaded, total]),
    });
    await Promise.resolve();
    const xhr = FakeXhr.last;
    expect(xhr).toBeDefined();
    if (xhr === undefined) return;
    expect(xhr.method).toBe('POST');
    expect(xhr.url).toBe('/api/agents/a/files?path=notes.txt&sessionId=s&count=3');
    expect(xhr.headers['Content-Type']).toBe('application/octet-stream');
    expect(xhr.body).toBe(blob);
    expect(xhr.withCredentials).toBe(true);

    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 3, total: 5 });
    expect(progress).toEqual([[3, 5]]);
    xhr.respond(201, { path: 'notes.txt', bytes: 5, sha256: 'a'.repeat(64), notified: true });
    await expect(pending).resolves.toMatchObject({ path: 'notes.txt', notified: true });
  });

  it('uploadFile dispatches auth:unauthorized on 401 and rejects with the mapped code', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const unauthorized = vi.fn();
    window.addEventListener('auth:unauthorized', unauthorized);
    try {
      const pending = uploadFile({
        agentId: 'a',
        path: 'x.txt',
        sessionId: 's',
        count: 1,
        file: new Blob(['x']),
      });
      await Promise.resolve();
      const xhr = FakeXhr.last;
      expect(xhr).toBeDefined();
      if (xhr === undefined) return;
      xhr.respond(401, { error: { code: 'unauthenticated', message: 'sign in' } });
      const err = await pending.catch((error: unknown) => error);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ status: 401, code: 'unauthenticated' });
      expect(unauthorized).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('auth:unauthorized', unauthorized);
    }
  });

  it('uploadFile dispatches auth:group-required only for a 403 group_required (#627)', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const refused = vi.fn();
    window.addEventListener('auth:group-required', refused);
    try {
      for (const [code, expected] of [
        ['forbidden', 0],
        ['group_required', 1],
      ] as const) {
        const pending = uploadFile({
          agentId: 'a',
          path: 'x.txt',
          sessionId: 's',
          count: 1,
          file: new Blob(['x']),
        });
        await Promise.resolve();
        FakeXhr.last?.respond(403, { error: { code, message: 'no' } });
        await expect(pending).rejects.toMatchObject({ status: 403, code });
        expect(refused).toHaveBeenCalledTimes(expected);
      }
    } finally {
      window.removeEventListener('auth:group-required', refused);
    }
  });
});
