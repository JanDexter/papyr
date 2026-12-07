/**
 * Shared types and interfaces for the in-browser LaTeX compilation system.
 *
 * This module defines the contracts for all compiler subsystems:
 * - CompilationService: orchestrates Worker lifecycle and compilation requests
 * - VirtualFileSystem: in-memory FS presented to the WASM engine
 * - PackageResolver: on-demand package fetching with persistent cache
 * - LogParser: extracts structured errors from TeX log output
 * - AuxFileCache: persists auxiliary files between compilations
 *
 * Re-exports CompileError and CompileResult from the API types for convenience.
 */

import type { CompileError, CompileResult } from '../api/types';

// Re-export API types so consumers can import everything from one place
export type { CompileError, CompileResult };

// ---------------------------------------------------------------------------
// Engine State
// ---------------------------------------------------------------------------

/** Lifecycle state of the WASM compilation engine. */
export type EngineState = 'unloaded' | 'loading' | 'ready' | 'compiling' | 'error';

// ---------------------------------------------------------------------------
// Compile Request
// ---------------------------------------------------------------------------

/** A request to compile a LaTeX project. */
export interface CompileRequest {
  /** Unique project identifier. */
  projectId: string;
  /** Path to the root .tex file (e.g. "main.tex"). */
  rootFile: string;
  /** All project files keyed by relative path. */
  files: Map<string, string | Uint8Array>;
  /** Files with unsaved editor buffers that override persisted versions. */
  dirtyBuffers: Map<string, string>;
  /** If true, discard cached auxiliary files before compiling. */
  cleanBuild: boolean;
}

// ---------------------------------------------------------------------------
// Worker Message Protocol
// ---------------------------------------------------------------------------

/** Messages sent from the main thread to the compilation Worker. */
export type WorkerInMessage =
  // treeUrl: where this install serves the engine and TeX tree (#35).
  | { type: 'init'; treeUrl: string }
  | { type: 'compile'; request: CompileRequest }
  | { type: 'clean'; projectId: string }
  | { type: 'terminate' };

/** Messages sent from the compilation Worker back to the main thread. */
export type WorkerOutMessage =
  | { type: 'engine:start'; port: MessagePort }
  | { type: 'engine:stop' }
  | { type: 'init:progress'; stage: string }
  | { type: 'init:ready' }
  | { type: 'init:error'; error: string }
  | { type: 'compile:progress'; message: string }
  | { type: 'compile:done'; result: WorkerCompileResult }
  | { type: 'compile:error'; error: string }
  | { type: 'package:resolving'; filename: string };

/** The result payload sent from the Worker after compilation completes. */
export interface WorkerCompileResult {
  /** Generated PDF bytes, or null if compilation failed. */
  pdf: Uint8Array | null;
  /** Raw TeX engine log output. */
  log: string;
  /** Parsed error and warning entries. */
  errors: CompileError[];
  /** Auxiliary files produced by the compilation (e.g. .aux, .toc). */
  auxFiles: Map<string, Uint8Array>;
  /** Uncompressed SyncTeX map text when produced by the TeX engine (#2). */
  synctex?: string | null;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Configuration for the CompilationService orchestrator. */
export interface CompilationServiceConfig {
  /** Max time (ms) the engine may run before abort. Default: 60_000 */
  compilationTimeout: number;
  /** Idle time (ms) before the Worker is terminated. Default: 300_000 (5 min) */
  idleTimeout: number;
  /** Max retries for engine initialization. Default: 3 */
  maxInitRetries: number;
  /** Engine initialization timeout (ms). Default: 30_000 */
  initTimeout: number;
}

/** Configuration for the PackageResolver. */
export interface PackageResolverConfig {
  /** Base URL for the package CDN. */
  cdnBaseUrl: string;
  /** Per-file fetch timeout (ms). Default: 10_000 */
  fetchTimeout: number;
  /** Maximum total cache size (bytes). Default: 500 MB */
  maxCacheSize: number;
  /** Largest single file accepted; the LaTeX format is larger than a package. */
  maxFileSize?: number;
}

// ---------------------------------------------------------------------------
// Cache Data Models (IndexedDB)
// ---------------------------------------------------------------------------

/** A cached LaTeX package file entry stored in IndexedDB. */
export interface PackageCacheEntry {
  /** File path relative to texmf-dist (used as the IndexedDB key). */
  path: string;
  /** Raw file bytes. */
  data: Uint8Array;
  /** ISO timestamp of last access (for LRU eviction). */
  lastAccessed: string;
  /** Size in bytes (for quota tracking). */
  size: number;
  /** Engine version this file was fetched for. */
  engineVersion: string;
}

/** A cached auxiliary file entry stored in IndexedDB. */
export interface AuxCacheEntry {
  /** Composite key: `${projectId}:${filename}`. */
  key: string;
  /** Aux file contents. */
  data: Uint8Array;
  /** Content hash of the .aux file for change detection. */
  contentHash: string;
  /** ISO timestamp of creation. */
  createdAt: string;
}

/** A cached WASM engine binary entry stored in IndexedDB/Cache API. */
export interface EngineCacheEntry {
  /** Engine version string (used as the key). */
  version: string;
  /** WASM binary bytes. */
  binary: ArrayBuffer;
  /** ISO timestamp of cache. */
  cachedAt: string;
}

// ---------------------------------------------------------------------------
// Content Hash
// ---------------------------------------------------------------------------

/** SHA-256 hex string used for content change detection. */
export type ContentHash = string;

// ---------------------------------------------------------------------------
// Service Interfaces
// ---------------------------------------------------------------------------

/** Top-level orchestrator for WASM-based LaTeX compilation. */
export interface CompilationService {
  /** Current lifecycle state of the engine. */
  readonly state: EngineState;

