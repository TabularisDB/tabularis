use crate::config::AppConfig;
use crate::query_history::{
    compute_query_history_insights, QueryHistoryExecutionRecord, QueryHistoryInsightsRequest,
    QueryHistoryInsightsResponse, MAX_INSIGHTS_EXECUTIONS,
};
use crate::saved_query_folders::{self, SavedQueryFolder};
use chrono::Utc;
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use uuid::Uuid;

const DEFAULT_MAX_HISTORY_ENTRIES: u32 = 500;
const SAVED_QUERIES_DIR: &str = "saved_queries";
const SAVED_QUERIES_META_FILE: &str = "meta.json";
const SAVED_QUERY_FOLDERS_FILE: &str = "folders.json";
const QUERY_HISTORY_DIR: &str = "query_history";
const SAVED_QUERY_VERSIONS_DIR: &str = "versions";
/// How many previous versions are kept per saved query; older ones are dropped.
pub const MAX_SAVED_QUERY_VERSIONS: usize = 50;

static PRODUCTIVITY_STORAGE_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SavedQueryMeta {
    pub id: String,
    pub name: String,
    pub filename: String,
    pub connection_id: String,
    #[serde(default)]
    pub database: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    /// `None` means Unfiled. Omitted from meta.json when unset so files from
    /// before folders existed keep their exact shape.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SavedQuery {
    pub id: String,
    pub name: String,
    pub sql: String,
    pub connection_id: String,
    #[serde(default)]
    pub database: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub folder_id: Option<String>,
}

