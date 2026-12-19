import { describe, it, expect, vi, beforeEach } from 'vitest';

const listProjectFiles = vi.fn();
const readProjectFile = vi.fn();
const writeProjectFile = vi.fn();

const listTexFiles = vi.fn();
const readTexFile = vi.fn();
const saveTexFile = vi.fn();
const createTexFile = vi.fn();

vi.mock('../../api/projects', () => ({
  listProjectFiles: (...a: unknown[]) => listProjectFiles(...a),
  readProjectFile: (...a: unknown[]) => readProjectFile(...a),
  writeProjectFile: (...a: unknown[]) => writeProjectFile(...a),
}));

vi.mock('../../api', () => ({
  api: {
    listTexFiles: (...a: unknown[]) => listTexFiles(...a),
    readTexFile: (...a: unknown[]) => readTexFile(...a),
    saveTexFile: (...a: unknown[]) => saveTexFile(...a),
    createTexFile: (...a: unknown[]) => createTexFile(...a),
  },
}));

const { fileBackend } = await import('../../editor/projectFiles');

beforeEach(() => vi.clearAllMocks());

describe('fileBackend', () => {
  it('has no backend when neither project exists', () => {
    expect(fileBackend(null, null)).toBeNull();
  });

  it('uses local storage for a local-only project', async () => {
    listTexFiles.mockResolvedValue(['main.tex']);
    readTexFile.mockResolvedValue('local content');

    const backend = fileBackend(null, 'local-1')!;
    expect(await backend.list()).toEqual(['main.tex']);
    expect(await backend.read('main.tex')).toBe('local content');
    expect(listTexFiles).toHaveBeenCalledWith('local-1');
    expect(listProjectFiles).not.toHaveBeenCalled();
  });

  it('uses the server when the project is shared, never local storage', async () => {
    // This is the property that matters: a document opened through a share
    // link has no local copy, so falling back to local storage would show
    // this machine's own main.tex in place of someone else's document.
    listProjectFiles.mockResolvedValue([{ filename: 'main.tex', updated_at: 'x' }]);
    readProjectFile.mockResolvedValue('server content');

    const backend = fileBackend('server-1', 'local-1')!;
    expect(await backend.list()).toEqual(['main.tex']);
    expect(await backend.read('main.tex')).toBe('server content');

    expect(listProjectFiles).toHaveBeenCalledWith('server-1');
    expect(readProjectFile).toHaveBeenCalledWith('server-1', 'main.tex');
    expect(listTexFiles).not.toHaveBeenCalled();
    expect(readTexFile).not.toHaveBeenCalled();
  });

  it('writes a shared project back to the server, not to disk', async () => {
    writeProjectFile.mockResolvedValue(undefined);
    const backend = fileBackend('server-1', 'local-1')!;
    await backend.save('main.tex', 'edited');
    expect(writeProjectFile).toHaveBeenCalledWith('server-1', 'main.tex', 'edited');
    expect(saveTexFile).not.toHaveBeenCalled();
  });

  it('treats a missing server file as empty rather than failing the load', async () => {
    readProjectFile.mockRejectedValue(new Error('404'));
    const backend = fileBackend('server-1', null)!;
    expect(await backend.read('missing.tex')).toBe('');
    await expect(backend.readForExport('missing.tex')).rejects.toThrow('404');
  });

  it('creates a server file by writing it empty', async () => {
    writeProjectFile.mockResolvedValue(undefined);
    const backend = fileBackend('server-1', null)!;
    expect(await backend.create('chapter2.tex')).toBe('chapter2.tex');
    expect(writeProjectFile).toHaveBeenCalledWith('server-1', 'chapter2.tex', '');
  });

  it('creates a local file through the local API', async () => {
    createTexFile.mockResolvedValue('chapter2.tex');
    const backend = fileBackend(null, 'local-1')!;
    expect(await backend.create('chapter2.tex')).toBe('chapter2.tex');
    expect(createTexFile).toHaveBeenCalledWith('local-1', 'chapter2.tex');
    expect(writeProjectFile).not.toHaveBeenCalled();
  });

  it('prefers the server even with no local project', async () => {
    listProjectFiles.mockResolvedValue([]);
    const backend = fileBackend('server-1', null)!;
    expect(await backend.list()).toEqual([]);
    expect(listProjectFiles).toHaveBeenCalledWith('server-1');
  });
});
