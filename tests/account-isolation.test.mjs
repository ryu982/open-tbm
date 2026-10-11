import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { api } from '../lib/vault/api.ts';
import { createVault } from '../lib/vault/crypto.ts';
import { VaultDB } from '../lib/vault/idb.ts';
import { VaultRepository } from '../lib/vault/repository.ts';
import { normalizeLog } from '../lib/storage.ts';
import {
  createTestSystem,
  bootstrapInitialAdmin,
  approveUser,
  requestJson,
} from '../server/test/support.ts';

test('shared-cookie account switch preserves pending writes and never changes their owner', async () => {
  const system = await createTestSystem();
  const nativeFetch = globalThis.fetch;
  const databases = [];
  const repositories = [];
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const alice = await approveUser(system, adminCookie, 'alice@qa.example');
    const bob = await approveUser(system, adminCookie, 'bob@qa.example');
    let cookie = alice.cookie;
    let switchAfterUpload = false;
    globalThis.fetch = async (path, init = {}) => {
      assert.ok(path.startsWith('/api/v1/'));
      const headers = new Headers(init.headers);
      headers.set('origin', system.config.appOrigin);
      headers.set('cookie', cookie);
      const response = await system.app.request('https://api.tbm.test' + path, {
        ...init,
        headers,
      });
      if (
        switchAfterUpload &&
        init.method === 'PUT' &&
        path.startsWith('/api/v1/objects/') &&
        response.ok
      ) {
        switchAfterUpload = false;
        cookie = bob.cookie;
      }
      return response;
    };
    const account = (await api('/api/v1/me')).user;
    const vault = await createVault(account.vaultId);
    const db = await VaultDB.open(alice.userId);
    databases.push(db);
    const local = new VaultRepository(alice.userId, vault.keys, db, undefined, {
      offlineOnly: true,
    });
    repositories.push(local);
    await local.loadLogs();
    const log = normalizeLog({
      id: crypto.randomUUID(),
      date: '2026-09-08',
      time: '08:30',
      site: 'UI 검수 전용 현장',
      place: '1층 작업장',
      work: '설비 점검',
      leader: '검수 담당자',
      attendees: ['참여자 A', '참여자 B'],
      riskAssessmentDecision: 'unanswered',
      status: 'draft',
      revision: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    assert.ok(log);
    assert.deepEqual(await local.saveLogs([log]), { ok: true });
    local.dispose();

    // Same-origin tabs share cookies: an already-open Alice repository may now
    // send a pending write using Bob's newly established login cookie.
    cookie = bob.cookie;
    const online = new VaultRepository(alice.userId, vault.keys, db);
    repositories.push(online);
    await assert.rejects(
      online.sync(),
      (error) =>
        error.status === 403 && error.code === 'ACCOUNT_CONTEXT_MISMATCH',
    );
    const bobResponse = await requestJson(
      system,
      'GET',
      '/api/v1/changes?cursor=0&limit=100',
      undefined,
      bob.cookie,
    );
    const bobChanges = (await bobResponse.json()).changes;
    const localHeads = await db.all('heads');
    cookie = alice.cookie;
    await online.sync();
    const aliceChanges = (
      await (
        await requestJson(
          system,
          'GET',
          '/api/v1/changes?cursor=0&limit=100',
          undefined,
          alice.cookie,
        )
      ).json()
    ).changes;

    // Verify that direct API reads still enforce the session's owner, including admins.
    const recordId = aliceChanges[0]?.recordId;
    const objectId = aliceChanges[0]?.objectId;
    if (recordId && objectId) {
      for (const foreignCookie of [bob.cookie, adminCookie]) {
        assert.equal(
          (
            await requestJson(
              system,
              'GET',
              `/api/v1/records/${recordId}/revisions`,
              undefined,
              foreignCookie,
            )
          ).status,
          404,
        );
        assert.equal(
          (
            await requestJson(
              system,
              'GET',
              `/api/v1/objects/${objectId}`,
              undefined,
              foreignCookie,
            )
          ).status,
          404,
        );
      }
    }
    assert.equal(aliceChanges.length, 1);
    assert.equal(localHeads.filter((head) => head.pending).length, 1);
    assert.equal(
      bobChanges.length,
      0,
      'Alice ciphertext must never be committed to Bob after a shared-cookie account switch',
    );

    // Switch between an accepted upload and its revision commit. A once-per-sync
    // session check is insufficient: every request must retain Alice's scope.
    online.dispose();
    const secondLocal = new VaultRepository(
      alice.userId,
      vault.keys,
      db,
      undefined,
      { offlineOnly: true },
    );
    repositories.push(secondLocal);
    await secondLocal.loadLogs();
    const secondLog = normalizeLog({
      ...log,
      id: crypto.randomUUID(),
      work: '추가 점검',
    });
    assert.deepEqual(await secondLocal.saveLogs([log, secondLog]), {
      ok: true,
    });
    secondLocal.dispose();
    const secondOnline = new VaultRepository(alice.userId, vault.keys, db);
    repositories.push(secondOnline);
    switchAfterUpload = true;
    await assert.rejects(
      secondOnline.sync(),
      (error) => error.code === 'ACCOUNT_CONTEXT_MISMATCH',
    );
    assert.equal(switchAfterUpload, false);
    assert.equal(
      (await db.all('heads')).filter((head) => head.pending).length,
      1,
    );
    const bobAfter = await requestJson(
      system,
      'GET',
      '/api/v1/changes',
      undefined,
      bob.cookie,
    );
    assert.equal((await bobAfter.json()).changes.length, 0);
    cookie = alice.cookie;
    await secondOnline.sync();
    assert.equal(
      (await db.all('heads')).filter((head) => head.pending).length,
      0,
    );
    const aliceAfter = await requestJson(
      system,
      'GET',
      '/api/v1/changes',
      undefined,
      alice.cookie,
    );
    assert.equal((await aliceAfter.json()).changes.length, 2);
  } finally {
    for (const repository of repositories) repository.dispose();
    for (const db of databases) db.close();
    globalThis.fetch = nativeFetch;
    await system.close();
  }
});
