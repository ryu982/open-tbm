import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  createTestSystem,
  bootstrapInitialAdmin,
  approveUser,
  requestJson,
} from './support.js';
import type { TestSystem } from './support.js';
import type { Database, Queryable } from '../src/db.js';
import { assertRuntimeDatabase } from '../src/db.js';
import { RecordService } from '../src/records.js';
import { SignatureService } from '../src/signatures.js';
import {
  dispatchSignatureMail,
  drainSignatureMail,
} from '../src/signature-dispatch.js';
import type { SignatureMail } from '../src/mail.js';
import { AccountCipher } from '../src/account-cipher.js';
import { encryptAccounts } from '../src/encrypt-accounts.js';
import { STATEMENT_VERSION } from '../src/signature-schema.js';

const snapshot = {
  version: 1,
  date: '2026-09-29',
  time: '08:00',
  site: '현장',
  place: '작업장',
  work: '설비 점검',
  leader: '반장',
  description: '전원 차단',
  sections: [{ title: '끼임 예방', lines: ['전원 차단 후 작업'] }],
  photos: [],
};
const strokes = [
  [
    [10, 10],
    [100, 60],
    [200, 40],
  ],
];
async function json(response: Response, status = 200): Promise<any> {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}
async function fixture(system: TestSystem, cookie: string) {
  const user = (await system.auth.getActiveSession(cookie.split('=')[1]))!;
  const objectId = randomUUID(),
    recordId = randomUUID(),
    revisionId = randomUUID();
  await system.db.query(
    "INSERT INTO cipher_objects(id,owner_user_id,vault_id,storage_key,bytes,sha256,status) VALUES($1,$2,$3,$4,1,$5,'committed')",
    [objectId, user.id, user.vaultId, objectId, 'a'.repeat(64)],
  );
  await new RecordService(system.runtimeDb).createRevision(user, recordId, {
    revisionId,
    parentRevisionId: null,
    objectId,
    objectIds: [objectId],
  });
  const employee = await json(
    await requestJson(
      system,
      'POST',
      '/api/v1/employees',
      { name: '홍길동', email: 'worker@example.com' },
      cookie,
    ),
    201,
  );
  const input = {
    recordId,
    revisionId,
    snapshot,
    employeeIds: [employee.id],
    actionId: randomUUID(),
  };
  await json(
    await requestJson(system, 'POST', '/api/v1/signatures', input, cookie),
    201,
  );
  const delivery = (
    await system.db.query<any>(
      'SELECT * FROM tbm_delivery_attempts WHERE owner_user_id=$1 ORDER BY requested_at DESC',
      [user.id],
    )
  ).rows[0]!;
  const mail = JSON.parse(
    system.auth.cipher.open(
      delivery.payload,
      `signatures:delivery:${delivery.id}`,
    ),
  ) as SignatureMail;
  return {
    user,
    objectId,
    recordId,
    revisionId,
    employee,
    input,
    delivery,
    token: new URL(mail.url).hash.slice(1),
  };
}
async function workerDatabase(system: TestSystem): Promise<Database> {
  await system.db.instance.exec(
    await readFile(
      new URL('../ops/mail-worker-role.sql', import.meta.url),
      'utf8',
    ),
  );
  const transaction = <T>(fn: (tx: Queryable) => Promise<T>) =>
    system.db.transaction(async (tx) => {
      await tx.query('SET LOCAL ROLE tbm_mail_worker');
      return fn(tx);
    });
  return {
    transaction,
    query: (sql, values) => transaction((tx) => tx.query(sql, values)),
    close: async () => {},
  };
}

