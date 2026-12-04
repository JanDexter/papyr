/// Shared test utilities for creating in-memory SQLite databases with all
/// migrations applied. Used across all `#[cfg(test)]` modules.
use rusqlite::Connection;

/// Creates an in-memory SQLite connection with all migrations applied,
/// matching the schema a real `init_db` call would produce. This avoids
/// needing a file on disk and provides a clean database for each test.
pub fn test_db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;")
        .unwrap();
    crate::db::run_migrations_for_test(&conn).unwrap();
    conn
}
