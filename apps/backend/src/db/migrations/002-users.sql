-- 002: console users, upserted from the verified Keycloak ID token on every
-- successful login (#74). No IdP token is stored — claims only.
CREATE TABLE IF NOT EXISTS users (
  sub text PRIMARY KEY,
  username text NOT NULL,
  email text,
  groups jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(groups) = 'array'),
  last_login_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