test('email invitation records independent send/view/signature events; receipts are immutable and isolated by workplace', async () => {
  const system = await createTestSystem({ signatures: true });
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const owner = await approveUser(system, adminCookie, 'owner@example.com');
    const other = await approveUser(system, adminCookie, 'other@example.com');
    const f = await fixture(system, owner.cookie);
    await json(
      await requestJson(
        system,
        'POST',
        '/api/v1/signatures',
        f.input,
        owner.cookie,
      ),
      201,
    );
    assert.equal(
      (await system.db.query('SELECT id FROM tbm_delivery_attempts')).rowCount,
      1,
      'lost-response retry does not send twice',
    );
    const hidden = await json(
      await requestJson(
        system,
        'GET',
        '/api/v1/employees',
        undefined,
        other.cookie,
      ),
    );
    assert.deepEqual(hidden.employees, []);
    assert.equal(
      (
        await requestJson(
          system,
          'PUT',
          `/api/v1/employees/${f.employee.id}`,
          {
            name: 'attack',
            email: 'worker@example.com',
            active: false,
            version: 1,
          },
          other.cookie,
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await requestJson(
          system,
          'GET',
          '/api/v1/employees',
          undefined,
          adminCookie,
        )
      ).status,
      403,
    );
    assert.equal(
      (await requestJson(system, 'GET', '/api/v1/employees')).status,
      401,
    );
    assert.equal(
      (await system.runtimeDb.query('SELECT * FROM tbm_signature_requests'))
        .rowCount,
      0,
      'no DB scope exposes no requests',
    );
    const visible = await json(
      await requestJson(system, 'POST', '/api/v1/participation/read', {
        token: f.token,
      }),
    );
    assert.deepEqual(visible.snapshot, snapshot);
    assert.equal(visible.confirmedAt, null);
    assert.equal(JSON.stringify(visible).includes('worker@example.com'), false);
    assert.equal(
      (await system.db.query('SELECT * FROM tbm_signature_receipts')).rowCount,
      0,
    );
    assert.equal(
      (
        await system.db.query<any>(
          'SELECT viewed_at FROM tbm_signature_requests',
        )
      ).rows[0].viewed_at,
      null,
      'reading/scanning alone does not record confirmation',
    );
    const before = Date.now();
    assert.equal(
      (
        await requestJson(system, 'POST', '/api/v1/participation/viewed', {
          token: f.token,
        })
      ).status,
      204,
    );
    const worker = await workerDatabase(system);
    await assertRuntimeDatabase(system.runtimeDb);
    await assertRuntimeDatabase(worker, true);
    await assert.rejects(
      worker.query('SELECT * FROM auth_sessions'),
      /permission denied/,
    );
    await assert.rejects(
      worker.query("UPDATE app_users SET status='suspended'"),
      /permission denied/,
    );
    await assert.rejects(assertRuntimeDatabase(worker), /separate/);
    const messages: SignatureMail[] = [];
    await dispatchSignatureMail(
      worker,
      system.auth.cipher,
      {
        sendSignature: async (m) => {
          messages.push(m);
          return { messageId: 'smtp-1' };
        },
      },
      'sender@example.com',
    );
    assert.equal(messages.length, 1);
    assert.equal(messages[0]!.email, 'worker@example.com');
    const payload = {
      token: f.token,
      confirmed: true,
      snapshotHash: visible.snapshotHash,
      statementVersion: STATEMENT_VERSION,
      strokes,
    };
    assert.equal(
      (
        await requestJson(system, 'POST', '/api/v1/participation/confirm', {
          ...payload,
          confirmed: false,
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await requestJson(system, 'POST', '/api/v1/participation/confirm', {
          ...payload,
          strokes: [],
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await requestJson(system, 'POST', '/api/v1/participation/confirm', {
          ...payload,
          snapshotHash: 'b'.repeat(64),
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await requestJson(system, 'POST', '/api/v1/participation/confirm', {
          ...payload,
          confirmedAt: '2000-01-01',
        })
      ).status,
      400,
    );
    const signed = await json(
      await requestJson(
        system,
        'POST',
        '/api/v1/participation/confirm',
        payload,
      ),
    );
    assert.ok(
      Date.parse(signed.confirmedAt) >= before &&
        Date.parse(signed.confirmedAt) <= Date.now(),
    );
    const repeat = await json(
      await requestJson(system, 'POST', '/api/v1/participation/confirm', {
        ...payload,
        strokes: [
          [
            [40, 40],
            [250, 100],
          ],
        ],
      }),
    );
    assert.equal(repeat.confirmedAt, signed.confirmedAt);
    const evidence = await json(
      await requestJson(
        system,
        'GET',
        `/api/v1/signatures?recordId=${f.recordId}`,
        undefined,
        owner.cookie,
      ),
    );
    const member = evidence.batches[0].members[0];
    assert.equal(member.attempts[0].state, 'sent');
    assert.ok(member.attempts[0].sentAt);
    assert.ok(member.viewedAt);
    assert.equal(member.confirmedAt, signed.confirmedAt);
    assert.match(member.signature, /^data:image\/png;base64,iVBOR/);
    assert.equal(
      (
        await json(
          await requestJson(
            system,
            'GET',
            `/api/v1/signatures?recordId=${f.recordId}`,
            undefined,
            other.cookie,
          ),
        )
      ).batches.length,
      0,
    );
    assert.equal(
      (
        await requestJson(
          system,
          'GET',
          '/api/v1/signatures',
          undefined,
          owner.cookie,
        )
      ).status,
      400,
      'an unfiltered list would return every stored photo snapshot',
    );
    await assert.rejects(
      system.runtimeDb.transaction(async (tx) => {
        await tx.query("SELECT set_config('tbm.user_id',$1,true)", [f.user.id]);
        await tx.query('UPDATE tbm_signature_receipts SET confirmed_at=now()');
      }),
      /permission denied/,
    );
    assert.equal(
      (
        await requestJson(
          system,
          'POST',
          `/api/v1/signatures/${member.id}/action`,
          { action: 'cancel', actionId: randomUUID() },
          owner.cookie,
        )
      ).status,
      409,
    );
    const encrypted = await system.db.query<any>(
      'SELECT evidence FROM tbm_signature_receipts',
    );
    assert.match(encrypted.rows[0].evidence, /^acct1\./);
    assert.ok(!encrypted.rows[0].evidence.includes('png'));
    // Retiring an old key must preserve all employee, snapshot and receipt data.
    const rotated = new AccountCipher({
      ...system.config,
      accountActiveKeyId: 'next',
      accountEncryptionKeys: {
        ...system.config.accountEncryptionKeys,
        next: randomBytes(32),
      },
    });
    await encryptAccounts(system.db, rotated);
    const after = await new SignatureService(
      system.runtimeDb,
      rotated,
      system.config.appOrigin!,
    ).list(f.user, f.recordId);
    assert.equal(after.batches[0]!.members[0]!.signature, member.signature);
    assert.equal(after.batches[0]!.members[0]!.confirmedAt, signed.confirmedAt);
  } finally {
    await system.close();
  }
});

test('resend rotates links; employee edits and record revisions revoke pending requests while preserving history', async () => {
  const system = await createTestSystem({ signatures: true });
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const owner = await approveUser(system, adminCookie, 'owner@example.com');
    const f = await fixture(system, owner.cookie);
    const action = { action: 'resend', actionId: randomUUID() };
    assert.equal(
      (
        await requestJson(
          system,
          'POST',
          `/api/v1/signatures/${f.delivery.request_id}/action`,
          action,
          owner.cookie,
        )
      ).status,
      429,
    );
    await system.db.query(
      "UPDATE tbm_delivery_attempts SET requested_at=now()-interval '2 minutes'",
    );
    assert.equal(
      (
        await requestJson(
          system,
          'POST',
          `/api/v1/signatures/${f.delivery.request_id}/action`,
          action,
          owner.cookie,
        )
      ).status,
      204,
    );
    assert.equal(
      (
        await requestJson(
          system,
          'POST',
          `/api/v1/signatures/${f.delivery.request_id}/action`,
          action,
          owner.cookie,
        )
      ).status,
      204,
    );
    assert.equal(
      (await system.db.query('SELECT id FROM tbm_delivery_attempts')).rowCount,
      2,
    );
    assert.equal(
      (
        await requestJson(system, 'POST', '/api/v1/participation/read', {
          token: f.token,
        })
      ).status,
      404,
    );
    const employee = await json(
      await requestJson(
        system,
        'PUT',
        `/api/v1/employees/${f.employee.id}`,
        { name: '홍길동', email: 'new@example.com', active: true, version: 1 },
        owner.cookie,
      ),
    );
    assert.equal(employee.version, 2);
    assert.equal(
      (
        await requestJson(
          system,
          'PUT',
          `/api/v1/employees/${employee.id}`,
          {
            name: '홍길동',
            email: 'old@example.com',
            active: true,
            version: 1,
          },
          owner.cookie,
        )
      ).status,
      409,
    );
    await json(
      await requestJson(
        system,
        'POST',
        '/api/v1/signatures',
        { ...f.input, actionId: randomUUID() },
        owner.cookie,
      ),
      201,
    );
    const requests = (
      await system.db.query<any>(
        'SELECT * FROM tbm_signature_requests ORDER BY generation',
      )
    ).rows;
    assert.equal(requests.length, 2);
    assert.ok(requests[0].cancelled_at);
    assert.equal(requests[1].cancelled_at, null);
    const nextRevision = randomUUID();
    await new RecordService(system.runtimeDb).createRevision(
      f.user,
      f.recordId,
      {
        revisionId: nextRevision,
        parentRevisionId: f.revisionId,
        objectId: f.objectId,
        objectIds: [f.objectId],
      },
    );
    assert.equal(
      (
        await system.db.query(
          'SELECT id FROM tbm_signature_requests WHERE cancelled_at IS NULL',
        )
      ).rowCount,
      0,
    );
    assert.equal(
      (
        await system.db.query(
          "SELECT id FROM tbm_delivery_attempts WHERE state='queued'",
        )
      ).rowCount,
      0,
    );
    assert.equal(
      (
        await requestJson(
          system,
          'POST',
          '/api/v1/signatures',
          { ...f.input, actionId: randomUUID() },
          owner.cookie,
        )
      ).status,
      409,
    );
  } finally {
    await system.close();
  }
});

test('durable worker bounds retries and never automatically retries uncertain SMTP delivery', async () => {
  const system = await createTestSystem({ signatures: true });
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const owner = await approveUser(system, adminCookie, 'owner@example.com');
    await fixture(system, owner.cookie);
    const worker = await workerDatabase(system);
    let sends = 0;
    const transient = {
      sendSignature: async () => {
        sends++;
        throw Object.assign(new Error('temporary private error'), {
          responseCode: 451,
        });
      },
    };
    for (let i = 0; i < 3; i++) {
      await system.db.query(
        "UPDATE tbm_delivery_attempts SET available_at=now()-interval '1 minute'",
      );
      assert.equal(
        await dispatchSignatureMail(
          worker,
          system.auth.cipher,
          transient,
          'sender@example.com',
        ),
        true,
      );
    }
    assert.equal(sends, 3);
    assert.equal(
      await dispatchSignatureMail(
        worker,
        system.auth.cipher,
        transient,
        'sender@example.com',
      ),
      false,
    );
    const failed = (
      await system.db.query<any>(
        'SELECT state,error_code,payload FROM tbm_delivery_attempts',
      )
    ).rows;
    assert.equal(failed.length, 3);
    assert.ok(
      failed.every(
        (r) =>
          r.state === 'failed' &&
          r.error_code === 'SMTP_451' &&
          r.payload === null,
      ),
    );
    assert.equal(
      (
        await requestJson(
          system,
          'POST',
          '/api/v1/employees',
          { name: '중복', email: 'worker@example.com' },
          owner.cookie,
        )
      ).status,
      409,
    );
    await system.db.query('UPDATE workplace_employees SET active=false');
    await fixture(system, owner.cookie);
    await dispatchSignatureMail(
      worker,
      system.auth.cipher,
      {
        sendSignature: async () => {
          throw new Error('timeout with secret details');
        },
      },
      'sender@example.com',
    );
    assert.equal(
      (
        await system.db.query(
          "SELECT id FROM tbm_delivery_attempts WHERE state='unknown' AND error_code='SMTP_UNCERTAIN' AND payload IS NULL",
        )
      ).rowCount,
      1,
    );
    assert.equal(
      (
        await system.db.query(
          "SELECT id FROM tbm_delivery_attempts WHERE state='queued'",
        )
      ).rowCount,
      0,
    );
  } finally {
    await system.close();
  }
});

test('expiry, suspension and foreign origins fail closed; the worker retains rate-limited mail and recovers interrupted claims', async () => {
  const system = await createTestSystem({ signatures: true });
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const owner = await approveUser(system, adminCookie, 'owner@example.com');
    const f = await fixture(system, owner.cookie);
    const worker = await workerDatabase(system);
    const foreign = await system.app.request(
      'https://api.tbm.test/api/v1/participation/read',
      {
        method: 'POST',
        headers: {
          origin: 'https://foreign.invalid',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ token: f.token }),
      },
    );
    assert.equal(foreign.status, 403);
    assert.equal(
      (await requestJson(system, 'GET', '/api/v1/participation/confirm'))
        .status,
      404,
    );
    await system.db.query(
      "UPDATE tbm_signature_requests SET expires_at=now()-interval '1 second'",
    );
    assert.equal(
      (
        await requestJson(system, 'POST', '/api/v1/participation/read', {
          token: f.token,
        })
      ).status,
      410,
    );
    await system.db.query(
      "UPDATE tbm_signature_requests SET expires_at=now()+interval '1 day'",
    );
    await system.db.query(
      "UPDATE app_users SET status='suspended' WHERE id=$1",
      [f.user.id],
    );
    assert.equal(
      (
        await requestJson(system, 'POST', '/api/v1/participation/read', {
          token: f.token,
        })
      ).status,
      403,
    );
    await system.db.query("UPDATE app_users SET status='active' WHERE id=$1", [
      f.user.id,
    ]);
    const mailer = {
      sendSignature: async () => {
        throw new Error('must not send');
      },
    };
    assert.equal(
      await dispatchSignatureMail(
        worker,
        system.auth.cipher,
        mailer,
        'sender@example.com',
        { perMinute: 30, perDay: 0 },
      ),
      false,
    );
    assert.equal(
      (
        await system.db.query(
          "SELECT id FROM tbm_delivery_attempts WHERE state='queued' AND payload IS NOT NULL",
        )
      ).rowCount,
      1,
    );
    await system.db.query(
      "UPDATE tbm_delivery_attempts SET state='processing',started_at=now()-interval '6 minutes'",
    );
    assert.equal(
      await dispatchSignatureMail(
        worker,
        system.auth.cipher,
        mailer,
        'sender@example.com',
      ),
      false,
    );
    assert.equal(
      (
        await system.db.query(
          "SELECT id FROM tbm_delivery_attempts WHERE state='unknown' AND payload IS NULL AND error_code='WORKER_INTERRUPTED'",
        )
      ).rowCount,
      1,
    );
    system.config.signaturesEnabled = false;
    assert.equal(
      (
        await requestJson(system, 'POST', '/api/v1/participation/read', {
          token: f.token,
        })
      ).status,
      503,
    );
  } finally {
    await system.close();
  }
});

test('workers without email sign face to face on a short-lived link and the receipt records the channel', async () => {
  const system = await createTestSystem({ signatures: true });
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const owner = await approveUser(system, adminCookie, 'onsite-owner@example.com');
    const f = await fixture(system, owner.cookie);
    const first = await json(
      await requestJson(system, 'POST', '/api/v1/employees', { name: '일용직 갑', email: '' }, owner.cookie),
      201,
    );
    const second = await json(
      await requestJson(system, 'POST', '/api/v1/employees', { name: '일용직 을' }, owner.cookie),
      201,
    );
    assert.equal(first.email, '');
    assert.equal(second.email, '', 'several employees may have no email');
    await json(
      await requestJson(
        system,
        'POST',
        '/api/v1/signatures',
        { ...f.input, employeeIds: [f.employee.id, first.id], actionId: randomUUID() },
        owner.cookie,
      ),
      201,
    );
    const listed = await json(
      await requestJson(system, 'GET', `/api/v1/signatures?recordId=${f.recordId}`, undefined, owner.cookie),
    );
    const member = listed.batches[0].members.find((item: any) => item.employeeId === first.id);
    assert.deepEqual(member.attempts, [], 'no email is queued for a worker without one');
    assert.equal(
      (await requestJson(system, 'POST', `/api/v1/signatures/${member.id}/action`, { action: 'resend', actionId: randomUUID() }, owner.cookie)).status,
      400,
    );
    const issued = await json(
      await requestJson(system, 'POST', `/api/v1/signatures/${member.id}/onsite`, undefined, owner.cookie),
    );
    assert.match(issued.token, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(new Date(issued.expiresAt).getTime() - Date.now() <= 31 * 60 * 1000);
    const visible = await json(
      await requestJson(system, 'POST', '/api/v1/participation/read', { token: issued.token }),
    );
    assert.equal(visible.name, '일용직 갑');
    await json(
      await requestJson(system, 'POST', '/api/v1/participation/confirm', {
        token: issued.token,
        confirmed: true,
        snapshotHash: visible.snapshotHash,
        statementVersion: STATEMENT_VERSION,
        strokes,
      }),
    );
    await json(
      await requestJson(system, 'POST', '/api/v1/participation/confirm', {
        token: f.token,
        confirmed: true,
        snapshotHash: visible.snapshotHash,
        statementVersion: STATEMENT_VERSION,
        strokes,
      }),
    );
    const after = await json(
      await requestJson(system, 'GET', `/api/v1/signatures?recordId=${f.recordId}`, undefined, owner.cookie),
    );
    const channels = Object.fromEntries(
      after.batches[0].members.map((item: any) => [item.employeeId, item.channel]),
    );
    assert.equal(channels[first.id], 'onsite');
    assert.equal(channels[f.employee.id], 'email');
    assert.equal(
      (await requestJson(system, 'POST', `/api/v1/signatures/${member.id}/onsite`, undefined, owner.cookie)).status,
      409,
      'a confirmed signature cannot be reissued',
    );
  } finally {
    await system.close();
  }
});

test('bulk employee import is all-or-nothing and reports every bad row', async () => {
  const system = await createTestSystem({ signatures: true });
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const owner = await approveUser(system, adminCookie, 'import-owner@example.com');
    await json(
      await requestJson(system, 'POST', '/api/v1/employees', { name: '기존', email: 'taken@example.com' }, owner.cookie),
      201,
    );
    const rejected = await json(
      await requestJson(
        system,
        'POST',
        '/api/v1/employees/import',
        {
          employees: [
            { name: '김안전', email: 'a@example.com' },
            { name: '', email: 'b@example.com' },
            { name: '이현장', email: 'not-an-email' },
            { name: '박중복', email: 'A@example.com' },
            { name: '최기존', email: 'taken@example.com' },
            { name: '이메일 없음', email: '' },
          ],
        },
        owner.cookie,
      ),
    );
    assert.equal(rejected.created, 0);
    assert.deepEqual(rejected.errors.map((error: any) => error.row), [2, 3, 4, 5]);
    assert.equal(
      (await json(await requestJson(system, 'GET', '/api/v1/employees', undefined, owner.cookie))).employees.length,
      1,
      'nothing is inserted when any row is invalid',
    );
    const accepted = await json(
      await requestJson(
        system,
        'POST',
        '/api/v1/employees/import',
        { employees: [{ name: '김안전', email: 'a@example.com' }, { name: '이메일 없음', email: '' }] },
        owner.cookie,
      ),
    );
    assert.deepEqual(accepted, { created: 2, errors: [] });
    const names = (await json(await requestJson(system, 'GET', '/api/v1/employees', undefined, owner.cookie))).employees.map((employee: any) => employee.name);
    assert.deepEqual(names.sort(), ['기존', '김안전', '이메일 없음'].sort());
  } finally {
    await system.close();
  }
});

test('a no-email request is not revived by retrying its action and face-to-face issuance stops in-flight email', async () => {
  const system = await createTestSystem({ signatures: true });
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const owner = await approveUser(system, adminCookie, 'retry-owner@example.com');
    const f = await fixture(system, owner.cookie);
    const worker = await json(
      await requestJson(system, 'POST', '/api/v1/employees', { name: '일용직', email: '' }, owner.cookie),
      201,
    );
    const input = { ...f.input, employeeIds: [worker.id], actionId: randomUUID() };
    await json(await requestJson(system, 'POST', '/api/v1/signatures', input, owner.cookie), 201);
    const list = async () =>
      (await json(await requestJson(system, 'GET', `/api/v1/signatures?recordId=${f.recordId}`, undefined, owner.cookie)))
        .batches[0].members;
    const member = (await list()).find((item: any) => item.employeeId === worker.id);
    assert.deepEqual(member.attempts, [], 'the idempotency marker is not shown as a delivery');
    await requestJson(system, 'POST', `/api/v1/signatures/${member.id}/action`, { action: 'cancel', actionId: randomUUID() }, owner.cookie);
    await json(await requestJson(system, 'POST', '/api/v1/signatures', input, owner.cookie), 201);
    const after = (await list()).filter((item: any) => item.employeeId === worker.id);
    assert.equal(after.length, 1, 'a retried action does not create a new request');
    assert.ok(after[0].cancelledAt);

    // An email delivery being sent when face-to-face signing starts.
    await system.db.query("UPDATE tbm_delivery_attempts SET state='processing' WHERE id=$1", [f.delivery.id]);
    const emailMember = (await list()).find((item: any) => item.employeeId === f.employee.id);
    await json(await requestJson(system, 'POST', `/api/v1/signatures/${emailMember.id}/onsite`, undefined, owner.cookie));
    const state = await system.db.query<{ state: string }>('SELECT state FROM tbm_delivery_attempts WHERE id=$1', [f.delivery.id]);
    assert.equal(state.rows[0]!.state, 'cancelled');
  } finally {
    await system.close();
  }
});

