import { describe, expect, it } from 'vitest';
import type { TexProject } from '../../api';
import { citationUses } from './citationDrafts';

const project: TexProject = { id: 'draft', name: 'Draft', rootFile: 'main.tex', bibFile: 'references.bib', createdAt: '' };
const keys = new Set(['paper']);

describe('reverse citation locations', () => {
  it('locates the exact commands and original offsets, including repeated and multi-key citations', () => {
    const source = 'Intro. \\cite{paperlong}\r\nContext \\citep[see][p. 4]{other,paper}.\r\nMore \\Textcite*{paper}.';
    const locations = citationUses(source, keys, project, 'chapter.tex');
    expect(locations.map(({ from, to, line }) => [source.slice(from, to), line])).toEqual([
      ['\\citep[see][p. 4]{other,paper}', 2],
      ['\\Textcite*{paper}', 3],
    ]);
    expect(locations[1]).toMatchObject({ projectId: 'draft', projectName: 'Draft', file: 'chapter.tex', excerpt: 'More \\Textcite*{paper}.' });
  });

  it('ignores comments, bibliography-only mentions, literal blocks, and escaped commands', () => {
    const source = [
      '% \\cite{paper}', '\\nocite{paper}', '\\bibitem{paper}', '\\verb|\\cite{paper}|',
      '\\begin{verbatim}', '\\cite{paper}', '\\end{verbatim}', '\\\\cite{paper}',
      'An escaped \\% and a real \\cite% comment', '{paper}.',
    ].join('\n');
    const locations = citationUses(source, keys, project, 'main.tex');
    expect(locations).toHaveLength(1);
    expect(locations[0]).toMatchObject({ line: 9, key: 'paper' });
  });
});
