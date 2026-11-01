import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createApp } from "../src/app.js";
import { ApiError } from "../src/errors.js";
import { RequestSecurity } from "../src/request-security.js";
import { bootstrapInitialAdmin, cookieOf, createTestSystem, requestJson, requestOtp, verifyOtp } from "./support.js";

test("private and newly added API routes deny anonymous callers before parsing input", async () => {
  const system = await createTestSystem();
  try {
    system.app.get("/api/v1/future-private", context => context.json({ secret: true }));
    system.app.get("/api/v2/future-private", context => context.json({ secret: true }));
    for (const [method, path] of [
      ["GET", "/api/v1/me"], ["GET", "/api/v1/vault/access"], ["GET", "/api/v1/changes"],
      ["GET", `/api/v1/objects/${randomUUID()}`], ["GET", `/api/v1/records/${randomUUID()}/revisions`],
      ["GET", "/api/v1/employees"], ["GET", "/api/v1/signatures/config"], ["GET", "/api/v1/sessions"],
      ["GET", "/api/v1/admin/users"], ["POST", "/api/v1/admin/workplaces"],
      ["GET", "/api/v1/future-private"], ["GET", "/api/v2/future-private"], ["GET", "/api/v1/auth/otp/request"]
    ]) {
      const response = await requestJson(system, method!, path!);
      assert.equal(response.status, 401, `${method} ${path}`);
      assert.match(response.headers.get("cache-control")!, /no-store/);
    }
    const { adminCookie } = await bootstrapInitialAdmin(system);
    // No reauth: malformed admin input must not reach a handler first.
    assert.equal((await requestJson(system, "POST", "/api/v1/admin/workplaces", {}, adminCookie)).status, 403);
  } finally { await system.close(); }
});

test("health, unknown routes and missing configuration never expose internal configuration", async () => {
  const system = await createTestSystem();
  try {
    const app = createApp({ config: { ...system.config, missing: ["SMTP_URL", "CLOUD_SQL_INSTANCE", "/private/config"] } });
    for (const path of ["/healthz", "/api/v1/me", "/.env", "/backup.sql", "/debug"]) {
      const response = await app.request(`https://api.tbm.test${path}`);
      assert.match(response.headers.get("cache-control")!, /no-store/);
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      assert.doesNotMatch(await response.text(), /SMTP|CLOUD_SQL|\/private|missing|stack/);
    }
  } finally { await system.close(); }
});

test("replicas share atomic session/account budgets; rotation cannot bypass account limits", async () => {
  const system = await createTestSystem();
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    const session = (await system.auth.getActiveSession(adminCookie.split("=", 2)[1]))!;
    const first = system.auth.requestSecurity;
    const replica = new RequestSecurity(system.runtimeDb, () => system.config.otpHmacSecret!, () => system.now());
    const replies = await Promise.allSettled(Array.from({ length: 61 }, (_, i) =>
      (i % 2 ? first : replica).authenticated(session, "download", false)));
    assert.equal(replies.filter(item => item.status === "fulfilled").length, 60);
    assert.equal(replies.filter(item => item.status === "rejected").length, 1);
    for (let i = 0; i < 59; i++) await replica.authenticated({ ...session, sessionId: randomUUID() }, "download", false);
    await assert.rejects(() => first.authenticated({ ...session, sessionId: randomUUID() }, "download", false),
      (error: unknown) => error instanceof ApiError && error.status === 429 && Number(error.headers?.["Retry-After"]) > 0);
    const events = await system.db.query<{ details: unknown }>("SELECT details FROM audit_events WHERE action='security_rate_limited'");
    assert.ok(events.rows.length >= 2);
    assert.doesNotMatch(JSON.stringify(events.rows), new RegExp(`${session.email}|${session.sessionId}`));
    system.advance(61);
    await first.authenticated(session, "download", false);
  } finally { await system.close(); }
});

test("repeated probing throttles, requires a fresh OTP session, then temporarily blocks the account", async () => {
  const system = await createTestSystem();
  try {
    const { adminCookie } = await bootstrapInitialAdmin(system);
    let cookie = adminCookie;
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 20; i++) {
        const response = await requestJson(system, "GET", `/api/v1/probe-${i}`, undefined, cookie);
        assert.equal(response.status, 404);
      }
      for (let i = 0; i < 20; i++) {
        const response = await requestJson(system, "GET", "/api/v1/me", undefined, cookie);
        assert.equal(response.status, 429);
      }
      const denied = await requestJson(system, "GET", "/api/v1/me", undefined, cookie);
      if (round === 0) {
        assert.equal(denied.status, 401);
        assert.equal((await denied.json() as { code: string }).code, "SECURITY_REAUTH_REQUIRED");
        assert.equal(await system.auth.getActiveSession(cookie.split("=", 2)[1]), null);
        system.advance(61);
        const id = await requestOtp(system, "admin@example.test", "login");
        cookie = cookieOf(await verifyOtp(system, id, system.mailbox.last("admin@example.test", "login")));
      } else {
        assert.equal(denied.status, 429);
        assert.equal((await denied.json() as { code: string }).code, "TEMPORARILY_BLOCKED");
      }
    }
    system.advance(15 * 60);
    assert.equal((await requestJson(system, "GET", "/api/v1/me", undefined, cookie)).status, 200);
    assert.equal((await requestJson(system, "GET", "/api/v1/me", undefined, adminCookie)).status, 401);
  } finally { await system.close(); }
});

test("only authenticated proxy IPs count; alternate IPv6 spelling shares the login budget", async () => {
  const system = await createTestSystem();
  try {
    system.config.trustedProxySecret = "test-proxy-secret-at-least-32-characters";
    const send = (i: number, secret: string) => system.app.request("https://api.tbm.test/api/v1/auth/otp/request", {
      method: "POST",
      headers: { origin: system.config.appOrigin!, "content-type": "application/json",
        "x-tbm-proxy-secret": secret, "x-tbm-client-ip": i % 2 ? "2001:db8::1" : "2001:0db8:0:0:0:0:0:1",
        "x-forwarded-for": `198.51.100.${i}`, "cf-connecting-ip": `198.51.100.${i}` },
      body: "{}"
    });
    for (let i = 0; i < 60; i++) assert.equal((await send(i, system.config.trustedProxySecret)).status, 400);
    assert.equal((await send(60, system.config.trustedProxySecret)).status, 429);
    assert.equal((await send(61, "forged")).status, 400);
    const stored = await system.db.query("SELECT subject_hash FROM auth_rate_limits WHERE scope LIKE 'request-%'");
    assert.doesNotMatch(JSON.stringify(stored.rows), /2001:|198\.51/);
  } finally { await system.close(); }
});
