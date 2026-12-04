# images/ — Jukebox-built harness images

The images the console runs its agents in are built here and published to
`quay.io/rh-aiservices-bu/agents-jukebox-images/<key>` (#397, M32). What an
image must provide, and the console code that relies on it, is the
[harness image contract](../docs/architecture/harness-image-contract.md);
the executable form is [`contract-check.sh`](contract-check.sh).

The catalog still pins the workstation images in `quay.io/guimou` until
the ocbox item (#357) and the four coding harnesses (#398) switch the
pins. This directory changes no catalog entry by itself.

## Layout

```text
images/
  base/Containerfile   shared CentOS Stream 10 base — published as .../base
  contract-check.sh    stage-aware contract check, copied into every image
  README.md            this file
  <key>/Containerfile  one per harness (#357 for ocbox, #398 for the rest)
  <key>/version        the pinned harness version (tag input default)
```

The build context is always the **repository root**, because the base
copies `images/contract-check.sh`:

```sh
docker build -f images/base/Containerfile -t agents-jukebox-base .

docker build -f images/<key>/Containerfile \
  --build-arg BASE_IMAGE=agents-jukebox-base -t agents-jukebox-<key> .

# the contract must pass as the sandbox's non-root uid
docker run --rm --user 1000790000:0 agents-jukebox-base \
  /usr/local/bin/contract-check.sh base
docker run --rm --user 1000790000:0 -e JUKEBOX_HARNESS=<key> \
  agents-jukebox-<key> /usr/local/bin/contract-check.sh harness
```

`BASE_IMAGE` is an argument, so a UBI 10 / RHEL 10 variant builds from the
same files: `--build-arg BASE_IMAGE=<digest-pinned ref>`. The default is
the Stream 10 OCI index digest pinned in `images/base/Containerfile`.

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
`workflow_dispatch` input: `harness` (`auto`, `all`, `base` or one key;
`auto` builds every harness directory that exists) and an optional
`version` override (defaults to `images/<key>/version`). The base always
builds; harness jobs build `FROM` the base tag@digest published in the
same run.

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
| nodejs24 | AppStream | Node 24 runtime (`/usr/bin/node-24`); the harnesses are Node CLIs |
| nodejs24-npm | AppStream | npm (`/usr/bin/npm-24`); a separate package from the runtime |
| python3-pip | AppStream | Python packages for agent tooling |
| epel-release | EPEL (bootstrap) | enables the EPEL repository; the RPM is downloaded from the versioned EPEL path and sha256-verified in the Containerfile; kept only for ripgrep |
| ripgrep | EPEL | `rg`, fast search |
| pnpm@9.15.9, typescript@7.0.2, typescript-language-server@6.1.0, yaml-language-server@2.0.0, bash-language-server@5.8.1, pyright@1.1.414 | npm registry (upstream) | pinned package manager, `tsc` and the language servers |
| CRB: none | — | the base installs nothing from CRB |

Re-verify the classification when changing the list:

```sh
dnf repoquery --qf '%{name}|%{repoid}' ca-certificates curl ... ripgrep
```

## Node and npm facts

`nodejs24` ships only `/usr/bin/node-24`, and `nodejs24-npm` only
`/usr/bin/npm-24` — neither provides `node` or `npm`. The base adds
`/usr/bin/node` and `/usr/bin/npm` symlinks (the contract and
`HARNESS_BINARIES` name them). Stream's npm defaults its global prefix to
`/usr`; the base sets `NPM_CONFIG_PREFIX=/usr/local` because
`HARNESS_BINARIES` and the provider profiles assume
`/usr/local/lib/node_modules`. `pnpm`, TypeScript and the language servers
are pinned to exact npm versions (`pnpm@9.15.9`, `typescript@7.0.2`,
`typescript-language-server@6.1.0`, `yaml-language-server@2.0.0`,
`bash-language-server@5.8.1`, `pyright@1.1.414`). The direct dependency
versions are fixed; transitive npm dependencies and the OS packages still
resolve at build time, so the digest — not the version string — is what
pins the resulting bits.

## Adding a harness

A harness image is one directory and no workflow change:

1. `images/<key>/Containerfile` — `ARG BASE_IMAGE`, `FROM ${BASE_IMAGE}`,
   install the CLI and verify its version against `ARG HARNESS_VERSION`,
   set `ENV JUKEBOX_HARNESS=<key>`;
2. `images/<key>/version` — the pinned version the workflow tags with;
3. pre-create each `HARNESS_STATE_DIRS` path at 0777 and write the exact
   paths to `/etc/codebox/sandbox-state-dirs` (the contract entry 3);
4. run `contract-check.sh harness` as uid 1000790000 — it must pass.

`auto` picks the directory up on the next run. Adding a harness key also
means adding it to `HARNESS_NAMES`, `HARNESS_CLI`, `HARNESS_STATE_DIRS`
and `HARNESS_BINARIES` in `packages/shared` and to the table in
`contract-check.sh`; the drift test fails until the two sides agree.

## Browser variant (#415)

A browser variant of a coding harness image installs Chromium and
Playwright into `/opt/jukebox-browser`, tags `<version>-<run>-browser` in
the same repository as its harness, and passes the `browser` stage of the
contract check (a real headless launch and screenshot). Plain harness
images must not carry Chromium or `/opt/jukebox-browser`; the `harness`
stage's `browser_absent` check enforces that. The image and workflow job
arrive with #415 — the stage and check functions already exist.

## Secrets

The workflow uses only the `QUAY_USERNAME`/`QUAY_PASSWORD` robot-account
secrets the console image workflow already uses; the account needs Write
on every `agents-jukebox-images/<key>` repository. No credential, token or
provider secret is ever baked into an image — the pre-push check greps
the history, config and filesystem, scans for the literal
`QUAY_PASSWORD` value, and nothing is pushed when the check fails (the
summary then says **DO NOT PIN**).
