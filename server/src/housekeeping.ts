import type { Database } from "./db.js";

/**
 * Removes short-lived authentication material and scrubs expired, unapproved registration metadata.
 * Audit rows remain, but no longer point to an email/name/organization record after the request expires.
 */
export async function cleanupExpiredAuthentication(db: Database, now = new Date()): Promise<{ challenges: number; registrations: number }> {
  return db.transaction(async (tx) => {
    const challenges = await tx.query("DELETE FROM auth_challenges WHERE expires_at < $1", [now]);
    await tx.query("DELETE FROM pending_status_tokens WHERE expires_at < $1 OR revoked_at IS NOT NULL", [now]);
    await tx.query("DELETE FROM auth_sessions WHERE expires_at < $1 AND (revoked_at IS NOT NULL OR expires_at < $2)", [
      now,
      new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)
    ]);
    await tx.query("DELETE FROM auth_rate_limits WHERE window_start < $1", [new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000)]);
    await tx.query("DELETE FROM auth_subject_locks WHERE updated_at < $1", [new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000)]);
    const expired = await tx.query<{ id: string }>(
      `SELECT id FROM registration_requests
       WHERE status IN ('email_unverified', 'pending_approval', 'rejected', 'cancelled') AND expires_at < $1 FOR UPDATE`,
      [now]
    );
    if (expired.rowCount) {
      const ids = expired.rows.map((row) => row.id);
      const deletePlaceholders = ids.map((_, index) => `$${index + 1}`).join(", ");
      const updatePlaceholders = ids.map((_, index) => `$${index + 2}`).join(", ");
      await tx.query(`DELETE FROM pending_status_tokens WHERE registration_request_id IN (${deletePlaceholders})`, ids);
      await tx.query(
        `UPDATE registration_requests
         SET status = 'expired', email = 'expired:' || id::text, normalized_email = 'expired:' || id::text,
             name = NULL, organization = NULL, version = version + 1, updated_at = $1
         WHERE id IN (${updatePlaceholders})`,
        [now, ...ids]
      );
    }
    return { challenges: challenges.rowCount, registrations: expired.rowCount };
  });
}
