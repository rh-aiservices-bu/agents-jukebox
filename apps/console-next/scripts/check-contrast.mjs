#!/usr/bin/env node
/**
 * Text-contrast check (#522) over each theme's declared text pairs.
 *
 * The token contract separates text from fill/edge roles: `accent`,
 * `accentMark`, `line` and `selectedEdge` are fills and are printed, not
 * checked. A blanket all-pairs check would flag the shipped Red Hat accent
 * fill and train people to ignore the warning.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { contrastRatio, TEXT_PAIRS } from '../src/theme/contract.ts';

const root = new URL('..', import.meta.url).pathname;
const themes = ['public/themes/redhat.json', 'public/themes/daylight.json'];

let failed = 0;
for (const file of themes) {
  const theme = JSON.parse(readFileSync(join(root, file), 'utf8'));
  const rows = TEXT_PAIRS.map(([foreground, background]) => {
    const ratio = contrastRatio(theme.color[foreground], theme.color[background]);
    const pass = ratio >= 4.5;
    if (!pass) failed += 1;
    return `${pass ? 'PASS' : 'FAIL'} ${foreground}/${background} ${ratio.toFixed(2)}`;
  });
  console.log(`${file} (${theme.mode})`);
  for (const row of rows) console.log(`  ${row}`);
  const fills = ['accent', 'accentMark', 'line', 'controlLine', 'selectedEdge'].map((key) => {
    const ratio = contrastRatio(theme.color[key], theme.color.bg);
    return `${key}/bg ${ratio.toFixed(2)}`;
  });
  console.log(`  non-text fills, not checked: ${fills.join(' · ')}`);
}

if (failed > 0) {
  console.error(`contrast: ${failed} text pair(s) below 4.5:1`);
  process.exit(1);
}
console.log(`contrast: ${TEXT_PAIRS.length} text pairs per theme at or above 4.5:1`);
