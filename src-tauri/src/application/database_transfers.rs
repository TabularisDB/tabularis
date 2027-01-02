use super::connection_files::GeneratedFile;
use super::file_transfers::{ClaimedUpload, FileTransferStore};
use super::oracle_statements::{self, OracleScript};
use super::table_row_transfers;
use super::table_transfers::{check_hex_reads, column_reads, export_select_unordered, render_row};
use crate::commands::{register_abort_handle, unregister_abort_handle, AbortHandleMap};
use crate::drivers::driver_trait::{
    DatabaseDriver, DatabaseSqlCapabilities, DriverCapabilities, SqlDialect,
};
use crate::drivers::sql_syntax::SqlSyntax;
use crate::drivers::{mysql, sqlite};
use crate::dump_utils::DumpDialect;
use crate::models::{ConnectionParams, Pagination, TableColumn};
use crate::pool_manager::{get_mysql_pool, get_sqlite_pool};
use crate::runtime::RuntimeContext;
use crate::table_sql::{is_only_comments, Scanner, SqlScanRules};
use crate::table_transfer::TableTransferRequest;
use flate2::read::MultiGzDecoder;
use futures::TryStreamExt;
use serde::{Deserialize, Serialize};
use sqlx::{Connection as _, Executor as _, Row};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio_util::io::ReaderStream;
use uuid::Uuid;
use zip::ZipArchive;

pub const DATABASE_IMPORT_PURPOSE: &str = "database-import";
const SQL_MIME_TYPE: &str = "application/sql";
/// First line of a database dump. The restore looks for it.
const DUMP_HEADER: &str = "-- Tabularis Dump";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DatabaseTransferCommand {
    Capabilities {
        connection_id: String,
    },
    Dump {
        connection_id: String,
        options: DumpOptions,
        schema: Option<String>,
        database: Option<String>,
    },
    CancelDump {
        connection_id: String,
    },
    Import {
        connection_id: String,
        upload_token: String,
        schema: Option<String>,
        database: Option<String>,
        #[serde(default)]
        create_database: bool,
    },
    CancelImport {
        connection_id: String,
    },
    GetTableTransferCapabilities,
    PlanTableTransfer {
        request: TableTransferRequest,
    },
    RunTableTransfer {
        request: TableTransferRequest,
    },
    CancelTableTransfer {
        transfer_id: String,
    },
    PreviewTableImport {
        connection_id: String,
        upload_token: String,
    },
    ImportTable {
        connection_id: String,
        upload_token: String,
        options: super::table_transfers::TableImportOptions,
    },
    CancelTableImport {
        connection_id: String,
    },
}

pub use crate::drivers::driver_trait::DatabaseSqlExportOptions as DumpOptions;

#[derive(Debug)]
struct ResolvedDumpFormat {
    native: bool,
    extension: String,
}

const MAX_NATIVE_BACKUP_EXTENSION_LEN: usize = 16;

fn is_sql_dump_request(options: &DumpOptions) -> bool {
    matches!(
        options.format.as_deref().map(str::trim),
        None | Some("") | Some("sql")
    )
}

fn file_extension(value: &str) -> Result<String, String> {
    let extension = value.trim().trim_start_matches('.');
    if extension.is_empty()
        || extension.len() > MAX_NATIVE_BACKUP_EXTENSION_LEN
        || !extension.bytes().all(|byte| byte.is_ascii_alphanumeric())
    {
        return Err("Plugin native backup extension is invalid".into());
    }
    Ok(extension.to_string())
}

fn resolve_dump_format(
    options: &DumpOptions,
    capabilities: Option<&DatabaseSqlCapabilities>,
) -> Result<ResolvedDumpFormat, String> {
    match options
        .format
        .as_deref()
        .map(str::trim)
        .filter(|format| !format.is_empty())
    {
        None | Some("sql") => Ok(ResolvedDumpFormat {
            native: false,
            extension: "sql".into(),
        }),
        Some(requested) => match capabilities.and_then(|capabilities| {
            capabilities
                .native_backup
                .as_ref()
                .filter(|native| native.format == requested)
        }) {
            Some(native) => Ok(ResolvedDumpFormat {
                native: true,
                extension: file_extension(&native.extension)?,
            }),
            None => Err("This driver does not support the requested native backup format".into()),
        },
    }
}

#[derive(Default)]
pub struct DumpCancellationState {
    pub handles: Arc<Mutex<AbortHandleMap>>,
    /// Cooperative cancel flags of running table transfers, by job key.
    pub table_transfers: Arc<Mutex<std::collections::HashMap<String, Arc<AtomicBool>>>>,
}

#[derive(Clone, Debug, Serialize)]
pub struct DumpProgress {
    pub connection_id: String,
    pub tables_processed: usize,
    pub total_tables: usize,
    pub percentage: f32,
    pub current_operation: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct ImportProgress {
    pub connection_id: String,
    pub statements_executed: usize,
    pub total_statements: usize,
    pub percentage: f32,
    pub current_operation: String,
}

pub enum DumpDestination {
    ServerPath(PathBuf),
    SessionDownload(Uuid),
}

pub enum ImportSource {
    ServerPath(PathBuf),
    SessionUpload { owner: Uuid, token: String },
}

pub async fn execute(
    runtime: &RuntimeContext,
    state: &DumpCancellationState,
    session_id: Option<Uuid>,
    command: DatabaseTransferCommand,
) -> Result<serde_json::Value, String> {
    match command {
        DatabaseTransferCommand::Capabilities { connection_id } => {
            json(database_sql_capabilities(runtime, session_id, &connection_id).await?)
        }
        DatabaseTransferCommand::Dump {
            connection_id,
            options,
            schema,
            database,
        } => {
            let owner = session_id.ok_or_else(|| "A browser session is required".to_string())?;
            json(
                dump_database(
                    runtime,
                    state,
                    session_id,
                    connection_id,
                    DumpDestination::SessionDownload(owner),
                    options,
                    schema,
                    database,
                )
                .await?
                .ok_or_else(|| "The browser dump did not create a download".to_string())?,
            )
        }
        DatabaseTransferCommand::CancelDump { connection_id } => {
            cancel_job(state, session_id, JobKind::Dump, &connection_id)?;
            Ok(serde_json::Value::Null)
        }
        DatabaseTransferCommand::Import {
            connection_id,
            upload_token,
            schema,
            database,
            create_database,
        } => {
            let owner = session_id.ok_or_else(|| "A browser session is required".to_string())?;
            import_database(
                runtime,
                state,
                session_id,
                connection_id,
                ImportSource::SessionUpload {
                    owner,
                    token: upload_token,
                },
                schema,
                database,
                create_database,
            )
            .await?;
            Ok(serde_json::Value::Null)
        }
        DatabaseTransferCommand::CancelImport { connection_id } => {
            cancel_job(state, session_id, JobKind::Import, &connection_id)?;
            Ok(serde_json::Value::Null)
        }
        DatabaseTransferCommand::GetTableTransferCapabilities => {
            json(table_row_transfers::get_capabilities().await)
        }
        DatabaseTransferCommand::PlanTableTransfer { request } => {
            json(table_row_transfers::plan(runtime, session_id, request).await?)
        }
        DatabaseTransferCommand::RunTableTransfer { request } => {
            json(table_row_transfers::run(runtime, state, session_id, request).await?)
        }
        DatabaseTransferCommand::CancelTableTransfer { transfer_id } => {
            table_row_transfers::cancel(state, session_id, &transfer_id)?;
            Ok(serde_json::Value::Null)
        }
        DatabaseTransferCommand::PreviewTableImport {
            connection_id,
            upload_token,
        } => {
            let owner = session_id.ok_or_else(|| "A browser session is required".to_string())?;
            json(
                super::table_transfers::preview_table_import(
                    runtime,
                    session_id,
                    connection_id,
                    super::table_transfers::TableImportSource::SessionUpload {
                        owner,
                        token: upload_token,
                    },
                )
                .await?,
            )
        }
        DatabaseTransferCommand::ImportTable {
            connection_id,
            upload_token,
            options,
        } => {
            let owner = session_id.ok_or_else(|| "A browser session is required".to_string())?;
            json(
                super::table_transfers::import_table(
                    runtime,
                    state,
                    session_id,
                    connection_id,
                    super::table_transfers::TableImportSource::SessionUpload {
                        owner,
                        token: upload_token,
                    },
                    options,
                )
                .await?,
            )
        }
        DatabaseTransferCommand::CancelTableImport { connection_id } => {
            super::table_transfers::cancel_table_import(state, session_id, &connection_id)?;
            Ok(serde_json::Value::Null)
        }
    }
}

pub async fn dump_database(
    runtime: &RuntimeContext,
    state: &DumpCancellationState,
    session_id: Option<Uuid>,
    connection_id: String,
    destination: DumpDestination,
    options: DumpOptions,
    schema: Option<String>,
    database: Option<String>,
) -> Result<Option<GeneratedFile>, String> {
    dump_database_job(
        runtime,
        state,
        session_id,
        connection_id,
        destination,
        options,
        schema,
        database,
        None,
        None,
    )
    .await
}

pub struct DumpRequest {
    pub slot_key: String,
    pub connection_id: String,
    pub file_path: String,
    pub options: DumpOptions,
    pub schema: Option<String>,
    pub database: Option<String>,
}

pub const DUMP_CANCELLED: &str = "Dump cancelled";

pub fn db_backup_slot_key(connection_id: &str) -> String {
    format!("{connection_id}_db_backup")
}

pub(crate) fn abort_slot(handles: &Mutex<AbortHandleMap>, slot_key: &str) -> bool {
    let entries = handles.lock().unwrap().remove(slot_key).unwrap_or_default();
    for handle in &entries {
        handle.abort();
    }
    !entries.is_empty()
}

pub(crate) async fn await_cancellable_dump<T>(
    handles: &Arc<Mutex<AbortHandleMap>>,
    slot_key: String,
    task: tokio::task::JoinHandle<Result<T, String>>,
    cancel_requested: Option<&AtomicBool>,
) -> Result<T, String> {
    let mut registration =
        JobRegistration::new(handles.clone(), slot_key, Arc::new(task.abort_handle()));
    if cancel_requested.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
        task.abort();
    }
    let result = task.await;
    registration.complete();
    join_job(result, "Dump")
}