/// A previous content of a saved query, written when a save changes its SQL.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct SavedQueryVersion {
    pub id: String,
    pub name: String,
    pub sql: String,
    #[serde(default)]
    pub database: Option<String>,
    /// When this content was saved, i.e. the query's `updated_at` at the time.
    #[serde(default)]
    pub saved_at: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QueryHistoryEntry {
    pub id: String,
    pub sql: String,
    pub executed_at: String,
    pub execution_time_ms: Option<f64>,
    pub status: String,
    pub rows_affected: Option<i64>,
    pub error: Option<String>,
    #[serde(default)]
    pub database: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct QueryHistoryResponse {
    pub entries: Vec<QueryHistoryEntry>,
    pub recovered_backup_path: Option<String>,
}

#[derive(Debug)]
pub enum ProductivityCommand {
    GetSavedQueries {
        connection_id: String,
    },
    SaveQuery {
        connection_id: String,
        name: String,
        sql: String,
        database: Option<String>,
    },
    UpdateSavedQuery {
        connection_id: Option<String>,
        id: String,
        name: String,
        sql: String,
        database: Option<String>,
    },
    DeleteSavedQuery {
        connection_id: Option<String>,
        id: String,
    },
    GetSavedQueryVersions {
        connection_id: Option<String>,
        id: String,
    },
    RestoreSavedQueryVersion {
        connection_id: Option<String>,
        id: String,
        version_id: String,
    },
    GetSavedQueryFolders {
        connection_id: String,
    },
    CreateSavedQueryFolder {
        connection_id: String,
        name: String,
    },
    RenameSavedQueryFolder {
        connection_id: Option<String>,
        id: String,
        name: String,
    },
    DeleteSavedQueryFolder {
        connection_id: Option<String>,
        id: String,
    },
    MoveSavedQuery {
        connection_id: Option<String>,
        id: String,
        folder_id: Option<String>,
    },
    GetQueryHistory {
        connection_id: String,
    },
    AddQueryHistoryEntry {
        connection_id: String,
        sql: String,
        executed_at: String,
        execution_time_ms: Option<f64>,
        status: String,
        rows_affected: Option<i64>,
        error: Option<String>,
        database: Option<String>,
    },
    DeleteQueryHistoryEntry {
        connection_id: String,
        id: String,
    },
    ClearQueryHistory {
        connection_id: String,
    },
    GetQueryHistoryInsights {
        request: QueryHistoryInsightsRequest,
    },
    GetSchemaNotes {
        connection_id: String,
    },
    /// `target: None` sets the connection-wide note.
    SetSchemaNote {
        connection_id: String,
        target: Option<crate::schema_notes::SchemaNoteTarget>,
        domain: Option<String>,
        note: String,
    },
    SetSchemaNotesAiContext {
        connection_id: String,
        enabled: bool,
    },
    ImportSchemaNotes {
        connection_id: String,
        contents: String,
    },
    ExportSchemaNotes {
        connection_id: String,
    },
    GetLocalRelationships {
        connection_id: String,
    },
    CreateLocalRelationship {
        connection_id: String,
        relationship: crate::local_relationships::LocalRelationshipInput,
    },
    UpdateLocalRelationship {
        connection_id: String,
        id: String,
        relationship: crate::local_relationships::LocalRelationshipInput,
    },
    DeleteLocalRelationship {
        connection_id: String,
        id: String,
    },
}

pub async fn execute(config_dir: &Path, command: ProductivityCommand) -> Result<Value, String> {
    let _guard = PRODUCTIVITY_STORAGE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());

    match command {
        ProductivityCommand::GetSavedQueries { connection_id } => {
            json(get_saved_queries(config_dir, &connection_id)?)
        }
        ProductivityCommand::SaveQuery {
            connection_id,
            name,
            sql,
            database,
        } => json(save_query(config_dir, connection_id, name, sql, database)?),
        ProductivityCommand::UpdateSavedQuery {
            connection_id,
            id,
            name,
            sql,
            database,
        } => json(update_saved_query(
            config_dir,
            connection_id.as_deref(),
            &id,
            name,
            sql,
            database,
        )?),
        ProductivityCommand::DeleteSavedQuery { connection_id, id } => {
            delete_saved_query(config_dir, connection_id.as_deref(), &id)?;
            Ok(Value::Null)
        }
        ProductivityCommand::GetSavedQueryVersions { connection_id, id } => json(
            get_saved_query_versions(config_dir, connection_id.as_deref(), &id)?,
        ),
        ProductivityCommand::RestoreSavedQueryVersion {
            connection_id,
            id,
            version_id,
        } => json(restore_saved_query_version(
            config_dir,
            connection_id.as_deref(),
            &id,
            &version_id,
        )?),
        ProductivityCommand::GetSavedQueryFolders { connection_id } => {
            json(saved_query_folders::list_folders_for_connection(
                &saved_query_folders_path(config_dir)?,
                &connection_id,
            ))
        }
        ProductivityCommand::CreateSavedQueryFolder {
            connection_id,
            name,
        } => {
            let path = saved_query_folders_path(config_dir)?;
            let mut folders = saved_query_folders::read_folders_file(&path)?;
            let folder = saved_query_folders::create_folder(
                &mut folders,
                &connection_id,
                &name,
                &Utc::now().to_rfc3339(),
            )?;
            saved_query_folders::write_folders_file(&path, &folders)?;
            json(folder)
        }
        ProductivityCommand::RenameSavedQueryFolder {
            connection_id,
            id,
            name,
        } => {
            let path = saved_query_folders_path(config_dir)?;
            let mut folders = saved_query_folders::read_folders_file(&path)?;
            ensure_folder_owner(&folders, connection_id.as_deref(), &id)?;
            let folder = saved_query_folders::rename_folder(&mut folders, &id, &name)?;
            saved_query_folders::write_folders_file(&path, &folders)?;
            json(folder)
        }
        ProductivityCommand::DeleteSavedQueryFolder { connection_id, id } => {
            let path = saved_query_folders_path(config_dir)?;
            let mut folders = saved_query_folders::read_folders_file(&path)?;
            ensure_folder_owner(&folders, connection_id.as_deref(), &id)?;
            let meta = read_saved_query_meta(config_dir)?;
            saved_query_folders::delete_folder(&mut folders, &meta, &id)?;
            saved_query_folders::write_folders_file(&path, &folders)?;
            Ok(Value::Null)
        }
        ProductivityCommand::MoveSavedQuery {
            connection_id,
            id,
            folder_id,
        } => {
            let mut meta = read_saved_query_meta(config_dir)?;
            find_saved_query(&meta, connection_id.as_deref(), &id)?;
            let folders =
                saved_query_folders::read_folders_file(&saved_query_folders_path(config_dir)?)?;
            saved_query_folders::move_query(&mut meta, &folders, &id, folder_id.as_deref())?;
            write_saved_query_meta(config_dir, &meta)?;
            Ok(Value::Null)
        }
        ProductivityCommand::GetQueryHistory { connection_id } => {
            json(get_query_history(config_dir, &connection_id)?)
        }
        ProductivityCommand::AddQueryHistoryEntry {
            connection_id,
            sql,
            executed_at,
            execution_time_ms,
            status,
            rows_affected,
            error,
            database,
        } => json(add_query_history_entry(
            config_dir,
            &connection_id,
            sql,
            executed_at,
            execution_time_ms,
            status,
            rows_affected,
            error,
            database,
        )?),
        ProductivityCommand::DeleteQueryHistoryEntry { connection_id, id } => {
            delete_query_history_entry(config_dir, &connection_id, &id)?;
            Ok(Value::Null)
        }
        ProductivityCommand::ClearQueryHistory { connection_id } => {
            clear_query_history(config_dir, &connection_id)?;
            Ok(Value::Null)
        }
        ProductivityCommand::GetQueryHistoryInsights { request } => {
            json(get_query_history_insights(config_dir, &request)?)
        }
        ProductivityCommand::GetSchemaNotes { connection_id } => {
            json(super::schema_notes::load(config_dir, &connection_id)?)
        }
        ProductivityCommand::SetSchemaNote {
            connection_id,
            target,
            domain,
            note,
        } => json(super::schema_notes::set_note(
            config_dir,
            &connection_id,
            target,
            domain,
            note,
        )?),
        ProductivityCommand::SetSchemaNotesAiContext {
            connection_id,
            enabled,
        } => json(super::schema_notes::set_ai_context(
            config_dir,
            &connection_id,
            enabled,
        )?),
        ProductivityCommand::ImportSchemaNotes {
            connection_id,
            contents,
        } => json(super::schema_notes::import(
            config_dir,
            &connection_id,
            &contents,
        )?),
        ProductivityCommand::ExportSchemaNotes { connection_id } => {
            json(super::schema_notes::export(config_dir, &connection_id)?)
        }
        ProductivityCommand::GetLocalRelationships { connection_id } => {
            json(super::local_relationships::load(config_dir, &connection_id)?)
        }
        ProductivityCommand::CreateLocalRelationship {
            connection_id,
            relationship,
        } => json(super::local_relationships::create(
            config_dir,
            &connection_id,
            relationship,
        )?),
        ProductivityCommand::UpdateLocalRelationship {
            connection_id,
            id,
            relationship,
        } => json(super::local_relationships::update_item(
            config_dir,
            &connection_id,
            &id,
            relationship,
        )?),
        ProductivityCommand::DeleteLocalRelationship { connection_id, id } => {
            json(super::local_relationships::delete(
                config_dir,
                &connection_id,
                &id,
            )?)
        }
    }
}

