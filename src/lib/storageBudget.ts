/**
 * How much of a secure-link room the web build keeps locally (#109).
 *
 * The cap used to be a fixed 4 MB because project files lived in
 * localStorage (#101). They are in IndexedDB now, whose quota is a share of
 * the disk and differs a lot between browsers and machines, so the cap is
 * worked out from what the browser says is free.
 */
import type { MirrorLimits } from '../p2p/projectSession';

const MB = 1024 * 1024;

/** The mirror counts characters; IndexedDB stores strings as UTF-16, so
 * one character can take two bytes, plus per-record overhead. Taking a
 * quarter of the free bytes is about half of the free space in the worst
 * case, which leaves room for PDFs, the saved Y.Doc and everything else. */
const SHARE_OF_FREE_BYTES = 0.25;
export const MIN_WEB_MIRROR_BYTES = 50 * MB;
export const MAX_WEB_MIRROR_BYTES = 256 * MB;
export const WEB_MIRROR_MAX_FILES = 1000;

export function mirrorLimitsFromEstimate(estimate: StorageEstimate | null | undefined): MirrorLimits {
  const quota = estimate?.quota;
  const usage = estimate?.usage ?? 0;
  if (typeof quota !== 'number' || !Number.isFinite(quota) || quota <= 0) {
    // No numbers to go on. Every browser that has IndexedDB allows far more
    // than this, so the minimum is safe; a real shortage still surfaces as
    // the storage-full warning rather than silently.
    return { maxBytes: MIN_WEB_MIRROR_BYTES, maxFiles: WEB_MIRROR_MAX_FILES };
  }
  const free = Math.max(0, quota - usage);
  const share = Math.floor(free * SHARE_OF_FREE_BYTES);
  // The 50 MB floor only applies when it fits in the free space at two
  // bytes a character; on a nearly full origin the share is all there is.
  const floor = free >= MIN_WEB_MIRROR_BYTES * 2 ? MIN_WEB_MIRROR_BYTES : share;
  const maxBytes = Math.min(MAX_WEB_MIRROR_BYTES, Math.max(floor, share));
  return { maxBytes, maxFiles: WEB_MIRROR_MAX_FILES };
}

let pending: Promise<MirrorLimits> | null = null;

/**
 * Asks once per page load for persistent storage, so the browser does not
 * evict a joined project under storage pressure, then sizes the caps from
 * the estimate (which can grow once storage is persistent). A refusal is
 * not an error and shows nothing: the data is still stored, just evictable,
 * as it always was.
 */
export function webMirrorLimits(): Promise<MirrorLimits> {
  if (!pending) pending = computeWebMirrorLimits();
  return pending;
}

async function computeWebMirrorLimits(): Promise<MirrorLimits> {
  const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  try {
    if (storage?.persist && !(await storage.persisted?.())) await storage.persist();
  } catch { /* refused or unsupported: keep going */ }
  let estimate: StorageEstimate | null = null;
  try {
    estimate = (await storage?.estimate?.()) ?? null;
  } catch { /* unsupported */ }
  return mirrorLimitsFromEstimate(estimate);
}

/** Tests only. */
export function resetStorageBudgetForTests(): void {
  pending = null;
}
