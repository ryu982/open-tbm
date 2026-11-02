import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import 'fake-indexeddb/auto';

const nativeFetch = globalThis.fetch;
const { createVault } = await import('../lib/vault/crypto.ts');
const { VaultDB } = await import('../lib/vault/idb.ts');
const { VaultRepository, readBackupBundle } =
  await import('../lib/vault/repository.ts');

const encoder = new TextEncoder();

async function digest(bytes) {
  const result = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...result]
    .map((value) => value.toString(16).padStart(2, '0'))
    .join('');
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

class FakeVaultServer {
  online = true;
  authorizationStatus = 200;
  objects = new Map();
  uploadAttempts = new Map();
  revisions = new Map();
  heads = new Map();
  changes = [];
  sequence = 0;
  quotaOnce = false;
  loseRevisionResponses = 0;

  async fetch(input, init = {}) {
    const url = typeof input === 'string' ? input : input.url;
    if (url.startsWith('blob:') || url.startsWith('data:'))
      return nativeFetch(input, init);
    if (!url.startsWith('/api/v1/')) throw new TypeError('unexpected URL');
    if (!this.online)
      return json({ code: 'STORAGE_UNAVAILABLE', message: 'offline' }, 503);
    if (this.authorizationStatus !== 200)
      return json(
        { code: 'AUTH_REQUIRED', message: 'unauthorized' },
        this.authorizationStatus,
      );
    const method = (init.method || 'GET').toUpperCase();
    const objectMatch = url.match(/^\/api\/v1\/objects\/([0-9a-f-]+)$/);
    if (objectMatch && method === 'PUT') {
      const id = objectMatch[1];
      this.uploadAttempts.set(id, (this.uploadAttempts.get(id) || 0) + 1);
      if (this.quotaOnce) {
        this.quotaOnce = false;
        return json({ code: 'QUOTA_EXCEEDED', message: 'quota' }, 507);
      }
      const bytes = new Uint8Array(await new Response(init.body).arrayBuffer());
      const hash = await digest(bytes);
      const requestHash = new Headers(init.headers).get('x-content-sha256');
      if (
        requestHash !== hash ||
        new Headers(init.headers).get('content-type') !==
          'application/octet-stream'
      ) {
        return json({ code: 'BAD_OBJECT', message: 'bad object' }, 400);
      }
      const prior = this.objects.get(id);
      if (prior && (prior.hash !== hash || !bytesEqual(prior.bytes, bytes))) {
        return json(
          { code: 'OBJECT_ID_CONFLICT', message: 'object conflict' },
          409,
        );
      }
      this.objects.set(id, { bytes, hash });
      return json(
        {
          objectId: id,
          bytes: bytes.byteLength,
          sha256: hash,
          status: 'committed',
        },
        prior ? 200 : 201,
      );
    }
    if (objectMatch && method === 'GET') {
      const item = this.objects.get(objectMatch[1]);
      if (!item) return json({ code: 'NOT_FOUND', message: 'missing' }, 404);
      return new Response(item.bytes, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'x-content-sha256': item.hash,
          'x-content-length': String(item.bytes.byteLength),
        },
      });
    }
    const revisionMatch = url.match(
      /^\/api\/v1\/records\/([0-9a-f-]+)\/revisions$/,
    );
    if (revisionMatch && method === 'POST') {
      const recordId = revisionMatch[1];
      const body = JSON.parse(String(init.body));
      const existing = this.revisions.get(body.revisionId);
      const normalized = JSON.stringify({ recordId, ...body });
      if (existing) {
        if (existing.normalized !== normalized)
          return json(
            { code: 'REVISION_CONFLICT', message: 'revision conflict' },
            409,
          );
        return json(
          { revisionId: body.revisionId, sequence: existing.sequence },
          200,
        );
      }
      for (const objectId of body.objectIds) {
        if (!this.objects.has(objectId))
          return json(
            { code: 'OBJECT_NOT_COMMITTED', message: 'object missing' },
            409,
          );
      }
      const current = this.heads.get(recordId) || null;
      if ((current?.revisionId || null) !== body.parentRevisionId) {
        return json(
          { code: 'REVISION_CONFLICT', message: 'stale parent' },
          409,
        );
      }
      const sequence = ++this.sequence;
      const change = {
        recordId,
        revisionId: body.revisionId,
        parentRevisionId: body.parentRevisionId,
        objectId: body.objectId,
        objectIds: [...new Set(body.objectIds)],
        deleted: body.deleted,
        sequence,
      };
      this.revisions.set(body.revisionId, { normalized, sequence, change });
      this.heads.set(recordId, change);
      this.changes.push(change);
      if (this.loseRevisionResponses > 0) {
        // The server committed, but the connection dropped before the reply.
        this.loseRevisionResponses -= 1;
        throw new TypeError('connection lost after commit');
      }
      return json({ revisionId: body.revisionId, sequence }, 201);
    }
    const changesMatch = url.match(
      /^\/api\/v1\/changes\?cursor=(\d+)&limit=100$/,
    );
    if (changesMatch && method === 'GET') {
      const cursor = Number(changesMatch[1]);
      const changes = this.changes
        .filter((change) => change.sequence > cursor)
        .slice(0, 100);
      return json({ changes, cursor: changes.at(-1)?.sequence ?? cursor });
    }
    return json({ code: 'NOT_FOUND', message: 'route missing' }, 404);
  }
}

function bytesEqual(left, right) {
  return (
    left.byteLength === right.byteLength &&
    left.every((value, index) => value === right[index])
  );
}

function sampleLog(id = crypto.randomUUID(), suffix = '') {
  const now = Date.now();
  const image = btoa('private-photo-bytes-' + suffix);
  return {
    id,
    date: '2026-09-06',
    time: '08:30',
    site: '비밀 현장 ' + suffix,
    place: 'B2',
    work: '배관 작업',
    description: '민감한 작업 설명',
    leader: '홍길동',
    attendees: ['작업자 A'],
    riskAssessment: true,
    riskAssessmentDecision: 'yes',
    hazards: [
      {
        id: 'h1',
        name: '낙하',
        level: '높음',
        outcome: '부상',
        control: '통제',
        status: '완료',
      },
    ],
    checklist: { '보호구 착용': true },
    topic: '비밀 주제',
    keyPoints: '비밀 핵심',
    procedureChanges: '',
    incidents: '',
    comments: '',
    understanding: '확인',
    exercise: false,
    photos: [
      {
        id: 'photo-' + id,
        dataUrl: `data:image/png;base64,${image}`,
        caption: '민감한 사진 설명 ' + suffix,
        include: true,
        source: 'camera',
        privateFutureField: '사진 비밀',
      },
    ],
    contentSnapshots: [],
    tbmContents: [],
    selectedContentIds: [],
    schemaVersion: 2,
    status: 'draft',
    revision: 1,
    createdAt: now,
    updatedAt: now,
    unknownLegacyField: { preserve: '확장 비밀' },
  };
}

async function deleteDatabase(name) {
  await new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => resolve();
  });
}

async function rawDatabaseRows(db) {
  const [meta, objects, heads, revisions] = await Promise.all([
    db.all('meta'),
    db.all('objects'),
    db.all('heads'),
    db.all('revisions'),
  ]);
  return { meta, objects, heads, revisions };
}

function bytesContain(bytes, needle) {
  return new TextDecoder().decode(bytes).includes(needle);
}

let server;
beforeEach(() => {
  server = new FakeVaultServer();
  globalThis.fetch = server.fetch.bind(server);
});

