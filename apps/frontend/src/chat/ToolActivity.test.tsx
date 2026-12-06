import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ToolActivity } from './ToolActivity';

describe('ToolActivity', () => {
  it('is collapsed by default and keeps the summary out of the DOM', () => {
    render(<ToolActivity name="bash" state="updated" summary="exit code 0" />);
    const toggle = screen.getByRole('button', { name: 'Tool call: bash' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle.tagName).toBe('BUTTON');
    expect(screen.queryByText('exit code 0')).toBeNull();
  });

  it('expands on activation and shows the state copy plus the plain summary', () => {
    render(<ToolActivity name="bash" state="updated" summary="exit code 0" />);
    fireEvent.click(screen.getByRole('button', { name: 'Tool call: bash' }));
    expect(screen.getByRole('button', { name: 'Tool call: bash' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.getByText('exit code 0')).toBeInTheDocument();
  });

  it('updates in place to finished/ok without losing the expansion', () => {
    const { rerender } = render(<ToolActivity name="bash" state="started" summary="working" />);
    fireEvent.click(screen.getByRole('button', { name: 'Tool call: bash' }));
    rerender(<ToolActivity name="bash" state="finished" summary="exit code 0" outcome="ok" />);
    expect(screen.getAllByRole('button', { name: 'Tool call: bash' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Tool call: bash' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.getByText('Finished')).toBeInTheDocument();
    expect(screen.getByText('Done').closest('.pf-v6-c-label')).toHaveClass('pf-m-green');
  });

  it('shows the red Failed label for a failed outcome', () => {
    render(<ToolActivity name="bash" state="finished" summary="exit code 1" outcome="failed" />);
    fireEvent.click(screen.getByRole('button', { name: 'Tool call: bash' }));
    expect(screen.getByText('Failed').closest('.pf-v6-c-label')).toHaveClass('pf-m-red');
  });
});
