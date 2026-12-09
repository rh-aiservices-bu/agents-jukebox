import { stubApi } from '@agents-jukebox/client-logic/testing';
import type { AgentCredential } from '@agents-jukebox/shared';
import { fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../test/renderWithProviders';
import { CredentialModal, REPLACE_CONFLICT_MESSAGE } from './CredentialModal';

const AGENT_ID = '11111111-1111-4111-8111-111111111111';
const SENTINEL = 'sentinel-value-do-not-echo';

const CREDENTIAL: AgentCredential = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  name: 'github-token',
  envVar: 'GITHUB_TOKEN',
  hosts: ['github.com', 'api.github.com'],
  createdAt: '2026-10-23T00:00:00.000Z',
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function passwordValue(): HTMLInputElement {
  return screen.getByLabelText('Value', { exact: false }) as HTMLInputElement;
}

describe('CredentialModal', () => {
  it('the value field is a password, new-password, and empty in add mode', () => {
    renderWithProviders(
      <CredentialModal
        agentId={AGENT_ID}
        mode={{ kind: 'add' }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(passwordValue()).toHaveAttribute('type', 'password');
    expect(passwordValue()).toHaveAttribute('autocomplete', 'new-password');
    expect(passwordValue().value).toBe('');
  });

  it('the value field is empty in replace mode too, with name/envVar/hosts prefilled and the name read-only', () => {
    renderWithProviders(
      <CredentialModal
        agentId={AGENT_ID}
        mode={{ kind: 'replace', credential: CREDENTIAL }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(passwordValue().value).toBe('');
    expect((screen.getByLabelText('Name', { exact: false }) as HTMLInputElement).value).toBe(
      'github-token',
    );
    expect(
      (screen.getByLabelText('Environment variable', { exact: false }) as HTMLInputElement).value,
    ).toBe('GITHUB_TOKEN');
    expect(screen.getByLabelText('Name', { exact: false })).toHaveAttribute('readonly');
    expect(screen.getByText('github.com')).toBeInTheDocument();
    expect(screen.getByText('api.github.com')).toBeInTheDocument();
  });

  it('a fixed name is prefilled and read-only in add mode (#369)', () => {
    renderWithProviders(
      <CredentialModal
        agentId={AGENT_ID}
        mode={{ kind: 'add', fixedName: 'gitlab' }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const name = screen.getByLabelText('Name', { exact: false }) as HTMLInputElement;
    expect(name.value).toBe('gitlab');
    expect(name).toHaveAttribute('readonly');
    // The value stays empty regardless of the fixed name (invariant 3).
    expect(passwordValue().value).toBe('');
  });

  it('a fixed connection-id name ending in "-" passes the setup-page validation', async () => {
    const mock = stubApi({
      [`POST /api/agents/${AGENT_ID}/credentials`]: {
        status: 201,
        body: { ...CREDENTIAL, name: 'gitlab-' },
      },
    });
    const onSaved = vi.fn();
    renderWithProviders(
      <CredentialModal
        agentId={AGENT_ID}
        mode={{ kind: 'add', fixedName: 'gitlab-' }}
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );
    fireEvent.change(screen.getByLabelText('Environment variable', { exact: false }), {
      target: { value: 'GITLAB_TOKEN' },
    });
    fireEvent.change(screen.getByLabelText('Add an authorized host'), {
      target: { value: 'gitlab.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add host' }));
    fireEvent.change(passwordValue(), { target: { value: SENTINEL } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
    const posts = mock.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0]?.[1]?.body))).toMatchObject({ name: 'gitlab-' });
  });

  it('submits the value in the POST body exactly once and clears it from the DOM', async () => {
    const mock = stubApi({
      [`POST /api/agents/${AGENT_ID}/credentials`]: { status: 201, body: CREDENTIAL },
    });
    const onSaved = vi.fn();
    renderWithProviders(
      <CredentialModal
        agentId={AGENT_ID}
        mode={{ kind: 'add' }}
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );
    fireEvent.change(screen.getByLabelText('Name', { exact: false }), {
      target: { value: 'github-token' },
    });
    fireEvent.change(screen.getByLabelText('Environment variable', { exact: false }), {
      target: { value: 'GITHUB_TOKEN' },
    });
    fireEvent.change(screen.getByLabelText('Add an authorized host'), {
      target: { value: 'github.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add host' }));
    fireEvent.change(passwordValue(), { target: { value: SENTINEL } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
    const posts = mock.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0]?.[1]?.body))).toEqual({
      name: 'github-token',
      envVar: 'GITHUB_TOKEN',
      hosts: ['github.com'],
      value: SENTINEL,
    });
    expect(document.body.innerHTML).not.toContain(SENTINEL);
    expect(passwordValue().value).toBe('');
  });

  it('never logs the value', async () => {
    const spies = (['log', 'warn', 'error', 'info'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    stubApi({
      [`POST /api/agents/${AGENT_ID}/credentials`]: {
        status: 502,
        body: { error: { code: 'credential_provider_failed', message: 'nope' } },
      },
    });
    renderWithProviders(
      <CredentialModal
        agentId={AGENT_ID}
        mode={{ kind: 'add' }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText('Name', { exact: false }), {
      target: { value: 'github-token' },
    });
    fireEvent.change(screen.getByLabelText('Environment variable', { exact: false }), {
      target: { value: 'GITHUB_TOKEN' },
    });
    fireEvent.change(screen.getByLabelText('Add an authorized host'), {
      target: { value: 'github.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add host' }));
    fireEvent.change(passwordValue(), { target: { value: SENTINEL } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await vi.waitFor(() => expect(screen.getByText('nope')).toBeInTheDocument());
    for (const spy of spies) {
      for (const call of spy.mock.calls) {
        expect(JSON.stringify(call)).not.toContain(SENTINEL);
      }
    }
  });

  it('replace mode fires DELETE before POST', async () => {
    const mock = stubApi({
      [`DELETE /api/agents/${AGENT_ID}/credentials/${CREDENTIAL.id}`]: { status: 204 },
      [`POST /api/agents/${AGENT_ID}/credentials`]: { status: 201, body: CREDENTIAL },
    });
    const onSaved = vi.fn();
    renderWithProviders(
      <CredentialModal
        agentId={AGENT_ID}
        mode={{ kind: 'replace', credential: CREDENTIAL }}
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );
    fireEvent.change(passwordValue(), { target: { value: SENTINEL } });
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
    const methods = mock.mock.calls.map(([, init]) => init?.method);
    expect(methods.indexOf('DELETE')).toBeGreaterThanOrEqual(0);
    expect(methods.indexOf('DELETE')).toBeLessThan(methods.indexOf('POST'));
  });

  it("replace mode keeps the credential's connectionId instead of dropping the link (#455)", async () => {
    const linked: AgentCredential = { ...CREDENTIAL, connectionId: 'github' };
    const mock = stubApi({
      [`DELETE /api/agents/${AGENT_ID}/credentials/${CREDENTIAL.id}`]: { status: 204 },
      [`POST /api/agents/${AGENT_ID}/credentials`]: { status: 201, body: linked },
    });
    const onSaved = vi.fn();
    renderWithProviders(
      <CredentialModal
        agentId={AGENT_ID}
        mode={{ kind: 'replace', credential: linked }}
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );
    fireEvent.change(passwordValue(), { target: { value: SENTINEL } });
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
    const post = mock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(post).toBeDefined();
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({
      name: 'github-token',
      connectionId: 'github',
    });
  });

  it('a POST failure after a successful DELETE keeps the modal open with the removed-but-not-recreated alert, and a retry tolerates the now-404 DELETE', async () => {
    const handlers: Record<string, { status: number; body?: unknown }> = {
      [`DELETE /api/agents/${AGENT_ID}/credentials/${CREDENTIAL.id}`]: { status: 204 },
      [`POST /api/agents/${AGENT_ID}/credentials`]: {
        status: 502,
        body: { error: { code: 'credential_provider_failed', message: 'nope' } },
      },
    };
    stubApi(handlers);
    const onSaved = vi.fn();
    renderWithProviders(
      <CredentialModal
        agentId={AGENT_ID}
        mode={{ kind: 'replace', credential: CREDENTIAL }}
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );
    fireEvent.change(passwordValue(), { target: { value: SENTINEL } });
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    expect(
      await screen.findByText(
        'The credential was removed but could not be re-created — add it again.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Name', { exact: false })).toHaveAttribute('readonly');
    expect(onSaved).not.toHaveBeenCalled();

    // The retry: the credential is gone, so DELETE now 404s — tolerated — and
    // the POST succeeds.
    handlers[`DELETE /api/agents/${AGENT_ID}/credentials/${CREDENTIAL.id}`] = {
      status: 404,
      body: { error: { code: 'credential_not_found', message: 'gone' } },
    };
    handlers[`POST /api/agents/${AGENT_ID}/credentials`] = { status: 201, body: CREDENTIAL };
    fireEvent.change(passwordValue(), { target: { value: SENTINEL } });
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it('no hosts blocks the submit with CRED_HOSTS_REQUIRED', async () => {
    const mock = stubApi({});
    renderWithProviders(
      <CredentialModal
        agentId={AGENT_ID}
        mode={{ kind: 'add' }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText('Name', { exact: false }), {
      target: { value: 'github-token' },
    });
    fireEvent.change(screen.getByLabelText('Environment variable', { exact: false }), {
      target: { value: 'GITHUB_TOKEN' },
    });
    fireEvent.change(passwordValue(), { target: { value: SENTINEL } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText('Add at least one authorized host.')).toBeInTheDocument();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it('a replace-mode 409 is actionable: conflict copy, no name-field dead end, close-and-reload offered', async () => {
    const handlers: Record<string, { status: number; body?: unknown }> = {
      [`DELETE /api/agents/${AGENT_ID}/credentials/${CREDENTIAL.id}`]: { status: 204 },
      [`POST /api/agents/${AGENT_ID}/credentials`]: {
        status: 409,
        body: { error: { code: 'credential_name_taken', message: 'exists' } },
      },
    };
    stubApi(handlers);
    const onClose = vi.fn();
    renderWithProviders(
      <CredentialModal
        agentId={AGENT_ID}
        mode={{ kind: 'replace', credential: CREDENTIAL }}
        onClose={onClose}
        onSaved={vi.fn()}
      />,
    );
    fireEvent.change(passwordValue(), { target: { value: SENTINEL } });
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    expect(await screen.findByText(REPLACE_CONFLICT_MESSAGE)).toBeInTheDocument();
    expect(
      screen.queryByText('A credential with this name already exists for this agent.'),
    ).not.toBeInTheDocument();
    // Both alerts must agree — "add it again" would contradict "it exists again".
    expect(screen.getByText('The credential already exists again.')).toBeInTheDocument();
    expect(
      screen.queryByText('The credential was removed but could not be re-created — add it again.'),
    ).not.toBeInTheDocument();
    // Editing a field must not flip the alert back to "add it again": the
    // conflict is its own state, not the transient form error.
    fireEvent.change(screen.getByLabelText('Environment variable', { exact: false }), {
      target: { value: 'OTHER_TOKEN' },
    });
    expect(screen.getByText('The credential already exists again.')).toBeInTheDocument();
    expect(
      screen.queryByText('The credential was removed but could not be re-created — add it again.'),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close and reload' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('Escape clears the value as it closes', () => {
    const onClose = vi.fn();
    renderWithProviders(
      <CredentialModal
        agentId={AGENT_ID}
        mode={{ kind: 'add' }}
        onClose={onClose}
        onSaved={vi.fn()}
      />,
    );
    fireEvent.change(passwordValue(), { target: { value: SENTINEL } });
    expect(passwordValue().value).toBe(SENTINEL);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
    expect(passwordValue().value).toBe('');
    expect(document.body.innerHTML).not.toContain(SENTINEL);
  });

  it('a 400 invalid_value shows the bounds copy and logs nothing containing the value', async () => {
    const spies = (['log', 'warn', 'error', 'info'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    stubApi({
      [`POST /api/agents/${AGENT_ID}/credentials`]: {
        status: 400,
        body: {
          error: {
            code: 'invalid_value',
            message: 'value must be a string of at most 4096 characters without control characters',
          },
        },
      },
    });
    renderWithProviders(
      <CredentialModal
        agentId={AGENT_ID}
        mode={{ kind: 'add' }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText('Name', { exact: false }), {
      target: { value: 'github-token' },
    });
    fireEvent.change(screen.getByLabelText('Environment variable', { exact: false }), {
      target: { value: 'GITHUB_TOKEN' },
    });
    fireEvent.change(screen.getByLabelText('Add an authorized host'), {
      target: { value: 'github.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add host' }));
    fireEvent.change(passwordValue(), { target: { value: SENTINEL } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByText(/at most 4096 characters/)).toBeInTheDocument();
    // The value legitimately stays in the password field for correction after a
    // failed submit; it must never appear in a rendered message or a log call.
    for (const spy of spies) {
      for (const call of spy.mock.calls) {
        expect(JSON.stringify(call)).not.toContain(SENTINEL);
      }
    }
    expect(screen.queryByText(new RegExp(SENTINEL))).not.toBeInTheDocument();
  });

  it('Escape closes the modal', () => {
    const onClose = vi.fn();
    renderWithProviders(
      <CredentialModal
        agentId={AGENT_ID}
        mode={{ kind: 'add' }}
        onClose={onClose}
        onSaved={vi.fn()}
      />,
    );
    // PF's Modal listens for Escape on an element inside its own subtree
    // (the CreateAgentModal.test.tsx pattern fires it on a modal control).
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });
});
