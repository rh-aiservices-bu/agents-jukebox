/** The test renderer: the UI provider, a MemoryRouter with basename `/next`
 *  and the shipped settings defaults. */
import { type RenderResult, render } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { DEFAULT_SETTINGS, type Settings } from '../settings/store';
import { UiProvider } from '../settings/UiProvider';
import { TEST_THEME } from './theme';

export function renderWithUi(
  ui: ReactNode,
  options: { entries?: string[]; settings?: Settings } = {},
): RenderResult {
  return render(
    <UiProvider
      initialSettings={options.settings ?? DEFAULT_SETTINGS}
      initialTheme={TEST_THEME}
      baseTheme={TEST_THEME}
      initialThemeIndex={[{ id: 'redhat', name: 'Red Hat', file: 'themes/redhat.json' }]}
    >
      <MemoryRouter basename="/next" initialEntries={options.entries ?? ['/next/']}>
        {ui as ReactElement}
      </MemoryRouter>
    </UiProvider>,
  );
}
