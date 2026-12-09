import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TEST_THEME } from '../test/theme';
import type { ThemeIndexEntry } from '../theme/load';
import { DEFAULT_SETTINGS } from './store';
import { UiProvider, useUi } from './UiProvider';

const INDEX: ThemeIndexEntry[] = [
  { id: 'redhat', name: 'Red Hat', file: 'themes/redhat.json' },
  { id: 'extra', name: 'Extra', file: 'themes/extra/extra.json' },
];

function Controls(): ReactElement {
  const { setTheme, theme } = useUi();
  return (
    <>
      <button type="button" onClick={() => setTheme('extra')}>
        pick extra
      </button>
      <span data-testid="theme">{theme.name}</span>
    </>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('UiProvider themes', () => {
  it('retries an extra-theme fetch on reselect after a failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let calls = 0;
    const loadThemeFile = vi.fn(async (_entry: ThemeIndexEntry): Promise<unknown> => {
      calls += 1;
      if (calls === 1) throw new Error('offline');
      return { name: 'Extra' };
    });
    render(
      <UiProvider
        initialSettings={DEFAULT_SETTINGS}
        initialTheme={TEST_THEME}
        baseTheme={TEST_THEME}
        initialThemeIndex={INDEX}
        loadThemeFile={loadThemeFile}
      >
        <Controls />
      </UiProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'pick extra' }));
    await waitFor(() => {
      expect(loadThemeFile).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await Promise.resolve();
    });
    // The failed fetch never applied its theme; the base one stays.
    expect(screen.getByTestId('theme')).toHaveTextContent('Red Hat');

    // A reselect retries instead of reusing the rejected promise for the
    // rest of the session.
    fireEvent.click(screen.getByRole('button', { name: 'pick extra' }));
    await waitFor(() => {
      expect(loadThemeFile).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.getByTestId('theme')).toHaveTextContent('Extra');
    });
  });
});
