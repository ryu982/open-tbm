import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { type ActiveSession, type AuthService, OTP_PURPOSES } from "./auth.js";
import type { AppConfig } from "./config.js";
import { isUuid } from "./crypto.js";
import { ApiError, isTransientDatabaseError, unavailable, unauthorized } from "./errors.js";
import { MAX_CIPHERTEXT_BYTES, type ObjectService } from "./objects.js";
import type { RecordService } from "./records.js";
import type { VaultService } from "./vault.js";
import type { SignatureService } from './signatures.js';
import { employeeSchema, employeeImportSchema, batchSchema, strokesSchema } from './signature-schema.js';
import { newId } from './crypto.js';
import { requestClass } from "./request-security.js";

type Variables = { session: ActiveSession | null; trustedProxy: boolean };

export interface AppDependencies {
  config: AppConfig;
  auth?: AuthService;
  vaults?: VaultService;
  objects?: ObjectService;
  records?: RecordService;
  signatures?: SignatureService | undefined;
}

const MAX_JSON_BODY_BYTES = 64 * 1024;
// New API routes require a session unless explicitly reviewed as public here.
// Participation uses its own opaque, expiring invitation token, never a document ID.
const PUBLIC_ROUTES = new Set([
  "POST /api/v1/auth/otp/request", "POST /api/v1/auth/otp/verify", "POST /api/v1/auth/logout",
  "GET /api/v1/registration-status",
  "POST /api/v1/participation/read", "POST /api/v1/participation/viewed", "POST /api/v1/participation/confirm"
]);

const otpRequestSchema = z.object({
  email: z.string().max(254),
  purpose: z.enum(OTP_PURPOSES),
  name: z.string().trim().min(1).max(120).optional(),
  organization: z.string().trim().min(1).max(160).optional()
});

const otpVerifySchema = z.object({ requestId: z.string().uuid(), code: z.string().regex(/^\d{6}$/) });
const keyBundleSchema = z.object({
  vaultId: z.string().uuid(),
  expectedVersion: z.number().int().positive().nullable(),
  bundle: z.record(z.string(), z.unknown())
});
const revisionSchema = z.object({
  revisionId: z.string().uuid(),
  parentRevisionId: z.string().uuid().nullable(),
  objectId: z.string().uuid(),
  objectIds: z.array(z.string().uuid()).max(100),
  deleted: z.boolean().optional()
});

function cookieName(config: AppConfig, kind: "session" | "pending"): string {
  if (config.cookieSecure) return kind === "session" ? "__Host-tbm_session" : "__Host-tbm_pending";
  return kind === "session" ? "tbm_session" : "tbm_pending";
}

function sessionCookieOptions(config: AppConfig, maxAge: number) {
  return { httpOnly: true, secure: config.cookieSecure, sameSite: "Lax" as const, path: "/", maxAge };
}

function exactSecret(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

function callerIp(headers: Headers, trustedProxy: boolean): string {
  if (!trustedProxy) return "unknown-direct";
  const candidate = headers.get("x-tbm-client-ip")?.trim();
  // The Worker must overwrite this header from CF-Connecting-IP. The backend trusts it only
  // after the shared secret succeeds, never from a direct browser/Electron request.
  if (!candidate || isIP(candidate) === 0) return "unknown-proxy";
  return isIP(candidate) === 6 ? new URL(`http://[${candidate}]`).hostname.slice(1, -1) : candidate;
}

function readPage(searchParams: URLSearchParams): { cursor: number; limit: number } {
  const cursorRaw = searchParams.get("cursor") ?? "0";
  const limitRaw = searchParams.get("limit") ?? "50";
  const cursor = Number(cursorRaw);
  const limit = Number(limitRaw);
  if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new ApiError(400, "INVALID_PAGINATION", "cursor must be a non-negative integer and limit must be between 1 and 100.");
  }
  return { cursor, limit };
}

