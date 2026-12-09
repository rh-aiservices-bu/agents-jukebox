import { HOST_DUPLICATE, HOST_INVALID } from '@agents-jukebox/client-logic/agentValidation';
import type { EffectiveNetworkHost } from '@agents-jukebox/shared';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AgentAllowedHostsSection } from './AgentAllowedHostsSection';

const BASELINE: EffectiveNetworkHost = {
  host: 'registry.redhat.io',
  sources: ['baseline'],
  allowed: true,
  blockedByAdmin: false,
};

function renderSection(over: Partial<Parameters<typeof AgentAllowedHostsSection>[0]> = {}) {
  const onDraftHostsChange = vi.fn();
  const props = {
    harness: 'ompbox' as const,
    draftHosts: [] as string[],
    onDraftHostsChange,
    effectiveHosts: [BASELINE] as readonly EffectiveNetworkHost[],
    policyError: false,
    canManage: true,
    ...over,
  };
  const view = render(<AgentAllowedHostsSection {...props} />);
  return { ...view, onDraftHostsChange };
}

describe('AgentAllowedHostsSection', () => {
  it('a valid host becomes a chip in Added by you', () => {
    const { onDraftHostsChange } = renderSection();
    fireEvent.change(screen.getByLabelText('Add a website'), {
      target: { value: 'pypi.org' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(onDraftHostsChange).toHaveBeenCalledWith(['pypi.org']);
  });

  it('a scheme-bearing value shows HOST_INVALID and the error clears on edit', () => {
    renderSection();
    const input = screen.getByLabelText('Add a website');
    fireEvent.change(input, { target: { value: 'https://example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText(HOST_INVALID)).toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'example.com' } });
    expect(screen.queryByText(HOST_INVALID)).not.toBeInTheDocument();
  });

  it('a wildcard host is rejected with the exact-hostname copy (#86 rule)', () => {
    renderSection();
    fireEvent.change(screen.getByLabelText('Add a website'), {
      target: { value: '*.example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText(HOST_INVALID)).toBeInTheDocument();
  });

  it('a duplicate host shows HOST_DUPLICATE', () => {
    renderSection({ draftHosts: ['pypi.org'] });
    fireEvent.change(screen.getByLabelText('Add a website'), {
      target: { value: 'pypi.org' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText(HOST_DUPLICATE)).toBeInTheDocument();
  });

  it('Enter submits the form and the close button removes a chip', () => {
    const { onDraftHostsChange } = renderSection({ draftHosts: ['pypi.org'] });
    fireEvent.change(screen.getByLabelText('Add a website'), {
      target: { value: 'example.com' },
    });
    fireEvent.submit(screen.getByLabelText('Add a website').closest('form') as HTMLFormElement);
    expect(onDraftHostsChange).toHaveBeenCalledWith(['pypi.org', 'example.com']);

    onDraftHostsChange.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Remove pypi.org' }));
    expect(onDraftHostsChange).toHaveBeenCalledWith([]);
  });

  it('baseline chips have no close button', () => {
    renderSection();
    expect(screen.getByText('Included by the ompbox harness')).toBeInTheDocument();
    expect(screen.getByText('registry.redhat.io')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Remove registry.redhat.io' }),
    ).not.toBeInTheDocument();
  });

  it('a blocked agent host is removable, focusable (tooltip trigger) and carries the blocked accessible name', () => {
    const { onDraftHostsChange } = renderSection({
      draftHosts: ['pypi.org'],
      effectiveHosts: [
        BASELINE,
        { host: 'pypi.org', sources: ['agent'], allowed: false, blockedByAdmin: true },
      ],
    });
    // The screen-reader affordance stays on the label itself.
    expect(screen.getByLabelText('pypi.org — blocked by administrator policy')).toBeInTheDocument();
    // The tooltip's trigger is the focusable wrapper — a disabled inner button
    // swallows pointer events and has no focus path, so a label-anchored
    // tooltip could never open.
    // The trigger is the focusable wrapper (no role/label of its own — the
    // Label inside keeps the blocked accessible name).
    const trigger = document.querySelector('[tabindex="0"]') as HTMLElement;
    expect(trigger).not.toBeNull();
    trigger.focus();
    expect(trigger).toHaveFocus();
    // Keyboard path ONLY (no pointer event): the round-1 defect was that a
    // disabled label has no focus path at all.
    fireEvent.focus(trigger);
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'pypi.org is blocked by administrator policy',
    );
    // Blur closes it; the pointer path opens it independently.
    fireEvent.blur(trigger);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    fireEvent.mouseEnter(trigger);
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'pypi.org is blocked by administrator policy',
    );
    // PF disables a clickable-disabled label's close button; the component
    // re-enables it so a blocked host the user added can still go.
    const close = screen.getByRole('button', { name: 'Remove pypi.org' });
    expect(close).not.toBeDisabled();
    fireEvent.click(close);
    expect(onDraftHostsChange).toHaveBeenCalledWith([]);
  });

  it('a blocked baseline chip carries the same aria-label and is not removable', () => {
    renderSection({
      effectiveHosts: [
        { host: 'registry.redhat.io', sources: ['baseline'], allowed: false, blockedByAdmin: true },
      ],
    });
    expect(
      screen.getByLabelText('registry.redhat.io — blocked by administrator policy'),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Remove registry.redhat.io' }),
    ).not.toBeInTheDocument();
  });

  it('the policy warning hides the baseline group but keeps the agent hosts', () => {
    renderSection({ draftHosts: ['pypi.org'], policyError: true, effectiveHosts: undefined });
    expect(screen.queryByText('Included by the ompbox harness')).not.toBeInTheDocument();
    expect(screen.getByText('pypi.org')).toBeInTheDocument();
  });

  it('a shared user sees the groups but no add form and no close buttons (read-only)', () => {
    renderSection({ draftHosts: ['pypi.org'], canManage: false });
    expect(screen.getByText('pypi.org')).toBeInTheDocument();
    expect(screen.queryByLabelText('Add a website')).not.toBeInTheDocument();
    // Removal is a management action: no close button on the user's own chip
    // for a shared user (the draft is local and Save is hidden).
    expect(screen.queryByRole('button', { name: 'Remove pypi.org' })).not.toBeInTheDocument();
  });
});
