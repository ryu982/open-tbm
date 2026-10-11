import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { Database, Queryable } from "./db.js";

// Resolve from this module rather than process.cwd(), so the test support can
// be imported by a neighboring application package without changing CWD.
const bundledMigrationsDir = fileURLToPath(new URL("../migrations/", import.meta.url));

export async function runMigrations(db: Database, migrationsDir = bundledMigrationsDir): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  const applied = await db.query<{ filename: string }>("SELECT filename FROM schema_migrations");
  const appliedNames = new Set(applied.rows.map((row) => row.filename));
  const files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
  for (const filename of files) {
    if (appliedNames.has(filename)) continue;
    const sql = await readFile(join(migrationsDir, filename), "utf8");
    // Migrations deliberately avoid procedural bodies, so this preserves a PostgreSQL transaction while
    // also supporting PGlite's one-statement `query()` test interface.
    const statements = sql
      .split(/;\s*(?:\r?\n|$)/)
      .map((statement) => statement.trim())
      .filter(Boolean);
    await db.transaction(async (tx: Queryable) => {
      for (const statement of statements) await tx.query(statement);
      await tx.query("INSERT INTO schema_migrations(filename) VALUES ($1)", [filename]);
    });
  }
}
