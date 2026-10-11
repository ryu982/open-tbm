import { bootstrapAdmin } from "./auth.js";
import { loadBootstrapConfig } from "./config.js";
import { createPostgresDatabase } from "./db.js";
import { runMigrations } from "./migrations.js";

const registrationRequestId = process.argv[2];
const config = loadBootstrapConfig();
if (!registrationRequestId || !config.bootstrapAdminEmail || !config.database || !config.bootstrapToken || config.missing.length) {
  process.stderr.write("Usage: BOOTSTRAP_TOKEN=… npm run bootstrap:admin -- <verified-registration-request-id>\n");
  process.exitCode = 1;
} else {
  const db = await createPostgresDatabase(config.database);
  try {
    await runMigrations(db);
    const result = await bootstrapAdmin(db, config, registrationRequestId);
    // This identifier is safe operational output; never print email, OTP, or bootstrap token.
    process.stdout.write(`Bootstrap administrator created: ${result.userId}\n`);
  } finally {
    await db.close();
  }
}
