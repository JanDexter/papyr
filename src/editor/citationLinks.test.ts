import { describe, expect, it } from 'vitest';
import { enableCitationLinks } from './citationLinks';

const tex = (...lines: string[]) => lines.join('\n');

describe('enableCitationLinks', () => {
  it('loads hyperref after other packages and leaves the rest of the source alone', () => {
    const source = tex(
      String.raw`\documentclass{article}`,
      String.raw`\usepackage[numbers]{natbib}`,
      String.raw`\title{Test draft}`,
      String.raw`\begin{document}Evidence \cite{paper}.\end{document}`,
    );
    const enabled = enableCitationLinks(source)!;
    expect(enabled).toContain(String.raw`\usepackage[hidelinks]{hyperref}`);
    expect(enabled).toContain(String.raw`\usepackage[numbers]{natbib}`);
    const lines = enabled.split('\n');
    expect(lines[3]).toContain('hidelinks');
    expect(lines.filter(line => !line.includes('hidelinks')).join('\n')).toBe(source);
    expect(enableCitationLinks(enabled)).toBeNull();
  });

  it('ignores commented directives, escaped percent signs and a document start inside a macro', () => {
    const source = tex(
      String.raw`% \documentclass{book}`,
      String.raw`\documentclass{article}`,
      String.raw`% \usepackage{hyperref}`,
      String.raw`\newcommand{\placeholder}{\begin{document}}`,
      String.raw`\title{Growth of 15\%}`,
      String.raw`  \begin % keep this comment`,
      String.raw`  {document}`,
      String.raw`\end{document}`,
    ).replace(/\n/g, '\r\n');
    const enabled = enableCitationLinks(source)!;
    expect(enabled.indexOf('hidelinks')).toBeGreaterThan(enabled.indexOf('Growth of'));
    expect(enabled.indexOf('hidelinks')).toBeLessThan(enabled.indexOf('keep this comment'));
    expect(enabled.replace(/^[^\r\n]*hidelinks[^\r\n]*\r\n/m, '')).toBe(source);
  });

  it('inserts after a conditional containing a false document start', () => {
    const source = tex(
      String.raw`\documentclass{article}`,
      String.raw`\iffalse\begin{document}\fi`,
      String.raw`\begin{document}Text.\end{document}`,
    );
    const enabled = enableCitationLinks(source)!;
    expect(enabled.split('\n')[2]).toContain('hidelinks');
  });

  it.each([
    String.raw`\usepackage[colorlinks]{url,hyperref}`,
    String.raw`\RequirePackage[draft]{hyperref}`,
    String.raw`\usepackage{nohyperref}`,
    String.raw`\usepackage[backend=bibtex,hyperref = false]{biblatex}`,
  ])('preserves an existing hyperref choice in %s', preamble => {
    expect(enableCitationLinks(tex(
      String.raw`\documentclass{article}`,
      preamble,
      String.raw`\begin{document}\end{document}`,
    ))).toBeNull();
  });

  it.each([
    String.raw`\section{Included chapter}`,
    String.raw`\documentclass{article}\input{document-body}`,
    String.raw`% \documentclass{article}` + '\n' + String.raw`\begin{document}\end{document}`,
    String.raw`\documentclass{beamer}\begin{document}\end{document}`,
  ])('leaves unsupported document structures untouched', source => {
    expect(enableCitationLinks(source)).toBeNull();
  });
});