  /** Initialize or re-initialize the WASM engine inside a Web Worker. */
  initialize(): Promise<void>;

  /** Compile a project, returning structured results with a blob URL for the PDF. */
  compile(request: CompileRequest): Promise<CompileResult>;

  /** Discard all cached auxiliary files for a project and recompile from scratch. */
  cleanCompile(projectId: string): Promise<void>;

  /** Terminate the Worker and release all resources. */
  dispose(): void;
}

/** In-memory virtual file system exposed to the WASM TeX engine. */
export interface VirtualFileSystem {
  /** Populate the VFS with project files (strings are UTF-8 encoded to Uint8Array). */
  populate(files: Map<string, string | Uint8Array>): void;

  /** Register an on-demand file resolver for package fetching. */
  setResolver(resolver: PackageResolver): void;

  /** Read a file, triggering package resolution if not present locally. */
  readFile(path: string): Promise<Uint8Array>;

  /** Write a file (used by the engine for auxiliary output). */
  writeFile(path: string, data: Uint8Array): void;

  /** Check file existence without triggering resolution. */
  exists(path: string): boolean;

  /** List files in a directory. */
  listDir(path: string): string[];

  /** Get all auxiliary files produced during compilation. */
  getAuxFiles(): Map<string, Uint8Array>;

  /** Clear all files from the VFS. */
  clear(): void;
}

/** On-demand package fetching with persistent IndexedDB caching. */
export interface PackageResolver {
  /** Resolve a file path to its contents, fetching from CDN if not cached. */
  resolve(filePath: string): Promise<Uint8Array>;

  /** Check if a file is already in the persistent cache. */
  isCached(filePath: string): Promise<boolean>;

  /** Remove a corrupt or stale entry from the cache. */
  invalidate(filePath: string): Promise<void>;

  /** Get total size of cached packages in bytes. */
  getCacheSize(): Promise<number>;

  /** Evict least-recently-used entries until cache is under the given byte limit. */
  evictToLimit(maxBytes: number): Promise<void>;
}

/** Parses raw TeX engine log output into structured error/warning entries. */
export interface LogParser {
  /** Parse raw log text into structured CompileError entries. */
  parse(log: string): CompileError[];
}

/** Persists auxiliary files between compilations, isolated per project. */
export interface AuxFileCache {
  /** Store auxiliary files for a project. */
  store(projectId: string, files: Map<string, Uint8Array>): Promise<void>;

  /** Retrieve cached auxiliary files for a project, or null if none stored. */
  retrieve(projectId: string): Promise<Map<string, Uint8Array> | null>;

  /** Discard all cached auxiliary files for a project. */
  discard(projectId: string): Promise<void>;

  /** Get content hash of the stored .aux file for single-pass optimization. */
  getAuxHash(projectId: string): Promise<string | null>;
}
