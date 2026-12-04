/**
 * Which engine a compile request goes to.
 *
 * - `native`: the desktop app's local `pdflatex`, through the Tauri backend.
 * - `wasm`: the in-browser engine in `src/compiler/`. No engine binary is
 *   bundled (#35), so today this backend can only report that.
 */
export type CompileBackend = 'native' | 'wasm';

/**
 * The single decision about the active compile backend (#82).
 *
 * It used to be made twice, differently: `tauri.ts` routed on
 * `useNativePdflatex`, while the LaTeX view started the in-browser engine
 * and gated its buttons on that engine's state on every platform. The
 * desktop app therefore disabled a working native compile because an engine
 * it does not use had failed to load.
 *
 * Kept free of imports so both the API layer and the store's consumers can
 * use it without adding to the api <-> store import cycle.
 */
export function resolveCompileBackend(
  isDesktop: boolean,
  useNativePdflatex: boolean,
): CompileBackend {
  return isDesktop && useNativePdflatex ? 'native' : 'wasm';
}
