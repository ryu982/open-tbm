'use strict';

const path = require('node:path');
const { DebugLogger } = require('builder-util');
const {
  getConfig,
  validateConfiguration,
} = require('app-builder-lib/out/util/config/config.js');

async function validate(configFile) {
  const projectDir = path.resolve(__dirname, '..');
  const configuration = await getConfig(projectDir, configFile, null);
  await validateConfiguration(configuration, new DebugLogger(false));
}

Promise.all([
  validate('electron-builder.yml'),
  validate('electron-builder.dev.yml'),
]).catch((error) => {
  console.error(error instanceof Error ? error.message : 'Builder configuration is invalid.');
  process.exitCode = 1;
});
