/**
 * Login round-trip (#369) — a protected page opened from a link (a client's
 * new tab) survives the full-page OAuth redirect: the shell lands on `/`
 * after the callback, and the remembered in-app path is restored there.
 *
 * Only an internal path is ever remembered (never a URL, never a session
 * token); the value is a pathname + search + hash, and it lives in
 * sessionStorage for this tab only.
 */
const RETURN_PATH_KEY = 'agents-jukebox.login-return';

/** Keep the path of a denied visit; the root, an empty path and a
 *  protocol-relative value (never internal) are ignored. */
export function rememberLoginReturn(path: string): void {
  if (path === '' || path === '/' || !path.startsWith('/') || path.startsWith('//')) {
    return;
  }
  try {
    window.sessionStorage.setItem(RETURN_PATH_KEY, path);
  } catch {
    // Storage unavailable (privacy mode): the user simply lands on the
    // default page after login, as before.
  }
}

export function readLoginReturn(): string | undefined {
  try {
    const value = window.sessionStorage.getItem(RETURN_PATH_KEY);
    return value?.startsWith('/') && !value.startsWith('//') ? value : undefined;
  } catch {
    return undefined;
  }
}

export function clearLoginReturn(): void {
  try {
    window.sessionStorage.removeItem(RETURN_PATH_KEY);
  } catch {
    // Nothing to clear.
  }
}
