import { stubApi } from '@agents-jukebox/client-logic/testing';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

  it('the keep-data copy names the orphan, the Kept volumes surface and the limit', () => {
    stubApi({});
    render(<DeleteAgentModal agent={agent} onClose={vi.fn()} onDeleted={vi.fn()} />);
    expect(screen.queryByText(/private volumes arrive in 8\.3/)).not.toBeInTheDocument();
    expect(screen.getByText(/orphaned PVC/)).toBeInTheDocument();
    expect(screen.getByText(/Kept volumes/)).toBeInTheDocument();
    expect(screen.getByText(/kept-volume limit/)).toBeInTheDocument();
  });

  it('toggling the switch onto delete-data shows the destructive copy', () => {
    stubApi({});
    render(<DeleteAgentModal agent={agent} onClose={vi.fn()} onDeleted={vi.fn()} />);
    fireEvent.click(screen.getByLabelText("Also delete the agent's data"));
    expect(screen.getByText(/volume and all of its data are deleted/)).toBeInTheDocument();
    expect(screen.queryByText(/orphaned PVC/)).not.toBeInTheDocument();
  });

  it('409 kept_volume_limit_reached shows the server message and keeps the modal open', async () => {
    stubApi({
      [`DELETE /api/agents/${agent.id}?deleteData=false`]: {
        status: 409,
        body: {
          error: {
            code: 'kept_volume_limit_reached',
            message:
              'the agent owner already keeps the maximum of 1 volumes; purge a kept volume or delete this agent\u2019s data instead',
          },
        },
      },
    });
    const onDeleted = vi.fn();
    render(<DeleteAgentModal agent={agent} onClose={vi.fn()} onDeleted={onDeleted} />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText(/maximum of 1 volumes/)).toBeInTheDocument();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it('Cancel calls onClose and sends no request', () => {
    const mock = stubApi({});
    const onClose = vi.fn();
    render(<DeleteAgentModal agent={agent} onClose={onClose} onDeleted={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
    expect(mock).not.toHaveBeenCalled();
  });

  // #137 — the safe action takes initial focus, so Tab moves into the dialog
  // instead of starting at PF's Close button.
  it('initial focus lands on Cancel, not the Close button (#137)', async () => {
    render(<DeleteAgentModal agent={agent} onClose={vi.fn()} onDeleted={vi.fn()} />);
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' })),
    );
  });
});
