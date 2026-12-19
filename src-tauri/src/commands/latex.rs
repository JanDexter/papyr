use crate::db::DbState;
#[cfg(test)]
use crate::models::CompileError;
use crate::models::{CompileResult, TexProject};
use base64::Engine;
use chrono::Utc;
use std::path::PathBuf;
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

const DEFAULT_TEX: &str = r#"\documentclass[11pt,a4paper]{article}
\usepackage[utf8]{inputenc}
\usepackage{amsmath}
\usepackage{graphicx}
\usepackage{hyperref}

\title{Untitled Title}
\author{Author Name}
\date{\today}

\begin{document}

\maketitle

\begin{abstract}
Your abstract goes here...
\end{abstract}

\section{Introduction}
Start writing your introduction...

\end{document}"#;

const DEFAULT_BIB: &str = r#"@article{example,
  title   = {Example Reference},
  author  = {Author, Example},
  year    = {2024},
  journal = {Journal Name}
}"#;

/// Rejects anything that isn't a plain path segment: no separators, no `..`,
/// not empty. Used for `project_id` so it cannot escape the app data dir.
fn is_safe_component(s: &str) -> bool {
    !s.is_empty() && !s.contains("..") && !s.contains('/') && !s.contains('\\')
}

/// Validates a project-relative forward-slash path (e.g. `main.tex` or
/// `figures/fig1.png`), rejecting traversal, drive letters, backslashes, or
/// leading/empty segments.
fn is_safe_relative_path(s: &str) -> bool {
    if s.is_empty() || s.contains('\\') || s.contains(':') || s.contains('\0') {
        return false;
    }
    s.split('/')
        .all(|seg| !seg.is_empty() && seg != "." && seg != ".." && !seg.contains(".."))
}

