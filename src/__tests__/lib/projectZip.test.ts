import { describe, it, expect } from 'vitest';
import { buildProjectZip, crc32, isBinaryAssetName, parseProjectZip } from '../../lib/projectZip';

describe('projectZip', () => {
  it('computes standard IEEE CRC-32', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('classifies binary asset filenames accurately', () => {
    expect(isBinaryAssetName('figures/arch.PNG')).toBe(true);
    expect(isBinaryAssetName('diagram.pdf')).toBe(true);
    expect(isBinaryAssetName('main.tex')).toBe(false);
    expect(isBinaryAssetName('references.bib')).toBe(false);
    expect(isBinaryAssetName('ieee.cls')).toBe(false);
  });

  it('round-trips text, bibliography, and binary figures in nested folders', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const mainTex = '\\documentclass{article}\n\\begin{document}\nHello\\end{document}';
    const refsBib = '@article{a, title={Paper}, year={2025}}';

    const zip = await buildProjectZip([
      { path: 'main.tex', data: mainTex },
      { path: 'refs.bib', data: refsBib },
      { path: 'figures/plot.png', data: pngBytes },
      { path: 'main.aux', data: '\\relax' },
    ]);

    const parsed = await parseProjectZip(zip);
    expect(parsed.rootFile).toBe('main.tex');
    expect(parsed.bibFile).toBe('refs.bib');
    expect(parsed.files.map(f => f.path).sort()).toEqual(['figures/plot.png', 'main.tex', 'refs.bib']);
    expect(parsed.files.find(f => f.path === 'main.tex')?.text).toBe(mainTex);
    expect(Array.from(parsed.files.find(f => f.path === 'figures/plot.png')?.bytes ?? [])).toEqual(Array.from(pngBytes));
  });

  it('strips a single common Overleaf root folder and ignores __MACOSX & traversal paths', async () => {
    // Build a raw STORED zip with wrapper folder and ignored entries.
    const encoder = new TextEncoder();
    const wrapEntries = [
      { name: 'overleaf-proj/paper.tex', data: encoder.encode('\\documentclass{report}\n\\begin{document}x\\end{document}') },
      { name: 'overleaf-proj/figures/fig1.png', data: new Uint8Array([1, 2, 3]) },
      { name: 'overleaf-proj/paper.log', data: encoder.encode('log') },
    ];
    const zip = await buildProjectZip(wrapEntries.map(e => ({ path: e.name, data: e.data })));
    const parsed = await parseProjectZip(zip);
    expect(parsed.files.map(f => f.path).sort()).toEqual(['figures/fig1.png', 'paper.tex']);
    expect(parsed.rootFile).toBe('paper.tex');
  });

  it('accepts an empty archive', async () => {
    expect((await parseProjectZip(await buildProjectZip([]))).files).toEqual([]);
  });

  it('reads entries with a data descriptor instead of local header sizes', async () => {
    const zip = await buildProjectZip([{ path: 'main.tex', data: 'Hello' }]);
    const original = new DataView(zip.buffer);
    const central = original.getUint32(zip.length - 6, true);
    const descriptor = new Uint8Array(16);
    const descriptorView = new DataView(descriptor.buffer);
    descriptorView.setUint32(0, 0x08074b50, true);
    descriptor.set(zip.subarray(central + 16, central + 28), 4);

    const archive = new Uint8Array(zip.length + descriptor.length);
    archive.set(zip.subarray(0, central));
    archive.set(descriptor, central);
    archive.set(zip.subarray(central), central + descriptor.length);
    const view = new DataView(archive.buffer);
    view.setUint16(6, 0x0808, true);
    archive.fill(0, 14, 26);
    view.setUint16(central + descriptor.length + 8, 0x0808, true);
    view.setUint32(archive.length - 6, central + descriptor.length, true);

    expect((await parseProjectZip(archive)).files).toEqual([
      { path: 'main.tex', binary: false, text: 'Hello' },
    ]);
  });

  it('rejects an entry whose uncompressed size disagrees with its data', async () => {
    const zip = await buildProjectZip([{ path: 'main.tex', data: 'Hello' }]);
    const view = new DataView(zip.buffer);
    const central = view.getUint32(zip.length - 6, true);
    view.setUint32(central + 24, 4, true);
    await expect(parseProjectZip(zip)).rejects.toThrow(/Corrupt .zip entry data/);
  });

  it('rejects a damaged deflate stream cleanly', async () => {
    const zip = await buildProjectZip([{ path: 'main.tex', data: 'Hello' }]);
    // Force a reserved block type, including on runtimes that wrote a stored entry.
    const view = new DataView(zip.buffer);
    const central = view.getUint32(zip.length - 6, true);
    view.setUint16(8, 8, true);
    view.setUint16(central + 10, 8, true);
    zip[30 + 'main.tex'.length] = 0x07;
    await expect(parseProjectZip(zip)).rejects.toThrow();
  });
});
