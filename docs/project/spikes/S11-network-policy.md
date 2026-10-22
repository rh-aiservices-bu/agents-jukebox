# S11 — Network policy shape, live updates, pending-rule drafts and the policy advisor

Status: **unrun** — planned as Phase 3 item 9.1; gates 9.3, 9.8 and
10.6. Scope widened on 2026-10-22 after the AgentOps workshop review
(plan § Amendment 2026-10-22); to be run on OpenShell 0.1.5 after item
6.0.

## Question

What exactly does the OpenShell network policy look like on the
Kubernetes driver, which parts of it change live, and can the console
drive the gateway's pending-rule drafts and the policy advisor through
the SDK? Concretely:

1. **Schema.** The `network_policies` shape the gateway accepts in the
   inline create spec and in `UpdatePolicy`: host and wildcard host
   rules, port, `preset` (`rest`, `web`, …), `protocol`, `enforcement`,
   binary scoping (`binaries: [/usr/local/bin/claude, …]`), and the
   method/path allow rules (`GET /doc/**`).
2. **Live update.** Whether `policy update` (`UpdatePolicy`) applies
   host additions and removals without a sandbox restart on this
   driver (S2 hinted yes for `network_policies`; filesystem is
   startup-only).
3. **Connection refresh.** Whether a harness that is already running
   picks up a newly allowed host, or only new connections do (the
   workshop re-ran its agent's start script after every rule; our
   harnesses open connections per request, which may differ).
4. **Pending-rule drafts.** With no rule for a host, the gateway
   drafts one "mechanistic" chunk per blocked binary → host:port.
   Verify that `GetDraftPolicy(status_filter=pending)`,
   `ApproveDraftChunk(chunk_id, review_token)`, `RejectDraftChunk` and
   `WatchSandbox` (`DraftPolicyUpdate`) work through
   `@nvidia/openshell-sdk` with the console's service credential
   (`config:write`, workspace role `admin`), what the prover's
   `security_notes` and risk findings (`link_local_reach`,
   `l7_bypass_credentialed`, `credential_reach_expansion`,
   `capability_expansion`) look like for a real harness denial, and
   that an approved chunk becomes a live rule.
5. **Policy advisor.** With `agent_policy_proposals_enabled` set
   gateway-wide and `proposal_approval_mode = manual`, verify that the
   harness sees `/etc/openshell/skills/policy_advisor.md` and
   `http://policy.local`, that a `POST /v1/proposals` lands as a
   pending chunk the console can approve, and that proposals with
   `protocol: tcp` or `tls: skip` are refused as documented.
6. **Interaction with the Kubernetes `NetworkPolicy`** (S5: allow-all
   at the K8s level, OpenShell governs) and DNS: hostname rules are
   bound to supervisor DNS in 0.1.5; confirm a direct-IP connection to
   an allowed host's address is still denied.
7. **In-cluster TLS egress.** The workshop observed that the egress
   proxy re-originates TLS with only public roots in its trust store:
   a Service signed by the OpenShift service CA is `NET:OPEN ALLOWED`
   then `NET:FAIL`. Confirm on 0.1.5, and whether any setting
   (`tls`, a CA bundle) exists; otherwise record "plain-HTTP relay or
   public-CA endpoint only" as the rule for in-cluster model servers.
8. **Prover coverage** of network rules (0.1.3 only proved
   byte-identical filesystem boundaries).

## Assumption it gates

Item 9.3 composes the allowlist as harness baseline ∪ agent hosts ∩
admin allowlist and applies it live when possible; item 9.8 surfaces
pending chunks to owners and admins for approval; item 10.6 enables the
advisor gateway-wide in manual mode. If (2) is startup-only, every edit
means a recreate and the "Restart to apply" banner covers it. If (4)
fails with the service credential, 9.8 needs a different gateway role
or is dropped. If (7) holds, in-cluster model endpoints need a relay
or a public-CA Route.

## Method

- Gateway 0.1.5 on the dev cluster (after item 6.0), one ccbox
  sandbox created through the console's inline path with the harness
  baseline (6.4) as its only rules.
- From inside the sandbox: `curl` an allowed host, a non-allowed host,
  an in-cluster `https://*.svc` host, and the allowed host by IP; read
  the OCSF log for each (`NET:OPEN ALLOWED|DENIED`, `NET:FAIL`).
- `openshell rule get <sb> --status pending` after the denial; approve
  one chunk with the CLI and one with a small SDK script using the
  console's service credential; reject one; watch `WatchSandbox` for
  the `DraftPolicyUpdate` events while doing so.
- `policy update --add-endpoint` for a new host while a `curl` loop
  runs; note whether the running loop or only a fresh process sees it.
- Set `agent_policy_proposals_enabled = true`, `proposal_approval_mode
  = manual` in the gateway config; from the sandbox `cat
  /etc/openshell/skills/policy_advisor.md`, `curl
  http://policy.local/v1/policy/current`, `POST /v1/proposals` for a
  host, and approve it from the console side.
- Run the prover on the composed policy with and without the new rule.

## Success criteria

A written verdict per numbered question with the exact policy YAML and
SDK calls that worked, the OCSF lines observed, and the design impact
on 9.3, 9.6, 9.8 and 10.6 (what is live, what needs a recreate, what
the UI must say about connection refresh and in-cluster TLS).

## Findings

Not run yet.
