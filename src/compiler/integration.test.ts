/**
 * Integration tests for end-to-end compilation pipeline.
 *
 * Tests verify that the compiler subsystems work together correctly,
 * even without the real WASM engine binary. Each test exercises the
 * integration boundary between two or more components.
 *
 * TODO: Full end-to-end tests with the real WASM pdfTeX binary will be
 * added once the WASM binary is integrated into the build.
 *
 * Validates: Requirements 1.5, 3.2, 10.1, 10.2
 * Feature: in-browser-latex-compilation
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { VirtualFileSystemImpl } from './VirtualFileSystem';
import { parseLog } from '../core';
import { IndexedDBAuxFileCache } from './AuxFileCache';
import { PackageResolverImpl } from './PackageResolver';
import type { CompileRequest } from './types';

// ---------------------------------------------------------------------------
// Mock the Zustand store (needed by CompilationService)
// ---------------------------------------------------------------------------

const mockStoreState = {
  compiledPdfBlobUrl: null as string | null,
  compiledPdfProjectId: null as string | null,
  lastCompileContentHash: null as string | null,
  engineState: 'unloaded' as string,
  engineError: null as string | null,
  resolvingPackage: null as string | null,
  rawCompileLog: '' as string,
  setEngineState: vi.fn((state: string) => {
    mockStoreState.engineState = state;
  }),
  setEngineError: vi.fn((error: string | null) => {
    mockStoreState.engineError = error;
  }),
  setCompiledPdf: vi.fn((blobUrl: string | null, projectId: string, contentHash: string) => {
    mockStoreState.compiledPdfBlobUrl = blobUrl;
    mockStoreState.compiledPdfProjectId = projectId;
    mockStoreState.lastCompileContentHash = contentHash;
  }),
  setCompiledSynctex: vi.fn(),
  revokeCompiledPdf: vi.fn(),
  setResolvingPackage: vi.fn(),
  setEngineProgress: vi.fn(),
  setRawCompileLog: vi.fn(),
};

vi.mock('../store/useAppStore', () => ({
  useAppStore: {
    getState: () => mockStoreState,
  },
}));

// ---------------------------------------------------------------------------
// 1. VFS → LogParser Integration
// ---------------------------------------------------------------------------

describe('Integration: VFS → LogParser', () => {
  it('populates VFS with files and parses TeX log output for structured errors', () => {
    const vfs = new VirtualFileSystemImpl();

    // Populate VFS with project files
    const files = new Map<string, string | Uint8Array>([
      ['main.tex', '\\documentclass{article}\n\\begin{document}\n\\undefined\n\\end{document}'],
      ['chapter1.tex', '\\chapter{Intro}\nSome text here.'],
    ]);
    vfs.populate(files);

    // Verify VFS population
    expect(vfs.exists('main.tex')).toBe(true);
    expect(vfs.exists('chapter1.tex')).toBe(true);

    // Simulate TeX engine log output referencing errors in these files
    const logOutput = [
      'This is pdfTeX, Version 3.14159265',
      '(./main.tex',
      '! Undefined control sequence.',
      'l.3 \\undefined',
      '',
      './main.tex:3: Undefined control sequence',
      'LaTeX Warning: Reference `fig:missing\' on input line 10 undefined.',
      ')',
    ].join('\n');

    // Parse the log output
    const errors = parseLog(logOutput);

    // Verify structured error extraction
    expect(errors.length).toBeGreaterThan(0);

    // Should have at least one error entry
    const errorEntries = errors.filter((e) => e.type === 'error');
    expect(errorEntries.length).toBeGreaterThanOrEqual(1);

    // Should have at least one warning entry
    const warningEntries = errors.filter((e) => e.type === 'warning');
    expect(warningEntries.length).toBeGreaterThanOrEqual(1);

    // Errors should come before warnings in the output
    const lastErrorIndex = (() => { for (let i = errors.length - 1; i >= 0; i--) { if (errors[i].type === 'error') return i; } return -1; })();
    const firstWarningIndex = errors.findIndex((e) => e.type === 'warning');
    if (lastErrorIndex >= 0 && firstWarningIndex >= 0) {
      expect(lastErrorIndex).toBeLessThan(firstWarningIndex);
    }

    // Error should reference line 3 (where \undefined is)
    const lineError = errorEntries.find((e) => e.line === 3);
    expect(lineError).toBeDefined();
    expect(lineError!.message).toContain('Undefined control sequence');
  });

  it('handles multi-file projects with VFS listing + log parsing together', async () => {
    const vfs = new VirtualFileSystemImpl();

    // Populate with multi-file project
    const files = new Map<string, string | Uint8Array>([
      ['main.tex', '\\documentclass{article}\n\\input{chapters/intro}\n\\begin{document}\n\\end{document}'],
      ['chapters/intro.tex', '\\section{Introduction}\n\\badcommand'],
      ['figures/diagram.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47])], // PNG header
    ]);
    vfs.populate(files);

    // Verify subdirectory files accessible
    expect(vfs.exists('chapters/intro.tex')).toBe(true);
    expect(vfs.exists('figures/diagram.png')).toBe(true);

    // Read file back
    const introContent = await vfs.readFile('chapters/intro.tex');
    expect(new TextDecoder().decode(introContent)).toContain('\\badcommand');

    // Parse log that references the sub-file
    const log = '! Undefined control sequence.\nl.2 \\badcommand\n';
    const errors = parseLog(log);

    expect(errors.length).toBe(1);
    expect(errors[0].line).toBe(2);
    expect(errors[0].type).toBe('error');
  });
});

// ---------------------------------------------------------------------------
// 2. PackageResolver → IndexedDB Round-Trip
// ---------------------------------------------------------------------------

describe('Integration: PackageResolver → IndexedDB round-trip', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // Mock global fetch to simulate CDN
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('resolves a package from CDN, caches in IndexedDB, serves from cache on second resolve', async () => {
    const sampleContent = new TextEncoder().encode('\\ProvidesPackage{geometry}[2020/01/02 v5.9]');

    // First fetch returns the package content
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () => Promise.resolve(sampleContent.slice().buffer),
    });

    const resolver = new PackageResolverImpl(
      { cdnBaseUrl: 'https://texlive.net/', fetchTimeout: 5000, maxCacheSize: 500 * 1024 * 1024 },
      '1.0.0',
    );

    // First resolve — should hit CDN
    const data1 = await resolver.resolve('texmf-dist/tex/latex/geometry/geometry.sty');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // Compare byte content (IndexedDB serialization can create different buffer references)
    expect(Array.from(data1)).toEqual(Array.from(sampleContent));

    // Second resolve — should come from IndexedDB cache, no new fetch
    const data2 = await resolver.resolve('texmf-dist/tex/latex/geometry/geometry.sty');
    expect(fetchSpy).toHaveBeenCalledTimes(1); // Still only 1 fetch call
    expect(Array.from(data2)).toEqual(Array.from(sampleContent));
  });

  it('stores package in IndexedDB and reports isCached correctly', async () => {
    const content = new TextEncoder().encode('\\NeedsTeXFormat{LaTeX2e}');
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () => Promise.resolve(content.buffer),
    });

    const resolver = new PackageResolverImpl(
      { cdnBaseUrl: 'https://texlive.net/', fetchTimeout: 5000, maxCacheSize: 500 * 1024 * 1024 },
      '1.0.0',
    );

    // Before resolve, should not be cached
    const beforeCached = await resolver.isCached('texmf-dist/tex/latex/base/article.cls');
    expect(beforeCached).toBe(false);

    // Resolve triggers fetch + cache
    await resolver.resolve('texmf-dist/tex/latex/base/article.cls');

    // After resolve, should be cached
    const afterCached = await resolver.isCached('texmf-dist/tex/latex/base/article.cls');
    expect(afterCached).toBe(true);
  });

  it('invalidates a cached package so next resolve re-fetches', async () => {
    const content1 = new TextEncoder().encode('version 1');
    const content2 = new TextEncoder().encode('version 2');

    fetchSpy.mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () => Promise.resolve(content1.slice().buffer),
    });

    const resolver = new PackageResolverImpl(
      { cdnBaseUrl: 'https://texlive.net/', fetchTimeout: 5000, maxCacheSize: 500 * 1024 * 1024 },
      '1.0.0',
    );

    // Resolve and cache
    await resolver.resolve('texmf-dist/tex/latex/tools/array.sty');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Invalidate the cache entry
    await resolver.invalidate('texmf-dist/tex/latex/tools/array.sty');

    // Next resolve should re-fetch
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () => Promise.resolve(content2.slice().buffer),
    });

    const data = await resolver.resolve('texmf-dist/tex/latex/tools/array.sty');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(Array.from(data)).toEqual(Array.from(content2));
  });
});

// ---------------------------------------------------------------------------
// 3. AuxFileCache → Store/Retrieve Cycle
// ---------------------------------------------------------------------------

describe('Integration: AuxFileCache store/retrieve cycle', () => {
  it('stores aux files after compilation and retrieves them for the same project', async () => {
    const cache = new IndexedDBAuxFileCache();
    const encoder = new TextEncoder();

    // Simulate compilation output — aux files
    const auxFiles = new Map<string, Uint8Array>([
      ['main.aux', encoder.encode('\\relax\n\\citation{knuth1984}\n\\bibstyle{plain}')],
      ['main.toc', encoder.encode('\\contentsline {section}{\\numberline {1}Introduction}{1}')],
      ['main.lof', encoder.encode('\\contentsline {figure}{\\numberline {1}Diagram}{2}')],
    ]);

    // Store after first compilation
    await cache.store('project-tex-123', auxFiles);

    // Retrieve for subsequent compilation of the same project
    const retrieved = await cache.retrieve('project-tex-123');
    expect(retrieved).not.toBeNull();
    expect(retrieved!.size).toBe(3);
    expect(retrieved!.get('main.aux')).toEqual(auxFiles.get('main.aux'));
    expect(retrieved!.get('main.toc')).toEqual(auxFiles.get('main.toc'));
    expect(retrieved!.get('main.lof')).toEqual(auxFiles.get('main.lof'));
  });

  it('getAuxHash returns consistent hash for stable aux content', async () => {
    const cache = new IndexedDBAuxFileCache();
    const encoder = new TextEncoder();

    const auxContent = encoder.encode('\\relax\n\\citation{lamport1994}');
    await cache.store('my-project', new Map([['main.aux', auxContent]]));

    const hash1 = await cache.getAuxHash('my-project');
    expect(hash1).not.toBeNull();

    // Store same content again
    await cache.store('my-project', new Map([['main.aux', auxContent]]));
    const hash2 = await cache.getAuxHash('my-project');

    // Same content should produce same hash
    expect(hash2).toBe(hash1);
  });

  it('discard clears aux files allowing clean compile', async () => {
    const cache = new IndexedDBAuxFileCache();
    const encoder = new TextEncoder();

    await cache.store('clean-project', new Map([
      ['main.aux', encoder.encode('stale aux data')],
      ['main.bbl', encoder.encode('stale bbl data')],
    ]));

    // Discard for clean compile
    await cache.discard('clean-project');

    // Should get null — clean slate
    const retrieved = await cache.retrieve('clean-project');
    expect(retrieved).toBeNull();

    const hash = await cache.getAuxHash('clean-project');
    expect(hash).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4. CompilationService State Machine
// ---------------------------------------------------------------------------

describe('Integration: CompilationService state machine', () => {
  let stateTransitions: string[];

  beforeEach(() => {
    stateTransitions = [];
    mockStoreState.compiledPdfBlobUrl = null;
    mockStoreState.compiledPdfProjectId = null;
    mockStoreState.lastCompileContentHash = null;
    mockStoreState.engineState = 'unloaded';
    mockStoreState.engineError = null;

    mockStoreState.setEngineState.mockImplementation((state: string) => {
      mockStoreState.engineState = state;
      stateTransitions.push(state);
    });

    // Mock caches API to avoid real Cache API calls
    vi.stubGlobal('caches', undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('transitions unloaded → loading → ready on successful initialization', async () => {
    const { CompilationServiceImpl } = await import('./CompilationService');
    const service = new CompilationServiceImpl({ initTimeout: 5000, maxInitRetries: 1 });

    // Create a mock Worker that responds to init immediately via microtask
    const mockWorker = {
      postMessage: vi.fn(),
      terminate: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onerror: null as ((e: ErrorEvent) => void) | null,
      onmessageerror: null as (() => void) | null,
    };

    // Override createWorker to return mock and simulate init:ready
    (service as unknown as { createWorker: () => typeof mockWorker }).createWorker = () => {
      // When postMessage is called with init, schedule the response
      mockWorker.postMessage.mockImplementation((msg: { type: string }) => {
        if (msg.type === 'init') {
          // Respond immediately via microtask to the registered handler
          queueMicrotask(() => {
            const handlers = mockWorker.addEventListener.mock.calls
              .filter(([event]) => event === 'message')
              .map(([, handler]) => handler);
            const lastHandler = handlers[handlers.length - 1];
            if (lastHandler) {
              lastHandler({ data: { type: 'init:ready' } } as MessageEvent);
            }
          });
        }
      });
      return mockWorker;
    };

    await service.initialize();

    expect(service.state).toBe('ready');
    expect(stateTransitions).toContain('loading');
    expect(stateTransitions).toContain('ready');

    service.dispose();
  });

  it('transitions unloaded → loading → error on initialization failure', async () => {
    const { CompilationServiceImpl } = await import('./CompilationService');
    const service = new CompilationServiceImpl({ initTimeout: 5000, maxInitRetries: 1 });

    const mockWorker = {
      postMessage: vi.fn(),
      terminate: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onerror: null as ((e: ErrorEvent) => void) | null,
      onmessageerror: null as (() => void) | null,
    };

    (service as unknown as { createWorker: () => typeof mockWorker }).createWorker = () => {
      mockWorker.postMessage.mockImplementation((msg: { type: string }) => {
        if (msg.type === 'init') {
          queueMicrotask(() => {
            const handlers = mockWorker.addEventListener.mock.calls
              .filter(([event]) => event === 'message')
              .map(([, handler]) => handler);
            const lastHandler = handlers[handlers.length - 1];
            if (lastHandler) {
              lastHandler({ data: { type: 'init:error', error: 'WASM decode failed' } } as MessageEvent);
            }
          });
        }
      });
      return mockWorker;
    };

    await service.initialize();

    expect(service.state).toBe('error');
    expect(stateTransitions).toContain('loading');
    expect(stateTransitions).toContain('error');

    service.dispose();
  });

  it('points the worker at this page\'s own /texlive/ and reports a failed start as its reason (#35)', async () => {
    const { CompilationServiceImpl } = await import('./CompilationService');
    const service = new CompilationServiceImpl({ initTimeout: 5000, maxInitRetries: 1 });
    const reason = 'This server does not provide the TeX engine files, so it cannot compile.';

    const mockWorker = {
      postMessage: vi.fn(),
      terminate: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onerror: null as ((e: ErrorEvent) => void) | null,
      onmessageerror: null as (() => void) | null,
    };
    (service as unknown as { createWorker: () => typeof mockWorker }).createWorker = () => {
      mockWorker.postMessage.mockImplementation((msg: { type: string }) => {
        if (msg.type !== 'init') return;
        queueMicrotask(() => {
          const handlers = mockWorker.addEventListener.mock.calls
            .filter(([event]) => event === 'message')
            .map(([, handler]) => handler);
          handlers[handlers.length - 1]?.({ data: { type: 'init:error', error: reason } } as MessageEvent);
        });
      });
      return mockWorker;
    };

    await service.initialize();
    const init = mockWorker.postMessage.mock.calls.map(([m]) => m).find((m) => m.type === 'init');
    // Same origin as the page, never a third-party host.
    expect(new URL(init.treeUrl).origin).toBe(location.origin);
    expect(new URL(init.treeUrl).pathname).toMatch(/\/texlive\/$/);

    // A compile after a failed start says why, not "not ready".
    const result = await service.compile({
      projectId: 'p', rootFile: 'main.tex', files: new Map([['main.tex', 'x']]),
      dirtyBuffers: new Map(), cleanBuild: false,
    });
    expect(result.pdfPath).toBeNull();
    expect(result.errors).toEqual([{ line: 0, message: reason, type: 'error' }]);

    service.dispose();
  });

  it('transitions ready → compiling → ready on successful compile', async () => {
    const { CompilationServiceImpl } = await import('./CompilationService');
    const service = new CompilationServiceImpl({ compilationTimeout: 5000 });

    const mockWorker = {
      postMessage: vi.fn(),
      terminate: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onerror: null as ((e: ErrorEvent) => void) | null,
      onmessageerror: null as (() => void) | null,
    };

    // Mock Worker that responds to compile messages
    mockWorker.postMessage.mockImplementation((msg: { type: string }) => {
      if (msg.type === 'compile') {
        queueMicrotask(() => {
          const handlers = mockWorker.addEventListener.mock.calls
            .filter(([event]) => event === 'message')
            .map(([, handler]) => handler);
          const lastHandler = handlers[handlers.length - 1];
          if (lastHandler) {
            lastHandler({
              data: {
                type: 'compile:done',
                result: {
                  pdf: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
                  log: 'Output written on main.pdf.',
                  errors: [],
                  auxFiles: new Map(),
                },
              },
            } as MessageEvent);
          }
        });
      }
    });

    // Set up service in ready state with mock worker
    (service as unknown as { _state: string })._state = 'ready';
    (service as unknown as { worker: typeof mockWorker | null }).worker = mockWorker;

    stateTransitions = [];

    const request: CompileRequest = {
      projectId: 'test-proj',
      rootFile: 'main.tex',
      files: new Map([['main.tex', '\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}']]),
      dirtyBuffers: new Map(),
      cleanBuild: false,
    };

    const result = await service.compile(request);

    // Should have transitioned through compiling back to ready
    expect(stateTransitions).toContain('compiling');
    expect(stateTransitions[stateTransitions.length - 1]).toBe('ready');
    expect(result.pdfPath).not.toBeNull();

    service.dispose();
  });
});

// ---------------------------------------------------------------------------
// 5. Idle Timeout and Re-initialization
// ---------------------------------------------------------------------------

describe('Integration: Idle timeout and re-initialization', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mockStoreState.compiledPdfBlobUrl = null;
    mockStoreState.compiledPdfProjectId = null;
    mockStoreState.lastCompileContentHash = null;
    mockStoreState.engineState = 'unloaded';
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('terminates Worker after short idle timeout and re-initializes on next compile', async () => {
    const { CompilationServiceImpl } = await import('./CompilationService');
    const service = new CompilationServiceImpl({ idleTimeout: 100 }); // 100ms for test speed

    // Inject a mock worker
    const mockWorker = {
      postMessage: vi.fn(),
      terminate: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onerror: null as ((e: ErrorEvent) => void) | null,
      onmessageerror: null as (() => void) | null,
    };

    (service as unknown as { worker: typeof mockWorker | null }).worker = mockWorker;
    (service as unknown as { _state: string })._state = 'ready';

    // Start the idle timer
    const resetIdleTimer = (service as unknown as { resetIdleTimer: () => void }).resetIdleTimer.bind(service);
    resetIdleTimer();

    // Before timeout: worker still alive
    expect(service.state).toBe('ready');
    expect(mockWorker.terminate).not.toHaveBeenCalled();

    // Advance past idle timeout
    vi.advanceTimersByTime(150);

    // After timeout: Worker terminated, state unloaded
    expect(service.state).toBe('unloaded');
    expect(mockWorker.terminate).toHaveBeenCalled();

    // On next compile, service should attempt re-initialization
    const stateLog: string[] = [];
    mockStoreState.setEngineState.mockImplementation((state: string) => {
      mockStoreState.engineState = state;
      stateLog.push(state);
    });

    const request: CompileRequest = {
      projectId: 'test-project',
      rootFile: 'main.tex',
      files: new Map([['main.tex', '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}']]),
      dirtyBuffers: new Map(),
      cleanBuild: false,
    };

    // compile() will try to re-initialize (will fail without real worker, but
    // the key assertion is that 'loading' state is entered)
    await service.compile(request);

    // Should have attempted loading (transparent re-initialization per Req 10.2)
    expect(stateLog).toContain('loading');

    service.dispose();
  });

  it('does not terminate Worker while a compilation is in progress', async () => {
    const { CompilationServiceImpl } = await import('./CompilationService');
    const service = new CompilationServiceImpl({ idleTimeout: 50 });

    const mockWorker = {
      postMessage: vi.fn(),
      terminate: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onerror: null as ((e: ErrorEvent) => void) | null,
      onmessageerror: null as (() => void) | null,
    };

    (service as unknown as { worker: typeof mockWorker | null }).worker = mockWorker;
    (service as unknown as { _state: string })._state = 'ready';

    // Start idle timer then immediately clear it (simulating compile starting)
    const resetIdleTimer = (service as unknown as { resetIdleTimer: () => void }).resetIdleTimer.bind(service);
    const clearIdleTimer = (service as unknown as { clearIdleTimer: () => void }).clearIdleTimer.bind(service);

    resetIdleTimer();
    clearIdleTimer(); // Compile started — clears idle timer

    // Advance well past idle timeout
    vi.advanceTimersByTime(200);

    // Worker should NOT have been terminated (compile is running)
    expect(service.state).toBe('ready');
    expect(mockWorker.terminate).not.toHaveBeenCalled();

    service.dispose();
  });
});

// ---------------------------------------------------------------------------
// 6. Content Hash Skip (No Re-execution on Same Content)
// ---------------------------------------------------------------------------

describe('Integration: Content hash skip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStoreState.compiledPdfBlobUrl = 'blob:http://localhost/existing-pdf';
    mockStoreState.compiledPdfProjectId = 'same-project';
    mockStoreState.lastCompileContentHash = null;
    mockStoreState.engineState = 'ready';

    // Mock caches API
    vi.stubGlobal('caches', undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('skips engine execution when content hash is unchanged', async () => {
    const { CompilationServiceImpl, computeContentHash } = await import('./CompilationService');
    const service = new CompilationServiceImpl();

    const request: CompileRequest = {
      projectId: 'same-project',
      rootFile: 'main.tex',
      files: new Map([['main.tex', '\\documentclass{article}\n\\begin{document}\nHello World\n\\end{document}']]),
      dirtyBuffers: new Map(),
      cleanBuild: false,
    };

    // Compute the expected content hash
    const expectedHash = await computeContentHash(request);

    // Set the service's internal state to simulate a previous successful compile
    (service as unknown as { _state: string })._state = 'ready';
    (service as unknown as { lastContentHash: string | null }).lastContentHash = expectedHash;
    (service as unknown as { lastProjectId: string | null }).lastProjectId = 'same-project';
    (service as unknown as { currentBlobUrl: string | null }).currentBlobUrl = mockStoreState.compiledPdfBlobUrl;

    // Create a mock worker to detect if compile message is sent
    const mockWorker = {
      postMessage: vi.fn(),
      terminate: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onerror: null as ((e: ErrorEvent) => void) | null,
      onmessageerror: null as (() => void) | null,
    };
    (service as unknown as { worker: typeof mockWorker | null }).worker = mockWorker;

    // Compile with the same content
    const result = await service.compile(request);

    // Should return existing PDF URL without sending compile message to worker
    expect(result.pdfPath).toBe('blob:http://localhost/existing-pdf');
    expect(result.errors).toEqual([]);

    // Worker should NOT have received a compile message
    const compileMessages = mockWorker.postMessage.mock.calls.filter(
      (call) => call[0]?.type === 'compile',
    );
    expect(compileMessages).toHaveLength(0);

    service.dispose();
  });

  it('executes engine when content hash changes', async () => {
    const { CompilationServiceImpl, computeContentHash } = await import('./CompilationService');
    const service = new CompilationServiceImpl({ compilationTimeout: 5000 });

    const previousRequest: CompileRequest = {
      projectId: 'same-project',
      rootFile: 'main.tex',
      files: new Map([['main.tex', 'old content']]),
      dirtyBuffers: new Map(),
      cleanBuild: false,
    };
    const previousHash = await computeContentHash(previousRequest);

    (service as unknown as { _state: string })._state = 'ready';
    (service as unknown as { lastContentHash: string | null }).lastContentHash = previousHash;
    (service as unknown as { lastProjectId: string | null }).lastProjectId = 'same-project';

    // Mock Worker that responds with compile:done via microtask
    const mockWorker = {
      postMessage: vi.fn(),
      terminate: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onerror: null as ((e: ErrorEvent) => void) | null,
      onmessageerror: null as (() => void) | null,
    };

    mockWorker.postMessage.mockImplementation((msg: { type: string }) => {
      if (msg.type === 'compile') {
        queueMicrotask(() => {
          const handlers = mockWorker.addEventListener.mock.calls
            .filter(([event]) => event === 'message')
            .map(([, handler]) => handler);
          const lastHandler = handlers[handlers.length - 1];
          if (lastHandler) {
            lastHandler({
              data: {
                type: 'compile:done',
                result: {
                  pdf: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
                  log: 'Output written on main.pdf.',
                  errors: [],
                  auxFiles: new Map(),
                },
              },
            } as MessageEvent);
          }
        });
      }
    });

    (service as unknown as { worker: typeof mockWorker | null }).worker = mockWorker;

    // New request with different content
    const newRequest: CompileRequest = {
      projectId: 'same-project',
      rootFile: 'main.tex',
      files: new Map([['main.tex', 'new content — changed!']]),
      dirtyBuffers: new Map(),
      cleanBuild: false,
    };

    const result = await service.compile(newRequest);

    // Should have executed the engine (new content)
    const compileMessages = mockWorker.postMessage.mock.calls.filter(
      (call) => call[0]?.type === 'compile',
    );
    expect(compileMessages).toHaveLength(1);
    expect(result.pdfPath).not.toBeNull();

    service.dispose();
  });

  it('computeContentHash produces different hashes for different content', async () => {
    const { computeContentHash } = await import('./CompilationService');

    const request1: CompileRequest = {
      projectId: 'proj',
      rootFile: 'main.tex',
      files: new Map([['main.tex', 'content A']]),
      dirtyBuffers: new Map(),
      cleanBuild: false,
    };

    const request2: CompileRequest = {
      projectId: 'proj',
      rootFile: 'main.tex',
      files: new Map([['main.tex', 'content B']]),
      dirtyBuffers: new Map(),
      cleanBuild: false,
    };

    const hash1 = await computeContentHash(request1);
    const hash2 = await computeContentHash(request2);

    expect(hash1).not.toBe(hash2);
    // Hashes should be valid hex strings
    expect(hash1).toMatch(/^[0-9a-f]{64}$/);
    expect(hash2).toMatch(/^[0-9a-f]{64}$/);
  });

  it('computeContentHash includes dirty buffers in the hash', async () => {
    const { computeContentHash } = await import('./CompilationService');

    const baseRequest: CompileRequest = {
      projectId: 'proj',
      rootFile: 'main.tex',
      files: new Map([['main.tex', 'hello']]),
      dirtyBuffers: new Map(),
      cleanBuild: false,
    };

    const dirtyRequest: CompileRequest = {
      projectId: 'proj',
      rootFile: 'main.tex',
      files: new Map([['main.tex', 'hello']]),
      dirtyBuffers: new Map([['main.tex', 'hello modified']]),
      cleanBuild: false,
    };

    const hash1 = await computeContentHash(baseRequest);
    const hash2 = await computeContentHash(dirtyRequest);

    expect(hash1).not.toBe(hash2);
  });
});
