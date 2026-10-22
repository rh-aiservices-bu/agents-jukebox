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
  type MenuToggleElement,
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
import type { ComponentType, RefObject } from 'react';
import { useState } from 'react';
import { Link, Navigate, Outlet, Route, Routes, useLocation } from 'react-router';
import { AlertToastGroup } from './components/AlertToastGroup';
import { AppBrand } from './components/AppBrand';
import { NotificationBadgeButton, NotificationDrawer } from './components/NotificationDrawer';
import { ProtectedRoute } from './components/ProtectedRoute';
import { useAuth } from './contexts/AuthContext';
import { useConnection } from './contexts/ConnectionContext';
import { useNotifications } from './contexts/NotificationContext';
import { type Theme, useTheme } from './lib/theme';
import { AccessDenied } from './pages/AccessDenied';
import { Login } from './pages/Login';
import { NotFound } from './pages/NotFound';
import { TerminalPage } from './pages/TerminalPage';
import { DEFAULT_ROUTE, LOGIN_ROUTE, routes } from './routes';

function StatusPage({
  titleText,
  headingLevel,
  icon,
  status,
  body,
  action,
}: {
  titleText: string;
  headingLevel: 'h2';
  icon: ComponentType;
  status?: 'danger';
  body: string;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <Page
      masthead={
        <Masthead>
          <MastheadMain>
            <AppBrand />
          </MastheadMain>
        </Masthead>
      }
    >
      <PageSection isFilled>
        <EmptyState titleText={titleText} headingLevel={headingLevel} icon={icon} status={status}>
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
  const { toastNotifications, removeToastNotification, unreadCount } = useNotifications();
  const { user, isAdmin, hasRole, logout } = useAuth();
  const location = useLocation();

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
                  ref={toggleRef as RefObject<MenuToggleElement>}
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
    <>
      <AlertToastGroup notifications={toastNotifications} onRemove={removeToastNotification} />
      <Page masthead={masthead} sidebar={sidebar}>
        <Drawer isExpanded={isDrawerOpen} onExpand={() => setIsDrawerOpen(true)}>
          <DrawerContent
            panelContent={
              <DrawerPanelContent>
                <NotificationDrawer onClose={() => setIsDrawerOpen(false)} />
              </DrawerPanelContent>
            }
          >
            <DrawerContentBody>
              <Outlet />
            </DrawerContentBody>
          </DrawerContent>
        </Drawer>
      </Page>
    </>
  );
}

export function App() {
  const { theme, setTheme } = useTheme();
  const { status, retryConnection } = useConnection();
  const auth = useAuth();

  if (status === 'initializing') {
    return (
      <StatusPage
        titleText="Initializing…"
        headingLevel="h2"
        icon={Spinner}
        body="Loading agents-jukebox…"
      />
    );
  }
  if (status === 'connecting') {
    return (
      <StatusPage
        titleText="Connecting to server…"
        headingLevel="h2"
        icon={Spinner}
        body="Waiting for the backend to become available."
      />
    );
  }
  if (status === 'failed') {
    return (
      <StatusPage
        titleText="Unable to connect to server"
        headingLevel="h2"
        icon={ExclamationCircleIcon}
        status="danger"
        body="The backend server is not responding."
        action={{ label: 'Retry connection', onClick: retryConnection }}
      />
    );
  }
  if (auth.status === 'loading') {
    return (
      <StatusPage
        titleText="Initializing…"
        headingLevel="h2"
        icon={Spinner}
        body="Loading authentication…"
      />
    );
  }
  if (auth.status === 'denied') {
    return <AccessDenied fullPage />;
  }

  return (
    <Routes>
      <Route
        path={LOGIN_ROUTE}
        element={auth.isAuthenticated ? <Navigate to={DEFAULT_ROUTE} replace /> : <Login />}
      />
      <Route
        path="/terminal/:name"
        element={
          <ProtectedRoute>
            <TerminalPage />
          </ProtectedRoute>
        }
      />
      <Route
        element={
          <ProtectedRoute>
            <Shell theme={theme} onThemeChange={setTheme} />
          </ProtectedRoute>
        }
      >
        <Route path="/" element={<Navigate to={DEFAULT_ROUTE} replace />} />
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
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
