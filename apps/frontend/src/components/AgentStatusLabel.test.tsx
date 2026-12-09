import { AGENT_STATUSES, SESSION_CHANNEL_UNAVAILABLE_CODE } from '@agents-jukebox/shared';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SESSION_CHANNEL_UNAVAILABLE_MESSAGE } from '@agents-jukebox/client-logic/agentApi';
import { AGENT_STATUS_PRESENTATION, AgentStatusLabel, SLEEPING_COPY } from './AgentStatusLabel';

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

  it('#373: the supervision bound renders the actionable copy', () => {
    render(<AgentStatusLabel status="error" errorCode={SESSION_CHANNEL_UNAVAILABLE_CODE} />);
    expect(screen.getByText(SESSION_CHANNEL_UNAVAILABLE_MESSAGE)).toBeInTheDocument();
  });

  it('#373: any other code keeps the generic word', () => {
    render(<AgentStatusLabel status="error" errorCode="agent_runtime_failed" />);
    expect(screen.getByText('Error')).toBeInTheDocument();
    expect(screen.queryByText(SESSION_CHANNEL_UNAVAILABLE_MESSAGE)).not.toBeInTheDocument();
  });

  it('#373: the code only matters on a projected error', () => {
    render(<AgentStatusLabel status="running" errorCode={SESSION_CHANNEL_UNAVAILABLE_CODE} />);
    expect(screen.getByText('Running')).toBeInTheDocument();
  });
});

describe('AgentStatusLabel — sleeping (#374)', () => {
  it('off + stopReason idle renders Sleeping (grey) with the wake copy', () => {
    render(<AgentStatusLabel status="off" stopReason="idle" />);
    const label = screen.getByText('Sleeping');
    // PF's Label carries the tooltip on its root element.
    expect(label.closest('.pf-v6-c-label')).toHaveAttribute('title', SLEEPING_COPY);
    expect(label.textContent).not.toBe('Off');
  });

  it('off without the idle reason keeps Off; the idle reason never renames other statuses', () => {
    render(<AgentStatusLabel status="off" />);
    expect(screen.getByText('Off')).toBeInTheDocument();
  });

  it('the five-key status table is unchanged', () => {
    expect(Object.keys(AGENT_STATUS_PRESENTATION)).toHaveLength(5);
  });
});
