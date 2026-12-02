import { createVault, encodeObject, sealObject } from "../../lib/vault/crypto.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { cleanupExpiredAuthentication } from "../src/housekeeping.js";
import { FilesystemBlobStore } from "../src/blob-store.js";
import { ObjectService } from "../src/objects.js";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import {
  scopeHeaders,
  cookieOf,
  approveUser,
  bootstrapInitialAdmin,
  createTestSystem,
  makePendingRegistration,
  reauthAdmin,
  requestJson,
  requestOtp,
  verifyOtp
} from "./support.js";

function sha(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Matches the browser client's `bytesToJSON(VaultKeyBundle)` wire shape. */
function clientBundleFixture(vaultId: string): Record<string, unknown> {
  const field = (size: number, first = 0xfb) => {
    const bytes = Buffer.alloc(size, 0xff);
    bytes[0] = first;
    return { $bytes: bytes.toString("base64") };
  };
  const bundle = {
    format: "tbm-vault-key-bundle",
    version: 1,
    suite: "AES-256-GCM+HKDF-SHA-256",
    vaultId,
    keyGeneration: 1,
    createdAt: "2026-09-06T00:00:00.000Z",
    salt: field(32),
    nonce: field(12),
    ciphertext: field(48)
  };
  // The padded standard Base64 form is intentional: browser `btoa()` emits it.
  assert.match(bundle.salt.$bytes, /[+/]/);
  assert.match(bundle.salt.$bytes, /=$/);
  return bundle;
}

const cipherFixtures = new WeakMap<object, Map<string, Uint8Array>>();
async function ciphertextFor(system: Awaited<ReturnType<typeof createTestSystem>>, cookie: string, id: string, bytes: Uint8Array): Promise<Uint8Array> {
  const scope = await scopeHeaders(system, cookie);
  let fixtures = cipherFixtures.get(system);
  if (!fixtures) { fixtures = new Map(); cipherFixtures.set(system, fixtures); }
  const key = id + ':' + sha(bytes);
  let ciphertext = fixtures.get(key);
  if (!ciphertext) {
    const vault = await createVault(scope['x-tbm-vault-id']!);
    ciphertext = encodeObject(await sealObject(vault.keys, { id, revision: id, kind: 'record' }, bytes));
    fixtures.set(key, ciphertext);
  }
  return ciphertext;
}

async function putObject(system: Awaited<ReturnType<typeof createTestSystem>>, cookie: string, id: string, bytes: Uint8Array): Promise<Response> {
  const ciphertext = await ciphertextFor(system, cookie, id, bytes);
  return system.app.request(`https://api.tbm.test/api/v1/objects/${id}`, {
    method: "PUT",
    headers: {
      Origin: system.config.appOrigin!,
      Cookie: cookie,
      ...await scopeHeaders(system, cookie),
      "Content-Type": "application/octet-stream",
      "X-Content-SHA256": sha(ciphertext)
    },
    body: ciphertext
  });
}

test("registration stays pending until a fresh admin approval, then login creates an active cookie session", async () => {
  const system = await createTestSystem();
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const missingName = await requestJson(system, "POST", "/api/v1/auth/otp/request", {
      email: "missing-workplace@example.com", purpose: "registration", workplaceCode: system.workplaceCode
    });
    assert.equal(missingName.status, 400, "old codes cannot replace the workplace name");
    const pending = await makePendingRegistration(system, "worker@example.com");
    const meBefore = await requestJson(system, "GET", "/api/v1/me", undefined, pending.pendingCookie);
    assert.equal(meBefore.status, 401);

    const unassigned = await system.db.query<{ workplace_id: string | null }>("SELECT workplace_id FROM registration_requests WHERE id = $1", [pending.id]);
    assert.equal(unassigned.rows[0]!.workplace_id, null, "registration needs no existing workplace");
    const countBefore = await system.db.query<{ count: number }>("SELECT count(*)::int AS count FROM workplaces");
    const decisionPath = `/api/v1/admin/registration-requests/${pending.id}/decision`;
    assert.equal((await requestJson(system, "POST", decisionPath, { decision: "approved", version: 2 }, pending.pendingCookie)).status, 401);
    assert.equal((await requestJson(system, "POST", decisionPath, { decision: "approved", version: 2 }, adminCookie)).status, 403);
    await reauthAdmin(system, adminCookie);
    const version = await system.db.query<{ version: number }>("SELECT version FROM registration_requests WHERE id = $1", [pending.id]);
    const decision = await requestJson(
      system,
      "POST",
      `/api/v1/admin/registration-requests/${pending.id}/decision`,
      { decision: "approved", version: Number(version.rows[0]!.version) },
      adminCookie
    );
    assert.equal(decision.status, 204);
    assert.equal((await requestJson(system, "POST", decisionPath, { decision: "approved", version: 2 }, adminCookie)).status, 409);
    const sites = await system.db.query<{ id: string; name: string }>("SELECT w.id, w.name FROM workplaces w JOIN app_users u ON u.workplace_id = w.id WHERE u.normalized_email = $1", [system.auth.cipher.lookup("worker@example.com")]);
    assert.equal(sites.rowCount, 1);
    assert.match(sites.rows[0]!.name, /^acct1\./);
    assert.equal(system.auth.cipher.open(sites.rows[0]!.name, `workplaces:${sites.rows[0]!.id}:name`), "테스트 사업장");
    const countAfter = await system.db.query<{ count: number }>("SELECT count(*)::int AS count FROM workplaces");
    assert.equal(countAfter.rows[0]!.count, countBefore.rows[0]!.count + 1);
    const listed = await requestJson(system, "GET", "/api/v1/admin/workplaces", undefined, adminCookie);
    assert.ok(!(await listed.text()).includes("joinCode"));


    const loginRequest = await requestOtp(system, "worker@example.com", "login");
    const login = await verifyOtp(system, loginRequest, system.mailbox.last("worker@example.com", "login"));
    assert.equal(login.status, 200);
    const payload = await login.json() as { status: string; user: { email: string; role: string; vaultId: string } };
    assert.equal(payload.status, "active");
    assert.equal(payload.user.email, "worker@example.com");
    assert.equal(payload.user.role, "user");
    assert.ok(payload.user.vaultId);
    const denied = await makePendingRegistration(system, "declined@example.com");
    const denyPath = `/api/v1/admin/registration-requests/${denied.id}/decision`;
    const workerCookie = cookieOf(login);
    await system.db.query("UPDATE app_users SET role = 'admin' WHERE normalized_email = $1", [system.auth.cipher.lookup("worker@example.com")]);
    await system.db.query("UPDATE auth_sessions SET reauthenticated_at = created_at WHERE user_id IN (SELECT id FROM app_users WHERE normalized_email = $1)", [system.auth.cipher.lookup("worker@example.com")]);
    assert.equal((await requestJson(system, "POST", denyPath, { decision: "approved", version: 2 }, workerCookie)).status, 403, "a different email cannot approve even with an admin role");
    assert.equal((await requestJson(system, "GET", "/api/v1/admin/registration-requests", undefined, workerCookie)).status, 403);
    await system.db.query("UPDATE app_users SET role = 'user' WHERE normalized_email = $1", [system.auth.cipher.lookup("worker@example.com")]);
    assert.equal((await requestJson(system, "POST", denyPath, { decision: "rejected", version: 2 }, adminCookie)).status, 204);
    const afterRejection = await system.db.query<{ count: number }>("SELECT count(*)::int AS count FROM workplaces");
    assert.equal(afterRejection.rows[0]!.count, countAfter.rows[0]!.count, "rejection and unauthorized approval create no workplace");

  } finally {
    await system.close();
  }
});

