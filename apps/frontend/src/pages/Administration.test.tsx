// #94 — the Administration page's Quotas section: renders the singleton's
// values, Save PUTs only the changed fields and toasts, a load failure shows
// the inline alert. The page itself is route-guarded (`requiredRole:
// 'admin'`), so the non-admin case asserts through the real guard — Access
// denied, no Quotas section (invariant 8 stays backend-side; the route guard
// only hides the form).
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { type StubReply, stubApi } from '../test/api';
import { authenticatedApi, ME_ADMIN, makeHarnessEntry, makeQuotasUsage } from '../test/fixtures';
import { renderWithProviders } from '../test/renderWithProviders';

afterEach(() => {
  vi.unstubAllGlobals();
});

function adminHandlers(extra: Record<string, StubReply> = {}): Record<string, StubReply> {
  return authenticatedApi(ME_ADMIN, {
    'GET /api/admin/harnesses': { status: 200, body: [makeHarnessEntry()] },
    'GET /api/quotas': { status: 200, body: makeQuotasUsage() },
    // #92 — the page mounts the shared provider/volume registry sections
    // between the catalog and the policy block; without these stubs every
    // test mounts them into 404 alerts (the #91 precedent below).
    'GET /api/admin/shared-providers': { status: 200, body: [] },
    'GET /api/admin/shared-volumes': { status: 200, body: [] },
    // #143 — the page mounts the admin kept-volumes section beside the
    // quotas one; without this stub it mounts into a 404 alert.
    'GET /api/admin/kept-volumes': { status: 200, body: { volumes: [], truncated: false } },
    // The page mounts the #91 policy section beside the quotas one; a test
    // that fails only the quotas read must not fail the policy load too
    // (two Retry buttons would defeat getByRole below). The env-open body
    // is the GlobalNetworkPolicySection.test.tsx ENV_OPEN shape.
    'GET /api/admin/network-policy': {
      status: 200,
      body: {
        mode: 'open',
        allowedHosts: [],
        blockedHosts: [],
        updatedBy: null,
        updatedAt: null,
        source: 'env',
      },
    },
    ...extra,
  });
}

describe('Administration page shared registries (#92)', () => {
  it('renders both registry section headings for an admin', async () => {
    stubApi(adminHandlers());
    renderWithProviders(<App />, { route: '/administration' });
    expect(await screen.findByText('Shared providers')).toBeInTheDocument();
    expect(await screen.findByText('Shared volumes')).toBeInTheDocument();
  });
});

