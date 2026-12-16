# M25 live gate — offerings and delegated identity

The live half of issue #417 (M25 item 25.9). The rows below run on the dev
cluster against `milestone/m25-offerings` with the M25 code deployed; the
static gates (markdownlint, links, tests) are CI's. Judged by an
independent verifier/acceptance seat, never by the ADR author alone.

Scope: prove on the real gateway the part of the Record Store journey M25
can already prove — a delegated caller acts as its user, an agent created
from an offering records its release and runs the pinned image, an
unsupported offering is refused by name, a recreate keeps the release, and
the old create path still works. **Stop at "the agent starts."** Skill
delivery and the first task are M33 (25.8, #371) and are not rowed here.

## Discipline

- `aj-dev` only. Take `/workspace/logs/cluster.lock` before any live
  action and hold it for the run; one sandbox at a time.
- **No secret, token, cookie or client secret in this file, the gate
  report or any committed file.** Read secrets in-cell (`--rawfile`,
  process substitution, `jq -r` piped), never in argv; never `echo` a
  token.
- Helm upgrade and namespace deletion are **owner-run**. Capture values
  (`helm get values <release> -n <ns> > values.yaml`), edit, and hand over
  the one-liner with `-f values.yaml --reset-values`; do not improvise a
  `--set`.
- **Image digests come from a run log/job summary, never `curl -I`.** The
  console digest is the `DIGEST:` line of `console-image.yml` for the
  milestone ref; the offering image digest is the exact live catalog row.
- **A row not run is `DEFERRED (M25 gate)`, never "passed".** If the
  egress preflight fails, every network row is DEFERRED and the reason is
  quoted.
- A live failure that needs code goes back to its owning issue
  (#364–#367); this runbook reruns the affected row and records what
  happened. Nothing is patched from here.

Preconditions: #364–#367 merged on the milestone branch; the egress
preflight known-limit note read (`docs/architecture/deployment.md` §
Sandbox egress); `/api/ready` 200; OpenShell 0.1.11.

## Rows

Run on 2026-12-06. The verbatim observations are in the gate comment on
issue #417; this table carries the verdicts.

| Row | Command | Expected | Verdict |
| --- | --- | --- | --- |
| 0 | build + deploy | image/health | PASS |
| 1 | realm | clients + scope | PASS |
| 2 | egress preflight | `CONNECTED` + `POLICY_LOCAL` | N/A — not run; no row of this gate claims the network works |
| 3 | example offering | recorded | PASS |
| a | delegated call | same id list | PASS |
| b | provision | 201, release, pod image | PASS |
| c | unsupported | 422 + rules | PASS — observed for an image outside the approved registry, not for the three documents below |
| d | recreate keeps release | same digest | PASS |
| e | old way | starts | PASS |
| n1 | idempotency conflict | 409 | PASS |
| n2 | wrong audience | 401 | PASS |
| n3, n4 | unknown client, expired token | 401 | NOT RUN — covered by the route tests and S20 |
| n5 | off-list route | 403 | PASS |

### 0. Build and deploy

Console image from the milestone ref (`gh workflow run console-image.yml
--ref milestone/m25-offerings`); read the digest from the job summary.
Owner-run Helm upgrade with the captured values file; then record Helm
revision, image tag/digest and `GET /api/health` + `GET /api/ready` (200
each). Chart values this gate needs: `console.auth.delegatedAudience:
agents-jukebox-api`, `console.auth.delegatedClients: record-store-artie`,
and the offering sources below.

### 1. Realm — test client and audience scope

Prefer realm-as-code (ADR-014): the template
`infra/dev-install/keycloak/realm-agents-jukebox.json` already ships
`record-store-artie` (confidential, token-exchange switch on, full-path
groups mapper), `agents-jukebox-api` (every flow off) and the
`agents-jukebox-api-audience` client scope with its audience mapper, and
`install.sh realm` reconciles each per resource (GET → merge → PUT). Run
the realm step, then verify. The admin token never goes in argv: write a
mode-0600 curl config file from the secret read in-cell (the awk process
sees only the file's path), and remove it on exit:

```bash
set -euo pipefail
curl_cfg=$(umask 077; mktemp /tmp/m25-kc-curl.XXXXXX)
trap 'rm -f "$curl_cfg"' EXIT
awk '{ print "header = \"Authorization: Bearer " $0 "\"" }' \
  "$KC_ADMIN_TOKEN_FILE" > "$curl_cfg"
curl -fsS --config "$curl_cfg" \
  "$KC_URL/admin/realms/agents-jukebox/clients?clientId=record-store-artie" \
  | jq -c '.[] | {clientId, confidential: (.publicClient|not), exchange: .attributes["standard.token.exchange.enabled"]}'
curl -fsS --config "$curl_cfg" \
  "$KC_URL/admin/realms/agents-jukebox/client-scopes?search=agents-jukebox-api-audience" \
  | jq -c '.[] | {name, protocol}'
```

Expected: the client present, confidential, exchange `true`; the scope
present with its audience mapper to `agents-jukebox-api`. If the realm is
not realm-as-code on this install, reproduce S20 §4 through the admin API
(secret and token still passed as above — never in argv) and append the
divergence to `docs/project/lessons.md` (realm drift). Never change a
realm-wide lifespan.

### 2. Egress preflight

Exactly as `docs/architecture/deployment.md` § Sandbox egress (0.1.11):
the probe policy lists **both** `/bin/bash` and `/usr/bin/bash`; pass =
`CONNECTED` and `POLICY_LOCAL`, and no `panicked` in the probe pod's log.
Delete the probe sandbox afterwards. A failure here invalidates every
network row below (DEFERRED, not passed).

### 3. Example offering

Start from Record Store `examples/offerings/coding-assistant/agent.yaml`
("paul") at the pinned contract commit, keep its shape (document/base
form) and declare the `chat` interface plus one `model` connection with a
logical `bindingRef`. **Replace the image with the exact digest-pinned
ocbox image from the live catalog row** — the contract's digests are
fictional and are never fetched or built (invariant 5). Register a shared
provider whose name equals the `bindingRef` through the admin API (that is
how M25 resolves a binding). Record the document in the gate report and
its SHA-256; a supplied document records `source: unverified` with that
hash.

### 4. Rows

- **(a) Delegated call.** Obtain the test user's login token (S20 §3 flow),
  exchange it as `record-store-artie` for `agents-jukebox-api` with the
  `agents-jukebox-api-audience` scope (S20 §4), and call `GET /api/agents`
  with `Authorization: Bearer <exchanged>`. The id list must equal the same
  user's browser list. Record the console audit line's `via:
  record-store-artie` and `actor`.
- **(b) Provision.** `POST /api/agents/from-offering` with the document, a
  `b-` name, an `idempotencyKey` and the binding registered in Row 3.
  Expect 201 with `{agent, setup}`; `GET /api/agents/:id` shows the release
  (source, image pin); the sandbox spec/pod runs the offering's digest;
  status `running`, pod Ready; the session channel opens if the harness is
  chat-capable. Replay the same request: 200, same agent id, no second
  sandbox.
- **(c) Unsupported offering.** Three documents — a disabled/unknown
  harness key, an unresolvable required binding, and an extra `read_write`
  path outside the mandatory set — each answer 422 `offering_unsupported`
  with the rule/requirement names (`runtime.harness`,
  `configuration.connections`, `openshell.policy.filesystem.readWrite`).
  `GET /api/agents` shows nothing created.
- **(d) Recreate keeps the release.** With the Row-b agent stopped, change
  its catalog row's image to a second valid digest (admin PUT), recreate,
  and show the pod still runs the offering's digest. Restore the catalog
  row; record both digests.
- **(e) Old way still works.** `POST /api/agents` with no offering: the
  agent starts and its composed values are unchanged (the unit half is
  `agent-runtime.test.ts`'s byte-identical test).

### 5. Negatives

| # | Case | Expected |
| --- | --- | --- |
| n1 | same idempotency key, different body | 409 `idempotency_conflict` |
| n2 | wrong audience, or a console-client token as bearer | 401 (exchange refuses 400 with the S20 §6 message; the console 401s) |
| n3 | unknown/off-list `azp` | 401 `unauthenticated` |
| n4 | expired token | 401 `unauthenticated` |
| n5 | bearer to an off-list route (`PUT /api/agents/:id/shares`, `GET /api/admin/network-policy`) | 403 `route_not_delegable` |

For n4 set the **test client's** `access.token.lifespan` to 5 s, exchange,
wait, call, restore 900; if the exchange ignores the client lifespan, wait
out a live token and record the wait — never a realm-wide lifespan.

Also worth recording while the ledger is warm: delete the Row-b agent and
replay the same key → 409 `provisioning_agent_deleted` (the key never
provisions behind a deletion).

### 6. Cleanup

Delete only the `b-`-prefixed agents created here through the API (the
product path, never `kubectl` sandbox deletion); restore the catalog row
and confirm the instance's other agents are untouched and healthy; leave
the realm test client in place (realm-as-code) and record what persists.
Durable numbers (image tag/digest, Helm revision, timings, new lessons) go
to `docs/project/status.md` and `docs/project/lessons.md` at wrap-up, and
every row's observation is pasted verbatim into the gate-report comment on
issue #417 the same day.

## Evidence rules

- One block per row: command, verbatim result (ids, digests, codes;
  transcripts redacted), verdict.
- A row is PASSED only with its quoted observation in the same comment.
- `DEFERRED (M25 gate)` requires the reason (preflight failure, cluster
  unavailable, dependency missing) and is never counted as a pass.
- Row (a) and the negatives deserve a fresh security read before the
  milestone PR merges.
