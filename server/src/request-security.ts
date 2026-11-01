import type { ActiveSession } from "./auth.js";
import { hmacBase64url, newId } from "./crypto.js";
import type { Database, Queryable } from "./db.js";
import { ApiError } from "./errors.js";

const MINUTE = 60_000;
const RISK_WINDOW = 15 * MINUTE;
type Bucket = { scope: string; subject: string; maximum: number };

export function requestClass(method: string, path: string): string {
  if (path.startsWith("/api/v1/auth/otp/")) return "login";
  if (path.startsWith("/api/v1/participation/")) return "participation";
  if (method === "GET" && /^\/api\/v1\/(objects\/|signatures$)/.test(path)) return "download";
  if (method === "GET" && /^\/api\/v1\/(changes|records|employees|signatures|admin|sessions)(\/|$)/.test(path)) return "list";
  return "general";
}

/** Shared PostgreSQL counters survive restarts and apply across API replicas.
 * Subjects come only from verified sessions/proxies, never scope headers or API keys.
 * Reuses the existing rate table and its two-day maintenance retention.
 */
export class RequestSecurity {
  constructor(
    private readonly db: Database,
    private readonly secret: () => Buffer,
    private readonly now: () => Date = () => new Date()
  ) {}

  private hash(subject: string): string {
    return hmacBase64url(this.secret(), `request-security:${subject}`);
  }

  private window(milliseconds: number): Date {
    return new Date(Math.floor(this.now().getTime() / milliseconds) * milliseconds);
  }

  private retry(milliseconds: number): string {
    return String(Math.max(1, Math.ceil((this.window(milliseconds).getTime() + milliseconds - this.now().getTime()) / 1000)));
  }

  private async increment(tx: Queryable, scope: string, subject: string, milliseconds: number, cap: number): Promise<number> {
    const result = await tx.query<{ count: number }>(
      `INSERT INTO auth_rate_limits(scope,subject_hash,window_start,count,updated_at)
       VALUES($1,$2,$3,1,$4) ON CONFLICT(scope,subject_hash,window_start)
       DO UPDATE SET count=LEAST(auth_rate_limits.count+1,$5), updated_at=$4 RETURNING count`,
      [scope, this.hash(subject), this.window(milliseconds), this.now(), cap]
    );
    return result.rows[0]!.count;
  }

  private async risk(subject: string): Promise<number> {
    const result = await this.db.query<{ count: number }>(
      "SELECT count FROM auth_rate_limits WHERE scope='request-risk' AND subject_hash=$1 AND window_start=$2",
      [this.hash(subject), this.window(RISK_WINDOW)]
    );
    return result.rows[0]?.count ?? 0;
  }

  private async consume(buckets: Bucket[]): Promise<void> {
    // Return an outcome, then throw outside the transaction so denied attempts commit.
    const denied = await this.db.transaction(async tx => {
      let exceeded = false;
      for (const bucket of buckets) {
        const count = await this.increment(tx, bucket.scope, bucket.subject, MINUTE, bucket.maximum + 2);
        if (count > bucket.maximum) exceeded = true;
        if (count === bucket.maximum + 1) await this.audit(tx, "security_rate_limited", bucket.subject, { scope: bucket.scope });
      }
      return exceeded;
    });
    if (denied) throw new ApiError(429, "RATE_LIMIT", "요청이 많습니다. 잠시 후 다시 시도해 주세요.", { "Retry-After": this.retry(MINUTE) });
  }

  private async audit(tx: Queryable, action: string, subject: string, details: Record<string, unknown>): Promise<void> {
    const event = { event: action, subjectHash: this.hash(subject), ...details };
    await tx.query("INSERT INTO audit_events(id,action,details) VALUES($1,$2,$3::jsonb)", [newId(), action, JSON.stringify(event)]);
    console.warn(JSON.stringify(event));
  }

