/**
 * URL guards (#380) — sardeenz-style pure helpers, no React.
 *
 * `isHttpUrl` is the logout defense-in-depth check (moved out of
 * `AuthContext`, behavior unchanged): `endSessionUrl` comes from the
 * backend's OIDC discovery document, not user input, but resolve it against
 * the current location and reject anything that is not http(s).
 *
 * `isAbsoluteHttpUrl` is the stricter check for the Record Store link: the
 * operator's `recordStoreUrl` is rendered as an anchor, so it must be an
 * absolute http(s) URL — never a relative, protocol-relative, `javascript:`
 * or `data:` value.
 */
export function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value, window.location.href).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

export function isAbsoluteHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}