pub fn backfill_saved_query_metadata(
    meta_list: &mut [SavedQueryMeta],
    connection_id: &str,
    database: &str,
) -> usize {
    let mut updated = 0;
    for meta in meta_list {
        if meta.connection_id == connection_id && meta.database.is_none() {
            meta.database = Some(database.to_string());
            updated += 1;
        }
    }
    updated
}

pub fn backfill_history_entries(entries: &mut [QueryHistoryEntry], database: &str) -> usize {
    let mut updated = 0;
    for entry in entries {
        if entry.database.is_none() {
            entry.database = Some(database.to_string());
            updated += 1;
        }
    }
    updated
}

pub fn backfill_saved_queries_for_connection(
    config_dir: &Path,
    connection_id: &str,
    database: &str,
) -> Result<usize, String> {
    let _guard = PRODUCTIVITY_STORAGE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let mut meta = read_saved_query_meta(config_dir)?;
    let updated = backfill_saved_query_metadata(&mut meta, connection_id, database);
    if updated > 0 {
        write_saved_query_meta(config_dir, &meta)?;
    }
    Ok(updated)
}

pub fn backfill_query_history_for_connection(
    config_dir: &Path,
    connection_id: &str,
    database: &str,
) -> Result<usize, String> {
    let _guard = PRODUCTIVITY_STORAGE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let mut entries = read_query_history(config_dir, connection_id)?;
    let updated = backfill_history_entries(&mut entries, database);
    if updated > 0 {
        write_query_history(config_dir, connection_id, &entries)?;
    }
    if let Ok(mut executions) = read_query_history_executions(config_dir, connection_id) {
        let mut exec_updated = 0usize;
        for exec in &mut executions {
            if exec.database.is_none() {
                exec.database = Some(database.to_string());
                exec_updated += 1;
            }
        }
        if exec_updated > 0 {
            if let Err(err) = write_query_history_executions(config_dir, connection_id, &executions)
            {
                log::warn!(
                    "Could not update backfilled executions for '{}': {}",
                    connection_id,
                    err
                );
            }
        }
    }
    Ok(updated)
}

