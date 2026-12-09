// Adapter selection (#378, #384). One session host binary serves every
// carrier; the composed `JUKEBOX_HARNESS` value selects the adapter. hmbox
// gets the Hermes surface and cxbox the Codex one (the OpenCode dialect plus
// the codex-api-key authenticate); every other key keeps the existing
// OpenCode behaviour byte-for-byte, and an absent value defaults to ocbox in
// `readConfig` (a pre-#378 console with a new image must keep working).
import type { Harness } from '@agents-jukebox/shared';

import type { HarnessAdapter } from './adapter.js';
import { CodexAdapter } from './codex.js';
import { HermesAdapter } from './hermes.js';
import { OpenCodeAdapter, type OpenCodeAdapterOptions } from './opencode.js';

export function selectAdapter(harness: Harness, options: OpenCodeAdapterOptions): HarnessAdapter {
  if (harness === 'hmbox') {
    return new HermesAdapter(options);
  }
  if (harness === 'cxbox') {
    return new CodexAdapter(options);
  }
  return new OpenCodeAdapter(options);
}
