# App and API integration contract

## Renderer bridge

The preload contract is deliberately small:

```ts
window.tbmDesktop.request({
  path: '/api/v1/records?cursor=opaque',
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  bodyBase64?: string,
  headers?: {
    'content-type'?: string,
    'x-content-sha256'?: string,
    'if-match'?: string,
  },
}): Promise<{
  status: number,
  headers: Record<string, string>,
  bodyBase64: string,
}>;
```

`lib/vault/api.ts` should feature-detect `window.tbmDesktop` and use the bridge
for every installed-client network operation. The web client can keep its
same-origin `/api/v1` fetch path. Encode request bytes and decode response bytes
without treating the response as text until after the caller has selected the
expected content type. Do not add a renderer fallback to the Cloud Run origin.

The current bridge buffers a maximum 24 MiB request and 32 MiB response before
base64 transport. This covers the design's proposed 20 MiB source-file limit but
must be measured on supported low-memory machines. A future streaming bridge
needs its own bounded protocol and review; it must not accept arbitrary URLs or
file paths.

## Cloud Run / Hono behavior

The direct desktop request reaches the immutable `TBM_API_ORIGIN`. The main
process supplies `Origin: <TBM_APP_ORIGIN>` using the same packaged public app
origin the Hono API already validates. The server must still enforce all of the
following for every endpoint:

- valid `__Host-tbm_session` authentication
- approved and active account, current session version, and device state
- vault/object ownership and organization scope derived from server context
- CSRF/Origin policy for state-changing requests
- request, byte, concurrency, OTP, and abuse limits
- `Cache-Control: no-store` for auth, key-envelope, and ciphertext responses
- no redirects to login pages or other origins; return an API status/body

`TRUSTED_PROXY_SECRET` may protect the browser frontend's private proxy path,
but direct installed-client access must not require or receive that shared
secret. It is never shipped in this package. Desktop identity is also not proven
by `Origin` or `X-TBM-Desktop-Version`; the normal authenticated session and
authorization checks remain authoritative.

The API should set the session exactly as a host-only secure cookie, for example
`__Host-tbm_session=...; Secure; HttpOnly; SameSite=Lax; Path=/`. The main
process never reads it into renderer memory. Verify login, refresh, logout, and
revocation on every supported Electron/OS target. In particular, if the public
app and Cloud Run API are cross-site, confirm that Chromium sends the Lax cookie
for main-process `net.request` calls with the packaged origin. Prefer production
same-site app/API hostnames when possible; do not compensate by exposing a token
to the renderer or weakening `HttpOnly`/`Secure`.

Because renderer networking excludes HTTPS, GCS transfers must be exposed as
authenticated `/api/v1` upload/download endpoints on the configured API origin.
A signed GCS URL returned for the renderer to fetch is incompatible with this
v1 boundary. The Cloud Run service can stream ciphertext to/from private GCS,
while continuing to check the authenticated owner and byte/hash commitments.
Plaintext, vault keys, recovery keys, and decrypted PDFs must never enter that
path.

## Build integration

The renderer entry expects a default export:

```tsx
export default function SecureTBMApp() {
  // ...
}
```

The desktop Vite build resolves `@` to the TBM app root and bundles that
component and its transitive imports. `publicDir` is disabled so the PWA service
worker and web manifest cannot be copied into the desktop artifact. The CSP
allows packaged `hash-wasm` WebAssembly and local Blob reads required by the
crypto/photo path.

After copying this folder to `<app-root>/desktop`, run the root and desktop
installs separately, then build with both origins. Inspect the emitted
`desktop/dist/renderer/index.html` and ASAR contents before signing; there must
be no remote script URL, webview, development-server URL, source map, or service
worker.

Keep the verification scopes explicit. The application's root lint/typecheck
must cover `app/secure-tbm-app.tsx` and everything it imports; the desktop
package's `npm run typecheck` covers its TypeScript main/preload/config surface,
and `npm test` executes the pure guard-policy tests. The security guards live in
`src/main/guards.mjs` so Node can test the same code Electron imports; their
JavaScript is checked through the adjacent `guards.d.mts` declaration and those
runtime tests. Do not exclude the `desktop` package merely to silence root lint
errors: give the root linter an explicit ignore only if it cannot understand the
desktop package's own module/config context, and keep `npm run verify --prefix
desktop` mandatory.

## Required target-platform checks

Before treating a package as releasable, exercise at least:

1. `window.isSecureContext`, Web Crypto, Argon2id WebAssembly, IndexedDB, and
   encrypted local restart persistence.
2. OTP request/verify, cookie persistence after restart, logout, account
   suspension, session-version revocation, and device revocation.
3. A renderer attempt at absolute URL, protocol-relative URL, traversal,
   redirect, forbidden header, oversized body/response, popup, iframe, webview,
   permission, and HTTPS fetch.
4. Binary ciphertext upload/download at boundary sizes through Cloud Run and
   private GCS, including interrupted requests and hash mismatch.
5. PDF and encrypted-backup Blob export through the native Save dialog, cancel,
   overwrite handling, and confirmation that no temporary plaintext is sent to
   the server.
6. Signature, notarization, ASAR integrity, fuse state, artifact digest, and
   installation on clean macOS and Windows machines.