pub fn remove_query_history_for_connection(
    config_dir: &Path,
    connection_id: &str,
) -> Result<(), String> {
    let _guard = PRODUCTIVITY_STORAGE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    clear_query_history(config_dir, connection_id)
}

fn get_saved_queries(config_dir: &Path, connection_id: &str) -> Result<Vec<SavedQuery>, String> {
    let meta = read_saved_query_meta(config_dir)?;
    let folders =
        saved_query_folders::read_folders_file_lenient(&saved_query_folders_path(config_dir)?);
    let directory = saved_queries_dir(config_dir)?;
    meta.into_iter()
        .filter(|item| item.connection_id == connection_id)
        .map(|item| {
            validate_storage_filename(&item.filename)?;
            let path = directory.join(&item.filename);
            let sql = if path.exists() {
                fs::read_to_string(path).unwrap_or_default()
            } else {
                String::new()
            };
            let folder_id = saved_query_folders::resolve_folder_id(&item, &folders);
            Ok(SavedQuery {
                id: item.id,
                name: item.name,
                sql,
                connection_id: item.connection_id,
                database: item.database,
                created_at: item.created_at,
                updated_at: item.updated_at,
                folder_id,
            })
        })
        .collect()
}

fn save_query(
    config_dir: &Path,
    connection_id: String,
    name: String,
    sql: String,
    database: Option<String>,
) -> Result<SavedQuery, String> {
    let mut meta = read_saved_query_meta(config_dir)?;
    let directory = saved_queries_dir(config_dir)?;
    let id = Uuid::new_v4().to_string();
    let filename = format!("{id}.sql");
    let path = directory.join(&filename);
    atomic_write(&path, sql.as_bytes())?;

    let now = Utc::now().to_rfc3339();
    meta.push(SavedQueryMeta {
        id: id.clone(),
        name: name.clone(),
        filename,
        connection_id: connection_id.clone(),
        database: database.clone(),
        created_at: Some(now.clone()),
        updated_at: Some(now.clone()),
        folder_id: None,
    });
    if let Err(error) = write_saved_query_meta(config_dir, &meta) {
        let _ = fs::remove_file(path);
        return Err(error);
    }

    Ok(SavedQuery {
        id,
        name,
        sql,
        connection_id,
        database,
        created_at: Some(now.clone()),
        updated_at: Some(now),
        folder_id: None,
    })
}

fn update_saved_query(
    config_dir: &Path,
    connection_id: Option<&str>,
    id: &str,
    name: String,
    sql: String,
    database: Option<String>,
) -> Result<SavedQuery, String> {
    let mut meta = read_saved_query_meta(config_dir)?;
    let index = find_saved_query(&meta, connection_id, id)?;
    validate_storage_filename(&meta[index].filename)?;
    let path = saved_queries_dir(config_dir)?.join(&meta[index].filename);
    // Captured before the save so the content it replaces can become a version.
    let previous = read_previous_sql(&path, &meta[index].id)
        .filter(|previous_sql| *previous_sql != sql)
        .map(|previous_sql| SavedQueryVersion {
            id: Uuid::new_v4().to_string(),
            name: meta[index].name.clone(),
            sql: previous_sql,
            database: meta[index].database.clone(),
            saved_at: meta[index].updated_at.clone(),
        });
    atomic_write(&path, sql.as_bytes())?;

    let now = Utc::now().to_rfc3339();
    meta[index].name = name.clone();
    meta[index].database = database.clone();
    meta[index].updated_at = Some(now.clone());
    write_saved_query_meta(config_dir, &meta)?;
    // History is auxiliary: it is recorded only once the save went through, and
    // a failure to record it never fails the save.
    if let Some(previous) = previous {
        if let Err(error) = record_saved_query_version(config_dir, &meta[index].id, previous) {
            log::warn!(
                "Could not keep the previous version of saved query '{}': {}",
                meta[index].id,
                error
            );
        }
    }
    let folders =
        saved_query_folders::read_folders_file_lenient(&saved_query_folders_path(config_dir)?);

    Ok(SavedQuery {
        id: meta[index].id.clone(),
        name,
        sql,
        connection_id: meta[index].connection_id.clone(),
        database,
        created_at: meta[index].created_at.clone(),
        updated_at: Some(now),
        folder_id: saved_query_folders::resolve_folder_id(&meta[index], &folders),
    })
}