test("OTP checks purpose, burns on replay and five failures, and applies cumulative rate limits", async () => {
  const system = await createTestSystem();
  try {
    const registration = await requestOtp(system, "otp@example.com", "registration");
    const registrationCode = system.mailbox.last("otp@example.com", "registration");
    const wrongCode = await verifyOtp(system, registration, "000000");
    assert.equal(wrongCode.status, 401);

    // A valid code remains usable after one wrong attempt, proving it is bound to its request ID rather than a global code.
    const verified = await verifyOtp(system, registration, registrationCode);
    assert.equal(verified.status, 200);
    const replay = await verifyOtp(system, registration, registrationCode);
    assert.equal(replay.status, 401);
    const statusRequest = await requestOtp(system, "otp@example.com", "registration_status");
    const swappedPurpose = await verifyOtp(system, statusRequest, registrationCode);
    assert.equal(swappedPurpose.status, 401);
    const statusVerified = await verifyOtp(system, statusRequest, system.mailbox.last("otp@example.com", "registration_status"));
    assert.equal(statusVerified.status, 200);

    const second = await requestOtp(system, "five-failures@example.com", "registration");
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const failed = await verifyOtp(system, second, "111111");
      assert.equal(failed.status, 401);
    }
    const burned = await verifyOtp(system, second, system.mailbox.last("five-failures@example.com", "registration"));
    assert.equal(burned.status, 401);

    const { adminCookie } = await bootstrapInitialAdmin(system);
    system.advance(60 * 60 + 1);
    for (let request = 0; request < 5; request += 1) {
      const response = await requestJson(system, "POST", "/api/v1/auth/otp/request", { email: "admin@example.test", purpose: "login" }, adminCookie);
      assert.equal(response.status, 200);
      system.advance(61);
    }
    const sixth = await requestJson(system, "POST", "/api/v1/auth/otp/request", { email: "admin@example.test", purpose: "login" }, adminCookie);
    assert.equal(sixth.status, 429);
  } finally {
    await system.close();
  }
});

