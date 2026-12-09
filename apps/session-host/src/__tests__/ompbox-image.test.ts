// #387 — the ompbox launch wrapper is a shell script, and its behavioural
// contract is a standalone shell test (images/ompbox/ompbox-session.test.sh).
// This runs that test from the workspace gate so a broken wrapper fails CI
// even though the quality job's shell globs do not reach images/.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_SCRIPT = fileURLToPath(
  new URL('../../../../images/ompbox/ompbox-session.test.sh', import.meta.url),
);

describe('ompbox-session wrapper (#387)', () => {
  it.skipIf(process.platform === 'win32')('passes its contract test', () => {
    const result = spawnSync('bash', [TEST_SCRIPT], { encoding: 'utf8' });
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status, output).toBe(0);
    expect(output).toContain('ok: the wrapper execs omp with the expanded model');
    expect(output).toContain('ok: the failure names only JUKEBOX_LLM_MODEL');
  });
});
