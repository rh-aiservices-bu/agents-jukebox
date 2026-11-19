/**
 * Protected route (#75) — port of sardeenz `components/ProtectedRoute.tsx`,
 * minus the `authMode === 'none'` branch and the `state.from` redirect
 * (login is a full-page round trip that always lands on `/`).
 */
import type { AuthRole } from '@agents-jukebox/shared';
import { Bullseye, Spinner } from '@patternfly/react-core';
import type { ReactNode } from 'react';
import { Navigate } from 'react-router';
import { useAuth } from '../contexts/AuthContext';
import { AccessDenied } from '../pages/AccessDenied';
import { LOGIN_ROUTE } from '../routes';

export interface ProtectedRouteProps {
  children: ReactNode;
  requiredRole?: AuthRole;
}

export function ProtectedRoute({ children, requiredRole }: ProtectedRouteProps) {
  const { isLoading, isAuthenticated, hasRole } = useAuth();

  if (isLoading) {
    return (
      <Bullseye>
        <Spinner aria-label="Loading authentication" />
      </Bullseye>
    );
  }

  if (!isAuthenticated) {
    return <Navigate to={LOGIN_ROUTE} replace />;
  }

  if (requiredRole && !hasRole(requiredRole)) {
    return <AccessDenied />;
  }

  return <>{children}</>;
}