pub async fn dump_database_with_handles(
    runtime: &RuntimeContext,
    handles: &Arc<Mutex<AbortHandleMap>>,
    request: DumpRequest,
    cancel_requested: Option<&AtomicBool>,
) -> Result<(), String> {
    let state = DumpCancellationState {
        handles: handles.clone(),
        ..Default::default()
    };
    dump_database_job(
        runtime,
        &state,
        None,
        request.connection_id,
        DumpDestination::ServerPath(PathBuf::from(request.file_path)),
        request.options,
        request.schema,
        request.database,
        Some(request.slot_key),
        cancel_requested,
    )
    .await
    .map(|_| ())
}

async fn dump_database_job(
    runtime: &RuntimeContext,
    state: &DumpCancellationState,
    session_id: Option<Uuid>,
    connection_id: String,
    destination: DumpDestination,
    options: DumpOptions,
    schema: Option<String>,
    database: Option<String>,
    slot_key: Option<String>,
    cancel_requested: Option<&AtomicBool>,
) -> Result<Option<GeneratedFile>, String> {
    if cancel_requested.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
        return Err(DUMP_CANCELLED.to_string());
    }
    if !options.structure && !options.data {
        return Err("Select structure, data, or both for the dump".to_string());
    }
    let (driver, mut params) =
        super::connections::resolve_saved_connection_params(runtime, session_id, &connection_id)?;
    if let Some(database) = database.as_ref().filter(|database| !database.is_empty()) {
        params.database = crate::models::DatabaseSelection::Single(database.clone());
    }
    let resolved = if is_sql_dump_request(&options) {
        ResolvedDumpFormat {
            native: false,
            extension: "sql".into(),
        }
    } else {
        let capabilities = database_sql_capabilities(runtime, session_id, &connection_id).await?;
        resolve_dump_format(&options, capabilities.as_ref())?
    };
    let extension = resolved.extension.as_str();
    let mime_type = if resolved.native {
        "application/octet-stream"
    } else {
        SQL_MIME_TYPE
    };
    let download_file_name = format!(
        "{}_dump.{extension}",
        safe_name(database_name(&params, &connection_id)),
    );
    let (file_path, download_owner, temporary) = match destination {
        DumpDestination::ServerPath(path) => (path, None, None),
        DumpDestination::SessionDownload(owner) => {
            let directory = runtime.paths.data_dir().join("database-dump-jobs");
            create_private_directory(&directory)?;
            let path = directory.join(format!(".pending-{}.{extension}", Uuid::new_v4()));
            let guard = TemporaryFile::new(path.clone());
            (path, Some(owner), Some(guard))
        }
    };
    let runtime_for_task = runtime.clone();
    let connection_for_task = connection_id.clone();
    let task = crate::application::access_control::spawn_in_tenant_scope(async move {
        write_dump(
            &runtime_for_task,
            session_id,
            &connection_for_task,
            &file_path,
            &params,
            &driver,
            schema.as_deref(),
            &options,
        )
        .await?;
        Ok::<(PathBuf, Option<Uuid>, Option<TemporaryFile>), String>((
            file_path,
            download_owner,
            temporary,
        ))
    });
    let (file_path, download_owner, temporary) = await_cancellable_dump(
        &state.handles,
        slot_key.unwrap_or_else(|| job_key(session_id, JobKind::Dump, &connection_id)),
        task,
        cancel_requested,
    )
    .await?;

    let Some(owner) = download_owner else {
        return Ok(None);
    };
    let file = tokio::fs::File::open(&file_path)
        .await
        .map_err(|error| error.to_string())?;
    let metadata = FileTransferStore::new(runtime.paths.data_dir())
        .store_download(
            owner,
            "database-dump",
            &download_file_name,
            Some(mime_type),
            ReaderStream::new(file),
        )
        .await?;
    drop(temporary);
    Ok(Some(GeneratedFile::Download {
        file_name: metadata.file_name,
        mime_type: metadata.mime_type,
        token: metadata.token,
        size: metadata.size,
    }))
}

pub async fn database_sql_capabilities(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_id: &str,
) -> Result<Option<crate::drivers::driver_trait::DatabaseSqlCapabilities>, String> {
    let (driver, params) =
        super::connections::resolve_saved_connection_params(runtime, session_id, connection_id)?;
    let drv = crate::drivers::registry::get_driver(&driver)
        .await
        .ok_or_else(|| format!("Driver {driver} unavailable"))?;
    drv.get_database_sql_capabilities(&params).await
}

pub async fn import_database(
    runtime: &RuntimeContext,
    state: &DumpCancellationState,
    session_id: Option<Uuid>,
    connection_id: String,
    source: ImportSource,
    schema: Option<String>,
    database: Option<String>,
    create_database: bool,
) -> Result<(), String> {
    crate::application::read_only::ensure_writable(runtime, &connection_id)?;
    let (driver, mut params) =
        super::connections::resolve_saved_connection_params(runtime, session_id, &connection_id)?;
    if let Some(database) = database.filter(|database| !database.is_empty()) {
        params.database = crate::models::DatabaseSelection::Single(database);
    }
    let (file_path, file_name, claimed_upload) = resolve_import_source(runtime, source)?;
    let runtime_for_task = runtime.clone();
    let connection_for_task = connection_id.clone();
    let task = crate::application::access_control::spawn_in_tenant_scope(async move {
        let _claimed_upload = claimed_upload;
        execute_import(
            &runtime_for_task,
            session_id,
            &file_path,
            &file_name,
            &connection_for_task,
            &params,
            &driver,
            schema.as_deref(),
            create_database,
        )
        .await
    });
    let mut registration = JobRegistration::new(
        state.handles.clone(),
        job_key(session_id, JobKind::Import, &connection_id),
        Arc::new(task.abort_handle()),
    );
    let result = task.await;
    registration.complete();
    join_job(result, "Import")
}

