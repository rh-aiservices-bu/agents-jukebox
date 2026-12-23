# images/ — Jukebox-built harness images

The images the console runs its agents in are built here and published to
`quay.io/rh-aiservices-bu/agents-jukebox-images/<key>` (#397, M32). All
six harnesses build here: the four coding harnesses as of #398, ocbox with
the terminal-parity and session-host layer of #357, and Hermes with the
general-purpose harness of #378. #415 publishes the ompbox browser variant.
What an image must provide, and the console code that relies on it, is the
[harness image contract](../docs/architecture/harness-image-contract.md);
the executable form is [`contract-check.sh`](contract-check.sh).

The catalog pins the four coding harness images to the
`tag@sha256:<digest>` references built here (#398); ocbox is built here
with the session host and pinned to its in-repo digest by #357. The pins live in
`DEFAULT_HARNESS_CATALOG` (`apps/backend/src/config.ts`); this directory
alone changes no catalog entry.

## Layout

```text
images/
  base/Containerfile   shared CentOS Stream 10 base — published as .../base
  contract-check.sh    stage-aware contract check, copied into every image
  session-host-main    canonical main-process wrapper for chat sandboxes
                       (#505, contract entry 16), copied into every
                       session-host carrier (ocbox, hmbox, cxbox, ccbox,
                       qcbox, ompbox)
  common/
    jukebox-github-access.sh   shared POSIX sh helper library: repo
                       normalisation, O/repo validation and the
                       request/wait socket client (python3 stdlib one-shot;
                       no new dependency) (#639, contract entry 17)
    git-credential-jukebox
                       the git credential helper for https://github.com,
                       installed at /usr/local/bin/git-credential-jukebox
                       (root-owned 0755) (#639)
    gh-jukebox         the gh wrapper, installed at /usr/local/bin/gh;
                       no gh binary ships — the wrapper delegates to one
                       an administrator adds later, and raises the same
                       access request on API 401 (owner decision
                       2026-12-22) (#639)
    jukebox-coauthor-hook
                       the App-bot co-author commit hook, installed at
                       /usr/local/bin/jukebox-coauthor-hook and wired
                       through system git config hook.jukebox.command;
                       silent in JUKEBOX_GITHUB_AUTH=pat mode (#639)
  README.md            this file
  <key>/Containerfile  one per harness image: ccbox, ocbox, qcbox, cxbox,
                       ompbox and hmbox today (#398, #357, #378)
  <key>/version        the pinned harness version (tag input default)
  ompbox/prebake-grammars.mjs
                       omp tree-sitter grammar pre-bake, deleted by its
                       build (#117)
  browser/Containerfile
                       harness-agnostic browser layer (#415), built FROM
                       a harness image and published as <plain tag>-browser
  browser/playwright-smoke.cjs
                       headless Chromium launch and PNG screenshot check
                       (#415), installed as <prefix>/smoke.cjs
```

## Harnesses built here

| Key | CLI (`HARNESS_CLI`) | Version (`version`) | Install source / integrity | State dir (`HARNESS_STATE_DIRS`) |
|---|---|---|---|---|
| ccbox | `claude` | 2.1.303 | Claude Code release; the versioned `manifest.json` SHA-256 and size are verified before install; the pinned Claude Code ACP adapter `@zed-industries/claude-code-acp@0.16.2` (npm registry SRI) is installed globally, and the session host is copied from the shared pin and checksum-verified (#385). Chat is not declared yet: the adapter's Agent SDK turn hangs under the MaaS proxy | `/sandbox/.claude` |
| ocbox | `opencode` | 1.19.3 | npm registry SRI — `opencode-ai@<version>`; the session host is copied from the digest-pinned #352 OCI image (`images/ocbox/session-host.pin`) and checksum-verified (#357) | `/sandbox/.config/opencode`, `/sandbox/.local/share/opencode`, `/sandbox/.local/state/opencode`, `/sandbox/.cache/opencode` |
| qcbox | `qwen` | 0.29.6 | npm registry SRI — `@qwen-code/qwen-code@<version>`; qwen itself is the ACP server (`qwen --acp`, guarded at build), so there is no separate adapter package; the session host is copied from the shared pin and checksum-verified (#386) | `/sandbox/.qwen` |
| cxbox | `codex` | 0.163.0 | npm registry SRI — `@openai/codex@<version>`; the pinned Codex ACP adapter and its linux-x64 platform package (`@zed-industries/codex-acp@0.16.0`, npm registry SRI) plus the shared session host and carrier wrapper (#384) | `/sandbox/.codex` |
| ompbox | `omp` | 18.12.2 | GitHub release; `SHA256SUMS.txt` is verified before install; 39 tree-sitter grammars pre-baked from the addon-pinned release (#117); omp speaks ACP itself (`omp acp`) behind the `ompbox-session` wrapper that carries the model flag, and the image adds the shared session host and entry-16 main wrapper (#387) | `/sandbox/.omp` |
| hmbox | `hermes` | 0.19.0 | PyPI wheel `hermes-agent[acp]` (pip index hash + `--only-binary=:all:` in a Python 3.12 `--copies` venv); the session host is copied from the same digest-pinned pin as ocbox and checksum-verified (#378); a data-analysis venv at `/usr/local/bin/data-python` carries pandas 3.1.2, NumPy 2.5.5, Matplotlib 3.11.2 and openpyxl 3.1.5 (inventory `images/hmbox/software.lock.yaml`, #382) | `/sandbox/home/.hermes` (under the agent volume) |

ocbox, hmbox, cxbox, ccbox, qcbox and ompbox carry the same
digest-pinned session host (`/usr/local/bin/jukebox-session-host`):
`COPY --from` the #352 OCI image
recorded in `images/ocbox/session-host.pin` (the shared pin), with the
published SHA-256 verified in the build. It is deliberately absent from
`HARNESS_BINARIES` and the MaaS profile; #353's channel provider profile is
the only allow-list.

All six also install `images/common/git-credential-jukebox`,
`images/common/gh-jukebox` and `images/common/jukebox-coauthor-hook` as
`/usr/local/bin/git-credential-jukebox`, `/usr/local/bin/gh` and
`/usr/local/bin/jukebox-coauthor-hook` (contract entries 17–19, #639): the
git credential helper answers with the injected `GITHUB_TOKEN` placeholder
when the console grants access to the requested `owner/repo`, the `gh`
wrapper raises the same request on API 401, and the hook credits the
human as `Co-authored-by` on App-bot commits (never in PAT mode). System
git config wires `credential.https://github.com.helper` + `useHttpPath`,
rewrites SSH remotes to HTTPS, and registers the hook events. No new
packages and no new dependencies: the helper's socket client is python3
stdlib (already in the base).

All six also install `images/session-host-main` as
`/usr/local/bin/jukebox-session-host-main` (contract entry 16, #505): the
canonical main process a chat-composed sandbox's create spec runs
(`SandboxSpec.command`). It starts the same tmux host as the reconciler's
ensure literal, so a later supervision ensure is a no-op, and then holds
the sandbox for its lifetime — a broken start surfaces through the
reconciler's `session_channel_unavailable` bound, never a completed
sandbox. An older image without the wrapper still works: the console's
guard composes a `sh -c` that holds the sandbox and the exec path starts
the host.

ocbox also installs `aj-hold` (`/usr/local/bin/aj-hold`, #374): the
agent-side idle hold command, which writes `$HOME/.jukebox/idle-hold` (one
epoch-seconds expiry, 24 h cap) and removes it on `aj-hold release`. It is not
a harness CLI and is likewise absent from `HARNESS_BINARIES`.

Every Containerfile requires `BASE_IMAGE` and `HARNESS_VERSION` and fails
the build when the installed CLI's `--version` does not contain
`HARNESS_VERSION`; no default hides a wrong base or a drifting version.
The ompbox build also pre-extracts the natives addon into
`/usr/local/lib/omp/natives` and makes it read-only for the sandbox uid
(`a+rX,go-w`) — 19.1.1 and later write timestamps into that root-owned
dir at every start, so the version stays on 18.12.2 until a bump is its
own decision. Codex has no runtime auto-update switch: the exact npm
version here, and the image digest, are the control.

The build context is always the **repository root**, because the base
copies `images/contract-check.sh`:

```sh
docker build -f images/base/Containerfile -t agents-jukebox-base .

docker build -f images/<key>/Containerfile \
  --build-arg BASE_IMAGE=agents-jukebox-base \
  --build-arg HARNESS_VERSION=$(cat images/<key>/version) \
  -t agents-jukebox-<key> .

# ocbox, hmbox, cxbox, ccbox, qcbox and ompbox additionally require the
# shared session-host pin:
#   --build-arg SESSION_HOST_IMAGE=$(cat images/ocbox/session-host.pin)

# browser variant: the plain image above is the base, by digest in CI
docker build -f images/browser/Containerfile \
  --build-arg BASE_IMAGE=agents-jukebox-ompbox \
  -t agents-jukebox-ompbox-browser .

# the contract must pass as the sandbox's non-root uid
docker run --rm --user 1000790000:0 agents-jukebox-base \
  /usr/local/bin/contract-check.sh base
docker run --rm --user 1000790000:0 -e JUKEBOX_HARNESS=<key> \
  agents-jukebox-<key> /usr/local/bin/contract-check.sh harness
docker run --rm --user 1000790000:0 -e JUKEBOX_HARNESS=ompbox \
  agents-jukebox-ompbox-browser /usr/local/bin/contract-check.sh browser
```

`BASE_IMAGE` is an argument, so a UBI 10 / RHEL 10 variant builds from the
same files: `--build-arg BASE_IMAGE=<digest-pinned ref>`. The base
Containerfile defaults to the Stream 10 OCI index digest pinned there; a
harness Containerfile requires the argument, so no default hides a wrong
base.

### ompbox grammars (#117)

omp derives its tree-sitter grammar directory from `PI_NATIVES_DIR`
(`<natives>/grammars`) and downloads a grammar on first use, which the
root-owned read-only natives tree cannot accept (the download fails
softly and is retried every few minutes). The ompbox build therefore
pre-bakes the set: `images/ompbox/prebake-grammars.mjs` loads the
installed addon, requires every grammar in the `stencil-hq/wasm-grammars`
release (`ARG GRAMMARS_RELEASE`, default `v1`) to equal the addon's own
`{file,size,sha256,release}` pin, decompresses each `.zst`, verifies the
decompressed size and SHA-256, and writes the file atomically into
`/usr/local/lib/omp/natives/grammars`. The 39 files total 84,091,954
bytes. `GRAMMARS_RELEASE` is a checked build input: a release bump, or an
omp bump whose addon pins changed, fails the build instead of falling
back to a runtime download. `/etc/codebox/omp-grammars.txt` records the
set and contract entry 10 (`check_grammars`) verifies it offline as the
sandbox uid. No grammar needs network access at run time.

## Published references

| Image | Repository | Tag |
|---|---|---|
| Base | `quay.io/rh-aiservices-bu/agents-jukebox-images/base` | `stream10-<run>` |
| Harness | `quay.io/rh-aiservices-bu/agents-jukebox-images/<key>` | `<version>-<run>` |
| Browser variant (#415) | same repository as its harness | `<version>-<run>-browser` |

`<run>` is the GitHub Actions run number, so no tag is reused. Nothing
ever pushes `latest`: a consumer copies the `tag@sha256:<digest>` string
from the run's job summary, and the digest is the pin (invariant 5). The
digest is the linux/amd64 **single-manifest digest** — the workflow
builds one platform, like the console image workflow — not a
manifest-list digest.

The workflow `.github/workflows/harness-images.yml` is one workflow with a
`workflow_dispatch` input: `harness` (`auto`, `all`, `base`, one key or
`ompbox-browser`; `auto` builds every key in `fixed` that has a
directory) and an optional `version` override (defaults to
`images/<key>/version`). The
base always builds. The matrix builds ccbox, ocbox, qcbox, cxbox and
hmbox;
ompbox has its own job because its pushed digest is the browser variant's
`BASE_IMAGE`, and any ompbox build (`auto`, `all`, `ompbox` or
`ompbox-browser`) builds the pair: the plain image, then its
`<plain tag>-browser` tag FROM the digest the same run published. Every
harness job builds `FROM` the base tag@digest published in the same run.

## Packages in the base

Every package is classified: RHEL BaseOS/AppStream, EPEL, or an upstream
binary. Keep the list short — each EPEL package is unsupported in an
enterprise (UBI/RHEL) variant.

| Package | Repository | Why |
|---|---|---|
| bash, coreutils, dnf (inherited) | BaseOS | CentOS Stream base userland and package manager |
| ca-certificates | BaseOS | system CA bundle for curl, git and npm |
| curl | BaseOS | `HARNESS_BINARIES` path; downloads in agent workflows |
| file | BaseOS | identify files in agent sessions |
| findutils | BaseOS | `find`/`xargs` in scripts |
| glibc-langpack-en | BaseOS | `en_US.UTF-8` locale data for UTF-8 sessions |
| gzip | BaseOS | compressed downloads and tarballs |
| jq | BaseOS | JSON in scripts; used by the contract check |
| less | BaseOS | pager |
| make | BaseOS | project and native-module builds |
| procps-ng | BaseOS | `ps`, `top` in sessions |
| python3 | BaseOS | Python tooling and agent scripts |
| tar | BaseOS | archives |
| tmux | BaseOS | terminal bridge session and `pipe-pane` tap |
| unzip | BaseOS | archives |
| which | BaseOS | shell scripts locating binaries |
| xz | BaseOS | archives |
| gcc | AppStream | C toolchain (node-gyp and native builds) |
| gcc-c++ | AppStream | C++ toolchain |
| git | AppStream | agents clone and commit their repositories |
| python3-pip | AppStream | Python packages for agent tooling |
| epel-release | EPEL (bootstrap) | enables the EPEL repository; the RPM is downloaded from the versioned EPEL path and sha256-verified in the Containerfile; kept only for ripgrep |
| ripgrep | EPEL | `rg`, fast search |
| Node 24.18.0 (official tarball) | upstream binary | Node runtime and npm; `node-v24.18.0-linux-x64.tar.xz` from nodejs.org, sha256-verified, installed under `/usr/local`; Stream's floating `nodejs24` is not installed |
| pnpm@9.15.9, typescript@7.0.2, typescript-language-server@6.1.0, yaml-language-server@2.0.0, bash-language-server@5.8.1, pyright@1.1.414 | npm registry (upstream) | pinned package manager, `tsc` and the language servers |
| CRB: none | — | the base installs nothing from CRB |

Re-verify the classification when changing the list:

```sh
dnf repoquery --qf '%{name}|%{repoid}' ca-certificates curl ... ripgrep
```

## Node and npm facts

Node is not the Stream package: `nodejs24` floats within Node 24, and
24.22.3 segfaults qwen 0.25.3's TUI native module (`qwen --auth-type
openai`, status 139) where 24.18.0 — the version the owner's images run —
works. The base installs the official `node-v24.18.0-linux-x64.tar.xz`
from nodejs.org, sha256-verified, under `/usr/local`, and creates
`/usr/bin/node-24` → `/usr/local/bin/node`, `/usr/bin/node` →
`/usr/bin/node-24`, `/usr/bin/npm` → `/usr/local/bin/npm` and
`/usr/bin/npx` → `/usr/local/bin/npx` (the contract and
`HARNESS_BINARIES` name them); the contract asserts both node symlinks
resolve to `/usr/local/bin/node` and `node --version` is exactly
`v24.18.0`. `NPM_CONFIG_PREFIX=/usr/local` stays explicit because
`HARNESS_BINARIES` and the provider profiles assume
`/usr/local/lib/node_modules`. `pnpm`, TypeScript and the language servers
are pinned to exact npm versions (`pnpm@9.15.9`, `typescript@7.0.2`,
`typescript-language-server@6.1.0`, `yaml-language-server@2.0.0`,
`bash-language-server@5.8.1`, `pyright@1.1.414`). The direct dependency
versions are fixed; transitive npm dependencies and the OS packages still
resolve at build time, so the digest — not the version string — is what
pins the resulting bits.

## Adding a harness

A harness image is one directory plus its workflow entry:

1. `images/<key>/version` — the pinned version the workflow tags with
   (required: the plan job fails without it);
2. `images/<key>/Containerfile` — `ARG BASE_IMAGE`, `FROM ${BASE_IMAGE}`,
   a required `ARG HARNESS_VERSION`, the CLI installed at
   `/usr/local/bin/<cli>`, a version guard that fails the build unless the
   CLI's `--version` contains `HARNESS_VERSION`, and
   `ENV JUKEBOX_HARNESS=<key>`;
3. pre-create each `HARNESS_STATE_DIRS` path at 0777 and write the exact
   paths to `/etc/codebox/sandbox-state-dirs` (the contract entry 3).
   hmbox's path is the volume's `~/.hermes`; the image leaf exists for the
   contract check and the wrapper creates the runtime copy in the volume;
4. add the key to `.github/workflows/harness-images.yml`: the dispatch
   `options`, the `fixed` matrix list, the `all` required-file list and
   selection, the per-key case arm, and the unknown-input message;
5. run `contract-check.sh harness` as uid 1000790000 — it must pass.

`auto` builds every key in `fixed` that has a directory. Adding a harness
key also means adding it to `HARNESS_NAMES`, `HARNESS_CLI`, `HARNESS_STATE_DIRS`
and `HARNESS_BINARIES` in `packages/shared` and to the table in
`contract-check.sh`; the drift test fails until the two sides agree.

## Browser variant (#415)

The browser variant is the opt-in image the Phase 5 browser rows run on:
a harness image plus Chromium and Playwright, published as a second tag
of the same repository —
`quay.io/rh-aiservices-bu/agents-jukebox-images/ompbox:<plain tag>-browser`.
`images/browser/Containerfile` builds it FROM the plain image's
`tag@sha256:<digest>` passed as the required `BASE_IMAGE`, so the pair
comes from one workflow run. The layer is harness-agnostic — the same
file builds on any harness pin — but only ompbox has a workflow leg
today.

| Package | Repository | Why |
|---|---|---|
| chromium | EPEL 10 | the browser at `/usr/bin/chromium-browser`; nothing is downloaded at build or run time. It pulls the gtk4/X11/ffmpeg dependency set, so the variant is large and opt-in |
| dejavu-sans-fonts | BaseOS | a real glyph set for headless pages |
| playwright@1.65.2 | npm registry | the automation driver under `/usr/local/lib/jukebox-browser`; installed with `--ignore-scripts` and `--no-package-lock --no-save`, and `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` keeps its own browser download out |

The prefix is `/usr/local/lib/jukebox-browser`, not `/opt`: the sandbox
filesystem policy grants `/usr` read-only and does not grant `/opt`, so an
`/opt` prefix is unreadable in a sandbox. The image sets
`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` and
`CHROMIUM_PATH=/usr/bin/chromium-browser`; Playwright does not read
`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`, so `smoke.cjs` passes
`executablePath` explicitly and launches with `--no-sandbox
--disable-dev-shm-usage`. The `browser` contract stage runs it and checks
the PNG it renders — entries 11–14 in the
[contract](../docs/architecture/harness-image-contract.md).

Plain harness images must not carry Chromium or
`/usr/local/lib/jukebox-browser`; the `harness` stage's `browser_absent`
check enforces that, and the workflow runs the `browser` stage on the
loaded variant before pushing it. The variant is a pin of the `ompbox`
key, not a sixth key: an administrator selects it with
`PUT /api/admin/harnesses/ompbox` sending `image` only, so tag and digest
are derived and the edit is audited (#194). Because the catalog row is
per key, every ompbox agent **created the old way** in that deployment
gets the variant; an agent created from an offering records its own
digest-pinned image (migration `025-agent-offering.sql`, #366) and keeps it
across catalog edits. The compiled default stays the plain pin.

## Secrets

The workflow uses only the `QUAY_USERNAME`/`QUAY_PASSWORD` robot-account
secrets the console image workflow already uses; the account needs Write
on every `agents-jukebox-images/<key>` repository. No credential, token or
provider secret is ever baked into an image — the pre-push check greps
the history, config and filesystem, scans for the literal
`QUAY_PASSWORD` value, and nothing is pushed when the check fails (the
summary then says **DO NOT PIN**).
