import type { ActiveSession } from "./auth.js";
import { userDatabase, isUniqueViolation, type Database, type Queryable, type DataOwner } from "./db.js";
import { ApiError, conflict, notFound } from "./errors.js";
import { timingSafeEqual } from "node:crypto";
import { AccountCipher } from "./account-cipher.js";
import { managedVaultRoot } from "./managed-vault-key.js";

// Kept equal to the HTTP JSON control-plane cap. The current wrapped-key
// bundle is only a few hundred bytes; a larger envelope needs a reviewed API
// limit change rather than silently bypassing the request-body guard.
const MAX_KEY_BUNDLE_BYTES = 64 * 1024;

export interface StoredKeyBundle {
  vaultId: string;
  version: number;
  bundle: Record<string, unknown>;
  managed: boolean;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * `bytesToJSON()` in the client uses browser btoa(), which produces padded
 * RFC 4648 standard Base64. Decode and re-encode so alternate spellings,
 * whitespace, and base64url are not silently accepted as a new wire format.
 */
function canonicalBase64Bytes(value: string): Buffer | null {
  if (
    value.length > Math.ceil((MAX_KEY_BUNDLE_BYTES * 4) / 3) ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  ) {
    return null;
  }
  const decoded = Buffer.from(value, "base64");
  return decoded.toString("base64") === value ? decoded : null;
}

function normalizedKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

function isForbiddenSecretKey(key: string): boolean {
  return new Set([
    "rk",
    "recoverykey",
    "recoverycode",
    "managedrecovery",
    "uvk",
    "rootkey",
    "vaultkey",
    "uservaultkey",
    "passphrase",
    "device",
    "devicekey",
    "devicepassphrase",
    "deviceenvelope"
  ]).has(normalizedKey(key));
}

function hasCanonicalBytes(value: unknown, expectedBytes?: number): boolean {
  if (!isRecord(value) || Object.keys(value).length !== 1 || typeof value.$bytes !== "string") return false;
  const bytes = canonicalBase64Bytes(value.$bytes);
  return Boolean(bytes && (expectedBytes === undefined || bytes.byteLength === expectedBytes));
}

function validateBundleNode(value: unknown, depth = 0): boolean {
  if (depth > 32 || value === null) return false;
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") return true;
  if (Array.isArray(value)) return value.every((item) => validateBundleNode(item, depth + 1));
  if (!isRecord(value)) return false;
  const record = value;
  const keys = Object.keys(record);
  if (keys.some((key) => key.length > 128)) return false;
  if (Object.hasOwn(record, "$bytes")) {
    return hasCanonicalBytes(record);
  }
  // The server has no legitimate use for raw root keys or a device-lock envelope.
  if (
    keys.some(isForbiddenSecretKey) ||
    record.format === "tbm-device-envelope"
  ) {
    return false;
  }
  return Object.values(record).every((item) => validateBundleNode(item, depth + 1));
}

export function validateKeyBundle(value: unknown, expectedVaultId: string): Record<string, unknown> {
  if (!value || Array.isArray(value) || typeof value !== "object") {
    throw new ApiError(400, "INVALID_KEY_BUNDLE", "The key bundle must be a versioned ciphertext JSON object.");
  }
  const bundle = value as Record<string, unknown>;
  if (
    bundle.format !== "tbm-vault-key-bundle" ||
    bundle.version !== 1 ||
    bundle.suite !== "AES-256-GCM+HKDF-SHA-256" ||
    bundle.vaultId !== expectedVaultId ||
    bundle.keyGeneration !== 1 ||
    !hasCanonicalBytes(bundle.salt, 32) ||
    !hasCanonicalBytes(bundle.nonce, 12) ||
    !hasCanonicalBytes(bundle.ciphertext, 48) ||
    !validateBundleNode(bundle)
  ) {
    throw new ApiError(400, "INVALID_KEY_BUNDLE", "The key bundle format is invalid.");
  }
  const serialized = JSON.stringify(bundle);
  if (Buffer.byteLength(serialized, "utf8") > MAX_KEY_BUNDLE_BYTES) {
    throw new ApiError(413, "KEY_BUNDLE_TOO_LARGE", "The encrypted key bundle exceeds the 64 KiB limit.");
  }
  return bundle;
}

async function ownVault(tx: Queryable, user: ActiveSession, vaultId: string): Promise<void> {
  const vault = await tx.query<{ id: string }>("SELECT id FROM vaults WHERE id = $1 AND owner_user_id = $2", [vaultId, user.id]);
  if (!vault.rows[0]) throw notFound();
}

export class VaultService {
  constructor(private readonly db: Database, private readonly cipher: AccountCipher) {}