pub fn cancel_job(
    state: &DumpCancellationState,
    session_id: Option<Uuid>,
    kind: JobKind,
    connection_id: &str,
) -> Result<(), String> {
    let key = job_key(session_id, kind, connection_id);
    let entries = state
        .handles
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .remove(&key)
        .unwrap_or_default();
    if entries.is_empty() {
        return Err(format!("No active {} process found", kind.label()));
    }
    for handle in entries {
        handle.abort();
    }
    Ok(())
}

pub fn cancel_session_jobs(state: &DumpCancellationState, session_id: Uuid) {
    let prefix = format!("web:{session_id}:");
    let pending = {
        let mut handles = state
            .handles
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let keys = handles
            .keys()
            .filter(|key| key.starts_with(&prefix))
            .cloned()
            .collect::<Vec<_>>();
        keys.into_iter()
            .flat_map(|key| handles.remove(&key).unwrap_or_default())
            .collect::<Vec<_>>()
    };
    for handle in pending {
        handle.abort();
    }
    super::table_row_transfers::cancel_session_transfers(state, session_id);
}

#[derive(Clone, Copy)]
pub enum JobKind {
    Dump,
    Import,
    /// "Import table from SQL", kept apart from database imports so the two
    /// never cancel each other on the same connection.
    TableImport,
}

impl JobKind {
    fn label(self) -> &'static str {
        match self {
            Self::Dump => "dump",
            Self::Import => "import",
            Self::TableImport => "table import",
        }
    }
}

async fn write_dump(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_id: &str,
    file_path: &Path,
    params: &ConnectionParams,
    driver: &str,
    schema: Option<&str>,
    options: &DumpOptions,
) -> Result<(), String> {
    let pending = file_path.with_file_name(format!(".tabularis-dump-{}.tmp", Uuid::new_v4()));
    let mut open = fs::OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    let file = open.open(&pending).map_err(|error| error.to_string())?;
    let _cleanup = TemporaryFile::new(pending.clone());
    // Probe before connection specialization, which may execute database triggers.
    drop(file);
    let drv = crate::drivers::registry::get_driver(driver)
        .await
        .ok_or_else(|| format!("Driver {driver} unavailable"))?;
    let resolved = if is_sql_dump_request(options) {
        ResolvedDumpFormat {
            native: false,
            extension: "sql".into(),
        }
    } else {
        let capabilities = drv.get_database_sql_capabilities(params).await?;
        resolve_dump_format(options, capabilities.as_ref())?
    };
    let native_backup = resolved.native;
    if let Some(result) = drv
        .export_database_sql(
            params,
            pending.to_str().ok_or("Invalid dump path")?,
            options,
        )
        .await?
    {
        if fs::metadata(&pending)
            .map_err(|error| error.to_string())?
            .len()
            == 0
        {
            return Err("Plugin returned an empty database dump".into());
        }
        fs::rename(&pending, file_path).map_err(|error| error.to_string())?;
        emit_progress(
            runtime,
            session_id,
            "dump_progress",
            &DumpProgress {
                connection_id: connection_id.into(),
                tables_processed: result.tables,
                total_tables: result.tables,
                percentage: 100.0,
                current_operation: if native_backup {
                    "Native backup complete".into()
                } else {
                    format!("Exported {} rows", result.rows)
                },
            },
        );
        return Ok(());
    }
    if native_backup {
        return Err("The driver did not produce the requested native backup".into());
    }
    let file = fs::OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(&pending)
        .map_err(|error| error.to_string())?;
    let mut writer = BufWriter::new(file);
    writeln!(writer, "{DUMP_HEADER}").map_err(|error| error.to_string())?;
    let database_label = if session_id.is_some() {
        connection_id
    } else {
        params.database.primary()
    };
    writeln!(writer, "-- Database: {database_label}").map_err(|error| error.to_string())?;
    writeln!(writer, "-- Date: {}\n", chrono::Local::now().to_rfc3339())
        .map_err(|error| error.to_string())?;

    let drv = crate::drivers::registry::get_connection_driver(params).await?;
    // Quoting, schema qualification and literal syntax follow the driver's
    // capabilities, so plugin drivers get statements their engine accepts.
    let dialect = DumpDialect::from_capabilities(driver, &drv.manifest().capabilities);
    let schema = dialect.resolve_schema(schema);
    // Flat multi-db drivers list by params.database, not by schema.
    let schema = dialect.scoped_schema(schema.as_deref());
    let all_tables = drv.get_tables(params, schema).await?;
    let tables = options
        .tables
        .clone()
        .unwrap_or_else(|| all_tables.into_iter().map(|table| table.name).collect());
    emit_progress(
        runtime,
        session_id,
        "dump_progress",
        &DumpProgress {
            connection_id: connection_id.to_string(),
            tables_processed: 0,
            total_tables: tables.len(),
            percentage: 0.0,
            current_operation: "Starting dump...".to_string(),
        },
    );

    let mut recreated = Vec::new();
    for (index, table) in tables.iter().enumerate() {
        if options.structure {
            writeln!(
                writer,
                "-- Structure for table {}",
                dialect.table_ref(schema, table)
            )
            .map_err(|error| error.to_string())?;
            // Never emit DROP unless the driver can also recreate the table.
            match drv.get_table_ddl(params, table, schema).await {
                Ok(ddl) => {
                    writeln!(writer, "{}", dialect.drop_table_if_exists(schema, table))
                        .map_err(|error| error.to_string())?;
                    writeln!(writer, "{}\n", ddl).map_err(|error| error.to_string())?;
                    recreated.push(table.clone());
                }
                Err(error) => {
                    writeln!(
                        writer,
                        "-- WARNING: could not generate DDL for {}: {} (table left unchanged)\n",
                        dialect.table_ref(schema, table),
                        error
                    )
                    .map_err(|error| error.to_string())?;
                }
            }
        }
        if options.data {
            writeln!(
                writer,
                "-- Data for table {}",
                dialect.table_ref(schema, table)
            )
            .map_err(|error| error.to_string())?;
            export_table_data(&mut writer, &drv, params, driver, &dialect, table, schema).await?;
            writeln!(writer).map_err(|error| error.to_string())?;
        }
        let processed = index + 1;
        emit_progress(
            runtime,
            session_id,
            "dump_progress",
            &DumpProgress {
                connection_id: connection_id.to_string(),
                tables_processed: processed,
                total_tables: tables.len(),
                percentage: percentage(processed, tables.len()),
                current_operation: format!("Dumped table {table}"),
            },
        );
    }
    // A restore drops each table it recreates, and its triggers with it. They
    // come after all the rows, so that the restored rows don't fire them.
    let triggers = match driver {
        _ if recreated.is_empty() => String::new(),
        "mysql" => mysql::triggers::dump_triggers(params, &recreated).await?,
        "sqlite" => sqlite::dump_triggers(params, &recreated).await?,
        _ => String::new(),
    };
    if !triggers.is_empty() {
        write!(writer, "-- Triggers\n{triggers}").map_err(|error| error.to_string())?;
    }
    writer.flush().map_err(|error| error.to_string())?;
    drop(writer);
    fs::rename(&pending, file_path).map_err(|error| error.to_string())?;
    Ok(())
}

