/**
 * Approved network rules section (#193, M14) — the Configuration tab's
 * show/revoke surface over what the gateway approved for one agent. Owns
 * its own data (the credentials-section shape): the list loads on mount,
 * a revoke deletes every stored chunk row for one exact host:port and the
 * backend recomposes + live-applies the policy, so `onChanged` re-reads
 * the saved config (the restart banner) and `onPolicyChanged` refreshes
 * the effective-policy provenance.
 *
 * The rows are chunk-scoped server-side; the UI groups them by (host, port)
 * — the chip is the union and every distinct approver shows. A host still
 * declared by another source (your own hosts, the harness baseline, a
 * shared provider or a relayed credential) stays declared and is listed
 * with that source: #177 keeps a credential-declared host provenance-only,
 * so the copy says "declared", never "reachable by".
 */

import {
  listAgentApprovedRules,
  mapApprovedRuleError,
  revokeApprovedRule,
} from '@agents-jukebox/client-logic/agentApi';
import { ApiError } from '@agents-jukebox/client-logic/api';
import type { AgentApprovedRule, EffectiveNetworkHost } from '@agents-jukebox/shared';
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
  DataList,
  DataListAction,
  DataListCell,
  DataListItem,
  DataListItemCells,
  DataListItemRow,
  EmptyState,
  EmptyStateBody,
  EmptyStateVariant,
  Flex,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Spinner,
  Timestamp,
} from '@patternfly/react-core';
import { useEffect, useState } from 'react';
import { useNotifications } from '../contexts/NotificationContext';

export interface AgentApprovedRulesSectionProps {
  agentId: string;
  /** Presentation-only gating (invariant 8 — the backend enforces). */
  canManage: boolean;
  /** `policy?.network.hosts` — undefined while the effective policy is
   *  loading or unavailable (see `policyError`). */
  effectiveHosts?: readonly EffectiveNetworkHost[];
  policyError: boolean;
  /** Fired after a successful revoke: the backend may bump
   *  `configVersion`, so the tab's restart banner can go stale. */
  onChanged?: () => void;
  /** Fired after a successful revoke: the effective-policy provenance moved. */
  onPolicyChanged?: () => void;
}

interface RuleGroup {
  host: string;
  port: number;
  origins: Array<AgentApprovedRule['origin']>;
  approvers: Array<{ approvedBy: string; approvedAt: string }>;
}

/** Group the chunk-scoped rows by (host, port), keeping first-seen order;
 *  collect the distinct origins and one approver entry per distinct sub
 *  (its earliest approval). */
function groupRules(rules: readonly AgentApprovedRule[]): RuleGroup[] {
  const byEndpoint = new Map<string, RuleGroup>();
  const approverSeen = new Map<string, Set<string>>();
  for (const rule of rules) {
    const key = `${rule.host}\u0000${rule.port}`;
    let group = byEndpoint.get(key);
    if (group === undefined) {
      group = { host: rule.host, port: rule.port, origins: [], approvers: [] };
      byEndpoint.set(key, group);
      approverSeen.set(key, new Set());
    }
    if (!group.origins.includes(rule.origin)) {
      group.origins.push(rule.origin);
    }
    const seen = approverSeen.get(key);
    if (seen !== undefined && !seen.has(rule.approvedBy)) {
      seen.add(rule.approvedBy);
      group.approvers.push({ approvedBy: rule.approvedBy, approvedAt: rule.approvedAt });
    }
  }
  return [...byEndpoint.values()];
}

const SOURCE_LABELS: Record<EffectiveNetworkHost['sources'][number], string> = {
  baseline: 'harness baseline',
  agent: 'your allowed hosts',
  'shared-provider': 'shared provider',
  credential: 'a relayed credential',
  approved: 'approved',
  advisor: 'policy advisor',
  // #514 — the owner's save-point remote (the push rule's host).
  'memory-remote': 'save-point push remote',
  // #638 — the hosts the GitHub App composes for git/gh.
  'github-access': 'GitHub access',
  // #354 — the console's own session-channel endpoint (not removable).
  platform: 'platform (console channel)',
};

const ORIGIN_LABELS: Record<AgentApprovedRule['origin'], string> = {
  denial: 'Denied',
  advisor: 'Policy advisor',
};

