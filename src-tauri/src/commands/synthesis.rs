use crate::db::DbState;
use crate::models::Synthesis;
use chrono::Utc;
use tauri::State;

#[tauri::command]
pub fn get_synthesis(state: State<DbState>) -> Result<Option<Synthesis>, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    let result = conn
        .query_row(
            "SELECT content, note_count, generated_at FROM synthesis WHERE id = 1",
            [],
            |row| {
                Ok(Synthesis {
                    content: row.get(0)?,
                    note_count: row.get(1)?,
                    generated_at: row.get(2)?,
                })
            },
        )
        .ok();
    Ok(result)
}

#[tauri::command]
pub fn save_synthesis(
    content: String,
    note_count: i64,
    state: State<DbState>,
) -> Result<Synthesis, String> {
    let generated_at = Utc::now().to_rfc3339();
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO synthesis (id, content, note_count, generated_at) VALUES (1, ?1, ?2, ?3)
         ON CONFLICT(id) DO UPDATE SET content = ?1, note_count = ?2, generated_at = ?3",
        rusqlite::params![content, note_count, generated_at],
    )
    .map_err(|e| e.to_string())?;

    Ok(Synthesis { content, note_count, generated_at })
}
