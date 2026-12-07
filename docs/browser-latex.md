# Compiling LaTeX in the browser

The web and desktop builds share a bundled TeX engine. It runs locally in
the browser or desktop WebView. This page records
which engine was chosen, why, what it measured, and where it stops.

## The engine

**SwiftLaTeX's pdfTeX**, release `v20022022` (pdfTeX 1.40.21 compiled to
WebAssembly with Emscripten, BibTeX built in), AGPL-3.0, which this project's
licence (AGPL-3.0-only) is compatible with. The release zip is pinned by
SHA-256 in `scripts/texlive/texlive-lock.json`.

Upstream is meant to be used with SwiftLaTeX's own lookup service: the engine
asks `texlive2.swiftlatex.com` for every file TeX opens. That is a third
party, and a static file server cannot run kpathsea, so
`scripts/texlive/patch-engine.mjs` replaces that lookup. The patch is applied
at fetch time to the pinned upstream script and checked by exact substring
matches, so an upstream change fails the fetch rather than producing a
half-patched engine.

### What the spike checked

| Constraint | Result |
|---|---|
| Runs in a Web Worker under `script-src 'self' 'wasm-unsafe-eval'`, no `unsafe-eval` | Yes. The script contains no `eval` or `new Function`; WebAssembly needs only `wasm-unsafe-eval`. The self-hosted E2E asserts there are no CSP violations. |
| No `SharedArrayBuffer`, so no COOP/COEP requirement | Yes. The engine uses neither `SharedArrayBuffer` nor `Atomics`. |
| Standard article with `amsmath`, `graphicx`, `hyperref` and BibTeX | Yes. The PDF's text is checked: title, section number, resolved `\ref`, the typeset bibliography entry, no `[?]`. |
| TeX files loaded on demand from the same origin | Yes, with the patched lookup (below). Nothing but this origin is contacted. |

### Why not BusyTeX

BusyTeX (MIT wrapper) was the alternative. It was not needed: SwiftLaTeX's
engine met every constraint, and the licence is compatible. BusyTeX's pdfTeX
is also built to read a prebuilt, bundled TeX tree, so serving files on
demand would have meant building that tree ourselves anyway.

## How files are served

