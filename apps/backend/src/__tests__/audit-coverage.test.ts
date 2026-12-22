// #194 (M17) — the route↔event coverage contract. The enumeration app
// (`helpers/enumeration-app.ts`) wires every route module, so
// `app.authRouteTable` is the full inventory; `ROUTE_EVENTS` maps each
// auditable unsafe route to exactly one `AUDIT_EVENTS` member and the three
// route exemptions plus #113's transport class are named. Adding an unsafe
// route without an event (or leaving a ghost row for a removed route) fails
// here — the test, not prose, is the enforcement. Test-local on purpose: the
// production vocabulary stays the only table in `audit.ts`.
import { Writable } from 'node:stream';
import type { FastifyRequest } from 'fastify';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { AUDIT_EVENTS, type AuditEvent, auditSystem, auditWrite } from '../audit.js';
import { buildLoggerOptions } from '../logging.js';
import { createEnumerationApp } from './helpers/enumeration-app.js';

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
// #113 — the THIRD exemption class (ADR-015 § Amendment 2026-11-30): the
// proxied-app transport pass-through, one row per unsafe method. The console
// forwards a body it never parses to agent-controlled code and names no
// console state without interpreting that body; the gateway's own
// per-endpoint and per-request lines are the trail.
const APPS_TRANSPORT_ROUTES = [
  'POST /apps/:agentId/*',
  'PUT /apps/:agentId/*',
  'PATCH /apps/:agentId/*',
  'DELETE /apps/:agentId/*',
] as const;
const EXEMPT = new Set([
  'POST /api/auth/logout',
  'POST /api/agents/:id/term/ticket',
  // #388 — the console's internal metering ingest (ADR-015 exemption): a
  // system-to-system caller with no user actor; the body is counts/ids only
  // and the proxy's flush line (counts/status) is the trail.
  'POST /internal/usage/maas',
  ...APPS_TRANSPORT_ROUTES,
]);
// #381 — a content-reading GET may audit without appearing in this UNSAFE-only
// table: `GET /files/export` streams the memory archive, so it emits
// `file.export` (bytes only). Every other event still needs an unsafe row.
const READ_ROUTE_EVENTS: readonly AuditEvent[] = [AUDIT_EVENTS.fileExport];
const ROUTE_EVENTS: Record<string, AuditEvent> = {
  // #135 — `GET /api/agents/:id/user-lookup` is a READ (exact-match lookup,
  // no listing, no committed state): it stays outside this UNSAFE-only
  // contract, so it has no event and no exemption row.
  'POST /api/admin/harnesses': AUDIT_EVENTS.harnessCreate,
  'PUT /api/admin/harnesses/:key': AUDIT_EVENTS.harnessUpdate,
  'DELETE /api/admin/harnesses/:key': AUDIT_EVENTS.harnessDelete,
  'PUT /api/admin/quotas': AUDIT_EVENTS.quotasUpdate,
  'PUT /api/admin/network-policy': AUDIT_EVENTS.globalPolicyUpdate,
  'PUT /api/admin/agents/:id/policy-override': AUDIT_EVENTS.policyOverrideUpdate,
  'POST /api/admin/shared-providers': AUDIT_EVENTS.sharedProviderCreate,
  'PATCH /api/admin/shared-providers/:providerName': AUDIT_EVENTS.sharedProviderUpdate,
  'DELETE /api/admin/shared-providers/:providerName': AUDIT_EVENTS.sharedProviderDelete,
  'POST /api/admin/shared-volumes': AUDIT_EVENTS.sharedVolumeCreate,
  'DELETE /api/admin/shared-volumes/:pvcName': AUDIT_EVENTS.sharedVolumeDelete,
  'POST /api/agents': AUDIT_EVENTS.agentCreate,
  'POST /api/agents/from-offering': AUDIT_EVENTS.agentProvision,
  'PATCH /api/agents/:id': AUDIT_EVENTS.agentUpdate,
  'PUT /api/agents/:id/config': AUDIT_EVENTS.agentConfig,
  'DELETE /api/agents/:id': AUDIT_EVENTS.agentDelete,
  'PUT /api/agents/:id/shares': AUDIT_EVENTS.agentShares,
  'POST /api/agents/:id/start': AUDIT_EVENTS.agentStart,
  'POST /api/agents/:id/stop': AUDIT_EVENTS.agentStop,
  // #374 — the owner keep-running switch; the idle stop's own `agent.stop`
  // line is the documented non-route emitter (auditSystem).
  'PUT /api/agents/:id/keep-running': AUDIT_EVENTS.agentKeepRunning,
  'POST /api/agents/:id/recreate': AUDIT_EVENTS.agentRecreate,
  'PUT /api/agents/:id/shared-providers': AUDIT_EVENTS.agentSharedProviders,
  'POST /api/agents/:id/credentials': AUDIT_EVENTS.credentialCreate,
  'DELETE /api/agents/:id/credentials/:credId': AUDIT_EVENTS.credentialDelete,
  'POST /api/agents/:id/network-requests/:chunkId/approve': AUDIT_EVENTS.networkApprove,
  'POST /api/agents/:id/network-requests/:chunkId/reject': AUDIT_EVENTS.networkReject,
  'DELETE /api/agents/:id/approved-rules/:host/:port': AUDIT_EVENTS.networkRevoke,
  'DELETE /api/kept-volumes/:pvcName': AUDIT_EVENTS.volumePurge,
  // #355 — the three unsafe session routes.
  'POST /api/agents/:id/sessions': AUDIT_EVENTS.sessionCreate,
  'POST /api/agents/:id/sessions/:sid/messages': AUDIT_EVENTS.sessionMessage,
  'POST /api/agents/:id/sessions/:sid/cancel': AUDIT_EVENTS.sessionCancel,
  // #356 — the permission decision (the sweeper's non-route expiry line is
  // the documented same-name emitter in audit.ts, not a route row).
  'POST /api/agents/:id/sessions/:sid/permissions/:requestId': AUDIT_EVENTS.sessionPermission,
  // #362 — the owner-only session DELETE (one line, ids only).
  'DELETE /api/agents/:id/sessions/:sid': AUDIT_EVENTS.sessionDelete,
  // #379 — one line per committed upload: sizes and counts only.
  'POST /api/agents/:id/files': AUDIT_EVENTS.fileUpload,
  'POST /api/agents/:id/files/import': AUDIT_EVENTS.fileImport,
  // #381 — the owner-only save-point writes and the memory remote.
  'POST /api/agents/:id/save-points/:commit/revert': AUDIT_EVENTS.savePointRevert,
  'POST /api/agents/:id/save-points/:commit/tag': AUDIT_EVENTS.savePointTag,
  'PUT /api/agents/:id/memory-remote': AUDIT_EVENTS.memoryRemoteSet,
  'POST /api/agents/:id/memory-remote/push': AUDIT_EVENTS.memoryRemotePush,
  // #390 — the Telegram notifications channel (the three service GETs are
  // reads; the service claim is unsafe and audited).
  'POST /api/agents/:id/channels/telegram/link-codes': AUDIT_EVENTS.channelLinkCode,
  'POST /api/agents/:id/channels/telegram/claims/:claimId/confirm': AUDIT_EVENTS.channelLinkConfirm,
  'POST /api/agents/:id/channels/telegram/claims/:claimId/deny': AUDIT_EVENTS.channelLinkDeny,
  'DELETE /api/agents/:id/channels/telegram/links/:linkId': AUDIT_EVENTS.channelUnlink,
  'POST /api/channels/telegram/service/link-claims': AUDIT_EVENTS.channelLinkClaim,
  // #638 — the two grant writes and the service-credentialed delivery-done
  // signal (ids + count only; the credential is not a user actor, but the
  // line itself is the trail — no exemption needed).
  'POST /api/agents/:id/github-grants': AUDIT_EVENTS.githubGrant,
  'DELETE /api/agents/:id/github-grants/:repositoryId': AUDIT_EVENTS.githubGrantRemove,
  'POST /internal/github-grants/resolve': AUDIT_EVENTS.githubResolve,
};

