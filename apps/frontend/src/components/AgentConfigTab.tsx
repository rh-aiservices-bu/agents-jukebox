/**
 * Configuration tab (#89) — the tab body for `/agents/:id`'s third tab.
 * Consumes #85's config API (GET/PUT, one draft, one Save), #86's
 * effective-policy route (optional — a failure keeps the agent's own
 * hosts) and #87's credential routes (loaded by the credentials section
 * itself). Sections render as direct `Stack` children in fixed order so
 * #111 can append its pending-requests list as one more sibling.
 */

import {
  getAgentConfig,
  getAgentEffectivePolicy,
  mapConfigError,
  mapLifecycleError,
  putAgentConfig,
  recreateAgent,
  UNEXPECTED_ERROR_MESSAGE,
} from '@agents-jukebox/client-logic/agentApi';
import { refresh } from '@agents-jukebox/client-logic/agentStore';
import { validateEnvName, validateEnvValue } from '@agents-jukebox/client-logic/agentValidation';
import { ApiError } from '@agents-jukebox/client-logic/api';
import type {
  AgentConfig,
  AgentDetail,
  AgentStatus,
  EffectivePolicy,
  UpdateAgentConfigRequest,
} from '@agents-jukebox/shared';
import {
  Alert,
  Bullseye,
  Button,
  EmptyState,
  EmptyStateActions,
  EmptyStateBody,
  EmptyStateFooter,
  Spinner,
  Stack,
} from '@patternfly/react-core';
import ExclamationCircleIcon from '@patternfly/react-icons/dist/esm/icons/exclamation-circle-icon';
import { useEffect, useState } from 'react';
import { useNotifications } from '../contexts/NotificationContext';
import { AgentAllowedHostsSection } from './AgentAllowedHostsSection';
import { AgentApprovedRulesSection } from './AgentApprovedRulesSection';
import { AgentCredentialsSection } from './AgentCredentialsSection';
import { type AgentEnvRow, AgentEnvSection } from './AgentEnvSection';
import { AgentSharedProvidersSection } from './AgentSharedProvidersSection';
import { NetworkRequestsList } from './NetworkRequestsList';

export interface AgentConfigTabProps {
  agent: AgentDetail;
  /** The projected status `AgentPage` already computes. */
  status: AgentStatus;
  /** `AgentPage`'s owner/admin expression, passed down (invariant 8 —
   *  presentation-only gating; the backend enforces every write). */
  canManage: boolean;
  /** The session's admin flag (`AuthContext.isAdmin`), passed down for
   *  #111's Approve gate — never derived from `agent.role`, which projects
   *  an admin who owns the agent as `owner` (invariant 8). */
  isAdmin: boolean;
}

// The single conversion point between the editing rows (a `Record` cannot
// represent an in-progress duplicate name) and the wire shape: first
// occurrence wins, blank rows (name and value both empty) are dropped.
// Applied only when building the PUT body and the dirty compare.
function buildEnv(rows: readonly AgentEnvRow[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const row of rows) {
    if (row.name === '' && row.value === '') {
      continue;
    }
    if (!(row.name in env)) {
      env[row.name] = row.value;
    }
  }
  return env;
}

function toEnvRows(env: Record<string, string>): AgentEnvRow[] {
  return Object.entries(env).map(([name, value]) => ({ name, value }));
}

