'use strict';

const path = require('node:path');
const {
  flipFuses,
  FuseVersion,
  FuseV1Options,
} = require('@electron/fuses');

function electronBinaryPath(context) {
  const product = context.packager.appInfo.productFilename;
  switch (context.electronPlatformName) {
    case 'darwin':
      return path.join(
        context.appOutDir,
        `${product}.app`,
        'Contents',
        'MacOS',
        product,
      );
    case 'win32':
      return path.join(context.appOutDir, `${product}.exe`);
    case 'linux':
      return path.join(
        context.appOutDir,
        context.packager.executableName ?? product.toLowerCase().replaceAll(' ', '-'),
      );
    default:
      throw new Error(`Unsupported Electron target: ${context.electronPlatformName}`);
  }
}

module.exports = async function hardenElectronBinary(context) {
  await flipFuses(electronBinaryPath(context), {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: context.electronPlatformName === 'darwin',
    strictlyRequireAllFuses: true,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    [FuseV1Options.LoadBrowserProcessSpecificV8Snapshot]: true,
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
    [FuseV1Options.WasmTrapHandlers]: true,
  });
};