test('queued mail starts the worker after commit; a failed start leaves the mail for the scheduled run', async (t) => {
  let runs = 0,
    fail = false;
  const system = await createTestSystem({
    signatures: true,
    dispatchTrigger: {
      run: async () => {
        runs++;
        if (fail) throw new Error('job unavailable');
      },
    },
  });
  const logged = t.mock.method(console, 'error', () => {});
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const owner = await approveUser(system, adminCookie, 'owner@example.com');
    const f = await fixture(system, owner.cookie);
    assert.equal(runs, 1);
    await json(
      await requestJson(system, 'POST', '/api/v1/signatures', f.input, owner.cookie),
      201,
    );
    assert.equal(runs, 1, 'a repeated action queues and starts nothing');
    await system.db.query(
      "UPDATE tbm_delivery_attempts SET requested_at=now()-interval '2 minutes'",
    );
    fail = true;
    const path = `/api/v1/signatures/${f.delivery.request_id}/action`;
    assert.equal(
      (
        await requestJson(
          system,
          'POST',
          path,
          { action: 'resend', actionId: randomUUID() },
          owner.cookie,
        )
      ).status,
      204,
    );
    assert.equal(runs, 2);
    assert.equal(
      (
        await system.db.query(
          "SELECT id FROM tbm_delivery_attempts WHERE state='queued' AND payload IS NOT NULL",
        )
      ).rowCount,
      1,
    );
    assert.ok(
      logged.mock.calls.some((call) =>
        String(call.arguments[0]).includes('signature_dispatch_trigger_failed'),
      ),
    );
    assert.equal(
      (
        await requestJson(
          system,
          'POST',
          path,
          { action: 'cancel', actionId: randomUUID() },
          owner.cookie,
        )
      ).status,
      204,
    );
    assert.equal(runs, 2, 'cancelling queues nothing');
  } finally {
    await system.close();
  }
});

