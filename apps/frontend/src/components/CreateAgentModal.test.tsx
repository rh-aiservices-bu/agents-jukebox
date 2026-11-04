import { HARNESS_NAMES } from '@agents-jukebox/shared';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type StubReply, stubApi } from '../test/api';
import { makeHarnessEntry } from '../test/fixtures';
import { CreateAgentModal } from './CreateAgentModal';

afterEach(() => {
  vi.unstubAllGlobals();
});

// #90 — the modal fetches the enabled catalog on mount, so every render
// needs the read stubbed (the five seeded rows by default).
const CATALOG = HARNESS_NAMES.map((key) => makeHarnessEntry({ key }));

function stubApiWithCatalog(handlers: Record<string, StubReply> = {}) {
  return stubApi({
    'GET /api/harnesses': { status: 200, body: CATALOG },
    ...handlers,
  });
}

async function chooseHarness(name: string): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: 'Harness' }));
  const listbox = await screen.findByRole('listbox', { name: 'Harnesses' });
  fireEvent.click(await within(listbox).findByText(name));
}

describe('CreateAgentModal', () => {
  it('submitting empty shows the name and harness errors and sends no POST', () => {
    const mock = stubApiWithCatalog();
    render(<CreateAgentModal onClose={vi.fn()} onCreated={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(screen.getByText('Enter a name.')).toBeInTheDocument();
    expect(screen.getByText('Select a harness.')).toBeInTheDocument();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it('shows field errors for invalid name and description, and clears on edit', () => {
    stubApiWithCatalog();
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

  it('offers the enabled catalog fetched from the API and updates the toggle on selection', async () => {
    stubApiWithCatalog();
    render(<CreateAgentModal onClose={vi.fn()} onCreated={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Harness' }));
    const listbox = await screen.findByRole('listbox', { name: 'Harnesses' });
    const options = await within(listbox).findAllByRole('option');
    expect(options).toHaveLength(HARNESS_NAMES.length);
    fireEvent.click(within(listbox).getByText('ompbox'));
    expect(screen.getByRole('button', { name: 'Harness' })).toHaveTextContent('ompbox');
  });

  it('a disabled harness is not offered', async () => {
    stubApi({
      'GET /api/harnesses': {
        status: 200,
        body: CATALOG.map((entry) =>
          entry.key === 'qcbox' ? { ...entry, enabled: false } : entry,
        ).filter((entry) => entry.enabled),
      },
    });
    render(<CreateAgentModal onClose={vi.fn()} onCreated={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Harness' }));
    const listbox = await screen.findByRole('listbox', { name: 'Harnesses' });
    const options = await within(listbox).findAllByRole('option');
    expect(options).toHaveLength(HARNESS_NAMES.length - 1);
    expect(within(listbox).queryByText('qcbox')).not.toBeInTheDocument();
  });

  it('a catalog fetch failure shows the error and offers no harnesses', async () => {
    stubApi({
      'GET /api/harnesses': {
        status: 502,
        body: { error: { code: 'internal', message: 'catalog unavailable' } },
      },
    });
    render(<CreateAgentModal onClose={vi.fn()} onCreated={vi.fn()} />);
    expect(await screen.findByText('catalog unavailable')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Harness' }));
    const listbox = await screen.findByRole('listbox', { name: 'Harnesses' });
    expect(within(listbox).queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('harness is keyboard-selectable: ArrowDown moves focus into the listbox, not back to the toggle (verify-82-r1 D1/D2)', async () => {
    stubApiWithCatalog();
    render(<CreateAgentModal onClose={vi.fn()} onCreated={vi.fn()} />);
    const toggle = screen.getByRole('button', { name: 'Harness' });
    fireEvent.click(toggle);
    // No `{ hidden: true }` needed (D2): `appendTo: 'inline'` keeps the
    // listbox inside the modal's own subtree, so the Modal's sibling-hiding
    // never marks it `aria-hidden`.
    const listbox = await screen.findByRole('listbox', { name: 'Harnesses' });
    const [firstOption] = await within(listbox).findAllByRole('option');
    if (firstOption === undefined) {
      throw new Error('expected at least one harness option');
    }
    fireEvent.keyDown(toggle, { key: 'ArrowDown' });
    // D1: previously the Modal's FocusTrap bounced focus straight back to
    // the toggle because the listbox was portaled to `document.body`,
    // outside the trapped subtree.
    expect(document.activeElement).toBe(firstOption);
    fireEvent.click(firstOption);
    expect(screen.getByRole('button', { name: 'Harness' })).toHaveTextContent(
      HARNESS_NAMES[0] as string,
    );
  });

  it('Escape with the harness listbox open closes the listbox, not the modal (verify-82-r2 D4)', async () => {
    stubApiWithCatalog();
    const onClose = vi.fn();
    render(<CreateAgentModal onClose={onClose} onCreated={vi.fn()} />);
    const toggle = screen.getByRole('button', { name: 'Harness' });
    fireEvent.click(toggle);
    const listbox = await screen.findByRole('listbox', { name: 'Harnesses' });
    await within(listbox).findAllByRole('option');
    fireEvent.keyDown(toggle, { key: 'Escape' });
    // The Select's own Escape handling (`onOpenChangeKeys`) closes
    // immediately (`aria-expanded` flips synchronously), but the Popper
    // unmounts the listbox only after its exit "animation" — two chained
    // zero-delay `setTimeout`s even with `animationDuration: 0` — so the
    // DOM removal needs a real wait, not a synchronous assertion.
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await vi.waitFor(() =>
      expect(screen.queryByRole('listbox', { name: 'Harnesses' })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    // A second Escape, with the listbox already closed, closes the modal.
    fireEvent.keyDown(toggle, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('initial focus lands on the Name field, not the Close button (verify-82-r1 D3)', async () => {
    stubApiWithCatalog();
    render(<CreateAgentModal onClose={vi.fn()} onCreated={vi.fn()} />);
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText('Name', { exact: false })),
    );
  });

  it('shows private checked, shared disabled with the M10 helper text', () => {
    stubApiWithCatalog();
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
    const mock = stubApiWithCatalog({
      'POST /api/agents': { status: 201, body: created },
    });
    const onCreated = vi.fn();
    render(<CreateAgentModal onClose={vi.fn()} onCreated={onCreated} />);
    fireEvent.change(screen.getByLabelText('Name', { exact: false }), {
      target: { value: 'demo' },
    });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'first' } });
    await chooseHarness('ompbox');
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
    stubApiWithCatalog({ 'POST /api/agents': { status: 201, body: created } });
    const onCreated = vi.fn();
    render(<CreateAgentModal onClose={vi.fn()} onCreated={onCreated} />);
    fireEvent.change(screen.getByLabelText('Name', { exact: false }), {
      target: { value: 'demo' },
    });
    await chooseHarness('ompbox');
    const form = document.getElementById('create-agent-form');
    expect(form).not.toBeNull();
    fireEvent.submit(form as HTMLFormElement);
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalled());
  });

  it('409 agent_name_taken shows the name-taken message and keeps the modal open', async () => {
    stubApiWithCatalog({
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
    await chooseHarness('ompbox');
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(
      await screen.findByText('An agent with this name already exists for this owner.'),
    ).toBeInTheDocument();
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('400 harness_disabled from the server shows the server message', async () => {
    stubApiWithCatalog({
      'POST /api/agents': {
        status: 400,
        body: {
          error: {
            code: 'harness_disabled',
            message: 'this harness is disabled by an administrator',
          },
        },
      },
    });
    const onCreated = vi.fn();
    render(<CreateAgentModal onClose={vi.fn()} onCreated={onCreated} />);
    fireEvent.change(screen.getByLabelText('Name', { exact: false }), {
      target: { value: 'demo' },
    });
    await chooseHarness('ompbox');
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(
      await screen.findByText('this harness is disabled by an administrator'),
    ).toBeInTheDocument();
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('500 internal shows the server message in a danger alert', async () => {
    stubApiWithCatalog({
      'POST /api/agents': { status: 500, body: { error: { code: 'internal', message: 'boom' } } },
    });
    render(<CreateAgentModal onClose={vi.fn()} onCreated={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Name', { exact: false }), {
      target: { value: 'demo' },
    });
    await chooseHarness('ompbox');
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('boom')).toBeInTheDocument();
  });

  it('Cancel calls onClose and sends no POST', () => {
    const mock = stubApiWithCatalog();
    const onClose = vi.fn();
    render(<CreateAgentModal onClose={onClose} onCreated={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });
});
