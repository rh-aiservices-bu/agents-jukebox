import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { REPOS_MOUNT_PATH } from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';
import type { BackendConfig } from '../config.js';
import { type CloneCreateRequest, errorCode, type GatewayClient } from '../gateway/client.js';

// S6:337-338: delete drains in ~30-60 s; 120 s leaves headroom.
export const DELETE_TIMEOUT_MS = 120_000;
export const NAME_PATTERN = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/;
export const NAME_MAX_LENGTH = 63;
// Route-local terminal phases; 'stopping'/'deleting' are transitional and
// reported as-is (SandboxPhaseName — SDK client.d.ts).
export const TERMINAL_PHASES: Record<string, true> = {
  completed: true,
  error: true,
  stopped: true,
};

// The label the sweeper's server-side selector and client-side filter key
// on (composeCloneCreateRequest sets it; launch sandboxes never carry it).
export const CLONE_LABEL_KEY = 'agents-jukebox.io/clone';

// #24: AGENTS.md bootstrap, appended to #23's clone command. The command
// is a canonical argv array with no shell parsing (openshell_pb.d.ts:
// 549-551), so the bootstrap joins via `sh -c`: the script is a fixed
// literal (S7-verified wire() at spikes/S7-central-agentsmd-wiring.md:
// 133-147) and the URL/destination ride as quoted positional parameters —
// never interpolated into the script text (new URL() does not neutralize
// shell metacharacters; positionals make injection structurally
// impossible). No `--` token anywhere (S7 gotcha #1, :210-217: a stray
// `--` becomes the canonical main process and burns the provisioning
// window); the option-injection threat `--` guarded is structurally
// excluded by the route: a `-`-leading url cannot parse as http(s):// and
// the destination is the mount path plus an [a-z0-9._-]-validated name.
// Never-clobber guard: an existing file OR stale link is skipped, so
// re-clones are idempotent and a repo's own file always wins (S7:149-151).
// `|| true` per call: an absent optional central file (CLAUDE.md/QWEN.md)
// must not flip a successful clone's exit status (spec adaptation).
// `|| exit 1`: a failed git clone must not fall through the guarded loop
// and mask its exit code (the status route surfaces S6 exitCode).
const CLONE_COMMAND_SCRIPT = `git clone "$1" "$2" || exit 1
CENTRAL=${REPOS_MOUNT_PATH}/.config
wire() {
  local f="$1/$2"
  [ -e "$f" ] || [ -L "$f" ] && return 0
  [ -e "$CENTRAL/$2" ] && ln -s "$CENTRAL/$2" "$f"
}
for f in AGENTS.md CLAUDE.md QWEN.md; do
  wire "$2" "$f" || true
done`;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface RegistryEntry {
  sandboxName: string;
  sandboxId: string;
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
 * and hard-rejected by the gateway (S6:322-325). The command runs the
 * `sh -c` clone script (CLONE_COMMAND_SCRIPT: git clone into the repos
 * tree subpath, then the S7-verified AGENTS.md bootstrap); the URL and
 * destination ride as quoted positional parameters ($1/$2) and the script
 * carries no `--` token (S7 gotcha #1). The signature stays stable.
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
    labels: { [CLONE_LABEL_KEY]: name },
    spec: {
      providers: [providerName],
      command: ['sh', '-c', CLONE_COMMAND_SCRIPT, 'sh', url, `${REPOS_MOUNT_PATH}/${name}`],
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
  // (crash before first poll) are recovered by the periodic sweeper
  // (repos/sweeper.ts); the entry itself is evicted when a poll observes
  // the sandbox gone (#31).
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

    // Local 409 before any gateway call: the tree entry usually exists
    // because a previous clone succeeded (its directory persists on the
    // repos PVC); the other scenario is a manual deletion + re-clone
    // inside the 24 h replay window.
    if (existsSync(join(config.reposRoot, name))) {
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
      registry.set(name, { sandboxName: `clone-${name}`, sandboxId });
      return reply.code(202).send({ name, url, sandboxName: `clone-${name}` });
    } catch (err) {
      const code = errorCode(err);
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
        // as an error — best-effort delete. No id guard: create never
        // returned a sandbox id here, so `waitDeleted` polls until the
        // name is absent (strictly stronger than a guard); the facade's
        // `allowMissing` covers a create that never admitted a sandbox.
        gateway
          .deleteAndWait(`clone-${name}`, DELETE_TIMEOUT_MS)
          .catch((cleanupErr) => app.log.error(cleanupErr, 'best-effort clone cleanup failed'));
        return reply.code(502).send({ error: { code, message } });
      }
      // Non-SDK error — never leak the exception text (CWE-209: it can
      // embed gateway URLs and internal state); full detail goes to the
      // server log only.
      app.log.error(err, 'clone create failed with a non-SDK error');
      return reply.code(500).send({
        error: { code: 'internal', message: 'internal error while cloning the repository' },
      });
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
      const code = errorCode(err);
      const message = errorMessage(err);
      if (code === 'not_found') {
        // Eviction (#31): the sandbox is observably gone — the delete completed
        // (or beat us to it). The entry is dead weight; a further poll 404s.
        registry.delete(name);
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
      // Non-SDK error — never leak the exception text (CWE-209); full
      // detail goes to the server log only.
      app.log.error(err, 'clone status query failed with a non-SDK error');
      return reply.code(500).send({
        error: { code: 'internal', message: 'internal error while querying the clone status' },
      });
    }
  });
}