test("current user state revokes an existing suspended session", async () => {
  const system = await createTestSystem();
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const user = await approveUser(system, adminCookie, "suspended@example.com");
    const before = await requestJson(system, "GET", "/api/v1/me", undefined, user.cookie);
    assert.equal(before.status, 200);

    await reauthAdmin(system, adminCookie);
    const suspend = await requestJson(
      system,
      "POST",
      `/api/v1/admin/users/${user.userId}/status`,
      { status: "suspended" },
      adminCookie
    );
    assert.equal(suspend.status, 204);
    const after = await requestJson(system, "GET", "/api/v1/me", undefined, user.cookie);
    assert.equal(after.status, 401);
  } finally {
    await system.close();
  }
});

test("ciphertext objects and vault key bundles stay isolated by owner and immutable across retry", async () => {
  const system = await createTestSystem();
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const alice = await approveUser(system, adminCookie, "alice@example.com");
    const bob = await approveUser(system, adminCookie, "bob@example.com");
    const me = await requestJson(system, "GET", "/api/v1/me", undefined, alice.cookie);
    const aliceVault = (await me.json() as { user: { vaultId: string } }).user.vaultId;
    const bundle = clientBundleFixture(aliceVault);
    const putBundle = await requestJson(system, "PUT", "/api/v1/vault/key-bundle", { vaultId: aliceVault, expectedVersion: null, bundle }, alice.cookie);
    assert.equal(putBundle.status, 200);
    const staleBundle = await requestJson(
      system,
      "PUT",
      "/api/v1/vault/key-bundle",
      {
        vaultId: aliceVault,
        expectedVersion: null,
        bundle: { ...bundle, ciphertext: { $bytes: Buffer.alloc(48, 0x01).toString("base64") } }
      },
      alice.cookie
    );
    assert.equal(staleBundle.status, 409);
    const deviceEnvelope = await requestJson(
      system,
      "PUT",
      "/api/v1/vault/key-bundle",
      { vaultId: aliceVault, expectedVersion: 1, bundle: { ...bundle, deviceEnvelope: { format: "tbm-device-envelope" } } },
      alice.cookie
    );
    assert.equal(deviceEnvelope.status, 400);
    const wrongVault = await requestJson(
      system,
      "PUT",
      "/api/v1/vault/key-bundle",
      { vaultId: aliceVault, expectedVersion: 1, bundle: { ...bundle, vaultId: randomUUID() } },
      alice.cookie
    );
    assert.equal(wrongVault.status, 400);
    const bobBundle = await requestJson(system, "GET", "/api/v1/vault/key-bundle", undefined, bob.cookie);
    assert.equal(bobBundle.status, 404);

    const objectId = randomUUID();
    const ciphertext = new Uint8Array([1, 2, 3, 4, 5]);
    const initial = await putObject(system, alice.cookie, objectId, ciphertext);
    assert.equal(initial.status, 201);
    const retry = await putObject(system, alice.cookie, objectId, ciphertext);
    assert.equal(retry.status, 200);
    const conflict = await putObject(system, alice.cookie, objectId, new Uint8Array([9, 9, 9]));
    assert.equal(conflict.status, 409);

    const crossRead = await system.app.request(`https://api.tbm.test/api/v1/objects/${objectId}`, {
      headers: { Origin: system.config.appOrigin!, Cookie: bob.cookie, ...await scopeHeaders(system, bob.cookie) }
    });
    assert.equal(crossRead.status, 404);
  } finally {
    await system.close();
  }
});

