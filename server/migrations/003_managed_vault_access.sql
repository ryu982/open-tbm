-- OTP-only access: the per-vault recovery secret is encrypted with a
-- context-separated server key. Existing vaults remain untouched until their
-- owner unlocks and converts them. Existing FORCE RLS covers this column.
ALTER TABLE vault_key_bundles ADD COLUMN managed_recovery text
  CONSTRAINT vault_managed_recovery_encrypted CHECK (
    managed_recovery IS NULL OR
    managed_recovery ~ '^acct1\.[A-Za-z0-9_-]{1,32}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$'
  );