* **The TeX tree** is TeX Live 2025 (`tlnet-final`, frozen) packages, 232 of
  them, chosen for articles, reports and theses compiled with pdfLaTeX. The
  fetch script resolves the list from `texlive.tlpdb` and pins every
  archive's SHA-256. It flattens them into `texlive/pdftex/<name>`, one file
  per basename, resolving clashes in kpathsea's search order (23 clashes).
  `texlive/index.json` lists the names, so a missing file is answered locally
  without a request. Two files TeX Live would generate on an installed system
  are generated here: `pdftex.map` (the font maps `updmap` enables, plus the
  Base 35 PostScript fonts, Times/Helvetica/Courier, paired with their URW
  Type 1 files: without them any document that sets Times stops with "Font
  ptmr8r not found") and `language.dat` (English hyphenation only).
* **The LaTeX format** (`swiftlatexpdftex.fmt`) is built at fetch time by the
  same engine over the same tree. A format is tied to both, so one from a
  desktop TeX installation would not load.
* **The patched engine** is `texlive/engine/swiftlatexpdftex.{js,wasm}`.
  `texlive/manifest.json` carries a version that changes whenever the lock or
  the patch does, and `LICENSES.txt` lists what is in the tree.

The app starts SwiftLaTeX in a classic worker so it can load TeX files with
synchronous requests. It starts that worker from the window so WebView2 can
serve the app's bundled assets. The module worker in `compilation.worker.ts`
handles the log parser, offline cache and compile sequence in `texEngine.ts`.

## The compile sequence

`pdfLaTeX`, then `BibTeX` on the root's `.aux` when the project asks for a
bibliography, then `pdfLaTeX` again while the log asks for another pass, up to
four. A project with a bibliography always gets at least three: cite, typeset
the `.bbl`, settle the references. The log of the final pass is parsed by
`papyr-core` and BibTeX's own complaints (from the `.blg`) are added to it.

## Measurements

Chromium (headless) against the relay serving the built app on the same
machine, so network time is not included; transfer sizes are what the browser
reported (gzip on the wire).

| What | Size |
|---|---|
| Engine, `swiftlatexpdftex.wasm` | 1.8 MB (0.6 MB gzip) |
| Engine, patched `swiftlatexpdftex.js` | 93 KB |
| LaTeX format | 13.9 MB (3.1 MB gzip) |
| TeX tree, 8,184 files | 150 MiB on disk; fetched per file, on demand |
| Added to the Docker image | about 170 MB (tree + format + engine) |

| What | Time | Transferred |
|---|---|---|
| Cold start: page open to engine ready | 1.6 s | 3.8 MB of the 8.8 MB, the rest is the app |
| First compile of the test article (engine loaded, empty cache) | 2.9 s | 70 TeX files, 0.7 MB |
| Second compile of an edited document, same session | 0.8 s | nothing |
| New session, same browser: engine ready | 0.5 s | 2 KB |
| New session: first compile | 0.9 s | 0.8 KB |
| Compile with the network cut after the engine loaded | 0.8 s | nothing |

On a real connection the first start is dominated by the 3.1 MB format and
0.6 MB engine download, once; the status line in the toolbar says what it is
doing. After that the format and every TeX file the engine fetched are in
IndexedDB (`PackageResolver`, keyed by the manifest version) and a new
session needs only the page. Page heap after compiling was about 13 MB; the
engine itself runs in a separate worker.

## Limits, stated plainly

* **A fixed subset of TeX Live.** A package outside the 232 fails with
  "File `x.sty' not found" and a note that the browser has only what the
  server provides. Adding a file to the project works.
* **pdfTeX only.** XeTeX and LuaTeX documents, including those using
  `fontspec` or `unicode-math`, need a different engine.
* **No Biber.** `biblatex` defaults to Biber, which has no WebAssembly build.
  A project that would need it is refused with the reason and the way out
  (`backend=bibtex`, `natbib`, or installed desktop pdfLaTeX and Biber), not compiled into a PDF
  with missing citations.
* **No SyncTeX output in SwiftLaTeX `v20022022`.** The pinned WebAssembly binary omits `\synctex`, so forward/inverse SyncTeX jump stays disabled in the browser until an upstream WASM rebuild includes it (native desktop `pdflatex -synctex=-1` produces `.synctex` files and supports interactive SyncTeX jumps).
* **No shell escape**, so `minted` and `\write18` do not work. No `makeindex`,
  `makeglossaries` or `bibtex8`.
* **A runaway document** is stopped after 120 s and the engine is replaced.
* The engine is pdfTeX 1.40.21 (2020); the LaTeX kernel (2025-11) and the
  packages are current. A package that needs a primitive newer than that
  reports its own error. Documents with tikz, pgfplots, natbib, biblatex with
  BibTeX, beamer, IEEEtran with Times and siunitx compiled in testing.
* **Desktop** ships the engine and TeX tree inside the app. **Automatic**
  uses installed `pdflatex` when available and falls back to the bundled
  engine. Select **Bundled** under **Settings → Compiler** to use it directly.

## Rebuilding and checking

```bash
node scripts/fetch-texlive.mjs                 # into public/texlive/ for npm run dev
node scripts/fetch-texlive.mjs --out dist/texlive
node scripts/fetch-texlive.mjs --update-lock   # re-resolve packages, rewrite the lock
```

Needs `tar` with .tar.xz support and, for `--update-lock`, `xz`. The Dockerfile
does this in its own stage. `npm run tauri build` stages the engine and notices
in `dist-desktop` before Tauri packages the app.
Downloads are cached in `.texlive-cache/` (or `TEXLIVE_CACHE`).
`texEngine.real.test.ts` runs real documents through the real engine under
Node when a tree is found (`PAPYR_TEXLIVE_DIR`, `public/texlive` or
`dist/texlive`); the self-hosted Playwright run compiles in the browser.
