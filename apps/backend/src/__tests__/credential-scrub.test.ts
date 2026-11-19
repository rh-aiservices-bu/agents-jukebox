// #87 — unit tests for `credentials/scrub.ts`: the module-level secret
// registry (`registerSecret`), the deep structure-preserving scrubber
// (`scrubSecrets`), and the pino `hooks.logMethod` (`createScrubHook`)
// through a real Fastify logger with `logging.ts`'s `buildLoggerOptions`.
// The scrubber is the belt; the route's register/release discipline is
// proven in the route tests (credential-routes.test.ts).
import { Writable } from 'node:stream';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createScrubHook,
  registerSecret,
  resetSecretsForTests,
  scrubSecrets,
} from '../credentials/scrub.js';
import { buildLoggerOptions } from '../logging.js';

afterEach(() => {
  resetSecretsForTests();
});

function captureStream(): { stream: Writable; text: () => string; lines: () => unknown[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  return {
    stream,
    text: () => chunks.join(''),
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l)),
  };
}

const SECRET = 'sk-scrub-sentinel-value-424242';

describe('registerSecret', () => {
  it('registers a value so scrubString censors it', () => {
    const release = registerSecret(SECRET);
    expect(scrubSecrets(`prefix ${SECRET} suffix`)).toBe('[redacted-credential]');
    release();
  });

  it('ignores empty and short values (< 8 chars) so a mundane string cannot censor logs', () => {
    expect(registerSecret('')).toString;
    expect(scrubSecrets('short')).toBe('short');
    for (const short of ['a', '1234567', '']) {
      const release = registerSecret(short);
      expect(scrubSecrets(`contains ${short} inside`)).toBe(`contains ${short} inside`);
      release();
    }
  });

  it('registers at exactly 8 chars', () => {
    const eight = '12345678';
    const release = registerSecret(eight);
    expect(scrubSecrets(`x ${eight} y`)).toBe('[redacted-credential]');
    release();
  });

  it('the release function stops censoring', () => {
    const release = registerSecret(SECRET);
    expect(scrubSecrets(SECRET)).toBe('[redacted-credential]');
    release();
    expect(scrubSecrets(SECRET)).toBe(SECRET);
  });

  it('the release function is idempotent (double release is safe)', () => {
    const release = registerSecret(SECRET);
    release();
    release();
    expect(scrubSecrets(SECRET)).toBe(SECRET);
  });

  it('double release of the same registered value converges (set semantics)', () => {
    const releaseA = registerSecret(SECRET);
    const releaseB = registerSecret(SECRET);
    releaseA();
    releaseB();
    expect(scrubSecrets(SECRET)).toBe(SECRET);
  });
});

describe('scrubSecrets', () => {
  it('censors a bare string containing the value, whole', () => {
    registerSecret(SECRET);
    expect(scrubSecrets(SECRET)).toBe('[redacted-credential]');
    expect(scrubSecrets(`Bearer ${SECRET}`)).toBe('[redacted-credential]');
    // Whole-string replacement: no partial masking leaking length/prefix.
    expect(scrubSecrets(`Bearer ${SECRET}`)).not.toContain(SECRET.slice(0, 8));
  });

  it('leaves an unregistered string unchanged', () => {
    expect(scrubSecrets('an ordinary unregistered message')).toBe(
      'an ordinary unregistered message',
    );
  });

  it('walks nested plain objects (own enumerable keys)', () => {
    registerSecret(SECRET);
    const input = { a: { b: { c: SECRET } }, d: 'clean' };
    const out = scrubSecrets(input);
    expect(out).toEqual({ a: { b: { c: '[redacted-credential]' } }, d: 'clean' });
    // The input object is not mutated.
    expect(input.a.b.c).toBe(SECRET);
  });

  it('walks arrays', () => {
    registerSecret(SECRET);
    const out = scrubSecrets(['clean', SECRET, { deep: SECRET }]);
    expect(out).toEqual(['clean', '[redacted-credential]', { deep: '[redacted-credential]' }]);
  });

  it('an Error whose message embeds the value is censored by cloning, name/code/stack kept', () => {
    registerSecret(SECRET);
    const err = new Error(`connect ECONNREFUSED for ${SECRET}`);
    err.name = 'SdkError';
    Object.assign(err, { code: 'unavailable' });
    const out = scrubSecrets(err);
    expect(out).toBeInstanceOf(Error);
    const outErr = out as Error;
    expect(outErr.message).toBe('[redacted-credential]');
    expect(outErr.message).not.toContain('sk-scrub');
    expect(outErr.name).toBe('SdkError');
    expect('code' in outErr && outErr.code).toBe('unavailable');
    // The original is untouched (clone, not mutation).
    expect(err.message).toContain(SECRET);
  });

  it('the cloned Error keeps only the first stack line', () => {
    registerSecret(SECRET);
    const err = new Error('safe message');
    const originalLines = (err.stack ?? '').split('\n').length;
    const out = scrubSecrets(err) as Error;
    expect((out.stack ?? '').split('\n').length).toBeLessThanOrEqual(originalLines);
    expect((out.stack ?? '').split('\n')[0]).toBe((err.stack ?? '').split('\n')[0]);
  });

  it('an { err } merge-object shape keeps the Error shape (instanceof survives)', () => {
    registerSecret(SECRET);
    const out = scrubSecrets({ err: new Error(`wrapped ${SECRET}`) });
    expect(out).toEqual({ err: expect.any(Error) });
    const err = (out as { err: unknown }).err;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('[redacted-credential]');
  });

  it('class instances pass through unchanged (not plain records)', () => {
    registerSecret(SECRET);
    const date = new Date(0);
    const buffer = Buffer.from('binary');
    expect(scrubSecrets(date)).toBe(date);
    expect(scrubSecrets(buffer)).toBe(buffer);
  });

  it('non-string primitives pass through', () => {
    expect(scrubSecrets(42)).toBe(42);
    expect(scrubSecrets(true)).toBe(true);
    expect(scrubSecrets(null)).toBeNull();
    expect(scrubSecrets(undefined)).toBeUndefined();
  });
});

