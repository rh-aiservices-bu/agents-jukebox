/**
 * Agent card (#82) — one card per agent in the `/agents` `Gallery`.
 * Exemplar: sardeenz `components/ModelCardCompact.tsx`.
 *
 * #380 adds the `home` variant for the non-developer Agents home: offering
 * provenance (recorded name/role, harness fallback), presence-first status
 * and last activity, an `Open` primary action that leads to the agent's
 * primary interface, and the secondary actions menu. The dense variant is
 * today's developer card verbatim (default, so existing direct usages keep
 * their body).
 */
import type { AgentSummary } from '@agents-jukebox/shared';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardFooter,
  CardHeader,
  CardTitle,
  Content,
  ContentVariants,
  Flex,
  Label,
  Tooltip,
} from '@patternfly/react-core';
import ExternalLinkAltIcon from '@patternfly/react-icons/dist/esm/icons/external-link-alt-icon';
import TrashIcon from '@patternfly/react-icons/dist/esm/icons/trash-icon';
import { useRef } from 'react';
import { Link, useNavigate } from 'react-router';
import { isPresenceUnseen, readLastViewed } from '../lib/presenceSeen';
import { formatStateAge } from '../lib/stateAge';
import { AgentCardMenu } from './AgentCardMenu';
import { AgentLifecycleActions } from './AgentLifecycleActions';
import { AgentPresenceLabel } from './AgentPresenceLabel';
import { AgentStatusLabel } from './AgentStatusLabel';

export interface AgentCardProps {
  agent: AgentSummary;
  currentSub: string | undefined;
  onDelete: (agent: AgentSummary) => void;
  /** `dense` = today's developer card; `home` = the #380 non-developer card. */
  variant?: 'home' | 'dense';
}

/** "Last activity 4m ago" from the presence stamp; without presence,
 *  "Updated 4m ago" from `updatedAt` (D7). Missing/invalid stamps render
 *  nothing. */
function activityText(agent: AgentSummary): string | null {
  if (agent.presence) {
    const age = formatStateAge(agent.presence.lastActivityAt);
    if (age === null) {
      return null;
    }
    return age === 'just now' ? 'Last activity just now' : `Last activity ${age} ago`;
  }
  const age = formatStateAge(agent.updatedAt);
  if (age === null) {
    return null;
  }
  return age === 'just now' ? 'Updated just now' : `Updated ${age} ago`;
}

/** #135 — the owner's display name with the caller's own row reading "you"
 *  and the sub as the never-logged-in / name-read-failed fallback. */
function ownerLabel(
  agent: Pick<AgentSummary, 'ownerSub' | 'ownerName'>,
  currentSub: string | undefined,
): string {
  if (agent.ownerSub === currentSub) return 'you';
  return agent.ownerName ?? agent.ownerSub;
}

/** #380 acceptance — the agent page URL that opens the recorded primary
 *  surface. Chat/Terminal name their tab explicitly (AgentPage validates the
 *  literal); web stays the external app link the `Open` button renders
 *  separately, and an absent primary falls back to the bare page. #581 — a
 *  non-owner admin gets no content target: the bare page only. */
function primaryTabPath(agent: AgentSummary): string {
  const base = `/agents/${agent.id}`;
  if (agent.role === 'admin') {
    return base;
  }
  if (agent.primaryInterface === 'terminal') {
    return `${base}?tab=terminal`;
  }
  if (agent.primaryInterface === 'chat') {
    return `${base}?tab=chat`;
  }
  return base;
}

function pendingBadge(agent: AgentSummary) {
  if (agent.pendingNetworkRequests === undefined || agent.pendingNetworkRequests <= 0) {
    return null;
  }
  return (
    <Badge isRead aria-label={`${agent.pendingNetworkRequests} pending network requests`}>
      {agent.pendingNetworkRequests}
    </Badge>
  );
}

