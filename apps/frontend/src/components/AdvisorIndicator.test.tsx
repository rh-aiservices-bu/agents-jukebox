// #112 — the Administration page's advisor indicator renders the post-0.1.11
// truth: proposals are held for manual approval, the in-sandbox guide is not
// installed (linking issue #335), and the stale availability copy is gone.
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { AdvisorIndicator } from './AdvisorIndicator';

const ISSUE_335_URL = 'https://github.com/rh-aiservices-bu/agents-jukebox/issues/335';

describe('AdvisorIndicator', () => {
  it('renders the manual-approval copy and the guide limitation', () => {
    render(<AdvisorIndicator />);
    expect(screen.getByText(/every proposal needs manual approval/)).toBeInTheDocument();
    expect(
      screen.getByText(/the advisor gives an agent no way to approve its own request/),
    ).toBeInTheDocument();
    expect(screen.getByText(/not installed on this gateway/)).toBeInTheDocument();
    expect(screen.getByText(/does not take effect yet/)).toBeInTheDocument();
    expect(screen.getByText(/#6212/)).toBeInTheDocument();
  });

  it('links issue #335 with the issue URL', () => {
    render(<AdvisorIndicator />);
    const link = screen.getByRole('link', { name: '#335' });
    expect(link).toHaveAttribute('href', ISSUE_335_URL);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noreferrer');
  });

  it('drops the stale availability sentences', () => {
    render(<AdvisorIndicator />);
    expect(screen.queryByText(/not yet available/)).not.toBeInTheDocument();
    expect(screen.queryByText(/can never approve/)).not.toBeInTheDocument();
    expect(screen.queryByText(/0\.1\.10/)).not.toBeInTheDocument();
    expect(screen.queryByText(/current gateway release/)).not.toBeInTheDocument();
  });
});
