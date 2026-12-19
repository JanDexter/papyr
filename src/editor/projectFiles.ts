/**
 * One file interface over two storage backends.
 *
 * A LaTeX project is either purely local (localStorage in the browser, disk
 * under Tauri) or registered with the server, in which case its files live
 * in D1 so collaborators can load them. The editor should not have to care
 * which: it asks for a file list or a file's contents and gets them.
 *
 * `serverProjectId` being non-null is what selects the server backend. It is
 * set when a document is published for sharing, or when one is opened
 * through a share link — in which case there is no local copy at all, and
 * reading from local storage would silently show the wrong document.
 */
import { api } from '../api';
import {
  listProjectFiles, readProjectFile, writeProjectFile,
} from '../api/projects';

export const DEFAULT_FILES = ['main.tex', 'references.bib'];

export interface FileBackend {
  list(): Promise<string[]>;
  read(filename: string): Promise<string>;
  /** Export must distinguish a failed read from a legitimate empty file. */
  readForExport(filename: string): Promise<string | Uint8Array>;
  save(filename: string, content: string): Promise<void>;
  create(filename: string): Promise<string>;
}

/**
 * Picks the backend for the project currently open.
 *
 * @param serverProjectId server project, or null for a local-only project
 * @param localProjectId  the local project id, when there is one
 */
export function fileBackend(
  serverProjectId: string | null,
  localProjectId: string | null,
): FileBackend | null {
  if (serverProjectId) return serverBackend(serverProjectId);
  if (localProjectId) return localBackend(localProjectId);
  return null;
}

function serverBackend(projectId: string): FileBackend {
  return {
    async list() {
      const files = await listProjectFiles(projectId);
      return files.map(f => f.filename);
    },
    read(filename) {
      // A file present in the listing but not yet written returns 404; an
      // empty document is the right answer either way.
      return readProjectFile(projectId, filename).catch(() => '');
    },
    readForExport: filename => readProjectFile(projectId, filename),
    save(filename, content) {
      return writeProjectFile(projectId, filename, content);
    },
    async create(filename) {
      await writeProjectFile(projectId, filename, '');
      return filename;
    },
  };
}

function localBackend(projectId: string): FileBackend {
  return {
    list: () => api.listTexFiles(projectId),
    read: (filename) => api.readTexFile(projectId, filename),
    readForExport: filename => api.readTexBinaryFile(projectId, filename, true),
    save: (filename, content) => api.saveTexFile(projectId, filename, content),
    create: (filename) => api.createTexFile(projectId, filename),
  };
}
