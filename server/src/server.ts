import { serve } from "@hono/node-server";
import { AuthService } from "./auth.js";
import { createApp, type AppDependencies } from "./app.js";
import { createBlobStore } from "./blob-store.js";
import { isServiceConfigured, loadConfig } from "./config.js";
import { assertRuntimeDatabase, createPostgresDatabase, type Database } from "./db.js";
import { SmtpMailer } from "./mail.js";
import { ObjectService } from "./objects.js";
import { RecordService } from "./records.js";
import { VaultService } from "./vault.js";
import { AccountCipher } from "./account-cipher.js";
import { SignatureService } from './signatures.js';
import { CloudRunJobTrigger } from './dispatch-trigger.js';

const config = loadConfig();
let database: Database | undefined;
let dependencies: AppDependencies = { config };

if (isServiceConfigured(config) && config.database && config.blob && config.smtpUrl && config.smtpFrom) {
  try {
    database = await createPostgresDatabase(config.database, { requestLimits: true });
    await assertRuntimeDatabase(database);
    const auth = new AuthService(database, config, new SmtpMailer(config.smtpUrl, config.smtpFrom));
    dependencies = {
      config,
      auth,
      vaults: new VaultService(database, new AccountCipher(config)),
      objects: new ObjectService(database, createBlobStore(config.blob)),
      records: new RecordService(database),
      signatures: config.signaturesEnabled && config.appOrigin?.startsWith('https://')
        ? new SignatureService(
            database,
            new AccountCipher(config),
            config.appOrigin,
            config.signatureDispatchJob ? new CloudRunJobTrigger(config.signatureDispatchJob) : undefined
          )
        : undefined
    };
  } catch {
    dependencies = { config: { ...config, missing: [...config.missing, "runtime dependencies"] } };
  }
}

const app = createApp(dependencies);
const server = serve({ fetch: app.fetch, port: config.port });

async function shutdown(): Promise<void> {
  // Cloud Run allows 10 s after SIGTERM. Let in-flight requests finish their
  // transactions (e.g. finalize an upload) before the pool is closed.
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 8_000);
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
  });
  await database?.close();
}

process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());
