import { stubApi } from '@agents-jukebox/client-logic/testing';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_OWNED } from '../test/fixtures';
import { EditAgentModal } from './EditAgentModal';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('EditAgentModal', () => {
  it('is prefilled and Save is disabled until a change', () => {
    render(<EditAgentModal agent={AGENT_OWNED} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByLabelText('Name', { exact: false })).toHaveValue(AGENT_OWNED.name);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('changing only the description sends a PATCH with just that field', async () => {
    const updated = { ...AGENT_OWNED, description: 'new' };
    const mock = stubApi({
      [`PATCH /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: updated },
    });
    const onSaved = vi.fn();
    render(<EditAgentModal agent={AGENT_OWNED} onClose={vi.fn()} onSaved={onSaved} />);
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'new' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledWith(updated));
    const call = mock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ description: 'new' });
  });

  it('409 shows a name field error', async () => {
    stubApi({
      [`PATCH /api/agents/${AGENT_OWNED.id}`]: {
        status: 409,
        body: { error: { code: 'agent_name_taken', message: 'taken' } },
      },
    });
    render(<EditAgentModal agent={AGENT_OWNED} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Name', { exact: false }), {
      target: { value: 'taken-name' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText('An agent with this name already exists for this owner.'),
    ).toBeInTheDocument();
  });

  it('403 agent_owner_required shows the owner-required alert', async () => {
    stubApi({
      [`PATCH /api/agents/${AGENT_OWNED.id}`]: {
        status: 403,
        body: { error: { code: 'agent_owner_required', message: 'nope' } },
      },
    });
    render(<EditAgentModal agent={AGENT_OWNED} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText('Only the owner or an administrator can change this agent.'),
    ).toBeInTheDocument();
  });
});
