// Admin harness-catalog routes (#90, 10.1): the enabled-only read the create
// modal calls, plus the four admin CRUD routes over the `harnesses` table.
// Every admin route carries `preHandler: app.requireAdmin`
// (`auth/plugin.ts:92-100` — the decorator is registered on every app
// instance by `registerAuth`); the enabled-only read needs only the global
// session gate. Unsafe methods inherit the global Origin/Sec-Fetch-Site
// check (api.md § Conventions). Error bodies are the unified
// `{ error: { code, message } }` shape (`agents/access.ts:18`); log lines
// carry the harness key and the changed field NAMES, never the payload.
import { isDeepStrictEqual } from 'node:util';

import {
  HARNESS_NAMES,
  type Harness,
  type HarnessCatalogEntry,
  type HarnessProfileTemplate,
  parseImagePin,
} from '@agents-jukebox/shared';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  type AgentErrorBody,
  agentError,
  INVALID_BODY,
  routeErrorHandlerFor,
} from '../agents/access.js';
import { AUDIT_EVENTS, auditWrite } from '../audit.js';
import type { CredentialRefreshLog, ProfileRefreshReport } from '../credentials/refresh.js';
import { HarnessExistsError } from '../db/index.js';
import type { HarnessStore } from './store.js';
import {
  chatCommandError,
  exposurePairError,
  parseCreateHarnessBody,
  parseUpdateHarnessBody,
} from './validation.js';

/** #191 — the catalog-PUT regeneration hook: regenerate and push every
 *  existing credential profile of one harness (index.ts composes it from
 *  `refreshCredentialProfiles`). REQUIRED inside the optional `admin` block
 *  (the `credentialMaxPerAgent` precedent, credentials/routes.ts:91-94): a
 *  forgotten wiring must be a compile error, not a silently frozen profile. */
export type HarnessProfileRefresh = (
  harness: Harness,
  profileTemplate: HarnessProfileTemplate | null,
  log: CredentialRefreshLog,
) => Promise<ProfileRefreshReport>;

export interface AdminRouteDeps {
  harnessStore: HarnessStore;
  refreshHarnessProfiles: HarnessProfileRefresh;
  /** #113 — the exposure catalog cache invalidation (REQUIRED inside the
   *  block, the `refreshHarnessProfiles` rule): a catalog edit is the only
   *  way to switch the `/apps` surface on or off, and the proxy caches the
   *  row for `APP_PROXY_ENDPOINT_CACHE_MS` — without this call an admin
   *  disable would keep proxying for up to the TTL. index.ts threads the
   *  ONE `AppExposure` instance's `invalidateCatalog`. */
  exposureCatalogChanged: (harness: Harness) => void;
}

const HARNESS_EXISTS: AgentErrorBody = agentError(
  'harness_exists',
  'a catalog row for this harness already exists',
);
const HARNESS_NOT_FOUND: AgentErrorBody = agentError('harness_not_found', 'harness not found');

/** The admin module's one error shape (#90; #91's policy routes reuse it):
 *  the shared `routeErrorHandlerFor(label, INVALID_BODY)` delegate — a 4xx
 *  from the framework maps to `invalid_body`, everything else is logged with
 *  the cause and answered as the fixed `internal` body (never the message).
 *  `label` names the module in the log line so a 500 from the network-policy
 *  routes is not attributed to the harness catalog (security review r1 L3). */
export function adminRouteErrorHandlerFor(
  label: string,
): (err: FastifyError, req: FastifyRequest, reply: FastifyReply) => void {
  return routeErrorHandlerFor(label, INVALID_BODY);
}

/** The harness catalog's handler (the #90 message is unchanged). */
export const adminRouteErrorHandler = adminRouteErrorHandlerFor('admin harness');

/** A path key outside the fixed key set can never exist in the table (the POST
 *  route refuses it), so it answers the same 404 as a deleted row. */
