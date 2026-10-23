# S13 — Harness images under the real launch path (spike S-A)

Status: done (2026-10-22, #68) · verdict: **no-go for the images as
they were — fixed by #68** (`guimou/ccbox#86`): the sandbox runs as an
arbitrary uid with `HOME=/sandbox`, which could not run `claude` or
write any harness state dir · gates: M6 item 6.1 (#68), 6.2 (#69)

Referred to as "spike S-A" in M6 issues and commits.

## Question

Do the five harness images (ccbox, ocbox, qcbox, cxbox, ompbox) work as
sandboxes created by the console's real launch path on OpenShell 0.1.5:
which uid and `HOME` they get, whether each CLI starts, and which state
directories each harness needs to write?

## Method

One probe sandbox per image, created through the console's launch path
(template, composed per-sandbox filesystem policy, repos PVC) on the
dev cluster, gateway 0.1.5. In each: `id`, `env`, `ls -la` of `HOME` and
`/sandbox`, `<cli> --version`, `mkdir` of every `HARNESS_STATE_DIRS`
entry, and the tmux recipe from ADR-004. Probe sandboxes were deleted
afterwards; nothing was committed.

## Success criteria

Every CLI starts as the sandbox uid, its state dirs are writable, and
the tmux recipe starts the CLI in a durable session.

## Findings

Images probed (pre-#68 tags): ccbox 2.1.296, ocbox 1.19.0, qcbox
0.25.1, cxbox 0.162.1, ompbox 18.10.1. All five behaved identically:

- **uid/gid = 1000790000** (the namespace's range), `HOME=/sandbox`. A
  passwd entry is injected at start (home `/`, shell `/sbin/nologin`),
  so no passwd fix is needed. Node's `os.userInfo().homedir` is `/`;
  `os.homedir()` honours `$HOME`.
- **`/home/coder` is `0700 coder`**, so anything installed under it is
  invisible to the sandbox uid: ccbox's `claude` (in
  `~/.local/bin`) exits 127/126. The other four CLIs live in
  `/usr/local/bin` and start.
- **`/sandbox` is `root:root drwxr-xr-t` and not a volume**; only
  `/sandbox/repos` (the PVC) is mounted. Every state-dir `mkdir` under
  `/sandbox` fails with `EACCES`, whatever the policy's `read_write`
  says. This contradicts the S2 finding on 0.1.3, where the policy was
  the only gate.
- **State dirs each harness needs:** ccbox `~/.claude` and
  `~/.claude.json`; ocbox `~/.config/opencode`, `~/.local/share/opencode`,
  `~/.local/state/opencode`, `~/.cache/opencode` (`--version` fails
  without them); qcbox `~/.qwen`; cxbox `~/.codex`; ompbox
  `~/.omp/agent` and `~/.omp/natives` (218 MB on first run; the
  build-time copy under `/home/coder` is unreadable).
- **Image `ENV` other than `PATH` is not propagated** (for example
  `PI_CONFIG_FILES` is empty): env must come from the create spec or a
  wrapper.
- **The tmux recipe works on all five:**
  `setsid tmux … -- sh -c '<cli>; exec bash -l'`.

## Design impact

- #68 (`guimou/ccbox#86`): per-harness state dirs pre-created `0777`
  under `/sandbox` and listed in the manifest
  `/etc/codebox/sandbox-state-dirs` (= `HARNESS_STATE_DIRS`), `claude`
  and the omp natives moved under `/usr/local`, and a `profile.d` script
  restores the image env. The five images are pinned by tag and digest
  in the backend config.
- #69: the term bootstrap starts the CLI with the tmux recipe above
  (ADR-004 as amended).
- Facts kept in [`lessons.md`](../lessons.md) § ccbox images.