fn delete_saved_query(
    config_dir: &Path,
    connection_id: Option<&str>,
    id: &str,
) -> Result<(), String> {
    let mut meta = read_saved_query_meta(config_dir)?;
    let index = find_saved_query(&meta, connection_id, id)?;
    let removed = meta.remove(index);
    validate_storage_filename(&removed.filename)?;
    write_saved_query_meta(config_dir, &meta)?;
    let path = saved_queries_dir(config_dir)?.join(removed.filename);
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    if let Ok(versions_path) = saved_query_versions_path(config_dir, &removed.id) {
        if versions_path.exists() {
            let _ = fs::remove_file(versions_path);
        }
    }
    Ok(())
}

/// The query's current SQL, or `None` when there is none to keep. A file that
/// exists but cannot be read is logged, since its content then gets no version.
fn read_previous_sql(path: &Path, query_id: &str) -> Option<String> {
    if !path.exists() {
        return None;
    }
    match fs::read_to_string(path) {
        Ok(sql) => Some(sql),
        Err(error) => {
            log::warn!(
                "Could not read saved query '{}' to keep its previous version: {}",
                query_id,
                error
            );
            None
        }
    }
}

fn record_saved_query_version(
    config_dir: &Path,
    query_id: &str,
    version: SavedQueryVersion,
) -> Result<(), String> {
    let mut versions = read_saved_query_versions(config_dir, query_id)?;
    push_saved_query_version(&mut versions, version, MAX_SAVED_QUERY_VERSIONS);
    write_saved_query_versions(config_dir, query_id, &versions)
}

/// Newest first.
fn get_saved_query_versions(
    config_dir: &Path,
    connection_id: Option<&str>,
    id: &str,
) -> Result<Vec<SavedQueryVersion>, String> {
    let meta = read_saved_query_meta(config_dir)?;
    let index = find_saved_query(&meta, connection_id, id)?;
    read_saved_query_versions(config_dir, &meta[index].id)
}

/// Saves the version's SQL as the query's content. The content it replaces
/// becomes a new version, so a restore can itself be undone.
fn restore_saved_query_version(
    config_dir: &Path,
    connection_id: Option<&str>,
    id: &str,
    version_id: &str,
) -> Result<SavedQuery, String> {
    let meta = read_saved_query_meta(config_dir)?;
    let index = find_saved_query(&meta, connection_id, id)?;
    let current = &meta[index];
    let version = read_saved_query_versions(config_dir, &current.id)?
        .into_iter()
        .find(|version| version.id == version_id)
        .ok_or_else(|| "Version not found".to_string())?;
    update_saved_query(
        config_dir,
        connection_id,
        id,
        current.name.clone(),
        version.sql,
        current.database.clone(),
    )
}

/// Puts `version` first and drops the oldest ones beyond `max_versions`.
pub fn push_saved_query_version(
    versions: &mut Vec<SavedQueryVersion>,
    version: SavedQueryVersion,
    max_versions: usize,
) {
    versions.insert(0, version);
    versions.truncate(max_versions);
}

/// Web sessions name the connection they act on; a folder of another
/// connection is reported as missing rather than touched.
fn ensure_folder_owner(
    folders: &[SavedQueryFolder],
    connection_id: Option<&str>,
    id: &str,
) -> Result<(), String> {
    let Some(expected) = connection_id else {
        return Ok(());
    };
    if folders
        .iter()
        .any(|folder| folder.id == id && folder.connection_id == expected)
    {
        Ok(())
    } else {
        Err("Folder not found".to_string())
    }
}

fn find_saved_query(
    meta: &[SavedQueryMeta],
    connection_id: Option<&str>,
    id: &str,
) -> Result<usize, String> {
    meta.iter()
        .position(|item| {
            item.id == id
                && connection_id
                    .map(|expected| item.connection_id == expected)
                    .unwrap_or(true)
        })
        .ok_or_else(|| "Query not found".to_string())
}

fn get_query_history(
    config_dir: &Path,
    connection_id: &str,
) -> Result<QueryHistoryResponse, String> {
    let (entries, backup) = read_query_history_with_recovery(config_dir, connection_id)?;
    Ok(QueryHistoryResponse {
        entries,
        recovered_backup_path: backup.map(|path| path.to_string_lossy().into_owned()),
    })
}

fn get_query_history_insights(
    config_dir: &Path,
    request: &QueryHistoryInsightsRequest,
) -> Result<QueryHistoryInsightsResponse, String> {
    let max_stored = load_history_limit(config_dir).min(MAX_INSIGHTS_EXECUTIONS);
    let entries =
        read_query_history_executions_for_insights(config_dir, &request.connection_id, max_stored)?;
    compute_query_history_insights(&entries, max_stored, request)
}

