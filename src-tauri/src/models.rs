use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    pub id: String,
    pub title: String,
    pub author: String,
    pub year: i64,
    pub file_path: String,
    pub indexed_at: String,
    pub content_hash: String,
    pub blob_synced_at: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Highlight {
    pub id: String,
    pub doc_id: String,
    pub text: String,
    pub page: i64,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub color: String,
    pub quote_prefix: String,
    pub quote_suffix: String,
    pub created_at: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProvenanceLink {
    pub id: String,
    pub highlight_id: String,
    pub tex_project_id: String,
    pub tex_file: String,
    pub cite_key: Option<String>,
    pub snippet: Option<String>,
    pub created_at: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub id: String,
    pub highlight_id: String,
    pub doc_id: String,
    pub content: String,
    pub ai_generated: bool,
    pub source_text: String,
    pub created_at: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Citation {
    pub id: String,
    pub doc_id: String,
    pub highlight_id: String,
    pub bibtex_key: String,
    pub author: String,
    pub title: String,
    pub year: i64,
    pub format: String,
    pub raw_bibtex: String,
    pub created_at: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TexProject {
    pub id: String,
    pub name: String,
    pub root_file: String,
    pub bib_file: String,
    pub created_at: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Synthesis {
    pub content: String,
    pub note_count: i64,
    pub generated_at: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ParsedMetadata {
    pub title: Option<String>,
    pub author: Option<String>,
    pub year: Option<i64>,
    pub doi: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CompileResult {
    pub errors: Vec<CompileError>,
    pub pdf_path: Option<String>,
}

// CompileError lives in papyr-core so the desktop, browser and Worker
// builds all report diagnostics in one shape. The serialised form is
// unchanged: { line, message, type }.
pub use papyr_core::CompileError;
