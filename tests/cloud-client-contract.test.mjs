import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import {
  api as requestApi,
  apiResponse,
  bytesFromJSON,
  bytesToJSON,
} from '../lib/vault/api.ts';
import {
  createVault,
  unlockVault,
  rewrapVault,
  sealObject,
  openObject,
} from '../lib/vault/crypto.ts';
import { VaultDB } from '../lib/vault/idb.ts';
import { VaultRepository, readBackupBundle } from '../lib/vault/repository.ts';
import {
  createTestSystem,
  bootstrapInitialAdmin,
  approveUser,
  requestJson,
  scopeHeaders,
} from '../server/test/support.ts';

test('real client bundles, encrypted records and photos roundtrip through the SQL API and recovery backup', async (t) => {
  const system = await createTestSystem();
  const nativeFetch = globalThis.fetch;
  const repositories = [];
  const databases = [];
  t.after(async () => {
    for (const repository of repositories) repository.dispose();
    for (const db of databases) db.close();
    globalThis.fetch = nativeFetch;
    await system.close();
  });
  const { adminCookie } = await bootstrapInitialAdmin(system);
  const user = await approveUser(
    system,
    adminCookie,
    'record-owner@example.test',
  );
  let cookie = user.cookie;
  const uploads = [];
  let scope;
  const api = (path, body, method) => requestApi(path, body, method, scope);
  // Exercise the actual browser transport's JSON/binary contract. Only the
  // network boundary and SMTP delivery are substituted; migrations and SQL run.
  globalThis.fetch = async (input, init = {}) => {
    const path = typeof input === 'string' ? input : input.url;
    if (path.startsWith('blob:') || path.startsWith('data:'))
      return nativeFetch(input, init);
    assert.ok(path.startsWith('/api/v1/'));
    const headers = new Headers(init.headers);
    headers.set('origin', system.config.appOrigin);
    headers.set('cookie', cookie);
    if (init.method === 'PUT' && path.startsWith('/api/v1/objects/'))
      uploads.push(path);
    return system.app.request('https://api.tbm.test' + path, {
      ...init,
      headers,
    });
  };
  const account = (await api('/api/v1/me')).user;
  scope = account;
  assert.equal(account.id, user.userId);
  assert.ok(
    account.vaultId,
    'approval allocates the vault identifier used by client key generation',
  );
  const vault = await createVault(account.vaultId);
  const wireBundle = bytesToJSON(vault.bundle);
  assert.equal(
    wireBundle.salt.$bytes.length,
    44,
    'wire uses padded standard Base64',
  );
  assert.deepEqual(
    await api(
      '/api/v1/vault/key-bundle',
      {
        vaultId: account.vaultId,
        bundle: wireBundle,
        expectedVersion: null,
      },
      'PUT',
    ),
    { version: 1 },
  );
  const fetched = await api('/api/v1/vault/key-bundle');
  assert.deepEqual(bytesFromJSON(fetched.bundle), vault.bundle);
  const restoredKeys = await unlockVault(
    bytesFromJSON(fetched.bundle),
    vault.recoveryCode,
  );

  const db = await VaultDB.open(account.id);
  databases.push(db);
  const repository = new VaultRepository(account.id, vault.keys, db);
  repositories.push(repository);
  await repository.loadLogs();
  const secret = 'owner-only-contract-secret-현장';
  const sourceBytes = new TextEncoder().encode(
    'private-photo-payload-' + secret,
  );
  const sourceUrl = URL.createObjectURL(
    new Blob([sourceBytes], { type: 'image/png' }),
  );
  t.after(() => URL.revokeObjectURL(sourceUrl));
  const log = {
    id: crypto.randomUUID(),
    schemaVersion: 2,
    status: 'draft',
    revision: 1,
    date: '2026-09-06',
    time: '08:30',
    site: secret,
    place: '지하 2층',
    work: '배관 작업',
    description: secret,
    leader: '기록 소유자',
    attendees: ['참여자'],
    riskAssessment: false,
    riskAssessmentDecision: 'no',
    hazards: [],
    checklist: {},
    topic: '',
    keyPoints: '',
    procedureChanges: '',
    incidents: '',
    comments: '',
    understanding: '',
    exercise: false,
    contentSnapshots: [],
    tbmContents: [],
    selectedContentIds: [],
    photos: [
      {
        id: crypto.randomUUID(),
        dataUrl: sourceUrl,
        caption: secret,
        include: true,
        source: 'camera',
      },
    ],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  assert.deepEqual(await repository.saveLogs([log]), { ok: true });
  await repository.flush();
  await repository.sync();
  log.comments = 'text-only-second-revision';
  log.updatedAt += 1;
  assert.deepEqual(await repository.saveLogs([log]), { ok: true });
  await repository.sync();
  const changes = await api('/api/v1/changes?cursor=0&limit=100');
  assert.equal(changes.changes.length, 2);
  assert.equal(
    uploads.length,
    3,
    'two record revisions share one uploaded photo ciphertext',
  );
  const photoId = changes.changes[0].objectIds.find(
    (id) => id !== changes.changes[0].objectId,
  );
  assert.ok(changes.changes[1].objectIds.includes(photoId));
  for (const id of new Set(
    changes.changes.flatMap((change) => change.objectIds),
  )) {
    const response = await apiResponse('/api/v1/objects/' + id, {}, scope);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.equal(
      new TextDecoder().decode(await response.arrayBuffer()).includes(secret),
      false,
    );
  }
  const metadata = await system.db.query('SELECT * FROM record_revisions');
  assert.equal(JSON.stringify(metadata.rows).includes(secret), false);

  const secondDB = await VaultDB.open('second-device-' + account.id);
  databases.push(secondDB);
  const secondDevice = new VaultRepository(account.id, restoredKeys, secondDB);
  repositories.push(secondDevice);
  await secondDevice.sync();
  const downloaded = await secondDevice.loadLogs();
  assert.equal(downloaded.length, 1);
  assert.equal(downloaded[0].site, secret);
  assert.equal(downloaded[0].comments, log.comments);
  const hydrated = await secondDevice.hydrateLog(downloaded[0]);
  assert.deepEqual(
    new Uint8Array(
      await (await nativeFetch(hydrated.photos[0].dataUrl)).arrayBuffer(),
    ),
    sourceBytes,
  );
  assert.equal((await secondDevice.history(log.id)).length, 2);

  // The service administrator is a different account, with no content override.
  cookie = adminCookie;
  scope = (await requestApi('/api/v1/me')).user;
  await assert.rejects(
    apiResponse('/api/v1/objects/' + photoId, {}, scope),
    (error) => error.status === 404,
  );
  await assert.rejects(
    api('/api/v1/vault/key-bundle'),
    (error) => error.status === 404,
  );
  assert.deepEqual(
    (await api('/api/v1/changes?cursor=0&limit=100')).changes,
    [],
  );
  cookie = user.cookie;
  scope = account;

  const backup = await secondDevice.exportBackup(vault.bundle);
  let offlineNetworkCalls = 0;
  globalThis.fetch = async () => {
    offlineNetworkCalls += 1;
    throw new Error(
      'The account server is unavailable during independent recovery',
    );
  };
  const backupBundle = await readBackupBundle(backup);
  const backupKeys = await unlockVault(backupBundle, vault.recoveryCode);
  const backupDB = await VaultDB.open('offline-' + account.id);
  databases.push(backupDB);
  const offline = new VaultRepository(
    account.id,
    backupKeys,
    backupDB,
    undefined,
    { offlineOnly: true },
  );
  repositories.push(offline);
  const uploadCount = uploads.length;
  await offline.importBackup(backup);
  const recovered = await offline.loadLogs();
  assert.equal(recovered[0].site, secret);
  assert.equal(recovered[0].comments, log.comments);
  await offline.sync();
  assert.equal(
    offlineNetworkCalls,
    0,
    'independent recovery never requires an API request',
  );
  assert.equal(
    uploads.length,
    uploadCount,
    'account-free backup recovery never uploads',
  );
});

test('OTP-only custody preserves existing ciphertext, encrypts keys, and excludes other accounts and administrators', async (t) => {
  const { userDatabase } = await import('../server/src/db.ts');
  const { AccountCipher } = await import('../server/src/account-cipher.ts');
  const { encryptAccounts } = await import('../server/src/encrypt-accounts.ts');
  const { randomBytes } = await import('node:crypto');
  const system = await createTestSystem();
  t.after(() => system.close());
  const { adminCookie } = await bootstrapInitialAdmin(system);
  const owner = await approveUser(
    system,
    adminCookie,
    'managed-owner@example.test',
  );
  const other = await approveUser(
    system,
    adminCookie,
    'managed-other@example.test',
  );
  const account = (
    await (
      await requestJson(system, 'GET', '/api/v1/me', undefined, owner.cookie)
    ).json()
  ).user;
  const call = (method, path, body, cookie = owner.cookie) =>
    requestJson(system, method, path, body, cookie);
  const legacy = await createVault(account.vaultId);
  const context = {
    id: 'preserved-record',
    revision: 'original-revision',
    kind: 'tbm-record',
  };
  const plaintext = new TextEncoder().encode(
    'existing encrypted business record',
  );
  const ciphertext = await sealObject(legacy.keys, context, plaintext);
  const body = (vault, expectedVersion) => ({
    vaultId: account.vaultId,
    bundle: bytesToJSON(vault.bundle),
    recoveryCode: vault.recoveryCode,
    expectedVersion,
  });
  assert.equal(
    (
      await call('PUT', '/api/v1/vault/key-bundle', {
        vaultId: account.vaultId,
        bundle: bytesToJSON(legacy.bundle),
        expectedVersion: null,
      })
    ).status,
    200,
  );
  const converted = await rewrapVault(legacy.keys);
  for (const field of ['recoveryCode', 'recovery_key', 'managed_recovery']) {
    assert.equal((await call('PUT', '/api/v1/vault/key-bundle', {
      vaultId: account.vaultId, expectedVersion: 1,
      bundle: { ...bytesToJSON(legacy.bundle), [field]: legacy.recoveryCode },
    })).status, 400, 'raw recovery material cannot be smuggled into legacy JSON');
  }
  assert.notEqual(converted.recoveryCode, legacy.recoveryCode);
  const put = await call('PUT', '/api/v1/vault/access', body(converted, 1));
  assert.equal(put.status, 200, await put.clone().text());
  assert.deepEqual(await put.json(), { version: 2 });
  assert.deepEqual(
    await (
      await call('PUT', '/api/v1/vault/access', body(converted, 1))
    ).json(),
    { version: 2 },
  );
  const accessResponse = await call('GET', '/api/v1/vault/access');
  assert.match(accessResponse.headers.get('cache-control'), /no-store/);
  const access = await accessResponse.json();
  assert.equal(access.managed, true);
  const opened = await unlockVault(
    bytesFromJSON(access.bundle),
    access.recoveryCode,
  );
  assert.deepEqual(await openObject(opened, ciphertext, context), plaintext);
  // The original independent backup remains readable with its original code.
  assert.deepEqual(
    await openObject(
      await unlockVault(legacy.bundle, legacy.recoveryCode),
      ciphertext,
      context,
    ),
    plaintext,
  );
  const metadata = await (await call('GET', '/api/v1/vault/key-bundle')).json();
  assert.equal(metadata.managed, true);
  assert.equal(metadata.recoveryCode, undefined);
  const stored = (
    await system.db.query(
      'SELECT managed_recovery FROM vault_key_bundles WHERE vault_id=$1',
      [account.vaultId],
    )
  ).rows[0].managed_recovery;
  assert.match(stored, /^acct1\./);
  assert.ok(!stored.includes(converted.recoveryCode));
  const cipher = new AccountCipher(system.config);
  assert.equal(
    cipher.open(
      stored,
      `vault_key_bundles:${account.vaultId}:managed_recovery`,
    ),
    converted.recoveryCode,
  );
  assert.throws(() =>
    cipher.open(stored, 'vault_key_bundles:another-vault:managed_recovery'),
  );
  await assert.rejects(
    system.db.query(
      'UPDATE vault_key_bundles SET managed_recovery=$1 WHERE vault_id=$2',
      [converted.recoveryCode, account.vaultId],
    ),
  );
  for (const cookie of [other.cookie, adminCookie]) {
    assert.equal(
      (await call('GET', '/api/v1/vault/access', undefined, cookie)).status,
      404,
    );
    assert.equal(
      (await call('PUT', '/api/v1/vault/access', body(converted, 2), cookie))
        .status,
      404,
    );
    const session = await system.auth.getActiveSession(cookie.split('=', 2)[1]);
    assert.equal(
      (
        await userDatabase(system.runtimeDb, session).query(
          'SELECT managed_recovery FROM vault_key_bundles',
        )
      ).rowCount,
      0,
    );
  }
  assert.equal(
    (await requestJson(system, 'GET', '/api/v1/vault/access')).status,
    401,
  );
  const crossedHeaders = {
    ...(await scopeHeaders(system, owner.cookie)),
    cookie: other.cookie,
  };
  assert.equal(
    (
      await system.app.request('https://api.tbm.test/api/v1/vault/access', {
        headers: crossedHeaders,
      })
    ).status,
    403,
  );
  const unrelated = await createVault(account.vaultId);
  assert.equal(
    (await call('PUT', '/api/v1/vault/access', body(unrelated, 2))).status,
    409,
  );
  assert.equal(
    (
      await call('PUT', '/api/v1/vault/access', {
        ...body(converted, 2),
        recoveryCode: unrelated.recoveryCode,
      })
    ).status,
    400,
  );
  const downgrade = body(converted, 2);
  delete downgrade.recoveryCode;
  assert.equal(
    (await call('PUT', '/api/v1/vault/key-bundle', downgrade)).status,
    409,
  );
  assert.equal(
    (await call('PUT', '/api/v1/vault/access', body(converted, 7))).status,
    409,
  );
  // Master-key rotation also re-encrypts managed access; retiring the old key works.
  const rotated = {
    ...system.config,
    accountEncryptionKeys: {
      ...system.config.accountEncryptionKeys,
      next: randomBytes(32),
    },
    accountActiveKeyId: 'next',
  };
  await encryptAccounts(system.db, new AccountCipher(rotated));
  const current = (
    await system.db.query(
      'SELECT managed_recovery FROM vault_key_bundles WHERE vault_id=$1',
      [account.vaultId],
    )
  ).rows[0].managed_recovery;
  const retired = new AccountCipher({
    ...rotated,
    accountEncryptionKeys: { next: rotated.accountEncryptionKeys.next },
  });
  assert.equal(
    retired.open(
      current,
      `vault_key_bundles:${account.vaultId}:managed_recovery`,
    ),
    converted.recoveryCode,
  );
});
