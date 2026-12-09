#!/usr/bin/env node
/**
 * Build-postcondition check (#522): the static bundle is served under
 * `/next/` only.
 *
 * - `dist/index.html` references assets under `/next/assets/`, never `/assets/`.
 * - The theme files, all five font faces, the sandbox shell, the examples
 *   index and the data-analysis offering exist in `dist/`.
 * - No JS bundle contains `/next/api/` (API paths are root-absolute).
 *
 * A missing file or a root-absolute asset URL fails the build.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const dist = join(root, 'dist');
const failures = [];

function fail(message) {
  failures.push(message);
}

function exists(rel) {
  try {
    return statSync(join(dist, rel)).isFile();
  } catch {
    return false;
  }
}

const html = readFileSync(join(dist, 'index.html'), 'utf8');
if (!html.includes('/next/assets/')) fail('dist/index.html has no /next/assets/ reference');
if (/["']\/assets\//.test(html)) fail('dist/index.html references a root-absolute /assets/ URL');
if (!/<title>Jukebox Next<\/title>/.test(html)) fail('dist/index.html lost its title');

for (const rel of [
  'themes/index.json',
  'themes/redhat.json',
  'themes/daylight.json',
  'fonts/RedHatText-VF.woff2',
  'fonts/RedHatDisplay-VF.woff2',
  'fonts/RedHatMono-VF.woff2',
  'fonts/PlusJakartaSans-VF.woff2',
  'fonts/JetBrainsMono-Variable.woff2',
  'sandbox.html',
  'examples/index.json',
  'examples/data-analysis/agent.yaml',
]) {
  if (!exists(rel)) fail(`dist/${rel} is missing`);
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else out.push(path);
  }
  return out;
}

for (const file of walk(join(dist, 'assets'))) {
  if (!file.endsWith('.js')) continue;
  if (readFileSync(file, 'utf8').includes('/next/api/')) {
    fail(`${file.slice(dist.length + 1)} contains /next/api/`);
  }
}

if (failures.length > 0) {
  console.error(`build check: ${failures.length} finding(s)`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log('build check: /next/ assets, themes, fonts, sandbox and examples present');
