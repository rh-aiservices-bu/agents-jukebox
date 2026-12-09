#!/usr/bin/env node
/**
 * Theme enforcement (#522). Two rules, both mechanical:
 *
 * 1. No colour literal, literal font family or pixel radius in the app source
 *    outside `src/theme/` and `src/styles/fonts.css`; every value comes from
 *    the active theme's custom properties.
 * 2. Every `var(--aj-…)` the stylesheet uses is provided by every built-in
 *    theme, so a missing token is a build error, not an invisible default.
 *
 * Runs under Node's type stripping: it imports the app's `contract.ts`
 * directly, which is why that module is erasable TypeScript only.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { findTokenViolations, themeTokens, validateTheme } from '../src/theme/contract.ts';

const root = new URL('..', import.meta.url).pathname;
const srcDir = join(root, 'src');
const themeFiles = ['public/themes/redhat.json', 'public/themes/daylight.json'];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else out.push(path);
  }
  return out;
}

const findings = [];
const scanned = walk(srcDir).filter((path) => {
  if (!/\.(ts|tsx|css)$/.test(path)) return false;
  const rel = relative(root, path);
  if (/\.test\.tsx?$/.test(path)) return false;
  if (rel.startsWith('src/test/')) return false;
  if (rel.startsWith('src/theme/')) return false;
  if (rel === 'src/styles/fonts.css') return false;
  return true;
});
scanned.push(join(root, 'index.html'));

for (const path of scanned) {
  findings.push(...findTokenViolations(relative(root, path), readFileSync(path, 'utf8')));
}

const themes = [];
for (const file of themeFiles) {
  const parsed = JSON.parse(readFileSync(join(root, file), 'utf8'));
  const result = validateTheme(parsed);
  if (!result.ok) {
    for (const error of result.errors) findings.push(`${file}: ${error}`);
    continue;
  }
  themes.push({ file, theme: result.theme, tokens: themeTokens(result.theme) });
}

const used = new Set();
for (const path of scanned.filter((entry) => entry.endsWith('.css'))) {
  for (const match of readFileSync(path, 'utf8').matchAll(/var\((--aj-[a-z0-9-]+)/g)) {
    used.add(match[1]);
  }
}
for (const { file, theme, tokens } of themes) {
  for (const token of used) {
    if (!tokens.has(token)) {
      findings.push(`${file}: the stylesheet uses ${token}, theme ${theme.id} does not provide it`);
    }
  }
}

if (findings.length > 0) {
  console.error(`theme lint: ${findings.length} finding(s)`);
  for (const finding of findings) console.error(`  ${finding}`);
  process.exit(1);
}
console.log(
  `theme lint: ${scanned.length} files clean, ${used.size} tokens provided by ${themes.length} themes`,
);