after(() => {
  globalThis.fetch = nativeFetch;
});

function signatureEvidenceFixture(recordId=crypto.randomUUID(),revisionId=crypto.randomUUID()) {
  const timestamp=new Date().toISOString();
  return {version:1,checkedAt:timestamp,batches:[{id:crypto.randomUUID(),recordId,revisionId,snapshotHash:'a'.repeat(64),createdAt:timestamp,snapshot:{version:1,date:'2026-09-29',time:'08:00',site:'서명 비밀 현장',place:'작업장',work:'점검',leader:'반장',description:'비밀',sections:[],photos:[]},members:[{id:crypto.randomUUID(),employeeId:crypto.randomUUID(),name:'서명 근로자',email:'secret-worker@example.com',expiresAt:timestamp,cancelledAt:null,viewedAt:timestamp,confirmedAt:timestamp,signature:'data:image/png;base64,aGVsbG8=',signatureHash:'b'.repeat(64),statementVersion:'tbm-participation-v1',statement:'위 내용을 확인하였으며 해당 TBM에 참여했습니다.',attempts:[{id:crypto.randomUUID(),state:'sent',requestedAt:timestamp,sentAt:timestamp,messageId:'smtp-id',errorCode:null}]}]}]};
}

test('signature copies roundtrip as separate encrypted backup objects and never become live receipts',async()=>{
  const vault=await createVault(crypto.randomUUID());const users=[0,1,2].map(()=>crypto.randomUUID());
  const dbs=await Promise.all(users.map(user=>VaultDB.open(user)));
  const repos=dbs.map((db,index)=>new VaultRepository(users[index],vault.keys,db,undefined,{offlineOnly:true}));
  try {
    const evidence=signatureEvidenceFixture();
    // Aggregate evidence exceeds the 20 MiB object limit; each copy is bounded.
    evidence.batches[0].snapshot.sections=[0,1].map(()=>({title:'수행내용',lines:Array.from({length:275},()=> 'x'.repeat(20000))}));
    const second=structuredClone(evidence);second.batches[0].id=crypto.randomUUID();second.batches[0].recordId=crypto.randomUUID();second.batches[0].revisionId=crypto.randomUUID();
    const backup=await repos[0].exportBackup(vault.bundle,[evidence,second]);
    assert.ok(!bytesContain(new Uint8Array(await backup.arrayBuffer()),'secret-worker@example.com'));
    await repos[1].importBackup(backup);await repos[1].importBackup(backup);
    const archive=await repos[1].readSignatureArchive();assert.equal(archive.length,2,'repeated imports do not duplicate copies');
    assert.deepEqual(archive[0],evidence);assert.deepEqual(await repos[1].loadLogs(),[]);
    assert.equal(await repos[1].signatureEvidence(evidence.batches[0].recordId,false),null,'archives never masquerade as live status');
    assert.equal((await dbs[1].all('objects')).length,0,'offline signature copies cannot enter record synchronization');
    const reexport=await repos[1].exportBackup(vault.bundle);await repos[2].importBackup(reexport);
    assert.deepEqual(await repos[2].readSignatureArchive(),archive);
    const invalid=signatureEvidenceFixture();invalid.batches[0].snapshot.photos=[{dataUrl:'https://tracking.invalid/image',caption:''}];
    const malformed=await repos[0].exportBackup(vault.bundle,[invalid]);
    await assert.rejects(repos[2].importBackup(malformed),/서명 증빙/);
    assert.deepEqual(await repos[2].readSignatureArchive(),archive,'invalid imports leave the existing archive intact');
  }finally {for(let i=0;i<repos.length;i++){repos[i].dispose();dbs[i].close();await deleteDatabase('tbm-encrypted-v1-'+users[i]);}}
});

test('signature source is the synchronized immutable revision and its status cache stays encrypted',async()=>{
  const vault=await createVault(crypto.randomUUID());const user=crypto.randomUUID();const db=await VaultDB.open(user);
  const repo=new VaultRepository(user,vault.keys,db);
  try {
    await repo.loadLogs();const log=sampleLog();log.status='completed';log.employeeIds=[crypto.randomUUID()];
    assert.equal((await repo.saveLogs([log])).ok,true);await repo.sync();
    const source=await repo.signatureSource(log);assert.deepEqual(source.log.employeeIds,log.employeeIds);
    assert.equal(source.revisionId,server.heads.get(source.recordId).revisionId);
    await assert.rejects(repo.signatureSource({...log,updatedAt:log.updatedAt+1}),/기록이 변경/);
    const evidence=signatureEvidenceFixture(source.recordId,source.revisionId);
    const originalFetch=globalThis.fetch;
    globalThis.fetch=async(path,init)=>{
      if(path.startsWith('/api/v1/signatures')) {
        assert.equal(new Headers(init.headers).get('x-tbm-user-id'),user);
        return json(path.includes('/index')?{batchIds:[evidence.batches[0].id],checkedAt:evidence.checkedAt}:evidence);
      }
      return originalFetch(path,init);
    };
    assert.deepEqual(await repo.signatureEvidence(source.recordId),evidence);
    const cache=await db.meta('signature-evidence:'+source.recordId);assert.ok(cache.length);assert.ok(!bytesContain(cache[0],'secret-worker@example.com'));
    globalThis.fetch=async()=>{throw new TypeError('offline');};
    await assert.rejects(repo.signatureEvidence(source.recordId));
    assert.deepEqual(await repo.signatureEvidence(source.recordId,false),evidence);
    assert.deepEqual(await repo.readCachedSignatureEvidence(),[evidence]);
  }finally {repo.dispose();db.close();await deleteDatabase('tbm-encrypted-v1-'+user);}
});

test('photo roundtrip stays ciphertext-only and text edits reuse the photo object', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'photo-' + crypto.randomUUID();
  const db = await VaultDB.open(user);
  const offline = new VaultRepository(user, vault.keys, db, undefined, {
    offlineOnly: true,
  });
  await offline.loadLogs();
  const original = sampleLog(undefined, 'unique-photo-secret');
  const sourceBlobUrl = URL.createObjectURL(
    new Blob([encoder.encode('private-photo-bytes-unique-photo-secret')], {
      type: 'image/png',
    }),
  );
  original.photos[0].dataUrl = sourceBlobUrl;
  assert.deepEqual(await offline.saveLogs([original]), { ok: true });
  original.comments = 'rapid text edit before reload';
  original.updatedAt += 1;
  assert.deepEqual(await offline.saveLogs([original]), { ok: true });
  const rows = await rawDatabaseRows(db);
  assert.equal(rows.heads.length, 1);
  assert.equal(
    rows.objects.length,
    3,
    'rapid edit adds one record object and reuses the committed Blob photo',
  );
  const serializedOperationalRows = JSON.stringify({
    meta: rows.meta,
    heads: rows.heads,
    revisions: rows.revisions,
  });
  assert.equal(serializedOperationalRows.includes(original.site), false);
  assert.equal(
    serializedOperationalRows.includes(original.photos[0].caption),
    false,
  );
  for (const object of rows.objects) {
    assert.equal(bytesContain(object.bytes, original.site), false);
    assert.equal(bytesContain(object.bytes, 'private-photo-bytes'), false);
  }
  offline.dispose();

  const online = new VaultRepository(user, vault.keys, db);
  await online.sync();
  const primaryIds = new Set(
    rows.revisions.map((revision) => revision.objectId),
  );
  const photoObject = rows.objects.find((object) => !primaryIds.has(object.id));
  assert.equal(server.uploadAttempts.get(photoObject.id), 1);
  const loaded = await online.loadLogs();
  assert.equal(loaded[0].photos[0].dataUrl, '');
  const hydrated = await online.hydrateLog(loaded[0]);
  assert.match(hydrated.photos[0].dataUrl, /^blob:/);
  const restoredPhoto = new Uint8Array(
    await (await nativeFetch(hydrated.photos[0].dataUrl)).arrayBuffer(),
  );
  assert.equal(
    new TextDecoder().decode(restoredPhoto),
    'private-photo-bytes-unique-photo-secret',
  );
  hydrated.comments = 'text-only edit';
  hydrated.updatedAt += 1;
  assert.deepEqual(await online.saveLogs([hydrated]), { ok: true });
  await online.sync();
  assert.equal(
    server.uploadAttempts.get(photoObject.id),
    1,
    'photo ciphertext is not retransmitted',
  );
  assert.equal(
    (await db.all('objects')).length,
    4,
    'later text edit adds only a new record object',
  );
  online.dispose();
  URL.revokeObjectURL(sourceBlobUrl);
  db.close();
  await deleteDatabase('tbm-encrypted-v1-' + user);
});

