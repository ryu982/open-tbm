// Run only as the migration owner. Default mode is read-only preflight.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const baseFiles = ['001_initial.sql', '002_workplaces_and_isolation.sql', '003_managed_vault_access.sql'];
const primaryKeys = { app_users: 'id', workplaces: 'id', auth_challenges: 'id', auth_sessions: 'id', bootstrap_state: 'singleton', vaults: 'id', vault_key_bundles: 'vault_id', records: 'id', record_revisions: 'revision_id', cipher_objects: 'id' };
const protectedTables = Object.keys(primaryKeys);
export async function inspectUpgrade(db) {
  const history = (await db.query('SELECT filename FROM schema_migrations ORDER BY filename')).rows.map(row => row.filename);
  assert(baseFiles.every(file => history.includes(file)), 'Existing migrations 001–003 must be applied.');
  assert(history.every(file => [...baseFiles, '004_worker_signatures.sql'].includes(file)), 'Unexpected schema history; review before upgrading.');
  const counts = {};
  for (const table of protectedTables) counts[table] = Number((await db.query(`SELECT count(*) AS count FROM ${table}`)).rows[0].count);
  const sizes = (await db.query("SELECT relname,pg_total_relation_size(oid)::text AS bytes FROM pg_class WHERE oid IN ('app_users'::regclass,'record_revisions'::regclass)")).rows;
  return { history, counts, sizes };
}

export async function applySignatureUpgrade(db, workerPassword, migrate = async db => (await import('../dist/migrations.js')).runMigrations(db)) {
  assert(typeof workerPassword === 'string' && workerPassword.length >= 32, 'A dedicated worker password of at least 32 characters is required.');
  return db.transaction(async tx => {
    // All comparisons see one snapshot, even if existing users continue using the app.
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await tx.query("SET LOCAL lock_timeout='5s'");
    await tx.query("SET LOCAL statement_timeout='60s'");
    const lock = await tx.query('SELECT pg_try_advisory_xact_lock(20260929,4) AS acquired');
    assert(lock.rows[0].acquired, 'Another signature migration is running.');
    const before = await inspectUpgrade(tx);
    const samples = {};
    for (const table of protectedTables) samples[table] = (await tx.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY ${primaryKeys[table]} LIMIT 20`)).rows;
    // Reuse the file runner within this single outer transaction, including grants.
    await migrate({ query: tx.query.bind(tx), transaction: fn => fn(tx), close: async () => {} });
    for (const filename of ['runtime-role.sql', 'mail-worker-role.sql']) {
      const sql = await readFile(new URL(filename, import.meta.url), 'utf8');
      await tx.query(`DO $tbm_upgrade$ BEGIN\n${sql}\nEND $tbm_upgrade$;`);
    }
    const exists = await tx.query("SELECT 1 FROM pg_roles WHERE rolname='tbm_mail_worker_login'");
    const command = exists.rowCount ? 'ALTER' : 'CREATE';
    const roleSql = await tx.query(`SELECT format('${command} ROLE tbm_mail_worker_login LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD %L', $1::text) AS sql`, [workerPassword]);
    await tx.query(roleSql.rows[0].sql);
    await tx.query('REVOKE tbm_api FROM tbm_mail_worker_login');
    await tx.query('GRANT tbm_mail_worker TO tbm_mail_worker_login');
    const connectSql = await tx.query("SELECT format('GRANT CONNECT ON DATABASE %I TO tbm_mail_worker',current_database()) AS sql");
    await tx.query(connectSql.rows[0].sql);
    const after = await inspectUpgrade(tx);
    assert.deepEqual(after.counts, before.counts, 'Existing row counts changed during migration.');
    for (const table of protectedTables) assert.deepEqual((await tx.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY ${primaryKeys[table]} LIMIT 20`)).rows, samples[table], `Existing ${table} sample changed.`);
    return { before, after, preserved: true };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { loadBootstrapConfig } = await import('../dist/config.js');
  const { createPostgresDatabase, assertRuntimeDatabase } = await import('../dist/db.js');
  const config = loadBootstrapConfig();
  assert(config.database && config.missing.length === 0, 'Complete migration-owner configuration is required.');
  const db = await createPostgresDatabase(config.database);
  try {
    const apply = process.env.TBM_SIGNATURE_UPGRADE_MODE === 'apply';
    const report = apply ? await applySignatureUpgrade(db, process.env.WORKER_DB_PASSWORD) : await inspectUpgrade(db);
    console.log(JSON.stringify({ mode: apply ? 'apply' : 'preflight', ...report }));
    if (apply) {
      const worker = await createPostgresDatabase({ ...config.database, user: 'tbm_mail_worker_login', password: process.env.WORKER_DB_PASSWORD });
      try { await assertRuntimeDatabase(worker, true); console.log('Dedicated worker login verified.'); }
      finally { await worker.close(); }
    }
  } finally { await db.close(); }
}
