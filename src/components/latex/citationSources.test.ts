import { describe, expect, it } from 'vitest';
import type { Citation, Document, Highlight } from '../../api';
import { parseBib } from '../../core';
import type { FileBackend } from '../../editor/projectFiles';
import { matchCitationReferences, readCitationReferences, resolveCitationSources } from './citationSources';

const document: Document = {
  id: 'paper', title: 'The source', author: 'A. Author', year: 2020,
  filePath: 'source.pdf', indexedAt: '', contentHash: '', blobSyncedAt: null,
};
const highlight: Highlight = {
  id: 'source-clip', docId: document.id, text: 'Exact passage', page: 2,
  x: .2, y: .5, w: .3, h: .03, color: 'yellow', quotePrefix: '', quoteSuffix: '', createdAt: '',
};
const rawBibtex = '@article{author2020, author={A. Author}, title={The source}, year={2020}}';
const citation: Citation = {
  id: 'citation', docId: document.id, highlightId: highlight.id, bibtexKey: 'author2020',
  title: document.title, author: document.author, year: document.year, format: 'bibtex', rawBibtex, createdAt: '',
};

describe('compiled citation source identity', () => {
  it('rejects duplicate keys and keys reused for a different bibliography entry', () => {
    const entries = parseBib(rawBibtex);
    expect(matchCitationReferences(entries, [citation])).toEqual(new Map([[citation.bibtexKey, citation.id]]));
    expect(matchCitationReferences([...entries, ...entries], [citation]).size).toBe(0);
    expect(matchCitationReferences(entries, [citation, { ...citation, id: 'another', bibtexKey: 'AUTHOR2020' }]).size).toBe(0);
    expect(matchCitationReferences(parseBib(rawBibtex.replace('The source', 'Another paper')), [citation]).size).toBe(0);
  });

  it('uses only declared bibliography files and excludes manually redefined keys', async () => {
    const files = {
      'main.tex': '% \\bibliography{unused}\n\\input{chapter}',
      'chapter.tex': '\\bibliography{refs}',
      'refs.bib': rawBibtex,
      'unused.bib': rawBibtex,
    };
    const backend = {
      list: async () => Object.keys(files),
      read: async (filename: keyof typeof files) => files[filename],
    } as FileBackend;
    expect((await readCitationReferences(backend, [citation])).size).toBe(1);
    files['chapter.tex'] += '\n\\bibitem[Author]{author2020} A different work';
    expect((await readCitationReferences(backend, [citation])).size).toBe(0);
    files['chapter.tex'] = '';
    expect((await readCitationReferences(backend, [citation])).size).toBe(0);
  });

  it('can open a legacy document without a saved passage and drops missing documents', () => {
    const matched = new Map([[citation.bibtexKey, citation.id]]);
    expect(resolveCitationSources(matched, [citation], [document], [highlight]).get(citation.bibtexKey))
      .toEqual({ document, highlight });
    expect(resolveCitationSources(matched, [{ ...citation, highlightId: '' }], [document], []).get(citation.bibtexKey))
      .toEqual({ document, highlight: null });
    expect(resolveCitationSources(matched, [citation], [], [highlight]).size).toBe(0);
  });
});
