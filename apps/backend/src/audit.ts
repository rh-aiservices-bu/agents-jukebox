// #194 (M17) — the structured audit seam. One `audit` info line per
// committed unsafe mutation. The acting user is NOT a parameter: the auth
// gate binds `{ actor, actorName, admin }` on the request's child logger
// (`auth/plugin.ts`), so pino merges the actor into every line the handler
// writes. NEVER in a line (invariant 3): `req.body` or any part of it,
// `req.headers`, cookies, session tokens, tickets, credential/env values,
// free-text rejection reasons or a whole Agent/config object — names, keys,
// ids, counts, booleans and outcomes only; `AuditValue` makes an accidental
// object a compile error. Committed only: call it after the commit and
// before the committed operation's final return — on the success path, or on
// a committed-then-502 path whose live half failed (`network.revoke` names
// it in `applied`; `agent.config` in `outcome: 'live-apply-failed'`;
// `agent.recreate`'s `create-failed` variant is retired — the route audits
// its committed intent and the create leg runs in the reconciler, ADR-015
// amendment 2026-12-06, #372). A refusal that committed nothing emits
// nothing; never inside a compensating-rollback branch. Reserved keys
// (`audit`, `event`) are written last so a malformed field can never forge
// them; never pass `actor`/`actorName`/`admin` in `fields` (they would
// shadow the binding).
// The two exempt unsafe routes are
// `POST /api/auth/logout` and `POST /api/agents/:id/term/ticket`. The THIRD
// exemption class is #113's transport pass-through (`POST|PUT|PATCH|DELETE
// /apps/:agentId/*`): the console forwards a body it never parses to
// agent-controlled code, names no console state without interpreting that
// body, and the gateway's own per-endpoint / per-request lines are the
// trail — ADR-015 § Amendment (2026-11-30, transport exemption). The FOURTH
// exemption is #388's internal usage ingest (`POST /internal/usage/maas`): a
// system-to-system caller outside `/api` with no user actor and no content —
// counts and ids only, idempotent on the batch id — and the proxy's own
// `maas-proxy usage flush` line (counts/status) is the trail.
// `__tests__/audit-coverage.test.ts` is the arbiter that every unsafe route
// on the console app instance maps to exactly one event or an exemption.
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';

/** One member per auditable unsafe route — 44 route-mapped events today;
 *  `ROUTE_EVENTS` in `__tests__/audit-coverage.test.ts` maps each to exactly
 *  one route and the test asserts the sets are equal in both directions.
 *  TWO members have
 *  DOCUMENTED non-route emitters beside their routes: `session.permission`
 *  (the permission timeout sweeper writes one line per expiry,
 *  `option: 'expired'`) and `agent.stop` (#374's idle stop writes one
 *  `reason: 'idle'` line with `actor: 'system'` per committed guarded stop,
 *  via `auditSystem`). Neither emitter is a route, so the route↔event
 *  bijection is unchanged. */
