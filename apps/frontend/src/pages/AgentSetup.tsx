/**
 * Offering setup page (#369, M33 item 25.6) — the one page where a user
 * finishes the credential setup an offering agent needs before landing in the
 * chat. It reads `GET /api/agents/:id/setup` (names and ids only) plus the
 * agent detail's connection declarations, opens the existing credential form
 * with the connection id as its read-only name (the documented convention),
 * and starts the agent cap-aware.
 *
 * The page never holds, renders or echoes a credential value: the value lives
 * only inside `CredentialModal` while it is open (invariant 3).
 */

import {
  getAgent,
  getAgentSetup,
  mapLifecycleError,
  startAgent,
} from '@agents-jukebox/client-logic/agentApi';
import { ApiError } from '@agents-jukebox/client-logic/api';
import {
  AGENT_ID_PATTERN,
  type AgentDetail,
  type AgentSetupMissingItem,
  type AgentSetupResponse,
  type OfferingConnection,
} from '@agents-jukebox/shared';
import {
  Alert,
  Bullseye,
  Button,
  Card,
  CardBody,
  CardTitle,
  Content,
  EmptyState,
  EmptyStateActions,
  EmptyStateBody,
  EmptyStateFooter,
  Label,
  List,
  ListItem,
  PageSection,
  Spinner,
} from '@patternfly/react-core';
import ExclamationCircleIcon from '@patternfly/react-icons/dist/esm/icons/exclamation-circle-icon';
import ExclamationTriangleIcon from '@patternfly/react-icons/dist/esm/icons/exclamation-triangle-icon';
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { CredentialModal } from '../components/CredentialModal';
import { agentTabPath } from '../lib/agentTabs';

/** #369 r2 — a bounded refresh while the page reports a pending skill
 *  installation: the channel's confirmation lands asynchronously, so the
 *  page leaves the pending state without a manual reload. */
export const SETUP_PENDING_POLL_MS = 3000;
export const SETUP_PENDING_MAX_POLLS = 40;

type View =
  | { kind: 'loading' }
  | { kind: 'not-found' }
  | { kind: 'error'; message: string }
  | {
      kind: 'ready';
      agent: AgentDetail;
      setup: AgentSetupResponse;
    };

const CONNECTION_KIND_LABEL: Record<OfferingConnection['kind'], string> = {
  model: 'Model',
  tool: 'Tool',
};

/** The copy for a missing entry that is not a user credential; the code (a
 *  typed refusal) is the only extra detail and is never a value. */
function missingCopy(item: AgentSetupMissingItem): string {
  switch (item.kind) {
    case 'shared-provider':
      return `A shared provider is not registered for this offering (${item.name}). Ask an administrator to register it.`;
    case 'binding':
      return `A shared provider is registered but not attached (${item.name}). Re-save the agent to retry.`;
    case 'provider':
      return `The shared providers could not be attached (${(item.providers ?? []).join(', ')}). Re-save the agent to retry.`;
    case 'network-opening':
      return `The agent needs ${item.host ?? item.name}, but the administrator's network policy does not allow it yet. The gateway turns the agent's first attempt into a network request you can approve in the agent's Configuration tab (Network access requests); a host the policy blocks needs an administrator to change the policy.`;
    case 'hosts':
      return "The agent's allowed hosts could not be saved. Retry the provisioning request.";
    case 'start':
      if (item.code === 'skill_install_pending') {
        return "The agent's skills are still being installed; this page refreshes automatically.";
      }
      return item.code === undefined
        ? 'The agent could not start. Fix the missing setup and start it again.'
        : `The last start failed (${item.code}). Fix the missing setup and start it again.`;
    default:
      return 'This setup step is not complete.';
  }
}

