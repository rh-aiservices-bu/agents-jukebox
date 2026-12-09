import type { AgentConfig } from '@agents-jukebox/shared';
import { fireEvent, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useNotifications } from '../contexts/NotificationContext';
import { stubApi } from '@agents-jukebox/client-logic/testing';
import { AGENT_OWNED, AGENT_SHARED, makeAgent, toSummary } from '../test/fixtures';
import { renderWithProviders } from '../test/renderWithProviders';
import { AgentConfigTab } from './AgentConfigTab';
import { AlertToastGroup } from './AlertToastGroup';

const L4_ONLY_COPY =
  'the gateway refuses credentialed rules for hosts it has not been configured to inspect; an administrator must enable L7 inspection or set allow_uninspected_credentials for the host';

function makeConfig(over: Partial<AgentConfig> = {}): AgentConfig {
  return {
    allowedHosts: [],
    env: {},
    configVersion: 1,
    appliedGeneration: 1,
    restartRequired: false,
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...over,
  };
}

function configHandlers(
  over: Partial<AgentConfig> = {},
): Record<string, { status: number; body: unknown }> {
  return {
    [`GET /api/agents/${AGENT_OWNED.id}/config`]: { status: 200, body: makeConfig(over) },
    [`GET /api/agents/${AGENT_OWNED.id}/effective-policy`]: {
      status: 200,
      body: {
        harness: 'ompbox',
        network: {
          mode: 'open',
          globalAllow: ['*'],
          binaries: [],
          rules: [],
          hosts: [],
        },
        apply: { mode: 'live', runningHarnessPicksUp: 'immediately' },
      },
    },
    // #92 — the Configuration tab mounts the shared-providers section; the
    // default is an empty registry (individual cases override this key).
    [`GET /api/agents/${AGENT_OWNED.id}/shared-providers`]: {
      status: 200,
      body: { attached: [], available: [] },
    },
    // #193 — the Configuration tab mounts the approved-rules section; the
    // default is an empty approval set (individual cases override this key).
    [`GET /api/agents/${AGENT_OWNED.id}/approved-rules`]: {
      status: 200,
      body: { rules: [] },
    },
  };
}

function tabProps(over: Partial<Parameters<typeof AgentConfigTab>[0]> = {}) {
  return {
    agent: AGENT_OWNED,
    status: 'off' as const,
    canManage: true,
    isAdmin: false,
    ...over,
  };
}

// The toast itself needs `AlertToastGroup` mounted to assert its text
// (the AgentLifecycleActions.test.tsx pattern).
function ToastProbe() {
  const { toastNotifications, removeToastNotification } = useNotifications();
  return <AlertToastGroup notifications={toastNotifications} onRemove={removeToastNotification} />;
}

