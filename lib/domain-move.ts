import type { VaultStatus } from './vault/repository';

// tbm.example becomes the landing page and the app moves to app.tbm.example. Cookies,
// IndexedDB and the service worker are kept per address, so records that never
// reached the server stay behind on the old address. The old address therefore
// asks people to finish syncing before they move.
const MOVED_APP_HOSTS: Readonly<Record<string, string>> = {
  'tbm.example': 'https://app.tbm.example',
};

/** The new app origin when this host is a retired app address, else null. */
export function movedAppOrigin(hostname: string): string | null {
  return MOVED_APP_HOSTS[hostname.toLowerCase()] ?? null;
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
