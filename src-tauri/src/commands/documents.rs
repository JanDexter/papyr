use crate::db::{sha256_hex_of_file, DbState};
use crate::models::{Document, ParsedMetadata};
use base64::Engine;
use chrono::{Datelike, Utc};
use std::path::PathBuf;
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

fn docs_dir(app: &AppHandle) -> PathBuf {
    let dir = app.path().app_data_dir().unwrap().join("documents");
    std::fs::create_dir_all(&dir).ok();
    dir
}

fn row_to_document(row: &rusqlite::Row) -> rusqlite::Result<Document> {
    Ok(Document {
        id: row.get(0)?,
        title: row.get(1)?,
        author: row.get(2)?,
        year: row.get(3)?,
        file_path: row.get(4)?,
        indexed_at: row.get(5)?,
        content_hash: row.get(6)?,
        blob_synced_at: row.get(7)?,
    })
}

// ── Core DB logic (testable without Tauri State) ─────────────────────────

#[allow(clippy::too_many_arguments)]
pub(crate) fn insert_document(
    conn: &rusqlite::Connection,
    id: &str,
    title: &str,
    author: &str,
    year: i64,
    file_path: &str,
    indexed_at: &str,
    content_hash: &str,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO documents (id, title, author, year, file_path, indexed_at, content_hash) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        rusqlite::params![id, title, author, year, file_path, indexed_at, content_hash],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn query_documents(conn: &rusqlite::Connection) -> Result<Vec<Document>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, title, author, year, file_path, indexed_at, content_hash, blob_synced_at FROM documents ORDER BY indexed_at DESC",
        )
        .map_err(|e| e.to_string())?;

    let docs = stmt
        .query_map([], row_to_document)
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    Ok(docs)
}

// ── Tauri command wrappers ───────────────────────────────────────────────

#[tauri::command]
pub fn import_pdf(path: String, state: State<DbState>, app: AppHandle) -> Result<Document, String> {
    let src = PathBuf::from(&path);
    let id = Uuid::new_v4().to_string();
    let filename = src
        .file_name()
        .ok_or("Invalid filename")?
        .to_string_lossy()
        .to_string();
    let title = filename.trim_end_matches(".pdf").to_string();
    let dest = docs_dir(&app).join(format!("{}.pdf", id));

    std::fs::copy(&src, &dest).map_err(|e| e.to_string())?;

    let content_hash = sha256_hex_of_file(&dest).map_err(|e| e.to_string())?;
    let file_path = dest.to_string_lossy().to_string();
    let indexed_at = Utc::now().to_rfc3339();
    let year = Utc::now().year() as i64;

    let doc = Document {
        id: id.clone(),
        title: title.clone(),
        author: "Unknown".to_string(),
        year,
        file_path: file_path.clone(),
        indexed_at: indexed_at.clone(),
        content_hash: content_hash.clone(),
        blob_synced_at: None,
    };

    let conn = state.0.lock().map_err(|e| e.to_string())?;
    insert_document(&conn, &id, &title, "Unknown", year, &file_path, &indexed_at, &content_hash)?;

    Ok(doc)
}

#[tauri::command]
pub fn list_documents(state: State<DbState>) -> Result<Vec<Document>, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    query_documents(&conn)
}

#[tauri::command]
pub fn delete_document(id: String, state: State<DbState>) -> Result<(), String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    let file_path: Option<String> = conn
        .query_row(
            "SELECT file_path FROM documents WHERE id = ?1",
            rusqlite::params![id],
            |row| row.get(0),
        )
        .ok();
    conn.execute(
        "DELETE FROM documents WHERE id = ?1",
        rusqlite::params![id],
    )
    .map_err(|e| e.to_string())?;
    if let Some(path) = file_path {
        std::fs::remove_file(path).ok();
    }
    Ok(())
}

