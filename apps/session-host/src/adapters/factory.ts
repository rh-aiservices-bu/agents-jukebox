// Adapter selection (#378, #384, #385, #386, #387). One session host binary
// serves every carrier; the composed `JUKEBOX_HARNESS` value selects the
// adapter. hmbox gets the Hermes surface, cxbox the Codex one (the OpenCode
// dialect plus the codex-api-key authenticate), ccbox the Claude Code one,
// qcbox the Qwen Code one and ompbox the Oh My Pi one (the OpenCode dialect
// unchanged); every other key keeps the existing OpenCode behaviour
// byte-for-byte, and an absent value defaults to ocbox in `readConfig` (a
// pre-#378 console with a new image must keep working).
import type { Harness } from '@agents-jukebox/shared';

import type { HarnessAdapter } from './adapter.js';
import { ClaudeCodeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';
import { HermesAdapter } from './hermes.js';
import { OmpAdapter } from './omp.js';
import { OpenCodeAdapter, type OpenCodeAdapterOptions } from './opencode.js';
import { QwenAdapter } from './qwen.js';

export function selectAdapter(harness: Harness, options: OpenCodeAdapterOptions): HarnessAdapter {
  if (harness === 'hmbox') {
    return new HermesAdapter(options);
  }
  if (harness === 'cxbox') {
    return new CodexAdapter(options);
  }
  if (harness === 'ccbox') {
    return new ClaudeCodeAdapter(options);
  }
  if (harness === 'qcbox') {
    return new QwenAdapter(options);
  }
  if (harness === 'ompbox') {
    return new OmpAdapter(options);
  }
  return new OpenCodeAdapter(options);
}
