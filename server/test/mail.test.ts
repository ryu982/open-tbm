import assert from "node:assert/strict";
import test from "node:test";
import nodemailer from "nodemailer";
import { SmtpMailer } from "../src/mail.js";

test("SMTP notification uses the operator recipient and Korean approval instructions", async t => {
  const sent: Record<string, unknown>[] = [];
  t.mock.method(nodemailer, "createTransport", () => ({
    sendMail: async (message: Record<string, unknown>) => { sent.push(message); }
  }));
  const mailer = new SmtpMailer("smtps://test.invalid", "TBM <no-reply@example.com>");
  await mailer.sendRegistrationRequest({
    email: "admin@example.test", applicantEmail: "workplace@example.com",
    workplaceName: "서울 사업장 <검수>", requestId: "request-123",
    requestedAt: "2026-09-27T00:30:00.000Z", appOrigin: "https://tbm.test"
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.to, "admin@example.test");
  assert.equal(sent[0]!.from, "TBM <no-reply@example.com>");
  assert.equal(sent[0]!.subject, "[TBM] 사업장 등록 승인 요청");
  const text = String(sent[0]!.text);
  for (const value of ["서울 사업장 <검수>", "workplace@example.com", "request-123", "한국 시간", "9:30:00", "사업장 계정 관리", "등록 요청", "https://tbm.test"]) {
    assert.ok(text.includes(value), `Mail should include ${value}`);
  }
  assert.equal(sent[0]!.html, undefined);
  await mailer.sendOtp({ email: "workplace@example.com", code: "123456", purpose: "registration" });
  assert.equal(sent[1]!.to, "workplace@example.com");
  assert.match(String(sent[1]!.text), /123456/);
  assert.equal(text.includes("123456"), false);
});

test("SMTP notification propagates delivery failure to its caller", async t => {
  t.mock.method(nodemailer, "createTransport", () => ({
    sendMail: async () => { throw new Error("SMTP unavailable"); }
  }));
  const mailer = new SmtpMailer("smtps://test.invalid", "no-reply@example.com");
  await assert.rejects(mailer.sendRegistrationRequest({
    email: "admin@example.test", applicantEmail: "worker@example.com", workplaceName: "테스트 사업장",
    requestId: "request-456", requestedAt: "2026-09-27T00:00:00.000Z"
  }), /SMTP unavailable/);
});

test('signature email addresses one worker and requires explicit SMTP acceptance',async t=>{
  const messages:Record<string,unknown>[]=[];let accepted=true;
  t.mock.method(nodemailer,'createTransport',()=>({sendMail:async(message:Record<string,unknown>)=>{messages.push(message);return {accepted:accepted?['worker@example.com']:[],messageId:'id-1'};}}));
  const mailer=new SmtpMailer('smtps://test.invalid','no-reply@example.com');
  const mail={email:'worker@example.com',name:'홍길동',workplaceName:'서울 현장',date:'2026-09-29',url:'https://tbm.test/participate#personal-token'};
  assert.deepEqual(await mailer.sendSignature(mail),{messageId:'id-1'});
  assert.equal(messages[0]!.to,mail.email);assert.equal(messages[0]!.cc,undefined);assert.equal(messages[0]!.bcc,undefined);
  assert.match(String(messages[0]!.text),/홍길동.*서울 현장/);assert.ok(String(messages[0]!.text).includes(mail.url));
  assert.equal(messages[0]!.disableFileAccess,true);assert.equal(messages[0]!.disableUrlAccess,true);
  accepted=false;await assert.rejects(mailer.sendSignature(mail),(error:{responseCode?:number})=>error.responseCode===550);
});
