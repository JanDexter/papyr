//! Parsing and document analysis shared by every Papyr build.
//!
//! Papyr runs in three places — a Tauri desktop app, a browser, and a
//! Cloudflare Worker — and each of them needs to understand the same things
//! about a LaTeX project: what its sections are, which labels resolve to
//! which numbers, what the engine's log is complaining about, where a line of
//! source ended up on the page.
//!
//! Those questions have one answer, so they get one implementation. Before
//! this crate existed the TeX log had two parsers, one in Rust for the native
//! compile path and one in TypeScript for the server path, and they disagreed
//! about what counted as an error depending on which backend you had selected.
//!
//! Everything here is pure: text in, data out. No I/O, no Tauri, no DOM. That
//! is what lets the same code link natively into the desktop binary and
//! compile to WebAssembly for the browser and the Worker.

pub mod access;
pub mod bib;
pub mod build;
pub mod doi;
#[cfg(feature = "jwt")]
pub mod jwt;
pub mod latex;
pub mod log;
#[cfg(feature = "p2p")]
pub mod p2p;
pub mod rooms;
pub mod sync;
pub mod synctex;

// Bindings for the browser and Worker builds. Behind a feature so a
// native cargo test or a Tauri build never pulls in the wasm toolchain.
#[cfg(feature = "wasm")]
mod wasm;

pub use access::Role;
pub use bib::{parse_bib, parse_bib_keys, BibEntry};
pub use build::{
    analyze_project_sources, detect_bib_backend, has_bibliography_commands, has_errors,
    needs_rerun, parse_bibtex_log, run_planned_compile, BibBackend, BuildStep, PassPlanner,
    ProjectBuildProfile, DEFAULT_MAX_PASSES,
};
pub use doi::find_doi;
#[cfg(feature = "jwt")]
pub use jwt::{Claims, JwtError, RoomGrant, Scope};
pub use latex::{parse_latex, split_document, text_content, Node};
pub use log::{parse_log, CompileError, ErrorType};
pub use synctex::{forward_search, inverse_search, parse_synctex, SyncTexData, SyncTexRecord};
