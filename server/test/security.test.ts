import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { AccountCipher } from '../src/account-cipher.js';
import { assertRuntimeDatabase, userDatabase } from '../src/db.js';
import { encryptAccounts } from '../src/encrypt-accounts.js';
import { runMigrations } from '../src/migrations.js';
import { bytesToJSON } from '../../lib/vault/api.ts';
import {
  createVault,
  encodeObject,
  sealObject,
} from '../../lib/vault/crypto.ts';
import {
  createTestSystem,
  bootstrapInitialAdmin,
  reauthAdmin,
  requestJson,
  requestOtp,
  verifyOtp,
  makePendingRegistration,
  cookieOf,
  PGliteDatabase,
} from './support.js';

test('account fields use distinct row-bound keys, reject tampering, and support retained rotation keys', () => {
  const key = randomBytes(32),
    lookup = randomBytes(32);
  const cipher = new AccountCipher({
    accountEncryptionKeys: { first: key },
    accountActiveKeyId: 'first',
    accountLookupKey: lookup,
  });
  const email = 'private@example.test',
    context = 'app_users:alice:email';
  const sealed = cipher.seal(email, context);
  assert.ok(!sealed.includes(email));
  assert.equal(cipher.open(sealed, context), email);
  assert.notEqual(cipher.seal(email, context), sealed);
  assert.throws(() => cipher.open(sealed, 'app_users:bob:email'));
  const parts = sealed.split('.');
  parts[3] = (parts[3]![0] === 'A' ? 'B' : 'A') + parts[3]!.slice(1);
  assert.throws(() => cipher.open(parts.join('.'), context));
  assert.throws(() => cipher.open(email, context));
  const rotated = new AccountCipher({
    accountEncryptionKeys: { first: key, second: randomBytes(32) },
    accountActiveKeyId: 'second',
    accountLookupKey: lookup,
  });
  assert.equal(rotated.open(sealed, context), email);
  assert.match(rotated.seal(email, context), /^acct1\.second\./);
  assert.equal(rotated.lookup(' PRIVATE@example.test '), cipher.lookup(email));
  assert.throws(() => new AccountCipher({}));
});

