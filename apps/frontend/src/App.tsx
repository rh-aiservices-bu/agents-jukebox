/**
 * App shell (#75) — sardeenz-pattern masthead + sidebar (ADR-013), ported
 * to React 19 + Biome + `fetch` + cookie-session auth. Gates on connection
 * and auth status before rendering the router; `Shell` is the
 * authenticated layout (masthead toolbar, nav, notification drawer).
 */
import {
  Button,
  Content,
  ContentVariants,
  Drawer,
  DrawerContent,
  DrawerContentBody,
  DrawerPanelContent,
  Dropdown,
  DropdownItem,
  DropdownList,
  EmptyState,
  EmptyStateActions,
  EmptyStateBody,
  EmptyStateFooter,
  Masthead,
  MastheadContent,
  MastheadMain,
  MastheadToggle,
  MenuToggle,
  Nav,
  NavItem,
  NavList,
  Page,
  PageSection,
  PageSidebar,
  PageSidebarBody,
  Spinner,
  ToggleGroup,
  ToggleGroupItem,
  Toolbar,
  ToolbarContent,
  ToolbarGroup,
  ToolbarItem,
} from '@patternfly/react-core';
import BarsIcon from '@patternfly/react-icons/dist/esm/icons/bars-icon';
import ExclamationCircleIcon from '@patternfly/react-icons/dist/esm/icons/exclamation-circle-icon';
import MoonIcon from '@patternfly/react-icons/dist/esm/icons/moon-icon';
import SunIcon from '@patternfly/react-icons/dist/esm/icons/sun-icon';
import UserIcon from '@patternfly/react-icons/dist/esm/icons/user-icon';
import type { ComponentType, ReactElement, ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { Link, Navigate, Outlet, Route, Routes, useLocation } from 'react-router';
import { AlertToastGroup } from './components/AlertToastGroup';
import { AppBrand, BrandMasthead } from './components/AppBrand';
import { NotificationBadgeButton, NotificationDrawer } from './components/NotificationDrawer';
import { ProtectedRoute } from './components/ProtectedRoute';
import { useAuth } from './contexts/AuthContext';
import { useConnection } from './contexts/ConnectionContext';
import { useNotifications } from './contexts/NotificationContext';
import { clearLoginReturn, readLoginReturn } from './lib/loginReturn';
import { type Theme, ThemeContext, useTheme } from './lib/theme';
import { AccessDenied } from './pages/AccessDenied';
import { AgentPage } from './pages/AgentPage';
import { AgentSetup } from './pages/AgentSetup';
import { Login } from './pages/Login';
import { NotFound } from './pages/NotFound';
import { DEFAULT_ROUTE, LOGIN_ROUTE, routes } from './routes';
import './App.css';

/** #369 — the OAuth callback lands on `/`; restore the page a link pointed
 *  at before the login round trip. Read once (StrictMode re-renders see the
 *  same value) and cleared after the navigation. */
function RootRedirect(): ReactElement {
  const [target] = useState<string | undefined>(() => readLoginReturn());
  useEffect(() => clearLoginReturn(), []);
  return <Navigate to={target ?? DEFAULT_ROUTE} replace />;
}

function StatusPage({
  titleText,
  icon,
  status,
  body,
  action,
}: {
  titleText: string;
  icon: ComponentType;
  status?: 'danger';
  body: string;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <Page masthead={<BrandMasthead />}>
      <PageSection isFilled>
        <EmptyState titleText={titleText} headingLevel="h2" icon={icon} status={status}>
          <EmptyStateBody>{body}</EmptyStateBody>
          {action && (
            <EmptyStateFooter>
              <EmptyStateActions>
                <Button variant="primary" onClick={action.onClick}>
                  {action.label}
                </Button>
              </EmptyStateActions>
            </EmptyStateFooter>
          )}
        </EmptyState>
      </PageSection>
    </Page>
  );
}

function Shell({ theme, onThemeChange }: { theme: Theme; onThemeChange: (theme: Theme) => void }) {
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isUserMenuOpen, setIsUserMenuOpen] = useState(false);
  const { unreadCount } = useNotifications();
  const { user, isAdmin, hasRole, logout } = useAuth();
  const location = useLocation();

  // #369 — the remembered post-login path is used by the `/` route only; once
  // an authenticated page renders elsewhere it is stale.
  useEffect(() => {
    if (location.pathname !== '/') {
      clearLoginReturn();
    }
  }, [location.pathname]);

  const toolbar = (
    <Toolbar isFullHeight isStatic>
      <ToolbarContent>
        <ToolbarGroup
          variant="action-group-plain"
          align={{ default: 'alignEnd' }}
          gap={{ default: 'gapMd' }}
        >
          <ToolbarItem>
            <ToggleGroup aria-label="Theme toggle">
              <ToggleGroupItem
                icon={<SunIcon />}
                aria-label="Light theme"
                isSelected={theme === 'light'}
                onChange={() => onThemeChange('light')}
              />
              <ToggleGroupItem
                icon={<MoonIcon />}
                aria-label="Dark theme"
                isSelected={theme === 'dark'}
                onChange={() => onThemeChange('dark')}
              />
            </ToggleGroup>
          </ToolbarItem>
          <ToolbarItem>
            <NotificationBadgeButton
              onClick={() => setIsDrawerOpen(!isDrawerOpen)}
              unreadCount={unreadCount}
              isExpanded={isDrawerOpen}
            />
          </ToolbarItem>
          <ToolbarItem>
            <Dropdown
              isOpen={isUserMenuOpen}
              onSelect={() => setIsUserMenuOpen(false)}
              onOpenChange={setIsUserMenuOpen}
              popperProps={{ position: 'right' }}
              shouldFocusToggleOnSelect
              toggle={(toggleRef) => (
                <MenuToggle
                  ref={toggleRef}
                  icon={<UserIcon />}
                  isExpanded={isUserMenuOpen}
                  aria-label={`User menu for ${user?.username ?? 'user'}`}
                  onClick={() => setIsUserMenuOpen((open) => !open)}
                >
                  {user?.username}
                  {isAdmin ? ' (admin)' : ''}
                </MenuToggle>
              )}
            >
              <DropdownList>
                <DropdownItem key="logout" onClick={() => void logout()}>
                  Log out
                </DropdownItem>
              </DropdownList>
            </Dropdown>
          </ToolbarItem>
        </ToolbarGroup>
      </ToolbarContent>
    </Toolbar>
  );

  const masthead = (
    <Masthead>
      <MastheadMain>
        <MastheadToggle>
          <Button
            variant="plain"
            icon={<BarsIcon />}
            aria-label="Global navigation"
            aria-expanded={isSidebarOpen}
            onClick={() => setIsSidebarOpen((open) => !open)}
          />
        </MastheadToggle>
        <AppBrand />
      </MastheadMain>
      <MastheadContent>{toolbar}</MastheadContent>
    </Masthead>
  );

  const sidebar = (
    <PageSidebar isSidebarOpen={isSidebarOpen}>
      <PageSidebarBody isFilled>
        <Nav aria-label="Global">
          <NavList>
            {routes
              .filter((route) => !route.requiredRole || hasRole(route.requiredRole))
              .map((route) => (
                <NavItem
                  key={route.itemId}
                  itemId={route.itemId}
                  isActive={
                    location.pathname === route.path ||
                    location.pathname.startsWith(`${route.path}/`)
                  }
                >
                  <Link to={route.path}>{route.label}</Link>
                </NavItem>
              ))}
          </NavList>
        </Nav>
      </PageSidebarBody>
      <PageSidebarBody>
        <Content component={ContentVariants.small}>Version {__APP_VERSION__}</Content>
        <Content
          component={ContentVariants.a}
          href="https://github.com/rh-aiservices-bu/agents-jukebox"
          target="_blank"
          rel="noreferrer"
        >
          Source on GitHub
        </Content>
      </PageSidebarBody>
    </PageSidebar>
  );

  return (
    <Page masthead={masthead} sidebar={sidebar}>
      <Drawer isExpanded={isDrawerOpen} onExpand={() => setIsDrawerOpen(true)}>
        <DrawerContent
          panelContent={
            <DrawerPanelContent>
              <NotificationDrawer onClose={() => setIsDrawerOpen(false)} />
            </DrawerPanelContent>
          }
        >
          <DrawerContentBody className="aj-app-content">
            <Outlet />
          </DrawerContentBody>
        </DrawerContent>
      </Drawer>
    </Page>
  );
}

