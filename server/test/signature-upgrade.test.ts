import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { createTestSystem, bootstrapInitialAdmin } from './support.js';
import { assertRuntimeDatabase, type Database, type Queryable } from '../src/db.js';

import { runMigrations } from '../src/migrations.js';

// Exercise the shipped operator routine with the source migration runner.
const { applySignatureUpgrade } = await import('../ops/upgrade-signatures.mjs');
test('operator upgrade preserves initialized data and installs isolated worker grants atomically', async () => {
  const system = await createTestSystem();
  try {
    await bootstrapInitialAdmin(system);
    // Recreate the deployed pre-004 schema while retaining initialized accounts.
    await system.db.query('DROP TABLE tbm_delivery_attempts, tbm_signature_receipts, tbm_signature_requests, tbm_signature_batches, workplace_employees CASCADE');
    await system.db.query('ALTER TABLE app_users DROP CONSTRAINT users_workplace_pair');
    await system.db.query('ALTER TABLE record_revisions DROP CONSTRAINT signature_revision_pair');
    await system.db.query("DELETE FROM schema_migrations WHERE filename='004_worker_signatures.sql'");
    const report = await applySignatureUpgrade(system.db, randomBytes(32).toString('base64url'), runMigrations);
    assert.equal(report.preserved, true);
    await assertRuntimeDatabase(system.runtimeDb);
    const transaction = <T>(fn: (tx: Queryable) => Promise<T>) => system.db.transaction(async tx => {
      await tx.query('SET LOCAL ROLE tbm_mail_worker_login');
      return fn(tx);
    });
    const worker: Database = { transaction, query: (sql, values) => transaction(tx => tx.query(sql, values)), close: async () => {} };
    await assertRuntimeDatabase(worker, true);
    await assert.rejects(worker.query('SELECT * FROM auth_sessions'), /permission denied/);
    await assert.rejects(worker.query("UPDATE app_users SET status='suspended'"), /permission denied/);
    const before = await system.db.query('SELECT * FROM auth_challenges');
    await assert.rejects(applySignatureUpgrade(system.db, 'short', runMigrations), /password/);
    assert.deepEqual(await system.db.query('SELECT * FROM auth_challenges'), before);
  } finally { await system.close(); }
});
