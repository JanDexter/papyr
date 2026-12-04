/**
 * In-browser LaTeX compilation module.
 *
 * Re-exports all public types and interfaces, plus implementation classes.
 */
export type {
  // Engine state
  EngineState,

  // Request/Result
  CompileRequest,
  CompileResult,
  CompileError,

  // Worker protocol
  WorkerInMessage,
  WorkerOutMessage,
  WorkerCompileResult,

  // Configuration
  CompilationServiceConfig,
  PackageResolverConfig,

  // Cache entries
  PackageCacheEntry,
  AuxCacheEntry,
  EngineCacheEntry,

  // Content hash
  ContentHash,

  // Service interfaces
  CompilationService,
  VirtualFileSystem,
  PackageResolver,
  AuxFileCache,
} from './types';

// Implementation classes
export { VirtualFileSystemImpl, default as VirtualFileSystemDefault } from './VirtualFileSystem';
export { PackageResolverImpl } from './PackageResolver';
export { IndexedDBAuxFileCache } from './AuxFileCache';
export { CompilationServiceImpl, getCompilationService, resetCompilationService } from './CompilationService';
