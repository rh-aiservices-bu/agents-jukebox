/**
 * The admin advanced policy panel (#93, 10.4) — AgentPage's admin-only
 * fourth tab. Own data, own error sink (the AgentCredentialsSection
 * pattern): reads `GET /api/admin/agents/:id/policy` on mount, renders the
 * composed YAML read-only, the per-host origin labels, the
 * ceiling-provenance block (the #91 `admin` origin label, OQ4), the
 * approval audit trail (console WHO joined with the gateway when/what) and
 * the prover verdicts verbatim (OQ3 — never collapsed beyond the route's
 * 4096 bound). The editor + Apply (a confirmation modal, the
 * DeleteAgentModal shape) PUTs the raw proto-camelCase YAML (OQ2); the
 * override applies at the agent's NEXT recreate — never live (S2 §6).
 *
 * Authorization: the tab is admin-only (`AgentPage` gates it on
 * `AuthContext.isAdmin`, presentation only — the backend re-decides on
 * every call, invariant 8).
 */

import {
  getAgentPolicy,
  mapPolicyAdminError,
  putAgentPolicyOverride,
} from '@agents-jukebox/client-logic/agentApi';
import { ApiError } from '@agents-jukebox/client-logic/api';
import type { AgentPolicyReport } from '@agents-jukebox/shared';
import {
  Alert,
  Bullseye,
  Button,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  Content,
  ContentVariants,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Spinner,
  TextArea,
} from '@patternfly/react-core';
import { useCallback, useEffect, useState } from 'react';

export interface AgentPolicyPanelProps {
  agentId: string;
}

const APPLY_NOTE =
  'The override applies the next time the agent is recreated (started from scratch) — a running sandbox keeps its current policy.';

