import assert from "node:assert/strict";
import test from "node:test";
import { createTestSystem, cookieOf, requestJson, requestOtp, verifyOtp } from "./support.js";

test("registration notifies the operator once, after verification commits", { timeout: 30000 }, async () => {
  const system = await createTestSystem();
  try {
    const email = "workplace@example.com";
    const first = await requestOtp(system, email, "registration");
    const firstCode = system.mailbox.last(email, "registration");
    assert.equal(system.mailbox.registrationNotifications.length, 0);
    system.advance(61);
    const current = await requestOtp(system, email, "registration");
    const code = system.mailbox.last(email, "registration");
    assert.equal((await verifyOtp(system, first, firstCode)).status, 401);
    const wrongCode = code === "000000" ? "000001" : "000000";
    assert.equal((await verifyOtp(system, current, wrongCode)).status, 401);
    assert.equal(system.mailbox.registrationNotifications.length, 0);

    const send = system.mailbox.sendRegistrationRequest.bind(system.mailbox);
    system.mailbox.sendRegistrationRequest = async input => {
      // A separate DB operation can see committed state before SMTP is called.
      const row = await system.db.query("SELECT status FROM registration_requests WHERE id = $1", [input.requestId]);
      assert.equal(row.rows[0]!.status, "pending_approval");
      await send(input);
    };
    const response = await verifyOtp(system, current, code);
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.status, "pending_approval");
    assert.equal(JSON.stringify(payload).includes("registrationNotification"), false);
    assert.equal(system.mailbox.registrationNotifications.length, 1);
    const notification = system.mailbox.registrationNotifications[0]!;
    assert.deepEqual(notification, {
      email: "admin@example.test",
      applicantEmail: email,
      workplaceName: "테스트 사업장",
      requestId: notification.requestId,
      requestedAt: system.now().toISOString(),
      appOrigin: "https://tbm.test"
    });
    assert.equal((await verifyOtp(system, current, code)).status, 401);
    const status = await requestOtp(system, email, "registration_status");
    assert.equal((await verifyOtp(system, status, system.mailbox.last(email, "registration_status"))).status, 200);
    assert.equal(system.mailbox.registrationNotifications.length, 1);
  } finally {
    await system.close();
  }
});

test("SMTP failure preserves the pending request and logs only its ID", async t => {
  const system = await createTestSystem();
  const logged: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { logged.push(args); });
  try {
    const email = "failed-mail@example.com";
    system.mailbox.sendRegistrationRequest = async () => {
      throw new Error("smtps://secret-password@server.invalid applicant=" + email);
    };
    const requestId = await requestOtp(system, email, "registration");
    const response = await verifyOtp(system, requestId, system.mailbox.last(email, "registration"));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, "pending_approval");
    const pending = await requestJson(system, "GET", "/api/v1/registration-status", undefined, cookieOf(response));
    assert.equal(pending.status, 200);
    const row = await system.db.query("SELECT id, status FROM registration_requests WHERE normalized_email = $1", [system.auth.cipher.lookup(email)]);
    assert.equal(row.rows[0]!.status, "pending_approval");
    assert.deepEqual(logged, [[JSON.stringify({ event: "registration_notification_failed", registrationRequestId: row.rows[0]!.id })]]);
  } finally {
    await system.close();
  }
});

test("rolled back registration never sends an approval notification", async () => {
  const system = await createTestSystem();
  try {
    const email = "rollback@example.com";
    const requestId = await requestOtp(system, email, "registration");
    const code = system.mailbox.last(email, "registration");
    const transaction = system.runtimeDb.transaction.bind(system.runtimeDb);
    system.runtimeDb.transaction = fn => transaction(async tx => {
      await fn(tx);
      throw new Error("simulated commit failure");
    });
    await assert.rejects(system.auth.verifyOtp(requestId, code, { ip: "test" }), /simulated commit failure/);
    assert.equal(system.mailbox.registrationNotifications.length, 0);
    system.runtimeDb.transaction = transaction;
    assert.equal((await verifyOtp(system, requestId, code)).status, 200);
    assert.equal(system.mailbox.registrationNotifications.length, 1);
  } finally {
    await system.close();
  }
});
