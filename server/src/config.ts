import { z } from "zod";
import { loadAccountEncryption, type AccountEncryptionConfig } from "./account-cipher.js";

export type DatabaseConfig =
  | { kind: "url"; connectionString: string }
  | {
      kind: "cloud-sql";
      instanceConnectionName: string;
      database: string;
      user: string;
      password: string;
      ipType: "PUBLIC" | "PRIVATE";
    };

export type BlobConfig =
  | { kind: "gcs"; bucket: string }
  | { kind: "filesystem"; root: string };

export interface AppConfig extends AccountEncryptionConfig {
  nodeEnv: "development" | "test" | "production";
  port: number;
  appOrigin?: string;
  additionalAppOrigins?: string[];
  database?: DatabaseConfig;
  blob?: BlobConfig;
  otpHmacSecret?: Buffer;
  smtpUrl?: string;
  smtpFrom?: string;
  bootstrapAdminEmail: string;
  trustedProxySecret?: string;
  requireTrustedProxy: boolean;
  cookieSecure: boolean;
  defaultQuotaBytes: bigint;
  sessionTtlSeconds: number;
  pendingStatusTtlSeconds: number;
  adminReauthTtlSeconds: number;
  registrationRequestTtlDays: number;
  missing: string[];
  signaturesEnabled?: boolean;
  signatureMailsPerMinute?: number;
  signatureMailsPerDay?: number;
  signatureDispatchJob?: string;
}

const positiveInteger = (fallback: number) =>
  z.coerce.number().int().positive().safeParse;

function required(env: NodeJS.ProcessEnv, name: string, missing: string[]): string | undefined {
  const value = env[name]?.trim();
  if (!value) {
    missing.push(name);
    return undefined;
  }
  return value;
}

function optionalPositiveInteger(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const source = env[name];
  if (!source) return fallback;
  const result = positiveInteger(fallback)(source);
  return result.success ? result.data : fallback;
}

function normalizeConfiguredEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * The browser Origin header is an origin, never a URL path.  Keeping this
 * value canonical prevents a harmless-looking path/query typo from turning
 * every browser request into a confusing CORS failure.  `app://tbm` is the
 * explicit packaged-Electron form; it has an opaque URL origin in Node but a
 * stable scheme/host pair supplied by the desktop transport.
 */
