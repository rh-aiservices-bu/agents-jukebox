import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Thinking } from './Thinking';

describe('Thinking', () => {
  it('collapses by default, shows a preview, and expands in place', () => {
    render(<Thinking text={'Weigh the options\nThen answer.'} final={true} />);

    expect(screen.getByText('Thinking')).toBeInTheDocument();
    expect(screen.getByText('Done')).toBeInTheDocument();
    expect(screen.getByText('Weigh the options')).toBeInTheDocument();
    expect(screen.queryByText(/Then answer\./)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getByText(/Then answer\./)).toBeInTheDocument();
  });

  it('marks a streaming thought as running and renders its text literally', () => {
    render(<Thinking text={'**not markdown**\nsecond line'} final={false} />);
    expect(screen.getByText('Thinking…')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getByText(/second line/)).toBeInTheDocument();
    expect(screen.queryByText('not markdown')).not.toBeInTheDocument();
  });
});
