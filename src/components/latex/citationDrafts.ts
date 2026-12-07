import type { TexProject } from '../../api';
import { fileBackend, type FileBackend } from '../../editor/projectFiles';
import { maskLatexComments } from '../../editor/citationLinks';

export interface CitationDraftLocation {
  projectId: string;
  projectName: string;
  file: string;
  key: string;
  from: number;
  to: number;
  line: number;
  excerpt: string;
}

/** Match citation commands in source, with offsets pointing into the unmodified editor text. */
export function citationUses(
  source: string, keys: ReadonlySet<string>, project: TexProject, file: string,
): CitationDraftLocation[] {
  const mask = (value: string) => value.replace(/[^\r\n]/g, ' ');
  const scanned = maskLatexComments(source)
    .replace(/\\begin\s*\{(verbatim\*?|lstlisting|minted)\}[\s\S]*?(?:\\end\s*\{\1\}|$)/g, mask)
    .replace(/\\verb\*?([^A-Za-z\s])([^\r\n]*?)(?:\1|(?=\r?$))/gm, mask);
  const hits: CitationDraftLocation[] = [];
  let line = 1;
  let lineStart = 0;
  let nextNewline = scanned.indexOf('\n');
  const commands = /\\\\|\\(?:cite(?:alp|alt|author|yearpar|year|num|p|t)?|[Aa]utocite|[Pp]arencite|[Tt]extcite|[Ff]ootcite|[Ff]ullcite|[Ss]martcite|[Ss]upercite)\*?\s*(?:\[[^\]]*\]\s*){0,2}\{([^{}]+)\}/g;
  for (const match of scanned.matchAll(commands)) {
    if (!match[1]) continue;
    const key = match[1].split(',').map(value => value.trim()).find(value => keys.has(value));
    if (!key) continue;
    const from = match.index;
    while (nextNewline >= 0 && nextNewline < from) {
      line++;
      lineStart = nextNewline + 1;
      nextNewline = scanned.indexOf('\n', lineStart);
    }
    hits.push({
      projectId: project.id,
      projectName: project.name,
      file, key, from, to: from + match[0].length, line,
      excerpt: source.slice(lineStart, nextNewline === -1 ? source.length : nextNewline).trim(),
    });
  }
  return hits;
}

export async function findCitationDrafts(
  project: TexProject, keys: ReadonlySet<string>, backend: FileBackend | null = fileBackend(null, project.id),
  live?: { file: string; source: string },
): Promise<CitationDraftLocation[]> {
  if (!backend) return [];
  const filenames = (await backend.list()).filter(name => /\.tex$/i.test(name)).sort();
  const sources = await Promise.all(filenames.map(async file => {
    const source = live?.file === file ? live.source : await backend.read(file);
    return citationUses(source, keys, project, file);
  }));
  return sources.flat();
}