test("revision CAS preserves history, reports stale parent conflicts, and emits complete change metadata", async () => {
  const system = await createTestSystem();
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const alice = await approveUser(system, adminCookie, "history@example.com");
    const firstObject = randomUUID();
    const attachment = randomUUID();
    assert.equal((await putObject(system, alice.cookie, firstObject, new Uint8Array([1, 2, 3]))).status, 201);
    assert.equal((await putObject(system, alice.cookie, attachment, new Uint8Array([4, 5, 6]))).status, 201);
    const recordId = randomUUID();
    const revisionId = randomUUID();
    const first = await requestJson(
      system,
      "POST",
      `/api/v1/records/${recordId}/revisions`,
      { revisionId, parentRevisionId: null, objectId: firstObject, objectIds: [attachment], deleted: false },
      alice.cookie
    );
    assert.equal(first.status, 201);
    const retry = await requestJson(
      system,
      "POST",
      `/api/v1/records/${recordId}/revisions`,
      { revisionId, parentRevisionId: null, objectId: firstObject, objectIds: [attachment], deleted: false },
      alice.cookie
    );
    assert.equal(retry.status, 200);

    const bob = await approveUser(system, adminCookie, "replay-attacker@example.com");
    const crossAccountReplay = await requestJson(
      system,
      "POST",
      `/api/v1/records/${recordId}/revisions`,
      { revisionId, parentRevisionId: null, objectId: firstObject, objectIds: [attachment], deleted: false },
      bob.cookie
    );
    // RLS hides foreign objects; the generic missing-reference response reveals no owner.
    assert.equal(crossAccountReplay.status, 409);

    const tooManyReferences = await requestJson(
      system,
      "POST",
      `/api/v1/records/${randomUUID()}/revisions`,
      {
        revisionId: randomUUID(),
        parentRevisionId: null,
        objectId: randomUUID(),
        objectIds: Array.from({ length: 100 }, () => randomUUID()),
        deleted: false
      },
      alice.cookie
    );
    assert.equal(tooManyReferences.status, 400);

    const stale = await requestJson(
      system,
      "POST",
      `/api/v1/records/${recordId}/revisions`,
      { revisionId: randomUUID(), parentRevisionId: null, objectId: firstObject, objectIds: [], deleted: false },
      alice.cookie
    );
    assert.equal(stale.status, 409);
    const changes = await requestJson(system, "GET", "/api/v1/changes?cursor=0&limit=10", undefined, alice.cookie);
    assert.equal(changes.status, 200);
    const body = await changes.json() as { changes: Array<{ recordId: string; objectIds: string[]; parentRevisionId: string | null; sequence: number }>; cursor: number };
    assert.equal(body.changes.length, 1);
    assert.equal(body.changes[0]!.recordId, recordId);
    assert.deepEqual(body.changes[0]!.objectIds, [attachment, firstObject].sort());
    assert.equal(body.changes[0]!.parentRevisionId, null);
    assert.equal(body.cursor, body.changes[0]!.sequence);
  } finally {
    await system.close();
  }
});

