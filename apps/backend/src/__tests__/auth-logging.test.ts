import { Writable } from 'node:stream';

import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { buildLoggerOptions, resolveLogLevel } from '../logging.js';

function captureStream(): { stream: Writable; lines: () => unknown[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  return {
    stream,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l)),
  };
}

describe('resolveLogLevel', () => {
  it('defaults to info', () => {
    expect(resolveLogLevel({})).toBe('info');
  });

  it('rejects an invalid level', () => {
    expect(() => resolveLogLevel({ LOG_LEVEL: 'verbose' })).toThrow(/LOG_LEVEL/);
  });

  it('accepts a valid level', () => {
    expect(resolveLogLevel({ LOG_LEVEL: 'debug' })).toBe('debug');
  });
});

describe('buildLoggerOptions', () => {
  it('redacts cookie and authorization headers', async () => {
    const { stream, lines } = captureStream();
    const app = Fastify({ logger: buildLoggerOptions('info', stream) });
    app.get('/x', async (request) => {
      request.log.info({ req: request.raw }, 'hit');
      return { ok: true };
    });
    await app.ready();
    await app.inject({
      method: 'GET',
      url: '/x',
      headers: { cookie: 'aj_session=super-secret-token', authorization: 'Bearer also-secret' },
    });
    await app.close();

    // The req serializer replaces the whole object with method/url/remoteAddress
    // before redaction ever runs, so headers never reach the log line at all —
    // a stronger guarantee than redaction (which would still buffer the value).
    const text = JSON.stringify(lines());
    expect(text).not.toContain('super-secret-token');
    expect(text).not.toContain('also-secret');
    expect(text).not.toMatch(/"headers"/);
  });

  it('strips the query string from req.url (code/state/ticket)', async () => {
    const { stream, lines } = captureStream();
    const app = Fastify({ logger: buildLoggerOptions('info', stream) });
    app.get('/api/auth/callback', async () => ({ ok: true }));
    await app.ready();
    await app.inject({
      method: 'GET',
      url: '/api/auth/callback?code=abc123&state=xyz789',
    });
    await app.close();

    const text = JSON.stringify(lines());
    expect(text).not.toContain('abc123');
    expect(text).not.toContain('xyz789');
  });
});