test('two IndexedDB connections reject a stale editor save with transactional CAS', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'cas-' + crypto.randomUUID();
  const dbA = await VaultDB.open(user);
  const repoA = new VaultRepository(user, vault.keys, dbA, undefined, {
    offlineOnly: true,
  });
  await repoA.loadLogs();
  const base = sampleLog(undefined, 'cas');
  assert.equal((await repoA.saveLogs([base])).ok, true);
  const dbB = await VaultDB.open(user);
  const repoB = new VaultRepository(user, vault.keys, dbB, undefined, {
    offlineOnly: true,
  });
  const [viewA, viewB] = await Promise.all([
    repoA.loadLogs(),
    repoB.loadLogs(),
  ]);
  viewA[0].comments = 'saved by A';
  viewA[0].updatedAt += 1;
  assert.equal((await repoA.saveLogs(viewA)).ok, true);
  viewB[0].comments = 'stale B text must survive in caller memory';
  viewB[0].updatedAt += 2;
  const stale = await repoB.saveLogs(viewB);
  assert.equal(stale.ok, false);
  assert.match(stale.error.message, /다른 탭|변경|충돌/);
  assert.equal(viewB[0].comments, 'stale B text must survive in caller memory');
  assert.equal((await repoA.loadLogs())[0].comments, 'saved by A');
  await assert.rejects(repoB.flush(), /다른 탭|변경|충돌/);
  repoB.acknowledgeDiscardedWrite();
  await repoB.flush();
  assert.equal(
    (await repoB.saveLogs(viewB)).ok,
    false,
    'ordinary retry cannot overwrite the newer original',
  );
  assert.deepEqual(await repoB.saveConflictCopies(viewB), { count: 1 });
  await repoB.flush();
  const preserved = await repoB.loadLogs();
  assert.equal(preserved.length, 2);
  assert.ok(preserved.some((log) => log.comments === 'saved by A'));
  const copy = preserved.find(
    (log) => log.comments === 'stale B text must survive in caller memory',
  );
  assert.equal(copy.conflictCopyOf, base.id);
  assert.notEqual(copy.id, base.id);
  repoA.dispose();
  repoB.dispose();
  dbA.close();
  dbB.close();
  await deleteDatabase('tbm-encrypted-v1-' + user);
});

test('prepending a new record does not create revisions for unchanged existing records', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'order-' + crypto.randomUUID();
  const db = await VaultDB.open(user);
  const repo = new VaultRepository(user, vault.keys, db, undefined, {
    offlineOnly: true,
  });
  await repo.loadLogs();
  const existing = sampleLog(undefined, 'existing');
  assert.equal((await repo.saveLogs([existing])).ok, true);
  const before = await repo.history(existing.id);
  const added = sampleLog(undefined, 'new');
  added.createdAt = existing.createdAt + 100;
  added.updatedAt = added.createdAt;
  assert.equal((await repo.saveLogs([added, existing])).ok, true);
  const after = await repo.history(existing.id);
  assert.equal(before.length, 1);
  assert.equal(
    after.length,
    1,
    'array position is not part of the encrypted record signature',
  );
  assert.equal(
    (await db.all('revisions')).length,
    2,
    'only the new record gets a revision',
  );
  repo.dispose();
  db.close();
  await deleteDatabase('tbm-encrypted-v1-' + user);
});

test('stale library input can be preserved separately without replacing the newer library head', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'library-cas-' + crypto.randomUUID();
  const dbA = await VaultDB.open(user);
  const repoA = new VaultRepository(user, vault.keys, dbA, undefined, {
    offlineOnly: true,
  });
  await repoA.loadContentLibrary();
  const base = {
    schemaVersion: 1,
    customItems: [],
    overrides: {},
    hiddenDefaultIds: [],
    marker: 'base',
  };
  assert.equal((await repoA.saveContentLibrary(base)).ok, true);
  const dbB = await VaultDB.open(user);
  const repoB = new VaultRepository(user, vault.keys, dbB, undefined, {
    offlineOnly: true,
  });
  const [viewA, viewB] = await Promise.all([
    repoA.loadContentLibrary(),
    repoB.loadContentLibrary(),
  ]);
  viewA.state.marker = 'newer A';
  viewB.state.marker = 'stale B preserved';
  assert.equal((await repoA.saveContentLibrary(viewA.state)).ok, true);
  assert.equal((await repoB.saveContentLibrary(viewB.state)).ok, false);
  assert.deepEqual(await repoB.saveLibraryConflictCopy(viewB.state), {
    count: 1,
  });
  assert.equal((await repoB.loadContentLibrary()).state.marker, 'newer A');
  const copies = await repoB.listLibraryConflictCopies();
  assert.equal(copies.length, 1);
  assert.equal(
    copies[0].state.marker,
    'stale B preserved',
    'the owner can read the preserved encrypted library copy',
  );
  assert.equal(
    (await dbB.all('heads')).length,
    2,
    'main library and encrypted conflict snapshot both remain',
  );
  repoA.dispose();
  repoB.dispose();
  dbA.close();
  dbB.close();
  await deleteDatabase('tbm-encrypted-v1-' + user);
});

