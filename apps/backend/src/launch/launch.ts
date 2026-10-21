import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  HARNESS_NAMES,
  HARNESS_STATE_DIRS,
  type Harness,
  NAME_MAX_LENGTH,
  NAME_PATTERN,
  WORKER_LABEL_KEY,
  workerSandboxName,
} from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';

import { type BackendConfig, PROVIDER_PATTERN } from '../config.js';
import {
  errorCode,
  type GatewayClient,
  LAUNCH_RESTART_POLICY,
  type LaunchCreateRequest,
} from '../gateway/client.js';
import { composePolicy, type LaunchPolicy } from '../policy.js';

// S6:337-338: delete drains in ~30-60 s; 120 s leaves headroom.
const DELETE_TIMEOUT_MS = 120_000;
const COMMAND_ENTRY_MAX_LENGTH = 4096;
const COMMAND_MAX_ENTRIES = 32;
// First-entry rule: no whitespace, no path separator (it is the canonical
// command — a path would make the harness CLI a shell argument), plus no
// leading `-` (option-injection guard — the argv array has no shell parsing,
// gen/openshell_pb.d.ts:549-551, so a leading `-` would become an option of
// the harness CLI; same reasoning as the clone route's `--` guard).
const COMMAND_FIRST_PATTERN = /^[^\s/]+$/;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Deterministic launch requestId: sha256 over
 * `<workspace>\n<sandboxName>\n<harness>\n<repo>\n<JSON.stringify(command)>`,
 * formatted as UUIDv5 (version nibble 5, variant bits from the digest).
 *
 * `JSON.stringify(command)` is the injective command-join — a raw
 * `join('\n')` would alias `['a\nb']` with `['a','b']`.
 *
 * Documented edge: the gateway replay window is 24 h (gen
 * openshell_pb.d.ts, `requestId` comment) — a re-launch inside the window
 * after the sandbox is deleted replays the stale success. M2-accepted: the
 * already-exists 409 fires first in the normal flow (a same-named live
 * sandbox is the common collision).
 *
 * Providers are deliberately NOT hashed: a per-deploy provider rotation
 * (LAUNCH_PROVIDER_<HARNESS>) must not fork replay identities inside the
 * 24 h window (M2-accepted documented edge).
 */
