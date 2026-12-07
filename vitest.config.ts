import { defineConfig, mergeConfig } from 'vitest/config';
import { fileURLToPath, URL } from 'node:url';
import viteConfig from './vite.config';

export default mergeConfig(
  // vite.config exports an async function — resolve it
  await (typeof viteConfig === 'function' ? viteConfig() : viteConfig),
  defineConfig({
    resolve: {
      alias: {
        // vite-plugin-wasm injects a helper module that Node cannot
        // resolve, so tests use wasm-pack's nodejs target instead. Same
        // crate, same code - only the glue differs.
        'papyr-core': fileURLToPath(new URL('./src/wasm-node/papyr_core.js', import.meta.url)),
      },
    },
    test: {
      globals: true,
      environment: 'jsdom',
      setupFiles: ['./src/__tests__/setup.ts'],
      exclude: ['**/node_modules/**', '**/dist/**'],
    },
  }),
);
