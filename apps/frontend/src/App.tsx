import {
  Alert,
  Button,
  Form,
  FormGroup,
  Page,
  PageSection,
  Select,
  SelectOption,
  Title,
  TextInput,
} from '@patternfly/react-core';
import { useEffect, useState } from 'react';

import { SandboxPanel } from './components/SandboxPanel';
import { Terminal } from './term/Terminal';

const TERMINAL_ROUTE_PATTERN = /^\/terminal\/([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)$/;
const TERMINAL_NAME_MAX_LENGTH = 63;

// Mirror of the backend's five fixed harnesses — `apps/frontend` has no
// `@agents-jukebox/shared` dependency (package.json), so they are declared here.
const HARNESSES = ['ccbox', 'ocbox', 'qcbox', 'cxbox', 'ompbox'] as const;
type Harness = (typeof HARNESSES)[number];

// Mirror of `RepoSummary` in `packages/shared` — same reason, no shared import.
interface RepoSummary {
  name: string;
  path: string;
  defaultBranch?: string;
}

// 202 body of `POST /api/sandboxes/launch` (see `apps/backend/src/launch/launch.ts`).
interface LaunchResponse {
  name: string;
  repo: string;
  harness: string;
  sandboxName: string;
  requestId: string;
}

export function App() {
  const name = window.location.pathname.match(TERMINAL_ROUTE_PATTERN)?.[1];
  // The `/terminal/<name>` host route is computed BEFORE any hook (the rules
  // of hooks forbid the early return above the useState/useEffect calls);
  // the rendered terminal is byte-for-byte what the M2 wave-2 route returned.
  const terminalName =
    name !== undefined && name.length <= TERMINAL_NAME_MAX_LENGTH ? name : undefined;
  const [repos, setRepos] = useState<RepoSummary[]>([]);
  const [repoError, setRepoError] = useState<string | null>(null);
  const [harness, setHarness] = useState<Harness>('ccbox');
  const [repo, setRepo] = useState('');
  const [command, setCommand] = useState('');
  const [launching, setLaunching] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [highlightName, setHighlightName] = useState<string | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const res = await fetch('/api/repos');
        if (!res.ok) {
          if (!cancelled) {
            setRepoError(`failed to load repos (HTTP ${res.status})`);
          }
          return;
        }
        // `GET /api/repos` returns the bare `RepoSummary[]` array (M1 shape,
        // #32 leaves it un-unified) — no D5 envelope to parse.
        const body = (await res.json()) as RepoSummary[];
        if (!cancelled) {
          setRepos(body);
        }
      } catch {
        if (!cancelled) {
          setRepoError('failed to load repos');
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  if (terminalName !== undefined) {
    const wsProtocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const wsUrl = `${wsProtocol}://${window.location.host}/term/${terminalName}`;
    return <Terminal sandboxName={terminalName} wsUrl={wsUrl} />;
  }
  const launch = async (): Promise<void> => {
    setLaunching(true);
    setLaunchError(null);
    try {
      const commandTokens = command.split(/\s+/).filter((t) => t.length > 0);
      const body: Record<string, unknown> = { repo, harness };
      if (commandTokens.length > 0) {
        body.command = commandTokens;
      }
      const res = await fetch('/api/sandboxes/launch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.status === 202) {
        const launched = (await res.json()) as LaunchResponse;
        setHighlightName(launched.sandboxName);
        return;
      }
      let message = `launch failed (HTTP ${res.status})`;
      try {
        // The launch route uses the D5 `{ error: { code, message } }` shape;
        // the string arm guards the (pre-D5) fallback.
        const errBody = (await res.json()) as { error?: { message?: string } | string };
        if (typeof errBody.error === 'string') {
          message = errBody.error;
        } else if (
          errBody.error !== undefined &&
          typeof errBody.error === 'object' &&
          typeof errBody.error.message === 'string'
        ) {
          message = errBody.error.message;
        }
      } catch {
        // non-JSON error body — keep the fixed message
      }
      setLaunchError(message);
    } catch {
      setLaunchError('launch failed');
    } finally {
      setLaunching(false);
    }
  };

  return (
    <Page>
      <PageSection>
        <Title headingLevel="h1">agents-jukebox</Title>
      </PageSection>
      <PageSection>
        <Title headingLevel="h2">Launch</Title>
        <Form
          isWidthLimited
          onSubmit={(e) => {
            e.preventDefault();
            void launch();
          }}
        >
          <FormGroup label="Harness" isRequired>
            <Select
              aria-label="harness"
              onSelect={(_e, value) => setHarness((value as Harness) ?? 'ccbox')}
              selected={harness}
              toggle={(toggleRef) => (
                <Button ref={toggleRef} variant="plain" aria-label="harness">
                  {harness}
                </Button>
              )}
            >
              {HARNESSES.map((h) => (
                <SelectOption key={h} value={h} />
              ))}
            </Select>
          </FormGroup>
          <FormGroup label="Repo" isRequired>
            <TextInput
              aria-label="repo"
              isDisabled={repoError !== null || repos.length === 0}
              id="launch-repo"
              type="text"
              value={repo}
              onChange={(_e, value) => setRepo(value)}
            />
            {repoError !== null && <p role="alert">{repoError}</p>}
          </FormGroup>
          {repos.length > 0 && (
            <FormGroup label="Available repos">
              <span>{repos.map((r) => r.name).join(', ')}</span>
            </FormGroup>
          )}
          <FormGroup label="Command (optional)">
            <TextInput
              aria-label="command"
              id="launch-command"
              placeholder="one arg per whitespace token"
              type="text"
              value={command}
              onChange={(_e, value) => setCommand(value)}
            />
          </FormGroup>
          {launchError !== null && (
            <Alert isInline title={launchError} variant="danger" />
          )}
          <FormGroup>
            <Button
              isDisabled={launching || repo.trim().length === 0}
              type="submit"
              variant="primary"
            >
              {launching ? 'Launching…' : 'Launch'}
            </Button>
          </FormGroup>
        </Form>
      </PageSection>
      <PageSection>
        <SandboxPanel highlightName={highlightName} />
      </PageSection>
    </Page>
  );
}
