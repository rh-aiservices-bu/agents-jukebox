import type { AgentDetail } from '@agents-jukebox/shared';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotificationProvider } from '../contexts/NotificationContext';
import {
  USER_LOOKUP_RATE_LIMITED_MESSAGE,
  USER_LOOKUP_UNAVAILABLE_MESSAGE,
  USER_NOT_FOUND_MESSAGE,
} from '@agents-jukebox/client-logic/agentApi';
import { GROUP_PATH_INVALID } from '@agents-jukebox/client-logic/agentValidation';
import { stubApi } from '@agents-jukebox/client-logic/testing';
import { AGENT_OWNED, ME_USER } from '../test/fixtures';
import { renderWithProviders } from '../test/renderWithProviders';
import { AgentSharingTab } from './AgentSharingTab';

// #135 — a UUID-shaped value is added directly as a sub (no lookup); any
// other string is a username and goes through the exact-match lookup.
const USER_SUB = '11111111-1111-4111-8111-111111111111';
const OTHER_USER_SUB = '22222222-2222-4222-8222-222222222222';
const PENDING_SUB = '33333333-3333-4333-8333-333333333333';

function agentWithShares(shares: AgentDetail['shares']): AgentDetail {
  return { ...AGENT_OWNED, shares };
}

// `rerender` replaces the whole render root, so each call wraps the component
// in the same provider stack `renderWithProviders` would.
function tab(a: AgentDetail) {
  return (
    <NotificationProvider>
      <MemoryRouter>
        <AgentSharingTab agent={a} currentSub={ME_USER.sub} onSaved={vi.fn()} />
      </MemoryRouter>
    </NotificationProvider>
  );
}

