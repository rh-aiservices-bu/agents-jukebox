// Kept-volume routes (#143, M15; ADR-010 amendment 2026-11-24): the
// caller's own kept volumes, the owner/admin purge of one, and the
// admin-only list across owners. ADR-011 order: the global session gate
// first (invariant 4), then the row's owner check; the purge's target is a
// LEDGER ROW, not an agent, so there is no loadAgentForUser here. The
// DELETE rides the global unsafe-method Origin gate — no route-local CSRF.
// Purge deletes exactly one PVC by name through volumes.remove's
// assertAgentVolumeName: the console Role has no namespace-wide PVC `list`
// (console-role.yaml) and never gains one. Invariant 3: names, ids, subs
// and status codes only.
import type { KeptVolumeListResponse } from '@agents-jukebox/shared';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AUDIT_EVENTS, auditWrite } from '../audit.js';
import {
  agentError,
  callerFromRequest,
  KEPT_VOLUME_DELETE_FAILED,
  KEPT_VOLUME_NOT_FOUND,
} from './access.js';
import type { AgentStore } from './store.js';
import { parseListLimit } from './validation.js';
import { AgentVolumeError, type AgentVolumes, isAgentVolumeName } from './volumes.js';

export interface KeptVolumeRouteDeps {
  store: AgentStore;
  volumes: Pick<AgentVolumes, 'remove'>;
  adminGroup: string | undefined;
}

// Local twin of agentRouteErrorHandler (routes.ts) with the INVALID_BODY
// fixed body — same reason as approved-rules-routes.ts: importing the
// route module's handler would be a circular import.
function keptVolumeRouteErrorHandler(
  err: FastifyError,
  req: FastifyRequest,
  reply: FastifyReply,
): void {
  if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
    reply
      .code(err.statusCode)
      .send(agentError('invalid_body', 'request body must be a JSON object within the size limit'));
    return;
  }
  req.log.error({ err }, 'kept-volume route failed');
  reply.code(500).send(agentError('internal', 'internal error'));
}

export function registerKeptVolumeRoutes(app: FastifyInstance, deps: KeptVolumeRouteDeps): void {
  const { store, volumes, adminGroup } = deps;

  // 1. The caller's own kept volumes — any session, no admin branch (an
  //    admin sees their own here; the admin list is route 2). Newest first.
  app.get(
    '/api/kept-volumes',
    { errorHandler: keptVolumeRouteErrorHandler },
    async (req, reply) => {
      const body: KeptVolumeListResponse = { volumes: await store.listKeptVolumes(req.user.sub) };
      return reply.code(200).send(body);
    },
  );

  // 2. Every owner's kept volumes — administrator. `requireAdmin` answers
  //    403 before any store read (identical for every caller). `?limit=`
  //    is parseListLimit (default AGENTS_LIST_MAX, clamp, 400 invalid_limit);
  //    read limit + 1 so `truncated` is exact.
  app.get<{ Querystring: unknown }>(
    '/api/admin/kept-volumes',
    { preHandler: app.requireAdmin, errorHandler: keptVolumeRouteErrorHandler },
    async (req, reply) => {
      const v = parseListLimit(req.query);
      if (!v.ok) {
        return reply.code(400).send(v.body);
      }
      const rows = await store.listAllKeptVolumes(v.value + 1);
      const truncated = rows.length > v.value;
      const body: KeptVolumeListResponse = {
        volumes: truncated ? rows.slice(0, v.value) : rows,
        truncated,
      };
      return reply.code(200).send(body);
    },
  );

  // 3. Purge one kept PVC — owner or admin. Unknown, malformed and
  //    not-yours are one byte-identical 404 (the existence-leak rule).
  //    PVC first, row second: a failed Kubernetes delete keeps the row (a
  //    retry converges); `remove` treats 404 as success, so an out-of-band
  //    delete is remediated by purging the stale row.
  app.delete<{ Params: { pvcName: string } }>(
    '/api/kept-volumes/:pvcName',
    { errorHandler: keptVolumeRouteErrorHandler },
    async (req, reply) => {
      const caller = callerFromRequest(req, adminGroup);
      const name = req.params.pvcName;
      if (!isAgentVolumeName(name)) {
        return reply.code(404).send(KEPT_VOLUME_NOT_FOUND);
      }
      const row = await store.getKeptVolume(name);
      if (row === undefined || (!caller.admin && row.ownerSub !== caller.sub)) {
        return reply.code(404).send(KEPT_VOLUME_NOT_FOUND);
      }
      try {
        await volumes.remove(name);
      } catch (err) {
        req.log.error(
          { pvcName: name, code: err instanceof AgentVolumeError ? err.code : undefined },
          'kept-volume purge failed: the PVC could not be deleted',
        );
        return reply.code(502).send(KEPT_VOLUME_DELETE_FAILED);
      }
      await store.deleteKeptVolume(name);
      auditWrite(req, AUDIT_EVENTS.volumePurge, { pvcName: name, ownerSub: row.ownerSub });
      return reply.code(204).send();
    },
  );
}
