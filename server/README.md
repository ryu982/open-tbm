# TBM Cloud SQL API

This is an independent Node 22 backend for the TBM commercialization flow. It uses **Cloud SQL for PostgreSQL 18** for account, authorization, quota, and ciphertext-index metadata; it uses a private **Google Cloud Storage** bucket for ciphertext bytes. It has no Supabase dependency or integration.

OTP-only access (approved 2026-09-10) uses server-custodied per-vault recovery material. `GET/PUT /api/v1/vault/access` accepts/returns this material only for the active authenticated owner over HTTPS, with no-store responses. It is encrypted in `vault_key_bundles.managed_recovery` using a vault-specific AccountCipher context and a Secret Manager master key. Records and attachments remain client-encrypted. Application administrators cannot retrieve another owner’s key or records; infrastructure operators with server/key access can decrypt them. This is not server-blind end-to-end encryption. Device passwords and device envelopes are never accepted by the API.

## What is implemented

- Operator workplace creation accepts optional `email`. When supplied, it atomically creates the workplace, an active shared user account, its vault, quota, and sequence; the user signs in with the existing email OTP flow. The address is normalized and encrypted in `app_users`; workplace lists include that linked account email. Existing accounts are rejected without creating a workplace, and any unassigned registration request for the address is marked approved. Omitting email still creates only the workplace. No schema migration is required.
- One shared account/vault per workplace, enforced by a database unique index and a locked approval transaction. Email OTP registration, login, registration-status, and operator reauthentication remain in place.
- When registration becomes `pending_approval` after email verification, the existing SMTP mailer sends a Korean approval notification to `BOOTSTRAP_ADMIN_EMAIL` with the workplace name, applicant email, verification time, request ID, and service URL. Sending happens after commit; OTP resends, replays, and status checks do not trigger another notification. Delivery failure preserves the request and logs `registration_notification_failed` with only its request ID. Delivery is best-effort; failed notifications are not automatically retried, so the administrator should still check pending requests in the management screen.
- Registration starts as `email_unverified`, becomes `pending_approval` only after OTP verification, and cannot receive a normal session, vault, object, or record access before approval.
- One-time, exact-email bootstrap for the configured `BOOTSTRAP_ADMIN_EMAIL`. A protected migration arms a SHA-256 digest of an operator token; the raw token is supplied only to the separate bootstrap CLI and the digest is cleared once bootstrap succeeds. It is never “first signup becomes admin.”
- Random 256-bit opaque session and pending-status tokens. Only SHA-256 token hashes are stored. Browser cookies are `HttpOnly`, `SameSite=Lax`, `Secure` in normal operation, and use the `__Host-tbm_session`/`__Host-tbm_pending` names. Explicit local development can opt into insecure cookie names.
- Current-state authorization on every authenticated request: session revocation, user suspension, and a user `session_version` change invalidate existing sessions immediately.
- Operator reauthentication before account lists, workplace lists, approvals, and suspension. Workplace accounts have no management access. Operators cannot access another account’s records or key bundle. Scope headers bind each request to the initiating account/vault, including cookie changes during synchronization.
- AES-256-GCM account field encryption with row/field-bound HKDF keys and a separately keyed email lookup. Forced PostgreSQL RLS on ten private tables; runtime owner/bypass roles and TRUNCATE privileges are rejected. See [runtime-role.sql](./ops/runtime-role.sql).
- Encrypted key-bundle read/write with vault ownership and compare-and-swap versions. The first write requires `expectedVersion: null`; later rewrites require the current version. The current client bundle has `format: "tbm-vault-key-bundle"`, `version: 1`, suite `AES-256-GCM+HKDF-SHA-256`, the allocated vault UUID, generation `1`, and padded standard-Base64 `$bytes` wrappers for its 32-byte salt, 12-byte nonce, and 48-byte ciphertext. The bundle parser rejects raw key/passphrase fields and device envelopes. The separate managed-access route validates the recovery key against the wrapped vault key before storing it. A managed vault cannot be downgraded or replaced with an unrelated root key.
- Immutable ciphertext object uploads, server-generated opaque GCS paths, SHA-256 verification, 25 MiB limit, transactional quota reservation before GCS upload, finalization after upload, and cleanup paths for failed/stale staging data.
- Immutable record revisions with parent-revision CAS, object ownership/commit validation, idempotent same-revision retry, vault-local monotonic change sequence, and paginated history/change feeds.
- Current-session inventory and revocation. These are sessions only; v1 does **not** claim a registered device key, trusted-device attestation, or device-signing protocol.
- Background-friendly cleanup commands for expired OTP material, expired/scrubbed unapproved registration metadata, and stale GCS staging uploads.

