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
      addNotification({
        variant: 'danger',
        title: err instanceof ApiError ? err.message : 'The quotas could not be saved.',
      });
      setReloadKey((k) => k + 1);
    } finally {
      setSaving(false);
    }
  }

  if (loadError !== undefined) {
    return (
      <Card>
        <CardTitle>Quotas</CardTitle>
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
        <CardTitle>Quotas</CardTitle>
        <CardBody>
          <Spinner aria-label="Loading quotas" />
        </CardBody>
      </Card>
    );
  }

  return (
    <Card>
      <CardTitle>Quotas</CardTitle>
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
              validated={maxAgentsValid ? 'default' : 'error'}
              onChange={(_event, value) => setMaxAgents(value)}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem variant={maxAgentsValid ? 'default' : 'error'}>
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
              validated={maxRunningValid ? 'default' : 'error'}
              onChange={(_event, value) => setMaxRunning(value)}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem variant={maxRunningValid ? 'default' : 'error'}>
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
              validated={maxKeptValid ? 'default' : 'error'}
              onChange={(_event, value) => setMaxKept(value)}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem variant={maxKeptValid ? 'default' : 'error'}>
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
              isDisabled={!dirty || !maxAgentsValid || !maxRunningValid || !maxKeptValid}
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
