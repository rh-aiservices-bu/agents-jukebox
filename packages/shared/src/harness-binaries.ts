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
  // #385 — ccbox's image carries the pinned Claude Code ACP adapter, but the
  // catalog row does not declare chat (its Agent SDK turn hangs under the
  // MaaS proxy), so the egress list stays the CLI only: when a row declares
  // chat, this list gains node (`/usr/bin/node-24`, `/usr/local/bin/node`)
  // and the `/usr/local/lib/node_modules/@zed-industries/**` tree, because
  // the Agent SDK spawns node with its bundled cli.js as the TLS client.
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
    // #384 — the adapter's Rust binary opens the TLS connection; the node shim only execs it.
    '/usr/local/lib/node_modules/@zed-industries/**',
  ],
  ompbox: ['/usr/bin/curl', '/usr/local/bin/curl', '/usr/local/bin/omp'],
  // #378 — Hermes is a Python program: the venv interpreter opens the TLS
  // connection. The `--copies` venv makes `/usr/local/lib/hermes/venv/bin/
  // python3.12` the real `/proc/<pid>/exe` path (a symlink venv would
  // resolve to /usr/bin/python3.12); the glob covers the rest of the
  // image-owned tree, and `/usr/local/bin/hermes` is the console-script
  // entry the profile names like qcbox's `qwen`. The `hmbox-init` /
  // `hmbox-session` wrappers are not egress binaries and are deliberately
  // absent.
  hmbox: [
    '/usr/bin/curl',
    '/usr/local/bin/curl',
    '/usr/local/bin/hermes',
    '/usr/local/lib/hermes/**',
    '/usr/local/lib/hermes/venv/bin/python3.12',
  ],
};
