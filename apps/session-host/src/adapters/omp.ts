// Oh My Pi adapter (#387, M28 28.1d). The live ACP wire record on ompbox
// agent 11966f6a (omp 18.12.2, the M28 wire capture (scratch, not committed)) shows omp speaking ACP
// natively (`omp acp`): `initialize` reports one authMethod, `agent` ("Use
// existing local credentials") — the sandbox environment already carries the
// provider keys, so no ACP `authenticate` step is sent. `session/new`
// answers `{sessionId, configOptions:[mode]}` with `currentValue:'default'`,
// and `session/load` describes `default` as "Standard ACP headless mode";
// no other mode is documented, so the adapter declares no initial mode and
// the host sends no `session/set_mode`. File writes arrive as a CLIENT
// `fs/write_text_file` request (the host already answers it), tool calls
// carry the standard kinds, `usage_update` carries context-window used/size
// and `stopReason` is `end_turn`/`cancelled` — everything is inherited from
// the OpenCode adapter. A second mapper here would create a second
// convention.
//
// The model comes from `ompbox-session` (`--model aiand/$JUKEBOX_LLM_MODEL`).
// omp resolves it against its discovered `aiand` catalog, which the MaaS
// proxy now serves in publisher form (`publishers/prelude-maas/models/...`),
// so the deployment's model id is valid live (wire record 2026-12-09).
import { OpenCodeAdapter } from './opencode.js';

export class OmpAdapter extends OpenCodeAdapter {
  override readonly key = 'ompbox';
  override readonly canResume = true;
}
