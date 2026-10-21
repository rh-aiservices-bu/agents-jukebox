import {
  Alert,
  Button,
  Form,
  FormGroup,
  MenuToggle,
  type MenuToggleElement,
  PageSection,
  Select,
  SelectOption,
  TextInput,
  Title,
} from '@patternfly/react-core';
import { type RefObject, useEffect, useState } from 'react';
import { ConsoleShell } from './components/ConsoleShell';
import { SandboxPanel } from './components/SandboxPanel';
import { refresh, useSandboxes } from './lib/sandboxStore';
import { HARNESSES, type Harness, workersOnRepo } from './lib/workers';
import { Terminal } from './term/Terminal';

const TERMINAL_ROUTE_PATTERN = /^\/terminal\/([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)$/;
const TERMINAL_NAME_MAX_LENGTH = 63;

// Frontend-local editor union (frontend mirrors rule — no `packages/shared`
// export, same reason as `HARNESSES` (lib/workers)). ADR-005 v1 scope: `--editor
// vscode|cursor`.
const EDITORS = ['vscode', 'cursor'] as const;
type EditorChoice = (typeof EDITORS)[number];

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
  const [harnessOpen, setHarnessOpen] = useState(false);
  const [repo, setRepo] = useState('');
  const [command, setCommand] = useState('');
  const [editor, setEditor] = useState<EditorChoice | ''>('');
  const [editorOpen, setEditorOpen] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [highlightName, setHighlightName] = useState<string | undefined>(undefined);
  // Client-side view switch (no router lib — ADR-005): above the early
  // return, same rules-of-hooks constraint as the states above it.
  const [activeItem, setActiveItem] = useState<'launch' | 'sandboxes'>('launch');
  // The sandbox store is subscribed HERE, above the /terminal/<name> early
  // return (the rules of hooks — the same constraint the comment at :49-51
  // documents for terminalName); the warning derives from the polled rows.
  const { sandboxes } = useSandboxes();
  const workersOnThisRepo = workersOnRepo(repo, sandboxes);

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
        // `GET /api/repos` returns the bare `RepoSummary[]` array (no D5
        // envelope) — the error shape is unified as of #32.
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
        // The editor flag is a non-first suffix on a command-bearing launch: the
        // backend rejects a lone first `-` entry (`launch.ts:187-195`), and a
        // command-less launch has no carrier for it (empty command = the gateway
        // login shell). Appended AFTER the user's tokens, two tokens, only when a
        // value is picked AND a command is present — with no editor picked the
        // body is byte-identical to today's.
        body.command = editor === '' ? commandTokens : [...commandTokens, '--editor', editor];
      }
      // Decision 2026-10-19 #1: refresh the store immediately before the POST
      // (no staleness; one extra list call per launch). The POST proceeds
      // regardless of what the refresh shows — the warning is advisory.
      await refresh();
      const res = await fetch('/api/sandboxes/launch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.status === 202) {
        const launched = (await res.json()) as LaunchResponse;
        setHighlightName(launched.sandboxName);
        // Rendered state only (the POST body is untouched): the view flips so
        // the highlight lands on the visible panel.
        setActiveItem('sandboxes');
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
    <ConsoleShell activeItem={activeItem} onSelect={setActiveItem}>
      {activeItem === 'launch' ? (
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
                isOpen={harnessOpen}
                onOpenChange={setHarnessOpen}
                onSelect={(_e, value) => {
                  setHarness((value as Harness) ?? 'ccbox');
                  setHarnessOpen(false);
                }}
                selected={harness}
                toggle={(toggleRef) => (
                  <MenuToggle
                    ref={toggleRef as RefObject<MenuToggleElement>}
                    aria-label="harness"
                    aria-haspopup="listbox"
                    isExpanded={harnessOpen}
                    onClick={() => setHarnessOpen(!harnessOpen)}
                  >
                    {harness}
                  </MenuToggle>
                )}
              >
                {HARNESSES.map((h) => (
                  <SelectOption key={h} value={h}>
                    {h}
                  </SelectOption>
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
            <FormGroup label="Editor">
              <Select
                aria-label="editor"
                isOpen={editorOpen}
                onOpenChange={setEditorOpen}
                onSelect={(_e, value) => {
                  setEditor((value as EditorChoice | '') || '');
                  setEditorOpen(false);
                }}
                selected={editor}
                toggle={(toggleRef) => (
                  <MenuToggle
                    ref={toggleRef as RefObject<MenuToggleElement>}
                    aria-label="editor"
                    aria-haspopup="listbox"
                    isExpanded={editorOpen}
                    isDisabled={command.trim().length === 0}
                    onClick={() => setEditorOpen(!editorOpen)}
                  >
                    {editor === '' ? 'None' : editor}
                  </MenuToggle>
                )}
              >
                <SelectOption key="none" value="">
                  None
                </SelectOption>
                {EDITORS.map((e) => (
                  <SelectOption key={e} value={e}>
                    {e}
                  </SelectOption>
                ))}
              </Select>
            </FormGroup>
            {launchError !== null && <Alert isInline title={launchError} variant="danger" />}
            {workersOnThisRepo.length > 0 && (
              <Alert isInline variant="warning" title="Workers already running on this repo">
                <p>{workersOnThisRepo.map((s) => s.name).join(', ')}</p>
                <p>Multiple workers on this repo — use git worktrees to avoid conflicts.</p>
              </Alert>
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
      ) : (
        <PageSection>
          <SandboxPanel highlightName={highlightName} />
        </PageSection>
      )}
    </ConsoleShell>
  );
}
