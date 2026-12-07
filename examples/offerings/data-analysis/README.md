# Data Analysis — example offering

A complete, non-coding Jukebox offering: a data-analysis assistant on the
Hermes harness (`hmbox`). The user works in chat and the Files panel only; no
terminal, no model choice and no API key. Upload a CSV or XLSX file, ask a
question, then ask for a short report with a chart under `outputs/`.

This is the first real, repository-built example for M27 item 27.5 (`#382`).
The Record Store example of the same name is fictional; this one names the
real `hmbox` image and the real skills in this repository.

## Create it (non-developer)

1. Sign in to the Jukebox console.
2. Open **Agents → Create from file**.
3. Choose this directory's `agent.yaml` (or paste its content).
4. Name the agent `data-analysis-demo`.
5. Create. The console does not ask for a harness, a model or a key: the
   document carries them.

The model connection is the organization binding `org-model-default`; see
[Live preconditions](#live-preconditions-owed) below.

## Use it

1. Open the agent's chat.
2. In the **Files** panel, upload `sample-sales.csv` from this directory.
3. Ask: `Profile this file and tell me which region grew most.`
4. Ask: `Make a short report with a chart and save it in outputs/.`
5. In **Files → outputs**, download `report.html` and open it locally. It is
   self-contained and contains at least one chart. `report.png` is there too.

The agent never modifies the upload. Derived files, including
`outputs/analysis.py`, go under `outputs/`.

## What is pinned

- `runtime.image`: the `hmbox` build from `images/hmbox/Containerfile`, tag
  `0.19.0-<run>` and its `sha256` digest. The digest is the reproducibility
  pin.
- `contents.skills`: two skills at the full 40-character commit
  `9105fd927e0ef868981cb0b444a13555c9461c31` — the milestone commit that
  introduced `skills/` and is reachable on the integration branch (and stays
  reachable through the milestone merge). Repin both revisions together if the
  skills change.
- `images/hmbox/software.lock.yaml`: the software inventory (Python 3.12,
  Hermes Agent 0.19.0, the session host, pandas 3.1.2, NumPy 2.5.5,
  Matplotlib 3.11.2, openpyxl 3.1.5). Its versions must match the
  Containerfile; a test enforces it.
- `configuration.connections`: exactly one required organization model
  binding, `org-model-default`.

## Re-pin a new build

The harness-images run prints `Pinned ref` and `Base` in its job summary.
After a rebuild, update exactly:

- `runtime.image` in `agent.yaml` → the run's `Pinned ref`;
- `baseImage` in `images/hmbox/software.lock.yaml` → the run's `Base`.

A changed skill body needs a new skill commit and a new `source.revision`. A
changed behaviour or resource declaration needs a new `release.version`
(`1.0.0` → `1.0.1` for a fix, a minor bump for new behaviour).

This directory is pinned: `runtime.image` carries the final `hmbox` build of
the milestone (`0.19.0-32@sha256:301dfb77…`, the harness-images `Pinned ref`)
and `software.lock.yaml` its matching `Base`. Re-pin both together when the
image is rebuilt; that single `runtime.image` value is the only
consumer-visible harness pin.

## Limits

- CSV, TSV and `.xlsx`/`.xlsm`; legacy `.xls` is refused (ask for CSV or
  XLSX).
- No network: `networkPolicies` and `allowedHosts` are empty and
  additional-host requests are refused.
- 2 CPU, 4 GiB memory, 10 GiB volume.
- The chat interface is the only interface (`terminal` is not supported).
- The report is offline HTML with an embedded PNG; no external fonts, scripts
  or CDNs.

## Repository-relative paths

The document names the repository-built `hmbox` image directly, so its
`build.containerfile`, `build.softwareManifest` and `contents.instructions` are
repository-relative (`images/hmbox/Containerfile`,
`images/hmbox/software.lock.yaml`, `examples/offerings/data-analysis/...`).
The console validates the path shapes; the example test asserts every path
exists.

## Live preconditions (OWED)

The offline validator and route tests prove the document is accepted. The live
row is owed until the owner/admin deployment takes these steps:

1. Deploy the console image built from the final milestone ref.
2. On the gateway, create the provider instance `org-model-default` from the
   MaaS profile, then register it through `POST /api/admin/shared-providers`
   with `{ providerName: "org-model-default", displayName: "Organization
   model", hosts: [<the profile's 443 endpoint host>], envVar:
   "OPENAI_API_KEY" }`. The `aj-dev` registry is currently empty.
3. Approve this private repository as an offering source and mount a read-only
   GitHub token: Helm
   `offerings.sources: [{ repository: "https://github.com/rh-aiservices-bu/agents-jukebox" }]`
   plus `offerings.sourceToken.secretName` / `secretKey`, so the console pod
   carries `OFFERING_SOURCES` and `OFFERING_SOURCE_TOKEN_PATH`. Without this
   the skills cannot be fetched and the agent never becomes ready. If a
   console NetworkPolicy exists, allow `codeload.github.com`.
4. Run the live row: create from the file as a non-admin user, upload
   `sample-sales.csv`, ask the two questions, download `report.html`, and
   confirm it has a chart and that no terminal was opened.

The model host must also be inside the admin network ceiling; the console
composes that rule from the shared provider, never from this document.
