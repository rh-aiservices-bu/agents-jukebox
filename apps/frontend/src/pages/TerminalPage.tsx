/**
 * Terminal page (#75) — moved from `App.tsx`'s `/terminal/<name>` host
 * route (name validation `App.tsx:21-22`, pre-#75). Bare full-page
 * terminal, now wrapped in `ProtectedRoute`. Admin-only legacy surface
 * until 8.7 (#83, #81 D11) — `Terminal` builds the websocket URL itself
 * from `sandboxName`.
 */
import { NAME_MAX_LENGTH, NAME_PATTERN } from '@agents-jukebox/shared';
import { useParams } from 'react-router';
import { Terminal } from '../term/Terminal';
import { NotFound } from './NotFound';

export function TerminalPage() {
  const { name } = useParams();

  if (name === undefined || name.length > NAME_MAX_LENGTH || !NAME_PATTERN.test(name)) {
    return <NotFound />;
  }

  return <Terminal sandboxName={name} />;
}
