/**
 * Lifecycle panel proxies (#28): thin REST routes over the GatewayClient's
 * sandbox list/get/logs/stop/delete surface. Exemplar: repos/clone.ts —
 * registration → validation → gateway call → errorCode discrimination →
 * { error: { code, message } } (D5; the repo-list's bare shape is #32's
 * target, untouched here). No live lifecycle edits (S6): every action maps
 * to a stop/delete RPC — never an Update RPC (none exists,
 * S6-template-composition.md:79-81).
 *
 * #80 (D9, closing the F5 authorization gap, invariant 8/ADR-011): every
 * route here is admin-only (`preHandler: app.requireAdmin`) — this is the
 * raw-workspace sandbox surface, not the per-agent one (`agents/routes.ts`
 * is the authorized path for everyone else). A non-admin session gets 403
 * `forbidden`; an anonymous one still 401s first (auth runs before the
 * admin check).
 */
import { NAME_MAX_LENGTH, NAME_PATTERN } from '@agents-jukebox/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { BackendConfig } from '../config.js';
import { errorCode, type GatewayClient } from '../gateway/client.js';

export interface SandboxDeps {
  gateway: GatewayClient;
  config: BackendConfig;
}

// The `lines` query param bounds the raw getSandboxLogs request; 0 =
// gateway default 2000 (openshell_pb.d.ts:5426-5430). The cap is route-
// owned (the gateway's own buffer is larger; 100k is a UI sanity bound).
const LOG_LINES_MAX = 100_000;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Shared error mapping for the four gateway-backed routes (D5 shape,
 * CWE-209 discipline per repos/clone.ts:210-217):
 *
 * - `not_found` → 404 `{code:'sandbox_not_found'}` (DELETE overrides to the
 *   idempotent 204 via `notFoundStatus`),
 * - `invalid_config` → 500 `{code:'internal'}` + a fixed route message (our
 *   composition is wrong — never leak details beyond the code),
 * - any other SDK code → 502 `{code, message}` (SDK messages are
 *   gateway-owned and already sanitized by the SDK — same as the clone
 *   route ships today),
 * - non-SDK → 500 `{code:'internal'}` + a fixed route message; the full
 *   exception detail goes to `app.log.error` only, never the body.
 */
function sendSandboxError(
  app: FastifyInstance,
  reply: FastifyReply,
  err: unknown,
  context: string,
  opts: { notFoundStatus?: number; fixedInternal: string },
): void {
  const code = errorCode(err);
  const message = errorMessage(err);
  if (code === 'not_found') {
    const status = opts.notFoundStatus ?? 404;
    reply.code(status).send({
      error: { code: 'sandbox_not_found', message: 'sandbox not found' },
    });
    return;
  }
  if (code === 'invalid_config') {
    reply.code(500).send({ error: { code: 'internal', message: opts.fixedInternal } });
    return;
  }
  if (code !== null) {
    reply.code(502).send({ error: { code, message } });
    return;
  }
  // Non-SDK error — never leak the exception text (CWE-209: it can embed
  // gateway URLs and internal state); full detail goes to the server log.
  app.log.error(err, `sandbox route failed with a non-SDK error (${context})`);
  reply.code(500).send({ error: { code: 'internal', message: opts.fixedInternal } });
}

function invalidNameError(): { code: number; body: { error: { code: string; message: string } } } {
  return {
    code: 400,
    body: {
      error: {
        code: 'invalid_name',
        message: 'name must be 1-63 chars of [a-z0-9._-], not starting or ending with punctuation',
      },
    },
  };
}

/** Four lockstep call sites (detail/logs/delete/stop) validate `:name` identically. */
function isValidName(name: string): boolean {
  return name.length >= 1 && name.length <= NAME_MAX_LENGTH && NAME_PATTERN.test(name);
}

