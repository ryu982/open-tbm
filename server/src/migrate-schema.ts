import { loadBootstrapConfig } from "./config.js";
import { createPostgresDatabase } from "./db.js";
import { runMigrations } from "./migrations.js";

// Incremental schema changes only. Initial setup and key rotation use migrate.ts.
// Reuse the operator configuration without re-encrypting accounts, clearing OTPs,
// or arming the administrator bootstrap token.
const config = loadBootstrapConfig();
if (!config.database || config.missing.length) {
  process.stderr.write(`Schema migration configuration is incomplete: ${config.missing.join(", ")}\n`);
  process.exitCode = 1;
} else {
  const db = await createPostgresDatabase(config.database);
  try {
    await runMigrations(db);
    process.stdout.write("Schema migrations completed.\n");
  } finally {
    await db.close();
  }
}
