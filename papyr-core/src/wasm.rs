//! WebAssembly bindings.
//!
//! A thin translation layer and nothing else. Every function here takes a
//! string, calls into the module that does the real work, and hands back a
//! plain JavaScript value. There is no logic in this file, deliberately: logic
//! that lives only behind a `wasm` feature is logic the native `cargo test`
//! suite never exercises, and this crate exists precisely so that one
//! implementation is tested once and used everywhere.
//!
//! Values cross the boundary as JSON-shaped objects via `serde-wasm-bindgen`.
//! The shapes match the TypeScript interfaces they replace, so the calling
//! code changes at the import line and nowhere else.

use wasm_bindgen::prelude::*;

/// Converts any serialisable value into a JS value.
///
/// A serialisation failure here would mean a type in this crate is not
/// representable in JS, which is a programming error rather than a runtime
/// condition — so it surfaces as a thrown JS error rather than being folded
/// into a null the caller would silently mishandle.
fn to_js<T: serde::Serialize>(value: &T) -> Result<JsValue, JsValue> {
    serde_wasm_bindgen::to_value(value).map_err(|e| JsValue::from_str(&e.to_string()))
}

// ---------------------------------------------------------------------------
// Log
// ---------------------------------------------------------------------------

/// Parses raw TeX engine log output into diagnostics.
///
/// Returns `CompileError[]`: `{ line, message, type }`, errors first then
/// warnings, each ordered by line.
#[wasm_bindgen(js_name = parseLog)]
pub fn parse_log(log: &str) -> Result<JsValue, JsValue> {
    to_js(&crate::log::parse_log(log))
}

// ---------------------------------------------------------------------------
// SyncTeX
// ---------------------------------------------------------------------------

/// Parsed SyncTeX data, held on the Rust side.
///
/// The record list for a real document runs to tens of thousands of entries.
/// Copying that across the boundary on every cursor move would dominate the
/// cost of the lookup it exists to serve, so the data stays here and only the
/// answer crosses.
#[wasm_bindgen]
pub struct SyncTex {
    inner: crate::synctex::SyncTexData,
}

#[wasm_bindgen]
impl SyncTex {
    /// Parses an uncompressed `.synctex` file.
    #[wasm_bindgen(constructor)]
    pub fn new(text: &str) -> SyncTex {
        SyncTex { inner: crate::synctex::parse_synctex(text) }
    }

    /// Highest page number the file mentions.
    #[wasm_bindgen(getter, js_name = pageCount)]
    pub fn page_count(&self) -> u32 {
        self.inner.page_count
    }

    /// Number of records parsed. Useful for asserting a file loaded.
    #[wasm_bindgen(getter, js_name = recordCount)]
    pub fn record_count(&self) -> usize {
        self.inner.records.len()
    }

    /// Where on the page did `file:line` end up?
    ///
    /// Returns `{ page, x, y, width, height }` in PDF points, or `undefined`.
    #[wasm_bindgen(js_name = forwardSearch)]
    pub fn forward_search(&self, file: &str, line: i64) -> Result<JsValue, JsValue> {
        match crate::synctex::forward_search(&self.inner, file, line) {
            Some(hit) => to_js(&hit),
            None => Ok(JsValue::UNDEFINED),
        }
    }

    /// Which source line produced the point (`x`, `y`) on `page`?
    ///
    /// Returns `{ file, line }`, or `undefined`.
    #[wasm_bindgen(js_name = inverseSearch)]
    pub fn inverse_search(&self, page: u32, x: f64, y: f64) -> Result<JsValue, JsValue> {
        match crate::synctex::inverse_search(&self.inner, page, x, y) {
            Some(hit) => to_js(&hit),
            None => Ok(JsValue::UNDEFINED),
        }
    }
}

/// The basename of a SyncTeX input path, for matching back to an editor tab.
#[wasm_bindgen(js_name = syncTexBasename)]
pub fn synctex_basename(path: &str) -> String {
    crate::synctex::basename(path).to_string()
}

// ---------------------------------------------------------------------------
// BibTeX
// ---------------------------------------------------------------------------

