import { Writable } from 'node:stream';

import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { AUDIT_EVENTS, auditWrite } from '../audit.js';
import { registerAuth } from '../auth/index.js';
import { buildLoggerOptions, resolveLogLevel } from '../logging.js';
import { TEST_ADMIN, TEST_USER, testAuthDeps, withSession } from './helpers/auth.js';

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

// #194 — the auth gate binds `{ actor, actorName, admin }` on BOTH request
// and reply loggers after `authenticate`; every handler line and Fastify's
// own completion lines name the acting user. Public routes carry no actor.
describe('gate actor binding (#194)', () => {
  it('the gate binds actor, actorName and admin on an authenticated request', async () => {
    const { stream, lines } = captureStream();
    const app = Fastify({ logger: buildLoggerOptions('info', stream) });
    await registerAuth(app, await testAuthDeps());
    app.get('/api/_probe/audit', async (req) => {
      auditWrite(req, AUDIT_EVENTS.agentCreate, { agentId: 'a1' });
      return { ok: true };
    });
    await app.ready();
    try {
      const userRes = await withSession(
        app,
        TEST_USER,
      )({ method: 'GET', url: '/api/_probe/audit' });
      expect(userRes.statusCode).toBe(200);

      const records = lines() as Array<Record<string, unknown>>;
      const userAudit = records.filter((line) => line.msg === 'audit');
      expect(userAudit).toHaveLength(1);
      expect(userAudit[0]).toMatchObject({
        actor: TEST_USER.sub,
        actorName: TEST_USER.username,
        admin: false,
        event: 'agent.create',
        agentId: 'a1',
      });
      // The reply-logger assignment: Fastify's OWN completion line carries
      // the actor (the incoming line predates the binding — never assert it).
      const userCompleted = records.filter((line) => line.msg === 'request completed');
      expect(userCompleted).toHaveLength(1);
      expect(userCompleted[0]).toMatchObject({ actor: TEST_USER.sub });

      const adminRes = await withSession(
        app,
        TEST_ADMIN,
      )({ method: 'GET', url: '/api/_probe/audit' });
      expect(adminRes.statusCode).toBe(200);
      const adminAudit = (lines() as Array<Record<string, unknown>>).filter(
        (line) => line.msg === 'audit',
      );
      expect(adminAudit).toHaveLength(2);
      expect(adminAudit[1]).toMatchObject({
        actor: TEST_ADMIN.sub,
        actorName: TEST_ADMIN.username,
        admin: true,
      });
    } finally {
      await app.close();
    }
  });

  it('a public route carries no actor binding', async () => {
    const { stream, lines } = captureStream();
    const app = Fastify({ logger: buildLoggerOptions('info', stream) });
    await registerAuth(app, await testAuthDeps());
    await app.ready();
    try {
      const res = await app.inject({ method: 'GET', url: '/api/auth/info' });
      expect(res.statusCode).toBe(200);
      const records = lines() as Array<Record<string, unknown>>;
      expect(records.length).toBeGreaterThan(0);
      for (const line of records) {
        expect(line).not.toHaveProperty('actor');
        expect(line).not.toHaveProperty('actorName');
        expect(line).not.toHaveProperty('admin');
      }
    } finally {
      await app.close();
    }
  });
});
