/**
 * Agent detail page (#82, #81) — `/agents/:id`, registered directly in
 * `App.tsx` inside the shell but outside the route table (no nav entry;
 * the sidebar's `isActive` prefix rule already highlights "Agents"). The
 * Terminal tab renders the live per-agent terminal while the store's 5 s
 * poll reports `running`, and a status-matched `EmptyState` otherwise —
 * the terminal mounts by itself after Start and unmounts (closing its
 * socket; tmux is gone with the pod anyway) after Stop. Shared users get
 * the terminal too (no role gate). Sharing tab is owner/admin only
 * (ADR-011 — role gating comes from the API, never computed client-side).
 */

import { getAgent, getAgentSetup } from '@agents-jukebox/client-logic/agentApi';
import { refresh, useAgents } from '@agents-jukebox/client-logic/agentStore';
import { ApiError } from '@agents-jukebox/client-logic/api';
import {
  isTransitionPhase,
  useTransitionRefresh,
} from '@agents-jukebox/client-logic/useTransitionRefresh';
import {
  AGENT_ID_PATTERN,
  type AgentDetail,
  type AgentPresence,
  type AgentPrimaryInterface,
  type AgentStatus,
  isChatDeclared,
} from '@agents-jukebox/shared';
import {
  Alert,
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
  Stack,
  Tab,
  Tabs,
  TabTitleText,
  Title,
  Tooltip,
  Truncate,
} from '@patternfly/react-core';
import ExclamationCircleIcon from '@patternfly/react-icons/dist/esm/icons/exclamation-circle-icon';
import ExclamationTriangleIcon from '@patternfly/react-icons/dist/esm/icons/exclamation-triangle-icon';
import ExternalLinkAltIcon from '@patternfly/react-icons/dist/esm/icons/external-link-alt-icon';
import PencilAltIcon from '@patternfly/react-icons/dist/esm/icons/pencil-alt-icon';
import TerminalIcon from '@patternfly/react-icons/dist/esm/icons/terminal-icon';
import TrashIcon from '@patternfly/react-icons/dist/esm/icons/trash-icon';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { Chat } from '../chat/Chat';
import { AgentConfigTab } from '../components/AgentConfigTab';
import { AgentKeepRunningSection } from '../components/AgentKeepRunningSection';
import { AgentLifecycleActions, NOT_RUNNING_TOOLTIP } from '../components/AgentLifecycleActions';
import { AgentPolicyPanel } from '../components/AgentPolicyPanel';
import { AgentPresenceLabel, PRESENCE_KIND_TEXT } from '../components/AgentPresenceLabel';
import { AgentSavePointsSection } from '../components/AgentSavePointsSection';
import { AgentSharingTab } from '../components/AgentSharingTab';
import { AgentStatusLabel, SLEEPING_COPY } from '../components/AgentStatusLabel';
import { AgentTelegramChannelSection } from '../components/AgentTelegramChannelSection';
import { DeleteAgentModal } from '../components/DeleteAgentModal';
import { EditAgentModal } from '../components/EditAgentModal';
import { useAuth } from '../contexts/AuthContext';
import { useNotifications } from '../contexts/NotificationContext';
import { listEnabledHarnesses } from '../lib/adminApi';
import {
  useAgentPresenceNotifications,
  useAgentStatusNotifications,
} from '../lib/agentNotifications';
import { AGENT_TAB_QUERY_PARAM, type AgentTab, parseAgentTab } from '../lib/agentTabs';
import { markSeen } from '../lib/presenceSeen';
import { Terminal } from '../term/Terminal';
import './AgentPage.css';

type View =
  | { kind: 'loading' }
  | { kind: 'not-found' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; agent: AgentDetail };

// #81 D10 — the Terminal tab's EmptyState for every non-`running` status
// (the `running` case renders the live terminal instead, handled inline).
const TERMINAL_EMPTY_STATE: Record<
  Exclude<AgentStatus, 'running'>,
  { titleText: string; body: string }
