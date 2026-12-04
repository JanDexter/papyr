/**
 * "Upload Document": lets the user pick PDFs and imports each one.
 *
 * Shared by every upload button (left sidebar, library view, focus
 * sidebar). The focus sidebar's copy once had no handler at all, so it
 * looked usable and did nothing (#96). One implementation keeps them alike.
 */
import { api, isTauri } from '../api';
import type { Document } from '../api/types';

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
      await importPdf(path).catch(e => console.error('Import failed:', e));
    }
    return;
  }

  // Browser: an <input type="file">, then the bytes go to IndexedDB for
  // the PDF viewer.
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.pdf';
  input.multiple = true;
  input.onchange = async () => {
    if (!input.files) return;
    for (const file of Array.from(input.files)) {
      const doc = await importPdf(file.name).catch(e => { console.error('Import failed:', e); return null; });
      if (doc) await api.storeFileData(doc.id, await fileToBase64(file));
    }
  };
  input.click();
}
