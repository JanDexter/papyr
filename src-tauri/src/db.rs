use rusqlite::{Connection, Result};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::Mutex;

pub struct DbState(pub Mutex<Connection>);

pub fn init_db(db_path: &Path) -> Result<Connection> {
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent).ok();
    }
    let conn = Connection::open(db_path)?;
    conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;")?;
    run_migrations(&conn)?;
    migrate_add_fk_constraints(&conn)?;
    migrate_add_content_hash(&conn)?;
    migrate_add_synthesis(&conn)?;
    migrate_add_provenance(&conn)?;
    Ok(conn)
}

pub fn sha256_hex_of_file(path: &Path) -> std::io::Result<String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex_encode(&hasher.finalize()))
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn run_migrations(conn: &Connection) -> Result<()> {
    conn.execute_batch("
        CREATE TABLE IF NOT EXISTS documents (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            author TEXT NOT NULL DEFAULT 'Unknown',
            year INTEGER NOT NULL DEFAULT 0,
            file_path TEXT NOT NULL,
            indexed_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS highlights (
            id TEXT PRIMARY KEY,
            doc_id TEXT NOT NULL,
            text TEXT NOT NULL,
            page INTEGER NOT NULL DEFAULT 1,
            x REAL NOT NULL DEFAULT 0,
            y REAL NOT NULL DEFAULT 0,
            w REAL NOT NULL DEFAULT 0,
            h REAL NOT NULL DEFAULT 0,
            color TEXT NOT NULL DEFAULT 'yellow',
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS notes (
            id TEXT PRIMARY KEY,
            highlight_id TEXT NOT NULL DEFAULT '',
            doc_id TEXT NOT NULL DEFAULT '',
            content TEXT NOT NULL DEFAULT '',
            ai_generated INTEGER NOT NULL DEFAULT 0,
            source_text TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS citations (
            id TEXT PRIMARY KEY,
            doc_id TEXT NOT NULL DEFAULT '',
            highlight_id TEXT NOT NULL DEFAULT '',
            bibtex_key TEXT NOT NULL,
            author TEXT NOT NULL DEFAULT '',
            title TEXT NOT NULL DEFAULT '',
            year INTEGER NOT NULL DEFAULT 0,
            format TEXT NOT NULL DEFAULT 'bibtex',
            raw_bibtex TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS tex_projects (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            root_file TEXT NOT NULL DEFAULT 'main.tex',
            bib_file TEXT NOT NULL DEFAULT 'references.bib',
            created_at TEXT NOT NULL
        );
    ")?;
    Ok(())
}

/// Rebuilds highlights/notes/citations with `doc_id` FOREIGN KEY ... ON DELETE
/// CASCADE and indexes, so deleting a document cleans up everything that
/// referenced it instead of leaving orphaned rows. SQLite can't add a FK
/// constraint via ALTER TABLE, so existing tables (created by the plain
/// CREATE TABLE IF NOT EXISTS above, pre-dating this migration) are
/// recreated in place; orphaned rows referencing a doc_id that no longer
/// exists are dropped in the process — the retroactive cleanup this
/// migration exists to provide going forward. `highlight_id` is left
/// unconstrained: create_citation legitimately passes '' for "no highlight",
/// which a FK would reject as an unmatched reference.
fn migrate_add_fk_constraints(conn: &Connection) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version >= 1 {
        return Ok(());
    }

    conn.execute_batch("PRAGMA foreign_keys = OFF;")?;
    conn.execute_batch("
        BEGIN;

        ALTER TABLE highlights RENAME TO highlights_old;
        CREATE TABLE highlights (
            id TEXT PRIMARY KEY,
            doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            text TEXT NOT NULL,
            page INTEGER NOT NULL DEFAULT 1,
            x REAL NOT NULL DEFAULT 0,
            y REAL NOT NULL DEFAULT 0,
            w REAL NOT NULL DEFAULT 0,
            h REAL NOT NULL DEFAULT 0,
            color TEXT NOT NULL DEFAULT 'yellow',
            created_at TEXT NOT NULL
        );
        INSERT INTO highlights SELECT * FROM highlights_old WHERE doc_id IN (SELECT id FROM documents);
        DROP TABLE highlights_old;

        ALTER TABLE notes RENAME TO notes_old;
        CREATE TABLE notes (
            id TEXT PRIMARY KEY,
            highlight_id TEXT NOT NULL DEFAULT '',
            doc_id TEXT NOT NULL DEFAULT '' REFERENCES documents(id) ON DELETE CASCADE,
            content TEXT NOT NULL DEFAULT '',
            ai_generated INTEGER NOT NULL DEFAULT 0,
            source_text TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );
        INSERT INTO notes SELECT * FROM notes_old WHERE doc_id IN (SELECT id FROM documents) OR doc_id = '';
        DROP TABLE notes_old;

        ALTER TABLE citations RENAME TO citations_old;
        CREATE TABLE citations (
            id TEXT PRIMARY KEY,
            doc_id TEXT NOT NULL DEFAULT '' REFERENCES documents(id) ON DELETE CASCADE,
            highlight_id TEXT NOT NULL DEFAULT '',
            bibtex_key TEXT NOT NULL,
            author TEXT NOT NULL DEFAULT '',
            title TEXT NOT NULL DEFAULT '',
            year INTEGER NOT NULL DEFAULT 0,
            format TEXT NOT NULL DEFAULT 'bibtex',
            raw_bibtex TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );
        INSERT INTO citations SELECT * FROM citations_old WHERE doc_id IN (SELECT id FROM documents) OR doc_id = '';
        DROP TABLE citations_old;

        CREATE INDEX IF NOT EXISTS idx_highlights_doc_id ON highlights(doc_id);
        CREATE INDEX IF NOT EXISTS idx_notes_doc_id ON notes(doc_id);
        CREATE INDEX IF NOT EXISTS idx_notes_highlight_id ON notes(highlight_id);
        CREATE INDEX IF NOT EXISTS idx_citations_doc_id ON citations(doc_id);
        CREATE INDEX IF NOT EXISTS idx_citations_highlight_id ON citations(highlight_id);

        PRAGMA user_version = 1;

        COMMIT;
    ")?;
    conn.execute_batch("PRAGMA foreign_keys = ON;")?;

    Ok(())
}

/// Adds content_hash (sha256 of the PDF bytes — the identity blob sync and
/// cross-workspace dedup are keyed on) and blob_synced_at (NULL until the
/// file has been uploaded once) to documents, then backfills content_hash
/// for any pre-existing rows by hashing their file_path on disk. A missing
/// file on disk (moved/deleted outside the app) is left with an empty
/// hash rather than failing the whole migration — that document just
/// won't be sync-eligible until re-imported.
fn migrate_add_content_hash(conn: &Connection) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version >= 2 {
        return Ok(());
    }

    conn.execute_batch("
        ALTER TABLE documents ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';
        ALTER TABLE documents ADD COLUMN blob_synced_at TEXT;
        CREATE INDEX IF NOT EXISTS idx_documents_content_hash ON documents(content_hash);
    ")?;

    let rows: Vec<(String, String)> = {
        let mut stmt = conn.prepare("SELECT id, file_path FROM documents WHERE content_hash = ''")?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<_, _>>()?;
        rows
    };

    for (id, file_path) in rows {
        if let Ok(hash) = sha256_hex_of_file(Path::new(&file_path)) {
            conn.execute(
                "UPDATE documents SET content_hash = ?1 WHERE id = ?2",
                rusqlite::params![hash, id],
            )?;
        }
    }

    conn.execute_batch("PRAGMA user_version = 2;")?;
    Ok(())
}

/// Caches the generated dashboard synthesis so it survives a restart
/// instead of costing another model call on every launch. A single row
/// (enforced by the CHECK) — there's only ever one current synthesis.
fn migrate_add_synthesis(conn: &Connection) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version >= 3 {
        return Ok(());
    }
    conn.execute_batch("
        CREATE TABLE IF NOT EXISTS synthesis (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            content TEXT NOT NULL,
            note_count INTEGER NOT NULL DEFAULT 0,
            generated_at TEXT NOT NULL
        );
        PRAGMA user_version = 3;
    ")?;
    Ok(())
}

/// Creates the provenance_links table (PDF highlight ↔ LaTeX span) and adds
/// quote_prefix/quote_suffix columns to highlights for anchoring context.
fn migrate_add_provenance(conn: &Connection) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version >= 4 {
        return Ok(());
    }

    conn.execute_batch("
        CREATE TABLE IF NOT EXISTS provenance_links (
            id TEXT PRIMARY KEY,
            highlight_id TEXT NOT NULL REFERENCES highlights(id) ON DELETE CASCADE,
            tex_project_id TEXT NOT NULL REFERENCES tex_projects(id) ON DELETE CASCADE,
            tex_file TEXT NOT NULL,
            cite_key TEXT,
            snippet TEXT,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_provenance_highlight ON provenance_links(highlight_id);
        CREATE INDEX IF NOT EXISTS idx_provenance_tex_project ON provenance_links(tex_project_id);
    ")?;

    // Safe ALTER TABLE: check if columns exist before adding them
    let has_quote_prefix: bool = conn
        .prepare("SELECT 1 FROM pragma_table_info('highlights') WHERE name = 'quote_prefix'")
        .and_then(|mut s| s.exists([]))
        .unwrap_or(false);
    if !has_quote_prefix {
        conn.execute_batch("ALTER TABLE highlights ADD COLUMN quote_prefix TEXT DEFAULT '';")?;
    }

    let has_quote_suffix: bool = conn
        .prepare("SELECT 1 FROM pragma_table_info('highlights') WHERE name = 'quote_suffix'")
        .and_then(|mut s| s.exists([]))
        .unwrap_or(false);
    if !has_quote_suffix {
        conn.execute_batch("ALTER TABLE highlights ADD COLUMN quote_suffix TEXT DEFAULT '';")?;
    }

    conn.execute_batch("PRAGMA user_version = 4;")?;
    Ok(())
}

/// Applies all migrations to an already-opened connection. This is the
/// test-friendly equivalent of `init_db` that skips the file-open step.
/// Not `pub` outside the crate — only test_helpers uses it.
#[doc(hidden)]
#[cfg(test)]
pub fn run_migrations_for_test(conn: &Connection) -> Result<()> {
    run_migrations(conn)?;
    migrate_add_fk_constraints(conn)?;
    migrate_add_content_hash(conn)?;
    migrate_add_synthesis(conn)?;
    migrate_add_provenance(conn)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers::test_db;

    #[test]
    fn init_in_memory_succeeds() {
        let conn = test_db();
        // Verify that key tables exist
        let tables: Vec<String> = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(tables.contains(&"documents".to_string()));
        assert!(tables.contains(&"highlights".to_string()));
        assert!(tables.contains(&"notes".to_string()));
        assert!(tables.contains(&"citations".to_string()));
        assert!(tables.contains(&"tex_projects".to_string()));
        assert!(tables.contains(&"synthesis".to_string()));
        assert!(tables.contains(&"provenance_links".to_string()));
    }

    #[test]
    fn migrations_are_idempotent() {
        let conn = test_db();
        // Running all migrations again should be a no-op (guarded by user_version checks)
        run_migrations(&conn).unwrap();
        migrate_add_fk_constraints(&conn).unwrap();
        migrate_add_content_hash(&conn).unwrap();
        migrate_add_synthesis(&conn).unwrap();
        migrate_add_provenance(&conn).unwrap();

        // DB is still at version 4
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(version, 4);
    }

    #[test]
    fn sha256_hex_of_file_computes_correctly() {
        let tmp = std::env::temp_dir().join(format!("papyr-sha256-test-{}.bin", std::process::id()));
        std::fs::write(&tmp, b"hello world").unwrap();

        let hash = sha256_hex_of_file(&tmp).unwrap();

        // Known SHA-256 of "hello world"
        assert_eq!(
            hash,
            "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"
        );

        std::fs::remove_file(&tmp).ok();
    }

    #[test]
    fn sha256_hex_of_file_missing_file_returns_error() {
        let result = sha256_hex_of_file(Path::new("/nonexistent/path/to/file.bin"));
        assert!(result.is_err());
    }

    #[test]
    fn migrates_pre_existing_db_and_drops_orphans() {
        // Simulate a database created by an older build: no FK constraints,
        // no user_version, and an orphaned highlight left over from a
        // document that was deleted before this migration existed.
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("
            CREATE TABLE documents (id TEXT PRIMARY KEY, title TEXT NOT NULL,
                author TEXT NOT NULL DEFAULT 'Unknown', year INTEGER NOT NULL DEFAULT 0,
                file_path TEXT NOT NULL, indexed_at TEXT NOT NULL);
            CREATE TABLE highlights (id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, text TEXT NOT NULL,
                page INTEGER NOT NULL DEFAULT 1, x REAL NOT NULL DEFAULT 0, y REAL NOT NULL DEFAULT 0,
                w REAL NOT NULL DEFAULT 0, h REAL NOT NULL DEFAULT 0, color TEXT NOT NULL DEFAULT 'yellow',
                created_at TEXT NOT NULL);
            CREATE TABLE notes (id TEXT PRIMARY KEY, highlight_id TEXT NOT NULL DEFAULT '',
                doc_id TEXT NOT NULL DEFAULT '', content TEXT NOT NULL DEFAULT '',
                ai_generated INTEGER NOT NULL DEFAULT 0, source_text TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL);
            CREATE TABLE citations (id TEXT PRIMARY KEY, doc_id TEXT NOT NULL DEFAULT '',
                highlight_id TEXT NOT NULL DEFAULT '', bibtex_key TEXT NOT NULL,
                author TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '',
                year INTEGER NOT NULL DEFAULT 0, format TEXT NOT NULL DEFAULT 'bibtex',
                raw_bibtex TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);

            INSERT INTO documents VALUES ('doc1', 'Real Paper', 'Someone', 2024, '/tmp/doc1.pdf', 'now');
            INSERT INTO highlights VALUES ('h1', 'doc1', 'kept', 1, 0, 0, 0, 0, 'yellow', 'now');
            INSERT INTO highlights VALUES ('h2', 'gone', 'orphaned', 1, 0, 0, 0, 0, 'yellow', 'now');
            INSERT INTO notes VALUES ('n1', 'h1', 'doc1', 'kept note', 0, '', 'now');
            INSERT INTO notes VALUES ('n2', 'h2', 'gone', 'orphaned note', 0, '', 'now');
        ")
        .unwrap();

        migrate_add_fk_constraints(&conn).unwrap();

        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(version, 1);

        let highlight_ids: Vec<String> = conn
            .prepare("SELECT id FROM highlights ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(highlight_ids, vec!["h1".to_string()]);

        let note_ids: Vec<String> = conn
            .prepare("SELECT id FROM notes ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(note_ids, vec!["n1".to_string()]);

        // FK now enforced going forward: a bogus doc_id must be rejected.
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        let bad_insert = conn.execute(
            "INSERT INTO highlights (id, doc_id, text) VALUES ('h3', 'nonexistent', 'x')",
            [],
        );
        assert!(bad_insert.is_err());

        // Cascade: deleting the document removes its highlight and note too.
        conn.execute("DELETE FROM documents WHERE id = 'doc1'", []).unwrap();
        let remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM highlights", [], |r| r.get(0))
            .unwrap();
        assert_eq!(remaining, 0);
        let remaining_notes: i64 = conn
            .query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(remaining_notes, 0);

        // Re-running the migration on an already-migrated DB is a no-op.
        migrate_add_fk_constraints(&conn).unwrap();
    }

    #[test]
    fn backfills_content_hash_for_pre_existing_documents() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("
            CREATE TABLE documents (id TEXT PRIMARY KEY, title TEXT NOT NULL,
                author TEXT NOT NULL DEFAULT 'Unknown', year INTEGER NOT NULL DEFAULT 0,
                file_path TEXT NOT NULL, indexed_at TEXT NOT NULL);
        ")
        .unwrap();

        let tmp_path = std::env::temp_dir().join(format!("papyr-hash-test-{}.pdf", std::process::id()));
        std::fs::write(&tmp_path, b"hello papyr").unwrap();
        let expected_hash = sha256_hex_of_file(&tmp_path).unwrap();

        conn.execute(
            "INSERT INTO documents (id, title, file_path, indexed_at) VALUES ('doc1', 'Real Paper', ?1, 'now')",
            rusqlite::params![tmp_path.to_string_lossy().to_string()],
        )
        .unwrap();
        // A document whose file has since gone missing shouldn't block the migration.
        conn.execute(
            "INSERT INTO documents (id, title, file_path, indexed_at) VALUES ('doc2', 'Missing File', '/nonexistent/gone.pdf', 'now')",
            [],
        )
        .unwrap();

        migrate_add_content_hash(&conn).unwrap();

        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(version, 2);

        let hash1: String = conn
            .query_row("SELECT content_hash FROM documents WHERE id = 'doc1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(hash1, expected_hash);

        let synced1: Option<String> = conn
            .query_row("SELECT blob_synced_at FROM documents WHERE id = 'doc1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(synced1, None);

        let hash2: String = conn
            .query_row("SELECT content_hash FROM documents WHERE id = 'doc2'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(hash2, "", "missing file on disk should leave hash empty, not fail the migration");

        // Re-running is a no-op (guarded by user_version).
        migrate_add_content_hash(&conn).unwrap();

        std::fs::remove_file(&tmp_path).ok();
    }
}
