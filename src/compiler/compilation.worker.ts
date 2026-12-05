/**
 * Compilation Web Worker: starts the TeX engine and runs compiles for the
 * main thread (#35).
 *
 * The engine is SwiftLaTeX's pdfTeX, which this install serves itself from
 * /texlive/ (see scripts/fetch-texlive.mjs and docs/browser-latex.md). It
 * is an Emscripten classic-worker script that downloads TeX files with
 * synchronous requests, so it runs in a nested Worker of its own; this
 * module worker keeps the main thread's protocol, the offline package cache
 * and the log parser, and leaves the compile sequence to texEngine.ts.
 *
 * Communication protocol: `WorkerInMessage` in, `WorkerOutMessage` out.
 *
 * @module compilation.worker
 */

import { PackageResolverImpl } from './PackageResolver';
import { compileWithEngine, type EngineChannel, type EngineReply } from './texEngine';
import type { CompileRequest, WorkerInMessage, WorkerOutMessage } from './types';

/** What fetch-texlive.mjs writes to <tree>/manifest.json. */
interface TreeManifest {
  version: string;
  texlive: string;
  format: string;
  formatBytes: number;
  engineBytes: number;
  files: number;
}

/**
 * The log parser lives in papyr-core's WebAssembly, whose glue awaits the
 * module at the top level. Imported statically, that await delays this
 * module's evaluation, and a module worker drops a message that arrives
 * before `self.onmessage` is assigned: the page posts `init` right after
 * creating the worker, so whether the engine ever started depended on a
 * race against the .wasm download (#35). Loaded on demand instead, so the
 * handler is installed synchronously.
 */
const loadParseLog = () => import('../core').then((m) => m.parseLog);

/** A compile that takes longer than this is stopped and the engine restarted. */
const COMPILATION_TIMEOUT = 120_000;

let treeUrl: string | null = null;
let channel: WorkerChannel | null = null;
let resolver: PackageResolverImpl | null = null;
/** The project whose files are in the engine's working directory. */
let lastProjectId: string | null = null;
const cleanNext = new Set<string>();

function send(message: WorkerOutMessage): void {
  self.postMessage(message);
}

const mb = (n: number) => `${(n / 2 ** 20).toFixed(1)} MB`;

// ---------------------------------------------------------------------------
// The engine worker
// ---------------------------------------------------------------------------

/** Upstream commands that post no reply. */
const SILENT = new Set(['settexliveurl', 'setmainfile']);

/**
 * Request/reply over the engine worker, one call at a time: the engine has a
 * single working directory and answers in order.
 */
class WorkerChannel implements EngineChannel {
  private chain: Promise<unknown> = Promise.resolve();
  private pending: { resolve: (r: EngineReply) => void; reject: (e: Error) => void } | null = null;
  dead = false;

  constructor(readonly worker: Worker, onFetching: (name: string) => void) {
    worker.onmessage = (ev: MessageEvent<EngineReply>) => {
      const data = ev.data;
      if (data?.result === 'progress') {
        if (data.name) onFetching(data.name);
        return;
      }
      const p = this.pending;
      this.pending = null;
      p?.resolve(data);
    };
    worker.onerror = (ev) => {
      ev.preventDefault?.();
      this.fail(new Error(`The TeX engine stopped: ${ev.message || 'unknown error'}`));
    };
  }

  private fail(err: Error) {
    this.dead = true;
    const p = this.pending;
    this.pending = null;
    p?.reject(err);
  }

