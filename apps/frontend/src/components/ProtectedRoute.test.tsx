import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { AuthContext } from '../contexts/AuthContext';
import { makeAuthValue } from '../test/fixtures';
import { ProtectedRoute } from './ProtectedRoute';

function renderAt(value: ReturnType<typeof makeAuthValue>) {
  return render(
    <AuthContext.Provider value={value}>
      <MemoryRouter initialEntries={['/agents']}>
        <Routes>
          <Route path="/login" element={<p>login-page</p>} />
          <Route
            path="/agents"
            element={
              <ProtectedRoute>
                <p>protected-content</p>
              </ProtectedRoute>
            }
          />
        </Routes>
      </MemoryRouter>
    </AuthContext.Provider>,
  );
}

describe('ProtectedRoute', () => {
  it('redirects to login when unauthenticated', () => {
    renderAt(makeAuthValue({ status: 'unauthenticated', isAuthenticated: false, user: null }));
    expect(screen.getByText('login-page')).toBeInTheDocument();
  });

  it('shows a spinner while loading and withholds children', () => {
    renderAt(makeAuthValue({ status: 'loading', isLoading: true, isAuthenticated: false }));
    expect(screen.getByLabelText('Loading authentication')).toBeInTheDocument();
    expect(screen.queryByText('protected-content')).not.toBeInTheDocument();
  });

  it('renders children when authenticated', () => {
    renderAt(makeAuthValue());
    expect(screen.getByText('protected-content')).toBeInTheDocument();
  });

  it('shows Access denied for a non-admin with requiredRole admin', () => {
    render(
      <AuthContext.Provider value={makeAuthValue({ isAdmin: false, hasRole: () => false })}>
        <MemoryRouter initialEntries={['/administration']}>
          <Routes>
            <Route path="/login" element={<p>login-page</p>} />
            <Route
              path="/administration"
              element={
                <ProtectedRoute requiredRole="admin">
                  <p>admin-content</p>
                </ProtectedRoute>
              }
            />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(screen.getByRole('heading', { name: 'Access denied' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go to Agents' })).toBeInTheDocument();
    expect(screen.queryByText('admin-content')).not.toBeInTheDocument();
  });

  it('renders children for an admin with requiredRole admin', () => {
    render(
      <AuthContext.Provider value={makeAuthValue({ isAdmin: true, hasRole: () => true })}>
        <MemoryRouter initialEntries={['/administration']}>
          <Routes>
            <Route
              path="/administration"
              element={
                <ProtectedRoute requiredRole="admin">
                  <p>admin-content</p>
                </ProtectedRoute>
              }
            />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    expect(screen.getByText('admin-content')).toBeInTheDocument();
  });
});
