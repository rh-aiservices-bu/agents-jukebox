/**
 * Agent card (#82) — one card per agent in the `/agents` `Gallery`.
 * Exemplar: sardeenz `components/ModelCardCompact.tsx`.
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
} from '@patternfly/react-core';
import TrashIcon from '@patternfly/react-icons/dist/esm/icons/trash-icon';
import { Link } from 'react-router';
import { isPresenceUnseen, readLastViewed } from '../lib/presenceSeen';
import { formatStateAge } from '../lib/stateAge';
import { AgentLifecycleActions } from './AgentLifecycleActions';
import { AgentPresenceLabel } from './AgentPresenceLabel';
import { AgentStatusLabel } from './AgentStatusLabel';

export interface AgentCardProps {
  agent: AgentSummary;
  currentSub: string | undefined;
  onDelete: (agent: AgentSummary) => void;
}

export function AgentCard({ agent, currentSub, onDelete }: AgentCardProps) {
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
          {/* #111 — pending network-request badge: present only when the
              backend's counts dep answered for this agent (absent/0 = no
              badge); the aria-label carries the count for screen readers. */}
          {agent.pendingNetworkRequests !== undefined && agent.pendingNetworkRequests > 0 && (
            <Badge isRead aria-label={`${agent.pendingNetworkRequests} pending network requests`}>
              {agent.pendingNetworkRequests}
            </Badge>
          )}
          {agent.role === 'shared' && (
            <Label isCompact color="blue">
              Shared with you
            </Label>
          )}
        </Flex>
        <Content component={ContentVariants.small}>
          Owner: {agent.ownerSub === currentSub ? 'you' : agent.ownerSub}
        </Content>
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
