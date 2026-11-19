-- 003: one-time OAuth login nonces (PKCE verifier + nonce), keyed by the
-- `state` the console sent to the IdP (#74). Deleted on consume and on
-- expiry — never an IdP credential, never a token (invariant 3).
CREATE TABLE IF NOT EXISTS oauth_states (
  state text PRIMARY KEY,
  code_verifier text NOT NULL,
  nonce text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_states_expires_at_idx ON oauth_states (expires_at);
