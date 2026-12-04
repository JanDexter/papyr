import { defineConfig } from "vite";
import { fileURLToPath, URL } from "node:url";
import react from "@vitejs/plugin-react";
import wasm from "vite-plugin-wasm";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(async () => ({
  // papyr-core is compiled to WebAssembly by wasm-pack into src/wasm.
  // vite-plugin-wasm resolves the .wasm import that wasm-pack emits;
  // top-level-await covers browsers without native support for it, which
  // the generated glue relies on.
  plugins: [wasm(), react()],

  // Vite gives Web Workers their own plugin pipeline, so the wasm plugin
  // has to be registered again here. Without it the worker build fails on
  // the .wasm import that compilation.worker.ts pulls in through
  // papyr-core.
  worker: {
    format: "es",
    plugins: () => [wasm()],
  },

  resolve: {
    alias: {
      // One specifier, two builds. The browser gets wasm-pack's bundler
      // target; vitest.config.ts overrides this to the nodejs target,
      // because vite-plugin-wasm cannot resolve its helper under Node.
      "papyr-core": fileURLToPath(new URL("./src/wasm/papyr_core.js", import.meta.url)),
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    // vite-plugin-wasm turns the synchronous .wasm import wasm-pack emits
    // into an async init, which needs top-level await. That is ES2022, and
    // is supported natively by every browser this ships to and by both
    // Tauri webviews - so the transform plugin is unnecessary, and it
    // happens to crash on this bundle anyway.
    target: "es2022",
    rollupOptions: {
      output: {
        manualChunks: {
          codemirror: [
            'codemirror',
            '@codemirror/view',
            '@codemirror/state',
            '@codemirror/commands',
            '@codemirror/language',
            '@codemirror/autocomplete',
            '@codemirror/search',
            '@codemirror/lint',
            '@codemirror/legacy-modes/mode/stex',
            '@codemirror/theme-one-dark',
          ],
          pdfjs: ['pdfjs-dist'],
          katex: ['katex'],
          yjs: ['yjs', 'y-codemirror.next', 'y-protocols/awareness'],
        },
      },
    },
  },
}));
