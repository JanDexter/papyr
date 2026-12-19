import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompletionContext } from '@codemirror/autocomplete';
import { EditorState } from '@codemirror/state';
import { localChatCompletionStream } from '../../api/localAi';
import { createLatexCompletionSource } from '../../editor/latexCompletions';
import { parsePdfCreationYear } from '../../lib/pdfMetadata';
import { buildProjectZip, parseProjectZip } from '../../lib/projectZip';
import {
  deleteTexFileRecord, ensureTexFilesMigrated, putTexBinaryFile,
  readTexFileBytes, readTexFileContent, resetTexFileStoreForTests,
} from '../../lib/texFileStore';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function storedZip() {
  vi.stubGlobal('CompressionStream', undefined);
  return buildProjectZip([{ path: 'main.tex', data: 'Hello' }]);
}

describe('ZIP import boundaries', () => {
  it('rejects a stored entry whose data was corrupted in transit', async () => {
    const zip = await storedZip();
    zip[30 + 'main.tex'.length] ^= 1;
    await expect(parseProjectZip(zip)).rejects.toThrow();
  });

  it('rejects a stored entry whose declared size exceeds the archive', async () => {
    const zip = await storedZip();
    const view = new DataView(zip.buffer);
    const central = view.getUint32(zip.length - 22 + 16, true);
    view.setUint32(central + 20, zip.length + 100, true);
    view.setUint32(central + 24, zip.length + 100, true);
    await expect(parseProjectZip(zip)).rejects.toThrow();
  });

  it('ignores an EOCD signature embedded inside a valid ZIP comment', async () => {
    const zip = await storedZip();
    const comment = new Uint8Array(22);
    new DataView(comment.buffer).setUint32(0, 0x06054b50, true);
    new DataView(zip.buffer).setUint16(zip.length - 2, comment.length, true);
    const archive = new Uint8Array(zip.length + comment.length);
    archive.set(zip);
    archive.set(comment, zip.length);
    expect((await parseProjectZip(archive)).files).toEqual([
      { path: 'main.tex', binary: false, text: 'Hello' },
    ]);
  });

  it('preserves empty files and UTF-8 nested names', async () => {
    const zip = await buildProjectZip([
      { path: 'main.tex', data: '' },
      { path: '章节/été.tex', data: '你好' },
    ]);
    expect((await parseProjectZip(zip)).files).toEqual([
      { path: 'main.tex', binary: false, text: '' },
      { path: '章节/été.tex', binary: false, text: '你好' },
    ]);
  });

  it('rejects path traversal and preserves safe files', async () => {
    const zip = await buildProjectZip([
      { path: '../escape.tex', data: 'unsafe' },
      { path: 'folder/../../escape.tex', data: 'unsafe' },
      { path: 'main.tex', data: 'safe' },
    ]);
    expect((await parseProjectZip(zip)).files.map(f => f.path)).toEqual(['main.tex']);
  });
});

describe('streaming local AI boundaries', () => {
  const encoder = new TextEncoder();
  function fetchStream(stream: ReadableStream<Uint8Array>): typeof fetch {
    return vi.fn(async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }));
  }

  it('preserves Unicode tokens when UTF-8 bytes are fragmented across chunks', async () => {
    const bytes = encoder.encode('data: {"choices":[{"delta":{"content":"研究🧪"}}]}\r\n\r\ndata: [DONE]\r\n');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const tokens: string[] = [];
    expect(await localChatCompletionStream('http://localhost:8080', 'm', 'q', t => tokens.push(t), undefined, fetchStream(stream))).toBe('研究🧪');
    expect(tokens).toEqual(['研究🧪']);
  });

  it('surfaces an error sent as an SSE data frame instead of returning an empty answer', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"error":{"message":"model unloaded","type":"server_error"}}\n\n'));
        controller.close();
      },
    });
    await expect(localChatCompletionStream('http://localhost:8080', 'm', 'q', () => {}, undefined, fetchStream(stream))).rejects.toThrow(/model unloaded/i);
  });

  it('cancels an open response body when [DONE] arrives', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      },
      cancel,
    });
    await localChatCompletionStream('http://localhost:8080', 'm', 'q', () => {}, undefined, fetchStream(stream));
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe('TeX byte storage boundaries', () => {
  it('does not expose a deleted file through byte reads during an incomplete legacy migration', async () => {
    resetTexFileStoreForTests();
    vi.stubGlobal('indexedDB', new IDBFactory());
    localStorage.clear();
    localStorage.setItem('papyr:texFiles:edge', JSON.stringify({ 'main.tex': 'legacy' }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const add = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    await ensureTexFilesMigrated();
    add.mockRestore();
    await deleteTexFileRecord('edge', 'main.tex');
    expect(await readTexFileContent('edge', 'main.tex')).toBeUndefined();
    expect(await readTexFileBytes('edge', 'main.tex')).toBeUndefined();
  });

  it('copies binary input so later caller mutation does not alter persisted bytes', async () => {
    resetTexFileStoreForTests();
    vi.stubGlobal('indexedDB', new IDBFactory());
    localStorage.clear();
    const bytes = Uint8Array.of(0, 255, 42);
    await putTexBinaryFile('edge', 'image.png', bytes);
    bytes.fill(0);
    expect(await readTexFileBytes('edge', 'image.png')).toEqual(Uint8Array.of(0, 255, 42));
  });
});

describe('editor and metadata boundaries', () => {
  it('offers citations after two valid optional citation arguments', () => {
    const text = '\\citep[see][p. 42]{pap';
    const source = createLatexCompletionSource({
      getBibSource: () => '@article{paper, title={A paper}}',
      getDocumentSource: () => text,
    });
    const result = source(new CompletionContext(EditorState.create({ doc: text }), text.length, false));
    expect(result?.options.map(option => option.label)).toContain('paper');
  });

  it('replaces only the current key in a multi-label cleveref reference', () => {
    const text = '\\label{sec:first}\n\\label{sec:second}\n\\cref{sec:first, sec:s';
    const source = createLatexCompletionSource({ getBibSource: () => '', getDocumentSource: () => text });
    const result = source(new CompletionContext(EditorState.create({ doc: text }), text.length, false));
    expect(result?.options.map(option => option.label)).toContain('sec:second');
    expect(text.slice(result?.from)).toBe('sec:s');
  });

  it('does not extract a year from arbitrary digits embedded in malformed PDF dates', () => {
    expect(parsePdfCreationYear('D:1232025')).toBeNull();
  });
});
