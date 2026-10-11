import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/postcss';
import react from '@vitejs/plugin-react';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';

const clientRoot = path.dirname(fileURLToPath(import.meta.url));
const requestedAppRoot = process.env.TBM_APP_ROOT
  ? path.resolve(process.env.TBM_APP_ROOT)
  : path.resolve(clientRoot, '..');
const appRoot = existsSync(requestedAppRoot)
  ? realpathSync(requestedAppRoot)
  : requestedAppRoot;

for (const requiredFile of [
  'app/secure-tbm-app.tsx',
  'app/globals.css',
  'lib/vault/api.ts',
]) {
  if (!existsSync(path.join(appRoot, requiredFile))) {
    throw new Error(
      `Desktop renderer requires ${path.join(appRoot, requiredFile)}. ` +
        'Copy this package to <app-root>/desktop or set TBM_APP_ROOT to the app checkout.',
    );
  }
}

export default defineConfig({
  root: path.join(clientRoot, 'renderer'),
  base: './',
  publicDir: false,
  plugins: [react()],
  css: {
    postcss: {
      // Tailwind v4 otherwise scans from the desktop package working directory.
      // Point it at the application root so classes used by the imported TBM
      // component tree are included in the packaged renderer CSS.
      plugins: [tailwindcss({ base: appRoot })],
    },
  },
  resolve: {
    alias: {
      '@': appRoot,
      react: path.join(appRoot, 'node_modules/react'),
      'react-dom': path.join(appRoot, 'node_modules/react-dom'),
    },
    dedupe: ['react', 'react-dom'],
  },
  build: {
    outDir: path.join(clientRoot, 'dist/renderer'),
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
  },
});