export function AgentApprovedRulesSection({
  agentId,
  canManage,
  effectiveHosts,
  policyError,
  onChanged,
  onPolicyChanged,
}: AgentApprovedRulesSectionProps) {
  const [rules, setRules] = useState<AgentApprovedRule[] | undefined>(undefined);
  const [listError, setListError] = useState<string | undefined>(undefined);
  const [reloadKey, setReloadKey] = useState(0);
  const [confirmGroup, setConfirmGroup] = useState<RuleGroup | undefined>(undefined);
  const [confirmError, setConfirmError] = useState<string | undefined>(undefined);
  const [isRevoking, setIsRevoking] = useState(false);
  // The 502 path: the row is gone server-side, the live apply failed. The
  // modal stays open with the explanation; closing it refetches.
  const [removedNotApplied, setRemovedNotApplied] = useState(false);
  const { addNotification } = useNotifications();

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    setListError(undefined);
    const load = async (): Promise<void> => {
      try {
        const rows = await listAgentApprovedRules(agentId);
        if (!cancelled) {
          setRules(rows);
        }
      } catch (err) {
        if (!cancelled) {
          setListError(
            err instanceof ApiError ? err.message : 'Failed to load the approved rules.',
          );
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [agentId, reloadKey]);

  const refresh = (): void => {
    setReloadKey((k) => k + 1);
  };

  const closeConfirm = (): void => {
    setConfirmGroup(undefined);
    setConfirmError(undefined);
    if (removedNotApplied) {
      setRemovedNotApplied(false);
      refresh();
      onChanged?.();
      onPolicyChanged?.();
    }
  };

  const confirmRevoke = async (): Promise<void> => {
    if (confirmGroup === undefined) {
      return;
    }
    const { host, port } = confirmGroup;
    setIsRevoking(true);
    try {
      const result = await revokeApprovedRule(agentId, host, port);
      setConfirmGroup(undefined);
      setConfirmError(undefined);
      setRemovedNotApplied(false);
      refresh();
      onChanged?.();
      onPolicyChanged?.();
      addNotification({
        variant: 'success',
        title:
          result.applied === 'live'
            ? `Rule revoked for ${host}:${port}`
            : 'Rule revoked; restart the agent to apply',
      });
    } catch (err) {
      setConfirmError(mapApprovedRuleError(err));
      if (err instanceof ApiError && err.code === 'agent_runtime_failed') {
        setRemovedNotApplied(true);
      }
    } finally {
      setIsRevoking(false);
    }
  };

  return (
    <Card aria-label="Approved network rules">
      <CardHeader>
        <CardTitle>Approved network rules</CardTitle>
      </CardHeader>
      <CardBody>
        <Content component={ContentVariants.small}>
          Rules a network request's approval added to this agent's policy. Revoking one deletes it
          from the stored policy and applies that change to a running sandbox immediately; otherwise
          it applies on the next start or restart.
        </Content>
        {listError !== undefined ? (
          <Alert
            variant="danger"
            isInline
            isLiveRegion
            title="Could not load the approved rules"
            actionLinks={
              <Button variant="link" onClick={refresh}>
                Retry
              </Button>
            }
          >
            {listError}
          </Alert>
        ) : rules === undefined ? (
          <Bullseye>
            <Spinner aria-label="Loading approved rules" />
          </Bullseye>
        ) : rules.length === 0 ? (
          <EmptyState
            variant={EmptyStateVariant.sm}
            titleText="No approved network rules yet"
            headingLevel="h4"
          >
            <EmptyStateBody>
              Approved network requests appear here with who approved them and when. Revoking one
              removes it from this agent's policy.
            </EmptyStateBody>
          </EmptyState>
        ) : (
          <DataList aria-label="Approved network rules" isCompact>
            {groupRules(rules).map((group, index) => {
              // Index-based ids: a host string is not a valid HTML id token
              // (the NetworkRequestsList rule).
              const endpointId = `approved-rule-${index}-endpoint`;
              const actionsId = `approved-rule-${index}-actions`;
              const sources =
                effectiveHosts?.find((h) => h.host === group.host)?.sources ?? undefined;
              const otherSources =
                sources === undefined
                  ? undefined
                  : sources.filter((source) => source !== 'approved' && source !== 'advisor');
              return (
                <DataListItem key={`${group.host}:${group.port}`} aria-labelledby={endpointId}>
                  <DataListItemRow>
                    <DataListItemCells
                      dataListCells={[
                        <DataListCell key="endpoint" id={endpointId}>
                          <Flex
                            gap={{ default: 'gapXs' }}
                            flexWrap={{ default: 'wrap' }}
                            alignItems={{ default: 'alignItemsCenter' }}
                          >
                            <Label isCompact>
                              {group.host}:{group.port}
                            </Label>
                            {group.origins.map((origin) => (
                              <Label key={origin} isCompact variant="outline">
                                {ORIGIN_LABELS[origin]}
                              </Label>
                            ))}
                          </Flex>
                        </DataListCell>,
                        <DataListCell key="approvers" width={2}>
                          {group.approvers.map((approver) => (
                            <Content key={approver.approvedBy} component={ContentVariants.small}>
                              {approver.approvedBy} ·{' '}
                              <Timestamp date={new Date(approver.approvedAt)} />
                            </Content>
                          ))}
                        </DataListCell>,
                        <DataListCell key="provenance" width={2}>
                          {policyError ? (
                            <Content component={ContentVariants.small}>
                              Provenance unavailable (the effective policy could not be loaded)
                            </Content>
                          ) : (
                            otherSources !== undefined && (
                              <>
                                {otherSources.length > 0 ? (
                                  <Flex
                                    gap={{ default: 'gapXs' }}
                                    flexWrap={{ default: 'wrap' }}
                                    alignItems={{ default: 'alignItemsCenter' }}
                                  >
                                    <Content component={ContentVariants.small}>
                                      Also declared by:
                                    </Content>
                                    {otherSources.map((source) => (
                                      <Label key={source} isCompact variant="outline">
                                        {SOURCE_LABELS[source]}
                                      </Label>
                                    ))}
                                  </Flex>
                                ) : (
                                  <Content component={ContentVariants.small}>
                                    No other source declares this host.
                                  </Content>
                                )}
                                {otherSources.includes('credential') && (
                                  <Content component={ContentVariants.small}>
                                    Declared by a relayed credential: the console composes no
                                    network rule from it, and the credential's provider profile
                                    governs that host's own paths.
                                  </Content>
                                )}
                              </>
                            )
                          )}
                        </DataListCell>,
                      ]}
                    />
                    {canManage && (
                      <DataListAction
                        id={actionsId}
                        aria-labelledby={endpointId}
                        aria-label={`${group.host}:${group.port} actions`}
                      >
                        <Button
                          variant="link"
                          isDanger
                          onClick={() => {
                            setConfirmError(undefined);
                            setRemovedNotApplied(false);
                            setConfirmGroup(group);
                          }}
                        >
                          Revoke
                        </Button>
                      </DataListAction>
                    )}
                  </DataListItemRow>
                </DataListItem>
              );
            })}
          </DataList>
        )}
      </CardBody>
      {confirmGroup !== undefined && (
        <Modal
          variant="small"
          isOpen
          onClose={closeConfirm}
          aria-labelledby="revoke-approved-rule-title"
        >
          <ModalHeader
            title="Revoke approved rule?"
            labelId="revoke-approved-rule-title"
            titleIconVariant="warning"
          />
          <ModalBody>
            <strong>
              {confirmGroup.host}:{confirmGroup.port}
            </strong>{' '}
            will be deleted from this agent's network policy and applied immediately when the
            sandbox is running (otherwise on its next start or restart). A host that another source
            still declares — your allowed hosts, the harness baseline, a shared provider or a
            relayed credential — stays declared under that source. A revoked rule returns only
            through a new approval.
            {confirmError !== undefined && (
              <Alert variant="danger" isInline isLiveRegion title={confirmError} />
            )}
          </ModalBody>
          <ModalFooter>
            {removedNotApplied ? (
              <Button variant="primary" onClick={closeConfirm}>
                Close
              </Button>
            ) : (
              <>
                <Button
                  variant="danger"
                  isLoading={isRevoking}
                  isDisabled={isRevoking}
                  onClick={() => void confirmRevoke()}
                >
                  Revoke
                </Button>
                <Button variant="link" onClick={closeConfirm}>
                  Cancel
                </Button>
              </>
            )}
          </ModalFooter>
        </Modal>
      )}
    </Card>
  );
}
