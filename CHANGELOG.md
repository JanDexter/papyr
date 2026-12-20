# Changelog

All notable changes to Papyr. Versions follow [semantic versioning](https://semver.org); a `-beta` version may still change in incompatible ways.

## 0.2.1

- Import and export LaTeX project ZIPs with nested files, bibliographies and binary assets. Navigate sections from the document outline and use completions while writing.
- Switching projects now saves pending edits first. Compiling while previewing a figure preserves its original bytes. Workspace exports include nested files and binary assets.
- Secure links share text files only. Export a project ZIP to include figures, PDFs and fonts. Deleting a local project also clears its secure link and cached session.
- Edit PDF metadata in the library. Desktop metadata changes are saved together so a failed update leaves the previous values intact.
- Stream responses from compatible local AI servers. Explain requests wait for the current response, and cancelling a request no longer interrupts the next one.

## 0.2.0 (2026-12-05)

First stable public Open Core release (`AGPL-3.0-only`).

### Rust Open Core (`AGPL-3.0-only`)

- **Pure-Rust self-hosted relay (`papyr-relay/`):** Replaced the Node.js runtime in the self-hosted Docker image with a pure-Rust E2EE WebSocket relay and static web server (`tokio` + `hyper` + `tokio-tungstenite` linking `papyr-core`) running in `gcr.io/distroless/cc-debian12:nonroot`, with zero Node.js or shell in the container, built-in `--healthcheck`, and Open Core extension traits (`AuthHook`, `QuotaPolicy`, `AuditSink`).
- **Shared Rust LaTeX pass planner (`papyr-core/src/build.rs`):** Added comment-aware bibliography/Biber detection, adaptive multi-pass planning, and BibTeX `.blg` diagnostics wired into the desktop LaTeX compiler (`src-tauri`).
- **Standalone local-resource web renderer & storage:** Web PDF viewing (`PDFJSViewer`, `CompiledPDFViewer`) scales concurrent page rendering to local hardware (`OffscreenCanvas` + GPU `ImageBitmap`), stores binary PDFs in OPFS/binary IndexedDB without base64 bloat, moves structured workspace data (`documents`, `highlights`, `notes`, `citations`, `provenanceLinks`, `texProjects`, `synthesis`) into IndexedDB with automatic migration from `localStorage`, and adds a same-origin offline Service Worker (`public/sw.js`).
- **SyncTeX forward & inverse search:** Wired `-synctex=-1` on desktop and in-browser pdfTeX with `papyr-core`'s WASM `SyncTex` index for jumping between LaTeX source (`Ctrl/Cmd+Shift+J`) and PDF preview (`Ctrl/Cmd+click` or double-click).

### Compiling LaTeX in the browser

- **The web app compiles LaTeX.** pdfLaTeX and BibTeX run in a Web Worker, from a TeX engine and TeX Live 2025 files the install serves itself; no third party is contacted. Recompile is offered once the engine has loaded, and the toolbar says what it is doing (checking files, downloading the engine or format, which pass is running).
- **A fixed subset of TeX Live**, 232 packages chosen for articles and theses. A package outside it fails with a message saying so. There is no Biber (a biblatex project that would need it is refused with the way out), no XeTeX or LuaTeX, and no shell escape.
- **Sizes:** the engine and LaTeX format are 3.7 MB over the wire and downloaded once; the TeX tree is about 150 MiB in the image (about 170 MB added), fetched per file on demand. A repeat session downloads almost nothing, and a document that compiled once compiles again with the server unreachable. `docker build --build-arg TEXLIVE=0` leaves it all out.
- The relay now gzips the engine, format and TeX files, and answers conditional requests with 304.
- See `docs/browser-latex.md` for the engine choice, measurements and limits.

## 0.2.0-beta.1 (2026-11-23)

The first self-hosted release: anyone can run Papyr, with end-to-end encrypted co-editing, on their own server. See the README for installation.

### Self-hosting

- **One container** serves the web app and runs the relay. Run it with `docker compose up -d`, or with the published image `ghcr.io/jandexter/papyr:0.2.0-beta.1` (amd64 and arm64).
- **HTTPS** through Caddy (`deploy/Caddyfile`): Let's Encrypt certificates, HSTS, zstd/gzip compression and HTTP/3. Tested end to end.
- **No third-party requests.** Fonts and icons ship with the app; a self-hosted page contacts only its own server and a local AI server if you set one.
- **Strict security headers** on the app: a Content Security Policy that runs only the app's own scripts and WebAssembly and forbids framing, plus `nosniff`, `no-referrer`, COOP and a Permissions-Policy.
- **No sign-in** on a self-hosted install (`VITE_SELF_HOSTED=1`), and none of the hosted service's account features.
- **Relay throughput:** each document's log now stays open while in use, so an edit is one disk write. Under heavy load the median delivery time fell from 2.4 s to 0.18 s. A realistic group (80 editors) sees a median of 144 ms.
- Documented operations: backups while running, restore, upgrades, moving servers, capacity.

### Security hardening

A security audit of the relay, the web client and the image before this release found and fixed:

- **Relay availability:**
  - A client resetting its connection during the WebSocket handshake could crash the relay.
  - A client that never reads could make the relay buffer without limit. Each connection now has a bounded, backpressured send queue.
  - A malformed handshake could keep a document pinned in memory.
- **Only editors can write:** the relay challenges every connection and stores edits only from one that proves the edit key. Before, a view-link holder could replay an editor's frames to fill a document.
- **Relay limits and file serving:**
  - Connection caps per client address (`MAX_CONNECTIONS_PER_IP`, behind a proxy with `TRUST_PROXY`).
  - Compaction respects the per-document cap.
  - Dotfiles are never served, and a failing file read no longer crashes the relay.
- **Web client:**
  - A malformed presence message from any link holder no longer blanks the app, and an error boundary now catches any crash.
  - Cursor colours from others are validated, so a link holder cannot inject CSS.
  - A joined project's local copy is capped, so it cannot fill browser storage.
  - Collaborator file names that would collide on Windows or macOS are refused.
  - A secure link's key is cleared from the address bar in every case.
- **PDF viewing:** pdf.js upgraded to 6.5.438 (GHSA-hq66-cqwq-w95j), with script evaluation disabled.
- **No trace of the former hosted service** in a self-hosted build, and its routes are off.
- **The image:**
  - Node 22 LTS pinned by digest, without npm or yarn. No fixable HIGH or CRITICAL vulnerabilities, and no secrets.
  - Ships its own source code, license and third-party notices.
  - The Compose setup binds the plain port to loopback, runs read-only with no capabilities, and has a memory cap.
- **Release pipeline:**
  - The image is scanned before it is pushed and gets an SBOM and provenance.
  - Actions are pinned to commit SHAs, and the signing key reaches only the desktop build.
  - CI scans every push for secrets.
  - Dependabot keeps the pins current.

### Secure links (new)

- Share a LaTeX project with a **Can edit** or **Can view** link. The link carries the keys in its `#` fragment, which never reaches the server.
- Every edit is encrypted (AES-256-GCM) and signed (Ed25519). The relay stores ciphertext only, and view links are read-only because they hold no signing key.
- **Replace links…** moves a document to new keys and cuts off old links. **Join with a link** works from any Papyr. Edits made offline are kept and sent on reconnect.

### Local AI

- Works in the web app as well as the desktop app. Previously the web app sent every prompt to the hosted service.
- Any OpenAI-compatible server: Ollama, LM Studio, llama.cpp. Settings has a model field; previously the model was fixed as `llama3.2`.

### Desktop app

- **Compiling works end to end:** a successful compile now shows the PDF in the preview, Recompile is no longer disabled by the unavailable in-browser engine, and the preview is sized from the PDF itself.
- **Fonts and icons load**, also offline. Previously icons showed as words such as "library_books".
- `pdflatex` runs with `-no-shell-escape`, so a collaborator's file cannot run programs.
- IPC no longer fails once at every launch and falls back to the slower message path.
- Fixes: the library sidebar's **Upload Document** button now works, and a text selection made while a highlight is saving keeps its toolbar.

### Testing

- Added a relay load test and CI checks for the self-hosted Docker image.

### Project

- Licensed under **AGPL-3.0**.
- AI-tooling and planning files were removed from the repository and its history.

### Known limits

- The web app cannot compile LaTeX yet (#35).
- Only LaTeX projects are shared; PDFs, highlights and notes stay on each device.
- The Windows installer is not code-signed, and the desktop app does not update itself yet.
- HTTPS has been tested with Caddy's local CA, not yet with a public domain.

## 0.1.0-alpha (2026-04-21)

First preview: PDF library, notes, citations, LaTeX editor with native compilation, and account-based sync.