  async ingress(ip: string, category: string): Promise<void> {
    const verifiedIp = !ip.startsWith("unknown-");
    const buckets: Bucket[] = [{ scope: "request-service", subject: "service", maximum: 6000 }];
    if (verifiedIp) {
      const risk = await this.risk(`ip:${ip}`);
      if (risk >= 80) throw new ApiError(429, "TEMPORARILY_BLOCKED", "반복된 비정상 요청으로 잠시 차단되었습니다.", { "Retry-After": this.retry(RISK_WINDOW) });
      // Do not deny a whole office's recovery/login on a soft risk signal.
      buckets.push({ scope: "request-ip", subject: `ip:${ip}`, maximum: risk >= 20 ? 60 : 600 });
      if (category !== "general") buckets.push({ scope: `request-ip-${category}`, subject: `ip:${ip}`, maximum: category === "login" ? 60 : risk >= 20 ? 30 : 120 });
    }
    await this.consume(buckets);
  }

  async authenticated(session: ActiveSession, category: string, recovery: boolean): Promise<void> {
    const account = `account:${session.id}`, subject = `session:${session.sessionId}`;
    if (!recovery) {
      if (await this.risk(account) >= 80) throw new ApiError(429, "TEMPORARILY_BLOCKED", "반복된 비정상 요청으로 잠시 차단되었습니다.", { "Retry-After": this.retry(RISK_WINDOW) });
      const risk = await this.risk(subject);
      if (risk >= 40) {
        await this.db.query("UPDATE auth_sessions SET revoked_at=$2 WHERE id=$1 AND revoked_at IS NULL", [session.sessionId, this.now()]);
        throw new ApiError(401, "SECURITY_REAUTH_REQUIRED", "보안 확인을 위해 이메일 인증으로 다시 로그인해 주세요.");
      }
      if (risk >= 20) throw new ApiError(429, "RATE_LIMIT", "반복된 비정상 요청이 감지되었습니다. 잠시 후 다시 시도해 주세요.", { "Retry-After": this.retry(RISK_WINDOW) });
    }
    const buckets: Bucket[] = [
      { scope: "request-account", subject: account, maximum: 600 },
      { scope: "request-session", subject, maximum: 300 }
    ];
    if (category !== "general") {
      buckets.push(
        { scope: `request-account-${category}`, subject: account, maximum: category === "login" ? 30 : 120 },
        { scope: `request-session-${category}`, subject, maximum: category === "login" ? 20 : 60 }
      );
    }
    await this.consume(buckets);
  }

  async observe(input: { session: ActiveSession | null; ip: string; method: string; path: string; status: number; code?: string | undefined }): Promise<void> {
    const { session, ip, method, path, status, code } = input;
    if (![401, 403, 404, 429].includes(status)) return;
    // These are normal product flows, not reconnaissance signals.
    if (code === "ADMIN_REAUTH_REQUIRED" || code === "SECURITY_REAUTH_REQUIRED" ||
        (path === "/api/v1/me" && status === 401) ||
        (path === "/api/v1/registration-status" && status === 401) ||
        (/^\/api\/v1\/vault\/(key-bundle|access)$/.test(path) && status === 404)) return;
    const subjects = session ? [`account:${session.id}`, `session:${session.sessionId}`] :
      !ip.startsWith("unknown-") ? [`ip:${ip}`] : ["unverified-ingress"];
    await this.db.transaction(async tx => {
      for (const subject of subjects) {
        const count = await this.increment(tx, "request-risk", subject, RISK_WINDOW, 81);
        if ([1, 10, 20, 40, 80].includes(count)) {
          await this.audit(tx, "security_probe", subject, {
            category: requestClass(method, path), status, count,
            response: subject === "unverified-ingress" ? "observe" : count >= 80 ? "temporary_block" :
              count >= 40 && subject.startsWith("session:") ? "reauthenticate" : count >= 20 ? "throttle" : "observe"
          });
        }
      }
    });
  }
}
