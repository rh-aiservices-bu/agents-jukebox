// Bounded in-memory credential relay (#381, M27 item 27.4). The console can
// never read a credential value back (there is no value column and
// `GatewayClient.getProvider` is identity-only), so the one moment it holds a
// value — the create request — also remembers it here for a short TTL. The
// push route takes the value from this relay and sends it to the agent's
// session host over the authenticated channel; nothing is persisted.
//
// Invariant 3: values live in a Map only. There is no enumeration accessor, no
// serialization and no log binding. Each remembered value is also registered
// with the log scrubber for its whole TTL, so a stray log line cannot leak it.
// After a backend restart the relay is empty: a push reports
// `credential_unavailable` until the owner saves the credential again — a
// setup state, never a silent failure.
import { registerSecret } from './scrub.js';

export const CREDENTIAL_RELAY_TTL_MS = 15 * 60_000;
export const CREDENTIAL_RELAY_MAX_ENTRIES = 512;

interface Entry {
  value: string;
  releaseScrubber: () => void;
  timer: NodeJS.Timeout;
}

const values = new Map<string, Entry>();

function keyFor(agentId: string, name: string): string {
  return `${agentId}\u0000${name}`;
}

function forgetKey(key: string): void {
  const entry = values.get(key);
  if (entry === undefined) {
    return;
  }
  values.delete(key);
  clearTimeout(entry.timer);
  entry.releaseScrubber();
}

/** Remember one value for the push path. A repeated create replaces the old
 *  entry (and its scrubber registration); 512 entries is the hard cap, oldest
 *  evicted first. */
export function rememberCredentialValue(agentId: string, name: string, value: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    return;
  }
  const key = keyFor(agentId, name);
  forgetKey(key);
  while (values.size >= CREDENTIAL_RELAY_MAX_ENTRIES) {
    const oldest = values.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    forgetKey(oldest);
  }
  const timer = setTimeout(() => forgetKey(key), CREDENTIAL_RELAY_TTL_MS);
  timer.unref?.();
  values.set(key, { value, releaseScrubber: registerSecret(value), timer });
}

/** The push path's only read. Undefined = no value is held. */
export function getCredentialValue(agentId: string, name: string): string | undefined {
  return values.get(keyFor(agentId, name))?.value;
}

/** The credential delete route (and a test) drops the entry immediately. */
export function forgetCredentialValue(agentId: string, name: string): void {
  forgetKey(keyFor(agentId, name));
}
