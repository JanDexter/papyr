# Papyr Open Core Architecture & Roadmap

Papyr follows a **Rust-first Open Core** model licensed under `AGPL-3.0-only`.

The goal of the Open Core edition is to deliver the complete local-first research, PDF annotation, citation, local AI, LaTeX editing/compilation, and self-hosted end-to-end encrypted collaboration experience with feature parity between the desktop and web builds — using local machine resources for rendering and compilation.

---

## 1. Open Core vs. Commercial / Enterprise Boundary

### Open Core (`papyr`, `AGPL-3.0-only`)

Everything needed for individual researchers, students, and self-hosted teams:

- **Shared Rust Core (`papyr-core/`):** Pure Rust parsing, SyncTeX, BibTeX, DOI extraction, E2EE v1/v2 wire verification (`p2p` feature), and document analysis compiled natively into the desktop/relay binaries and to WebAssembly (`wasm32-unknown-unknown`) for the browser.
- **Desktop App (`src-tauri/`):** Tauri v2 + Rust + SQLite + native `pdflatex -synctex=-1` + local AI.
- **Web App (`src/`):** React 19 + TypeScript UI shell backed by browser OPFS + IndexedDB (`localBlobStore`, `webWorkspaceStore`, `texFileStore`), `papyr-core` WASM, standalone local-resource PDF rendering (`OffscreenCanvas` + `ImageBitmap` + hardware-scaled concurrency), local in-browser pdfLaTeX + BibTeX compilation (`src/compiler/`, [#35](browser-latex.md)), offline PWA Service Worker (`public/sw.js`), local AI (`/v1/chat/completions`), and E2EE secure links (`src/p2p/`).
- **Self-Hosted Rust Relay (`papyr-relay/`):** Single-binary distroless Rust container (`tokio` + `hyper` + `tokio-tungstenite` linking `papyr-core`) serving the static web bundle, gzipped TeX Live tree, E2EE ciphertext relay, `/healthz`, Prometheus `/metrics`, structured JSON logs with secret/room-id scrubbing, built-in `--healthcheck`, and Open Core extension traits (`AuthHook`, `QuotaPolicy`, `AuditSink`) for `papyr-pro`.

Open Core (`selfHosted: true`) is the default build mode (`npm run dev`, `npm run build`, Docker image).

### Commercial / Enterprise (`papyr-pro`, private repository)

Commercial and institutional capabilities live outside the Open Core boundary in a separate private repository (`papyr-pro`) that builds on the Open Core crates and Rust extension traits:

- **Authentication & Org Governance:** OIDC/SAML SSO, Google Workspace domain restriction, org-wide member directories, and compliance audit logs.
- **Managed Cloud Sync:** Multi-tenant account sync for PDFs, highlights, notes, citations, and projects across devices.
- **Managed Cloud AI Gateway:** Hosted LLM routing (e.g., Amazon Bedrock / Nova) with team quotas and billing controls.
- **Enterprise Distribution:** Code-signed private desktop update channels and custom institutional TeX Live mirrors.

Enterprise UI routes/gates are opt-in at build time via `VITE_SELF_HOSTED=0` or `VITE_EDITION=hosted`.

---

## 2. Rust-First Core Architecture

All core logic is consolidated in Rust (`papyr-core` and `src-tauri`), with TypeScript restricted to browser UI, CodeMirror/pdf.js bindings, and Web Worker orchestration:

- **Current Rust Cargo workspace (`Cargo.toml` at repo root):**
  - `papyr-core`: pure Rust (`cdylib` for WASM + `rlib` for native Tauri & `papyr-relay`), including LaTeX build pass planning (`build.rs`), log parsing, SyncTeX, BibTeX, DOI extraction, and E2EE v1/v2 wire verification (`p2p` feature).
  - `papyr-relay`: pure-Rust self-hosted E2EE WebSocket relay and static web server (`tokio` + `hyper` + `tokio-tungstenite`), shipping in a zero-Node distroless container with `AuthHook`, `QuotaPolicy`, and `AuditSink` extension traits for `papyr-pro`.
  - `src-tauri`: native Tauri v2 desktop backend (`rusqlite`, filesystem, `pdflatex -synctex=-1` + `PassPlanner` + Biber, `reqwest` local/BYOK AI, OS keyring).
- **Next Rust consolidation items:**
  1. **WASM pass-planner bindings (`#1`):** Expose `papyr-core/src/build.rs` via `wasm-bindgen` so `src/compiler/texEngine.ts` shares the exact same Rust state machine with desktop.
  2. **Workspace `.zip` export/import & local PDF metadata/DOI extraction in `papyr-core` (`#2`):** Native + WASM bindings so browser exports produce desktop-compatible `.zip` backups and extract PDF metadata locally without a server.

---

## 3. Local-Machine Web Rendering Commitment

The web version is designed to use **client-side CPU, GPU, RAM, and storage** — never remote TeX or PDF rendering servers:

- **Zero server-side compute:** The server delivers only static assets (app bundle, `papyr-core` WASM, and on-demand gzipped TeX files). No user LaTeX source or PDF bytes are rendered on a server.
- **In-browser TeX compilation (`#35`):** Runs SwiftLaTeX's pdfTeX + BibTeX in a dedicated Web Worker (`src/compiler/compilation.worker.ts`) and caches the format and fetched TeX files in `IndexedDB`.
- **Local browser renderer (`pdf.js` + `pdfRenderConfig.ts`):** `CompiledPDFViewer.tsx` and `PDFJSViewer.tsx` scale concurrent page rendering to `navigator.hardwareConcurrency` / `navigator.deviceMemory`, render via `OffscreenCanvas` + GPU `ImageBitmap` (`bitmaprenderer`) when available, read PDFs directly as raw binary from OPFS/IndexedDB without base64 RAM bloat, and work completely standalone in the browser with no desktop app required.

---

## 4. Roadmap

Tracked engineering milestones after the Open Core baseline:

1. **`papyr-core` Rust Consolidation:** Expose `papyr-core`'s shared LaTeX pass planner (`build.rs`) to the browser via `wasm-bindgen`, and port `.zip` workspace export/import and local PDF metadata/DOI extraction into `papyr-core` (native + WASM) so web and desktop share identical build behavior, `.zip` backups, and metadata parsing.
2. **Web ↔ Desktop Feature Parity:**
   - Wire `cleanTexAux`, `readCompiledPdf`, and `openPdf` on web to local `AuxFileCache` and compiled Blob URLs.
   - Add SyncTeX support for in-browser builds once the WASM TeX engine supports `\synctex` (desktop already runs `pdflatex -synctex=-1` with `papyr-core` SyncTeX parsing).
   - Retire legacy KaTeX HTML preview once the visual editor and in-browser PDF compilation cover all workflows.
