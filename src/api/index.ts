import type { PapyrApi } from './PapyrApi';
import { webApi } from './web';
import { tauriApi } from './tauri';

/**
 * Detect whether we're running inside Tauri or in a regular browser.
 * Tauri injects __TAURI_INTERNALS__ into the window object.
 */
export const isTauri: boolean =
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/**
 * Use the Tauri backend when available, otherwise fall back to the
 * browser-compatible localStorage/fetch implementation.
 */
export const api: PapyrApi = isTauri ? tauriApi : webApi;

export type { PapyrApi } from './PapyrApi';
export { resolveCompileBackend } from './compileBackend';
export { probeNativePdflatex } from './tauri';
export type { CompileBackend } from './compileBackend';
export * from './types';
