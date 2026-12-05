# Contributing to Papyr

Thank you for contributing to **Papyr**! Papyr is a Rust-first Open Core research and thesis-writing environment licensed under `AGPL-3.0-only`.

For architectural boundaries and the Open Core vs. Enterprise split, see [`docs/open-core.md`](docs/open-core.md).

---

## License & Contributor License Agreement (CLA)

- Papyr Open Core is licensed under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`).
- By submitting a pull request or contribution to this repository, you agree that:
  1. Your contribution is your original work (or you have the right to submit it) and is licensed to the project under `AGPL-3.0-only`.
  2. You grant the project maintainer (Jan Dexter) a perpetual, worldwide, non-exclusive, royalty-free, irrevocable copyright and patent license to use, modify, sublicense, and distribute your contribution under both `AGPL-3.0-only` and commercial/enterprise licensing terms (for `papyr-pro`).

Pull requests submitted to this repository are covered by the terms above (automated CLA verification may also be enabled on pull requests).

---

## Development Conventions

- **Issues & Branches:** Every change maps to a GitHub issue and uses a branch named `issue-<N>-<slug>` (or `feat/<slug>` / `fix/<slug>` for planning/housekeeping).
- **Commits:** Use [Conventional Commits](https://www.conventionalcommits.org/) with a scope, e.g. `feat(compiler): ...`, `fix(relay): ...`, `docs(open-core): ...`.
- **Rust First:** Shared parsing, document logic, cryptography, and performance-critical core features belong in Rust (`papyr-core` compiled to both native `rlib` and `wasm32-unknown-unknown`) rather than duplicating logic in TypeScript or Node.js.
- **Privacy & CSP Rules:**
  - Open Core builds must make **zero third-party network requests** by default (only same-origin assets/relay and a user-configured local AI server).
  - Never introduce `eval`, `new Function`, inline scripts, or `unsafe-eval` that violate the relay's Content Security Policy (`script-src 'self' 'wasm-unsafe-eval'`).
- **Tests First:** Add unit or property-based tests alongside every fix or feature.

---

## Verification Checklist

Run the relevant checks before opening a PR:

```bash
# TypeScript & Frontend unit tests (jsdom)
npx tsc --noEmit
npx vitest run
npm run build

# Rust workspace (papyr-core, papyr-relay & desktop backend)
cargo test --workspace
cargo test -p papyr-core --features jwt
cargo test -p papyr-core --features p2p
cargo clippy --workspace --all-targets -- -D warnings
cargo clippy -p papyr-core --all-targets --features jwt -- -D warnings
cargo clippy -p papyr-core --all-targets --features p2p -- -D warnings

# Self-hosted and desktop end-to-end suites (optional / CI)
npm run test:e2e:selfhost
npm run test:e2e:desktop
```

When modifying `papyr-core`'s `wasm-bindgen` exports (`papyr-core/src/wasm.rs`), regenerate and commit the glue:

```bash
npm run build:wasm
```