test('one shared account per workplace; other workplaces and operators cannot access its vault', async () => {
  const system = await createTestSystem();
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    assert.equal(
      (
        await requestJson(
          system,
          'GET',
          '/api/v1/admin/users',
          undefined,
          adminCookie,
        )
      ).status,
      403,
    );
    await reauthAdmin(system, adminCookie);
    const createSite = async (name: string) => {
      const response = await requestJson(
        system,
        'POST',
        '/api/v1/admin/workplaces',
        { name },
        adminCookie,
      );
      assert.equal(response.status, 201);
      return (await response.json()) as { id: string; name: string };
    };
    const north = await createSite('북부 비공개 사업장'),
      south = await createSite('남부 비공개 사업장');
    const enroll = async (email: string, workplaceId: string) => {
      const pending = await makePendingRegistration(
        system,
        email,
      );
      const decision = await requestJson(
        system,
        'POST',
        `/api/v1/admin/registration-requests/${pending.id}/decision`,
        { decision: 'approved', version: 2, workplaceId },
        adminCookie,
      );
      assert.equal(decision.status, 204);
      const id = await requestOtp(system, email, 'login');
      const login = await verifyOtp(
        system,
        id,
        system.mailbox.last(email, 'login'),
      );
      assert.equal(login.status, 200);
      const user = (
        (await login.json()) as {
          user: {
            id: string;
            vaultId: string;
            workplaceId: string;
            workplaceName: string;
            role: string;
          };
        }
      ).user;
      assert.equal(user.role, 'user');
      return { ...user, cookie: cookieOf(login), email };
    };
    const alice = await enroll('north-shared@example.test', north.id);
    const bob = await enroll('south-shared@example.test', south.id);
    assert.equal(alice.workplaceName, north.name);
    assert.equal(bob.workplaceName, south.name);
    for (const user of [alice, bob]) {
      const me = await requestJson(system, 'GET', '/api/v1/me', undefined, user.cookie);
      assert.equal(me.status, 200);
      assert.equal(((await me.json()) as { user: { workplaceName: string } }).user.workplaceName, user.workplaceName);
    }
    assert.notEqual(alice.vaultId, bob.vaultId);
    const duplicate = await makePendingRegistration(
      system,
      'north-duplicate@example.test',
    );
    const duplicateDecision = () =>
      requestJson(
        system,
        'POST',
        `/api/v1/admin/registration-requests/${duplicate.id}/decision`,
        { decision: 'approved', version: 2, workplaceId: north.id },
        adminCookie,
      );
    const rejected = await duplicateDecision();
    assert.equal(rejected.status, 409);
    assert.equal(
      ((await rejected.json()) as { code: string }).code,
      'WORKPLACE_ACCOUNT_EXISTS',
    );
    assert.equal(
      (
        await system.db.query(
          'SELECT * FROM app_users WHERE workplace_id = $1',
          [north.id],
        )
      ).rowCount,
      1,
    );
    for (const path of [
      '/api/v1/admin/users',
      '/api/v1/admin/workplaces',
      '/api/v1/admin/registration-requests',
    ]) {
      assert.equal(
        (await requestJson(system, 'GET', path, undefined, alice.cookie))
          .status,
        403,
      );
    }
    assert.equal(
      (
        await requestJson(
          system,
          'POST',
          `/api/v1/admin/users/${bob.id}/status`,
          { status: 'suspended' },
          alice.cookie,
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await requestJson(
          system,
          'POST',
          `/api/v1/admin/users/${alice.id}/scope`,
          { workplaceId: south.id },
          adminCookie,
        )
      ).status,
      409,
    );
    // Compatibility with pre-workplace accounts and pending requests: initial
    // assignment is allowed, while occupied destinations and moves are not.
    const legacySite = await createSite('기존 계정 사업장');
    const legacy = await enroll(
      'legacy-shared@example.test',
      legacySite.id,
    );
    await system.db.query(
      'UPDATE app_users SET workplace_id = NULL WHERE id = $1',
      [legacy.id],
    );
    assert.equal(
      (await requestJson(system, 'GET', '/api/v1/me', undefined, legacy.cookie))
        .status,
      401,
    );
    assert.equal(
      (
        await requestJson(
          system,
          'POST',
          `/api/v1/admin/users/${legacy.id}/scope`,
          { workplaceId: north.id },
          adminCookie,
        )
      ).status,
      409,
    );
    assert.equal(
      (
        await requestJson(
          system,
          'POST',
          `/api/v1/admin/users/${legacy.id}/scope`,
          { workplaceId: legacySite.id },
          adminCookie,
        )
      ).status,
      204,
    );
    assert.equal(
      (await requestJson(system, 'GET', '/api/v1/me', undefined, legacy.cookie))
        .status,
      401,
      'assignment must revoke old sessions',
    );
    const pendingSite = await createSite('기존 신청 사업장');
    const pendingLegacy = await makePendingRegistration(
      system,
      'legacy-pending@example.test',
    );
    await system.db.query(
      'UPDATE registration_requests SET workplace_id = NULL, organization = NULL WHERE id = $1',
      [pendingLegacy.id],
    );
    const approvalPath = `/api/v1/admin/registration-requests/${pendingLegacy.id}/decision`;
    assert.equal(
      (
        await requestJson(
          system,
          'POST',
          approvalPath,
          { decision: 'approved', version: 2 },
          adminCookie,
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await requestJson(
          system,
          'POST',
          approvalPath,
          { decision: 'approved', version: 2, workplaceId: pendingSite.id },
          adminCookie,
        )
      ).status,
      204,
    );
    assert.equal(
      (
        await system.db.query<{ workplace_id: string }>(
          'SELECT workplace_id FROM registration_requests WHERE id = $1',
          [pendingLegacy.id],
        )
      ).rows[0]!.workplace_id,
      pendingSite.id,
    );
    assert.equal(
      (
        await requestJson(
          system,
          'POST',
          `/api/v1/admin/registration-requests/${duplicate.id}/decision`,
          { decision: 'approved', version: 2, workplaceId: pendingSite.id },
          adminCookie,
        )
      ).status,
      409,
    );
    const secondLoginId = await requestOtp(system, alice.email, 'login');
    const secondLogin = await verifyOtp(
      system,
      secondLoginId,
      system.mailbox.last(alice.email, 'login'),
    );
    assert.equal(
      ((await secondLogin.json()) as { user: { vaultId: string } }).user
        .vaultId,
      alice.vaultId,
    );
    const secondCookie = cookieOf(secondLogin);

    const vault = await createVault(alice.vaultId),
      objectId = randomUUID();
    const bytes = encodeObject(
      await sealObject(
        vault.keys,
        { id: objectId, revision: objectId, kind: 'record' },
        new TextEncoder().encode('private site record'),
      ),
    );
    const upload = (id: string, body: Uint8Array) =>
      system.app.request(`https://api.tbm.test/api/v1/objects/${id}`, {
        method: 'PUT',
        headers: {
          Origin: system.config.appOrigin!,
          Cookie: alice.cookie,
          'x-tbm-user-id': alice.id,
          'x-tbm-vault-id': alice.vaultId,
          'Content-Type': 'application/octet-stream',
          'X-Content-SHA256': createHash('sha256').update(body).digest('hex'),
        },
        body,
      });
    assert.equal((await upload(objectId, bytes)).status, 201);
    for (const body of [
      new TextEncoder().encode('plaintext record must not be accepted'),
      bytes,
    ]) {
      const invalid = await upload(randomUUID(), body);
      assert.equal(invalid.status, 400);
      assert.equal(
        ((await invalid.json()) as { code: string }).code,
        'INVALID_CIPHERTEXT',
      );
    }
    assert.equal(
      (
        await requestJson(
          system,
          'PUT',
          '/api/v1/vault/key-bundle',
          {
            vaultId: alice.vaultId,
            bundle: bytesToJSON(vault.bundle),
            expectedVersion: null,
          },
          alice.cookie,
        )
      ).status,
      200,
    );
    const recordId = randomUUID();
    assert.equal(
      (
        await requestJson(
          system,
          'POST',
          `/api/v1/records/${recordId}/revisions`,
          {
            revisionId: randomUUID(),
            parentRevisionId: null,
            objectId,
            objectIds: [objectId],
          },
          alice.cookie,
        )
      ).status,
      201,
    );
    for (const cookie of [bob.cookie, adminCookie]) {
      assert.equal(
        (
          await requestJson(
            system,
            'GET',
            `/api/v1/objects/${objectId}`,
            undefined,
            cookie,
          )
        ).status,
        404,
      );
      assert.equal(
        (
          await requestJson(
            system,
            'GET',
            `/api/v1/records/${recordId}/revisions`,
            undefined,
            cookie,
          )
        ).status,
        404,
      );
    }
    assert.equal(
      (
        await requestJson(
          system,
          'GET',
          `/api/v1/objects/${objectId}`,
          undefined,
          secondCookie,
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await requestJson(
          system,
          'GET',
          '/api/v1/vault/key-bundle',
          undefined,
          secondCookie,
        )
      ).status,
      200,
    );
    const session = await system.auth.getActiveSession(
      alice.cookie.split('=')[1],
    );
    const operator = await system.auth.getActiveSession(
      adminCookie.split('=')[1],
    );
    assert.ok(session);
    assert.ok(operator);
    for (const table of [
      'cipher_objects',
      'records',
      'record_revisions',
      'revision_objects',
      'vault_key_bundles',
    ]) {
      assert.equal(
        (
          await userDatabase(system.runtimeDb, session).query(
            `SELECT * FROM ${table}`,
          )
        ).rowCount,
        1,
        table,
      );
      assert.equal(
        (
          await userDatabase(system.runtimeDb, operator).query(
            `SELECT * FROM ${table}`,
          )
        ).rowCount,
        0,
        table,
      );
      assert.equal(
        (await system.runtimeDb.query(`SELECT * FROM ${table}`)).rowCount,
        0,
        table,
      );
    }
    await assert.rejects(
      system.runtimeDb.query('DELETE FROM audit_events'),
      (error: { code?: string }) => error.code === '42501',
    );
    await assert.rejects(
      system.runtimeDb.query('SELECT * FROM bootstrap_state'),
      (error: { code?: string }) => error.code === '42501',
    );
    await assert.rejects(
      userDatabase(system.runtimeDb, operator).query(
        'INSERT INTO records(id, owner_user_id, vault_id) VALUES ($1, $2, $3)',
        [randomUUID(), alice.id, alice.vaultId],
      ),
      (error: { code?: string }) => error.code === '42501',
    );
    await assert.rejects(
      system.db.query(
        'INSERT INTO records(id, owner_user_id, vault_id) VALUES ($1, $2, $3)',
        [randomUUID(), alice.id, bob.vaultId],
      ),
      (error: { code?: string }) => error.code === '23503',
    );
    await assert.rejects(
      system.db.query(
        "INSERT INTO app_users(id, email, normalized_email, role, status, workplace_id) VALUES ($1, $2, $3, 'user', 'active', $4)",
        [
          randomUUID(),
          'acct1.test.fixture',
          system.auth.cipher.lookup('duplicate@example.test'),
          north.id,
        ],
      ),
      (error: { code?: string }) => error.code === '23505',
    );
    await assertRuntimeDatabase(system.runtimeDb);
    await assert.rejects(assertRuntimeDatabase(system.db));
    for (const table of [
      'app_users',
      'registration_requests',
      'auth_challenges',
      'workplaces',
    ]) {
      const rows = await system.db.query(`SELECT * FROM ${table}`);
      const text = JSON.stringify(rows.rows);
      for (const secret of [
        alice.email,
        bob.email,
        '북부 비공개 사업장',
        '남부 비공개 사업장',
      ])
        assert.ok(!text.includes(secret), table);
    }
    assert.equal(
      (
        await requestJson(
          system,
          'POST',
          `/api/v1/admin/users/${alice.id}/status`,
          { status: 'suspended' },
          adminCookie,
        )
      ).status,
      204,
    );
    for (const cookie of [alice.cookie, secondCookie])
      assert.equal(
        (await requestJson(system, 'GET', '/api/v1/me', undefined, cookie))
          .status,
        401,
      );
    assert.equal(
      (await requestJson(system, 'GET', '/api/v1/me', undefined, bob.cookie))
        .status,
      200,
    );
    assert.equal(
      (await duplicateDecision()).status,
      409,
      'suspension must not free the shared account slot',
    );
  } finally {
    await system.close();
  }
});

test('existing plaintext accounts are encrypted atomically and old OTP metadata is removed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tbm-old-schema-'));
  const db = new PGliteDatabase(new PGlite('memory://'));
  try {
    await writeFile(
      join(directory, '001_initial.sql'),
      await readFile(new URL('../migrations/001_initial.sql', import.meta.url)),
    );
    await runMigrations(db, directory);
    const id = randomUUID(),
      requestId = randomUUID();
    await db.query(
      "INSERT INTO app_users(id, email, normalized_email, role, status) VALUES ($1, 'old@example.test', 'old@example.test', 'user', 'active')",
      [id],
    );
    await db.query(
      "INSERT INTO registration_requests(id, email, normalized_email, name, organization, status, expires_at) VALUES ($1, 'pending@example.test', 'pending@example.test', '비공개 이름', '비공개 소속', 'pending_approval', now() + interval '1 day')",
      [requestId],
    );
    await db.query(
      "INSERT INTO auth_challenges(id, email, normalized_email, email_hash, purpose, request_metadata, expires_at, resend_after) VALUES ($1, 'pending@example.test', 'pending@example.test', 'old-hash', 'registration', '{\"name\":\"비공개 이름\"}', now() + interval '5 minutes', now() + interval '1 minute')",
      [randomUUID()],
    );
    assert.equal((await db.query('SELECT * FROM auth_challenges')).rowCount, 1);
    await runMigrations(db);
    const cipher = new AccountCipher({
      accountEncryptionKeys: { current: randomBytes(32) },
      accountActiveKeyId: 'current',
      accountLookupKey: randomBytes(32),
    });
    await encryptAccounts(db, cipher);
    const users = await db.query<{ email: string; normalized_email: string }>(
      'SELECT * FROM app_users',
    );
    assert.equal(
      cipher.open(users.rows[0]!.email, `app_users:${id}:email`),
      'old@example.test',
    );
    assert.equal(
      users.rows[0]!.normalized_email,
      cipher.lookup('old@example.test'),
    );
    const pending = await db.query<{ name: string; organization: string }>(
      'SELECT * FROM registration_requests',
    );
    assert.equal(
      cipher.open(
        pending.rows[0]!.name,
        `registration_requests:${requestId}:name`,
      ),
      '비공개 이름',
    );
    assert.equal(
      cipher.open(
        pending.rows[0]!.organization,
        `registration_requests:${requestId}:organization`,
      ),
      '비공개 소속',
    );
    await assert.rejects(
      db.query(
        "UPDATE app_users SET email = 'plaintext@example.test' WHERE id = $1",
        [id],
      ),
    );
    await encryptAccounts(db, cipher);
    assert.equal((await db.query('SELECT * FROM auth_challenges')).rowCount, 0);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
