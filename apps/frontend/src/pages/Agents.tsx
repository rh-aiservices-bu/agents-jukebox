/**
 * Agents (#75, #82) — gallery of cards, not a table: `apps/frontend` has no
 * `@patternfly/react-table` dependency (ADR-013's no-new-libraries stance),
 * each card carries multi-line content and several actions, and a user has
 * a handful of agents, not hundreds, so a table's sorting/density benefits
 * do not apply (full rationale: `docs/architecture/overview.md`).
 */
import { AGENTS_LIST_MAX, type AgentSummary, type QuotasUsage } from '@agents-jukebox/shared';
import {
  Alert,
  Bullseye,
  Button,
  Content,
  ContentVariants,
  EmptyState,
  EmptyStateActions,
  EmptyStateBody,
  EmptyStateFooter,
  Flex,
  Gallery,
  GalleryItem,
  PageSection,
  Spinner,
  Title,
} from '@patternfly/react-core';
import CubesIcon from '@patternfly/react-icons/dist/esm/icons/cubes-icon';
import ExclamationCircleIcon from '@patternfly/react-icons/dist/esm/icons/exclamation-circle-icon';
import PlusCircleIcon from '@patternfly/react-icons/dist/esm/icons/plus-circle-icon';
import { useEffect, useRef, useState } from 'react';
import { AgentCard } from '../components/AgentCard';
import { CreateAgentModal } from '../components/CreateAgentModal';
import { DeleteAgentModal } from '../components/DeleteAgentModal';
import { useAuth } from '../contexts/AuthContext';
import { useNotifications } from '../contexts/NotificationContext';
import { getQuotas } from '../lib/agentApi';
import {
  useAgentPresenceNotifications,
  useAgentStatusNotifications,
} from '../lib/agentNotifications';
import { refresh, useAgents } from '../lib/agentStore';

export function Agents() {
  useAgentStatusNotifications();
  useAgentPresenceNotifications();
  const { agents, loading, error, truncated } = useAgents();
  const { user, isAdmin } = useAuth();
  const { addNotification } = useNotifications();
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<AgentSummary | null>(null);
  // #94 — the header count for a non-admin: the owned rows come from the
  // polling store (always fresh), the limit from `GET /api/quotas`, refetched
  // when the owned count changes (create/delete). The backend is the gate
  // (invariant 8); a failed load just hides the label — the create modal's
  // 409 still surfaces the cap.
  const [quota, setQuota] = useState<QuotasUsage | undefined>(undefined);
  const ownedCount = agents.filter((a) => a.role === 'owner').length;
  // biome-ignore lint/correctness/useExhaustiveDependencies: ownedCount is the deliberate refetch trigger.
  useEffect(() => {
    if (isAdmin) {
      return;
    }
    let cancelled = false;
    getQuotas()
      .then((next) => {
        if (!cancelled) {
          setQuota(next);
        }
      })
      .catch((err: unknown) => {
        // Display-only: hide the count, but never fail silently (the repo
        // rule) — one warn per failed read, no toast noise.
        if (!cancelled) {
          console.warn('quotas read failed; hiding the agent count', err);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isAdmin, ownedCount]);
  // The deleted card's own "Delete <name>" button (the modal's opener) is
  // gone once `refresh()` drops it, so PF's FocusTrap has nothing of its
  // own to restore focus to and it falls back to `document.body`
  // (verify-82-r2 L2). Send focus somewhere sensible instead.
  const createButtonRef = useRef<HTMLButtonElement>(null);

  const sorted = [...agents].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  const isEmpty = !loading && error === undefined && agents.length === 0;

  return (
    <>
      <PageSection>
        <Flex
          justifyContent={{ default: 'justifyContentSpaceBetween' }}
          alignItems={{ default: 'alignItemsCenter' }}
        >
          <Flex
            spaceItems={{ default: 'spaceItemsSm' }}
            alignItems={{ default: 'alignItemsCenter' }}
          >
            <Title headingLevel="h2">Agents</Title>
            {/* #94 — owned/limit for a non-admin; admins are exempt and see no
                count (ADR-011 "admins may do everything"). `max === 0` means no
                cap, so only the count renders. */}
            {!isAdmin && quota !== undefined && (
              <Content component={ContentVariants.small}>
                {quota.maxAgentsPerUser > 0
                  ? `${ownedCount} of ${quota.maxAgentsPerUser} agents`
                  : `${ownedCount} agents`}
              </Content>
            )}
          </Flex>
          {!isEmpty && (
            <Button
              ref={createButtonRef}
              variant="primary"
              icon={<PlusCircleIcon />}
              onClick={() => setIsCreateOpen(true)}
            >
              Create agent
            </Button>
          )}
        </Flex>
      </PageSection>
      <PageSection isFilled>
        {loading && agents.length === 0 ? (
          <Bullseye>
            <Spinner aria-label="Loading agents" />
          </Bullseye>
        ) : error !== undefined && agents.length === 0 ? (
          <EmptyState
            status="danger"
            icon={ExclamationCircleIcon}
            titleText="Could not load agents"
            headingLevel="h3"
          >
            <EmptyStateBody>{error}</EmptyStateBody>
            <EmptyStateFooter>
              <EmptyStateActions>
                <Button variant="primary" onClick={() => void refresh()}>
                  Retry
                </Button>
              </EmptyStateActions>
            </EmptyStateFooter>
          </EmptyState>
        ) : isEmpty ? (
          <EmptyState titleText="No agents yet" headingLevel="h3" icon={CubesIcon}>
            <EmptyStateBody>
              Agents you create or that are shared with you will appear here. If an agent is
              unshared from you or deleted, it is removed from this list.
            </EmptyStateBody>
            <EmptyStateFooter>
              <EmptyStateActions>
                <Button variant="primary" onClick={() => setIsCreateOpen(true)}>
                  Create agent
                </Button>
              </EmptyStateActions>
            </EmptyStateFooter>
          </EmptyState>
        ) : (
          <>
            {error !== undefined && (
              <Alert
                variant="warning"
                isInline
                isLiveRegion
                title="Could not refresh the agent list"
              >
                {error}
              </Alert>
            )}
            {truncated && (
              <Alert variant="info" isInline title="Agent list truncated">
                Showing the first {AGENTS_LIST_MAX} agents; more agents are visible to you than fit
                in this list. Beyond-cap agents remain fully available via their own pages.
              </Alert>
            )}
            <Gallery hasGutter>
              {sorted.map((a) => (
                <GalleryItem key={a.id}>
                  <AgentCard agent={a} currentSub={user?.sub} onDelete={setPendingDelete} />
                </GalleryItem>
              ))}
            </Gallery>
          </>
        )}
      </PageSection>
      {isCreateOpen && (
        <CreateAgentModal
          onClose={() => setIsCreateOpen(false)}
          onCreated={(a) => {
            setIsCreateOpen(false);
            addNotification({ variant: 'success', title: `${a.name} created` });
            void refresh();
          }}
        />
      )}
      {pendingDelete && (
        <DeleteAgentModal
          agent={pendingDelete}
          onClose={() => setPendingDelete(null)}
          onDeleted={(gone) => {
            const name = pendingDelete.name;
            addNotification(
              gone
                ? { variant: 'info', title: `${name} was already deleted` }
                : { variant: 'success', title: `${name} deleted` },
            );
            setPendingDelete(null);
            void refresh();
            // Deferred past this render: the modal (and its FocusTrap) is
            // still mounted here and would steal focus straight back the
            // moment it unmounts if this ran synchronously.
            setTimeout(() => createButtonRef.current?.focus(), 0);
          }}
        />
      )}
    </>
  );
}