async fn export_table_data(
    writer: &mut BufWriter<File>,
    drv: &Arc<dyn DatabaseDriver>,
    params: &ConnectionParams,
    driver: &str,
    dialect: &DumpDialect,
    table: &str,
    schema: Option<&str>,
) -> Result<(), String> {
    if !drv.manifest().is_builtin {
        // `execute_query` returns the grid's display values, which don't all
        // restore. A PostgreSQL plugin that can copy tables reads exact ones.
        let capabilities = &drv.manifest().capabilities;
        if dialect.postgres && capabilities.table_copy {
            super::read_only::validate_support(params, capabilities)?;
            let columns = drv.get_columns(params, table, schema).await?;
            if !columns.is_empty() {
                return export_postgres_plugin_table_data(
                    writer, drv, params, dialect, table, schema, &columns,
                )
                .await;
            }
        }
        let query = format!("SELECT * FROM {}", dialect.table_ref(schema, table));
        return export_plugin_table_data(writer, drv, params, dialect, table, schema, &query).await;
    }
    // Read each column the way the table export does. `SELECT *` gives the
    // grid's display values, which cut binary values short.
    let columns = drv.get_columns(params, table, schema).await?;
    let reads = column_reads(driver, &columns);
    let mut query = export_select_unordered(dialect, schema, table, &columns, &reads);
    if driver == "sqlite" {
        // Without the generated columns an index can cover the read, and its
        // order may put a row before the one it references.
        query.push_str(" NOT INDEXED");
    }
    let names = columns
        .iter()
        .filter(|column| !column.is_generated)
        .map(|column| dialect.quote_identifier(&column.name))
        .collect::<Vec<_>>()
        .join(", ");
    let mut batch = Vec::new();
    stream_sql_rows(drv, params, driver, &query, table, schema, |_, cells| {
        check_hex_reads(table, &cells, &reads)?;
        let values = render_row(cells, &reads, dialect);
        write_insert_batch(
            writer,
            dialect,
            schema,
            table,
            Some(&names),
            &mut batch,
            values,
        )
    })
    .await?;
    flush_insert_batch(writer, dialect, schema, table, Some(&names), &mut batch)
}

const SNAPSHOT_PAGE_ROWS: u32 = 1000;

/// A `read_rows` session, released when dropped so that a failed or cancelled
/// dump doesn't leave its transaction open on the server.
struct ReadSession {
    drv: Arc<dyn DatabaseDriver>,
    id: String,
}

impl Drop for ReadSession {
    fn drop(&mut self) {
        let drv = Arc::clone(&self.drv);
        let id = std::mem::take(&mut self.id);
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move { drv.release_session(&id).await });
        }
    }
}

/// Dumps a table through the plugin's `read_rows`. Columns are read in the
/// server's text form, which it accepts back unchanged, and every page comes
/// from one snapshot, so rows written meanwhile are neither skipped nor repeated.
async fn export_postgres_plugin_table_data(
    writer: &mut BufWriter<File>,
    drv: &Arc<dyn DatabaseDriver>,
    params: &ConnectionParams,
    dialect: &DumpDialect,
    table: &str,
    schema: Option<&str>,
    columns: &[TableColumn],
) -> Result<(), String> {
    let names: Vec<String> = columns
        .iter()
        .map(|column| dialect.quote_identifier(&column.name))
        .collect();
    // The cast would drop the trailing spaces of a `bpchar` without a length;
    // `read_rows` returns `character` columns unchanged as they are.
    let reads: Vec<String> = columns
        .iter()
        .zip(&names)
        .map(|(column, name)| match column.data_type.as_str() {
            "character" => name.clone(),
            _ => format!("{name}::text"),
        })
        .collect();
    let query = format!(
        "SELECT {} FROM {}",
        reads.join(", "),
        dialect.table_ref(schema, table)
    );
    let names = names.join(", ");
    let session = ReadSession {
        drv: Arc::clone(drv),
        id: format!("tabularis_dump_{}", Uuid::new_v4().simple()),
    };
    let mut batch = Vec::new();
    let mut page_number = 1;
    loop {
        let page = drv
            .read_rows(
                params,
                &query,
                SNAPSHOT_PAGE_ROWS,
                page_number,
                None,
                &session.id,
            )
            .await?;
        table_row_transfers::check_page_complete(
            &page,
            SNAPSHOT_PAGE_ROWS,
            &drv.manifest().version,
        )?;
        let has_more = page.has_more && !page.rows.is_empty();
        for row in page.rows {
            let values = row
                .into_iter()
                .map(|value| dialect.escape_value(value))
                .collect();
            write_insert_batch(
                writer,
                dialect,
                schema,
                table,
                Some(&names),
                &mut batch,
                values,
            )?;
        }
        if !has_more {
            break;
        }
        page_number += 1;
    }
    flush_insert_batch(writer, dialect, schema, table, Some(&names), &mut batch)
}

async fn export_plugin_table_data(
    writer: &mut BufWriter<File>,
    drv: &Arc<dyn DatabaseDriver>,
    params: &ConnectionParams,
    dialect: &DumpDialect,
    table: &str,
    schema: Option<&str>,
    query: &str,
) -> Result<(), String> {
    let mut page = 1;
    let mut plugin_renderer = true;
    let mut json_columns = None;
    let mut batch = Vec::new();
    loop {
        let result = if params.read_only {
            super::read_only::execute_query(drv.as_ref(), params, query, Some(1000), page, schema)
                .await?
        } else {
            drv.execute_query(params, query, Some(1000), page, schema)
                .await?
        };
        let fetched = result.rows.len() as u32;
        for rows in result.rows.chunks(100) {
            if plugin_renderer {
                match drv
                    .render_insert_statements(table, schema, &result.columns, rows)
                    .await?
                {
                    Some(statements) => {
                        for statement in statements {
                            writeln!(
                                writer,
                                "{}",
                                crate::table_sql::terminate_statements(&statement)
                            )
                            .map_err(|error| error.to_string())?;
                        }
                        continue;
                    }
                    None => plugin_renderer = false,
                }
            }
            let names = match &json_columns {
                Some(names) => names,
                None => json_columns.insert(json_column_names(
                    &drv.get_columns(params, table, schema).await?,
                )),
            };
            for row in rows {
                let values = plugin_row_cells(row.clone(), &result.columns, names)
                    .into_iter()
                    .map(|cell| cell.render(dialect))
                    .collect();
                write_insert_batch(writer, dialect, schema, table, None, &mut batch, values)?;
            }
        }
        if fetched == 0 || !plugin_dump_has_more(result.pagination, fetched, 1000) {
            break;
        }
        page += 1;
    }
    flush_insert_batch(writer, dialect, schema, table, None, &mut batch)
}

/// One value read for a SQL export, with whether its column holds JSON:
/// such values are parsed by the extractors and must be written back as
/// JSON literals rather than as their string content.
pub(crate) struct SqlCell {
    pub value: serde_json::Value,
    pub is_json: bool,
}

impl SqlCell {
    pub(crate) fn render(self, dialect: &DumpDialect) -> String {
        if self.is_json {
            dialect.escape_json_value(self.value)
        } else {
            dialect.escape_value(self.value)
        }
    }
}

/// Rows between two forced yields. A driver stream with rows already
/// buffered never waits, so without a yield the task would never reach a
/// point where an abort (an export's cancel) can take effect.
const ROWS_PER_YIELD: u64 = 256;

async fn yield_every_rows(streamed: &mut u64) {
    *streamed += 1;
    if *streamed % ROWS_PER_YIELD == 0 {
        tokio::task::yield_now().await;
    }
}

