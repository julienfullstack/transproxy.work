-- Password-reset links. One live link per member; only a SHA-256 hash of the
-- link's token is kept, and it expires an hour after it is requested.
CREATE TABLE IF NOT EXISTS member_password_resets (
  id uuid PRIMARY KEY,
  member_id uuid NOT NULL UNIQUE REFERENCES members(id) ON DELETE CASCADE,
  token_hash char(64) NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS member_password_resets_expiry_idx ON member_password_resets (expires_at);
