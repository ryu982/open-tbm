import { parseBuildOrigin } from '../src/main/guards.mjs';

function requireBuildOrigins() {
  parseBuildOrigin(process.env.TBM_API_ORIGIN, 'TBM_API_ORIGIN');
  parseBuildOrigin(process.env.TBM_APP_ORIGIN, 'TBM_APP_ORIGIN');
}

function hasEvery(...names) {
  return names.every((name) => Boolean(process.env[name]));
}

function requireMacCredentials() {
  const hasSigningIdentity =
    hasEvery('CSC_LINK', 'CSC_KEY_PASSWORD') || Boolean(process.env.CSC_NAME);
  const hasNotarizationIdentity =
    hasEvery('APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER') ||
    hasEvery(
      'APPLE_ID',
      'APPLE_APP_SPECIFIC_PASSWORD',
      'APPLE_TEAM_ID',
    ) ||
    hasEvery('APPLE_KEYCHAIN', 'APPLE_KEYCHAIN_PROFILE', 'APPLE_TEAM_ID');

  if (!hasSigningIdentity || !hasNotarizationIdentity) {
    throw new Error(
      'A production macOS release requires an external Developer ID signing identity and notarization credentials.',
    );
  }
}

function requireWindowsCredentials() {
  const hasSigningIdentity =
    hasEvery('WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD') ||
    hasEvery('CSC_LINK', 'CSC_KEY_PASSWORD');
  if (!hasSigningIdentity) {
    throw new Error(
      'A production Windows release requires an external code-signing certificate.',
    );
  }
}

try {
  requireBuildOrigins();
  const target = process.argv[2];
  if (target === 'mac') requireMacCredentials();
  else if (target === 'win') requireWindowsCredentials();
  else throw new Error('Release target must be mac or win.');
} catch (error) {
  const message = error instanceof Error ? error.message : 'Release gate failed.';
  console.error(message);
  process.exitCode = 1;
}
