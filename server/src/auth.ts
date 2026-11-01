import { AccountCipher } from "./account-cipher.js";
import type { AppConfig, BootstrapConfig } from "./config.js";
import { hmacBase64url, isUuid, newId, newOpaqueToken, newOtp, normalizeEmail, otpDigest, secureEqual, tokenHash } from "./crypto.js";
import type { Database, Queryable } from "./db.js";
import { ApiError, conflict, forbidden, notFound, unauthorized } from "./errors.js";
import type { Mailer, RegistrationNotification } from "./mail.js";
import { RequestSecurity } from "./request-security.js";

export const OTP_PURPOSES = ["registration", "login", "registration_status", "admin_reauth"] as const;
export type OtpPurpose = (typeof OTP_PURPOSES)[number];
export type RegistrationStatus = "active" | "pending_approval" | "rejected";

export interface UserIdentity {
  id: string;
  email: string;
  role: "admin" | "user";
  status: "active" | "suspended" | "pending_deletion" | "deleted";
  vaultId?: string;
  workplaceId?: string;
  workplaceName?: string;
}

export interface ActiveSession extends UserIdentity {
  sessionId: string;
  reauthenticatedAt?: Date;
}

export interface AuthContext {
  ip: string;
  session?: ActiveSession;
}

export interface OtpRequestInput {
  email: string;
  purpose: OtpPurpose;
  name?: string;
  organization?: string;
}

export interface OtpRequestResult {
  requestId: string;
  expiresIn: 300;
  resendAfter: 60;
  message: string;
}

export interface VerifyResult {
  status: RegistrationStatus;
  user?: UserIdentity;
  sessionToken?: string;
  pendingToken?: string;
}

interface VerificationOutcome extends VerifyResult {
  registrationNotification?: RegistrationNotification;
}

interface ChallengeRow extends Record<string, unknown> {
  id: string;
  email: string;
  normalized_email: string;
  email_hash: string;
  purpose: OtpPurpose;
  code_hmac: Buffer | null;
  delivery_allowed: boolean;
  request_metadata: { name?: string; organization?: string };
  issued_at: Date;
  expires_at: Date;
  resend_after: Date;
  failed_attempts: number;
  invalidated_at: Date | null;
  consumed_at: Date | null;
  bound_session_id: string | null;
}

interface RegistrationRow extends Record<string, unknown> {
  organization: string | null;
  workplace_id: string | null;
  id: string;
  email: string;
  normalized_email: string;
  status: string;
  version: number;
  expires_at: Date;
}

interface UserRow extends Record<string, unknown> {
  workplace_id: string | null;
  workplace_name?: string | null;
  id: string;
  email: string;
  role: "admin" | "user";
  status: UserIdentity["status"];
  vault_id: string | null;
  session_id?: string;
  reauthenticated_at?: Date | null;
}

interface CurrentAdminSessionRow extends Record<string, unknown> {
  session_id: string;
  reauthenticated_at: Date | null;
  id: string;
  email: string;
  normalized_email: string;
  role: "admin";
  workplace_id: string | null;
  status: "active";
}

const OTP_GENERIC_MESSAGE = "If this request is eligible, a verification code has been sent.";
const OTP_FAILURE_MESSAGE = "The verification code is invalid, expired, or has already been used.";

function asDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

function toUser(row: UserRow, cipher: AccountCipher): UserIdentity {
  return {
    id: row.id,
    email: cipher.open(row.email, `app_users:${row.id}:email`),
    ...(row.workplace_id ? { workplaceId: row.workplace_id } : {}),
    ...(row.workplace_id && row.workplace_name
      ? { workplaceName: cipher.open(row.workplace_name, `workplaces:${row.workplace_id}:name`) }
      : {}),
    role: row.role,
    status: row.status,
    ...(row.vault_id ? { vaultId: row.vault_id } : {})
  };
}

function floorWindow(now: Date, milliseconds: number): Date {
  return new Date(Math.floor(now.getTime() / milliseconds) * milliseconds);
}

function clockPlus(now: Date, seconds: number): Date {
  return new Date(now.getTime() + seconds * 1000);
}

function databaseBytes(value: unknown): Buffer | null {
  if (value === null || value === undefined) return null;
  return Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array);
}

export class AuthService {
  readonly cipher: AccountCipher;
  readonly requestSecurity: RequestSecurity;
  constructor(
    private readonly db: Database,
    private readonly config: Pick<
      AppConfig,
      | "accountEncryptionKeys"
      | "accountActiveKeyId"
      | "accountLookupKey"
      | "appOrigin"
      | "bootstrapAdminEmail"
      | "otpHmacSecret"
      | "defaultQuotaBytes"
      | "sessionTtlSeconds"
      | "pendingStatusTtlSeconds"
      | "adminReauthTtlSeconds"
      | "registrationRequestTtlDays"
    >,
    private readonly mailer: Mailer,
    private readonly now: () => Date = () => new Date()
  ) {
    this.cipher = new AccountCipher(config);
    this.requestSecurity = new RequestSecurity(db, () => this.secret(), now);
  }

  private secret(): Buffer {
    if (!this.config.otpHmacSecret) throw new ApiError(503, "SERVICE_UNAVAILABLE", "Authentication is unavailable.");
    return this.config.otpHmacSecret;
  }

  private emailHash(normalizedEmail: string): string {
    return hmacBase64url(this.secret(), `email:${normalizedEmail}`);
  }

  private ipHash(ip: string): string {
    return hmacBase64url(this.secret(), `ip:${ip || "unknown"}`);
  }

  private async lockSubject(tx: Queryable, emailHash: string): Promise<void> {
    await tx.query(
      "INSERT INTO auth_subject_locks(subject_hash) VALUES ($1) ON CONFLICT (subject_hash) DO UPDATE SET updated_at = now()",
      [emailHash]
    );
    await tx.query("SELECT subject_hash FROM auth_subject_locks WHERE subject_hash = $1 FOR UPDATE", [emailHash]);
  }