test("quota reservation rejects over-limit uploads before writing ciphertext", async () => {
  const system = await createTestSystem({ quotaBytes: 3n });
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const user = await approveUser(system, adminCookie, "quota@example.com");
    const response = await putObject(system, user.cookie, randomUUID(), new Uint8Array([1, 2, 3, 4]));
    assert.equal(response.status, 507);
    const payload = await response.json() as { code: string };
    assert.equal(payload.code, "QUOTA_EXCEEDED");
  } finally {
    await system.close();
  }
});

test("an abandoned staging upload is reclaimed after its reservation expires", async () => {
  const system = await createTestSystem();
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const user = await approveUser(system, adminCookie, "abandoned@example.com");
    const scope = await scopeHeaders(system, user.cookie);
    const id = randomUUID();
    const plain = new Uint8Array([7, 7, 7]);
    const ciphertext = await ciphertextFor(system, user.cookie, id, plain);
    // State left when an instance stops between staging and finalize.
    await system.db.query(
      `INSERT INTO cipher_objects(id, owner_user_id, vault_id, storage_key, bytes, sha256, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'staging')`,
      [id, scope["x-tbm-user-id"], scope["x-tbm-vault-id"], `cipher/${randomUUID()}`, ciphertext.byteLength, sha(ciphertext)]
    );
    await system.db.query(
      "INSERT INTO quota_reservations(object_id, user_id, bytes, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)",
      [id, scope["x-tbm-user-id"], ciphertext.byteLength, system.now(), new Date(system.now().getTime() + 3600_000)]
    );
    await system.db.query("UPDATE user_quotas SET reserved_bytes = reserved_bytes + $2 WHERE user_id = $1", [scope["x-tbm-user-id"], ciphertext.byteLength]);
    const blocked = await putObject(system, user.cookie, id, plain);
    assert.equal(blocked.status, 409, "a live reservation still protects a concurrent upload");
    assert.equal(((await blocked.json()) as { code: string }).code, "OBJECT_UPLOAD_IN_PROGRESS");
    await system.db.query(
      "UPDATE quota_reservations SET created_at = $2, expires_at = $3 WHERE object_id = $1",
      [id, new Date(system.now().getTime() - 7200_000), new Date(system.now().getTime() - 1000)]
    );
    const reclaimed = await putObject(system, user.cookie, id, plain);
    assert.equal(reclaimed.status, 201);
    const quota = await system.db.query<{ used_bytes: string; reserved_bytes: string }>(
      "SELECT used_bytes, reserved_bytes FROM user_quotas WHERE user_id = $1",
      [scope["x-tbm-user-id"]]
    );
    assert.equal(Number(quota.rows[0]!.reserved_bytes), 0, "the abandoned reservation is released");
    assert.equal(Number(quota.rows[0]!.used_bytes), ciphertext.byteLength);
  } finally {
    await system.close();
  }
});