test('offline/quota retry preserves immutable IDs and explicit resolution forks both sides of a server conflict', async () => {
  const statuses = [];
  const vault = await createVault(crypto.randomUUID());
  const userA = 'device-a-' + crypto.randomUUID();
  const dbA = await VaultDB.open(userA);
  const repoA = new VaultRepository(userA, vault.keys, dbA, (status) =>
    statuses.push(status),
  );
  await repoA.loadLogs();
  server.online = false;
  const base = sampleLog(undefined, 'conflict');
  assert.equal((await repoA.saveLogs([base])).ok, true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const pendingBefore = (await dbA.all('revisions'))[0];
  server.online = true;
  server.quotaOnce = true;
  await assert.rejects(repoA.sync(), (error) => error.status === 507);
  const pendingAfterQuota = (await dbA.all('revisions'))[0];
  assert.equal(pendingAfterQuota.revisionId, pendingBefore.revisionId);
  assert.equal(pendingAfterQuota.pending, true);
  await repoA.sync();
  assert.equal((await dbA.all('revisions'))[0].pending, false);

  const userB = 'device-b-' + crypto.randomUUID();
  const dbB = await VaultDB.open(userB);
  const repoB = new VaultRepository(userB, vault.keys, dbB, (status) =>
    statuses.push(status),
  );
  await repoB.sync();
  const viewA = await repoA.loadLogs();
  const viewB = await repoB.loadLogs();
  server.online = false;
  viewA[0].comments = 'remote winner';
  viewA[0].updatedAt += 10;
  viewB[0].comments = 'local conflicting edit';
  viewB[0].updatedAt += 20;
  assert.equal((await repoA.saveLogs(viewA)).ok, true);
  assert.equal((await repoB.saveLogs(viewB)).ok, true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  server.online = true;
  await repoA.sync();
  await repoB.sync();
  assert.equal(statuses.at(-1).state, 'conflict');
  const pendingLocalHead = (await dbB.all('heads')).find(
    (head) => head.pending,
  );
  assert.ok(pendingLocalHead, 'local conflicting head remains intact');
  assert.equal(await repoB.resolveConflicts(), 1);
  await repoB.sync();
  const resolved = await repoB.loadLogs();
  assert.equal(resolved.length, 2);
  assert.ok(resolved.some((log) => log.comments === 'remote winner'));
  const fork = resolved.find(
    (log) => log.comments === 'local conflicting edit',
  );
  assert.equal(fork.conflictCopyOf, base.id);
  assert.notEqual(fork.id, base.id);
  repoA.dispose();
  repoB.dispose();
  dbA.close();
  dbB.close();
  await deleteDatabase('tbm-encrypted-v1-' + userA);
  await deleteDatabase('tbm-encrypted-v1-' + userB);
});

test('sync propagates revoked authentication instead of reporting success', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'auth-' + crypto.randomUUID();
  const db = await VaultDB.open(user);
  const statuses = [];
  const repo = new VaultRepository(user, vault.keys, db, (status) =>
    statuses.push(status),
  );
  server.authorizationStatus = 403;
  await assert.rejects(repo.sync(), (error) => error.status === 403);
  assert.equal(statuses.at(-1).state, 'error');
  assert.match(statuses.at(-1).message, /권한|로그인/);
  repo.dispose();
  db.close();
  await deleteDatabase('tbm-encrypted-v1-' + user);
});

test('backup roundtrip validates every ciphertext before one atomic import', async () => {
  const vault = await createVault(crypto.randomUUID());
  const sourceUser = 'backup-source-' + crypto.randomUUID();
  const sourceDb = await VaultDB.open(sourceUser);
  const source = new VaultRepository(
    sourceUser,
    vault.keys,
    sourceDb,
    undefined,
    { offlineOnly: true },
  );
  await source.loadLogs();
  const log = sampleLog(undefined, 'backup-plaintext-marker');
  assert.equal((await source.saveLogs([log])).ok, true);
  await source.loadContentLibrary();
  assert.equal(
    (
      await source.saveContentLibrary({
        schemaVersion: 1,
        customItems: [],
        overrides: {},
        hiddenDefaultIds: [],
        secretExtension: 'library plaintext',
      })
    ).ok,
    true,
  );
  const backup = await source.exportBackup(vault.bundle);
  assert.equal((await readBackupBundle(backup)).vaultId, vault.bundle.vaultId);
  const rawBackup = new Uint8Array(await backup.arrayBuffer());
  assert.equal(bytesContain(rawBackup, log.site), false);
  assert.equal(bytesContain(rawBackup, log.photos[0].caption), false);
  assert.equal(bytesContain(rawBackup, 'library plaintext'), false);

  const restoredUser = 'backup-restored-' + crypto.randomUUID();
  const restoredDb = await VaultDB.open(restoredUser);
  const restored = new VaultRepository(
    restoredUser,
    vault.keys,
    restoredDb,
    undefined,
    { offlineOnly: true },
  );
  await restored.importBackup(backup);
  const restoredLogs = await restored.loadLogs();
  assert.equal(restoredLogs[0].unknownLegacyField.preserve, '확장 비밀');
  const hydrated = await restored.hydrateLog(restoredLogs[0]);
  assert.equal(
    new TextDecoder().decode(
      await (await nativeFetch(hydrated.photos[0].dataUrl)).arrayBuffer(),
    ),
    'private-photo-bytes-backup-plaintext-marker',
  );

  const tampered = rawBackup.slice();
  tampered[tampered.length - 1] ^= 1;
  const emptyUser = 'backup-tamper-' + crypto.randomUUID();
  const emptyDb = await VaultDB.open(emptyUser);
  const emptyRepo = new VaultRepository(
    emptyUser,
    vault.keys,
    emptyDb,
    undefined,
    { offlineOnly: true },
  );
  await assert.rejects(
    emptyRepo.importBackup(new Blob([tampered])),
    /해시|인증|백업/,
  );
  assert.equal(
    (await emptyDb.all('objects')).length,
    0,
    'failed validation writes no object',
  );
  assert.equal(
    (await emptyDb.all('heads')).length,
    0,
    'failed validation writes no head',
  );
  await emptyRepo.loadContentLibrary();
  const emptyBackup = await emptyRepo.exportBackup(vault.bundle);
  await emptyRepo.importBackup(emptyBackup);
  assert.equal(
    (await emptyDb.all('heads')).length,
    0,
    'an allocated empty-library ID does not make an empty backup invalid',
  );

  const wrongVault = await createVault(vault.bundle.vaultId);
  const wrongUser = 'backup-wrong-key-' + crypto.randomUUID();
  const wrongDb = await VaultDB.open(wrongUser);
  const wrongRepo = new VaultRepository(
    wrongUser,
    wrongVault.keys,
    wrongDb,
    undefined,
    { offlineOnly: true },
  );
  await assert.rejects(wrongRepo.importBackup(backup));
  assert.equal((await wrongDb.all('objects')).length, 0);

  for (const repo of [source, restored, emptyRepo, wrongRepo]) repo.dispose();
  for (const db of [sourceDb, restoredDb, emptyDb, wrongDb]) db.close();
  for (const user of [sourceUser, restoredUser, emptyUser, wrongUser])
    await deleteDatabase('tbm-encrypted-v1-' + user);
});

test('explicit legacy import archives exact raw values first and never deletes plaintext originals', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'legacy-' + crypto.randomUUID();
  const db = await VaultDB.open(user);
  const repo = new VaultRepository(user, vault.keys, db, undefined, {
    offlineOnly: true,
  });
  const currentItem = {
    id: 'current-card',
    category: '기타',
    title: '현재 카드',
    summary: '현재 설명',
    reviewDate: '2026.09',
    version: '1',
    sourceOrg: '',
    sourceTitle: '',
    sourceUrl: '',
    disclaimer: '',
    origin: 'custom',
  };
  await repo.loadContentLibrary();
  assert.equal(
    (
      await repo.saveContentLibrary({
        schemaVersion: 1,
        customItems: [currentItem],
        overrides: {},
        hiddenDefaultIds: [],
      })
    ).ok,
    true,
  );
  const values = new Map();
  const legacy = sampleLog('legacy-user-visible-id', 'legacy');
  const rawLogs = JSON.stringify([legacy]);
  const rawDraft = '{malformed draft preserved exactly';
  values.set('tbm-logs', rawLogs);
  values.set('tbm-daily-draft-v1', rawDraft);
  const legacyItem = {
    ...currentItem,
    id: 'legacy-card',
    title: '이전 카드',
    summary: '이전 설명',
  };
  const rawLibrary = JSON.stringify({
    schemaVersion: 1,
    customItems: [legacyItem],
    overrides: {},
    hiddenDefaultIds: [],
  });
  values.set('tbm-content-library-v1', rawLibrary);
  globalThis.window = {};
  globalThis.localStorage = {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
  const result = await repo.importLegacy();
  assert.equal(result.logs, 1);
  assert.equal(values.get('tbm-logs'), rawLogs);
  assert.equal(values.get('tbm-daily-draft-v1'), rawDraft);
  assert.equal(values.get('tbm-content-library-v1'), rawLibrary);
  const loaded = await repo.loadLogs();
  assert.equal(loaded[0].id, 'legacy-user-visible-id');
  const rows = await rawDatabaseRows(db);
  assert.ok(
    rows.heads.length >= 4,
    'current library, raw archive, migrated log, and legacy library conflict are separate encrypted records',
  );
  const currentLibrary = await repo.loadContentLibrary();
  assert.equal(
    currentLibrary.state.customItems[0].id,
    'current-card',
    'legacy library never overwrites a nonempty current library',
  );
  assert.equal((await db.meta('libraryConflictIds')).length, 1);
  assert.equal(
    await repo.resolveConflicts(),
    1,
    'explicit resolution acknowledges the separately preserved library snapshot',
  );
  for (const object of rows.objects) {
    assert.equal(
      bytesContain(object.bytes, 'malformed draft preserved exactly'),
      false,
    );
    assert.equal(bytesContain(object.bytes, legacy.site), false);
  }
  delete globalThis.window;
  delete globalThis.localStorage;
  repo.dispose();
  db.close();
  await deleteDatabase('tbm-encrypted-v1-' + user);
});

test('initial record and library reads decrypt the library only once', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'initial-' + crypto.randomUUID();
  const db = await VaultDB.open(user);
  const repo = new VaultRepository(user, vault.keys, db, undefined, {
    offlineOnly: true,
  });
  try {
    await repo.loadContentLibrary();
    assert.equal(
      (
        await repo.saveContentLibrary({
          schemaVersion: 1,
          customItems: [],
          overrides: {},
          hiddenDefaultIds: ['hidden'],
        })
      ).ok,
      true,
    );
    const objects = [];
    const get = db.get.bind(db);
    db.get = async (store, key) => {
      if (store === 'objects') objects.push(key);
      return get(store, key);
    };
    await Promise.all([repo.loadLogs(), repo.loadContentLibrary()]);
    assert.equal(
      objects.length,
      1,
      'the library is not also decrypted by loadLogs',
    );
  } finally {
    repo.dispose();
    db.close();
  }
});