/// Streams the rows of `query` (a `SELECT` over `table`) one at a time, so
/// memory stays flat whatever the table size. Built-in drivers stream
/// natively; plugin drivers are paged through `execute_query`. `on_row`
/// gets the result's column names and the row's cells.
pub(crate) async fn stream_sql_rows<F>(
    drv: &Arc<dyn DatabaseDriver>,
    params: &ConnectionParams,
    driver: &str,
    query: &str,
    table: &str,
    schema: Option<&str>,
    mut on_row: F,
) -> Result<(), String>
where
    F: FnMut(&[String], Vec<SqlCell>) -> Result<(), String>,
{
    // Built-in pools enforce the saved read-only policy at connection setup,
    // so both modes retain native streaming and type-aware cell extraction.
    match driver {
        "mysql" => {
            use sqlx::{Column, TypeInfo};
            let pool = get_mysql_pool(params).await?;
            let mut rows = sqlx::query(query).fetch(&pool);
            let mut streamed = 0u64;
            let mut columns: Option<Vec<String>> = None;
            while let Some(row) = rows.try_next().await.map_err(|error| error.to_string())? {
                let names = columns.get_or_insert_with(|| {
                    row.columns().iter().map(|c| c.name().to_string()).collect()
                });
                let cells = (0..row.columns().len())
                    .map(|index| SqlCell {
                        value: mysql::extract::extract_value(&row, index, None),
                        is_json: row.column(index).type_info().name() == "JSON",
                    })
                    .collect::<Vec<_>>();
                on_row(names, cells)?;
                yield_every_rows(&mut streamed).await;
            }
        }
        "sqlite" => {
            use sqlx::Column;
            let pool = get_sqlite_pool(params).await?;
            let mut rows = sqlx::query(query).fetch(&pool);
            let mut streamed = 0u64;
            let mut columns: Option<Vec<String>> = None;
            while let Some(row) = rows.try_next().await.map_err(|error| error.to_string())? {
                let names = columns.get_or_insert_with(|| {
                    row.columns().iter().map(|c| c.name().to_string()).collect()
                });
                let cells = (0..row.columns().len())
                    .map(|index| SqlCell {
                        value: sqlite::extract::extract_value(&row, index, None),
                        is_json: false,
                    })
                    .collect::<Vec<_>>();
                on_row(names, cells)?;
                yield_every_rows(&mut streamed).await;
            }
        }
        _ => {
            // Already scoped: `None` for a plugin without schemas, whose
            // "schema" RPC parameter may mean something else entirely.
            let json_columns = json_column_names(&drv.get_columns(params, table, schema).await?);
            let mut page = 1u32;
            loop {
                let result = if params.read_only {
                    super::read_only::execute_query(
                        drv.as_ref(),
                        params,
                        query,
                        Some(1000),
                        page,
                        schema,
                    )
                    .await?
                } else {
                    drv.execute_query(params, query, Some(1000), page, schema)
                        .await?
                };
                let fetched = result.rows.len() as u32;
                for row in result.rows {
                    let cells = plugin_row_cells(row, &result.columns, &json_columns);
                    on_row(&result.columns, cells)?;
                }
                if fetched == 0 || !plugin_dump_has_more(result.pagination, fetched, 1000) {
                    break;
                }
                page += 1;
            }
        }
    }
    Ok(())
}

/// Rows are written out before they pass this size, so that large values don't
/// build a statement over the server's packet limit.
const MAX_INSERT_BYTES: usize = 1024 * 1024;

fn write_insert_batch(
    writer: &mut BufWriter<File>,
    dialect: &DumpDialect,
    schema: Option<&str>,
    table: &str,
    columns: Option<&str>,
    batch: &mut Vec<String>,
    values: Vec<String>,
) -> Result<(), String> {
    let row = format!("({})", values.join(", "));
    // Rows without a column list keep their batches of 100.
    if columns.is_some()
        && !batch.is_empty()
        && batch.iter().map(String::len).sum::<usize>() + row.len() > MAX_INSERT_BYTES
    {
        flush_insert_batch(writer, dialect, schema, table, columns, batch)?;
    }
    batch.push(row);
    if batch.len() >= 100 {
        flush_insert_batch(writer, dialect, schema, table, columns, batch)?;
    }
    Ok(())
}

fn flush_insert_batch(
    writer: &mut BufWriter<File>,
    dialect: &DumpDialect,
    schema: Option<&str>,
    table: &str,
    columns: Option<&str>,
    batch: &mut Vec<String>,
) -> Result<(), String> {
    if batch.is_empty() {
        return Ok(());
    }
    let values = batch.join(", ");
    let statement = match columns {
        Some(columns) => format!(
            "INSERT INTO {} ({columns}) VALUES {values};",
            dialect.table_ref(schema, table)
        ),
        None => dialect.insert_into_statement(schema, table, &values),
    };
    writeln!(writer, "{statement}").map_err(|error| error.to_string())?;
    batch.clear();
    Ok(())
}

/// Whether the plugin-driver fallback's paginated fetch loop (in
/// `export_table_data`) should request another page.
///
/// A plugin's `execute_query` RPC may not populate `pagination` at all —
/// defaulting the "no pagination info" case to `false` (as if the table
/// were exhausted) would silently truncate a dump the moment a table has
/// more rows than one page, with no error raised. Falling back to whether
/// the page came back full instead matches `export.rs`'s established
/// pattern for the same "driver doesn't report pagination" gap: it may
/// cost one extra empty-page fetch when a table's row count is an exact
/// multiple of the page size, but it never drops rows.
pub(crate) fn plugin_dump_has_more(
    pagination: Option<Pagination>,
    fetched: u32,
    page_size: u32,
) -> bool {
    pagination
        .map(|p| p.has_more)
        .unwrap_or(fetched >= page_size)
}

/// Column names whose PostgreSQL type is `json`/`jsonb`. Used to decide
/// which cells in a row fetched through the generic (plugin-driver)
/// `execute_query` RPC need `DumpDialect::escape_json_value` rather than
/// `DumpDialect::escape_value` — see `export_table_data`'s fallback arm. Unlike the
/// builtin drivers' own extraction (which sees the source column type
/// directly), `QueryResult` only carries column *names*, so a JSON column
/// can't be told apart from a plain text column by inspecting a cell's
/// value alone — both arrive as a `serde_json::Value::String`.
pub(crate) fn json_column_names(columns: &[TableColumn]) -> HashSet<String> {
    columns
        .iter()
        .filter(|c| {
            let t = c.data_type.to_ascii_lowercase();
            t == "json" || t == "jsonb"
        })
        .map(|c| c.name.clone())
        .collect()
}

/// The cells of one row from the generic `execute_query` RPC. `columns`
/// must be the same `QueryResult.columns` the row's values came from, in the
/// same order.
pub(crate) fn plugin_row_cells(
    row: Vec<serde_json::Value>,
    columns: &[String],
    json_columns: &HashSet<String>,
) -> Vec<SqlCell> {
    row.into_iter()
        .zip(columns.iter())
        .map(|(value, name)| SqlCell {
            value,
            is_json: json_columns.contains(name),
        })
        .collect()
}

/// Formats one row from the generic `execute_query` RPC into a parenthesized
/// SQL value list, e.g. `(1, 'Alice', NULL)`.
#[cfg(test)]
fn format_row_values(
    row: Vec<serde_json::Value>,
    columns: &[String],
    json_columns: &HashSet<String>,
    dialect: &DumpDialect,
) -> String {
    let values: Vec<String> = plugin_row_cells(row, columns, json_columns)
        .into_iter()
        .map(|cell| cell.render(dialect))
        .collect();
    format!("({})", values.join(", "))
}

