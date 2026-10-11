import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { AccountCipher } from '../dist/account-cipher.js';
import { normalizeEmail, newOpaqueToken, hmacBase64url } from '../dist/crypto.js';
import { loadConfig } from '../dist/config.js';
import { createPostgresDatabase, assertRuntimeDatabase } from '../dist/db.js';

// IAM-authorized operator job. It never fabricates an application session or sends mail.
export async function importWorkplaceAccounts(db, config, input, { apply = false, runId = randomUUID() } = {}) {
  const cipher = new AccountCipher(config);
  const emails = new Set(), names = new Set();
  if (!Array.isArray(input) || input.length === 0 || input.length > 500) throw new Error('Expected 1-500 source rows.');
  const rows = input.map(row => {
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    const email = typeof row.email === 'string' ? normalizeEmail(row.email) : null;
    if (!name || name.length > 160 || !email || !Number.isSafeInteger(row.row) || row.row < 2) throw new Error('Invalid source row.');
    if (email === config.bootstrapAdminEmail || emails.has(email) || names.has(name)) throw new Error('Duplicate or reserved source row.');
    emails.add(email); names.add(name);
    return { name, email, row: row.row, lookup: cipher.lookup(email) };
  }).sort((a, b) => a.email.localeCompare(b.email));
  return db.transaction(async tx => {
    const admin = await tx.query(
      `SELECT id FROM app_users WHERE normalized_email = $1 AND role = 'admin' AND status = 'active'${apply ? ' FOR UPDATE' : ''}`,
      [cipher.lookup(config.bootstrapAdminEmail)]);
    if (admin.rowCount !== 1) throw new Error('Active configured operator account is required.');
    if (apply) {
      for (const row of rows) {
        await tx.query('INSERT INTO auth_subject_locks(subject_hash) VALUES ($1) ON CONFLICT (subject_hash) DO UPDATE SET updated_at = now()',
          [hmacBase64url(config.otpHmacSecret, `email:${row.email}`)]);
      }
    }
    const sites = await tx.query('SELECT id, name FROM workplaces');
    const workplaces = sites.rows.map(site => ({ id: site.id, name: cipher.open(site.name, `workplaces:${site.id}:name`) }));
    const users = (await tx.query('SELECT id, normalized_email, workplace_id, role, status FROM app_users')).rows;
    const plans = [];
    for (const row of rows) {
      const existing = users.find(user => user.normalized_email === row.lookup);
      const matchingSites = workplaces.filter(site => site.name === row.name);
      const request = (await tx.query('SELECT id, workplace_id FROM registration_requests WHERE normalized_email = $1' + (apply ? ' FOR UPDATE' : ''), [row.lookup])).rows[0];
      if (existing) {
        const site = workplaces.find(site => site.id === existing.workplace_id);
        plans.push({ ...row, status: existing.role === 'user' && existing.status === 'active' && site?.name === row.name ? 'existing' : 'conflict',
          reason: 'existing_account', userId: existing.id, workplaceId: existing.workplace_id });
      } else if (matchingSites.length > 1 || (matchingSites[0] && users.some(user => user.workplace_id === matchingSites[0].id))) {
        plans.push({ ...row, status: 'conflict', reason: 'workplace_occupied_or_ambiguous' });
      } else if (request?.workplace_id && request.workplace_id !== matchingSites[0]?.id) {
        plans.push({ ...row, status: 'conflict', reason: 'registration_workplace_mismatch' });
      } else {
        plans.push({ ...row, status: 'create', workplaceId: matchingSites[0]?.id, registrationId: request?.id });
      }
    }
    const summary = () => plans.map(({ row, status, reason, workplaceId, userId }) => ({ row, status, ...(reason ? { reason } : {}), ...(workplaceId ? { workplaceId } : {}), ...(userId ? { userId } : {}) })).sort((a, b) => a.row - b.row);
    if (!apply) return summary();
    if (plans.some(plan => plan.status === 'conflict')) throw new Error('Import conflicts exist; no accounts were changed.');
    for (const plan of plans) {
      if (plan.status === 'existing') continue;
      const workplaceId = plan.workplaceId ?? randomUUID();
      if (!plan.workplaceId) {
        await tx.query('INSERT INTO workplaces(id, name, join_code) VALUES ($1, $2, $3)',
          [workplaceId, cipher.seal(plan.name, `workplaces:${workplaceId}:name`), newOpaqueToken()]);
      }
      const userId = randomUUID(), vaultId = randomUUID();
      await tx.query("INSERT INTO app_users(id, email, normalized_email, role, status, workplace_id) VALUES ($1, $2, $3, 'user', 'active', $4)",
        [userId, cipher.seal(plan.email, `app_users:${userId}:email`), plan.lookup, workplaceId]);
      await tx.query('INSERT INTO vaults(id, owner_user_id) VALUES ($1, $2)', [vaultId, userId]);
      await tx.query('INSERT INTO user_quotas(user_id, limit_bytes) VALUES ($1, $2)', [userId, config.defaultQuotaBytes.toString()]);
      await tx.query('INSERT INTO vault_sequences(vault_id) VALUES ($1)', [vaultId]);
      if (plan.registrationId) {
        await tx.query("UPDATE registration_requests SET status = 'approved', decided_at = now(), decided_by_user_id = $2, workplace_id = $3, version = version + 1, updated_at = now() WHERE id = $1",
          [plan.registrationId, admin.rows[0].id, workplaceId]);
        await tx.query("UPDATE auth_challenges SET invalidated_at = now(), code_hmac = NULL WHERE normalized_email = $1 AND purpose = 'registration' AND consumed_at IS NULL", [plan.lookup]);
      }
      await tx.query("INSERT INTO audit_events(id, actor_user_id, target_user_id, registration_request_id, action, details) VALUES ($1, $2, $3, $4, 'workplace_account_imported', $5::jsonb)",
        [randomUUID(), admin.rows[0].id, userId, plan.registrationId ?? null, JSON.stringify({ workplaceId, sourceRow: plan.row, runId })]);
      plan.status = 'created'; plan.workplaceId = workplaceId; plan.userId = userId;
    }
    // Verify all rows are complete before committing the batch.
    for (const plan of plans) {
      const verified = await tx.query(`SELECT u.id FROM app_users u JOIN workplaces w ON w.id = u.workplace_id
        JOIN vaults v ON v.owner_user_id = u.id JOIN user_quotas q ON q.user_id = u.id
        JOIN vault_sequences s ON s.vault_id = v.id
        WHERE u.id = $1 AND u.normalized_email = $2 AND u.workplace_id = $3 AND u.role = 'user' AND u.status = 'active'`,
        [plan.userId, plan.lookup, plan.workplaceId]);
      if (verified.rowCount !== 1) throw new Error('Account verification failed; import rolled back.');
    }
    return summary();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let db;
  try {
    const config = loadConfig();
    if (config.missing.length || !config.database) throw new Error('Incomplete runtime configuration.');
    db = await createPostgresDatabase(config.database);
    await assertRuntimeDatabase(db);
    const results = await importWorkplaceAccounts(db, config, JSON.parse(process.env.IMPORT_ACCOUNTS_JSON ?? 'null'), {
      apply: process.env.IMPORT_APPLY === 'true', runId: process.env.IMPORT_RUN_ID ?? randomUUID()
    });
    console.log(JSON.stringify({ event: 'account_import_result', mode: process.env.IMPORT_APPLY === 'true' ? 'apply' : 'preview', results }));
  } catch (error) {
    // Driver errors may carry SQL parameters; log only a bounded code.
    console.error(JSON.stringify({ event: 'account_import_failed', code: error?.code ?? 'IMPORT_FAILED' }));
    process.exitCode = 1;
  } finally { await db?.close(); }
}
