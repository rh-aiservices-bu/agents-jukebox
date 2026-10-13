/**
 * Sandbox detail (#28) — the Status/Logs/Terminal drill-down for one row.
 * Mounted by `SandboxPanel` (no router library — the open detail is
 * component state there). Status fetches `GET /api/sandboxes/<name>`;
 * Logs fetches `GET /api/sandboxes/<name>/logs` on first tab entry;
 * Terminal mounts #27's `Terminal` with the same wsUrl the `/terminal/:name`
 * host route in `App.tsx` computes (ws proxy unchanged).
 */
import {
  Alert,
  DescriptionList,
  DescriptionListDescription,
  DescriptionListTerm,
  EmptyState,
  Label,
  Spinner,
  Tab,
  TabTitleText,
  Tabs,
} from '@patternfly/react-core';
import { useCallback, useEffect, useState } from 'react';

import {
  type LogLine,
  phaseBadge,
  type SandboxDetail as DetailShape,
} from '../lib/sandboxStore';
import { Terminal } from '../term/Terminal';

export interface SandboxDetailProps {
  name: string;
  onClose: () => void;
}

export function SandboxDetail({ name, onClose }: SandboxDetailProps) {
  const [active, setActive] = useState<string>('status');

  return (
    <section aria-label={`Sandbox ${name} detail`} style={{ marginTop: '1rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <h3>{name}</h3>
        <button type="button" onClick={onClose}>
          Close
        </button>
      </div>
      <Tabs activeKey={active} mountOnEnter onSelect={(_e, key) => setActive(String(key))}>
        <Tab eventKey="status" title={<TabTitleText>Status</TabTitleText>}>
          <StatusTab name={name} />
        </Tab>
        <Tab eventKey="logs" title={<TabTitleText>Logs</TabTitleText>}>
          <LogsTab name={name} active={active === 'logs'} />
        </Tab>
        <Tab eventKey="terminal" title={<TabTitleText>Terminal</TabTitleText>}>
          <TerminalTab name={name} />
        </Tab>
      </Tabs>
    </section>
  );
}

function StatusTab({ name }: { name: string }) {
  const [detail, setDetail] = useState<DetailShape | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const res = await fetch(`/api/sandboxes/${name}`);
        if (res.status === 404) {
          if (!cancelled) {
            setNotFound(true);
          }
          return;
        }
        if (!res.ok) {
          if (!cancelled) {
            setError(`failed to load the sandbox (HTTP ${res.status})`);
          }
          return;
        }
        const body = (await res.json()) as DetailShape;
        if (!cancelled) {
          setDetail(body);
        }
      } catch {
        if (!cancelled) {
          setError('failed to load the sandbox');
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [name]);

  if (notFound) {
    return <EmptyState titleText="sandbox not found" titleHeadingLevel="h4" />;
  }
  if (error !== null) {
    return <Alert variant="danger" isInline title={error} />;
  }
  if (detail === null) {
    return (
      <div style={{ padding: '1rem' }}>
        <Spinner aria-label="Loading detail" />
      </div>
    );
  }
  const serviceUrls = Object.entries(detail.serviceUrls);
  return (
    <DescriptionList>
      <DescriptionListTerm>
        <Label color={phaseBadge(detail.phase).color} isCompact>
          {detail.phase}
        </Label>
      </DescriptionListTerm>
      <DescriptionListDescription>
        {detail.exitCode !== undefined ? `exit code ${detail.exitCode}` : ''}
        {detail.restartCount > 0 ? ` · restarts ${detail.restartCount}` : ''}
      </DescriptionListDescription>
      <DescriptionListTerm>
        <Label color="grey" isCompact>
          template
        </Label>
      </DescriptionListTerm>
      <DescriptionListDescription>
        {detail.createdFromWorkloadTemplate !== undefined
          ? detail.createdFromWorkloadTemplate.name
          : '—'}
      </DescriptionListDescription>
      <DescriptionListTerm>
        <Label color="grey" isCompact>
          service URLs
        </Label>
      </DescriptionListTerm>
      <DescriptionListDescription>
        {serviceUrls.length === 0 ? (
          '—'
        ) : (
          serviceUrls.map(([k, v]) => (
            <div key={k}>
              {k}: {v}
            </div>
          ))
        )}
      </DescriptionListDescription>
      {detail.nextRestartAtMs !== undefined && (
        <DescriptionListTerm>
          <Label color="grey" isCompact>
            next restart
          </Label>
        </DescriptionListTerm>
      )}
      {detail.nextRestartAtMs !== undefined && (
        <DescriptionListDescription>
          {new Date(detail.nextRestartAtMs).toISOString()}
        </DescriptionListDescription>
      )}
      {detail.mainProcessStartedAtMs !== undefined && (
        <DescriptionListTerm>
          <Label color="grey" isCompact>
            process started
          </Label>
        </DescriptionListTerm>
      )}
      {detail.mainProcessStartedAtMs !== undefined && (
        <DescriptionListDescription>
          {new Date(detail.mainProcessStartedAtMs).toISOString()}
        </DescriptionListDescription>
      )}
    </DescriptionList>
  );
}

function LogsTab({ name, active }: { name: string; active: boolean }) {
  const [lines, setLines] = useState<LogLine[] | null>(null);
  const [bufferTotal, setBufferTotal] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Fetch on first tab entry (the tab panel stays mounted but hidden).
  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch(`/api/sandboxes/${name}/logs`);
      if (!res.ok) {
        setError(`failed to load logs (HTTP ${res.status})`);
        return;
      }
      const body = (await res.json()) as { lines: LogLine[]; bufferTotal: number };
      setLines(body.lines);
      setBufferTotal(body.bufferTotal);
    } catch {
      setError('failed to load logs');
    }
  }, [name]);

  useEffect(() => {
    if (active && lines === null && error === null) {
      void load();
    }
  }, [active, lines, error, load]);

  if (error !== null) {
    return <Alert variant="danger" isInline title={error} />;
  }
  if (lines === null || bufferTotal === null) {
    return (
      <div style={{ padding: '1rem' }}>
        <Spinner aria-label="Loading logs" />
      </div>
    );
  }
  return (
    <div>
      <pre
        style={{
          maxHeight: '24rem',
          overflow: 'auto',
          background: 'var(--pf-v6-global--BackgroundColor--background-200, #151515)',
          color: 'var(--pf-v6-global--TextColor--regular, #f0f0f0)',
          padding: '0.75rem',
          fontSize: '0.8rem',
        }}
      >
        {lines.map((l, i) => (
          // Log lines carry no stable id — a composite of the index prefix
          // (noArrayIndexKey) plus the line's own fields is the key.
          <div key={`${i}:${l.eventTime ?? ''}:${l.target}:${l.message}`}>
            {l.eventTime !== undefined ? `${l.eventTime} ` : ''}
            {l.level} {l.target} {l.message}
          </div>
        ))}
      </pre>
      <p>showing {lines.length} of {bufferTotal} buffered lines</p>
    </div>
  );
}

function TerminalTab({ name }: { name: string }) {
  const wsProtocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
  const wsUrl = `${wsProtocol}://${window.location.host}/term/${name}`;
  return (
    <div style={{ height: '32rem' }}>
      <Terminal sandboxName={name} wsUrl={wsUrl} />
    </div>
  );
}
