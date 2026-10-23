import type { ActiveSession } from './auth.js';
import { AccountCipher } from './account-cipher.js';
import {
  type Database,
  type Queryable,
  userDatabase,
  isUniqueViolation,
} from './db.js';
import {
  newId,
  newOpaqueToken,
  tokenHash,
  sha256Hex,
  normalizeEmail,
} from './crypto.js';
import { ApiError, notFound, conflict } from './errors.js';
import type { DispatchTrigger } from './dispatch-trigger.js';
import {
  batchSchema,
  employeeSchema,
  employeeImportSchema,
  signaturePng,
  strokesSchema,
  STATEMENT_VERSION,
  SIGNATURE_STATEMENT,
} from './signature-schema.js';
import type { z } from 'zod';

type Row = Record<string, any>;
const invalid = (message: string) =>
  new ApiError(400, 'INVALID_REQUEST', message);
const hash = (value: string) => sha256Hex(Buffer.from(value));
const iso = (value: unknown) =>
  value ? new Date(value as string).toISOString() : null;

export class SignatureService {
  constructor(
    readonly db: Database,
    readonly cipher: AccountCipher,
    readonly origin: string,
    readonly trigger?: DispatchTrigger,
  ) {}

  // Best effort: if the worker cannot be started now, the scheduled run still
  // sends the committed mail.
  private async startDelivery() {
    try {
      await this.trigger?.run();
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'signature_dispatch_trigger_failed',
          message: (error as Error).message,
        }),
      );
    }
  }

  private seal(value: unknown, kind: string, id: string) {
    return this.cipher.seal(JSON.stringify(value), `signatures:${kind}:${id}`);
  }
  private open(value: string, kind: string, id: string): any {
    return JSON.parse(this.cipher.open(value, `signatures:${kind}:${id}`));
  }
  // Writes lock the account row first (app_users → records → requests). Reads
  // only check its state, so one workplace's viewers and its record saves do
  // not queue behind each other.
  private async owner(tx: Queryable, id: string, lock = true) {
    const result = await tx.query<Row>(
      `SELECT id, workplace_id, status, role FROM app_users WHERE id=$1${lock ? ' FOR UPDATE' : ''}`,
      [id],
    );
    const user = result.rows[0];
    if (
      !user ||
      user.role !== 'user' ||
      user.status !== 'active' ||
      !user.workplace_id
    )
      throw new ApiError(
        403,
        'WORKPLACE_REQUIRED',
        '활성 사업장 계정이 필요합니다.',
      );
    return user;
  }
  private scoped<T>(
    user: ActiveSession,
    fn: (tx: Queryable) => Promise<T>,
    readOnly = false,
  ) {
    if (user.role !== 'user' || !user.workplaceId || !user.vaultId)
      throw new ApiError(
        403,
        'WORKPLACE_REQUIRED',
        '사업장 계정으로 이용해 주세요.',
      );
    return userDatabase(this.db, user).transaction(async (tx) => {
      await this.owner(tx, user.id, !readOnly);
      return fn(tx);
    });
  }
  private employee(row: Row) {
    return {
      id: row.id,
      name: this.open(row.name, 'employee-name', row.id),
      email: this.open(row.email, 'employee-email', row.id),
      active: row.active,
      version: row.version,
    };
  }

  async employees(user: ActiveSession) {
    return this.scoped(
      user,
      async (tx) =>
        (
          await tx.query<Row>(
            'SELECT * FROM workplace_employees ORDER BY created_at,id',
          )
        ).rows.map((row) => this.employee(row)),
      true,
    );
  }
  async saveEmployee(
    user: ActiveSession,
    id: string,
    input: z.infer<typeof employeeSchema>,
  ) {
    const email = (input.email ? normalizeEmail(input.email) : '') ?? '';
    if (input.email && !email) throw invalid('이메일을 확인해 주세요.');
    return this.scoped(user, async (tx) => {
      const old = (
        await tx.query<Row>(
          'SELECT * FROM workplace_employees WHERE id=$1 FOR UPDATE',
          [id],
        )
      ).rows[0];
      if (old && input.version !== old.version)
        throw conflict(
          'EMPLOYEE_CONFLICT',
          '직원 정보가 변경되었습니다. 새로 불러와 주세요.',
        );
      if (!old && input.version) throw notFound();
      if (
        !old &&
        Number(
          (
            await tx.query<Row>(
              'SELECT count(*) AS count FROM workplace_employees',
            )
          ).rows[0]!.count,
        ) >= 2000
      )
        throw invalid('사업장 직원 등록 한도는 2,000명입니다.');
      const lookup = this.emailLookup(user, email, id);
      const row = (
        await tx.query<Row>(
          `INSERT INTO workplace_employees(id,owner_user_id,workplace_id,name,email,email_lookup,active)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,email=EXCLUDED.email,email_lookup=EXCLUDED.email_lookup,active=EXCLUDED.active,version=workplace_employees.version+1,updated_at=now() RETURNING *`,
          [
            id,
            user.id,
            user.workplaceId,
            this.seal(input.name, 'employee-name', id),
            this.seal(email, 'employee-email', id),
            lookup,
            input.active,
          ],
        )
      ).rows[0]!;
      if (old && (!input.active || old.email_lookup !== lookup)) {
        await tx.query(
          `UPDATE tbm_signature_requests r SET cancelled_at=coalesce(cancelled_at,now()) WHERE employee_id=$1 AND NOT EXISTS(SELECT 1 FROM tbm_signature_receipts s WHERE s.request_id=r.id)`,
          [id],
        );
        await tx.query(
          `UPDATE tbm_delivery_attempts SET state='cancelled',payload=NULL WHERE state='queued' AND request_id IN(SELECT id FROM tbm_signature_requests WHERE employee_id=$1 AND cancelled_at IS NOT NULL)`,
          [id],
        );
      }
      await this.audit(tx, user.id, 'employee_saved', {
        employeeId: id,
        active: input.active,
      });
      return this.employee(row);
    }).catch((error) => {
      if (isUniqueViolation(error))
        throw conflict(
          'EMPLOYEE_EMAIL_EXISTS',
          '같은 이메일의 활성 직원이 이미 등록되어 있습니다.',
        );
      throw error;
    });
  }

  // Active employees are unique by email. An employee without email gets a
  // per-employee value so the unique index never groups them together.
  private emailLookup(user: ActiveSession, email: string, id: string) {
    return email
      ? hash(`${user.workplaceId}:${this.cipher.lookup(email)}`)
      : hash(`${user.workplaceId}:no-email:${id}`);
  }

  /** Registers many employees at once; any invalid row rejects the whole list. */
  async importEmployees(
    user: ActiveSession,
    input: z.infer<typeof employeeImportSchema>,
  ) {
    const rows = input.employees.map((row, index) => {
      const name = row.name.trim();
      const raw = row.email.trim();
      const email = (raw ? normalizeEmail(raw) : '') ?? '';
      const problems = [];
      if (!name) problems.push('이름이 없습니다.');
      else if (name.length > 120) problems.push('이름은 120자 이하여야 합니다.');
      if (raw && (!email || raw.length > 254 || !employeeSchema.shape.email.safeParse(raw).success))
        problems.push('이메일 형식이 올바르지 않습니다.');
      return { row: index + 1, name, email, problems };
    });
    const seen = new Map<string, number>();
    for (const row of rows) {
      if (!row.email) continue;
      const first = seen.get(row.email);
      if (first) row.problems.push(`${first}행과 이메일이 같습니다.`);
      else seen.set(row.email, row.row);
    }
    return this.scoped(user, async (tx) => {
      const existing = await tx.query<Row>(
        'SELECT email_lookup FROM workplace_employees WHERE active',
      );
      const taken = new Set(existing.rows.map((row) => row.email_lookup as string));
      for (const row of rows)
        if (row.email && taken.has(this.emailLookup(user, row.email, '')))
          row.problems.push('같은 이메일의 활성 직원이 이미 있습니다.');
      const total = Number(
        (await tx.query<Row>('SELECT count(*) AS count FROM workplace_employees')).rows[0]!.count,
      );
      const errors = rows
        .filter((row) => row.problems.length)
        .map((row) => ({ row: row.row, message: row.problems.join(' ') }));
      if (!errors.length && total + rows.length > 2000)
        errors.push({ row: 0, message: '사업장 직원 등록 한도는 2,000명입니다.' });
      if (errors.length) return { created: 0, errors };
      for (const row of rows) {
        const id = newId();
        await tx.query(
          `INSERT INTO workplace_employees(id,owner_user_id,workplace_id,name,email,email_lookup,active) VALUES($1,$2,$3,$4,$5,$6,true)`,
          [
            id,
            user.id,
            user.workplaceId,
            this.seal(row.name, 'employee-name', id),
            this.seal(row.email, 'employee-email', id),
            this.emailLookup(user, row.email, id),
          ],
        );
      }
      await this.audit(tx, user.id, 'employees_imported', { count: rows.length });
      return { created: rows.length, errors: [] as { row: number; message: string }[] };
    });
  }

  private async audit(
    tx: Queryable,
    owner: string,
    action: string,
    details: unknown,
  ) {
    await tx.query(
      'INSERT INTO audit_events(id,target_user_id,action,details) VALUES($1,$2,$3,$4::jsonb)',
      [newId(), owner, action, JSON.stringify(details)],
    );
  }
  private async enqueue(
    tx: Queryable,
    request: Row,
    actionId: string,
    token: string,
    date: string,
  ) {
    const daily = Number(
      (
        await tx.query<Row>(
          "SELECT count(*) AS count FROM tbm_delivery_attempts WHERE requested_at>now()-interval '24 hours' AND error_code IS DISTINCT FROM 'ONSITE_ONLY'",
        )
      ).rows[0]!.count,
    );
    if (daily >= 2000)
      throw new ApiError(
        429,
        'WORKPLACE_MAIL_LIMIT',
        '사업장별 24시간 발송 요청 한도 2,000건에 도달했습니다.',
      );
    const id = newId();
    const recipient = this.open(request.recipient, 'recipient', request.id);
    await tx.query(
      `INSERT INTO tbm_delivery_attempts(id,request_id,owner_user_id,action_id,payload) VALUES($1,$2,$3,$4,$5)`,
      [
        id,
        request.id,
        request.owner_user_id,
        actionId,
        this.seal(
          {
            email: recipient.email,
            name: recipient.name,
            workplaceName: recipient.workplaceName,
            date,
            url: `${this.origin}/participate#${token}`,
          },
          'delivery',
          id,
        ),
      ],
    );
  }
  async createBatch(user: ActiveSession, input: z.infer<typeof batchSchema>) {
    let queued = false;
    const result = await this.scoped(user, async (tx) => {
      const record = (
        await tx.query<Row>('SELECT * FROM records WHERE id=$1 FOR UPDATE', [
          input.recordId,
        ])
      ).rows[0];
      if (
        !record ||
        record.deleted ||
        record.current_revision_id !== input.revisionId
      )
        throw conflict(
          'REVISION_CONFLICT',
          '서버에 저장된 최신 완료본을 다시 확인해 주세요.',
        );
      const snapshot = JSON.stringify(input.snapshot);
      if (Buffer.byteLength(snapshot) > 12 * 1024 * 1024)
        throw invalid('서명용 내용과 사진의 합계는 12MiB 이하여야 합니다.');
      const digest = hash(snapshot);
      // Only the ID and hash are needed; the stored snapshot can be ~16 MB.
      let batch = (
        await tx.query<Row>(
          'SELECT id, snapshot_hash FROM tbm_signature_batches WHERE revision_id=$1',
          [input.revisionId],
        )
      ).rows[0];
      if (batch && batch.snapshot_hash !== digest)
        throw conflict(
          'SNAPSHOT_CONFLICT',
          '이미 발송한 버전의 내용은 바꿀 수 없습니다.',
        );
      const ids = [...new Set(input.employeeIds)].sort();
      const employees = (
        await tx.query<Row>(
          'SELECT * FROM workplace_employees WHERE id=ANY($1::uuid[]) AND active ORDER BY id',
          [ids],
        )
      ).rows;
      if (employees.length !== ids.length)
        throw invalid('활성 직원 명단을 다시 확인해 주세요.');
      if (!batch) {
        const size = Number(
          (
            await tx.query<Row>(
              'SELECT coalesce(sum(octet_length(snapshot)),0) AS size FROM tbm_signature_batches',
            )
          ).rows[0]!.size,
        );
        if (size + Buffer.byteLength(snapshot) * 1.5 > 128 * 1024 * 1024)
          throw new ApiError(
            507,
            'SIGNATURE_QUOTA',
            '서명용 사본 보관 한도 128MiB를 초과합니다.',
          );
        const id = newId();
        batch = (
          await tx.query<Row>(
            `INSERT INTO tbm_signature_batches(id,owner_user_id,workplace_id,vault_id,record_id,revision_id,snapshot,snapshot_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, snapshot_hash`,
            [
              id,
              user.id,
              user.workplaceId,
              user.vaultId,
              input.recordId,
              input.revisionId,
              this.seal(input.snapshot, 'snapshot', id),
              digest,
            ],
          )
        ).rows[0]!;
      }
      for (const employee of employees) {
        const old = (
          await tx.query<Row>(
            'SELECT * FROM tbm_signature_requests WHERE batch_id=$1 AND employee_id=$2 ORDER BY generation DESC LIMIT 1',
            [batch.id, employee.id],
          )
        ).rows[0];
        if (old && !old.cancelled_at) continue;
        // Repeating the original HTTP action never revives a cancelled link.
        if (
          (
            await tx.query(
              'SELECT d.id FROM tbm_delivery_attempts d JOIN tbm_signature_requests r ON r.id=d.request_id WHERE r.batch_id=$1 AND r.employee_id=$2 AND d.action_id=$3',
              [batch.id, employee.id, input.actionId],
            )
          ).rowCount
        )
          continue;
        if (old && Number(old.generation) >= 20)
          throw invalid('이 버전의 직원별 요청 한도에 도달했습니다.');
        const id = newId(),
          token = newOpaqueToken();
        const person = this.employee(employee);
        const request = (
          await tx.query<Row>(
            `INSERT INTO tbm_signature_requests(id,owner_user_id,workplace_id,batch_id,employee_id,recipient,token_hash,expires_at,generation) VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '7 days',$8) RETURNING *`,
            [
              id,
              user.id,
              user.workplaceId,
              batch.id,
              employee.id,
              this.seal(
                { ...person, workplaceName: user.workplaceName ?? '' },
                'recipient',
                id,
              ),
              tokenHash(token).toString('hex'),
              Number(old?.generation ?? 0) + 1,
            ],
          )
        ).rows[0]!;
        // Without an email the request waits for a face-to-face signature.
        // A settled marker row keeps the same action ID from creating it again.
        if (person.email) {
          await this.enqueue(
            tx,
            request,
            input.actionId,
            token,
            input.snapshot.date,
          );
          queued = true;
        } else
          await tx.query(
            `INSERT INTO tbm_delivery_attempts(id,request_id,owner_user_id,action_id,payload,state,error_code) VALUES($1,$2,$3,$4,NULL,'cancelled','ONSITE_ONLY')`,
            [newId(), request.id, request.owner_user_id, input.actionId],
          );
      }
      await this.audit(tx, user.id, 'signature_requested', {
        batchId: batch.id,
        revisionId: input.revisionId,
      });
      return { batchId: batch.id };
    });
    if (queued) await this.startDelivery();
    return result;
  }

  async index(user: ActiveSession, recordId?: string) {
    return this.scoped(
      user,
      async (tx) => ({
        checkedAt: new Date().toISOString(),
        batchIds: (
          await tx.query<Row>(
            'SELECT id FROM tbm_signature_batches WHERE ($1::uuid IS NULL OR record_id=$1) ORDER BY created_at,id',
            [recordId ?? null],
          )
        ).rows.map((row) => row.id as string),
      }),
      true,
    );
  }
  async list(user: ActiveSession, recordId?: string, batchId?: string) {
    return this.scoped(user, (tx) => this.listIn(tx, recordId, batchId), true);
  }
  private async listIn(tx: Queryable, recordId?: string, batchId?: string) {
    const batches = (
      await tx.query<Row>(
        'SELECT * FROM tbm_signature_batches WHERE ($1::uuid IS NULL OR record_id=$1) AND ($2::uuid IS NULL OR id=$2) ORDER BY created_at,id',
        [recordId ?? null, batchId ?? null],
      )
    ).rows;
    const output = [];
    for (const batch of batches) {
      const requests = (
        await tx.query<Row>(
          `SELECT r.*,s.evidence,s.confirmed_at,s.signature_hash,s.statement_version FROM tbm_signature_requests r LEFT JOIN tbm_signature_receipts s ON s.request_id=r.id WHERE batch_id=$1 ORDER BY r.created_at,r.id`,
          [batch.id],
        )
      ).rows;
      const deliveries = (
        await tx.query<Row>(
          'SELECT d.* FROM tbm_delivery_attempts d JOIN tbm_signature_requests r ON r.id=d.request_id WHERE r.batch_id=$1 ORDER BY d.requested_at,d.id',
          [batch.id],
        )
      ).rows;
      const byRequest = new Map<string, Row[]>();
      for (const delivery of deliveries) {
        const entries = byRequest.get(delivery.request_id) ?? [];
        entries.push(delivery);
        byRequest.set(delivery.request_id, entries);
      }
      const members = [];
      for (const request of requests) {
        const attempts = byRequest.get(request.id) ?? [];
        const recipient = this.open(request.recipient, 'recipient', request.id);
        const receipt = request.evidence
          ? this.open(request.evidence, 'receipt', request.id)
          : null;
        members.push({
          id: request.id,
          employeeId: request.employee_id,
          name: recipient.name,
          email: recipient.email,
          expiresAt: iso(request.expires_at),
          cancelledAt: iso(request.cancelled_at),
          viewedAt: iso(request.viewed_at),
          confirmedAt: iso(request.confirmed_at),
          signature: receipt?.png ?? null,
          signatureHash: request.signature_hash ?? null,
          statementVersion: request.statement_version ?? null,
          statement: receipt?.statement ?? null,
          channel: receipt ? (receipt.channel ?? 'email') : null,
          attempts: attempts.filter((a) => a.error_code !== 'ONSITE_ONLY').map((a) => ({
            id: a.id,
            state: a.state,
            requestedAt: iso(a.requested_at),
            sentAt: iso(a.sent_at),
            messageId: a.message_id,
            errorCode: a.error_code,
          })),
        });
      }
      output.push({
        id: batch.id,
        recordId: batch.record_id,
        revisionId: batch.revision_id,
        snapshotHash: batch.snapshot_hash,
        snapshot: this.open(batch.snapshot, 'snapshot', batch.id),
        createdAt: iso(batch.created_at),
        members,
      });
    }
    return {
      version: 1 as const,
      checkedAt: new Date().toISOString(),
      batches: output,
    };
  }

  async action(
    user: ActiveSession,
    id: string,
    action: 'cancel' | 'resend',
    actionId: string,
  ) {
    let queued = false;
    await this.scoped(user, async (tx) => {
      const request = (
        await tx.query<Row>(
          'SELECT * FROM tbm_signature_requests WHERE id=$1',
          [id],
        )
      ).rows[0];
      if (!request) throw notFound();
      if (
        (
          await tx.query(
            'SELECT request_id FROM tbm_signature_receipts WHERE request_id=$1',
            [id],
          )
        ).rowCount
      )
        throw conflict(
          'ALREADY_CONFIRMED',
          '이미 완료한 서명은 변경할 수 없습니다.',
        );
      if (
        action === 'resend' &&
        (
          await tx.query(
            'SELECT id FROM tbm_delivery_attempts WHERE request_id=$1 AND action_id=$2',
            [id, actionId],
          )
        ).rowCount
      )
        return;
      const batch = (
        await tx.query<Row>('SELECT * FROM tbm_signature_batches WHERE id=$1', [
          request.batch_id,
        ])
      ).rows[0]!;
      const record = (
        await tx.query<Row>('SELECT * FROM records WHERE id=$1 FOR UPDATE', [
          batch.record_id,
        ])
      ).rows[0];
      if (action === 'resend') {
        const employee = (
          await tx.query<Row>(
            'SELECT * FROM workplace_employees WHERE id=$1 AND active',
            [request.employee_id],
          )
        ).rows[0];
        if (employee && !this.employee(employee).email)
          throw invalid('이메일이 없는 직원은 현장 서명을 이용해 주세요.');
        if (
          request.cancelled_at ||
          !employee ||
          this.employee(employee).email !==
            this.open(request.recipient, 'recipient', id).email ||
          !record ||
          record.deleted ||
          record.current_revision_id !== batch.revision_id
        )
          throw conflict(
            'REQUEST_CANCELLED',
            '취소되었거나 내용·직원 정보가 변경된 요청입니다.',
          );
        const recent = await tx.query(
          "SELECT id FROM tbm_delivery_attempts WHERE request_id=$1 AND requested_at>now()-interval '60 seconds'",
          [id],
        );
        if (recent.rowCount)
          throw new ApiError(
            429,
            'RESEND_COOLDOWN',
            '1분 뒤 다시 발송해 주세요.',
          );
        const count = Number(
          (
            await tx.query<Row>(
              'SELECT count(*) AS count FROM tbm_delivery_attempts WHERE request_id=$1',
              [id],
            )
          ).rows[0]!.count,
        );
        if (count >= 20) throw invalid('요청별 재발송 한도에 도달했습니다.');
      }
      await tx.query(
        "UPDATE tbm_delivery_attempts SET state='cancelled',payload=NULL WHERE request_id=$1 AND state='queued'",
        [id],
      );
      if (action === 'cancel')
        await tx.query(
          'UPDATE tbm_signature_requests SET cancelled_at=coalesce(cancelled_at,now()) WHERE id=$1',
          [id],
        );
      else {
        const token = newOpaqueToken();
        await tx.query(
          "UPDATE tbm_signature_requests SET token_hash=$2,expires_at=now()+interval '7 days' WHERE id=$1",
          [id, tokenHash(token).toString('hex')],
        );
        await this.enqueue(
          tx,
          request,
          actionId,
          token,
          this.open(batch.snapshot, 'snapshot', batch.id).date,
        );
        queued = true;
      }
      await this.audit(tx, user.id, `signature_${action}`, { requestId: id });
    });
    if (queued) await this.startDelivery();
  }

  /**
   * Issues a short-lived link for signing on the workplace device. It replaces
   * any emailed link for this request, and the receipt records the channel.
   */
  async onsite(user: ActiveSession, id: string) {
    return this.scoped(user, async (tx) => {
      const request = (
        await tx.query<Row>('SELECT * FROM tbm_signature_requests WHERE id=$1', [id])
      ).rows[0];
      if (!request) throw notFound();
      if (
        (await tx.query('SELECT request_id FROM tbm_signature_receipts WHERE request_id=$1', [id]))
          .rowCount
      )
        throw conflict('ALREADY_CONFIRMED', '이미 완료한 서명은 변경할 수 없습니다.');
      const batch = (
        await tx.query<Row>('SELECT id, record_id, revision_id FROM tbm_signature_batches WHERE id=$1', [
          request.batch_id,
        ])
      ).rows[0]!;
      const record = (
        await tx.query<Row>('SELECT current_revision_id, deleted FROM records WHERE id=$1 FOR UPDATE', [
          batch.record_id,
        ])
      ).rows[0];
      const employee = (
        await tx.query<Row>('SELECT id FROM workplace_employees WHERE id=$1 AND active', [
          request.employee_id,
        ])
      ).rows[0];
      if (
        request.cancelled_at ||
        !employee ||
        !record ||
        record.deleted ||
        record.current_revision_id !== batch.revision_id
      )
        throw conflict('REQUEST_CANCELLED', '취소되었거나 내용·직원 정보가 변경된 요청입니다.');
      const token = newOpaqueToken();
      const onsiteTokenHash = tokenHash(token).toString('hex');
      const recipient = this.open(request.recipient, 'recipient', id);
      const updated = (
        await tx.query<Row>(
          "UPDATE tbm_signature_requests SET token_hash=$2,expires_at=now()+interval '30 minutes',recipient=$3 WHERE id=$1 RETURNING expires_at",
          [id, onsiteTokenHash, this.seal({ ...recipient, onsiteTokenHash }, 'recipient', id)],
        )
      ).rows[0]!;
      // Also stop an email being sent right now: the worker settles only
      // 'processing' rows, so a cancelled row is never retried with the
      // now-invalid link.
      await tx.query(
        "UPDATE tbm_delivery_attempts SET state='cancelled',payload=NULL WHERE request_id=$1 AND state IN ('queued','processing')",
        [id],
      );
      await this.audit(tx, user.id, 'signature_onsite_issued', { requestId: id });
      return { token, expiresAt: iso(updated.expires_at) };
    });
  }

  // Only confirm writes evidence and needs the account/record/request locks.
  // Read and view take no row locks; only read loads the large snapshot.
  private async capability<T>(
    token: string,
    mode: 'read' | 'view' | 'confirm',
    fn: (tx: Queryable, request: Row, batch: Row) => Promise<T>,
  ) {
    const lock = mode === 'confirm' ? ' FOR UPDATE' : '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw notFound();
    return this.db.transaction(async (tx) => {
      await tx.query("SELECT set_config('tbm.signature_token',$1,true)", [
        tokenHash(token).toString('hex'),
      ]);
      const found = (
        await tx.query<Row>(
          'SELECT * FROM tbm_signature_requests WHERE token_hash=$1',
          [tokenHash(token).toString('hex')],
        )
      ).rows[0];
      if (!found) throw notFound();
      await this.owner(tx, found.owner_user_id, mode === 'confirm');
      await tx.query("SELECT set_config('tbm.user_id',$1,true)", [
        found.owner_user_id,
      ]);
      const batch = (
        await tx.query<Row>(
          `SELECT id, vault_id, record_id, revision_id, snapshot_hash${mode === 'read' ? ', snapshot' : ''} FROM tbm_signature_batches WHERE id=$1`,
          [found.batch_id],
        )
      ).rows[0]!;
      await tx.query("SELECT set_config('tbm.vault_id',$1,true)", [
        batch.vault_id,
      ]);
      const record = (
        await tx.query<Row>(
          `SELECT current_revision_id, deleted FROM records WHERE id=$1${lock}`,
          [batch.record_id],
        )
      ).rows[0];
      const request = (
        await tx.query<Row>(
          `SELECT *,expires_at>now() AS live FROM tbm_signature_requests WHERE id=$1${lock}`,
          [found.id],
        )
      ).rows[0]!;
      const employee = (
        await tx.query<Row>('SELECT * FROM workplace_employees WHERE id=$1', [
          request.employee_id,
        ])
      ).rows[0];
      if (
        request.token_hash !== tokenHash(token).toString('hex') ||
        request.cancelled_at ||
        !request.live ||
        !employee?.active ||
        !record ||
        record.deleted
      )
        throw new ApiError(
          410,
          'LINK_EXPIRED',
          '만료되거나 취소된 링크입니다. 사업장 담당자에게 새 요청을 받아 주세요.',
        );
      const signed = (
        await tx.query(
          'SELECT request_id FROM tbm_signature_receipts WHERE request_id=$1',
          [request.id],
        )
      ).rowCount;
      if (!signed && record.current_revision_id !== batch.revision_id)
        throw new ApiError(
          410,
          'REVISION_CHANGED',
          'TBM 내용이 변경되었습니다. 새 확인 요청을 받아 주세요.',
        );
      return fn(tx, request, batch);
    });
  }
  async publicRead(token: string) {
    return this.capability(token, 'read', async (tx, request, batch) => {
      const receipt = (
        await tx.query<Row>(
          'SELECT confirmed_at FROM tbm_signature_receipts WHERE request_id=$1',
          [request.id],
        )
      ).rows[0];
      const recipient = this.open(request.recipient, 'recipient', request.id);
      return {
        name: recipient.name,
        workplaceName: recipient.workplaceName,
        snapshot: this.open(batch.snapshot, 'snapshot', batch.id),
        snapshotHash: batch.snapshot_hash,
        statement: SIGNATURE_STATEMENT,
        statementVersion: STATEMENT_VERSION,
        confirmedAt: iso(receipt?.confirmed_at),
        expiresAt: iso(request.expires_at),
      };
    });
  }
  async viewed(token: string) {
    return this.capability(token, 'view', async (tx, request) => {
      await tx.query(
        'UPDATE tbm_signature_requests SET viewed_at=coalesce(viewed_at,now()) WHERE id=$1',
        [request.id],
      );
    });
  }
  async confirm(
    token: string,
    snapshotHash: string,
    statementVersion: string,
    strokes: z.infer<typeof strokesSchema>,
  ) {
    return this.capability(token, 'confirm', async (tx, request, batch) => {
      if (
        snapshotHash !== batch.snapshot_hash ||
        statementVersion !== STATEMENT_VERSION
      )
        throw conflict('DOCUMENT_CHANGED', '확인 내용을 다시 불러와 주세요.');
      const old = (
        await tx.query<Row>(
          'SELECT confirmed_at FROM tbm_signature_receipts WHERE request_id=$1',
          [request.id],
        )
      ).rows[0];
      if (old) return { confirmedAt: iso(old.confirmed_at) };
      let png: string;
      try {
        png = signaturePng(strokes);
      } catch {
        throw invalid('서명을 지운 뒤 직접 다시 입력해 주세요.');
      }
      // The link was issued for signing on the workplace device when its hash
      // matches the one recorded at issuance; otherwise it came by email.
      const channel =
        this.open(request.recipient, 'recipient', request.id).onsiteTokenHash ===
        request.token_hash
          ? 'onsite'
          : 'email';
      const receipt = (
        await tx.query<Row>(
          `INSERT INTO tbm_signature_receipts(request_id,owner_user_id,evidence,signature_hash,snapshot_hash,statement_version) VALUES($1,$2,$3,$4,$5,$6) RETURNING confirmed_at`,
          [
            request.id,
            request.owner_user_id,
            this.seal(
              { png, strokes, statement: SIGNATURE_STATEMENT, channel },
              'receipt',
              request.id,
            ),
            hash(png),
            batch.snapshot_hash,
            STATEMENT_VERSION,
          ],
        )
      ).rows[0]!;
      await tx.query(
        "UPDATE tbm_delivery_attempts SET state='cancelled',payload=NULL WHERE request_id=$1 AND state='queued'",
        [request.id],
      );
      await this.audit(tx, request.owner_user_id, 'signature_confirmed', {
        requestId: request.id,
        snapshotHash: batch.snapshot_hash,
        channel,
      });
      return { confirmedAt: iso(receipt.confirmed_at) };
    });
  }
  async limitPublic(ip: string) {
    const result = await this.db.query<Row>(
      `INSERT INTO auth_rate_limits(scope,subject_hash,window_start,count) VALUES('signature-public',$1,date_trunc('minute',now()),1) ON CONFLICT(scope,subject_hash,window_start) DO UPDATE SET count=auth_rate_limits.count+1 RETURNING count`,
      [hash(ip)],
    );
    if (Number(result.rows[0]!.count) > 300)
      throw new ApiError(
        429,
        'RATE_LIMIT',
        '요청이 많습니다. 잠시 후 다시 시도해 주세요.',
      );
  }
}
