import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { indexDocument, parseBib } from '../core';
import { useAppStore } from '../store/useAppStore';

export const LATEX_COMPLETIONS: Completion[] = [
  { label: '\\section{}', type: 'keyword' },
  { label: '\\subsection{}', type: 'keyword' },
  { label: '\\subsubsection{}', type: 'keyword' },
  { label: '\\cite{}', type: 'function', detail: 'Citation' },
  { label: '\\ref{}', type: 'function', detail: 'Cross-reference' },
  { label: '\\eqref{}', type: 'function', detail: 'Equation reference' },
  { label: '\\label{}', type: 'function' },
  { label: '\\includegraphics[width=0.8\\textwidth]{}', type: 'function', detail: 'Figure' },
  { label: '\\textbf{}', type: 'function' },
  { label: '\\textit{}', type: 'function' },
  { label: '\\begin{figure}', type: 'keyword' },
  { label: '\\begin{table}', type: 'keyword' },
  { label: '\\begin{equation}', type: 'keyword' },
  { label: '\\footnote{}', type: 'function' },
  { label: '\\printbibliography', type: 'keyword' },
  { label: '\\maketitle', type: 'keyword' },
  { label: '\\tableofcontents', type: 'keyword' },
];

export interface LatexCompletionSources {
  getBibSource: () => string;
  getDocumentSource: () => string;
}

interface CiteCandidate {
  key: string;
  author: string;
  year: string;
  title: string;
}

function collectCiteCandidates(bibSource: string): CiteCandidate[] {
  const byKey = new Map<string, CiteCandidate>();

  if (bibSource.trim()) {
    try {
      for (const entry of parseBib(bibSource)) {
        const lower = entry.key.toLowerCase();
        byKey.set(lower, {
          key: entry.key,
          author: entry.fields.author ?? '',
          year: entry.fields.year ?? '',
          title: entry.fields.title ?? '',
        });
      }
    } catch {
      // Ignore partial parse errors while the user edits references.bib.
    }
  }

  for (const c of useAppStore.getState().citations) {
    const lower = c.bibtexKey.toLowerCase();
    const existing = byKey.get(lower);
    byKey.set(lower, {
      key: existing?.key ?? c.bibtexKey,
      author: existing?.author || c.author || '',
      year: existing?.year || (c.year ? String(c.year) : ''),
      title: existing?.title || c.title || '',
    });
  }

  return Array.from(byKey.values());
}

function collectLabelCandidates(docSource: string): Array<{ key: string; detail: string }> {
  const numbers: Record<string, string> = {};
  if (docSource.trim()) {
    try {
      const rawLabels = indexDocument(docSource).labels as Record<string, string> | Map<string, string> | undefined;
      if (rawLabels instanceof Map) {
        for (const [k, v] of rawLabels.entries()) numbers[k] = v;
      } else if (rawLabels && typeof rawLabels === 'object') {
        Object.assign(numbers, rawLabels);
      }
    } catch {
      // Fall back to direct regex extraction below.
    }
  }

  const seen = new Map<string, string>();
  for (const [label, num] of Object.entries(numbers)) {
    seen.set(label, num);
  }

  const re = /\\label\{([^}\s]+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(docSource)) !== null) {
    const key = m[1].trim();
    if (key && !seen.has(key)) {
      seen.set(key, '');
    }
  }

  return Array.from(seen.entries()).map(([key, num]) => ({
    key,
    detail: num ? `Ref ${num}` : 'Label',
  }));
}

function currentKeyStart(match: { from: number; text: string }): number {
  const delimiter = Math.max(match.text.lastIndexOf('{'), match.text.lastIndexOf(','));
  const key = match.text.slice(delimiter + 1).trimStart();
  return match.from + match.text.length - key.length;
}

export function createLatexCompletionSource(sources: LatexCompletionSources) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const citeMatch = ctx.matchBefore(
      /\\(?:cite|citep|citet|autocite|parencite|textcite)(?:\[[^\]]*\]){0,2}\{[^}]*$/,
    );
    if (citeMatch) {
      const from = currentKeyStart(citeMatch);

      const options: Completion[] = collectCiteCandidates(sources.getBibSource()).map(c => ({
        label: c.key,
        type: 'constant',
        detail: [c.author, c.year].filter(Boolean).join(', ') || 'Citation',
        info: c.title || undefined,
      }));
      if (options.length === 0) return null;
      return { from, options, validFor: /^[\w.:-]*$/ };
    }

    const refMatch = ctx.matchBefore(/\\(?:ref|eqref|pageref|autoref|cref|Cref)\{[^}]*$/);
    if (refMatch) {
      const from = currentKeyStart(refMatch);
      const options: Completion[] = collectLabelCandidates(sources.getDocumentSource()).map(l => ({
        label: l.key,
        type: 'variable',
        detail: l.detail,
      }));
      if (options.length === 0) return null;
      return { from, options, validFor: /^[\w.:-]*$/ };
    }

    const word = ctx.matchBefore(/\\[\w]*/);
    if (!word || (word.from === word.to && !ctx.explicit)) return null;
    const citCompletions: Completion[] = collectCiteCandidates(sources.getBibSource()).map(c => ({
      label: `\\cite{${c.key}}`,
      type: 'function',
      detail: [c.author, c.year].filter(Boolean).join(', ') || 'Citation',
      info: c.title || undefined,
    }));
    return { from: word.from, options: [...LATEX_COMPLETIONS, ...citCompletions] };
  };
}
