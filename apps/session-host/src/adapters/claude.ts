// Claude Code adapter (#385, M28 28.1b). The live facts on ccbox agent
// 4d3e71b8: the adapter (`@zed-industries/claude-code-acp` 0.16.2) reports
// authMethods `[{id:'claude-login'}]` only — no env-var method — so there is
// NO ACP `authenticate` step; `session/new` answers `{sessionId, models,
// modes}` with no configOptions; and its permission requests offer
// `allow_always`/`allow` (allow_once)/`reject` (reject_once), which the
// OpenCode kind mapping and synthesized deny already cover. Bash tools run
// through the client's `terminal/*` methods. The image sets
// CLAUDE_CODE_EXECUTABLE to the shipped CLI (the Agent SDK's bundled cli.js
// stalls under the MaaS proxy); the sandbox environment carries
// ANTHROPIC_AUTH_TOKEN and ANTHROPIC_BASE_URL, so nothing here overrides the
// inherited dialect. Wire record: the M28 wire capture (scratch, not committed).
import { OpenCodeAdapter } from './opencode.js';

export class ClaudeCodeAdapter extends OpenCodeAdapter {
  override readonly key = 'ccbox';
  override readonly canResume = true;
}