  call(msg: Record<string, unknown>, transfer: Transferable[] = []): Promise<EngineReply> {
    const run = () => new Promise<EngineReply>((resolve, reject) => {
      if (this.dead) { reject(new Error('The TeX engine is not running.')); return; }
      if (SILENT.has(String(msg.cmd))) {
        this.worker.postMessage(msg, transfer);
        resolve({ result: 'ok', cmd: String(msg.cmd) });
        return;
      }
      this.pending = { resolve, reject };
      this.worker.postMessage(msg, transfer);
    });
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  terminate() {
    this.fail(new Error('The TeX engine was stopped.'));
    this.worker.terminate();
  }
}

async function loadManifest(base: string): Promise<TreeManifest> {
  const missing = 'This server does not provide the TeX engine files, so it cannot compile. '
    + 'Its administrator can add them with scripts/fetch-texlive.mjs (see docs/self-hosting.md).';
  let res: Response;
  try {
    res = await fetch(base + 'manifest.json', { cache: 'no-cache' });
  } catch {
    throw new Error('Could not reach this server for the TeX engine files.');
  }
  // A server without the tree answers with its single-page fallback (HTML
  // and a 200), so the body is checked, not just the status.
  if (!res.ok) throw new Error(missing);
  try {
    const m = await res.json() as TreeManifest;
    if (typeof m.version !== 'string' || typeof m.format !== 'string' || !/^[A-Za-z0-9._-]+$/.test(m.format)) {
      throw new Error('bad manifest');
    }
    return m;
  } catch {
    throw new Error(missing);
  }
}

function startEngine(base: string): Promise<WorkerChannel> {
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(base + 'engine/swiftlatexpdftex.js');
    } catch (e) {
      reject(new Error(`The TeX engine could not be started: ${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    // The engine announces itself with {result:'ok'} once its WebAssembly
    // module is compiled and its runtime is up.
    worker.onmessage = (ev: MessageEvent<EngineReply>) => {
      if (ev.data?.result === 'ok') {
        resolve(new WorkerChannel(worker, (name) => send({ type: 'package:resolving', filename: name })));
      } else {
        worker.terminate();
        reject(new Error('The TeX engine failed to load.'));
      }
    };
    worker.onerror = (ev) => {
      ev.preventDefault?.();
      worker.terminate();
      reject(new Error(`The TeX engine failed to load: ${ev.message || 'its script or WebAssembly could not be loaded'}`));
    };
  });
}

/**
 * Files from earlier sessions, from IndexedDB, plus the format if it is not
 * among them. Without IndexedDB (a private window, say) everything is
 * fetched again each session, which costs time but not correctness.
 */
async function filesToPreload(m: TreeManifest): Promise<Array<{ name: string; data: Uint8Array }>> {
  let cached: Array<{ name: string; data: Uint8Array }> = [];
  try {
    cached = (await resolver!.listCached(m.version)).map((e) => ({ name: e.path, data: e.data }));
  } catch {
    cached = [];
  }
  if (!cached.some((f) => f.name === m.format)) {
    send({ type: 'init:progress', stage: `Downloading the LaTeX format (${mb(m.formatBytes)}, once)…` });
    let data: Uint8Array;
    try {
      data = await resolver!.resolve(m.format);
    } catch {
      const res = await fetch(treeUrl + 'pdftex/' + m.format).catch(() => null);
      if (!res?.ok) throw new Error('The LaTeX format file could not be downloaded from this server.');
      data = new Uint8Array(await res.arrayBuffer());
    }
    cached.push({ name: m.format, data });
  }
  return cached;
}

async function ensureEngine(): Promise<WorkerChannel> {
  if (channel && !channel.dead) return channel;
  if (!treeUrl) throw new Error('Engine not initialized');
  const manifest = await loadManifest(treeUrl);
  resolver = new PackageResolverImpl({
    cdnBaseUrl: treeUrl + 'pdftex/',
    fetchTimeout: 60_000,
    maxCacheSize: 500 * 1024 * 1024,
    maxFileSize: 256 * 1024 * 1024,
  }, manifest.version);
  send({ type: 'init:progress', stage: `Starting the TeX engine (${mb(manifest.engineBytes)})…` });
  const ch = await startEngine(treeUrl);
  const preload = await filesToPreload(manifest);
  send({ type: 'init:progress', stage: 'Loading the LaTeX format…' });
  const r = await ch.call({ cmd: 'papyr:preload', files: preload });
  if (r.result !== 'ok') {
    ch.terminate();
    throw new Error(`The TeX engine could not load its files: ${r.error ?? 'unknown error'}`);
  }
  channel = ch;
  lastProjectId = null;
  return ch;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function handleInit(url: string): Promise<void> {
  try {
    channel?.terminate();
    channel = null;
    const resolved = new URL(url, self.location.href);
    if (resolved.origin !== self.location.origin) {
      throw new Error('TeX tree URL must be same-origin');
    }
    treeUrl = resolved.href;
    send({ type: 'init:progress', stage: 'Checking this server’s TeX files…' });
    await ensureEngine();
    send({ type: 'init:ready' });
  } catch (error) {
    send({ type: 'init:error', error: error instanceof Error ? error.message : String(error) });
  }
}

async function handleCompile(request: CompileRequest): Promise<void> {
  let ch: WorkerChannel;
  try {
    ch = await ensureEngine();
  } catch (error) {
    send({ type: 'compile:error', error: error instanceof Error ? error.message : String(error) });
    return;
  }
  let parseLog: Awaited<ReturnType<typeof loadParseLog>>;
  try {
    parseLog = await loadParseLog();
  } catch (error) {
    send({ type: 'compile:error', error: `The log parser could not be loaded: ${error instanceof Error ? error.message : String(error)}` });
    return;
  }
  const clean = request.cleanBuild || cleanNext.has(request.projectId) || lastProjectId !== request.projectId;
  cleanNext.delete(request.projectId);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), COMPILATION_TIMEOUT);
  });
  try {
    const result = await Promise.race([
      compileWithEngine(ch, request, {
        clean,
        parseLog,
        onProgress: (message) => send({ type: 'compile:progress', message }),
      }),
      timeout,
    ]);
    lastProjectId = request.projectId;
    // After an Emscripten abort the module cannot run again; the next
    // compile starts a fresh engine.
    if (result.crashed || ch.dead) {
      ch.terminate();
      channel = null;
    }
    // Offline cache for the next session. Best effort: a full or missing
    // IndexedDB only means those files are downloaded again.
    if (resolver) {
      for (const f of result.fetched) await resolver.store(f.name, f.data).catch(() => undefined);
    }
    send({
      type: 'compile:done',
      result: {
        pdf: result.pdf,
        log: result.log,
        errors: result.errors,
        auxFiles: result.auxFiles,
        synctex: result.synctex ?? null,
      },
    });
  } catch (error) {
    // A timed-out engine is still busy inside pdfTeX and cannot be
    // interrupted, so it is replaced.
    ch.terminate();
    channel = null;
    const message = error instanceof Error && error.message === 'timeout'
      ? `Compilation took longer than ${COMPILATION_TIMEOUT / 1000} seconds and was stopped. `
        + 'A document that never finishes (a runaway loop or recursive macro) does this.'
      : error instanceof Error ? error.message : String(error);
    send({ type: 'compile:error', error: message });
  } finally {
    clearTimeout(timer);
  }
}

function isValidWorkerMessage(message: unknown): message is WorkerInMessage {
  if (!message || typeof message !== 'object') return false;
  const msg = message as Record<string, unknown>;
  switch (msg.type) {
    case 'init': return typeof msg.treeUrl === 'string';
    case 'compile': return msg.request != null && typeof msg.request === 'object';
    case 'clean': return typeof msg.projectId === 'string';
    case 'terminate': return true;
    default: return false;
  }
}

self.onmessage = async (event: MessageEvent<WorkerInMessage>) => {
  if (event.origin && event.origin !== self.location.origin) return;
  const message = event.data;
  if (!isValidWorkerMessage(message)) {
    send({ type: 'compile:error', error: 'Invalid message received by compilation worker' });
    return;
  }
  switch (message.type) {
    case 'init':
      await handleInit(message.treeUrl);
      break;
    case 'compile':
      await handleCompile(message.request);
      break;
    case 'clean':
      cleanNext.add(message.projectId);
      break;
    case 'terminate':
      channel?.terminate();
      channel = null;
      self.close();
      break;
  }
};
