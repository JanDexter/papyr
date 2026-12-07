import type { Citation, Document, Highlight } from '../api/types';

type Passage = Pick<Highlight, 'page' | 'text' | 'x' | 'y' | 'w' | 'h' | 'quotePrefix' | 'quoteSuffix'>;

/** Allow subpixel differences after the same PDF is rendered at another zoom. */
export function sameCitationPassage(a: Passage, b: Passage): boolean {
  if (a.page !== b.page || a.text !== b.text
    || a.quotePrefix !== b.quotePrefix || a.quoteSuffix !== b.quoteSuffix) return false;
  const tolerance = Math.min(0.002, Math.min(a.w, a.h, b.w, b.h) / 5);
  return (['x', 'y', 'w', 'h'] as const).every(field => Math.abs(a[field] - b[field]) <= tolerance);
}

const TEX_ESCAPES: Record<string, string> = {
  '\\': '\\textbackslash{}', '{': '\\{', '}': '\\}', '#': '\\#', '$': '\\$',
  '%': '\\%', '&': '\\&', _: '\\_', '^': '\\textasciicircum{}', '~': '\\textasciitilde{}',
};

function escapeBibtexField(text: string): string {
  return text.replace(/[\\{}#$%&_^~]/g, char => TEX_ESCAPES[char]);
}

export function draftCitationForHighlight(
  document: Document, highlight: Highlight, citations: readonly Citation[],
): Citation {
  const author = document.author || 'Unknown';
  const title = document.title || 'Unknown';
  const year = document.year || 2024;
  const authorPart = author.trim().split(/\s+/, 1)[0].normalize('NFKD').toLowerCase()
    .replace(/[^a-z]/g, '').slice(0, 24) || 'unknown';
  const usedKeys = new Set(citations.map(c => c.bibtexKey.toLowerCase()));
  const prefix = authorPart + year + 'p' + highlight.page + '-';
  let id: string;
  let key: string;
  do {
    id = crypto.randomUUID();
    key = prefix + id.replace(/-/g, '').slice(0, 12);
  } while (usedKeys.has(key));

  return {
    id, docId: document.id, highlightId: highlight.id, bibtexKey: key,
    author, title, year, format: 'bibtex', createdAt: highlight.createdAt,
    rawBibtex: '@article{' + key + ',\n  author = {' + escapeBibtexField(author)
      + '},\n  title = {' + escapeBibtexField(title) + '},\n  year = {' + year + '}\n}',
  };
}
