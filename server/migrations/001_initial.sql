CREATE TABLE app_users (
  id uuid PRIMARY KEY,
  email text NOT NULL,
  normalized_email text NOT NULL UNIQUE,
  role text NOT NULL CHECK (role IN ('admin', 'user')),
  status text NOT NULL CHECK (status IN ('active', 'suspended', 'pending_deletion', 'deleted')),
  session_version integer NOT NULL DEFAULT 1 CHECK (session_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE registration_requests (
  id uuid PRIMARY KEY,
  email text NOT NULL,
  normalized_email text NOT NULL UNIQUE,
  name text,
  organization text,
  status text NOT NULL CHECK (status IN ('email_unverified', 'pending_approval', 'approved', 'rejected', 'expired', 'cancelled')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  verified_at timestamptz,
  decided_at timestamptz,
  decided_by_user_id uuid REFERENCES app_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX registration_requests_status_created_idx ON registration_requests(status, created_at DESC);

CREATE TABLE bootstrap_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  bootstrap_token_hash bytea,
  bootstrapped_user_id uuid REFERENCES app_users(id),
  bootstrapped_at timestamptz
);
INSERT INTO bootstrap_state(singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING;

CREATE TABLE auth_subject_locks (
  subject_hash text PRIMARY KEY,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auth_challenges (
  id uuid PRIMARY KEY,
  email text NOT NULL,
  normalized_email text NOT NULL,
  email_hash text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('registration', 'login', 'registration_status', 'admin_reauth')),
  code_hmac bytea,
  delivery_allowed boolean NOT NULL DEFAULT false,
  request_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  resend_after timestamptz NOT NULL,
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  invalidated_at timestamptz,
  consumed_at timestamptz,
  consumed_by_session_id uuid,
  bound_session_id uuid,
  created_ip_hash text,
  CHECK (expires_at > issued_at)
);
CREATE INDEX auth_challenges_subject_idx ON auth_challenges(email_hash, purpose, issued_at DESC);
CREATE INDEX auth_challenges_expiry_idx ON auth_challenges(expires_at);

CREATE TABLE auth_rate_limits (
  scope text NOT NULL,
  subject_hash text NOT NULL,
  window_start timestamptz NOT NULL,
  count integer NOT NULL CHECK (count >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, subject_hash, window_start)
);

CREATE TABLE auth_sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES app_users(id),
  token_hash bytea NOT NULL UNIQUE,
  session_version integer NOT NULL CHECK (session_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  reauthenticated_at timestamptz,
  revoked_at timestamptz,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at)
);
CREATE INDEX auth_sessions_lookup_idx ON auth_sessions(token_hash);
CREATE INDEX auth_sessions_user_idx ON auth_sessions(user_id, expires_at);

CREATE TABLE pending_status_tokens (
  id uuid PRIMARY KEY,
  registration_request_id uuid NOT NULL REFERENCES registration_requests(id) ON DELETE CASCADE,
  token_hash bytea NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK (expires_at > created_at)
);
CREATE INDEX pending_status_tokens_lookup_idx ON pending_status_tokens(token_hash);

CREATE TABLE vaults (
  id uuid PRIMARY KEY,
  owner_user_id uuid NOT NULL UNIQUE REFERENCES app_users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE vault_key_bundles (
  vault_id uuid PRIMARY KEY REFERENCES vaults(id),
  version integer NOT NULL CHECK (version > 0),
  bundle jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_quotas (
  user_id uuid PRIMARY KEY REFERENCES app_users(id),
  used_bytes bigint NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  reserved_bytes bigint NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
  limit_bytes bigint NOT NULL CHECK (limit_bytes > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cipher_objects (
  id uuid PRIMARY KEY,
  owner_user_id uuid NOT NULL REFERENCES app_users(id),
  vault_id uuid NOT NULL REFERENCES vaults(id),
  storage_key text NOT NULL UNIQUE,
  bytes bigint NOT NULL CHECK (bytes > 0 AND bytes <= 26214400),
  sha256 char(64) NOT NULL,
  status text NOT NULL CHECK (status IN ('staging', 'committed', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  committed_at timestamptz
);
CREATE INDEX cipher_objects_owner_idx ON cipher_objects(owner_user_id, id);
CREATE INDEX cipher_objects_staging_idx ON cipher_objects(status, created_at);

CREATE TABLE object_locks (
  object_id uuid PRIMARY KEY,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE quota_reservations (
  object_id uuid PRIMARY KEY REFERENCES cipher_objects(id),
  user_id uuid NOT NULL REFERENCES app_users(id),
  bytes bigint NOT NULL CHECK (bytes > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > created_at)
);
CREATE INDEX quota_reservations_expiry_idx ON quota_reservations(expires_at);

CREATE TABLE vault_sequences (
  vault_id uuid PRIMARY KEY REFERENCES vaults(id),
  next_sequence bigint NOT NULL DEFAULT 0 CHECK (next_sequence >= 0)
);

CREATE TABLE records (
  id uuid PRIMARY KEY,
  owner_user_id uuid NOT NULL REFERENCES app_users(id),
  vault_id uuid NOT NULL REFERENCES vaults(id),
  current_revision_id uuid,
  current_sequence bigint,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX records_owner_idx ON records(owner_user_id, id);

CREATE TABLE record_locks (
  record_id uuid PRIMARY KEY,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE record_revisions (
  revision_id uuid PRIMARY KEY,
  record_id uuid NOT NULL REFERENCES records(id),
  vault_id uuid NOT NULL REFERENCES vaults(id),
  parent_revision_id uuid,
  object_id uuid NOT NULL REFERENCES cipher_objects(id),
  deleted boolean NOT NULL DEFAULT false,
  sequence bigint NOT NULL CHECK (sequence > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (vault_id, sequence)
);
CREATE INDEX record_revisions_record_idx ON record_revisions(record_id, sequence DESC);
CREATE INDEX record_revisions_vault_changes_idx ON record_revisions(vault_id, sequence);

CREATE TABLE revision_objects (
  revision_id uuid NOT NULL REFERENCES record_revisions(revision_id),
  object_id uuid NOT NULL REFERENCES cipher_objects(id),
  PRIMARY KEY (revision_id, object_id)
);

CREATE TABLE audit_events (
  id uuid PRIMARY KEY,
  actor_user_id uuid REFERENCES app_users(id),
  target_user_id uuid REFERENCES app_users(id),
  registration_request_id uuid REFERENCES registration_requests(id) ON DELETE SET NULL,
  action text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_events_created_idx ON audit_events(created_at DESC);
