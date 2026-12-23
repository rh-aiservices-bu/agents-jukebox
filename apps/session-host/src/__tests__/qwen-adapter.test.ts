// Qwen Code adapter (#386, M28 28.1c). The live wire record on qcbox agent
// 4aca88f2 (qwen-code 0.29.6, the M28 wire capture (scratch, not committed)): qwen speaks ACP natively
// (`qwen --acp`), `initialize` reports only the env-var `openai` authMethod
// (no `authenticate` call), its tool kinds are the standard ACP kinds, and
// file writes go through the CLIENT `fs/write_text_file` capability (the
// host already answers it), so everything is inherited from the OpenCode
// adapter. A second mapper here would create a second convention.
import { describe, expect, it } from 'vitest';

import type { HarnessAdapter } from '../adapters/adapter.js';
import { OpenCodeAdapter } from '../adapters/opencode.js';
import { QwenAdapter } from '../adapters/qwen.js';

function makeAdapter(): QwenAdapter {
  return new QwenAdapter({
    nextHostEventId: () => 'host-1',
    emit: () => undefined,
  });
}

describe('QwenAdapter (#386)', () => {
  it('is the qcbox adapter and keeps the OpenCode surface and resume', () => {
    const adapter = makeAdapter();
    expect(adapter).toBeInstanceOf(OpenCodeAdapter);
    expect(adapter.key).toBe('qcbox');
    expect(adapter.canResume).toBe(true);
  });

  it('declares no ACP authenticate step (the openai method needs only the env pair)', () => {
    const adapter: HarnessAdapter = makeAdapter();
    expect(adapter.authenticateMethodId).toBeUndefined();
  });
});
