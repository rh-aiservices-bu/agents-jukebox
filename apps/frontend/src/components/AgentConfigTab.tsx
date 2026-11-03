/**
 * Configuration tab (#89) — the tab body for `/agents/:id`'s third tab.
 * Consumes #85's config API (GET/PUT, one draft, one Save), #86's
 * effective-policy route (optional — a failure keeps the agent's own
 * hosts) and #87's credential routes (loaded by the credentials section
 * itself). Sections render as direct `Stack` children in fixed order so
 * #111 can append its pending-requests list as one more sibling.
 */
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
  PageSection,
  Spinner,
  Stack,
} from '@patternfly/react-core';
import ExclamationCircleIcon from '@patternfly/react-icons/dist/esm/icons/exclamation-circle-icon';
import { useEffect, useState } from 'react';
import { useNotifications } from '../contexts/NotificationContext';
import {
  getAgentConfig,
  getAgentEffectivePolicy,
  mapConfigError,
  mapLifecycleError,
  putAgentConfig,
  recreateAgent,
} from '../lib/agentApi';
import { refresh } from '../lib/agentStore';
import { ApiError } from '../lib/api';
import { AgentAllowedHostsSection } from './AgentAllowedHostsSection';
import { AgentCredentialsSection } from './AgentCredentialsSection';
import { AgentEnvSection } from './AgentEnvSection';

export interface AgentConfigTabProps {
  agent: AgentDetail;
  /** The projected status `AgentPage` already computes. */
  status: AgentStatus;
  /** `AgentPage`'s owner/admin expression, passed down (invariant 8 —
   *  presentation-only gating; the backend enforces every write). */
  canManage: boolean;
}

interface EnvRow {
  name: string;
  value: string;
}

// The single conversion point between the editing rows (a `Record` cannot
// represent an in-progress duplicate name) and the wire shape: first
// occurrence wins, blank rows (name and value both empty) are dropped.
// Applied only when building the PUT body and the dirty compare.
function buildEnv(rows: readonly EnvRow[]): Record<string, string> {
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

function toEnvRows(env: Record<string, string>): EnvRow[] {
  return Object.entries(env).map(([name, value]) => ({ name, value }));
}

export function AgentConfigTab({ agent, status, canManage }: AgentConfigTabProps) {
  const { addNotification } = useNotifications();
  const [config, setConfig] = useState<AgentConfig | undefined>(undefined);
  const [configError, setConfigError] = useState<string | undefined>(undefined);
  const [policy, setPolicy] = useState<EffectivePolicy | undefined>(undefined);
  const [policyError, setPolicyError] = useState(false);
  // Draft (single document, hosts + env together) — seeded from the GET
  // response; after a successful save, re-seeded from the response.
  const [draftHosts, setDraftHosts] = useState<string[]>([]);
  const [draftEnvRows, setDraftEnvRows] = useState<EnvRow[]>([]);
  const [saved, setSaved] = useState<AgentConfig | undefined>(undefined);
  const [saveError, setSaveError] = useState<string | undefined>(undefined);
  const [isSaving, setIsSaving] = useState(false);
  const [isRestarting, setIsRestarting] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const hostsDiffer =
    saved !== undefined &&
    (draftHosts.length !== saved.allowedHosts.length ||
      draftHosts.some((h, i) => h !== saved.allowedHosts[i]));
  const envChanged =
    saved !== undefined && JSON.stringify(buildEnv(draftEnvRows)) !== JSON.stringify(saved.env);
  const dirty = hostsDiffer || envChanged;

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    setConfigError(undefined);
    setPolicyError(false);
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
      try {
        // Optional and independently caught: a policy failure must never
        // hide the agent's own hosts.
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
    void load();
    return () => {
      cancelled = true;
    };
  }, [agent.id, reloadKey]);

  if (configError !== undefined) {
    return (
      <PageSection isFilled>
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
      </PageSection>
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
    } catch (err) {
      setSaveError(mapConfigError(err).form);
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

  const restart = async (): Promise<void> => {
    setIsRestarting(true);
    try {
      await recreateAgent(agent.id);
      addNotification({ variant: 'success', title: `Restart started for ${agent.name}` });
      void refresh();
      setReloadKey((k) => k + 1);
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
      <AgentAllowedHostsSection
        harness={agent.harness}
        draftHosts={draftHosts}
        onDraftHostsChange={setDraftHosts}
        effectiveHosts={policy?.network.hosts}
        policyError={policyError}
        canManage={canManage}
      />
      <AgentEnvSection
        envRows={draftEnvRows}
        onEnvRowsChange={setDraftEnvRows}
        canManage={canManage}
      />
      <AgentCredentialsSection agentId={agent.id} canManage={canManage} />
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