function HomeCard({ agent, currentSub, onDelete }: Omit<AgentCardProps, 'variant'>) {
  const navigate = useNavigate();
  const openRef = useRef<HTMLButtonElement>(null);
  // #380 D7 — presence wins over the pod phase; without presence the pod
  // phase is the honest answer (`off` + idle stop renders Sleeping).
  const statusLabel = agent.presence ? (
    <AgentPresenceLabel
      presence={agent.presence}
      unseen={isPresenceUnseen(agent.presence, readLastViewed(currentSub)[agent.id])}
      isCompact
    />
  ) : (
    <AgentStatusLabel
      status={agent.status}
      errorCode={agent.errorCode}
      stopReason={agent.stopReason}
      isCompact
    />
  );
  // Old offering rows carry no recorded labels: the description was
  // provisioned as the role, and the harness key stands in for the name.
  const roleText = agent.offering?.role?.trim() || agent.description;
  const offeringName = agent.offering?.name?.trim() || agent.harness;
  const activity = activityText(agent);
  const webOpen =
    agent.primaryInterface === 'web' && agent.appPath != null && agent.role !== 'admin';
  return (
    <Card>
      <CardHeader>
        <Flex
          justifyContent={{ default: 'justifyContentSpaceBetween' }}
          alignItems={{ default: 'alignItemsCenter' }}
          spaceItems={{ default: 'spaceItemsSm' }}
        >
          <CardTitle>
            <Link to={`/agents/${agent.id}`}>{agent.name}</Link>
          </CardTitle>
          <AgentCardMenu agent={agent} onDelete={onDelete} />
        </Flex>
      </CardHeader>
      <CardBody>
        {roleText !== '' && <Content component={ContentVariants.p}>{roleText}</Content>}
        <Content component={ContentVariants.small}>
          From <strong>{offeringName}</strong>
        </Content>
        <Flex gap={{ default: 'gapSm' }} alignItems={{ default: 'alignItemsCenter' }}>
          {statusLabel}
          {activity !== null && <span className="pf-v6-u-text-color-disabled">{activity}</span>}
          {pendingBadge(agent)}
        </Flex>
        <Flex gap={{ default: 'gapSm' }} alignItems={{ default: 'alignItemsCenter' }}>
          {agent.role === 'shared' && (
            <Label isCompact color="blue">
              Shared with you
            </Label>
          )}
          <Content component={ContentVariants.small}>
            Owner: {ownerLabel(agent, currentSub)}
          </Content>
        </Flex>
      </CardBody>
      <CardFooter>
        <Flex gap={{ default: 'gapSm' }}>
          {webOpen ? (
            <Button
              ref={openRef}
              component="a"
              href={agent.appPath ?? undefined}
              target="_blank"
              rel="noopener noreferrer"
              variant="primary"
              size="sm"
              icon={<ExternalLinkAltIcon />}
              isAriaDisabled={agent.status !== 'running'}
              aria-label={`Open ${agent.name}`}
            >
              Open
            </Button>
          ) : (
            <Button
              component="a"
              href={primaryTabPath(agent)}
              onClick={(event) => {
                // A real anchor (middle-click/new tab work) with SPA
                // navigation on a plain click.
                event.preventDefault();
                navigate(primaryTabPath(agent));
              }}
              variant="primary"
              size="sm"
              aria-label={`Open ${agent.name}`}
            >
              Open
            </Button>
          )}
          {webOpen && agent.status !== 'running' && (
            <Tooltip triggerRef={openRef} content="Start the agent to open its app." />
          )}
        </Flex>
      </CardFooter>
    </Card>
  );
}

function DenseCard({ agent, currentSub, onDelete }: Omit<AgentCardProps, 'variant'>) {
  // #204 — one formatStateAge read per render: the guard and the body
  // share it (two calls meant two Date.now() reads per render).
  const age = agent.presence ? formatStateAge(agent.presence.lastActivityAt) : null;
  return (
    <Card isCompact>
      <CardHeader>
        <CardTitle>
          <Link to={`/agents/${agent.id}`}>{agent.name}</Link>
        </CardTitle>
      </CardHeader>
      <CardBody>
        {agent.description !== '' && (
          <Content component={ContentVariants.p}>{agent.description}</Content>
        )}
        <Flex gap={{ default: 'gapSm' }}>
          <AgentStatusLabel
            status={agent.status}
            errorCode={agent.errorCode}
            stopReason={agent.stopReason}
            isCompact
          />
          {/* #203 — live presence beside the pod phase: Working / Needs
              you / Done / Error / Idle; undefined/null = neutral "—".
              `unseen` marks a `done` report newer than this principal's
              last view (the marker clears after visiting the page). */}
          <AgentPresenceLabel
            presence={agent.presence}
            unseen={isPresenceUnseen(agent.presence, readLastViewed(currentSub)[agent.id])}
            isCompact
          />
          {/* #204 — the state's age (e.g. `Working · 4m`): the muted
              sibling of the chip; null presence (no stamp to show) and
              missing/invalid stamps render nothing. */}
          {agent.presence && age !== null && (
            <span className="pf-v6-u-text-color-disabled">
              {/* sr-only context so the bare "4m" means "state age" out of
                  visual order; the bullet stays aria-hidden. */}
              <span className="pf-v6-u-screen-reader">state age </span>
              <span aria-hidden="true">· </span>
              {age}
            </span>
          )}
          <Label isCompact variant="outline">
            {agent.harness}
          </Label>
          {pendingBadge(agent)}
          {agent.role === 'shared' && (
            <Label isCompact color="blue">
              Shared with you
            </Label>
          )}
        </Flex>
        <Content component={ContentVariants.small}>Owner: {ownerLabel(agent, currentSub)}</Content>
      </CardBody>
      <CardFooter>
        <Flex gap={{ default: 'gapSm' }}>
          <AgentLifecycleActions agent={agent} size="sm" />
          {agent.role !== 'shared' && (
            <Button
              variant="secondary"
              isDanger
              size="sm"
              icon={<TrashIcon />}
              aria-label={`Delete ${agent.name}`}
              onClick={() => onDelete(agent)}
            >
              Delete
            </Button>
          )}
        </Flex>
      </CardFooter>
    </Card>
  );
}

export function AgentCard({ agent, currentSub, onDelete, variant = 'dense' }: AgentCardProps) {
  return variant === 'home' ? (
    <HomeCard agent={agent} currentSub={currentSub} onDelete={onDelete} />
  ) : (
    <DenseCard agent={agent} currentSub={currentSub} onDelete={onDelete} />
  );
}