  /**
   * Recheck the session in the same transaction as a privileged write. The
   * request middleware already checks it for every API call, but that check
   * alone cannot close a concurrent suspend/revoke race before an approval.
   */
  private async currentAdminSession(
    tx: Queryable,
    session: ActiveSession,
    now: Date
  ): Promise<CurrentAdminSessionRow | null> {
    const result = await tx.query<CurrentAdminSessionRow>(
      `SELECT s.id AS session_id, s.reauthenticated_at,
              u.id, u.email, u.normalized_email, u.role, u.status, u.workplace_id
       FROM auth_sessions s JOIN app_users u ON u.id = s.user_id
       WHERE s.id = $1 AND s.user_id = $2
         AND s.revoked_at IS NULL
         AND s.expires_at > $3
         AND s.session_version = u.session_version
         AND u.role = 'admin'
         AND u.status = 'active'
       FOR UPDATE OF s, u`,
      [session.sessionId, session.id, now]
    );
    return result.rows[0] ?? null;
  }

  private async requireCurrentRecentAdmin(tx: Queryable, session: ActiveSession, now: Date): Promise<CurrentAdminSessionRow> {
    const current = await this.currentAdminSession(tx, session, now);
    if (!current) throw unauthorized();
    if (current.normalized_email !== this.cipher.lookup(this.config.bootstrapAdminEmail)) throw forbidden();
    if (!current.reauthenticated_at || asDate(current.reauthenticated_at).getTime() + this.config.adminReauthTtlSeconds * 1000 < now.getTime()) {
      throw new ApiError(403, "ADMIN_REAUTH_REQUIRED", "A recent administrator verification is required.");
    }
    return current;
  }

  private async consumeWindow(
    tx: Queryable,
    scope: string,
    subjectHash: string,
    windowStart: Date,
    maximum: number
  ): Promise<boolean> {
    const result = await tx.query(
      `INSERT INTO auth_rate_limits(scope, subject_hash, window_start, count)
       VALUES ($1, $2, $3, 1)
       ON CONFLICT (scope, subject_hash, window_start)
       DO UPDATE SET count = auth_rate_limits.count + 1, updated_at = now()
       WHERE auth_rate_limits.count < $4
       RETURNING count`,
      [scope, subjectHash, windowStart, maximum]
    );
    return result.rowCount === 1;
  }

  private async belowWindow(
    tx: Queryable,
    scope: string,
    subjectHash: string,
    windowStart: Date,
    maximum: number
  ): Promise<boolean> {
    const result = await tx.query<{ count: number }>(
      "SELECT count FROM auth_rate_limits WHERE scope = $1 AND subject_hash = $2 AND window_start = $3",
      [scope, subjectHash, windowStart]
    );
    return !result.rows[0] || Number(result.rows[0].count) < maximum;
  }

  private async enforceSendLimits(tx: Queryable, emailHash: string, ipHash: string, now: Date): Promise<void> {
    const hour = floorWindow(now, 60 * 60 * 1000);
    const day = floorWindow(now, 24 * 60 * 60 * 1000);
    const checks = await Promise.all([
      this.consumeWindow(tx, "send-email-hour", emailHash, hour, 5),
      this.consumeWindow(tx, "send-email-day", emailHash, day, 10),
      this.consumeWindow(tx, "send-ip-hour", ipHash, hour, ipHash === this.ipHash("unknown-direct") ? 1_000 : 30),
      this.consumeWindow(tx, "send-service-hour", "service", hour, 2_000)
    ]);
    if (checks.some((ok) => !ok)) {
      throw new ApiError(429, "OTP_RATE_LIMITED", "Please wait before requesting another code.", { "Retry-After": "60" });
    }
  }

  private async recordFailedAttempt(tx: Queryable, emailHash: string, ipHash: string, now: Date): Promise<boolean> {
    const window = floorWindow(now, 15 * 60 * 1000);
    const allowedEmail = await this.consumeWindow(tx, "verify-fail-email", emailHash, window, 10);
    const allowedIp = await this.consumeWindow(tx, "verify-fail-ip", ipHash, window, ipHash === this.ipHash("unknown-direct") ? 1_000 : 40);
    return allowedEmail && allowedIp;
  }

