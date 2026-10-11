-- Run as migration owner after runtime-role.sql. Grant ONLY the worker group to
-- a separate job login; never grant it to the API login.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tbm_mail_worker') THEN
    CREATE ROLE tbm_mail_worker NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END $$;
REVOKE tbm_api FROM tbm_mail_worker;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM tbm_mail_worker;
GRANT USAGE ON SCHEMA public TO tbm_mail_worker;
-- The job cannot create login sessions, change account status/roles, write
-- records, or insert/modify signatures. UPDATE(id) is only for owner row locks.
GRANT SELECT (id,status,role), UPDATE (id) ON app_users TO tbm_mail_worker;
GRANT SELECT, INSERT, UPDATE ON auth_rate_limits, tbm_delivery_attempts TO tbm_mail_worker;
GRANT SELECT (id,active,owner_user_id) ON workplace_employees TO tbm_mail_worker;
GRANT SELECT (id,batch_id,employee_id,cancelled_at,expires_at,owner_user_id) ON tbm_signature_requests TO tbm_mail_worker;
GRANT SELECT (id,vault_id,record_id,revision_id,owner_user_id) ON tbm_signature_batches TO tbm_mail_worker;
GRANT SELECT (id,vault_id,owner_user_id,deleted,current_revision_id) ON records TO tbm_mail_worker;
GRANT SELECT (request_id,owner_user_id) ON tbm_signature_receipts TO tbm_mail_worker;
DROP POLICY IF EXISTS dispatch_signature_queue ON tbm_delivery_attempts;
CREATE POLICY dispatch_signature_queue ON tbm_delivery_attempts TO tbm_mail_worker USING (true);
DROP POLICY IF EXISTS dispatch_signature_requests ON tbm_signature_requests;
CREATE POLICY dispatch_signature_requests ON tbm_signature_requests FOR SELECT TO tbm_mail_worker USING (true);