function lookupCalls(mock: { mock: { calls: Array<[unknown, RequestInit?]> } }): string[] {
  return mock.mock.calls
    .filter(
      ([input, init]) => (init?.method ?? 'GET') === 'GET' && String(input).includes('user-lookup'),
    )
    .map(([input]) => String(input));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AgentSharingTab', () => {
  it('lists existing shares, showing the caller as "you" and a group by its full path', () => {
    const agent = agentWithShares([
      { principalType: 'user', principal: ME_USER.sub, grantedBy: ME_USER.sub, createdAt: 'now' },
      { principalType: 'group', principal: '/team-a', grantedBy: ME_USER.sub, createdAt: 'now' },
    ]);
    renderWithProviders(
      <AgentSharingTab agent={agent} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    expect(screen.getByText('you')).toBeInTheDocument();
    expect(screen.getByText('/team-a')).toBeInTheDocument();
  });

  it('renders a saved share by its principalName, and a nameless one by its sub', () => {
    const agent = agentWithShares([
      {
        principalType: 'user',
        principal: OTHER_USER_SUB,
        principalName: 'alice2',
        grantedBy: ME_USER.sub,
        createdAt: 'now',
      },
      { principalType: 'user', principal: USER_SUB, grantedBy: ME_USER.sub, createdAt: 'now' },
    ]);
    renderWithProviders(
      <AgentSharingTab agent={agent} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    expect(screen.getByText('alice2')).toBeInTheDocument();
    expect(screen.queryByText(OTHER_USER_SUB)).not.toBeInTheDocument();
    expect(screen.getByText(USER_SUB)).toBeInTheDocument();
  });

  it('the caller still reads "you" even when a stale name rides the share', () => {
    const agent = agentWithShares([
      {
        principalType: 'user',
        principal: ME_USER.sub,
        principalName: 'old-name',
        grantedBy: ME_USER.sub,
        createdAt: 'now',
      },
    ]);
    renderWithProviders(
      <AgentSharingTab agent={agent} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    expect(screen.getByText('you')).toBeInTheDocument();
    expect(screen.queryByText('old-name')).not.toBeInTheDocument();
  });

  it('shows the explanation alert mentioning storage, credentials and the session', () => {
    renderWithProviders(
      <AgentSharingTab agent={agentWithShares([])} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    const alert = screen.getByText('Sharing shares everything').closest('[class*=alert]');
    expect(alert).toBeTruthy();
    expect(
      screen.getByText(/its storage, its credentials and its live terminal/),
    ).toBeInTheDocument();
  });

  it('adds a pasted sub and shows the updated counter with Save enabled', () => {
    renderWithProviders(
      <AgentSharingTab agent={agentWithShares([])} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText('Share with: user'), {
      target: { value: USER_SUB },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText(USER_SUB)).toBeInTheDocument();
    expect(screen.getByText('1 of 100')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save sharing' })).toBeEnabled();
  });

  it('a username lookup adds the sub and displays the returned username', async () => {
    const agent = agentWithShares([]);
    const mock = stubApi({
      [`GET /api/agents/${agent.id}/user-lookup?username=alice2`]: {
        status: 200,
        body: { sub: OTHER_USER_SUB, username: 'alice2' },
      },
    });
    renderWithProviders(
      <AgentSharingTab agent={agent} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText('Share with: user'), {
      target: { value: 'alice2' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByText('alice2')).toBeInTheDocument();
    expect(screen.queryByText(OTHER_USER_SUB)).not.toBeInTheDocument();
    expect(screen.getByText('1 of 100')).toBeInTheDocument();
    expect(lookupCalls(mock)).toEqual([`/api/agents/${agent.id}/user-lookup?username=alice2`]);
  });

  it('Save PUTs the resolved sub of a looked-up username', async () => {
    const agent = agentWithShares([]);
    const mock = stubApi({
      [`GET /api/agents/${agent.id}/user-lookup?username=alice2`]: {
        status: 200,
        body: { sub: OTHER_USER_SUB, username: 'alice2' },
      },
      [`PUT /api/agents/${agent.id}/shares`]: {
        status: 200,
        body: {
          shares: [
            {
              principalType: 'user',
              principal: OTHER_USER_SUB,
              principalName: 'alice2',
              grantedBy: ME_USER.sub,
              createdAt: 'now',
            },
          ],
        },
      },
    });
    const onSaved = vi.fn();
    renderWithProviders(
      <AgentSharingTab agent={agent} currentSub={ME_USER.sub} onSaved={onSaved} />,
    );
    fireEvent.change(screen.getByLabelText('Share with: user'), {
      target: { value: 'alice2' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await screen.findByText('alice2');
    fireEvent.click(screen.getByRole('button', { name: 'Save sharing' }));
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
    const put = mock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(put?.[1]?.body))).toEqual({
      shares: [{ principalType: 'user', principal: OTHER_USER_SUB }],
    });
    // The PUT response's name keeps the row a username after the save.
    expect(screen.getByText('alice2')).toBeInTheDocument();
    expect(screen.queryByText(OTHER_USER_SUB)).not.toBeInTheDocument();
  });

  it('a 404 user_not_found keeps the identifier and the "Add as Keycloak sub" fallback adds it', async () => {
    const agent = agentWithShares([]);
    stubApi({
      [`GET /api/agents/${agent.id}/user-lookup?username=ghost`]: {
        status: 404,
        body: { error: { code: 'user_not_found', message: 'no unique account' } },
      },
    });
    renderWithProviders(
      <AgentSharingTab agent={agent} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText('Share with: user'), {
      target: { value: 'ghost' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByText(USER_NOT_FOUND_MESSAGE)).toBeInTheDocument();
    expect(screen.getByLabelText('Share with: user')).toHaveValue('ghost');
    fireEvent.click(screen.getByRole('button', { name: 'Add as Keycloak sub' }));
    expect(screen.getByText('ghost')).toBeInTheDocument();
    expect(screen.queryByText(USER_NOT_FOUND_MESSAGE)).not.toBeInTheDocument();
    expect(screen.getByText('1 of 100')).toBeInTheDocument();
  });

  it('a 503 lookup_unavailable explains the fallback without an error state', async () => {
    const agent = agentWithShares([]);
    stubApi({
      [`GET /api/agents/${agent.id}/user-lookup?username=alice2`]: {
        status: 503,
        body: { error: { code: 'user_lookup_unavailable', message: 'unavailable' } },
      },
    });
    renderWithProviders(
      <AgentSharingTab agent={agent} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText('Share with: user'), {
      target: { value: 'alice2' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByText(USER_LOOKUP_UNAVAILABLE_MESSAGE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add as Keycloak sub' })).toBeInTheDocument();
  });

  it('a 429 lookup shows the rate-limit copy', async () => {
    const agent = agentWithShares([]);
    stubApi({
      [`GET /api/agents/${agent.id}/user-lookup?username=alice2`]: {
        status: 429,
        body: { error: { code: 'rate_limited', message: 'too many' } },
      },
    });
    renderWithProviders(
      <AgentSharingTab agent={agent} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText('Share with: user'), {
      target: { value: 'alice2' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByText(USER_LOOKUP_RATE_LIMITED_MESSAGE)).toBeInTheDocument();
  });

  it('a UUID-shaped value is added as a sub with no lookup request', () => {
    const agent = agentWithShares([]);
    const mock = stubApi({});
    renderWithProviders(
      <AgentSharingTab agent={agent} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText('Share with: user'), {
      target: { value: OTHER_USER_SUB },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText(OTHER_USER_SUB)).toBeInTheDocument();
    expect(lookupCalls(mock)).toEqual([]);
  });

  it('group mode makes no lookup request', () => {
    const agent = agentWithShares([]);
    const mock = stubApi({});
    renderWithProviders(
      <AgentSharingTab agent={agent} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Group' }));
    fireEvent.change(screen.getByLabelText('Share with: group path'), {
      target: { value: '/team-b' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText('/team-b')).toBeInTheDocument();
    expect(lookupCalls(mock)).toEqual([]);
  });

  it('adds a group via the toggle and Enter', () => {
    renderWithProviders(
      <AgentSharingTab agent={agentWithShares([])} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Group' }));
    expect(screen.getByLabelText('Share with: group path')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Share with: group path'), {
      target: { value: '/team-b' },
    });
    fireEvent.submit(
      screen.getByLabelText('Share with: group path').closest('form') as HTMLFormElement,
    );
    expect(screen.getByText('/team-b')).toBeInTheDocument();
  });

  // #196 — a pathless group is rejected inline by the shared predicate and
  // never enters the draft (the backend rejects it too; feedback only).
  it('a pathless group shows the full-path error and is not added', () => {
    renderWithProviders(
      <AgentSharingTab agent={agentWithShares([])} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Group' }));
    fireEvent.change(screen.getByLabelText('Share with: group path'), {
      target: { value: 'devs' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText(GROUP_PATH_INVALID)).toBeInTheDocument();
    expect(screen.getByText('0 of 100')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save sharing' })).toBeDisabled();
  });

  it('trims surrounding whitespace before validating and adding', () => {
    renderWithProviders(
      <AgentSharingTab agent={agentWithShares([])} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText('Share with: user'), {
      target: { value: `  ${USER_SUB}  ` },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText(USER_SUB)).toBeInTheDocument();
  });

  it('a duplicate shows the duplicate error and leaves the list unchanged', () => {
    const agent = agentWithShares([
      { principalType: 'user', principal: USER_SUB, grantedBy: ME_USER.sub, createdAt: 'now' },
    ]);
    renderWithProviders(
      <AgentSharingTab agent={agent} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText('Share with: user'), {
      target: { value: USER_SUB },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText('This user is already in the list.')).toBeInTheDocument();
    expect(screen.getAllByText(USER_SUB)).toHaveLength(1);
  });

  it('an empty value shows the required error', () => {
    renderWithProviders(
      <AgentSharingTab agent={agentWithShares([])} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText('Enter a username or Keycloak sub.')).toBeInTheDocument();
  });

  it('256 characters shows the too-long error', () => {
    renderWithProviders(
      <AgentSharingTab agent={agentWithShares([])} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText('Share with: user'), {
      target: { value: 'a'.repeat(256) },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText('Use at most 255 characters.')).toBeInTheDocument();
  });

  it('at 100 entries shows SHARES_FULL', () => {
    const shares = Array.from({ length: 100 }, (_, i) => ({
      principalType: 'user' as const,
      principal: `u${i}`,
      grantedBy: ME_USER.sub,
      createdAt: 'now',
    }));
    renderWithProviders(
      <AgentSharingTab
        agent={agentWithShares(shares)}
        currentSub={ME_USER.sub}
        onSaved={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText('Share with: user'), { target: { value: 'extra' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(
      screen.getByText('An agent can be shared with at most 100 users and groups.'),
    ).toBeInTheDocument();
  });

  it('removing an entry drops it, and Reset restores the saved list', () => {
    const agent = agentWithShares([
      { principalType: 'user', principal: USER_SUB, grantedBy: ME_USER.sub, createdAt: 'now' },
    ]);
    renderWithProviders(
      <AgentSharingTab agent={agent} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: `Remove user ${USER_SUB} (${USER_SUB})` }));
    expect(screen.queryByText(USER_SUB)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reset' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.getByText(USER_SUB)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save sharing' })).toBeDisabled();
  });

  it('a re-render with the same shares but a new agent object (e.g. a rename) keeps an unsaved draft (review r2 N2)', () => {
    const agent = agentWithShares([
      { principalType: 'user', principal: USER_SUB, grantedBy: ME_USER.sub, createdAt: 'now' },
    ]);
    const { rerender } = render(tab(agent));
    fireEvent.change(screen.getByLabelText('Share with: user'), {
      target: { value: PENDING_SUB },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText(PENDING_SUB)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save sharing' })).toBeEnabled();

    // Same shares content, new object identity and a later `updatedAt` —
    // what a rename via the Edit modal produces.
    const renamed = { ...agent, name: 'renamed', updatedAt: 'later', shares: [...agent.shares] };
    rerender(tab(renamed));

    expect(screen.getByText(PENDING_SUB)).toBeInTheDocument();
    expect(screen.getByText(USER_SUB)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save sharing' })).toBeEnabled();
  });

  // #137 — a clean draft follows the server's list, so Save cannot offer to
  // overwrite a change another writer made.
  it('a clean draft re-seeds when the shares change elsewhere (#137)', () => {
    const agent = agentWithShares([
      { principalType: 'user', principal: 'user-9', grantedBy: ME_USER.sub, createdAt: 'now' },
    ]);
    const { rerender } = render(tab(agent));
    expect(screen.getByRole('button', { name: 'Save sharing' })).toBeDisabled();

    rerender(
      tab(
        agentWithShares([
          { principalType: 'user', principal: 'user-9', grantedBy: ME_USER.sub, createdAt: 'now' },
          { principalType: 'user', principal: 'user-10', grantedBy: ME_USER.sub, createdAt: 'now' },
        ]),
      ),
    );

    expect(screen.getByText('user-10')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save sharing' })).toBeDisabled();
  });

  it('Save PUTs the exact shares body and calls onSaved', async () => {
    const agent = agentWithShares([]);
    const mock = stubApi({
      [`PUT /api/agents/${agent.id}/shares`]: {
        status: 200,
        body: {
          shares: [
            {
              principalType: 'user',
              principal: USER_SUB,
              grantedBy: ME_USER.sub,
              createdAt: 'now',
            },
          ],
        },
      },
    });
    const onSaved = vi.fn();
    renderWithProviders(
      <AgentSharingTab agent={agent} currentSub={ME_USER.sub} onSaved={onSaved} />,
    );
    fireEvent.change(screen.getByLabelText('Share with: user'), {
      target: { value: USER_SUB },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save sharing' }));
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
    const call = mock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      shares: [{ principalType: 'user', principal: USER_SUB }],
    });
    expect(screen.getByRole('button', { name: 'Save sharing' })).toBeDisabled();
  });

  it('a 400 invalid_shares response shows the server message', async () => {
    const agent = agentWithShares([]);
    stubApi({
      [`PUT /api/agents/${agent.id}/shares`]: {
        status: 400,
        body: { error: { code: 'invalid_shares', message: 'too many' } },
      },
    });
    renderWithProviders(
      <AgentSharingTab agent={agent} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText('Share with: user'), {
      target: { value: USER_SUB },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save sharing' }));
    expect(await screen.findByText('too many')).toBeInTheDocument();
  });

  it('a 403 response shows the owner-required message', async () => {
    const agent = agentWithShares([]);
    stubApi({
      [`PUT /api/agents/${agent.id}/shares`]: {
        status: 403,
        body: { error: { code: 'agent_owner_required', message: 'nope' } },
      },
    });
    renderWithProviders(
      <AgentSharingTab agent={agent} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText('Share with: user'), {
      target: { value: USER_SUB },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save sharing' }));
    expect(
      await screen.findByText('Only the owner or an administrator can change this agent.'),
    ).toBeInTheDocument();
  });
});
