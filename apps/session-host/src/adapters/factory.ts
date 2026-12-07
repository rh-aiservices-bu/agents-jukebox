// Adapter selection (#378). One session host binary serves both carriers
// (ocbox and hmbox); the composed `JUKEBOX_HARNESS` value selects the
// adapter. Every non-hmbox key keeps the existing OpenCode behaviour
// byte-for-byte, and an absent value defaults to ocbox in `readConfig` (a
// pre-#378 console with a new image must keep working).
import type { Harness } from '@agents-jukebox/shared';

import type { HarnessAdapter } from './adapter.js';
import { HermesAdapter } from './hermes.js';
import { OpenCodeAdapter, type OpenCodeAdapterOptions } from './opencode.js';

export function selectAdapter(harness: Harness, options: OpenCodeAdapterOptions): HarnessAdapter {
  return harness === 'hmbox' ? new HermesAdapter(options) : new OpenCodeAdapter(options);
}
