import type { ActiveSession } from "./auth.js";
import { isUuid } from "./crypto.js";
import { userDatabase, isUniqueViolation, type Database, type Queryable, type DataOwner } from "./db.js";
import { ApiError, conflict, notFound } from "./errors.js";

interface RecordRow extends Record<string, unknown> {
  id: string;
  owner_user_id: string;
  vault_id: string;
  current_revision_id: string | null;
}

interface RevisionRow extends Record<string, unknown> {
  revision_id: string;
  record_id: string;
  vault_id: string;
  parent_revision_id: string | null;
  object_id: string;
  deleted: boolean;
  sequence: string | number;
  created_at: Date;
}

export interface RevisionInput {
  revisionId: string;
  parentRevisionId: string | null;
  objectId: string;
  objectIds: string[];
  deleted?: boolean;
}

export interface RevisionResponse {
  recordId: string;
  revisionId: string;
  parentRevisionId: string | null;
  objectId: string;
  objectIds: string[];
  deleted: boolean;
  sequence: number;
  createdAt: string;
}

function asSequence(value: string | number): number {
  const sequence = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(sequence)) throw new Error("Sequence exceeds JavaScript safe integer range.");
  return sequence;
}

function normalizedObjectIds(input: RevisionInput): string[] {
  if (!isUuid(input.revisionId) || !isUuid(input.objectId) || (input.parentRevisionId !== null && !isUuid(input.parentRevisionId))) {
    throw new ApiError(400, "INVALID_REVISION_ID", "Record and revision identifiers must be UUIDs.");
  }
  if (!Array.isArray(input.objectIds) || input.objectIds.length > 100 || input.objectIds.some((id) => !isUuid(id))) {
    throw new ApiError(400, "INVALID_OBJECT_IDS", "objectIds must contain at most 100 UUIDs.");
  }
  const objectIds = [...new Set([input.objectId, ...input.objectIds])].sort();
  if (objectIds.length > 100) {
    throw new ApiError(400, "INVALID_OBJECT_IDS", "objectIds, including the primary objectId, must contain at most 100 UUIDs.");
  }
  return objectIds;
}

function dynamicIn(values: readonly unknown[], start = 1): string {
  return values.map((_, index) => `$${start + index}`).join(", ");
}

export class RecordService {
  constructor(private readonly db: Database) {}

  private async lockRecord(tx: Queryable, recordId: string): Promise<void> {
    await tx.query(
      "INSERT INTO record_locks(record_id) VALUES ($1) ON CONFLICT (record_id) DO UPDATE SET updated_at = now()",
      [recordId]
    );
    await tx.query("SELECT record_id FROM record_locks WHERE record_id = $1 FOR UPDATE", [recordId]);
  }

  private async assertCommittedObjects(tx: Queryable, user: ActiveSession, ids: string[]): Promise<void> {
    const result = await tx.query<{ id: string }>(
      `SELECT id FROM cipher_objects
       WHERE owner_user_id = $1 AND vault_id = $2 AND status = 'committed' AND id IN (${dynamicIn(ids, 3)})`,
      [user.id, user.vaultId ?? "", ...ids]
    );
    if (result.rowCount !== ids.length) {
      throw conflict("OBJECT_NOT_COMMITTED", "Every referenced ciphertext object must be committed and owned by this vault.");
    }
  }

  private async referencesFor(tx: Queryable, revisionIds: string[]): Promise<Map<string, string[]>> {
    const refs = new Map<string, string[]>();
    if (!revisionIds.length) return refs;
    const result = await tx.query<{ revision_id: string; object_id: string }>(
      `SELECT revision_id, object_id FROM revision_objects
       WHERE revision_id IN (${dynamicIn(revisionIds)}) ORDER BY object_id ASC`,
      revisionIds
    );
    for (const row of result.rows) {
      const list = refs.get(row.revision_id) ?? [];
      list.push(row.object_id);
      refs.set(row.revision_id, list);
    }
    return refs;
  }

