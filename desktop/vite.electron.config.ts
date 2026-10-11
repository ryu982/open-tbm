import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { defineConfig } from 'vite';

const clientRoot = path.dirname(fileURLToPath(import.meta.url));

function requiredBuildValue(name: 'TBM_API_ORIGIN' | 'TBM_APP_ORIGIN'): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required when building the installed client.`);
  }
  const parsed = new URL(value);
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(`${name} must be a bare HTTPS origin with the default port.`);
  }
  return parsed.origin;
}

const apiOrigin = requiredBuildValue('TBM_API_ORIGIN');
const appOrigin = requiredBuildValue('TBM_APP_ORIGIN');

export default defineConfig({
  define: {
    __TBM_API_ORIGIN__: JSON.stringify(apiOrigin),
    __TBM_APP_ORIGIN__: JSON.stringify(appOrigin),
  },
  build: {
    outDir: path.join(clientRoot, 'dist/main'),
    emptyOutDir: true,
    sourcemap: false,
    minify: false,
    target: 'node22',
    lib: {
      entry: {
        main: path.join(clientRoot, 'src/main/main.ts'),
        preload: path.join(clientRoot, 'src/preload/preload.ts'),
      },
      formats: ['cjs'],
    },
    rollupOptions: {
      external: ['electron', /^node:/],
      output: {
        entryFileNames: '[name].cjs',
      },
    },
  },
});
