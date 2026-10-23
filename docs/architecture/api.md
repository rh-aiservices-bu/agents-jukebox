# Console API — agents

## Conventions

Every route below requires the session cookie (401 `unauthenticated` when
absent or invalid; see [`overview.md`](overview.md#console-authentication)).
Unsafe methods (`POST`, `PATCH`, `PUT`, `DELETE`) additionally need
`Origin` equal to `AUTH_PUBLIC_URL`, or `Sec-Fetch-Site: same-origin`
when no `Origin` header is sent (403 `origin_mismatch` otherwise).

Every non-2xx response has the body `{ "error": { "code": "...",
"message": "..." } }`. Agent ids are lowercase UUIDs
(`AGENT_ID_PATTERN`); a malformed id behaves exactly like an unknown
one. Wire types live in `packages/shared/src/agents.ts`. A 413 (body
too large) or 415 (wrong content type) from Fastify's body parser —
which runs before any route handler — also answers with `invalid_body`
at its own status code; it never depends on the agent (a stranger and
an owner get the same 413/415 on the same oversized or mistyped
request).

## Roles

Every by-id route resolves the caller's role on the agent before doing
anything else, in this order:

| Caller / agent state | `requireOwner: false` | `requireOwner: true` |
|---|---|---|
| id malformed, or unknown | 404 `agent_not_found` | 404 `agent_not_found` |
| owner (`ownerSub === sub`), admin or not | ok, role `owner` | ok, role `owner` |
| admin, not owner (shared or not) | ok, role `admin` | ok, role `admin` |
| shared by a `user` share on `sub` or a `group` share on a session group, not admin | ok, role `shared` | **403 `agent_owner_required`** |
| stranger (none of the above) | **404 `agent_not_found`** | **404 `agent_not_found`** |
| unauthenticated | 401 `unauthenticated` (global gate, before the handler) | same |

Owner-only routes (`requireOwner: true`): `PATCH /api/agents/:id`,
`DELETE /api/agents/:id`, `PUT /api/agents/:id/shares`. Shared
principals may `GET /api/agents/:id` and see the agent in `GET
/api/agents`; they may never rename, delete, or re-share it. See the
[ADR-011 amendment](adrs/ADR-011-users-ownership-sharing-admin.md) for
why.

## Routes

### `GET /api/agents`

Who: any session. Returns every agent the caller may see, as a bare
`AgentSummary[]` (200). An admin sees every agent (`listAllAgents`),
role `owner` on their own agents and `admin` on the rest; anyone else
sees their own and shared-with agents (`listVisibleAgents`), role
`owner` or `shared`.

Errors: 401 (gate); 500 `internal`.

### `POST /api/agents`

Who: any session (creates an agent they own).

Request JSON: `{ name, description?, harness, storageMode?, sharedVolumeName? }`
(`CreateAgentRequest`). `description` is a single line: at most 500
characters, and any control character (including newline and tab)
gives `invalid_description`. The same rule applies to PATCH.

Success: 201 `AgentDetail` (`role: 'owner'`, `shares: []`, `status: 'off'`).

Errors (check order): 401; 403 `origin_mismatch`; 400 `invalid_body` /
`invalid_name` / `invalid_description` / `invalid_harness` /
`invalid_storage_mode` / `invalid_shared_volume`; 400
`shared_volume_not_registered`; 409 `agent_limit_reached` (caller
already owns `AGENT_MAX_PER_USER` agents — a deploy-time value until
issue #141; admins are exempt); 409 `agent_name_taken`; 401
`unauthenticated` ("session user is unknown; sign in again" — a stale
session after a DB rebuild); 502 `volume_provision_failed` (the agent
volume could not be created or did not reach `Bound`; the agent row is
rolled back — #79); 507 `storage_quota_exceeded` (the namespace
storage `ResourceQuota` is full; the agent row is rolled back — #139);
500.

### `GET /api/agents/:id`

Who: owner, admin or shared. `loadAgentForUser(req, id, { requireOwner: false })`.

Success: 200 `AgentDetail`. The `shares` list is returned in full
(every principal's `sub`/group name and `grantedBy`) to every role
that can read it, owner and admin and shared alike — a shared
principal sees who else the agent is shared with, not just their own
grant. Accepted for now (collaborators already share the volume,
credentials and live session; subs and group names are opaque or
already Keycloak-visible); a future consumer that resolves subs to
display names should only resolve subs already present in a share
list the caller can read, so this does not turn into a lookup of
arbitrary users by UUID.

Errors: 401; 404 `agent_not_found`; 500.

### `PATCH /api/agents/:id`

Who: owner or admin. `loadAgentForUser(req, id, { requireOwner: true })`.

Request JSON: `{ name?, description? }` (`UpdateAgentRequest`), at
least one field.

Success: 200 `AgentDetail` with the updated fields.

Errors: 401; 403 `origin_mismatch`; 404 `agent_not_found`; 403
`agent_owner_required`; 400 `invalid_body` / `invalid_name` /
`invalid_description`; 409 `agent_name_taken`; 500.

### `DELETE /api/agents/:id?deleteData=true|false`

Who: owner or admin. `loadAgentForUser(req, id, { requireOwner: true })`.
`deleteData` is required, exactly `true` or `false`: `true` deletes the
agent's PVC; `false` keeps it, labeled `agents-jukebox.io/orphaned=true`
and stripped of the attachable label, for a cluster admin to reclaim
later (#79).

Success: 204, empty body.

Errors: 401; 403 `origin_mismatch`; 404 `agent_not_found`; 403
`agent_owner_required`; 400 `invalid_delete_data`; 502
`volume_delete_failed` (the volume could not be deleted or relabeled;
the agent is not deleted — #79); 500.

### `PUT /api/agents/:id/shares`

Who: owner or admin. `loadAgentForUser(req, id, { requireOwner: true })`.

Request JSON: `{ shares: [{ principalType: 'user' | 'group', principal
}] }` (`ReplaceSharesRequest`) — replaces the full share list.

Success: 200 `{ shares }` (`ReplaceSharesResponse`).

Errors: 401; 403 `origin_mismatch`; 404 `agent_not_found`; 403
`agent_owner_required`; 400 `invalid_body` / `invalid_shares`; 500.

## Not yet wired

- `status` is always `off` until #80 (8.4) projects the gateway's
  sandbox state.
- `storageMode: 'shared'` always answers `shared_volume_not_registered`
  until the admin shared-volume registry (#92, 10.3).
- The accepted harness set is the fixed `HARNESS_NAMES` (all five)
  until the DB catalog with an `enabled` flag (#90, 10.1).