The following are deliberately outside this core package: email-change workflow, account deletion workflow, signed-device enrollment, encrypted backup/export implementation, and automatic Cloud Scheduler/Cloud Run Job provisioning. Those need separate product/security review before implementation.

## Authentication choice

The current [Better Auth Email OTP documentation](https://better-auth.com/docs/plugins/email-otp) was reviewed before implementing this package. Better Auth supports `sign-in`, `email-verification`, and password-reset OTP types, and its sign-in helper can automatically create an account unless configured otherwise. It does not directly model this API’s externally visible `requestId`, the four required challenge purposes (`registration`, `login`, `registration_status`, `admin_reauth`), challenge-to-existing-session binding for reauth, or approval-gated session issuance.

For that reason this package implements a deliberately narrow, PostgreSQL-backed OTP primitive instead of exposing Better Auth’s endpoints. It stores an HMAC-SHA-256 verification digest bound to challenge ID, normalized email, purpose, and code; it never stores the OTP text. It uses CSPRNG six-digit codes, 5-minute expiry, 60-second resend rotation, five per-challenge failures, email/IP cumulative failure counters, email/service send limits, row locks, and transactional one-time consumption. An external security review remains a release requirement.

## Environment

Copy `.env.example` into an operator-managed secret source. The public Cloud Run service needs these values:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Development/test PostgreSQL connection string; production rejects this path and requires Cloud SQL managed encrypted storage. Mutually exclusive with Cloud SQL connection variables. |
| `CLOUD_SQL_INSTANCE`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | Production Cloud SQL Connector configuration. `CLOUD_SQL_IP_TYPE` defaults to `PRIVATE`; use `PUBLIC` only when deliberately configured. |
| `APP_ORIGIN` | Exact, bare allowed Origin. Production accepts `https://…` or an explicit packaged desktop `app://…` origin; development/test may use `http://…`. Paths, query strings, fragments, and wildcard CORS are rejected. |
| `ADDITIONAL_APP_ORIGINS` | Optional comma-separated additional exact origins, validated like `APP_ORIGIN`. Invalid entries make the service unavailable. CORS and mutation checks use the same allowlist. `APP_ORIGIN` remains the canonical URL for generated participation links. Cookies and browser storage remain separate for each domain. |
| `OTP_HMAC_SECRET` | Base64url-encoded random secret that decodes to at least 32 bytes. Keep it separate from the database. |
| `ACCOUNT_ENCRYPTION_KEYS`, `ACCOUNT_ACTIVE_KEY_ID` | Required JSON key ring and active key ID. Each value is an independent random 32-byte canonical base64url key. Keep old IDs during rotation. |
| `ACCOUNT_LOOKUP_KEY` | Separate random 32-byte base64url key for email lookup HMAC. Changing it requires the stopped-service account migration. |
| `SMTP_URL`, `SMTP_FROM` | Required real SMTP delivery configuration. There is no production mock or console OTP mailer. |
| `GCS_BUCKET` | One fixed, private bucket. The API never accepts a bucket name or object path from a caller. |
| `BOOTSTRAP_ADMIN_EMAIL` | Required for the API and bootstrap CLI; only this normalized email can become the first administrator. |
| `DEFAULT_QUOTA_BYTES` | Per-approved-user ciphertext quota; defaults to 512 MiB. |
| `REGISTRATION_REQUEST_TTL_DAYS` | Lifetime for unapproved request metadata; defaults to 30 days. |

An incomplete runtime configuration deliberately serves `503 {"code":"SERVICE_UNAVAILABLE","message":"…"}` for every `/api/v1` route. It never substitutes a local login, fake mailer, or filesystem production store.

### Cloud Run and Cloud SQL

In development/test the application selects `DATABASE_URL` for a local PostgreSQL instance. Production requires `NODE_ENV=production` and Cloud SQL. Without `DATABASE_URL`, it uses `@google-cloud/cloud-sql-connector` and the Cloud Run service account’s IAM credentials for a PostgreSQL 18 Cloud SQL instance. Give that service account only the Cloud SQL Client role and the minimum Cloud Storage object permissions on the one private bucket. Run migrations as a separate controlled Cloud Run Job or operator invocation; do not race migration execution in every service instance.

```sh
npm install
npm run build
# Supply account encryption keys and a separate migration-owner database login.
npm run migrate
# Apply ops/runtime-role.sql as the owner, grant tbm_api to a separate runtime
# login, then start the API with that login. See DEPLOYMENT.md.
```

The supplied `Dockerfile` builds a Node 22 container. It starts the HTTP service only; it intentionally does not run migrations automatically.

### Initial administrator

1. After migration and runtime-role setup, `BOOTSTRAP_ADMIN_EMAIL` completes a normal registration OTP and reaches `pending_approval`.
2. In a protected migration job, set `BOOTSTRAP_TOKEN_SHA256` to the hex SHA-256 digest of a high-entropy, one-time operator token and run `npm run migrate`. The raw token is not needed by the API service.
3. In an IAM-restricted operator environment with `BOOTSTRAP_TOKEN` set to the raw token, run:

   ```sh
   npm run bootstrap:admin -- <verified-registration-request-id>
   ```

4. The CLI verifies the pending request’s exact configured email and the armed digest, creates the administrator atomically, writes an audit event, clears the digest, and closes bootstrap forever.

Neither the OTP, token, raw email-code pair, nor a bootstrap secret is printed by the package. After bootstrap, the operator creates a workplace and shares its join code. A workplace registers one shared email; approval creates its single vault. Multiple devices log in to this same account and recover the same vault using that workplace’s recovery code. Existing unassigned accounts require explicit initial workplace assignment. An old pending request without a workplace can supply `workplaceId` with its approval; an already specified workplace cannot be changed. Accounts with a workplace cannot be reassigned to a different one.

## Browser proxy and Electron

The API normally accepts direct calls with the exact `APP_ORIGIN`, which permits the Electron main-process transport to retain cookies there without placing a secret in the renderer. `COOKIE_SECURE=false` is allowed only together with `TBM_ALLOW_INSECURE_COOKIES=true` in explicit non-production local development; its cookie names become `tbm_session` and `tbm_pending`.

For a Sites/Worker proxy, optionally set `TRUSTED_PROXY_SECRET` in both server-side proxy configuration and Cloud Run. The proxy sends `X-TBM-Proxy-Secret` only server-to-server, forwards `Origin`, `Cookie`, and `Set-Cookie` unchanged, and never exposes the secret to browser code. Set `REQUIRE_TRUSTED_PROXY=true` only for a web-only deployment that intentionally blocks direct Electron/API access. Leaving it false lets direct traffic continue while enabling trusted proxy IP handling when the secret validates.

Do not trust arbitrary `X-Forwarded-For`, `CF-Connecting-IP`, or `X-TBM-Client-IP` headers sent by a browser or Electron client. The API always enforces per-email and service-wide rate limits. It uses an IP bucket only if the proxy secret validates and the proxy overwrites `X-TBM-Client-IP` from its verified Cloudflare `CF-Connecting-IP` value. Direct Cloud Run requests use a conservative `unknown-direct` bucket rather than a spoofable header. The Worker must remove any client-supplied `X-TBM-Client-IP` before adding its own value.

## HTTP contract

Private vault/object/record/change requests require `X-TBM-User-ID` and `X-TBM-Vault-ID` matching the current session. Management/session routes require the account ID. These headers are consistency guards, not credentials; session authentication is still authoritative. Missing/stale scope returns `403 ACCOUNT_CONTEXT_MISMATCH`. Deploy client, proxy, desktop bridge and API together; old clients without these headers are rejected.

All JSON endpoints return `Cache-Control: no-store`; JSON request bodies are capped at 64 KiB. Ciphertext uploads have a separate streaming 25 MiB cap. Errors consistently contain both fields so clients can make retry decisions:

```json
{ "code": "REVISION_CONFLICT", "message": "The supplied parent revision is not the current revision." }
```

| Endpoint | Behavior |
| --- | --- |
| `POST /api/v1/auth/otp/request` | `{email,purpose,name?,organization?}` → `{requestId,expiresIn:300,resendAfter:60,message}`. Login with an unregistered email returns `404 EMAIL_NOT_REGISTERED` and `등록된 이메일이 아닙니다. 관리자에게 문의하세요.` without issuing an OTP. These checks retain email/IP/service rate limits. Registration, status checks and existing-account eligibility behavior are unchanged. |
| `POST /api/v1/auth/otp/verify` | `{requestId,code}` → `active`, `pending_approval`, or `rejected`; active login sets the normal session cookie. `admin_reauth` refreshes the existing session’s reauth timestamp without replacing it. |
| `GET /api/v1/me` / `POST /api/v1/auth/logout` | Current active user plus `{quota:{usedBytes,limitBytes}}`; logout revokes the token server-side. |
| `GET /api/v1/registration-status` | Uses only a short-lived pending-status cookie; never grants normal vault access. |
| `GET /api/v1/sessions` / `POST /api/v1/sessions/:id/revoke` | Own session metadata (`id`, `current`, `createdAt`, `lastSeenAt`, `expiresAt`, `reauthenticatedAt`, `revokedAt`) and revocation. No session token is returned. |
| Administrator routes | Pending requests, users, decision/status changes. Every administrator route requires a recent `admin_reauth` OTP, current active account/session state, and audit logging. |
| `GET/POST /api/v1/admin/workplaces` | Recent operator reauthentication; list/create workplace and opaque registration code. |
| `POST /api/v1/admin/users/:id/scope` | `{workplaceId}`; assign an existing unassigned account to an unoccupied workplace. Never move an established account. Invalidates its sessions. |
| `GET/PUT /api/v1/vault/key-bundle` | Read `{vaultId,bundle,version,managed}` or `404`; write `{vaultId,bundle,expectedVersion}` with CAS. `vaultId` must equal the caller's preallocated vault. Successful PUT returns `{version}`. |
| `GET/PUT /api/v1/vault/access` | Owner-only OTP access. GET returns `{vaultId,bundle,version,managed:true,recoveryCode}` with no-store; PUT accepts the bundle CAS fields plus `recoveryCode`. The DB stores only an encrypted recovery value. An existing legacy vault is converted by its owner after a one-time unlock, preserving the original root key. |
| `PUT/GET /api/v1/objects/:id` | Binary ciphertext only. PUT requires `Content-Type: application/octet-stream` and lowercase hex `X-Content-SHA256`; new upload is `201`, identical retry is `200`, immutable mismatch is `409`. |
| `POST /api/v1/records/:id/revisions` | `{revisionId,parentRevisionId,objectId,objectIds,deleted?}` → `{revisionId,sequence}`. New revision is `201`; exact retry is `200`; stale parent is `409`. |
| `GET /api/v1/changes?cursor=0&limit=50` | Returns `{changes,cursor}` with each item’s record/revision IDs, parent, primary object, complete `objectIds`, deleted bit, sequence, and server receipt time. |
| `GET /api/v1/records/:id/revisions?cursor=0&limit=50` | Same metadata for immutable record history. |

`PUT /objects` also validates TBMOBJ01 framing, bounds, and embedded account vault/object IDs; it rejects raw plaintext with `400 INVALID_CIPHERTEXT`. It cannot prove cryptographic validity without the client’s key. `PUT /objects` failure meanings: `413 OBJECT_TOO_LARGE` and `400 CONTENT_HASH_MISMATCH` are terminal input errors; `507 QUOTA_EXCEEDED` needs quota relief; `409 OBJECT_ID_CONFLICT` needs a new object ID; `409 OBJECT_UPLOAD_IN_PROGRESS` means another upload owns that ID; and `503 STORAGE_UNAVAILABLE` is safe to retry with the same object ID and exact bytes after the failed staging cleanup completes. Revision `409 REVISION_CONFLICT` requires client conflict handling; `409 OBJECT_NOT_COMMITTED` means attachment upload/finalization has not completed.

## Scheduled cleanup

Run the following as IAM-restricted operator jobs using a separate maintenance database role, the same encrypted database/blob providers, and no raw OTP logging. Staging cleanup must be able to enumerate all staging rows; the API runtime role intentionally cannot do that under RLS:

```sh
npm run cleanup:auth
npm run cleanup:staging
```

`cleanup:auth` deletes expired OTP challenges, expired pending-status tokens, old rate-limit windows, and scrubs expired unapproved registration email/name/organization metadata while preserving a non-content audit trail. `cleanup:staging` removes stale unfinalized ciphertext blobs and releases their quota reservation. Neither command creates plaintext backups or deletes committed ciphertext history.

## Local verification

The test suite uses PGlite, a real PostgreSQL-compatible engine, rather than mocked SQL assertions. It injects a test-only mailbox and explicit development filesystem blob adapter; production code only builds an SMTP mailer and GCS store.

```sh
npm run check
npm run build
npm test
```

The current 13 integration tests cover the pending→approval→login path, OTP purpose/replay/five-failure/rate behavior, existing-session suspension, cross-user object and actual client key-bundle wire isolation, immutable upload retry, revision CAS/change history, quota rejection, session revocation, registration metadata TTL scrubbing, fail-closed configuration, strict origin handling, JSON size limits, shared workplace account uniqueness, five-table RLS using the shipped least-privilege role, operator denial, account field tamper/rotation handling, and atomic legacy encryption migration.

Apply `003_managed_vault_access.sql` before deploying the OTP-only API. The nullable encrypted column preserves legacy rows and the existing FORCE RLS policy. New clients initialize access automatically after OTP. Converted clients remove the local device-password envelope. Master-key rotation via `encryptAccounts` also re-encrypts managed recovery values; retain keys required by older backups.

## 코드 없는 사업장 가입

직원 서명 기능을 포함한 최신 API는 `004_worker_signatures.sql`과 `ops/runtime-role.sql` 적용이 필요하다. 강제 RLS 검사 대상은 기존 5개에서 10개 테이블로 확장되었다.

가입 신청에는 사업장명(`organization`)이 필요하며 사업장 코드는 사용하지 않는다. 이메일 OTP 확인 후 승인 대기로 유지한다. `BOOTSTRAP_ADMIN_EMAIL`으로 설정된 운영 관리자만 재인증 후 개별 승인·거절할 수 있다. 승인 시 신청 사업장과 공용 계정·보관함을 하나의 트랜잭션으로 생성한다. 기존 사업장 지정도 가능하며 사업장당 계정 1개 제약과 기존 소속 불변성을 유지한다. 기존 `join_code` 열은 구버전 DB 호환을 위해 유지하지만 입력·조회 응답·인증에는 사용하지 않는다. DB 마이그레이션은 필요하지 않다.

## Worker email invitations and handwritten acknowledgements

For an already initialized database, build and run `npm run migrate:schema` with the existing operator configuration to apply pending SQL only. The full `npm run migrate` also re-encrypts accounts, clears OTP challenges, and arms bootstrap; reserve it for initial setup or intentional key rotation. Verify migrations 001–003 are already applied before the signature upgrade.

Migration `004_worker_signatures.sql` adds workplace employees, immutable briefing copies, individual token requests, immutable receipts, and a durable SMTP outbox. Set `TBM_SIGNATURES_ENABLED=true` only after applying the migration, API grants, and the separately scoped `ops/mail-worker-role.sql` grants. The job command is `npm run dispatch:signatures`; it needs a dedicated worker DB login. The API starts the job right after queuing mail when `TBM_SIGNATURE_DISPATCH_JOB` names it (`projects/<project>/locations/<region>/jobs/<job>`, API identity needs `roles/run.invoker` on that job only); a 30-minute scheduled run covers retries and failed starts. Keep the job task timeout at 35 minutes or more. It cannot create authentication sessions or sign for employees. API startup rejects membership in the mail worker role.

These explicitly shared briefing copies and receipts are encrypted with the server AccountCipher key ring. Original vault records remain client-encrypted. No SMS or telephone fields are added. Backup v2 is implemented in the client repository. See the [feature and operations runbook](../docs/WORKER_SIGNATURE_OPERATIONS.md) for behavior, limits, migration order, scheduler configuration, recovery and remaining release checks.
