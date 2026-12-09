/**
 * #397 — pins the harness image contract table in
 * `images/contract-check.sh` against `packages/shared`.
 *
 * The table is the single source the check script parses at image-run
 * time; if it drifts from `HARNESS_NAMES`/`HARNESS_CLI`/`HARNESS_STATE_DIRS`/
 * `HARNESS_BINARIES`, an image either fails its own contract or the check
 * blesses paths the console never uses. A one-sided harness edit must fail
 * here, not in a published image.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HARNESS_BINARIES,
  HARNESS_CLI,
  HARNESS_NAMES,
  HARNESS_STATE_DIRS,
  SESSION_HOST_MAIN_PATH,
  SESSION_HOST_PATH,
} from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const IMAGES = join(__dirname, '..', '..', '..', '..', 'images');
const CONTRACT_CHECK = join(IMAGES, 'contract-check.sh');

interface Row {
  readonly cli: string;
  readonly stateDirs: string[];
  readonly binaries: string[];
}

/** The table between the marker comments, minus comments and blank lines. */
function tableRows(): string[] {
  const text = readFileSync(CONTRACT_CHECK, 'utf8');
  const match = text.match(/^# BEGIN HARNESS TABLE\r?\n([\s\S]*?)^# END HARNESS TABLE\r?$/m);
  const body = match?.[1];
  if (body === undefined) {
    throw new Error(`contract table markers missing from ${CONTRACT_CHECK}`);
  }
  return body
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

function parseRows(): Map<string, Row> {
  const rows = new Map<string, Row>();
  for (const line of tableRows()) {
    const fields = line.split('|');
    if (fields.length !== 4) {
      throw new Error(`contract table row does not have exactly 4 fields: ${line}`);
    }
    const [key, cli, dirs, bins] = fields as [string, string, string, string];
    if (key === '' || cli === '' || dirs === '' || bins === '') {
      throw new Error(`contract table row has an empty field: ${line}`);
    }
    if (rows.has(key)) {
      throw new Error(`duplicate contract table row: ${key}`);
    }
    rows.set(key, { cli, stateDirs: dirs.split(','), binaries: bins.split(',') });
  }
  return rows;
}

describe('harness image contract table (#397)', () => {
  const rows = parseRows();

  it('lists exactly HARNESS_NAMES, in order', () => {
    expect([...rows.keys()]).toEqual([...HARNESS_NAMES]);
  });

  it('matches HARNESS_CLI', () => {
    for (const harness of HARNESS_NAMES) {
      expect(rows.get(harness)?.cli, `${harness} cli`).toBe(HARNESS_CLI[harness]);
    }
  });

  it('matches HARNESS_STATE_DIRS', () => {
    for (const harness of HARNESS_NAMES) {
      expect(rows.get(harness)?.stateDirs, `${harness} state dirs`).toEqual([
        ...HARNESS_STATE_DIRS[harness],
      ]);
    }
  });

  it('matches HARNESS_BINARIES', () => {
    for (const harness of HARNESS_NAMES) {
      expect(rows.get(harness)?.binaries, `${harness} binaries`).toEqual([
        ...HARNESS_BINARIES[harness],
      ]);
    }
  });
});

// #505 — the image start wrapper is one file shared by the six
// session-host carriers' Containerfiles (ocbox, hmbox, cxbox, ccbox, qcbox,
// ompbox) and the executable contract; a one-sided edit must fail here, not
// in a published image.
describe('session-host main wrapper (#505)', () => {
  const wrapper = readFileSync(join(IMAGES, 'session-host-main'), 'utf8');

  it('is installed at SESSION_HOST_MAIN_PATH by every carrier', () => {
    for (const key of ['ocbox', 'hmbox', 'cxbox', 'ccbox', 'qcbox', 'ompbox']) {
      const containerfile = readFileSync(join(IMAGES, key, 'Containerfile'), 'utf8');
      expect(containerfile, key).toContain(
        `COPY images/session-host-main ${SESSION_HOST_MAIN_PATH}`,
      );
      expect(containerfile, key).toContain(`chmod 0755 ${SESSION_HOST_MAIN_PATH}`);
    }
  });

  it('the contract check looks for the same shared path', () => {
    expect(readFileSync(CONTRACT_CHECK, 'utf8')).toContain(
      `SESSION_HOST_MAIN=${SESSION_HOST_MAIN_PATH}`,
    );
  });

  it('the wrapper starts the session host it is paired with and holds the sandbox', () => {
    expect(wrapper).toContain('new-session -d -s host');
    expect(wrapper).toContain(`${SESSION_HOST_PATH} \\`);
    expect(wrapper).toContain('exec sleep');
  });
});
