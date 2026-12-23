// Codex adapter (#384, M28 28.1a). The live ACP wire record
// (the M28 wire capture (scratch, not committed)) proved codex-acp requires `authenticate
// {methodId:'codex-api-key'}` after initialize, so the adapter declares it
// when the sandbox has a CODEX_API_KEY; everything else is inherited.
import { describe, expect, it } from 'vitest';

import { CodexAdapter } from '../adapters/codex.js';
import { OpenCodeAdapter } from '../adapters/opencode.js';

function makeAdapter(env: NodeJS.ProcessEnv): CodexAdapter {
  return new CodexAdapter({
    nextHostEventId: () => 'host-1',
    emit: () => undefined,
    env,
  });
}

describe('CodexAdapter (#384)', () => {
  it('is the cxbox adapter and keeps the OpenCode surface and resume', () => {
    const adapter = makeAdapter({});
    expect(adapter).toBeInstanceOf(OpenCodeAdapter);
    expect(adapter.key).toBe('cxbox');
    expect(adapter.canResume).toBe(true);
  });

  it('declares codex-api-key only when CODEX_API_KEY is non-empty', () => {
    expect(makeAdapter({ CODEX_API_KEY: 'test-key' }).authenticateMethodId()).toBe('codex-api-key');
    expect(makeAdapter({ CODEX_API_KEY: '' }).authenticateMethodId()).toBeUndefined();
    expect(makeAdapter({}).authenticateMethodId()).toBeUndefined();
  });
});
