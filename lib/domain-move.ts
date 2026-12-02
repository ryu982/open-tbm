import type { VaultStatus } from './vault/repository';

// When the app moves to a new address, cookies, IndexedDB and the service
// worker are kept per address, so records that never reached the server stay
// behind on the old address. The old address therefore asks people to finish
// syncing before they move.
//
// The retired addresses are set when the web app is built, so a deployment's
// real addresses stay out of the source. Comma-separated
// "old-host=https://new-origin" pairs:
//   NEXT_PUBLIC_MOVED_APP_HOSTS=old.example.com=https://app.example.com
// Unset means no address is retired.

/** Reads "old-host=https://new-origin" pairs; malformed pairs are skipped. */
export function parseMovedAppHosts(
  value: string | undefined,
): ReadonlyMap<string, string> {
  const hosts = new Map<string, string>();
  for (const pair of (value ?? '').split(',')) {
    const separator = pair.indexOf('=');
    if (separator < 1) continue;
    const host = pair.slice(0, separator).trim().toLowerCase();
    const target = pair.slice(separator + 1).trim();
    // The target becomes a link, so only a bare HTTPS origin is accepted.
    if (host && URL.canParse(target)) {
      const url = new URL(target);
      if (url.protocol === 'https:' && url.origin === target)
        hosts.set(host, url.origin);
    }
  }
  return hosts;
}

const MOVED_APP_HOSTS = parseMovedAppHosts(
  process.env.NEXT_PUBLIC_MOVED_APP_HOSTS,
);

/** The new app origin when this host is a retired app address, else null. */
export function movedAppOrigin(
  hostname: string,
  hosts: ReadonlyMap<string, string> = MOVED_APP_HOSTS,
): string | null {
  return hosts.get(hostname.toLowerCase()) ?? null;
}

export type MoveReadiness =
  | 'signed-out'
  | 'offline-vault'
  | 'checking'
  | 'pending'
  | 'ready';

export function moveReadiness({
  signedIn,
  offlineVault,
  status,
}: {
  signedIn: boolean;
  offlineVault: boolean;
  status: Pick<VaultStatus, 'state' | 'pending'>;
}): MoveReadiness {
  if (!signedIn) return 'signed-out';
  // An offline vault never syncs; only a backup file carries it over.
  if (offlineVault) return 'offline-vault';
  if (
    status.pending > 0 ||
    status.state === 'error' ||
    status.state === 'conflict' ||
    status.state === 'offline'
  )
    return 'pending';
  return status.state === 'synced' ? 'ready' : 'checking';
}
