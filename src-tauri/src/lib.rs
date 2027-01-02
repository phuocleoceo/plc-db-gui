pub mod commands;
pub mod state;

use state::AppState;
use tauri_specta::{collect_commands, Builder};
use tracing_appender::rolling::{RollingFileAppender, Rotation};
use tracing_subscriber::{fmt, layer::SubscriberExt, util::SubscriberInitExt, EnvFilter};

/// Daily log files kept on disk.
const LOG_FILES_KEPT: usize = 14;

fn init_logging(app_state: &AppState) {
    let log_dir = app_state.store.data_dir().join("logs");
    let _ = std::fs::create_dir_all(&log_dir);
    // Without a log file the app still runs (and logs to stderr).
    let file_layer = RollingFileAppender::builder()
        .rotation(Rotation::DAILY)
        .filename_prefix("plc-db-gui.log")
        .max_log_files(LOG_FILES_KEPT)
        .build(log_dir)
        .ok()
        .map(|file| fmt::layer().with_ansi(false).with_writer(file));

    let env_filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("info,plc_db_gui=debug"));

    let _ = tracing_subscriber::registry()
        .with(env_filter)
        .with(fmt::layer().with_target(false))
        .with(file_layer)
        .try_init();
}

pub fn build_specta() -> Builder<tauri::Wry> {
    Builder::<tauri::Wry>::new().commands(collect_commands![
        // Connections & Folders
        commands::connections::list_connections,
        commands::connections::save_connection,
        commands::connections::delete_connection,
        commands::connections::list_folders,
        commands::connections::save_folder,
        commands::connections::delete_folder,
        commands::connections::parse_uri,
        commands::connections::trust_ssh_host_key,
        commands::connections::test_connection,
        commands::connections::connect_session,
        commands::connections::disconnect_session,
        commands::connections::switch_session_database,
        commands::connections::ping_session,
        commands::connections::reconnect_session,
        commands::connections::list_ssh_config_hosts,
        commands::connections::list_active_sessions,
        // Metadata & Schema Cache
        commands::metadata::list_databases,
        commands::metadata::list_schemas,
        commands::metadata::list_tables,
        commands::metadata::list_triggers,
        commands::metadata::list_routines,
        commands::metadata::list_sequences,
        commands::metadata::list_types,
        commands::metadata::get_table_structure,
        commands::metadata::list_referencing_tables,
        commands::metadata::get_ddl,
        commands::metadata::get_schema_cache,
        commands::metadata::redis_scan_key_tree,
        commands::metadata::redis_get_key,
        commands::metadata::mongo_list_collections,
        // Queries, Streaming Execution, Result Store, Explain, Cancel, NoSQL Ops
        commands::query::execute_script,
        // Manual transactions (multi-engine SQL)
        commands::transaction::get_transaction_state,
        commands::transaction::begin_transaction,
        commands::transaction::commit_transaction,
        commands::transaction::rollback_transaction,
        commands::transaction::set_auto_commit,
        commands::query::get_result_rows,
        commands::query::fetch_more_result_rows,
        commands::query::release_result,
        commands::query::copy_result_range,
        commands::query::query_table_page,
        commands::query::count_table_rows,
        commands::query::validate_filter_expression,
        commands::query::cancel_execution,
        commands::query::explain_query,
        commands::query::format_sql_text,
        commands::query::check_sql_safety,
        commands::query::fetch_full_cell,
        commands::query::redis_set_key,
        commands::query::redis_delete_key,
        commands::query::redis_select_db,
        commands::query::mongo_find_documents,
        commands::query::mongo_insert_document,
        commands::query::mongo_replace_document,
        commands::query::mongo_delete_document,
        commands::query::mongo_run_command,
        commands::query::search_database_data,
        // Inline Data Editing & Changeset
        commands::data_edit::preview_changeset,
        commands::data_edit::commit_changeset,
        // Schema / DDL Management
        commands::schema::preview_create_table,
        commands::schema::preview_alter_table,
        commands::schema::apply_ddl_statements,
        commands::schema::truncate_table,
        commands::schema::drop_table,
        commands::schema::drop_view,
        commands::schema::create_schema,
        commands::schema::drop_schema,
        commands::schema::create_database,
        commands::schema::drop_database,
        commands::schema::duplicate_table,
        // Streaming Import / Export / Large SQL File Runner
        commands::io::export_data,
        commands::io::export_schema_dump,
        commands::io::preview_import,
        commands::io::import_data,
        commands::io::run_sql_file,
        commands::io::pick_open_file,
        commands::io::pick_save_file,
        commands::io::write_export_file,
        commands::io::read_text_file,
        // History, Saved Scripts & Auto-Saved Drafts
        commands::history::list_query_history,
        commands::history::clear_query_history,
        commands::history::list_saved_scripts,
        commands::history::save_script,
        commands::history::delete_saved_script,
        commands::history::list_workspace_drafts,
        commands::history::save_workspace_draft,
        commands::history::delete_workspace_draft,
        // Audit Logs, Saved ER Diagrams & Starred History (SQLite)
        commands::history::list_audit_logs,
        commands::history::record_audit_log,
        commands::history::clear_audit_logs,
        commands::history::list_saved_diagrams,
        commands::history::save_diagram,
        commands::history::delete_saved_diagram,
        commands::history::list_starred_history,
        commands::history::toggle_starred_history,
        // AI Assistant Proxy & Keychain API Key
        commands::ai::save_ai_api_key,
        commands::ai::has_ai_api_key,
        commands::ai::delete_ai_api_key,
        commands::ai::ai_chat_completion,
        // Native Backup & Restore CLI Runner (P3-08)
        commands::backup::detect_native_backup_tools,
        commands::backup::run_native_backup_restore,
    ])
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app_state = AppState::init().expect("Failed to initialize plc-db-gui AppState");
    init_logging(&app_state);

    let specta_builder = build_specta();

    #[cfg(debug_assertions)]
    {
        let _ = specta_builder.export(
            specta_typescript::Typescript::default(),
            "../src/lib/bindings.generated.ts",
        );
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .manage(app_state)
        .invoke_handler(specta_builder.invoke_handler())
        .run(tauri::generate_context!())
        .expect("error while running plc-db-gui");
}