pub(crate) fn project_dir(app: &AppHandle, project_id: &str) -> Result<PathBuf, String> {
    if !is_safe_component(project_id) {
        return Err("Invalid project id".to_string());
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("tex")
        .join(project_id);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn safe_file_path(dir: &std::path::Path, filename: &str) -> Result<PathBuf, String> {
    if !is_safe_relative_path(filename) {
        return Err(format!("Invalid filename: {}", filename));
    }
    let mut path = dir.to_path_buf();
    for segment in filename.split('/') {
        path.push(segment);
    }
    Ok(path)
}

#[tauri::command]
pub fn create_tex_project(
    name: String,
    root_file: Option<String>,
    bib_file: Option<String>,
    state: State<DbState>,
    app: AppHandle,
) -> Result<TexProject, String> {
    let imported = root_file.is_some();
    let root_file = root_file.unwrap_or_else(|| "main.tex".to_string());
    let bib_file = bib_file.unwrap_or_else(|| "references.bib".to_string());
    root_stem(&root_file)?;
    if !is_safe_relative_path(&bib_file) {
        return Err("Invalid bibliography path".to_string());
    }
    let id = Uuid::new_v4().to_string();
    let created_at = Utc::now().to_rfc3339();
    let dir = project_dir(&app, &id)?;

    if !imported {
        std::fs::write(dir.join("main.tex"), DEFAULT_TEX).map_err(|e| e.to_string())?;
        std::fs::write(dir.join("references.bib"), DEFAULT_BIB).map_err(|e| e.to_string())?;
    }

    let project = TexProject {
        id: id.clone(),
        name: name.clone(),
        root_file,
        bib_file,
        created_at: created_at.clone(),
    };

    let conn = state.0.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO tex_projects (id, name, root_file, bib_file, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![id, name, project.root_file, project.bib_file, created_at],
    )
    .map_err(|e| {
        if imported {
            let _ = std::fs::remove_dir(&dir);
        }
        e.to_string()
    })?;

    Ok(project)
}

#[tauri::command]
pub fn list_tex_projects(state: State<DbState>) -> Result<Vec<TexProject>, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare("SELECT id, name, root_file, bib_file, created_at FROM tex_projects ORDER BY created_at")
        .map_err(|e| e.to_string())?;

    let projects = stmt
        .query_map([], |row| {
            Ok(TexProject {
                id: row.get(0)?,
                name: row.get(1)?,
                root_file: row.get(2)?,
                bib_file: row.get(3)?,
                created_at: row.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    Ok(projects)
}

#[tauri::command]
pub fn read_tex_file(
    project_id: String,
    filename: String,
    app: AppHandle,
) -> Result<String, String> {
    let dir = project_dir(&app, &project_id)?;
    let path = safe_file_path(&dir, &filename)?;
    std::fs::read_to_string(path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_tex_file(
    project_id: String,
    filename: String,
    content: String,
    app: AppHandle,
) -> Result<(), String> {
    let dir = project_dir(&app, &project_id)?;
    let path = safe_file_path(&dir, &filename)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(path, content).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_tex_binary_file(
    project_id: String,
    filename: String,
    base64_data: String,
    app: AppHandle,
) -> Result<(), String> {
    let dir = project_dir(&app, &project_id)?;
    let path = safe_file_path(&dir, &filename)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_data)
        .map_err(|e| e.to_string())?;
    std::fs::write(path, bytes).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn read_tex_binary_file(
    project_id: String,
    filename: String,
    app: AppHandle,
) -> Result<String, String> {
    let dir = project_dir(&app, &project_id)?;
    let path = safe_file_path(&dir, &filename)?;
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[tauri::command]
pub fn rename_tex_project(
    project_id: String,
    name: String,
    state: State<DbState>,
) -> Result<TexProject, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Project name cannot be empty".to_string());
    }
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    let updated = conn
        .execute(
            "UPDATE tex_projects SET name = ?1 WHERE id = ?2",
            rusqlite::params![trimmed, project_id],
        )
        .map_err(|e| e.to_string())?;
    if updated == 0 {
        return Err(format!("Project {} not found", project_id));
    }
    conn.query_row(
        "SELECT id, name, root_file, bib_file, created_at FROM tex_projects WHERE id = ?1",
        rusqlite::params![project_id],
        |row| {
            Ok(TexProject {
                id: row.get(0)?,
                name: row.get(1)?,
                root_file: row.get(2)?,
                bib_file: row.get(3)?,
                created_at: row.get(4)?,
            })
        },
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_tex_project(
    project_id: String,
    state: State<DbState>,
    app: AppHandle,
) -> Result<(), String> {
    let dir = project_dir(&app, &project_id)?;
    {
        let conn = state.0.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM tex_projects WHERE id = ?1",
            rusqlite::params![project_id],
        )
        .map_err(|e| e.to_string())?;
    }
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Creates an empty file in a tex project. Refuses to clobber an existing
/// file — silently overwriting someone's chapter would be unrecoverable.
/// Extension defaults to .tex when the caller doesn't supply one.
#[tauri::command]
pub fn create_tex_file(
    project_id: String,
    filename: String,
    app: AppHandle,
) -> Result<String, String> {
    let dir = project_dir(&app, &project_id)?;
    let last_segment = filename.rsplit('/').next().unwrap_or(&filename);
    let name = if last_segment.contains('.') {
        filename.clone()
    } else {
        format!("{}.tex", filename)
    };
    let path = safe_file_path(&dir, &name)?;
    if path.exists() {
        return Err(format!("{} already exists", name));
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&path, "").map_err(|e| e.to_string())?;
    Ok(name)
}

/// The project's configured entry point.
///
/// `tex_projects.root_file` has always existed and was never read: compilation
/// and the delete guard both assumed `main.tex`, so a project rooted anywhere
/// else could not be built and its real entry point was deletable.
///
/// Falls back to `main.tex` for a row written before the column was honoured,
/// and rejects a value that is not a safe project-relative path — it reaches the
/// filesystem, and the column is writable from the frontend.
fn root_file_of(conn: &rusqlite::Connection, project_id: &str) -> String {
    conn.query_row(
        "SELECT root_file FROM tex_projects WHERE id = ?1",
        rusqlite::params![project_id],
        |row| row.get::<_, String>(0),
    )
    .ok()
    .filter(|name| root_stem(name).is_ok())
    .unwrap_or_else(|| "main.tex".to_string())
}

#[tauri::command]
pub fn delete_tex_file(
    project_id: String,
    filename: String,
    state: State<DbState>,
    app: AppHandle,
) -> Result<(), String> {
    let dir = project_dir(&app, &project_id)?;
    let path = safe_file_path(&dir, &filename)?;

    // Removing the entry point breaks the project. This used to compare
    // against a literal "main.tex", which was wrong in both directions: it
    // left the real root deletable in a project rooted elsewhere, and it
    // protected an ordinary included chapter that happened to be named
    // main.tex.
    let root = {
        let conn = state.0.lock().map_err(|e| e.to_string())?;
        root_file_of(&conn, &project_id)
    };
    if filename == root {
        return Err(format!(
            "{} is this project's root file and cannot be deleted",
            filename
        ));
    }

    std::fs::remove_file(path).map_err(|e| e.to_string())
}

fn list_tex_paths_in(dir: &std::path::Path, root: &str) -> Result<Vec<(String, PathBuf)>, String> {
    let dir = dir.canonicalize().map_err(|e| e.to_string())?;
    let stem = root_stem(root)?;
    let mut directories = vec![(dir, String::new())];
    let mut files = Vec::new();
    while let Some((directory, prefix)) = directories.pop() {
        for entry in std::fs::read_dir(&directory).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = format!("{prefix}{}", entry.file_name().to_string_lossy());
            let path = entry.path();
            let kind = entry.file_type().map_err(|e| e.to_string())?;
            if kind.is_dir() && path.canonicalize().is_ok_and(|target| target == path) {
                directories.push((path, format!("{name}/")));
                continue;
            }
            let output_ext = name
                .strip_prefix(stem)
                .and_then(|suffix| suffix.strip_prefix('.'));
            let is_any_aux = AUX_EXTENSIONS.iter().any(|ext| name.ends_with(&format!(".{ext}")));
            if is_any_aux
                || output_ext.is_some_and(|ext| ext == "pdf")
                || !kind.is_file()
                || !is_plain_file_in(&directory, &path)
            {
                continue;
            }
            files.push((name, path));
        }
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(files)
}

#[tauri::command]
pub fn list_tex_files(project_id: String, state: State<DbState>, app: AppHandle) -> Result<Vec<String>, String> {
    let dir = project_dir(&app, &project_id)?;
    let root = {
        let conn = state.0.lock().map_err(|e| e.to_string())?;
        root_file_of(&conn, &project_id)
    };
    let entries = list_tex_paths_in(&dir, &root)?;
    Ok(entries.into_iter().map(|(name, _)| name).collect())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TexCompileInputs {
    root_file: String,
    files: Vec<(String, String)>,
}

/// Read the inputs to the bundled compiler, including binary assets.
#[tauri::command]
pub fn read_tex_compile_inputs(
    project_id: String,
    state: State<DbState>,
    app: AppHandle,
) -> Result<TexCompileInputs, String> {
    let dir = project_dir(&app, &project_id)?;
    let root = {
        let conn = state.0.lock().map_err(|e| e.to_string())?;
        root_file_of(&conn, &project_id)
    };
    Ok(TexCompileInputs {
        files: tex_compile_files(&dir, &root)?,
        root_file: root,
    })
}

fn tex_compile_files(dir: &std::path::Path, root: &str) -> Result<Vec<(String, String)>, String> {
    let mut files = Vec::new();
    for (name, path) in list_tex_paths_in(dir, root)? {
        let bytes = std::fs::read(path).map_err(|e| format!("Could not read {name}: {e}"))?;
        files.push((name, base64::engine::general_purpose::STANDARD.encode(bytes)));
    }
    Ok(files)
}

#[tauri::command]
pub async fn native_pdflatex_available() -> bool {
    tauri::async_runtime::spawn_blocking(|| {
        let mut command = std::process::Command::new("pdflatex");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        command.arg("--version").output().is_ok_and(|output| output.status.success())
    })
    .await
    .unwrap_or(false)
}

use papyr_core::build::{
    analyze_project_sources, has_errors, run_planned_compile, BuildStep, PassPlanner,
    DEFAULT_MAX_PASSES,
};

/// One external program in a compile, backed by `papyr_core::build::BuildStep` (#1).
type CompileStep = BuildStep;

/// Runs pdflatex, bibtex, then pdflatex twice more via `papyr_core::build`,
/// returning the last pass's diagnostics.
#[cfg(test)]
fn run_compile_passes<F>(run: F) -> std::io::Result<Vec<CompileError>>
where
    F: FnMut(CompileStep) -> std::io::Result<String>,
{
    run_planned_compile(PassPlanner::full_bibtex_cycle(), run)
}

/// Reads project `.tex` sources to detect bibliography backend
/// (`bibtex` vs `biber`) and whether a bibliography pass is needed (#1).
fn project_build_profile(dir: &std::path::Path, root: &str) -> papyr_core::build::ProjectBuildProfile {
    let mut sources = Vec::new();
    if let Ok(entries) = list_tex_paths_in(dir, root) {
        for (name, path) in entries {
            if name.to_ascii_lowercase().ends_with(".tex") {
                if let Ok(content) = std::fs::read_to_string(&path) {
                    sources.push(content);
                }
            }
        }
    }
    analyze_project_sources(sources.iter().map(String::as_str))
}

#[tauri::command]
pub fn compile_latex(
    project_id: String,
    state: State<DbState>,
    app: AppHandle,
) -> Result<CompileResult, String> {
    let dir = project_dir(&app, &project_id)?;

    // The entry point is a project setting. Hard-coding "main.tex" meant a
    // thesis rooted at thesis.tex could not be compiled at all, and the
    // auxiliary filenames below inherited the same wrong assumption.
    let root = {
        let conn = state.0.lock().map_err(|e| e.to_string())?;
        root_file_of(&conn, &project_id)
    };
    let stem = root_stem(&root)?;
    let profile = project_build_profile(&dir, &root);
    let planner = PassPlanner::adaptive(profile, DEFAULT_MAX_PASSES);

    let entries = run_planned_compile(planner, |step| -> std::io::Result<String> {
        let output = match step {
            CompileStep::Pdflatex => std::process::Command::new("pdflatex")
                .args(pdflatex_args(&root))
                .current_dir(&dir)
                .output(),
            CompileStep::Bibtex => std::process::Command::new("bibtex")
                .arg(stem)
                .current_dir(&dir)
                .output(),
            CompileStep::Biber => std::process::Command::new("biber")
                .arg(stem)
                .current_dir(&dir)
                .output(),
        }?;
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    });
    let errors = match entries {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(
                "pdflatex not found. Choose Bundled in Settings → Compiler or restart Papyr after installing TeX.".to_string(),
            )
        }
        Err(e) => return Err(e.to_string()),
        Ok(entries) => entries,
    };

    let pdf_path = dir.join(format!("{}.pdf", stem));
    let pdf_path = if !has_errors(&errors) && pdf_path.exists() {
        Some(pdf_path.to_string_lossy().to_string())
    } else {
        None
    };

    Ok(CompileResult { errors, pdf_path })
}

/// Extensions pdflatex and bibtex leave beside the root file. Removing them
/// forces the next compile to rebuild cross-references, the table of
/// contents and the bibliography from nothing.
const AUX_EXTENSIONS: [&str; 12] = [
    "aux", "bbl", "blg", "toc", "out", "lof", "lot", "fls", "fdb_latexmk", "log",
    "synctex", "synctex.gz",
];

/// pdflatex's arguments for one pass.
///
/// `-no-shell-escape` is explicit because of secure links (#92). A project
/// can now hold files written by collaborators, and TeX Live's and MiKTeX's
/// default is restricted shell escape, which still runs a list of programs
/// on request from the document. Compiling someone else's chapter must not
/// let them run programs on this machine.
///
/// `-synctex=-1` writes the uncompressed `.synctex` file expected by
/// `papyr_core::synctex` so forward and inverse search work without gzip (#2).
fn pdflatex_args(root: &str) -> [&str; 5] {
    [
        "-interaction=nonstopmode",
        "-halt-on-error",
        "-no-shell-escape",
        "-synctex=-1",
        root,
    ]
}

/// pdfLaTeX writes outputs in its working directory, even for a nested input.
/// Validate the entire path before taking its basename. Neither the input nor
/// the bibliography job name may be interpreted as a command-line option.
fn root_stem(root: &str) -> Result<&str, String> {
    let name = root.rsplit('/').next().unwrap_or_default();
    if !is_safe_relative_path(root) || root.starts_with(['-', '&'])
        || name.starts_with('-') || name.len() <= 4 || !name.to_ascii_lowercase().ends_with(".tex")
    {
        return Err(format!("Invalid TeX root file: {root}"));
    }
    Ok(&name[..name.len() - 4])
}

/// Where pdflatex writes the project's PDF: `<dir>/<root stem>.pdf`.
///
/// The name goes through `safe_file_path` here as well as `root` having
/// come from `root_file_of`. The column is writable from the frontend, and
/// this file is read back and sent to it, so the check must not rely on
/// every caller having sanitised the name (#21).
fn compiled_pdf_path(dir: &std::path::Path, root: &str) -> Result<PathBuf, String> {
    safe_file_path(dir, &format!("{}.pdf", root_stem(root)?))
}

/// Where pdflatex writes the project's uncompressed SyncTeX map:
/// `<dir>/<root stem>.synctex`.
fn synctex_path(dir: &std::path::Path, root: &str) -> Result<PathBuf, String> {
    safe_file_path(dir, &format!("{}.synctex", root_stem(root)?))
}

/// True when `path` is a regular file that really lives in `dir`.
///
/// `symlink_metadata` does not follow links, so a link planted in the project
/// directory and pointing elsewhere is neither read nor deleted. The
/// canonical-parent comparison is a second check on the same property.
fn is_plain_file_in(dir: &std::path::Path, path: &std::path::Path) -> bool {
    let is_file = std::fs::symlink_metadata(path)
        .map(|m| m.file_type().is_file())
        .unwrap_or(false);
    if !is_file {
        return false;
    }
    match (dir.canonicalize(), path.canonicalize()) {
        (Ok(dir), Ok(path)) => path.parent() == Some(dir.as_path()),
        _ => false,
    }
}

/// The compiled PDF as base64, the same transport `read_pdf_bytes` uses for
/// the Library viewer.
fn read_compiled_pdf_in(dir: &std::path::Path, root: &str) -> Result<String, String> {
    let path = compiled_pdf_path(dir, root)?;
    if !is_plain_file_in(dir, &path) {
        return Err("No compiled PDF for this project yet. Compile it first.".to_string());
    }
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// Reads the uncompressed `.synctex` text alongside the compiled PDF, or
/// returns `Ok(None)` when the build did not produce one (#2).
fn read_synctex_in(dir: &std::path::Path, root: &str) -> Result<Option<String>, String> {
    let path = synctex_path(dir, root)?;
    if !is_plain_file_in(dir, &path) {
        return Ok(None);
    }
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

/// Deletes the root stem's auxiliary files from `dir` and returns the names
/// it removed. Sources, the PDF and other stems' files are never candidates:
/// only `<stem>.<ext>` for the fixed extension list is considered.
fn clean_aux_files_in(dir: &std::path::Path, root: &str) -> Result<Vec<String>, String> {
    let stem = root_stem(root)?;
    let mut removed = Vec::new();
    for ext in AUX_EXTENSIONS {
        let name = format!("{}.{}", stem, ext);
        let path = safe_file_path(dir, &name)?;
        if !is_plain_file_in(dir, &path) {
            continue;
        }
        std::fs::remove_file(&path).map_err(|e| format!("Could not remove {}: {}", name, e))?;
        removed.push(name);
    }
    Ok(removed)
}

/// Returns the project's compiled PDF as base64 for the preview pane (#83).
///
/// Takes a project id, never a path: the file is resolved here from the
/// project's root file in the database, so the frontend cannot use this to
/// read anything but `<project dir>/<root stem>.pdf`. `compile_latex` still
/// returns the path for "open in the system viewer"; this is how the bytes
/// reach pdf.js.
#[tauri::command]
pub fn read_compiled_pdf(
    project_id: String,
    state: State<DbState>,
    app: AppHandle,
) -> Result<String, String> {
    let dir = project_dir(&app, &project_id)?;
    let root = {
        let conn = state.0.lock().map_err(|e| e.to_string())?;
        root_file_of(&conn, &project_id)
    };
    read_compiled_pdf_in(&dir, &root)
}

/// Returns the project's uncompressed SyncTeX map text, or `None` if no
/// `.synctex` file exists beside the compiled PDF (#2).
#[tauri::command]
pub fn read_synctex(
    project_id: String,
    state: State<DbState>,
    app: AppHandle,
) -> Result<Option<String>, String> {
    let dir = project_dir(&app, &project_id)?;
    let root = {
        let conn = state.0.lock().map_err(|e| e.to_string())?;
        root_file_of(&conn, &project_id)
    };
    read_synctex_in(&dir, &root)
}

/// Removes the auxiliary files pdflatex and bibtex left beside the root file,
/// so the next compile starts from nothing (#83).
///
/// The toolbar's Clean action used to clear only the in-browser engine's
/// cache, which does nothing for a native compile: stale `.aux`/`.bbl`/`.toc`
/// stayed on disk and "clean" recompiled against them.
#[tauri::command]
pub fn clean_tex_aux(
    project_id: String,
    state: State<DbState>,
    app: AppHandle,
) -> Result<Vec<String>, String> {
    let dir = project_dir(&app, &project_id)?;
    let root = {
        let conn = state.0.lock().map_err(|e| e.to_string())?;
        root_file_of(&conn, &project_id)
    };
    clean_aux_files_in(&dir, &root)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers::test_db;

    #[test]
    fn pdflatex_never_allows_shell_escape() {
        let args = pdflatex_args("main.tex");
        assert!(args.contains(&"-no-shell-escape"));
        assert!(args.contains(&"-synctex=-1"));
        assert!(!args.iter().any(|a| *a == "-shell-escape" || a.starts_with("-shell-restricted")));
        // The file name comes last, after every option.
        assert_eq!(args.last(), Some(&"main.tex"));
    }

    fn insert_project(conn: &rusqlite::Connection, id: &str, root: &str) {
        conn.execute(
            "INSERT INTO tex_projects (id, name, root_file, bib_file, created_at)
             VALUES (?1, 'Project', ?2, 'refs.bib', '2024-01-01T00:00:00Z')",
            rusqlite::params![id, root],
        )
        .unwrap();
    }

    #[test]
    fn reads_the_configured_root_file() {
        let conn = test_db();
        insert_project(&conn, "tp1", "thesis.tex");
        assert_eq!(root_file_of(&conn, "tp1"), "thesis.tex");
    }

    #[test]
    fn falls_back_to_main_tex_for_an_unknown_project() {
        let conn = test_db();
        assert_eq!(root_file_of(&conn, "does-not-exist"), "main.tex");
    }

    #[test]
    fn falls_back_when_the_column_is_empty() {
        // A row written before the column was honoured.
        let conn = test_db();
        insert_project(&conn, "tp1", "");
        assert_eq!(root_file_of(&conn, "tp1"), "main.tex");
    }

    #[test]
    fn refuses_a_root_file_that_escapes_the_project_directory() {
        // root_file is writable from the frontend and reaches the filesystem,
        // so a traversal attempt must not be handed to the compiler.
        let conn = test_db();
        insert_project(&conn, "tp1", "../../../etc/passwd");
        assert_eq!(root_file_of(&conn, "tp1"), "main.tex");

        insert_project(&conn, "tp2", "sub/../dir.tex");
        assert_eq!(root_file_of(&conn, "tp2"), "main.tex");
        assert!(root_stem("-option.tex").is_err());
        assert!(root_stem("sub/-option.tex").is_err());
    }

    #[test]
    fn nested_import_uses_the_configured_source_and_top_level_outputs() {
        let conn = test_db();
        let s = Scratch::new();
        insert_project(&conn, "nested", "source/paper.tex");
        let root = root_file_of(&conn, "nested");
        assert_eq!(root, "source/paper.tex");
        assert_eq!(compiled_pdf_path(&s.project, &root).unwrap(), s.project.join("paper.pdf"));
        assert_eq!(synctex_path(&s.project, &root).unwrap(), s.project.join("paper.synctex"));
    }

    #[test]
    fn each_project_resolves_its_own_root() {
        let conn = test_db();
        insert_project(&conn, "tp1", "thesis.tex");
        insert_project(&conn, "tp2", "paper.tex");
        assert_eq!(root_file_of(&conn, "tp1"), "thesis.tex");
        assert_eq!(root_file_of(&conn, "tp2"), "paper.tex");
    }

    #[test]
    fn the_delete_guard_names_the_real_root_not_main_tex() {
        // The guard compares filename against this value. Previously it
        // compared against the literal "main.tex", so in a project rooted at
        // thesis.tex the real entry point was deletable and an ordinary
        // main.tex was protected.
        let conn = test_db();
        insert_project(&conn, "tp1", "thesis.tex");

        let root = root_file_of(&conn, "tp1");
        assert_eq!(root, "thesis.tex");
        assert_ne!(root, "main.tex", "main.tex must not be protected here");
    }
    // ── Compiled PDF bytes and aux cleanup (#83) ─────────────────────────

    /// A throwaway directory tree: `<tmp>/<uuid>/project` is the project
    /// directory, and its parent stands in for "everything else on disk".
    struct Scratch {
        outer: PathBuf,
        project: PathBuf,
    }

    impl Scratch {
        fn new() -> Self {
            let outer = std::env::temp_dir().join(format!("papyr-test-{}", Uuid::new_v4()));
            let project = outer.join("project");
            std::fs::create_dir_all(&project).unwrap();
            Scratch { outer, project }
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.outer);
        }
    }

    #[test]
    fn bundled_inputs_preserve_binary_assets_and_skip_native_outputs() {
        let s = Scratch::new();
        std::fs::write(s.project.join("thesis.tex"), b"source").unwrap();
        std::fs::write(s.project.join("thesis.pdf"), b"old output").unwrap();
        std::fs::write(s.project.join("thesis.aux"), b"old auxiliary output").unwrap();
        let image = &[0x89, 0x50, 0xff, 0x00];
        std::fs::create_dir(s.project.join("figures")).unwrap();
        std::fs::write(s.project.join("figures/figure.png"), image).unwrap();
        std::fs::write(s.project.join("attachment.pdf"), b"input PDF").unwrap();

        let files: std::collections::BTreeMap<_, _> = tex_compile_files(&s.project, "thesis.tex")
            .unwrap()
            .into_iter()
            .collect();
        assert_eq!(
            files.keys().map(String::as_str).collect::<Vec<_>>(),
            ["attachment.pdf", "figures/figure.png", "thesis.tex"]
        );
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(&files["figures/figure.png"])
            .unwrap();
        assert_eq!(decoded, image);
    }

    #[test]
    fn reads_the_pdf_named_after_the_root_file() {
        let s = Scratch::new();
        std::fs::write(s.project.join("thesis.pdf"), b"%PDF-1.5 thesis").unwrap();
        std::fs::write(s.project.join("main.pdf"), b"%PDF-1.5 main").unwrap();

        let b64 = read_compiled_pdf_in(&s.project, "thesis.tex").unwrap();
        let bytes = base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
        assert_eq!(bytes, b"%PDF-1.5 thesis");
    }

    #[test]
    fn errors_clearly_when_nothing_has_been_compiled() {
        let s = Scratch::new();
        std::fs::write(s.project.join("main.tex"), "x").unwrap();

        let err = read_compiled_pdf_in(&s.project, "main.tex").unwrap_err();
        assert!(err.contains("No compiled PDF"), "unhelpful error: {err}");
    }

    #[test]
    fn a_directory_named_like_the_pdf_is_not_a_pdf() {
        let s = Scratch::new();
        std::fs::create_dir(s.project.join("main.pdf")).unwrap();
        let err = read_compiled_pdf_in(&s.project, "main.tex").unwrap_err();
        assert!(err.contains("No compiled PDF"), "unhelpful error: {err}");
    }

    #[test]
    fn a_hostile_root_file_cannot_read_outside_the_project() {
        // root_file is writable from the frontend. root_file_of already
        // falls back to main.tex for these, but the reader must not depend
        // on every caller having gone through it (#21).
        let s = Scratch::new();
        std::fs::write(s.outer.join("secret.pdf"), b"outside").unwrap();
        let absolute = s.outer.join("secret.tex").to_string_lossy().to_string();

        for root in ["../secret.tex", r"..\secret.tex", "sub/../../secret.tex", absolute.as_str()] {
            assert!(
                compiled_pdf_path(&s.project, root).is_err(),
                "{root} resolved to a path"
            );
            let err = read_compiled_pdf_in(&s.project, root).unwrap_err();
            assert!(!err.contains("outside"), "{root} leaked file contents");
        }
    }

    #[test]
    fn the_resolved_pdf_path_is_always_a_direct_child_of_the_project() {
        let s = Scratch::new();
        let path = compiled_pdf_path(&s.project, "thesis.tex").unwrap();
        assert_eq!(path, s.project.join("thesis.pdf"));
        assert_eq!(path.parent().unwrap(), s.project.as_path());
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_out_of_the_project_is_not_followed() {
        let s = Scratch::new();
        std::fs::write(s.outer.join("secret.pdf"), b"outside").unwrap();
        std::os::unix::fs::symlink(s.outer.join("secret.pdf"), s.project.join("main.pdf")).unwrap();
        assert!(read_compiled_pdf_in(&s.project, "main.tex").is_err());
    }

    #[test]
    fn clean_removes_the_root_stems_aux_files_and_nothing_else() {
        let s = Scratch::new();
        for ext in AUX_EXTENSIONS {
            std::fs::write(s.project.join(format!("thesis.{ext}")), "aux").unwrap();
        }
        // Sources, the output, and another stem's files all stay.
        for keep in ["thesis.tex", "thesis.pdf", "references.bib", "chapter.tex", "chapter.aux", "notes.log"] {
            std::fs::write(s.project.join(keep), "keep").unwrap();
        }

        let mut removed = clean_aux_files_in(&s.project, "thesis.tex").unwrap();
        removed.sort();
        let mut expected: Vec<String> =
            AUX_EXTENSIONS.iter().map(|e| format!("thesis.{e}")).collect();
        expected.sort();
        assert_eq!(removed, expected);

        for ext in AUX_EXTENSIONS {
            assert!(!s.project.join(format!("thesis.{ext}")).exists(), "thesis.{ext} survived");
        }
        for keep in ["thesis.tex", "thesis.pdf", "references.bib", "chapter.tex", "chapter.aux", "notes.log"] {
            assert!(s.project.join(keep).exists(), "{keep} was removed");
        }
    }

    #[test]
    fn clean_is_a_no_op_on_a_project_with_no_aux_files() {
        let s = Scratch::new();
        std::fs::write(s.project.join("main.tex"), "x").unwrap();
        assert_eq!(clean_aux_files_in(&s.project, "main.tex").unwrap(), Vec::<String>::new());
        assert!(s.project.join("main.tex").exists());
    }

    #[test]
    fn clean_with_a_hostile_root_file_touches_nothing_outside_the_project() {
        let s = Scratch::new();
        std::fs::write(s.outer.join("secret.aux"), "outside").unwrap();
        std::fs::write(s.outer.join("secret.log"), "outside").unwrap();

        for root in ["../secret.tex", r"..\secret.tex", "sub/../../secret.tex"] {
            assert!(clean_aux_files_in(&s.project, root).is_err(), "{root} was accepted");
        }
        assert!(s.outer.join("secret.aux").exists());
        assert!(s.outer.join("secret.log").exists());
    }

    #[test]
    fn clean_leaves_a_directory_that_happens_to_have_an_aux_name() {
        let s = Scratch::new();
        std::fs::create_dir(s.project.join("main.out")).unwrap();
        std::fs::write(s.project.join("main.aux"), "aux").unwrap();
        assert_eq!(clean_aux_files_in(&s.project, "main.tex").unwrap(), vec!["main.aux".to_string()]);
        assert!(s.project.join("main.out").is_dir());
    }

    #[test]
    fn reads_synctex_for_the_configured_root_file() {
        let s = Scratch::new();
        std::fs::write(s.project.join("thesis.synctex"), "SyncTeX Version:1\nContent:\n").unwrap();
        assert_eq!(
            read_synctex_in(&s.project, "thesis.tex").unwrap().as_deref(),
            Some("SyncTeX Version:1\nContent:\n")
        );
    }

    #[test]
    fn read_synctex_returns_none_when_missing() {
        let s = Scratch::new();
        assert_eq!(read_synctex_in(&s.project, "main.tex").unwrap(), None);
    }

    #[test]
    fn read_synctex_rejects_hostile_root_file() {
        let s = Scratch::new();
        std::fs::write(s.outer.join("secret.synctex"), "secret").unwrap();
        for root in ["../secret.tex", r"..\secret.tex", "sub/../../secret.tex"] {
            assert!(read_synctex_in(&s.project, root).is_err(), "{root} was accepted");
        }
    }

    // ── Warnings are not failures (#83) ──────────────────────────────────

    use std::cell::RefCell;

    /// The first-pass log of the app's own default template, as pdflatex
    /// from TeX Live 2025 prints it: hyperref's outline file is new, so
    /// rerunfilecheck asks for another pass. Nothing is wrong.
    const FIRST_PASS_WARNING: &str = "\
Package rerunfilecheck Warning: File `main.out' has changed.
(rerunfilecheck)                Rerun to get outlines right
(rerunfilecheck)                or use package `bookmark'.

Output written on main.pdf (1 page, 52012 bytes).
";

    const UNDEFINED_REFERENCES: &str = "\
LaTeX Warning: Reference `sec:intro' on page 1 undefined on input line 4.

LaTeX Warning: There were undefined references.

LaTeX Warning: Label(s) may have changed. Rerun to get cross-references right.

Output written on main.pdf (1 page, 30512 bytes).
";

    const CLEAN_LOG: &str = "Output written on main.pdf (1 page, 52100 bytes).\n";

    const FATAL_LOG: &str = "\
! Undefined control sequence.
l.7 \\nosuchcommand

!  ==> Fatal error occurred, no output PDF file produced!
";

    /// Plays back one log per pdflatex pass and records the steps asked for.
    fn play(logs: &[&str]) -> (Vec<CompileError>, Vec<CompileStep>) {
        let steps = RefCell::new(Vec::new());
        let mut pass = 0;
        let entries = run_compile_passes(|step| {
            steps.borrow_mut().push(step);
            match step {
                CompileStep::Bibtex | CompileStep::Biber => Ok(String::new()),
                CompileStep::Pdflatex => {
                    let log = logs[pass.min(logs.len() - 1)];
                    pass += 1;
                    Ok(log.to_string())
                }
            }
        })
        .unwrap();
        (entries, steps.into_inner())
    }

    const FULL_RUN: [CompileStep; 4] = [
        CompileStep::Pdflatex,
        CompileStep::Bibtex,
        CompileStep::Pdflatex,
        CompileStep::Pdflatex,
    ];

    #[test]
    fn the_logs_used_here_parse_as_expected() {
        use papyr_core::ErrorType;
        let warning = papyr_core::parse_log(FIRST_PASS_WARNING);
        assert!(!warning.is_empty());
        assert!(warning.iter().all(|e| e.error_type == ErrorType::Warning));
        let refs = papyr_core::parse_log(UNDEFINED_REFERENCES);
        assert!(!refs.is_empty());
        assert!(refs.iter().all(|e| e.error_type == ErrorType::Warning));
        assert!(papyr_core::parse_log(CLEAN_LOG).is_empty());
        assert!(papyr_core::parse_log(FATAL_LOG)
            .iter()
            .any(|e| e.error_type == ErrorType::Error));
    }

    #[test]
    fn a_first_pass_warning_does_not_stop_the_compile() {
        // The default template warns on its first pass. Treating that as a
        // failure skipped bibtex and both reruns, and returned no PDF.
        let (entries, steps) = play(&[FIRST_PASS_WARNING, CLEAN_LOG, CLEAN_LOG]);
        assert_eq!(steps, FULL_RUN);
        assert!(!has_errors(&entries));
        assert!(entries.is_empty(), "the reruns settled the warning");
    }

    #[test]
    fn undefined_references_get_the_reruns_that_resolve_them() {
        let (entries, steps) = play(&[UNDEFINED_REFERENCES, UNDEFINED_REFERENCES, CLEAN_LOG]);
        assert_eq!(steps, FULL_RUN);
        assert!(entries.is_empty());
    }

    #[test]
    fn warnings_left_after_the_last_pass_are_reported_but_are_not_a_failure() {
        let (entries, steps) = play(&[UNDEFINED_REFERENCES]);
        assert_eq!(steps, FULL_RUN);
        assert!(!entries.is_empty(), "the warnings still reach the log panel");
        assert!(!has_errors(&entries), "and the PDF is still offered");
    }

    #[test]
    fn an_error_on_the_first_pass_stops_before_bibtex() {
        let (entries, steps) = play(&[FATAL_LOG]);
        assert_eq!(steps, [CompileStep::Pdflatex]);
        assert!(has_errors(&entries));
    }

    #[test]
    fn an_error_on_a_later_pass_stops_there() {
        let (entries, steps) = play(&[CLEAN_LOG, FATAL_LOG, CLEAN_LOG]);
        assert_eq!(
            steps,
            [CompileStep::Pdflatex, CompileStep::Bibtex, CompileStep::Pdflatex]
        );
        assert!(has_errors(&entries));
    }

    #[test]
    fn a_clean_document_runs_every_pass() {
        let (entries, steps) = play(&[CLEAN_LOG]);
        assert_eq!(steps, FULL_RUN);
        assert!(entries.is_empty());
    }

    #[test]
    fn a_missing_pdflatex_is_an_error_not_an_empty_result() {
        let result = run_compile_passes(|_| {
            Err(std::io::Error::new(std::io::ErrorKind::NotFound, "program not found"))
        });
        assert_eq!(result.unwrap_err().kind(), std::io::ErrorKind::NotFound);
    }

    #[test]
    fn a_missing_bibtex_does_not_fail_the_compile() {
        let steps = RefCell::new(Vec::new());
        let entries = run_compile_passes(|step| {
            steps.borrow_mut().push(step);
            match step {
                CompileStep::Bibtex | CompileStep::Biber => {
                    Err(std::io::Error::new(std::io::ErrorKind::NotFound, "program not found"))
                }
                CompileStep::Pdflatex => Ok(CLEAN_LOG.to_string()),
            }
        })
        .unwrap();
        assert_eq!(steps.into_inner(), FULL_RUN);
        assert!(entries.is_empty());
    }
}
