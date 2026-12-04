import { describe, it, expect } from 'vitest';
import { resolveCompileBackend } from '../../api/compileBackend';

// #82: one function decides which compile backend is in use, so the router
// in tauri.ts and every gate in the LaTeX view cannot disagree.
describe('resolveCompileBackend (#82)', () => {
  it('is native on desktop when native pdflatex is selected', () => {
    expect(resolveCompileBackend(true, true)).toBe('native');
  });

  it('is wasm on desktop when native pdflatex is switched off', () => {
    expect(resolveCompileBackend(true, false)).toBe('wasm');
  });

  it('is always wasm in the browser, whatever the persisted setting says', () => {
    expect(resolveCompileBackend(false, true)).toBe('wasm');
    expect(resolveCompileBackend(false, false)).toBe('wasm');
  });
});
