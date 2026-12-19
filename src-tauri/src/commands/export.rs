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
        write_project_files(&mut zip, &dir, &format!("tex/{}", safe_name), options)?;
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

/// Walk only real directories/files. Never follow a link outside the project.
fn write_project_files<W: std::io::Write + std::io::Seek>(
    zip: &mut zip::ZipWriter<W>,
    dir: &std::path::Path,
    prefix: &str,
    options: SimpleFileOptions,
) -> Result<(), String> {
    if std::fs::symlink_metadata(dir).map_err(|e| e.to_string())?.file_type().is_symlink() {
        return Ok(());
    }
    for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        if kind.is_symlink() { continue; }
        let name = entry.file_name();
        let name = name.to_str().ok_or("Project filename is not valid UTF-8")?;
        // Backslashes also separate paths in ZIP consumers on Windows.
        if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\', ':']) {
            return Err(format!("Unsafe project filename: {}", name));
        }
        let path = format!("{}/{}", prefix, name);
        if kind.is_dir() {
            write_project_files(zip, &entry.path(), &path, options)?;
        } else if kind.is_file() {
            zip.start_file(path, options).map_err(|e| e.to_string())?;
            zip.write_all(&std::fs::read(entry.path()).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Read};

    #[test]
    fn export_preserves_nested_binary_project_files() {
        let dir = std::env::temp_dir().join(format!("papyr-export-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("figures/nested")).unwrap();
        std::fs::write(dir.join("main.tex"), b"main").unwrap();
        let binary = [0, 255, 128, 1];
        std::fs::write(dir.join("figures/nested/plot.png"), binary).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(std::env::temp_dir(), dir.join("external")).unwrap();
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        write_project_files(&mut writer, &dir, "tex/Test", SimpleFileOptions::default()).unwrap();
        let mut archive = zip::ZipArchive::new(writer.finish().unwrap()).unwrap();
        assert_eq!(archive.len(), 2);
        let mut actual = Vec::new();
        archive.by_name("tex/Test/figures/nested/plot.png").unwrap().read_to_end(&mut actual).unwrap();
        assert_eq!(actual, binary);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