export function App() {
  const { theme, setTheme } = useTheme();
  const { status, retryConnection } = useConnection();
  const auth = useAuth();
  const { toastNotifications, removeToastNotification } = useNotifications();

  let content: ReactNode;
  if (status === 'initializing') {
    content = (
      <StatusPage titleText="Initializing…" icon={Spinner} body="Loading agents-jukebox…" />
    );
  } else if (status === 'connecting') {
    content = (
      <StatusPage
        titleText="Connecting to server…"
        icon={Spinner}
        body="Waiting for the backend to become available."
      />
    );
  } else if (status === 'failed') {
    content = (
      <StatusPage
        titleText="Unable to connect to server"
        icon={ExclamationCircleIcon}
        status="danger"
        body="The backend server is not responding."
        action={{ label: 'Retry connection', onClick: retryConnection }}
      />
    );
  } else if (auth.status === 'loading') {
    content = (
      <StatusPage titleText="Initializing…" icon={Spinner} body="Loading authentication…" />
    );
  } else if (auth.status === 'denied') {
    content = <AccessDenied fullPage />;
  } else {
    content = (
      <Routes>
        <Route
          path={LOGIN_ROUTE}
          element={auth.isAuthenticated ? <Navigate to={DEFAULT_ROUTE} replace /> : <Login />}
        />
        <Route
          element={
            <ProtectedRoute>
              <Shell theme={theme} onThemeChange={setTheme} />
            </ProtectedRoute>
          }
        >
          <Route path="/" element={<RootRedirect />} />
          {routes.map((route) => (
            <Route
              key={route.path}
              path={route.path}
              element={
                route.requiredRole ? (
                  <ProtectedRoute requiredRole={route.requiredRole}>{route.element}</ProtectedRoute>
                ) : (
                  route.element
                )
              }
            />
          ))}
          <Route path="/agents/:id" element={<AgentPage />} />
          <Route path="/agents/:id/setup" element={<AgentSetup />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    );
  }

  return (
    // #260 — the applied theme travels by context to the Agent page's
    // terminal (the single `useTheme()` above stays the only state owner).
    <ThemeContext.Provider value={theme}>
      <AlertToastGroup notifications={toastNotifications} onRemove={removeToastNotification} />
      {content}
    </ThemeContext.Provider>
  );
}
