/**
 * Quotas section (#94, 10.5; #143) — the Administration page's second content
 * block, under #90's harness catalog: the three DB-backed per-user limits
 * (max agents, max running agents, max kept volumes) with a Save that PUTs
 * the changed values. PatternFly 6 only (`pf-v6-` classes, `--pf-t--`
 * tokens — ADR-013); the backend's `requireAdmin` is the gate, this form is
 * the surface. `0` means "no limit" for all three fields (the `AgentLimits`
 * semantics).
 */
import {
  isValidQuotaValue,
  QUOTAS_MAX_VALUE,
  type QuotasSettings,
  type QuotasUsage,
} from '@agents-jukebox/shared';
import {
  ActionGroup,
  Alert,
  Button,
  Card,
  CardBody,
  CardTitle,
  Form,
  FormGroup,
  FormHelperText,
  HelperText,
  HelperTextItem,
  Spinner,
  TextInput,
} from '@patternfly/react-core';
import { useEffect, useState } from 'react';
import { useNotifications } from '../contexts/NotificationContext';
import { getQuotas, updateQuotas } from '../lib/agentApi';
import { ApiError } from '../lib/api';

const LIMIT_HELPER = '0 means no limit.';

/** #189 — the admin never sees a raw validator string: the save's failure
 *  copy is ours (the server detail names fields and bounds, not a remedy). */
const QUOTA_SAVE_FAILED = 'The quotas could not be saved. Check the values and try again.';

/** A non-negative integer as typed within the shared bound (review r1 low:
 *  the same `isValidQuotaValue` the backend enforces, so `10001` is refused
 *  in the form rather than only by the 400 toast); `''` is invalid. */
function parseQuotaInput(value: string): number | undefined {
  // The digit shape first: `Number('')` is 0 and `Number('1e3')` is 1000 —
  // neither is what the field shows, so a cleared or exponent form field must
  // stay invalid rather than silently saving 0/1000.
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  return isValidQuotaValue(parsed) ? parsed : undefined;
}