#[allow(clippy::too_many_arguments)]
fn add_query_history_entry(
    config_dir: &Path,
    connection_id: &str,
    sql: String,
    executed_at: String,
    execution_time_ms: Option<f64>,
    status: String,
    rows_affected: Option<i64>,
    error: Option<String>,
    database: Option<String>,
) -> Result<QueryHistoryEntry, String> {
    let mut entries = read_query_history(config_dir, connection_id)?;
    let max_entries = load_history_limit(config_dir);
    let max_executions = max_entries.min(MAX_INSIGHTS_EXECUTIONS);

    if let Some(first) = entries.first_mut() {
        if first.sql == sql && first.database == database {
            first.executed_at = executed_at;
            first.execution_time_ms = execution_time_ms;
            first.status = status;
            first.rows_affected = rows_affected;
            first.error = error;
            let updated = first.clone();
            write_query_history(config_dir, connection_id, &entries)?;
            if let Err(err) = append_query_history_execution(
                config_dir,
                connection_id,
                QueryHistoryExecutionRecord {
                    id: Uuid::new_v4().to_string(),
                    entry_id: Some(updated.id.clone()),
                    sql: updated.sql.clone(),
                    executed_at: updated.executed_at.clone(),
                    execution_time_ms: updated.execution_time_ms,
                    status: updated.status.clone(),
                    rows_affected: updated.rows_affected,
                    error: updated.error.clone(),
                    database: updated.database.clone(),
                },
                max_executions,
            ) {
                log::warn!(
                    "Could not record duplicate query history execution for '{}': {}",
                    connection_id,
                    err
                );
            }
            return Ok(updated);
        }
    }

    let entry = QueryHistoryEntry {
        id: Uuid::new_v4().to_string(),
        sql,
        executed_at,
        execution_time_ms,
        status,
        rows_affected,
        error,
        database,
    };
    entries.insert(0, entry.clone());
    entries.truncate(max_entries);
    write_query_history(config_dir, connection_id, &entries)?;
    if let Err(err) = append_query_history_execution(
        config_dir,
        connection_id,
        QueryHistoryExecutionRecord {
            id: entry.id.clone(),
            entry_id: Some(entry.id.clone()),
            sql: entry.sql.clone(),
            executed_at: entry.executed_at.clone(),
            execution_time_ms: entry.execution_time_ms,
            status: entry.status.clone(),
            rows_affected: entry.rows_affected,
            error: entry.error.clone(),
            database: entry.database.clone(),
        },
        max_executions,
    ) {
        log::warn!(
            "Could not record query history execution for '{}': {}",
            connection_id,
            err
        );
    }
    Ok(entry)
}

fn delete_query_history_entry(
    config_dir: &Path,
    connection_id: &str,
    id: &str,
) -> Result<(), String> {
    let mut entries = read_query_history(config_dir, connection_id)?;
    let original_len = entries.len();
    entries.retain(|entry| entry.id != id);
    let mut removed_execution = false;
    if let Ok(mut executions) = read_query_history_executions(config_dir, connection_id) {
        let exec_len = executions.len();
        executions.retain(|exec| exec.id != id && exec.entry_id.as_deref() != Some(id));
        if executions.len() != exec_len {
            removed_execution = true;
            if let Err(err) = write_query_history_executions(config_dir, connection_id, &executions)
            {
                log::warn!(
                    "Could not prune deleted executions for '{}': {}",
                    connection_id,
                    err
                );
            }
        }
    }
    if entries.len() == original_len && !removed_execution {
        return Err("History entry not found".to_string());
    }
    if entries.len() != original_len {
        write_query_history(config_dir, connection_id, &entries)?;
    }
    Ok(())
}

