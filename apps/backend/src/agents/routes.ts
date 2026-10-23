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
import { AgentNameTakenError, AgentNotFoundError, AgentOwnerUnknownError } from '../db/index.js';
import {
  AGENT_NAME_TAKEN,
  AGENT_NOT_FOUND,
  agentError,
  callerFromRequest,
  type LoadAgentForUser,
} from './access.js';
import type { AgentStore } from './store.js';
import {
  parseCreateAgentBody,
  parseDeleteData,
  parseReplaceSharesBody,
  parseUpdateAgentBody,
} from './validation.js';

export interface AgentRouteDeps {
  store: AgentStore;
  loadAgentForUser: LoadAgentForUser;
  adminGroup: string | undefined;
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
  const { store, loadAgentForUser, adminGroup } = deps;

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
      try {
        // #79 creates the PVC under this name.
        const agent = await store.createAgent({
          id,
          name: fields.name,
          description: fields.description,
          ownerSub: req.user.sub,
          harness: fields.harness,
          storageMode: fields.storageMode,
          volumeName: `agent-${id}`,
          sharedVolumeName: fields.sharedVolumeName,
        });
        return reply.code(201).send(toAgentDetail(agent, 'owner', []));
      } catch (err) {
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
      // D6: the value is unused today (no PVC exists yet); #79 acts on it
      // for the PVC and #80 for deleting the sandbox before the row.
      const v = parseDeleteData(req.query);
      if (!v.ok) {
        return reply.code(400).send(v.body);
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