test('an initial local baseline still rejects an unsaved draft after a remote update', async () => {
  const vault = await createVault(crypto.randomUUID());
  const dbA = await VaultDB.open('initial-a-' + crypto.randomUUID());
  const dbB = await VaultDB.open('initial-b-' + crypto.randomUUID());
  const statuses = [];
  const repoA = new VaultRepository('user', vault.keys, dbA);
  const repoB = new VaultRepository('user', vault.keys, dbB, (status) =>
    statuses.push(status),
  );
  try {
    await repoA.loadLogs();
    await repoA.saveLogs([sampleLog()]);
    await repoA.sync();
    await repoB.sync();
    const local = await repoB.loadLogs();
    const initialVersion = statuses.at(-1).dataVersion;
    await repoB.sync();
    assert.equal(
      statuses.at(-1).dataVersion,
      initialVersion,
      'unchanged sync does not trigger another UI read',
    );
    const remote = await repoA.loadLogs();
    remote[0].comments = 'remote change';
    await repoA.saveLogs(remote);
    await repoA.sync();
    local[0].comments = 'unsaved local change';
    await repoB.sync();
    assert.ok(statuses.at(-1).dataVersion > initialVersion);
    assert.equal(statuses.at(-1).remoteChecked, true);
    const saved = await repoB.saveLogs(local);
    assert.equal(saved.ok, false);
    assert.match(saved.error.message, /다른|충돌/);
  } finally {
    repoA.dispose();
    repoB.dispose();
    dbA.close();
    dbB.close();
  }
});

function withSecondPhoto(log, suffix) {
  log.photos.push({
    ...log.photos[0],
    id: 'second-' + suffix,
    dataUrl: `data:image/png;base64,${btoa('second-photo-' + suffix)}`,
  });
  return log;
}

async function storedBytes(db) {
  return (await db.all('objects')).reduce(
    (sum, object) => sum + object.bytes.byteLength,
    0,
  );
}

function countObjectReads(db) {
  const reads = { gets: 0, scans: [] };
  const get = db.get.bind(db);
  const all = db.all.bind(db);
  db.get = async (store, key) => {
    if (store === 'objects') reads.gets += 1;
    return get(store, key);
  };
  db.all = async (store) => {
    reads.scans.push(store);
    return all(store);
  };
  return reads;
}

test('saving many records rereads no committed photo ciphertext and status updates never scan objects', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'scale-' + crypto.randomUUID();
  const db = await VaultDB.open(user);
  const repo = new VaultRepository(user, vault.keys, db, undefined, {
    offlineOnly: true,
  });
  await repo.loadLogs();
  const logs = Array.from({ length: 30 }, (_, index) =>
    withSecondPhoto(sampleLog(undefined, 'scale-' + index), index),
  );
  assert.equal((await repo.saveLogs(logs)).ok, true);
  assert.equal(repo.estimateStorageBytes(), await storedBytes(db));
  const loaded = await repo.loadLogs();
  const hydrated = await repo.hydrateLog(loaded[5]);
  const reads = countObjectReads(db);

  loaded[3] = { ...loaded[3], comments: 'one list-state edit' };
  assert.equal((await repo.saveLogs(loaded)).ok, true);
  loaded[5] = { ...hydrated, comments: 'one hydrated edit' };
  assert.equal((await repo.saveLogs(loaded)).ok, true);
  assert.equal(reads.gets, 0, '60 committed photos are not reread');
  assert.equal(reads.scans.includes('objects'), false);
  assert.equal((await db.all('revisions')).length, 32);
  assert.equal(
    (await db.all('objects')).length,
    92,
    'edits add one record object each and reuse both photos',
  );
  assert.equal(repo.estimateStorageBytes(), await storedBytes(db));

  const reopened = new VaultRepository(user, vault.keys, db, undefined, {
    offlineOnly: true,
  });
  // The reopened vault counts existing ciphertext in background batches.
  const expectedBytes = await storedBytes(db);
  for (
    let tick = 0;
    tick < 200 && reopened.estimateStorageBytes() !== expectedBytes;
    tick += 1
  )
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(reopened.estimateStorageBytes(), expectedBytes);
  reopened.dispose();

  const forged = structuredClone(loaded[0]);
  const missing = crypto.randomUUID();
  forged.photos[0].__attachment = {
    ...forged.photos[0].__attachment,
    objectId: missing,
    revisionId: missing,
  };
  const rejected = await repo.saveLogs([forged, ...loaded.slice(1)]);
  assert.equal(rejected.ok, false, 'an unknown reference is still validated');
  assert.match(rejected.error.message, /사진 객체 참조/);
  repo.dispose();
  db.close();
  await deleteDatabase('tbm-encrypted-v1-' + user);
});

