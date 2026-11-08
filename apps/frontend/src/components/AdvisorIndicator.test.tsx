// #112 (b) — the Administration page's advisor indicator renders the
// documented configuration copy.
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { AdvisorIndicator } from './AdvisorIndicator';

describe('AdvisorIndicator', () => {
  it('renders the manual-approval copy', () => {
    render(<AdvisorIndicator />);
    expect(
      screen.getByText(
        'The policy advisor is on: agents may ask for network access; every proposal needs manual approval.',
      ),
    ).toBeInTheDocument();
  });
});
