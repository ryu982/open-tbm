// Run with the actual restricted runtime credentials. All test rows roll back.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadBootstrapConfig } from './dist/config.js';
import { createPostgresDatabase, assertRuntimeDatabase } from './dist/db.js';
import { AccountCipher } from './dist/account-cipher.js';

const config = loadBootstrapConfig();
if (!config.database || config.missing.length) throw new Error('Database and account encryption configuration required.');
const db = await createPostgresDatabase(config.database);
const cipher = new AccountCipher(config);
const users = Array.from({length: 3}, () => ({id: randomUUID(), vault: randomUUID(), workplace: randomUUID(), record: randomUUID(), object: randomUUID(), revision: randomUUID()}));
const tables = ['records', 'cipher_objects', 'record_revisions', 'revision_objects', 'vault_key_bundles'];
const rollback = new Error('Intentional verification rollback');
try {
  await assertRuntimeDatabase(db);
  try {
    await db.transaction(async tx => {
      const scope = async user => tx.query("SELECT set_config('tbm.user_id',$1,true), set_config('tbm.vault_id',$2,true)", [user?.id ?? '', user?.vault ?? '']);
      const denied = async (sql, values, code) => {
        await tx.query('SAVEPOINT rejection');
        await assert.rejects(() => tx.query(sql, values), error => error.code === code);
        await tx.query('ROLLBACK TO SAVEPOINT rejection');
        await tx.query('RELEASE SAVEPOINT rejection');
      };
      for (const [index, user] of users.entries()) {
        const email = `${user.id}@verification.invalid`;
        await tx.query('INSERT INTO workplaces(id,join_code,name) VALUES($1,$2,$3)', [user.workplace, randomUUID(), cipher.seal('Verification', `workplace:${user.workplace}:name`)]);
        await tx.query("INSERT INTO app_users(id,email,normalized_email,role,status,workplace_id) VALUES($1,$2,$3,$4,'active',$5)", [user.id, cipher.seal(email, `user:${user.id}:email`), cipher.lookup(email), index === 2 ? 'admin' : 'user', user.workplace]);
        await tx.query('INSERT INTO vaults(id,owner_user_id) VALUES($1,$2)', [user.vault, user.id]);
        if (index === 2) continue;
        await scope(user);
        await tx.query("INSERT INTO cipher_objects(id,owner_user_id,vault_id,storage_key,bytes,sha256,status) VALUES($1,$2,$3,$4,1,$5,'committed')", [user.object, user.id, user.vault, `verification/${user.object}`, '0'.repeat(64)]);
        await tx.query('INSERT INTO records(id,owner_user_id,vault_id) VALUES($1,$2,$3)', [user.record, user.id, user.vault]);
        await tx.query('INSERT INTO record_revisions(revision_id,record_id,vault_id,object_id,sequence) VALUES($1,$2,$3,$4,1)', [user.revision, user.record, user.vault, user.object]);
        await tx.query('INSERT INTO revision_objects(revision_id,object_id) VALUES($1,$2)', [user.revision, user.object]);
        await tx.query("INSERT INTO vault_key_bundles(vault_id,version,bundle,managed_recovery) VALUES($1,1,'{}',$2)", [user.vault, cipher.seal('synthetic managed key', `vault_key_bundles:${user.vault}:managed_recovery`)]);
      }
      for (const user of users.slice(0,2)) {
        await scope(user);
        for (const table of tables) assert.equal((await tx.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, 1);
        assert.equal((await tx.query('SELECT id FROM records')).rows[0].id, user.record);
        const encrypted = (await tx.query('SELECT managed_recovery FROM vault_key_bundles')).rows[0].managed_recovery;
        assert.equal(cipher.open(encrypted, `vault_key_bundles:${user.vault}:managed_recovery`), 'synthetic managed key');
        await denied('UPDATE vault_key_bundles SET managed_recovery=$1 WHERE vault_id=$2', ['plaintext key', user.vault], '23514');
      }
      await denied('INSERT INTO records(id,owner_user_id,vault_id) VALUES($1,$2,$3)', [randomUUID(), users[0].id, users[0].vault], '42501');
      await denied('SELECT * FROM bootstrap_state', [], '42501');
      await denied('DELETE FROM audit_events', [], '42501');
      const duplicate = randomUUID();
      await denied("INSERT INTO app_users(id,email,normalized_email,role,status,workplace_id) VALUES($1,$2,$3,'user','active',$4)", [duplicate, cipher.seal('duplicate@verification.invalid', `user:${duplicate}:email`), cipher.lookup('duplicate@verification.invalid'), users[0].workplace], '23505');
      await denied('UPDATE app_users SET email=$1 WHERE id=$2', ['plaintext@verification.invalid', users[0].id], '23514');
      for (const user of [users[2], undefined]) {
        await scope(user);
        for (const table of tables) assert.equal((await tx.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, 0);
      }
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
  assert.equal((await db.query('SELECT count(*)::int AS n FROM app_users WHERE id = ANY($1::uuid[])', [users.map(u=>u.id)])).rows[0].n, 0);
  console.log(JSON.stringify({forcedRlsTables: 5, validatedAccountConstraints: 9, managedKeyConstraint: 'validated', managedKeyEncryption: 'verified', plaintextManagedKeyWrite: 'blocked', crossWorkplaceRead: 'blocked', crossWorkplaceWrite: 'blocked', adminRecordAndKeyRead: 'blocked', unscopedRead: 'blocked', duplicateWorkplaceAccount: 'blocked', plaintextAccountWrite: 'blocked', bootstrapRead: 'blocked', auditDelete: 'blocked', testRowsRetained: 0}));
} finally {
  await db.close();
}
