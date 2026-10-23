/**
 * Agent detail page (#82) — `/agents/:id`, registered directly in `App.tsx`
 * inside the shell but outside the route table (no nav entry; the sidebar's
 * `isActive` prefix rule already highlights "Agents"). Terminal tab is an
 * empty state until 8.5; Sharing tab is owner/admin only (ADR-011 — role
 * gating comes from the API, never computed client-side).
 */
import { AGENT_ID_PATTERN, type AgentDetail } from '@agents-jukebox/shared';
import {
  Breadcrumb,
  BreadcrumbItem,
  Bullseye,
  Button,
  Content,
  ContentVariants,
  EmptyState,
  EmptyStateActions,
  EmptyStateBody,
  EmptyStateFooter,
  Flex,
  Label,
  PageSection,
  Spinner,
  Tab,
  Tabs,
  TabTitleText,
  Title,
} from '@patternfly/react-core';
import ExclamationCircleIcon from '@patternfly/react-icons/dist/esm/icons/exclamation-circle-icon';
import ExclamationTriangleIcon from '@patternfly/react-icons/dist/esm/icons/exclamation-triangle-icon';
import PencilAltIcon from '@patternfly/react-icons/dist/esm/icons/pencil-alt-icon';
import TerminalIcon from '@patternfly/react-icons/dist/esm/icons/terminal-icon';
import TrashIcon from '@patternfly/react-icons/dist/esm/icons/trash-icon';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { AgentLifecycleActions } from '../components/AgentLifecycleActions';
import { AgentSharingTab } from '../components/AgentSharingTab';
import { AgentStatusLabel } from '../components/AgentStatusLabel';
import { DeleteAgentModal } from '../components/DeleteAgentModal';
import { EditAgentModal } from '../components/EditAgentModal';
import { useAuth } from '../contexts/AuthContext';
import { useNotifications } from '../contexts/NotificationContext';
import { getAgent } from '../lib/agentApi';
import { useAgentStatusNotifications } from '../lib/agentNotifications';
import { refresh, useAgents } from '../lib/agentStore';
import { ApiError } from '../lib/api';

type View =
  | { kind: 'loading' }
  | { kind: 'not-found' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; agent: AgentDetail };

