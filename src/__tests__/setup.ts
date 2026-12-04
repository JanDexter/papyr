import '@testing-library/jest-dom';

// Simulate Tauri environment so tests that mock @tauri-apps/api/core
// will receive the tauriApi implementation (which delegates to invoke).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).__TAURI_INTERNALS__ = {};

// Node 22+ ships its own global `localStorage`/`sessionStorage` accessors.
// Without `--localstorage-file` the localStorage one yields `undefined`, and
// vitest's jsdom environment leaves an existing global alone rather than
// replacing it with jsdom's. zustand's `persist` middleware then failed with
// "Cannot read properties of undefined (reading 'setItem')" in every suite
// that imports the store (#85). Install a working Storage explicitly so the
// suite does not depend on the Node version: jsdom's own when the
// environment exposes it, an in-memory one otherwise.
function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: (key: string) => (data.has(key) ? data.get(key)! : null),
    key: (index: number) => Array.from(data.keys())[index] ?? null,
    removeItem: (key: string) => { data.delete(key); },
    setItem: (key: string, value: string) => { data.set(key, String(value)); },
  };
}

function isUsableStorage(value: unknown): value is Storage {
  try {
    const s = value as Storage | undefined;
    if (!s || typeof s.setItem !== 'function') return false;
    s.setItem('__papyr_probe__', '1');
    s.removeItem('__papyr_probe__');
    return true;
  } catch {
    return false;
  }
}

for (const name of ['localStorage', 'sessionStorage'] as const) {
  let current: unknown;
  try {
    current = (globalThis as Record<string, unknown>)[name];
  } catch {
    current = undefined;
  }
  if (isUsableStorage(current)) continue;

  let replacement: Storage;
  try {
    // vitest exposes the JSDOM instance behind the environment as `jsdom`.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fromJsdom = (globalThis as any).jsdom?.window?.[name];
    replacement = isUsableStorage(fromJsdom) ? fromJsdom : memoryStorage();
  } catch {
    replacement = memoryStorage();
  }
  Object.defineProperty(globalThis, name, {
    value: replacement,
    configurable: true,
    writable: true,
    enumerable: true,
  });
}

// pdfjs-dist 6 (taken for GHSA-hq66-cqwq-w95j, #101) calls
// Promise.withResolvers even in its legacy build, and declares Node >=22.13.
// CI runs the unit tests on Node 20, which lacks it; every browser and
// WebView the app targets has it. Polyfill it for the tests only.
if (typeof (Promise as { withResolvers?: unknown }).withResolvers !== 'function') {
  Object.defineProperty(Promise, 'withResolvers', {
    configurable: true,
    writable: true,
    value<T>() {
      let resolve!: (value: T | PromiseLike<T>) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    },
  });
}