/** Every unsafe route registered on the console app instance (#113 widened
 *  the scope from "unsafe `/api` routes" to the whole table: `/apps/*` is a
 *  console route outside `/api`). The maas proxy is a separate Fastify
 *  instance and is not part of this table. `ready()` is required because
 *  the proxied-app plugin's routes materialize at plugin boot. */
async function unsafeRoutes(): Promise<Array<{ method: string; url: string }>> {
  const app = await createEnumerationApp();
  try {
    await app.ready();
    return app.authRouteTable.filter((r) => UNSAFE.has(r.method));
  } finally {
    await app.close();
  }
}

function routeKey(entry: { method: string; url: string }): string {
  return `${entry.method} ${entry.url}`;
}

function captureStream(): { stream: Writable; lines: () => Array<Record<string, unknown>> } {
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
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

describe('#194 audit coverage', () => {
  it('every unsafe route maps to an event or an exemption', async () => {
    const routes = await unsafeRoutes();
    const uncovered = routes
      .map(routeKey)
      .filter((key) => !EXEMPT.has(key) && !(key in ROUTE_EVENTS));
    expect(uncovered, 'unsafe routes with no audit event and no exemption').toEqual([]);
  });

  it('no table row names an unregistered route', async () => {
    const app = await createEnumerationApp();
    try {
      await app.ready();
      for (const key of [...Object.keys(ROUTE_EVENTS), ...EXEMPT]) {
        const [method, url] = key.split(' ');
        expect(method).toBeDefined();
        expect(url).toBeDefined();
        expect(app.hasRoute({ method: method as string, url: url as string }), key).toBe(true);
      }
    } finally {
      await app.close();
    }
  });

  it('the vocabulary matches AUDIT_EVENTS in both directions', () => {
    expect(new Set([...Object.values(ROUTE_EVENTS), ...READ_ROUTE_EVENTS])).toEqual(
      new Set(Object.values(AUDIT_EVENTS)),
    );
    // No event mapped to two routes: 44 rows, 44 distinct events.
    expect(new Set(Object.values(ROUTE_EVENTS)).size).toBe(Object.keys(ROUTE_EVENTS).length);
  });

  it('47 mapped + 7 exempt = 54 unsafe routes', async () => {
    // 54 = 47 audited + 3 exemptions (logout, term ticket, #388 ingest)
    //     + #113's four-row transport class
    // (ADR-015 § Amendment 2026-11-30): a silently deleted row fails even if
    // a route also disappeared. Each lane added its rows:
    // `POST /api/agents/from-offering` (#367, M25),
    // `PUT /api/agents/:id/keep-running` (#374, M26),
    // `POST /api/agents/:id/files` (#379, M27), #381's five save-point /
    // archive writes, #390's five Telegram channel routes and #608's PATCH ACL.
    const routes = await unsafeRoutes();
    expect(routes).toHaveLength(54);
    expect(Object.keys(ROUTE_EVENTS)).toHaveLength(47);
    expect(EXEMPT.size).toBe(7);
    // The eight unsafe write routes the pre-#194 fixture never wired: the
    // fixture shrinking must fail even if a table row also vanished.
    const present = new Set(routes.map(routeKey));
    for (const key of [
      ...APPS_TRANSPORT_ROUTES,
      'PUT /api/admin/quotas',
      'POST /api/agents/:id/network-requests/:chunkId/approve',
      'POST /api/agents/:id/network-requests/:chunkId/reject',
      'POST /api/admin/shared-providers',
      'DELETE /api/admin/shared-providers/:providerName',
      'POST /api/admin/shared-volumes',
      'DELETE /api/admin/shared-volumes/:pvcName',
      'PUT /api/agents/:id/shared-providers',
      'POST /internal/usage/maas',
    ]) {
      expect(present.has(key), key).toBe(true);
    }
  });

  it('auditWrite emits one msg:audit line with audit:true and reserved keys win', async () => {
    const { stream, lines } = captureStream();
    const app = Fastify({ logger: buildLoggerOptions('info', stream) });
    app.post('/probe', async (req) => {
      auditWrite(req, AUDIT_EVENTS.agentCreate, { agentId: 'a1' });
      return { ok: true };
    });
    app.post('/probe-forged', async (req) => {
      auditWrite(req, AUDIT_EVENTS.agentCreate, {
        audit: false,
        event: 'forged' as AuditEvent,
      });
      return { ok: true };
    });
    await app.ready();
    try {
      await app.inject({ method: 'POST', url: '/probe' });
      const first = lines().filter((line) => line.msg === 'audit');
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({
        msg: 'audit',
        audit: true,
        event: 'agent.create',
        agentId: 'a1',
      });

      await app.inject({ method: 'POST', url: '/probe-forged' });
      const all = lines().filter((line) => line.msg === 'audit');
      expect(all).toHaveLength(2);
      // Reserved keys are written last: the forged ones lose.
      expect(all[1]).toMatchObject({ audit: true, event: 'agent.create' });

      // Compile-only guard: an object literal (a request body) is not an
      // AuditValue, so this line cannot compile outside the expect-error.
      const bodyGuard = (req: FastifyRequest): void => {
        // @ts-expect-error a request body is not an AuditValue
        auditWrite(req, AUDIT_EVENTS.agentCreate, { body: req.body });
      };
      expect(bodyGuard).toBeTypeOf('function');
    } finally {
      await app.close();
    }
  });
});

// #374 — the system-actor emitter: `actor` is written LAST and is always the
// literal, so an event field named `actor` cannot shadow it.
describe('auditSystem (#374, ADR-015 amendment)', () => {
  it('writes the literal system actor last and keeps the reserved keys', async () => {
    const { stream, lines } = captureStream();
    const app = Fastify({ logger: buildLoggerOptions('info', stream) });
    try {
      auditSystem(app.log, AUDIT_EVENTS.agentStop, {
        agentId: 'a0000000-0000-4000-8000-000000000001',
        status: 'stopping',
        reason: 'idle',
        actor: 'forged',
      });
    } finally {
      await app.close();
    }
    const line = lines()[0];
    expect(line).toMatchObject({
      audit: true,
      event: 'agent.stop',
      agentId: 'a0000000-0000-4000-8000-000000000001',
      status: 'stopping',
      reason: 'idle',
      actor: 'system',
    });
  });
});
