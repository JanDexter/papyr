import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { webApi } from '../../api/web';
import { putTexBinaryFile, putTexFile } from '../../lib/texFileStore';
import { clearWorkspaceStoreForTests } from '../../lib/webWorkspaceStore';

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await clearWorkspaceStoreForTests();
});

it('workspace JSON preserves text structure and arbitrary nested binary asset bytes', async () => {
  await clearWorkspaceStoreForTests();
  const project = await webApi.createTexProject('Backup');
  await putTexFile(project.id, 'chapters/introduction.tex', 'Unicode text: α');
  const bytes = new Uint8Array([0, 255, 128, 13, 10]);
  await putTexBinaryFile(project.id, 'figures/nested/chart.png', bytes);
  let exported: Blob | undefined;
  vi.stubGlobal('URL', {
    createObjectURL: vi.fn((blob: Blob) => { exported = blob; return 'blob:backup'; }),
    revokeObjectURL: vi.fn(),
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  await webApi.exportWorkspace('');
  const text = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = reject;
    reader.readAsText(exported!);
  });
  const backup = JSON.parse(text);
  expect(backup.texFiles[project.id]['chapters/introduction.tex']).toBe('Unicode text: α');
  expect(backup.texFiles[project.id]['figures/nested/chart.png']).toBeUndefined();
  const asset = backup.texBinaryFiles[project.id]['figures/nested/chart.png'];
  expect(asset.encoding).toBe('base64');
  expect(Array.from(atob(asset.data), c => c.charCodeAt(0))).toEqual(Array.from(bytes));
});
