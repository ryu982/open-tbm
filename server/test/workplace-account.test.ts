import assert from "node:assert/strict";
import test from "node:test";
import { bootstrapInitialAdmin, cookieOf, createTestSystem, makePendingRegistration, reauthAdmin, requestJson, requestOtp, verifyOtp } from "./support.js";

test("operator creates a workplace with an encrypted shared account that can log in by OTP", async () => {
  const system = await createTestSystem();
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const create = (body: unknown, cookie = adminCookie) => requestJson(system, "POST", "/api/v1/admin/workplaces", body, cookie);
    assert.equal((await create({ name: "서울 사업장", email: "site@example.com" })).status, 403);
    await reauthAdmin(system, adminCookie);
    assert.equal((await create({ name: "서울 사업장", email: "not-an-email" })).status, 400);
    assert.equal((await create({ name: "서울 사업장", email: "x".repeat(255) })).status, 400);
    const created = await create({ name: " 서울 사업장 ", email: " SITE+TBM@Example.com " });
    assert.equal(created.status, 201);
    const site = await created.json() as { id: string; name: string; email: string };
    assert.equal(site.name, "서울 사업장");
    assert.equal(site.email, "site+tbm@example.com");
    const rows = await system.db.query(
      `SELECT u.id, u.email, u.role, u.status, v.id AS vault_id, q.limit_bytes, s.vault_id AS sequence_vault_id
       FROM app_users u JOIN vaults v ON v.owner_user_id = u.id
       JOIN user_quotas q ON q.user_id = u.id JOIN vault_sequences s ON s.vault_id = v.id
       WHERE u.workplace_id = $1`, [site.id]);
    assert.equal(rows.rowCount, 1);
    const row = rows.rows[0]!;
    assert.equal(row.role, "user");
    assert.equal(row.status, "active");
    assert.equal(BigInt(row.limit_bytes as string), system.config.defaultQuotaBytes);
    assert.match(row.email as string, /^acct1\./);
    assert.equal(system.auth.cipher.open(row.email as string, `app_users:${row.id}:email`), site.email);
    const listed = await requestJson(system, "GET", "/api/v1/admin/workplaces", undefined, adminCookie);
    assert.ok((await listed.json()).workplaces.some((item: { id: string; email?: string }) => item.id === site.id && item.email === site.email));
    const id = await requestOtp(system, site.email, "login");
    const login = await verifyOtp(system, id, system.mailbox.last(site.email, "login"));
    assert.equal(login.status, 200);
    const user = (await login.json()).user;
    assert.equal(user.workplaceId, site.id);
    assert.equal(user.vaultId, row.vault_id);
    assert.equal((await create({ name: "금지", email: "other@example.com" }, cookieOf(login))).status, 401);
    assert.equal((await requestJson(system, "GET", "/api/v1/admin/workplaces", undefined, cookieOf(login))).status, 403);
    for (const email of [" SITE+TBM@example.com ", "admin@example.test"]) {
      const duplicate = await create({ name: "중복 사업장", email });
      assert.equal(duplicate.status, 409);
      assert.equal((await duplicate.json()).code, "ACCOUNT_EXISTS");
    }
    await system.db.query("UPDATE app_users SET status = 'suspended' WHERE id = $1", [row.id]);
    assert.equal((await create({ name: "재등록 불가", email: site.email })).status, 409);
    for (const body of [{ name: "이메일 없는 사업장" }, { name: "빈 이메일 사업장", email: "  " }]) {
      const response = await create(body);
      assert.equal(response.status, 201);
      assert.equal((await response.json()).email, undefined);
    }
    const count = await system.db.query("SELECT count(*)::int AS count FROM workplaces");
    assert.equal(count.rows[0]!.count, 4, "invalid and duplicate requests leave no extra workplaces");
  } finally { await system.close(); }
});

test("direct account creation resolves a pending request and invalidates unverified registration codes", async () => {
  const system = await createTestSystem();
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    await reauthAdmin(system, adminCookie);
    const pending = await makePendingRegistration(system, "pending-site@example.com");
    const approved = await requestJson(system, "POST", "/api/v1/admin/workplaces", { name: "승인 사업장", email: "pending-site@example.com" }, adminCookie);
    assert.equal(approved.status, 201);
    const site = await approved.json();
    const status = await requestJson(system, "GET", "/api/v1/registration-status", undefined, pending.pendingCookie);
    assert.equal((await status.json()).status, "active");
    const row = await system.db.query("SELECT status, workplace_id, decided_by_user_id FROM registration_requests WHERE id = $1", [pending.id]);
    assert.equal(row.rows[0]!.status, "approved");
    assert.equal(row.rows[0]!.workplace_id, site.id);
    assert.ok(row.rows[0]!.decided_by_user_id);
    assert.equal((await requestJson(system, "POST", `/api/v1/admin/registration-requests/${pending.id}/decision`, { decision: "approved", version: 2 }, adminCookie)).status, 409);
    const otpId = await requestOtp(system, "unverified-site@example.com", "registration");
    const code = system.mailbox.last("unverified-site@example.com", "registration");
    const created = await requestJson(system, "POST", "/api/v1/admin/workplaces", { name: "직접 생성 사업장", email: "unverified-site@example.com" }, adminCookie);
    assert.equal(created.status, 201);
    assert.equal((await verifyOtp(system, otpId, code)).status, 401);
    const loginId = await requestOtp(system, "unverified-site@example.com", "login");
    assert.equal((await verifyOtp(system, loginId, system.mailbox.last("unverified-site@example.com", "login"))).status, 200);
  } finally { await system.close(); }
});

test("account provisioning failure rolls back both the workplace and account", async () => {
  const system = await createTestSystem();
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    await reauthAdmin(system, adminCookie);
    const count = await system.db.query("SELECT count(*)::int AS count FROM workplaces");
    system.config.defaultQuotaBytes = 0n; // Force a database constraint failure after account and vault insertion.
    const failed = await requestJson(system, "POST", "/api/v1/admin/workplaces", { name: "실패 사업장", email: "rollback-site@example.com" }, adminCookie);
    assert.equal(failed.status, 500);
    const after = await system.db.query("SELECT count(*)::int AS count FROM workplaces");
    assert.equal(after.rows[0]!.count, count.rows[0]!.count);
    const accounts = await system.db.query("SELECT id FROM app_users WHERE normalized_email = $1", [system.auth.cipher.lookup("rollback-site@example.com")]);
    assert.equal(accounts.rowCount, 0);
  } finally { await system.close(); }
});