export function AgentConfigTab({ agent, status, canManage, isAdmin }: AgentConfigTabProps) {
  const { addNotification } = useNotifications();
  const [config, setConfig] = useState<AgentConfig | undefined>(undefined);
  const [configError, setConfigError] = useState<string | undefined>(undefined);
  const [policy, setPolicy] = useState<EffectivePolicy | undefined>(undefined);
  const [policyError, setPolicyError] = useState(false);
  // Draft (single document, hosts + env together) — seeded from the GET
  // response; after a successful save, re-seeded from the response.
  const [draftHosts, setDraftHosts] = useState<string[]>([]);
  const [draftEnvRows, setDraftEnvRows] = useState<AgentEnvRow[]>([]);
  const [saved, setSaved] = useState<AgentConfig | undefined>(undefined);
  const [saveError, setSaveError] = useState<string | undefined>(undefined);
  const [isSaving, setIsSaving] = useState(false);
  const [isRestarting, setIsRestarting] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [policyReloadKey, setPolicyReloadKey] = useState(0);

  // The backend canonicalizes hosts (dedupe + sort, agents/validation.ts), so
  // compare as sets — a reorder is not a change.
  const hostSet = [...new Set(draftHosts)].sort().join('\n');
  const savedHostSet = [...new Set(saved?.allowedHosts ?? [])].sort().join('\n');
  const hostsDiffer = saved !== undefined && hostSet !== savedHostSet;
  const envChanged =
    saved !== undefined && JSON.stringify(buildEnv(draftEnvRows)) !== JSON.stringify(saved.env);
  // Save is gated on validity too: the row/host checks are pure functions of
  // the draft, so an invalid document needs no round trip (the server would
  // answer 400 with a field error the tab cannot place).
  // `validateEnvName` already reports duplicates (for both colliding rows), so
  // the row checks alone cover name validity, duplicates, reserved names and
  // value bounds.
  const draftInvalid = draftEnvRows.some(
    (row, index) =>
      validateEnvName(row.name, draftEnvRows, index) !== undefined ||
      validateEnvValue(row.value) !== undefined,
  );
  const dirty = !draftInvalid && (hostsDiffer || envChanged);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    setConfigError(undefined);
    const load = async (): Promise<void> => {
      try {
        const next = await getAgentConfig(agent.id);
        if (cancelled) {
          return;
        }
        setConfig(next);
        setSaved(next);
        setDraftHosts(next.allowedHosts);
        setDraftEnvRows(toEnvRows(next.env));
      } catch (err) {
        if (cancelled) {
          return;
        }
        setConfigError(err instanceof ApiError ? err.message : 'Failed to load the configuration.');
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [agent.id, reloadKey]);

  // The effective policy is fetched on its own axis: it is optional
  // (independently caught — a failure must never hide the agent's own hosts)
  // and a successful save can change it (a host the ceiling blocks), so the
  // save refreshes it without re-reading the config document.
  // biome-ignore lint/correctness/useExhaustiveDependencies: policyReloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    setPolicyError(false);
    const loadPolicy = async (): Promise<void> => {
      try {
        const nextPolicy = await getAgentEffectivePolicy(agent.id);
        if (!cancelled) {
          setPolicy(nextPolicy);
        }
      } catch {
        if (!cancelled) {
          setPolicyError(true);
        }
      }
    };
    void loadPolicy();
    return () => {
      cancelled = true;
    };
  }, [agent.id, policyReloadKey]);

  if (configError !== undefined) {
    return (
      <EmptyState
        status="danger"
        icon={ExclamationCircleIcon}
        titleText="Could not load the configuration"
        headingLevel="h3"
      >
        <EmptyStateBody>{configError}</EmptyStateBody>
        <EmptyStateFooter>
          <EmptyStateActions>
            <Button variant="primary" onClick={() => setReloadKey((k) => k + 1)}>
              Retry
            </Button>
          </EmptyStateActions>
        </EmptyStateFooter>
      </EmptyState>
    );
  }

  if (config === undefined) {
    return (
      <Bullseye>
        <Spinner aria-label="Loading configuration" />
      </Bullseye>
    );
  }

  const save = async (): Promise<void> => {
    setIsSaving(true);
    try {
      const req: UpdateAgentConfigRequest = {
        allowedHosts: draftHosts,
        env: buildEnv(draftEnvRows),
      };
      const next = await putAgentConfig(agent.id, req);
      setSaved(next);
      setDraftHosts(next.allowedHosts);
      setDraftEnvRows(toEnvRows(next.env));
      setSaveError(undefined);
      addNotification({ variant: 'success', title: `Configuration saved for ${agent.name}` });
      // The effective-policy answer moved with the write: re-fetch it so the
      // blocked-by-administrator flags cannot go stale.
      setPolicyReloadKey((k) => k + 1);
    } catch (err) {
      // The PUT can answer with a field error (`invalid_host` → `.host`,
      // `invalid_env_name`/`reserved_env_name`/`invalid_env_value`/
      // `secret_value_rejected` → `.env`); the tab has no per-field slot for
      // those, so surface the first mapped message instead of nothing.
      const mapped = mapConfigError(err);
      setSaveError(mapped.host ?? mapped.env ?? mapped.form ?? UNEXPECTED_ERROR_MESSAGE);
    } finally {
      setIsSaving(false);
    }
  };

  const reset = (): void => {
    if (saved === undefined) {
      return;
    }
    setDraftHosts(saved.allowedHosts);
    setDraftEnvRows(toEnvRows(saved.env));
    setSaveError(undefined);
  };

  // A credential write bumps `configVersion` server-side, so `restartRequired`
  // changes without the config document being re-fetched through the loader.
  // Re-read it and update only `saved` — the user's draft is never clobbered.
  const refreshSavedConfig = async (): Promise<void> => {
    try {
      setSaved(await getAgentConfig(agent.id));
    } catch {
      // Non-fatal: the banner simply keeps its previous value.
    }
  };

  const restart = async (): Promise<void> => {
    setIsRestarting(true);
    try {
      await recreateAgent(agent.id);
      addNotification({ variant: 'success', title: `Restart started for ${agent.name}` });
      void refresh();
      setReloadKey((k) => k + 1);
      setPolicyReloadKey((k) => k + 1);
    } catch (err) {
      addNotification({ variant: 'danger', title: mapLifecycleError(err) });
    } finally {
      setIsRestarting(false);
    }
  };

  return (
    <Stack hasGutter>
      {/* Restart banner — driven only by `saved.restartRequired` (no #84
          verdict branch, no apply-mode branching). Visible to every role;
          the Restart button is presentation-only gating (invariant 8). */}
      {saved?.restartRequired && (
        <Alert
          variant="warning"
          isInline
          title="Restart to apply"
          actionLinks={
            canManage && status !== 'off' ? (
              <Button variant="link" onClick={() => void restart()} isLoading={isRestarting}>
                Restart
              </Button>
            ) : undefined
          }
        >
          {status === 'off'
            ? 'Changes apply the next time the agent starts.'
            : 'The agent keeps using its previous configuration until it is restarted. Restarting recreates the sandbox and ends an open terminal session.'}
        </Alert>
      )}
      {policyError && (
        <Alert variant="warning" isInline title="The effective policy could not be loaded">
          The harness baseline and administrator-blocked hosts are unavailable right now. Your own
          hosts below are unaffected.
        </Alert>
      )}
      <AgentAllowedHostsSection
        harness={agent.harness}
        draftHosts={draftHosts}
        onDraftHostsChange={(hosts) => {
          setDraftHosts(hosts);
          setSaveError(undefined);
        }}
        effectiveHosts={policy?.network.hosts}
        policyError={policyError}
        canManage={canManage}
      />
      {/* #193 — the approved rules sit beside "Added by you": what the
          gateway approved, who approved it and when, with the owner/admin
          Revoke. A revoke recomposes + live-applies server-side, so both
          refreshers run (`saved` for the restart banner, the policy for the
          provenance labels). */}
      <AgentApprovedRulesSection
        agentId={agent.id}
        canManage={canManage}
        effectiveHosts={policy?.network.hosts}
        policyError={policyError}
        onChanged={() => void refreshSavedConfig()}
        onPolicyChanged={() => setPolicyReloadKey((k) => k + 1)}
      />
      <AgentEnvSection
        envRows={draftEnvRows}
        onEnvRowsChange={(rows) => {
          setDraftEnvRows(rows);
          setSaveError(undefined);
        }}
        canManage={canManage}
      />
      <AgentCredentialsSection
        agentId={agent.id}
        canManage={canManage}
        onChanged={() => void refreshSavedConfig()}
      />
      {/* #92 — the shared-provider attachments ride the same restart-banner
          contract (the PUT bumps configVersion). */}
      <AgentSharedProvidersSection
        agentId={agent.id}
        canManage={canManage}
        onChanged={() => void refreshSavedConfig()}
      />
      {/* #111 — one more direct `Stack` sibling: the pending network-request
          review list. Visible to every role (ADR-012 — shared users decide
          too); `admin` rides the session (`AuthContext.isAdmin`), never
          `agent.role` — the backend projects an admin who owns the agent as
          `owner`. Only the admin ceiling blocks a non-admin's Approve, and
          the backend still refuses (invariant 8). */}
      <NetworkRequestsList agentId={agent.id} admin={isAdmin} />
      {saveError && <Alert variant="danger" isInline isLiveRegion title={saveError} />}
      {canManage && (
        <div>
          <Button
            variant="primary"
            onClick={() => void save()}
            isLoading={isSaving}
            isDisabled={!dirty || isSaving}
          >
            Save
          </Button>
          <Button variant="link" onClick={reset} isDisabled={!dirty || isSaving}>
            Reset
          </Button>
        </div>
      )}
    </Stack>
  );
}