export function AgentPolicyPanel({ agentId }: AgentPolicyPanelProps) {
  const [report, setReport] = useState<AgentPolicyReport | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [reloadKey, setReloadKey] = useState(0);
  // The editor's draft (starts as the stored override, or empty).
  const [draft, setDraft] = useState('');
  const [isConfirmOpen, setIsConfirmOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | undefined>(undefined);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger.
  useEffect(() => {
    let cancelled = false;
    setLoadError(undefined);
    const load = async (): Promise<void> => {
      try {
        const loaded = await getAgentPolicy(agentId);
        if (cancelled) {
          return;
        }
        setReport(loaded);
        setDraft(loaded.override?.rawYaml ?? '');
        setSaveError(undefined);
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof ApiError ? err.message : 'Failed to load the policy report.');
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [agentId, reloadKey]);

  const apply = useCallback(async (): Promise<void> => {
    setIsSaving(true);
    setSaveError(undefined);
    try {
      await putAgentPolicyOverride(agentId, draft);
      setIsConfirmOpen(false);
      setReloadKey((k) => k + 1);
    } catch (err) {
      setIsConfirmOpen(false);
      setSaveError(mapPolicyAdminError(err));
    } finally {
      setIsSaving(false);
    }
  }, [agentId, draft]);

  if (loadError !== undefined && report === undefined) {
    return (
      <Alert
        variant="danger"
        isInline
        isLiveRegion
        title="Could not load the policy report"
        actionLinks={
          <Button variant="link" onClick={() => setReloadKey((k) => k + 1)}>
            Retry
          </Button>
        }
      >
        {loadError}
      </Alert>
    );
  }
  if (report === undefined) {
    return (
      <Bullseye>
        <Spinner aria-label="Loading the policy report" />
      </Bullseye>
    );
  }

  return (
    <>
      {saveError !== undefined && (
        <Alert variant="danger" isInline isLiveRegion title={saveError} />
      )}
      <Card aria-label="Composed policy">
        <CardHeader>
          <CardTitle>Composed policy</CardTitle>
        </CardHeader>
        <CardBody>
          <Content component={ContentVariants.small}>
            What the console would send the gateway at the next create/recreate (baseline ∪ typed
            hosts ∪ approved requests, filtered by the administrator&apos;s network policy).
          </Content>
          <section aria-labelledby={`composed-yaml-label-${agentId}`}>
            <span id={`composed-yaml-label-${agentId}`} className="pf-v6-u-screen-reader">
              Composed policy YAML
            </span>
            <pre className="pf-v6-u-font-family-monospace">{report.composedYaml}</pre>
          </section>
        </CardBody>
      </Card>
      <Card aria-label="Network host origins">
        <CardHeader>
          <CardTitle>Network hosts and origins</CardTitle>
        </CardHeader>
        <CardBody>
          {report.hosts.length === 0 ? (
            <Content component={ContentVariants.small}>No network hosts composed.</Content>
          ) : (
            report.hosts.map((host) => (
              <div key={host.host}>
                <Label isCompact variant="outline">
                  {host.host}
                </Label>{' '}
                {host.sources.map((source) => (
                  <Label key={source} isCompact color={source === 'advisor' ? 'purple' : 'grey'}>
                    {source}
                  </Label>
                ))}
                {host.blockedByAdmin && (
                  <Label isCompact color="red" aria-label={`${host.host} blocked by the ceiling`}>
                    Blocked by the administrator&apos;s network policy
                  </Label>
                )}
              </div>
            ))
          )}
          <Content component={ContentVariants.small}>
            {report.ceiling.mode === 'open'
              ? 'Ceiling: open (every host admitted).'
              : `Ceiling: allowlist (${report.ceiling.allowedHosts.length} allowed, ${report.ceiling.blockedHosts.length} blocked).`}{' '}
            {report.ceiling.source === 'database' && report.ceiling.updatedBy !== null
              ? `Last updated by ${report.ceiling.updatedBy}${
                  report.ceiling.updatedAt !== null
                    ? ` at ${new Date(report.ceiling.updatedAt).toLocaleString()}`
                    : ''
                }.`
              : 'Deployment default (environment) — no administrator has saved a policy yet.'}
          </Content>
        </CardBody>
      </Card>
      {report.chunks.length > 0 && (
        <Card aria-label="Prover verdicts">
          <CardHeader>
            <CardTitle>Prover verdicts (approved requests)</CardTitle>
          </CardHeader>
          <CardBody>
            {report.chunks.map((chunk) => (
              <Alert key={chunk.chunkId} variant="warning" isInline title={chunk.ruleName}>
                {chunk.validationResult}
              </Alert>
            ))}
          </CardBody>
        </Card>
      )}
      <Card aria-label="Approval audit trail">
        <CardHeader>
          <CardTitle>Approval audit trail</CardTitle>
        </CardHeader>
        <CardBody>
          {report.audit.length === 0 ? (
            <Content component={ContentVariants.small}>
              No decision history yet for this agent.
            </Content>
          ) : (
            report.audit.map((entry) => (
              <Content
                key={`${entry.chunkId}-${entry.eventTime ?? 'gateway'}-${entry.eventType}`}
                component={ContentVariants.small}
              >
                {entry.eventTime !== null ? new Date(entry.eventTime).toLocaleString() : '—'}
                {' · '}
                {entry.eventType}
                {' · '}
                {entry.description}
                {' · '}
                {entry.approvedBy !== null ? `approved by ${entry.approvedBy}` : 'gateway record'}
              </Content>
            ))
          )}
        </CardBody>
      </Card>
      <Card aria-label="Policy override">
        <CardHeader>
          <CardTitle>Policy override</CardTitle>
        </CardHeader>
        <CardBody>
          <Content component={ContentVariants.small}>
            {report.override === null
              ? 'No override stored — the composed default applies.'
              : `Stored override (last saved by ${report.override.createdBy} at ${new Date(
                  report.override.updatedAt,
                ).toLocaleString()}).`}
          </Content>
          <Content component={ContentVariants.small}>{APPLY_NOTE}</Content>
          <TextArea
            id="policy-override-editor"
            aria-label="Policy override YAML"
            value={draft}
            onChange={(_event, value) => setDraft(value)}
            rows={12}
            spellCheck={false}
          />
          <Button variant="primary" onClick={() => setIsConfirmOpen(true)} isDisabled={isSaving}>
            Apply override
          </Button>
        </CardBody>
      </Card>
      {isConfirmOpen && (
        <Modal
          variant="small"
          isOpen
          onClose={() => setIsConfirmOpen(false)}
          aria-labelledby="policy-override-confirm-title"
        >
          <ModalHeader
            title="Apply this policy override?"
            labelId="policy-override-confirm-title"
            titleIconVariant="warning"
          />
          <ModalBody>
            <Content component={ContentVariants.p}>
              The YAML replaces the agent&apos;s filesystem/Landlock policy at the NEXT recreate.
              The composed network policy stays under the administrator ceiling and is not affected.
              No change happens to a running sandbox now.
            </Content>
            {saveError !== undefined && (
              <Alert variant="danger" isInline isLiveRegion title={saveError} />
            )}
          </ModalBody>
          <ModalFooter>
            <Button
              variant="primary"
              isLoading={isSaving}
              isDisabled={isSaving}
              onClick={() => void apply()}
            >
              Apply
            </Button>
            <Button variant="link" onClick={() => setIsConfirmOpen(false)}>
              Cancel
            </Button>
          </ModalFooter>
        </Modal>
      )}
    </>
  );
}
