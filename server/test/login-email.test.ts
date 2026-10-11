import assert from 'node:assert/strict';
import test from 'node:test';
import { bootstrapInitialAdmin, createTestSystem, requestJson, requestOtp, verifyOtp } from './support.js';

const message = '등록된 이메일이 아닙니다. 관리자에게 문의하세요.';

test('unregistered login returns the requested hint, sends no mail, and retains rate limits', async () => {
  const system = await createTestSystem();
  try {
    for (let i = 0; i < 5; i++) {
      const response = await requestJson(system, 'POST', '/api/v1/auth/otp/request', { email: 'missing@example.test', purpose: 'login' });
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { code: 'EMAIL_NOT_REGISTERED', message });
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    const limited = await requestJson(system, 'POST', '/api/v1/auth/otp/request', { email: 'missing@example.test', purpose: 'login' });
    assert.equal(limited.status, 429);
    assert.equal((await limited.json() as {code: string}).code, 'OTP_RATE_LIMITED');
    assert.equal(system.mailbox.messages.length, 0);
    assert.equal((await system.db.query('SELECT id FROM auth_challenges')).rowCount, 0);
  } finally { await system.close(); }
});

test('legacy undeliverable challenge cooldown does not send unregistered users to OTP entry', async () => {
  const system = await createTestSystem();
  try {
    const requestId = await requestOtp(system, 'pending@example.test', 'registration');
    await system.db.query("UPDATE auth_challenges SET purpose='login',delivery_allowed=false WHERE id=$1", [requestId]);
    const mailCount = system.mailbox.messages.length;
    const response = await requestJson(system, 'POST', '/api/v1/auth/otp/request', { email: 'pending@example.test', purpose: 'login' });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { code: 'EMAIL_NOT_REGISTERED', message });
    assert.equal(system.mailbox.messages.length, mailCount);
  } finally { await system.close(); }
});

test('registered login, registration and status request behavior remains available', async () => {
  const system = await createTestSystem();
  try {
    const { adminId } = await bootstrapInitialAdmin(system);
    system.advance(61);
    const requestId = await requestOtp(system, 'admin@example.test', 'login');
    const verified = await verifyOtp(system, requestId, system.mailbox.last('admin@example.test', 'login'));
    assert.equal(verified.status, 200);
    assert.equal((await verified.json() as {user:{id:string}}).user.id, adminId);
    const registration = await requestOtp(system, 'new@example.test', 'registration');
    assert.ok(registration);
    assert.ok(system.mailbox.last('new@example.test', 'registration'));
    const status = await requestJson(system, 'POST', '/api/v1/auth/otp/request', { email: 'unknown@example.test', purpose: 'registration_status' });
    assert.equal(status.status, 200);
  } finally { await system.close(); }
});