function harnessKeyOrUndefined(key: string): Harness | undefined {
  return HARNESS_NAMES.includes(key as Harness) ? (key as Harness) : undefined;
}

export function registerAdminRoutes(app: FastifyInstance, deps: AdminRouteDeps): void {
  const { harnessStore, refreshHarnessProfiles, exposureCatalogChanged } = deps;

  // 1. Enabled-only read — the create modal's list (any session; invariant 4
  // is the global gate, which runs before this handler).
  app.get('/api/harnesses', { errorHandler: adminRouteErrorHandler }, async (_req, reply) => {
    // The catalog's any-session surface: enabled rows WITHOUT the
    // admin-only profile template (the create modal needs key/display name;
    // the admin list below carries the template) and WITHOUT the admin-only
    // provenance (#194).
    const rows = await harnessStore.listEnabledHarnesses();
    return reply
      .code(200)
      .send(rows.map((entry) => ({ ...entry, profileTemplate: undefined, updatedBy: undefined })));
  });

  // 2. Admin list — every row, disabled included.
  app.get(
    '/api/admin/harnesses',
    { preHandler: app.requireAdmin, errorHandler: adminRouteErrorHandler },
    async (_req, reply) => {
      return reply.code(200).send(await harnessStore.listHarnesses());
    },
  );

  // 3. Create — only a key that was deleted earlier can be re-created (the
  // boot seed owns the first insert; an existing row is a 409 and the admin
  // edits it instead).
  app.post<{ Body: unknown }>(
    '/api/admin/harnesses',
    { preHandler: app.requireAdmin, errorHandler: adminRouteErrorHandler },
    async (req, reply) => {
      const parsed = parseCreateHarnessBody(req.body);
      if (!parsed.ok) {
        return reply.code(400).send(parsed.body);
      }
      if ((await harnessStore.getHarness(parsed.value.key)) !== undefined) {
        return reply.code(409).send(HARNESS_EXISTS);
      }
      let row: HarnessCatalogEntry;
      try {
        row = await harnessStore.insertHarness({ ...parsed.value, updatedBy: req.user.sub });
      } catch (err) {
        if (err instanceof HarnessExistsError) {
          return reply.code(409).send(HARNESS_EXISTS);
        }
        throw err;
      }
      auditWrite(req, AUDIT_EVENTS.harnessCreate, { harness: row.key });
      exposureCatalogChanged(row.key);
      return reply.code(201).send(row);
    },
  );

  // 4. Update — every column except `key` (the path is the identity).
  app.put<{ Params: { key: string }; Body: unknown }>(
    '/api/admin/harnesses/:key',
    { preHandler: app.requireAdmin, errorHandler: adminRouteErrorHandler },
    async (req, reply) => {
      const key = harnessKeyOrUndefined(req.params.key);
      if (key === undefined) {
        return reply.code(404).send(HARNESS_NOT_FOUND);
      }
      const existing = await harnessStore.getHarness(key);
      if (existing === undefined) {
        return reply.code(404).send(HARNESS_NOT_FOUND);
      }
      const parsed = parseUpdateHarnessBody(req.body);
      if (!parsed.ok) {
        return reply.code(400).send(parsed.body);
      }
      // #354 — the chat declaration is judged on the row that will EXIST
      // (body over stored), like the exposure pair below: a partial update
      // cannot set `chat` on a row without a valid command, nor clear the
      // command of a stored chat row.
      const nextInterfaces = parsed.value.interfaces ?? existing.interfaces;
      const nextCommand = parsed.value.sessionCommand ?? existing.sessionCommand;
      const chatError = chatCommandError(nextInterfaces, nextCommand);
      if (chatError !== undefined) {
        return reply.code(400).send(chatError);
      }
      // #113 — the exposure pair is judged on the row that will EXIST (body
      // over stored): a partial update can otherwise clear the name of a row
      // that keeps its port, or set a port on a row without a name. The
      // create parser applies the same rule body-only.
      const nextPort =
        parsed.value.exposedPort !== undefined ? parsed.value.exposedPort : existing.exposedPort;
      const nextName =
        parsed.value.serviceName !== undefined ? parsed.value.serviceName : existing.serviceName;
      const pairError = exposurePairError(nextPort, nextName);
      if (pairError !== undefined) {
        return reply.code(400).send(pairError);
      }
      // tag/digest are the pin's metadata (the parser enforces it when the
      // body sets `image`); a body that sets them without `image` must match
      // the stored pin too, so the row can never contradict its own image.
      if (parsed.value.image === undefined) {
        const pin = parseImagePin(existing.image);
        if (parsed.value.tag !== undefined && parsed.value.tag !== (pin?.tag ?? null)) {
          return reply
            .code(400)
            .send(agentError('invalid_tag', 'tag must match the stored image pin'));
        }
        if (parsed.value.digest !== undefined && parsed.value.digest !== (pin?.digest ?? null)) {
          return reply
            .code(400)
            .send(agentError('invalid_digest', 'digest must match the stored image pin'));
        }
      }
      const row = await harnessStore.updateHarness(key, {
        ...parsed.value,
        updatedBy: req.user.sub,
      });
      if (row === undefined) {
        return reply.code(404).send(HARNESS_NOT_FOUND);
      }
      // #191 — an effective `profileTemplate` change regenerates every existing
      // credential profile of this harness. Only that field is a profile input
      // (binaries come from HARNESS_BINARIES, not the image pin). The refresh
      // happens AFTER the DB update commits; a crash in between leaves the drift
      // for the marker + the next converge. The answer stays today's row.
      if (
        parsed.value.profileTemplate !== undefined &&
        !isDeepStrictEqual(existing.profileTemplate ?? null, row.profileTemplate ?? null)
      ) {
        try {
          const report = await refreshHarnessProfiles(key, row.profileTemplate ?? null, req.log);
          req.log.info(
            {
              harness: key,
              updated: report.updated,
              imported: report.imported,
              unchanged: report.unchanged,
              failed: report.failed,
            },
            'harness catalog profile template change: credential profiles refreshed',
          );
        } catch (err) {
          // Never fail the PUT: the catalog edit landed, the drift is visible.
          req.log.error(
            { harness: key, err },
            'harness catalog profile template change: credential profile refresh failed',
          );
        }
      }
      auditWrite(req, AUDIT_EVENTS.harnessUpdate, {
        harness: key,
        fields: Object.keys(parsed.value),
      });
      // #113 — the proxy's cached catalog predicate must not outlive the
      // edit: a cleared pair disables the surface immediately, not after
      // the 30 s TTL.
      exposureCatalogChanged(key);
      return reply.code(200).send(row);
    },
  );

  // 5. Delete — refused while agents reference the key: disabling is the
  // day-to-day mechanism, and a hard delete would strand those agents' start
  // path (the compiled defaults keep them startable, but the reference story
  // stays explicit). Unknown row → 404.
  app.delete<{ Params: { key: string } }>(
    '/api/admin/harnesses/:key',
    { preHandler: app.requireAdmin, errorHandler: adminRouteErrorHandler },
    async (req, reply) => {
      const key = harnessKeyOrUndefined(req.params.key);
      if (key === undefined) {
        return reply.code(404).send(HARNESS_NOT_FOUND);
      }
      // One statement decides "referenced" and "deleted" (no count-then-delete
      // window between two round trips).
      const outcome = await harnessStore.deleteHarnessGuarded(key);
      if (outcome.agents > 0) {
        return reply
          .code(409)
          .send(
            agentError(
              'harness_in_use',
              `${outcome.agents} agent(s) use this harness; disable it instead of deleting it`,
            ),
          );
      }
      if (!outcome.deleted) {
        return reply.code(404).send(HARNESS_NOT_FOUND);
      }
      auditWrite(req, AUDIT_EVENTS.harnessDelete, { harness: key });
      exposureCatalogChanged(key);
      return reply.code(204).send();
    },
  );
}
