-- Run as the migration owner in the dedicated TBM database after migrations.
-- Grant this NOLOGIN group to the separate DB_USER login; never grant an owner
-- or BYPASSRLS role to that login. No passwords belong in this file.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tbm_api') THEN
    CREATE ROLE tbm_api NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END $$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO tbm_api;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM tbm_api;
GRANT SELECT, INSERT, UPDATE ON
  app_users, registration_requests, auth_subject_locks, auth_challenges,
  auth_rate_limits, auth_sessions, pending_status_tokens, workplaces,
  user_quotas, object_locks, vault_sequences, records, record_locks,
  vault_key_bundles
TO tbm_api;
GRANT SELECT, INSERT ON vaults, record_revisions, revision_objects TO tbm_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON cipher_objects, quota_reservations TO tbm_api;
GRANT INSERT ON audit_events TO tbm_api;
GRANT SELECT, INSERT, UPDATE ON workplace_employees, tbm_signature_requests, tbm_delivery_attempts TO tbm_api;
GRANT SELECT, INSERT ON tbm_signature_batches, tbm_signature_receipts TO tbm_api;
-- No TRUNCATE, DDL, audit mutation, bootstrap_state or schema_migrations access.