fn clear_query_history(config_dir: &Path, connection_id: &str) -> Result<(), String> {
    let path = query_history_path(config_dir, connection_id)?;
    if path.exists() {
        fs::remove_file(path).map_err(|error| error.to_string())?;
    }
    let exec_path = query_history_executions_path(config_dir, connection_id)?;
    if exec_path.exists() {
        fs::remove_file(exec_path).map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn read_saved_query_meta(config_dir: &Path) -> Result<Vec<SavedQueryMeta>, String> {
    let path = saved_query_meta_path(config_dir)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let content = fs::read_to_string(path).map_err(|error| error.to_string())?;
    serde_json::from_str(&content).map_err(|error| error.to_string())
}

fn write_saved_query_meta(config_dir: &Path, meta: &[SavedQueryMeta]) -> Result<(), String> {
    let path = saved_query_meta_path(config_dir)?;
    let content = serde_json::to_vec_pretty(meta).map_err(|error| error.to_string())?;
    atomic_write(&path, &content)
}

fn read_saved_query_versions(
    config_dir: &Path,
    query_id: &str,
) -> Result<Vec<SavedQueryVersion>, String> {
    let path = saved_query_versions_path(config_dir, query_id)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let content = fs::read_to_string(&path).map_err(|error| error.to_string())?;
    match serde_json::from_str(&content) {
        Ok(versions) => Ok(versions),
        Err(parse_error) => {
            let backup = backup_corrupt_file(&path)?;
            log::warn!(
                "Version history of saved query '{}' was corrupt ({}); moved to {}",
                query_id,
                parse_error,
                backup.display()
            );
            Ok(Vec::new())
        }
    }
}

fn write_saved_query_versions(
    config_dir: &Path,
    query_id: &str,
    versions: &[SavedQueryVersion],
) -> Result<(), String> {
    let path = saved_query_versions_path(config_dir, query_id)?;
    let content = serde_json::to_vec_pretty(versions).map_err(|error| error.to_string())?;
    atomic_write(&path, &content)
}

fn read_query_history(
    config_dir: &Path,
    connection_id: &str,
) -> Result<Vec<QueryHistoryEntry>, String> {
    read_query_history_with_recovery(config_dir, connection_id).map(|(entries, _)| entries)
}

fn read_query_history_with_recovery(
    config_dir: &Path,
    connection_id: &str,
) -> Result<(Vec<QueryHistoryEntry>, Option<PathBuf>), String> {
    let path = query_history_path(config_dir, connection_id)?;
    if !path.exists() {
        return Ok((Vec::new(), None));
    }
    let content = fs::read_to_string(&path).map_err(|error| error.to_string())?;
    match serde_json::from_str(&content) {
        Ok(entries) => Ok((entries, None)),
        Err(parse_error) => {
            let backup = backup_corrupt_file(&path).map_err(|error| {
                format!(
                    "Query history JSON parse failed and backup also failed: {error} (parse error: {parse_error})"
                )
            })?;
            log::warn!(
                "Query history file for connection '{}' was corrupt ({}); moved to {}",
                connection_id,
                parse_error,
                backup.display()
            );
            Ok((Vec::new(), Some(backup)))
        }
    }
}

fn write_query_history(
    config_dir: &Path,
    connection_id: &str,
    entries: &[QueryHistoryEntry],
) -> Result<(), String> {
    let path = query_history_path(config_dir, connection_id)?;
    let content = serde_json::to_vec_pretty(entries).map_err(|error| error.to_string())?;
    atomic_write(&path, &content)
}

fn read_query_history_executions(
    config_dir: &Path,
    connection_id: &str,
) -> Result<Vec<QueryHistoryExecutionRecord>, String> {
    let path = query_history_executions_path(config_dir, connection_id)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let content = fs::read_to_string(&path).map_err(|error| error.to_string())?;
    match serde_json::from_str(&content) {
        Ok(records) => Ok(records),
        Err(parse_error) => {
            let backup = backup_corrupt_file(&path)?;
            log::warn!(
                "Query history executions file for connection '{}' was corrupt ({}); moved to {}",
                connection_id,
                parse_error,
                backup.display()
            );
            Ok(Vec::new())
        }
    }
}

fn write_query_history_executions(
    config_dir: &Path,
    connection_id: &str,
    records: &[QueryHistoryExecutionRecord],
) -> Result<(), String> {
    let path = query_history_executions_path(config_dir, connection_id)?;
    let content = serde_json::to_vec_pretty(records).map_err(|error| error.to_string())?;
    atomic_write(&path, &content)
}

fn append_query_history_execution(
    config_dir: &Path,
    connection_id: &str,
    record: QueryHistoryExecutionRecord,
    max_records: usize,
) -> Result<(), String> {
    if max_records == 0 {
        return Ok(());
    }
    let mut records = read_query_history_executions(config_dir, connection_id)?;
    records.insert(0, record);
    records.truncate(max_records);
    write_query_history_executions(config_dir, connection_id, &records)
}

fn read_query_history_executions_for_insights(
    config_dir: &Path,
    connection_id: &str,
    max_records: usize,
) -> Result<Vec<QueryHistoryEntry>, String> {
    let executions = read_query_history_executions(config_dir, connection_id)?;
    let entries = read_query_history(config_dir, connection_id)?;
    let mut merged: Vec<QueryHistoryEntry> = executions
        .iter()
        .map(QueryHistoryExecutionRecord::to_history_entry)
        .collect();
    for entry in entries {
        let already_covered = executions
            .iter()
            .any(|exec| exec.id == entry.id || exec.entry_id.as_deref() == Some(entry.id.as_str()));
        if !already_covered {
            merged.push(entry);
        }
    }
    merged.sort_by(|a, b| b.executed_at.cmp(&a.executed_at));
    merged.truncate(max_records);
    Ok(merged)
}

fn saved_queries_dir(config_dir: &Path) -> Result<PathBuf, String> {
    let path = config_dir.join(SAVED_QUERIES_DIR);
    fs::create_dir_all(&path).map_err(|error| error.to_string())?;
    Ok(path)
}

fn saved_query_folders_path(config_dir: &Path) -> Result<PathBuf, String> {
    Ok(saved_queries_dir(config_dir)?.join(SAVED_QUERY_FOLDERS_FILE))
}

fn saved_query_meta_path(config_dir: &Path) -> Result<PathBuf, String> {
    Ok(saved_queries_dir(config_dir)?.join(SAVED_QUERIES_META_FILE))
}

fn saved_query_versions_path(config_dir: &Path, query_id: &str) -> Result<PathBuf, String> {
    validate_storage_key(query_id).map_err(|_| "Invalid saved query identifier".to_string())?;
    Ok(saved_queries_dir(config_dir)?
        .join(SAVED_QUERY_VERSIONS_DIR)
        .join(format!("{query_id}.json")))
}

fn query_history_path(config_dir: &Path, connection_id: &str) -> Result<PathBuf, String> {
    validate_storage_key(connection_id)?;
    let directory = config_dir.join(QUERY_HISTORY_DIR);
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    Ok(directory.join(format!("{connection_id}.json")))
}

fn query_history_executions_path(
    config_dir: &Path,
    connection_id: &str,
) -> Result<PathBuf, String> {
    validate_storage_key(connection_id)?;
    let directory = config_dir.join(QUERY_HISTORY_DIR);
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    Ok(directory.join(format!("{connection_id}.executions.json")))
}

pub(crate) fn validate_storage_key(value: &str) -> Result<(), String> {
    let mut components = Path::new(value).components();
    let is_single_normal =
        matches!(components.next(), Some(Component::Normal(_))) && components.next().is_none();
    if value.is_empty()
        || value == "."
        || value == ".."
        || value.contains('/')
        || value.contains('\\')
        || !is_single_normal
    {
        return Err("Invalid connection identifier".to_string());
    }
    Ok(())
}

fn validate_storage_filename(value: &str) -> Result<(), String> {
    validate_storage_key(value).map_err(|_| "Invalid saved query filename".to_string())
}

fn load_history_limit(config_dir: &Path) -> usize {
    let config = fs::read_to_string(config_dir.join("config.json"))
        .ok()
        .and_then(|content| serde_json::from_str::<AppConfig>(&content).ok())
        .unwrap_or_default();
    config
        .query_history_max_entries
        .unwrap_or(DEFAULT_MAX_HISTORY_ENTRIES) as usize
}

pub(crate) fn backup_corrupt_file(path: &Path) -> Result<PathBuf, String> {
    let timestamp = Utc::now().format("%Y-%m-%dT%H-%M-%S%3f");
    let base = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("history.json");
    let mut backup = path.with_file_name(format!("{base}.corrupt-{timestamp}"));
    if backup.exists() {
        backup = path.with_file_name(format!(
            "{base}.corrupt-{timestamp}-{}",
            Uuid::new_v4().simple()
        ));
    }
    fs::rename(path, &backup).map_err(|error| error.to_string())?;
    Ok(backup)
}

pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let directory = path
        .parent()
        .ok_or_else(|| "storage path has no parent".to_string())?;
    fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("data.json");
    let temporary = directory.join(format!(".{file_name}.tmp.{}", Uuid::new_v4().simple()));
    if let Err(error) = fs::write(&temporary, bytes) {
        let _ = fs::remove_file(&temporary);
        return Err(error.to_string());
    }
    if let Err(error) = fs::rename(&temporary, path) {
        let _ = fs::remove_file(&temporary);
        return Err(error.to_string());
    }
    Ok(())
}

fn json<T: Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}
