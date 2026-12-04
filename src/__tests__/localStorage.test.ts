import { describe, it, expect } from 'vitest';

// #85: Node 22+ defines its own global `localStorage` accessor, which yields
// undefined unless Node is started with --localstorage-file. Vitest's jsdom
// environment does not replace it, so zustand's `persist` middleware got
// `undefined` and every suite touching the persisted store failed with
// "Cannot read properties of undefined (reading 'setItem')".
describe('test environment localStorage (#85)', () => {
  it('is a working Storage on every supported Node version', () => {
    expect(globalThis.localStorage).toBeDefined();
    localStorage.setItem('papyr-probe', 'x');
    expect(localStorage.getItem('papyr-probe')).toBe('x');
    localStorage.removeItem('papyr-probe');
    expect(localStorage.getItem('papyr-probe')).toBeNull();
  });

  it('is the same object on window and globalThis', () => {
    expect(window.localStorage).toBe(globalThis.localStorage);
  });

  it('starts every test file empty', () => {
    expect(localStorage.length).toBe(0);
  });
});
