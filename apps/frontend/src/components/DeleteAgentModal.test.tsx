import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '../test/api';
import { DeleteAgentModal } from './DeleteAgentModal';

const agent = { id: 'agent-1', name: 'demo' };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('DeleteAgentModal', () => {
  it('Switch off by default sends ?deleteData=false', async () => {
    const mock = stubApi({ [`DELETE /api/agents/${agent.id}?deleteData=false`]: { status: 204 } });
    const onDeleted = vi.fn();
    render(<DeleteAgentModal agent={agent} onClose={vi.fn()} onDeleted={onDeleted} />);
    expect(screen.getByLabelText("Also delete the agent's data")).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await vi.waitFor(() => expect(onDeleted).toHaveBeenCalledWith(false));
    expect(mock).toHaveBeenCalledWith(
      `/api/agents/${agent.id}?deleteData=false`,
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('Switch on sends ?deleteData=true', async () => {
    stubApi({ [`DELETE /api/agents/${agent.id}?deleteData=true`]: { status: 204 } });
    const onDeleted = vi.fn();
    render(<DeleteAgentModal agent={agent} onClose={vi.fn()} onDeleted={onDeleted} />);
    fireEvent.click(screen.getByLabelText("Also delete the agent's data"));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await vi.waitFor(() => expect(onDeleted).toHaveBeenCalledWith(false));
  });

  it('404 agent_not_found calls onDeleted(true)', async () => {
    stubApi({
      [`DELETE /api/agents/${agent.id}?deleteData=false`]: {
        status: 404,
        body: { error: { code: 'agent_not_found', message: 'gone' } },
      },
    });
    const onDeleted = vi.fn();
    render(<DeleteAgentModal agent={agent} onClose={vi.fn()} onDeleted={onDeleted} />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await vi.waitFor(() => expect(onDeleted).toHaveBeenCalledWith(true));
  });

  it('500 shows an alert, keeps the modal open, does not call onDeleted', async () => {
    stubApi({
      [`DELETE /api/agents/${agent.id}?deleteData=false`]: {
        status: 500,
        body: { error: { code: 'internal', message: 'boom' } },
      },
    });
    const onDeleted = vi.fn();
    render(<DeleteAgentModal agent={agent} onClose={vi.fn()} onDeleted={onDeleted} />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('boom')).toBeInTheDocument();
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it('shows the 8.3 helper text', () => {
    stubApi({});
    render(<DeleteAgentModal agent={agent} onClose={vi.fn()} onDeleted={vi.fn()} />);
    expect(
      screen.getByText('No data volume exists yet: private volumes arrive in 8.3.'),
    ).toBeInTheDocument();
  });

  it('Cancel calls onClose and sends no request', () => {
    const mock = stubApi({});
    const onClose = vi.fn();
    render(<DeleteAgentModal agent={agent} onClose={onClose} onDeleted={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
    expect(mock).not.toHaveBeenCalled();
  });
});