  async getKeyBundle(user: ActiveSession): Promise<StoredKeyBundle> {
    if (!user.vaultId) throw notFound();
    const result = await userDatabase(this.db, user).query<{ vault_id: string; version: number; bundle: Record<string, unknown>; managed: boolean }>(
      `SELECT vault_id, version, bundle, managed_recovery IS NOT NULL AS managed FROM vault_key_bundles
       WHERE vault_id = $1`,
      [user.vaultId]
    );
    const row = result.rows[0];
    if (!row) throw notFound();
    return { vaultId: row.vault_id, version: Number(row.version), bundle: row.bundle, managed: row.managed };
  }

  async getManagedAccess(user: ActiveSession): Promise<StoredKeyBundle & { recoveryCode: string }> {
    if (!user.vaultId) throw notFound();
    const result = await userDatabase(this.db, user).query<{ version: number; bundle: Record<string, unknown>; managed_recovery: string | null }>(
      "SELECT version, bundle, managed_recovery FROM vault_key_bundles WHERE vault_id = $1", [user.vaultId]
    );
    const row = result.rows[0];
    if (!row?.managed_recovery) throw notFound();
    return {
      vaultId: user.vaultId, version: Number(row.version), bundle: row.bundle, managed: true,
      recoveryCode: this.cipher.open(row.managed_recovery, `vault_key_bundles:${user.vaultId}:managed_recovery`)
    };
  }

  async putKeyBundle(
    user: ActiveSession,
    input: { vaultId: string; expectedVersion: number | null; bundle: unknown },
    recoveryCode?: string
  ): Promise<{ version: number }> {
    if (!user.vaultId || input.vaultId !== user.vaultId) throw notFound();
    if (input.expectedVersion !== null && (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1)) {
      throw new ApiError(400, "INVALID_EXPECTED_VERSION", "expectedVersion must be null or a positive integer.");
    }
    const bundle = validateKeyBundle(input.bundle, input.vaultId);
    if (recoveryCode !== undefined) managedVaultRoot(bundle, recoveryCode).fill(0);
    const context = `vault_key_bundles:${input.vaultId}:managed_recovery`;
    const managedRecovery = recoveryCode === undefined ? null : this.cipher.seal(recoveryCode, context);
    return userDatabase(this.db, user).transaction(async (tx) => {
      await ownVault(tx, user, input.vaultId);
      const existing = await tx.query<{ version: number; bundle: Record<string, unknown>; managed_recovery: string | null }>(
        "SELECT version, bundle, managed_recovery FROM vault_key_bundles WHERE vault_id = $1 FOR UPDATE",
        [input.vaultId]
      );
      const row = existing.rows[0];
      if (!row) {
        if (input.expectedVersion !== null) {
          throw conflict("KEY_BUNDLE_VERSION_CONFLICT", "The key bundle version does not match the current vault state.");
        }
        await tx.query("INSERT INTO vault_key_bundles(vault_id, version, bundle, managed_recovery) VALUES ($1, 1, $2::jsonb, $3)", [
          input.vaultId,
          JSON.stringify(bundle), managedRecovery
        ]);
        return { version: 1 };
      }
      const current = Number(row.version);
      if (row.managed_recovery) {
        if (!recoveryCode) throw conflict("MANAGED_KEY_REQUIRED", "This vault uses OTP-only access. Reload the application.");
        const previous = managedVaultRoot(row.bundle, this.cipher.open(row.managed_recovery, context));
        let proposed: Buffer | undefined;
        try {
          proposed = managedVaultRoot(bundle, recoveryCode);
          if (!timingSafeEqual(previous, proposed)) throw conflict("VAULT_KEY_CHANGED", "Existing record keys cannot be replaced.");
        } finally { previous.fill(0); proposed?.fill(0); }
      }
      const identicalRetry =
        Boolean(row.managed_recovery) === Boolean(recoveryCode) &&
        canonicalJson(row.bundle) === canonicalJson(bundle) &&
        (input.expectedVersion === null ? current === 1 : current === input.expectedVersion + 1);
      if (identicalRetry) return { version: current };
      if (input.expectedVersion !== current) {
        throw conflict("KEY_BUNDLE_VERSION_CONFLICT", "The key bundle version does not match the current vault state.");
      }
      const next = current + 1;
      await tx.query("UPDATE vault_key_bundles SET version = $2, bundle = $3::jsonb, managed_recovery = $4, updated_at = now() WHERE vault_id = $1", [
        input.vaultId,
        next,
        JSON.stringify(bundle), managedRecovery
      ]);
      return { version: next };
    }).catch((error: unknown) => {
      if (isUniqueViolation(error)) throw conflict("KEY_BUNDLE_VERSION_CONFLICT", "Another device initialized this vault. Reload the committed bundle.");
      throw error;
    });
  }
}