// renderWithProviders does not mount the toast group; this variant does.
function renderWithToasts(ui: ReactElement) {
  return renderWithProviders(
    <>
      {ui}
      <ToastProbe />
    </>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AgentConfigTab', () => {
  it('shows the loading spinner while the config GET is in flight', () => {
    stubApi({});
    renderWithProviders(<AgentConfigTab {...tabProps()} />);
    expect(screen.getByRole('progressbar', { name: 'Loading configuration' })).toBeInTheDocument();
  });

  it('a config GET 500 shows the danger EmptyState and Retry re-fetches', async () => {
    const handlers: Record<string, { status: number; body: unknown }> = {
      [`GET /api/agents/${AGENT_OWNED.id}/config`]: {
        status: 500,
        body: { error: { code: 'internal', message: 'boom' } },
      },
      [`GET /api/agents/${AGENT_OWNED.id}/effective-policy`]: {
        status: 502,
        body: { error: { code: 'agent_runtime_failed', message: 'nope' } },
      },
    };
    stubApi(handlers);
    renderWithProviders(<AgentConfigTab {...tabProps()} />);
    expect(await screen.findByText('Could not load the configuration')).toBeInTheDocument();
    // The flipped config carries a host so the re-rendered chip group is
    // observable (PF's `LabelGroup` renders nothing for zero children).
    handlers[`GET /api/agents/${AGENT_OWNED.id}/config`] = {
      status: 200,
      body: makeConfig({ allowedHosts: ['pypi.org'] }),
    };
    handlers[`GET /api/agents/${AGENT_OWNED.id}/effective-policy`] = {
      status: 200,
      body: {
        harness: 'ompbox',
        network: {
          mode: 'open',
          globalAllow: ['*'],
          binaries: [],
          rules: [],
          hosts: [{ host: 'pypi.org', sources: ['agent'], allowed: true, blockedByAdmin: false }],
        },
        apply: { mode: 'live', runningHarnessPicksUp: 'immediately' },
      },
    };
    handlers[`GET /api/agents/${AGENT_OWNED.id}/credentials`] = {
      status: 200,
      body: [],
    };
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Added by you')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove pypi.org' })).toBeInTheDocument();
  });

  it('an effective-policy failure degrades with the warning and still renders the agent chips', async () => {
    const handlers = configHandlers();
    handlers[`GET /api/agents/${AGENT_OWNED.id}/config`] = {
      status: 200,
      body: makeConfig({ allowedHosts: ['pypi.org'] }),
    };
    handlers[`GET /api/agents/${AGENT_OWNED.id}/effective-policy`] = {
      status: 502,
      body: { error: { code: 'agent_runtime_failed', message: 'nope' } },
    };
    stubApi(handlers);
    renderWithProviders(<AgentConfigTab {...tabProps({ status: 'running' })} />);
    expect(await screen.findByText('pypi.org')).toBeInTheDocument();
    expect(screen.getByText('Added by you')).toBeInTheDocument();
    // The degrade is announced, not silent (blueprint §G case 3).
    expect(screen.getByText('The effective policy could not be loaded')).toBeInTheDocument();
    expect(screen.queryByText(/Included by the ompbox harness/)).not.toBeInTheDocument();
  });

  it('the restart banner renders when restartRequired is true and hides after a save without it', async () => {
    const handlers = configHandlers({ restartRequired: true });
    stubApi(handlers);
    renderWithProviders(<AgentConfigTab {...tabProps({ status: 'running' })} />);
    expect(await screen.findByText('Restart to apply')).toBeInTheDocument();

    // A successful save whose response has restartRequired: false removes it.
    handlers[`PUT /api/agents/${AGENT_OWNED.id}/config`] = {
      status: 200,
      body: makeConfig({ restartRequired: false }),
    };
    // Dirty the draft via a host chip (no env rows are seeded; the PUT
    // response clears the mark).
    fireEvent.change(screen.getByLabelText('Add a website'), {
      target: { value: 'pypi.org' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(screen.queryByText('Restart to apply')).not.toBeInTheDocument());
  });

  it('the banner has no Restart button for a shared user', async () => {
    const shared = AGENT_SHARED;
    stubApi({
      [`GET /api/agents/${shared.id}/config`]: {
        status: 200,
        body: makeConfig({ restartRequired: true }),
      },
      [`GET /api/agents/${shared.id}/effective-policy`]: {
        status: 200,
        body: {
          harness: 'ompbox',
          network: { mode: 'open', globalAllow: ['*'], binaries: [], rules: [], hosts: [] },
          apply: { mode: 'live', runningHarnessPicksUp: 'immediately' },
        },
      },
      [`GET /api/agents/${shared.id}/credentials`]: { status: 200, body: [] },
      [`GET /api/agents/${shared.id}/shared-providers`]: {
        status: 200,
        body: { attached: [], available: [] },
      },
    });
    renderWithProviders(
      <AgentConfigTab agent={shared} status="running" canManage={false} isAdmin={false} />,
    );
    expect(await screen.findByText('Restart to apply')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Restart' })).not.toBeInTheDocument();
  });

  it('the off-status banner copy says the change applies at next start', async () => {
    stubApi(configHandlers({ restartRequired: true }));
    renderWithProviders(<AgentConfigTab {...tabProps({ status: 'off' })} />);
    expect(await screen.findByText('Restart to apply')).toBeInTheDocument();
    expect(screen.getByText('Changes apply the next time the agent starts.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Restart' })).not.toBeInTheDocument();
  });

  it('Restart fires the recreate POST once, toasts, refreshes the store and re-runs the loader', async () => {
    const handlers = configHandlers({ restartRequired: true });
    handlers[`POST /api/agents/${AGENT_OWNED.id}/recreate`] = { status: 200, body: {} };
    handlers['GET /api/agents'] = {
      status: 200,
      body: { agents: [], total: 0, truncated: false },
    };
    const mock = stubApi(handlers);
    renderWithToasts(<AgentConfigTab {...tabProps({ status: 'running' })} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Restart' }));
    await vi.waitFor(() => {
      const recreate = mock.mock.calls.filter(
        ([input, init]) => init?.method === 'POST' && String(input).includes('/recreate'),
      );
      expect(recreate).toHaveLength(1);
    });
    const countOf = (suffix: string) =>
      mock.mock.calls.filter(([input]) => String(input).endsWith(suffix)).length;
    // "refreshes the store and re-runs the loader" — both are now asserted.
    await vi.waitFor(() => {
      expect(countOf('/api/agents')).toBe(1);
      expect(countOf('/config')).toBe(2);
      expect(countOf('/effective-policy')).toBe(2);
    });
    // The toast lands after the recreate reply resolves — wait for it.
    expect(await screen.findByText(`Restart started for ${AGENT_OWNED.name}`)).toBeInTheDocument();
  });

  it('a recreate 502 toasts the lifecycle-error copy', async () => {
    const handlers = configHandlers({ restartRequired: true });
    handlers[`POST /api/agents/${AGENT_OWNED.id}/recreate`] = {
      status: 502,
      body: { error: { code: 'agent_runtime_failed', message: 'nope' } },
    };
    stubApi(handlers);
    renderWithToasts(<AgentConfigTab {...tabProps({ status: 'running' })} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Restart' }));
    expect(await screen.findByText('Unexpected error. Try again.')).toBeInTheDocument();
  });

  it('a recreate 502 credential_rule_l4_only toasts the fixed copy', async () => {
    const handlers = configHandlers({ restartRequired: true });
    handlers[`POST /api/agents/${AGENT_OWNED.id}/recreate`] = {
      status: 502,
      body: { error: { code: 'credential_rule_l4_only', message: L4_ONLY_COPY } },
    };
    stubApi(handlers);
    renderWithToasts(<AgentConfigTab {...tabProps({ status: 'running' })} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Restart' }));
    expect(await screen.findByText(L4_ONLY_COPY)).toBeInTheDocument();
  });

  it('Save is disabled until dirty and disabled again immediately after a successful save', async () => {
    const handlers = configHandlers();
    stubApi(handlers);
    renderWithProviders(<AgentConfigTab {...tabProps()} />);
    const save = await screen.findByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    handlers[`PUT /api/agents/${AGENT_OWNED.id}/config`] = {
      status: 200,
      body: makeConfig({ allowedHosts: ['pypi.org'] }),
    };
    fireEvent.change(screen.getByLabelText('Add a website'), { target: { value: 'pypi.org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await vi.waitFor(() => expect(save).toBeDisabled());
  });

  it('Save stays disabled while the draft is invalid', async () => {
    stubApi(configHandlers());
    renderWithProviders(<AgentConfigTab {...tabProps()} />);
    const save = await screen.findByRole('button', { name: 'Save' });
    fireEvent.click(screen.getByRole('button', { name: 'Add environment variable' }));
    fireEvent.change(screen.getByLabelText('Environment variable 1 name'), {
      target: { value: 'foo' },
    });
    expect(screen.getByText(/Use A–Z, digits and "_"/)).toBeInTheDocument();
    expect(save).toBeDisabled();
  });

  it('the PUT body contains hosts and env together', async () => {
    const handlers = configHandlers();
    const mock = stubApi(handlers);
    renderWithProviders(<AgentConfigTab {...tabProps()} />);
    const save = await screen.findByRole('button', { name: 'Save' });
    handlers[`PUT /api/agents/${AGENT_OWNED.id}/config`] = { status: 200, body: makeConfig() };
    fireEvent.change(screen.getByLabelText('Add a website'), { target: { value: 'pypi.org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add environment variable' }));
    fireEvent.change(screen.getByLabelText('Environment variable 1 name'), {
      target: { value: 'FOO' },
    });
    fireEvent.change(screen.getByLabelText('Environment variable 1 value'), {
      target: { value: 'bar' },
    });
    fireEvent.click(save);
    await vi.waitFor(() => {
      const put = mock.mock.calls.find(([, init]) => init?.method === 'PUT');
      expect(put).toBeDefined();
      expect(JSON.parse(String(put?.[1]?.body))).toEqual({
        allowedHosts: ['pypi.org'],
        env: { FOO: 'bar' },
      });
    });
  });

  it('a PUT 400 invalid_host surfaces the backend message instead of nothing', async () => {
    const handlers = configHandlers();
    stubApi(handlers);
    renderWithProviders(<AgentConfigTab {...tabProps()} />);
    const save = await screen.findByRole('button', { name: 'Save' });
    handlers[`PUT /api/agents/${AGENT_OWNED.id}/config`] = {
      status: 400,
      body: {
        error: {
          code: 'invalid_host',
          message: 'each entry of allowedHosts must be a hostname or *.domain pattern (index 0)',
        },
      },
    };
    fireEvent.change(screen.getByLabelText('Add a website'), { target: { value: 'pypi.org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(save);
    expect(
      await screen.findByText(/each entry of allowedHosts must be a hostname/),
    ).toBeInTheDocument();
  });

  it('a PUT 400 secret_value_rejected surfaces the key-naming backend message', async () => {
    const handlers = configHandlers();
    stubApi(handlers);
    renderWithProviders(<AgentConfigTab {...tabProps()} />);
    const save = await screen.findByRole('button', { name: 'Save' });
    handlers[`PUT /api/agents/${AGENT_OWNED.id}/config`] = {
      status: 400,
      body: {
        error: {
          code: 'secret_value_rejected',
          message: 'env entries rejected as credential-shaped: GITHUB_TOKEN',
        },
      },
    };
    fireEvent.click(screen.getByRole('button', { name: 'Add environment variable' }));
    fireEvent.change(screen.getByLabelText('Environment variable 1 name'), {
      target: { value: 'GITHUB_TOKEN' },
    });
    fireEvent.change(screen.getByLabelText('Environment variable 1 value'), {
      target: { value: 'x' },
    });
    fireEvent.click(save);
    expect(
      await screen.findByText(/env entries rejected as credential-shaped: GITHUB_TOKEN/),
    ).toBeInTheDocument();
  });

  it('a successful save re-fires the effective-policy GET so blocked chips cannot go stale', async () => {
    const handlers = configHandlers();
    const mock = stubApi(handlers);
    renderWithProviders(<AgentConfigTab {...tabProps()} />);
    const save = await screen.findByRole('button', { name: 'Save' });
    const policyCalls = () =>
      mock.mock.calls.filter(([input]) => String(input).endsWith('/effective-policy')).length;
    await vi.waitFor(() => expect(policyCalls()).toBeGreaterThan(0));
    const before = policyCalls();
    handlers[`PUT /api/agents/${AGENT_OWNED.id}/config`] = {
      status: 200,
      body: makeConfig({ allowedHosts: ['pypi.org'] }),
    };
    fireEvent.change(screen.getByLabelText('Add a website'), { target: { value: 'pypi.org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(save);
    await vi.waitFor(() => expect(policyCalls()).toBe(before + 1));
    // The config document is not re-read by the policy refresh (only the
    // initial GET; the write itself is a PUT on the same path).
    expect(
      mock.mock.calls.filter(
        ([input, init]) => (init?.method ?? 'GET') === 'GET' && String(input).endsWith('/config'),
      ),
    ).toHaveLength(1);
  });

  it('a successful save toasts "Configuration saved for demo"', async () => {
    const handlers = configHandlers();
    stubApi(handlers);
    renderWithToasts(<AgentConfigTab {...tabProps()} />);
    const save = await screen.findByRole('button', { name: 'Save' });
    handlers[`PUT /api/agents/${AGENT_OWNED.id}/config`] = {
      status: 200,
      body: makeConfig({ allowedHosts: ['pypi.org'] }),
    };
    fireEvent.change(screen.getByLabelText('Add a website'), { target: { value: 'pypi.org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(save);
    expect(await screen.findByText('Configuration saved for demo')).toBeInTheDocument();
  });

  it('renders a stubbed approved rule inside the tab (#193)', async () => {
    const handlers = configHandlers();
    handlers[`GET /api/agents/${AGENT_OWNED.id}/approved-rules`] = {
      status: 200,
      body: {
        rules: [
          {
            chunkId: 'chunk_api_example_8443',
            ruleName: 'allow_api_example_8443',
            host: 'api.example.com',
            port: 8443,
            binaries: ['/usr/bin/curl'],
            origin: 'denial',
            approvedBy: 'owner-sub',
            approvedAt: '2026-11-01T00:00:00.000Z',
          },
        ],
      },
    };
    stubApi(handlers);
    renderWithProviders(<AgentConfigTab {...tabProps()} />);
    expect(await screen.findByText('Approved network rules')).toBeInTheDocument();
    expect(await screen.findByText('api.example.com:8443')).toBeInTheDocument();
    expect(screen.getByText(/owner-sub/)).toBeInTheDocument();
  });

  it('a shared user sees no Save/Reset, no add forms, env rows as text and no credential actions', async () => {
    const shared = AGENT_SHARED;
    stubApi({
      [`GET /api/agents/${shared.id}/config`]: {
        status: 200,
        body: makeConfig({ allowedHosts: ['pypi.org'], env: { FOO: 'bar' } }),
      },
      [`GET /api/agents/${shared.id}/effective-policy`]: {
        status: 200,
        body: {
          harness: 'ompbox',
          network: { mode: 'open', globalAllow: ['*'], binaries: [], rules: [], hosts: [] },
          apply: { mode: 'live', runningHarnessPicksUp: 'immediately' },
        },
      },
      [`GET /api/agents/${shared.id}/credentials`]: { status: 200, body: [] },
      // #193 — the tab mounts the approved-rules section; the default
      // empty approval set keeps this case about the shared-user view
      // instead of surfacing an unrelated load error.
      [`GET /api/agents/${shared.id}/approved-rules`]: { status: 200, body: { rules: [] } },
    });
    renderWithProviders(
      <AgentConfigTab agent={shared} status="running" canManage={false} isAdmin={false} />,
    );
    expect(await screen.findByText('pypi.org')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reset' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Add environment variable' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add credential' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Environment variable 1 name')).not.toBeInTheDocument();
    expect(screen.getByText('FOO')).toBeInTheDocument();
  });

  it('the projected status prop drives the banner copy (running agent)', async () => {
    stubApi(configHandlers({ restartRequired: true }));
    const running = makeAgent({ status: 'running' as const });
    renderWithProviders(
      <AgentConfigTab
        agent={running}
        status={toSummary(running).status}
        canManage={true}
        isAdmin={false}
      />,
    );
    expect(await screen.findByText('Restart to apply')).toBeInTheDocument();
    expect(
      screen.getByText(
        'The agent keeps using its previous configuration until it is restarted. Restarting recreates the sandbox and ends an open terminal session.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restart' })).toBeInTheDocument();
  });
});
