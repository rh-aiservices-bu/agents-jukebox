import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type StubReply, stubApi } from '@agents-jukebox/client-logic/testing';
import { makeAvailableProfile, makeSharedProvider } from '../test/fixtures';
import { SharedProviderModal } from './SharedProviderModal';
import { SharedProvidersSection } from './SharedProvidersSection';

afterEach(() => {
  vi.unstubAllGlobals();
});

// #92 — the Administration page's shared-provider registry: rows from the
// GET, a register modal over the live gateway profiles only, a guarded
// delete (409 in-use surfaces as a warning) and the load-failure Retry.
describe('SharedProvidersSection', () => {
  it('renders the fetched rows: display name, provider name, harness, hosts count, env var', async () => {
    stubApi({
      'GET /api/admin/shared-providers': {
        status: 200,
        body: [
          makeSharedProvider({ displayName: 'Claude (MaaS)', harness: null }),
          makeSharedProvider({
            providerName: 'm8-qcbox-qwen-maas',
            displayName: 'Qwen (MaaS)',
            harness: 'qcbox',
          }),
        ],
      },
    });
    render(<SharedProvidersSection />);
    expect(await screen.findByText('Claude (MaaS)')).toBeInTheDocument();
    expect(screen.getByText('m8-ccbox-claude-maas')).toBeInTheDocument();
    expect(screen.getByText('Qwen (MaaS)')).toBeInTheDocument();
    expect(screen.getByText('m8-qcbox-qwen-maas')).toBeInTheDocument();
    expect(screen.getByText('any harness')).toBeInTheDocument();
    expect(screen.getByText('qcbox')).toBeInTheDocument();
    expect(screen.getAllByText('1 host')).toHaveLength(2);
    expect(screen.getAllByText('ANTHROPIC_AUTH_TOKEN')).toHaveLength(2);
  });

  // #342 — the registration warning: a row whose env var a harness platform
  // provider supplies is labelled with the harnesses and the consequence;
  // a non-colliding row carries neither.
  it('warns on a row whose env var collides with a harness platform provider', async () => {
    stubApi({
      'GET /api/admin/shared-providers': {
        status: 200,
        body: [
          makeSharedProvider({ displayName: 'Claude (MaaS)', harness: null }),
          makeSharedProvider({
            providerName: 'm8-custom-tool-maas',
            displayName: 'Custom tool',
            envVar: 'CUSTOM_TOOL_KEY',
          }),
        ],
      },
    });
    render(<SharedProvidersSection />);
    expect(await screen.findByText('platform var: ccbox')).toBeInTheDocument();
    expect(screen.getByText(/An agent of ccbox cannot attach this provider/)).toBeInTheDocument();
    // Only the colliding row carries the warning.
    expect(screen.getAllByText(/cannot attach this provider/)).toHaveLength(1);
  });

  it('the register modal opens over unregistered profiles only and submits the expected body', async () => {
    const handlers: Record<string, StubReply> = {
      'GET /api/admin/shared-providers': {
        status: 200,
        body: [makeSharedProvider()],
      },
      'GET /api/admin/shared-providers/available': {
        status: 200,
        body: [
          makeAvailableProfile({ registered: true }), // registered — never offered
          makeAvailableProfile({
            providerName: 'm8-qcbox-qwen-maas',
            type: 'm8-qcbox-qwen-profile',
            displayName: 'Qwen (MaaS)',
            registered: false,
            hosts: ['maas.example.com'],
            envVars: ['QWEN_API_KEY'],
          }),
        ],
      },
    };
    const mock = stubApi(handlers);
    render(<SharedProvidersSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Register provider' }));
    const dialog = await screen.findByRole('dialog');
    // PF6: the FormGroup's <label for> gives the toggle its accessible name
    // ('Provider'), not the toggle text — the CreateAgentModal
    // harness-picker precedent (getByRole('button', { name: 'Harness' })).
    fireEvent.click(within(dialog).getByRole('button', { name: 'Provider' }));
    const listbox = await screen.findByRole('listbox', { name: 'Gateway providers' });
    expect(within(listbox).queryByText('Claude (MaaS)')).not.toBeInTheDocument();
    fireEvent.click(within(listbox).getByText('Qwen (MaaS)'));
    // The picked instance's resolved profile's endpoint hosts pre-render as
    // unchecked checkboxes; the env-var picker offers the profile's own
    // credential env vars.
    const hostBox = within(dialog).getByRole('checkbox', { name: 'maas.example.com' });
    fireEvent.click(hostBox);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Credential env var' }));
    const envList = await screen.findByRole('listbox', { name: 'Credential env vars' });
    fireEvent.click(within(envList).getByText('QWEN_API_KEY'));
    fireEvent.change(within(dialog).getByLabelText('Display name', { exact: false }), {
      target: { value: 'Qwen shared' },
    });
    handlers['POST /api/admin/shared-providers'] = {
      status: 201,
      body: makeSharedProvider({
        providerName: 'm8-qcbox-qwen-maas',
        displayName: 'Qwen shared',
        harness: null,
        hosts: ['maas.example.com'],
        envVar: 'QWEN_API_KEY',
      }),
    };
    handlers['GET /api/admin/shared-providers'] = {
      status: 200,
      body: [
        makeSharedProvider(),
        makeSharedProvider({
          providerName: 'm8-qcbox-qwen-maas',
          displayName: 'Qwen shared',
          envVar: 'QWEN_API_KEY',
        }),
      ],
    };
    fireEvent.click(within(dialog).getByRole('button', { name: 'Register' }));
    await waitFor(() =>
      expect(mock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true),
    );
    const call = mock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(call?.[0]).toBe('/api/admin/shared-providers');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      providerName: 'm8-qcbox-qwen-maas',
      displayName: 'Qwen shared',
      harness: null,
      hosts: ['maas.example.com'],
      envVar: 'QWEN_API_KEY',
    });
    // The modal closes and the list refreshes with the new row.
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByText('Qwen shared')).toBeInTheDocument();
  });

  it('delete needs the confirm modal, fires DELETE with the provider name and reloads', async () => {
    const handlers: Record<string, StubReply> = {
      'GET /api/admin/shared-providers': { status: 200, body: [makeSharedProvider()] },
    };
    const mock = stubApi(handlers);
    render(<SharedProvidersSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0);
    handlers['DELETE /api/admin/shared-providers/m8-ccbox-claude-maas'] = { status: 204 };
    handlers['GET /api/admin/shared-providers'] = { status: 200, body: [] };
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByText(/No shared providers are registered/)).toBeInTheDocument();
  });

  it('a 409 shared_provider_in_use surfaces the warning instead of the confirm error', async () => {
    const handlers: Record<string, StubReply> = {
      'GET /api/admin/shared-providers': { status: 200, body: [makeSharedProvider()] },
      'DELETE /api/admin/shared-providers/m8-ccbox-claude-maas': {
        status: 409,
        body: {
          error: {
            code: 'shared_provider_in_use',
            message: 'the shared provider is attached to 2 agents; detach it from agents first',
          },
        },
      },
    };
    const mock = stubApi(handlers);
    render(<SharedProvidersSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    expect(
      await screen.findByText(
        'the shared provider is attached to 2 agents; detach it from agents first',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('Shared provider in use')).toBeInTheDocument();
    // The confirm modal closed; the row stayed.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('Claude (MaaS)')).toBeInTheDocument();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
  });

  it('a load failure shows the inline alert with Retry, which re-fetches', async () => {
    const handlers: Record<string, StubReply> = {
      'GET /api/admin/shared-providers': {
        status: 500,
        body: { error: { code: 'internal', message: 'registry read failed' } },
      },
    };
    const mock = stubApi(handlers);
    render(<SharedProvidersSection />);
    expect(await screen.findByText('registry read failed')).toBeInTheDocument();
    // Mutate the stub BEFORE clicking: the re-render's effect fires the
    // fetch synchronously inside fireEvent (act), so a post-click mutation
    // races the lookup.
    handlers['GET /api/admin/shared-providers'] = { status: 200, body: [makeSharedProvider()] };
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Claude (MaaS)')).toBeInTheDocument();
    expect(mock.mock.calls.filter(([p]) => p === '/api/admin/shared-providers')).toHaveLength(2);
  });
});