export function QuotasSection() {
  const { addNotification } = useNotifications();
  const [usage, setUsage] = useState<QuotasUsage | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [maxAgents, setMaxAgents] = useState('');
  const [maxRunning, setMaxRunning] = useState('');
  const [maxKept, setMaxKept] = useState('');
  const [saving, setSaving] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    setLoadError(undefined);
    getQuotas()
      .then((next) => {
        if (cancelled) return;
        setUsage(next);
        setMaxAgents(String(next.maxAgentsPerUser));
        setMaxRunning(String(next.maxRunningAgentsPerUser));
        setMaxKept(String(next.maxKeptVolumesPerUser));
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadError(err instanceof ApiError ? err.message : 'The quotas could not be loaded.');
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const maxAgentsValid = parseQuotaInput(maxAgents) !== undefined;
  const maxRunningValid = parseQuotaInput(maxRunning) !== undefined;
  const maxKeptValid = parseQuotaInput(maxKept) !== undefined;
  const dirty =
    usage !== undefined &&
    (maxAgents !== String(usage.maxAgentsPerUser) ||
      maxRunning !== String(usage.maxRunningAgentsPerUser) ||
      maxKept !== String(usage.maxKeptVolumesPerUser));

  async function save(): Promise<void> {
    if (usage === undefined || !maxAgentsValid || !maxRunningValid || !maxKeptValid || !dirty) {
      return;
    }
    // Only the changed fields: the backend's upsert keeps the stored value
    // for an absent one (the partial-patch contract).
    const patch: {
      maxAgentsPerUser?: number;
      maxRunningAgentsPerUser?: number;
      maxKeptVolumesPerUser?: number;
    } = {};
    const nextAgents = parseQuotaInput(maxAgents);
    const nextRunning = parseQuotaInput(maxRunning);
    const nextKept = parseQuotaInput(maxKept);
    if (nextAgents === undefined || nextRunning === undefined || nextKept === undefined) {
      return;
    }
    if (nextAgents !== usage.maxAgentsPerUser) {
      patch.maxAgentsPerUser = nextAgents;
    }
    if (nextRunning !== usage.maxRunningAgentsPerUser) {
      patch.maxRunningAgentsPerUser = nextRunning;
    }
    if (nextKept !== usage.maxKeptVolumesPerUser) {
      patch.maxKeptVolumesPerUser = nextKept;
    }
    setSaving(true);
    try {
      const saved: QuotasSettings = await updateQuotas(patch);
      setUsage((prev) => (prev === undefined ? prev : { ...prev, ...saved }));
      setMaxAgents(String(saved.maxAgentsPerUser));
      setMaxRunning(String(saved.maxRunningAgentsPerUser));
      setMaxKept(String(saved.maxKeptVolumesPerUser));
      addNotification({ variant: 'success', title: 'Quotas saved' });
    } catch (err) {
      // #189 (Decision 2026-11-26) — a failed save keeps the draft: bumping
      // `reloadKey` here re-seeded the inputs from the server and threw away
      // what the admin had typed. The toast carries the fixed sentence, not
      // `err.message`; the code stays available to the console (never silent).
      console.warn('quota save failed', err instanceof ApiError ? err.code : 'unexpected');
      addNotification({ variant: 'danger', title: QUOTA_SAVE_FAILED });
    } finally {
      setSaving(false);
    }
  }

  if (loadError !== undefined) {
    return (
      <Card>
        <CardTitle component="h3">Quotas</CardTitle>
        <CardBody>
          <Alert variant="danger" isInline isLiveRegion title="Could not load the quotas">
            {loadError}
          </Alert>
        </CardBody>
        <CardBody>
          <Button variant="secondary" onClick={() => setReloadKey((k) => k + 1)}>
            Retry
          </Button>
        </CardBody>
      </Card>
    );
  }

  if (usage === undefined) {
    return (
      <Card>
        <CardTitle component="h3">Quotas</CardTitle>
        <CardBody>
          <Spinner aria-label="Loading quotas" />
        </CardBody>
      </Card>
    );
  }

  return (
    <Card>
      <CardTitle component="h3">Quotas</CardTitle>
      <CardBody>
        <Form
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <FormGroup label="Maximum agents per user" fieldId="quota-max-agents">
            <TextInput
              id="quota-max-agents"
              type="number"
              min={0}
              value={maxAgents}
              aria-describedby="quota-max-agents-helper"
              validated={maxAgentsValid ? 'default' : 'error'}
              onChange={(_event, value) => setMaxAgents(value)}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="quota-max-agents-helper"
                  variant={maxAgentsValid ? 'default' : 'error'}
                >
                  {maxAgentsValid
                    ? LIMIT_HELPER
                    : `Enter a whole number from 0 to ${QUOTAS_MAX_VALUE} (0 means no limit).`}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Maximum running agents per user" fieldId="quota-max-running">
            <TextInput
              id="quota-max-running"
              type="number"
              min={0}
              value={maxRunning}
              aria-describedby="quota-max-running-helper"
              validated={maxRunningValid ? 'default' : 'error'}
              onChange={(_event, value) => setMaxRunning(value)}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="quota-max-running-helper"
                  variant={maxRunningValid ? 'default' : 'error'}
                >
                  {maxRunningValid
                    ? LIMIT_HELPER
                    : `Enter a whole number from 0 to ${QUOTAS_MAX_VALUE} (0 means no limit).`}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Maximum kept volumes per user" fieldId="quota-max-kept-volumes">
            <TextInput
              id="quota-max-kept-volumes"
              type="number"
              min={0}
              value={maxKept}
              aria-describedby="quota-max-kept-volumes-helper"
              validated={maxKeptValid ? 'default' : 'error'}
              onChange={(_event, value) => setMaxKept(value)}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="quota-max-kept-volumes-helper"
                  variant={maxKeptValid ? 'default' : 'error'}
                >
                  {maxKeptValid
                    ? LIMIT_HELPER
                    : `Enter a whole number from 0 to ${QUOTAS_MAX_VALUE} (0 means no limit).`}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <ActionGroup>
            <Button
              type="submit"
              variant="primary"
              isDisabled={!dirty || saving || !maxAgentsValid || !maxRunningValid || !maxKeptValid}
              isLoading={saving}
            >
              Save
            </Button>
          </ActionGroup>
        </Form>
      </CardBody>
    </Card>
  );
}
