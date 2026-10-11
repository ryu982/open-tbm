# TBM installed client scaffold

This directory is a bounded Electron packaging layer for the TBM E2EE client. It
bundles the repository's `app/secure-tbm-app.tsx` and `app/globals.css` into the
installer. The renderer never loads a remote page, script, stylesheet, service
worker, or webview.

This is reviewable packaging support, not a signed production release. A
production claim requires real macOS/Windows signing credentials, notarization
where applicable, independent release approval, target-platform tests, and a
security review of the final artifact and cryptographic client.

## Repository placement

Copy this directory to `<TBM app root>/desktop`. Keep its package and lockfile
separate from the web/server package so Electron and release tooling cannot enter
the Cloud Run or frontend dependency graph. The app root must contain:

- `app/secure-tbm-app.tsx`, with a default React component export
- `app/globals.css`
- `lib/vault/api.ts`, which selects the desktop bridge when available

The desktop entry imports those files through the app-root `@` alias. It does
not copy or fetch a deployed frontend.

## Local verification

Install the app-root dependencies first, then install this directory's release
tooling. Electron's binary is downloaded only by the normal desktop `npm ci`;
the checked-in lockfile can be generated or reviewed without running package
scripts.

```sh
npm ci
npm ci --prefix desktop
TBM_API_ORIGIN=https://api.example.com \
TBM_APP_ORIGIN=https://app.example.com \
npm run verify --prefix desktop
```

When reviewing this scaffold before integration, point it at a checkout:

```sh
TBM_APP_ROOT=/absolute/path/to/tbm-app \
TBM_API_ORIGIN=https://api.example.com \
TBM_APP_ORIGIN=https://app.example.com \
npm run build --prefix /tmp/tbm-installed-client
```

`TBM_API_ORIGIN` and `TBM_APP_ORIGIN` must be bare HTTPS origins on the default
port. Vite embeds them in the main-process bundle. Changing either requires a
new reviewed, signed client release.

`npm run pack:unsigned` creates a local, unsigned directory build for developer
inspection. It is not a distributable release. `release:mac` and `release:win`
fail before building unless external signing credentials are present. Neither
script publishes artifacts or contains an updater.

See [docs/SECURITY.md](docs/SECURITY.md),
[docs/INTEGRATION.md](docs/INTEGRATION.md), and
[docs/RELEASE.md](docs/RELEASE.md) before integration.
