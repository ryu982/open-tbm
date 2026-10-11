import { createBlobStore } from "./blob-store.js";
import { loadConfig } from "./config.js";
import { createPostgresDatabase } from "./db.js";
import { ObjectService } from "./objects.js";

const config = loadConfig();
if (!config.database || !config.blob) {
  process.stderr.write("Staging cleanup configuration is incomplete.\n");
  process.exitCode = 1;
} else {
  const db = await createPostgresDatabase(config.database);
  try {
    const cleaned = await new ObjectService(db, createBlobStore(config.blob)).cleanupStaging(new Date(Date.now() - 60 * 60 * 1000));
    process.stdout.write(`Cleaned ${cleaned} stale ciphertext uploads.\n`);
  } finally {
    await db.close();
  }
}