export function deterministicLaunchRequestId(
  workspace: string,
  sandboxName: string,
  harness: string,
  repo: string,
  command: readonly string[],
): string {
  const bytes = Array.from(
    createHash('sha256')
      .update(`${workspace}\n${sandboxName}\n${harness}\n${repo}\n${JSON.stringify(command)}`)
      .digest()
      .subarray(0, 16),
  );
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50; // version 5
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // variant 10xx
  const hex = bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Field-for-field launch create request. The per-create S6 overlay is
 * exactly `{providers, command, tty, restartPolicy, policy}` — workload/image
 * fields are template-owned and hard-rejected by the gateway
 * (S6:126-132). `policy` is the per-sandbox filesystem policy (#26),
 * composed by the route via `composePolicy` (src/policy.ts) and embedded
 * here — a plain structural literal the raw createSandbox init shape
 * accepts. `tty: true` is fixed server-side (ADR-004) — the body exposes no
 * tty toggle (an extra `tty` field is silently ignored). The default command
 * is empty: the gateway login shell + TTY is the worker's main process (no
 * tmux pre-bootstrap — the bridge owns the idempotent ensure-on-connect in
 * #27).
 */
export function composeLaunchCreateRequest(input: {
  harness: Harness;
  repo: string;
  command: string[];
  providers: string[];
  requestId: string;
  templateName: string;
  workspace: string;
  policy: LaunchPolicy;
}): LaunchCreateRequest {
  const { harness, repo, command, providers, requestId, templateName, workspace, policy } = input;
  const sandboxName = workerSandboxName(harness, repo);
  return {
    name: sandboxName,
    labels: { [WORKER_LABEL_KEY]: sandboxName },
    spec: {
      providers,
      command,
      tty: true,
      restartPolicy: LAUNCH_RESTART_POLICY,
      policy,
    },
    workloadTemplate: templateName,
    workspaceScope: { selection: { case: 'workspace', value: workspace } },
    requestId,
  };
}

export interface LaunchDeps {
  gateway: GatewayClient;
  config: BackendConfig;
}

export function registerLaunchRoutes(app: FastifyInstance, deps: LaunchDeps): void {
  const { gateway, config } = deps;

  app.post<{ Body: { repo?: unknown; harness?: unknown; command?: unknown; providers?: unknown } }>(
    '/api/sandboxes/launch',
    async (req, reply) => {
      const { repo, harness, command: rawCommand, providers: rawProviders } = req.body ?? {};

      // 1. harness
      if (typeof harness !== 'string' || !HARNESS_NAMES.includes(harness as Harness)) {
        return reply.code(400).send({
          error: {
            code: 'invalid_harness',
            message: 'harness must be one of the five fixed harnesses',
          },
        });
      }
      const harnessName = harness as Harness;

      // 2. repo
      if (
        typeof repo !== 'string' ||
        repo.length === 0 ||
        repo.length > NAME_MAX_LENGTH ||
        !NAME_PATTERN.test(repo)
      ) {
        return reply.code(400).send({
          error: {
            code: 'invalid_repo',
            message:
              'repo must be 1-63 chars of [a-z0-9._-], not starting or ending with punctuation',
          },
        });
      }

      // 3. local existence check — a launch is only meaningful for a repo
      // already provisioned by the clone flow (#23); 400 per spec (not 409 —
      // this is "the repo does not exist", not "a sandbox already exists").
      if (!existsSync(join(config.reposRoot, repo))) {
        return reply.code(400).send({
          error: {
            code: 'repo_not_found',
            message: `repo ${repo} is not present in the repos tree`,
          },
        });
      }

      // 4. command — optional, default []. When present it must be a
      // 1-32-entry array of 1-4096-char strings, and the first entry must be
      // a bare command name (COMMAND_FIRST_PATTERN, no leading `-`).
      let command: string[];
      if (rawCommand === undefined) {
        command = [];
      } else if (
        !Array.isArray(rawCommand) ||
        rawCommand.length < 1 ||
        rawCommand.length > COMMAND_MAX_ENTRIES ||
        !rawCommand.every(
          (e) => typeof e === 'string' && e.length >= 1 && e.length <= COMMAND_ENTRY_MAX_LENGTH,
        )
      ) {
        return reply.code(400).send({
          error: {
            code: 'invalid_command',
            message: 'command must be 1-32 entries of 1-4096 chars each',
          },
        });
      } else {
        command = rawCommand;
      }
      const first = command[0];
      if (first !== undefined && (!COMMAND_FIRST_PATTERN.test(first) || first.startsWith('-'))) {
        return reply.code(400).send({
          error: {
            code: 'invalid_command',
            message:
              'the first command entry must be a bare command name (no path, whitespace, or leading -)',
          },
        });
      }

      // 5. providers — the body field is the explicit override (full
      // replacement); otherwise the per-harness provider is composed from
      // config by reference (names only — invariant 3). '' in config means
      // the harness opted out at load (LAUNCH_PROVIDER_<HARNESS>).
      let providers: string[];
      if (rawProviders === undefined) {
        const composed = config.providers[harnessName];
        providers = composed ? [composed] : [];
      } else if (
        !Array.isArray(rawProviders) ||
        !rawProviders.every((p) => typeof p === 'string' && PROVIDER_PATTERN.test(p))
      ) {
        return reply.code(400).send({
          error: {
            code: 'invalid_provider',
            message: 'providers must be an array of names matching [a-z0-9._-]{1,128}',
          },
        });
      } else {
        providers = rawProviders;
      }

      const sandboxName = workerSandboxName(harnessName, repo);
      const requestId = deterministicLaunchRequestId(
        config.workspace,
        sandboxName,
        harnessName,
        repo,
        command,
      );
      // The deterministic requestId gives at-most-once admission (ADR-009
      // §2), but a poisoned identity (a failed/stopped launch under the same
      // workspace/sandboxName/harness/repo/command) is permanently consumed
      // for the gateway's 24 h TTL — the gateway rejects every retry with
      // `no longer replayable` and derives the verdict at RPC time (the
      // admission DB row's deletion does not clear it; verified live
      // 2026-10-21). The retry below forks ONLY the poisoned case: one
      // bumped non-deterministic requestId lets the gateway execute the
      // create, while the deterministic identity stays for the normal
      // replay window (a network-flap retry still replays the success).
      let effectiveRequestId = requestId;
      try {
        // #26: compose INSIDE the try, immediately before the request — a
        // throw is a non-SDK error (`errorCode` returns `null` for a bare
        // `Error`), so the non-SDK catch arm below maps it to a sanitized
        // 500 `internal` without leaking the message (CWE-209).
        const policy = composePolicy(repo, HARNESS_STATE_DIRS[harnessName]);
        const buildCreateReq = (rid: string) =>
          composeLaunchCreateRequest({
            harness: harnessName,
            repo,
            command,
            providers,
            requestId: rid,
            templateName: config.harnessTemplates[harnessName].templateName,
            workspace: config.workspace,
            policy,
          });
        try {
          await gateway.createLaunch(buildCreateReq(effectiveRequestId));
        } catch (err) {
          if (errorCode(err) === 'rpc' && errorMessage(err).includes('no longer replayable')) {
            effectiveRequestId = randomUUID();
            app.log.info(
              {
                sandboxName,
                deterministicRequestId: requestId,
                bumpedRequestId: effectiveRequestId,
              },
              'launch requestId poisoned (no longer replayable) — retrying once with a fresh identity',
            );
            await gateway.createLaunch(buildCreateReq(effectiveRequestId));
          } else {
            throw err;
          }
        }
        // No in-memory registry — launch is stateless (the label
        // `agents-jukebox.io/launch` is the discovery surface for #28's list).
        return reply.code(202).send({
          name: repo,
          repo,
          harness: harnessName,
          sandboxName,
          requestId: effectiveRequestId,
        });
      } catch (err) {
        const code = errorCode(err);
        const message = errorMessage(err);
        if (code === 'already_exists') {
          return reply.code(409).send({
            error: {
              code: 'launch_exists',
              message: `a sandbox for ${sandboxName} already exists`,
            },
          });
        }
        if (code === 'invalid_config') {
          // Our own composition is wrong — never leak details beyond the code.
          return reply.code(500).send({
            error: {
              code: 'internal',
              message: 'internal error while composing the launch request',
            },
          });
        }
        if (code !== null) {
          // The gateway may have accepted the create before the RPC surfaced
          // as an error — best-effort delete. No id guard: create never
          // returned a sandbox id here, so `waitDeleted` polls until the
          // name is absent (strictly stronger than a guard); the facade's
          // `allowMissing` covers a create that never admitted a sandbox.
          gateway
            .deleteAndWait(sandboxName, DELETE_TIMEOUT_MS)
            .catch((cleanupErr) => app.log.error(cleanupErr, 'best-effort launch cleanup failed'));
          return reply.code(502).send({ error: { code, message } });
        }
        // Non-SDK error — never leak the exception text (CWE-209: it can
        // embed gateway URLs and internal state); full detail goes to the
        // server log only.
        app.log.error(err, 'launch create failed with a non-SDK error');
        return reply.code(500).send({
          error: { code: 'internal', message: 'internal error while launching the sandbox' },
        });
      }
    },
  );

  app.get<{ Params: { name: string } }>('/api/sandboxes/:name/status', async (req, reply) => {
    const { name } = req.params;
    // Parse `<harness>-<repo>`: split on the first `-`. The harness segment
    // must be one of HARNESS_NAMES and the repo segment must satisfy
    // NAME_PATTERN — otherwise the name is one no launch could have produced
    // (404).
    const dashIndex = name.indexOf('-');
    const harnessSegment = dashIndex === -1 ? name : name.slice(0, dashIndex);
    const repoSegment = dashIndex === -1 ? '' : name.slice(dashIndex + 1);
    if (!HARNESS_NAMES.includes(harnessSegment as Harness) || !NAME_PATTERN.test(repoSegment)) {
      return reply.code(404).send({
        error: { code: 'sandbox_not_found', message: `no launched sandbox named ${name}` },
      });
    }
    try {
      const status = await gateway.getStatus(name);
      const body: { name: string; phase: string; exitCode?: number } = {
        name,
        phase: status.phase,
      };
      if (status.exitCode !== undefined) {
        body.exitCode = status.exitCode;
      }
      // A launched worker is NOT one-shot — no terminal-phase cleanup, no
      // deleteAndWait on the status path; it stays ready until #28
      // stops/deletes it.
      return reply.code(200).send(body);
    } catch (err) {
      const code = errorCode(err);
      const message = errorMessage(err);
      if (code === 'not_found') {
        // Deleted out from under us (or never admitted) — report deleted.
        return reply.code(200).send({ name, phase: 'deleted' });
      }
      if (code === 'invalid_config') {
        return reply.code(500).send({
          error: { code: 'internal', message: 'internal error while querying the launch status' },
        });
      }
      if (code !== null) {
        return reply.code(502).send({ error: { code, message } });
      }
      // Non-SDK error — never leak the exception text (CWE-209); full
      // detail goes to the server log only.
      app.log.error(err, 'launch status query failed with a non-SDK error');
      return reply.code(500).send({
        error: { code: 'internal', message: 'internal error while querying the launch status' },
      });
    }
  });
}
