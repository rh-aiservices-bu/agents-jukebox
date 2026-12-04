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
} from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONTRACT_CHECK = join(__dirname, '..', '..', '..', '..', 'images', 'contract-check.sh');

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
