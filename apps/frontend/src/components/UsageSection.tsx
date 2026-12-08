/**
 * Usage (#388, M28 28.3) — the Administration page's metering panel: the
 * administrator's rollup read (`GET /api/admin/usage`) over a date range and
 * a grouping, a totals line, a DataList body (the KeptVolumesSection shape;
 * no react-table dependency — the audit's "table" is this list) and a
 * client-side CSV download. Counts only: no prompt, answer, tool or file
 * content ever reaches this panel (invariant 9). PatternFly 6 only
 * (`pf-v6-` classes, `--pf-t--` tokens — ADR-013); the backend's
 * `requireAdmin` is the gate, this panel is the surface.
 */
import {
  defaultUsageRange,
  USAGE_GROUP_BYS,
  type UsageGroupBy,
  type UsageResponse,
  type UsageRow,
} from '@agents-jukebox/shared';
import {
  Alert,
  Bullseye,
  Button,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  Content,
  ContentVariants,
  DataList,
  DataListCell,
  DataListItem,
  DataListItemCells,
  DataListItemRow,
  Flex,
  FlexItem,
  FormSelect,
  FormSelectOption,
  Spinner,
  TextInput,
} from '@patternfly/react-core';
import { useEffect, useState } from 'react';
import { getAdminUsage } from '../lib/adminApi';
import { ApiError } from '../lib/api';

const GROUP_LABELS: Record<UsageGroupBy, string> = {
  user: 'User',
  agent: 'Agent',
  harness: 'Harness',
  model: 'Model',
  day: 'Day',
};

const CSV_HEADER = 'day,key,model,source,inputTokens,outputTokens,totalTokens,turns';

/** RFC-4180 cell: quoted when it carries a comma, a quote or a newline. A
 *  cell that starts with a spreadsheet formula prefix (`=`, `+`, `-`, `@`, a
 *  tab or a CR) gets one leading quote, so a downloaded report cannot execute
 *  a formula (CSV injection) on the administrator's workstation. */
function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function usageCsv(rows: readonly UsageRow[]): string {
  const lines = [CSV_HEADER];
  for (const row of rows) {
    lines.push(
      [
        row.day ?? '',
        row.key,
        row.model ?? '',
        row.source,
        String(row.inputTokens),
        String(row.outputTokens),
        String(row.totalTokens),
        String(row.turns),
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

function downloadCsv(data: UsageResponse): void {
  const blob = new Blob([usageCsv(data.rows)], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `usage-${data.from}-${data.to}.csv`;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function UsageSection() {
  const initial = defaultUsageRange();
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [groupBy, setGroupBy] = useState<UsageGroupBy>('day');
  const [data, setData] = useState<UsageResponse | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [reloadKey, setReloadKey] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    setLoadError(undefined);
    const load = async (): Promise<void> => {
      try {
        const next = await getAdminUsage({ from, to, groupBy });
        if (!cancelled) {
          setData(next);
        }
      } catch (err) {
        if (!cancelled) {
          // No stale rows behind an error: the numbers shown must be the
          // ones the server just returned, never a previous range's.
          setData(undefined);
          setLoadError(err instanceof ApiError ? err.message : 'The usage could not be loaded.');
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [from, to, groupBy, reloadKey]);

  const hasProxyRows = data?.rows.some((row) => row.source === 'maas-proxy') ?? false;

  return (
    <Card aria-label="Usage">
      <CardHeader>
        <CardTitle>Usage</CardTitle>
      </CardHeader>
      <CardBody>
        <Flex
          spaceItems={{ default: 'spaceItemsMd' }}
          alignItems={{ default: 'alignItemsFlexEnd' }}
          flexWrap={{ default: 'wrap' }}
        >
          <FlexItem>
            <TextInput
              aria-label="From date"
              type="date"
              value={from}
              onChange={(_event, value) => setFrom(value)}
            />
          </FlexItem>
          <FlexItem>
            <TextInput
              aria-label="To date"
              type="date"
              value={to}
              onChange={(_event, value) => setTo(value)}
            />
          </FlexItem>
          <FlexItem>
            <FormSelect
              aria-label="Group usage by"
              value={groupBy}
              onChange={(_event, value) => setGroupBy(value as UsageGroupBy)}
            >
              {USAGE_GROUP_BYS.map((key) => (
                <FormSelectOption key={key} value={key} label={GROUP_LABELS[key]} />
              ))}
            </FormSelect>
          </FlexItem>
          <FlexItem>
            <Button
              variant="secondary"
              isDisabled={data === undefined || data.rows.length === 0}
              onClick={() => {
                if (data !== undefined) {
                  downloadCsv(data);
                }
              }}
            >
              Download CSV
            </Button>
          </FlexItem>
        </Flex>
        <Content component={ContentVariants.p}>
          Range {from} to {to}
        </Content>
        {loadError !== undefined ? (
          <Alert
            variant="danger"
            isInline
            isLiveRegion
            title="Could not load the usage"
            actionLinks={
              <Button variant="link" onClick={() => setReloadKey((key) => key + 1)}>
                Retry
              </Button>
            }
          >
            {loadError}
          </Alert>
        ) : data === undefined ? (
          <Bullseye>
            <Spinner aria-label="Loading usage" />
          </Bullseye>
        ) : (
          <>
            <Content component={ContentVariants.p}>
              Input {data.totals.inputTokens} · Output {data.totals.outputTokens} · Total{' '}
              {data.totals.totalTokens} · Turns {data.totals.turns}
            </Content>
            {hasProxyRows && (
              <Alert variant="info" isInline title="MaaS proxy (unattributed)">
                Counts the proxy carried for harnesses that report no usage; they are not attributed
                to an agent.
              </Alert>
            )}
            {data.rows.length === 0 ? (
              <Content component={ContentVariants.small}>No usage in this range.</Content>
            ) : (
              <DataList aria-label="Usage">
                {data.rows.map((row, index) => {
                  const keyId = `usage-${index}-key`;
                  // The rollup row tuple is unique per grouping: (day, key,
                  // model, source). No index in the React key.
                  const rowKey = `${row.day ?? ''}\u0000${row.key}\u0000${row.model ?? ''}\u0000${row.source}`;
                  return (
                    <DataListItem key={rowKey} aria-labelledby={keyId}>
                      <DataListItemRow>
                        <DataListItemCells
                          dataListCells={[
                            <DataListCell key="key" id={keyId}>
                              <Content component={ContentVariants.small}>{row.day ?? ''}</Content>
                              {row.key}
                              {row.model !== undefined && (
                                <Content component={ContentVariants.small}>
                                  model: {row.model}
                                </Content>
                              )}
                            </DataListCell>,
                            <DataListCell key="source">
                              {row.source === 'maas-proxy' ? 'MaaS proxy' : 'Session'}
                            </DataListCell>,
                            <DataListCell key="input">Input {row.inputTokens}</DataListCell>,
                            <DataListCell key="output">Output {row.outputTokens}</DataListCell>,
                            <DataListCell key="total">Total {row.totalTokens}</DataListCell>,
                            <DataListCell key="turns">Turns {row.turns}</DataListCell>,
                          ]}
                        />
                      </DataListItemRow>
                    </DataListItem>
                  );
                })}
              </DataList>
            )}
          </>
        )}
      </CardBody>
    </Card>
  );
}