export function registerSandboxRoutes(app: FastifyInstance, deps: SandboxDeps): void {
  const { gateway } = deps;

  // 1. List — bare array (the GET /api/repos list convention; the bare
  // { error: string } arm there is #32's, NOT copied — D5 shape on errors).
  app.get('/api/sandboxes', { preHandler: app.requireAdmin }, async (_req, reply) => {
    try {
      return reply.code(200).send(await gateway.listSandboxes());
    } catch (err) {
      sendSandboxError(app, reply, err, 'list', {
        fixedInternal: 'internal error while listing sandboxes',
      });
    }
  });

  // 2. Detail — :name validated before any gateway call.
  app.get<{ Params: { name: string } }>(
    '/api/sandboxes/:name',
    { preHandler: app.requireAdmin },
    async (req, reply) => {
      const { name } = req.params;
      if (!isValidName(name)) {
        const e = invalidNameError();
        return reply.code(e.code).send(e.body);
      }
      try {
        return reply.code(200).send(await gateway.getSandbox(name));
      } catch (err) {
        sendSandboxError(app, reply, err, `get ${name}`, {
          fixedInternal: 'internal error while querying the sandbox',
        });
      }
    },
  );

  // 3. Logs — :name validated; `lines` optional, integer 0..LOG_LINES_MAX,
  // absent → facade called with undefined (it sends 0 = gateway default).
  app.get<{ Params: { name: string }; Querystring: { lines?: string } }>(
    '/api/sandboxes/:name/logs',
    { preHandler: app.requireAdmin },
    async (req, reply) => {
      const { name } = req.params;
      if (!isValidName(name)) {
        const e = invalidNameError();
        return reply.code(e.code).send(e.body);
      }
      let lines: number | undefined;
      if (req.query.lines !== undefined) {
        const parsed = Number(req.query.lines);
        if (!/^\d+$/.test(req.query.lines) || parsed > LOG_LINES_MAX) {
          return reply.code(400).send({
            error: {
              code: 'invalid_lines',
              message: `lines must be an integer 0-${LOG_LINES_MAX} (0 = gateway default)`,
            },
          });
        }
        lines = parsed;
      }
      try {
        return reply.code(200).send(await gateway.getSandboxLogs(name, lines));
      } catch (err) {
        sendSandboxError(app, reply, err, `logs ${name}`, {
          fixedInternal: 'internal error while fetching the sandbox logs',
        });
      }
    },
  );

  // 4. Delete — idempotent: not_found → 204 (the facade's allowMissing makes
  // an absent target success-shaped; the defensive arm covers a gateway that
  // ignores allowMissing). S6 drain ~30-60 s (S6:337-338), 120 s bound.
  app.delete<{ Params: { name: string } }>(
    '/api/sandboxes/:name',
    { preHandler: app.requireAdmin },
    async (req, reply) => {
      const { name } = req.params;
      if (!isValidName(name)) {
        const e = invalidNameError();
        return reply.code(e.code).send(e.body);
      }
      try {
        await gateway.deleteSandbox(name);
        return reply.code(204).send();
      } catch (err) {
        sendSandboxError(app, reply, err, `delete ${name}`, {
          notFoundStatus: 204,
          fixedInternal: 'internal error while deleting the sandbox',
        });
      }
    },
  );

  // 5. Stop — async: the phase moves stopping → stopped, the panel polls.
  // D7: the raw stopSandbox surface is exercised live post-merge; a failed
  // leg removes this route + the facade member (blueprint §3.5).
  app.post<{ Params: { name: string } }>(
    '/api/sandboxes/:name/stop',
    { preHandler: app.requireAdmin },
    async (req, reply) => {
      const { name } = req.params;
      if (!isValidName(name)) {
        const e = invalidNameError();
        return reply.code(e.code).send(e.body);
      }
      try {
        await gateway.stopSandbox(name);
        return reply.code(202).send();
      } catch (err) {
        sendSandboxError(app, reply, err, `stop ${name}`, {
          fixedInternal: 'internal error while stopping the sandbox',
        });
      }
    },
  );

  // 6. Start (resume) — a stopped sandbox's CR persists (`SandboxSuspended`);
  // the gateway's startSandbox RPC returns it to ready without a re-launch.
  // #64: supersedes the D7 no-resume line (amended in ADR-009).
  app.post<{ Params: { name: string } }>(
    '/api/sandboxes/:name/start',
    { preHandler: app.requireAdmin },
    async (req, reply) => {
      const { name } = req.params;
      if (!isValidName(name)) {
        const e = invalidNameError();
        return reply.code(e.code).send(e.body);
      }
      try {
        await gateway.startSandbox(name);
        return reply.code(202).send();
      } catch (err) {
        sendSandboxError(app, reply, err, `start ${name}`, {
          fixedInternal: 'internal error while starting the sandbox',
        });
      }
    },
  );
}