async fn execute_import(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    file_path: &Path,
    file_name: &str,
    connection_id: &str,
    params: &ConnectionParams,
    driver: &str,
    schema: Option<&str>,
    create_database: bool,
) -> Result<(), String> {
    let drv = crate::drivers::registry::get_driver(driver)
        .await
        .ok_or_else(|| format!("Driver {driver} unavailable"))?;
    let mut archive = detect_import_archive(file_path, file_name)?;
    // Only a plugin that offers whole-file transfers can take a gzip source
    // as a file; everything else decompresses it while the statements run.
    let capabilities = if archive == ImportArchive::Gzip && !drv.manifest().is_builtin {
        drv.get_database_sql_capabilities(params).await?
    } else {
        None
    };
    // A plugin may declare a gzip-based native backup format: its own files
    // reach it untouched, as every other native backup does.
    if archive == ImportArchive::Gzip && is_native_backup_name(file_name, capabilities.as_ref()) {
        archive = ImportArchive::None;
    }
    // Whole-file import reads a plain SQL path, so a gzip source is extracted
    // for such a plugin like a zip.
    let extract_gzip = capabilities.is_some();
    let file = File::open(file_path).map_err(|error| error.to_string())?;
    let (reader, extracted_sql) =
        create_sql_reader(file, archive, extract_gzip, runtime.paths.data_dir())?;
    let _extracted_sql = extracted_sql;
    let sql_path = _extracted_sql
        .as_ref()
        .map(|file| file.path.as_path())
        .unwrap_or(file_path);
    // A gzip source that is streamed has no plain SQL file to hand over.
    let streamed_gzip = archive == ImportArchive::Gzip && _extracted_sql.is_none();
    let whole_file = if streamed_gzip {
        None
    } else {
        drv.import_database_sql(
            params,
            sql_path.to_str().ok_or("Invalid import path")?,
            create_database,
        )
        .await?
    };
    if let Some(result) = whole_file {
        emit_import_complete(runtime, session_id, connection_id, result.statements);
        return Ok(());
    }
    if create_database {
        return Err(
            "This file or driver does not support creating a database during import".into(),
        );
    }
    emit_progress(
        runtime,
        session_id,
        "import_progress",
        &ImportProgress {
            connection_id: connection_id.to_string(),
            statements_executed: 0,
            total_statements: 0,
            percentage: 0.0,
            current_operation: "Starting import...".to_string(),
        },
    );

    match driver {
        "mysql" => {
            let mut stream = statement_stream(reader, drv.as_ref());
            let pool = get_mysql_pool(params).await?;
            let mut connection = pool.acquire().await.map_err(|error| error.to_string())?;
            // A dump locks each table while it fills it, and a rollback keeps
            // that lock. The settings below, and any the file makes, stay on
            // the session too. An error or a cancel leaves early, so the
            // connection is closed rather than returned to the pool.
            connection.close_on_drop();
            let mut tx = connection
                .begin()
                .await
                .map_err(|error| error.to_string())?;
            for statement in [
                "SET FOREIGN_KEY_CHECKS=0",
                "SET UNIQUE_CHECKS=0",
                "SET AUTOCOMMIT=0",
            ] {
                sqlx::query(statement)
                    .execute(&mut *tx)
                    .await
                    .map_err(|error| error.to_string())?;
            }
            // Without the modes the app adds to its connections. A server that
            // refuses the change, as a proxy may, keeps the import running.
            if let Err(error) = mysql::use_script_sql_mode(&mut tx).await {
                log::warn!("Running the SQL file with the connection's sql_mode: {error}");
            }
            let mut executed = 0;
            while let Some(statement) = stream.next_statement()? {
                // Sent as text: MySQL refuses to prepare several statements
                // that mysqldump writes, such as LOCK TABLES and CREATE TRIGGER.
                (&mut *tx)
                    .execute(sqlx::raw_sql(&statement))
                    .await
                    .map_err(|error| statement_error(executed, error, &statement))?;
                executed += 1;
                emit_import_interval(runtime, session_id, connection_id, executed);
            }
            tx.commit().await.map_err(|error| error.to_string())?;
            emit_import_complete(runtime, session_id, connection_id, executed);
        }
        "sqlite" => {
            let mut stream = statement_stream(reader, drv.as_ref());
            let pool = get_sqlite_pool(params).await?;
            let mut conn = pool.acquire().await.map_err(|error| error.to_string())?;
            if stream.starts_with(DUMP_HEADER)? {
                // A dump lists tables by name, so a row can come before the
                // one it references, and dropping a table would delete the
                // rows that reference it. Other scripts keep the checks:
                // they may rely on ON DELETE CASCADE. SQLite ignores this
                // setting inside a transaction, and an import that fails
                // can't undo it, so the connection is closed afterwards.
                conn.close_on_drop();
                sqlx::query("PRAGMA foreign_keys = OFF")
                    .execute(&mut *conn)
                    .await
                    .map_err(|error| error.to_string())?;
            }
            let mut tx = conn.begin().await.map_err(|error| error.to_string())?;
            let mut executed = 0;
            while let Some(statement) = stream.next_statement()? {
                sqlx::query(&statement)
                    .execute(&mut *tx)
                    .await
                    .map_err(|error| statement_error(executed, error, &statement))?;
                executed += 1;
                emit_import_interval(runtime, session_id, connection_id, executed);
            }
            tx.commit().await.map_err(|error| error.to_string())?;
            emit_import_complete(runtime, session_id, connection_id, executed);
        }
        _ => {
            let drv = crate::drivers::registry::get_connection_driver(params).await?;
            let mut stream = statement_stream(reader, drv.as_ref());
            let is_postgres =
                DumpDialect::from_capabilities(driver, &drv.manifest().capabilities).postgres;
            let fallback_schema = if is_postgres {
                Some(schema.unwrap_or("public"))
            } else {
                schema
            };
            // Plugin RPC calls are independent: a failed import can leave prior statements committed.
            let mut executed = 0;
            while let Some(statement) = stream.next_statement()? {
                drv.execute_query(params, &statement, None, 1, fallback_schema)
                    .await
                    .map_err(|error| statement_error(executed, error, &statement))?;
                executed += 1;
                emit_import_interval(runtime, session_id, connection_id, executed);
            }
            emit_import_complete(runtime, session_id, connection_id, executed);
        }
    }
    Ok(())
}

fn emit_import_interval(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_id: &str,
    executed: usize,
) {
    if executed % 500 == 0 {
        emit_progress(
            runtime,
            session_id,
            "import_progress",
            &ImportProgress {
                connection_id: connection_id.to_string(),
                statements_executed: executed,
                total_statements: 0,
                percentage: 0.0,
                current_operation: format!("Imported {executed} statements"),
            },
        );
    }
}

fn emit_import_complete(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_id: &str,
    executed: usize,
) {
    emit_progress(
        runtime,
        session_id,
        "import_progress",
        &ImportProgress {
            connection_id: connection_id.to_string(),
            statements_executed: executed,
            total_statements: executed,
            percentage: 100.0,
            current_operation: "Import completed".to_string(),
        },
    );
}

fn statement_error(executed: usize, error: impl std::fmt::Display, statement: &str) -> String {
    format!(
        "Error at statement {}: {error}\nQuery: {statement}",
        executed + 1
    )
}

/// How `drv`'s SQL is lexed, to find where the statements of a script end.
fn scan_rules(drv: &dyn DatabaseDriver) -> SqlScanRules {
    let manifest = drv.manifest();
    SqlScanRules::new(
        &SqlSyntax::resolve(&manifest.capabilities),
        &DumpDialect::from_capabilities(&manifest.id, &manifest.capabilities),
    )
}

/// The statements of a script in `drv`'s SQL.
fn statement_stream<R: BufRead>(reader: R, drv: &dyn DatabaseDriver) -> SqlStatementStream<R> {
    let capabilities = &drv.manifest().capabilities;
    let mut stream =
        SqlStatementStream::new(reader, scan_rules(drv)).with_capabilities(capabilities);
    stream.delimiter_command = capabilities.sql_dialect == Some(SqlDialect::Mysql);
    stream
}

