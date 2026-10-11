// Operator-only Cloud Run job; the API service never receives these credentials.
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { loadBootstrapConfig } from '../dist/config.js';
import { createPostgresDatabase, assertRuntimeDatabase } from '../dist/db.js';
import { runMigrations } from '../dist/migrations.js';
import { encryptAccounts } from '../dist/encrypt-accounts.js';
import { AccountCipher } from '../dist/account-cipher.js';
import { armBootstrap } from '../dist/auth.js';

const config = loadBootstrapConfig();
const password = process.env.RUNTIME_DB_PASSWORD;
if (!config.database || config.database.kind !== 'cloud-sql' || config.missing.length || !password || !config.bootstrapToken) {
  throw new Error('Complete operator, runtime password and bootstrap configuration is required.');
}
const db = await createPostgresDatabase(config.database);
try {
  await runMigrations(db);
  await encryptAccounts(db, new AccountCipher(config));
  await db.transaction(async (tx) => {
    // Keep a single PostgreSQL result for the shared query wrapper.
    const roles = await readFile(new URL('./runtime-role.sql', import.meta.url), 'utf8');
    await tx.query(`DO $tbm_setup$ BEGIN\n${roles}\nEND $tbm_setup$;`);
    const exists = await tx.query("SELECT 1 FROM pg_roles WHERE rolname = 'tbm_runtime_login'");
    const command = exists.rows.length ? 'ALTER' : 'CREATE';
    const sql = await tx.query(`SELECT format('${command} ROLE tbm_runtime_login LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD %L', $1::text) AS sql`, [password]);
    await tx.query(sql.rows[0].sql);
    await tx.query('GRANT tbm_api TO tbm_runtime_login');
    await tx.query('REVOKE ALL ON DATABASE tbm FROM PUBLIC');
    await tx.query('GRANT CONNECT ON DATABASE tbm TO tbm_api');
  });
  await armBootstrap(db, { ...config, bootstrapTokenHash: createHash('sha256').update(config.bootstrapToken).digest() });
  const runtime = await createPostgresDatabase({ ...config.database, user: 'tbm_runtime_login', password });
  try {
    await assertRuntimeDatabase(runtime);
    const result = await runtime.query('SELECT count(*)::int AS count FROM records');
    if (result.rows[0].count !== 0) throw new Error('Unscoped runtime access exposed records.');
    console.log('Migrations, encrypted account constraints, restricted runtime role and forced RLS verified.');
  } finally {
    await runtime.close();
  }
} finally {
  await db.close();
}
