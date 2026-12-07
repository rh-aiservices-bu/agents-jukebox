/**
 * #70 — cross-checks the committed provider profile YAMLs
 * (`infra/openshell/profiles/*.yaml`) against the credential env var each
 * harness's MaaS wiring actually consumes, so the next rename (profile or
 * code side) that forgets the other side fails here instead of live.
 *
 * Read as text with a small regex, not a YAML parser — the repo has no
 * YAML dependency in the backend and this file's shape is simple and
 * stable (ASSUMPTION, blueprint §3 item 8: move to a shellcheck-adjacent
 * script if a reviewer objects).
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HARNESS_BINARIES,
  HARNESS_NAMES,
  HARNESS_PLATFORM_ENV,
  type Harness,
  SESSION_HOST_PATH,
} from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PROVIDERS } from '../config.js';
import { AUTH_STYLE_BY_HARNESS } from '../credentials/profiles.js';
import { deriveInferenceEnv } from '../launch/inference-env.js';
import { harnessCliShim } from '../term/bootstrap.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROFILES_DIR = join(__dirname, '..', '..', '..', '..', 'infra', 'openshell', 'profiles');

// Placeholder base URL/model pair satisfying deriveInferenceEnv's patterns —
// values are never asserted on, only the derived env-var *name*.
const SAMPLE_BASE_URL = 'https://maas.example.invalid/v1';
const SAMPLE_MODEL = 'publishers/prelude-maas/models/placeholder';

/** The credential env var codex's own CLI shim names via `-c
 * model_providers.maas.env_key=<NAME>` — read from the shim string itself,
 * not duplicated as a literal here, so a code-side rename fails this test
 * instead of silently drifting from the profile. */
function codexEnvKeyFromShim(): string {
  const shim = harnessCliShim('codex');
  const match = shim.match(/model_providers\.maas\.env_key=(\S+?)\s/);
  if (!match) throw new Error('profiles-consistency: no env_key found in codex shim');
  return match[1] as string;
}

/** The credential env var ocbox's derived OPENCODE_CONFIG_CONTENT names via
 * its `{env:<NAME>}` apiKey template — read from the derived config itself,
 * not duplicated as a literal here. */
function ocboxApiKeyEnvName(): string {
  const env = deriveInferenceEnv('ocbox', {
    JUKEBOX_LLM_BASE_URL: SAMPLE_BASE_URL,
    JUKEBOX_LLM_MODEL: SAMPLE_MODEL,
  });
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT as string);
  const apiKey = config.provider.maas.options.apiKey as string;
  const match = apiKey.match(/^\{env:(\S+)\}$/);
  if (!match) throw new Error('profiles-consistency: ocbox apiKey is not an {env:NAME} template');
  return match[1] as string;
}

// The harness → committed YAML map, shared by the env-key derivation and the
// #87 drift guards below.
const PROFILE_BY_HARNESS: Record<Harness, string> = {
  ccbox: 'ccbox-claude.yaml',
  ocbox: 'ocbox-opencode.yaml',
  qcbox: 'qcbox-qwen.yaml',
  cxbox: 'cxbox-codex.yaml',
  ompbox: 'ompbox-omp.yaml',
  hmbox: 'hmbox-hermes.yaml',
};

// #334 — the YAML side is compared to the shared table (the credential
// create guard's authority); the code-side derivations below are compared
// against the table too, so a rename on either side fails here.
const EXPECTED_CREDENTIAL_ENV: Record<string, string> = Object.fromEntries(
  HARNESS_NAMES.map((harness) => [
    PROFILE_BY_HARNESS[harness],
    HARNESS_PLATFORM_ENV[harness][0] ?? '',
  ]),
);

const EXPECTED_PROFILE_ID: Record<string, string> = {
  'ccbox-claude.yaml': DEFAULT_PROVIDERS.ccbox,
  'ocbox-opencode.yaml': DEFAULT_PROVIDERS.ocbox,
  'qcbox-qwen.yaml': DEFAULT_PROVIDERS.qcbox,
  'cxbox-codex.yaml': DEFAULT_PROVIDERS.cxbox,
  'ompbox-omp.yaml': DEFAULT_PROVIDERS.ompbox,
  'hmbox-hermes.yaml': DEFAULT_PROVIDERS.hmbox,
};

function readProfile(file: string): string {
  return readFileSync(join(PROFILES_DIR, file), 'utf8');
}

/** The first `env_vars:` block's single entry, read as text — every
 * profile here has exactly one credential with one env var. */
function extractEnvVar(yaml: string): string {
  const match = yaml.match(/env_vars:\s*\n\s*-\s*(\S+)/);
  if (!match) throw new Error('profiles-consistency: no env_vars entry found');
  return match[1] as string;
}

