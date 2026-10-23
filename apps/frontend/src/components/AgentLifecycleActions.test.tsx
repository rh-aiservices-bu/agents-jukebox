import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '../test/api';
import { AgentLifecycleActions, LIFECYCLE_PENDING_TOOLTIP } from './AgentLifecycleActions';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AgentLifecycleActions', () => {
  it('renders the three labelled, aria-disabled buttons', () => {
    render(<AgentLifecycleActions agentName="demo" />);
    expect(screen.getByRole('button', { name: 'Start demo' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Stop demo' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Open terminal of demo' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('clicking triggers no fetch', () => {
    const mock = stubApi({});
    render(<AgentLifecycleActions agentName="demo" />);
    fireEvent.click(screen.getByRole('button', { name: 'Start demo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stop demo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open terminal of demo' }));
    expect(mock).not.toHaveBeenCalled();
  });

  it('shows the tooltip on hover', async () => {
    render(<AgentLifecycleActions agentName="demo" />);
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Start demo' }));
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent(LIFECYCLE_PENDING_TOOLTIP);
  });
});