  async requestOtp(input: OtpRequestInput, context: AuthContext): Promise<OtpRequestResult> {
    const normalizedEmail = normalizeEmail(input.email);
    if (!normalizedEmail) throw new ApiError(400, "INVALID_EMAIL", "Enter a valid email address.");
    const emailHash = this.emailHash(normalizedEmail);
    const emailLookup = this.cipher.lookup(normalizedEmail);
    const ipHash = this.ipHash(context.ip);
    const now = this.now();
    const challenge = await this.db.transaction(async (tx) => {
      await this.lockSubject(tx, emailHash);
      if (input.purpose === "login") {
        const registered = await tx.query("SELECT id FROM app_users WHERE normalized_email = $1", [emailLookup]);
        if (registered.rowCount === 0) {
          // Commit rate-limit counters even when returning the requested registration hint.
          // Check before the cooldown path so legacy undeliverable challenges cannot hide it.
          await this.enforceSendLimits(tx, emailHash, ipHash, now);
          return { failure: new ApiError(404, "EMAIL_NOT_REGISTERED", "등록된 이메일이 아닙니다. 관리자에게 문의하세요.") };
        }
      }
      const existing = await tx.query<ChallengeRow>(
        `SELECT * FROM auth_challenges
         WHERE email_hash = $1 AND purpose = $2 AND consumed_at IS NULL AND invalidated_at IS NULL AND expires_at > $3
         ORDER BY issued_at DESC LIMIT 1 FOR UPDATE`,
        [emailHash, input.purpose, now]
      );
      const prior = existing.rows[0];
      if (prior && asDate(prior.resend_after).getTime() > now.getTime()) {
        return { id: prior.id, send: false, email: prior.email, code: "", purpose: input.purpose };
      }

      await this.enforceSendLimits(tx, emailHash, ipHash, now);
      await tx.query(
        `UPDATE auth_challenges
         SET invalidated_at = $3, code_hmac = NULL
         WHERE email_hash = $1 AND purpose = $2 AND consumed_at IS NULL AND invalidated_at IS NULL AND expires_at > $3`,
        [emailHash, input.purpose, now]
      );

      let deliveryAllowed = false;
      let boundSessionId: string | null = null;
      const metadata: { name?: string; organization?: string } = {};
      if (input.purpose === "registration") {
        const workplaceId = null;
        if (!input.organization?.trim() && normalizedEmail !== this.config.bootstrapAdminEmail) {
          throw new ApiError(400, "WORKPLACE_NAME_REQUIRED", "사업장명을 입력해 주세요.");
        }
        const existingUser = await tx.query<{ id: string }>("SELECT id FROM app_users WHERE normalized_email = $1", [emailLookup]);
        const registration = await tx.query<RegistrationRow>(
          "SELECT * FROM registration_requests WHERE normalized_email = $1 FOR UPDATE",
          [emailLookup]
        );
        const current = registration.rows[0];
        if (existingUser.rowCount === 0 && (!current || current.status === "email_unverified")) {
          deliveryAllowed = true;
          if (current) {
            await tx.query(
              `UPDATE registration_requests SET email = $2, name = $3, organization = $4, updated_at = $5, workplace_id = $6
               WHERE id = $1`,
              [current.id, this.cipher.seal(input.email.trim(), `registration_requests:${current.id}:email`),
                input.name ? this.cipher.seal(input.name, `registration_requests:${current.id}:name`) : null,
                input.organization ? this.cipher.seal(input.organization, `registration_requests:${current.id}:organization`) : null,
                now, workplaceId]
            );
          } else {
            const registrationId = newId();
            await tx.query(
              `INSERT INTO registration_requests(id, email, normalized_email, name, organization, status, expires_at, workplace_id)
               VALUES ($1, $2, $3, $4, $5, 'email_unverified', $6, $7)`,
              [
                registrationId,
                this.cipher.seal(input.email.trim(), `registration_requests:${registrationId}:email`),
                emailLookup,
                input.name ? this.cipher.seal(input.name, `registration_requests:${registrationId}:name`) : null,
                input.organization ? this.cipher.seal(input.organization, `registration_requests:${registrationId}:organization`) : null,
                clockPlus(now, this.config.registrationRequestTtlDays * 24 * 60 * 60), workplaceId
              ]
            );
          }
        }
      } else if (input.purpose === "login") {
        const active = await tx.query<{ id: string }>(
          "SELECT id FROM app_users WHERE normalized_email = $1 AND status = 'active' AND (role = 'admin' OR workplace_id IS NOT NULL)",
          [emailLookup]
        );
        deliveryAllowed = active.rowCount === 1;
      } else if (input.purpose === "registration_status") {
        const request = await tx.query<RegistrationRow>(
          "SELECT * FROM registration_requests WHERE normalized_email = $1",
          [emailLookup]
        );
        deliveryAllowed = request.rowCount === 1;
      } else {
        const session = context.session;
        const currentAdmin = session ? await this.currentAdminSession(tx, session, now) : null;
        deliveryAllowed = Boolean(currentAdmin && currentAdmin.normalized_email === emailLookup);
        boundSessionId = deliveryAllowed && session ? session.sessionId : null;
      }

      const id = newId();
      const code = newOtp();
      await tx.query(
        `INSERT INTO auth_challenges(
           id, email, normalized_email, email_hash, purpose, code_hmac, delivery_allowed, request_metadata,
           issued_at, expires_at, resend_after, bound_session_id, created_ip_hash
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13)`,
        [
          id,
          this.cipher.seal(input.email.trim(), `auth_challenges:${id}:email`),
          emailLookup,
          emailHash,
          input.purpose,
          otpDigest(this.secret(), id, emailLookup, input.purpose, code),
          deliveryAllowed,
          JSON.stringify(metadata),
          now,
          clockPlus(now, 300),
          clockPlus(now, 60),
          boundSessionId,
          ipHash
        ]
      );
      return { id, send: deliveryAllowed, email: input.email.trim(), code, purpose: input.purpose };
    });

    if ("failure" in challenge) throw challenge.failure;
    if (challenge.send) {
      try {
        await this.mailer.sendOtp({ email: challenge.email, code: challenge.code, purpose: challenge.purpose });
      } catch {
        // The rotated predecessor stays invalid. Do not leave a code the user was never sent usable.
        await this.db.query("UPDATE auth_challenges SET invalidated_at = now(), code_hmac = NULL WHERE id = $1", [challenge.id]);
        throw new ApiError(503, "MAIL_UNAVAILABLE", "Email delivery is temporarily unavailable. Please try again later.");
      }
    }

    return { requestId: challenge.id, expiresIn: 300, resendAfter: 60, message: OTP_GENERIC_MESSAGE };
  }

