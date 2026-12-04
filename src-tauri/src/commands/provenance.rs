use crate::db::DbState;
use crate::models::ProvenanceLink;
use chrono::Utc;
use tauri::State;
use uuid::Uuid;

// ── Core DB logic (testable without Tauri State) ─────────────────────────

#[allow(clippy::too_many_arguments)]
pub(crate) fn insert_provenance_link(
    conn: &rusqlite::Connection,
    id: &str,
    highlight_id: &str,
    tex_project_id: &str,
    tex_file: &str,
    cite_key: Option<&str>,
    snippet: Option<&str>,
    created_at: &str,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO provenance_links (id, highlight_id, tex_project_id, tex_file, cite_key, snippet, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        rusqlite::params![id, highlight_id, tex_project_id, tex_file, cite_key, snippet, created_at],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn query_provenance_links(
    conn: &rusqlite::Connection,
    highlight_id: Option<&str>,
    tex_project_id: Option<&str>,
) -> Result<Vec<ProvenanceLink>, String> {
    let map_row = |row: &rusqlite::Row| {
        Ok(ProvenanceLink {
            id: row.get(0)?,
            highlight_id: row.get(1)?,
            tex_project_id: row.get(2)?,
            tex_file: row.get(3)?,
            cite_key: row.get(4)?,
            snippet: row.get(5)?,
            created_at: row.get(6)?,
        })
    };

    let links = match (highlight_id, tex_project_id) {
        (Some(hid), Some(tid)) => {
            let mut stmt = conn
                .prepare("SELECT id, highlight_id, tex_project_id, tex_file, cite_key, snippet, created_at FROM provenance_links WHERE highlight_id = ?1 AND tex_project_id = ?2 ORDER BY created_at")
                .map_err(|e| e.to_string())?;
            let rows = stmt.query_map(rusqlite::params![hid, tid], map_row)
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            rows
        }
        (Some(hid), None) => {
            let mut stmt = conn
                .prepare("SELECT id, highlight_id, tex_project_id, tex_file, cite_key, snippet, created_at FROM provenance_links WHERE highlight_id = ?1 ORDER BY created_at")
                .map_err(|e| e.to_string())?;
            let rows = stmt.query_map(rusqlite::params![hid], map_row)
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            rows
        }
        (None, Some(tid)) => {
            let mut stmt = conn
                .prepare("SELECT id, highlight_id, tex_project_id, tex_file, cite_key, snippet, created_at FROM provenance_links WHERE tex_project_id = ?1 ORDER BY created_at")
                .map_err(|e| e.to_string())?;
            let rows = stmt.query_map(rusqlite::params![tid], map_row)
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            rows
        }
        (None, None) => {
            let mut stmt = conn
                .prepare("SELECT id, highlight_id, tex_project_id, tex_file, cite_key, snippet, created_at FROM provenance_links ORDER BY created_at")
                .map_err(|e| e.to_string())?;
            let rows = stmt.query_map([], map_row)
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            rows
        }
    };

    Ok(links)
}

pub(crate) fn remove_provenance_link(conn: &rusqlite::Connection, id: &str) -> Result<(), String> {
    conn.execute("DELETE FROM provenance_links WHERE id = ?1", rusqlite::params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

// ── Tauri command wrappers ───────────────────────────────────────────────

#[tauri::command]
pub fn create_provenance_link(
    highlight_id: String,
    tex_project_id: String,
    tex_file: String,
    cite_key: Option<String>,
    snippet: Option<String>,
    state: State<DbState>,
) -> Result<ProvenanceLink, String> {
    let id = Uuid::new_v4().to_string();
    let created_at = Utc::now().to_rfc3339();

    let conn = state.0.lock().map_err(|e| e.to_string())?;
    insert_provenance_link(
        &conn,
        &id,
        &highlight_id,
        &tex_project_id,
        &tex_file,
        cite_key.as_deref(),
        snippet.as_deref(),
        &created_at,
    )?;

    Ok(ProvenanceLink {
        id,
        highlight_id,
        tex_project_id,
        tex_file,
        cite_key,
        snippet,
        created_at,
    })
}

#[tauri::command]
pub fn list_provenance_links(
    highlight_id: Option<String>,
    tex_project_id: Option<String>,
    state: State<DbState>,
) -> Result<Vec<ProvenanceLink>, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    query_provenance_links(&conn, highlight_id.as_deref(), tex_project_id.as_deref())
}

#[tauri::command]
pub fn delete_provenance_link(id: String, state: State<DbState>) -> Result<(), String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    remove_provenance_link(&conn, &id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers::test_db;

    fn setup_test_data(conn: &rusqlite::Connection) {
        conn.execute(
            "INSERT INTO documents (id, title, author, year, file_path, indexed_at, content_hash) VALUES ('doc1', 'Test Paper', 'Author', 2024, '/tmp/test.pdf', '2024-01-01', '')",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO highlights (id, doc_id, text, page, x, y, w, h, color, quote_prefix, quote_suffix, created_at) VALUES ('h1', 'doc1', 'some text', 1, 0, 0, 100, 20, 'yellow', 'pre', 'suf', '2024-01-01T00:00:00Z')",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO tex_projects (id, name, root_file, bib_file, created_at) VALUES ('tp1', 'My Thesis', 'main.tex', 'refs.bib', '2024-01-01T00:00:00Z')",
            [],
        ).unwrap();
    }

    #[test]
    fn create_and_list_provenance_links() {
        let conn = test_db();
        setup_test_data(&conn);

        // Empty at start
        let links = query_provenance_links(&conn, Some("h1"), None).unwrap();
        assert!(links.is_empty());

        // Insert a link
        insert_provenance_link(&conn, "pl1", "h1", "tp1", "chapter1.tex", Some("smith2024"), Some("as shown in \\cite{smith2024}"), "2024-01-01T00:00:00Z").unwrap();

        // List by highlight_id
        let links = query_provenance_links(&conn, Some("h1"), None).unwrap();
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].id, "pl1");
        assert_eq!(links[0].tex_file, "chapter1.tex");
        assert_eq!(links[0].cite_key, Some("smith2024".to_string()));
        assert_eq!(links[0].snippet, Some("as shown in \\cite{smith2024}".to_string()));

        // List by tex_project_id
        let links = query_provenance_links(&conn, None, Some("tp1")).unwrap();
        assert_eq!(links.len(), 1);

        // List all
        let links = query_provenance_links(&conn, None, None).unwrap();
        assert_eq!(links.len(), 1);
    }

    #[test]
    fn delete_provenance_link_removes_row() {
        let conn = test_db();
        setup_test_data(&conn);

        insert_provenance_link(&conn, "pl1", "h1", "tp1", "main.tex", None, None, "2024-01-01T00:00:00Z").unwrap();
        let links = query_provenance_links(&conn, None, None).unwrap();
        assert_eq!(links.len(), 1);

        remove_provenance_link(&conn, "pl1").unwrap();
        let links = query_provenance_links(&conn, None, None).unwrap();
        assert!(links.is_empty());
    }

    #[test]
    fn cascade_delete_highlight_removes_provenance() {
        let conn = test_db();
        setup_test_data(&conn);

        insert_provenance_link(&conn, "pl1", "h1", "tp1", "main.tex", None, None, "2024-01-01T00:00:00Z").unwrap();

        // Deleting the highlight should cascade-delete the provenance link
        conn.execute("DELETE FROM highlights WHERE id = 'h1'", []).unwrap();
        let links = query_provenance_links(&conn, None, None).unwrap();
        assert!(links.is_empty());
    }

    #[test]
    fn cascade_delete_tex_project_removes_provenance() {
        let conn = test_db();
        setup_test_data(&conn);

        insert_provenance_link(&conn, "pl1", "h1", "tp1", "main.tex", None, None, "2024-01-01T00:00:00Z").unwrap();

        // Deleting the tex project should cascade-delete the provenance link
        conn.execute("DELETE FROM tex_projects WHERE id = 'tp1'", []).unwrap();
        let links = query_provenance_links(&conn, None, None).unwrap();
        assert!(links.is_empty());
    }

    #[test]
    fn fk_rejects_invalid_highlight() {
        let conn = test_db();
        setup_test_data(&conn);

        let result = insert_provenance_link(&conn, "pl1", "nonexistent", "tp1", "main.tex", None, None, "2024-01-01T00:00:00Z");
        assert!(result.is_err(), "FK constraint should reject nonexistent highlight_id");
    }

    #[test]
    fn fk_rejects_invalid_tex_project() {
        let conn = test_db();
        setup_test_data(&conn);

        let result = insert_provenance_link(&conn, "pl1", "h1", "nonexistent", "main.tex", None, None, "2024-01-01T00:00:00Z");
        assert!(result.is_err(), "FK constraint should reject nonexistent tex_project_id");
    }
}
