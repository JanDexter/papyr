//! LaTeX source analysis.
//!
//! A parser producing a node tree, and the passes that read structure out of
//! it: the section outline, and the counter/label index that makes
//! cross-references resolvable.

pub mod numbering;
pub mod parse;

pub use numbering::{document_class, index_document, parse_outline, DocumentIndex, OutlineItem};
pub use parse::{apply_ligatures, parse_latex, split_document, text_content, Node};
