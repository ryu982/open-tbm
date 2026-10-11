import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PGlite } from "@electric-sql/pglite";
import { PGliteDatabase } from "./support.js";
import { runMigrations } from "../src/migrations.js";

const signatureTables = ["workplace_employees", "tbm_signature_batches", "tbm_signature_requests", "tbm_signature_receipts", "tbm_delivery_attempts"];

async function olderDatabase() {
  const directory = await mkdtemp(join(tmpdir(), "tbm-schema-upgrade-"));
  const db = new PGliteDatabase(new PGlite("memory://"));
  for (const name of ["001_initial.sql", "002_workplaces_and_isolation.sql", "003_managed_vault_access.sql"]) {
    await writeFile(join(directory, name), await readFile(new URL(`../migrations/${name}`, import.meta.url)));
  }
  await runMigrations(db, directory);
  return { db, directory, close: async () => { await db.close(); await rm(directory, { recursive: true, force: true }); } };
}

test("004 preserves existing accounts, pending OTPs and records, and can be rerun", async () => {
  const system = await olderDatabase();
  const { db } = system;
  try {
    const user = randomUUID(), workplace = randomUUID(), vault = randomUUID(), record = randomUUID(), object = randomUUID(), revision = randomUUID();
    await db.query("INSERT INTO workplaces(id, join_code, name) VALUES ($1, 'upgrade-test', 'acct1.preserved-workplace')", [workplace]);
    await db.query("INSERT INTO app_users(id,email,normalized_email,role,status,workplace_id) VALUES ($1,'acct1.preserved-user',$2,'user','active',$3)", [user, "a".repeat(43), workplace]);
    await db.query("INSERT INTO auth_challenges(id,email,normalized_email,email_hash,purpose,expires_at,resend_after) VALUES ($1,'acct1.pending-otp',$2,'hash','login',now()+interval '5 minutes',now()+interval '1 minute')", [randomUUID(), "a".repeat(43)]);
    await db.query("INSERT INTO vaults(id,owner_user_id) VALUES ($1,$2)", [vault, user]);
    await db.query("INSERT INTO records(id,owner_user_id,vault_id) VALUES ($1,$2,$3)", [record, user, vault]);
    await db.query("INSERT INTO cipher_objects(id,owner_user_id,vault_id,storage_key,bytes,sha256,status) VALUES ($1,$2,$3,'existing-photo',100,$4,'committed')", [object, user, vault, "b".repeat(64)]);
    await db.query("INSERT INTO record_revisions(revision_id,record_id,vault_id,object_id,sequence) VALUES ($1,$2,$3,$4,1)", [revision, record, vault, object]);
    const preserved = ["app_users", "workplaces", "auth_challenges", "bootstrap_state", "vaults", "records", "record_revisions", "cipher_objects"];
    const before = await Promise.all(preserved.map(table => db.query(`SELECT * FROM ${table}`)));
    await runMigrations(db);
    const applied = await db.query("SELECT * FROM schema_migrations ORDER BY filename");
    assert.equal(applied.rowCount, 4);
    await runMigrations(db);
    assert.deepEqual(await db.query("SELECT * FROM schema_migrations ORDER BY filename"), applied);
    for (let i = 0; i < preserved.length; i++) {
      assert.deepEqual(await db.query(`SELECT * FROM ${preserved[i]}`), before[i], `${preserved[i]} must remain unchanged`);
    }
    for (const table of signatureTables) {
      assert.equal((await db.query(`SELECT * FROM ${table}`)).rowCount, 0);
      const flags = await db.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname=$1", [table]);
      assert.deepEqual(flags.rows, [{ relrowsecurity: true, relforcerowsecurity: true }]);
    }
  } finally { await system.close(); }
});

test("an error in 004 rolls back its tables, constraints and migration history", async () => {
  const system = await olderDatabase();
  try {
    const sql = await readFile(new URL("../migrations/004_worker_signatures.sql", import.meta.url), "utf8");
    await writeFile(join(system.directory, "004_worker_signatures.sql"), `${sql}\nSELECT missing_column_for_rollback_test;\n`);
    await assert.rejects(runMigrations(system.db, system.directory), /missing_column_for_rollback_test/);
    assert.equal((await system.db.query("SELECT * FROM schema_migrations")).rowCount, 3);
    for (const table of signatureTables) {
      assert.equal((await system.db.query("SELECT to_regclass($1) AS relation", [table])).rows[0]?.relation, null);
    }
    assert.equal((await system.db.query("SELECT conname FROM pg_constraint WHERE conname IN ('users_workplace_pair','signature_revision_pair')")).rowCount, 0);
    await runMigrations(system.db);
    assert.equal((await system.db.query("SELECT * FROM schema_migrations")).rowCount, 4);
  } finally { await system.close(); }
});
