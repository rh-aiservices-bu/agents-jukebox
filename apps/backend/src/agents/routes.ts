// Agent API routes (#78): GET/POST /api/agents, GET/PATCH/DELETE
// /api/agents/:id, PUT /api/agents/:id/shares. Every by-id route calls
// `loadAgentForUser` before reading its body (invariant 8, ADR-011
// amendment); see docs/architecture/api.md for the route contract.

import { randomUUID } from 'node:crypto';
import type {
  Agent,
  AgentDetail,
  AgentRole,
  AgentStatus,
  AgentSummary,
} from '@agents-jukebox/shared';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AgentLimitReachedError,
  AgentNameTakenError,
  AgentNotFoundError,
  AgentOwnerUnknownError,
} from '../db/index.js';
import {
  AGENT_LIMIT_REACHED,
  AGENT_NAME_TAKEN,
  AGENT_NOT_FOUND,
  agentError,
  callerFromRequest,
  type LoadAgentForUser,
  STORAGE_QUOTA_EXCEEDED,
} from './access.js';
import type { AgentLimits } from './limits.js';
import type { AgentStore } from './store.js';
import {
  parseCreateAgentBody,
  parseDeleteData,
  parseReplaceSharesBody,
  parseUpdateAgentBody,
} from './validation.js';
import { AgentVolumeError, type AgentVolumes, agentVolumeName } from './volumes.js';

export interface AgentRouteDeps {
  store: AgentStore;
  loadAgentForUser: LoadAgentForUser;
  adminGroup: string | undefined;
  volumes: AgentVolumes;
  limits: AgentLimits;
}

// #79: AgentVolumeError carries a code + optional HTTP status; never log
// the raw Kubernetes response body (CWE-209), only these two fields.
function codeOf(err: unknown): string | undefined {
  return err instanceof AgentVolumeError ? err.code : undefined;
}

function statusOf(err: unknown): number | undefined {
  return err instanceof AgentVolumeError ? err.httpStatus : undefined;
}

// #79 round-1 quality/conformance M2: `codeOf`/`statusOf` are undefined
// for anything that is not an `AgentVolumeError` (socket timeout,
// ECONNREFUSED/ENOTFOUND, an unreadable SA token/namespace file,
// `agentVolumeName` throwing). `AgentVolumeError.message` already
// excludes the Kubernetes response body by construction (CWE-209), so
// logging `message`/`name` for the non-`AgentVolumeError` case leaks
// nothing and restores diagnosability — never log the raw `err` object,
// which could carry request internals.
//
// #79 round-2 quality L3: `AgentVolumeError.message` is just as safe
// (no raw body, ever) and for `bind_timeout` now carries the last
// transient GET status/error seen during the Bound wait — without this,
// an all-transient timeout logged only `code: 'bind_timeout'` with no
// cause at all, since `httpStatus` is unset for that code. Include the
// message for every `AgentVolumeError` rather than special-casing one code.
function diagnosticOf(err: unknown): string | undefined {
  if (err instanceof AgentVolumeError) {
    return err.message;
  }
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

// No sandbox exists for any agent until 8.4 (#80) creates `agent-<id>`;
// #80 replaces this with the gateway projection (`off` = no sandbox / stopped).
function toAgentSummary(agent: Agent, role: AgentRole): AgentSummary {
  const status: AgentStatus = 'off';
  return { ...agent, status, role };
}

function toAgentDetail(agent: Agent, role: AgentRole, shares: AgentDetail['shares']): AgentDetail {
  return { ...toAgentSummary(agent, role), shares };
}

function agentRouteErrorHandler(err: FastifyError, req: FastifyRequest, reply: FastifyReply): void {
  if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
    reply
      .code(err.statusCode)
      .send(agentError('invalid_body', 'request body must be a JSON object within the size limit'));
    return;
  }
  req.log.error({ err }, 'agent route failed');
  reply.code(500).send(agentError('internal', 'internal error'));
}

