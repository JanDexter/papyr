use crate::commands::latex::project_dir;
use crate::db::DbState;
use std::io::Write;
use tauri::{AppHandle, State};
use zip::write::SimpleFileOptions;

/// Bundles every tex project's files, notes (as individual .md), and
/// citations (as one combined .bib) into a single .zip at dest_path.
/// This is the offline escape hatch: independent of the SQLite file, so it
/// works as a personal backup or as a way to move work into another tool
/// (e.g. Overleaf) if Papyr itself is unavailable.
#[tauri::command]
pub fn export_workspace(
    dest_path: String,
    state: State<DbState>,
    app: AppHandle,
) -> Result<(), String> {
    let file = std::fs::File::create(&dest_path).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

    let conn = state.0.lock().map_err(|e| e.to_string())?;

    let projects: Vec<(String, String)> = {
        let mut stmt = conn
            .prepare("SELECT id, name FROM tex_projects ORDER BY created_at")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<_, _>>()
            .map_err(|e| e.to_string())?;
        rows
    };

    for (id, name) in &projects {
        let dir = project_dir(&app, id)?;
        let safe_name = sanitize_zip_segment(name);
        let entries = std::fs::read_dir(&dir).map_err(|e| e.to_string())?;
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            if !entry.file_type().map_err(|e| e.to_string())?.is_file() {
                continue;
            }
            let file_name = entry.file_name().to_string_lossy().to_string();
            let contents = std::fs::read(entry.path()).map_err(|e| e.to_string())?;
            zip.start_file(format!("tex/{}/{}", safe_name, file_name), options)
                .map_err(|e| e.to_string())?;
            zip.write_all(&contents).map_err(|e| e.to_string())?;
        }
    }

    let notes: Vec<(String, String, String, String)> = {
        let mut stmt = conn
            .prepare("SELECT id, content, source_text, created_at FROM notes ORDER BY created_at")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<_, _>>()
            .map_err(|e| e.to_string())?;
        rows
    };

    for (id, content, source_text, created_at) in &notes {
        let mut md = String::new();
        if !source_text.is_empty() {
            md.push_str(&format!("> {}\n\n", source_text));
        }
        md.push_str(content);
        md.push_str(&format!("\n\n---\n_{}_\n", created_at));
        zip.start_file(format!("notes/{}.md", id), options)
            .map_err(|e| e.to_string())?;
        zip.write_all(md.as_bytes()).map_err(|e| e.to_string())?;
    }

    let bibs: Vec<String> = {
        let mut stmt = conn
            .prepare("SELECT raw_bibtex FROM citations ORDER BY created_at")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| row.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<_, _>>()
            .map_err(|e| e.to_string())?;
        rows
    };

    zip.start_file("citations/references.bib", options)
        .map_err(|e| e.to_string())?;
    zip.write_all(bibs.join("\n\n").as_bytes())
        .map_err(|e| e.to_string())?;

    zip.finish().map_err(|e| e.to_string())?;
    Ok(())
}

fn sanitize_zip_segment(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' || c == ' ' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "untitled".to_string()
    } else {
        trimmed.to_string()
    }
}
