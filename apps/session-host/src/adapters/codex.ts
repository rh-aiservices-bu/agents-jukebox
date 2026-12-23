// Codex adapter (#384, M28 28.1a). The live ACP wire record
// (the M28 wire capture (scratch, not committed)) proved codex-acp requires `authenticate
// {methodId:'codex-api-key'}` after initialize and before session/new even
// when CODEX_API_KEY is set. Event and permission mapping stay the OpenCode
// dialect until that record captures the permission option ids and the
// cancel stopReason.
import { OpenCodeAdapter, type OpenCodeAdapterOptions } from './opencode.js';

export interface CodexAdapterOptions extends OpenCodeAdapterOptions {
  /** Test seam; defaults to `process.env` (the sandbox environment). */
  env?: NodeJS.ProcessEnv;
}

export class CodexAdapter extends OpenCodeAdapter {
  override readonly key = 'cxbox';
  override readonly canResume = true;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: CodexAdapterOptions) {
    super(options);
    this.env = options.env ?? process.env;
  }

  authenticateMethodId(): string | undefined {
    const apiKey = this.env.CODEX_API_KEY;
    return apiKey === undefined || apiKey.length === 0 ? undefined : 'codex-api-key';
  }
}
