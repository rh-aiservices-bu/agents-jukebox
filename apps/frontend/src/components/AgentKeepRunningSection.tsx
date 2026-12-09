/**
 * Keep-running switch (#374, M26 26.3) — the first card of the agent's
 * Configuration tab: the owner's bounded suspension of the idle stop. Owner /
 * admin only (presentation; the backend's `requireOwner` and the admin cap
 * are the gate, D12). Shared users see a read-only line.
 *
 * The cap comes from `GET /api/quotas`; `0` means an administrator forbade
 * the switch. A positive value is clamped server-side, and the reply's
 * `keepRunningUntil` is the expiry this card renders. The idle sweep publishes
 * the warning deadline within 30 s, so the page's `Sleeps at …` alert may lag
 * one poll — the switch's own response is authoritative for the expiry.
 */

import {
  getQuotas,
  mapLifecycleError,
  putKeepRunning,
} from '@agents-jukebox/client-logic/agentApi';
import { ApiError } from '@agents-jukebox/client-logic/api';
import type { AgentDetail } from '@agents-jukebox/shared';
import {
  Alert,
  Card,
  CardBody,
  CardTitle,
  Flex,
  FormGroup,
  FormHelperText,
  HelperText,
  HelperTextItem,
  MenuToggle,
  Select,
  SelectList,
  SelectOption,
  Spinner,
  Switch,
} from '@patternfly/react-core';
import { type ReactNode, useEffect, useState } from 'react';
import { useNotifications } from '../contexts/NotificationContext';

/** 1 h / 4 h / 8 h plus the admin cap itself; only values ≤ the cap, deduped
 *  and ascending. A cap below an hour yields the cap alone. */
function optionMinutes(cap: number): number[] {
  const values = new Set<number>([cap, 60, 240, 480].filter((m) => m <= cap && m > 0));
  return [...values].sort((a, b) => a - b);
}

function formatOption(minutes: number): string {
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? '1 hour' : `${hours} hours`;
  }
  return `${minutes} minutes`;
}

function formatUntil(iso: string): string {
  return new Date(iso).toLocaleString();
}

export interface AgentKeepRunningSectionProps {
  agent: AgentDetail;
  /** Owner/admin: the backend refuses a shared user's write. */
  canManage: boolean;
  onChanged: (keepRunningUntil: string | null) => void;
}

export function AgentKeepRunningSection({
  agent,
  canManage,
  onChanged,
}: AgentKeepRunningSectionProps) {
  const { addNotification } = useNotifications();
  const [cap, setCap] = useState<number | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [selected, setSelected] = useState<number>(60);
  const [isSelectOpen, setIsSelectOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  // The switch's own reply is authoritative until the page's poll refreshes
  // the agent prop (≤ 30 s for the warning deadline, 500 ms for the list).
  const [savedUntil, setSavedUntil] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    getQuotas()
      .then((usage) => {
        if (cancelled) return;
        setCap(usage.maxKeepRunningMinutes);
        const options = optionMinutes(usage.maxKeepRunningMinutes);
        if (options.length > 0) {
          setSelected((prev) => (options.includes(prev) ? prev : (options[0] as number)));
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadError(err instanceof ApiError ? err.message : 'The quotas could not be loaded.');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function save(minutes: number): Promise<void> {
    setSaving(true);
    try {
      const reply = await putKeepRunning(agent.id, minutes);
      setSavedUntil(reply.keepRunningUntil);
      onChanged(reply.keepRunningUntil);
      addNotification({
        variant: 'success',
        title:
          reply.keepRunningUntil === null
            ? 'The agent will sleep when it is idle'
            : `The agent will keep running until ${formatUntil(reply.keepRunningUntil)}`,
      });
    } catch (err) {
      addNotification({
        variant: 'danger',
        title:
          err instanceof ApiError && err.code === 'keep_running_forbidden'
            ? 'An administrator has forbidden the keep-running switch.'
            : mapLifecycleError(err),
      });
    } finally {
      setSaving(false);
    }
  }

  const until = savedUntil !== undefined ? savedUntil : (agent.keepRunningUntil ?? null);
  const active = until !== null && new Date(until).getTime() > Date.now();

  let body: ReactNode;
  if (loadError !== undefined) {
    body = (
      <Alert variant="danger" isInline isLiveRegion title="Could not load the keep-running cap">
        {loadError}
      </Alert>
    );
  } else if (cap === undefined) {
    body = <Spinner aria-label="Loading the keep-running cap" size="md" />;
  } else if (!canManage) {
    body = (
      <HelperText>
        <HelperTextItem>
          {active && until !== null
            ? `The owner has kept this agent running until ${formatUntil(until)}.`
            : 'The agent sleeps when it is idle.'}
        </HelperTextItem>
      </HelperText>
    );
  } else if (cap === 0) {
    body = (
      <FormGroup label="Keep running" fieldId="agent-keep-running">
        <Switch
          id="agent-keep-running"
          label="Keep running"
          isChecked={false}
          isDisabled
          onChange={() => undefined}
        />
        <FormHelperText>
          <HelperText>
            <HelperTextItem>Disabled by your administrator.</HelperTextItem>
          </HelperText>
        </FormHelperText>
      </FormGroup>
    );
  } else {
    const options = optionMinutes(cap);
    body = (
      <FormGroup label="Keep running" fieldId="agent-keep-running">
        <Flex gap={{ default: 'gapMd' }} alignItems={{ default: 'alignItemsCenter' }}>
          <Switch
            id="agent-keep-running"
            label="Keep running"
            isChecked={active}
            isDisabled={saving}
            onChange={(_event, checked) => void save(checked ? selected : 0)}
          />
          <Select
            isOpen={isSelectOpen}
            selected={selected}
            onSelect={(_e, value) => {
              setIsSelectOpen(false);
              setSelected(value as number);
            }}
            onOpenChange={setIsSelectOpen}
            shouldFocusToggleOnSelect
            popperProps={{ appendTo: 'inline' }}
            toggle={(ref) => (
              <MenuToggle
                ref={ref}
                id="agent-keep-running-duration"
                isExpanded={isSelectOpen}
                isDisabled={saving}
                onClick={() => setIsSelectOpen((open) => !open)}
              >
                {formatOption(selected)}
              </MenuToggle>
            )}
          >
            <SelectList aria-label="Keep-running durations">
              {options.map((minutes) => (
                <SelectOption key={minutes} value={minutes}>
                  {formatOption(minutes)}
                </SelectOption>
              ))}
            </SelectList>
          </Select>
        </Flex>
        <FormHelperText>
          <HelperText>
            <HelperTextItem>
              {active && until !== null
                ? `Kept running until ${formatUntil(until)}.`
                : `Pauses the idle stop for ${formatOption(selected)}, up to the administrator's ${formatOption(cap)} cap.`}
            </HelperTextItem>
          </HelperText>
        </FormHelperText>
      </FormGroup>
    );
  }

  return (
    <Card>
      <CardTitle component="h3">Sleep schedule</CardTitle>
      <CardBody>
        {body}
        {canManage && cap !== undefined && cap > 0 && (
          <HelperText>
            <HelperTextItem>
              When idle, the agent sleeps and its files stay. A message wakes it.
            </HelperTextItem>
          </HelperText>
        )}
      </CardBody>
    </Card>
  );
}
