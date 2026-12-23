-- 050: GitHub access on demand from a running agent (#638, M43 item 43.4;
-- ADR-021). Additive and re-runnable.
--
-- `github_installations` records GitHub App installations the console knows
-- belong to a signed-in user. Ownership is proven by the App's OAuth Setup
-- round-trip: the console runs the code exchange, then `GET
-- /user/installations` with the one-time user token, records the installation
-- and the repositories it can reach, and drops the token (invariant 3 — no
-- token column anywhere, not here, not in the grants, not in the requests).
--
-- `github_installation_repositories` is the snapshot the console answers a
-- pending request from (no live GitHub call at grant time; invariant 3 — the
-- user token is gone, the App key belongs to the token service only).
-- Selection 'all' needs no rows; the snapshot is kept for provenance and for
-- `selected` installations.
--
-- `github_repo_grants` is the owner-or-admin granted set: one row per
-- (agent, repository). `repository_id` is GitHub's numeric id (what the
-- token service mints against); `repository_full_name` is the lowercased
-- `owner/repo` display form (never audit input; ids only in audit lines).
-- `auth_mode` mirrors the mode the console composed for the agent at sandbox
-- create: `app` (the token service mints from the App per grant; #637) or
-- `pat` (a relayed PAT owns the slot; #641 — the service must skip these).
-- Default `app` keeps the pre-PAT shape.
--
-- `github_pending_requests` is a waiting `git`/`gh` invocation relayed by the
-- session host. `request_id` is the host-minted UUID from the frame; one row
-- per (agent, request_id) so a replayed `get` attaches to the open request.
-- Invariant 9: `repository_full_name` is the one content-derived string the
-- frame carries and is the ADR-021 narrow exception; it never enters a log
-- line or an audit line (ids only there).
--
-- `github_agent_provider` tracks the sentinel per agent generation so a
-- start reuses the slot and a recreate rotates it (the channel-credential
-- pattern). The sentinel VALUE is never stored.
--
-- All three agent-scoped tables cascade with `agents` (agent DELETE's
-- existing cascade clears grants, requests and the sentinel row).
CREATE TABLE IF NOT EXISTS github_installations (
  installation_id bigint PRIMARY KEY CHECK (installation_id > 0),
  account_id bigint NOT NULL CHECK (account_id > 0),
  account_type text NOT NULL CHECK (account_type IN ('User', 'Organization', 'Enterprise')),
  repository_selection text NOT NULL CHECK (repository_selection IN ('all', 'selected')),
  -- The Keycloak `sub` whose OAuth round-trip proved this installation.
  recorded_by_sub text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- `github_installation_claims` records WHICH signed-in users proved they may
-- see an installation (the OAuth round-trip, once per user). The installation
-- row itself is deployment-global truth (GitHub's answer, replaced wholesale
-- at every connect); the claim set is per user. Grants are allowed only when
-- the acting user holds a claim — an installation id alone never entitles a
-- grant.
CREATE TABLE IF NOT EXISTS github_installation_claims (
  installation_id bigint NOT NULL
    REFERENCES github_installations (installation_id) ON DELETE CASCADE,
  user_sub text NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (installation_id, user_sub)
);

CREATE TABLE IF NOT EXISTS github_installation_repositories (
  installation_id bigint NOT NULL
    REFERENCES github_installations (installation_id) ON DELETE CASCADE,
  repository_id bigint NOT NULL CHECK (repository_id > 0),
  full_name text NOT NULL
    CHECK (full_name ~ '^[a-z0-9][a-z0-9._-]{0,99}/[a-z0-9][a-z0-9._-]{0,99}$'),
  private boolean NOT NULL DEFAULT false,
  PRIMARY KEY (installation_id, repository_id)
);

CREATE INDEX IF NOT EXISTS github_installation_repositories_name
  ON github_installation_repositories (installation_id, full_name);

CREATE TABLE IF NOT EXISTS github_repo_grants (
  agent_id uuid NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  installation_id bigint NOT NULL,
  repository_id bigint NOT NULL CHECK (repository_id > 0),
  repository_full_name text NOT NULL
    CHECK (repository_full_name ~ '^[a-z0-9][a-z0-9._-]{0,99}/[a-z0-9][a-z0-9._-]{0,99}$'),
  granted_by_sub text NOT NULL,
  auth_mode text NOT NULL DEFAULT 'app' CHECK (auth_mode IN ('app', 'pat')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, repository_id),
  CONSTRAINT github_repo_grants_installation_fk
    FOREIGN KEY (installation_id) REFERENCES github_installations (installation_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS github_repo_grants_agent
  ON github_repo_grants (agent_id);

CREATE TABLE IF NOT EXISTS github_pending_requests (
  id uuid PRIMARY KEY,
  agent_id uuid NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
  request_id text NOT NULL,
  repository_full_name text NOT NULL
    CHECK (repository_full_name ~ '^[a-z0-9][a-z0-9._-]{0,99}/[a-z0-9][a-z0-9._-]{0,99}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  resolved_at timestamptz,
  resolution text
    CHECK (resolution IS NULL OR resolution IN (
      'allowed',
      'needs_grant',
      'not_in_installation',
      'app_not_installed',
      'waiting_for_org_owner',
      'not_possible'
    )),
  CONSTRAINT github_pending_requests_resolution_shape CHECK (
    (resolution IS NULL) = (resolved_at IS NULL)
  )
);

-- One open request per (agent, host request id): a replayed `get` from a
-- waiting helper never opens a second row.
CREATE UNIQUE INDEX IF NOT EXISTS github_pending_requests_agent_request
  ON github_pending_requests (agent_id, request_id);
-- The per-agent cap read and the sweeper's work list.
CREATE INDEX IF NOT EXISTS github_pending_requests_agent_open
  ON github_pending_requests (agent_id)
  WHERE resolution IS NULL;

CREATE TABLE IF NOT EXISTS github_agent_provider (
  agent_id uuid PRIMARY KEY REFERENCES agents (id) ON DELETE CASCADE,
  sentinel_sha256 text NOT NULL CHECK (sentinel_sha256 ~ '^[0-9a-f]{64}$'),
  generation integer NOT NULL CHECK (generation >= 1),
  updated_at timestamptz NOT NULL DEFAULT now()
);
