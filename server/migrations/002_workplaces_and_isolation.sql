CREATE TABLE workplaces (
  id uuid PRIMARY KEY,
  join_code text NOT NULL UNIQUE,
  name text NOT NULL CHECK (name LIKE 'acct1.%'),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE app_users ADD COLUMN workplace_id uuid REFERENCES workplaces(id);
ALTER TABLE registration_requests ADD COLUMN workplace_id uuid REFERENCES workplaces(id);
-- One shared login/vault per workplace, including suspended accounts.
CREATE UNIQUE INDEX one_account_per_workplace ON app_users(workplace_id) WHERE workplace_id IS NOT NULL;
CREATE INDEX app_users_workplace_idx ON app_users(workplace_id, status);
CREATE INDEX registration_workplace_idx ON registration_requests(workplace_id, status, created_at);

ALTER TABLE app_users ADD CONSTRAINT app_users_email_encrypted CHECK (email LIKE 'acct1.%') NOT VALID;
ALTER TABLE app_users ADD CONSTRAINT app_users_lookup_private CHECK (normalized_email ~ '^[A-Za-z0-9_-]{43}$') NOT VALID;
ALTER TABLE registration_requests ADD CONSTRAINT registration_email_encrypted CHECK (email LIKE 'acct1.%' OR email = 'expired:' || id::text) NOT VALID;
ALTER TABLE registration_requests ADD CONSTRAINT registration_lookup_private CHECK (normalized_email ~ '^[A-Za-z0-9_-]{43}$' OR normalized_email = 'expired:' || id::text) NOT VALID;
ALTER TABLE registration_requests ADD CONSTRAINT registration_name_encrypted CHECK (name IS NULL OR name LIKE 'acct1.%') NOT VALID;
ALTER TABLE registration_requests ADD CONSTRAINT registration_organization_encrypted CHECK (organization IS NULL OR organization LIKE 'acct1.%') NOT VALID;
ALTER TABLE auth_challenges ADD CONSTRAINT challenge_email_encrypted CHECK (email LIKE 'acct1.%') NOT VALID;
ALTER TABLE auth_challenges ADD CONSTRAINT challenge_lookup_private CHECK (normalized_email ~ '^[A-Za-z0-9_-]{43}$') NOT VALID;
ALTER TABLE auth_challenges ADD CONSTRAINT challenge_metadata_empty CHECK (request_metadata = '{}'::jsonb) NOT VALID;

ALTER TABLE vaults ADD CONSTRAINT vaults_owner_pair UNIQUE (id, owner_user_id);
ALTER TABLE cipher_objects ADD CONSTRAINT objects_vault_owner FOREIGN KEY (vault_id, owner_user_id) REFERENCES vaults(id, owner_user_id);
ALTER TABLE records ADD CONSTRAINT records_vault_owner FOREIGN KEY (vault_id, owner_user_id) REFERENCES vaults(id, owner_user_id);
ALTER TABLE records ADD CONSTRAINT records_vault_pair UNIQUE (id, vault_id);
ALTER TABLE cipher_objects ADD CONSTRAINT objects_vault_pair UNIQUE (id, vault_id);
ALTER TABLE record_revisions ADD CONSTRAINT revisions_record_vault FOREIGN KEY (record_id, vault_id) REFERENCES records(id, vault_id);
ALTER TABLE record_revisions ADD CONSTRAINT revisions_object_vault FOREIGN KEY (object_id, vault_id) REFERENCES cipher_objects(id, vault_id);

ALTER TABLE cipher_objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE cipher_objects FORCE ROW LEVEL SECURITY;
CREATE POLICY own_objects ON cipher_objects USING (
  owner_user_id::text = current_setting('tbm.user_id', true)
  AND vault_id::text = current_setting('tbm.vault_id', true)
);

ALTER TABLE records ENABLE ROW LEVEL SECURITY;
ALTER TABLE records FORCE ROW LEVEL SECURITY;
CREATE POLICY own_records ON records USING (
  owner_user_id::text = current_setting('tbm.user_id', true)
  AND vault_id::text = current_setting('tbm.vault_id', true)
);

ALTER TABLE record_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE record_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY own_revisions ON record_revisions USING (
  vault_id::text = current_setting('tbm.vault_id', true)
  AND EXISTS (SELECT 1 FROM records WHERE records.id = record_id)
);

ALTER TABLE revision_objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE revision_objects FORCE ROW LEVEL SECURITY;
CREATE POLICY own_revision_objects ON revision_objects USING (
  EXISTS (SELECT 1 FROM record_revisions r WHERE r.revision_id = revision_objects.revision_id)
  AND EXISTS (SELECT 1 FROM cipher_objects o WHERE o.id = object_id)
);

ALTER TABLE vault_key_bundles ENABLE ROW LEVEL SECURITY;
ALTER TABLE vault_key_bundles FORCE ROW LEVEL SECURITY;
CREATE POLICY own_key_bundles ON vault_key_bundles USING (
  vault_id::text = current_setting('tbm.vault_id', true)
  AND EXISTS (SELECT 1 FROM vaults v WHERE v.id = vault_id AND v.owner_user_id::text = current_setting('tbm.user_id', true))
);