export function AgentPage() {
  const { id = '' } = useParams();
  useAgentStatusNotifications();
  const { agents } = useAgents();
  const { user } = useAuth();
  const navigate = useNavigate();
  const { addNotification } = useNotifications();

  const [view, setView] = useState<View>({ kind: 'loading' });
  const [reloadKey, setReloadKey] = useState(0);
  const [activeTab, setActiveTab] = useState<'terminal' | 'sharing'>('terminal');
  const [isEditOpen, setIsEditOpen] = useState(false);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    setView({ kind: 'loading' });
    // `/agents/:id` renders the same `AgentPage` instance across ids (only
    // the param changes); reset per-agent UI state here so a tab or modal
    // left open for one agent cannot leak into the next (quality review
    // M2) — e.g. landing on `activeTab: 'sharing'` for an id whose role
    // turns out to be `shared`, which has no Sharing tab.
    setActiveTab('terminal');
    setIsEditOpen(false);
    setIsDeleteOpen(false);

    if (!AGENT_ID_PATTERN.test(id)) {
      setView({ kind: 'not-found' });
      return;
    }

    const load = async (): Promise<void> => {
      try {
        const agent = await getAgent(id);
        if (!cancelled) {
          setView({ kind: 'ready', agent });
        }
      } catch (err) {
        if (cancelled) {
          return;
        }
        if (err instanceof ApiError && err.code === 'agent_not_found') {
          setView({ kind: 'not-found' });
        } else {
          setView({
            kind: 'error',
            message: err instanceof ApiError ? err.message : 'Failed to load the agent.',
          });
        }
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
        <Spinner aria-label="Loading agent" />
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
          titleText="Could not load the agent"
          headingLevel="h2"
        >
          <EmptyStateBody>{view.message}</EmptyStateBody>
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

  const { agent } = view;
  const status = agents.find((a) => a.id === id)?.status ?? agent.status;
  const canManage = agent.role === 'owner' || agent.role === 'admin';

  return (
    <>
      <PageSection>
        <Breadcrumb>
          <BreadcrumbItem
            render={({ className, ariaCurrent }) => (
              <Link className={className} aria-current={ariaCurrent} to="/agents">
                Agents
              </Link>
            )}
          />
          <BreadcrumbItem isActive>{agent.name}</BreadcrumbItem>
        </Breadcrumb>
        <Flex
          justifyContent={{ default: 'justifyContentSpaceBetween' }}
          alignItems={{ default: 'alignItemsCenter' }}
        >
          <div>
            <Title headingLevel="h2">{agent.name}</Title>
            <Flex gap={{ default: 'gapSm' }}>
              <AgentStatusLabel status={status} />
              <Label variant="outline">{agent.harness}</Label>
              {agent.role === 'shared' && <Label color="blue">Shared with you</Label>}
            </Flex>
            {agent.description !== '' && (
              <Content component={ContentVariants.p}>{agent.description}</Content>
            )}
            <Content component={ContentVariants.small}>
              Owner: {agent.ownerSub === user?.sub ? 'you' : agent.ownerSub}
            </Content>
          </div>
          <Flex gap={{ default: 'gapSm' }}>
            <AgentLifecycleActions agentName={agent.name} />
            {canManage && (
              <>
                <Button
                  variant="secondary"
                  icon={<PencilAltIcon />}
                  onClick={() => setIsEditOpen(true)}
                >
                  Edit
                </Button>
                <Button
                  variant="secondary"
                  isDanger
                  icon={<TrashIcon />}
                  onClick={() => setIsDeleteOpen(true)}
                >
                  Delete
                </Button>
              </>
            )}
          </Flex>
        </Flex>
      </PageSection>
      <PageSection isFilled>
        <Tabs
          activeKey={activeTab}
          onSelect={(_e, k) => setActiveTab(k as 'terminal' | 'sharing')}
          aria-label="Agent sections"
          mountOnEnter
        >
          <Tab eventKey="terminal" title={<TabTitleText>Terminal</TabTitleText>}>
            <EmptyState
              titleText="Terminal not available yet"
              headingLevel="h3"
              icon={TerminalIcon}
            >
              <EmptyStateBody>
                The terminal opens here once the agent runtime (8.4) and the per-agent terminal
                (8.5) are in place.
              </EmptyStateBody>
            </EmptyState>
          </Tab>
          {canManage && (
            <Tab eventKey="sharing" title={<TabTitleText>Sharing</TabTitleText>}>
              {/* Remount on a new `updatedAt` so `savedGrants` (the tab's own
                  save baseline) re-seeds from a server-side change to
                  `agent.shares` instead of staying stale (quality review
                  L6) — harmless on the tab's own save too, since the new
                  `agent.shares` already matches what it just saved. */}
              <AgentSharingTab
                key={agent.updatedAt}
                agent={agent}
                currentSub={user?.sub}
                onSaved={(shares) => setView({ kind: 'ready', agent: { ...agent, shares } })}
              />
            </Tab>
          )}
        </Tabs>
      </PageSection>
      {isEditOpen && (
        <EditAgentModal
          agent={agent}
          onClose={() => setIsEditOpen(false)}
          onSaved={(a) => {
            setView({ kind: 'ready', agent: a });
            setIsEditOpen(false);
            addNotification({ variant: 'success', title: `${a.name} updated` });
            void refresh();
          }}
        />
      )}
      {isDeleteOpen && (
        <DeleteAgentModal
          agent={agent}
          onClose={() => setIsDeleteOpen(false)}
          onDeleted={(gone) => {
            addNotification(
              gone
                ? { variant: 'info', title: `${agent.name} was already deleted` }
                : { variant: 'success', title: `${agent.name} deleted` },
            );
            void refresh();
            navigate('/agents', { replace: true });
          }}
        />
      )}
    </>
  );
}