/// The argument of the mysql client's `DELIMITER` command, if `line` is one.
/// The client takes it with or without quotes.
fn delimiter_argument(line: &str) -> Option<&str> {
    let (command, argument) = line.trim().split_once(char::is_whitespace)?;
    if !command.eq_ignore_ascii_case("DELIMITER") {
        return None;
    }
    let argument = argument.trim_start();
    let quoted = argument
        .chars()
        .next()
        .filter(|ch| matches!(ch, '\'' | '"' | '`'))
        .and_then(|quote| argument[1..].split(quote).next());
    quoted
        .or_else(|| argument.split_whitespace().next())
        .filter(|delimiter| !delimiter.is_empty())
}

/// Reads a script one statement at a time. Oracle scripts use the PL/SQL parser.
/// For other dialects, a statement ends on a line whose
/// last code character is `;`, or once a block comment opened after it closes;
/// blank and `--` lines are skipped. Neither rule applies inside a quoted value
/// or a block comment, whose lines are kept.
///
/// After a `DELIMITER` command, a statement ends at that delimiter instead and
/// keeps all its lines, so the body of a trigger or routine arrives as written.
/// So does a SQLite `CREATE TRIGGER`, which ends after the `END` of its body.
struct SqlStatementStream<R: BufRead> {
    reader: R,
    rules: SqlScanRules,
    current_statement: String,
    line_buffer: String,
    /// First unread byte after an Oracle or MySQL delimiter on this line.
    line_offset: usize,
    oracle: Option<OracleScript>,
    /// Whether the script may set its delimiter: `DELIMITER` is a command of
    /// the mysql client that its dumps use, not something a server accepts.
    delimiter_command: bool,
    /// The delimiter the script has set, unless it is `;`.
    delimiter: Option<String>,
    /// Bound on one statement, its lines and the comment lines between
    /// statements: a small compressed upload can decode to a single line of
    /// any length, which would otherwise be buffered whole.
    max_statement_bytes: u64,
}

impl<R: BufRead> SqlStatementStream<R> {
    fn new(reader: R, rules: SqlScanRules) -> Self {
        Self::with_limit(
            reader,
            rules,
            super::file_transfers::MAX_FILE_TRANSFER_BYTES,
        )
    }

    fn with_limit(reader: R, rules: SqlScanRules, max_statement_bytes: u64) -> Self {
        Self {
            reader,
            rules,
            current_statement: String::new(),
            line_buffer: String::new(),
            line_offset: 0,
            oracle: None,
            delimiter_command: false,
            delimiter: None,
            max_statement_bytes,
        }
    }

    fn with_capabilities(mut self, capabilities: &DriverCapabilities) -> Self {
        self.oracle =
            oracle_statements::uses_oracle_syntax(capabilities).then(OracleScript::default);
        self
    }

    /// Whether the unread script starts with `prefix`. Consumes nothing.
    fn starts_with(&mut self, prefix: &str) -> Result<bool, String> {
        let unread = self.reader.fill_buf().map_err(|error| error.to_string())?;
        Ok(unread.starts_with(prefix.as_bytes()))
    }

    fn next_statement(&mut self) -> Result<Option<String>, String> {
        let mut scanner = Scanner::default();
        let mut ended = false;
        loop {
            if self.line_offset == self.line_buffer.len() && !self.read_line()? {
                return Ok(self.finish_statement());
            }
            let line = &self.line_buffer[self.line_offset..];
            if let Some(oracle) = &mut self.oracle {
                if let Some((keep, consume)) = oracle.delimiter(
                    &self.rules,
                    &self.current_statement,
                    line,
                    self.line_offset == 0,
                ) {
                    self.current_statement.push_str(&line[..keep]);
                    self.line_offset += consume;
                    if let Some(statement) = self.finish_statement() {
                        return Ok(Some(statement));
                    }
                } else {
                    oracle.append_line(&mut self.current_statement, line);
                    self.line_offset = self.line_buffer.len();
                }
                continue;
            }

            self.line_offset = self.line_buffer.len();
            let trimmed = line.trim();
            if scanner.in_code() {
                if self.delimiter_command {
                    if let Some(delimiter) = delimiter_argument(trimmed)
                        .filter(|_| is_only_comments(&self.current_statement, &self.rules))
                    {
                        self.delimiter = (delimiter != ";").then(|| delimiter.to_string());
                        self.current_statement.clear();
                        continue;
                    }
                }
                let in_body = !self.current_statement.is_empty()
                    && (self.delimiter.is_some() || scanner.in_trigger(&self.rules));
                if !in_body && (trimmed.starts_with("--") || trimmed.is_empty()) {
                    continue;
                }
            }
            if let Some(delimiter) = &self.delimiter {
                let Some(end) = scanner.find_delimiter(&self.rules, line, delimiter) else {
                    self.current_statement.push_str(line);
                    continue;
                };
                self.current_statement.push_str(&line[..end]);
                let rest = &line[end + delimiter.len()..];
                if !rest.trim().is_empty() {
                    self.line_offset -= rest.len();
                }
                if let Some(statement) = self.finish_statement() {
                    return Ok(Some(statement));
                }
                continue;
            }
            self.current_statement.push_str(line);
            ended = scanner.line_ends_statement(&self.rules, line, ended);
            if ended && !scanner.in_block_comment() {
                return Ok(self.finish_statement());
            }
        }
    }

    fn read_line(&mut self) -> Result<bool, String> {
        let mut bytes = std::mem::take(&mut self.line_buffer).into_bytes();
        bytes.clear();
        self.line_offset = 0;
        let remaining = self
            .max_statement_bytes
            .saturating_sub(self.current_statement.len() as u64);
        let mut reader = (&mut self.reader).take(remaining.saturating_add(1));
        let read = if self.oracle.is_some() {
            read_oracle_line(&mut reader, &mut bytes)
        } else {
            reader.read_until(b'\n', &mut bytes)
        }
        .map_err(|error| error.to_string())?;
        if read as u64 > remaining {
            return Err(format!(
                "A statement or line in the SQL file exceeds the {} byte import limit",
                self.max_statement_bytes
            ));
        }
        self.line_buffer = String::from_utf8(bytes)
            .map_err(|_| "stream did not contain valid UTF-8".to_string())?;
        Ok(read != 0)
    }

    fn finish_statement(&mut self) -> Option<String> {
        let mut statement = match &mut self.oracle {
            Some(oracle) => oracle.finish(&mut self.current_statement)?,
            None => std::mem::take(&mut self.current_statement),
        };
        let without_leading = statement.trim_start();
        let start = statement.len() - without_leading.len();
        let len = without_leading.trim_end().len();
        if len == 0 {
            return None;
        }
        // Keep the original allocation even when the statement is near the import limit.
        statement.truncate(start + len);
        statement.drain(..start);
        Some(statement)
    }
}

