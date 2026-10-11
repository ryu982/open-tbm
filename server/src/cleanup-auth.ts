import { loadBootstrapConfig } from "./config.js";
import { createPostgresDatabase } from "./db.js";
import { cleanupExpiredAuthentication } from "./housekeeping.js";

const config = loadBootstrapConfig();
if (!config.database) {
  process.stderr.write("Authentication cleanup configuration is incomplete.\n");
  process.exitCode = 1;
} else {
  const db = await createPostgresDatabase(config.database);
  try {
    const result = await cleanupExpiredAuthentication(db);
    process.stdout.write(`Removed ${result.challenges} expired challenges and scrubbed ${result.registrations} registration requests.\n`);
  } finally {
    await db.close();
  }
}
