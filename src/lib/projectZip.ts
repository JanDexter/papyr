/**
 * Pure TypeScript Overleaf-compatible ZIP reader & writer with zero dependencies.
 *
 * Uses IEEE CRC-32 + standard Web CompressionStream/DecompressionStream
 * (`deflate-raw`, method 8) with STORED (method 0) fallback.
 */

const BINARY_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico',
  'pdf', 'eps', 'ttf', 'otf', 'woff', 'woff2',
]);

const IGNORED_AUX_SUFFIXES = [
  '.aux', '.log', '.out', '.toc', '.bbl', '.blg',
  '.fls', '.fdb_latexmk', '.synctex', '.synctex.gz', '.lof', '.lot',
];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function isBinaryAssetName(filename: string): boolean {
  const clean = filename.toLowerCase();
  const dot = clean.lastIndexOf('.');
  if (dot < 0) return false;
  return BINARY_EXTENSIONS.has(clean.slice(dot + 1));
}

function normalizeZipPath(raw: string): string | null {
  let p = raw.replace(/\\/g, '/').trim();
  while (p.startsWith('./') || p.startsWith('/')) {
    p = p.startsWith('./') ? p.slice(2) : p.slice(1);
  }
  if (!p || p.endsWith('/')) return null;
  if (p.includes(':') || p.includes('\0')) return null;
  const parts = p.split('/');
  if (parts.some(seg => !seg || seg === '.' || seg === '..')) return null;
  const lower = p.toLowerCase();
  if (
    lower.startsWith('__macosx/')
    || lower.startsWith('.git/')
    || lower.endsWith('/.ds_store')
    || lower === '.ds_store'
  ) {
    return null;
  }
  if (IGNORED_AUX_SUFFIXES.some(ext => lower.endsWith(ext))) {
    return null;
  }
  return p;
}

async function runStream(
  stream: ReadableWritablePair<Uint8Array, Uint8Array>,
  input: Uint8Array,
  expectedSize?: number,
): Promise<Uint8Array> {
  // Pipe both halves together so corrupt deflate data cannot leave a separate
  // writer promise rejecting after the reader has already failed.
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(input));
      controller.close();
    },
  });
  const chunks: Uint8Array[] = [];
  const reader = source.pipeThrough(stream).getReader();
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (expectedSize !== undefined && total > expectedSize) {
      await reader.cancel();
      throw new Error('Corrupt .zip entry data exceeds the declared size');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

async function deflateRaw(input: Uint8Array): Promise<{ method: 0 | 8; data: Uint8Array }> {
  if (typeof CompressionStream === 'function' && input.length > 0) {
    try {
      const compressed = await runStream(new CompressionStream('deflate-raw'), input);
      return { method: 8, data: compressed };
    } catch {
      // Fallback to STORED when deflate-raw is unsupported by the runtime.
    }
  }
  return { method: 0, data: input };
}

async function inflateRaw(input: Uint8Array, expectedSize: number): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('This runtime does not support deflate-raw decompression for .zip files.');
  }
  return runStream(new DecompressionStream('deflate-raw'), input, expectedSize);
}

export interface ProjectZipInputEntry {
  path: string;
  data: string | Uint8Array;
}

export async function buildProjectZip(entries: ProjectZipInputEntry[]): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let localOffset = 0;
  let count = 0;

  for (const entry of entries) {
    const cleanPath = normalizeZipPath(entry.path);
    if (!cleanPath) continue;
    const raw = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data;
    const pathBytes = encoder.encode(cleanPath);
    const crc = crc32(raw);
    const { method, data } = await deflateRaw(raw);

    // Local file header (30 bytes + filename)
    const lfh = new Uint8Array(30 + pathBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);          // version needed
    lv.setUint16(6, 0x0800, true);      // UTF-8 filename flag
    lv.setUint16(8, method, true);      // compression method
    lv.setUint16(10, 0, true);          // mod time
    lv.setUint16(12, 0x5421, true);     // mod date
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, pathBytes.length, true);
    lv.setUint16(28, 0, true);
    lfh.set(pathBytes, 30);

    // Central directory header (46 bytes + filename)
    const cdh = new Uint8Array(46 + pathBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, pathBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, localOffset, true);
    cdh.set(pathBytes, 46);

    localChunks.push(lfh, data);
    centralChunks.push(cdh);
    localOffset += lfh.length + data.length;
    count++;
  }

  const centralSize = centralChunks.reduce((s, c) => s + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, count, true);
  ev.setUint16(10, count, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, localOffset, true);
  ev.setUint16(20, 0, true);

  const totalSize = localOffset + centralSize + eocd.length;
  const archive = new Uint8Array(totalSize);
  let pos = 0;
  for (const chunk of localChunks) {
    archive.set(chunk, pos);
    pos += chunk.length;
  }
  for (const chunk of centralChunks) {
    archive.set(chunk, pos);
    pos += chunk.length;
  }
  archive.set(eocd, pos);
  return archive;
}

