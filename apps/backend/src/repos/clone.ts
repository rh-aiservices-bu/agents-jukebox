import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { FastifyInstance } from 'fastify';
import type { BackendConfig } from '../config.js';
import { REPOS_MOUNT_PATH } from '../driver-config.js';
import type { CloneCreateRequest, GatewayClient } from '../gateway/client.js';

// S6:337-338: delete drains in ~30-60 s; 120 s leaves headroom.
const DELETE_TIMEOUT_MS = 120_000;
const NAME_PATTERN = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/;
const NAME_MAX_LENGTH = 63;
// Route-local terminal phases; 'stopping'/'deleting' are transitional and
// reported as-is (SandboxPhaseName — SDK client.d.ts).
const TERMINAL_PHASES: Record<string, true> = {
  completed: true,
  error: true,
  stopped: true,
};

// The full SdkErrorCode set (errors.d.ts). Structural detection — this
// module must not import the SDK; an Error whose `code` is in this set is
// treated as an SDK error.
const SDK_CODES: Record<string, true> = {
  invalid_config: true,
  tls: true,
  connect: true,
  auth: true,
  io: true,
  not_found: true,
  already_exists: true,
  aborted: true,
  canceled: true,
  rpc: true,
};

function sdkErrorCode(err: unknown): string | null {
  if (
    err instanceof Error &&
    'code' in err &&
    typeof err.code === 'string' &&
    SDK_CODES[err.code] === true
  ) {
    return err.code;
  }
  return null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface RegistryEntry {
  sandboxName: string;
  sandboxId: string;
  requestId: string;
}

/**
 * Deterministic clone requestId: sha256 over `<workspace>\n<name>\n<url>`,
 * formatted as UUIDv5 (version nibble 5, variant bits from the digest).
 *
 * Documented edge: the gateway replay window is 24 h (gen
 * openshell_pb.d.ts, `requestId` comment) — a re-clone inside the window
 * after manual tree deletion replays the stale success. M1-accepted: the
 * target-exists 409 check fires first in the normal flow.
 */
export function deterministicCloneRequestId(workspace: string, name: string, url: string): string {
  const bytes = Array.from(
    createHash('sha256').update(`${workspace}\n${name}\n${url}`).digest().subarray(0, 16),
  );
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50; // version 5
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // variant 10xx
  const hex = bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Field-for-field clone create request. Per-create fields are exactly
 * `{providers, command, tty}` — workload/image fields are template-owned
 * and hard-rejected by the gateway (S6:322-325). The `--` in the argv
 * stops option injection; the single write target is the repos tree
 * subpath. #24 will append AGENTS.md bootstrap steps to this command
 * array; the signature stays stable.
 */
export function composeCloneCreateRequest(
  url: string,
  name: string,
  requestId: string,
  templateName: string,
  providerName: string,
  workspace: string,
): CloneCreateRequest {
  return {
    name: `clone-${name}`,
    labels: { 'agents-jukebox.io/clone': name },
    spec: {
      providers: [providerName],
      command: ['git', 'clone', '--', url, `${REPOS_MOUNT_PATH}/${name}`],
      tty: false,
    },
    workloadTemplate: templateName,
    workspaceScope: { selection: { case: 'workspace', value: workspace } },
    requestId,
  };
}

export interface CloneDeps {
  gateway: GatewayClient;
  config: BackendConfig;
}

export function registerCloneRoutes(app: FastifyInstance, deps: CloneDeps): void {
  const { gateway, config } = deps;

  // Per-registration registry (single-process M1, no persistence). Source
  // of truth for status 404s and the expectedSandboxId guard. Orphans
  // (crash before first poll) are discoverable via the clone label.
  const registry = new Map<string, RegistryEntry>();

  app.post<{ Body: { url?: unknown; name?: unknown } }>('/api/repos/clone', async (req, reply) => {
    const { url, name } = req.body ?? {};

    if (
      typeof name !== 'string' ||
      name.length === 0 ||
      name.length > NAME_MAX_LENGTH ||
      !NAME_PATTERN.test(name)
    ) {
      return reply.code(400).send({
        error: {
          code: 'invalid_name',
          message:
            'name must be 1-63 chars of [a-z0-9._-], not starting or ending with punctuation',
        },
      });
    }
    if (typeof url !== 'string') {
      return reply.code(400).send({
        error: { code: 'invalid_url', message: 'url must be a string' },
      });
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return reply.code(400).send({
        error: { code: 'invalid_url', message: 'url is not a valid URL' },
      });
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return reply.code(400).send({
        error: { code: 'invalid_url', message: 'url protocol must be http or https' },
      });
    }

    // Local 409 before any gateway call: the tree entry exists only by a
    // manual deletion + re-clone inside the 24 h replay window.
    if (existsSync(join(config.reposTreeDir, name))) {
      return reply.code(409).send({
        error: {
          code: 'clone_target_exists',
          message: `a directory named ${name} already exists in the repos tree`,
        },
      });
    }

    const requestId = deterministicCloneRequestId(config.workspace, name, url);
    const createReq = composeCloneCreateRequest(
      url,
      name,
      requestId,
      config.cloneTemplate,
      config.gitProviderName,
      config.workspace,
    );

    try {
      const { sandboxId } = await gateway.createClone(createReq);
      registry.set(name, { sandboxName: `clone-${name}`, sandboxId, requestId });
      return reply.code(202).send({ name, url, sandboxName: `clone-${name}` });
    } catch (err) {
      const code = sdkErrorCode(err);
      const message = errorMessage(err);
      if (code === 'already_exists') {
        return reply.code(409).send({
          error: { code: 'clone_exists', message: `a clone sandbox for ${name} already exists` },
        });
      }
      if (code === 'invalid_config') {
        // Our own composition is wrong — never leak details beyond the code.
        return reply.code(500).send({
          error: { code: 'internal', message: 'internal error while composing the clone request' },
        });
      }
      if (code !== null) {
        // The gateway may have accepted the create before the RPC surfaced
        // as an error — best-effort delete. `requestId` stands in for the
        // expectedSandboxId: create never returned a sandbox id here, so it
        // is the only stable per-request identity available (README:46-65
        // id-guard rationale; at-most-once admission keyed on the same id).
        gateway
          .deleteAndWait(`clone-${name}`, DELETE_TIMEOUT_MS, requestId)
          .catch((cleanupErr) => app.log.error(cleanupErr, 'best-effort clone cleanup failed'));
        return reply.code(502).send({ error: { code, message } });
      }
      return reply.code(500).send({ error: { code: 'internal', message } });
    }
  });

  app.get<{ Params: { name: string } }>('/api/repos/clone/:name/status', async (req, reply) => {
    const { name } = req.params;
    const entry = registry.get(name);
    if (entry === undefined) {
      return reply.code(404).send({
        error: { code: 'clone_not_found', message: `no clone in flight for ${name}` },
      });
    }
    try {
      const status = await gateway.getStatus(entry.sandboxName);
      if (TERMINAL_PHASES[status.phase] === true) {
        // Pull-driven cleanup: fire-and-forget, then report the terminal
        // phase; the next poll returns `deleted`.
        gateway
          .deleteAndWait(entry.sandboxName, DELETE_TIMEOUT_MS, entry.sandboxId)
          .catch((err) => app.log.error(err, 'clone cleanup delete failed'));
      }
      const body: { name: string; phase: string; exitCode?: number } = {
        name,
        phase: status.phase,
      };
      if (status.exitCode !== undefined) {
        body.exitCode = status.exitCode;
      }
      return reply.code(200).send(body);
    } catch (err) {
      const code = sdkErrorCode(err);
      const message = errorMessage(err);
      if (code === 'not_found') {
        // Deleted out from under us (or the delete raced) — report deleted.
        return reply.code(200).send({ name, phase: 'deleted' });
      }
      if (code === 'invalid_config') {
        return reply.code(500).send({
          error: { code: 'internal', message: 'internal error while querying the clone status' },
        });
      }
      if (code !== null) {
        return reply.code(502).send({ error: { code, message } });
      }
      return reply.code(500).send({ error: { code: 'internal', message } });
    }
  });
}