describe('SharedProviderModal', () => {
  /** Mount the modal over the one-instance stub and pick that provider (the
   *  hosts/env-var fields render only once an instance is picked, D7). The
   *  `handlers` spread snapshots the object at mount time — register every
   *  reply the case will need BEFORE calling, never mutate afterwards. */
  async function mountAndPick(handlers: Record<string, StubReply> = {}) {
    const mock = stubApi({
      'GET /api/admin/shared-providers/available': {
        status: 200,
        body: [makeAvailableProfile()],
      },
      ...handlers,
    });
    const onSaved = vi.fn();
    render(<SharedProviderModal onClose={vi.fn()} onSaved={onSaved} />);
    await screen.findByText('Only unregistered providers are offered.');
    fireEvent.click(screen.getByRole('button', { name: 'Provider' }));
    const listbox = await screen.findByRole('listbox', { name: 'Gateway providers' });
    fireEvent.click(within(listbox).getByText('Claude (MaaS)'));
    await screen.findByRole('checkbox', { name: 'maas.example.com' });
    return { mock, onSaved };
  }

  it('a gateway provider-load failure shows the error and Retry re-reads the instances', async () => {
    const handlers: Record<string, StubReply> = {
      'GET /api/admin/shared-providers/available': {
        status: 502,
        body: { error: { code: 'internal', message: 'gateway unreachable' } },
      },
    };
    const mock = stubApi(handlers);
    render(<SharedProviderModal onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText('gateway unreachable')).toBeInTheDocument();
    // Mutate the stub BEFORE clicking (the act-flushed effect race, above);
    // the modal fetches ONCE per open (the sections' reloadKey pattern), so
    // one failed read + one successful retry = 2 calls.
    handlers['GET /api/admin/shared-providers/available'] = {
      status: 200,
      body: [makeAvailableProfile()],
    };
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Only unregistered providers are offered.')).toBeInTheDocument();
    expect(
      mock.mock.calls.filter(([p]) => p === '/api/admin/shared-providers/available'),
    ).toHaveLength(2);
  });

  it('submitting without picking a provider shows the message and the toggle is aria-invalid', async () => {
    const mock = stubApi({
      'GET /api/admin/shared-providers/available': {
        status: 200,
        body: [makeAvailableProfile()],
      },
    });
    render(<SharedProviderModal onClose={vi.fn()} onSaved={vi.fn()} />);
    await screen.findByText('Only unregistered providers are offered.');
    fireEvent.click(screen.getByRole('button', { name: 'Register' }));
    // The provider error renders as the helper text (no colour-only signal)
    // and the toggle carries aria-invalid for assistive tech.
    expect(await screen.findByText('Pick a gateway provider.')).toBeInTheDocument();
    const toggle = document.getElementById('shared-provider-profile') as HTMLElement;
    expect(toggle).toHaveAttribute('aria-invalid', 'true');
    expect(toggle).toHaveAttribute('aria-describedby', 'shared-provider-profile-helper');
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it('submitting without an env var renders the env-var error and the toggle is aria-invalid', async () => {
    await mountAndPick();
    fireEvent.click(screen.getByRole('checkbox', { name: 'maas.example.com' }));
    fireEvent.click(screen.getByRole('button', { name: 'Register' }));
    // The env-var error renders as the helper text (no colour-only signal)
    // and the toggle carries aria-invalid + a described-by link for
    // assistive tech — the profile-toggle pattern.
    expect(
      await screen.findByText('Pick one of the profile\u2019s credential env vars.'),
    ).toBeInTheDocument();
    const toggle = document.getElementById('shared-provider-envvar') as HTMLElement;
    expect(toggle).toHaveAttribute('aria-invalid', 'true');
    expect(toggle).toHaveAttribute('aria-describedby', 'shared-provider-envvar-helper');
  });

  it('an instance whose type has no live profile stays listed, disabled, with its reason', async () => {
    stubApi({
      'GET /api/admin/shared-providers/available': {
        status: 200,
        body: [
          makeAvailableProfile({
            providerName: 'github',
            type: 'github-https',
            displayName: 'github', // the profile fallback — the instance name
            profileFound: false,
            hosts: [],
            envVars: [],
          }),
        ],
      },
    });
    render(<SharedProviderModal onClose={vi.fn()} onSaved={vi.fn()} />);
    await screen.findByText('Only unregistered providers are offered.');
    fireEvent.click(screen.getByRole('button', { name: 'Provider' }));
    const listbox = await screen.findByRole('listbox', { name: 'Gateway providers' });
    // The instance name is the visible label; the reason rides the option's
    // description — the picker never silently hides a gateway provider.
    const option = within(listbox).getByText('github');
    expect(option).toBeInTheDocument();
    expect(
      within(listbox).getByText(
        'No live profile of this provider\u2019s type — registration is refused.',
      ),
    ).toBeInTheDocument();
    expect(option.closest('button')).toHaveAttribute('disabled');
  });

  it('validation errors for the host/env-var picks, then a successful save', async () => {
    // The POST reply must ride the mount stub — mountAndPick snapshots the
    // handlers object at mount time.
    const { mock, onSaved } = await mountAndPick({
      'POST /api/admin/shared-providers': {
        status: 201,
        body: makeSharedProvider({ displayName: 'Claude shared' }),
      },
    });
    const hostBox = screen.getByRole('checkbox', { name: 'maas.example.com' });
    fireEvent.click(hostBox); // check
    fireEvent.click(hostBox); // uncheck — the empty set is what the guarded submit refuses
    fireEvent.click(screen.getByRole('button', { name: 'Register' }));
    expect(
      await screen.findByText('Select at least one of the profile\u2019s endpoint hosts.'),
    ).toBeInTheDocument();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
    // Fix the form and save: the exact body, then onSaved.
    fireEvent.click(hostBox);
    fireEvent.click(screen.getByRole('button', { name: 'Credential env var' }));
    fireEvent.click(
      await screen
        .findByRole('listbox', { name: 'Credential env vars' })
        .then((l) => within(l).getByText('ANTHROPIC_AUTH_TOKEN')),
    );
    fireEvent.change(screen.getByLabelText('Display name', { exact: false }), {
      target: { value: 'Claude shared' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Register' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    const call = mock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      providerName: 'm8-ccbox-claude-maas',
      displayName: 'Claude shared',
      harness: null,
      hosts: ['maas.example.com'],
      envVar: 'ANTHROPIC_AUTH_TOKEN',
    });
  });

  it('a 409 shared_provider_exists shows the server message and keeps the modal open', async () => {
    const onClose = vi.fn();
    stubApi({
      'GET /api/admin/shared-providers/available': {
        status: 200,
        body: [makeAvailableProfile()],
      },
      'POST /api/admin/shared-providers': {
        status: 409,
        body: {
          error: {
            code: 'shared_provider_exists',
            message: 'a shared provider with this name exists',
          },
        },
      },
    });
    render(<SharedProviderModal onClose={onClose} onSaved={vi.fn()} />);
    await screen.findByText('Only unregistered providers are offered.');
    fireEvent.click(screen.getByRole('button', { name: 'Provider' }));
    fireEvent.click(
      await screen
        .findByRole('listbox', { name: 'Gateway providers' })
        .then((l) => within(l).getByText('Claude (MaaS)')),
    );
    const hostBox = await screen.findByRole('checkbox', { name: 'maas.example.com' });
    fireEvent.click(hostBox);
    fireEvent.click(screen.getByRole('button', { name: 'Credential env var' }));
    fireEvent.click(
      await screen
        .findByRole('listbox', { name: 'Credential env vars' })
        .then((l) => within(l).getByText('ANTHROPIC_AUTH_TOKEN')),
    );
    fireEvent.change(screen.getByLabelText('Display name', { exact: false }), {
      target: { value: 'Claude shared' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Register' }));
    expect(await screen.findByText('a shared provider with this name exists')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  // #342 — a picked env var carried by a harness platform provider shows
  // the warning inline; registration still submits (warn, never block).
  it('warns when the picked env var collides with a platform provider, and still saves', async () => {
    const { onSaved } = await mountAndPick({
      'POST /api/admin/shared-providers': {
        status: 201,
        body: makeSharedProvider({ displayName: 'Claude shared' }),
      },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: 'maas.example.com' }));
    fireEvent.click(screen.getByRole('button', { name: 'Credential env var' }));
    fireEvent.click(
      await screen
        .findByRole('listbox', { name: 'Credential env vars' })
        .then((l) => within(l).getByText('ANTHROPIC_AUTH_TOKEN')),
    );
    expect(
      await screen.findByText('This env var collides with a platform provider'),
    ).toBeInTheDocument();
    expect(screen.getByText(/An agent of ccbox cannot attach this provider/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Display name', { exact: false }), {
      target: { value: 'Claude shared' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Register' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it('shows no warning for a non-colliding env var', async () => {
    await mountAndPick({
      'GET /api/admin/shared-providers/available': {
        status: 200,
        body: [makeAvailableProfile({ envVars: ['CUSTOM_TOOL_KEY'] })],
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Credential env var' }));
    fireEvent.click(
      await screen
        .findByRole('listbox', { name: 'Credential env vars' })
        .then((l) => within(l).getByText('CUSTOM_TOOL_KEY')),
    );
    expect(
      screen.queryByText('This env var collides with a platform provider'),
    ).not.toBeInTheDocument();
  });
});