/// Parses a .bib file into `BibEntry[]`: `{ key, type, fields }`.
#[wasm_bindgen(js_name = parseBib)]
pub fn parse_bib(src: &str) -> Result<JsValue, JsValue> {
    to_js(&crate::bib::parse_bib(src))
}

/// Cite keys in file order, de-duplicated.
#[wasm_bindgen(js_name = parseBibKeys)]
pub fn parse_bib_keys(src: &str) -> Vec<String> {
    crate::bib::parse_bib_keys(src)
}

/// A short "Author, Year" label for one entry, by key.
#[wasm_bindgen(js_name = bibEntryLabel)]
pub fn bib_entry_label(src: &str, key: &str) -> Option<String> {
    crate::bib::parse_bib(src)
        .iter()
        .find(|e| e.key == key)
        .map(crate::bib::entry_label)
}

/// Renders a BibTeX entry, omitting fields with no meaningful value.
#[allow(clippy::too_many_arguments)]
#[wasm_bindgen(js_name = formatBibEntry)]
pub fn format_bib_entry(
    key: &str,
    entry_type: Option<String>,
    title: Option<String>,
    author: Option<String>,
    year: Option<String>,
    journal: Option<String>,
    doi: Option<String>,
    url: Option<String>,
) -> String {
    crate::bib::format_entry(&crate::bib::NewEntry {
        key: key.to_string(),
        entry_type,
        title,
        author,
        year,
        journal,
        doi,
        url,
    })
}

/// Appends an entry unless the key is already defined.
///
/// Returns `{ content, added }` so the caller can skip a needless write — and,
/// under collaboration, a needless broadcast.
#[wasm_bindgen(js_name = upsertBibEntry)]
pub fn upsert_bib_entry(bib: &str, key: &str, entry: &str) -> Result<JsValue, JsValue> {
    let (content, added) = crate::bib::upsert_entry(bib, key, entry);
    to_js(&serde_json::json!({ "content": content, "added": added }))
}

/// Derives a cite key, de-collided against `taken`.
#[wasm_bindgen(js_name = suggestCiteKey)]
pub fn suggest_cite_key(author: &str, year: &str, title: &str, taken: Vec<String>) -> String {
    crate::bib::suggest_cite_key(author, year, title, &taken)
}

// ---------------------------------------------------------------------------
// LaTeX
// ---------------------------------------------------------------------------

/// Parses LaTeX source into a node tree.
#[wasm_bindgen(js_name = parseLatex)]
pub fn parse_latex(source: &str) -> Result<JsValue, JsValue> {
    to_js(&crate::latex::parse_latex(source))
}

/// Splits a document, returning `{ preamble, body }` as node trees.
#[wasm_bindgen(js_name = splitDocument)]
pub fn split_document(source: &str) -> Result<JsValue, JsValue> {
    let (preamble, body) = crate::latex::split_document(source);
    to_js(&serde_json::json!({ "preamble": preamble, "body": body }))
}

/// The section outline of a source document, with line numbers.
#[wasm_bindgen(js_name = parseOutline)]
pub fn parse_outline(source: &str) -> Result<JsValue, JsValue> {
    to_js(&crate::latex::parse_outline(source))
}

/// Counters, labels, citation order and outline for a document.
///
/// Takes source rather than a node tree so the tree never has to cross the
/// boundary twice.
#[wasm_bindgen(js_name = indexDocument)]
pub fn index_document(source: &str) -> Result<JsValue, JsValue> {
    let (preamble, body) = crate::latex::split_document(source);
    let class = crate::latex::document_class(&preamble);
    to_js(&crate::latex::index_document(&body, &class))
}

/// Word count of the document body, markup excluded.
#[wasm_bindgen(js_name = wordCount)]
pub fn word_count(source: &str) -> usize {
    let (_, body) = crate::latex::split_document(source);
    crate::latex::text_content(&body)
        .split_whitespace()
        .filter(|w| w.chars().any(|c| c.is_alphanumeric()))
        .count()
}
