import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@agents-jukebox/client-logic/testing';
import { makeHarnessEntry } from '../test/fixtures';
import { HarnessEditModal, type HarnessEditModalTarget } from './HarnessEditModal';

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderModal(
  target: HarnessEditModalTarget = { kind: 'edit', entry: makeHarnessEntry() },
  onSaved = vi.fn(),
  onClose = vi.fn(),
) {
  render(<HarnessEditModal target={target} onClose={onClose} onSaved={onSaved} />);
  return { onSaved, onClose };
}

const CREATED_PIN = `quay.io/example/ompbox:1@sha256:${'b'.repeat(64)}`;

function fillValidCreateForm(): void {
  fireEvent.change(screen.getByLabelText('Image', { exact: false }), {
    target: { value: CREATED_PIN },
  });
  fireEvent.change(screen.getByLabelText('CPU limit', { exact: false }), {
    target: { value: '2' },
  });
  fireEvent.change(screen.getByLabelText('Memory limit', { exact: false }), {
    target: { value: '4Gi' },
  });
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
      interfaces: ['terminal'],
      sessionCommand: [],
      sessionResume: false,
      cpu: '2',
      memory: '4Gi',
      volumeSize: null,
      exposedPort: null,
      serviceName: null,
      enabled: false,
      profileTemplate: null,
    });
  });

  it('an unpinned image blocks the save and sends nothing', async () => {
    const mock = stubApi({});
    const { onSaved } = renderModal();
    fireEvent.change(screen.getByLabelText('Image', { exact: false }), {
      target: { value: 'quay.io/example/ccbox:latest' },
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
    const newImage = `quay.io/example/ccbox:2.0.0@sha256:${'b'.repeat(64)}`;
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

  it('a server refusal keeps the modal open with the fixed form sentence', async () => {
    stubApi({
      'PUT /api/admin/harnesses/ccbox': {
        status: 409,
        body: { error: { code: 'harness_in_use', message: 'in use' } },
      },
    });
    const { onSaved } = renderModal();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText(
        'Agents still reference this harness. Delete them or disable the harness, then try again.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText('in use')).not.toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  // #189 — a `invalid_*` 400 is routed to the field its code names (the form
  // alert stays empty), so the admin sees the bound next to the input.
  it('routes a server invalid_image 400 to the image field', async () => {
    stubApi({
      'PUT /api/admin/harnesses/ccbox': {
        status: 400,
        body: { error: { code: 'invalid_image', message: 'image must be a full pin' } },
      },
    });
    const { onSaved } = renderModal();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('image must be a full pin');
    // PF's HelperTextItem puts the id on the wrapper; the text node sits in
    // an inner span, so the link is asserted through the DOM id.
    expect(document.getElementById('harness-edit-image-helper')).toHaveTextContent(
      'image must be a full pin',
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('routes a server invalid_volume_size 400 to the volume-size field', async () => {
    stubApi({
      'PUT /api/admin/harnesses/ccbox': {
        status: 400,
        body: { error: { code: 'invalid_volume_size', message: 'volumeSize must be a size' } },
      },
    });
    renderModal();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('volumeSize must be a size');
    expect(document.getElementById('harness-edit-volume-size-helper')).toHaveTextContent(
      'volumeSize must be a size',
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('an unclassified server refusal shows the fixed form sentence, not the server text', async () => {
    stubApi({
      'PUT /api/admin/harnesses/ccbox': {
        status: 500,
        body: { error: { code: 'internal', message: 'db write failed' } },
      },
    });
    renderModal();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText('The harness could not be saved. Check the values and try again.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('db write failed')).not.toBeInTheDocument();
  });

  // #189 item 6 — the two helper texts whose semantics were previously
  // undeclared (the catalog edit's reach).
  it('the volume-size helper says it applies to new agents only', () => {
    stubApi({});
    renderModal();
    expect(
      screen.getByText(/Applies to newly created agents; existing volumes keep their size\./),
    ).toBeInTheDocument();
  });

  it('the defaultCommand helper names the fresh-session scope', async () => {
    stubApi({});
    renderModal();
    expect(
      screen.getByText(/Applies to the agent's next fresh terminal session/),
    ).toBeInTheDocument();
    expect(screen.getByText(/empty runs the harness CLI with its own default/)).toBeInTheDocument();
  });

  it('Cancel calls onClose and sends nothing', async () => {
    const mock = stubApi({});
    const { onClose } = renderModal();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  });

  it('create mode POSTs the CreateHarnessRequest for the selected key', async () => {
    const saved = makeHarnessEntry({ key: 'qcbox' });
    const mock = stubApi({ 'POST /api/admin/harnesses': { status: 201, body: saved } });
    const { onSaved } = renderModal({ kind: 'create', keys: ['ompbox', 'qcbox'] });
    expect(screen.getByText('Add harness')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Key' }));
    fireEvent.click(await screen.findByRole('option', { name: 'qcbox' }));
    fillValidCreateForm();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved));

    const call = mock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(call?.[0]).toBe('/api/admin/harnesses');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      key: 'qcbox',
      displayName: null,
      image: CREATED_PIN,
      tag: null,
      digest: null,
      defaultCommand: [],
      interfaces: ['terminal'],
      sessionCommand: [],
      sessionResume: false,
      cpu: '2',
      memory: '4Gi',
      volumeSize: null,
      exposedPort: null,
      serviceName: null,
      enabled: true,
      profileTemplate: null,
    });
  });

  it('create mode blocks an empty form (image/CPU/memory) and sends nothing', async () => {
    const mock = stubApi({});
    const { onSaved } = renderModal({ kind: 'create', keys: ['ompbox'] });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Enter the pinned image reference.')).toBeInTheDocument();
    expect(screen.getByText('Enter the CPU limit.')).toBeInTheDocument();
    expect(screen.getByText('Use a size such as 4Gi.')).toBeInTheDocument();
    expect(mock.mock.calls).toHaveLength(0);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('create mode shows a server refusal (409 harness_exists) and stays open', async () => {
    stubApi({
      'POST /api/admin/harnesses': {
        status: 409,
        body: { error: { code: 'harness_exists', message: 'a catalog row already exists' } },
      },
    });
    const { onSaved } = renderModal({ kind: 'create', keys: ['ompbox'] });
    fillValidCreateForm();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText(
        'A catalog row for this harness already exists. Close this dialog to see and edit it.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });
});

describe('HarnessEditModal #354 session declaration', () => {
  it('edits an ocbox-shaped row: Chat checked, command prefilled, resume checked, PUT carries all three', async () => {
    const entry = makeHarnessEntry({
      key: 'ocbox',
      interfaces: ['terminal', 'chat'],
      sessionCommand: ['opencode', 'acp'],
      sessionResume: true,
    });
    const mock = stubApi({ 'PUT /api/admin/harnesses/ocbox': { status: 200, body: entry } });
    const { onSaved } = renderModal({ kind: 'edit', entry });
    expect(screen.getByLabelText('Chat')).toBeChecked();
    expect(screen.getByLabelText('Terminal')).toBeChecked();
    expect(screen.getByLabelText('Web')).not.toBeChecked();
    expect(screen.getByLabelText('Session command')).toHaveValue('opencode, acp');
    expect(screen.getByLabelText('The session host can resume a harness session')).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(entry));
    const call = mock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      interfaces: ['terminal', 'chat'],
      sessionCommand: ['opencode', 'acp'],
      sessionResume: true,
    });
  });

  it('checking Chat with an empty command blocks the save and sends nothing', async () => {
    const mock = stubApi({});
    const { onSaved } = renderModal();
    fireEvent.click(screen.getByLabelText('Chat'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('A chat harness needs a session command.')).toBeInTheDocument();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('a shell-metacharacter token blocks the save', async () => {
    const mock = stubApi({});
    const { onSaved } = renderModal();
    fireEvent.change(screen.getByLabelText('Session command'), {
      target: { value: 'opencode, acp; rm -rf /' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText(/Session command must be at most 8 comma-separated tokens/),
    ).toBeInTheDocument();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('a server invalid_session_command maps under the field', async () => {
    stubApi({
      'PUT /api/admin/harnesses/ccbox': {
        status: 400,
        body: {
          error: {
            code: 'invalid_session_command',
            message: 'a chat interface needs a non-empty sessionCommand',
          },
        },
      },
    });
    const { onSaved } = renderModal();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText('a chat interface needs a non-empty sessionCommand'),
    ).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });
});

describe('HarnessEditModal #113 exposed-service pair', () => {
  it('renders the stored pair and sends it back unchanged', async () => {
    const entry = makeHarnessEntry({ exposedPort: 3000, serviceName: 'web' });
    const mock = stubApi({ 'PUT /api/admin/harnesses/ccbox': { status: 200, body: entry } });
    const { onSaved } = renderModal({ kind: 'edit', entry });
    expect(screen.getByLabelText('Exposed port')).toHaveValue(3000);
    expect(screen.getByLabelText('Service name')).toHaveValue('web');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(entry));
    const call = mock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      exposedPort: 3000,
      serviceName: 'web',
    });
  });

  it('empty fields send nulls', async () => {
    const entry = makeHarnessEntry();
    const mock = stubApi({ 'PUT /api/admin/harnesses/ccbox': { status: 200, body: entry } });
    const { onSaved } = renderModal();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const call = mock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      exposedPort: null,
      serviceName: null,
    });
  });

  it('an invalid port blocks the save', async () => {
    const mock = stubApi({});
    const { onSaved } = renderModal();
    fireEvent.change(screen.getByLabelText('Exposed port'), { target: { value: '70000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/integer between 1 and 65535/)).toBeInTheDocument();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('a port without a name is refused client-side', async () => {
    const mock = stubApi({});
    const { onSaved } = renderModal();
    fireEvent.change(screen.getByLabelText('Exposed port'), { target: { value: '3000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText(/Enter a service name when an exposed port is set/),
    ).toBeInTheDocument();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('the shared name pattern rejects a bad name', async () => {
    const mock = stubApi({});
    const { onSaved } = renderModal();
    fireEvent.change(screen.getByLabelText('Exposed port'), { target: { value: '3000' } });
    fireEvent.change(screen.getByLabelText('Service name'), { target: { value: 'My Service!' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText(/lowercase letters, digits and interior hyphens/),
    ).toBeInTheDocument();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
    expect(onSaved).not.toHaveBeenCalled();
  });
});
