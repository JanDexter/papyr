/**
 * Which engine a compile request goes to.
 *
 * - `native`: a system installation of pdfLaTeX, through the desktop backend.
 * - `wasm`: the pdfLaTeX and BibTeX engine provided by this Papyr installation.
 */
export type CompileBackend = 'native' | 'wasm';

/**
 * The editor and compile API share the desktop preference and availability
 * check. Null means the system compiler is still being checked.
 */
export function resolveCompileBackend(
  isDesktop: boolean,
  preferNativePdflatex: boolean,
  nativePdflatexAvailable: boolean | null,
): CompileBackend | null {
  if (!isDesktop || !preferNativePdflatex) return 'wasm';
  if (nativePdflatexAvailable === null) return null;
  return nativePdflatexAvailable ? 'native' : 'wasm';
}