  async verifyOtp(requestId: string, code: string, context: AuthContext): Promise<VerifyResult> {
    const now = this.now();
    const outcome = await this.db.transaction(async (tx): Promise<VerificationOutcome | { failure: ApiError }> => {
      // Lock in the same subject → challenge order as requestOtp. Taking a
      // challenge row lock first can deadlock against a resend that already
      // holds the subject lock and needs to invalidate that challenge.
      const subject = await tx.query<{ email_hash: string }>("SELECT email_hash FROM auth_challenges WHERE id = $1", [requestId]);
      if (!subject.rows[0]) return { failure: new ApiError(401, "OTP_INVALID", OTP_FAILURE_MESSAGE) };
      await this.lockSubject(tx, subject.rows[0].email_hash);
      const challengeResult = await tx.query<ChallengeRow>("SELECT * FROM auth_challenges WHERE id = $1 FOR UPDATE", [requestId]);
      const challenge = challengeResult.rows[0];
      if (!challenge) return { failure: new ApiError(401, "OTP_INVALID", OTP_FAILURE_MESSAGE) };
      const emailHash = challenge.email_hash;
      const ipHash = this.ipHash(context.ip);
      const validState =
        challenge.delivery_allowed &&
        !challenge.consumed_at &&
        !challenge.invalidated_at &&
        asDate(challenge.expires_at).getTime() > now.getTime() &&
        (challenge.purpose !== "admin_reauth" || challenge.bound_session_id === context.session?.sessionId);
      const digest = otpDigest(this.secret(), challenge.id, challenge.normalized_email, challenge.purpose, code);
      const stored = databaseBytes(challenge.code_hmac);
      const validCode = Boolean(stored && secureEqual(stored, digest));
      const cumulativeOpen = await this.belowWindow(
        tx,
        "verify-fail-email",
        emailHash,
        floorWindow(now, 15 * 60 * 1000),
        10
      );

      if (!validState || !validCode || !cumulativeOpen) {
        const attempts = Number(challenge.failed_attempts) + 1;
        await tx.query(
          `UPDATE auth_challenges
           SET failed_attempts = $2, invalidated_at = CASE WHEN $2 >= 5 THEN $3 ELSE invalidated_at END,
               code_hmac = CASE WHEN $2 >= 5 THEN NULL ELSE code_hmac END
           WHERE id = $1`,
          [challenge.id, attempts, now]
        );
        const rateOpen = await this.recordFailedAttempt(tx, emailHash, ipHash, now);
        if (!rateOpen || !cumulativeOpen) {
          return { failure: new ApiError(429, "OTP_RATE_LIMITED", "Please wait before trying another code.", { "Retry-After": "900" }) };
        }
        return { failure: new ApiError(401, "OTP_INVALID", OTP_FAILURE_MESSAGE) };
      }

      await tx.query("UPDATE auth_challenges SET consumed_at = $2, code_hmac = NULL WHERE id = $1", [challenge.id, now]);
      switch (challenge.purpose) {
        case "registration":
          return this.completeRegistration(tx, challenge, now);
        case "login":
          return this.completeLogin(tx, challenge, now);
        case "registration_status":
          return this.completeRegistrationStatus(tx, challenge, now);
        case "admin_reauth":
          return this.completeAdminReauth(tx, challenge, context, now);
      }
    });
    if ("failure" in outcome) throw outcome.failure;
    const { registrationNotification, ...result } = outcome;
    if (registrationNotification) {
      // Send only after the approval request commits, without holding its DB locks.
      try {
        await this.mailer.sendRegistrationRequest(registrationNotification);
      } catch {
        // The verified request must remain accessible even if SMTP is down.
        // Do not log SMTP errors, which can contain credentials or applicant data.
        console.error(JSON.stringify({
          event: "registration_notification_failed",
          registrationRequestId: registrationNotification.requestId
        }));
      }
    }
    return result;
  }

