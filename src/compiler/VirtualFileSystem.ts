/**
 * In-memory virtual file system for the WASM TeX engine.
 *
 * Stores files as `Map<string, Uint8Array>` and supports:
 * - Populating from project files (strings auto-encoded to UTF-8)
 * - On-demand package resolution via a registered PackageResolver
 * - Directory listing and subdirectory path traversal
 * - Extracting auxiliary files produced during compilation
 */

import type { VirtualFileSystem as IVirtualFileSystem, PackageResolver } from './types';

/** File extensions considered auxiliary output from TeX compilation. */
const AUX_EXTENSIONS = ['.aux', '.toc', '.lof', '.lot', '.bbl'];

/**
 * Normalize a file path by converting backslashes to forward slashes
 * and stripping any leading `./` or `/`.
 *
 * @throws Error if the path contains traversal sequences (`..`).
 */
function normalizePath(path: string): string {
  let normalized = path.replace(/\\/g, '/');
  // Strip leading "./"
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  // Strip leading "/"
  while (normalized.startsWith('/')) {
    normalized = normalized.slice(1);
  }

  // Reject path traversal — no `..` segments allowed
  if (normalized.split('/').some((segment) => segment === '..')) {
    throw new Error(`Path traversal not allowed: "${path}"`);
  }

  // Reject null bytes
  if (normalized.includes('\0')) {
    throw new Error(`Null bytes not allowed in path: "${path}"`);
  }

  return normalized;
}

/**
 * Concrete implementation of the VirtualFileSystem interface.
 *
 * Backed by a `Map<string, Uint8Array>` for fast in-memory file storage.
 * Supports lazy package resolution when a file is not found locally.
 */
export class VirtualFileSystemImpl implements IVirtualFileSystem {
  private files: Map<string, Uint8Array> = new Map();
  private resolver: PackageResolver | null = null;
  private encoder = new TextEncoder();

  /**
   * Populate the VFS with project files.
   * String values are UTF-8 encoded to Uint8Array via TextEncoder.
   */
  populate(files: Map<string, string | Uint8Array>): void {
    for (const [path, content] of files) {
      const normalized = normalizePath(path);
      const data = typeof content === 'string'
        ? this.encoder.encode(content)
        : content;
      this.files.set(normalized, data);
    }
  }

  /**
   * Register an on-demand file resolver for package fetching.
   * When `readFile()` encounters a path not in the VFS, it will
   * delegate to this resolver before reporting the file as missing.
   */
  setResolver(resolver: PackageResolver): void {
    this.resolver = resolver;
  }

  /**
   * Read a file from the VFS. If the file is not present locally and
   * a PackageResolver is registered, attempts on-demand resolution.
   *
   * @throws Error if the file cannot be found locally or via the resolver.
   */
  async readFile(path: string): Promise<Uint8Array> {
    const normalized = normalizePath(path);

    const local = this.files.get(normalized);
    if (local !== undefined) {
      return local;
    }

    // Attempt on-demand resolution via the registered resolver
    if (this.resolver) {
      const resolved = await this.resolver.resolve(normalized);
      // Cache the resolved file in the VFS for subsequent reads
      this.files.set(normalized, resolved);
      return resolved;
    }

    throw new Error(`File not found: ${normalized}`);
  }

  /**
   * Write a file to the VFS. Used by the TeX engine for auxiliary output.
   */
  writeFile(path: string, data: Uint8Array): void {
    const normalized = normalizePath(path);
    this.files.set(normalized, data);
  }

  /**
   * Check if a file exists in the VFS without triggering resolution.
   */
  exists(path: string): boolean {
    const normalized = normalizePath(path);
    return this.files.has(normalized);
  }

  /**
   * List file names within a given directory path.
   * Returns only immediate children (files directly inside the directory),
   * not files in deeper subdirectories.
   */
  listDir(path: string): string[] {
    const normalized = normalizePath(path);
    // Ensure the directory prefix ends with "/" for matching,
    // unless it's the root directory (empty string).
    const prefix = normalized === '' ? '' : normalized.endsWith('/') ? normalized : `${normalized}/`;

    const results: string[] = [];
    for (const filePath of this.files.keys()) {
      if (prefix === '') {
        // Root directory: return only files without any "/" in their path
        if (!filePath.includes('/')) {
          results.push(filePath);
        }
      } else if (filePath.startsWith(prefix)) {
        // Get the remainder after the directory prefix
        const remainder = filePath.slice(prefix.length);
        // Only include immediate children (no further "/" in remainder)
        if (remainder.length > 0 && !remainder.includes('/')) {
          results.push(remainder);
        }
      }
    }

    return results;
  }

  /**
   * Get all auxiliary files produced during compilation.
   * Returns files with extensions: .aux, .toc, .lof, .lot, .bbl
   */
  getAuxFiles(): Map<string, Uint8Array> {
    const auxFiles = new Map<string, Uint8Array>();
    for (const [path, data] of this.files) {
      const ext = path.lastIndexOf('.') !== -1
        ? path.slice(path.lastIndexOf('.'))
        : '';
      if (AUX_EXTENSIONS.includes(ext.toLowerCase())) {
        auxFiles.set(path, data);
      }
    }
    return auxFiles;
  }

  /**
   * Clear all files from the VFS.
   */
  clear(): void {
    this.files.clear();
  }
}

export default VirtualFileSystemImpl;
