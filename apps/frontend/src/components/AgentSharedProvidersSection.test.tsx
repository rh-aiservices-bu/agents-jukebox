import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type StubReply, stubApi } from '@agents-jukebox/client-logic/testing';
import { makeSharedProvider } from '../test/fixtures';
import { AgentSharedProvidersSection } from './AgentSharedProvidersSection';

afterEach(() => {
  vi.unstubAllGlobals();
});

// #92 — the Configuration tab's shared-provider attachments: attached chips
// (display names), a canManage-gated attach picker over `available`, a chip
// remove and an attach both PUT the full replace-set, and a successful PUT
// fires `onChanged` (the restart-banner contract: the PUT bumps
// configVersion server-side).
const AGENT_ID = '11111111-1111-4111-8111-111111111111';

function attachedUrl(): string {
  return `/api/agents/${AGENT_ID}/shared-providers`;
}

function summary(over: Partial<ReturnType<typeof makeSharedProvider>> = {}) {
  const { createdBy: _createdBy, createdAt: _createdAt, ...rest } = makeSharedProvider(over);
  return rest;
}

function renderSection(canManage = true, onChanged?: () => void): void {
  render(
    <AgentSharedProvidersSection agentId={AGENT_ID} canManage={canManage} onChanged={onChanged} />,
  );
}

describe('AgentSharedProvidersSection', () => {
  it('renders the attached chips as display names and the empty state otherwise', async () => {
    stubApi({
      [`GET ${attachedUrl()}`]: {
        status: 200,
        body: {
          attached: [
            summary(),
            summary({ providerName: 'm8-qcbox-qwen-maas', displayName: 'Qwen (MaaS)' }),
          ],
          available: [],
        },
      },
    });
    renderSection();
    expect(await screen.findByText('Claude (MaaS)')).toBeInTheDocument();
    expect(screen.getByText('Qwen (MaaS)')).toBeInTheDocument();
  });

  it('an empty registry shows the empty sentence and keeps the picker for a manager', async () => {
    stubApi({
      [`GET ${attachedUrl()}`]: { status: 200, body: { attached: [], available: [] } },
    });
    renderSection();
    expect(
      await screen.findByText('No shared providers are attached to this agent.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Attach a shared provider' })).toBeInTheDocument();
  });

  it('canManage=false hides the picker and the chips have no remove', async () => {
    stubApi({
      [`GET ${attachedUrl()}`]: {
        status: 200,
        body: {
          attached: [summary()],
          available: [summary()],
        },
      },
    });
    renderSection(false);
    expect(await screen.findByText('Claude (MaaS)')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Attach a shared provider' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /remove/i })).not.toBeInTheDocument();
  });

  it('attach PUTs the replace-set with the picked name and fires onChanged', async () => {
    const onChanged = vi.fn();
    // stubApi reads the handlers object by reference, but the PUT reply must
    // exist before the click: the re-render's PUT fires synchronously inside
    // fireEvent (act), so a post-click mutation races the lookup.
    const mock = stubApi({
      [`GET ${attachedUrl()}`]: { status: 200, body: { attached: [], available: [summary()] } },
      [`PUT ${attachedUrl()}`]: {
        status: 200,
        body: { attached: [summary()], available: [] },
      },
    });
    renderSection(true, onChanged);
    fireEvent.click(await screen.findByRole('button', { name: 'Attach a shared provider' }));
    const listbox = await screen.findByRole('listbox', { name: 'Available shared providers' });
    fireEvent.click(within(listbox).getByText('Claude (MaaS)'));
    await waitFor(() =>
      expect(mock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true),
    );
    const call = mock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(call?.[0]).toBe(attachedUrl());
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      providerNames: ['m8-ccbox-claude-maas'],
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
    // The section re-renders from the PUT response.
    expect(screen.getByText('Claude (MaaS)')).toBeInTheDocument();
  });

  it('a chip remove PUTs the set without the removed name', async () => {
    const handlers: Record<string, StubReply> = {
      [`GET ${attachedUrl()}`]: {
        status: 200,
        body: {
          attached: [
            summary(),
            summary({ providerName: 'm8-qcbox-qwen-maas', displayName: 'Qwen (MaaS)' }),
          ],
          available: [],
        },
      },
      // A successful remove re-renders from the PUT response. Without this
      // stub the fallback 404 makes the component's catch refresh the list
      // from a late microtask (#274), which both misnames this case and lets
      // the reload land after the file's afterEach unstubs fetch.
      [`PUT ${attachedUrl()}`]: {
        status: 200,
        body: {
          attached: [summary({ providerName: 'm8-qcbox-qwen-maas', displayName: 'Qwen (MaaS)' })],
          available: [summary()],
        },
      },
    };
    const mock = stubApi(handlers);
    renderSection();
    await screen.findByText('Qwen (MaaS)');
    // The chip's remove is the Label's onClose button; PF6 names it after
    // the chip's content ("Close <children>"), so query by accessible name
    // — no PatternFly implementation classes.
    fireEvent.click(screen.getByRole('button', { name: 'Close Claude (MaaS)' }));
    await waitFor(() =>
      expect(mock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true),
    );
    const call = mock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ providerNames: ['m8-qcbox-qwen-maas'] });
    // The PUT response re-renders the chips; settle it before the test ends so
    // no state update outlives the stub.
    await waitFor(() => expect(screen.queryByText('Claude (MaaS)')).not.toBeInTheDocument());
  });

  it('a 400 shared_provider_not_registered shows the gone message', async () => {
    const mock = stubApi({
      [`GET ${attachedUrl()}`]: {
        status: 200,
        body: { attached: [], available: [summary()] },
      },
      [`PUT ${attachedUrl()}`]: {
        status: 400,
        body: {
          error: {
            code: 'shared_provider_not_registered',
            message: 'not registered',
          },
        },
      },
    });
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Attach a shared provider' }));
    const listbox = await screen.findByRole('listbox', { name: 'Available shared providers' });
    fireEvent.click(within(listbox).getByText('Claude (MaaS)'));
    expect(
      await screen.findByText('This shared provider is no longer registered. Pick another.'),
    ).toBeInTheDocument();
    // The failed PUT re-reads the list (the catch's `refresh`). That reload is
    // dispatched from an async catch, so its render can land after this test
    // returns — i.e. after the file's `afterEach` unstubs fetch, leaking a real
    // GET (#274). Settling it here keeps the request on the stub and pins the
    // re-read contract.
    await waitFor(() =>
      expect(mock.mock.calls.filter(([, init]) => (init?.method ?? 'GET') === 'GET')).toHaveLength(
        2,
      ),
    );
  });

  it('a load failure shows the inline alert with Retry', async () => {
    stubApi({
      [`GET ${attachedUrl()}`]: {
        status: 503,
        body: {
          error: {
            code: 'shared_registry_unavailable',
            message: 'the shared registries are unavailable',
          },
        },
      },
    });
    renderSection();
    expect(await screen.findByText('the shared registries are unavailable')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});
