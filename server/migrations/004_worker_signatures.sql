ALTER TABLE app_users ADD CONSTRAINT users_workplace_pair UNIQUE (id, workplace_id);
ALTER TABLE record_revisions ADD CONSTRAINT signature_revision_pair UNIQUE (revision_id, record_id, vault_id);

CREATE TABLE workplace_employees (
  id uuid PRIMARY KEY,
  owner_user_id uuid NOT NULL,
  workplace_id uuid NOT NULL,
  name text NOT NULL CHECK (name LIKE 'acct1.%'),
  email text NOT NULL CHECK (email LIKE 'acct1.%'),
  email_lookup text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (owner_user_id, workplace_id) REFERENCES app_users(id, workplace_id),
  UNIQUE (id, owner_user_id, workplace_id)
);
CREATE UNIQUE INDEX employees_active_email ON workplace_employees(workplace_id, email_lookup) WHERE active;

CREATE TABLE tbm_signature_batches (
  id uuid PRIMARY KEY,
  owner_user_id uuid NOT NULL,
  workplace_id uuid NOT NULL,
  vault_id uuid NOT NULL,
  record_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  snapshot text NOT NULL CHECK (snapshot LIKE 'acct1.%'),
  snapshot_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (owner_user_id, workplace_id) REFERENCES app_users(id, workplace_id),
  FOREIGN KEY (vault_id, owner_user_id) REFERENCES vaults(id, owner_user_id),
  FOREIGN KEY (revision_id, record_id, vault_id) REFERENCES record_revisions(revision_id, record_id, vault_id),
  UNIQUE (owner_user_id, revision_id),
  UNIQUE (id, owner_user_id, workplace_id)
);

CREATE TABLE tbm_signature_requests (
  id uuid PRIMARY KEY,
  owner_user_id uuid NOT NULL,
  workplace_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  recipient text NOT NULL CHECK (recipient LIKE 'acct1.%'),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  viewed_at timestamptz,
  cancelled_at timestamptz,
  generation integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (batch_id, owner_user_id, workplace_id) REFERENCES tbm_signature_batches(id, owner_user_id, workplace_id),
  FOREIGN KEY (employee_id, owner_user_id, workplace_id) REFERENCES workplace_employees(id, owner_user_id, workplace_id),
  UNIQUE (id, owner_user_id),
  UNIQUE (batch_id, employee_id, generation)
);

CREATE TABLE tbm_signature_receipts (
  request_id uuid PRIMARY KEY,
  owner_user_id uuid NOT NULL,
  evidence text NOT NULL CHECK (evidence LIKE 'acct1.%'),
  signature_hash text NOT NULL,
  snapshot_hash text NOT NULL,
  statement_version text NOT NULL,
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (request_id, owner_user_id) REFERENCES tbm_signature_requests(id, owner_user_id)
);

CREATE TABLE tbm_delivery_attempts (
  id uuid PRIMARY KEY,
  request_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  action_id uuid NOT NULL,
  payload text CHECK (payload LIKE 'acct1.%'),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','processing','sent','failed','unknown','cancelled')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  sent_at timestamptz,
  message_id text,
  error_code text,
  retry_number integer NOT NULL DEFAULT 0 CHECK (retry_number BETWEEN 0 AND 2),
  available_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (request_id, owner_user_id) REFERENCES tbm_signature_requests(id, owner_user_id),
  UNIQUE (request_id, action_id)
);
CREATE INDEX signature_dispatch_queue ON tbm_delivery_attempts(state, available_at, requested_at);
CREATE INDEX signature_deliveries_owner_recent ON tbm_delivery_attempts(owner_user_id, requested_at);
CREATE INDEX signature_deliveries_started ON tbm_delivery_attempts(started_at) WHERE started_at IS NOT NULL;
CREATE INDEX signature_batches_owner_record ON tbm_signature_batches(owner_user_id, record_id, created_at);
CREATE INDEX signature_requests_owner_employee ON tbm_signature_requests(owner_user_id, employee_id);
CREATE INDEX signature_employees_owner ON workplace_employees(owner_user_id, created_at);

ALTER TABLE workplace_employees ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplace_employees FORCE ROW LEVEL SECURITY;
CREATE POLICY signature_employees_owner ON workplace_employees USING (owner_user_id::text = current_setting('tbm.user_id', true));
ALTER TABLE tbm_signature_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE tbm_signature_batches FORCE ROW LEVEL SECURITY;
CREATE POLICY signature_batches_owner ON tbm_signature_batches USING (owner_user_id::text = current_setting('tbm.user_id', true));
ALTER TABLE tbm_signature_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE tbm_signature_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY signature_requests_owner ON tbm_signature_requests USING (owner_user_id::text = current_setting('tbm.user_id', true));
CREATE POLICY signature_requests_capability ON tbm_signature_requests FOR SELECT USING (token_hash = current_setting('tbm.signature_token', true));
ALTER TABLE tbm_signature_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE tbm_signature_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY signature_receipts_owner ON tbm_signature_receipts USING (owner_user_id::text = current_setting('tbm.user_id', true));
ALTER TABLE tbm_delivery_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE tbm_delivery_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY signature_deliveries_owner ON tbm_delivery_attempts USING (owner_user_id::text = current_setting('tbm.user_id', true));
-- Only the separately provisioned job role receives this additional policy.
-- The API role is never a member of tbm_mail_worker.
