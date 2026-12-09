// #390 — the owner-only Telegram Channel section: the 404-hidden state, the
// mint → code → expiry → Open Telegram flow (no code in any URL), the pending
// claim Confirm/Deny pair, the linked-account Unlink modal, the error
// mapping and the 3 s poll that stops after a link and on unmount.

import type { TelegramChannelState } from '@agents-jukebox/shared';
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../test/renderWithProviders';
import { AgentTelegramChannelSection } from './AgentTelegramChannelSection';

const AGENT_ID = '11111111-1111-4111-8111-111111111111';

function channelState(overrides: Partial<TelegramChannelState> = {}): TelegramChannelState {
  return {
    mode: 'notifications',
    botUsername: 'agents_jukebox_bot',
    links: [],
    pendingClaims: [],
    ...overrides,
  };
}

function json(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

interface Stub {
  calls: Array<{ url: string; method: string }>;
  getCount: () => number;
  state: { current: TelegramChannelState | 404 };
  confirmReply: { status: number; body: unknown };
  unlinkReply: { status: number; body: unknown };
  mintReply: { status: number; body: unknown };
}

function stub(options?: {
  initial?: TelegramChannelState | 404;
  confirmReply?: { status: number; body: unknown };
  unlinkReply?: { status: number; body: unknown };
  mintReply?: { status: number; body: unknown };
}): Stub {
  const current: { current: TelegramChannelState | 404 } = {
    current: options?.initial ?? channelState(),
  };
  const calls: Array<{ url: string; method: string }> = [];
  const confirmReply = options?.confirmReply ?? { status: 200, body: { link: {} } };
  const unlinkReply = options?.unlinkReply ?? { status: 204, body: {} };
  const mintReply = options?.mintReply ?? {
    status: 201,
    body: {
      code: 'ABCDEFGH1K',
      expiresAt: '2026-12-08T12:10:00.000Z',
      botUsername: 'agents_jukebox_bot',
    },
  };
  const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    if (method === 'GET' && url.endsWith('/channels/telegram')) {
      return current.current === 404
        ? json({ error: { code: 'agent_not_found', message: 'not found' } }, 404)
        : json(current.current);
    }
    if (method === 'POST' && url.endsWith('/link-codes')) {
      return json(mintReply.body, mintReply.status);
    }
    if (method === 'POST' && url.includes('/claims/') && url.endsWith('/confirm')) {
      if (confirmReply.status === 200) {
        current.current = channelState({
          links: [
            {
              id: 'linked-1',
              telegramUserId: '424242',
              telegramUsername: 'alice_tg',
              createdAt: '2026-12-08T12:00:00.000Z',
            },
          ],
        });
      }
      return json(confirmReply.body, confirmReply.status);
    }
    if (method === 'POST' && url.includes('/claims/') && url.endsWith('/deny')) {
      current.current = channelState();
      return json({}, 204);
    }
    if (method === 'DELETE' && url.includes('/links/')) {
      const linkId = url.split('/links/')[1];
      if (unlinkReply.status === 204 && current.current !== 404) {
        current.current = channelState({
          links: current.current.links.filter((link) => link.id !== linkId),
        });
      }
      return json(unlinkReply.body, unlinkReply.status);
    }
    return json({ error: { code: 'route_not_found', message: 'not stubbed' } }, 404);
  });
  vi.stubGlobal('fetch', mock);
  return {
    calls,
    getCount: () => calls.filter((call) => call.method === 'GET').length,
    state: current,
    confirmReply,
    unlinkReply,
    mintReply,
  };
}