test('an offline edit burst uploads one revision while local history keeps every save', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'burst-' + crypto.randomUUID();
  const db = await VaultDB.open(user);
  const statuses = [];
  const repo = new VaultRepository(
    user,
    vault.keys,
    db,
    (status) => statuses.push(status),
    { collapseLocalRevisions: true },
  );
  await repo.loadLogs();
  server.online = false;
  const log = sampleLog(undefined, 'burst');
  for (let index = 0; index < 5; index += 1) {
    const edit = {
      ...log,
      comments: 'offline edit ' + index,
      updatedAt: log.updatedAt + index,
    };
    assert.equal((await repo.saveLogs([edit])).ok, true);
    await repo.sync().catch(() => undefined);
  }
  const local = await db.all('revisions');
  assert.equal(local.length, 5);
  assert.equal(
    local.filter((revision) => revision.pending && !revision.superseded)
      .length,
    1,
  );
  assert.equal(statuses.at(-1).pending, 1);
  server.online = true;
  await repo.sync();
  assert.equal(statuses.at(-1).state, 'synced');
  assert.equal(server.revisions.size, 1, 'only the newest state is uploaded');
  assert.equal(server.changes[0].parentRevisionId, null);
  assert.equal(server.objects.size, 2, 'one record object and the photo');
  assert.equal(
    (await repo.history(log.id)).length,
    5,
    'collapsed saves stay readable on this device',
  );

  const userB = 'burst-b-' + crypto.randomUUID();
  const dbB = await VaultDB.open(userB);
  const repoB = new VaultRepository(userB, vault.keys, dbB);
  await repoB.sync();
  assert.equal((await repoB.loadLogs())[0].comments, 'offline edit 4');
  repo.dispose();
  repoB.dispose();
  db.close();
  dbB.close();
  await deleteDatabase('tbm-encrypted-v1-' + user);
  await deleteDatabase('tbm-encrypted-v1-' + userB);
});

test('a revision whose upload may have reached the server is never collapsed', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'lost-reply-' + crypto.randomUUID();
  const db = await VaultDB.open(user);
  const statuses = [];
  const repo = new VaultRepository(
    user,
    vault.keys,
    db,
    (status) => statuses.push(status),
    { collapseLocalRevisions: true },
  );
  await repo.loadLogs();
  const log = sampleLog(undefined, 'lost-reply');
  server.loseRevisionResponses = 1;
  assert.equal((await repo.saveLogs([log])).ok, true);
  await repo.sync().catch(() => undefined);
  assert.equal(server.revisions.size, 1, 'the server committed the first save');
  server.online = false;
  for (const comments of ['second', 'third']) {
    assert.equal(
      (await repo.saveLogs([{ ...log, comments, updatedAt: Date.now() }])).ok,
      true,
    );
    await repo.sync().catch(() => undefined);
  }
  server.online = true;
  await repo.sync();
  assert.equal(statuses.at(-1).state, 'synced', 'no conflict copy is needed');
  assert.equal(server.revisions.size, 2);
  assert.equal(server.changes[1].parentRevisionId, server.changes[0].revisionId);
  repo.dispose();
  db.close();
  await deleteDatabase('tbm-encrypted-v1-' + user);
});

test('pending revisions written into a backup are never collapsed, so restoring it cannot conflict', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'pinned-' + crypto.randomUUID();
  const db = await VaultDB.open(user);
  const repo = new VaultRepository(user, vault.keys, db, undefined, {
    collapseLocalRevisions: true,
  });
  await repo.loadLogs();
  server.online = false;
  const log = sampleLog(undefined, 'pinned');
  assert.equal((await repo.saveLogs([log])).ok, true);
  await repo.sync().catch(() => undefined);
  const backup = await repo.exportBackup(vault.bundle);
  assert.equal(
    (await db.all('revisions')).some((revision) => revision.localOnly),
    false,
  );
  assert.equal(
    (await repo.saveLogs([{ ...log, comments: 'after backup', updatedAt: Date.now() }])).ok,
    true,
  );
  await repo.sync().catch(() => undefined);
  server.online = true;
  await repo.sync();
  assert.equal(server.revisions.size, 2, 'the exported revision is uploaded as-is');

  const userB = 'pinned-b-' + crypto.randomUUID();
  const dbB = await VaultDB.open(userB);
  const statuses = [];
  const repoB = new VaultRepository(userB, vault.keys, dbB, (status) =>
    statuses.push(status),
  );
  await repoB.importBackup(backup);
  await repoB.sync();
  assert.equal(statuses.at(-1).state, 'synced');
  assert.equal((await repoB.loadLogs())[0].comments, 'after backup');
  assert.equal(server.revisions.size, 2);
  repo.dispose();
  repoB.dispose();
  db.close();
  dbB.close();
  await deleteDatabase('tbm-encrypted-v1-' + user);
  await deleteDatabase('tbm-encrypted-v1-' + userB);
});

test('pull does not rewrite or redownload objects this device just uploaded', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'echo-' + crypto.randomUUID();
  const db = await VaultDB.open(user);
  const repo = new VaultRepository(user, vault.keys, db);
  await repo.loadLogs();
  server.online = false;
  assert.equal(
    (await repo.saveLogs([withSecondPhoto(sampleLog(undefined, 'echo'), 'echo')])).ok,
    true,
  );
  await repo.sync().catch(() => undefined);
  server.online = true;
  const put = IDBObjectStore.prototype.put;
  let objectWrites = 0;
  IDBObjectStore.prototype.put = function (...args) {
    if (this.name === 'objects') objectWrites += 1;
    return put.apply(this, args);
  };
  const fetchCalls = [];
  const serverFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    fetchCalls.push(`${(init?.method || 'GET').toUpperCase()} ${input}`);
    return serverFetch(input, init);
  };
  try {
    await repo.sync();
  } finally {
    IDBObjectStore.prototype.put = put;
    globalThis.fetch = serverFetch;
  }
  assert.equal(objectWrites, 3, 'only the uploaded flag of each of 3 objects');
  assert.equal(
    fetchCalls.filter((call) => call.startsWith('GET /api/v1/objects/')).length,
    0,
  );
  const [head] = await db.all('heads');
  assert.equal(head.pending, false);
  assert.ok(head.sequence >= 1);
  repo.dispose();
  db.close();
  await deleteDatabase('tbm-encrypted-v1-' + user);
});

