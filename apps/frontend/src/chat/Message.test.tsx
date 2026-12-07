// biome-ignore-all lint/a11y/useValidAriaRole: `Message`'s `role` prop names the message author, not an ARIA role.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Message } from './Message';

describe('Message', () => {
  it('renders GFM code blocks, lists and tables for agent text', () => {
    render(
      <Message
        role="agent"
        text={
          'Intro\n\n- one\n- two\n\n```js\nconst x = 1;\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |'
        }
      />,
    );
    expect(screen.getByText('const x = 1;')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    const table = screen.getByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'a' })).toBeInTheDocument();
    expect(within(table).getByRole('cell', { name: '1' })).toBeInTheDocument();
  });

  it('offers a copy action for a fenced code block', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    render(<Message role="agent" text={'```js\nconst x = 1;\n```'} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining('const x = 1;')),
    );
    expect(await screen.findByRole('button', { name: 'Code copied' })).toBeInTheDocument();
  });

  it('never renders raw HTML from an agent message', () => {
    const { container } = render(
      <Message
        role="agent"
        text={'Hello <script>alert("x")</script> <img src="x" onerror="alert(1)">'}
      />,
    );
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('[onerror]')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
  });

  it('drops Markdown images from agent text', () => {
    const { container } = render(
      <Message role="agent" text={'Look: ![x](https://attacker.example/t.gif)'} />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('opens links in a new tab with noopener noreferrer, and drops javascript: hrefs', () => {
    const { container } = render(
      <Message role="agent" text={'[good](https://example.com/page)'} />,
    );
    const link = screen.getByRole('link', { name: 'good' });
    expect(link).toHaveAttribute('href', 'https://example.com/page');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');

    const unsafe = render(<Message role="agent" text={'[x](javascript:alert(1))'} />);
    expect(unsafe.container.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
  });

  it('renders user text literally: no Markdown, no HTML', () => {
    const { container } = render(<Message role="user" text={'**bold** and <b>raw</b>'} />);
    expect(container.querySelector('strong')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
    expect(screen.getByText('**bold** and <b>raw</b>')).toBeInTheDocument();
  });

  it('renders partial agent text through the same Markdown pipeline', () => {
    render(<Message role="agent" text={'- partial answer'} />);
    expect(screen.getByRole('list')).toBeInTheDocument();
    expect(screen.getByRole('listitem')).toHaveTextContent('partial answer');
  });
});
