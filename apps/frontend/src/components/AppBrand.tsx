/**
 * App brand (#75) — the masthead's brand mark, the page's only `h1`.
 * Exemplar: former `components/ConsoleShell.tsx` brand title; brand-only
 * masthead shape from sardeenz `pages/AccessDenied.tsx`.
 */
import { Masthead, MastheadBrand, MastheadLogo, MastheadMain, Title } from '@patternfly/react-core';

export function AppBrand() {
  return (
    <MastheadBrand>
      <MastheadLogo component="div">
        <Title headingLevel="h1" size="xl">
          agents-jukebox
        </Title>
      </MastheadLogo>
    </MastheadBrand>
  );
}

export function BrandMasthead() {
  return (
    <Masthead>
      <MastheadMain>
        <AppBrand />
      </MastheadMain>
    </Masthead>
  );
}