> = {
  off: {
    titleText: 'The agent is not running',
    body: 'Start the agent to open its terminal.',
  },
  starting: {
    titleText: 'The agent is starting',
    body: 'The terminal opens as soon as the agent is running.',
  },
  stopping: {
    titleText: 'The agent is stopping',
    body: 'Start it again once it is off to open its terminal.',
  },
  error: {
    titleText: 'The agent is in an error state',
    body: 'Stop and start it again; the terminal opens when it is running.',
  },
};

/** #361/#380 — the tab an agent opens on when the URL names none: the
 *  recorded primary from the list's server projection when there is one
 *  (Terminal, Chat, or a web app with no tab of its own), else the catalog
 *  declaration (Chat when declared, Terminal otherwise). The catalog-only
 *  Chat default is withheld until the list has settled (`primaryKnown`):
 *  Chat mounts only after the recorded primary is known, so a Terminal
 *  primary never flashes a second harness process (#587: mounting Chat no
 *  longer starts the agent, but the tab choice still follows the primary). */
function defaultAgentTab(
  primary: AgentPrimaryInterface | undefined,
  chatDeclared: boolean,
  primaryKnown: boolean,
): AgentTab {
  if (primary === 'chat') {
    return chatDeclared ? 'chat' : 'terminal';
  }
  if (primary === 'terminal' || primary === 'web') {
    return 'terminal';
  }
  return chatDeclared && primaryKnown ? 'chat' : 'terminal';
}

// #205 — upper bound for the pane title kept in state/DOM (see
// `sanitizePaneTitle`); comfortably above any real harness title (a
// terminal title line is itself conventionally capped at 255 bytes).
const PANE_TITLE_MAX_CHARS = 256;

// #205 — the pane title is untrusted: anything running in the sandbox can
// set it (OSC 0/2). Strip control characters (C0, C1, DEL) before it
// reaches state/DOM; React escapes the rest. A length cap bounds the cost
// of an adversarial multi-KB title independently of rendering (PF's
// `Truncate maxCharsDisplayed` slices for display, but the full string
// would still land in state and the DOM's screen-reader span).
// (Character codes instead of a literal control-char regex —
// `noControlCharactersInRegex` — and per code point so surrogate pairs
// survive; the cap is applied after the per-code-point conversion, so an
// astral char at the boundary is never split into a lone surrogate.)
export function sanitizePaneTitle(raw: string): string {
  return (
    Array.from(raw)
      .slice(0, PANE_TITLE_MAX_CHARS)
      .filter((ch) => {
        const code = ch.codePointAt(0) ?? 0;
        return code > 0x1f && (code < 0x7f || code > 0x9f);
      })
      .join('') || ''
  ).trim();
}

// #203 — the Terminal tab's presence banner. `msg` is untrusted harness
// text: rendered as React text children only (never
// `dangerouslySetInnerHTML`, never logged), so the browser treats it as
// inert content. Module-private: only this page renders it. Banner only —
// the tab-title strip is #205's.
function TerminalPresenceBanner({ presence }: { presence?: AgentPresence | null }) {
  if (!presence || presence.stale === true) {
    return null;
  }
  if (presence.state === 'blocked') {
    const kind = presence.kind !== undefined ? PRESENCE_KIND_TEXT[presence.kind] : undefined;
    return (
      <Alert variant="warning" isInline title={kind ? `Needs you: ${kind}` : 'Needs you'}>
        {presence.msg}
      </Alert>
    );
  }
  if (presence.state === 'error') {
    return (
      <Alert variant="danger" isInline title="The agent reported an error">
        {presence.msg}
      </Alert>
    );
  }
  return null;
}