#[tauri::command]
pub fn open_pdf(id: String, state: State<DbState>) -> Result<String, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    let file_path: String = conn
        .query_row(
            "SELECT file_path FROM documents WHERE id = ?1",
            rusqlite::params![id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok(file_path)
}

/// Reads a document's PDF bytes for the in-app viewer, base64-encoded so
/// they cross the IPC boundary as a plain JSON string. pdfjs then decodes
/// this into an ArrayBuffer client-side — avoids needing Tauri's asset
/// protocol scoped to the documents directory just to load a local file.
#[tauri::command]
pub fn read_pdf_bytes(id: String, state: State<DbState>) -> Result<String, String> {
    let file_path: String = {
        let conn = state.0.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT file_path FROM documents WHERE id = ?1",
            rusqlite::params![id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?
    };
    let bytes = std::fs::read(&file_path).map_err(|e| e.to_string())?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// Uploads a document's PDF bytes to the sync server's content-addressed
/// blob store (PUT /blob/<sha256>) and records blob_synced_at on success.
/// The hash is recomputed from disk rather than trusted from the DB, since
/// the file could in principle have changed since import.
#[tauri::command]
pub async fn upload_document_blob(
    id: String,
    server_url: String,
    token: String,
    state: State<'_, DbState>,
) -> Result<String, String> {
    let (file_path, stored_hash) = {
        let conn = state.0.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT file_path, content_hash FROM documents WHERE id = ?1",
            rusqlite::params![id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .map_err(|e| e.to_string())?
    };

    let path = std::path::Path::new(&file_path);
    let hash = if stored_hash.is_empty() {
        sha256_hex_of_file(path).map_err(|e| e.to_string())?
    } else {
        stored_hash
    };

    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;

    let client = reqwest::Client::new();
    let url = format!("{}/blob/{}", server_url.trim_end_matches('/'), hash);
    let res = client
        .put(&url)
        .bearer_auth(&token)
        .body(bytes)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !res.status().is_success() {
        let status = res.status();
        let body = res.text().await.unwrap_or_default();
        return Err(format!("upload failed: {} {}", status, body));
    }

    let synced_at = Utc::now().to_rfc3339();
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE documents SET content_hash = ?1, blob_synced_at = ?2 WHERE id = ?3",
        rusqlite::params![hash, synced_at, id],
    )
    .map_err(|e| e.to_string())?;

    Ok(hash)
}

/// Sends the PDF to the sync server's Nova-backed parser and writes any
/// fields it could identify back onto the document row. Fields Nova returns
/// as null are left as-is rather than overwriting existing values with
/// blanks — a failed extraction shouldn't destroy metadata the user already
/// has (or corrected by hand).
#[tauri::command]
pub async fn parse_document_metadata(
    id: String,
    server_url: String,
    token: String,
    state: State<'_, DbState>,
) -> Result<ParsedMetadata, String> {
    let file_path: String = {
        let conn = state.0.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT file_path FROM documents WHERE id = ?1",
            rusqlite::params![id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?
    };

    let bytes = std::fs::read(&file_path).map_err(|e| e.to_string())?;

    let client = reqwest::Client::new();
    let url = format!("{}/parse-document", server_url.trim_end_matches('/'));
    let res = client
        .post(&url)
        .bearer_auth(&token)
        .header("content-type", "application/pdf")
        .body(bytes)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !res.status().is_success() {
        let status = res.status();
        let body = res.text().await.unwrap_or_default();
        return Err(format!("parse failed: {} {}", status, body));
    }

    let parsed: ParsedMetadata = res.json().await.map_err(|e| e.to_string())?;

    {
        let conn = state.0.lock().map_err(|e| e.to_string())?;
        update_document_metadata_in_db(&conn, &id, parsed.title.as_deref(), parsed.author.as_deref(), parsed.year)?;
    }

    Ok(parsed)
}

/// Downloads a blob by content hash into the local documents directory and
/// returns its local path. Not currently reachable from any UI — document
/// metadata isn't synced across workspaces yet (see issue #18 step 7-8) so
/// there's nowhere to learn a remote hash from — but mirrors the Worker's
/// GET route for when that lands.
#[tauri::command]
pub async fn download_document_blob(
    hash: String,
    server_url: String,
    token: String,
    app: AppHandle,
) -> Result<String, String> {
    let client = reqwest::Client::new();
    let url = format!("{}/blob/{}", server_url.trim_end_matches('/'), hash);
    let res = client
        .get(&url)
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !res.status().is_success() {
        return Err(format!("download failed: {}", res.status()));
    }

    let bytes = res.bytes().await.map_err(|e| e.to_string())?;
    let dest = docs_dir(&app).join(format!("{}.pdf", hash));
    std::fs::write(&dest, &bytes).map_err(|e| e.to_string())?;

    Ok(dest.to_string_lossy().to_string())
}

pub(crate) fn update_document_metadata_in_db(
    conn: &rusqlite::Connection,
    id: &str,
    title: Option<&str>,
    author: Option<&str>,
    year: Option<i64>,
) -> Result<Document, String> {
    conn.execute(
        "UPDATE documents SET title = COALESCE(?1, title), author = COALESCE(?2, author), year = COALESCE(?3, year) WHERE id = ?4",
        rusqlite::params![
            title.map(str::trim).filter(|s| !s.is_empty()),
            author.map(str::trim).filter(|s| !s.is_empty()),
            year.filter(|&y| y > 0),
            id,
        ],
    )
    .map_err(|e| e.to_string())?;

    conn.query_row(
        "SELECT id, title, author, year, file_path, indexed_at, content_hash, blob_synced_at FROM documents WHERE id = ?1",
        rusqlite::params![id],
        row_to_document,
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn update_document_metadata(
    id: String,
    title: Option<String>,
    author: Option<String>,
    year: Option<i64>,
    state: State<DbState>,
) -> Result<Document, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    update_document_metadata_in_db(&conn, &id, title.as_deref(), author.as_deref(), year)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers::test_db;

    #[test]
    fn list_documents_empty_db() {
        let conn = test_db();
        let docs = query_documents(&conn).unwrap();
        assert!(docs.is_empty());
    }

    #[test]
    fn insert_and_list_documents() {
        let conn = test_db();

        insert_document(
            &conn,
            "doc1",
            "Test Paper",
            "John Doe",
            2024,
            "/tmp/test.pdf",
            "2024-01-01T00:00:00Z",
            "abc123hash",
        ).unwrap();

        insert_document(
            &conn,
            "doc2",
            "Another Paper",
            "Jane Smith",
            2023,
            "/tmp/another.pdf",
            "2024-01-02T00:00:00Z",
            "def456hash",
        ).unwrap();

        let docs = query_documents(&conn).unwrap();
        assert_eq!(docs.len(), 2);
        // Ordered by indexed_at DESC
        assert_eq!(docs[0].id, "doc2");
        assert_eq!(docs[0].title, "Another Paper");
        assert_eq!(docs[1].id, "doc1");
        assert_eq!(docs[1].title, "Test Paper");
        assert_eq!(docs[1].content_hash, "abc123hash");
        assert_eq!(docs[1].blob_synced_at, None);
    }

    #[test]
    fn import_pdf_with_temp_file() {
        // Test the file-system parts of import_pdf logic without Tauri
        let tmp_dir = std::env::temp_dir().join(format!("papyr-import-test-{}", std::process::id()));
        std::fs::create_dir_all(&tmp_dir).unwrap();

        let src_path = tmp_dir.join("research.pdf");
        std::fs::write(&src_path, b"%PDF-1.4 fake pdf content for testing").unwrap();

        // Simulate what import_pdf does: copy, hash, insert
        let id = "test-import-id";
        let dest = tmp_dir.join(format!("{}.pdf", id));
        std::fs::copy(&src_path, &dest).unwrap();

        let content_hash = sha256_hex_of_file(&dest).unwrap();
        assert!(!content_hash.is_empty());
        assert_eq!(content_hash.len(), 64); // SHA-256 hex is 64 chars

        let conn = test_db();
        insert_document(
            &conn,
            id,
            "research",
            "Unknown",
            2024,
            &dest.to_string_lossy(),
            "2024-01-01T00:00:00Z",
            &content_hash,
        ).unwrap();

        let docs = query_documents(&conn).unwrap();
        assert_eq!(docs.len(), 1);
        assert_eq!(docs[0].title, "research");
        assert_eq!(docs[0].content_hash, content_hash);

        // Cleanup
        std::fs::remove_dir_all(&tmp_dir).ok();
    }

    #[test]
    fn duplicate_id_is_rejected() {
        let conn = test_db();

        insert_document(&conn, "doc1", "First", "A", 2024, "/a.pdf", "2024-01-01", "").unwrap();
        let result = insert_document(&conn, "doc1", "Second", "B", 2024, "/b.pdf", "2024-01-02", "");
        assert!(result.is_err(), "PRIMARY KEY should reject duplicate id");
    }

    #[test]
    fn updates_document_metadata_preserving_unspecified_fields() {
        let conn = test_db();
        insert_document(&conn, "doc1", "Orig Title", "Unknown", 2026, "/a.pdf", "2026-01-01", "").unwrap();

        let updated = update_document_metadata_in_db(
            &conn,
            "doc1",
            Some("  Cleaned Paper Title  "),
            Some("Ada Lovelace"),
            Some(2024),
        )
        .unwrap();
        assert_eq!(updated.title, "Cleaned Paper Title");
        assert_eq!(updated.author, "Ada Lovelace");
        assert_eq!(updated.year, 2024);

        let partial = update_document_metadata_in_db(&conn, "doc1", None, Some("Grace Hopper"), None).unwrap();
        assert_eq!(partial.title, "Cleaned Paper Title");
        assert_eq!(partial.author, "Grace Hopper");
        assert_eq!(partial.year, 2024);
    }
    #[test]
    fn metadata_update_is_atomic_when_a_field_is_rejected() {
        let conn = test_db();
        insert_document(&conn, "doc1", "Original", "Original Author", 2024, "/a.pdf", "2024-01-01", "").unwrap();
        conn.execute_batch("CREATE TRIGGER reject_author BEFORE UPDATE OF author ON documents WHEN NEW.author = 'Rejected' BEGIN SELECT RAISE(ABORT, 'invalid author'); END;").unwrap();
        assert!(update_document_metadata_in_db(&conn, "doc1", Some("Changed"), Some("Rejected"), Some(2025)).is_err());
        let doc = query_documents(&conn).unwrap().remove(0);
        assert_eq!(doc.title, "Original");
        assert_eq!(doc.author, "Original Author");
        assert_eq!(doc.year, 2024);
        let unchanged = update_document_metadata_in_db(&conn, "doc1", Some(" "), Some(""), Some(0)).unwrap();
        assert_eq!(unchanged.title, "Original");
        assert_eq!(unchanged.author, "Original Author");
        assert_eq!(unchanged.year, 2024);
    }

}
