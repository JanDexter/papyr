import { describe, it, expect } from 'vitest';
import { resolveCompileBackend } from '../../api/compileBackend';

// #82: one function decides which compile backend is in use, so the router
// in tauri.ts and every gate in the LaTeX view cannot disagree.
describe('resolveCompileBackend (#82)', () => {
  it('is native on desktop when native pdflatex is selected', () => {
    expect(resolveCompileBackend(true, true, true)).toBe('native');
  });

  it('is wasm on desktop when native pdflatex is switched off', () => {
    expect(resolveCompileBackend(true, false, true)).toBe('wasm');
  });

  it('falls back to the bundled engine when no system compiler is available', () => {
    expect(resolveCompileBackend(true, true, false)).toBe('wasm');
  });

  it('waits for the system compiler check only in desktop Automatic mode', () => {
    expect(resolveCompileBackend(true, true, null)).toBeNull();
    expect(resolveCompileBackend(true, false, null)).toBe('wasm');
  });

  it('is always wasm in the browser, whatever the persisted setting says', () => {
    expect(resolveCompileBackend(false, true, null)).toBe('wasm');
    expect(resolveCompileBackend(false, false, null)).toBe('wasm');
  });
});
