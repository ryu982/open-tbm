import { armBootstrap } from "./auth.js";
import { loadBootstrapConfig } from "./config.js";
import { createPostgresDatabase } from "./db.js";
import { runMigrations } from "./migrations.js";
import { AccountCipher } from "./account-cipher.js";
import { encryptAccounts } from "./encrypt-accounts.js";

const config = loadBootstrapConfig();
if (!config.database || config.missing.length) {
  process.stderr.write(`Migration configuration is incomplete: ${config.missing.join(", ")}\n`);
  process.exitCode = 1;
} else {
  const db = await createPostgresDatabase(config.database);
  try {
    await runMigrations(db);
    await encryptAccounts(db, new AccountCipher(config));
    await armBootstrap(db, config);
  } finally {
    await db.close();
  }
}
