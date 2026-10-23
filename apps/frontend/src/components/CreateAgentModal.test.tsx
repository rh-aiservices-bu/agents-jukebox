import { HARNESS_NAMES } from '@agents-jukebox/shared';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '../test/api';
import { CreateAgentModal } from './CreateAgentModal';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('CreateAgentModal', () => {
  it('submitting empty shows the name and harness errors and sends no request', () => {
    const mock = stubApi({});
    render(<CreateAgentModal onClose={vi.fn()} onCreated={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(screen.getByText('Enter a name.')).toBeInTheDocument();
    expect(screen.getByText('Select a harness.')).toBeInTheDocument();
    expect(mock).not.toHaveBeenCalled();
  });

  it('shows field errors for invalid name and description, and clears on edit', () => {
    stubApi({});
    render(<CreateAgentModal onClose={vi.fn()} onCreated={vi.fn()} />);
    const nameInput = screen.getByLabelText('Name', { exact: false });
    fireEvent.change(nameInput, { target: { value: 'Bad Name' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(
      screen.getByText(
        'Use 1–63 lowercase letters, digits, ".", "_" or "-", starting and ending with a letter or digit.',
      ),
    ).toBeInTheDocument();
    fireEvent.change(nameInput, { target: { value: 'demo' } });
    expect(
      screen.queryByText(
        'Use 1–63 lowercase letters, digits, ".", "_" or "-", starting and ending with a letter or digit.',
      ),
    ).not.toBeInTheDocument();

    const descInput = screen.getByLabelText('Description');
    fireEvent.change(descInput, { target: { value: 'a'.repeat(501) } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(screen.getByText('Use at most 500 characters.')).toBeInTheDocument();
    fireEvent.change(descInput, { target: { value: 'a\tb' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(screen.getByText('Use a single line without control characters.')).toBeInTheDocument();
  });

  it('lists exactly the five HARNESS_NAMES and updates the toggle on selection', async () => {
    render(<CreateAgentModal onClose={vi.fn()} onCreated={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Harness' }));
    const listbox = await screen.findByRole('listbox', { name: 'Harnesses', hidden: true });
    const options = within(listbox).getAllByRole('option', { hidden: true });
    expect(options).toHaveLength(HARNESS_NAMES.length);
    fireEvent.click(within(listbox).getByText('ompbox'));
    expect(screen.getByRole('button', { name: 'Harness' })).toHaveTextContent('ompbox');
  });

  it('shows private checked, shared disabled with the M10 helper text', () => {
    render(<CreateAgentModal onClose={vi.fn()} onCreated={vi.fn()} />);
    expect(screen.getByLabelText('Private volume')).toBeChecked();
    const shared = screen.getByLabelText('Shared volume');
    expect(shared).toBeDisabled();
    expect(
      screen.getByText("Shared volumes arrive with the administrator's volume list (M10)."),
    ).toBeInTheDocument();
  });

  it('happy path sends the exact POST body and calls onCreated', async () => {
    const created = { id: 'a1', name: 'demo' };
    const mock = stubApi({
      'POST /api/agents': { status: 201, body: created },
    });
    const onCreated = vi.fn();
    render(<CreateAgentModal onClose={vi.fn()} onCreated={onCreated} />);
    fireEvent.change(screen.getByLabelText('Name', { exact: false }), {
      target: { value: 'demo' },
    });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'first' } });
    fireEvent.click(screen.getByRole('button', { name: 'Harness' }));
    fireEvent.click(
      within(await screen.findByRole('listbox', { name: 'Harnesses', hidden: true })).getByText(
        'ompbox',
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalledWith(created));
    const call = mock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      name: 'demo',
      description: 'first',
      harness: 'ompbox',
      storageMode: 'private',
    });
  });

  it('submitting through the form (Enter) sends the same request', async () => {
    const created = { id: 'a1', name: 'demo' };
    stubApi({ 'POST /api/agents': { status: 201, body: created } });
    const onCreated = vi.fn();
    render(<CreateAgentModal onClose={vi.fn()} onCreated={onCreated} />);
    fireEvent.change(screen.getByLabelText('Name', { exact: false }), {
      target: { value: 'demo' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Harness' }));
    fireEvent.click(
      within(await screen.findByRole('listbox', { name: 'Harnesses', hidden: true })).getByText(
        'ompbox',
      ),
    );
    const form = document.getElementById('create-agent-form');
    expect(form).not.toBeNull();
    fireEvent.submit(form as HTMLFormElement);
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalled());
  });

  it('409 agent_name_taken shows the name-taken message and keeps the modal open', async () => {
    stubApi({
      'POST /api/agents': {
        status: 409,
        body: { error: { code: 'agent_name_taken', message: 'taken' } },
      },
    });
    const onCreated = vi.fn();
    render(<CreateAgentModal onClose={vi.fn()} onCreated={onCreated} />);
    fireEvent.change(screen.getByLabelText('Name', { exact: false }), {
      target: { value: 'demo' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Harness' }));
    fireEvent.click(
      within(await screen.findByRole('listbox', { name: 'Harnesses', hidden: true })).getByText(
        'ompbox',
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(
      await screen.findByText('An agent with this name already exists for this owner.'),
    ).toBeInTheDocument();
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('500 internal shows the server message in a danger alert', async () => {
    stubApi({
      'POST /api/agents': { status: 500, body: { error: { code: 'internal', message: 'boom' } } },
    });
    render(<CreateAgentModal onClose={vi.fn()} onCreated={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Name', { exact: false }), {
      target: { value: 'demo' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Harness' }));
    fireEvent.click(
      within(await screen.findByRole('listbox', { name: 'Harnesses', hidden: true })).getByText(
        'ompbox',
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('boom')).toBeInTheDocument();
  });

  it('Cancel calls onClose and sends no request', () => {
    const mock = stubApi({});
    const onClose = vi.fn();
    render(<CreateAgentModal onClose={onClose} onCreated={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
    expect(mock).not.toHaveBeenCalled();
  });
});
