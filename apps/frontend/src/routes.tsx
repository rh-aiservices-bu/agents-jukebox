/**
 * Route table (#75) — exemplar sardeenz `routes.tsx`. Drives both the
 * `<Routes>` in `App.tsx` and the sidebar `Nav`.
 */
import type { AuthRole } from '@agents-jukebox/shared';
import type { ReactElement } from 'react';
import { Administration } from './pages/Administration';
import { Agents } from './pages/Agents';

export interface RouteConfig {
  path: string;
  label: string;
  itemId: string;
  element: ReactElement;
  requiredRole?: AuthRole;
}

export const DEFAULT_ROUTE = '/agents';
export const LOGIN_ROUTE = '/login';

export const routes: RouteConfig[] = [
  { path: '/agents', label: 'Agents', itemId: 'agents', element: <Agents /> },
  {
    path: '/administration',
    label: 'Administration',
    itemId: 'administration',
    element: <Administration />,
    requiredRole: 'admin',
  },
];
