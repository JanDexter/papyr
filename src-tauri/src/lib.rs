mod commands;
mod db;
mod models;

#[cfg(test)]
mod test_helpers;

use db::DbState;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let app_data_dir = app
                .path()
                .app_data_dir()
                .expect("failed to get app data dir");
            let db_path = app_data_dir.join("papyr.db");
            let conn = db::init_db(&db_path).expect("DB init failed");
            app.manage(DbState(std::sync::Mutex::new(conn)));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::documents::import_pdf,
            commands::documents::list_documents,
            commands::documents::delete_document,
            commands::documents::open_pdf,
            commands::documents::read_pdf_bytes,
            commands::documents::upload_document_blob,
            commands::documents::download_document_blob,
            commands::documents::parse_document_metadata,
            commands::documents::update_document_metadata,
            commands::notes::create_note,
            commands::notes::list_notes,
            commands::notes::update_note,
            commands::notes::delete_note,
            commands::citations::create_citation,
            commands::citations::save_citation_with_highlight,
            commands::citations::list_citations,
            commands::citations::delete_citation,
            commands::citations::export_bibtex,
            commands::highlights::create_highlight,
            commands::highlights::list_highlights,
            commands::latex::create_tex_project,
            commands::latex::list_tex_projects,
            commands::latex::rename_tex_project,
            commands::latex::delete_tex_project,
            commands::latex::read_tex_file,
            commands::latex::save_tex_file,
            commands::latex::save_tex_binary_file,
            commands::latex::read_tex_binary_file,
            commands::latex::native_pdflatex_available,
            commands::latex::read_tex_compile_inputs,
            commands::latex::compile_latex,
            commands::latex::read_compiled_pdf,
            commands::latex::read_synctex,
            commands::latex::clean_tex_aux,
            commands::latex::list_tex_files,
            commands::latex::create_tex_file,
            commands::latex::delete_tex_file,
            commands::ai::ai_complete,
            commands::export::export_workspace,
            commands::synthesis::get_synthesis,
            commands::synthesis::save_synthesis,
            commands::keyring::store_api_key,
            commands::keyring::get_api_key,
            commands::keyring::delete_api_key,
            commands::keyring::has_api_key,
            commands::provenance::create_provenance_link,
            commands::provenance::list_provenance_links,
            commands::provenance::delete_provenance_link,
            commands::auth::google_sign_in,
            commands::auth::google_refresh_token,
            commands::auth::google_sign_out,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
