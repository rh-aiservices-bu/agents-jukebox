# Harness image contract

Status: current (2026-12-22, #397, #117, #415, #357, #378, #639). This is the contract every
Jukebox harness image must satisfy, and the code that relies on each
entry. The machine-checkable form is
[`../../images/contract-check.sh`](../../images/contract-check.sh);
the layout, packages and build commands are in
[`../../images/README.md`](../../images/README.md).

## Who this binds

Every image built from `images/<key>/Containerfile` or
`images/browser/Containerfile`, and any third-party image swapped into
the catalog in its place: the console and the terminal bridge are
written against these guarantees, not against a particular image. A
catalog pin change is security-sensitive (#194), and the image must
pass this contract before it is pinned.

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
  -e JUKEBOX_HARNESS_VERSION=0.29.6 <ref> /usr/local/bin/contract-check.sh harness

# browser stage (a browser variant of a harness image, #415)
docker run --rm --user 1000790000:0 -e JUKEBOX_HARNESS=ompbox \
  <ref> /usr/local/bin/contract-check.sh browser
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
also pre-bakes its tree-sitter grammars (entry 10); ocbox, hmbox, cxbox,
ccbox, qcbox and ompbox carry the session host (entry 15), copied from the
digest-pinned #352 image, the session-host main wrapper (entry 16, #505),
and the GitHub access pieces (entries 17–19, #639): the `git` credential
helper, the `gh` wrapper and the co-author hook, plus the system git
config that wires them. The cxbox image also carries the pinned Codex ACP
adapter and its `cxbox-session` launch wrapper (#384); the ccbox image carries
the pinned Claude Code ACP adapter (#385) with `CLAUDE_CODE_EXECUTABLE` pinned
to its own CLI — the adapter's Agent SDK bundled `cli.js` stalls under the MaaS
proxy while the CLI answers — and declares chat with
`sessionCommand: ['/usr/local/bin/claude-code-acp']`; the qcbox
image carries no separate adapter because qwen itself is the ACP server
(`qwen --acp`, #386); the ompbox image carries no adapter either — omp is its
own ACP server (`omp acp`), its `ompbox-session` wrapper supplies the
model flag a bare `omp acp` lacks, and the row declares chat behind that
wrapper (#387). No adapter is a contract entry. Nothing else from the
desktop-integration world (clipboard, audio,
display, firewall scripts, Podman launcher). The base never creates `/sandbox/home` — that
is the agent-volume mount the driver creates — and never creates
`/home/coder`.

Stage map (one line per entry, in `images/contract-check.sh`):

| Stage | Entries |
|---|---|
| `base` | 1, 2, 4, 6, 7, 8, 9 |
| `harness` | base + 3, 5 + 10 (ompbox only) + 15, 16 (ocbox, hmbox, cxbox, ccbox, qcbox, ompbox) + 17, 18, 19 (ocbox, hmbox, cxbox, ccbox, qcbox, ompbox) + the negative browser check |
| `browser` | base + 3, 5 + 10 (ompbox only) + 11, 12, 13, 14 |

## Browser variant (#415)

A browser variant is a second tag of a harness repository —
`agents-jukebox-images/ompbox:<plain tag>-browser` — built by
`images/browser/Containerfile` from the plain image's pushed
`tag@sha256:<digest>` passed as the required `ARG BASE_IMAGE`. The layer
is harness-agnostic (the same file builds on any harness pin), but only
ompbox has a workflow leg today: the `ompbox-browser` dispatch input, and
`auto`/`all` build the pair. The plain image stays browser-free — the
`harness` stage's `browser_absent` entry fails on a Chromium on `PATH` or
a `/usr/local/lib/jukebox-browser` directory.

| Package | Repository | Why |
|---|---|---|
| `chromium` | EPEL 10 (the base enables EPEL for ripgrep) | the browser, at `/usr/bin/chromium-browser`; packaged so nothing is downloaded at build or run time. It pulls the gtk4/X11/ffmpeg dependency set, which is why the variant is large and opt-in |
| `dejavu-sans-fonts` | BaseOS | a real glyph set for headless pages |
| `playwright@1.65.2` (driver only) | npm registry | the automation API under `/usr/local/lib/jukebox-browser`; `--ignore-scripts` and `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` keep its own browser download out |

The prefix is `/usr/local/lib/jukebox-browser`, not `/opt`: the
per-sandbox filesystem policy grants `/usr` read-only and does not grant
`/opt` (the allowlist is deny-by-default), so a `/opt` prefix is
unreadable in a sandbox without a console policy change. The image sets
`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` and
`CHROMIUM_PATH=/usr/bin/chromium-browser`. Playwright does not read
`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`, so a script must pass
`executablePath` explicitly: `playwright-smoke.cjs` launches the packaged
Chromium with `--no-sandbox --disable-dev-shm-usage` (an arbitrary
non-root uid, a small `/dev/shm`), renders a `data:` page and writes a
PNG, so the check opens no network.

The variant is a pin of the existing harness key, not a second key
(invariant 5): an administrator selects it with
`PUT /api/admin/harnesses/ompbox`, sending `image` only so the tag and
digest are derived; the edit is audited (#194) and applies to the next
create or recreate. The catalog row is per key, so every ompbox agent
**created the old way** (no offering release) in that deployment gets the
variant — those agents store the harness key and take their image from the
catalog. An agent created from an offering instead records its own
digest-pinned `image_pin` (migration `025-agent-offering.sql`, #366), and
the console composes that recorded release on every start and recreate, so
a later catalog-row edit never moves it; the catalog row still supplies the
key's chat/session declaration. The compiled default stays the plain pin.

## The contract

| # | Entry | What the image guarantees | Code that relies on it | How the check verifies it |
|---|---|---|---|---|
| 1 | Arbitrary non-root uid, no fixed home | Every path a session needs is readable and executable by an arbitrary high uid; nothing depends on uid 0, a passwd entry or `/home/coder`; `/sandbox` is root-owned 0755. | `docs/project/lessons.md:269-272` (`restricted-v2`: arbitrary uid, non-root), `docs/project/lessons.md:395-403` (the `/home/coder` failure and the image-level fix) | `check_nonroot`: uid != 0, `/home/coder` absent, `stat -c %a /sandbox` is 755. |
| 2 | `HOME` supplied by the console | The login shell keeps an injected `HOME` — the console sets it to `/sandbox/home`, the agent-volume mount — and nothing needs an image-owned home. | `apps/backend/src/agents/runtime.ts:232,258-259` (`composeAgentEnvironment` forces `HOME`), `apps/backend/src/driver-config.ts:12` (`AGENT_HOME_MOUNT_PATH`), `docs/architecture/overview.md:303` | `check_home`: `bash -lc 'printf %s "$HOME"'` echoes the supplied temp home; every harness CLI probe also runs with that `HOME`. |
| 3 | Per-harness state dirs and the manifest | A harness image pre-creates each `HARNESS_STATE_DIRS` path as a 0777 directory under `/sandbox`, and lists exactly those paths, one per line, in `/etc/codebox/sandbox-state-dirs`. `/sandbox` itself stays 0755. hmbox's path lives under the agent volume (`/sandbox/home/.hermes`): the image copy exists for this check only, `hmbox-init` recreates it in the volume before the harness starts, and `/sandbox` is already granted hierarchically by the filesystem policy. | `packages/shared/src/index.ts:24`, `apps/backend/src/policy/filesystem.ts:75-76`, `docs/project/lessons.md:409-412` | `check_state_dirs`: manifest lines deep-equal the table row, every dir is 0777 and writable by the sandbox uid (probe file); `check_nonroot` pins `/sandbox` 0755. |
| 4 | tmux, `pipe-pane` tap, usable `/dev/pts` | tmux >= 3.3a starts a detached session as the sandbox uid, allocates a pty and records pane output through `pipe-pane`; `/dev/pts/ptmx` exists. The image also copies `images/base/tmux.conf`, which appends `xterm*:RGB` to `terminal-features`, so the browser's xterm 6 receives 24-bit colour instead of tmux's default 256-colour downgrade (S25); `check_tmux` asserts the file exists and names the feature. | `apps/backend/src/term/bootstrap.ts:297-318`, `apps/backend/src/agents/presence/collector.ts:110`, `apps/backend/src/policy/filesystem.ts:80-83`, `docs/architecture/overview.md:86` | `check_tmux`: version >= 3.3a, `/dev/pts/ptmx`, then a real session + `pipe-pane` tap + `send-keys` round trip on a private socket under the temp home. |
| 5 | Harness CLI word and exact binary paths | `HARNESS_CLI[key]` is installed at `/usr/local/bin/<cli>` and resolves there on `PATH`; every `HARNESS_BINARIES[key]` path exists and is executable (a `/**` entry only requires its prefix directory); the provider profiles' `binaries` lists equal that table. | `packages/shared/src/index.ts:12`, `packages/shared/src/harness-binaries.ts:16-38`, `infra/openshell/profiles/qcbox-qwen.yaml:25-37`, equality pinned by `apps/backend/src/__tests__/profiles-consistency.test.ts:164` | `check_harness`: `/usr/local/bin/<cli>` executable, `command -v` agrees, `--version` succeeds (and contains `JUKEBOX_HARNESS_VERSION` when set), every binary path checked; the drift test pins the table. |
| 6 | Login shell and `profile.d` defaults | `/bin/bash` exists. `/etc/profile.d/zz-codebox-openshell.sh` is readable and, under `OPENSHELL_SANDBOX`, sets exactly `DISABLE_AUTOUPDATER`, `OPENCODE_DISABLE_AUTOUPDATE`, `PI_CONFIG_FILES`, `PI_NATIVES_DIR` and `CLAUDE_CONFIG_DIR` with `:=`, so an injected value wins. The omp and Qwen configs pin no update checks and no nested sandbox. | `apps/backend/src/term/bootstrap.ts:11,283`, `docs/project/lessons.md:105-110` | `check_login_and_profile`: `env -i` login shells with and without the guard, a pre-set `PI_CONFIG_FILES` wins, the omp config lines, `jq -e` on the Qwen settings. |
| 7 | Locale and the everyday toolchain | `C.UTF-8` maps to the UTF-8 charmap; `git`, `curl` (with `/etc/pki/tls/certs/ca-bundle.crt`), `jq` and `rg` run. | `packages/shared/src/harness-binaries.ts:17` (both curl paths), `apps/backend/src/term/bootstrap.ts:283` (the wrapper runs `bash -lc`), `docs/architecture/overview.md:304` (agents fetch their repositories under `/sandbox/home/work`) | `check_tools`: `LC_ALL=C.UTF-8 locale charmap` is UTF-8, `--version` for each tool, the CA bundle is non-empty. |
| 8 | No credential or token in the image | No registry credential, auth token or provider secret in any layer, history entry, image config or readable filesystem path. | `AGENTS.md:33-35` (invariant 3), pattern from `.github/workflows/console-image.yml:146-166` | `check_no_token` (an assignment-shaped marker — `_authToken` followed by `=` or `:` — split so the installed script cannot self-match; released Claude Code and Oh My Pi binaries legitimately contain the bare npm config key, and third-party `node_modules` source is excluded because pnpm's bundle names it too) plus the workflow's history/config literal check and the same assignment-shaped filesystem grep over `/usr/local /etc/codebox /sandbox /root`. |
| 9 | Node 24.18.0 and the npm global prefix | Node 24.18.0 is installed from the checksum-verified official tarball under `/usr/local`; `/usr/bin/node-24` and `/usr/bin/node` both resolve to `/usr/local/bin/node` and `node --version` is exactly `v24.18.0`; npm's global prefix is `/usr/local` and its global root `/usr/local/lib/node_modules`; `pnpm` is 9.15.9; TypeScript and the four language servers resolve under `/usr/local/bin` and start. | `packages/shared/src/harness-binaries.ts:24-31`, `infra/openshell/profiles/qcbox-qwen.yaml:29,36-37` | `check_node_npm`: both symlink targets, `node --version` exactly `v24.18.0`, `npm prefix -g`, `npm root -g`, `pnpm --version`, each language-server `--version`. |
| 10 | ompbox tree-sitter grammars (ompbox only) | The ompbox image pre-bakes the 39 tree-sitter grammars of the natives addon's grammar release into the derived `<PI_NATIVES_DIR>/grammars`, each file matching the addon's own `{file,size,sha256}` pin after decompression; `/etc/codebox/omp-grammars.txt` lists `language\|file\|size\|sha256\|release`. The natives tree is root-owned and `a+rX,go-w`, so the sandbox uid can neither write it nor make omp download a grammar at run time. | `images/ompbox/Containerfile`, the #117 acceptance (syntax-aware features without retry noise); the directory is derived from `PI_NATIVES_DIR` (issue #117 investigation, 2026-12-01) | `check_grammars`: the list is readable, root-owned and not group/other-writable with at least 39 lines; the grammar dir and the addon exist; `stat -c %u` is 0 and no `-perm /022` or `! -uid 0` entry is under the natives tree; neither dir is writable; a Node script reparses the list, rejects unsafe names and duplicates, re-hashes every file and asserts the addon's `wasmGrammarFor({lang})` reports `installed` with the same file/size/sha256/release (offline). |
| 11 | Browser: Chromium and a font | A browser variant installs Chromium from EPEL 10 at `/usr/bin/chromium-browser` (its `--version` begins with the word `Chromium`) and `dejavu-sans-fonts` from BaseOS (`/usr/share/fonts/dejavu-sans-fonts/DejaVuSans.ttf`), so headless pages render with a real glyph set. | `docs/development/agent-profile.md:314` (browser verification rows run on this image), `docs/project/plans/phase-5.md:328,330,350` (the Phase 5 browser rows and item 32.1) | `check_browser_chromium`: `command -v chromium-browser` is `/usr/bin/chromium-browser`, `--version` begins with `Chromium`, the TTF is readable; the version line is printed as evidence. |
| 12 | Browser: pinned Playwright under the image prefix | `playwright` and `playwright-core` 1.65.2 are installed under `/usr/local/lib/jukebox-browser/node_modules`, and `require.resolve('playwright', {paths:['/usr/local/lib/jukebox-browser']})` stays under that prefix, so an arbitrary uid loads the image's pinned driver and never installs one from the network. | `images/browser/playwright-smoke.cjs`; the browser rows above | `check_browser_playwright`: both `package.json` versions are exactly 1.65.2; `require.resolve` starts with the prefix; the versions are printed as evidence. |
| 13 | Browser: executable-path env | The image config carries `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` and `CHROMIUM_PATH=/usr/bin/chromium-browser`, and that path is executable. Playwright does not read `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`, so a script must pass `executablePath` explicitly. | `images/browser/Containerfile`, `images/browser/playwright-smoke.cjs` | `check_browser_env`: both values compared exactly, `/usr/bin/chromium-browser` executable; the values are printed as evidence. |
| 14 | Browser: real headless launch and screenshot | Playwright drives the packaged Chromium headless as the sandbox uid with `--no-sandbox --disable-dev-shm-usage`, renders a `data:` page and writes a non-empty PNG. No network is opened. | `docs/development/agent-profile.md:314`; the #415 live row | `check_browser_smoke`: `node <prefix>/smoke.cjs <tmp>/shot.png` under `timeout 180`, exit 0, the exact `browser contract OK: <path> (<n> bytes)` line naming the file, the reported size equal to the file size, and the first 8 bytes `89504e470d0a1a0a`; the line is printed on PASS. |
| 15 | Session host (ocbox, hmbox, cxbox, ccbox, qcbox and ompbox) | `/usr/local/bin/jukebox-session-host` is the Node 26 SEA copied from the digest-pinned #352 OCI image, root-owned 0755; `/etc/codebox/session-host.sha256` is 0644 and matches its SHA-256. It is deliberately not in `HARNESS_BINARIES` or the MaaS profile; the channel provider profile allow-lists it. | `packages/shared/src/sessions.ts:423-425`, `apps/backend/src/sessions/channel-credential.ts:122`, `apps/backend/src/agents/runtime.ts:555-558`; #357, #378 | `check_session_host`: executable, root-owned 0755, checksum file 0644, `sha256sum -c` passes; size and hash printed. |
| 16 | Session-host main wrapper (ocbox, hmbox, cxbox, ccbox, qcbox and ompbox) | `images/session-host-main` is installed at `/usr/local/bin/jukebox-session-host-main`, root-owned 0755: a POSIX shell script that starts the same `jukebox-session-host` tmux host as the reconciler's ensure literal, then holds the sandbox (`exec sleep 2147483647`). A chat-composed sandbox's create spec sets `SandboxSpec.command` to `['/bin/sh','-c', SESSION_HOST_MAIN_SCRIPT]` (the frozen literal naming `SESSION_HOST_MAIN_PATH`), so the host starts with the sandbox (ADR-016 §7); an image without the wrapper holds instead of failing provisioning, and the reconciler's idempotent exec is the fallback. | `packages/shared/src/sessions.ts:1200-1203` (`SESSION_HOST_MAIN_PATH`), `apps/backend/src/agents/runtime.ts:810-825` (the command literal), `apps/backend/src/agents/runtime.ts:507` (the composed `command`), `apps/backend/src/reconciler/steps.ts` (the settle); #505 | `check_session_host_main`: executable, root-owned 0755, `sh -n` parses it, it names `/usr/local/bin/jukebox-session-host`; size printed. |

| 17 | GitHub access credential helper (ocbox, hmbox, cxbox, ccbox, qcbox and ompbox) | `/usr/local/bin/git-credential-jukebox` is a 0755 root-owned POSIX sh helper git runs only when github.com asks for credentials (S26 Q4). System git config carries `credential.https://github.com.helper=/usr/local/bin/git-credential-jukebox` and `credential.https://github.com.useHttpPath=true` (`path=owner/repo.git` reaches the helper). The helper never holds a token: it asks the session host over a unix socket at `$HOME/.jukebox/gh-access/helper.sock`, the host relays `github_access_request` over the channel and waits (bounded, S26 Q1) for `github_access_reply`, then the helper echoes the injected `GITHUB_TOKEN` placeholder (`username=x-access-token`, `password=<placeholder>`). On refusal or timeout git fails with a console-naming message. Public clones never invoke the helper. `gh` re-raises the same request on API 401 and tells the user to re-run the command; no `gh` binary ships (owner decision 2026-12-22). | `apps/session-host/src/github-access.ts` (the relay and the 120 s bound), `packages/shared/src/sessions.ts` (`GithubAccessRequestFrame`, `GithubAccessReplyFrame`, `SESSION_PROTOCOL_VERSION` 3), `apps/session-host/src/host.ts:224-240,405-409` (hello advertises `github-access`), `apps/session-host/src/channel/client.ts` | `check_github_access_helper`: helper and socket library exist, 0755/0644 root-owned, `sh -n` parses them, system git config names the helper with `useHttpPath`, SSH remotes rewrite to HTTPS, `git-credential-jukebox get` answers the placeholder for `github.com` with a stub socket, and exits 1 with a console-naming line when the host is unreachable. |
| 18 | `gh` wrapper and co-author hook (ocbox, hmbox, cxbox, ccbox, qcbox and ompbox) | `/usr/local/bin/gh` is a 0755 root-owned POSIX sh wrapper: it delegates to a real `gh` found later on `PATH` (e.g. `/usr/bin/gh` an administrator installs), and raises the same access request on API 401, printing a console-naming line and telling the user to re-run the command. With no `gh` installed it exits 127 saying so. `/usr/local/bin/jukebox-coauthor-hook` (0755) is the App-bot commit credit: when the non-secret mode env (`JUKEBOX_GITHUB_AUTH_MODE`, else `JUKEBOX_GITHUB_AUTH`; console-composed, default `app`) is not `pat`, it adds `Co-authored-by: <JUKEBOX_GIT_COAUTHOR_NAME> <<JUKEBOX_GIT_COAUTHOR_EMAIL>>` via `git interpret-trailers` on `prepare-commit-msg`/`commit-msg` (wired through system git config `hook.jukebox.command`), falling back to `git config user.name/email`; it never credits the author as co-author and never trails a merge replay of someone else's commit. With `JUKEBOX_GITHUB_AUTH=pat` it does nothing. | `images/common/gh-jukebox`, `images/common/jukebox-coauthor-hook`, `apps/backend/src/agents/runtime.ts` (`composeAgentEnvironment` composes the three env values), `apps/session-host/src/github-access.ts` | `check_github_access_gh`: the wrapper exists, root-owned 0755, `sh -n` parses it, it names no token; the hook exists, root-owned 0755, `sh -n` parses it; system git config wires `hook.jukebox.event` = `prepare-commit-msg` and `commit-msg` to the hook; the hook with `JUKEBOX_GITHUB_AUTH=pat` writes no trailer, with default mode and `JUKEBOX_GIT_COAUTHOR_*` adds the trailer, and with neither name nor email set adds nothing. |
| 19 | Session host GitHub access relay (ocbox, hmbox, cxbox, ccbox, qcbox and ompbox) | `jukebox-session-host` owns a unix socket at `$HOME/.jukebox/gh-access/helper.sock` (directory 0700, socket 0600). One helper request at a time: a concurrent helper answers `github-access-reply v1 refused not_possible`. The host sends `github_access_request` (repository only, invariant 9) and waits for `github_access_reply`; `pending` keeps the wait, every other resolution is terminal and is written back to the helper socket. The wait is bounded by `GITHUB_ACCESS_REQUEST_TIMEOUT_MS = 120_000` (S26 Q1); on timeout the helper is answered `refused not_possible`. Invariant 9: the repository and requestId never reach a log line; logs carry codes and sizes only. | `apps/session-host/src/github-access.ts`, `apps/session-host/src/__tests__/github-access.test.ts` (socket lifecycle, frame relay, bound, refusal paths), `apps/session-host/src/host.ts:405-409` (frame dispatch) | `check_github_access_relay`: the shared relay source is installed indirectly through the host checksum (entry 15) — the image-side check asserts the helper scripts and git wiring above (entries 17–18); the relay behaviour itself is unit-tested in `apps/session-host` and exercised against a gateway only by the OWED live row (#642). |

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
