import { SignatureService } from "../src/signatures.js";
import { AccountCipher } from "../src/account-cipher.js";
import { encryptAccounts } from "../src/encrypt-accounts.js";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { AuthService, armBootstrap, bootstrapAdmin, type OtpPurpose } from "../src/auth.js";
import { tokenHash } from "../src/crypto.js";
import { createApp } from "../src/app.js";
import { FilesystemBlobStore } from "../src/blob-store.js";
import type { AppConfig, BootstrapConfig } from "../src/config.js";
import type { Database, QueryResult, Queryable } from "../src/db.js";
import type { Mailer, RegistrationNotification } from "../src/mail.js";
import type { DispatchTrigger } from "../src/dispatch-trigger.js";
import { runMigrations } from "../src/migrations.js";
import { ObjectService } from "../src/objects.js";
import { RecordService } from "../src/records.js";
import { VaultService } from "../src/vault.js";

function pgliteQueryable(client: PGlite | Transaction): Queryable {
  return {
    async query<Row extends Record<string, unknown>>(text: string, values: readonly unknown[] = []): Promise<QueryResult<Row>> {
      const result = await client.query<Row>(text, [...values]);
      return { rows: result.rows, rowCount: result.rowCount ?? result.affectedRows ?? result.rows.length };
    }
  };
}

export class PGliteDatabase implements Database {
  constructor(readonly instance: PGlite) {}

  query<Row extends Record<string, unknown> = Record<string, unknown>>(text: string, values: readonly unknown[] = []): Promise<QueryResult<Row>> {
    return pgliteQueryable(this.instance).query<Row>(text, values);
  }

  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return this.instance.transaction((tx) => fn(pgliteQueryable(tx)));
  }

  close(): Promise<void> {
    return this.instance.close();
  }
}

export class TestMailbox implements Mailer {
  readonly messages: Array<{ email: string; code: string; purpose: string }> = [];
  readonly registrationNotifications: RegistrationNotification[] = [];

  async sendRegistrationRequest(input: RegistrationNotification): Promise<void> {
    this.registrationNotifications.push(input);
  }

  async sendOtp(input: { email: string; code: string; purpose: string }): Promise<void> {
    this.messages.push(input);
  }

  last(email: string, purpose?: OtpPurpose): string {
    const message = [...this.messages].reverse().find((entry) => entry.email === email && (!purpose || entry.purpose === purpose));
    if (!message) throw new Error(`No test OTP for ${email}.`);
    return message.code;
  }
}

export interface TestSystem {
  app: ReturnType<typeof createApp>;
  auth: AuthService;
  db: PGliteDatabase;
  mailbox: TestMailbox;
  config: AppConfig;
  runtimeDb: Database;
  workplaceId: string;
  workplaceCode: string;
  blobsRoot: string;
  advance(seconds: number): void;
  now(): Date;
  close(): Promise<void>;
}

export async function createTestSystem(options: { quotaBytes?: bigint; signatures?: boolean; dispatchTrigger?: DispatchTrigger } = {}): Promise<TestSystem> {
  const blobsRoot = await mkdtemp(join(tmpdir(), "tbm-cloudsql-api-test-"));
  const instance = new PGlite("memory://");
  const db = new PGliteDatabase(instance);
  await runMigrations(db);
  // Keep rate-limit windows deterministic without predating PostgreSQL's `now()` defaults.
  const start = new Date(Date.now() + 5 * 60 * 1000);
  start.setHours(start.getHours() + 1, 0, 0, 0);
  let current = start;
  const config: AppConfig = {
    nodeEnv: "test",
    signaturesEnabled: options.signatures ?? false,
    port: 0,
    appOrigin: "https://tbm.test",
    blob: { kind: "filesystem", root: blobsRoot },
    otpHmacSecret: randomBytes(32),
    accountEncryptionKeys: { test: randomBytes(32) },
    accountActiveKeyId: "test",
    accountLookupKey: randomBytes(32),
    smtpUrl: "smtp://test.invalid",
    smtpFrom: "TBM <test@tbm.test>",
    bootstrapAdminEmail: "admin@example.test",
    requireTrustedProxy: false,
    cookieSecure: false,
    defaultQuotaBytes: options.quotaBytes ?? 1024n * 1024n,
    sessionTtlSeconds: 60 * 60,
    pendingStatusTtlSeconds: 60 * 30,
    adminReauthTtlSeconds: 60 * 10,
    registrationRequestTtlDays: 30,
    missing: []
  };
  const cipher = new AccountCipher(config);
  await encryptAccounts(db, cipher);
  const workplaceId = randomUUID();
  const workplaceCode = randomUUID();
  await db.query("INSERT INTO workplaces(id, name, join_code) VALUES ($1, $2, $3)",
    [workplaceId, cipher.seal("검수 기본 사업장", `workplaces:${workplaceId}:name`), workplaceCode]);
  await instance.exec(await readFile(new URL("../ops/runtime-role.sql", import.meta.url), "utf8"));
  const transaction = <T>(fn: (tx: Queryable) => Promise<T>) => db.transaction(async tx => {
    await tx.query("SET LOCAL ROLE tbm_api");
    return fn(tx);
  });
  const runtimeDb: Database = {
    transaction,
    query: (text, values) => transaction(tx => tx.query(text, values)),
    close: async () => {},
  };
  const mailbox = new TestMailbox();
  const auth = new AuthService(runtimeDb, config, mailbox, () => current);
  const app = createApp({
    config,
    auth,
    vaults: new VaultService(runtimeDb, cipher),
    objects: new ObjectService(runtimeDb, new FilesystemBlobStore(blobsRoot), () => current),
    records: new RecordService(runtimeDb),
    ...(options.signatures ? {signatures:new SignatureService(runtimeDb,cipher,config.appOrigin!,options.dispatchTrigger)} : {})
  });
  return {
    app,
    auth,
    db,
    mailbox,
    config,
    runtimeDb, workplaceId, workplaceCode,
    blobsRoot,
    advance(seconds: number) {
      current = new Date(current.getTime() + seconds * 1000);
    },
    now() {
      return new Date(current);
    },
    async close() {
      await db.close();
      await rm(blobsRoot, { recursive: true, force: true });
    }
  };
}