/// Keep the original line ending, including CRLF across buffer boundaries.
fn read_oracle_line(reader: &mut impl BufRead, bytes: &mut Vec<u8>) -> std::io::Result<usize> {
    loop {
        let buffer = reader.fill_buf()?;
        if buffer.is_empty() {
            break;
        }
        let end = buffer.iter().position(|byte| matches!(byte, b'\r' | b'\n'));
        let count = end.map_or(buffer.len(), |index| index + 1);
        bytes.extend_from_slice(&buffer[..count]);
        reader.consume(count);
        if end.is_some() {
            if bytes.last() == Some(&b'\r') && reader.fill_buf()?.first() == Some(&b'\n') {
                bytes.push(b'\n');
                reader.consume(1);
            }
            break;
        }
    }
    Ok(bytes.len())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ImportArchive {
    None,
    Zip,
    Gzip,
}

const GZIP_MAGIC: [u8; 2] = [0x1f, 0x8b];

/// A `.zip` name means a zip archive; a `.gz` name or the gzip magic bytes
/// mean a gzip-compressed script, whatever the file is called.
fn detect_import_archive(path: &Path, file_name: &str) -> Result<ImportArchive, String> {
    let name = file_name.to_ascii_lowercase();
    if name.ends_with(".zip") {
        return Ok(ImportArchive::Zip);
    }
    if name.ends_with(".gz") {
        return Ok(ImportArchive::Gzip);
    }
    let mut magic = [0u8; 2];
    let mut file = File::open(path).map_err(|error| error.to_string())?;
    let mut read = 0;
    while read < magic.len() {
        match file.read(&mut magic[read..]) {
            Ok(0) => break,
            Ok(count) => read += count,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(if read == magic.len() && magic == GZIP_MAGIC {
        ImportArchive::Gzip
    } else {
        ImportArchive::None
    })
}

fn is_native_backup_name(file_name: &str, capabilities: Option<&DatabaseSqlCapabilities>) -> bool {
    capabilities
        .and_then(|capabilities| capabilities.native_backup.as_ref())
        .and_then(|native| file_extension(&native.extension).ok())
        .is_some_and(|extension| {
            file_name
                .to_ascii_lowercase()
                .ends_with(&format!(".{}", extension.to_ascii_lowercase()))
        })
}

/// Decompresses a gzip stream and names a corrupt or truncated archive as
/// such, instead of surfacing the decoder's bare I/O error.
struct GzipSqlReader<R: BufRead> {
    decoder: MultiGzDecoder<R>,
}

impl<R: BufRead> Read for GzipSqlReader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        self.decoder.read(buffer).map_err(|error| {
            std::io::Error::new(
                error.kind(),
                format!("The gzip archive is corrupt or truncated: {error}"),
            )
        })
    }
}

fn gzip_reader<R: Read>(reader: R) -> GzipSqlReader<BufReader<R>> {
    GzipSqlReader {
        decoder: MultiGzDecoder::new(BufReader::with_capacity(128 * 1024, reader)),
    }
}

fn create_sql_reader(
    file: File,
    archive: ImportArchive,
    extract_gzip: bool,
    data_dir: &Path,
) -> Result<(Box<dyn BufRead + Send>, Option<TemporaryFile>), String> {
    match archive {
        ImportArchive::None => Ok((Box::new(BufReader::with_capacity(128 * 1024, file)), None)),
        ImportArchive::Gzip if !extract_gzip => Ok((
            Box::new(BufReader::with_capacity(128 * 1024, gzip_reader(file))),
            None,
        )),
        ImportArchive::Gzip => extract_sql(gzip_reader(file), data_dir),
        ImportArchive::Zip => {
            let mut archive =
                ZipArchive::new(file).map_err(|error| format!("Failed to open zip: {error}"))?;
            for index in 0..archive.len() {
                let zipped = archive.by_index(index).map_err(|error| error.to_string())?;
                if zipped.name().to_ascii_lowercase().ends_with(".sql") {
                    return extract_sql(zipped, data_dir);
                }
            }
            Err("No .sql file found in zip archive".to_string())
        }
    }
}

/// Writes a decompressed script to a private file the guard removes, also
/// when the archive turns out corrupt halfway through.
fn extract_sql<R: Read>(
    source: R,
    data_dir: &Path,
) -> Result<(Box<dyn BufRead + Send>, Option<TemporaryFile>), String> {
    let directory = data_dir.join("database-import-jobs");
    create_private_directory(&directory)?;
    let path = directory.join(format!(".extracted-{}.sql", Uuid::new_v4()));
    let guard = TemporaryFile::new(path.clone());
    let mut extracted = File::create(&path).map_err(|error| error.to_string())?;
    let max_bytes = super::file_transfers::MAX_FILE_TRANSFER_BYTES;
    let copied = std::io::copy(&mut source.take(max_bytes + 1), &mut extracted)
        .map_err(|error| error.to_string())?;
    extracted.flush().map_err(|error| error.to_string())?;
    if copied > max_bytes {
        return Err(format!(
            "Extracted SQL exceeds the {max_bytes} byte import limit"
        ));
    }
    drop(extracted);
    let reader = File::open(&path).map_err(|error| error.to_string())?;
    Ok((
        Box::new(BufReader::with_capacity(128 * 1024, reader)),
        Some(guard),
    ))
}

fn resolve_import_source(
    runtime: &RuntimeContext,
    source: ImportSource,
) -> Result<(PathBuf, String, Option<ClaimedUpload>), String> {
    match source {
        ImportSource::ServerPath(path) => {
            let file_name = path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default();
            Ok((path, file_name, None))
        }
        ImportSource::SessionUpload { owner, token } => {
            let claimed = FileTransferStore::new(runtime.paths.data_dir()).claim_upload(
                owner,
                &token,
                DATABASE_IMPORT_PURPOSE,
            )?;
            let file_name = claimed.metadata().file_name.clone();
            Ok((claimed.path().to_path_buf(), file_name, Some(claimed)))
        }
    }
}

pub(crate) fn emit_progress<T: Serialize>(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    event: &str,
    payload: &T,
) {
    let Ok(payload) = serde_json::to_value(payload) else {
        return;
    };
    let _ = if let Some(session_id) = session_id {
        runtime.events.emit_to(session_id, event, payload)
    } else {
        runtime.events.emit(event, payload)
    };
}

fn percentage(processed: usize, total: usize) -> f32 {
    if total == 0 {
        100.0
    } else {
        processed as f32 * 100.0 / total as f32
    }
}

pub(crate) fn job_key(session_id: Option<Uuid>, kind: JobKind, connection_id: &str) -> String {
    match session_id {
        Some(session_id) => format!("web:{session_id}:{}:{connection_id}", kind.label()),
        None => format!("desktop:{}:{connection_id}", kind.label()),
    }
}

pub(crate) fn join_job<T>(
    result: Result<Result<T, String>, tokio::task::JoinError>,
    label: &str,
) -> Result<T, String> {
    match result {
        Ok(result) => result,
        Err(error) if error.is_cancelled() => Err(format!("{label} cancelled")),
        Err(error) => Err(format!("{label} task failed: {error}")),
    }
}

fn json<T: Serialize>(value: T) -> Result<serde_json::Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}

fn database_name<'a>(params: &'a ConnectionParams, fallback: &'a str) -> &'a str {
    match &params.database {
        crate::models::DatabaseSelection::Single(value) => value,
        crate::models::DatabaseSelection::Multiple(values) => {
            values.first().map_or(fallback, String::as_str)
        }
    }
}

fn safe_name(value: &str) -> String {
    super::file_transfers::safe_file_name(value).replace([' ', '.'], "_")
}

fn create_private_directory(path: &Path) -> Result<(), String> {
    fs::create_dir_all(path).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

struct TemporaryFile {
    path: PathBuf,
}

impl TemporaryFile {
    fn new(path: PathBuf) -> Self {
        Self { path }
    }
}

impl Drop for TemporaryFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub(crate) struct JobRegistration {
    handles: Arc<Mutex<AbortHandleMap>>,
    key: String,
    handle: Arc<tokio::task::AbortHandle>,
    completed: bool,
}

impl JobRegistration {
    pub(crate) fn new(
        handles: Arc<Mutex<AbortHandleMap>>,
        key: String,
        handle: Arc<tokio::task::AbortHandle>,
    ) -> Self {
        register_abort_handle(&handles, key.clone(), handle.clone());
        Self {
            handles,
            key,
            handle,
            completed: false,
        }
    }

    pub(crate) fn complete(&mut self) {
        unregister_abort_handle(&self.handles, &self.key, &self.handle);
        self.completed = true;
    }
}

impl Drop for JobRegistration {
    fn drop(&mut self) {
        unregister_abort_handle(&self.handles, &self.key, &self.handle);
        if !self.completed {
            self.handle.abort();
        }
    }
}

#[cfg(test)]
#[path = "database_transfers_tests.rs"]
mod tests;
