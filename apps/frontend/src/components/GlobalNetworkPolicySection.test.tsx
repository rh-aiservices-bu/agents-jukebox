import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useNotifications } from '../contexts/NotificationContext';
import { type StubReply, stubApi } from '@agents-jukebox/client-logic/testing';
import { renderWithProviders } from '../test/renderWithProviders';
import { AlertToastGroup } from './AlertToastGroup';
import { GlobalNetworkPolicySection } from './GlobalNetworkPolicySection';

// The toast itself needs `AlertToastGroup` mounted to assert its text
// (the AgentConfigTab.test.tsx pattern; `renderWithProviders` does not mount
// the toast group).
function ToastProbe() {
  const { toastNotifications, removeToastNotification } = useNotifications();
  return <AlertToastGroup notifications={toastNotifications} onRemove={removeToastNotification} />;
}

function renderWithToasts(ui: ReactElement) {
  return renderWithProviders(
    <>
      {ui}
      <ToastProbe />
    </>,
  );
}

/** #186 — Save is disabled until the draft differs from the loaded policy, so
 *  every save case makes one change first: a blocked host chip. */
async function makeDirty(): Promise<void> {
  const input = await screen.findByLabelText('Add a blocked host');
  fireEvent.change(input, { target: { value: 'tracker.example.net' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add blocked host' }));
}

const ENV_OPEN = {
  mode: 'open',
  allowedHosts: [],
  blockedHosts: [],
  updatedBy: null,
  updatedAt: null,
  source: 'env',
};

const SAVED = {
  mode: 'allowlist',
  allowedHosts: ['github.com'],
  blockedHosts: ['telemetry.example.com'],
  updatedBy: 'admin-sub',
  updatedAt: '2026-11-04T10:00:00.000Z',
  source: 'database',
};

// #192 — the route-local live-push reports (mirrors
// `apps/backend/src/admin/policy-push.ts`).
const PUSH_COMPLETE = {
  status: 'complete',
  candidates: 2,
  applied: 2,
  notApplied: 0,
  truncated: false,
  agents: [
    { id: 'agent-a', name: 'agent-a', outcome: 'applied' },
    { id: 'agent-b', name: 'agent-b', outcome: 'applied' },
  ],
};

const PUSH_PARTIAL = {
  status: 'partial',
  candidates: 3,
  applied: 1,
  notApplied: 2,
  truncated: true,
  agents: [
    { id: 'agent-a', name: 'agent-a', outcome: 'failed', code: 'apply' },
    { id: 'agent-b', name: 'agent-b', outcome: 'skipped', code: 'cap' },
    { id: 'agent-c', name: 'agent-c', outcome: 'applied' },
  ],
};

const PUSH_PARTIAL_SINGLE = {
  status: 'partial',
  candidates: 2,
  applied: 1,
  notApplied: 1,
  truncated: false,
  agents: [
    { id: 'agent-a', name: 'agent-a', outcome: 'busy' },
    { id: 'agent-b', name: 'agent-b', outcome: 'applied' },
  ],
};

const PUSH_UNAVAILABLE = {
  status: 'unavailable',
  candidates: 0,
  applied: 0,
  notApplied: 0,
  truncated: false,
  agents: [],
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GlobalNetworkPolicySection', () => {
  it('renders the deployment default as an open ceiling with the provenance line', async () => {
    stubApi({ 'GET /api/admin/network-policy': { status: 200, body: ENV_OPEN } });
    renderWithProviders(<GlobalNetworkPolicySection />);
    expect(await screen.findByLabelText('Allow every host (open ceiling)')).toBeChecked();
    // #186 — the card title is the section's heading, not a plain div.
    expect(
      screen.getByRole('heading', { level: 3, name: 'Global network policy' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Deployment default \(environment\)/)).toBeInTheDocument();
    // Open mode hides the allowed-host editor entirely.
    expect(screen.queryByLabelText('Add an allowed host')).not.toBeInTheDocument();
    expect(
      screen.getByText(/A save pushes the new ceiling to every running agent/),
    ).toBeInTheDocument();
  });

  it('renders a stored allowlist with its chips and the last-updated line', async () => {
    stubApi({ 'GET /api/admin/network-policy': { status: 200, body: SAVED } });
    renderWithProviders(<GlobalNetworkPolicySection />);
    expect(await screen.findByLabelText('Allow every host (open ceiling)')).not.toBeChecked();
    expect(screen.getByText('github.com')).toBeInTheDocument();
    expect(screen.getByText('telemetry.example.com')).toBeInTheDocument();
    expect(screen.getByText(/Last updated by admin-sub at/)).toBeInTheDocument();
  });

  it('adds and removes an allowed host chip', async () => {
    stubApi({ 'GET /api/admin/network-policy': { status: 200, body: SAVED } });
    renderWithProviders(<GlobalNetworkPolicySection />);
    const input = await screen.findByLabelText('Add an allowed host');
    fireEvent.change(input, { target: { value: '*.example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add allowed host' }));
    expect(screen.getByText('*.example.com')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove *.example.com' }));
    expect(screen.queryByText('*.example.com')).not.toBeInTheDocument();
  });

  it('refuses a bare * entry and a duplicate client-side, with the message as the field description', async () => {
    stubApi({ 'GET /api/admin/network-policy': { status: 200, body: SAVED } });
    renderWithProviders(<GlobalNetworkPolicySection />);
    const input = await screen.findByLabelText('Add an allowed host');
    expect(input).toHaveAttribute('aria-describedby', 'global-network-allowed-helper');
    fireEvent.change(input, { target: { value: '*' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add allowed host' }));
    expect(screen.getByText(/Use mode "open" instead of a bare \*/)).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(input, { target: { value: 'github.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add allowed host' }));
    expect(screen.getByText('This host is already in the list.')).toBeInTheDocument();
  });

  it('adds and removes a blocked host chip (both add forms share the behaviour)', async () => {
    stubApi({ 'GET /api/admin/network-policy': { status: 200, body: SAVED } });
    renderWithProviders(<GlobalNetworkPolicySection />);
    const input = await screen.findByLabelText('Add a blocked host');
    expect(input).toHaveAttribute('aria-describedby', 'global-network-blocked-helper');
    fireEvent.change(input, { target: { value: 'tracker.example.net' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add blocked host' }));
    expect(screen.getByText('tracker.example.net')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove tracker.example.net' }));
    expect(screen.queryByText('tracker.example.net')).not.toBeInTheDocument();
  });

  it('open mode renders no allowed-hosts label for an input that does not exist (review M1)', async () => {
    stubApi({ 'GET /api/admin/network-policy': { status: 200, body: ENV_OPEN } });
    renderWithProviders(<GlobalNetworkPolicySection />);
    await screen.findByLabelText('Allow every host (open ceiling)');
    expect(screen.queryByText('Allowed hosts')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Add an allowed host')).not.toBeInTheDocument();
    // The blocked list stays available in open mode.
    expect(screen.getByLabelText('Add a blocked host')).toBeInTheDocument();
  });

  it('keeps the allowlist draft across an open → allowlist round-trip', async () => {
    const handlers: Record<string, StubReply> = {
      'GET /api/admin/network-policy': { status: 200, body: ENV_OPEN },
    };
    stubApi(handlers);
    renderWithProviders(<GlobalNetworkPolicySection />);
    const toggle = await screen.findByLabelText('Allow every host (open ceiling)');
    // Nothing differs from the loaded policy yet.
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument();
    // open -> allowlist: the editor appears with an empty draft, Save disabled.
    fireEvent.click(toggle);
    expect(screen.getByLabelText('Add an allowed host')).toBeInTheDocument();
    expect(screen.queryByText('github.com')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(screen.getByText(/Add at least one allowed host before saving/)).toBeInTheDocument();
    // Add one -> Save enables.
    fireEvent.change(screen.getByLabelText('Add an allowed host'), {
      target: { value: 'github.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add allowed host' }));
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    // allowlist -> open: no chips are rendered (the PUT body carries `[]`),
    // but the draft is no longer thrown away (#186, Decision 2026-11-26).
    fireEvent.click(toggle);
    expect(screen.queryByLabelText('Add an allowed host')).not.toBeInTheDocument();
    expect(screen.queryByText('github.com')).not.toBeInTheDocument();
    // Back on the same open baseline: the drafted host is still there.
    fireEvent.click(toggle);
    expect(screen.getByText('github.com')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
  });

  it('Save is disabled until the draft differs from the loaded policy', async () => {
    stubApi({ 'GET /api/admin/network-policy': { status: 200, body: SAVED } });
    renderWithProviders(<GlobalNetworkPolicySection />);
    const input = await screen.findByLabelText('Add an allowed host');
    // Unchanged: nothing to save, no indicator.
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument();
    // A new chip is a change.
    fireEvent.change(input, { target: { value: '*.example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add allowed host' }));
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    // Removing it again returns to the loaded policy: nothing to save.
    fireEvent.click(screen.getByRole('button', { name: 'Remove *.example.com' }));
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument();
  });

  it('Reset restores the loaded policy and clears the unsaved-changes flag', async () => {
    stubApi({ 'GET /api/admin/network-policy': { status: 200, body: SAVED } });
    renderWithProviders(<GlobalNetworkPolicySection />);
    await screen.findByLabelText('Add an allowed host');
    fireEvent.click(screen.getByRole('button', { name: 'Remove github.com' }));
    fireEvent.change(screen.getByLabelText('Add a blocked host'), {
      target: { value: 'tracker.example.net' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add blocked host' }));
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.getByText('github.com')).toBeInTheDocument();
    expect(screen.getByText('telemetry.example.com')).toBeInTheDocument();
    expect(screen.queryByText('tracker.example.net')).not.toBeInTheDocument();
    expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('Save is disabled while the save is in flight although the draft is dirty', async () => {
    let release: (() => void) | undefined;
    const savedWithDraft = {
      ...SAVED,
      blockedHosts: [...SAVED.blockedHosts, 'tracker.example.net'],
    };
    const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (String(input) !== '/api/admin/network-policy') {
        return {
          ok: false,
          status: 404,
          json: async () => ({ error: { code: 'route_not_found', message: 'not stubbed' } }),
        };
      }
      if (init?.method !== 'PUT') {
        return { ok: true, status: 200, json: async () => SAVED };
      }
      // Hold the PUT open so the in-flight render can be inspected. Executor
      // form on purpose: the repo's lib is ES2022 (no Promise.withResolvers);
      // the AgentLifecycleActions.test.tsx precedent.
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { ok: true, status: 200, json: async () => savedWithDraft };
    });
    vi.stubGlobal('fetch', mock);
    renderWithToasts(<GlobalNetworkPolicySection />);
    await makeDirty();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(mock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true),
    );
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Save/ })).toBeDisabled();
    release?.();
    expect(await screen.findByText('Global network policy saved')).toBeInTheDocument();
    // The returned row is the new baseline: nothing left to save.
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('the first save over a deployment default asks for confirmation and PUTs only once confirmed', async () => {
    const savedRow = {
      ...ENV_OPEN,
      mode: 'allowlist',
      allowedHosts: ['github.com'],
      updatedBy: 'admin-sub',
      updatedAt: '2026-11-26T10:00:00.000Z',
      source: 'database',
    };
    const mock = stubApi({
      'GET /api/admin/network-policy': { status: 200, body: ENV_OPEN },
      'PUT /api/admin/network-policy': { status: 200, body: savedRow },
    });
    renderWithToasts(<GlobalNetworkPolicySection />);
    fireEvent.click(await screen.findByLabelText('Allow every host (open ceiling)'));
    fireEvent.change(screen.getByLabelText('Add an allowed host'), {
      target: { value: 'github.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add allowed host' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText('Replace the deployment default?')).toBeInTheDocument();
    expect(screen.getByText(/AGENT_NETWORK_GLOBAL_ALLOW/)).toBeInTheDocument();
    // Nothing is written until the admin confirms.
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Save policy' }));
    await waitFor(() =>
      expect(mock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1),
    );
    expect(screen.queryByText('Replace the deployment default?')).not.toBeInTheDocument();
    expect(await screen.findByText('Global network policy saved')).toBeInTheDocument();
    const put = mock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(put?.[1]?.body))).toEqual({
      mode: 'allowlist',
      allowedHosts: ['github.com'],
      blockedHosts: [],
    });
  });

  it('refuses the 513th host with the fixed copy instead of a raw 400', async () => {
    const full = {
      ...SAVED,
      allowedHosts: Array.from({ length: 512 }, (_, index) => `h${index}.example.com`),
    };
    const mock = stubApi({ 'GET /api/admin/network-policy': { status: 200, body: full } });
    renderWithProviders(<GlobalNetworkPolicySection />);
    const input = await screen.findByLabelText('Add an allowed host');
    expect(input).toHaveAttribute('aria-describedby', 'global-network-allowed-helper');
    fireEvent.change(input, { target: { value: 'one-too-many.example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add allowed host' }));
    expect(screen.getByText('An allowlist holds at most 512 hosts.')).toBeInTheDocument();
    expect(screen.queryByText('one-too-many.example.com')).not.toBeInTheDocument();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  });

  it('Save PUTs the whole document and toasts on success', async () => {
    const handlers: Record<string, StubReply> = {
      'GET /api/admin/network-policy': { status: 200, body: SAVED },
      'PUT /api/admin/network-policy': { status: 200, body: SAVED },
    };
    const mock = stubApi(handlers);
    renderWithToasts(<GlobalNetworkPolicySection />);
    await makeDirty();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Global network policy saved')).toBeInTheDocument();
    // A stored policy is not a deployment default: no confirmation (#186).
    expect(screen.queryByText('Replace the deployment default?')).not.toBeInTheDocument();
    // No push key (a pre-#192 backend) = today's behavior: no report Alert.
    expect(screen.queryByText(/did not receive the new policy/)).not.toBeInTheDocument();
    const puts = mock.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(puts).toHaveLength(1);
    expect(JSON.parse(String(puts[0]?.[1]?.body))).toEqual({
      mode: 'allowlist',
      allowedHosts: ['github.com'],
      blockedHosts: ['telemetry.example.com', 'tracker.example.net'],
    });
  });

  it('the open switch PUTs an empty allowlist while the allowlist draft is kept locally', async () => {
    const handlers: Record<string, StubReply> = {
      'GET /api/admin/network-policy': { status: 200, body: SAVED },
      'PUT /api/admin/network-policy': {
        status: 200,
        body: { ...SAVED, mode: 'open', allowedHosts: [] },
      },
    };
    const mock = stubApi(handlers);
    renderWithProviders(<GlobalNetworkPolicySection />);
    fireEvent.click(await screen.findByLabelText('Allow every host (open ceiling)'));
    // Open mode renders no chips; the draft itself is only cleared by a save
    // returning the new row (#186, Decision 2026-11-26).
    expect(screen.queryByText('github.com')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mock.mock.calls.some(([, i]) => i?.method === 'PUT')).toBe(true));
    const put = mock.mock.calls.find(([, i]) => i?.method === 'PUT');
    expect(JSON.parse(String(put?.[1]?.body))).toEqual({
      mode: 'open',
      allowedHosts: [],
      blockedHosts: ['telemetry.example.com'],
    });
    // The saved open row is the baseline: nothing left to save.
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('a complete push names the applied agents in the success toast and shows no warning Alert', async () => {
    stubApi({
      'GET /api/admin/network-policy': { status: 200, body: SAVED },
      'PUT /api/admin/network-policy': {
        status: 200,
        body: { ...SAVED, push: PUSH_COMPLETE },
      },
    });
    renderWithToasts(<GlobalNetworkPolicySection />);
    await makeDirty();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText('Global network policy saved — pushed to 2 running agents'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/did not receive the new policy/)).not.toBeInTheDocument();
    expect(screen.queryByText(/could not be listed/)).not.toBeInTheDocument();
  });

  it('a partial push renders a warning Alert listing every non-applied agent with its label', async () => {
    stubApi({
      'GET /api/admin/network-policy': { status: 200, body: SAVED },
      'PUT /api/admin/network-policy': {
        status: 200,
        body: { ...SAVED, push: PUSH_PARTIAL },
      },
    });
    renderWithProviders(<GlobalNetworkPolicySection />);
    await makeDirty();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText('Saved, but 2 running agents did not receive the new policy'),
    ).toBeInTheDocument();
    expect(screen.getByText('agent-a — apply failed (restart required)')).toBeInTheDocument();
    expect(screen.getByText('agent-b — not attempted (limit reached)')).toBeInTheDocument();
    // The saved form still shows the stored document; no save error.
    expect(screen.getByText('github.com')).toBeInTheDocument();
    expect(screen.queryByText('The network policy could not be saved.')).not.toBeInTheDocument();
  });

  it('a partial push with one agent uses the singular in the toast and the Alert', async () => {
    stubApi({
      'GET /api/admin/network-policy': { status: 200, body: SAVED },
      'PUT /api/admin/network-policy': {
        status: 200,
        body: { ...SAVED, push: PUSH_PARTIAL_SINGLE },
      },
    });
    renderWithToasts(<GlobalNetworkPolicySection />);
    await makeDirty();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText('Saved, but 1 running agent did not receive the new policy'),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(
        'Global network policy saved — 1 running agent did not receive the new policy',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText('agent-a — busy — another operation is in progress'),
    ).toBeInTheDocument();
  });

  it('an unavailable push renders its own warning Alert (the save itself landed)', async () => {
    stubApi({
      'GET /api/admin/network-policy': { status: 200, body: SAVED },
      'PUT /api/admin/network-policy': {
        status: 200,
        body: { ...SAVED, push: PUSH_UNAVAILABLE },
      },
    });
    renderWithProviders(<GlobalNetworkPolicySection />);
    await makeDirty();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText('Saved, but the running agents could not be listed'),
    ).toBeInTheDocument();
    expect(screen.getByText(/No agent was pushed/)).toBeInTheDocument();
    expect(screen.queryByText(/did not receive the new policy/)).not.toBeInTheDocument();
  });

  it('a refused save keeps the draft and shows fixed copy, not the server message', async () => {
    stubApi({
      'GET /api/admin/network-policy': { status: 200, body: SAVED },
      'PUT /api/admin/network-policy': {
        status: 400,
        body: {
          error: { code: 'invalid_allowed_hosts', message: 'allowlist mode needs one host' },
        },
      },
    });
    renderWithProviders(<GlobalNetworkPolicySection />);
    await makeDirty();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/The allowed-host list is not valid/)).toBeInTheDocument();
    expect(screen.queryByText('allowlist mode needs one host')).not.toBeInTheDocument();
    // The draft survives the refusal, so the admin can correct it and retry.
    expect(screen.getByText('telemetry.example.com')).toBeInTheDocument();
    expect(screen.getByText('tracker.example.net')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('a load failure shows the message and Retry reloads', async () => {
    const handlers: Record<string, StubReply> = {
      'GET /api/admin/network-policy': {
        status: 500,
        body: { error: { code: 'internal', message: 'boom' } },
      },
    };
    stubApi(handlers);
    renderWithProviders(<GlobalNetworkPolicySection />);
    expect(await screen.findByText('Could not load the network policy')).toBeInTheDocument();
    expect(screen.getByText('boom')).toBeInTheDocument();
    handlers['GET /api/admin/network-policy'] = { status: 200, body: ENV_OPEN };
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Allow every host (open ceiling)')).toBeChecked();
  });
});