test("a delayed reclaim never releases another request's fresh upload", async () => {
  const system = await createTestSystem();
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const user = await approveUser(system, adminCookie, "race@example.com");
    const scope = await scopeHeaders(system, user.cookie);
    const session = (await system.auth.getActiveSession(user.cookie.split("=", 2)[1]!))!;
    const id = randomUUID();
    const plain = new Uint8Array([1, 2, 3]);
    const ciphertext = await ciphertextFor(system, user.cookie, id, plain);
    // A failed row whose blob deletion failed earlier.
    await system.db.query(
      `INSERT INTO cipher_objects(id, owner_user_id, vault_id, storage_key, bytes, sha256, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'failed')`,
      [id, scope["x-tbm-user-id"], scope["x-tbm-vault-id"], `cipher/${randomUUID()}`, ciphertext.byteLength, sha(ciphertext)]
    );
    const files = new FilesystemBlobStore(system.blobsRoot);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let puts = 0;
    const blobs = {
      async put(key: string, bytes: Uint8Array) {
        puts += 1;
        if (puts === 1) await gate;
        await files.put(key, bytes);
      },
      get: (key: string) => files.get(key),
      delete: (key: string) => files.delete(key),
    };
    const service = new ObjectService(system.runtimeDb, blobs, () => system.now());
    const internals = service as unknown as {
      stage(...args: unknown[]): Promise<{ stale?: boolean; row: { storage_key: string } }>;
      releaseFailedUpload(...args: unknown[]): Promise<boolean>;
    };
    // B sees the stale row, then is delayed.
    const seenByB = await internals.stage(session, id, sha(ciphertext), ciphertext);
    assert.equal(seenByB.stale, true);
    // A reclaims it and is now uploading a fresh staging row.
    const a = service.put(session, id, sha(ciphertext), ciphertext);
    for (let tick = 0; tick < 50 && puts === 0; tick += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    // B resumes: its reclaim targets the row it saw, not A's.
    assert.equal(await internals.releaseFailedUpload(session, id, seenByB.row.storage_key), false);
    release();
    const result = await a;
    assert.equal(result.object.status, "committed");
    const row = await system.db.query<{ status: string; storage_key: string }>("SELECT status, storage_key FROM cipher_objects WHERE id = $1", [id]);
    assert.equal(row.rows[0]!.status, "committed");
    assert.ok(await files.get(row.rows[0]!.storage_key), "the committed row's blob exists");
    const quota = await system.db.query<{ used_bytes: string; reserved_bytes: string }>(
      "SELECT used_bytes, reserved_bytes FROM user_quotas WHERE user_id = $1",
      [scope["x-tbm-user-id"]]
    );
    assert.equal(Number(quota.rows[0]!.reserved_bytes), 0);
    assert.equal(Number(quota.rows[0]!.used_bytes), ciphertext.byteLength);
  } finally {
    await system.close();
  }
});

test("lock and statement timeouts become a retryable 503", async () => {
  const system = await createTestSystem();
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const user = await approveUser(system, adminCookie, "busy@example.com");
    system.auth.quotaFor = async () => {
      throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    };
    const response = await requestJson(system, "GET", "/api/v1/me", undefined, user.cookie);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "5");
    assert.equal(((await response.json()) as { code: string }).code, "DATABASE_BUSY");
  } finally {
    await system.close();
  }
});

test("session inventory exposes no token and current-session revocation immediately ends access", async () => {
  const system = await createTestSystem();
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const sessions = await requestJson(system, "GET", "/api/v1/sessions", undefined, adminCookie);
    assert.equal(sessions.status, 200);
    const body = await sessions.json() as { sessions: Array<{ id: string; current: boolean; token?: string }> };
    assert.equal(body.sessions.length, 1);
    assert.equal(body.sessions[0]!.current, true);
    assert.equal("token" in body.sessions[0]!, false);
    const revoke = await requestJson(system, "POST", `/api/v1/sessions/${body.sessions[0]!.id}/revoke`, {}, adminCookie);
    assert.equal(revoke.status, 204);
    assert.equal((await requestJson(system, "GET", "/api/v1/me", undefined, adminCookie)).status, 401);
  } finally {
    await system.close();
  }
});

