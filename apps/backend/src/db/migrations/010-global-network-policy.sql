-- 010: admin global network policy (#91, 10.2; ADR-012 as amended
-- 2026-11-04). One singleton row, written by the first admin save — NO seed
-- INSERT: the env ceiling (AGENT_NETWORK_GLOBAL_ALLOW, the chart's
-- networkPolicy.globalAllow) stays the fallback until then, so upgrading a
-- restricted deployment never silently opens it. `mode = 'open'` is the
-- representation of a bare `*` (it is never an entry in either host array);
-- `allowed_hosts` is empty in open mode and holds at least one entry in
-- allowlist mode (enforced at the API boundary — the column defaults cover
-- the gap between the two writes). Hosts are policy, not secrets; never a
-- credential value here (invariant 3).
CREATE TABLE IF NOT EXISTS global_network_policy (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  mode text NOT NULL CHECK (mode IN ('allowlist', 'open')),
  allowed_hosts text[] NOT NULL DEFAULT '{}',
  blocked_hosts text[] NOT NULL DEFAULT '{}',
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
