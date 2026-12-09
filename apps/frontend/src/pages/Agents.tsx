/**
 * Agents (#75, #82) — gallery of cards, not a table: `apps/frontend` has no
 * `@patternfly/react-table` dependency (ADR-013's no-new-libraries stance),
 * each card carries multi-line content and several actions, and a user has
 * a handful of agents, not hundreds, so a table's sorting/density benefits
 * do not apply (full rationale: `docs/architecture/overview.md`).
 */

import { getQuotas } from '@agents-jukebox/client-logic/agentApi';
import {
  setOwnerFilter as applyOwnerFilter,
  refresh,
  subscribeTransitions,
  useAgents,
} from '@agents-jukebox/client-logic/agentStore';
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
  Stack,
  TextInput,
  Title,
  ToggleGroup,
  ToggleGroupItem,
} from '@patternfly/react-core';
import CubesIcon from '@patternfly/react-icons/dist/esm/icons/cubes-icon';
import ExclamationCircleIcon from '@patternfly/react-icons/dist/esm/icons/exclamation-circle-icon';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { AgentCard } from '../components/AgentCard';
import { AgentCreateActions } from '../components/AgentCreateActions';
import { CreateAgentModal } from '../components/CreateAgentModal';
import { CreateFromOfferingModal } from '../components/CreateFromOfferingModal';
import { DeleteAgentModal } from '../components/DeleteAgentModal';
import { KeptVolumesSection } from '../components/KeptVolumesSection';
import { useAuth } from '../contexts/AuthContext';
import { useNotifications } from '../contexts/NotificationContext';
import {
  useAgentPresenceNotifications,
  useAgentStatusNotifications,
} from '../lib/agentNotifications';
import { isAbsoluteHttpUrl } from '../lib/externalUrl';

// #195 review r1 — a `sub` is unbounded (up to 255 chars), so rendering it
// verbatim can wreck the empty-state and truncation-notice layout; bound it for
// display. Cards print the whole sub; headings and inline notice copy do not
// absorb it. The full value stays available as `title`.
const FILTER_SUB_DISPLAY_MAX = 40;
const displaySub = (sub: string): string =>
  sub.length > FILTER_SUB_DISPLAY_MAX ? `${sub.slice(0, FILTER_SUB_DISPLAY_MAX - 1)}…` : sub;

// #189 — the quota read's own cadence: fast enough that a cap reached in
// another tab shows up while this one is open, slow enough to stay a
// rounding error next to the 5 s agent poll. The store's status transitions
// add an immediate refetch on top (a lifecycle action).
const QUOTA_REFRESH_MS = 30_000;