export function registerAgentRoutes(app: FastifyInstance, deps: AgentRouteDeps): void {
  const { store, loadAgentForUser, adminGroup, volumes, limits } = deps;

  // 1. List
  app.get('/api/agents', { errorHandler: agentRouteErrorHandler }, async (req, reply) => {
    const caller = callerFromRequest(req, adminGroup);
    const agents = caller.admin
      ? await store.listAllAgents()
      : await store.listVisibleAgents(caller);
    const otherRole: AgentRole = caller.admin ? 'admin' : 'shared';
    return reply
      .code(200)
      .send(
        agents.map((agent) =>
          toAgentSummary(agent, agent.ownerSub === caller.sub ? 'owner' : otherRole),
        ),
      );
  });

  // 2. Create
  app.post<{ Body: unknown }>(
    '/api/agents',
    { errorHandler: agentRouteErrorHandler },
    async (req, reply) => {
      const v = parseCreateAgentBody(req.body);
      if (!v.ok) {
        return reply.code(400).send(v.body);
      }
      const fields = v.value;
      if (fields.storageMode === 'shared') {
        // #92 replaces this with the registry lookup, same code.
        return reply
          .code(400)
          .send(
            agentError(
              'shared_volume_not_registered',
              `shared volume ${fields.sharedVolumeName} is not registered by an administrator`,
            ),
          );
      }
      const id = randomUUID();
      const volumeName = agentVolumeName(id);
      // #139: admins are exempt from the per-user cap (ADR-011 amendment,
      // "admins may do everything"); the namespace storage quota still
      // bounds everyone. cap === 0 disables the cap entirely.
      const caller = callerFromRequest(req, adminGroup);
      const cap = caller.admin ? 0 : limits.maxAgentsPerUser;
      const createInput = {
        id,
        name: fields.name,
        description: fields.description,
        ownerSub: req.user.sub,
        harness: fields.harness,
        storageMode: fields.storageMode,
        volumeName,
        sharedVolumeName: fields.sharedVolumeName,
      };
      let agent: Agent;
      try {
        agent =
          cap > 0
            ? await store.createAgentWithinLimit(createInput, cap)
            : await store.createAgent(createInput);
      } catch (err) {
        if (err instanceof AgentLimitReachedError) {
          req.log.info({ limit: err.limit }, 'agent create: per-user cap reached');
          return reply.code(409).send(AGENT_LIMIT_REACHED(err.limit));
        }
        if (err instanceof AgentNameTakenError) {
          return reply.code(409).send(AGENT_NAME_TAKEN);
        }
        if (err instanceof AgentOwnerUnknownError) {
          req.log.warn('agent create: session user has no users row');
          return reply
            .code(401)
            .send(agentError('unauthenticated', 'session user is unknown; sign in again'));
        }
        throw err;
      }

      try {
        await volumes.provision({ agentId: id, volumeName });
      } catch (err) {
        // #139: a quota rejection is expected capacity exhaustion, not an
        // operational fault — log at warn, not error.
        const quota = err instanceof AgentVolumeError && err.code === 'quota_exceeded';
        req.log[quota ? 'warn' : 'error'](
          {
            agentId: id,
            volumeName,
            code: codeOf(err),
            httpStatus: statusOf(err),
            diagnostic: diagnosticOf(err),
          },
          'agent volume provisioning failed',
        );
        // #79 round-1 quality/security L1, boundary F3: a 409 on create
        // means the API server already answered that the name exists —
        // nothing was created by this request, so a rollback DELETE
        // would either 403/404 pointlessly or, in the UUID-collision
        // case, delete a PVC this request did not create. Skip it only
        // for that one case; every other provision failure still rolls
        // back (a create that merely timed out may have succeeded
        // server-side, and bind_* failures mean a real PVC was created).
        // #139: a quota rejection is likewise skipped — the ResourceQuota
        // admission check rejected the object before it was created, so
        // there is nothing to roll back either.
        const skipRollbackRemove =
          (err instanceof AgentVolumeError &&
            err.code === 'create_failed' &&
            err.httpStatus === 409) ||
          quota;
        if (!skipRollbackRemove) {
          await volumes
            .remove(volumeName)
            .catch((e) =>
              req.log.error(
                { agentId: id, code: codeOf(e), diagnostic: diagnosticOf(e) },
                'agent volume rollback failed',
              ),
            );
        }
        await store
          .deleteAgent(id)
          .catch((e) => req.log.error({ agentId: id, err: e }, 'agent row rollback failed'));
        if (quota) {
          return reply.code(507).send(STORAGE_QUOTA_EXCEEDED);
        }
        return reply
          .code(502)
          .send(agentError('volume_provision_failed', 'the agent volume could not be provisioned'));
      }
      return reply.code(201).send(toAgentDetail(agent, 'owner', []));
    },
  );

  // 3. Get by id — owner / admin / shared
  app.get<{ Params: { id: string } }>(
    '/api/agents/:id',
    { errorHandler: agentRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      return reply.code(200).send(toAgentDetail(lookup.agent, lookup.role, lookup.shares));
    },
  );

  // 4. Update — owner / admin only
  app.patch<{ Params: { id: string }; Body: unknown }>(
    '/api/agents/:id',
    { errorHandler: agentRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const v = parseUpdateAgentBody(req.body);
      if (!v.ok) {
        return reply.code(400).send(v.body);
      }
      try {
        // TOCTOU note: the row is looked up again by id only (no owner_sub
        // in the WHERE). Safe today because ids are server-generated UUIDs
        // (no reuse) and ownership never transfers between the lookup above
        // and this write; revisit if either changes (#78 security review).
        const agent = await store.updateAgent(req.params.id, v.value);
        if (agent === undefined) {
          return reply.code(404).send(AGENT_NOT_FOUND);
        }
        return reply.code(200).send(toAgentDetail(agent, lookup.role, lookup.shares));
      } catch (err) {
        if (err instanceof AgentNameTakenError) {
          return reply.code(409).send(AGENT_NAME_TAKEN);
        }
        throw err;
      }
    },
  );

  // 5. Delete — owner / admin only
  app.delete<{ Params: { id: string }; Querystring: unknown }>(
    '/api/agents/:id',
    { errorHandler: agentRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      // #80 deletes the sandbox before this volume step (no sandbox
      // exists yet today).
      const v = parseDeleteData(req.query);
      if (!v.ok) {
        return reply.code(400).send(v.body);
      }
      const volumeName = lookup.agent.volumeName;
      try {
        if (v.value) {
          await volumes.remove(volumeName);
        } else {
          await volumes.orphan(volumeName);
          req.log.info(
            { agentId: req.params.id, volumeName },
            'agent deleted with deleteData=false: volume kept and labeled orphaned',
          );
        }
      } catch (err) {
        req.log.error(
          {
            agentId: req.params.id,
            volumeName,
            code: codeOf(err),
            httpStatus: statusOf(err),
            diagnostic: diagnosticOf(err),
          },
          'agent volume delete failed',
        );
        return reply
          .code(502)
          .send(
            agentError(
              'volume_delete_failed',
              'the agent volume could not be released; the agent was not deleted',
            ),
          );
      }
      // TOCTOU note: deleted by id only — same assumption as the PATCH
      // handler above (server-generated UUIDs, no ownership transfer).
      const deleted = await store.deleteAgent(req.params.id);
      if (!deleted) {
        return reply.code(404).send(AGENT_NOT_FOUND);
      }
      return reply.code(204).send();
    },
  );

  // 6. Replace shares — owner / admin only
  app.put<{ Params: { id: string }; Body: unknown }>(
    '/api/agents/:id/shares',
    { errorHandler: agentRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: true });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const v = parseReplaceSharesBody(req.body);
      if (!v.ok) {
        return reply.code(400).send(v.body);
      }
      try {
        // TOCTOU note: same assumption as the PATCH/DELETE handlers above.
        const shares = await store.replaceShares(req.params.id, v.value, req.user.sub);
        return reply.code(200).send({ shares });
      } catch (err) {
        if (err instanceof AgentNotFoundError) {
          return reply.code(404).send(AGENT_NOT_FOUND);
        }
        throw err;
      }
    },
  );
}
