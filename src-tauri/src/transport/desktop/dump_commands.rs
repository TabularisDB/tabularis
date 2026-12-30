use crate::application::connection_files::GeneratedFile;
use crate::application::data_compare;
use crate::application::database_transfers::{self, DumpDestination, ImportSource, JobKind};
use crate::application::table_row_transfers::{self, TableTransferPlan, TableTransferResult};
use crate::application::table_transfers;
use crate::data_compare::model::{
    CompareRow, CompareRowRequest, CompareRowsPage, CompareRowsRequest, CompareScript,
    CompareScriptRequest, DataComparePlan, DataCompareRequest, DataCompareResult,
};
use crate::dump_commands::*;
use crate::runtime::RuntimeContext;
use crate::table_transfer::{TableTransferCapabilities, TableTransferRequest};
use std::path::PathBuf;
use tauri::{Runtime, State, Window};

#[tauri::command]
pub async fn get_database_sql_capabilities(
    runtime: State<'_, RuntimeContext>,
    connection_id: String,
) -> Result<Option<crate::drivers::driver_trait::DatabaseSqlCapabilities>, String> {
    database_transfers::database_sql_capabilities(runtime.inner(), None, &connection_id).await
}

#[tauri::command]
pub async fn cancel_dump(
    state: State<'_, std::sync::Arc<DumpCancellationState>>,
    connection_id: String,
) -> Result<(), String> {
    database_transfers::cancel_job(state.inner(), None, JobKind::Dump, &connection_id)
}

#[tauri::command]
pub async fn dump_database(
    runtime: State<'_, RuntimeContext>,
    state: State<'_, std::sync::Arc<DumpCancellationState>>,
    connection_id: String,
    file_path: String,
    options: DumpOptions,
    schema: Option<String>,
    database: Option<String>,
) -> Result<Option<GeneratedFile>, String> {
    database_transfers::dump_database(
        runtime.inner(),
        state.inner(),
        None,
        connection_id,
        DumpDestination::ServerPath(PathBuf::from(file_path)),
        options,
        schema,
        database,
    )
    .await
}

#[tauri::command]
pub async fn cancel_import(
    state: State<'_, std::sync::Arc<DumpCancellationState>>,
    connection_id: String,
) -> Result<(), String> {
    database_transfers::cancel_job(state.inner(), None, JobKind::Import, &connection_id)
}

#[tauri::command]
pub async fn import_database<R: Runtime>(
    window: Window<R>,
    runtime: State<'_, RuntimeContext>,
    state: State<'_, std::sync::Arc<DumpCancellationState>>,
    connection_id: String,
    file_path: String,
    schema: Option<String>,
    database: Option<String>,
    create_database: Option<bool>,
) -> Result<(), String> {
    crate::transport::desktop::commands::in_caller_window(&window, async move {
        database_transfers::import_database(
            runtime.inner(),
            state.inner(),
            None,
            connection_id,
            ImportSource::ServerPath(PathBuf::from(file_path)),
            schema,
            database,
            create_database.unwrap_or(false),
        )
        .await
    })
    .await
}

#[tauri::command]
pub async fn get_table_transfer_capabilities() -> Result<TableTransferCapabilities, String> {
    Ok(table_row_transfers::get_capabilities().await)
}

#[tauri::command]
pub async fn plan_table_transfer<R: Runtime>(
    window: Window<R>,
    runtime: State<'_, RuntimeContext>,
    request: TableTransferRequest,
) -> Result<TableTransferPlan, String> {
    crate::transport::desktop::commands::in_caller_window(&window, async move {
        table_row_transfers::plan(runtime.inner(), None, request).await
    })
    .await
}

#[tauri::command]
pub async fn run_table_transfer<R: Runtime>(
    window: Window<R>,
    runtime: State<'_, RuntimeContext>,
    state: State<'_, std::sync::Arc<DumpCancellationState>>,
    request: TableTransferRequest,
) -> Result<TableTransferResult, String> {
    crate::transport::desktop::commands::in_caller_window(&window, async move {
        table_row_transfers::run(runtime.inner(), state.inner(), None, request).await
    })
    .await
}