test("expired unapproved registration metadata is scrubbed and may be re-registered", async () => {
  const system = await createTestSystem();
  try {
    const pending = await makePendingRegistration(system, "expires@example.com");
    const before = await system.db.query<{ expires_at: Date }>("SELECT expires_at FROM registration_requests WHERE id = $1", [pending.id]);
    const expiry = new Date(before.rows[0]!.expires_at);
    const result = await cleanupExpiredAuthentication(system.db, new Date(expiry.getTime() + 1));
    assert.equal(result.registrations, 1);
    const scrubbed = await system.db.query<{ status: string; email: string; name: string | null; organization: string | null }>(
      "SELECT status, email, name, organization FROM registration_requests WHERE id = $1",
      [pending.id]
    );
    assert.equal(scrubbed.rows[0]!.status, "expired");
    assert.match(scrubbed.rows[0]!.email, /^expired:/);
    assert.equal(scrubbed.rows[0]!.name, null);
    assert.equal(scrubbed.rows[0]!.organization, null);
    const again = await requestOtp(system, "expires@example.com", "registration");
    assert.ok(again);
  } finally {
    await system.close();
  }
});

test("missing production configuration fails closed instead of issuing a fake authentication response", async () => {
  const system = await createTestSystem();
  try {
    const app = createApp({ config: { ...system.config, missing: ["SMTP_URL"] } });
    const response = await app.request("https://api.tbm.test/api/v1/auth/otp/request", {
      method: "POST",
      headers: { Origin: system.config.appOrigin!, "Content-Type": "application/json" },
      body: JSON.stringify({ email: "missing@example.com", purpose: "login" })
    });
    assert.equal(response.status, 503);
    const body = await response.json() as { code: string };
    assert.equal(body.code, "SERVICE_UNAVAILABLE");
  } finally {
    await system.close();
  }
});

test("configuration accepts only bare production origins and JSON control bodies stay bounded", async () => {
  const baseEnvironment = {
    BOOTSTRAP_ADMIN_EMAIL: "admin@example.test",
    NODE_ENV: "production",
    CLOUD_SQL_INSTANCE: "test:region:instance",
    DB_NAME: "tbm", DB_USER: "tbm_runtime", DB_PASSWORD: "test-only",
    OTP_HMAC_SECRET: Buffer.alloc(32, 7).toString("base64url"),
    ACCOUNT_ENCRYPTION_KEYS: JSON.stringify({ test: Buffer.alloc(32, 8).toString("base64url") }),
    ACCOUNT_ACTIVE_KEY_ID: "test",
    ACCOUNT_LOOKUP_KEY: Buffer.alloc(32, 9).toString("base64url"),
    SMTP_URL: "smtps://smtp.test.invalid:465",
    SMTP_FROM: "TBM <test@tbm.test>",
    GCS_BUCKET: "tbm-ciphertexts-test"
  };
  const invalid = loadConfig({ ...baseEnvironment, APP_ORIGIN: "https://app.example.test/a-path" });
  assert.ok(invalid.missing.some((entry) => entry.startsWith("APP_ORIGIN")));
  const desktop = loadConfig({ ...baseEnvironment, APP_ORIGIN: "app://tbm" });
  assert.equal(desktop.missing.length, 0);
  assert.equal(desktop.appOrigin, "app://tbm");
  const domains = loadConfig({ ...baseEnvironment, APP_ORIGIN: "https://legacy.example.test",
    ADDITIONAL_APP_ORIGINS: " https://tbm.example/, https://TBM.example, https://legacy.example.test " });
  assert.equal(domains.missing.length, 0);
  assert.equal(domains.appOrigin, "https://legacy.example.test", "participation links retain the primary origin");
  assert.deepEqual(domains.additionalAppOrigins, ["https://tbm.example"]);
  // Address move: links use app.tbm.example; the old addresses keep working.
  const moved = loadConfig({ ...baseEnvironment, APP_ORIGIN: "https://app.tbm.example",
    ADDITIONAL_APP_ORIGINS: "https://legacy.example.test,https://tbm.example" });
  assert.equal(moved.missing.length, 0);
  assert.equal(moved.appOrigin, "https://app.tbm.example");
  assert.deepEqual(moved.additionalAppOrigins, ["https://legacy.example.test", "https://tbm.example"]);
  for (const value of ["*", "https://*.tbm.example", "http://tbm.example", "https://tbm.example/path", "https://tbm.example?q=1",
    "https://tbm.example#fragment", "https://user:pass@tbm.example", "https://tbm.example,", "https://tbm.example,invalid"]) {
    const invalidAdditional = loadConfig({ ...baseEnvironment, APP_ORIGIN: "https://legacy.example.test", ADDITIONAL_APP_ORIGINS: value });
    assert.ok(invalidAdditional.missing.some(entry => entry.startsWith("ADDITIONAL_APP_ORIGINS")), value);
  }
  assert.ok(loadConfig({ ...baseEnvironment, ADDITIONAL_APP_ORIGINS: "https://tbm.example" }).missing.includes("APP_ORIGIN"));

  const system = await createTestSystem();
  try {
    const response = await requestJson(system, "POST", "/api/v1/auth/otp/request", {
      email: "too-large@example.com",
      purpose: "registration",
      name: "x".repeat(65 * 1024)
    });
    assert.equal(response.status, 413);
    const body = await response.json() as { code: string };
    assert.equal(body.code, "JSON_BODY_TOO_LARGE");
  } finally {
    await system.close();
  }
});