function extractId(yaml: string): string {
  const match = yaml.match(/^id:\s*(\S+)/m);
  if (!match) throw new Error('profiles-consistency: no id found');
  return match[1] as string;
}

function extractBinaries(yaml: string): string[] {
  const match = yaml.match(/binaries:\n([\s\S]*)$/);
  if (!match) return [];
  return (match[1] as string)
    .split('\n')
    .filter((line) => line.trim().startsWith('-'))
    .map((line) =>
      line
        .replace(/^\s*-\s*/, '')
        .replace(/#.*$/, '')
        .trim(),
    );
}

describe('provider profile / inference wiring consistency (#70)', () => {
  it('HARNESS_PLATFORM_ENV has a non-empty row for every harness', () => {
    for (const harness of HARNESS_NAMES) {
      expect(HARNESS_PLATFORM_ENV[harness], `${harness} platform env keys`).not.toEqual([]);
    }
  });

  for (const [file, expectedEnv] of Object.entries(EXPECTED_CREDENTIAL_ENV)) {
    it(`${file} credential env_vars matches the harness's native credential var`, () => {
      expect(extractEnvVar(readProfile(file))).toBe(expectedEnv);
    });

    it(`${file} id matches DEFAULT_PROVIDERS`, () => {
      expect(extractId(readProfile(file))).toBe(EXPECTED_PROFILE_ID[file]);
    });
  }

  it('ccbox-claude.yaml lists /usr/local/bin/claude', () => {
    expect(extractBinaries(readProfile('ccbox-claude.yaml'))).toContain('/usr/local/bin/claude');
  });

  it('qcbox-qwen.yaml lists both node paths', () => {
    const binaries = extractBinaries(readProfile('qcbox-qwen.yaml'));
    expect(binaries).toContain('/usr/bin/node-24');
    expect(binaries).toContain('/usr/local/bin/node');
  });

  // Direct assertions against the code's own derivation (not just the
  // profile-vs-derived-name comparison above), so a future reader sees the
  // literal shape each side produces.
  it("codex shim's -c model_providers.maas.env_key matches the derived name", () => {
    expect(codexEnvKeyFromShim()).toBe(EXPECTED_CREDENTIAL_ENV['cxbox-codex.yaml']);
  });

  it("ocbox's derived OPENCODE_CONFIG_CONTENT apiKey matches the derived name", () => {
    expect(ocboxApiKeyEnvName()).toBe(EXPECTED_CREDENTIAL_ENV['ocbox-opencode.yaml']);
  });
});

// #87 — the shared `HARNESS_BINARIES` table and the relay's
// `AUTH_STYLE_BY_HARNESS` cannot drift from the committed profile YAMLs.
describe('credential relay drift guards (#87)', () => {
  it('HARNESS_BINARIES deep-equals the binaries blocks of every committed harness profile', () => {
    for (const harness of HARNESS_NAMES) {
      const yaml = readProfile(PROFILE_BY_HARNESS[harness]);
      expect(extractBinaries(yaml), `${PROFILE_BY_HARNESS[harness]} binaries`).toEqual([
        ...HARNESS_BINARIES[harness],
      ]);
    }
  });

  // S18: substitution is endpoint-scoped, not binary-scoped, so the host must
  // never enter the MaaS allow-list; only #353's channel profile may list it.
  it('keeps the session host out of the MaaS binaries (#357, #378)', () => {
    expect(HARNESS_BINARIES.ocbox).not.toContain(SESSION_HOST_PATH);
    expect(extractBinaries(readProfile('ocbox-opencode.yaml'))).not.toContain(SESSION_HOST_PATH);
    expect(HARNESS_BINARIES.hmbox).not.toContain(SESSION_HOST_PATH);
    expect(extractBinaries(readProfile('hmbox-hermes.yaml'))).not.toContain(SESSION_HOST_PATH);
  });

  it('AUTH_STYLE_BY_HARNESS equals the auth_style/header_name read out of each profile', () => {
    for (const harness of HARNESS_NAMES) {
      const file = PROFILE_BY_HARNESS[harness];
      const yaml = readProfile(file);
      const authStyle = yaml.match(/auth_style:\s*(\S+)/)?.[1];
      const headerName = yaml.match(/header_name:\s*(\S+)/)?.[1];
      expect(authStyle, `${file} auth_style`).toBeDefined();
      expect(headerName, `${file} header_name`).toBeDefined();
      expect(AUTH_STYLE_BY_HARNESS[harness]).toEqual({
        authStyle,
        headerName,
      });
    }
  });
});