async function readCiphertext(request: Request): Promise<Uint8Array> {
  const contentLength = request.headers.get("content-length");
  if (contentLength && (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_CIPHERTEXT_BYTES)) {
    throw new ApiError(413, "OBJECT_TOO_LARGE", "The encrypted object exceeds the 25 MiB limit.");
  }
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    length += next.value.byteLength;
    if (length > MAX_CIPHERTEXT_BYTES) {
      await reader.cancel();
      throw new ApiError(413, "OBJECT_TOO_LARGE", "The encrypted object exceeds the 25 MiB limit.");
    }
    chunks.push(next.value);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function parseJson<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ApiError(400, "INVALID_REQUEST", "The request body is invalid.");
  return parsed.data;
}

async function parseRequestJson<T>(schema: z.ZodType<T>, request: { json: () => Promise<unknown> }): Promise<T> {
  try {
    return parseJson(schema, await request.json());
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, "INVALID_REQUEST", "The request body must be valid JSON.");
  }
}

function isAllowedOrigin(config: AppConfig, origin: string | undefined): boolean {
  return Boolean(config.appOrigin && origin &&
    (origin === config.appOrigin || config.additionalAppOrigins?.includes(origin)));
}

function allowedCorsHeaders(config: AppConfig, origin: string | undefined): Headers {
  const headers = new Headers();
  if (origin && isAllowedOrigin(config, origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Credentials", "true");
    headers.set("Access-Control-Allow-Headers", "Content-Type, X-Content-SHA256, X-TBM-User-ID, X-TBM-Vault-ID");
    headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
    headers.set("Vary", "Origin");
  }
  return headers;
}

export function createApp(deps: AppDependencies): Hono<{ Variables: Variables }> {
  const app = new Hono<{ Variables: Variables }>();
  // Hono's limiter safely buffers the small JSON control-plane bodies before
  // parsing them. Ciphertext objects use the separate streaming reader below
  // so their 25 MiB ceiling does not require another full in-memory copy.
  const jsonBodyLimit = bodyLimit({
    maxSize: MAX_JSON_BODY_BYTES,
    onError: () => {
      throw new ApiError(413, "JSON_BODY_TOO_LARGE", "JSON request bodies must not exceed 64 KiB.");
    }
  });

  app.onError((error, context) => {
    const headers = allowedCorsHeaders(deps.config, context.req.header("origin"));
    headers.set("Content-Type", "application/json; charset=UTF-8");
    headers.set("Cache-Control", "no-store");
    headers.set("X-Content-Type-Options", "nosniff");
    if (error instanceof ApiError) {
      if (error.headers) for (const [name, value] of Object.entries(error.headers)) headers.set(name, value);
      return new Response(JSON.stringify({ code: error.code, message: error.message }), {
        status: error.status,
        headers
      });
    }
    if (isTransientDatabaseError(error)) {
      headers.set("Retry-After", "5");
      return new Response(JSON.stringify({ code: "DATABASE_BUSY", message: "The service is busy. Retry shortly." }), {
        status: 503,
        headers
      });
    }
    return new Response(JSON.stringify({ code: "INTERNAL_ERROR", message: "The service could not complete this request." }), {
      status: 500,
      headers
    });
  });

  app.use("*", async (context, next) => {
    context.header("Cache-Control", "private, no-store");
    context.header("X-Content-Type-Options", "nosniff");
    context.header("Referrer-Policy", "no-referrer");
    context.set("session", null);
    const trustedProxy = Boolean(deps.config.trustedProxySecret &&
      exactSecret(context.req.header("x-tbm-proxy-secret"), deps.config.trustedProxySecret));
    context.set("trustedProxy", trustedProxy);
    await next();
    if (deps.auth && context.req.path !== "/healthz") {
      try {
        await deps.auth.requestSecurity.observe({
          session: context.get("session"),
          ip: callerIp(context.req.raw.headers, trustedProxy),
          method: context.req.method, path: context.req.path, status: context.res.status,
          code: context.error instanceof ApiError ? context.error.code : undefined
        });
      } catch {
        // Monitoring failure must not replace a completed write with a retryable error.
        console.error(JSON.stringify({ event: "security_observation_failed" }));
      }
    }
  });

  app.get("/healthz", (context) => {
    if (deps.config.missing.length) {
      return context.json({ status: "unavailable" }, 503);
    }
    return context.json({ status: "ok" });
  });

  app.use("*", async (context, next) => {
    if (deps.auth) await deps.auth.requestSecurity.ingress(
      callerIp(context.req.raw.headers, context.get("trustedProxy")),
      requestClass(context.req.method, context.req.path)
    );
    await next();
  });

  app.use("/api/*", async (context, next) => {
    context.header("Cache-Control", "no-store");
    if (deps.config.missing.length || !deps.auth || !deps.vaults || !deps.objects || !deps.records) {
      throw unavailable();
    }
    const trustedProxy = context.get("trustedProxy");
    if (deps.config.requireTrustedProxy && !trustedProxy) {
      throw new ApiError(403, "TRUSTED_PROXY_REQUIRED", "This API accepts requests only from its configured trusted proxy.");
    }
    const origin = context.req.header("origin");
    if (origin) {
      if (!isAllowedOrigin(deps.config, origin)) throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "The request origin is not allowed.");
      for (const [name, value] of allowedCorsHeaders(deps.config, origin)) context.header(name, value);
    }
    if (context.req.method === "OPTIONS") {
      if (!origin) throw new ApiError(403, "ORIGIN_REQUIRED", "An allowed Origin header is required.");
      return context.body(null, 204);
    }
    if (["POST", "PUT", "PATCH", "DELETE"].includes(context.req.method) && !isAllowedOrigin(deps.config, origin)) {
      throw new ApiError(403, "ORIGIN_REQUIRED", "An allowed Origin header is required.");
    }
    const token = getCookie(context, cookieName(deps.config, "session"));
    const session = await deps.auth.getActiveSession(token);
    context.set("session", session);
    const route = `${context.req.method} ${context.req.path}`;
    if (session) await deps.auth.requestSecurity.authenticated(
      session, requestClass(context.req.method, context.req.path),
      route === "POST /api/v1/auth/logout" || route === "POST /api/v1/auth/otp/request" || route === "POST /api/v1/auth/otp/verify"
    );
    if (!PUBLIC_ROUTES.has(route) && !session) throw unauthorized();
    const privateData = /^\/api\/v1\/(vault|objects|records|changes|employees|signatures)(\/|$)/.test(context.req.path);
    const management = /^\/api\/v1\/(admin|sessions)(\/|$)/.test(context.req.path);
    const expectedUser = context.req.header("x-tbm-user-id");
    const expectedVault = context.req.header("x-tbm-vault-id");
    if (privateData || management || expectedUser || expectedVault) {
      if (!session) throw unauthorized();
      if (expectedUser !== session.id || (privateData && (!session.vaultId || expectedVault !== session.vaultId)) ||
          (expectedVault && expectedVault !== session.vaultId)) {
        throw new ApiError(403, "ACCOUNT_CONTEXT_MISMATCH", "로그인 계정이 변경되었습니다. 해당 계정으로 다시 로그인해 주세요. 기기 자료는 유지됩니다.");
      }
    }
    if (/^\/api\/v1\/admin(\/|$)/.test(context.req.path)) deps.auth.requireRecentAdmin(session);
    await next();
  });

  const active = (context: { get: (key: "session") => ActiveSession | null }): ActiveSession => {
    const session = context.get("session");
    if (!session) throw unauthorized();
    return session;
  };

  const signatures = () => {
    if (!deps.config.signaturesEnabled || !deps.signatures) throw new ApiError(503,'SIGNATURES_DISABLED','직원 서명 기능이 아직 활성화되지 않았습니다.');
    return deps.signatures;
  };
  app.get('/api/v1/signatures/config', context => context.json({enabled:Boolean(deps.config.signaturesEnabled && deps.signatures)}));
  app.get('/api/v1/employees', async context => context.json({employees:await signatures().employees(active(context))}));
  app.post('/api/v1/employees', jsonBodyLimit, async context => {
    const input=await parseRequestJson(employeeSchema,context.req);
    if(input.version) throw new ApiError(400,'INVALID_REQUEST','새 직원에는 버전을 지정할 수 없습니다.');
    return context.json(await signatures().saveEmployee(active(context),newId(),input),201);
  });
  app.post('/api/v1/employees/import', bodyLimit({maxSize:256*1024}), async context =>
    context.json(await signatures().importEmployees(active(context),await parseRequestJson(employeeImportSchema,context.req))));
  app.put('/api/v1/employees/:id', jsonBodyLimit, async context => {
    if(!isUuid(context.req.param('id'))) throw new ApiError(400,'INVALID_REQUEST','직원 ID가 올바르지 않습니다.');
    const input=await parseRequestJson(employeeSchema,context.req);
    if(!input.version) throw new ApiError(400,'INVALID_REQUEST','직원 정보 버전이 필요합니다.');
    return context.json(await signatures().saveEmployee(active(context),context.req.param('id'),input));
  });
  app.post('/api/v1/signatures', bodyLimit({maxSize:13*1024*1024}), async context => context.json(await signatures().createBatch(active(context),await parseRequestJson(batchSchema,context.req)),201));
  app.get('/api/v1/signatures/index', async context => {
    const recordId=context.req.query('recordId');
    if(recordId&&!isUuid(recordId)) throw new ApiError(400,'INVALID_REQUEST','기록 ID가 올바르지 않습니다.');
    return context.json(await signatures().index(active(context),recordId));
  });
  app.get('/api/v1/signatures', async context => {
    const recordId=context.req.query('recordId');
    const batchId=context.req.query('batchId');
    if((recordId&&!isUuid(recordId))||(batchId&&!isUuid(batchId))) throw new ApiError(400,'INVALID_REQUEST','기록 ID가 올바르지 않습니다.');
    // Every batch carries a photo snapshot; an unfiltered list could return the
    // whole 128 MiB archive in one response.
    if(!recordId&&!batchId) throw new ApiError(400,'INVALID_REQUEST','기록 ID 또는 발송 ID가 필요합니다.');
    return context.json(await signatures().list(active(context),recordId,batchId));
  });
  app.post('/api/v1/signatures/:id/onsite',async context=>{
    if(!isUuid(context.req.param('id'))) throw new ApiError(400,'INVALID_REQUEST','요청 ID가 올바르지 않습니다.');
    return context.json(await signatures().onsite(active(context),context.req.param('id')));
  });
  app.post('/api/v1/signatures/:id/action',jsonBodyLimit,async context=>{
    if(!isUuid(context.req.param('id'))) throw new ApiError(400,'INVALID_REQUEST','요청 ID가 올바르지 않습니다.');
    const input=await parseRequestJson(z.object({action:z.enum(['cancel','resend']),actionId:z.uuid()}).strict(),context.req);
    await signatures().action(active(context),context.req.param('id'),input.action,input.actionId);return context.body(null,204);
  });
  app.post('/api/v1/participation/:action',bodyLimit({maxSize:256*1024}),async context=>{
    const service=signatures();
    context.header('Referrer-Policy','no-referrer');
    await service.limitPublic(callerIp(context.req.raw.headers,context.get('trustedProxy')));
    const action=context.req.param('action');
    const tokenSchema=z.object({token:z.string().regex(/^[A-Za-z0-9_-]{43}$/)}).strict();
    if(action==='confirm') {
      const input=await parseRequestJson(tokenSchema.extend({confirmed:z.literal(true),snapshotHash:z.string().regex(/^[a-f0-9]{64}$/),statementVersion:z.string().max(100),strokes:strokesSchema}),context.req);
      return context.json(await service.confirm(input.token,input.snapshotHash,input.statementVersion,input.strokes));
    }
    const {token}=await parseRequestJson(tokenSchema,context.req);
    if(action==='read') return context.json(await service.publicRead(token));
    if(action==='viewed'){await service.viewed(token);return context.body(null,204);}
    throw new ApiError(404,'NOT_FOUND','요청을 찾을 수 없습니다.');
  });

  app.post("/api/v1/auth/otp/request", jsonBodyLimit, async (context) => {
    const auth = deps.auth!;
    const input = await parseRequestJson(otpRequestSchema, context.req);
    const session = context.get("session");
    const result = await auth.requestOtp(
      {
        email: input.email,
        purpose: input.purpose,
        ...(input.name ? { name: input.name } : {}),
        ...(input.organization ? { organization: input.organization } : {})
      },
      { ip: callerIp(context.req.raw.headers, context.get("trustedProxy")), ...(session ? { session } : {}) }
    );
    return context.json(result);
  });

  app.post("/api/v1/auth/otp/verify", jsonBodyLimit, async (context) => {
    const auth = deps.auth!;
    const input = await parseRequestJson(otpVerifySchema, context.req);
    const session = context.get("session");
    const result = await auth.verifyOtp(input.requestId, input.code, {
      ip: callerIp(context.req.raw.headers, context.get("trustedProxy")),
      ...(session ? { session } : {})
    });
    if (result.sessionToken) {
      setCookie(context, cookieName(deps.config, "session"), result.sessionToken, sessionCookieOptions(deps.config, deps.config.sessionTtlSeconds));
    }
    if (result.pendingToken) {
      setCookie(context, cookieName(deps.config, "pending"), result.pendingToken, sessionCookieOptions(deps.config, deps.config.pendingStatusTtlSeconds));
    }
    return context.json({ status: result.status, ...(result.user ? { user: result.user } : {}) });
  });

  app.post("/api/v1/auth/logout", async (context) => {
    await deps.auth!.logout(getCookie(context, cookieName(deps.config, "session")));
    deleteCookie(context, cookieName(deps.config, "session"), { path: "/", secure: deps.config.cookieSecure });
    deleteCookie(context, cookieName(deps.config, "pending"), { path: "/", secure: deps.config.cookieSecure });
    return context.body(null, 204);
  });

  app.get("/api/v1/me", async (context) => {
    const user = active(context);
    const quota = await deps.auth!.quotaFor(user);
    return context.json({ user, quota });
  });

  app.get("/api/v1/sessions", async (context) => {
    const user = active(context);
    return context.json({ sessions: await deps.auth!.listSessions(user) });
  });

  app.post("/api/v1/sessions/:id/revoke", async (context) => {
    const user = active(context);
    const sessionId = context.req.param("id");
    await deps.auth!.revokeSession(user, sessionId);
    if (sessionId === user.sessionId) {
      deleteCookie(context, cookieName(deps.config, "session"), { path: "/", secure: deps.config.cookieSecure });
    }
    return context.body(null, 204);
  });

  app.get("/api/v1/registration-status", async (context) => {
    const status = await deps.auth!.pendingRegistrationStatus(getCookie(context, cookieName(deps.config, "pending")));
    if (!status) throw unauthorized("Registration status verification is required.");
    return context.json({ status });
  });

  app.get("/api/v1/admin/registration-requests", async (context) => {
    const user = active(context);
    deps.auth!.requireRecentAdmin(user);
    return context.json({ requests: await deps.auth!.listRegistrationRequests(user) });
  });

  app.post("/api/v1/admin/registration-requests/:id/decision", jsonBodyLimit, async (context) => {
    const admin = deps.auth!.requireRecentAdmin(active(context));
    const body = await parseRequestJson(
      z.object({ decision: z.enum(["approved", "rejected"]), version: z.number().int().positive(), workplaceId: z.string().uuid().optional() }).strict(),
      context.req
    );
    if (!isUuid(context.req.param("id"))) throw new ApiError(400, "INVALID_REQUEST", "The registration request ID is invalid.");
    await deps.auth!.decideRegistration(admin, context.req.param("id"), body.decision, body.version, body.workplaceId);
    return context.body(null, 204);
  });

  app.get("/api/v1/admin/users", async (context) => {
    const user = active(context);
    deps.auth!.requireRecentAdmin(user);
    return context.json({ users: await deps.auth!.listUsers(user) });
  });

  app.get("/api/v1/admin/workplaces", async context =>
    context.json({ workplaces: await deps.auth!.listWorkplaces(active(context)) }));

  app.post("/api/v1/admin/workplaces", jsonBodyLimit, async context => {
    const input = await parseRequestJson(z.object({
      name: z.string().trim().min(1).max(160),
      email: z.string().trim().max(254).optional()
    }), context.req);
    return context.json(await deps.auth!.createWorkplace(active(context), input.name, input.email), 201);
  });

  app.post("/api/v1/admin/users/:id/scope", jsonBodyLimit, async context => {
    const input = await parseRequestJson(z.object({ workplaceId: z.string().uuid() }).strict(), context.req);
    if (!isUuid(context.req.param("id"))) throw new ApiError(400, "INVALID_REQUEST", "The user ID is invalid.");
    await deps.auth!.configureUser(active(context), context.req.param("id"), input.workplaceId);
    return context.body(null, 204);
  });

  app.post("/api/v1/admin/users/:id/status", jsonBodyLimit, async (context) => {
    const admin = deps.auth!.requireRecentAdmin(active(context));
    const body = await parseRequestJson(z.object({ status: z.enum(["active", "suspended"]) }), context.req);
    if (!isUuid(context.req.param("id"))) throw new ApiError(400, "INVALID_REQUEST", "The user ID is invalid.");
    await deps.auth!.setUserStatus(admin, context.req.param("id"), body.status);
    return context.body(null, 204);
  });

  app.get("/api/v1/vault/key-bundle", async (context) => {
    return context.json(await deps.vaults!.getKeyBundle(active(context)));
  });

  app.get("/api/v1/vault/access", async (context) => {
    return context.json(await deps.vaults!.getManagedAccess(active(context)));
  });

  app.put("/api/v1/vault/access", jsonBodyLimit, async (context) => {
    const input = await parseRequestJson(keyBundleSchema.extend({ recoveryCode: z.string().min(1).max(256) }), context.req);
    return context.json(await deps.vaults!.putKeyBundle(active(context), input, input.recoveryCode));
  });

  app.put("/api/v1/vault/key-bundle", jsonBodyLimit, async (context) => {
    const input = await parseRequestJson(keyBundleSchema, context.req);
    return context.json(await deps.vaults!.putKeyBundle(active(context), input));
  });

  app.put("/api/v1/objects/:id", async (context) => {
    const contentType = context.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (contentType !== "application/octet-stream") {
      throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Ciphertext objects must use application/octet-stream.");
    }
    const hash = context.req.header("x-content-sha256");
    if (!hash) throw new ApiError(400, "INVALID_CONTENT_HASH", "x-content-sha256 is required.");
    const result = await deps.objects!.put(active(context), context.req.param("id"), hash, await readCiphertext(context.req.raw));
    return context.json(result.object, result.created ? 201 : 200);
  });

  app.get("/api/v1/objects/:id", async (context) => {
    const object = await deps.objects!.get(active(context), context.req.param("id"));
    return context.body(new Uint8Array(object.bytes), 200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(object.bytes.byteLength),
      "X-Content-SHA256": object.sha256,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store"
    });
  });

  app.post("/api/v1/records/:id/revisions", jsonBodyLimit, async (context) => {
    const input = await parseRequestJson(revisionSchema, context.req);
    const result = await deps.records!.createRevision(active(context), context.req.param("id"), {
      revisionId: input.revisionId,
      parentRevisionId: input.parentRevisionId,
      objectId: input.objectId,
      objectIds: input.objectIds,
      ...(input.deleted === undefined ? {} : { deleted: input.deleted })
    });
    return context.json({ revisionId: result.revisionId, sequence: result.sequence }, result.created ? 201 : 200);
  });

  app.get("/api/v1/changes", async (context) => {
    const { cursor, limit } = readPage(new URL(context.req.url).searchParams);
    return context.json(await deps.records!.changes(active(context), cursor, limit));
  });

  app.get("/api/v1/records/:id/revisions", async (context) => {
    const { cursor, limit } = readPage(new URL(context.req.url).searchParams);
    return context.json(await deps.records!.revisions(active(context), context.req.param("id"), cursor, limit));
  });

  app.notFound(context => context.json({ code: "NOT_FOUND", message: "The requested resource was not found." }, 404));
  return app;
}
