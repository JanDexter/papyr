# Papyr Open Core Architecture & Roadmap

Papyr follows a **Rust-first Open Core** model licensed under `AGPL-3.0-only`.

The goal of the Open Core edition is to deliver the complete local-first research, PDF annotation, citation, local AI, LaTeX editing/compilation, and self-hosted end-to-end encrypted collaboration experience with feature parity between the desktop and web builds — using local machine resources for rendering and compilation.

---

## 1. Open Core vs. Commercial / Enterprise Boundary

### Open Core (`papyr`, `AGPL-3.0-only`)

Everything needed for individual researchers, students, and self-hosted teams:

- **Shared Rust Core (`papyr-core/`):** Pure Rust parsing, SyncTeX, BibTeX, DOI extraction, and document analysis compiled natively into the desktop binary and to WebAssembly (`wasm32-unknown-unknown`) for the browser.
- **Desktop App (`src-tauri/`):** Tauri v2 + Rust + SQLite + native `pdflatex` + local AI.
- **Web App (`src/`):** React 19 + TypeScript UI shell backed by browser storage (`IndexedDB` / `localStorage`), `papyr-core` WASM, local in-browser pdfLaTeX + BibTeX compilation (`src/compiler/`, [#35](browser-latex.md)), local AI (`/v1/chat/completions`), and E2EE secure links (`src/p2p/`).
- **Self-Hosted Relay (`relay/`):** Single-container static web server + E2EE ciphertext relay + `/healthz`, Prometheus `/metrics`, structured JSON logs, and backup/restore tooling.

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
  - `papyr-core`: pure Rust (`cdylib` for WASM + `rlib` for native Tauri).
  - `src-tauri`: native Tauri v2 desktop backend (`rusqlite`, filesystem, `pdflatex`, `reqwest` local/BYOK AI, OS keyring).
- **Planned Rust consolidation (next phase):**
  1. **Rust `papyr-relay`:** Replace the Node.js `relay/` server with a Rust `tokio` + `axum` + `tokio-tungstenite` binary linking `papyr-core` directly, preserving wire compatibility (v1/v2 frames, `<room>.log`/`<room>.snap`, CSP headers, gzip `/texlive/`, `/metrics`), and exposing Rust extension traits (`AuthHook`, `QuotaPolicy`, `AuditSink`, `RoomStorageBackend`) for `papyr-pro`.
  2. **Single-source protocol & workspace logic in `papyr-core`:** Port E2EE v1/v2 frame/membership verification, `.zip` workspace export/import, PDF metadata/DOI extraction, shared LaTeX pass planning, and full-text indexing into `papyr-core` (native + WASM).

---

## 3. Local-Machine Web Rendering Commitment

The web version is designed to use **client-side CPU, GPU, RAM, and storage** — never remote TeX or PDF rendering servers:

- **Zero server-side compute:** The server delivers only static assets (app bundle, `papyr-core` WASM, and on-demand gzipped TeX files). No user LaTeX source or PDF bytes are rendered on a server.
- **In-browser TeX compilation (`#35`):** Runs SwiftLaTeX's pdfTeX + BibTeX in a dedicated Web Worker (`src/compiler/compilation.worker.ts`) and caches the format and fetched TeX files in `IndexedDB`.
- **Current browser renderer (`pdf.js`):** Renders pages in `CompiledPDFViewer.tsx` (virtualized viewport margin, off-screen canvas swap) and `PDFJSViewer.tsx`.

---

## 4. Pre-Public Launch Checklist

Before flipping the `papyr` repository from private to public:

1. Copy release signing secrets (`TAURI_SIGNING_PRIVATE_KEY`, etc.) from `papyr-pro` into `papyr` and re-link the `ghcr.io/jandexter/papyr` package to `papyr`.
2. Confirm CI (`frontend`, `backend`, `selfhost`, `desktop`, `secrets`) is green on `master`.
3. Enable CLA automation matching [`CONTRIBUTING.md`](../CONTRIBUTING.md).
4. Flip the repository visibility to public (which also enables Tauri desktop auto-updates via `latest.json` as documented in [`docs/releasing.md`](releasing.md)).

---

## 5. Next-Phase Roadmap (Parity & Local-Resource Web Renderer)

Tracked engineering milestones after Open Core baseline:

1. **`papyr-core` Rust Consolidation:** Port shared LaTeX pass planning, `.zip` workspace export/import (`export.rs`), and PDF metadata/DOI extraction into `papyr-core` (native + WASM) so web and desktop share identical build behavior, `.zip` backups, and metadata parsing.
2. **Web ↔ Desktop Feature Parity:**
   - Wire `cleanTexAux`, `readCompiledPdf`, and `openPdf` on web to local `AuxFileCache` and compiled Blob URLs.
   - Enable `-synctex=1` on desktop and browser pdfTeX and wire `papyr-core`'s existing `SyncTex` WASM bindings into `LaTeXView` and `CompiledPDFViewer`.
   - Move web structured metadata off 5 MB `localStorage` into `IndexedDB` and binary PDFs/TeX files into **OPFS** (eliminating base64 encoding/decoding overhead), compute real SHA-256 `contentHash` on import, and cascade-delete provenance/citations on document delete.
   - Retire legacy KaTeX HTML preview once the visual editor and in-browser PDF compilation cover all workflows.
   - Add a same-origin offline Service Worker (PWA) so previously loaded pages and cached TeX trees work completely offline.
3. **Standalone Local-Resource Web Renderer (No Desktop App Required):**
   - Unify `CompiledPDFViewer` and `PDFJSViewer` onto a local-resource browser rendering pipeline (dynamic render concurrency from `navigator.hardwareConcurrency`, `OffscreenCanvas` / `ImageBitmap` GPU-composited drawing where supported, high-DPI zoom-aware re-rendering, and zero base64 PDF RAM duplication).
   - Move web structured metadata off 5 MB `localStorage` into `IndexedDB` and binary PDFs into OPFS / binary `IndexedDB`.
   - Keep all LaTeX compilation (WASM Web Worker), PDF rasterization, and `papyr-core` WASM analysis 100% standalone in the browser — never requiring the desktop app or a server-side renderer.
   - Add a same-origin offline Service Worker (PWA) so previously loaded pages and cached TeX trees work completely offline.
4. **Rust `papyr-relay`:** Port `relay/` to Rust (`papyr-relay`) with `papyr-core` E2EE validation and `papyr-pro` extension traits, shipping a static distroless Rust container.
