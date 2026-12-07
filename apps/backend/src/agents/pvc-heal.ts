// #180 — the create-path cut healed: a rollout that killed the pod between
// the agent row commit (the create route) and the PVC provision left a row
// whose claim can never bind. Start, recreate and (since #375) the message
// wake re-provision the agent's OWN claim before touching the runtime. The
// shared claim (`sharedVolumeName`) is NEVER re-provisioned here — creating a
// PVC under a shared registry name would be a #214/#92-registry violation;
// its absence still fails gateway admission.
//
// This module is the engine only: it takes the volume store, the catalog
// reader and a logger and returns an outcome. The routes own the HTTP reply
// mapping (500 `internal` on an unknown lookup, 507 on quota, 502 on a
// provision failure) and the wake path treats any non-`ok` outcome as
// "write no intent" (fail-closed, never a sandbox against missing storage).
import type { Agent, Harness, HarnessCatalogEntry } from '@agents-jukebox/shared';
import type { FastifyBaseLogger } from 'fastify';

import { validateOfferingRuntime } from '../offerings/accept.js';
import {
  AgentVolumeError,
  type AgentVolumes,
  agentVolumeErrorCode,
  agentVolumeErrorDiagnostic,
  agentVolumeErrorStatus,
  type PvcSnapshot,
} from './volumes.js';

/** `ok` = proceed (the claim exists, was provisioned, or a racer's 409 shows
 *  it now does); the non-`ok` status is the reply the start/recreate routes
 *  answer, and the wake path's "no intent" signal. */
export type PvcHealOutcome =
  | { ok: true }
  | {
      ok: false;
      status: 500 | 502 | 507;
      code: 'pvc_lookup_failed' | 'quota_exceeded' | 'provision_failed';
    }
  /** #366 — the agent's recorded offering release no longer validates (a
   *  missing/invalid recorded runtime): the start route answers the
   *  composer's sanitized `agent_runtime_failed`, never a catalog
   *  substitution. The `cause` is logged, never sent. */
  | { ok: false; status: 502; code: 'runtime_refused'; cause: unknown };

export interface PvcHealDeps {
  volumes: Pick<AgentVolumes, 'getPvc' | 'provision'>;
  /** The per-harness catalog row's admin-validated `volume_size` (absent =
   *  `AGENT_VOLUME_SIZE` inside `provision`). `enabled` is deliberately
   *  ignored, like the runtime read for existing agents. */
  getHarness?: (harness: Harness) => Promise<HarnessCatalogEntry | undefined>;
  log: Pick<FastifyBaseLogger, 'error' | 'warn'>;
}

export async function healAgentPvc(agent: Agent, deps: PvcHealDeps): Promise<PvcHealOutcome> {
  let snapshot: PvcSnapshot;
  try {
    snapshot = await deps.volumes.getPvc(agent.volumeName);
  } catch (err) {
    // Fail-closed, the #214 create-path shape: a lookup whose outcome is
    // unknown must never admit a sandbox against missing storage.
    deps.log.error(
      { agentId: agent.id, pvc: agent.volumeName, err },
      'agent start: agent PVC lookup failed',
    );
    return { ok: false, status: 500, code: 'pvc_lookup_failed' };
  }
  if (snapshot.exists) return { ok: true };
  // Size derivation mirrors the create path. #366 — an offering agent's
  // recorded release pins the size: a missing/invalid recorded runtime is
  // refused HERE, before any PVC call, with the same sanitized typed body
  // the composer's refusal uses, and NEVER falls back to the catalog row
  // (that would silently substitute a different release). An agent created
  // the old way keeps the per-harness catalog row's admin-validated
  // volume_size, falling back to AGENT_VOLUME_SIZE inside provision
  // (volumes.ts); the `enabled` flag is deliberately ignored — the runtime
  // read for existing agents ignores it too.
  let size: string | undefined;
  if (agent.offering !== undefined) {
    try {
      validateOfferingRuntime(agent.offering.runtime);
    } catch (err) {
      return { ok: false, status: 502, code: 'runtime_refused', cause: err };
    }
    size = agent.offering.runtime.volumeSize;
  } else if (deps.getHarness !== undefined) {
    size = (await deps.getHarness(agent.harness))?.volumeSize ?? undefined;
  }
  deps.log.warn(
    { agentId: agent.id, volumeName: agent.volumeName, size: size ?? 'AGENT_VOLUME_SIZE fallback' },
    'agent PVC missing; re-provisioning on start',
  );
  try {
    await deps.volumes.provision({ agentId: agent.id, volumeName: agent.volumeName, size });
  } catch (err) {
    // 409 create_failed = the API server answered the name already exists —
    // the claim exists (a racer healed it); proceed (the create path's
    // 409-rollback-skip comment for the meaning).
    if (err instanceof AgentVolumeError && err.code === 'create_failed' && err.httpStatus === 409) {
      return { ok: true };
    }
    const quota = err instanceof AgentVolumeError && err.code === 'quota_exceeded';
    deps.log[quota ? 'warn' : 'error'](
      {
        agentId: agent.id,
        volumeName: agent.volumeName,
        code: agentVolumeErrorCode(err),
        httpStatus: agentVolumeErrorStatus(err),
        diagnostic: agentVolumeErrorDiagnostic(err),
      },
      'agent PVC re-provision failed',
    );
    // NO row rollback and NO remove() rollback: the row predates this
    // request (unlike the create path, nothing here was created by it), and
    // a timed-out provision that actually succeeded server-side must not be
    // deleted. A failed re-provision leaves the agent startable-retryable.
    return quota
      ? { ok: false, status: 507, code: 'quota_exceeded' }
      : { ok: false, status: 502, code: 'provision_failed' };
  }
  return { ok: true };
}
