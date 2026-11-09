import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_HOME_MOUNT_PATH } from '../driver-config.js';
import {
  agentBootstrapRecipe,
  attachCommand,
  harnessCliShim,
  harnessNewWindowCommand,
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

// #201 — the tap path the wrapper installs, mirrored from
// term/bootstrap.ts's harnessWrapperScript (asserted literally below).
// #215 — the cat command is DOUBLE-quoted: the wrapper shell resolves
// $TMUX_PANE at install time (the server's pipe child loses it on the
// gateway exec path).
const TEST_SB = 'agent-0123456789abc';

function tapPrefixFor(sb: string): string {
  return (
    `tmux -L jukebox-${sb} pipe-pane -o -t "$TMUX_PANE" ` +
    `"cat >> /tmp/jukebox-presence-${sb}-$TMUX_PANE.tap" 2>/dev/null || :; `
  );
}

function wrapperFor(cli: string): string {
  const shim = SHIM_TABLE[cli] ?? '';
  return (
    tapPrefixFor(TEST_SB) +
    `trap : INT; ${shim}${cli}; rc=$?; ` +
    `printf "\\n[%s exited with status %s; run %s to start it again]\\n" ${cli} "$rc" ${cli}; ` +
    'exec bash -l'
  );
}

function newWindowFor(cli: string): string[] {
  const shim = SHIM_TABLE[cli];
  return shim === undefined
    ? []
    : ['set-option', '-g', 'default-command', `exec bash -c '${shim}exec bash -l'`, ';'];
}

describe('harnessWrapperScript', () => {
  it('rejects a non-bare-word cli', () => {
    expect(() => harnessWrapperScript('claude; rm', TEST_SB)).toThrow();
  });

  it('rejects an empty cli', () => {
    expect(() => harnessWrapperScript('', TEST_SB)).toThrow();
  });

  for (const bad of ['ccbox-repo', 'agent-XYZ0000000000', 'agent-0123', '']) {
    it(`rejects an invalid sandbox name ${JSON.stringify(bad)}`, () => {
      expect(() => harnessWrapperScript('claude', bad)).toThrow();
    });
  }

  for (const cli of Object.values(HARNESS_CLI_TABLE)) {
    it(`is syntactically valid bash for ${cli}`, () => {
      const script = harnessWrapperScript(cli, TEST_SB);
      const result = spawnSync('bash', ['-n', '-c', script]);
      expect(result.status).toBe(0);
    });
  }

  it('installs the OSC 7501 tap before trap : INT (#201)', () => {
    const script = harnessWrapperScript('claude', TEST_SB);
    const tap = tapPrefixFor(TEST_SB);
    expect(script.startsWith(tap)).toBe(true);
    expect(script.indexOf('pipe-pane -o')).toBeLessThan(script.indexOf('trap : INT'));
  });

  it('resolves the tap pane id at install time (#215)', () => {
    const script = harnessWrapperScript('claude', TEST_SB);
    // The cat command must be inside DOUBLE quotes — the wrapper shell
    // expands $TMUX_PANE into the literal pane id before tmux records the
    // pipe command, so the server-spawned pipe child's environment (which
    // loses TMUX_PANE on the gateway exec path) cannot break the name.
    expect(script).toContain(
      'pipe-pane -o -t "$TMUX_PANE" ' +
        '"cat >> /tmp/jukebox-presence-' +
        TEST_SB +
        '-$TMUX_PANE.tap"',
    );
    // No single-quoted region around the tap path (the old, broken form).
    expect(script).not.toContain("'cat >>");
  });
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

describe('harnessNewWindowCommand', () => {
  it('rejects a non-bare-word cli', () => {
    expect(() => harnessNewWindowCommand('omp; rm')).toThrow();
  });

  it('rejects an empty cli', () => {
    expect(() => harnessNewWindowCommand('')).toThrow();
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
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: bin, ...env },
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
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: bin },
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('function');
  });

  // #154 — the new-window value as tmux runs it (`<default-shell> -c`,
  // here a POSIX sh): the exec'd login bash must see the shim, so a
  // command typed there gets the flags. omp's value runs in real tmux below.
  for (const [cli, env, flags] of [
    ['qwen', { OPENAI_BASE_URL: 'https://maas.example.invalid/v1' }, ['--auth-type', 'openai']],
    [
      'codex',
      { JUKEBOX_LLM_BASE_URL: 'https://maas.example.invalid/v1', JUKEBOX_LLM_MODEL: 'm' },
      ['-c', 'model_provider=maas'],
    ],
  ] as const) {
    it(`${cli}: harnessNewWindowCommand under sh -c gives the login shell the shim`, async () => {
      const bin = await makeStubBin();
      // The login shell may rebuild PATH from /etc/profile; put the stubs back.
      await writeFile(join(bin, '.bash_profile'), `PATH=${bin}:$PATH\n`);
      const result = spawnSync('sh', ['-c', harnessNewWindowCommand(cli)], {
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: bin, ...env },
        input: `type -t ${cli}\n${cli} a "b c"\n`,
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      const lines = result.stdout.split('\n').filter(Boolean);
      expect(lines[0]).toBe('function');
      expect(lines.slice(1, 1 + flags.length)).toEqual(flags);
      expect(lines.slice(-2)).toEqual(['a', 'b c']);
    });
  }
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
        ...newWindowFor(cli),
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

// #154 — run the real recipe on a real tmux server (socket isolated by
// TMUX_TMPDIR), open a window and a split pane with no command (what
// C-b c / C-b % do, so tmux runs default-command), start omp by hand in
// each and read the argv + physical cwd a stub omp records. The stub
// reproduces omp's own rule: cwd == $HOME without --allow-home → /tmp
// (lessons.md, #81 round 3). default-shell is /bin/sh on purpose
// (dash on Ubuntu CI): the default-command must not rely on it being bash.
const HAS_TMUX = spawnSync('tmux', ['-V']).status === 0;
describe.skipIf(!HAS_TMUX && process.env.CI !== 'true')(
  'later tmux windows carry the CLI shim (#154, real tmux)',
  () => {
    const name = 'agent-0154000000abc';
    let root = '';
    let env: Record<string, string> = {};

    afterEach(async () => {
      // Kills only this test's own server, on its isolated TMUX_TMPDIR socket.
      spawnSync('tmux', ['-L', nameSocket(name), 'kill-server'], { env });
      // kill-server returns before the panes' interactive login bashes have
      // exited: each saves $HOME/.bash_history on the SIGHUP, which can land
      // mid-rm (ENOTEMPTY on home). rm's documented retry re-runs the whole
      // removal on ENOTEMPTY with linear backoff (≤5.5 s total); a directory
      // that stays non-empty still fails.
      if (root) await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });

    it('a window and a pane opened later resolve omp to the shim: same flags, cwd stays $HOME', async () => {
      // realpath: a symlinked tmpdir must not make $PWD differ from $HOME.
      root = realpathSync(await mkdtemp(join(tmpdir(), 'tmux154-')));
      const home = join(root, 'home');
      const bin = join(root, 'bin');
      const out = join(root, 'out');
      const sock = join(root, 'sock');
      for (const dir of [home, bin, out, sock]) await mkdir(dir);
      // Login shells read it after /etc/profile, so the stub stays first on
      // PATH on Debian-style profiles too.
      await writeFile(join(home, '.bash_profile'), `export PATH=${bin}:"$PATH"\n`);
      const stub = join(bin, 'omp');
      await writeFile(
        stub,
        '#!/bin/bash\n' +
          'case " $* " in *" --allow-home "*) ;; *) [ "$PWD" = "$HOME" ] && cd /tmp ;; esac\n' +
          'rec=$' +
          `{OMP_RECORD:-${out}/first}\n` +
          '{ pwd -P; printf \'%s\\n\' "$@"; } > "$rec.tmp" && mv "$rec.tmp" "$rec"\n',
      );
      await chmod(stub, 0o755);
      // Built from scratch so TMUX / TMUX_PANE from a developer's own tmux are dropped.
      env = {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        TMUX_TMPDIR: sock,
        SHELL: '/bin/sh',
        TERM: 'xterm',
        JUKEBOX_LLM_MODEL: 'pub/models/m1',
      };
      const recorded = async (path: string) => {
        await vi.waitFor(() => expect(existsSync(path)).toBe(true), {
          timeout: 10_000,
          interval: 50,
        });
        return readFileSync(path, 'utf8').split('\n').filter(Boolean);
      };

      const recipe = agentBootstrapRecipe(name, 'ompbox');
      // drop setsid (Linux-only; pinned by the exact-argv test), run tmux itself
      const [cmd = '', ...argv] = recipe.slice(1);
      argv[argv.indexOf('-c') + 1] = home; // /sandbox/home does not exist here
      expect(spawnSync(cmd, argv, { env, cwd: root }).status).toBe(0);

      // First window: the explicit wrapper still wins over default-command.
      expect(await recorded(join(out, 'first'))).toEqual([
        realpathSync(home),
        '--allow-home',
        '--model',
        'aiand/pub/models/m1',
      ]);

      // cwd: home — a command-line client's new window starts in the client's
      // cwd; the live key binding uses the session start dir, and there
      // /sandbox/home == $HOME.
      const tmux = (...args: string[]) =>
        spawnSync('tmux', ['-L', nameSocket(name), ...args], { env, cwd: home });
      expect(tmux('new-window', '-t', `=${name}:`).status).toBe(0);
      expect(tmux('split-window', '-t', `=${name}:1`).status).toBe(0);

      const targets = { window: `=${name}:1.0`, pane: `=${name}:1.1` };
      for (const [label, target] of Object.entries(targets)) {
        const record = join(out, label);
        const keys = `type -t omp > ${record}.type; export OMP_RECORD=${record}; omp x "b c"`;
        expect(tmux('send-keys', '-t', target, keys, 'Enter').status).toBe(0);
      }
      for (const label of Object.keys(targets)) {
        const record = join(out, label);
        const argvAndCwd = await recorded(record);
        // One comparison so a failure shows the label, `type` and argv/cwd together.
        expect({ label, type: readFileSync(`${record}.type`, 'utf8').trim(), argvAndCwd }).toEqual({
          label,
          type: 'function',
          argvAndCwd: [
            realpathSync(home),
            '--allow-home',
            '--model',
            'aiand/pub/models/m1',
            'x',
            'b c',
          ],
        });
      }
    }, 30_000);
  },
);

// #215 — run the real recipe's tap on a real tmux server and prove the
// cat file name is resolved at INSTALL time: the tap file on disk must be
// named with the literal pane id (`-%0.tap`), never the empty-expansion
// `-.tap` the single-quoted form produced when the server-spawned pipe
// child has no TMUX_PANE (the gateway exec path). The client env is built
// from scratch without TMUX/TMUX_PANE — same recipe as the #154 describe
// — so even this server's pipe child is env-poor; only the wrapper shell
// (double-quoted cat) can name the file. Byte-capture form: bytes written
// into the pane must land in the correctly-named file, proving the pipe
// actually captures there. Self-contained describe: own name, env, root
// and cleanup.
describe.skipIf(!HAS_TMUX && process.env.CI !== 'true')(
  'wrapper tap names the file with the literal pane id (#215, real tmux)',
  () => {
    const name = 'agent-0215000000abc';
    const sock = nameSocket(name);
    let root = '';
    let env: Record<string, string> = {};

    afterEach(async () => {
      // Kills only this test's own server, on its isolated TMUX_TMPDIR socket.
      spawnSync('tmux', ['-L', sock, 'kill-server'], { env });
      // kill-server returns before the panes' login bashes have exited;
      // rm's ENOTEMPTY retry covers their late .bash_history writes
      // (#154's afterEach).
      if (root) await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      // The tap lives in the shared /tmp, outside root — remove both the
      // expected and the old-broken name so a failed run leaves nothing.
      for (const pane of ['%0', '']) {
        await rm(`/tmp/jukebox-presence-${name}-${pane}.tap`, { force: true });
      }
    });

    it('captures pane bytes into /tmp/jukebox-presence-<sb>-%<paneId>.tap, never -<sb>-.tap', async () => {
      root = realpathSync(await mkdtemp(join(tmpdir(), 'tmux215-')));
      const home = join(root, 'home');
      const bin = join(root, 'bin');
      const sockDir = join(root, 'sock');
      for (const dir of [home, bin, sockDir]) await mkdir(dir);
      // A stub omp keeps the recipe's shim real without launching the CLI.
      const stub = join(bin, 'omp');
      await writeFile(stub, '#!/bin/bash\n:');
      await chmod(stub, 0o755);
      // Built from scratch so TMUX / TMUX_PANE from a developer's own tmux
      // are dropped (and the pipe child inherits no pane env either).
      env = {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        TMUX_TMPDIR: sockDir,
        SHELL: '/bin/sh',
        TERM: 'xterm',
      };
      const tmux = (...args: string[]) => spawnSync('tmux', ['-L', sock, ...args], { env });

      // The full ompbox recipe (drop setsid — Linux-only pin, #154; the
      // -c dir does not exist here, so point it at the scratch home).
      const recipe = agentBootstrapRecipe(name, 'ompbox');
      const [cmd = '', ...argv] = recipe.slice(1);
      argv[argv.indexOf('-c') + 1] = home;
      expect(spawnSync(cmd, argv, { env, cwd: root }).status).toBe(0);

      // The wrapper shell resolved the id at install time: read the pane
      // id the way the collector does and assert the tap carries it.
      const paneId = tmux('display-message', '-p', '-t', `=${name}:`, '#{pane_id}')
        .stdout?.toString()
        .trim();
      expect(paneId).toMatch(/^%\d+$/);
      if (paneId === undefined) return; // unreachable: toMatch above fails otherwise
      const tapPath = `/tmp/jukebox-presence-${name}-${paneId}.tap`;

      // Byte-capture: bytes echoed in the pane must flow through the pipe
      // into the correctly-named file.
      expect(tmux('send-keys', '-t', `=${name}:`, 'printf __tap215__', 'Enter').status).toBe(0);
      await vi.waitFor(
        () => {
          expect(existsSync(tapPath)).toBe(true);
          expect(statSync(tapPath).size).toBeGreaterThan(0);
        },
        { timeout: 10_000, interval: 50 },
      );

      // The discriminator: the empty-expansion name from the single-quoted
      // form must never appear.
      expect(existsSync(`/tmp/jukebox-presence-${name}-.tap`)).toBe(false);
    }, 30_000);
  },
);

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