describe('createScrubHook', () => {
  it('maps args through scrubSecrets then invokes the original method', () => {
    registerSecret(SECRET);
    const seen: unknown[][] = [];
    const method = (msg: unknown, ...rest: unknown[]) => {
      seen.push([msg, ...rest]);
    };
    const hook = createScrubHook();
    // Whole-string replacement: a msg embedding the value is replaced whole.
    hook.logMethod.call({}, [`msg ${SECRET}`, { nested: SECRET }, 'extra'], method, 30);
    expect(seen).toEqual([['[redacted-credential]', { nested: '[redacted-credential]' }, 'extra']]);
  });

  it('preserves the this binding and the arg order', () => {
    const seen: { self: unknown; msg: unknown }[] = [];
    const receiver = { marker: true };
    const method = function (this: unknown, msg: unknown) {
      seen.push({ self: this, msg });
    };
    const hook = createScrubHook();
    hook.logMethod.call(receiver, ['hello'], method, 30);
    expect(seen[0]?.self).toBe(receiver);
    expect(seen[0]?.msg).toBe('hello');
  });
});

describe('scrubber through a real Fastify logger (buildLoggerOptions)', () => {
  it('a registered value never reaches the captured log stream', async () => {
    const { stream, text } = captureStream();
    const app = Fastify({ logger: buildLoggerOptions('info', stream) });
    app.get('/x', async (request) => {
      const release = registerSecret(SECRET);
      try {
        request.log.info({ nested: { v: SECRET } }, `msg embeds ${SECRET}`);
      } finally {
        release();
      }
      return { ok: true };
    });
    await app.ready();
    await app.inject({ method: 'GET', url: '/x' });
    await app.close();

    const captured = text();
    expect(captured).not.toContain(SECRET);
    expect(captured).not.toContain(SECRET.slice(0, 12));
    expect(captured).toContain('[redacted-credential]');
  });

  it('after release the same value logs unchanged (registry is the only censor)', async () => {
    const { stream, lines } = captureStream();
    const app = Fastify({ logger: buildLoggerOptions('info', stream) });
    app.get('/y', async (request) => {
      const release = registerSecret(SECRET);
      release();
      request.log.info(`after release ${SECRET}`);
      return { ok: true };
    });
    await app.ready();
    await app.inject({ method: 'GET', url: '/y' });
    await app.close();

    // Fastify logs its own request/response lines first; find the target msg.
    const target = lines().find(
      (l) =>
        typeof l === 'object' &&
        l !== null &&
        'msg' in l &&
        String(l.msg).includes('after release'),
    );
    expect(target).toMatchObject({ msg: `after release ${SECRET}` });
  });

  it('an Error arg through the hook keeps its shape and censors the message', async () => {
    const { stream, lines } = captureStream();
    const app = Fastify({ logger: buildLoggerOptions('info', stream) });
    app.get('/z', async (request) => {
      const release = registerSecret(SECRET);
      try {
        request.log.info({ err: new Error(`boom ${SECRET}`) }, 'failed');
      } finally {
        release();
      }
      return { ok: true };
    });
    await app.ready();
    await app.inject({ method: 'GET', url: '/z' });
    await app.close();

    const first = lines().find((l) => typeof l === 'object' && l !== null && 'err' in l) as
      | { err?: { message?: string; type?: string } }
      | undefined;
    // pino's error serializer renders the cloned Error as {type, message, stack}.
    expect(first?.err?.message).toBe('[redacted-credential]');
    expect(first?.err?.type).toBe('Error');
  });
});
