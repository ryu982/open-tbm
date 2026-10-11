import type { ActiveSession } from "./auth.js";
import type { BlobStore } from "./blob-store.js";
import { isUuid, newId, sha256Hex } from "./crypto.js";
import { userDatabase, isUniqueViolation, type Database, type Queryable, type DataOwner } from "./db.js";
import { ApiError, conflict, notFound } from "./errors.js";
import { assertCiphertextEnvelope } from "./ciphertext.js";

export const MAX_CIPHERTEXT_BYTES = 25 * 1024 * 1024;

interface ObjectRow extends Record<string, unknown> {
  id: string;
  owner_user_id: string;
  vault_id: string;
  storage_key: string;
  bytes: string | number;
  sha256: string;
  status: "staging" | "committed" | "failed";
}

interface QuotaRow extends Record<string, unknown> {
  used_bytes: string | number;
  reserved_bytes: string | number;
  limit_bytes: string | number;
}

function asBigInt(value: string | number): bigint {
  return typeof value === "number" ? BigInt(value) : BigInt(value);
}

function response(row: ObjectRow): { objectId: string; bytes: number; sha256: string; status: "committed" } {
  return { objectId: row.id, bytes: Number(asBigInt(row.bytes)), sha256: row.sha256, status: "committed" };
}

export class ObjectService {
  constructor(
    private readonly db: Database,
    private readonly blobs: BlobStore,
    private readonly now: () => Date = () => new Date()
  ) {}

