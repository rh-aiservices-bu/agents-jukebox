import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  attachCommand,
  bootstrapRecipe,
  harnessWrapperScript,
  nameSocket,
} from '../term/bootstrap.js';

// The CLI each harness image puts on PATH (#68 L2 verification) — written
// out as literals here, not derived from HARNESS_CLI, so the test fails if
// the shared map ever drifts from the released images.
const HARNESS_CLI_TABLE: Record<string, string> = {
  ccbox: 'claude',
  ocbox: 'opencode',
  qcbox: 'qwen',
  cxbox: 'codex',
  ompbox: 'omp',
};

function wrapperFor(cli: string): string {
  return (
    `trap : INT; ${cli}; rc=$?; ` +
    `printf "\\n[%s exited with status %s; run %s to start it again]\\n" ${cli} "$rc" ${cli}; ` +
    'exec bash -l'
  );
}

describe('bootstrapRecipe: worker sandboxes start the harness wrapper', () => {
  for (const [harness, cli] of Object.entries(HARNESS_CLI_TABLE)) {
    it(`builds the full D1 argv for ${harness}`, () => {
      const name = `${harness}-my.repo`;
      expect(bootstrapRecipe(name)).toEqual([
        'setsid',
        'tmux',
        '-L',
        nameSocket(name),
        '-f',
        '/dev/null',
        'new-session',
        '-d',
        '-s',
        name,
        '-c',
        '/sandbox/repos/my.repo',
        '--',
        'bash',
        '-lc',
        wrapperFor(cli),
      ]);
    });
  }
});

describe('bootstrapRecipe: non-worker names keep the legacy bare login shell', () => {
  for (const name of ['sb-1', 'clone-x', 'foo-bar']) {
    it(`gives the legacy argv for ${name}`, () => {
      expect(bootstrapRecipe(name)).toEqual([
        'setsid',
        'tmux',
        '-L',
        nameSocket(name),
        '-f',
        '/dev/null',
        'new-session',
        '-d',
        '-s',
        name,
      ]);
    });
  }
});

describe('bootstrapRecipe: injection safety', () => {
  for (const name of ['ccbox-my.repo', 'ompbox-a--b', 'qcbox-0']) {
    it(`keeps the name out of the shell string for ${name}`, () => {
      const recipe = bootstrapRecipe(name);
      const repo = name.slice(name.indexOf('-') + 1);
      // The name only ever appears as the -L, -s and -c elements.
      const nameIndexes = [3, 9, 11];
      for (let i = 0; i < recipe.length; i += 1) {
        const el = recipe[i];
        if (i === 3) {
          expect(el).toBe(nameSocket(name));
          continue;
        }
        if (i === 9) {
          expect(el).toBe(name);
          continue;
        }
        if (i === 11) {
          expect(el).toBe(`/sandbox/repos/${repo}`);
          continue;
        }
        if (nameIndexes.includes(i)) continue;
        expect(el).not.toContain(name);
      }
      const scriptIndex = recipe.indexOf('-lc') + 1;
      const parsed = (() => {
        const dash = name.indexOf('-');
        return name.slice(0, dash);
      })();
      const cli = HARNESS_CLI_TABLE[parsed];
      if (cli === undefined) throw new Error('test setup error');
      expect(recipe[scriptIndex]).toBe(harnessWrapperScript(cli));
    });
  }
});

describe('harnessWrapperScript', () => {
  it('rejects a non-bare-word cli', () => {
    expect(() => harnessWrapperScript('claude; rm')).toThrow();
  });

  it('rejects an empty cli', () => {
    expect(() => harnessWrapperScript('')).toThrow();
  });

  for (const cli of Object.values(HARNESS_CLI_TABLE)) {
    it(`is syntactically valid bash for ${cli}`, () => {
      const script = harnessWrapperScript(cli);
      const result = spawnSync('bash', ['-n', '-c', script]);
      expect(result.status).toBe(0);
    });
  }
});

describe('attachCommand', () => {
  it('uses the exact-match session-only target', () => {
    const name = 'ccbox-my.repo';
    expect(attachCommand(name)).toEqual([
      'tmux',
      '-L',
      nameSocket(name),
      '-f',
      '/dev/null',
      'attach-session',
      '-t',
      '=ccbox-my.repo:',
    ]);
  });
});
