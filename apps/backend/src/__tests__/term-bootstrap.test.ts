import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_HOME_MOUNT_PATH } from '../driver-config.js';
import {
  agentBootstrapRecipe,
  attachCommand,
  bootstrapRecipe,
  harnessCliShim,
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

// #70 D4 — the literal per-CLI shim, written out here (not derived from
// HARNESS_CLI_SHIM) so the test fails if the shim ever drifts silently.
// Split across `+` so the literal `${` never appears whole in one string —
// see bootstrap.ts's HARNESS_CLI_SHIM comment (biome noTemplateCurlyInString).
const SHIM_TABLE: Record<string, string> = {
  qwen:
    'qwen() { if [ -n "$' +
    '{OPENAI_BASE_URL:-}" ]; then command qwen --auth-type openai "$@"; ' +
    'else command qwen "$@"; fi; }; export -f qwen; ',
  codex:
    'codex() { if [ -n "$' +
    '{JUKEBOX_LLM_MODEL:-}" ]; then command codex ' +
    '-c model_provider=maas -c model_providers.maas.name=MaaS ' +
    '-c "model_providers.maas.base_url=$JUKEBOX_LLM_BASE_URL" ' +
    '-c model_providers.maas.env_key=CODEX_API_KEY ' +
    '-c model_providers.maas.wire_api=responses -c "model=$JUKEBOX_LLM_MODEL" "$@"; ' +
    'else command codex "$@"; fi; }; export -f codex; ',
  omp:
    'omp() { if [ -n "$' +
    '{JUKEBOX_LLM_MODEL:-}" ]; then ' +
    'command omp --allow-home --model "aiand/$JUKEBOX_LLM_MODEL" "$@"; ' +
    'else command omp --allow-home "$@"; fi; }; ' +
    'export -f omp; ',
};

function wrapperFor(cli: string): string {
  const shim = SHIM_TABLE[cli] ?? '';
  return (
    `trap : INT; ${shim}${cli}; rc=$?; ` +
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

describe('harnessCliShim', () => {
  it('returns the literal shim for codex, omp and qwen', () => {
    expect(harnessCliShim('codex')).toBe(SHIM_TABLE.codex);
    expect(harnessCliShim('omp')).toBe(SHIM_TABLE.omp);
    expect(harnessCliShim('qwen')).toBe(SHIM_TABLE.qwen);
  });

  it('returns an empty string for a CLI with no shim', () => {
    expect(harnessCliShim('claude')).toBe('');
    expect(harnessCliShim('opencode')).toBe('');
    expect(harnessCliShim('unknown')).toBe('');
  });
});

// #70 D4 behaviour tests — run the real shim in a real bash against stub
// executables, so the argv assertions are not just a string comparison of
// the script.
describe('CLI shim behaviour (real bash, stub executables)', () => {
  let dir: string;

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function makeStubBin(): Promise<string> {
    dir = await mkdtemp(join(tmpdir(), 'shim-bin-'));
    for (const name of ['codex', 'omp', 'qwen']) {
      const path = join(dir, name);
      await writeFile(path, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n');
      await chmod(path, 0o755);
    }
    return dir;
  }

  function runShim(bin: string, cli: string, args: string, env: Record<string, string>) {
    const shim = harnessCliShim(cli);
    return spawnSync('bash', ['-c', `${shim}${cli} ${args}`], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env },
      encoding: 'utf8',
    });
  }

  it('qwen: inference env set adds --auth-type openai before the rest of argv', async () => {
    const bin = await makeStubBin();
    const result = runShim(bin, 'qwen', 'a "b c"', {
      OPENAI_BASE_URL: 'https://maas.example.invalid/v1',
    });
    expect(result.status).toBe(0);
    expect(result.stdout.split('\n').filter(Boolean)).toEqual([
      '--auth-type',
      'openai',
      'a',
      'b c',
    ]);
  });

  it('qwen: env unset runs the bare CLI, argv unchanged', async () => {
    const bin = await makeStubBin();
    const result = runShim(bin, 'qwen', 'a "b c"', {});
    expect(result.status).toBe(0);
    expect(result.stdout.split('\n').filter(Boolean)).toEqual(['a', 'b c']);
  });

  it('omp: inference env set adds --model "aiand/$JUKEBOX_LLM_MODEL"', async () => {
    const bin = await makeStubBin();
    const result = runShim(bin, 'omp', 'a "b c"', {
      JUKEBOX_LLM_MODEL: 'publishers/prelude-maas/models/gemma4',
    });
    expect(result.status).toBe(0);
    expect(result.stdout.split('\n').filter(Boolean)).toEqual([
      '--allow-home',
      '--model',
      'aiand/publishers/prelude-maas/models/gemma4',
      'a',
      'b c',
    ]);
  });

  it('omp: env unset still passes --allow-home (omp leaves $HOME for /tmp without it), rest of argv unchanged', async () => {
    const bin = await makeStubBin();
    const result = runShim(bin, 'omp', 'a "b c"', {});
    expect(result.status).toBe(0);
    expect(result.stdout.split('\n').filter(Boolean)).toEqual(['--allow-home', 'a', 'b c']);
  });

  it('codex: inference env set adds the -c model_provider flags', async () => {
    const bin = await makeStubBin();
    const result = runShim(bin, 'codex', 'a "b c"', {
      JUKEBOX_LLM_BASE_URL: 'https://maas.example.invalid/v1',
      JUKEBOX_LLM_MODEL: 'publishers/prelude-maas/models/gemma4',
    });
    expect(result.status).toBe(0);
    expect(result.stdout.split('\n').filter(Boolean)).toEqual([
      '-c',
      'model_provider=maas',
      '-c',
      'model_providers.maas.name=MaaS',
      '-c',
      'model_providers.maas.base_url=https://maas.example.invalid/v1',
      '-c',
      'model_providers.maas.env_key=CODEX_API_KEY',
      '-c',
      'model_providers.maas.wire_api=responses',
      '-c',
      'model=publishers/prelude-maas/models/gemma4',
      'a',
      'b c',
    ]);
  });

  it('codex: env unset runs the bare CLI, argv unchanged', async () => {
    const bin = await makeStubBin();
    const result = runShim(bin, 'codex', 'a "b c"', {});
    expect(result.status).toBe(0);
    expect(result.stdout.split('\n').filter(Boolean)).toEqual(['a', 'b c']);
  });

  it('a hostile JUKEBOX_LLM_MODEL reaches argv as one literal word, never re-parsed as shell', async () => {
    const bin = await makeStubBin();
    const hostile = `x $(touch ${bin}/pwned) "y`;
    const result = runShim(bin, 'codex', 'a', {
      JUKEBOX_LLM_BASE_URL: 'https://maas.example.invalid/v1',
      JUKEBOX_LLM_MODEL: hostile,
    });
    expect(result.status).toBe(0);
    const lines = result.stdout.split('\n').filter(Boolean);
    expect(lines).toContain(`model=${hostile}`);
    const { existsSync } = await import('node:fs');
    expect(existsSync(join(bin, 'pwned'))).toBe(false);
  });

  it('export -f survives exec bash -c, so a re-run after exec still sees the function', async () => {
    const bin = await makeStubBin();
    const shim = harnessCliShim('codex');
    const result = spawnSync('bash', ['-c', `${shim}exec bash -c "type -t codex"`], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('function');
  });
});

describe('agentBootstrapRecipe (#81, D7)', () => {
  for (const [harness, cli] of Object.entries(HARNESS_CLI_TABLE)) {
    it(`builds the exact argv for ${harness}, cwd'd into the agent home mount`, () => {
      const name = 'agent-0123456789abc';
      expect(agentBootstrapRecipe(name, harness)).toEqual([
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
        AGENT_HOME_MOUNT_PATH,
        '--',
        'bash',
        '-lc',
        wrapperFor(cli),
      ]);
    });
  }

  it('omp agent wrapper passes --allow-home on both shim branches (cwd is $HOME; #81 r3)', () => {
    const script = agentBootstrapRecipe('agent-0123456789abc', 'ompbox').at(-1) ?? '';
    expect(script.match(/command omp --allow-home /g)).toHaveLength(2);
  });

  for (const name of [
    'ccbox-repo',
    'agent-XYZ0000000000',
    'agent-0123',
    'agent-#(id)0000000',
    '',
  ]) {
    it(`throws for an invalid sandbox name ${JSON.stringify(name)}`, () => {
      expect(() => agentBootstrapRecipe(name, 'ccbox')).toThrow();
    });
  }

  it('throws for an unknown harness', () => {
    expect(() => agentBootstrapRecipe('agent-0123456789abc', 'nope')).toThrow();
  });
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

  it('uses the exact-match session-only target for an agent sandbox name (#81)', () => {
    const name = 'agent-0123456789abc';
    expect(attachCommand(name)).toEqual([
      'tmux',
      '-L',
      nameSocket(name),
      '-f',
      '/dev/null',
      'attach-session',
      '-t',
      '=agent-0123456789abc:',
    ]);
  });
});
