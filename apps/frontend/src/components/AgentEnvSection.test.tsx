import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  ENV_NAME_DUPLICATE,
  ENV_NAME_INVALID,
  ENV_NAME_REQUIRED,
  ENV_NAME_RESERVED,
} from '../lib/agentValidation';
import { type AgentEnvRow, AgentEnvSection } from './AgentEnvSection';

function renderSection(envRows: AgentEnvRow[], canManage = true) {
  const onEnvRowsChange = vi.fn();
  const view = render(
    <AgentEnvSection envRows={envRows} onEnvRowsChange={onEnvRowsChange} canManage={canManage} />,
  );
  return { ...view, onEnvRowsChange };
}

describe('AgentEnvSection', () => {
  it('Add environment variable appends an empty row', () => {
    const { onEnvRowsChange } = renderSection([{ name: 'FOO', value: 'bar' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Add environment variable' }));
    expect(onEnvRowsChange).toHaveBeenCalledWith([
      { name: 'FOO', value: 'bar' },
      { name: '', value: '' },
    ]);
  });

  it('row remove uses the name, falling back to the positional label', () => {
    const { onEnvRowsChange } = renderSection([{ name: 'FOO', value: 'bar' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Remove FOO' }));
    expect(onEnvRowsChange).toHaveBeenCalledWith([]);

    renderSection([{ name: '', value: '' }]);
    expect(screen.getAllByRole('button', { name: 'Remove variable 1' }).at(-1)).toBeTruthy();
  });

  it('a duplicate name shows ENV_NAME_DUPLICATE', () => {
    renderSection([
      { name: 'FOO', value: '1' },
      { name: 'FOO', value: '2' },
    ]);
    expect(screen.getAllByText(ENV_NAME_DUPLICATE)).toHaveLength(2);
  });

  it('an invalid name shows ENV_NAME_INVALID', () => {
    renderSection([{ name: 'foo', value: '1' }]);
    expect(screen.getByText(ENV_NAME_INVALID)).toBeInTheDocument();
  });

  it('a reserved name names the variable as platform-set', () => {
    renderSection([{ name: 'HOME', value: '/x' }]);
    expect(screen.getByText(ENV_NAME_RESERVED('HOME'))).toBeInTheDocument();
  });

  it('an empty value is allowed (name-only row has no value error)', () => {
    renderSection([{ name: 'FOO', value: '' }]);
    expect(screen.queryByText(/Use at most 4096 characters/)).not.toBeInTheDocument();
    expect(screen.queryByText(ENV_NAME_REQUIRED)).not.toBeInTheDocument();
  });

  it('row errors clear on edit', () => {
    const { rerender } = render(
      <AgentEnvSection
        envRows={[{ name: 'foo', value: '1' }]}
        onEnvRowsChange={vi.fn()}
        canManage={true}
      />,
    );
    expect(screen.getByText(ENV_NAME_INVALID)).toBeInTheDocument();
    rerender(
      <AgentEnvSection
        envRows={[{ name: 'FOO', value: '1' }]}
        onEnvRowsChange={vi.fn()}
        canManage={true}
      />,
    );
    expect(screen.queryByText(ENV_NAME_INVALID)).not.toBeInTheDocument();
  });

  it('ids stay index-based even for HTML-id-invalid names', () => {
    renderSection([{ name: 'A B/C', value: '1' }]);
    const nameInput = screen.getByLabelText('Environment variable 1 name');
    expect(nameInput).toHaveAttribute('id', 'config-env-0-name');
    expect(document.getElementById('config-env-0-name')).toBe(nameInput);
    expect(document.querySelector('[id*="A B/C"]')).toBeNull();
  });

  it('a row with a value but no name shows ENV_NAME_REQUIRED', () => {
    renderSection([{ name: '', value: 'orphan' }]);
    expect(screen.getByText(ENV_NAME_REQUIRED)).toBeInTheDocument();
  });

  it('never renders the conditional as literal text (valid and invalid rows)', () => {
    const { container } = render(
      <AgentEnvSection
        envRows={[
          { name: 'FOO', value: 'bar' },
          { name: 'foo', value: '' },
        ]}
        onEnvRowsChange={vi.fn()}
        canManage={true}
      />,
    );
    expect(container.textContent).not.toContain('rowError');
    expect(container.textContent).not.toContain('&&');
    // A valid row shows no error helper at all; the invalid one shows exactly one.
    expect(screen.getAllByText(ENV_NAME_INVALID)).toHaveLength(1);
  });

  it('a shared user sees text rows with no inputs, helpers or remove buttons', () => {
    renderSection([{ name: 'FOO', value: 'bar' }], false);
    expect(screen.getByText('FOO')).toBeInTheDocument();
    expect(screen.getByText('bar')).toBeInTheDocument();
    expect(screen.queryByLabelText('Environment variable 1 name')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove FOO' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Add environment variable' }),
    ).not.toBeInTheDocument();
  });
});
