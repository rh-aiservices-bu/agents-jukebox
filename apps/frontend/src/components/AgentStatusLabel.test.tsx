import { AGENT_STATUSES } from '@agents-jukebox/shared';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AGENT_STATUS_PRESENTATION, AgentStatusLabel } from './AgentStatusLabel';

describe('AgentStatusLabel', () => {
  it.each(AGENT_STATUSES)('renders the expected text for %s', (status) => {
    render(<AgentStatusLabel status={status} />);
    expect(screen.getByText(AGENT_STATUS_PRESENTATION[status].text)).toBeInTheDocument();
  });

  it.each(AGENT_STATUSES)('maps %s to the expected PF color class', (status) => {
    render(<AgentStatusLabel status={status} />);
    const { color, text } = AGENT_STATUS_PRESENTATION[status];
    const label = screen.getByText(text);
    // PF6's grey is the Label's unmodified default — no `pf-m-grey` class
    // exists to assert against (quality review L9).
    if (color !== 'grey') {
      expect(label.closest('.pf-v6-c-label')).toHaveClass(`pf-m-${color}`);
    }
  });

  it('has exactly the five AGENT_STATUSES keys', () => {
    expect(Object.keys(AGENT_STATUS_PRESENTATION).sort()).toEqual([...AGENT_STATUSES].sort());
  });
});
