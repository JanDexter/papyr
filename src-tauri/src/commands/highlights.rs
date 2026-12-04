use crate::db::DbState;
use crate::models::Highlight;
use chrono::Utc;
use tauri::State;
use uuid::Uuid;

// ── Core DB logic (testable without Tauri State) ─────────────────────────

#[allow(clippy::too_many_arguments)]
pub(crate) fn insert_highlight(
    conn: &rusqlite::Connection,
    id: &str,
    doc_id: &str,
    text: &str,
    page: i64,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    color: &str,
    quote_prefix: &str,
    quote_suffix: &str,
    created_at: &str,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO highlights (id, doc_id, text, page, x, y, w, h, color, quote_prefix, quote_suffix, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        rusqlite::params![id, doc_id, text, page, x, y, w, h, color, quote_prefix, quote_suffix, created_at],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn query_highlights(conn: &rusqlite::Connection, doc_id: Option<&str>) -> Result<Vec<Highlight>, String> {
    let map_row = |row: &rusqlite::Row| {
        Ok(Highlight {
            id: row.get(0)?,
            doc_id: row.get(1)?,
            text: row.get(2)?,
            page: row.get(3)?,
            x: row.get(4)?,
            y: row.get(5)?,
            w: row.get(6)?,
            h: row.get(7)?,
            color: row.get(8)?,
            quote_prefix: row.get::<_, Option<String>>(9)?.unwrap_or_default(),
            quote_suffix: row.get::<_, Option<String>>(10)?.unwrap_or_default(),
            created_at: row.get(11)?,
        })
    };

    let highlights = match doc_id {
        Some(did) => {
            let mut stmt = conn
                .prepare("SELECT id, doc_id, text, page, x, y, w, h, color, quote_prefix, quote_suffix, created_at FROM highlights WHERE doc_id = ?1 ORDER BY created_at")
                .map_err(|e| e.to_string())?;
            let rows = stmt.query_map(rusqlite::params![did], map_row)
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            rows
        }
        None => {
            let mut stmt = conn
                .prepare("SELECT id, doc_id, text, page, x, y, w, h, color, quote_prefix, quote_suffix, created_at FROM highlights ORDER BY created_at")
                .map_err(|e| e.to_string())?;
            let rows = stmt.query_map([], map_row)
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            rows
        }
    };

    Ok(highlights)
}

// ── Tauri command wrappers ───────────────────────────────────────────────

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn create_highlight(
    doc_id: String,
    text: String,
    page: i64,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    color: String,
    quote_prefix: Option<String>,
    quote_suffix: Option<String>,
    state: State<DbState>,
) -> Result<Highlight, String> {
    let id = Uuid::new_v4().to_string();
    let created_at = Utc::now().to_rfc3339();
    let prefix = quote_prefix.unwrap_or_default();
    let suffix = quote_suffix.unwrap_or_default();

    let conn = state.0.lock().map_err(|e| e.to_string())?;
    insert_highlight(&conn, &id, &doc_id, &text, page, x, y, w, h, &color, &prefix, &suffix, &created_at)?;

    Ok(Highlight {
        id,
        doc_id,
        text,
        page,
        x,
        y,
        w,
        h,
        color,
        quote_prefix: prefix,
        quote_suffix: suffix,
        created_at,
    })
}

#[tauri::command]
pub fn list_highlights(
    doc_id: Option<String>,
    state: State<DbState>,
) -> Result<Vec<Highlight>, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    query_highlights(&conn, doc_id.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers::test_db;

    #[test]
    fn create_and_list_highlights() {
        let conn = test_db();

        // Need a document for FK constraint
        conn.execute(
            "INSERT INTO documents (id, title, author, year, file_path, indexed_at, content_hash) VALUES ('doc1', 'Test Paper', 'Author', 2024, '/tmp/test.pdf', '2024-01-01', '')",
            [],
        ).unwrap();

        // Empty at start
        let highlights = query_highlights(&conn, Some("doc1")).unwrap();
        assert!(highlights.is_empty());

        // Insert highlights
        insert_highlight(&conn, "h1", "doc1", "Important text", 1, 10.0, 20.0, 100.0, 15.0, "yellow", "before ctx", "after ctx", "2024-01-01T00:00:00Z").unwrap();
        insert_highlight(&conn, "h2", "doc1", "Another highlight", 2, 5.0, 50.0, 200.0, 12.0, "green", "", "", "2024-01-02T00:00:00Z").unwrap();

        // List all for doc
        let highlights = query_highlights(&conn, Some("doc1")).unwrap();
        assert_eq!(highlights.len(), 2);
        // Ordered by created_at ASC
        assert_eq!(highlights[0].id, "h1");
        assert_eq!(highlights[0].text, "Important text");
        assert_eq!(highlights[0].page, 1);
        assert_eq!(highlights[0].color, "yellow");
        assert_eq!(highlights[0].quote_prefix, "before ctx");
        assert_eq!(highlights[0].quote_suffix, "after ctx");
        assert_eq!(highlights[1].id, "h2");
        assert_eq!(highlights[1].color, "green");
    }

    #[test]
    fn list_highlights_unfiltered() {
        let conn = test_db();

        conn.execute(
            "INSERT INTO documents (id, title, author, year, file_path, indexed_at, content_hash) VALUES ('doc1', 'Test', 'A', 2024, '/tmp/a.pdf', '2024-01-01', '')",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO documents (id, title, author, year, file_path, indexed_at, content_hash) VALUES ('doc2', 'Test2', 'B', 2024, '/tmp/b.pdf', '2024-01-01', '')",
            [],
        ).unwrap();

        insert_highlight(&conn, "h1", "doc1", "First", 1, 0.0, 0.0, 0.0, 0.0, "yellow", "", "", "2024-01-01T00:00:00Z").unwrap();
        insert_highlight(&conn, "h2", "doc2", "Second", 1, 0.0, 0.0, 0.0, 0.0, "blue", "", "", "2024-01-02T00:00:00Z").unwrap();

        // No filter returns all
        let all = query_highlights(&conn, None).unwrap();
        assert_eq!(all.len(), 2);
    }

    #[test]
    fn highlight_fk_rejects_invalid_doc() {
        let conn = test_db();

        let result = insert_highlight(&conn, "h1", "nonexistent", "text", 1, 0.0, 0.0, 0.0, 0.0, "yellow", "", "", "2024-01-01T00:00:00Z");
        assert!(result.is_err(), "FK constraint should reject nonexistent doc_id");
    }
}
