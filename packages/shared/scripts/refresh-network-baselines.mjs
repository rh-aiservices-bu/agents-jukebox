#!/usr/bin/env node
// Refresh procedure for packages/shared/src/network-baselines.ts (#71).
//
// Usage:
//   node packages/shared/scripts/refresh-network-baselines.mjs <path-to-local-ccbox-checkout>
//
// Reads the firewall-domains*.txt files from a LOCAL ccbox checkout path
// given as an argument. Never fetches anything over the network itself —
// the caller is responsible for having an up-to-date local clone (e.g. via
// `git clone`/`git pull` run separately, outside this script). Must not be
// run from inside the ccbox checkout directory: it only reads from the path
// given, it never writes there.
//
// Prints the regenerated body of network-baselines.ts to stdout. It does
// NOT overwrite the file automatically: review the diff, confirm the
// harness list name → variable mapping still holds, record the new ccbox
// commit SHA (`git -C <ccbox-checkout> rev-parse HEAD`) in the provenance
// comment, and paste the reviewed body in by hand. This keeps a human in
// the loop for a change that affects every harness's network policy.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const HARNESS_FILES = [
  ['ccbox', 'firewall-domains-claude.txt'],
  ['ocbox', 'firewall-domains-opencode.txt'],
  ['qcbox', 'firewall-domains-qwencode.txt'],
  ['cxbox', 'firewall-domains-codex.txt'],
  ['ompbox', 'firewall-domains-omp.txt'],
];
const COMMON_FILE = 'firewall-domains.txt';

function parseDomainList(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

function formatList(domains, indent) {
  return domains.map((d) => `${indent}'${d}',`).join('\n');
}

function main() {
  const ccboxPath = process.argv[2];
  if (!ccboxPath) {
    console.error('Usage: node refresh-network-baselines.mjs <path-to-local-ccbox-checkout>');
    process.exit(1);
  }

  const common = parseDomainList(readFileSync(resolve(ccboxPath, COMMON_FILE), 'utf8'));

  console.log('// --- HARNESS_NETWORK_BASELINE_COMMON ---');
  console.log(formatList(common, '  '));
  console.log();

  console.log('// --- HARNESS_NETWORK_BASELINE ---');
  for (const [harness, file] of HARNESS_FILES) {
    const domains = parseDomainList(readFileSync(resolve(ccboxPath, file), 'utf8'));
    console.log(`  // ${file}`);
    console.log(`  ${harness}: [`);
    console.log(formatList(domains, '    '));
    console.log('  ],');
  }
}

main();
