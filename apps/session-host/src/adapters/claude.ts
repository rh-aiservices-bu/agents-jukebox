// Claude Code adapter (#385, M28 28.1b). The live facts on ccbox agent
// 4d3e71b8: the adapter (`@zed-industries/claude-code-acp` 0.16.2) reports
// authMethods `[{id:'claude-login'}]` only — no env-var method — so there is
// NO ACP `authenticate` step; `session/new` answers `{sessionId, models,
// modes}` with no configOptions; and its permission requests offer the
// standard `allow_always`/`allow_once`/`reject_once` kinds, which the
// OpenCode kind mapping and synthesized deny already cover. The sandbox
// environment carries ANTHROPIC_AUTH_TOKEN and ANTHROPIC_BASE_URL, so the
// adapter needs no config file and nothing here overrides the inherited
// dialect. Adding a second mapper here would create a second convention.
import { OpenCodeAdapter } from './opencode.js';

export class ClaudeCodeAdapter extends OpenCodeAdapter {
  override readonly key = 'ccbox';
  override readonly canResume = true;
}
