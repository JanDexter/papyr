/**
 * "Upload Document": lets the user pick PDFs and imports each one.
 *
 * Shared by every upload button (left sidebar, library view, focus
 * sidebar). The focus sidebar's copy once had no handler at all, so it
 * looked usable and did nothing (#96). One implementation keeps them alike.
 */
import { api, isTauri } from '../api';
import type { Document } from '../api/types';
import { base64ToBytes } from './localBlobStore';
import { extractLocalPdfMetadata } from './pdfMetadata';
import { useAppStore } from '../store/useAppStore';

type ImportPdf = (pathOrName: string) => Promise<Document>;

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      // Strip the "data:application/pdf;base64," prefix.
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

async function applyLocalMetadata(docId: string, bytes: Uint8Array): Promise<void> {
  const parsed = await extractLocalPdfMetadata(bytes).catch(() => null);
  if (!parsed) return;
  const patch: { title?: string; author?: string; year?: number } = {};
  if (parsed.title) patch.title = parsed.title;
  if (parsed.author) patch.author = parsed.author;
  if (parsed.year) patch.year = parsed.year;
  if (Object.keys(patch).length === 0) return;

  const updater = useAppStore.getState().updateDocumentMetadata;
  if (typeof updater === 'function') {
    await updater(docId, patch).catch(() => {});
  } else {
    await api.updateDocumentMetadata(docId, patch).catch(() => {});
  }
}

export async function importBrowserPdfFiles(files: Iterable<File>, importPdf: ImportPdf): Promise<number> {
  const pdfs = Array.from(files).filter(
    f => f.name.toLowerCase().endsWith('.pdf') || f.type === 'application/pdf',
  );
  let imported = 0;
  for (const file of pdfs) {
    const doc = await importPdf(file.name).catch(e => { console.error('Import failed:', e); return null; });
    if (!doc) continue;
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (api.storeFileBytes) {
      await api.storeFileBytes(doc.id, bytes);
    } else {
      await api.storeFileData(doc.id, await fileToBase64(file));
    }
    await applyLocalMetadata(doc.id, bytes);
    imported++;
  }
  return imported;
}

export async function pickAndImportPdfs(importPdf: ImportPdf): Promise<void> {
  if (isTauri) {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      multiple: true,
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (!selected) return;
    const paths = Array.isArray(selected) ? selected : [selected];
    for (const path of paths) {
      const doc = await importPdf(path).catch(e => { console.error('Import failed:', e); return null; });
      if (doc) {
        const b64 = await api.readPdfBytes(doc.id).catch(() => '');
        if (b64) {
          await applyLocalMetadata(doc.id, base64ToBytes(b64));
        }
      }
    }
    return;
  }

  // Browser: an <input type="file">, then raw binary bytes go straight to
  // local OPFS / binary IndexedDB without base64 overhead (#3).
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.pdf';
  input.multiple = true;
  input.onchange = async () => {
    if (!input.files) return;
    await importBrowserPdfFiles(Array.from(input.files), importPdf);
  };
  input.click();
}
