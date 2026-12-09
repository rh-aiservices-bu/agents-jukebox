/**
 * Base-path helpers (#522). The app is served under `/next/`; every static
 * asset URL goes through `themeAssetUrl`, and every API path stays
 * root-absolute (the shared builders already return `/api/...` and
 * `/term/...`) — never prefix an API path with the base.
 */
export const BASE = import.meta.env.BASE_URL;

/** The router basename: `/next` (static hosting base is `/next/`). */
export const BASENAME = BASE.replace(/\/$/, '') || '/';

/** A static asset under the app's base: themes, examples, the sandbox shell,
 *  fonts. `file` is relative to `public/`. */
export function themeAssetUrl(file: string): string {
  return `${BASE}${file.replace(/^\/+/, '')}`;
}