function configuredAppOrigin(
  value: string | undefined,
  nodeEnv: AppConfig["nodeEnv"],
  missing: string[],
  name = "APP_ORIGIN"
): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const rootPath = url.pathname === "/" || (url.protocol === "app:" && url.pathname === "");
    const browserProtocol = url.protocol === "https:" || (nodeEnv !== "production" && url.protocol === "http:");
    const packagedProtocol = url.protocol === "app:";
    if (
      !url.host ||
      url.hostname.includes("*") ||
      !rootPath ||
      url.search ||
      url.hash ||
      url.username ||
      url.password ||
      (!browserProtocol && !packagedProtocol)
    ) {
      throw new Error("not a permitted origin");
    }
    return packagedProtocol ? `app://${url.host}` : url.origin;
  } catch {
    missing.push(
      nodeEnv === "production"
        ? `${name} (must be a bare https:// origin or app:// packaged-desktop origin)`
        : `${name} (must be a bare http(s):// origin or app:// packaged-desktop origin)`
    );
    return undefined;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const missing: string[] = [];
  const suppliedEnv = env.NODE_ENV;
  const nodeEnv: AppConfig["nodeEnv"] =
    suppliedEnv === "production" || suppliedEnv === "test" ? suppliedEnv : "development";

  const appOrigin = configuredAppOrigin(required(env, "APP_ORIGIN", missing), nodeEnv, missing);
  const additionalAppOrigins: string[] = [];
  if (env.ADDITIONAL_APP_ORIGINS?.trim()) {
    for (const value of env.ADDITIONAL_APP_ORIGINS.split(",")) {
      if (!value.trim()) {
        missing.push("ADDITIONAL_APP_ORIGINS (must not contain empty entries)");
        continue;
      }
      const origin = configuredAppOrigin(value.trim(), nodeEnv, missing, "ADDITIONAL_APP_ORIGINS");
      if (origin && origin !== appOrigin && !additionalAppOrigins.includes(origin)) additionalAppOrigins.push(origin);
    }
  }

  const databaseUrl = env.DATABASE_URL?.trim();
  let database: DatabaseConfig | undefined;
  if (databaseUrl) {
    database = { kind: "url", connectionString: databaseUrl };
  } else {
    const instanceConnectionName = required(env, "CLOUD_SQL_INSTANCE", missing);
    const dbName = required(env, "DB_NAME", missing);
    const dbUser = required(env, "DB_USER", missing);
    const dbPassword = required(env, "DB_PASSWORD", missing);
    if (instanceConnectionName && dbName && dbUser && dbPassword) {
      database = {
        kind: "cloud-sql",
        instanceConnectionName,
        database: dbName,
        user: dbUser,
        password: dbPassword,
        ipType: env.CLOUD_SQL_IP_TYPE === "PUBLIC" ? "PUBLIC" : "PRIVATE"
      };
    }
  }

  const otpSecret = required(env, "OTP_HMAC_SECRET", missing);
  // Production is pinned to the managed encrypted storage provider. A bare
  // PostgreSQL URL cannot establish whether its disks/backups are encrypted.
  if (nodeEnv === "production" && database?.kind === "url") {
    missing.push("CLOUD_SQL_INSTANCE (production requires managed encrypted database storage)");
  }
  let otpHmacSecret: Buffer | undefined;
  if (otpSecret) {
    try {
      if (!/^[A-Za-z0-9_-]+$/.test(otpSecret)) throw new Error("not canonical base64url");
      otpHmacSecret = Buffer.from(otpSecret, "base64url");
      if (otpHmacSecret.byteLength < 32 || otpHmacSecret.toString("base64url") !== otpSecret) {
        missing.push("OTP_HMAC_SECRET (must decode to at least 32 bytes)");
        otpHmacSecret = undefined;
      }
    } catch {
      missing.push("OTP_HMAC_SECRET (must be base64url)");
    }
  }

  const smtpUrl = required(env, "SMTP_URL", missing);
  const smtpFrom = required(env, "SMTP_FROM", missing);

  let blob: BlobConfig | undefined;
  const gcsBucket = env.GCS_BUCKET?.trim();
  const filesystemRoot = env.FILESYSTEM_BLOB_ROOT?.trim();
  const filesystemAllowed =
    env.TBM_ALLOW_FILESYSTEM_BLOBS === "true" && (nodeEnv === "development" || nodeEnv === "test");
  if (gcsBucket) {
    blob = { kind: "gcs", bucket: gcsBucket };
  } else if (filesystemAllowed && filesystemRoot) {
    blob = { kind: "filesystem", root: filesystemRoot };
  } else {
    missing.push(
      nodeEnv === "production"
        ? "GCS_BUCKET"
        : "GCS_BUCKET (or explicit TBM_ALLOW_FILESYSTEM_BLOBS=true with FILESYSTEM_BLOB_ROOT)"
    );
  }

  const port = optionalPositiveInteger(env, "PORT", 8080);
  const quotaRaw = env.DEFAULT_QUOTA_BYTES?.trim() || String(512 * 1024 * 1024);
  const defaultQuotaBytes = /^\d+$/.test(quotaRaw) && BigInt(quotaRaw) > 0n ? BigInt(quotaRaw) : 512n * 1024n * 1024n;
  const cookieSecure =
    nodeEnv === "production" || env.COOKIE_SECURE !== "false" || env.TBM_ALLOW_INSECURE_COOKIES !== "true";
  const rawTrustedProxySecret = env.TRUSTED_PROXY_SECRET?.trim();
  const trustedProxySecret = rawTrustedProxySecret && rawTrustedProxySecret.length >= 32 ? rawTrustedProxySecret : undefined;
  const requireTrustedProxy = env.REQUIRE_TRUSTED_PROXY === "true";
  if (rawTrustedProxySecret && !trustedProxySecret) {
    missing.push("TRUSTED_PROXY_SECRET (must be at least 32 characters)");
  }
  if (requireTrustedProxy && !trustedProxySecret) {
    missing.push("TRUSTED_PROXY_SECRET (required when REQUIRE_TRUSTED_PROXY=true)");
  }
  const signatureDispatchJob = env.TBM_SIGNATURE_DISPATCH_JOB?.trim();
  if (signatureDispatchJob && !/^projects\/[^/\s]+\/locations\/[^/\s]+\/jobs\/[^/\s]+$/.test(signatureDispatchJob)) {
    missing.push("TBM_SIGNATURE_DISPATCH_JOB (must be projects/<project>/locations/<region>/jobs/<job>)");
  }

  return {
    ...loadAccountEncryption(env, missing),
    nodeEnv,
    signaturesEnabled: env.TBM_SIGNATURES_ENABLED === "true",
    signatureMailsPerMinute: Math.min(100,optionalPositiveInteger(env,'TBM_SIGNATURE_MAILS_PER_MINUTE',30)),
    signatureMailsPerDay: optionalPositiveInteger(env,'TBM_SIGNATURE_MAILS_PER_DAY',15000),
    ...(signatureDispatchJob ? { signatureDispatchJob } : {}),
    port,
    ...(appOrigin ? { appOrigin } : {}),
    additionalAppOrigins,
    ...(database ? { database } : {}),
    ...(blob ? { blob } : {}),
    ...(otpHmacSecret ? { otpHmacSecret } : {}),
    ...(smtpUrl ? { smtpUrl } : {}),
    ...(smtpFrom ? { smtpFrom } : {}),
    bootstrapAdminEmail: normalizeConfiguredEmail(required(env, "BOOTSTRAP_ADMIN_EMAIL", missing) ?? ""),
    ...(trustedProxySecret ? { trustedProxySecret } : {}),
    requireTrustedProxy,
    cookieSecure,
    defaultQuotaBytes,
    sessionTtlSeconds: optionalPositiveInteger(env, "SESSION_TTL_SECONDS", 60 * 60 * 24 * 7),
    pendingStatusTtlSeconds: optionalPositiveInteger(env, "PENDING_STATUS_TTL_SECONDS", 60 * 30),
    adminReauthTtlSeconds: optionalPositiveInteger(env, "ADMIN_REAUTH_TTL_SECONDS", 60 * 10),
    registrationRequestTtlDays: optionalPositiveInteger(env, "REGISTRATION_REQUEST_TTL_DAYS", 30),
    missing: [...new Set(missing)]
  };
}

