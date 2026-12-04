use crate::db::DbState;
use crate::models::Note;
use chrono::Utc;
use tauri::State;
use uuid::Uuid;

// ── Core DB logic (testable without Tauri State) ─────────────────────────

#[allow(clippy::too_many_arguments)]
pub(crate) fn insert_note(
    conn: &rusqlite::Connection,
    id: &str,
    highlight_id: &str,
    doc_id: &str,
    content: &str,
    ai_generated: bool,
    source_text: &str,
    created_at: &str,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO notes (id, highlight_id, doc_id, content, ai_generated, source_text, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        rusqlite::params![id, highlight_id, doc_id, content, ai_generated as i64, source_text, created_at],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn query_notes(conn: &rusqlite::Connection, doc_id: Option<&str>) -> Result<Vec<Note>, String> {
    let map_row = |row: &rusqlite::Row| {
        Ok(Note {
            id: row.get(0)?,
            highlight_id: row.get(1)?,
            doc_id: row.get(2)?,
            content: row.get(3)?,
            ai_generated: row.get::<_, i64>(4)? != 0,
            source_text: row.get(5)?,
            created_at: row.get(6)?,
        })
    };

    match doc_id {
        Some(did) => {
            let mut stmt = conn
                .prepare("SELECT id, highlight_id, doc_id, content, ai_generated, source_text, created_at FROM notes WHERE doc_id = ?1 ORDER BY created_at DESC")
                .map_err(|e| e.to_string())?;
            let rows = stmt.query_map(rusqlite::params![did], map_row)
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            Ok(rows)
        }
        None => {
            let mut stmt = conn
                .prepare("SELECT id, highlight_id, doc_id, content, ai_generated, source_text, created_at FROM notes ORDER BY created_at DESC")
                .map_err(|e| e.to_string())?;
            let rows = stmt.query_map([], map_row)
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            Ok(rows)
        }
    }
}

// ── Tauri command wrappers ───────────────────────────────────────────────

#[tauri::command]
pub fn create_note(
    highlight_id: String,
    doc_id: String,
    content: String,
    source_text: String,
    ai_generated: bool,
    state: State<DbState>,
) -> Result<Note, String> {
    let id = Uuid::new_v4().to_string();
    let created_at = Utc::now().to_rfc3339();

    let conn = state.0.lock().map_err(|e| e.to_string())?;
    insert_note(&conn, &id, &highlight_id, &doc_id, &content, ai_generated, &source_text, &created_at)?;

    Ok(Note {
        id,
        highlight_id,
        doc_id,
        content,
        ai_generated,
        source_text,
        created_at,
    })
}

#[tauri::command]
pub fn list_notes(doc_id: Option<String>, state: State<DbState>) -> Result<Vec<Note>, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    query_notes(&conn, doc_id.as_deref())
}

#[tauri::command]
pub fn update_note(id: String, content: String, state: State<DbState>) -> Result<(), String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE notes SET content = ?1 WHERE id = ?2",
        rusqlite::params![content, id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn delete_note(id: String, state: State<DbState>) -> Result<(), String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM notes WHERE id = ?1", rusqlite::params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers::test_db;

    #[test]
    fn create_and_list_notes() {
        let conn = test_db();

        // Empty at start
        let notes = query_notes(&conn, None).unwrap();
        assert!(notes.is_empty());

        // Insert a document for FK satisfaction
        conn.execute(
            "INSERT INTO documents (id, title, author, year, file_path, indexed_at, content_hash) VALUES ('doc1', 'Test', 'Author', 2024, '/tmp/test.pdf', '2024-01-01', '')",
            [],
        ).unwrap();

        // Insert notes linked to the document
        insert_note(&conn, "n1", "", "doc1", "First note", false, "source", "2024-01-01T00:00:00Z").unwrap();
        insert_note(&conn, "n2", "", "doc1", "Second note", true, "", "2024-01-02T00:00:00Z").unwrap();

        // List all
        let notes = query_notes(&conn, None).unwrap();
        assert_eq!(notes.len(), 2);
        // Ordered by created_at DESC
        assert_eq!(notes[0].id, "n2");
        assert_eq!(notes[1].id, "n1");
        assert!(notes[0].ai_generated);
        assert!(!notes[1].ai_generated);
    }

    #[test]
    fn list_notes_filtered_by_doc_id() {
        let conn = test_db();

        // Insert documents so FK is satisfied
        conn.execute(
            "INSERT INTO documents (id, title, author, year, file_path, indexed_at, content_hash) VALUES ('doc1', 'Test', 'Author', 2024, '/tmp/test.pdf', '2024-01-01', '')",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO documents (id, title, author, year, file_path, indexed_at, content_hash) VALUES ('doc2', 'Test2', 'Author', 2024, '/tmp/test2.pdf', '2024-01-01', '')",
            [],
        ).unwrap();

        insert_note(&conn, "n1", "", "doc1", "Linked to doc1", false, "", "2024-01-01T00:00:00Z").unwrap();
        insert_note(&conn, "n2", "", "doc2", "Linked to doc2", false, "", "2024-01-02T00:00:00Z").unwrap();

        let linked = query_notes(&conn, Some("doc1")).unwrap();
        assert_eq!(linked.len(), 1);
        assert_eq!(linked[0].id, "n1");

        let all = query_notes(&conn, None).unwrap();
        assert_eq!(all.len(), 2);
    }
}