async function render() {
  return renderWithProviders(<AgentTelegramChannelSection agentId={AGENT_ID} />);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('AgentTelegramChannelSection (#390)', () => {
  it('renders nothing when the channel is off (GET 404)', async () => {
    const s = stub({ initial: 404 });
    await render();
    await vi.waitFor(() => expect(s.getCount()).toBeGreaterThan(0));
    await vi.waitFor(() =>
      expect(screen.queryByText('Telegram notifications')).not.toBeInTheDocument(),
    );
  });

  it('mints a code on Link Telegram, shows it with the expiry, and no href carries it', async () => {
    stub();
    await render();
    fireEvent.click(await screen.findByRole('button', { name: 'Link Telegram' }));
    expect(await screen.findByDisplayValue('ABCDEFGH1K')).toBeInTheDocument();
    expect(
      screen.getByText(/Send this code to @agents_jukebox_bot in a direct message/),
    ).toBeInTheDocument();
    expect(screen.getByText(/It expires at/)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Open Telegram' });
    expect(link).toHaveAttribute('href', 'https://t.me/agents_jukebox_bot');
    expect(link.getAttribute('href')).not.toContain('ABCDEFGH1K');
    expect(link.getAttribute('href')).not.toContain('start');
  });

  it('names no bot and renders no t.me link when botUsername is null', async () => {
    stub({
      initial: channelState({ botUsername: null }),
      mintReply: {
        status: 201,
        body: { code: 'ABCDEFGH1K', expiresAt: '2026-12-08T12:10:00.000Z', botUsername: null },
      },
    });
    await render();
    fireEvent.click(await screen.findByRole('button', { name: 'Link Telegram' }));
    expect(await screen.findByDisplayValue('ABCDEFGH1K')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open Telegram' })).not.toBeInTheDocument();
    expect(screen.getByText(/Send this code to the bot in a direct message/)).toBeInTheDocument();
  });

  it('shows a pending claim with its exact account; Confirm POSTs and the link appears; Deny POSTs and the claim goes', async () => {
    const pending = channelState({
      pendingClaims: [
        {
          id: '22222222-2222-4222-8222-222222222222',
          telegramUserId: '424242',
          telegramUsername: 'alice_tg',
          createdAt: '2026-12-08T12:00:00.000Z',
          expiresAt: '2026-12-08T12:15:00.000Z',
        },
      ],
    });
    stub({ initial: pending });
    await render();
    expect(await screen.findByText(/@alice_tg/)).toBeInTheDocument();
    expect(screen.getByText('424242')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('button', { name: 'Unlink' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument();
  });

  it('Deny removes the pending claim', async () => {
    const s = stub({
      initial: channelState({
        pendingClaims: [
          {
            id: '33333333-3333-4333-8333-333333333333',
            telegramUserId: '55555',
            telegramUsername: null,
            createdAt: '2026-12-08T12:00:00.000Z',
            expiresAt: '2026-12-08T12:15:00.000Z',
          },
        ],
      }),
    });
    await render();
    expect(await screen.findByText('55555')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    await vi.waitFor(() =>
      expect(s.calls.some((call) => call.method === 'POST' && call.url.endsWith('/deny'))).toBe(
        true,
      ),
    );
    await vi.waitFor(() => expect(screen.queryByText('55555')).not.toBeInTheDocument());
  });

  it('keeps Link Telegram available to mint again after the shown code expired', async () => {
    const s = stub({
      mintReply: {
        status: 201,
        body: { code: 'ABCDEFGH1K', expiresAt: '2020-01-01T00:00:00.000Z', botUsername: null },
      },
    });
    await render();
    fireEvent.click(await screen.findByRole('button', { name: 'Link Telegram' }));
    expect(await screen.findByDisplayValue('ABCDEFGH1K')).toBeInTheDocument();
    expect(screen.getByText(/It expires at/)).toBeInTheDocument();

    // The expired code is still displayed; a reload is not needed to mint.
    const mint = screen.getByRole('button', { name: 'Link Telegram' });
    expect(mint).toBeEnabled();
    fireEvent.click(mint);
    await vi.waitFor(() =>
      expect(
        s.calls.filter((call) => call.method === 'POST' && call.url.endsWith('/link-codes')),
      ).toHaveLength(2),
    );
  });

  it('keeps Link Telegram available to mint again after a pending claim is denied', async () => {
    const s = stub({
      initial: channelState({
        pendingClaims: [
          {
            id: '66666666-6666-4666-8666-666666666666',
            telegramUserId: '77777',
            telegramUsername: null,
            createdAt: '2026-12-08T12:00:00.000Z',
            expiresAt: '2026-12-08T12:15:00.000Z',
          },
        ],
      }),
    });
    await render();
    expect(await screen.findByText('77777')).toBeInTheDocument();
    // The code that produced the claim is not tracked in this state; the
    // owner mints one, the pending claim is denied, and minting stays open.
    fireEvent.click(screen.getByRole('button', { name: 'Link Telegram' }));
    expect(await screen.findByDisplayValue('ABCDEFGH1K')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    await vi.waitFor(() => expect(screen.queryByText('77777')).not.toBeInTheDocument());
    const mint = screen.getByRole('button', { name: 'Link Telegram' });
    expect(mint).toBeEnabled();
    const before = s.calls.filter(
      (call) => call.method === 'POST' && call.url.endsWith('/link-codes'),
    ).length;
    fireEvent.click(mint);
    await vi.waitFor(() =>
      expect(
        s.calls.filter((call) => call.method === 'POST' && call.url.endsWith('/link-codes')),
      ).toHaveLength(before + 1),
    );
  });

  it('lists two linked accounts; one Unlink modal deletes just that row; a 404 link_not_found refreshes', async () => {
    const s = stub({
      initial: channelState({
        links: [
          {
            id: 'link-1',
            telegramUserId: '11111',
            telegramUsername: 'one_tg',
            createdAt: '2026-12-08T12:00:00.000Z',
          },
          {
            id: 'link-2',
            telegramUserId: '22222',
            telegramUsername: null,
            createdAt: '2026-12-08T12:01:00.000Z',
          },
        ],
      }),
      unlinkReply: { status: 404, body: { error: { code: 'link_not_found', message: 'gone' } } },
    });
    await render();
    expect(await screen.findByText(/@one_tg/)).toBeInTheDocument();
    expect(screen.getByText('22222')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Unlink' })[0] as HTMLElement);
    expect(await screen.findByText(/Unlink @one_tg from this agent/)).toBeInTheDocument();
    const before = s.getCount();
    fireEvent.click(screen.getAllByRole('button', { name: 'Unlink' }).at(-1) as HTMLElement);
    await vi.waitFor(() =>
      expect(
        s.calls.some((call) => call.method === 'DELETE' && call.url.endsWith('/links/link-1')),
      ).toBe(true),
    );
    // The 404 mapping refreshes the list instead of leaving a stale row.
    await vi.waitFor(() => expect(s.getCount()).toBeGreaterThan(before));
  });

  it('maps a 409 confirm to its alert and reloads', async () => {
    const s = stub({
      initial: channelState({
        pendingClaims: [
          {
            id: '44444444-4444-4444-8444-444444444444',
            telegramUserId: '424242',
            telegramUsername: null,
            createdAt: '2026-12-08T12:00:00.000Z',
            expiresAt: '2026-12-08T12:15:00.000Z',
          },
        ],
      }),
      confirmReply: {
        status: 409,
        body: { error: { code: 'telegram_link_exists', message: 'exists' } },
      },
    });
    await render();
    const before = s.getCount();
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    expect(
      await screen.findByText('This agent already has a linked Telegram account.'),
    ).toBeInTheDocument();
    await vi.waitFor(() => expect(s.getCount()).toBeGreaterThan(before));
  });

  it('maps a 404 confirm to "That claim is no longer available." and reloads', async () => {
    const s = stub({
      initial: channelState({
        pendingClaims: [
          {
            id: '55555555-5555-4555-8555-555555555555',
            telegramUserId: '424242',
            telegramUsername: null,
            createdAt: '2026-12-08T12:00:00.000Z',
            expiresAt: '2026-12-08T12:15:00.000Z',
          },
        ],
      }),
      confirmReply: { status: 404, body: { error: { code: 'claim_not_found', message: 'gone' } } },
    });
    await render();
    const before = s.getCount();
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('That claim is no longer available.')).toBeInTheDocument();
    await vi.waitFor(() => expect(s.getCount()).toBeGreaterThan(before));
  });

  it('polls every 3 s while a code is shown, stops after a link, and never writes state after unmount', async () => {
    vi.useFakeTimers();
    const s = stub();
    const { unmount } = await render();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Link Telegram' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    const initial = s.getCount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(s.getCount()).toBeGreaterThan(initial);

    // A link appears: the poll refreshes once more and then stops.
    s.state.current = channelState({
      links: [
        {
          id: 'link-1',
          telegramUserId: '424242',
          telegramUsername: null,
          createdAt: '2026-12-08T12:00:00.000Z',
        },
      ],
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByRole('button', { name: 'Unlink' })).toBeInTheDocument();
    const afterLink = s.getCount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(s.getCount()).toBe(afterLink);

    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(s.getCount()).toBe(afterLink);
  });
});