export interface BootstrapConfig extends AccountEncryptionConfig {
  database?: DatabaseConfig;
  bootstrapAdminEmail: string;
  bootstrapToken?: string;
  bootstrapTokenHash?: Buffer;
  defaultQuotaBytes: bigint;
  missing: string[];
}

/** Used only by the operator CLI. The Cloud Run service deliberately does not need BOOTSTRAP_TOKEN. */
export function loadBootstrapConfig(env: NodeJS.ProcessEnv = process.env): BootstrapConfig {
  const missing: string[] = [];
  const databaseUrl = env.DATABASE_URL?.trim();
  let database: DatabaseConfig | undefined;
  if (databaseUrl) database = { kind: "url", connectionString: databaseUrl };
  else {
    const instanceConnectionName = required(env, "CLOUD_SQL_INSTANCE", missing);
    const databaseName = required(env, "DB_NAME", missing);
    const user = required(env, "DB_USER", missing);
    const password = required(env, "DB_PASSWORD", missing);
    if (instanceConnectionName && databaseName && user && password) {
      database = {
        kind: "cloud-sql",
        instanceConnectionName,
        database: databaseName,
        user,
        password,
        ipType: env.CLOUD_SQL_IP_TYPE === "PUBLIC" ? "PUBLIC" : "PRIVATE"
      };
    }
  }
  const bootstrapToken = env.BOOTSTRAP_TOKEN?.trim();
  const bootstrapTokenHashRaw = env.BOOTSTRAP_TOKEN_SHA256?.trim().toLowerCase();
  let bootstrapTokenHash: Buffer | undefined;
  if (bootstrapTokenHashRaw) {
    if (/^[a-f0-9]{64}$/.test(bootstrapTokenHashRaw)) bootstrapTokenHash = Buffer.from(bootstrapTokenHashRaw, "hex");
    else missing.push("BOOTSTRAP_TOKEN_SHA256 (must be a SHA-256 hex digest)");
  }
  const quotaRaw = env.DEFAULT_QUOTA_BYTES?.trim() || String(512 * 1024 * 1024);
  return {
    ...loadAccountEncryption(env, missing),
    ...(database ? { database } : {}),
    bootstrapAdminEmail: normalizeConfiguredEmail(env.BOOTSTRAP_ADMIN_EMAIL ?? ""),
    ...(bootstrapToken ? { bootstrapToken } : {}),
    ...(bootstrapTokenHash ? { bootstrapTokenHash } : {}),
    defaultQuotaBytes: /^\d+$/.test(quotaRaw) ? BigInt(quotaRaw) : 512n * 1024n * 1024n,
    missing: [...new Set(missing)]
  };
}

export function isServiceConfigured(config: AppConfig): boolean {
  return config.missing.length === 0;
}