// Joining a running sync schedules one follow-up sync; wait until none runs so
// a request hook installed next only sees the tab under test.
async function settleSync(repo) {
  for (let round = 0; round < 10 && repo.syncPromise; round += 1) {
    await repo.syncPromise.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function emulatePreviousRelease(repo, db) {
  // The previous release neither collapses nor claims, and its finishRevision
  // always writes remote:false.
  repo.collapseLocalRevisions = async () => {};
  repo.claimRevisionForUpload = async (id) => db.get('revisions', id);
  repo.finishRevision = async (revision, sequence) => {
    const stored = await db.get('revisions', revision.revisionId);
    const head = await db.get('heads', revision.recordId);
    await db.put('revisions', { ...stored, pending: false, sequence, remote: false });
    if (head?.revisionId === revision.revisionId)
      await db.put('heads', { ...head, pending: false, sequence });
  };
}

async function raceOtherTabPost(otherTab, onPost) {
  const serverFetch = globalThis.fetch;
  let raced = false;
  globalThis.fetch = async (input, init) => {
    if (!raced && init?.method === onPost.method && onPost.match.test(String(input))) {
      raced = true;
      const response = onPost.after ? await serverFetch(input, init) : undefined;
      await onPost.run();
      return response ?? serverFetch(input, init);
    }
    return serverFetch(input, init);
  };
  try {
    await otherTab.sync();
  } finally {
    globalThis.fetch = serverFetch;
  }
}

test('this release stays idempotent next to a tab still running the previous release', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'mixed-' + crypto.randomUUID();
  const dbNew = await VaultDB.open(user);
  const dbOld = await VaultDB.open(user);
  const statuses = [];
  const repoNew = new VaultRepository(user, vault.keys, dbNew, (status) =>
    statuses.push(status),
  );
  const repoOld = new VaultRepository(user, vault.keys, dbOld);
  emulatePreviousRelease(repoOld, dbOld);
  await repoNew.loadLogs();
  server.online = false;
  const log = sampleLog(undefined, 'mixed');
  assert.equal((await repoNew.saveLogs([log])).ok, true);
  await repoNew.sync().catch(() => undefined);
  await settleSync(repoNew);
  server.online = true;
  // The old tab's reply is in flight while the user edits in the new tab.
  await raceOtherTabPost(repoOld, {
    method: 'POST',
    match: /\/revisions$/,
    after: true,
    run: async () => {
      assert.equal(
        (await repoNew.saveLogs([{ ...log, comments: 'new tab edit', updatedAt: log.updatedAt + 1 }])).ok,
        true,
      );
      await repoNew.sync().catch(() => undefined);
    },
  });
  await repoNew.sync();
  assert.equal(statuses.at(-1).state, 'synced', 'no collapse, so no conflict');
  assert.equal(server.revisions.size, 2);
  assert.equal(server.changes[1].parentRevisionId, server.changes[0].revisionId);
  repoNew.dispose();
  repoOld.dispose();
  dbNew.close();
  dbOld.close();
  await deleteDatabase('tbm-encrypted-v1-' + user);
});

test('with collapsing enabled, a tab collapsing while another tab uploads still converges', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'tabs-' + crypto.randomUUID();
  const dbA = await VaultDB.open(user);
  const dbB = await VaultDB.open(user);
  const statesA = [];
  const statesB = [];
  const options = { collapseLocalRevisions: true };
  const repoA = new VaultRepository(user, vault.keys, dbA, (status) => statesA.push(status), options);
  const repoB = new VaultRepository(user, vault.keys, dbB, (status) => statesB.push(status), options);
  await repoB.loadLogs();
  server.online = false;
  const log = sampleLog(undefined, 'tabs');
  assert.equal((await repoB.saveLogs([log])).ok, true);
  await repoB.sync().catch(() => undefined);
  await settleSync(repoB);
  server.online = true;
  // Tab B saves and collapses while tab A is uploading the first revision.
  await raceOtherTabPost(repoA, {
    method: 'PUT',
    match: /\/objects\//,
    run: async () => {
      assert.equal(
        (await repoB.saveLogs([{ ...log, comments: 'tab b edit', updatedAt: log.updatedAt + 1 }])).ok,
        true,
      );
      await repoB.sync().catch(() => undefined);
    },
  });
  await repoA.sync();
  await repoB.sync();
  assert.equal(statesA.at(-1).state, 'synced');
  assert.equal(statesB.at(-1).state, 'synced');
  assert.equal(server.revisions.size, 1, 'the claimed tip replaced the unsent revision');
  assert.equal(server.changes[0].parentRevisionId, null);
  const userC = 'tabs-c-' + crypto.randomUUID();
  const dbC = await VaultDB.open(userC);
  const repoC = new VaultRepository(userC, vault.keys, dbC);
  await repoC.sync();
  assert.equal((await repoC.loadLogs())[0].comments, 'tab b edit');
  repoA.dispose();
  repoB.dispose();
  repoC.dispose();
  dbA.close();
  dbB.close();
  dbC.close();
  await deleteDatabase('tbm-encrypted-v1-' + user);
  await deleteDatabase('tbm-encrypted-v1-' + userC);
});

test('a stalled sync request times out as offline so later syncs can run', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'stall-' + crypto.randomUUID();
  const db = await VaultDB.open(user);
  const statuses = [];
  const repo = new VaultRepository(user, vault.keys, db, (status) => statuses.push(status), {
    requestTimeoutMs: 50,
  });
  const serverFetch = globalThis.fetch;
  // Node의 AbortSignal.timeout 타이머는 이벤트 루프를 붙잡지 않는다. 멈춘 요청 외에 대기 작업이 없으면
  // 시간 초과 전에 테스트 실행기가 끝나 이후 테스트가 취소되므로, 이 테스트 동안만 루프를 유지한다.
  const keepAlive = setInterval(() => {}, 1000);
  let stall = true;
  globalThis.fetch = (input, init = {}) =>
    stall && String(input).startsWith('/api/v1/changes')
      ? new Promise((_, reject) =>
          init.signal?.addEventListener('abort', () => reject(init.signal.reason)),
        )
      : serverFetch(input, init);
  try {
    await assert.rejects(repo.sync(), (error) => error.name === 'TimeoutError');
    assert.equal(statuses.at(-1).state, 'offline');
    stall = false;
    await repo.sync();
    assert.equal(statuses.at(-1).state, 'synced');
  } finally {
    clearInterval(keepAlive);
    globalThis.fetch = serverFetch;
  }
  repo.dispose();
  db.close();
  await deleteDatabase('tbm-encrypted-v1-' + user);
});

test('a new device fetches objects of upcoming changes concurrently and applies them in order', async () => {
  const vault = await createVault(crypto.randomUUID());
  const userA = 'prefetch-a-' + crypto.randomUUID();
  const dbA = await VaultDB.open(userA);
  const repoA = new VaultRepository(userA, vault.keys, dbA);
  await repoA.loadLogs();
  const logs = Array.from({ length: 6 }, (_, index) => sampleLog(undefined, 'prefetch-' + index));
  for (let index = 0; index < logs.length; index += 1)
    assert.equal((await repoA.saveLogs(logs.slice(0, index + 1))).ok, true);
  // The first call may join a sync started before the last saves.
  await repoA.sync();
  await repoA.sync();
  assert.equal(server.heads.size, 6);
  const userB = 'prefetch-b-' + crypto.randomUUID();
  const dbB = await VaultDB.open(userB);
  const repoB = new VaultRepository(userB, vault.keys, dbB);
  const serverFetch = globalThis.fetch;
  let inFlight = 0;
  let maxInFlight = 0;
  globalThis.fetch = async (input, init = {}) => {
    if (!String(input).startsWith('/api/v1/objects/') || (init.method ?? 'GET') !== 'GET')
      return serverFetch(input, init);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return await serverFetch(input, init);
    } finally {
      inFlight -= 1;
    }
  };
  try {
    await repoB.sync();
  } finally {
    globalThis.fetch = serverFetch;
  }
  assert.ok(maxInFlight >= 2, `downloads overlap (max ${maxInFlight})`);
  assert.ok(maxInFlight <= 8, 'the prefetch window stays bounded');
  const loaded = await repoB.loadLogs();
  assert.deepEqual(
    loaded.map((log) => log.site).sort(),
    logs.map((log) => log.site).sort(),
  );
  repoA.dispose();
  repoB.dispose();
  dbA.close();
  dbB.close();
  await deleteDatabase('tbm-encrypted-v1-' + userA);
  await deleteDatabase('tbm-encrypted-v1-' + userB);
});

