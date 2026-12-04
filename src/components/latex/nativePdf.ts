import { api } from '../../api';
import { useAppStore } from '../../store/useAppStore';

/**
 * Getting a natively compiled PDF into the preview pane (#83).
 *
 * `compile_latex` hands back a file path, which is all "open in the system
 * viewer" needs. The preview renders a blob URL from the store, which until
 * now only the in-browser engine ever set, so a successful desktop compile
 * left the pane saying "Not compiled yet". This is the missing step: fetch
 * the bytes over IPC and publish them the same way that engine does.
 */

/** Decodes the base64 the Tauri commands use to carry binary over IPC. */
export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * A fingerprint of the PDF for `lastCompileContentHash`. SHA-256 where the
 * platform has SubtleCrypto (every webview Tauri targets); a cheap FNV-1a
 * otherwise, since the value only has to change when the bytes do.
 */
export async function hashBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    try {
      const digest = new Uint8Array(await subtle.digest('SHA-256', bytes));
      return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
    } catch { /* fall through to the non-cryptographic hash */ }
  }
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return `fnv1a-${(h >>> 0).toString(16)}-${bytes.length}`;
}

/**
 * Loads the project's compiled PDF from disk and publishes it to the store.
 *
 * The backend resolves the file from the project id; no path goes across
 * (#21). `setCompiledPdf` revokes the URL it replaces, so repeated compiles
 * do not accumulate blobs.
 */
export async function publishCompiledPdf(projectId: string): Promise<void> {
  const bytes = base64ToBytes(await api.readCompiledPdf(projectId));
  const hash = await hashBytes(bytes);
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const store = useAppStore.getState();
  store.setCompiledPdf(url, projectId, hash);
  // Load SyncTeX data alongside the compiled PDF when available (#2).
  // Best-effort: an older compile or missing .synctex must never block preview.
  const synctex = await api.readSynctex?.(projectId).catch(() => null) ?? null;
  store.setCompiledSynctex?.(synctex, projectId);
}
