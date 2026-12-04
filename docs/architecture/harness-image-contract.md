# Harness image contract

Status: current (2026-12-04, #397, #117). This is the contract every Jukebox
harness image must satisfy, and the code that relies on each entry. The
machine-checkable form is [`../../images/contract-check.sh`](../../images/contract-check.sh);
the layout, packages and build commands are in
[`../../images/README.md`](../../images/README.md).

## Who this binds

Every image built from `images/<key>/Containerfile`, and any third-party
image swapped into the catalog in its place: the console and the terminal
bridge are written against these guarantees, not against a particular
image. A catalog pin change is security-sensitive (#194), and the image
must pass this contract before it is pinned.

The contract was derived from the code, not from the owner-built
workstation images the catalog pinned before #398: each row names the
place that assumes the behaviour.

## How to run it

The check runs **inside** the image as the sandbox's non-root uid — an
arbitrary uid is the whole point (OpenShift `restricted-v2`):

```sh
# base stage (no harness installed)
docker run --rm --user 1000790000:0 <ref> /usr/local/bin/contract-check.sh base

# harness stage (a harness image)
docker run --rm --user 1000790000:0 -e JUKEBOX_HARNESS=qcbox \
  -e JUKEBOX_HARNESS_VERSION=0.25.3 <ref> /usr/local/bin/contract-check.sh harness
```

Each entry prints one `PASS`/`FAIL` line; any `FAIL` exits 1, a usage
error exits 2. The workflow runs the same script on the locally built
image before it is pushed, so a failed check leaves nothing published;
only the digest of a pushed, checked image may be pinned. The harness
table inside the script is pinned against `packages/shared` by
[`../../apps/backend/src/__tests__/harness-image-contract.test.ts`](../../apps/backend/src/__tests__/harness-image-contract.test.ts),
so a one-sided harness edit fails CI instead of shipping a lying image.

## Base and harness layers

The published base (`agents-jukebox-images/base`) satisfies entries 1, 2,
4, 6, 7, 8 and 9 for every harness. A harness image adds its CLI, its
state directories and the manifest (entries 3 and 5); the ompbox image
also pre-bakes its tree-sitter grammars (entry 10), and nothing else
from the desktop-integration world (clipboard, audio, display, firewall
scripts, Podman launcher, browser). The base never creates
`/sandbox/home` — that is the agent-volume mount the driver creates — and
never creates `/home/coder`.

Stage map (one line per entry, in `images/contract-check.sh`):

| Stage | Entries |
|---|---|
| `base` | 1, 2, 4, 6, 7, 8, 9 |
| `harness` | base + 3, 5 + 10 (ompbox only) + the negative browser check |
| `browser` | base + 3, 5 + 10 (ompbox only) + a real Chromium launch |

The browser variant is #415: the stage and its functions exist now, and
the image and workflow job arrive with that item. A plain harness image
must not ship Chromium or `/opt/jukebox-browser` (the `browser_absent`
check); a browser image must launch headless Chromium through Playwright
and render a screenshot (`browser_present`).

## The contract

| # | Entry | What the image guarantees | Code that relies on it | How the check verifies it |
|---|---|---|---|---|
| 1 | Arbitrary non-root uid, no fixed home | Every path a session needs is readable and executable by an arbitrary high uid; nothing depends on uid 0, a passwd entry or `/home/coder`; `/sandbox` is root-owned 0755. | `docs/project/lessons.md:269-272` (`restricted-v2`: arbitrary uid, non-root), `docs/project/lessons.md:395-403` (the `/home/coder` failure and the image-level fix) | `check_nonroot`: uid != 0, `/home/coder` absent, `stat -c %a /sandbox` is 755. |
| 2 | `HOME` supplied by the console | The login shell keeps an injected `HOME` — the console sets it to `/sandbox/home`, the agent-volume mount — and nothing needs an image-owned home. | `apps/backend/src/agents/runtime.ts:212,230` (`composeAgentEnvironment` forces `HOME`), `apps/backend/src/driver-config.ts:12` (`AGENT_HOME_MOUNT_PATH`), `docs/architecture/overview.md:303` | `check_home`: `bash -lc 'printf %s "$HOME"'` echoes the supplied temp home; every harness CLI probe also runs with that `HOME`. |
| 3 | Per-harness state dirs and the manifest | A harness image pre-creates each `HARNESS_STATE_DIRS` path as a 0777 directory under `/sandbox`, and lists exactly those paths, one per line, in `/etc/codebox/sandbox-state-dirs`. `/sandbox` itself stays 0755. | `packages/shared/src/index.ts:24`, `apps/backend/src/policy/filesystem.ts:75-76`, `docs/project/lessons.md:409-412` | `check_state_dirs`: manifest lines deep-equal the table row, every dir is 0777 and writable by the sandbox uid (probe file); `check_nonroot` pins `/sandbox` 0755. |
| 4 | tmux, `pipe-pane` tap, usable `/dev/pts` | tmux >= 3.3a starts a detached session as the sandbox uid, allocates a pty and records pane output through `pipe-pane`; `/dev/pts/ptmx` exists. | `apps/backend/src/term/bootstrap.ts:297-318`, `apps/backend/src/agents/presence/collector.ts:110`, `apps/backend/src/policy/filesystem.ts:80-83`, `docs/architecture/overview.md:86` | `check_tmux`: version >= 3.3a, `/dev/pts/ptmx`, then a real session + `pipe-pane` tap + `send-keys` round trip on a private socket under the temp home. |
| 5 | Harness CLI word and exact binary paths | `HARNESS_CLI[key]` is installed at `/usr/local/bin/<cli>` and resolves there on `PATH`; every `HARNESS_BINARIES[key]` path exists and is executable (a `/**` entry only requires its prefix directory); the provider profiles' `binaries` lists equal that table. | `packages/shared/src/index.ts:12`, `packages/shared/src/harness-binaries.ts:16-38`, `infra/openshell/profiles/qcbox-qwen.yaml:25-37`, equality pinned by `apps/backend/src/__tests__/profiles-consistency.test.ts:164` | `check_harness`: `/usr/local/bin/<cli>` executable, `command -v` agrees, `--version` succeeds (and contains `JUKEBOX_HARNESS_VERSION` when set), every binary path checked; the drift test pins the table. |
| 6 | Login shell and `profile.d` defaults | `/bin/bash` exists. `/etc/profile.d/zz-codebox-openshell.sh` is readable and, under `OPENSHELL_SANDBOX`, sets exactly `DISABLE_AUTOUPDATER`, `OPENCODE_DISABLE_AUTOUPDATE`, `PI_CONFIG_FILES`, `PI_NATIVES_DIR` and `CLAUDE_CONFIG_DIR` with `:=`, so an injected value wins. The omp and Qwen configs pin no update checks and no nested sandbox. | `apps/backend/src/term/bootstrap.ts:11,283`, `docs/project/lessons.md:105-110` | `check_login_and_profile`: `env -i` login shells with and without the guard, a pre-set `PI_CONFIG_FILES` wins, the omp config lines, `jq -e` on the Qwen settings. |
| 7 | Locale and the everyday toolchain | `C.UTF-8` maps to the UTF-8 charmap; `git`, `curl` (with `/etc/pki/tls/certs/ca-bundle.crt`), `jq` and `rg` run. | `packages/shared/src/harness-binaries.ts:17` (both curl paths), `apps/backend/src/term/bootstrap.ts:283` (the wrapper runs `bash -lc`), `docs/architecture/overview.md:304` (agents fetch their repositories under `/sandbox/home/work`) | `check_tools`: `LC_ALL=C.UTF-8 locale charmap` is UTF-8, `--version` for each tool, the CA bundle is non-empty. |
| 8 | No credential or token in the image | No registry credential, auth token or provider secret in any layer, history entry, image config or readable filesystem path. | `AGENTS.md:33-35` (invariant 3), pattern from `.github/workflows/console-image.yml:146-166` | `check_no_token` (an assignment-shaped marker — `_authToken` followed by `=` or `:` — split so the installed script cannot self-match; released Claude Code and Oh My Pi binaries legitimately contain the bare npm config key, and third-party `node_modules` source is excluded because pnpm's bundle names it too) plus the workflow's history/config literal check and the same assignment-shaped filesystem grep over `/usr/local /etc/codebox /sandbox /root`. |
| 9 | Node 24.18.0 and the npm global prefix | Node 24.18.0 is installed from the checksum-verified official tarball under `/usr/local`; `/usr/bin/node-24` and `/usr/bin/node` both resolve to `/usr/local/bin/node` and `node --version` is exactly `v24.18.0`; npm's global prefix is `/usr/local` and its global root `/usr/local/lib/node_modules`; `pnpm` is 9.15.9; TypeScript and the four language servers resolve under `/usr/local/bin` and start. | `packages/shared/src/harness-binaries.ts:24-31`, `infra/openshell/profiles/qcbox-qwen.yaml:29,36-37` | `check_node_npm`: both symlink targets, `node --version` exactly `v24.18.0`, `npm prefix -g`, `npm root -g`, `pnpm --version`, each language-server `--version`. |
| 10 | ompbox tree-sitter grammars (ompbox only) | The ompbox image pre-bakes the 39 tree-sitter grammars of the natives addon's grammar release into the derived `<PI_NATIVES_DIR>/grammars`, each file matching the addon's own `{file,size,sha256}` pin after decompression; `/etc/codebox/omp-grammars.txt` lists `language\|file\|size\|sha256\|release`. The natives tree is root-owned and `a+rX,go-w`, so the sandbox uid can neither write it nor make omp download a grammar at run time. | `images/ompbox/Containerfile`, the #117 acceptance (syntax-aware features without retry noise); the directory is derived from `PI_NATIVES_DIR` (issue #117 investigation, 2026-12-01) | `check_grammars`: the list is readable, root-owned and not group/other-writable with at least 39 lines; the grammar dir and the addon exist; `stat -c %u` is 0 and no `-perm /022` or `! -uid 0` entry is under the natives tree; neither dir is writable; a Node script reparses the list, rejects unsafe names and duplicates, re-hashes every file and asserts the addon's `wasmGrammarFor({lang})` reports `installed` with the same file/size/sha256/release (offline). |

## Changing the contract

A change that touches `images/` or a harness pin updates, in one commit:

1. the row in the table above, with the code that relies on the entry;
2. the `check_*` function and the stage line in
   `images/contract-check.sh` (one `PASS`/`FAIL` line per entry, a
   non-zero exit on any failure);
3. the harness table row in the same script, when the change touches
   `HARNESS_CLI`, `HARNESS_STATE_DIRS` or `HARNESS_BINARIES` — the drift
   test in `apps/backend/src/__tests__/harness-image-contract.test.ts`
   fails on a one-sided edit;
4. the package classification in `images/README.md` when a package is
   added or removed.

`AGENTS.md` invariant 5 (one catalog entry per harness, always
digest-pinned) is not amended by this document; #398 swaps the four
coding harnesses to the images built here, and #357 does the same for
ocbox.