export function AgentPage() {
  const { id = '' } = useParams();
  useAgentStatusNotifications();
  useAgentPresenceNotifications();
  // Live status/presence for the Terminal tab, plus #187's store truth
  // (existence and name/role) below.
  const { agents, loading: storeLoading, error: storeError } = useAgents();
  const { user, isAdmin } = useAuth();
  const navigate = useNavigate();
  const { addNotification } = useNotifications();
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [reloadKey, setReloadKey] = useState(0);
  // #369 r4 — the setup status drives a visible "Complete setup" action; an
  // unavailable status never blocks the page.
  const [setupMissing, setSetupMissing] = useState(false);
  // #380 — the `?tab=` deep link (Share/Configure from a card menu). It is
  // read per render through a ref so the per-id reset effect can seed the
  // tab without selecting a tab ever refetching the page.
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = parseAgentTab(searchParams.get(AGENT_TAB_QUERY_PARAM));
  const requestedTabRef = useRef(requestedTab);
  requestedTabRef.current = requestedTab;
  // #380 acceptance — `null` = no tab chosen yet. Neither panel renders until
  // the data that decides the choice has settled (derived at render below):
  // PF 6 mounts the first active tab, so seeding Terminal for a render and
  // flipping to Chat would request a terminal ticket and bootstrap a second
  // harness process the user never asked for.
  const [activeTab, setActiveTab] = useState<AgentTab | null>(null);
  // #361 — Chat tab visibility and default: only a positive catalog
  // declaration shows it (the spec: an agent without chat behaves exactly as
  // before; the enabled list omits disabled rows, and unknown is not a
  // declaration). `tabTouched` holds a tab the user picked against the
  // default; an explicit `?tab=` still outranks it.
  const [chatKnown, setChatKnown] = useState(false);
  // The catalog answer gates the tab bar: rendering Terminal first and
  // flipping would let a chat-capable agent be attached before capability is
  // known (acceptance gate 1).
  const [chatResolved, setChatResolved] = useState(false);
  const [tabTouched, setTabTouched] = useState(false);
  // #380 acceptance — the recorded primary arrives with the list; a hung list
  // must not spinner-lock the tab area, so a bounded wait falls back to the
  // catalog answer (same 4 s bound as the catalog fetch).
  const [primaryWaitExpired, setPrimaryWaitExpired] = useState(false);
  const chatVisible = chatKnown;
  const [isEditOpen, setIsEditOpen] = useState(false);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  // #205 — the Terminal tab header shows the pane's OSC 0/2 title while
  // the tab body shows the live terminal (store status `running`); the
  // static `Terminal` text otherwise. Reset with the per-agent block
  // below, cleared on the leave-running transition by the effect below.
  const [paneTitle, setPaneTitle] = useState('');
  // The title belongs to the live pane: when the agent leaves `running`
  // (stop, or a same-id restart whose new harness never sets a title) the
  // header must fall back to the static label, matching the tab body's
  // `status === 'running'` gate. Hooks stay above the early returns; a
  // null status (loading/not-found/error views) never counts as running.
  // #183 — beyond the list cap (any caller's list can truncate: shared-with
  // visibility is not quota-bounded) this polled-list lookup misses and
  // falls back to the detail view's status (view.agent.status). The miss
  // itself is reconciled by the #187 store-truth probe below — one
  // `getAgent` per store transition, not a per-agent poll — which
  // supersedes the "no new per-agent fetch" half of that 2026-11-12
  // decision.
  const storeSummary = agents.find((a) => a.id === id);
  // #380 — the list's server projection of the recorded primary; the detail
  // route does not carry it. While the list is still loading without this
  // row, the primary is unknown (a catalog-only Chat default must wait).
  const storePrimary = storeSummary?.primaryInterface;
  const storePrimaryKnown = storeSummary !== undefined || !storeLoading;
  const primarySettled = storePrimaryKnown || primaryWaitExpired;
  // #380 acceptance — a hung list falls back to the catalog answer after a
  // bounded wait instead of holding the tab area on a spinner forever.
  useEffect(() => {
    if (storePrimaryKnown) {
      setPrimaryWaitExpired(false);
      return;
    }
    const timer = setTimeout(() => setPrimaryWaitExpired(true), 4_000);
    return () => clearTimeout(timer);
  }, [storePrimaryKnown]);
  const liveStatus = view.kind === 'ready' ? (storeSummary?.status ?? view.agent.status) : null;
  // #586 — the chat-channel phase follows the same source as the status; a
  // present summary's own `null` (an absence just began) is meaningful and
  // must not be replaced by the detail's stale value.
  const liveChannelState =
    (storeSummary !== undefined
      ? storeSummary.channelState
      : view.kind === 'ready'
        ? view.agent.channelState
        : null) ?? null;
  // #586 — while the page is in a start/connect transition, follow it at
  // 250 ms instead of waiting for the shared 500 ms list poll (the list
  // itself keeps #361's interval). A hook, so it stays above every early
  // return.
  useTransitionRefresh(liveStatus !== null && isTransitionPhase(liveStatus, liveChannelState));
  const harnessKey = view.kind === 'ready' ? view.agent.harness : null;
  useEffect(() => {
    if (liveStatus !== 'running') {
      setPaneTitle('');
    }
  }, [liveStatus]);

  // #361 — fetch the enabled catalog once per harness key. Closed by default:
  // a null key (loading/not-found view), a missing or disabled row (the
  // enabled list omits it) and a failed fetch all leave the Chat tab hidden,
  // so a previous harness's declaration can never leak onto the next agent.
  useEffect(() => {
    if (harnessKey === null) {
      setChatResolved(false);
      setChatKnown(false);
      return;
    }
    let cancelled = false;
    let settled = false;
    setChatResolved(false);
    setChatKnown(false);
    const settle = (declared: boolean): void => {
      if (cancelled || settled) {
        return;
      }
      settled = true;
      clearTimeout(fallback);
      // Only the capability answer lands here; the default tab is chosen by
      // the effect below from the recorded primary (server field, catalog
      // fallback) unless the URL asked for a specific tab (#380's `?tab=`).
      setChatKnown(declared);
      setChatResolved(true);
    };
    // A hung catalog must not spinner-lock the tab area: settle to the
    // before-#361 page (Terminal, no Chat) after a bounded wait.
    const fallback = setTimeout(() => settle(false), 4_000);
    void listEnabledHarnesses()
      .then((rows) => {
        const row = rows.find((r) => r.key === harnessKey);
        settle(row !== undefined && isChatDeclared(row));
      })
      .catch(() => {
        // A failed catalog fetch hides Chat (spec: terminal-only unchanged).
        settle(false);
      });
    return () => {
      cancelled = true;
      clearTimeout(fallback);
    };
  }, [harnessKey]);

  // #380 acceptance — a `?tab=` naming a tab this agent does not offer is
  // dropped once the fact that decides availability is known (a still-loading
  // catalog must not drop `?tab=chat` before it answers). The derived
  // selection below then falls through to the next source.
  const canManageNow =
    view.kind === 'ready' ? view.agent.role === 'owner' || view.agent.role === 'admin' : undefined;
  // #581 — an administrator may operate an agent, never read its content: the
  // backend refuses the terminal, the proxied app and session content for a
  // non-owner admin, so the page must not offer those targets (invariant 8 —
  // the UI only hides what the backend refuses).
  const viewerIsContentDenied = view.kind === 'ready' && view.agent.role === 'admin';
  useEffect(() => {
    if (requestedTab === undefined) {
      return;
    }
    const unavailable =
      ((requestedTab === 'chat' || requestedTab === 'terminal') && viewerIsContentDenied) ||
      (requestedTab === 'chat' && chatResolved && !chatVisible) ||
      (requestedTab === 'sharing' && canManageNow === false) ||
      (requestedTab === 'policy' && !isAdmin);
    if (!unavailable) {
      return;
    }
    const next = new URLSearchParams(searchParams);
    next.delete(AGENT_TAB_QUERY_PARAM);
    setSearchParams(next, { replace: true });
  }, [
    requestedTab,
    chatResolved,
    chatVisible,
    viewerIsContentDenied,
    canManageNow,
    isAdmin,
    searchParams,
    setSearchParams,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body; the mount effect runs once per id — `user` cannot resolve mid-mount here because `App` renders its routes only after `auth.status` is `authenticated`, at which point `user` is already set (batched `setUser`/`setStatus`, `AuthContext.tsx`).
  useEffect(() => {
    let cancelled = false;
    setView({ kind: 'loading' });
    // `/agents/:id` renders the same `AgentPage` instance across ids (only
    // the param changes); reset per-agent UI state here so a tab or modal
    // left open for one agent cannot leak into the next (quality review
    // M2) — e.g. landing on `activeTab: 'sharing'` for an id whose role
    // turns out to be `shared`, which has no Sharing tab. #380 — a `?tab=`
    // deep link seeds the tab and counts as a deliberate choice; without one
    // the selection stays open (`null`) until the choosing data has settled.
    setActiveTab(requestedTabRef.current ?? null);
    setTabTouched(requestedTabRef.current !== undefined);
    setIsEditOpen(false);
    setIsDeleteOpen(false);
    // #205 — a pane title minted for the previous agent must not survive
    // the id change (same reset block as activeTab/modals, quality review
    // M2).
    setPaneTitle('');

    if (!AGENT_ID_PATTERN.test(id)) {
      setView({ kind: 'not-found' });
      return;
    }

    const load = async (): Promise<void> => {
      try {
        const agent = await getAgent(id);
        if (!cancelled) {
          // #203 — this browser just looked at the agent for this
          // principal: anything `done` older than now is seen from here on
          // (client-side last-viewed, `lib/presenceSeen.ts`).
          if (user?.sub !== undefined) {
            markSeen(user.sub, id);
          }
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

  // #187 — the store is the authority on existence and name/role: once the
  // list has loaded clean, an id absent from it (deleted, share revoked, or
  // beyond the #183 cap) earns exactly one re-read of the detail, and a
  // `name`/`role` that drifted from the loaded detail earns one too. These
  // are primitives on purpose: every poll rebuilds `agents`, so an
  // identity-keyed effect would refetch every poll (plan decision 6).
  const storeLoaded = !storeLoading && storeError === undefined;
  const idMissing = storeLoaded && storeSummary === undefined;
  const storeName = storeSummary?.name;
  const storeRole = storeSummary?.role;
  const detailId = view.kind === 'ready' ? view.agent.id : undefined;
  const detailName = view.kind === 'ready' ? view.agent.name : undefined;
  const detailRole = view.kind === 'ready' ? view.agent.role : undefined;

  // #187 — one probe per store transition, keyed on the primitives above.
  // Never fold this into the detail-load effect: that one blanks the page
  // and resets the tab/modals/pane title on every run.
  useEffect(() => {
    if (!storeLoaded) {
      return; // a transient list error must not touch a loaded page
    }
    if (detailId !== id || detailName === undefined) {
      return; // a ready view for another agent (mid-navigation), or no detail
    }
    if (!idMissing && storeName === detailName && storeRole === detailRole) {
      return; // already in sync with the store
    }
    let cancelled = false;
    const probe = async (): Promise<void> => {
      try {
        const agent = await getAgent(id);
        if (cancelled || idMissing) {
          return; // a 200 only proves it still exists; nothing to apply
        }
        setView({ kind: 'ready', agent });
      } catch (err) {
        if (cancelled) {
          return;
        }
        if (err instanceof ApiError && err.code === 'agent_not_found') {
          setView({ kind: 'not-found' });
        }
        // Any other failure keeps the usable page: never blank or toast here.
      }
    };
    void probe();
    return () => {
      cancelled = true;
    };
  }, [id, storeLoaded, idMissing, storeName, storeRole, detailId, detailName, detailRole]);

  const readyAgentId = view.kind === 'ready' ? view.agent.id : null;
  // #369 r4 — a failed setup read leaves the page exactly as before (no
  // action), never a toast or a blank.
  useEffect(() => {
    setSetupMissing(false);
    if (readyAgentId === null) {
      return;
    }
    let cancelled = false;
    void getAgentSetup(readyAgentId)
      .then((setup) => {
        if (!cancelled) {
          setSetupMissing(setup.missing.length > 0);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [readyAgentId]);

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
  // Same projection as `liveStatus` above (which the pane-title effect
  // reads); `view.kind` is `ready` past the early returns. #373 — the code
  // follows its status source: the polled summary's when it exists (beyond
  // the list cap the detail's own read stands in).
  const status = liveStatus ?? agent.status;
  const errorCode = (storeSummary !== undefined ? storeSummary.errorCode : agent.errorCode) ?? null;
  // #508/#586 — the chat channel phase (derived above with the status, so
  // the fast follow and the Chat tab read one value).
  const channelState = liveChannelState;
  const canManage = agent.role === 'owner' || agent.role === 'admin';
  // #581 — a non-owner administrator operates this agent but never reads its
  // content: no Chat, no Terminal, no Open app (the backend refuses all
  // three for this role).
  const contentDenied = agent.role === 'admin';
  // #380 acceptance — the one selection, derived here instead of applied by a
  // later effect: PF 6 mounts and retains the first active tab, so any commit
  // with Terminal selected before the choice settles would request a terminal
  // ticket (and bootstrap a second harness process) for a Chat-primary agent.
  // The choosing data must be in: the catalog declaration (`chatResolved`)
  // and the list's recorded primary (`primarySettled`). Order: an explicit,
  // available `?tab=` always wins (so a same-route navigation to a new value
  // selects it even after a click); then a user click for the same request;
  // then the recorded primary, catalog Chat, Terminal. `null` = keep the tab
  // area on its spinner.
  const tabAvailable = (tab: AgentTab): boolean => {
    switch (tab) {
      case 'chat':
        return chatVisible && !contentDenied;
      case 'terminal':
        return !contentDenied;
      case 'sharing':
        return canManage;
      case 'policy':
        return isAdmin;
      default:
        return true;
    }
  };
  const chooseTab = (): AgentTab | null => {
    if (!primarySettled || !chatResolved) {
      return null;
    }
    if (requestedTab !== undefined && tabAvailable(requestedTab)) {
      return requestedTab;
    }
    if (tabTouched && activeTab !== null && tabAvailable(activeTab)) {
      return activeTab;
    }
    // #581 — the content tabs are never the default for a non-owner admin.
    if (contentDenied) {
      return 'configuration';
    }
    return defaultAgentTab(storePrimary, chatVisible, primarySettled);
  };
  const displayTab = chooseTab();
  // #374 — the idle-stop projection follows the polled list when it carries
  // the fields (the detail is the fallback). An explicit null from the list
  // is authoritative: no stale "Sleeping" or warning from a lagging detail.
  const stopReason =
    storeSummary !== undefined && storeSummary.stopReason !== undefined
      ? storeSummary.stopReason
      : agent.stopReason;
  const idleStopAt =
    storeSummary !== undefined && storeSummary.idleStopAt !== undefined
      ? storeSummary.idleStopAt
      : (agent.idleStopAt ?? null);
  const keepRunningUntil =
    storeSummary !== undefined && storeSummary.keepRunningUntil !== undefined
      ? storeSummary.keepRunningUntil
      : (agent.keepRunningUntil ?? null);
  const idleStopDue =
    status === 'running' && idleStopAt !== null && new Date(idleStopAt).getTime() > Date.now();

  return (
    <>
      <PageSection className="aj-agent-header">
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
          flexWrap={{ default: 'wrap' }}
          gap={{ default: 'gapMd' }}
        >
          <div className="aj-agent-heading">
            <Flex
              gap={{ default: 'gapSm' }}
              alignItems={{ default: 'alignItemsCenter' }}
              flexWrap={{ default: 'wrap' }}
              className="aj-agent-identity"
            >
              <Title headingLevel="h2" size="lg" className="aj-agent-title">
                {agent.name}
              </Title>
              <AgentStatusLabel status={status} errorCode={errorCode} stopReason={stopReason} />
              {/* #361 — the page's agent-level presence, outside the selected
                  conversation: a chat-declared agent's header follows the
                  session tier on the same 500 ms poll as the cards. A
                  terminal-only agent keeps its previous header. */}
              {chatKnown && (
                <AgentPresenceLabel presence={storeSummary?.presence ?? agent.presence} isCompact />
              )}
              {/* #203 — the presence chip lives on the card list only; the
                  banner below (Terminal tab) is this page's surface. */}
              <Label variant="outline">{agent.harness}</Label>
              {agent.role === 'shared' && <Label color="blue">Shared with you</Label>}
            </Flex>
            <Content component={ContentVariants.small} className="aj-agent-meta">
              {agent.description !== '' ? `${agent.description} · ` : ''}
              Owner: {agent.ownerSub === user?.sub ? 'you' : (agent.ownerName ?? agent.ownerSub)}
            </Content>
          </div>
          <Flex gap={{ default: 'gapSm' }} flexWrap={{ default: 'wrap' }}>
            {canManage && setupMissing && (
              <Button
                variant="secondary"
                onClick={() => navigate(`/agents/${encodeURIComponent(agent.id)}/setup`)}
              >
                Complete setup
              </Button>
            )}
            <AgentLifecycleActions agent={{ ...agent, status }} showOpen={false} />
            {/* #113 — the harness web UI, only when the catalog row declares
                one (`appPath` is server-computed; absent = not computed,
                null = no app). A new tab with `noopener noreferrer`: the
                proxied app shares the console origin, so the opener must
                not be reachable. A stale `running` view is still safe — the
                URL answers 409 once the agent stops. */}
            {agent.appPath != null && !contentDenied && (
              <Tooltip
                content={
                  status === 'running'
                    ? 'Open the app in a new tab.'
                    : `${NOT_RUNNING_TOOLTIP} Start the agent to open its app.`
                }
              >
                <Button
                  component="a"
                  href={agent.appPath}
                  target="_blank"
                  rel="noopener noreferrer"
                  variant="secondary"
                  icon={<ExternalLinkAltIcon />}
                  isAriaDisabled={status !== 'running'}
                >
                  Open app
                </Button>
              </Tooltip>
            )}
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
        {/* #374 — the idle-stop copy: a sleeping agent wakes on a message;
            a running agent publishes its warning deadline (≤ 30 s stale). */}
        {status === 'off' && stopReason === 'idle' && (
          <Alert variant="info" isInline isLiveRegion title={`${SLEEPING_COPY}.`} />
        )}
        {idleStopDue && idleStopAt !== null && (
          <Alert
            variant="info"
            isInline
            isLiveRegion
            title={`Sleeps at ${new Date(idleStopAt).toLocaleString()} unless it gets a message.`}
          />
        )}
      </PageSection>
      <PageSection isFilled className="aj-agent-tabs-section">
        {displayTab === null ? (
          <Bullseye>
            <Spinner aria-label="Loading agent capabilities" />
          </Bullseye>
        ) : (
          <>
            {/* #581 — one note replaces the content tabs for a non-owner
                administrator; operating surfaces stay below. */}
            {contentDenied && (
              <Alert
                variant="info"
                isInline
                title="Administrators can see and operate this agent, but not read its conversation."
              />
            )}
            <Tabs
              activeKey={displayTab}
              onSelect={(_e, k) => {
                const next = k as AgentTab;
                setTabTouched(true);
                setActiveTab(next);
                // #380 — mirror the selection into `?tab=` with `replace`, so
                // the back button is not flooded and the Chat tab's `?session=`
                // survives (its writer copies the current params the same way).
                const nextParams = new URLSearchParams(searchParams);
                if (next === 'terminal') {
                  nextParams.delete(AGENT_TAB_QUERY_PARAM);
                } else {
                  nextParams.set(AGENT_TAB_QUERY_PARAM, next);
                }
                setSearchParams(nextParams, { replace: true });
              }}
              aria-label="Agent sections"
              mountOnEnter
            >
              {chatVisible && !contentDenied && (
                <Tab eventKey="chat" title={<TabTitleText>Chat</TabTitleText>}>
                  {/*
                  #375/#587 — the Chat tab opens for every status: a stopped
                  agent's chat is woken by USING it (composer focus/keystroke,
                  a session choice) or by a message, never by mounting the tab
                  or the page. It stays mounted once opened (the Tabs block
                  keeps entered panels): unmounting on a tab switch tore
                  down the EventSource and the remount paid a fresh open plus
                  the whole backlog read while the UI sat in "Connecting" —
                  a reconnect on every switch. One stream slot per open agent
                  page is the cost, well inside the per-agent bound. A
                  metadata-only administrator never wakes.
                */}
                  <Chat
                    agentId={agent.id}
                    agentStatus={status}
                    channelState={channelState}
                    wakeOnOpen={agent.role !== 'admin'}
                    canDelete={agent.role === 'owner'}
                  />
                </Tab>
              )}
              {/* #205 — the pane's OSC 0/2 title while the tab body shows the
              live terminal (`status === 'running'`; cleared by the effect
              above when the agent leaves running, so a stop or a same-id
              restart falls back to the static label), next to it once one
              arrives. The accessible name stays "Terminal" (the pane
              title is untrusted sandbox output, so it renders aria-hidden
              and React-escaped, control chars already stripped). PF's
              `Truncate` bounds it by character count — its width-based
              truncation reads the parent's computed width and never
              truncates inside an auto-sized inline span, so without
              `maxCharsDisplayed` a long title would widen the tab
              header. `tabIndex={-1}` overrides the focusable span PF
              emits whenever it truncates — a focusable node must not sit
              inside an `aria-hidden` subtree. */}
              {!contentDenied && (
                <Tab
                  eventKey="terminal"
                  title={
                    <TabTitleText>
                      Terminal
                      {paneTitle !== '' && status === 'running' && (
                        <span className="pf-v6-u-ml-sm" aria-hidden="true">
                          <Truncate
                            content={paneTitle}
                            position="end"
                            maxCharsDisplayed={40}
                            tabIndex={-1}
                          />
                        </span>
                      )}
                    </TabTitleText>
                  }
                >
                  {/* #203 — presence banner for blocked/error; msg as text children */}
                  <TerminalPresenceBanner presence={storeSummary?.presence} />
                  {status === 'running' ? (
                    <div className="aj-agent-terminal-pane pf-v6-u-pt-md">
                      <Terminal
                        key={agent.id}
                        agentId={agent.id}
                        label={agent.name}
                        onTitleChange={(raw) => setPaneTitle(sanitizePaneTitle(raw))}
                      />
                    </div>
                  ) : (
                    <EmptyState
                      titleText={TERMINAL_EMPTY_STATE[status].titleText}
                      headingLevel="h3"
                      icon={TerminalIcon}
                    >
                      <EmptyStateBody>{TERMINAL_EMPTY_STATE[status].body}</EmptyStateBody>
                    </EmptyState>
                  )}
                </Tab>
              )}
              {canManage && (
                <Tab eventKey="sharing" title={<TabTitleText>Sharing</TabTitleText>}>
                  {/* `AgentSharingTab` re-seeds its own `savedGrants` baseline
                  whenever `agent.shares` changes server-side, and a *clean*
                  draft follows the new list too so Save cannot overwrite a
                  change made elsewhere (quality review L6, #137); an unsaved
                  draft is kept. It is NOT remounted here on a rename, because
                  a `key` remount would also discard an unsaved sharing draft
                  (review r2 N2). */}
                  <AgentSharingTab
                    agent={agent}
                    currentSub={user?.sub}
                    onSaved={(shares) => setView({ kind: 'ready', agent: { ...agent, shares } })}
                  />
                </Tab>
              )}
              {/* The Configuration tab is not role-gated — shared users see it
              read-only (ADR-011: the UI hides nothing the backend allows;
              the backend enforces every write). `mountOnEnter` keeps the
              config GET lazy; the per-agent reset above unmounts the tab
              on id change. */}
              <Tab eventKey="configuration" title={<TabTitleText>Configuration</TabTitleText>}>
                <Stack hasGutter>
                  <AgentKeepRunningSection
                    agent={{ ...agent, keepRunningUntil }}
                    canManage={canManage}
                    onChanged={(until) =>
                      setView({ kind: 'ready', agent: { ...agent, keepRunningUntil: until } })
                    }
                  />
                  {/* #390 — the Telegram notifications channel: owner-only by
                    presentation (the backend's requireOwner routes are the
                    gate). The section hides itself when the channel is off
                    (404). */}
                  {agent.role === 'owner' && <AgentTelegramChannelSection agentId={agent.id} />}
                  {(agent.role === 'owner' || agent.role === 'shared') && (
                    <AgentSavePointsSection agentId={agent.id} role={agent.role} />
                  )}
                  <AgentConfigTab
                    agent={agent}
                    status={status}
                    canManage={canManage}
                    isAdmin={isAdmin}
                  />
                </Stack>
              </Tab>
              {/* #93 — the admin-only advanced policy panel. Session-gated
              (presentation only); the backend re-decides on every call
              (invariant 8). */}
              {isAdmin && (
                <Tab eventKey="policy" title={<TabTitleText>Policy</TabTitleText>}>
                  <AgentPolicyPanel agentId={agent.id} />
                </Tab>
              )}
            </Tabs>
          </>
        )}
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