describe('Administration page Quotas section (#94)', () => {
  /** The page mounts the #91 policy section beside the quotas one; every
   *  section-internal query (Save/Retry buttons, inputs) must be scoped to
   *  the Quotas card so the sibling's controls never collide. */
  function quotasSection(): HTMLElement {
    const heading = screen.getByText('Quotas');
    let node: HTMLElement | null = heading;
    while (node !== null && !node.classList.contains('pf-v6-c-card')) {
      node = node.parentElement;
    }
    if (node === null) {
      throw new Error('Quotas card not found');
    }
    return node;
  }

  it('renders the singleton values in all three inputs', async () => {
    stubApi(adminHandlers());
    renderWithProviders(<App />, { route: '/administration' });
    const section = within(await screen.findByText('Quotas').then(quotasSection));
    const agents = (await section.findByLabelText('Maximum agents per user')) as HTMLInputElement;
    const running = (await section.findByLabelText(
      'Maximum running agents per user',
    )) as HTMLInputElement;
    const kept = (await section.findByLabelText(
      'Maximum kept volumes per user',
    )) as HTMLInputElement;
    expect(agents.value).toBe('5');
    expect(running.value).toBe('2');
    expect(kept.value).toBe('5');
  });

  it('Save PUTs only the changed kept-volume field and re-seeds all three (#143)', async () => {
    const handlers = adminHandlers();
    const mock = stubApi(handlers);
    renderWithProviders(<App />, { route: '/administration' });
    const section = within(await screen.findByText('Quotas').then(quotasSection));
    const kept = await section.findByLabelText('Maximum kept volumes per user');
    fireEvent.change(kept, { target: { value: '3' } });
    handlers['PUT /api/admin/quotas'] = {
      status: 200,
      body: { maxAgentsPerUser: 5, maxRunningAgentsPerUser: 2, maxKeptVolumesPerUser: 3 },
    };
    fireEvent.click(section.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(mock).toHaveBeenCalledWith(
        '/api/admin/quotas',
        expect.objectContaining({ method: 'PUT' }),
      ),
    );
    const init = mock.mock.calls.find(([p]) => p === '/api/admin/quotas')?.[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({ maxKeptVolumesPerUser: 3 });
    expect(await screen.findByText('Quotas saved')).toBeInTheDocument();
    expect(
      (section.getByLabelText('Maximum kept volumes per user') as HTMLInputElement).value,
    ).toBe('3');
  });

  it('Save PUTs only the changed field and toasts success', async () => {
    const handlers = adminHandlers();
    const mock = stubApi(handlers);
    renderWithProviders(<App />, { route: '/administration' });
    const section = within(await screen.findByText('Quotas').then(quotasSection));
    const agents = await section.findByLabelText('Maximum agents per user');
    fireEvent.change(agents, { target: { value: '9' } });
    handlers['PUT /api/admin/quotas'] = {
      status: 200,
      body: { maxAgentsPerUser: 9, maxRunningAgentsPerUser: 2, maxKeptVolumesPerUser: 5 },
    };
    fireEvent.click(section.getByRole('button', { name: 'Save' }));
    const init = mock.mock.calls.find(([p]) => p === '/api/admin/quotas')?.[1] as RequestInit;
    await waitFor(() =>
      expect(mock).toHaveBeenCalledWith(
        '/api/admin/quotas',
        expect.objectContaining({ method: 'PUT' }),
      ),
    );
    expect(JSON.parse(String(init.body))).toEqual({ maxAgentsPerUser: 9 });
    expect(await screen.findByText('Quotas saved')).toBeInTheDocument();
  });

  it('a failed save toasts the server message and reloads the section', async () => {
    const handlers = adminHandlers({
      'PUT /api/admin/quotas': {
        status: 500,
        body: { error: { code: 'internal', message: 'db write failed' } },
      },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: '/administration' });
    const section = within(await screen.findByText('Quotas').then(quotasSection));
    const agents = await section.findByLabelText('Maximum agents per user');
    fireEvent.change(agents, { target: { value: '9' } });
    fireEvent.click(section.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('db write failed')).toBeInTheDocument();
    // The section reloads the stored values (the third field also shows 5,
    // so the assertion is scoped to the agents input).
    expect(
      ((await section.findByLabelText('Maximum agents per user')) as HTMLInputElement).value,
    ).toBe('5');
  });

  it('a load failure shows the inline alert with a Retry', async () => {
    stubApi(
      adminHandlers({
        'GET /api/quotas': {
          status: 500,
          body: { error: { code: 'internal', message: 'quotas read failed' } },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/administration' });
    expect(await screen.findByText('quotas read failed')).toBeInTheDocument();
    expect(within(quotasSection()).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('invalid input disables Save', async () => {
    stubApi(adminHandlers());
    renderWithProviders(<App />, { route: '/administration' });
    const section = within(await screen.findByText('Quotas').then(quotasSection));
    const agents = await section.findByLabelText('Maximum agents per user');
    fireEvent.change(agents, { target: { value: '-3' } });
    expect(section.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(agents, { target: { value: 'abc' } });
    expect(section.getByRole('button', { name: 'Save' })).toBeDisabled();
    // Review r1 low: the shared QUOTAS_MAX_VALUE bound is enforced in the
    // form, not only by the backend's 400 toast.
    fireEvent.change(agents, { target: { value: '10001' } });
    expect(section.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('a non-admin sees Access denied and no Quotas section', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<App />, { route: '/administration' });
    expect(await screen.findByRole('heading', { name: 'Access denied' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Maximum agents per user')).not.toBeInTheDocument();
  });
});

describe('Administration page policy advisor indicator (#112 slice b, riding #93)', () => {
  it('renders the gateway-wide advisor status card with the manual-approval copy', async () => {
    stubApi(adminHandlers());
    renderWithProviders(<App />, { route: '/administration' });
    expect(await screen.findByText('Policy advisor')).toBeInTheDocument();
    expect(
      screen.getByText(/agents may ask for network access; every proposal needs manual approval/),
    ).toBeInTheDocument();
    // The static card points at the per-agent review surface.
    expect(screen.getByText(/pending network requests/)).toBeInTheDocument();
  });

  it('a non-admin sees Access denied and no advisor card', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<App />, { route: '/administration' });
    expect(await screen.findByRole('heading', { name: 'Access denied' })).toBeInTheDocument();
    expect(screen.queryByText('Policy advisor')).not.toBeInTheDocument();
  });
});