export interface ParsedZipProject {
  files: Array<{ path: string; binary: boolean; text?: string; bytes?: Uint8Array }>;
  rootFile: string;
  bibFile: string;
}

function findEocdOffset(view: DataView): number {
  const minOffset = Math.max(0, view.byteLength - 22 - 65535);
  for (let i = view.byteLength - 22; i >= minOffset; i--) {
    if (
      view.getUint32(i, true) === 0x06054b50
      && i + 22 + view.getUint16(i + 20, true) === view.byteLength
      && view.getUint32(i + 16, true) + view.getUint32(i + 12, true) === i
    ) {
      return i;
    }
  }
  return -1;
}

export async function parseProjectZip(zipBytes: Uint8Array): Promise<ParsedZipProject> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const eocdOffset = findEocdOffset(view);
  if (eocdOffset < 0) {
    throw new Error('Invalid .zip file (missing central directory)');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder('utf-8');

  const rawEntries: Array<{ path: string; data: Uint8Array }> = [];
  let cursor = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > eocdOffset || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error('Corrupt .zip central directory entry');
    }
    const method = view.getUint16(cursor + 10, true);
    const expectedCrc = view.getUint32(cursor + 16, true);
    const compSize = view.getUint32(cursor + 20, true);
    const rawSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const lfhOffset = view.getUint32(cursor + 42, true);
    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen;
    if (nextCursor > eocdOffset) {
      throw new Error('Corrupt .zip central directory entry');
    }
    const rawName = decoder.decode(zipBytes.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor = nextCursor;

    const cleanPath = normalizeZipPath(rawName);
    if (!cleanPath) continue;

    if (lfhOffset + 30 > cdOffset || view.getUint32(lfhOffset, true) !== 0x04034b50) {
      throw new Error(`Corrupt .zip entry header for ${cleanPath}`);
    }
    const localNameLen = view.getUint16(lfhOffset + 26, true);
    const localExtraLen = view.getUint16(lfhOffset + 28, true);
    const dataStart = lfhOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > cdOffset) {
      throw new Error(`Corrupt .zip entry size for ${cleanPath}`);
    }
    const compSlice = zipBytes.subarray(dataStart, dataStart + compSize);

    let uncompressed: Uint8Array;
    if (method === 0) {
      uncompressed = new Uint8Array(compSlice);
    } else if (method === 8) {
      uncompressed = await inflateRaw(compSlice, rawSize);
    } else {
      throw new Error(`Unsupported compression method (${method}) for ${cleanPath}`);
    }

    if (uncompressed.length !== rawSize || crc32(uncompressed) !== expectedCrc) {
      throw new Error(`Corrupt .zip entry data for ${cleanPath}`);
    }
    rawEntries.push({ path: cleanPath, data: uncompressed });
  }

  // Strip a single common root folder (e.g. `my-overleaf-project/main.tex` -> `main.tex`).
  if (rawEntries.length > 0 && rawEntries.every(e => e.path.includes('/'))) {
    const firstRoot = rawEntries[0].path.slice(0, rawEntries[0].path.indexOf('/') + 1);
    if (firstRoot && rawEntries.every(e => e.path.startsWith(firstRoot))) {
      for (const entry of rawEntries) {
        entry.path = entry.path.slice(firstRoot.length);
      }
    }
  }

  const parsedFiles = rawEntries
    .filter(e => e.path.length > 0)
    .map(entry => {
      const binary = isBinaryAssetName(entry.path);
      return binary
        ? { path: entry.path, binary: true, bytes: entry.data }
        : { path: entry.path, binary: false, text: decoder.decode(entry.data) };
    });

  const texFiles = parsedFiles.filter(f => !f.binary && f.path.toLowerCase().endsWith('.tex'));
  const mainCandidate = texFiles.find(f => f.path.toLowerCase() === 'main.tex')
    ?? texFiles.find(f => (f.text ?? '').includes('\\documentclass'))
    ?? texFiles[0];
  const bibCandidate = parsedFiles.find(f => f.path.toLowerCase() === 'references.bib')
    ?? parsedFiles.find(f => f.path.toLowerCase().endsWith('.bib'));

  return {
    files: parsedFiles,
    rootFile: mainCandidate?.path ?? 'main.tex',
    bibFile: bibCandidate?.path ?? 'references.bib',
  };
}