test("both exact domains support OTP login while foreign and missing origins remain blocked", async () => {
  const system = await createTestSystem();
  system.config.appOrigin = "https://legacy.example.test";
  system.config.additionalAppOrigins = ["https://tbm.example"];
  try {
    const { adminId } = await bootstrapInitialAdmin(system);
    for (const origin of ["https://legacy.example.test", "https://tbm.example"]) {
      const preflight = await system.app.request(`${origin}/api/v1/auth/otp/request`, {
        method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST" }
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
      assert.equal(preflight.headers.get("access-control-allow-credentials"), "true");
      assert.equal(preflight.headers.get("vary"), "Origin");
      system.advance(61);
      const request = await system.app.request(`${origin}/api/v1/auth/otp/request`, {
        method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ email: "admin@example.test", purpose: "login" })
      });
      assert.equal(request.status, 200);
      const { requestId } = await request.json() as { requestId: string };
      const login = await system.app.request(`${origin}/api/v1/auth/otp/verify`, {
        method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ requestId, code: system.mailbox.last("admin@example.test", "login") })
      });
      assert.equal(login.status, 200);
      assert.equal(login.headers.get("access-control-allow-origin"), origin);
      assert.doesNotMatch(login.headers.get("set-cookie")!, /Domain=/i, "cookies stay host-only");
      const me = await system.app.request(`${origin}/api/v1/me`, { headers: { Origin: origin, Cookie: cookieOf(login) } });
      assert.equal(me.status, 200);
      assert.equal((await me.json() as { user: { id: string } }).user.id, adminId);
    }
    const mailCount = system.mailbox.messages.length;
    for (const origin of [undefined, "null", "https://foreign.invalid", "https://tbm.example.evil.invalid", "https://www.tbm.example", "http://tbm.example", "https://tbm.example:8443"]) {
      for (const method of ["OPTIONS", "POST"]) {
        const response = await system.app.request("https://tbm.example/api/v1/auth/otp/request", {
          method, headers: { ...(origin ? { Origin: origin } : {}), "Content-Type": "application/json" },
          ...(method === "POST" ? { body: JSON.stringify({ email: "admin@example.test", purpose: "login" }) } : {})
        });
        assert.equal(response.status, 403, `${method} ${origin}`);
        assert.equal((await response.json() as { code: string }).code, origin ? "ORIGIN_NOT_ALLOWED" : "ORIGIN_REQUIRED");
        assert.equal(response.headers.get("access-control-allow-origin"), null);
        assert.equal(response.headers.get("cache-control"), "no-store");
      }
    }
    assert.equal(system.mailbox.messages.length, mailCount, "blocked requests never reach OTP delivery");
  } finally {
    await system.close();
  }
});
