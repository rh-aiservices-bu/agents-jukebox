// Claude Code adapter (#385, M28 28.1b). The live wire record on ccbox agent
// 4d3e71b8: the adapter (`@zed-industries/claude-code-acp` 0.16.2) reports
// authMethods `[{id:'claude-login'}]` only — no env-var method — so there is
// NO ACP `authenticate` step; `session/new` answers `{sessionId, models,
// modes}` with no configOptions; and its permission requests offer the
// standard `allow_always`/`allow_once`/`reject_once` kinds, which the
// OpenCode kind mapping and synthesized deny already cover. The sandbox
// environment carries ANTHROPIC_AUTH_TOKEN and ANTHROPIC_BASE_URL, so the
// adapter needs no config file. Everything is inherited; a second mapper
// here would create a second convention.
//
// The catalog row does NOT declare chat yet: the adapter's Agent SDK turn
// yields `system init` and then no turn under the MaaS proxy while the
// image's own CLI answers, so the wiring stays inert until that clears.
import { describe, expect, it } from 'vitest';

import type { HarnessAdapter } from '../adapters/adapter.js';
import { ClaudeCodeAdapter } from '../adapters/claude.js';
import { OpenCodeAdapter } from '../adapters/opencode.js';

function makeAdapter(): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter({
    nextHostEventId: () => 'host-1',
    emit: () => undefined,
  });
}

describe('ClaudeCodeAdapter (#385)', () => {
  it('is the ccbox adapter and keeps the OpenCode surface and resume', () => {
    const adapter = makeAdapter();
    expect(adapter).toBeInstanceOf(OpenCodeAdapter);
    expect(adapter.key).toBe('ccbox');
    expect(adapter.canResume).toBe(true);
  });

  it('declares no ACP authenticate step (the adapter has no env-var auth method)', () => {
    const adapter: HarnessAdapter = makeAdapter();
    expect(adapter.authenticateMethodId).toBeUndefined();
  });
});