export function AgentSetup() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [reloadKey, setReloadKey] = useState(0);
  const [credentialFor, setCredentialFor] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const pendingPolls = useRef(0);

  // #369 r4 — the poll count is per mount (not per pending stretch): a page
  // that keeps reporting pending stops after the cap instead of restarting
  // the count on every refresh. The ready state survives a refresh, so the
  // page never blanks and the count never resets through `loading`.
  // biome-ignore lint/correctness/useExhaustiveDependencies: id is a deliberate reset trigger, not read in the body.
  useEffect(() => {
    pendingPolls.current = 0;
  }, [id]);
  // #369 r2 — poll a bounded number of times while the skill confirmation is
  // pending; stop on unmount, on readiness, or at the cap.
  const pendingSkills =
    view.kind === 'ready' &&
    view.setup.missing.some((entry) => entry.code === 'skill_install_pending');
  useEffect(() => {
    if (!pendingSkills) {
      return;
    }
    const timer = setInterval(() => {
      if (pendingPolls.current >= SETUP_PENDING_MAX_POLLS) {
        return;
      }
      pendingPolls.current += 1;
      setReloadKey((key) => key + 1);
    }, SETUP_PENDING_POLL_MS);
    return () => clearInterval(timer);
  }, [pendingSkills]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    // #369 r4 — `loading` only for the first fetch (or another agent); a
    // refresh keeps the ready view so the page does not blank between polls.
    setView((current) =>
      current.kind === 'ready' && current.agent.id === id ? current : { kind: 'loading' },
    );
    if (!AGENT_ID_PATTERN.test(id)) {
      setView({ kind: 'not-found' });
      return;
    }
    const load = async (): Promise<void> => {
      try {
        const [agent, setup] = await Promise.all([getAgent(id), getAgentSetup(id)]);
        if (!cancelled) {
          setView({ kind: 'ready', agent, setup });
        }
      } catch (err) {
        if (cancelled) {
          return;
        }
        setView(
          err instanceof ApiError && err.status === 404 && err.code === 'agent_not_found'
            ? { kind: 'not-found' }
            : {
                kind: 'error',
                message: err instanceof ApiError ? err.message : 'Failed to load the agent setup.',
              },
        );
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [id, reloadKey]);

  if (view.kind === 'loading') {
    return (
      <Bullseye>
        <Spinner aria-label="Loading agent setup" />
      </Bullseye>
    );
  }

  if (view.kind === 'not-found') {
    return (
      <PageSection isFilled>
        <EmptyState titleText="Agent not found" headingLevel="h2" icon={ExclamationTriangleIcon}>
          <EmptyStateBody>This agent does not exist, or it is not shared with you.</EmptyStateBody>
          <EmptyStateFooter>
            <EmptyStateActions>
              <Button variant="primary" onClick={() => navigate('/agents')}>
                Back to agents
              </Button>
            </EmptyStateActions>
          </EmptyStateFooter>
        </EmptyState>
      </PageSection>
    );
  }

  if (view.kind === 'error') {
    return (
      <PageSection isFilled>
        <EmptyState
          status="danger"
          icon={ExclamationCircleIcon}
          titleText="Could not load the agent setup"
          headingLevel="h2"
        >
          <EmptyStateBody>{view.message}</EmptyStateBody>
          <EmptyStateFooter>
            <EmptyStateActions>
              <Button variant="primary" onClick={() => setReloadKey((key) => key + 1)}>
                Retry
              </Button>
            </EmptyStateActions>
          </EmptyStateFooter>
        </EmptyState>
      </PageSection>
    );
  }

  const { agent, setup } = view;
  const connections = agent.offering?.connections ?? [];
  const required = connections.filter((connection) => connection.required);
  // #369 r8 — every REQUIRED connection is listed by state, not only the
  // missing ones: the setup response names what is missing (user connections
  // by id, organization bindings by id or binding ref), so a satisfied
  // connection renders read-only "Ready".
  const missingConnectionIds = new Set(
    setup.missing.filter((entry) => entry.kind === 'connection').map((entry) => entry.name),
  );
  const attachmentIssues = new Map(
    setup.missing.filter((entry) => entry.kind === 'binding').map((entry) => [entry.name, entry]),
  );
  const registrationIssues = new Map(
    setup.missing
      .filter((entry) => entry.kind === 'shared-provider')
      .map((entry) => [entry.name, entry]),
  );
  // Connection rows consume their own missing entries; everything else
  // (provider attach failures, hosts, network openings, start errors) stays a
  // separate issue list.
  const otherMissing = setup.missing.filter(
    (entry) =>
      entry.kind !== 'connection' && entry.kind !== 'binding' && entry.kind !== 'shared-provider',
  );
  const running = agent.status === 'running' || agent.status === 'starting';
  const hasMissing = setup.missing.length > 0;
  const allConnectionsReady = required.every((connection) => {
    if (connection.source === 'organization') {
      return (
        !attachmentIssues.has(connection.id) &&
        !registrationIssues.has(connection.bindingRef ?? connection.id)
      );
    }
    return !missingConnectionIds.has(connection.id);
  });
  // #369 r2 — a recoverable typed start failure does not block the retry
  // (the button is how it is retried) and a recorded network opening never
  // blocks; the entry stays in the list so its message remains visible.
  const canAttemptStart = setup.missing.every(
    (entry) => entry.kind === 'start' || entry.kind === 'network-opening',
  );

  const openChat = (): void => {
    setStartError(null);
    navigate(`/agents/${encodeURIComponent(agent.id)}`);
  };

  const startAndOpen = async (): Promise<void> => {
    setStartError(null);
    setStarting(true);
    try {
      if (!running) {
        await startAgent(agent.id);
      }
      openChat();
    } catch (err) {
      setStartError(mapLifecycleError(err));
    } finally {
      setStarting(false);
    }
  };

  return (
    <PageSection>
      <Content>
        <Content component="h1">Set up {agent.name}</Content>
        <Content component="p">
          {setup.ready
            ? 'Everything the agent needs is ready. Start it and open the chat.'
            : 'Finish the steps below, then start the agent and open the chat.'}
        </Content>
      </Content>
      {startError !== null && <Alert variant="danger" isInline isLiveRegion title={startError} />}
      {required.length > 0 && (
        <Card>
          <CardTitle>Required connections</CardTitle>
          <CardBody>
            <List>
              {required.map((connection) => {
                const attachment = attachmentIssues.get(connection.id);
                const registration = registrationIssues.get(connection.bindingRef ?? connection.id);
                const needsCredential =
                  connection.source === 'user' && missingConnectionIds.has(connection.id);
                const ready =
                  connection.source === 'organization'
                    ? attachment === undefined && registration === undefined
                    : !needsCredential;
                return (
                  <ListItem key={connection.id} data-testid={`setup-connection-${connection.id}`}>
                    <strong>{connection.id}</strong>{' '}
                    <Label isCompact color="blue">
                      {CONNECTION_KIND_LABEL[connection.kind]} connection
                    </Label>{' '}
                    <Label isCompact variant="outline">
                      {connection.source === 'organization' ? 'Organization' : 'Your credential'}
                    </Label>{' '}
                    {ready && <Label color="green">Ready</Label>}
                    {connection.description !== undefined && (
                      <Content component="p">{connection.description}</Content>
                    )}
                    {needsCredential && (
                      <>
                        <Content component="p">This connection needs a credential.</Content>
                        <Button variant="secondary" onClick={() => setCredentialFor(connection.id)}>
                          Add credential
                        </Button>
                      </>
                    )}
                    {connection.source === 'organization' && attachment !== undefined && (
                      <Content component="p">
                        The shared provider {attachment.sharedProvider ?? connection.bindingRef} is
                        registered but not attached. Re-save the agent to retry.
                      </Content>
                    )}
                    {connection.source === 'organization' && registration !== undefined && (
                      <Content component="p">
                        No shared provider is registered for this connection (
                        {connection.bindingRef ?? connection.id}). Ask an administrator to register
                        it.
                      </Content>
                    )}
                  </ListItem>
                );
              })}
            </List>
          </CardBody>
        </Card>
      )}
      {otherMissing.length > 0 && (
        <Card>
          <CardTitle>Other setup issues</CardTitle>
          <CardBody>
            <List>
              {otherMissing.map((item) => (
                <ListItem key={`${item.kind}:${item.name}`}>
                  <span>{missingCopy(item)}</span>
                  {item.kind === 'network-opening' && (
                    <div>
                      <Button
                        variant="link"
                        isInline
                        data-testid="setup-open-network-requests"
                        onClick={() => navigate(agentTabPath(agent.id, 'configuration'))}
                      >
                        Open network requests
                      </Button>
                    </div>
                  )}
                </ListItem>
              ))}
            </List>
          </CardBody>
        </Card>
      )}
      {!hasMissing && allConnectionsReady && (
        <Alert
          variant="success"
          isInline
          isLiveRegion
          title={running ? 'The agent is running.' : 'The agent is ready to start.'}
        />
      )}
      <Button
        variant="primary"
        isDisabled={!canAttemptStart || starting}
        isLoading={starting}
        onClick={() => void startAndOpen()}
        data-testid="setup-start"
      >
        {running ? 'Open chat' : 'Start and open chat'}
      </Button>{' '}
      <Button variant="link" onClick={openChat} data-testid="setup-finish-later">
        Finish later
      </Button>
      {credentialFor !== null && (
        <CredentialModal
          agentId={agent.id}
          mode={{ kind: 'add', fixedName: credentialFor, connectionId: credentialFor }}
          onClose={() => setCredentialFor(null)}
          onSaved={() => {
            setCredentialFor(null);
            // The credential-save hook may have started the agent; re-read
            // the setup status so the page reflects it without a reload.
            setReloadKey((key) => key + 1);
          }}
        />
      )}
    </PageSection>
  );
}