test('one worker run waits out the per-minute limit, drains the queue and picks up mail queued while it idles', async () => {
  const system = await createTestSystem({ signatures: true });
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const owner = await approveUser(system, adminCookie, 'owner@example.com');
    const f = await fixture(system, owner.cookie);
    const worker = await workerDatabase(system);
    const plain = system.auth.cipher.open(
      f.delivery.payload,
      `signatures:delivery:${f.delivery.id}`,
    );
    const queueCopy = async () => {
      const id = randomUUID();
      await system.db.query(
        'INSERT INTO tbm_delivery_attempts(id,request_id,owner_user_id,action_id,payload) VALUES($1,$2,$3,$4,$5)',
        [
          id,
          f.delivery.request_id,
          f.delivery.owner_user_id,
          randomUUID(),
          system.auth.cipher.seal(plain, `signatures:delivery:${id}`),
        ],
      );
    };
    await queueCopy();
    await queueCopy();
    const sent: string[] = [];
    const mailer = {
      sendSignature: async (mail: SignatureMail) => {
        sent.push(mail.email);
        return { messageId: `<${sent.length}@test>` };
      },
    };
    let clock = 0,
      polls = 0;
    const options = {
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
        // The database minute does not move with the fake clock; a poll
        // stands in for the next rate-limit window.
        if (ms === 5000) {
          polls++;
          await system.db.query(
            "DELETE FROM auth_rate_limits WHERE scope='signature-send'",
          );
        }
      },
    };
    const limits = { perMinute: 1, perDay: 15000 };
    assert.equal(
      await drainSignatureMail(
        worker,
        system.auth.cipher,
        mailer,
        'sender@example.com',
        limits,
        options,
      ),
      3,
      'more than one minute of mail goes out in the same run',
    );
    assert.equal(polls, 2, 'each rate-limited claim waits for the next window');

    clock = 0;
    let queuedLate = false;
    const late = await drainSignatureMail(
      worker,
      system.auth.cipher,
      mailer,
      'sender@example.com',
      { perMinute: 30, perDay: 15000 },
      {
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
          if (!queuedLate && clock >= 30_000) {
            queuedLate = true;
            await queueCopy();
          }
        },
      },
    );
    assert.equal(late, 1, 'mail queued during the idle window is sent');
    assert.ok(clock >= 45_000);

    await queueCopy();
    clock = 0;
    assert.equal(
      await drainSignatureMail(
        worker,
        system.auth.cipher,
        mailer,
        'sender@example.com',
        { perMinute: 30, perDay: 0 },
        { now: () => clock, sleep: async (ms: number) => void (clock += ms) },
      ),
      0,
    );
    assert.equal(clock, 2 * 60_000, 'a queue blocked by the daily limit stops the run');
    assert.equal(sent.length, 4);
    assert.equal(
      (
        await system.db.query(
          "SELECT id FROM tbm_delivery_attempts WHERE state='queued' AND payload IS NOT NULL",
        )
      ).rowCount,
      1,
    );
  } finally {
    await system.close();
  }
});
