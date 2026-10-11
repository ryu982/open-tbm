# Desktop release process

## Dependency and artifact inputs

The desktop package pins Electron 44.2.0, `@electron/fuses` 2.1.3, and
electron-builder 26.15.3. Vite 8.2.2 and the React plugin 6.1.1 are isolated
from the web package and include the fixes for advisories affecting Vite through
8.0.15. TypeScript, Tailwind tooling, and Node types remain pinned to compatible
versions. Review each lockfile update and the corresponding
Electron security/breaking-change notes before changing versions.

Primary references:

- https://www.electronjs.org/docs/latest/tutorial/security
- https://www.electronjs.org/docs/latest/api/protocol
- https://www.electronjs.org/docs/latest/tutorial/fuses
- https://www.electron.build/docs/features/code-signing/
- https://www.electron.build/docs/features/code-signing/notarization/

The package lock fixes the transitive graph. A release job should use `npm ci`,
retain the lockfile integrity fields, run an approved vulnerability/license
review, and build from an immutable source commit. Store the generated installer
hash and signing/notarization evidence beside the release record.

Run the web application's lint/typecheck from the app root and `npm run verify
--prefix desktop` with `TBM_API_ORIGIN` and `TBM_APP_ORIGIN` set. The latter runs
desktop guard tests, the desktop TypeScript check, both builder-config checks,
and both Vite builds. Packaging scripts run this same verification before
electron-builder.

## Unsigned development output

`npm run pack:unsigned` disables macOS identity selection, hardened runtime, and
notarization through `electron-builder.dev.yml`. It exists only to inspect and
exercise a local directory bundle. Label it `UNSIGNED DEVELOPMENT BUILD`, keep
it out of user distribution, and never use its behavior as evidence that the
production signature or Gatekeeper flow works.

## Production output

`npm run release:mac` requires an external signing identity plus external Apple
notarization credentials. `npm run release:win` requires an external Windows
code-signing certificate. The release gate checks presence without printing any
credential. electron-builder reads credentials from the environment; no
certificate, password, API key, proxy secret, or token belongs in Git or the
app bundle.

The ordinary web/API deployer should not have access to the desktop signing
environment. Use a protected release environment with independent reviewers.
The review should bind all of these values in one approval record:

- exact source commit and clean tree
- root and desktop lockfile digests
- `TBM_API_ORIGIN` and `TBM_APP_ORIGIN`
- Electron/fuse/builder versions
- target OS and architectures
- installer SHA-256 digests
- signer identity, notarization result, and verification output

The build scripts pass `--publish never`. There is no auto-updater. Moving a
verified artifact to a download channel is a separate approved action. A later
updater design must verify signed metadata, artifact signatures/digests,
rollback policy, and a release authority separate from web deployment before it
is added.

## Inert CI example

`docs/desktop-release.example.yml` is deliberately outside `.github/workflows`
and therefore does not activate CI. Before enabling it, replace action tags with
reviewed immutable commit SHAs, create a protected `desktop-release` environment,
and configure its variables and secrets. The example builds and uploads an
internal artifact; it does not create or publish a public release.