export async function scopeHeaders(system: TestSystem, cookie: string): Promise<Record<string, string>> {
  const session = await system.auth.getActiveSession(cookie.split("=", 2)[1]);
  return session ? { "x-tbm-user-id": session.id, ...(session.vaultId ? { "x-tbm-vault-id": session.vaultId } : {}) } : {};
}

export async function requestJson(
  system: TestSystem,
  method: string,
  path: string,
  body?: unknown,
  cookie?: string
): Promise<Response> {
  const headers = new Headers({ Origin: system.config.appOrigin! });
  if (body !== undefined) headers.set("Content-Type", "application/json");
  if (cookie) {
    headers.set("Cookie", cookie);
    const scope = await scopeHeaders(system, cookie);
    for (const [name, value] of Object.entries(scope)) headers.set(name, value);
  }
  return system.app.request(`https://api.tbm.test${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

export function cookieOf(response: Response): string {
  const setCookie = response.headers.get("set-cookie");
  if (!setCookie) throw new Error("Expected Set-Cookie header.");
  return setCookie.split(";", 1)[0]!;
}

export async function requestOtp(system: TestSystem, email: string, purpose: OtpPurpose, cookie?: string): Promise<string> {
  const response = await requestJson(system, "POST", "/api/v1/auth/otp/request", { email, purpose, ...(purpose === "registration" ? { organization: "테스트 사업장" } : {}) }, cookie);
  if (response.status !== 200) throw new Error(`OTP request unexpectedly returned ${response.status}: ${await response.text()}`);
  return (await response.json() as { requestId: string }).requestId;
}

export async function verifyOtp(system: TestSystem, requestId: string, code: string, cookie?: string): Promise<Response> {
  return requestJson(system, "POST", "/api/v1/auth/otp/verify", { requestId, code }, cookie);
}

export async function makePendingRegistration(system: TestSystem, email: string): Promise<{ id: string; pendingCookie: string }> {
  const requestId = await requestOtp(system, email, "registration");
  const verified = await verifyOtp(system, requestId, system.mailbox.last(email, "registration"));
  if (verified.status !== 200) throw new Error(`Registration verification unexpectedly returned ${verified.status}: ${await verified.text()}`);
  const payload = await verified.json() as { status: string };
  if (payload.status !== "pending_approval") throw new Error("Registration did not become pending.");
  const result = await system.db.query<{ id: string }>("SELECT id FROM registration_requests WHERE normalized_email = $1", [system.auth.cipher.lookup(email)]);
  return { id: result.rows[0]!.id, pendingCookie: cookieOf(verified) };
}

export async function bootstrapInitialAdmin(system: TestSystem): Promise<{ adminCookie: string; adminId: string }> {
  const registration = await makePendingRegistration(system, "admin@example.test");
  const bootstrapConfig: BootstrapConfig = {
    ...system.config,
    bootstrapAdminEmail: "admin@example.test",
    bootstrapToken: "test-bootstrap-token",
    bootstrapTokenHash: tokenHash("test-bootstrap-token"),
    defaultQuotaBytes: system.config.defaultQuotaBytes,
    missing: []
  };
  await armBootstrap(system.db, bootstrapConfig);
  await bootstrapAdmin(system.db, bootstrapConfig, registration.id);
  const loginRequest = await requestOtp(system, "admin@example.test", "login");
  const login = await verifyOtp(system, loginRequest, system.mailbox.last("admin@example.test", "login"));
  if (login.status !== 200) throw new Error(`Admin login failed: ${await login.text()}`);
  const payload = await login.json() as { user: { id: string } };
  return { adminCookie: cookieOf(login), adminId: payload.user.id };
}

export async function reauthAdmin(system: TestSystem, adminCookie: string): Promise<void> {
  const requestId = await requestOtp(system, "admin@example.test", "admin_reauth", adminCookie);
  const response = await verifyOtp(system, requestId, system.mailbox.last("admin@example.test", "admin_reauth"), adminCookie);
  if (response.status !== 200) throw new Error(`Admin reauthentication failed: ${await response.text()}`);
}

export async function approveUser(system: TestSystem, adminCookie: string, email: string): Promise<{ userId: string; cookie: string; requestId: string }> {
  const pending = await makePendingRegistration(system, email);
  await reauthAdmin(system, adminCookie);
  const registration = await system.db.query<{ version: number }>("SELECT version FROM registration_requests WHERE id = $1", [pending.id]);
  const decision = await requestJson(
    system,
    "POST",
    `/api/v1/admin/registration-requests/${pending.id}/decision`,
    { decision: "approved", version: Number(registration.rows[0]!.version) },
    adminCookie
  );
  if (decision.status !== 204) throw new Error(`Approval failed: ${await decision.text()}`);
  const loginRequest = await requestOtp(system, email, "login");
  const login = await verifyOtp(system, loginRequest, system.mailbox.last(email, "login"));
  if (login.status !== 200) throw new Error(`User login failed: ${await login.text()}`);
  const payload = await login.json() as { user: { id: string } };
  return { userId: payload.user.id, cookie: cookieOf(login), requestId: pending.id };
}
