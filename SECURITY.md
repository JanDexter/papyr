# Security Policy

## Reporting a Vulnerability

Please report security vulnerabilities **privately** using GitHub Security Advisories:

- **Report privately:** <https://github.com/JanDexter/papyr/security/advisories/new>

Please do **not** open a public GitHub issue for an undisclosed vulnerability. Include steps to reproduce, affected version or commit, and any proof-of-concept details so we can investigate and ship a fix quickly.

## Supported Versions

Security fixes are applied to the latest release and the `master` branch of Papyr Open Core.

## Security Architecture & Threat Model

Papyr is designed around local-first storage, strict browser sandboxing, and end-to-end encrypted collaboration:

- **End-to-end encrypted co-editing:** Document edits and presence are encrypted (AES-256-GCM) and signed (Ed25519) on each client before leaving the device. The Rust relay (`papyr-relay`) validates room membership, signatures, epochs, and quotas over ciphertext only and never receives content keys.
- **No third-party network calls:** Self-hosted web builds serve all fonts, icons, WebAssembly modules, and TeX files from the same origin and enforce a strict Content Security Policy (`script-src 'self' 'wasm-unsafe-eval'`, `frame-ancestors 'none'`).
- **Safe LaTeX & PDF handling:** Desktop builds run `pdflatex -no-shell-escape`; browser compilation runs pdfTeX in an isolated Web Worker with no shell escape; PDF rendering disables JavaScript evaluation in `pdf.js`.
- **Signed desktop auto-updates:** Tauri desktop updates are verified against the Ed25519 public key bundled in `src-tauri/tauri.conf.json`.

For the full threat model, wire protocol, and explicit non-goals, see [`docs/self-hosting.md`](docs/self-hosting.md#how-it-is-secured).
