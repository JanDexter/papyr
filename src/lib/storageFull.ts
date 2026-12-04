/**
 * Thrown when the browser refuses a write because the origin's quota is
 * used up (#101). A bare QuotaExceededError used to escape from whichever
 * save hit it, with nothing to tell the user why their notes stopped saving.
 *
 * It lives here, not in api/web.ts, because both the localStorage wrapper
 * there and the IndexedDB project-file store (#109) raise it, and the secure
 * session's mirror warning keys off its name.
 */
export class StorageFullError extends Error {
  constructor(key: string) {
    super(
      `This browser's storage for Papyr is full, so "${key}" was not saved. `
      + 'Remove large projects or documents you no longer need, or use the desktop app, which stores data on disk.',
    );
    this.name = 'StorageFullError';
  }
}

/** localStorage and IndexedDB both report a full quota as a DOMException,
 * under a few names depending on the browser. */
export function isQuotaError(e: unknown): boolean {
  return e instanceof DOMException
    && (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED' || e.code === 22);
}