export const AUDIT_EVENTS = {
  harnessCreate: 'harness.create',
  harnessUpdate: 'harness.update',
  harnessDelete: 'harness.delete',
  quotasUpdate: 'quotas.update',
  globalPolicyUpdate: 'global-policy.update',
  policyOverrideUpdate: 'policy-override.update',
  sharedProviderCreate: 'shared-provider.create',
  sharedProviderDelete: 'shared-provider.delete',
  sharedProviderUpdate: 'shared-provider.update',
  sharedVolumeCreate: 'shared-volume.create',
  sharedVolumeDelete: 'shared-volume.delete',
  agentCreate: 'agent.create',
  agentProvision: 'agent.provision',
  agentUpdate: 'agent.update',
  agentConfig: 'agent.config',
  agentDelete: 'agent.delete',
  agentShares: 'agent.shares',
  agentStart: 'agent.start',
  agentStop: 'agent.stop',
  agentKeepRunning: 'agent.keep-running',
  agentRecreate: 'agent.recreate',
  agentSharedProviders: 'agent.shared-providers',
  credentialCreate: 'credential.create',
  credentialDelete: 'credential.delete',
  networkApprove: 'network.approve',
  networkReject: 'network.reject',
  networkRevoke: 'network.revoke',
  volumePurge: 'volume.purge',
  sessionCreate: 'session.create',
  sessionMessage: 'session.message',
  sessionCancel: 'session.cancel',
  sessionPermission: 'session.permission',
  sessionDelete: 'session.delete',
  // #379 — one line per committed upload: agentId, sessionId, bytes and the
  // declared count only (never the path, the name or the digest).
  fileUpload: 'file.upload',
  // #381 — archive export/import: sizes and counts only, never a path.
  fileExport: 'file.export',
  fileImport: 'file.import',
  // #381 — save points and the optional memory remote. Ids, a short commit,
  // a tag name and booleans only; never the URL or a credential value.
  savePointRevert: 'save_point.revert',
  savePointTag: 'save_point.tag',
  memoryRemoteSet: 'memory.remote.set',
  memoryRemotePush: 'memory.remote.push',
  // #390 — the Telegram notifications channel. The five unsafe routes; the
  // three service GETs are reads. Ids and booleans only; the code, the bot
  // token, the service token and the Telegram username never enter a line.
  channelLinkCode: 'channel.link_code',
  channelLinkClaim: 'channel.link_claim',
  channelLinkConfirm: 'channel.link_confirm',
  channelLinkDeny: 'channel.link_deny',
  channelUnlink: 'channel.unlink',
  // #638 — GitHub access. Ids and codes only (invariant 3/9): never a
  // repository name, a token, a user login or an App key. The connect flow's
  // OAuth round-trip is a GET (not audited; a read of GitHub's own pages);
  // the grant writes are the two auditable mutations (ADR-015: one line each).
  githubGrant: 'github.grant',
  githubGrantRemove: 'github.grant-remove',
  // #638 — the delivery-done signal the token service posts after it wrote
  // an installation token into the provider (ids only; system actor omitted
  // — the internal route verifies the service credential and is exempt in
  // the audit-coverage table).
  githubResolve: 'github.resolve',
} as const;

export type AuditEvent = (typeof AUDIT_EVENTS)[keyof typeof AUDIT_EVENTS];

/** Scalars, id lists and counts only: an object literal is a compile error,
 *  so a request body or a whole entity can never reach a line (invariant 3). */
export type AuditValue = string | number | boolean | readonly string[] | null | undefined;

/** The req-less form for a non-route emitter (#356's permission sweeper,
 *  which has no request and therefore no actor binding). Same line shape;
 *  the actorless line is the documented exemption in `AUDIT_EVENTS`. */
export type AuditLog = Pick<FastifyBaseLogger, 'info'>;

export function auditLog(
  log: AuditLog,
  event: AuditEvent,
  fields: Record<string, AuditValue> = {},
): void {
  log.info({ ...fields, audit: true, event }, 'audit');
}

/** The system-actor form (#374, ADR-015 amendment 2026-12-06): a
 *  request-less, platform-initiated commit. `actor` is written LAST and is
 *  always the literal `system`, so no event field can shadow it; the event's
 *  own fields carry the reason (`agent.stop` + `reason: 'idle'`). First and
 *  only emitter: the idle stop's committed `agent.stop`, never a retry or an
 *  observation. */
export function auditSystem(
  log: AuditLog,
  event: AuditEvent,
  fields: Record<string, AuditValue> = {},
): void {
  log.info({ ...fields, actor: 'system', audit: true, event }, 'audit');
}

/** The ONE audit emitter (#194). The actor is not passed here: it lives on
 *  the gate's child logger binding and pino merges it into every record.
 *  Reserved keys are written last so a malformed field cannot forge an event
 *  name or clear the flag. Call it after the commit, before the committed
 *  operation's final return — the success path, or a committed-then-502 path
 *  whose live half failed (ADR-015 amendment 2026-11-27); never on a refusal
 *  or a compensating rollback. */
export function auditWrite(
  req: FastifyRequest,
  event: AuditEvent,
  fields: Record<string, AuditValue> = {},
): void {
  auditLog(req.log, event, fields);
}
