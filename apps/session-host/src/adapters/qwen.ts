// Qwen Code adapter (#386, M28 28.1c). The live ACP wire record on qcbox
// agent 4aca88f2 (qwen-code 0.29.6, the M28 wire capture (scratch, not committed)) shows qwen speaking
// ACP natively (`qwen --acp`), so the CLI is the ACP server and there is no
// separate adapter package to pin. `initialize` reports one authMethod,
// `openai` — an env-var method, and OPENAI_API_KEY / OPENAI_BASE_URL are
// already in the sandbox environment — so no ACP `authenticate` step is
// sent. `session/new` answers `{sessionId, _meta.generatedUi}`;
// `session/prompt` streams `agent_message_chunk` (usage under `_meta`),
// `tool_call`/`tool_call_update` with standard kinds, a CLIENT
// `fs/write_text_file` request (the host's file channel already answers it)
// and `stopReason` `end_turn`/`cancelled`; `session/load` answers modes. No
// permission request occurred for a file write — files go through the
// client fs capability — but shell tools may ask, so the inherited OpenCode
// kind mapping stays. Everything else is inherited; a second mapper here
// would create a second convention.
import { OpenCodeAdapter } from './opencode.js';

export class QwenAdapter extends OpenCodeAdapter {
  override readonly key = 'qcbox';
  override readonly canResume = true;

  /** qwen starts in `auto` (a classifier approves shell commands, so the
   *  console never sees a permission request); `default` is Ask Permissions,
   *  the mode the M28 28.1 acceptance needs (#386). */
  initialModeId(): string {
    return 'default';
  }
}
