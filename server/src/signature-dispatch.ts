import type { Database } from './db.js';
import type { AccountCipher } from './account-cipher.js';
import type { SignatureMailer, SignatureMail } from './mail.js';
import { sha256Hex, newId } from './crypto.js';

// Run under the dedicated mail worker role. The persistent outbox survives
// API/worker restarts. Uncertain SMTP outcomes require explicit owner resend.
export async function dispatchSignatureMail(
  db: Database,
  cipher: AccountCipher,
  mailer: SignatureMailer,
  sender: string,
  limits = { perMinute: 30, perDay: 15000 },
) {
  await db.query(
    "UPDATE tbm_delivery_attempts SET state='unknown',payload=NULL,error_code='WORKER_INTERRUPTED' WHERE state='processing' AND started_at<now()-interval '5 minutes'",
  );
  const item = await db.transaction(async (tx) => {
    const first = (
      await tx.query<Record<string, any>>(
        "SELECT id,owner_user_id FROM tbm_delivery_attempts WHERE state='queued' AND available_at<=now() ORDER BY requested_at,id LIMIT 1",
      )
    ).rows[0];
    if (!first) return null;
    // Lock owner before checking employee/current revision. Changes commit
    // either before this claim or afterwards; a sent old link is still revoked.
    const user = (
      await tx.query<Record<string, any>>(
        'SELECT id,status,role FROM app_users WHERE id=$1 FOR UPDATE SKIP LOCKED',
        [first.owner_user_id],
      )
    ).rows[0];
    if (!user) return null;
    const candidate = (
      await tx.query<Record<string, any>>(
        "SELECT * FROM tbm_delivery_attempts WHERE id=$1 AND state='queued' AND available_at<=now() FOR UPDATE SKIP LOCKED",
        [first.id],
      )
    ).rows[0];
    if (!candidate) return null;
    const request = (
      await tx.query<Record<string, any>>(
        'SELECT id,batch_id FROM tbm_signature_requests WHERE id=$1',
        [candidate.request_id],
      )
    ).rows[0];
    if (!request) return null;
    await tx.query("SELECT set_config('tbm.user_id',$1,true)", [
      candidate.owner_user_id,
    ]);
    const batch = (
      await tx.query<Record<string, any>>(
        'SELECT id,vault_id,record_id,revision_id FROM tbm_signature_batches WHERE id=$1',
        [request.batch_id],
      )
    ).rows[0];
    if (!batch) return null;
    await tx.query("SELECT set_config('tbm.vault_id',$1,true)", [
      batch.vault_id,
    ]);
    const valid = await tx.query(
      `SELECT r.id FROM tbm_signature_requests r JOIN workplace_employees e ON e.id=r.employee_id JOIN records rec ON rec.id=$2
      WHERE r.id=$1 AND r.cancelled_at IS NULL AND r.expires_at>now() AND e.active AND NOT rec.deleted AND rec.current_revision_id=$3
      AND NOT EXISTS(SELECT 1 FROM tbm_signature_receipts s WHERE s.request_id=r.id)`,
      [request.id, batch.record_id, batch.revision_id],
    );
    if (user?.status !== 'active' || user.role !== 'user' || !valid.rowCount) {
      await tx.query(
        "UPDATE tbm_delivery_attempts SET state='cancelled',payload=NULL WHERE id=$1",
        [candidate.id],
      );
      return { skipped: true } as const;
    }
    const subject = sha256Hex(Buffer.from(sender.toLowerCase()));
    // Shared across instances. The conservative TBM budget leaves capacity
    // for OTP; it is not a guarantee of the SMTP provider's total allowance.
    const rate = (
      await tx.query<Record<string, any>>(
        `INSERT INTO auth_rate_limits(scope,subject_hash,window_start,count) VALUES('signature-send',$1,date_trunc('minute',now()),1)
      ON CONFLICT(scope,subject_hash,window_start) DO UPDATE SET count=auth_rate_limits.count+1 WHERE auth_rate_limits.count<$2 RETURNING count`,
        [subject, limits.perMinute],
      )
    ).rows[0];
    if (!rate) return null;
    const daily = (
      await tx.query<Record<string, any>>(
        "SELECT count(*) AS count FROM tbm_delivery_attempts WHERE started_at>now()-interval '24 hours'",
      )
    ).rows[0];
    if (Number(daily?.count) >= limits.perDay) return null;
    await tx.query(
      "UPDATE tbm_delivery_attempts SET state='processing',started_at=now() WHERE id=$1",
      [candidate.id],
    );
    return {
      id: candidate.id,
      payload: candidate.payload as string,
      owner: candidate.owner_user_id,
      requestId: request.id,
      retry: Number(candidate.retry_number),
    } as const;
  });
  if (!item) return false;
  if ('skipped' in item) return true;
  try {
    const payload = JSON.parse(
      cipher.open(item.payload, `signatures:delivery:${item.id}`),
    ) as SignatureMail;
    const result = await mailer.sendSignature(payload);
    await db.query(
      "UPDATE tbm_delivery_attempts SET state='sent',sent_at=now(),message_id=$2,payload=NULL WHERE id=$1 AND state='processing'",
      [item.id, result.messageId.slice(0, 500)],
    );
  } catch (error) {
    const responseCode = (error as { responseCode?: number }).responseCode;
    // A definite SMTP rejection is a failed attempt. Timeout/disconnect after
    // DATA may already have delivered mail, so never blindly send it twice.
    const definite = typeof responseCode === 'number' && responseCode >= 400;
    await db.transaction(async (tx) => {
      await tx.query('SELECT id FROM app_users WHERE id=$1 FOR UPDATE', [
        item.owner,
      ]);
      const settled = await tx.query(
        "UPDATE tbm_delivery_attempts SET state=$2,error_code=$3,payload=NULL WHERE id=$1 AND state='processing' RETURNING id",
        [
          item.id,
          definite ? 'failed' : 'unknown',
          definite ? `SMTP_${responseCode}` : 'SMTP_UNCERTAIN',
        ],
      );
      // Only explicit 4xx rejection is safe to retry. Preserve every failed
      // attempt; retries share the existing link and are checked again on claim.
      if (
        settled.rowCount &&
        typeof responseCode === 'number' &&
        responseCode >= 400 &&
        responseCode < 500 &&
        item.retry < 2
      ) {
        const id = newId();
        const payload = cipher.seal(
          cipher.open(item.payload, `signatures:delivery:${item.id}`),
          `signatures:delivery:${id}`,
        );
        await tx.query(
          `INSERT INTO tbm_delivery_attempts(id,request_id,owner_user_id,action_id,payload,retry_number,available_at)
          VALUES($1,$2,$3,$4,$5,$6,now()+($7*interval '1 second'))`,
          [
            id,
            item.requestId,
            item.owner,
            newId(),
            payload,
            item.retry + 1,
            item.retry === 0 ? 60 : 300,
          ],
        );
      }
    });
  }
  return true;
}