test('a save during a running sync is uploaded by one follow-up sync', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'follow-up-' + crypto.randomUUID();
  const db = await VaultDB.open(user);
  const repo = new VaultRepository(user, vault.keys, db);
  await repo.loadLogs();
  const first = sampleLog(undefined, 'first');
  const serverFetch = globalThis.fetch;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith('/api/v1/changes')) await gate;
    return serverFetch(input, init);
  };
  try {
    assert.equal((await repo.saveLogs([first])).ok, true);
    const running = repo.sync();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = sampleLog(undefined, 'second');
    assert.equal((await repo.saveLogs([first, second])).ok, true);
    release();
    await running;
    for (let tick = 0; tick < 100 && server.heads.size < 2; tick += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(server.heads.size, 2, 'no 30-second wait for the second record');
  } finally {
    globalThis.fetch = serverFetch;
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  repo.dispose();
  db.close();
  await deleteDatabase('tbm-encrypted-v1-' + user);
});

function followUp(patch = {}) {
  return { status: '진행중', assignee: '김반장', dueDate: '2026-10-10', resolvedAt: '', note: '', updatedAt: Date.now(), ...patch };
}

test('follow-ups are separate records that never change the TBM record', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'follow-' + crypto.randomUUID();
  const db = await VaultDB.open(user);
  const repo = new VaultRepository(user, vault.keys, db, undefined, { offlineOnly: true, followUpRecords: true });
  await repo.loadLogs();
  const log = { ...sampleLog(undefined, 'follow'), status: 'completed', completedAt: 1 };
  assert.equal((await repo.saveLogs([log])).ok, true);
  const before = (await db.all('revisions')).length;
  assert.deepEqual(await repo.saveFollowUp(log.id, 'h1', followUp()), { ok: true });
  assert.deepEqual(await repo.saveFollowUp(log.id, 'h1', followUp({ status: '완료', resolvedAt: '2026-10-07' })), { ok: true });
  assert.equal(await repo.history(log.id).then((items) => items.length), 1, 'the TBM record has no new revision');
  assert.equal((await db.all('revisions')).length, before + 2);
  const reopened = new VaultRepository(user, vault.keys, db, undefined, { offlineOnly: true });
  const loaded = await reopened.loadLogs();
  assert.equal(loaded.length, 1, 'follow-up records are not listed as TBM records');
  assert.equal(loaded[0].status, 'completed');
  assert.equal(reopened.loadFollowUps()[log.id].h1.status, '완료');
  repo.dispose();
  reopened.dispose();
  db.close();
  await deleteDatabase('tbm-encrypted-v1-' + user);
});

test('follow-ups saved on two devices merge per hazard without a conflict', async () => {
  const vault = await createVault(crypto.randomUUID());
  const userA = 'follow-a-' + crypto.randomUUID();
  const userB = 'follow-b-' + crypto.randomUUID();
  const dbA = await VaultDB.open(userA);
  const dbB = await VaultDB.open(userB);
  const statuses = [];
  const repoA = new VaultRepository(userA, vault.keys, dbA, undefined, { followUpRecords: true });
  const repoB = new VaultRepository(userB, vault.keys, dbB, (status) => statuses.push(status), { followUpRecords: true });
  await repoA.loadLogs();
  const log = sampleLog(undefined, 'merge');
  assert.equal((await repoA.saveLogs([log])).ok, true);
  await repoA.sync();
  await repoA.sync();
  await repoB.sync();
  await repoB.loadLogs();
  server.online = false;
  assert.equal((await repoA.saveFollowUp(log.id, 'h1', followUp({ assignee: 'A 담당', updatedAt: 1000 }))).ok, true);
  assert.equal((await repoB.saveFollowUp(log.id, 'h1', followUp({ assignee: 'B 담당', updatedAt: 2000 }))).ok, true);
  assert.equal((await repoB.saveFollowUp(log.id, 'h2', followUp({ assignee: 'B 둘째', updatedAt: 2000 }))).ok, true);
  server.online = true;
  await repoA.sync();
  await repoA.sync();
  await repoB.sync();
  await repoB.sync();
  assert.notEqual(statuses.at(-1).state, 'conflict');
  await repoA.sync();
  await repoA.loadLogs();
  const merged = repoA.loadFollowUps()[log.id];
  assert.equal(merged.h1.assignee, 'B 담당', 'the newest entry wins');
  assert.equal(merged.h2.assignee, 'B 둘째');
  repoA.dispose();
  repoB.dispose();
  dbA.close();
  dbB.close();
  await deleteDatabase('tbm-encrypted-v1-' + userA);
  await deleteDatabase('tbm-encrypted-v1-' + userB);
});

test('follow-up writes stay off by default and records of unknown types never stop a sync', async () => {
  const vault = await createVault(crypto.randomUUID());
  const userA = 'future-a-' + crypto.randomUUID();
  const userB = 'future-b-' + crypto.randomUUID();
  const dbA = await VaultDB.open(userA);
  const dbB = await VaultDB.open(userB);
  const repoA = new VaultRepository(userA, vault.keys, dbA);
  assert.equal(repoA.saveFollowUp, undefined, 'the rollout flag keeps writes off');
  await repoA.loadLogs();
  const log = sampleLog(undefined, 'future');
  assert.equal((await repoA.saveLogs([log])).ok, true);
  // A newer release writes a record type this release does not know.
  const recordId = crypto.randomUUID();
  const commit = await repoA.preparePrimary(
    { format: 'tbm-repository-payload', version: 1, type: 'zz-future', recordId, anything: { x: 1 } },
    recordId,
    null,
    false,
    [],
    [],
  );
  await repoA.commitBatch([commit]);
  await repoA.sync();
  await repoA.sync();
  const statuses = [];
  const repoB = new VaultRepository(userB, vault.keys, dbB, (status) => statuses.push(status));
  await repoB.sync();
  assert.equal(statuses.at(-1).state, 'synced');
  assert.equal(await dbB.meta('cursor'), server.sequence, 'the cursor passes the unknown record');
  assert.deepEqual((await repoB.loadLogs()).map((item) => item.id), [log.id]);
  repoA.dispose();
  repoB.dispose();
  dbA.close();
  dbB.close();
  await deleteDatabase('tbm-encrypted-v1-' + userA);
  await deleteDatabase('tbm-encrypted-v1-' + userB);
});

test('two tabs on one device share one follow-up record and both changes survive', async () => {
  const vault = await createVault(crypto.randomUUID());
  const user = 'follow-tabs-' + crypto.randomUUID();
  const dbA = await VaultDB.open(user);
  const dbB = await VaultDB.open(user);
  const options = { offlineOnly: true, followUpRecords: true };
  const repoA = new VaultRepository(user, vault.keys, dbA, undefined, options);
  const repoB = new VaultRepository(user, vault.keys, dbB, undefined, options);
  await repoA.loadLogs();
  const log = sampleLog(undefined, 'tabs');
  assert.equal((await repoA.saveLogs([log])).ok, true);
  await repoB.loadLogs();
  assert.equal((await repoA.saveFollowUp(log.id, 'h1', followUp({ assignee: 'A', updatedAt: 10 }))).ok, true);
  // Tab B still holds its earlier view of the follow-up records.
  assert.equal((await repoB.saveFollowUp(log.id, 'h2', followUp({ assignee: 'B', updatedAt: 20 }))).ok, true);
  const records = (await dbA.all('heads')).length;
  assert.equal(records, 2, 'one TBM record and one follow-up record');
  await repoA.loadLogs();
  const merged = repoA.loadFollowUps()[log.id];
  assert.equal(merged.h1.assignee, 'A');
  assert.equal(merged.h2.assignee, 'B');
  repoA.dispose();
  repoB.dispose();
  dbA.close();
  dbB.close();
  await deleteDatabase('tbm-encrypted-v1-' + user);
});

