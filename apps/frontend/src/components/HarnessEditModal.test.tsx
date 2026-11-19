import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '../test/api';
import { makeHarnessEntry } from '../test/fixtures';
import { HarnessEditModal } from './HarnessEditModal';

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderModal(onSaved = vi.fn(), onClose = vi.fn()) {
  render(<HarnessEditModal entry={makeHarnessEntry()} onClose={onClose} onSaved={onSaved} />);
  return { onSaved, onClose };
}

describe('HarnessEditModal', () => {
  it('saves every editable field through a PUT and reports the updated row', async () => {
    const saved = makeHarnessEntry({ displayName: 'Claude Code box', enabled: false });
    const mock = stubApi({ 'PUT /api/admin/harnesses/ccbox': { status: 200, body: saved } });
    const { onSaved } = renderModal();
    fireEvent.change(screen.getByLabelText('Display name'), {
      target: { value: 'Claude Code box' },
    });
    fireEvent.click(screen.getByLabelText('Listed in the agent create form'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved));

    const call = mock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(call?.[0]).toBe('/api/admin/harnesses/ccbox');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      displayName: 'Claude Code box',
      image: makeHarnessEntry().image,
      tag: '1',
      digest: 'a'.repeat(64),
      defaultCommand: [],
      cpu: '2',
      memory: '4Gi',
      volumeSize: null,
      enabled: false,
      profileTemplate: null,
    });
  });

  it('an unpinned image blocks the save and sends nothing', async () => {
    const mock = stubApi({});
    const { onSaved } = renderModal();
    fireEvent.change(screen.getByLabelText('Image', { exact: false }), {
      target: { value: 'quay.io/guimou/ccbox:latest' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText(/Use the full pin: <name>:<tag>@sha256:<digest>/),
    ).toBeInTheDocument();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('a non-bare default command word blocks the save', async () => {
    stubApi({});
    const { onSaved } = renderModal();
    fireEvent.change(screen.getByLabelText('Default command'), {
      target: { value: 'qwen, --auth-type' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/bare lowercase CLI words/)).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('an invalid volume size blocks the save', async () => {
    stubApi({});
    const { onSaved } = renderModal();
    fireEvent.change(screen.getByLabelText('Volume size'), { target: { value: '10 GB' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/Use a size such as 10Gi/)).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('a secret-shaped profile template is rejected client-side (invariant 3)', async () => {
    const mock = stubApi({});
    const { onSaved } = renderModal();
    fireEvent.change(screen.getByLabelText('Profile template'), {
      target: {
        value: JSON.stringify({
          credentials: [{ name: 'api_key', value: 'sk-should-never-save' }],
        }),
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/is not a valid profile credential field/)).toBeInTheDocument();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('malformed template JSON blocks the save', async () => {
    stubApi({});
    const { onSaved } = renderModal();
    fireEvent.change(screen.getByLabelText('Profile template'), { target: { value: '{oops' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Use a JSON object, or leave empty.')).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('a valid template object is sent parsed', async () => {
    const mock = stubApi({
      'PUT /api/admin/harnesses/ccbox': { status: 200, body: makeHarnessEntry() },
    });
    const { onSaved } = renderModal();
    fireEvent.change(screen.getByLabelText('Profile template'), {
      target: { value: JSON.stringify({ displayName: 'Claude profile', category: 'inference' }) },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const call = mock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      profileTemplate: { displayName: 'Claude profile', category: 'inference' },
    });
  });

  it('an image change clears the prefilled tag/digest (the pin-bump body sends nulls)', async () => {
    const newImage = `quay.io/guimou/ccbox:2.0.0@sha256:${'b'.repeat(64)}`;
    const mock = stubApi({
      'PUT /api/admin/harnesses/ccbox': { status: 200, body: makeHarnessEntry() },
    });
    const { onSaved } = renderModal();
    fireEvent.change(screen.getByLabelText('Image', { exact: false }), {
      target: { value: newImage },
    });
    expect(screen.getByLabelText('Tag')).toHaveValue('');
    expect(screen.getByLabelText('Digest')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const call = mock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      image: newImage,
      tag: null,
      digest: null,
    });
  });

  it('a server refusal keeps the modal open with the server message', async () => {
    stubApi({
      'PUT /api/admin/harnesses/ccbox': {
        status: 409,
        body: { error: { code: 'harness_in_use', message: 'in use' } },
      },
    });
    const { onSaved } = renderModal();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('in use')).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('Cancel calls onClose and sends nothing', async () => {
    const mock = stubApi({});
    const { onClose } = renderModal();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  });
});
