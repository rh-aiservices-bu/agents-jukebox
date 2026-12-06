# Vendored Record Store schemas (#365, M25 25.2)

These four files are copied and **re-formatted (JSON-equivalent)** from the
Record Store contract proposal v0.2; a canonical `jq -S` diff against the
upstream commit is empty for all four. They are data, not code: the console
loads and compiles them at boot (`schemas.ts`), so a corrupted copy fails the
process instead of passing a definition.

| File | `$id` |
| --- | --- |
| `agent.schema.json` | `urn:record-store:agent` |
| `catalog.schema.json` | `urn:record-store:catalog` |
| `provisioning-request.schema.json` | `urn:record-store:provisioning-request` |
| `provisioning-response.schema.json` | `urn:record-store:provisioning-response` |

## Provenance

- Repository: `rh-aiservices-bu/record-store` (private)
- Commit: `df1085a36595f14b98504a726b39d13dceebbc75` (contract v0.2, 2026-12-04)
- Files: `schemas/*.schema.json`, copied and re-formatted (JSON-equivalent)
  2026-12-06 for M25 item 25.2.

The repository is private, so the copy used the authenticated API rather than
`raw.githubusercontent.com`:

```bash
gh api -H "Accept: application/vnd.github.raw" \
  "/repos/rh-aiservices-bu/record-store/contents/schemas/agent.schema.json?ref=df1085a36595f14b98504a726b39d13dceebbc75"
```

## Refresh procedure

1. Pick the contract commit (a full 40-character SHA; never a branch).
2. Re-copy all four files with the command above; do not hand-edit them.
3. Update the commit in this README and the comment in `../validate.ts`.
4. Re-read `scripts/validate.py` at the same commit and re-check the rule
   checklist below; add or remove a rule in `validate.ts` and its negative
   test together.
5. Review the diff; a schema change is a security-sensitive change (it can
   relax what a definition may grant). Run
   `pnpm -C apps/backend test -- offering-` before committing.

## Rule checklist (`scripts/validate.py` @ the pinned commit)

Cross-field rules the vendored schemas cannot express are enforced in
`../validate.ts`; each has a negative test asserting its rule name. The
structural rules (model connection, binding references, allowed hosts, network
policies, policy paths) run on the parsed document before the schema, so a
refusal names them even when the schema refuses too (`schema` plus the named
rule); a future schema refresh that relaxes one cannot silently disable the
console-side check.

| Record Store rule | Enforcement here |
| --- | --- |
| Draft 2020-12 schema, `format: uri` checked | All four compiled by ajv 8 + ajv-formats at boot; refusal rule `schema` |
| `metadata.id` / `release.version` match the reference | `id_mismatch` / `version_mismatch` (when a catalogue identity is supplied) |
| Exactly one required organization `model` connection; other connections `tool` | `model_connection` (schema also enforces `contains`/`maxContains` and the model shape) |
| Unique connection ids | `connection_id_duplicate` (schema `uniqueItems` compares whole objects, not ids) |
| Organization connections carry `bindingRef`; user connections do not | `connection_binding_ref` (schema `allOf` also enforces it) |
| `allowedHosts`: exact hostnames, no wildcard, no IP literal, ≤100 | `allowed_hosts` (same pattern as the schema item) |
| `openshell.policy.networkPolicies` empty | `network_policies` (schema `maxProperties: 0`) |
| Policy paths absolute, no `..` segment, no duplicates, ≤256 total, `readWrite` without `/` | `policy_path`, `policy_path_count`, `policy_path_duplicate` (per-list shape and cap also in the schema) |
| `inputSchema` is a valid restricted JSON Schema | `input_schema` (compiled with ajv; the schema also enforces the subset structurally) |
| A task-input `pattern`/`items.pattern` stays in the safe regex subset; no `patternProperties`; only the `uri` format | `unsafe_pattern` — checked before any compile or match; pattern ≤256 chars, no alternation (any unescaped pipe character), ≤16 choice points (`?`/`*`/`+` = 1, `{m,n}` = n-m, exact `{m}` = 0), repeat bounds ≤1000, no lookarounds/backreferences/named or atomic groups, no quantified group containing a quantifier. A pattern with any choice point may only be matched against a ≤256-char default (otherwise ≤2048, ≤32 array items) and the summed `2^choicePoints × length` work is ≤1,000,000; exceeding either is `input_schema_default`. |
| `inputSchema.required` ⊆ `properties` | `input_schema_required` |
| Each declared default validates against its property schema | `input_schema_default` |
| Unique skill ids | `skill_id_duplicate` (schema `uniqueItems` compares whole skill objects) |
| `interface.primary` ∈ `interface.supported` | `interface_primary` |
| Catalogue `mode: example` refused for production discovery | `catalog_mode_example` |
| Unique catalogue offering ids | `catalog_id_duplicate` |
| Unsupported deployment requirement is named, never substituted | `offering_unsupported` with `runtime.harness` / `runtime.interface.supported` |

Jukebox-only rules (no equivalent in `validate.py`, which never fetches or
parses a transport):

| Rule | Enforcement |
| --- | --- |
| Document over the configured byte cap | `document_too_large` |
| Safe YAML only (core schema, bounded aliases, `strict`/`logLevel: silent`; any error or warning — an unknown tag is a warning — is refused without printing or returning its text) | `yaml` |
| 40-character lowercase commit pin, never a branch or tag | `revision_pin` |
| Repository-relative path without `..` or a leading slash | `source_path` |

Embedded task-input schemas compile on a fresh Ajv per validation, so the
shared schema instance's identity-keyed compile cache stays constant across
requests (a 20-validation test asserts it).

## Fixtures

`apps/backend/src/__tests__/fixtures/offerings/` holds the Record Store
`examples/` verbatim (three offerings, the example catalogue and the
provisioning request/response). They are **fictional**: never fetch, build or
deploy anything they name (Record Store `AGENTS.md`).
