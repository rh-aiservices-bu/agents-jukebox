import type { AgentDetail } from '@agents-jukebox/shared';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotificationProvider } from '../contexts/NotificationContext';
import { GROUP_PATH_INVALID } from '../lib/agentValidation';
import { stubApi } from '../test/api';
import { AGENT_OWNED, ME_USER } from '../test/fixtures';
import { renderWithProviders } from '../test/renderWithProviders';
import { AgentSharingTab } from './AgentSharingTab';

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

  it('adds a user and shows the updated counter with Save enabled', () => {
    renderWithProviders(
      <AgentSharingTab agent={agentWithShares([])} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText('Share with: user sub'), {
      target: { value: 'user-9' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText('user-9')).toBeInTheDocument();
    expect(screen.getByText('1 of 100')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save sharing' })).toBeEnabled();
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
    fireEvent.change(screen.getByLabelText('Share with: user sub'), {
      target: { value: '  user-9  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText('user-9')).toBeInTheDocument();
  });

  it('a duplicate shows the duplicate error and leaves the list unchanged', () => {
    const agent = agentWithShares([
      { principalType: 'user', principal: 'user-9', grantedBy: ME_USER.sub, createdAt: 'now' },
    ]);
    renderWithProviders(
      <AgentSharingTab agent={agent} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText('Share with: user sub'), {
      target: { value: 'user-9' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText('This user is already in the list.')).toBeInTheDocument();
    expect(screen.getAllByText('user-9')).toHaveLength(1);
  });

  it('an empty value shows the required error', () => {
    renderWithProviders(
      <AgentSharingTab agent={agentWithShares([])} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText('Enter a user sub.')).toBeInTheDocument();
  });

  it('256 characters shows the too-long error', () => {
    renderWithProviders(
      <AgentSharingTab agent={agentWithShares([])} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText('Share with: user sub'), {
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
    fireEvent.change(screen.getByLabelText('Share with: user sub'), { target: { value: 'extra' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(
      screen.getByText('An agent can be shared with at most 100 users and groups.'),
    ).toBeInTheDocument();
  });

  it('removing an entry drops it, and Reset restores the saved list', () => {
    const agent = agentWithShares([
      { principalType: 'user', principal: 'user-9', grantedBy: ME_USER.sub, createdAt: 'now' },
    ]);
    renderWithProviders(
      <AgentSharingTab agent={agent} currentSub={ME_USER.sub} onSaved={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove user user-9' }));
    expect(screen.queryByText('user-9')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reset' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.getByText('user-9')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save sharing' })).toBeDisabled();
  });

  it('a re-render with the same shares but a new agent object (e.g. a rename) keeps an unsaved draft (review r2 N2)', () => {
    const agent = agentWithShares([
      { principalType: 'user', principal: 'user-9', grantedBy: ME_USER.sub, createdAt: 'now' },
    ]);
    const { rerender } = render(tab(agent));
    fireEvent.change(screen.getByLabelText('Share with: user sub'), {
      target: { value: 'pending-user' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText('pending-user')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save sharing' })).toBeEnabled();

    // Same shares content, new object identity and a later `updatedAt` —
    // what a rename via the Edit modal produces.
    const renamed = { ...agent, name: 'renamed', updatedAt: 'later', shares: [...agent.shares] };
    rerender(tab(renamed));

    expect(screen.getByText('pending-user')).toBeInTheDocument();
    expect(screen.getByText('user-9')).toBeInTheDocument();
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
              principal: 'user-9',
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
    fireEvent.change(screen.getByLabelText('Share with: user sub'), {
      target: { value: 'user-9' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save sharing' }));
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
    const call = mock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      shares: [{ principalType: 'user', principal: 'user-9' }],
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
    fireEvent.change(screen.getByLabelText('Share with: user sub'), {
      target: { value: 'user-9' },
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
    fireEvent.change(screen.getByLabelText('Share with: user sub'), {
      target: { value: 'user-9' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save sharing' }));
    expect(
      await screen.findByText('Only the owner or an administrator can change this agent.'),
    ).toBeInTheDocument();
  });
});
