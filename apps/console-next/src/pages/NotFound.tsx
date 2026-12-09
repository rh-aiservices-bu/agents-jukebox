/** Unknown route (#522): a plain, themed 404 with the way home. */
import type { ReactElement } from 'react';
import { Link } from 'react-router';

export function NotFound(): ReactElement {
  return (
    <div className="workspace">
      <h1 className="workspace-title">Page not found</h1>
      <p className="muted">
        This address does not match a console-next route. <Link to="/">Go home</Link>.
      </p>
    </div>
  );
}