  private validateInput(objectId: string, expectedHash: string, bytes: Uint8Array): string {
    if (!isUuid(objectId)) throw notFound();
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_CIPHERTEXT_BYTES) {
      throw new ApiError(413, "OBJECT_TOO_LARGE", `Ciphertext objects must be between 1 byte and ${MAX_CIPHERTEXT_BYTES} bytes.`);
    }
    if (!/^[a-f0-9]{64}$/.test(expectedHash)) {
      throw new ApiError(400, "INVALID_CONTENT_HASH", "x-content-sha256 must be a lowercase SHA-256 hex digest.");
    }
    const actual = sha256Hex(bytes);
    if (actual !== expectedHash) throw new ApiError(400, "CONTENT_HASH_MISMATCH", "The ciphertext does not match x-content-sha256.");
    return actual;
  }

  private async lockObject(tx: Queryable, objectId: string): Promise<void> {
    await tx.query(
      "INSERT INTO object_locks(object_id) VALUES ($1) ON CONFLICT (object_id) DO UPDATE SET updated_at = now()",
      [objectId]
    );
    await tx.query("SELECT object_id FROM object_locks WHERE object_id = $1 FOR UPDATE", [objectId]);
  }

  async put(
    user: ActiveSession,
    objectId: string,
    expectedHash: string,
    bytes: Uint8Array
  ): Promise<{ created: boolean; object: { objectId: string; bytes: number; sha256: string; status: "committed" } }> {
    const hash = this.validateInput(objectId, expectedHash, bytes);
    assertCiphertextEnvelope(bytes, user.vaultId ?? "", objectId);
    let staged = await this.stage(user, objectId, hash, bytes);
    if (staged.stale) {
      // An abandoned upload (e.g. an instance stopped mid-upload) would block
      // this immutable ID until a scheduled cleanup ran. Reclaim it and retry once.
      await this.releaseFailedUpload(user, objectId, staged.row.storage_key);
      staged = await this.stage(user, objectId, hash, bytes);
      if (staged.stale) {
        throw conflict("OBJECT_UPLOAD_FAILED", "This object ID is being cleaned up after a failed upload. Retry shortly.");
      }
    }

    if (!staged.needsUpload) return { created: false, object: response(staged.row) };

    try {
      await this.blobs.put(staged.row.storage_key, bytes);
      const committed = await this.finalize(user, objectId, staged.row.storage_key);
      return { created: staged.created, object: response(committed) };
    } catch (error) {
      try {
        const released = await this.releaseFailedUpload(user, objectId, staged.row.storage_key);
        // Another request reclaimed this ID meanwhile; only our blob is ours to remove.
        if (!released) await this.blobs.delete(staged.row.storage_key);
      } catch {
        // A scheduled cleanup run can reconcile an incomplete failure path.
      }
      if (error instanceof ApiError) throw error;
      throw new ApiError(503, "STORAGE_UNAVAILABLE", "Encrypted object storage is temporarily unavailable.");
    }
  }

  private async stage(
    user: ActiveSession,
    objectId: string,
    hash: string,
    bytes: Uint8Array
  ): Promise<{ row: ObjectRow; created: boolean; needsUpload: boolean; stale?: boolean }> {
    return userDatabase(this.db, user).transaction(async (tx) => {
      await this.lockObject(tx, objectId);
      const existing = await tx.query<ObjectRow>("SELECT * FROM cipher_objects WHERE id = $1 FOR UPDATE", [objectId]);
      const row = existing.rows[0];
      if (row) {
        if (row.owner_user_id !== user.id) throw notFound();
        if (row.sha256 !== hash || asBigInt(row.bytes) !== BigInt(bytes.byteLength)) {
          throw conflict("OBJECT_ID_CONFLICT", "This object ID is immutable and already has different ciphertext.");
        }
        if (row.status === "committed") return { row, created: false, needsUpload: false };
        if (row.status === "staging") {
          const reservation = await tx.query<{ expired: boolean }>(
            "SELECT expires_at < $2 AS expired FROM quota_reservations WHERE object_id = $1",
            [objectId, this.now()]
          );
          if (reservation.rows[0] && !reservation.rows[0].expired) {
            throw conflict("OBJECT_UPLOAD_IN_PROGRESS", "An upload with this object ID is already in progress. Retry shortly.");
          }
        }
        // An expired reservation or a failed row is abandoned: reclaim it.
        return { row, created: false, needsUpload: false, stale: true };
      }

      if (!user.vaultId) throw notFound();
      const quotaResult = await tx.query<QuotaRow>("SELECT * FROM user_quotas WHERE user_id = $1 FOR UPDATE", [user.id]);
      const quota = quotaResult.rows[0];
      if (!quota) throw new ApiError(503, "QUOTA_UNAVAILABLE", "Storage quota is not initialized.");
      const available = asBigInt(quota.limit_bytes) - asBigInt(quota.used_bytes) - asBigInt(quota.reserved_bytes);
      if (available < BigInt(bytes.byteLength)) {
        throw new ApiError(507, "QUOTA_EXCEEDED", "This encrypted object exceeds the remaining storage quota.");
      }
      const storageKey = `cipher/${newId()}`;
      const now = this.now();
      const created: ObjectRow = {
        id: objectId,
        owner_user_id: user.id,
        vault_id: user.vaultId,
        storage_key: storageKey,
        bytes: bytes.byteLength,
        sha256: hash,
        status: "staging"
      };
      await tx.query(
        `INSERT INTO cipher_objects(id, owner_user_id, vault_id, storage_key, bytes, sha256, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'staging')`,
        [objectId, user.id, user.vaultId, storageKey, bytes.byteLength, hash]
      );
      await tx.query(
        `INSERT INTO quota_reservations(object_id, user_id, bytes, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [objectId, user.id, bytes.byteLength, new Date(now.getTime() + 60 * 60 * 1000)]
      );
      await tx.query(
        "UPDATE user_quotas SET reserved_bytes = reserved_bytes + $2, updated_at = $3 WHERE user_id = $1",
        [user.id, bytes.byteLength, now]
      );
      return { row: created, created: true, needsUpload: true };
    }).catch(error => { if (isUniqueViolation(error)) throw notFound(); throw error; });
  }

  private async finalize(user: DataOwner, objectId: string, storageKey: string): Promise<ObjectRow> {
    return userDatabase(this.db, user).transaction(async (tx) => {
      const objectResult = await tx.query<ObjectRow>("SELECT * FROM cipher_objects WHERE id = $1 FOR UPDATE", [objectId]);
      const object = objectResult.rows[0];
      if (!object || object.owner_user_id !== user.id) throw notFound();
      // A reclaim may have replaced our staging row; never commit a row whose
      // blob this request did not write.
      if (object.storage_key !== storageKey) {
        if (object.status === "committed") return object;
        throw conflict("OBJECT_UPLOAD_IN_PROGRESS", "An upload with this object ID is already in progress. Retry shortly.");
      }
      if (object.status === "committed") return object;
      if (object.status !== "staging") throw conflict("OBJECT_UPLOAD_FAILED", "This object upload is no longer available.");
      const reservation = await tx.query<{ bytes: string | number }>(
        "SELECT bytes FROM quota_reservations WHERE object_id = $1 FOR UPDATE",
        [objectId]
      );
      const reserved = reservation.rows[0];
      if (!reserved) throw new ApiError(503, "UPLOAD_STATE_INVALID", "The upload reservation is unavailable.");
      const now = this.now();
      await tx.query("UPDATE cipher_objects SET status = 'committed', committed_at = $2 WHERE id = $1", [objectId, now]);
      await tx.query(
        `UPDATE user_quotas SET used_bytes = used_bytes + $2, reserved_bytes = reserved_bytes - $2, updated_at = $3
         WHERE user_id = $1`,
        [user.id, reserved.bytes, now]
      );
      await tx.query("DELETE FROM quota_reservations WHERE object_id = $1", [objectId]);
      return { ...object, status: "committed" };
    });
  }

  /** Releases the staging/failed row with this exact storage key. Returns false if the row changed. */
  private async releaseFailedUpload(user: DataOwner, objectId: string, storageKey: string): Promise<boolean> {
    const cleanup = await userDatabase(this.db, user).transaction(async (tx) => {
      const objectResult = await tx.query<ObjectRow>("SELECT * FROM cipher_objects WHERE id = $1 FOR UPDATE", [objectId]);
      const object = objectResult.rows[0];
      if (!object || object.owner_user_id !== user.id || object.status === "committed" || object.storage_key !== storageKey) return null;
      const reservation = await tx.query<{ bytes: string | number }>(
        "SELECT bytes FROM quota_reservations WHERE object_id = $1 FOR UPDATE",
        [objectId]
      );
      if (reservation.rows[0]) {
        await tx.query(
          "UPDATE user_quotas SET reserved_bytes = reserved_bytes - $2, updated_at = now() WHERE user_id = $1",
          [user.id, reservation.rows[0].bytes]
        );
        await tx.query("DELETE FROM quota_reservations WHERE object_id = $1", [objectId]);
      }
      await tx.query("UPDATE cipher_objects SET status = 'failed' WHERE id = $1 AND status <> 'committed'", [objectId]);
      return object.storage_key;
    });
    if (!cleanup) return false;
    try {
      await this.blobs.delete(cleanup);
    } catch {
      // Keep the failed DB row so the scheduled cleanup job knows the opaque key still needs deletion.
      return true;
    }
    await userDatabase(this.db, user).query(
      "DELETE FROM cipher_objects WHERE id = $1 AND owner_user_id = $2 AND status = 'failed' AND storage_key = $3",
      [objectId, user.id, cleanup]
    );
    return true;
  }

  async get(user: ActiveSession, objectId: string): Promise<{ bytes: Uint8Array; sha256: string }> {
    if (!isUuid(objectId)) throw notFound();
    const result = await userDatabase(this.db, user).query<ObjectRow>(
      `SELECT * FROM cipher_objects
       WHERE id = $1 AND owner_user_id = $2 AND vault_id = $3 AND status = 'committed'`,
      [objectId, user.id, user.vaultId ?? ""]
    );
    const object = result.rows[0];
    if (!object) throw notFound();
    let bytes: Uint8Array | null;
    try {
      bytes = await this.blobs.get(object.storage_key);
    } catch {
      throw new ApiError(503, "STORAGE_UNAVAILABLE", "Encrypted object storage is temporarily unavailable.");
    }
    if (!bytes) throw new ApiError(503, "OBJECT_STORAGE_MISSING", "Encrypted object storage is temporarily unavailable.");
    if (bytes.byteLength !== Number(asBigInt(object.bytes)) || sha256Hex(bytes) !== object.sha256) {
      throw new ApiError(503, "OBJECT_INTEGRITY_FAILURE", "Encrypted object storage failed its integrity check.");
    }
    return { bytes, sha256: object.sha256 };
  }

  async cleanupStaging(olderThan: Date): Promise<number> {
    const candidates = await this.db.query<ObjectRow>(
      "SELECT * FROM cipher_objects WHERE status IN ('staging', 'failed') AND created_at < $1 ORDER BY created_at ASC LIMIT 100",
      [olderThan]
    );
    let cleaned = 0;
    for (const candidate of candidates.rows) {
      try {
        // `releaseFailedUpload` takes the row lock and checks that a concurrent
        // uploader did not finish this object before deleting its opaque blob.
        // Deleting based on this earlier, unlocked scan could otherwise erase a
        // just-committed upload.
        await this.releaseFailedUpload({ id: candidate.owner_user_id, vaultId: candidate.vault_id }, candidate.id, candidate.storage_key);
        cleaned += 1;
      } catch {
        // One broken object must not stop cleanup of later expired reservations.
      }
    }
    return cleaned;
  }
}
