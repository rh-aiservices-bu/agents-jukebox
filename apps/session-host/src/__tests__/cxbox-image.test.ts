// #384 — the cxbox launch wrapper is a shell script, and its behavioural
// contract is a standalone shell test (images/cxbox/cxbox-session.test.sh).
// This runs that test from the workspace gate so a broken wrapper fails CI
// even though the quality job's shell globs do not reach images/.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_SCRIPT = fileURLToPath(
  new URL('../../../../images/cxbox/cxbox-session.test.sh', import.meta.url),
);

describe('cxbox-session wrapper (#384)', () => {
  it.skipIf(process.platform === 'win32')('passes its contract test', () => {
    const result = spawnSync('bash', [TEST_SCRIPT], { encoding: 'utf8' });
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status, output).toBe(0);
    expect(output).toContain('ok: config.toml has the references-only MaaS wiring');
    expect(output).toContain('ok: the failure names JUKEBOX_LLM_MODEL');
  });
});
