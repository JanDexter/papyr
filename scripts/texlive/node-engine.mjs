// Runs the patched SwiftLaTeX pdfTeX worker script under Node (#35).
//
// The engine is written for a browser Web Worker: it detects that
// environment, fetches TeX files with synchronous XMLHttpRequest and talks
// through postMessage. Here it runs in a `vm` context that provides exactly
// those pieces, with requests for the tree answered from a local directory.
// Two things use it:
//
//  * scripts/fetch-texlive.mjs builds the format file (pdflatex.fmt) with
//    the same engine binary and TeX tree the browser will use. A format is
//    tied to both, so it cannot be taken from a regular TeX installation.
//  * src/compiler/texEngine.real.test.ts compiles real documents in vitest,
//    which has no Worker that could load a classic script.
//
// Build and test tooling only: nothing here ships to the browser.

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const ORIGIN = 'http://papyr.invalid';

/**
 * @param {object} opts
 * @param {string} opts.treeDir   directory laid out like dist/texlive/
 * @param {string} [opts.engineJs] path of the patched engine script
 * @returns {Promise<{ call: (msg: object) => Promise<any>, requests: string[], close: () => void }>}
 */
export async function startNodeEngine({ treeDir, engineJs }) {
  const jsPath = engineJs || path.join(treeDir, 'engine', 'swiftlatexpdftex.js');
  const source = fs.readFileSync(jsPath, 'utf8');
  const requests = [];

  const fileFor = (url) => {
    const u = new URL(url, ORIGIN);
    if (u.origin !== ORIGIN || !u.pathname.startsWith('/texlive/')) return null;
    const rel = decodeURIComponent(u.pathname.slice('/texlive/'.length));
    if (rel.split('/').includes('..')) return null;
    if (rel.startsWith('engine/')) return path.join(path.dirname(jsPath), rel.slice('engine/'.length));
    return path.join(treeDir, rel);
  };

  class XMLHttpRequest {
    open(method, url, async = true) { this.url = url; this.async = async; }
    getResponseHeader() { return null; }
    overrideMimeType() {}
    setRequestHeader() {}
    send() {
      requests.push(this.url);
      const file = fileFor(this.url);
      let buf = null;
      if (file) {
        try {
          buf = fs.readFileSync(file);
        } catch {
          buf = null;
        }
      }
      if (buf) {
        this.status = 200;
        this.response = this.responseType === 'arraybuffer'
          ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
          : buf.toString('utf8');
        this.responseText = this.responseType === 'arraybuffer' ? '' : this.response;
      } else {
        this.status = 404;
        this.response = null;
        this.responseText = '';
      }
      if (this.async) setTimeout(() => (this.status === 200 ? this.onload?.() : this.onerror?.()), 0);
    }
  }

  let pending = null;
  let ready;
  const readyPromise = new Promise((resolve) => { ready = resolve; });
  let loaded = false;

  const sandbox = {
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    TextDecoder, TextEncoder, WebAssembly, performance, URL,
    crypto: webcrypto,
    XMLHttpRequest,
    importScripts() {},
    location: { href: `${ORIGIN}/texlive/engine/swiftlatexpdftex.js` },
    postMessage(data) {
      if (data?.result === 'progress') return;
      if (!loaded) { loaded = true; ready(data); return; }
      const p = pending;
      pending = null;
      p?.(data);
    },
    close() {},
  };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: jsPath });
  const first = await readyPromise;
  if (first?.result !== 'ok') throw new Error('engine failed to start');

  // Commands that answer (everything but settexliveurl and setmainfile)
  // resolve with the engine's reply; the engine handles one at a time.
  const SILENT = new Set(['settexliveurl', 'setmainfile']);
  return {
    requests,
    call(msg) {
      if (SILENT.has(msg.cmd)) {
        sandbox.onmessage({ data: msg });
        return Promise.resolve({ result: 'ok', cmd: msg.cmd });
      }
      return new Promise((resolve) => {
        pending = resolve;
        sandbox.onmessage({ data: msg });
      });
    },
    close() { pending = null; },
  };
}
