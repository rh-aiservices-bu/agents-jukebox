// Per-harness egress binaries for the credential relay's generated provider
// profiles (#87 plan groundwork 2, ADR-012 § Amendment 2026-10-23). The list
// is the real egress executable — the process that opens the connection —
// not the CLI's entry point: qwen is a node script, so qcbox lists
// `/usr/bin/node-24` and the Node tarball's real path `/usr/local/bin/node`
// (the supervisor matches the resolved executable; #398 verified the live
// EACCES when only the symlink path was listed), and a glob on
// `/usr/local/bin/qwen` never matches.
//
// Values are exactly the `binaries:` blocks of
// `infra/openshell/profiles/*.yaml` (the credential-shaped inference
// profiles; `github-https.yaml` is a source-control profile, not a harness
// carrier). `profiles-consistency.test.ts` pins the equality, so the shared
// table cannot drift from the committed YAML. Whichever of #86/#87 lands
// first creates this file; the other consumes it unchanged.
import type { Harness } from './index.js';

export const HARNESS_BINARIES: Record<Harness, readonly string[]> = {
  ccbox: ['/usr/bin/curl', '/usr/local/bin/curl', '/usr/local/bin/claude'],
  ocbox: [
    '/usr/bin/curl',
    '/usr/local/bin/curl',
    '/usr/local/bin/opencode',
    '/usr/local/lib/node_modules/opencode-ai/**',
  ],
  qcbox: [
    '/usr/bin/curl',
    '/usr/local/bin/curl',
    '/usr/local/bin/qwen',
    '/usr/local/lib/node_modules/@qwen-code/**',
    '/usr/bin/node-24',
    '/usr/local/bin/node',
  ],
  cxbox: [
    '/usr/bin/curl',
    '/usr/local/bin/curl',
    '/usr/local/bin/codex',
    '/usr/local/lib/node_modules/@openai/codex/**',
  ],
  ompbox: ['/usr/bin/curl', '/usr/local/bin/curl', '/usr/local/bin/omp'],
};
