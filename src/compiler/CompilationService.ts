/**
 * CompilationService — top-level orchestrator for in-browser LaTeX compilation (#35).
 *
 * Manages the Web Worker lifecycle (the engine itself is started by the worker),
 * content-hash-based skip logic for recompilation, and idle timeout for
 * resource management.
 *
 * @module CompilationService
 */

import type {
  CompilationServiceConfig,
  CompileRequest,
  EngineState,
  WorkerInMessage,
  WorkerOutMessage,
  WorkerCompileResult,
  CompilationService as ICompilationService,
} from './types';
import type { CompileResult } from '../api/types';
import { useAppStore } from '../store/useAppStore';
import type { EngineReply } from './texEngine';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Where this install serves the TeX engine and its TeX tree (#35).
 * Relative to the page, so a deployment under a sub-path keeps working, and
 * never a third-party host: a self-hosted Papyr contacts only itself.
 */
const TEX_TREE_PATH = 'texlive/';

// ---------------------------------------------------------------------------
// Default Configuration
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG: CompilationServiceConfig = {
  // The compile worker gives up on a runaway document after 120 s and says
  // why; this is the backstop for a worker that stopped answering at all.
  compilationTimeout: 150_000,
  idleTimeout: 300_000,
  maxInitRetries: 3,
  // Counted from the last progress message, not from the start: the first
  // start downloads the engine and the LaTeX format, which takes as long as
  // the connection needs and says so while it does (#35).
  initTimeout: 30_000,
};

// ---------------------------------------------------------------------------
// Content Hash Utility
// ---------------------------------------------------------------------------

/**
 * Compute a SHA-256 hex hash of all project files + dirty buffers
 * concatenated together. Used for change detection to skip recompilation.
 */
export async function computeContentHash(request: CompileRequest): Promise<string> {
  const encoder = new TextEncoder();
  const parts = [encoder.encode(request.rootFile)];

  // Sort keys for deterministic hashing
  const sortedFiles = [...request.files.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [path, content] of sortedFiles) {
    parts.push(encoder.encode(path));
    if (typeof content === 'string') {
      parts.push(encoder.encode(content));
    } else {
      parts.push(content);
    }
  }

  // Include dirty buffers (sorted)
  const sortedDirty = [...request.dirtyBuffers.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [path, content] of sortedDirty) {
    parts.push(encoder.encode(`dirty:${path}`));
    parts.push(encoder.encode(content));
  }

  // Concatenate all parts
  const totalLength = parts.reduce((sum, p) => sum + p.length, 0);
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.length;
  }

  const hashBuffer = await crypto.subtle.digest('SHA-256', combined);
  const hashArray = new Uint8Array(hashBuffer);
  return Array.from(hashArray)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// ---------------------------------------------------------------------------
// CompilationService Implementation
// ---------------------------------------------------------------------------

export class CompilationServiceImpl implements ICompilationService {
  private _state: EngineState = 'unloaded';
  private config: CompilationServiceConfig;
  private worker: Worker | null = null;
  private engine: { worker: Worker; port: MessagePort } | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private currentBlobUrl: string | null = null;
  private lastContentHash: string | null = null;
  private lastProjectId: string | null = null;
  private lastError: string | null = null;

  constructor(config: Partial<CompilationServiceConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  get state(): EngineState {
    return this._state;
  }

  /**
   * Initialize the TeX engine inside a Web Worker.
   * Retries up to `maxInitRetries` times with a per-attempt timeout of `initTimeout`.
   */
  async initialize(): Promise<void> {
    if (this._state === 'ready') return;

    this.setState('loading');
    this.setError(null);

    let lastError: string | null = null;

    for (let attempt = 1; attempt <= this.config.maxInitRetries; attempt++) {
      try {
        await this.attemptInit();
        // Success
        this.setState('ready');
        this.resetIdleTimer();
        return;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);

        // If we have more retries, terminate the worker and try again
        if (attempt < this.config.maxInitRetries) {
          this.terminateWorker();
        }
      }
    }

    // All retries exhausted
    this.setState('error');
    this.setError(lastError ?? 'Engine initialization failed after maximum retries');
  }

  /**
   * Compile a LaTeX project. If content hash is unchanged since last
   * successful compile, returns the existing result immediately.
   */
  async compile(request: CompileRequest): Promise<CompileResult> {
    // Engine must be ready
    if (this._state === 'error' || this._state === 'unloaded') {
      // Try to re-initialize
      await this.initialize();
    }

    if (this._state === 'loading') {
      return {
        errors: [{ line: 0, message: 'Compiler engine is still loading. Please wait.', type: 'warning' }],
        pdfPath: null,
      };
    }

    if (this._state !== 'ready') {
      return {
        // Say why: "not ready" after a failed start sends people looking
        // for a retry that will not help, when the server may simply not
        // provide the TeX files (#35).
        errors: [{ line: 0, message: this.lastError ?? 'Compiler engine is not ready.', type: 'error' }],
        pdfPath: null,
      };
    }

    // Check content hash for skip-recompilation optimization
    const contentHash = await computeContentHash(request);
    const store = useAppStore.getState();

    if (
      contentHash === this.lastContentHash &&
      request.projectId === this.lastProjectId &&
      this.currentBlobUrl !== null &&
      store.compiledPdfBlobUrl === this.currentBlobUrl
    ) {
      // Content unchanged — return existing result
      return {
        errors: [],
        pdfPath: store.compiledPdfBlobUrl,
      };
    }

    // Proceed with compilation
    this.setState('compiling');
    this.clearIdleTimer();

    try {
      const result = await this.sendCompileRequest(request);

      // Process result
      let blobUrl: string | null = null;
      if (result.pdf && result.pdf.byteLength > 0) {
        // Revoke previous blob URL
        this.revokeBlobUrl();

        // Create new blob URL
        const blob = new Blob([result.pdf], { type: 'application/pdf' });
        blobUrl = URL.createObjectURL(blob);
        this.currentBlobUrl = blobUrl;

        // Update store
        store.setCompiledPdf(blobUrl, request.projectId, contentHash);
        store.setCompiledSynctex?.(result.synctex ?? null, request.projectId);
        this.lastContentHash = contentHash;
        this.lastProjectId = request.projectId;
      }

      // Store the raw log output for the log panel
      store.setRawCompileLog(result.log || '');

      this.setState('ready');
      this.resetIdleTimer();
      store.setEngineProgress(null);
      store.setResolvingPackage(null);

      return {
        errors: result.errors,
        pdfPath: blobUrl,
      };
    } catch (err) {
      this.setState('ready');
      this.resetIdleTimer();
      store.setEngineProgress(null);
      store.setResolvingPackage(null);

      const message = err instanceof Error ? err.message : String(err);
      return {
        errors: [{ line: 0, message, type: 'error' }],
        pdfPath: null,
      };
    }
  }

  /**
   * Discard all cached auxiliary files for a project and run a fresh
   * compilation from scratch.
   */
  async cleanCompile(projectId: string): Promise<void> {
    if (!this.worker) {
      return;
    }

    // Send clean message to worker
    const cleanMsg: WorkerInMessage = { type: 'clean', projectId };
    this.worker.postMessage(cleanMsg);

    // Reset content hash so next compile won't skip
    if (this.lastProjectId === projectId) {
      this.lastContentHash = null;
    }
  }

  /**
   * Terminate the Worker and release all resources.
   */
  dispose(): void {
    this.clearIdleTimer();
    this.terminateWorker();
    this.revokeBlobUrl();
    this._state = 'unloaded';
    this.lastContentHash = null;
    this.lastProjectId = null;

    useAppStore.getState().setEngineState('unloaded');
    useAppStore.getState().setResolvingPackage(null);
  }

  // -------------------------------------------------------------------------
  // Private: Worker Management
  // -------------------------------------------------------------------------

  /**
   * Create a new Worker instance pointing to the compilation worker module.
   */
  private createWorker(): Worker {
    const worker = new Worker(
      new URL('./compilation.worker.ts', import.meta.url),
      { type: 'module' }
    );

    // Handle worker error events
    worker.onerror = (event) => {
      this.setState('error');
      this.setError(event.message || 'Worker encountered an unexpected error');
    };

    worker.onmessageerror = () => {
      this.setState('error');
      this.setError('Worker message deserialization failed');
    };

    worker.addEventListener('message', (event: MessageEvent<WorkerOutMessage>) => {
      if (this.worker !== worker) return;
      if (event.data.type === 'engine:start') this.startEngine(event.data.port);
      if (event.data.type === 'engine:stop') this.stopEngine();
    });
    return worker;
  }

  private startEngine(port: MessagePort): void {
    this.stopEngine();
    const fail = (error: string) => {
      port.postMessage({ result: 'failed', cmd: 'engine:error', error } satisfies EngineReply);
      this.stopEngine();
    };
    try {
      // Load the engine from the window so WebView2 routes its asset requests.
      const treeUrl = new URL(TEX_TREE_PATH, document.baseURI);
      const worker = new Worker(new URL('engine/swiftlatexpdftex.js', treeUrl));
      this.engine = { worker, port };
      worker.onmessage = (event: MessageEvent<EngineReply>) => {
        const pdf = event.data.pdf;
        port.postMessage(event.data, pdf instanceof ArrayBuffer ? [pdf] : []);
      };
      worker.onerror = event => {
        event.preventDefault();
        fail(event.message || 'Its script or WebAssembly could not be loaded.');
      };
      port.onmessage = event => worker.postMessage(event.data);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
      port.close();
    }
  }

  private stopEngine(): void {
    this.engine?.worker.terminate();
    this.engine?.port.close();
    this.engine = null;
  }

  /**
   * Terminate the current worker and null out the reference.
   */
  private terminateWorker(): void {
    this.stopEngine();
    if (this.worker) {
      try {
        const msg: WorkerInMessage = { type: 'terminate' };
        this.worker.postMessage(msg);
      } catch {
        // Worker may already be dead
      }
      this.worker.terminate();
      this.worker = null;
    }
  }

  // -------------------------------------------------------------------------
  // Private: Initialization
  // -------------------------------------------------------------------------

  /**
   * Attempt a single initialization of the engine. The worker checks this
   * server's TeX files, starts the engine and loads the LaTeX format, and
   * reports each step; the timeout restarts on every report.
   */
  private async attemptInit(): Promise<void> {
    if (!this.worker) {
      this.worker = this.createWorker();
    }

    const treeUrl = new URL(TEX_TREE_PATH, document.baseURI).href;

    return new Promise<void>((resolve, reject) => {
      let timeoutId: ReturnType<typeof setTimeout>;
      const arm = () => {
        clearTimeout(timeoutId);
        timeoutId = setTimeout(() => {
          this.worker?.removeEventListener('message', handler);
          reject(new Error(`Engine initialization timed out after ${this.config.initTimeout}ms`));
        }, this.config.initTimeout);
      };

      const handler = (event: MessageEvent<WorkerOutMessage>) => {
        const msg = event.data;

        if (msg.type === 'init:ready') {
          clearTimeout(timeoutId);
          this.worker!.removeEventListener('message', handler);
          useAppStore.getState().setEngineProgress(null);
          resolve();
        } else if (msg.type === 'init:error') {
          clearTimeout(timeoutId);
          this.worker!.removeEventListener('message', handler);
          useAppStore.getState().setEngineProgress(null);
          reject(new Error(msg.error));
        } else if (msg.type === 'init:progress') {
          arm();
          useAppStore.getState().setEngineProgress(msg.stage);
        }
      };

      this.worker!.addEventListener('message', handler);
      arm();

      const initMsg: WorkerInMessage = { type: 'init', treeUrl };
      this.worker!.postMessage(initMsg);
    });
  }

  // -------------------------------------------------------------------------
  // Private: Compilation
  // -------------------------------------------------------------------------

  /**
   * Send a compile request to the Worker and await the result.
   */
  private sendCompileRequest(request: CompileRequest): Promise<WorkerCompileResult> {
    return new Promise<WorkerCompileResult>((resolve, reject) => {
      if (!this.worker) {
        reject(new Error('Worker not initialized'));
        return;
      }

      const timeoutId = setTimeout(() => {
        reject(new Error(`Compilation timed out after ${this.config.compilationTimeout}ms`));
      }, this.config.compilationTimeout);

      const handler = (event: MessageEvent<WorkerOutMessage>) => {
        const msg = event.data;

        switch (msg.type) {
          case 'compile:done':
            clearTimeout(timeoutId);
            this.worker!.removeEventListener('message', handler);
            resolve(msg.result);
            break;

          case 'compile:error':
            clearTimeout(timeoutId);
            this.worker!.removeEventListener('message', handler);
            reject(new Error(msg.error));
            break;

          case 'compile:progress':
            useAppStore.getState().setEngineProgress(msg.message);
            break;

          case 'package:resolving':
            // Update store with package being resolved
            useAppStore.getState().setResolvingPackage(msg.filename);
            break;
        }
      };

      this.worker.addEventListener('message', handler);

      // Serialize the request for postMessage (Maps need conversion)
      const serializedRequest = this.serializeCompileRequest(request);
      const compileMsg: WorkerInMessage = { type: 'compile', request: serializedRequest };
      this.worker.postMessage(compileMsg);
    });
  }

  /**
   * Serialize a CompileRequest for Worker postMessage transport.
   * Maps are not structured-clone-friendly, so we convert to plain objects
   * and reconstruct on the Worker side.
   */
  private serializeCompileRequest(request: CompileRequest): CompileRequest {
    // postMessage handles Maps in modern browsers via structured clone,
    // but for maximum compatibility we pass the request as-is.
    // The worker reconstructs the Maps if needed.
    return request;
  }

  // -------------------------------------------------------------------------
  // Private: Blob URL Management
  // -------------------------------------------------------------------------

  /**
   * Revoke the current blob URL if one exists.
   */
  private revokeBlobUrl(): void {
    if (this.currentBlobUrl) {
      URL.revokeObjectURL(this.currentBlobUrl);
      this.currentBlobUrl = null;
    }
  }

  // -------------------------------------------------------------------------
  // Private: Idle Timeout
  // -------------------------------------------------------------------------

  /**
   * Reset the idle timer. After `idleTimeout` ms of inactivity,
   * the Worker is terminated to free memory.
   */
  private resetIdleTimer(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.handleIdleTimeout();
    }, this.config.idleTimeout);
  }

  /**
   * Clear the idle timer.
   */
  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /**
   * Handle idle timeout: terminate the Worker and set state to 'unloaded'.
   * Next compile will re-initialize transparently.
   */
  private handleIdleTimeout(): void {
    this.terminateWorker();
    this._state = 'unloaded';
    useAppStore.getState().setEngineState('unloaded');
    useAppStore.getState().setResolvingPackage(null);
  }

  // -------------------------------------------------------------------------
  // Private: State Management
  // -------------------------------------------------------------------------

  /**
   * Update engine state and sync with Zustand store.
   */
  private setState(state: EngineState): void {
    this._state = state;
    useAppStore.getState().setEngineState(state);
  }

  /**
   * Set engine error and sync with Zustand store.
   */
  private setError(error: string | null): void {
    this.lastError = error;
    useAppStore.getState().setEngineError(error);
  }
}

// ---------------------------------------------------------------------------
// Singleton Factory
// ---------------------------------------------------------------------------

let instance: CompilationServiceImpl | null = null;

/**
 * Get the singleton CompilationService instance.
 * Creates it on first call with default configuration.
 */
export function getCompilationService(config?: Partial<CompilationServiceConfig>): CompilationServiceImpl {
  if (!instance) {
    instance = new CompilationServiceImpl(config);
  }
  return instance;
}

/**
 * Reset the singleton instance (useful for testing).
 */
export function resetCompilationService(): void {
  if (instance) {
    instance.dispose();
    instance = null;
  }
}