  async createRevision(user: ActiveSession, recordId: string, input: RevisionInput): Promise<{ created: boolean; revisionId: string; sequence: number }> {
    if (!isUuid(recordId)) throw notFound();
    if (!user.vaultId) throw notFound();
    const objectIds = normalizedObjectIds(input);
    const deleted = input.deleted === true;
    return userDatabase(this.db, user).transaction(async (tx) => {
      // Match employee/share/receipt lock order so a revision change and link
      // cancellation cannot acquire request rows in opposite orders.
      await tx.query('SELECT id FROM app_users WHERE id=$1 FOR UPDATE',[user.id]);
      await this.lockRecord(tx, recordId);
      // Revisions are immutable; the record lock serializes commits. No UPDATE privilege is needed.
      const duplicate = await tx.query<RevisionRow>("SELECT * FROM record_revisions WHERE revision_id = $1", [input.revisionId]);
      const existingRevision = duplicate.rows[0];
      if (existingRevision) {
        // Idempotency belongs only to the owning vault. Without this check,
        // another account that learned opaque IDs could replay an identical
        // body and learn that the revision exists (or receive its sequence).
        if (existingRevision.vault_id !== user.vaultId) throw notFound();
        const refs = await this.referencesFor(tx, [existingRevision.revision_id]);
        const same =
          existingRevision.record_id === recordId &&
          existingRevision.parent_revision_id === input.parentRevisionId &&
          existingRevision.object_id === input.objectId &&
          Boolean(existingRevision.deleted) === deleted &&
          JSON.stringify(refs.get(existingRevision.revision_id) ?? []) === JSON.stringify(objectIds);
        if (!same) throw conflict("REVISION_CONFLICT", "This revision ID is immutable and already has different content.");
        return { created: false, revisionId: existingRevision.revision_id, sequence: asSequence(existingRevision.sequence) };
      }

      await this.assertCommittedObjects(tx, user, objectIds);
      const recordResult = await tx.query<RecordRow>("SELECT * FROM records WHERE id = $1 FOR UPDATE", [recordId]);
      const record = recordResult.rows[0];
      if (record && (record.owner_user_id !== user.id || record.vault_id !== user.vaultId)) throw notFound();
      if (!record && input.parentRevisionId !== null) {
        throw conflict("REVISION_CONFLICT", "The supplied parent revision is not the current revision.");
      }
      if (record && record.current_revision_id !== input.parentRevisionId) {
        throw conflict("REVISION_CONFLICT", "The supplied parent revision is not the current revision.");
      }

      if (!record) {
        await tx.query(
          "INSERT INTO records(id, owner_user_id, vault_id, deleted) VALUES ($1, $2, $3, $4)",
          [recordId, user.id, user.vaultId, deleted]
        );
      }
      const sequenceResult = await tx.query<{ next_sequence: string | number }>(
        `INSERT INTO vault_sequences(vault_id, next_sequence) VALUES ($1, 1)
         ON CONFLICT (vault_id) DO UPDATE SET next_sequence = vault_sequences.next_sequence + 1
         RETURNING next_sequence`,
        [user.vaultId]
      );
      const sequence = asSequence(sequenceResult.rows[0]!.next_sequence);
      await tx.query(
        `INSERT INTO record_revisions(revision_id, record_id, vault_id, parent_revision_id, object_id, deleted, sequence)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [input.revisionId, recordId, user.vaultId, input.parentRevisionId, input.objectId, deleted, sequence]
      );
      for (const objectId of objectIds) {
        await tx.query("INSERT INTO revision_objects(revision_id, object_id) VALUES ($1, $2)", [input.revisionId, objectId]);
      }
      await tx.query(
        `UPDATE records SET current_revision_id = $2, current_sequence = $3, deleted = $4, updated_at = now()
         WHERE id = $1`,
        [recordId, input.revisionId, sequence, deleted]
      );
      await tx.query(`UPDATE tbm_signature_requests r SET cancelled_at=coalesce(cancelled_at,now())
        WHERE batch_id IN (SELECT id FROM tbm_signature_batches WHERE record_id=$1 AND revision_id<>$2)
        AND NOT EXISTS(SELECT 1 FROM tbm_signature_receipts s WHERE s.request_id=r.id)`,[recordId,input.revisionId]);
      await tx.query(`UPDATE tbm_delivery_attempts SET state='cancelled',payload=NULL WHERE state='queued'
        AND request_id IN(SELECT id FROM tbm_signature_requests WHERE cancelled_at IS NOT NULL)`);
      return { created: true, revisionId: input.revisionId, sequence };
    }).catch(error => { if (isUniqueViolation(error)) throw notFound(); throw error; });
  }

  private async toResponses(tx: Queryable, revisions: RevisionRow[]): Promise<RevisionResponse[]> {
    const refs = await this.referencesFor(
      tx,
      revisions.map((revision) => revision.revision_id)
    );
    return revisions.map((revision) => ({
      recordId: revision.record_id,
      revisionId: revision.revision_id,
      parentRevisionId: revision.parent_revision_id,
      objectId: revision.object_id,
      objectIds: refs.get(revision.revision_id) ?? [revision.object_id],
      deleted: Boolean(revision.deleted),
      sequence: asSequence(revision.sequence),
      createdAt: new Date(revision.created_at).toISOString()
    }));
  }

  async changes(user: ActiveSession, cursor: number, limit: number): Promise<{ changes: RevisionResponse[]; cursor: number }> {
    if (!user.vaultId) throw notFound();
    return userDatabase(this.db, user).transaction(async (tx) => {
      const result = await tx.query<RevisionRow>(
        `SELECT revision_id, record_id, vault_id, parent_revision_id, object_id, deleted, sequence, created_at
         FROM record_revisions WHERE vault_id = $1 AND sequence > $2 ORDER BY sequence ASC LIMIT $3`,
        [user.vaultId, cursor, limit]
      );
      const changes = await this.toResponses(tx, result.rows);
      return { changes, cursor: changes.length ? changes[changes.length - 1]!.sequence : cursor };
    });
  }

  async revisions(user: ActiveSession, recordId: string, cursor: number, limit: number): Promise<{ revisions: RevisionResponse[]; cursor: number }> {
    if (!user.vaultId || !isUuid(recordId)) throw notFound();
    return userDatabase(this.db, user).transaction(async (tx) => {
      const record = await tx.query<RecordRow>(
        "SELECT * FROM records WHERE id = $1 AND owner_user_id = $2 AND vault_id = $3",
        [recordId, user.id, user.vaultId]
      );
      if (!record.rows[0]) throw notFound();
      const result = await tx.query<RevisionRow>(
        `SELECT revision_id, record_id, vault_id, parent_revision_id, object_id, deleted, sequence, created_at
         FROM record_revisions WHERE record_id = $1 AND vault_id = $2 AND sequence > $3 ORDER BY sequence ASC LIMIT $4`,
        [recordId, user.vaultId, cursor, limit]
      );
      const revisions = await this.toResponses(tx, result.rows);
      return { revisions, cursor: revisions.length ? revisions[revisions.length - 1]!.sequence : cursor };
    });
  }
}
