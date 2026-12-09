/** The app's root (#522). `main.tsx` owns the router and the providers; the
 *  route tree lands with the shell. */
import type { ReactElement } from 'react';

export function App(): ReactElement {
  return (
    <main className="workspace">
      <h1 className="workspace-title">Jukebox Next</h1>
      <p className="muted">Console-next is loading.</p>
    </main>
  );
}
