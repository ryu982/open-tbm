# Installed-client security boundary

## Intended guarantee

The client addresses this threat: an operator who can deploy the public website must not thereby replace the
code that receives a vault unlock key or renders decrypted records. The
decrypting React application, crypto dependencies, CSS, Electron main process,
and preload are bundled into `app.asar`. A production release is signed through
a release path separated from ordinary web and API deployment.

At runtime `app://bundle/index.html` is the only top-level document. The custom
scheme is registered as standard and secure so IndexedDB and Web Crypto operate
in a secure context. The scheme handler creates an in-memory manifest of regular
files under `dist/renderer`; symlinks, dotfiles, traversal segments, encoded
separators, query strings, and unknown manifest keys are rejected. `file://` is
never used.

The renderer's CSP permits only packaged scripts. `wasm-unsafe-eval` is present
solely because the reviewed `hash-wasm` Argon2id bundle instantiates WebAssembly;
plain `unsafe-eval` is absent. `connect-src blob:` supports reading locally
created encrypted/photo blobs. It does not permit `http:`, `https:`, `ws:`, or
`wss:` renderer traffic. Images may use packaged, `data:`, and `blob:` sources.
Service workers are disabled for the custom protocol.

## Electron process boundary

The `BrowserWindow` explicitly sets:

- `nodeIntegration`, worker integration, and subframe integration to `false`
- `contextIsolation` and the process `sandbox` to `true`
- `webviewTag`, insecure content, and experimental features to `false`
- `webSecurity` to `true`

All navigation, redirects, popup creation, webview attachment, and permission
requests are denied. Production DevTools are disabled. The preload exposes one
method, `window.tbmDesktop.request`; it does not expose `ipcRenderer`, Node,
filesystem, shell, cookie, or session APIs.

The main IPC handler verifies the exact `WebContents`, exact top frame, and
exact `app://bundle/index.html` sender. It accepts four methods, three request
headers, canonical base64, and a strictly parsed relative `/api/v1` path. It
adds the API host, trusted public app `Origin`, desktop version, session cookie,
and cache policy itself. Redirects fail closed. Response size is bounded and
`Set-Cookie`, `Cookie`, `Location`, and other unlisted response headers never
cross into the renderer.

The session is a dedicated persistent Electron partition. The API's
`__Host-tbm_session` cookie remains `Secure` and `HttpOnly` in that session and
is attached by Electron's Chromium network stack. The cookie-encryption fuse is
enabled in packaged binaries. No proxy secret, bearer token, shared encryption
key, signing credential, or API credential is embedded in the application.

## Native export boundary

The existing Blob + `<a download>` export path is retained. The main process
accepts a download only when the initiating `WebContents` is the main packaged
document and the item URL is `blob:app://bundle/...`. Electron then shows a
native Save dialog with a sanitized default filename. The renderer receives no
filesystem path or write primitive.

PDF and other decrypted exports are plaintext outside the vault boundary after
the user saves them. The product UI must keep the existing explicit export
warning and require a user action. The download gate does not turn exports into
encrypted storage.

## Packaged binary hardening

The post-package hook flips Electron fuses before signing. It disables
`ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS`, and CLI inspector arguments; enables
cookie encryption and embedded ASAR integrity validation; and requires loading
the application from `app.asar`. File-protocol extra privileges are disabled.
The hook requires every fuse known to the pinned `@electron/fuses` version, so
an Electron upgrade fails until the new fuse set is reviewed.

The client has no auto-updater and no publish configuration. Releases are
installed explicitly after signature verification. If a forced minimum client
version is needed for an urgent security issue, the authenticated API may reject
old versions based on the main-process `X-TBM-Desktop-Version` header. That
header is a version signal, not an authentication credential.

## Limits that remain

This package does not protect data after endpoint malware controls the unlocked
machine, after the desktop signing/review path is compromised, or after malicious
code is approved into the packaged React/crypto bundle. It does not prevent an
API operator from deleting data, withholding ciphertext, replaying an old valid
revision, or denying service. AEAD, revision chains, device signatures, backups,
and independent freshness checks remain separate application requirements.

The API TLS connection uses the operating-system/Chromium trust store; this
scaffold does not add certificate pinning. The desktop API response is data, and
the renderer must continue to render it as data rather than executable HTML or
code. Dependency review, XSS testing, cryptographic vectors, rollback tests, and
final artifact inspection remain release gates.
