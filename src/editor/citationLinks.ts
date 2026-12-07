const GUARDED_HYPERREF = String.raw`\csname @ifpackageloaded\endcsname{hyperref}{}{\usepackage[hidelinks]{hyperref}}`;

// Keep offsets into the original text and ignore escaped percent signs.
export function maskLatexComments(source: string): string {
  return source.replace(/\\[^\r\n]|%[^\r\n]*/g, token =>
    token.startsWith('%') ? ' '.repeat(token.length) : token,
  );
}

/**
 * Builds the explicit editor edit to enable linked citations in a root file.
 * Load hyperref after the project's other packages (such as natbib), while
 * preserving any setup already loaded by the document class or another file.
 * Unrecognized preambles and explicit hyperref settings stay untouched.
 */
export function enableCitationLinks(source: string): string | null {
  const masked = maskLatexComments(source);
  const tokens = /\\([A-Za-z@]+|[^\r\n])|([{}])/g;
  // An inactive TeX branch can contain a literal \begin{document}.
  const conditional = /^if(?:cat|num|dim|odd|vmode|hmode|mmode|inner|void|hbox|vbox|x|eof|true|false|case|defined|csname|fontchar|incsname)?$/;
  let depth = 0;
  let conditionalDepth = 0;
  let hasDocumentClass = false;
  for (const token of masked.matchAll(tokens)) {
    if (token[2]) {
      depth += token[2] === '{' ? 1 : -1;
      if (depth < 0) return null;
      continue;
    }
    if (depth !== 0) continue;

    const [command, name] = token;
    if (conditional.test(name)) {
      conditionalDepth += 1;
      continue;
    }
    if (name === 'fi') {
      conditionalDepth -= 1;
      if (conditionalDepth < 0) return null;
      continue;
    }
    if (conditionalDepth > 0) continue;

    const rest = masked.slice(token.index + command.length);
    if (name === 'documentclass' || name === 'usepackage' || name === 'RequirePackage') {
      const args = /^\s*(?:\[([^\]]*)\]\s*)?\{([^{}]+)\}/.exec(rest);
      if (!args) continue;
      const names = args[2].split(',').map(part => part.trim());
      if (name === 'documentclass') {
        if (hasDocumentClass || names.length !== 1 || names[0] === 'beamer') return null;
        hasDocumentClass = true;
      } else if (names.includes('hyperref') || names.includes('nohyperref')
        || (names.includes('biblatex') && /(?:^|,)\s*hyperref\s*=\s*false\s*(?:,|$)/.test(args[1] ?? ''))) {
        return null;
      }
    }

    if (name === 'begin' && /^\s*\{\s*document\s*\}/.test(rest)) {
      if (!hasDocumentClass || masked.slice(0, token.index).includes(GUARDED_HYPERREF)) return null;
      const newline = source.includes('\r\n') ? '\r\n' : '\n';
      const lineStart = source.lastIndexOf('\n', token.index - 1) + 1;
      const linePrefix = masked.slice(lineStart, token.index).trim();
      // A control-sequence argument such as \let\temporary\begin is not
      // the beginning of the document.
      if (linePrefix && !linePrefix.endsWith('}')) continue;
      const onOwnLine = linePrefix === '';
      const offset = onOwnLine ? lineStart : token.index;
      return source.slice(0, offset) + (onOwnLine ? '' : newline)
        + GUARDED_HYPERREF + newline + source.slice(offset);
    }
  }
  return null;
}