  private async createPendingToken(tx: Queryable, registrationRequestId: string, now: Date): Promise<string> {
    const token = newOpaqueToken();
    await tx.query(
      `INSERT INTO pending_status_tokens(id, registration_request_id, token_hash, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [newId(), registrationRequestId, tokenHash(token), clockPlus(now, this.config.pendingStatusTtlSeconds)]
    );
    return token;
  }

  private async completeRegistration(tx: Queryable, challenge: ChallengeRow, now: Date): Promise<VerificationOutcome> {
    const request = await tx.query<RegistrationRow>(
      "SELECT * FROM registration_requests WHERE normalized_email = $1 FOR UPDATE",
      [challenge.normalized_email]
    );
    const row = request.rows[0];
    if (!row || row.status !== "email_unverified" || asDate(row.expires_at).getTime() <= now.getTime()) {
      throw new ApiError(401, "OTP_INVALID", OTP_FAILURE_MESSAGE);
    }
    await tx.query(
      `UPDATE registration_requests
       SET status = 'pending_approval', verified_at = $2, version = version + 1, updated_at = $2
       WHERE id = $1`,
      [row.id, now]
    );
    await tx.query(
      "INSERT INTO audit_events(id, registration_request_id, action, details) VALUES ($1, $2, $3, $4::jsonb)",
      [newId(), row.id, "registration_email_verified", JSON.stringify({})]
    );
    const pendingToken = await this.createPendingToken(tx, row.id, now);
    return {
      status: "pending_approval",
      pendingToken,
      registrationNotification: {
        email: this.config.bootstrapAdminEmail,
        applicantEmail: this.cipher.open(row.email, `registration_requests:${row.id}:email`),
        workplaceName: row.organization
          ? this.cipher.open(row.organization, `registration_requests:${row.id}:organization`)
          : "미입력",
        requestId: row.id,
        requestedAt: now.toISOString(),
        ...(this.config.appOrigin ? { appOrigin: this.config.appOrigin } : {})
      }
    };
  }

  private async completeLogin(tx: Queryable, challenge: ChallengeRow, now: Date): Promise<VerifyResult> {
    const userResult = await tx.query<UserRow>(
      `SELECT u.id, u.email, u.role, u.status, u.workplace_id, w.name AS workplace_name, v.id AS vault_id
       FROM app_users u LEFT JOIN vaults v ON v.owner_user_id = u.id
       LEFT JOIN workplaces w ON w.id = u.workplace_id
       WHERE u.normalized_email = $1 FOR UPDATE OF u`,
      [challenge.normalized_email]
    );
    const user = userResult.rows[0];
    if (!user || user.status !== "active") throw new ApiError(401, "OTP_INVALID", OTP_FAILURE_MESSAGE);
    const version = await tx.query<{ session_version: number }>("SELECT session_version FROM app_users WHERE id = $1", [user.id]);
    const sessionToken = newOpaqueToken();
    await tx.query(
      `INSERT INTO auth_sessions(id, user_id, token_hash, session_version, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [newId(), user.id, tokenHash(sessionToken), version.rows[0]!.session_version, clockPlus(now, this.config.sessionTtlSeconds)]
    );
    return { status: "active", user: toUser(user, this.cipher), sessionToken };
  }

  private async completeRegistrationStatus(tx: Queryable, challenge: ChallengeRow, now: Date): Promise<VerifyResult> {
    const request = await tx.query<RegistrationRow>(
      "SELECT * FROM registration_requests WHERE normalized_email = $1 FOR UPDATE",
      [challenge.normalized_email]
    );
    const row = request.rows[0];
    if (!row) throw new ApiError(401, "OTP_INVALID", OTP_FAILURE_MESSAGE);
    const status: RegistrationStatus =
      row.status === "approved"
        ? "active"
        : row.status === "pending_approval" || row.status === "email_unverified"
          ? "pending_approval"
          : "rejected";
    const pendingToken = await this.createPendingToken(tx, row.id, now);
    return { status, pendingToken };
  }

  private async completeAdminReauth(
    tx: Queryable,
    challenge: ChallengeRow,
    context: AuthContext,
    now: Date
  ): Promise<VerifyResult> {
    const session = context.session;
    if (!session || session.role !== "admin" || session.status !== "active") {
      throw new ApiError(401, "OTP_INVALID", OTP_FAILURE_MESSAGE);
    }
    const current = await this.currentAdminSession(tx, session, now);
    if (!current || current.normalized_email !== challenge.normalized_email) {
      throw new ApiError(401, "OTP_INVALID", OTP_FAILURE_MESSAGE);
    }
    await tx.query("UPDATE auth_sessions SET reauthenticated_at = $2 WHERE id = $1", [session.sessionId, now]);
    const { sessionId: _sessionId, reauthenticatedAt: _reauthenticatedAt, ...user } = session;
    return { status: "active", user };
  }

  async getActiveSession(rawToken: string | undefined): Promise<ActiveSession | null> {
    if (!rawToken) return null;
    const token = tokenHash(rawToken);
    const now = this.now();
    const result = await this.db.query<UserRow>(
      `SELECT s.id AS session_id, s.reauthenticated_at, u.id, u.email, u.role, u.status, u.workplace_id, w.name AS workplace_name, v.id AS vault_id
       FROM auth_sessions s
       JOIN app_users u ON u.id = s.user_id
       LEFT JOIN vaults v ON v.owner_user_id = u.id
       LEFT JOIN workplaces w ON w.id = u.workplace_id
       WHERE s.token_hash = $1
         AND s.revoked_at IS NULL
         AND s.expires_at > $2
         AND s.session_version = u.session_version
         AND u.status = 'active' AND (u.role = 'admin' OR u.workplace_id IS NOT NULL)`,
      [token, now]
    );
    const row = result.rows[0];
    if (!row || !row.session_id) return null;
    await this.db.query("UPDATE auth_sessions SET last_seen_at = $2 WHERE id = $1 AND revoked_at IS NULL", [row.session_id, now]);
    return {
      ...toUser(row, this.cipher),
      sessionId: row.session_id,
      ...(row.reauthenticated_at ? { reauthenticatedAt: asDate(row.reauthenticated_at) } : {})
    };
  }

  async logout(rawToken: string | undefined): Promise<void> {
    if (!rawToken) return;
    await this.db.query("UPDATE auth_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL", [tokenHash(rawToken)]);
  }

  async quotaFor(user: ActiveSession): Promise<{ usedBytes: number; limitBytes: number }> {
    const result = await this.db.query<{ used_bytes: string | number; limit_bytes: string | number }>(
      "SELECT used_bytes, limit_bytes FROM user_quotas WHERE user_id = $1",
      [user.id]
    );
    const row = result.rows[0];
    if (!row) throw new ApiError(503, "QUOTA_UNAVAILABLE", "Storage quota is not initialized.");
    const usedBytes = Number(row.used_bytes);
    const limitBytes = Number(row.limit_bytes);
    if (!Number.isSafeInteger(usedBytes) || !Number.isSafeInteger(limitBytes)) {
      throw new ApiError(503, "QUOTA_UNAVAILABLE", "Storage quota exceeds the supported API range.");
    }
    return { usedBytes, limitBytes };
  }

  async listSessions(user: ActiveSession): Promise<
    Array<{
      id: string;
      createdAt: string;
      lastSeenAt: string;
      expiresAt: string;
      reauthenticatedAt: string | null;
      revokedAt: string | null;
      current: boolean;
    }>
  > {
    const result = await this.db.query<{
      id: string;
      created_at: Date;
      last_seen_at: Date;
      expires_at: Date;
      reauthenticated_at: Date | null;
      revoked_at: Date | null;
    }>(
      `SELECT id, created_at, last_seen_at, expires_at, reauthenticated_at, revoked_at
       FROM auth_sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [user.id]
    );
    return result.rows.map((row) => ({
      id: row.id,
      createdAt: asDate(row.created_at).toISOString(),
      lastSeenAt: asDate(row.last_seen_at).toISOString(),
      expiresAt: asDate(row.expires_at).toISOString(),
      reauthenticatedAt: row.reauthenticated_at ? asDate(row.reauthenticated_at).toISOString() : null,
      revokedAt: row.revoked_at ? asDate(row.revoked_at).toISOString() : null,
      current: row.id === user.sessionId
    }));
  }

  async revokeSession(user: ActiveSession, sessionId: string): Promise<void> {
    if (!isUuid(sessionId)) throw notFound();
    const updated = await this.db.query(
      "UPDATE auth_sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL",
      [sessionId, user.id]
    );
    if (updated.rowCount === 0) throw notFound();
  }

  async pendingRegistrationStatus(rawToken: string | undefined): Promise<RegistrationStatus | null> {
    if (!rawToken) return null;
    const result = await this.db.query<{ status: string }>(
      `SELECT r.status
       FROM pending_status_tokens p JOIN registration_requests r ON r.id = p.registration_request_id
       WHERE p.token_hash = $1 AND p.revoked_at IS NULL AND p.expires_at > $2`,
      [tokenHash(rawToken), this.now()]
    );
    const row = result.rows[0];
    if (!row) return null;
    if (row.status === "rejected") return "rejected";
    if (row.status === "approved") return "active";
    return "pending_approval";
  }

  requireRecentAdmin(session: ActiveSession | null): ActiveSession {
    if (!session || session.role !== "admin" || session.status !== "active" || normalizeEmail(session.email) !== this.config.bootstrapAdminEmail) throw forbidden();
    const at = session.reauthenticatedAt;
    if (!at || at.getTime() + this.config.adminReauthTtlSeconds * 1000 < this.now().getTime()) {
      throw new ApiError(403, "ADMIN_REAUTH_REQUIRED", "A recent administrator verification is required.");
    }
    return session;
  }

  async listRegistrationRequests(admin: ActiveSession): Promise<
    Array<{ id: string; email: string; name: string | null; organization: string | null; status: string; createdAt: string; version: number }>
  > {
    this.requireRecentAdmin(admin);
    const result = await this.db.query<{
      id: string;
      email: string;
      workplace_id: string | null;
      name: string | null;
      organization: string | null;
      status: string;
      created_at: Date;
      version: number;
    }>(
      `SELECT id, email, name, organization, status, created_at, version, workplace_id
       FROM registration_requests WHERE status = 'pending_approval'
       ORDER BY created_at ASC LIMIT 100`
    );
    return result.rows.map((row) => ({
      id: row.id,
      email: this.cipher.open(row.email, `registration_requests:${row.id}:email`),
      workplaceId: row.workplace_id,
      name: row.name ? this.cipher.open(row.name, `registration_requests:${row.id}:name`) : null,
      organization: row.organization ? this.cipher.open(row.organization, `registration_requests:${row.id}:organization`) : null,
      status: row.status,
      createdAt: asDate(row.created_at).toISOString(),
      version: Number(row.version)
    }));
  }

  async decideRegistration(
    admin: ActiveSession,
    requestId: string,
    decision: "approved" | "rejected",
    expectedVersion: number,
    initialWorkplaceId?: string
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const now = this.now();
      await this.requireCurrentRecentAdmin(tx, admin, now);
      const requestResult = await tx.query<RegistrationRow>("SELECT * FROM registration_requests WHERE id = $1 FOR UPDATE", [requestId]);
      const request = requestResult.rows[0];
      if (!request) throw notFound();
      if (request.status !== "pending_approval" || Number(request.version) !== expectedVersion || asDate(request.expires_at).getTime() <= this.now().getTime()) {
        throw conflict("REGISTRATION_VERSION_CONFLICT", "This registration request has already changed.");
      }
      if (request.normalized_email === this.cipher.lookup(admin.email)) {
        throw forbidden("An administrator cannot approve their own registration request.");
      }
      if (decision === "approved") {
        if (initialWorkplaceId && request.workplace_id && initialWorkplaceId !== request.workplace_id) {
          throw conflict("WORKPLACE_IMMUTABLE", "신청한 사업장을 다른 사업장으로 변경할 수 없습니다.");
        }
        let workplaceId = request.workplace_id ?? initialWorkplaceId;
        if (!workplaceId) {
          const name = request.organization ? this.cipher.open(request.organization, `registration_requests:${request.id}:organization`).trim() : "";
          if (!name) throw new ApiError(400, "WORKPLACE_REQUIRED", "사업장명이 없는 기존 신청은 사업장을 지정한 후 승인해 주세요.");
          workplaceId = newId();
          await tx.query("INSERT INTO workplaces(id, name, join_code) VALUES ($1, $2, $3)",
            [workplaceId, this.cipher.seal(name, `workplaces:${workplaceId}:name`), newOpaqueToken()]);
        }
        await this.requireAvailableWorkplace(tx, workplaceId);
        const existing = await tx.query<{ id: string }>("SELECT id FROM app_users WHERE normalized_email = $1 FOR UPDATE", [request.normalized_email]);
        if (existing.rowCount) throw conflict("ACCOUNT_EXISTS", "This email already has an account.");
        const userId = newId();
        const vaultId = newId();
        await tx.query(
          `INSERT INTO app_users(id, email, normalized_email, role, status, workplace_id)
           VALUES ($1, $2, $3, $4, 'active', $5)`,
          [userId, this.cipher.seal(this.cipher.open(request.email, `registration_requests:${request.id}:email`), `app_users:${userId}:email`), request.normalized_email, "user", workplaceId]
        );
        await tx.query("INSERT INTO vaults(id, owner_user_id) VALUES ($1, $2)", [vaultId, userId]);
        await tx.query("INSERT INTO user_quotas(user_id, limit_bytes) VALUES ($1, $2)", [userId, this.config.defaultQuotaBytes.toString()]);
        await tx.query("INSERT INTO vault_sequences(vault_id) VALUES ($1)", [vaultId]);
        await tx.query(
          `UPDATE registration_requests
           SET status = 'approved', decided_at = $2, decided_by_user_id = $3, workplace_id = $4, version = version + 1, updated_at = $2
           WHERE id = $1`,
          [request.id, now, admin.id, workplaceId]
        );
        await tx.query(
          `INSERT INTO audit_events(id, actor_user_id, target_user_id, registration_request_id, action, details)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
          [newId(), admin.id, userId, request.id, "registration_approved", JSON.stringify({})]
        );
      } else {
        await tx.query(
          `UPDATE registration_requests
           SET status = 'rejected', decided_at = $2, decided_by_user_id = $3, version = version + 1, updated_at = $2
           WHERE id = $1`,
          [request.id, now, admin.id]
        );
        await tx.query(
          `INSERT INTO audit_events(id, actor_user_id, registration_request_id, action, details)
           VALUES ($1, $2, $3, $4, $5::jsonb)`,
          [newId(), admin.id, request.id, "registration_rejected", JSON.stringify({})]
        );
      }
    });
  }

  async listUsers(admin: ActiveSession): Promise<Array<UserIdentity & { createdAt: string }>> {
    this.requireRecentAdmin(admin);
    const result = await this.db.query<UserRow & { created_at: Date }>(
      `SELECT id, email, role, status, created_at, workplace_id, NULL AS vault_id
       FROM app_users ORDER BY created_at ASC LIMIT 500`
    );
    return result.rows.map((row) => ({ ...toUser(row, this.cipher), createdAt: asDate(row.created_at).toISOString() }));
  }

  async setUserStatus(admin: ActiveSession, userId: string, status: "active" | "suspended"): Promise<void> {
    if (admin.id === userId) throw forbidden("An administrator cannot change their own account status.");
    await this.db.transaction(async (tx) => {
      const now = this.now();
      await this.requireCurrentRecentAdmin(tx, admin, now);
      const target = await tx.query<{ id: string; role: string; workplace_id: string | null }>("SELECT id, role, workplace_id FROM app_users WHERE id = $1 FOR UPDATE", [userId]);
      if (!target.rows[0]) throw notFound();
      if (target.rows[0].role === "admin") throw forbidden("Administrator accounts cannot be changed through workplace management.");
      await tx.query(
        "UPDATE app_users SET status = $2, session_version = session_version + 1, updated_at = $3 WHERE id = $1",
        [userId, status, now]
      );
      await tx.query("UPDATE auth_sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL", [userId, now]);
      await tx.query(
        `INSERT INTO audit_events(id, actor_user_id, target_user_id, action, details)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [newId(), admin.id, userId, `user_${status}`, JSON.stringify({ status })]
      );
    });
  }

  async listWorkplaces(admin: ActiveSession): Promise<Array<{ id: string; name: string; email?: string }>> {
    this.requireRecentAdmin(admin);
    const result = await this.db.query<{ id: string; name: string; account_id: string | null; email: string | null }>(
      `SELECT w.id, w.name, u.id AS account_id, u.email
       FROM workplaces w LEFT JOIN app_users u ON u.workplace_id = w.id
       ORDER BY w.created_at LIMIT 500`
    );
    return result.rows.map(row => ({
      id: row.id,
      name: this.cipher.open(row.name, `workplaces:${row.id}:name`),
      ...(row.email && row.account_id ? { email: this.cipher.open(row.email, `app_users:${row.account_id}:email`) } : {})
    }));
  }

  async createWorkplace(admin: ActiveSession, name: string, email?: string): Promise<{ id: string; name: string; email?: string }> {
    return this.db.transaction(async tx => {
      await this.requireCurrentRecentAdmin(tx, admin, this.now());
      const normalizedEmail = email?.trim() ? normalizeEmail(email) : null;
      if (email?.trim() && !normalizedEmail) {
        throw new ApiError(400, "EMAIL_INVALID", "올바른 이메일 주소를 입력해 주세요.");
      }
      let registration: RegistrationRow | undefined;
      if (normalizedEmail) {
        if (normalizedEmail === this.config.bootstrapAdminEmail) {
          throw conflict("ACCOUNT_EXISTS", "이미 등록된 이메일 주소입니다.");
        }
        // Serialize against registration OTP verification for the same address.
        await this.lockSubject(tx, this.emailHash(normalizedEmail));
        const lookup = this.cipher.lookup(normalizedEmail);
        const existing = await tx.query("SELECT id FROM app_users WHERE normalized_email = $1", [lookup]);
        if (existing.rowCount) throw conflict("ACCOUNT_EXISTS", "이미 등록된 이메일 주소입니다.");
        const requests = await tx.query<RegistrationRow>(
          "SELECT * FROM registration_requests WHERE normalized_email = $1 FOR UPDATE", [lookup]);
        registration = requests.rows[0];
        if (registration?.workplace_id) {
          throw conflict("WORKPLACE_IMMUTABLE", "이미 사업장이 지정된 등록 요청입니다. 등록 요청 목록에서 승인해 주세요.");
        }
      }
      const id = newId();
      const joinCode = newOpaqueToken();
      await tx.query("INSERT INTO workplaces(id, name, join_code) VALUES ($1, $2, $3)",
        [id, this.cipher.seal(name, `workplaces:${id}:name`), joinCode]);
      let userId: string | null = null;
      if (normalizedEmail) {
        userId = newId();
        const vaultId = newId();
        await tx.query(
          `INSERT INTO app_users(id, email, normalized_email, role, status, workplace_id)
           VALUES ($1, $2, $3, 'user', 'active', $4)`,
          [userId, this.cipher.seal(normalizedEmail, `app_users:${userId}:email`), this.cipher.lookup(normalizedEmail), id]);
        await tx.query("INSERT INTO vaults(id, owner_user_id) VALUES ($1, $2)", [vaultId, userId]);
        await tx.query("INSERT INTO user_quotas(user_id, limit_bytes) VALUES ($1, $2)", [userId, this.config.defaultQuotaBytes.toString()]);
        await tx.query("INSERT INTO vault_sequences(vault_id) VALUES ($1)", [vaultId]);
        if (registration) {
          await tx.query(
            `UPDATE registration_requests
             SET status = 'approved', decided_at = $2, decided_by_user_id = $3, workplace_id = $4,
                 version = version + 1, updated_at = $2 WHERE id = $1`,
            [registration.id, this.now(), admin.id, id]);
          await tx.query(
            "UPDATE auth_challenges SET invalidated_at = $2, code_hmac = NULL WHERE normalized_email = $1 AND purpose = 'registration' AND consumed_at IS NULL",
            [this.cipher.lookup(normalizedEmail), this.now()]);
        }
      }
      await tx.query(
        `INSERT INTO audit_events(id, actor_user_id, target_user_id, registration_request_id, action, details)
         VALUES ($1, $2, $3, $4, 'workplace_created', $5::jsonb)`,
        [newId(), admin.id, userId, registration?.id ?? null, JSON.stringify({ workplaceId: id })]);
      return { id, name, ...(normalizedEmail ? { email: normalizedEmail } : {}) };
    });
  }

  private async requireAvailableWorkplace(tx: Queryable, workplaceId: string, userId?: string): Promise<void> {
    if (!(await tx.query("SELECT id FROM workplaces WHERE id = $1 FOR UPDATE", [workplaceId])).rowCount) throw notFound();
    const occupied = await tx.query("SELECT id FROM app_users WHERE workplace_id = $1 AND ($2::uuid IS NULL OR id <> $2::uuid)", [workplaceId, userId ?? null]);
    if (occupied.rowCount) throw conflict("WORKPLACE_ACCOUNT_EXISTS", "이 사업장에는 이미 공용 계정이 있습니다. 기존 계정으로 로그인해 주세요.");
  }

  async configureUser(admin: ActiveSession, userId: string, workplaceId: string): Promise<void> {
    await this.db.transaction(async tx => {
      const now = this.now();
      await this.requireCurrentRecentAdmin(tx, admin, now);
      if (admin.id === userId) throw forbidden();
      const target = await tx.query<{ role: string; workplace_id: string | null }>(
        "SELECT role, workplace_id FROM app_users WHERE id = $1 FOR UPDATE", [userId]);
      const row = target.rows[0];
      if (!row || row.role === "admin") throw notFound();
      if (row.workplace_id && row.workplace_id !== workplaceId) {
        throw conflict("WORKPLACE_IMMUTABLE", "기존 기록의 소속을 보호하기 위해 계정을 다른 사업장으로 이전할 수 없습니다.");
      }
      await this.requireAvailableWorkplace(tx, workplaceId, userId);
      await tx.query("UPDATE app_users SET workplace_id = $2, session_version = session_version + 1, updated_at = $3 WHERE id = $1",
        [userId, workplaceId, now]);
      await tx.query("UPDATE auth_sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL", [userId, now]);
      await tx.query("INSERT INTO audit_events(id, actor_user_id, target_user_id, action, details) VALUES ($1, $2, $3, 'user_scope_configured', $4::jsonb)",
        [newId(), admin.id, userId, JSON.stringify({ workplaceId })]);
    });
  }
}

/**
 * Ops-only, one-time initial administrator promotion. It runs outside Cloud Run's public HTTP surface;
 * IAM plus an injected BOOTSTRAP_TOKEN protect execution. The raw token is deliberately never written or logged.
 */
export async function bootstrapAdmin(
  db: Database,
  config: BootstrapConfig,
  registrationRequestId: string
): Promise<{ userId: string }> {
  const cipher = new AccountCipher(config);
  const bootstrapToken = config.bootstrapToken;
  if (!bootstrapToken) throw new ApiError(503, "BOOTSTRAP_UNAVAILABLE", "Bootstrap configuration is incomplete.");
  return db.transaction(async (tx) => {
    const state = await tx.query<{ bootstrapped_user_id: string | null; bootstrap_token_hash: Buffer | null }>(
      "SELECT bootstrapped_user_id, bootstrap_token_hash FROM bootstrap_state WHERE singleton = true FOR UPDATE"
    );
    if (state.rows[0]?.bootstrapped_user_id) throw conflict("BOOTSTRAP_CLOSED", "Initial administrator setup has already completed.");
    const expectedTokenHash = databaseBytes(state.rows[0]?.bootstrap_token_hash);
    if (!expectedTokenHash || !secureEqual(expectedTokenHash, tokenHash(bootstrapToken))) {
      throw forbidden("Bootstrap token verification failed.");
    }
    const request = await tx.query<RegistrationRow>("SELECT * FROM registration_requests WHERE id = $1 FOR UPDATE", [registrationRequestId]);
    const row = request.rows[0];
    if (!row || row.status !== "pending_approval" || asDate(row.expires_at).getTime() <= Date.now()) {
      throw new ApiError(400, "BOOTSTRAP_REQUEST_INVALID", "A verified pending registration request is required.");
    }
    if (row.normalized_email !== cipher.lookup(config.bootstrapAdminEmail)) {
      throw forbidden("The registration email does not match BOOTSTRAP_ADMIN_EMAIL.");
    }
    const duplicate = await tx.query<{ id: string }>("SELECT id FROM app_users WHERE normalized_email = $1 FOR UPDATE", [row.normalized_email]);
    if (duplicate.rowCount) throw conflict("ACCOUNT_EXISTS", "This email already has an account.");
    const userId = newId();
    const vaultId = newId();
    const now = new Date();
    await tx.query(
      "INSERT INTO app_users(id, email, normalized_email, role, status) VALUES ($1, $2, $3, 'admin', 'active')",
      [userId, cipher.seal(cipher.open(row.email, `registration_requests:${row.id}:email`), `app_users:${userId}:email`), row.normalized_email]
    );
    await tx.query("INSERT INTO vaults(id, owner_user_id) VALUES ($1, $2)", [vaultId, userId]);
    await tx.query("INSERT INTO user_quotas(user_id, limit_bytes) VALUES ($1, $2)", [userId, config.defaultQuotaBytes.toString()]);
    await tx.query("INSERT INTO vault_sequences(vault_id) VALUES ($1)", [vaultId]);
    await tx.query(
      `UPDATE registration_requests SET status = 'approved', decided_at = $2, version = version + 1, updated_at = $2
       WHERE id = $1`,
      [row.id, now]
    );
    await tx.query(
      "UPDATE bootstrap_state SET bootstrapped_user_id = $1, bootstrapped_at = $2, bootstrap_token_hash = NULL WHERE singleton = true",
      [userId, now]
    );
    await tx.query(
      "INSERT INTO audit_events(id, target_user_id, registration_request_id, action, details) VALUES ($1, $2, $3, $4, $5::jsonb)",
      [newId(), userId, row.id, "bootstrap_admin_created", JSON.stringify({})]
    );
    return { userId };
  });
}

/** Arms exactly one initial bootstrap token digest during the protected migration job. */
export async function armBootstrap(db: Database, config: BootstrapConfig): Promise<void> {
  if (!config.bootstrapTokenHash) return;
  await db.transaction(async (tx) => {
    const state = await tx.query<{ bootstrapped_user_id: string | null; bootstrap_token_hash: Buffer | null }>(
      "SELECT bootstrapped_user_id, bootstrap_token_hash FROM bootstrap_state WHERE singleton = true FOR UPDATE"
    );
    const current = state.rows[0];
    if (!current || current.bootstrapped_user_id) return;
    const existing = databaseBytes(current.bootstrap_token_hash);
    if (existing && !secureEqual(existing, config.bootstrapTokenHash!)) {
      throw conflict("BOOTSTRAP_TOKEN_ALREADY_ARMED", "A different bootstrap token digest is already armed.");
    }
    if (!existing) await tx.query("UPDATE bootstrap_state SET bootstrap_token_hash = $1 WHERE singleton = true", [config.bootstrapTokenHash]);
  });
}
