use crate::commands::highlights::insert_highlight;
use crate::db::DbState;
use crate::models::{Citation, Highlight};
use chrono::Utc;
use tauri::State;
use uuid::Uuid;

// ── Core DB logic (testable without Tauri State) ─────────────────────────

#[allow(clippy::too_many_arguments)]
pub(crate) fn insert_citation(
    conn: &rusqlite::Connection,
    id: &str,
    doc_id: &str,
    highlight_id: &str,
    bibtex_key: &str,
    author: &str,
    title: &str,
    year: i64,
    format: &str,
    raw_bibtex: &str,
    created_at: &str,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO citations (id, doc_id, highlight_id, bibtex_key, author, title, year, format, raw_bibtex, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        rusqlite::params![id, doc_id, highlight_id, bibtex_key, author, title, year, format, raw_bibtex, created_at],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn query_citations(conn: &rusqlite::Connection) -> Result<Vec<Citation>, String> {
    let mut stmt = conn
        .prepare("SELECT id, doc_id, highlight_id, bibtex_key, author, title, year, format, raw_bibtex, created_at FROM citations ORDER BY created_at DESC")
        .map_err(|e| e.to_string())?;

    let citations = stmt
        .query_map([], |row| {
            Ok(Citation {
                id: row.get(0)?,
                doc_id: row.get(1)?,
                highlight_id: row.get(2)?,
                bibtex_key: row.get(3)?,
                author: row.get(4)?,
                title: row.get(5)?,
                year: row.get(6)?,
                format: row.get(7)?,
                raw_bibtex: row.get(8)?,
                created_at: row.get(9)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    Ok(citations)
}

pub(crate) fn build_bibtex_export(conn: &rusqlite::Connection) -> Result<String, String> {
    let mut stmt = conn
        .prepare("SELECT raw_bibtex FROM citations ORDER BY created_at")
        .map_err(|e| e.to_string())?;
    let bibs: Vec<String> = stmt
        .query_map([], |row| row.get(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(bibs.join("\n\n"))
}

fn save_citation_source(
    conn: &mut rusqlite::Connection,
    citation: &Citation,
    highlight: &Highlight,
) -> Result<(), String> {
    if citation.doc_id != highlight.doc_id || citation.highlight_id != highlight.id {
        return Err("Citation and highlight must refer to the same source".into());
    }

    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let key_exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM citations WHERE bibtex_key = ?1 COLLATE NOCASE)",
            [&citation.bibtex_key],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if key_exists {
        return Err("Citation key is already in use".into());
    }

    insert_highlight(
        &tx, &highlight.id, &highlight.doc_id, &highlight.text, highlight.page,
        highlight.x, highlight.y, highlight.w, highlight.h, &highlight.color,
        &highlight.quote_prefix, &highlight.quote_suffix, &highlight.created_at,
    )?;
    insert_citation(
        &tx, &citation.id, &citation.doc_id, &citation.highlight_id,
        &citation.bibtex_key, &citation.author, &citation.title, citation.year,
        &citation.format, &citation.raw_bibtex, &citation.created_at,
    )?;
    tx.commit().map_err(|e| e.to_string())
}

// ── Tauri command wrappers ───────────────────────────────────────────────

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn create_citation(
    doc_id: String,
    highlight_id: String,
    bibtex_key: String,
    author: String,
    title: String,
    year: i64,
    format: String,
    raw_bibtex: String,
    state: State<DbState>,
) -> Result<Citation, String> {
    let id = Uuid::new_v4().to_string();
    let created_at = Utc::now().to_rfc3339();

    let conn = state.0.lock().map_err(|e| e.to_string())?;
    insert_citation(&conn, &id, &doc_id, &highlight_id, &bibtex_key, &author, &title, year, &format, &raw_bibtex, &created_at)?;

    Ok(Citation {
        id,
        doc_id,
        highlight_id,
        bibtex_key,
        author,
        title,
        year,
        format,
        raw_bibtex,
        created_at,
    })
}

#[tauri::command]
pub fn save_citation_with_highlight(
    citation: Citation,
    highlight: Highlight,
    state: State<DbState>,
) -> Result<(), String> {
    let mut conn = state.0.lock().map_err(|e| e.to_string())?;
    save_citation_source(&mut conn, &citation, &highlight)
}

#[tauri::command]
pub fn list_citations(state: State<DbState>) -> Result<Vec<Citation>, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    query_citations(&conn)
}

#[tauri::command]
pub fn delete_citation(id: String, state: State<DbState>) -> Result<(), String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "DELETE FROM citations WHERE id = ?1",
        rusqlite::params![id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn export_bibtex(state: State<DbState>) -> Result<String, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    build_bibtex_export(&conn)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers::test_db;

    /// Helper: inserts a dummy document so FK constraints on citations are satisfied
    fn seed_document(conn: &rusqlite::Connection) {
        conn.execute(
            "INSERT INTO documents (id, title, author, year, file_path, indexed_at, content_hash) VALUES ('doc1', 'Test Paper', 'Author', 2024, '/tmp/test.pdf', '2024-01-01', '')",
            [],
        ).unwrap();
    }

    #[test]
    fn citation_source_is_committed_with_its_highlight_and_rolls_back_on_failure() {
        let mut conn = test_db();
        seed_document(&conn);
        let mut highlight = Highlight {
            id: "h1".into(), doc_id: "doc1".into(), text: "A linked passage".into(),
            page: 3, x: 0.1, y: 0.2, w: 0.3, h: 0.02, color: "yellow".into(),
            quote_prefix: "before".into(), quote_suffix: "after".into(),
            created_at: "2026-12-07T00:00:00Z".into(),
        };
        let mut citation = Citation {
            id: "c1".into(), doc_id: "doc1".into(), highlight_id: "h1".into(),
            bibtex_key: "author2026p3-abcd".into(), author: "Author".into(),
            title: "Test Paper".into(), year: 2026, format: "bibtex".into(),
            raw_bibtex: "@article{author2026p3-abcd}".into(),
            created_at: highlight.created_at.clone(),
        };
        save_citation_source(&mut conn, &citation, &highlight).unwrap();
        assert_eq!(query_citations(&conn).unwrap()[0].highlight_id, "h1");
        let saved = crate::commands::highlights::query_highlights(&conn, Some("doc1")).unwrap();
        assert_eq!(saved[0].page, 3);
        assert_eq!(saved[0].text, "A linked passage");

        highlight.id = "h2".into();
        citation.highlight_id = "h2".into();
        citation.bibtex_key = "AUTHOR2026P3-ABCD".into();
        assert_eq!(
            save_citation_source(&mut conn, &citation, &highlight).unwrap_err(),
            "Citation key is already in use",
        );

        // The ID conflict occurs after the second highlight INSERT.
        citation.bibtex_key = "author2026p3-distinct".into();
        assert!(save_citation_source(&mut conn, &citation, &highlight).is_err());
        assert_eq!(query_citations(&conn).unwrap().len(), 1);
        assert_eq!(crate::commands::highlights::query_highlights(&conn, None).unwrap().len(), 1);
    }

    #[test]
    fn create_and_list_citations() {
        let conn = test_db();
        seed_document(&conn);

        // Empty at start
        let citations = query_citations(&conn).unwrap();
        assert!(citations.is_empty());

        // Insert citations linked to doc1
        insert_citation(
            &conn, "c1", "doc1", "", "knuth1984",
            "Donald Knuth", "The TeXbook", 1984,
            "bibtex",
            "@book{knuth1984,\n  author = {Donald Knuth},\n  title = {The TeXbook},\n  year = {1984}\n}",
            "2024-01-01T00:00:00Z",
        ).unwrap();

        insert_citation(
            &conn, "c2", "doc1", "", "lamport1994",
            "Leslie Lamport", "LaTeX: A Document Preparation System", 1994,
            "bibtex",
            "@book{lamport1994,\n  author = {Leslie Lamport},\n  title = {LaTeX: A Document Preparation System},\n  year = {1994}\n}",
            "2024-01-02T00:00:00Z",
        ).unwrap();

        let citations = query_citations(&conn).unwrap();
        assert_eq!(citations.len(), 2);
        // Ordered by created_at DESC
        assert_eq!(citations[0].bibtex_key, "lamport1994");
        assert_eq!(citations[1].bibtex_key, "knuth1984");
    }

    #[test]
    fn export_bibtex_produces_valid_output() {
        let conn = test_db();
        seed_document(&conn);

        let bib1 = "@article{smith2020,\n  author = {Smith, J.},\n  title = {A Great Paper},\n  year = {2020},\n  journal = {Nature}\n}";
        let bib2 = "@inproceedings{doe2021,\n  author = {Doe, J.},\n  title = {Conference Talk},\n  year = {2021},\n  booktitle = {ICML}\n}";

        insert_citation(&conn, "c1", "doc1", "", "smith2020", "Smith, J.", "A Great Paper", 2020, "bibtex", bib1, "2024-01-01T00:00:00Z").unwrap();
        insert_citation(&conn, "c2", "doc1", "", "doe2021", "Doe, J.", "Conference Talk", 2021, "bibtex", bib2, "2024-01-02T00:00:00Z").unwrap();

        let export = build_bibtex_export(&conn).unwrap();

        // Should contain both entries separated by double newline
        assert!(export.contains("@article{smith2020"));
        assert!(export.contains("@inproceedings{doe2021"));
        assert!(export.contains("\n\n"));

        // Entries ordered by created_at ASC (chronological for .bib files)
        let pos1 = export.find("smith2020").unwrap();
        let pos2 = export.find("doe2021").unwrap();
        assert!(pos1 < pos2);
    }

    #[test]
    fn export_bibtex_empty_db() {
        let conn = test_db();
        let export = build_bibtex_export(&conn).unwrap();
        assert_eq!(export, "");
    }
}
