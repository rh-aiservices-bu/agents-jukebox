import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { App } from './App';

vi.mock('./term/Terminal', () => {
  function Terminal(props: { sandboxName: string; wsUrl: string }): string {
    return `${props.sandboxName}@${props.wsUrl}`;
  }
  return { Terminal };
});

describe('App', () => {
  it('renders the stub heading', () => {
    render(<App />);
    expect(screen.getByRole('heading', { name: 'agents-jukebox' })).toBeInTheDocument();
  });

  it('renders the terminal host route for /terminal/<name>', () => {
    window.history.pushState({}, '', '/terminal/sb-1');
    render(<App />);
    expect(
      screen.getByText(/^sb-1@ws:\/\/.+\/term\/sb-1$/),
    ).toBeInTheDocument();
  });
});