export function Agents() {
  useAgentStatusNotifications();
  useAgentPresenceNotifications();
  const { agents, loading, error, truncated } = useAgents();
  const { user, isAdmin, recordStoreUrl } = useAuth();
  const { addNotification } = useNotifications();
  const navigate = useNavigate();
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [isFromOfferingOpen, setIsFromOfferingOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<AgentSummary | null>(null);
  // #380 — administrators default to today's dense view; everyone else gets
  // the home. The choice is local state ("an option", not a preference
  // system): no persistence across reloads.
  const [layout, setLayout] = useState<'home' | 'dense'>(isAdmin ? 'dense' : 'home');
  // The backend already validates and serves the address; re-check it is an
  // absolute http(s) URL before it becomes an anchor (defense in depth).
  const sanitizedStoreUrl =
    recordStoreUrl !== undefined && isAbsoluteHttpUrl(recordStoreUrl) ? recordStoreUrl : undefined;
  // #195 — local copy only: what is typed and what is applied. The store
  // holds the actual query state (it is the single list source).
  const [ownerInput, setOwnerInput] = useState('');
  const [appliedFilter, setAppliedFilter] = useState<string | null>(null);
  // #94 — the header counts for a non-admin: the owned rows come from the
  // polling store (always fresh), the limits and the running count from
  // `GET /api/quotas`. #189 keeps that read fresh three ways instead of only
  // on an owned-count change: a 30 s timer (skipped while the tab is
  // hidden), the owned-count change itself (create/delete), and the store's
  // status transitions — a lifecycle Start/Stop changes `runningAgents`
  // right after its `refresh()`. The backend is the gate (invariant 8); a
  // failed load just hides the label — the create modal's 409 still
  // surfaces the cap.
  const [quota, setQuota] = useState<QuotasUsage | undefined>(undefined);
  const ownedCount = agents.filter((a) => a.role === 'owner').length;
  // biome-ignore lint/correctness/useExhaustiveDependencies: ownedCount is the deliberate refetch trigger.
  useEffect(() => {
    if (isAdmin) {
      return;
    }
    let cancelled = false;
    const load = (): void => {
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
    };
    load();
    const timer = window.setInterval(() => {
      // A hidden tab needs no fresh counts; the next visible tick catches up.
      if (!document.hidden) {
        load();
      }
    }, QUOTA_REFRESH_MS);
    const unsubscribe = subscribeTransitions(() => load());
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      unsubscribe();
    };
  }, [isAdmin, ownedCount]);
  // #189 — the agent cap is visible before a 409: `0` is "no cap" (the
  // `AgentLimits` semantics), so the guard only applies to a positive limit.
  const atAgentCap =
    !isAdmin &&
    quota !== undefined &&
    quota.maxAgentsPerUser > 0 &&
    ownedCount >= quota.maxAgentsPerUser;
  // The deleted card's own "Delete <name>" button (the modal's opener) is
  // gone once `refresh()` drops it, so PF's FocusTrap has nothing of its
  // own to restore focus to and it falls back to `document.body`
  // (verify-82-r2 L2). Send focus somewhere sensible instead: the header
  // Create button, or — when that deleted the last agent — the empty state's
  // Create button, the only one still mounted (#137).
  const createButtonRef = useRef<HTMLButtonElement>(null);
  const emptyCreateButtonRef = useRef<HTMLButtonElement>(null);

  // #195 — the admin owner filter: store the trimmed exact sub (or clear).
  const applyFilter = () => {
    const next = ownerInput.trim() === '' ? null : ownerInput.trim();
    setAppliedFilter(next);
    applyOwnerFilter(next);
  };
  const clearFilter = () => {
    setOwnerInput('');
    setAppliedFilter(null);
    applyOwnerFilter(null);
  };
  // #380 — switching an admin to Home clears an applied owner filter: the
  // filter mutates the shared store, and Home groups every visible role.
  const selectLayout = (next: 'home' | 'dense') => {
    setLayout(next);
    if (next === 'home') {
      clearFilter();
    }
  };
  // #195 — a filter must never leak into another page's poll (the agent page
  // shares this store).
  useEffect(() => () => applyOwnerFilter(null), []);

  const sorted = [...agents].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  // #380 — the home groups: Mine, then Shared with me; admins also see other
  // users' agents (the `admin` role the list assigns to a non-owned row).
  const groups = [
    { key: 'mine', title: 'Mine', rows: sorted.filter((a) => a.role === 'owner') },
    { key: 'shared', title: 'Shared with me', rows: sorted.filter((a) => a.role === 'shared') },
    ...(isAdmin
      ? [
          {
            key: 'others',
            title: "Other users' agents",
            rows: sorted.filter((a) => a.role === 'admin'),
          },
        ]
      : []),
  ].filter((group) => group.rows.length > 0);
  const isEmpty = !loading && error === undefined && agents.length === 0;
  // #189 — "owned of limit agents · running of limit running"; a `0` limit is
  // "no cap", so its half shows the used count alone. The line renders only
  // for a non-admin once the quotas have loaded (`undefined` until then).
  const agentCount =
    quota !== undefined && quota.maxAgentsPerUser > 0
      ? `${ownedCount} of ${quota.maxAgentsPerUser} agents`
      : `${ownedCount} agents`;
  const quotaCounts =
    quota === undefined
      ? undefined
      : `${agentCount} · ${
          quota.maxRunningAgentsPerUser > 0
            ? `${quota.runningAgents} of ${quota.maxRunningAgentsPerUser} running`
            : `${quota.runningAgents} running`
        }`;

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
                count (ADR-011 "admins may do everything"). #189 — the running
                cap is visible too, not only its 409. A `0` limit means "no
                cap" (the `AgentLimits` semantics), so that half renders the
                used count alone. */}
            {!isAdmin && quotaCounts !== undefined && (
              <Content component={ContentVariants.small}>{quotaCounts}</Content>
            )}
            {/* #380 — administrators keep today's dense view as an option;
                everyone else has only the home. */}
            {isAdmin && (
              <ToggleGroup aria-label="Agents view">
                <ToggleGroupItem
                  text="Home"
                  isSelected={layout === 'home'}
                  onChange={() => selectLayout('home')}
                />
                <ToggleGroupItem
                  text="All agents"
                  isSelected={layout === 'dense'}
                  onChange={() => selectLayout('dense')}
                />
              </ToggleGroup>
            )}
            {/* #195 — admin-only exact-sub filter, dense view only (Home
                clears it). Hiding is not the enforcement: the backend ignores
                a non-admin's `owner`. */}
            {isAdmin && layout === 'dense' && (
              <Flex
                spaceItems={{ default: 'spaceItemsSm' }}
                alignItems={{ default: 'alignItemsCenter' }}
              >
                <TextInput
                  aria-label="Filter by owner sub"
                  placeholder="Keycloak user sub"
                  value={ownerInput}
                  onChange={(_e, v) => setOwnerInput(v)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      applyFilter();
                    }
                  }}
                />
                <Button variant="secondary" onClick={applyFilter}>
                  Filter
                </Button>
                {appliedFilter !== null && (
                  <Button variant="link" onClick={clearFilter}>
                    Clear
                  </Button>
                )}
              </Flex>
            )}
          </Flex>
          {!isEmpty && (
            <AgentCreateActions
              recordStoreUrl={sanitizedStoreUrl}
              atAgentCap={atAgentCap}
              // Mounted from the first commit (0 = "no cap hint") so the
              // tooltip can hook a ref that is already attached (#189).
              capLimit={!isAdmin ? (quota?.maxAgentsPerUser ?? 0) : undefined}
              manualButtonRef={createButtonRef}
              onManualCreate={() => setIsCreateOpen(true)}
              onFromFile={() => setIsFromOfferingOpen(true)}
            />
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
        ) : isEmpty && appliedFilter !== null ? (
          <EmptyState
            titleText={
              <>
                No agents owned by <span title={appliedFilter}>{displaySub(appliedFilter)}</span>
              </>
            }
            headingLevel="h3"
            icon={CubesIcon}
          >
            <EmptyStateBody>
              No agent is owned by <span title={appliedFilter}>{displaySub(appliedFilter)}</span>.
              The filter is an exact match on the Keycloak user sub; use Clear to see every agent
              again.
            </EmptyStateBody>
          </EmptyState>
        ) : isEmpty ? (
          <EmptyState titleText="No agents yet" headingLevel="h3" icon={CubesIcon}>
            <EmptyStateBody>
              Agents you create or that are shared with you will appear here.{' '}
              {sanitizedStoreUrl !== undefined
                ? 'Get one from the Record Store, create one manually, or create one from an offering file.'
                : 'Create one manually or from an offering file.'}{' '}
              If an agent is unshared from you or deleted, it is removed from this list.
            </EmptyStateBody>
            <EmptyStateFooter>
              <EmptyStateActions>
                <AgentCreateActions
                  inline
                  recordStoreUrl={sanitizedStoreUrl}
                  atAgentCap={atAgentCap}
                  capLimit={!isAdmin ? (quota?.maxAgentsPerUser ?? 0) : undefined}
                  manualButtonRef={emptyCreateButtonRef}
                  onManualCreate={() => setIsCreateOpen(true)}
                  onFromFile={() => setIsFromOfferingOpen(true)}
                />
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
                {appliedFilter === null ? (
                  `Showing the first ${AGENTS_LIST_MAX} agents; more agents are visible to you than fit in this list. Beyond-cap agents remain fully available via their own pages.`
                ) : (
                  <>
                    Showing the first {AGENTS_LIST_MAX} agents owned by{' '}
                    <span title={appliedFilter}>{displaySub(appliedFilter)}</span>; more agents are
                    owned by this user than fit in this list.
                  </>
                )}
              </Alert>
            )}
            {layout === 'dense' ? (
              <Gallery hasGutter>
                {sorted.map((a) => (
                  <GalleryItem key={a.id}>
                    <AgentCard
                      agent={a}
                      currentSub={user?.sub}
                      onDelete={setPendingDelete}
                      variant="dense"
                    />
                  </GalleryItem>
                ))}
              </Gallery>
            ) : (
              <Stack hasGutter>
                {groups.map((group) => (
                  <div key={group.key}>
                    <Title headingLevel="h3" size="md">
                      {group.title}
                    </Title>
                    <Gallery hasGutter>
                      {group.rows.map((a) => (
                        <GalleryItem key={a.id}>
                          <AgentCard
                            agent={a}
                            currentSub={user?.sub}
                            onDelete={setPendingDelete}
                            variant="home"
                          />
                        </GalleryItem>
                      ))}
                    </Gallery>
                  </div>
                ))}
              </Stack>
            )}
          </>
        )}
        {/* #143 — kept volumes are visible in every list state: a user with no
            agents left is exactly who needs them. */}
        <KeptVolumesSection mode="owner" />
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
      {isFromOfferingOpen && (
        <CreateFromOfferingModal
          onClose={() => setIsFromOfferingOpen(false)}
          onCreated={(a) => {
            setIsFromOfferingOpen(false);
            addNotification({ variant: 'success', title: `${a.name} created` });
            void refresh();
            // #370 — the destination is the agent's setup page (#369),
            // where the remaining gaps are closed and the first task runs.
            navigate(`/agents/${a.id}/setup`);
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
            void refresh().then(() => {
              // Two defers for one reason each: `refresh()` resolves only
              // after `load()` set the store snapshot, but React commits the
              // new list (and swaps the refs above) a task later; and the
              // modal's FocusTrap restores focus to <body> as it unmounts, so
              // a synchronous call would be stolen. With an admin owner
              // filter and zero agents the *filtered* empty state renders and
              // has no Create button — the optional chain is a no-op and
              // focus stays on the body, accepted rather than adding a third
              // control.
              window.setTimeout(() => {
                (createButtonRef.current ?? emptyCreateButtonRef.current)?.focus();
              }, 0);
            });
          }}
        />
      )}
    </>
  );
}
