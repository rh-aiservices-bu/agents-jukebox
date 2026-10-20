/**
 * Console shell (#48) — the single PatternFly v6 `Page` for the whole
 * console: masthead (brand, static user pill, theme-toggle placeholder),
 * the vertical left nav (Launch / Sandboxes) with active-item highlight,
 * and a footer carrying the build-time version and the GitHub source link.
 *
 * Layout only (M5 scope decision): the theme toggle is a non-functional
 * placeholder (no theming logic, `src/main.tsx` untouched); the user pill
 * is static (auth is a later milestone); the view switch is client-side
 * `useState` + conditional sections in `App` — NO router/state/i18n libs
 * (ADR-005 stack, verified in `apps/frontend/AGENTS.md`). The version is
 * `__APP_VERSION__`, baked at build time by Vite's `define` from
 * `apps/frontend/package.json` (no runtime fetch) — declared ambient in
 * `src/vite-env.d.ts`. `PageFooter` does not exist in PF 6.6.1
 * (dist-verified), so the footer is a plain element as a direct `Page`
 * child. `/terminal/<name>` never renders this component — the terminal
 * host route returns the bare full-page terminal.
 */
import {
  Button,
  Label,
  Masthead,
  MastheadBrand,
  MastheadContent,
  MastheadMain,
  Nav,
  NavItem,
  NavList,
  Page,
  PageSection,
  PageSidebar,
  PageSidebarBody,
  Title,
} from '@patternfly/react-core';
import type { ReactNode } from 'react';

export interface ConsoleShellProps {
  /** The active nav item — `App` owns the state and the view switch. */
  activeItem: 'launch' | 'sandboxes';
  /** Nav selection callback — wired to `App`'s `setActiveItem`. */
  onSelect: (item: 'launch' | 'sandboxes') => void;
  /** The active view's content sections (the launch form / the sandbox panel). */
  children: ReactNode;
}

export function ConsoleShell({ activeItem, onSelect, children }: ConsoleShellProps) {
  return (
    <Page
      masthead={
        <Masthead>
          <MastheadMain>
            <MastheadBrand>
              <Title headingLevel="h1" size="2xl">
                agents-jukebox
              </Title>
            </MastheadBrand>
          </MastheadMain>
          <MastheadContent>
            {/* Theme toggle: non-functional placeholder (M5 scope — no theming logic). */}
            <Button aria-label="Theme toggle placeholder" isDisabled variant="plain">
              ☾
            </Button>
            {/* Static user pill: auth is a later milestone; no dropdown. */}
            <Label color="grey" isCompact>
              dev
            </Label>
          </MastheadContent>
        </Masthead>
      }
      sidebar={
        <PageSidebar>
          <PageSidebarBody>
            <Nav
              aria-label="Console"
              onSelect={(_e, item) => onSelect(item.itemId as 'launch' | 'sandboxes')}
            >
              <NavList>
                <NavItem
                  isActive={activeItem === 'launch'}
                  itemId="launch"
                  preventDefault
                  to="#launch"
                >
                  Launch
                </NavItem>
                <NavItem
                  isActive={activeItem === 'sandboxes'}
                  itemId="sandboxes"
                  preventDefault
                  to="#sandboxes"
                >
                  Sandboxes
                </NavItem>
              </NavList>
            </Nav>
          </PageSidebarBody>
        </PageSidebar>
      }
    >
      <PageSection>{children}</PageSection>
      <footer>
        <span>{__APP_VERSION__}</span>
        <a href="https://github.com/rh-aiservices-bu/agents-jukebox">Source on GitHub</a>
      </footer>
    </Page>
  );
}
