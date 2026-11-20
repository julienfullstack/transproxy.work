-- Member login. Unreleased: no public page links to these routes yet.
-- Emails are application-encrypted with a keyed lookup digest, as on the
-- waiting list. Dates of birth are checked by the API and never stored.
CREATE TABLE IF NOT EXISTS members (
  id uuid PRIMARY KEY,
  email_digest char(64) NOT NULL UNIQUE,
  encrypted_email text NOT NULL,
  password_hash text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  terms_version text NOT NULL,
  age_confirmed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Single-use, bound to one email and expiring. Only a SHA-256 hash of the
-- invitation token is kept; the token itself exists only in the invitation link.
CREATE TABLE IF NOT EXISTS member_invitations (
  id uuid PRIMARY KEY,
  token_hash char(64) NOT NULL UNIQUE,
  email_digest char(64) NOT NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_member_id uuid REFERENCES members(id) ON DELETE SET NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS member_invitations_email_idx ON member_invitations (email_digest);
-- At most one unused invitation per email, even if two are issued at once.
CREATE UNIQUE INDEX IF NOT EXISTS member_invitations_open_idx ON member_invitations (email_digest)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- Only a SHA-256 hash of the session cookie value is kept, so a database
-- reader cannot sign in as a member.
CREATE TABLE IF NOT EXISTS member_sessions (
  id uuid PRIMARY KEY,
  member_id uuid NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  token_hash char(64) NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS member_sessions_member_idx ON member_sessions (member_id);
CREATE INDEX IF NOT EXISTS member_sessions_expiry_idx ON member_sessions (expires_at);

-- Attempt counters. The key is a keyed digest of a network address or email,
-- never the value itself, and the row is deleted after its window ends.
CREATE TABLE IF NOT EXISTS auth_rate_buckets (
  bucket_key char(64) PRIMARY KEY,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  reset_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS auth_rate_buckets_reset_idx ON auth_rate_buckets (reset_at);

COMMENT ON TABLE members IS 'Invited adult members. Email is AES-256-GCM encrypted by the API; passwords are scrypt hashes; no date of birth is stored and network addresses appear only as short-lived keyed digests in auth_rate_buckets. Suspend through the API store so sessions and reset links end with it.';
