/**
 * Unit Tests for CompilationService — Idle Timeout and Re-initialization
 *
 * Verifies Requirements 10.1 and 10.2:
 * - 10.1: Worker is terminated after configurable idle period (default 5 min)
 * - 10.2: Re-initializes transparently with loading indicator on next compile
 *
 * Feature: in-browser-latex-compilation
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { CompileRequest } from './types';

// ---------------------------------------------------------------------------
// Mock the Zustand store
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
    engineStateHistory.push(state);
  }),
  setEngineError: vi.fn((error: string | null) => {
    mockStoreState.engineError = error;
  }),
  setCompiledPdf: vi.fn((blobUrl: string | null, projectId: string, contentHash: string) => {
    mockStoreState.compiledPdfBlobUrl = blobUrl;
    mockStoreState.compiledPdfProjectId = projectId;
    mockStoreState.lastCompileContentHash = contentHash;
  }),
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

// Track engine state transitions
let engineStateHistory: string[] = [];

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CompilationService: Idle Timeout and Re-initialization', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    engineStateHistory = [];
    mockStoreState.compiledPdfBlobUrl = null;
    mockStoreState.compiledPdfProjectId = null;
    mockStoreState.lastCompileContentHash = null;
    mockStoreState.engineState = 'unloaded';
    mockStoreState.engineError = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should set idle timeout to 5 minutes (300,000ms) by default', async () => {
    const { CompilationServiceImpl } = await import('./CompilationService');
    const service = new CompilationServiceImpl();

    // Access the config to verify default
    const config = (service as unknown as { config: { idleTimeout: number } }).config;
    expect(config.idleTimeout).toBe(300_000);

    service.dispose();
  });

  it('should allow custom idle timeout via config', async () => {
    const { CompilationServiceImpl } = await import('./CompilationService');
    const service = new CompilationServiceImpl({ idleTimeout: 60_000 });

    const config = (service as unknown as { config: { idleTimeout: number } }).config;
    expect(config.idleTimeout).toBe(60_000);

    service.dispose();
  });

  it('should terminate Worker and set state to unloaded after idle timeout', async () => {
    const { CompilationServiceImpl } = await import('./CompilationService');
    const service = new CompilationServiceImpl({ idleTimeout: 10_000 });

    // Simulate the service being in ready state with a worker
    (service as unknown as { _state: string })._state = 'ready';

    // Manually call resetIdleTimer to start the timer
    const resetIdleTimer = (service as unknown as { resetIdleTimer: () => void }).resetIdleTimer.bind(service);
    resetIdleTimer();

    // Before timeout, state should remain as set
    expect(service.state).toBe('ready');

    // Advance time past idle timeout
    vi.advanceTimersByTime(10_001);

    // After timeout, state should be 'unloaded'
    expect(service.state).toBe('unloaded');
    // Store should be updated
    expect(mockStoreState.setEngineState).toHaveBeenCalledWith('unloaded');

    service.dispose();
  });

  it('should reset idle timer on each successful compile cycle (timer resets)', async () => {
    const { CompilationServiceImpl } = await import('./CompilationService');
    const service = new CompilationServiceImpl({ idleTimeout: 10_000 });

    // Set state to ready
    (service as unknown as { _state: string })._state = 'ready';

    // Start idle timer
    const resetIdleTimer = (service as unknown as { resetIdleTimer: () => void }).resetIdleTimer.bind(service);
    resetIdleTimer();

    // Advance 7 seconds (still within timeout)
    vi.advanceTimersByTime(7_000);
    expect(service.state).toBe('ready');

    // Reset the timer (simulating what happens after a compile)
    resetIdleTimer();

    // Advance another 7 seconds from the reset (total 14s from start, but only 7s from reset)
    vi.advanceTimersByTime(7_000);
    expect(service.state).toBe('ready'); // Should still be ready

    // Advance past the timeout from the last reset
    vi.advanceTimersByTime(4_000); // total 11s from last reset
    expect(service.state).toBe('unloaded'); // Now should be unloaded

    service.dispose();
  });

  it('should re-initialize transparently when compile() is called after idle termination', async () => {
    const { CompilationServiceImpl } = await import('./CompilationService');
    const service = new CompilationServiceImpl({ idleTimeout: 10_000 });

    // Simulate idle timeout having already occurred
    (service as unknown as { _state: string })._state = 'unloaded';

    // The compile method should detect 'unloaded' state and call initialize()
    // Since we don't have a real Worker, the initialization will fail but we
    // can verify that it ATTEMPTS to re-initialize by checking the state transitions

    const request: CompileRequest = {
      projectId: 'test-project',
      rootFile: 'main.tex',
      files: new Map([['main.tex', '\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}\n']]),
      dirtyBuffers: new Map(),
      cleanBuild: false,
    };

    // Clear state history to track the re-initialization attempt
    engineStateHistory = [];

    // Compile — this should attempt re-initialization
    // It will fail because there's no real Worker, but the key is that
    // it transitions through 'loading' state (showing the loading indicator)
    await service.compile(request);

    // Verify that 'loading' was set during re-initialization attempt (Requirement 10.2)
    expect(engineStateHistory).toContain('loading');

    service.dispose();
  });

  it('should clear idle timer during compilation (no termination while compiling)', async () => {
    const { CompilationServiceImpl } = await import('./CompilationService');
    const service = new CompilationServiceImpl({ idleTimeout: 5_000 });

    // Set state to ready
    (service as unknown as { _state: string })._state = 'ready';

    // Start idle timer
    const resetIdleTimer = (service as unknown as { resetIdleTimer: () => void }).resetIdleTimer.bind(service);
    const clearIdleTimer = (service as unknown as { clearIdleTimer: () => void }).clearIdleTimer.bind(service);
    resetIdleTimer();

    // Simulate starting a compile by clearing the idle timer
    clearIdleTimer();

    // Advance past the original timeout
    vi.advanceTimersByTime(6_000);

    // State should remain ready (timer was cleared)
    expect(service.state).toBe('ready');

    service.dispose();
  });

  it('handleIdleTimeout terminates the worker reference', async () => {
    const { CompilationServiceImpl } = await import('./CompilationService');
    const service = new CompilationServiceImpl({ idleTimeout: 5_000 });

    // Create a mock worker
    const mockWorker = {
      postMessage: vi.fn(),
      terminate: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onerror: null,
      onmessageerror: null,
    };

    // Inject mock worker
    (service as unknown as { worker: typeof mockWorker | null }).worker = mockWorker;
    (service as unknown as { _state: string })._state = 'ready';

    // Start idle timer
    const resetIdleTimer = (service as unknown as { resetIdleTimer: () => void }).resetIdleTimer.bind(service);
    resetIdleTimer();

    // Advance past idle timeout
    vi.advanceTimersByTime(5_001);

    // Worker should have been terminated
    expect(mockWorker.terminate).toHaveBeenCalled();
    expect(service.state).toBe('unloaded');

    // Worker reference should be null
    const workerRef = (service as unknown as { worker: typeof mockWorker | null }).worker;
    expect(workerRef).toBeNull();

    service.dispose();
  });

  it('dispose() clears idle timer and terminates worker', async () => {
    const { CompilationServiceImpl } = await import('./CompilationService');
    const service = new CompilationServiceImpl({ idleTimeout: 10_000 });

    // Set state to ready with active idle timer
    (service as unknown as { _state: string })._state = 'ready';
    const resetIdleTimer = (service as unknown as { resetIdleTimer: () => void }).resetIdleTimer.bind(service);
    resetIdleTimer();

    // Dispose should clean everything up
    service.dispose();

    // Advance past timeout — nothing should happen (timer was cleared)
    vi.advanceTimersByTime(11_000);

    // State should be unloaded from dispose, not from timeout
    expect(service.state).toBe('unloaded');
    expect(mockStoreState.setResolvingPackage).toHaveBeenCalledWith(null);
  });

  it('compile() clears resolvingPackage indicator when compilation finishes or fails', async () => {
    const { CompilationServiceImpl } = await import('./CompilationService');
    const service = new CompilationServiceImpl();

    const mockWorker = {
      postMessage: vi.fn((msg: { type: string }) => {
        if (msg.type === 'compile') {
          const callArg = mockWorker.addEventListener.mock.calls.find(([t]) => t === 'message')?.[1];
          callArg?.({ data: { type: 'package:resolving', filename: 'cmti10.pfb' } });
          callArg?.({ data: { type: 'compile:done', result: { pdf: null, log: '', errors: [], auxFiles: new Map() } } });
        }
      }),
      terminate: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onerror: null,
      onmessageerror: null,
    };

    (service as unknown as { worker: typeof mockWorker | null }).worker = mockWorker;
    (service as unknown as { _state: string })._state = 'ready';

    const request: CompileRequest = {
      projectId: 'p-sync',
      rootFile: 'main.tex',
      files: new Map([['main.tex', '\\documentclass{article}\\begin{document}Hi\\end{document}']]),
      dirtyBuffers: new Map(),
      cleanBuild: false,
    };

    await service.compile(request);

    expect(mockStoreState.setResolvingPackage).toHaveBeenCalledWith('cmti10.pfb');
    expect(mockStoreState.setResolvingPackage).toHaveBeenLastCalledWith(null);
    expect(mockStoreState.setEngineProgress).toHaveBeenLastCalledWith(null);

    service.dispose();
  });
});
