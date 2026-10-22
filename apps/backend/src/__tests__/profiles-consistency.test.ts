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

import { describe, expect, it } from 'vitest';

import { DEFAULT_PROVIDERS } from '../config.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROFILES_DIR = join(__dirname, '..', '..', '..', '..', 'infra', 'openshell', 'profiles');

// The credential env var each harness's wiring reads natively (spike S-C /
// inference-env.ts for ccbox, ocbox, qcbox, ompbox; the codex shim's
// `env_key=CODEX_API_KEY` for cxbox).
const EXPECTED_CREDENTIAL_ENV: Record<string, string> = {
  'ccbox-claude.yaml': 'ANTHROPIC_AUTH_TOKEN',
  'ocbox-opencode.yaml': 'OPENCODE_API_KEY',
  'qcbox-qwen.yaml': 'OPENAI_API_KEY',
  'cxbox-codex.yaml': 'CODEX_API_KEY',
  'ompbox-omp.yaml': 'AIAND_API_KEY',
};

const EXPECTED_PROFILE_ID: Record<string, string> = {
  'ccbox-claude.yaml': DEFAULT_PROVIDERS.ccbox,
  'ocbox-opencode.yaml': DEFAULT_PROVIDERS.ocbox,
  'qcbox-qwen.yaml': DEFAULT_PROVIDERS.qcbox,
  'cxbox-codex.yaml': DEFAULT_PROVIDERS.cxbox,
  'ompbox-omp.yaml': DEFAULT_PROVIDERS.ompbox,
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

  it('qcbox-qwen.yaml lists /usr/bin/node-24', () => {
    expect(extractBinaries(readProfile('qcbox-qwen.yaml'))).toContain('/usr/bin/node-24');
  });
});