export interface DrainOptions {
  budgetMs: number;
  stallMs: number;
  idleMs: number;
  pollMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

// One Job execution sends until the queue is empty (a 500-recipient batch takes
// about 20 minutes at 30/min), waiting out the shared per-minute limit. If no
// mail goes out for stallMs (daily limit, other runs taking the quota) it stops
// and leaves the rest for a later run. Cloud Run bills a Job for at least a
// minute, so it also keeps polling for mail queued while the API skipped a
// trigger (MIN_TRIGGER_INTERVAL_MS). Keep the Job task timeout above budgetMs
// plus one SMTP send.
export async function drainSignatureMail(
  db: Database,
  cipher: AccountCipher,
  mailer: SignatureMailer,
  sender: string,
  limits = { perMinute: 30, perDay: 15000 },
  options: Partial<DrainOptions> = {},
) {
  const {
    budgetMs = 30 * 60_000,
    stallMs = 2 * 60_000,
    idleMs = 45_000,
    pollMs = 5_000,
    now = Date.now,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = options;
  const started = now();
  let processed = 0,
    progressed = started;
  while (now() - started < budgetMs) {
    if (await dispatchSignatureMail(db, cipher, mailer, sender, limits)) {
      processed++;
      progressed = now();
      await sleep(Math.ceil(60000 / limits.perMinute));
    } else if (await hasDueMail(db)) {
      if (now() - progressed >= stallMs) break;
      await sleep(pollMs);
    } else if (now() - started < idleMs) await sleep(pollMs);
    else break;
  }
  return processed;
}

async function hasDueMail(db: Database) {
  return Boolean(
    (
      await db.query(
        "SELECT 1 FROM tbm_delivery_attempts WHERE state='queued' AND available_at<=now() LIMIT 1",
      )
    ).rowCount,
  );
}
