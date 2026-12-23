// Oh My Pi adapter (#387, M28 28.1d). The live ACP wire record on ompbox
// agent 11966f6a (omp 18.12.2, the M28 wire capture (scratch, not committed)): `initialize` reports one
// authMethod, `agent` ("Use existing local credentials") — no `authenticate`
// call; `session/new` answers `{sessionId, configOptions:[mode]}` with
// `currentValue:'default'`; and `session/load` describes `default` as
// "Standard ACP headless mode", so no other mode is picked. File writes go
// through the CLIENT `fs/write_text_file` capability (the host already
// answers it) and the tool kinds are standard, so everything is inherited
// from the OpenCode adapter. A second mapper here would create a second
// convention.
import { describe, expect, it } from 'vitest';

import type { HarnessAdapter } from '../adapters/adapter.js';
import { OmpAdapter } from '../adapters/omp.js';
import { OpenCodeAdapter } from '../adapters/opencode.js';

function makeAdapter(): OmpAdapter {
  return new OmpAdapter({
    nextHostEventId: () => 'host-1',
    emit: () => undefined,
  });
}

describe('OmpAdapter (#387)', () => {
  it('is the ompbox adapter and keeps the OpenCode surface and resume', () => {
    const adapter = makeAdapter();
    expect(adapter).toBeInstanceOf(OpenCodeAdapter);
    expect(adapter.key).toBe('ompbox');
    expect(adapter.canResume).toBe(true);
  });

  it('declares no ACP authenticate step and no initial mode', () => {
    const adapter: HarnessAdapter = makeAdapter();
    expect(adapter.authenticateMethodId).toBeUndefined();
    expect(adapter.initialModeId).toBeUndefined();
  });
});