#[tauri::command]
pub async fn cancel_table_transfer(
    state: State<'_, std::sync::Arc<DumpCancellationState>>,
    transfer_id: String,
) -> Result<(), String> {
    table_row_transfers::cancel(state.inner(), None, &transfer_id)
}

#[tauri::command]
pub async fn plan_data_compare<R: Runtime>(
    window: Window<R>,
    runtime: State<'_, RuntimeContext>,
    request: DataCompareRequest,
) -> Result<DataComparePlan, String> {
    crate::transport::desktop::commands::in_caller_window(&window, async move {
        data_compare::plan(runtime.inner(), None, request).await
    })
    .await
}

#[tauri::command]
pub async fn run_data_compare<R: Runtime>(
    window: Window<R>,
    runtime: State<'_, RuntimeContext>,
    state: State<'_, std::sync::Arc<DumpCancellationState>>,
    request: DataCompareRequest,
) -> Result<DataCompareResult, String> {
    crate::transport::desktop::commands::in_caller_window(&window, async move {
        data_compare::run(runtime.inner(), &state.data_compares, None, request).await
    })
    .await
}

#[tauri::command]
pub async fn cancel_data_compare(
    state: State<'_, std::sync::Arc<DumpCancellationState>>,
    compare_id: String,
) -> Result<(), String> {
    state.data_compares.cancel(None, &compare_id)
}

#[tauri::command]
pub async fn get_data_compare_rows(
    state: State<'_, std::sync::Arc<DumpCancellationState>>,
    request: CompareRowsRequest,
) -> Result<CompareRowsPage, String> {
    data_compare::rows(&state.data_compares, None, &request)
}

#[tauri::command]
pub async fn get_data_compare_row(
    state: State<'_, std::sync::Arc<DumpCancellationState>>,
    request: CompareRowRequest,
) -> Result<CompareRow, String> {
    data_compare::row(&state.data_compares, None, &request)
}

#[tauri::command]
pub async fn build_data_compare_script(
    state: State<'_, std::sync::Arc<DumpCancellationState>>,
    request: CompareScriptRequest,
) -> Result<CompareScript, String> {
    data_compare::script(&state.data_compares, None, request).await
}

#[tauri::command]
pub async fn release_data_compare(
    state: State<'_, std::sync::Arc<DumpCancellationState>>,
    compare_id: String,
) -> Result<(), String> {
    state.data_compares.release(None, &compare_id);
    Ok(())
}

#[tauri::command]
pub async fn export_table_to_sql(
    runtime: State<'_, RuntimeContext>,
    state: State<'_, std::sync::Arc<crate::export::ExportCancellationState>>,
    connection_id: String,
    file_path: String,
    options: table_transfers::TableExportOptions,
) -> Result<table_transfers::TableExportResult, String> {
    table_transfers::export_table(
        runtime.inner(),
        state.inner(),
        None,
        connection_id,
        options,
        table_transfers::TableExportDestination::ServerPath(PathBuf::from(file_path)),
    )
    .await
}

#[tauri::command]
pub async fn read_table_sql_header(
    runtime: State<'_, RuntimeContext>,
    connection_id: String,
    file_path: String,
) -> Result<table_transfers::TableImportPreview, String> {
    table_transfers::preview_table_import(
        runtime.inner(),
        None,
        connection_id,
        table_transfers::TableImportSource::ServerPath(PathBuf::from(file_path)),
    )
    .await
}

#[tauri::command]
pub async fn import_table_from_sql<R: Runtime>(
    window: Window<R>,
    runtime: State<'_, RuntimeContext>,
    state: State<'_, std::sync::Arc<DumpCancellationState>>,
    connection_id: String,
    file_path: String,
    options: table_transfers::TableImportOptions,
) -> Result<table_transfers::TableImportResult, String> {
    crate::transport::desktop::commands::in_caller_window(&window, async move {
        table_transfers::import_table(
            runtime.inner(),
            state.inner(),
            None,
            connection_id,
            table_transfers::TableImportSource::ServerPath(PathBuf::from(file_path)),
            options,
        )
        .await
    })
    .await
}

#[tauri::command]
pub async fn cancel_table_import(
    state: State<'_, std::sync::Arc<DumpCancellationState>>,
    connection_id: String,
) -> Result<(), String> {
    table_transfers::cancel_table_import(state.inner(), None, &connection_id)
}
