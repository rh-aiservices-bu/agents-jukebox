/**
 * Terminal page (#75) — moved from `App.tsx`'s `/terminal/<name>` host
 * route (name validation `App.tsx:21-22`, wsUrl `App.tsx:102-106`, both
 * pre-#75). Bare full-page terminal, now wrapped in `ProtectedRoute`.
 */
import { useParams } from 'react-router';
import { Terminal } from '../term/Terminal';
import { NotFound } from './NotFound';

const TERMINAL_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;
const TERMINAL_NAME_MAX_LENGTH = 63;

export function TerminalPage() {
  const { name } = useParams();

  if (
    name === undefined ||
    name.length > TERMINAL_NAME_MAX_LENGTH ||
    !TERMINAL_NAME_PATTERN.test(name)
  ) {
    return <NotFound />;
  }

  const wsProtocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
  const wsUrl = `${wsProtocol}://${window.location.host}/term/${name}`;
  return <Terminal sandboxName={name} wsUrl={wsUrl} />;
}
