//! Recovery files for undoing a committed MCP write (issue #1845).
//!
//! The rows a write changed are kept in one local file per audit event, next
//! to the activity log but never inside it, so exports cannot include them.
//!
//! They stay in the default configuration folder when the user moved the data
//! folder, which can be synced to a cloud. The functions here take the folder
//! of the activity log and find the other one themselves.
//!
//! Layout:
//!   - `ai_undo/<event id>.json`: the write can be undone
//!   - `ai_undo/<event id>.claimed`: an undo runs, or ended without a clear result
//!   - `ai_undo/<event id>.undone`: empty, the write was undone
//!
//! The states change by rename, which only one caller can win, so two windows
//! or processes cannot undo the same write.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::ai_activity::AiActivityEvent;
use crate::models::ConnectionParams;
use crate::persistence::write_private_file;

pub const UNDO_DIR: &str = "ai_undo";
/// All recovery files together. The oldest ones go first.
const MAX_TOTAL_BYTES: u64 = 200 * 1024 * 1024;
const FILE_VERSION: u32 = 1;
/// A file no entry of the log refers to is removed once it is this old. A
/// newer one can belong to an entry that is about to be written.
const ORPHAN_AGE: Duration = Duration::from_secs(60 * 60);

const AVAILABLE: &str = "json";
const CLAIMED: &str = "claimed";
const UNDONE: &str = "undone";
const PARTIAL: &str = "partial";

/// Why a write cannot be undone. Stored by name in the activity log.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NoUndo {
    Disabled,
    UnsupportedDriver,
    Ddl,
    UnsupportedStatement,
    MultipleStatements,
    UnsupportedTable,
    NoPrimaryKey,
    KeyChanged,
    Triggers,
    Rules,
    Cascade,
    RowSecurity,
    UnsupportedColumnType,
    SessionSettings,
    TooLarge,
    NoRows,
    MoreRowsChanged,
    SystemColumn,
    UnknownColumn,
    DeferrableUnique,
    UniqueMoved,
    CaptureFailed,
    /// The states below are found when the log is read or an undo starts.
    Undone,
    UndoInterrupted,
    Expired,
    ConnectionChanged,
    TableChanged,
}

impl NoUndo {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Disabled => "disabled",
            Self::UnsupportedDriver => "unsupportedDriver",
            Self::Ddl => "ddl",
            Self::UnsupportedStatement => "unsupportedStatement",
            Self::MultipleStatements => "multipleStatements",
            Self::UnsupportedTable => "unsupportedTable",
            Self::NoPrimaryKey => "noPrimaryKey",
            Self::KeyChanged => "keyChanged",
            Self::Triggers => "triggers",
            Self::Rules => "rules",
            Self::Cascade => "cascade",
            Self::RowSecurity => "rowSecurity",
            Self::UnsupportedColumnType => "unsupportedColumnType",
            Self::SessionSettings => "sessionSettings",
            Self::TooLarge => "tooLarge",
            Self::NoRows => "noRows",
            Self::MoreRowsChanged => "moreRowsChanged",
            Self::SystemColumn => "systemColumn",
            Self::UnknownColumn => "unknownColumn",
            Self::DeferrableUnique => "deferrableUnique",
            Self::UniqueMoved => "uniqueMoved",
            Self::CaptureFailed => "captureFailed",
            Self::Undone => "undone",
            Self::UndoInterrupted => "undoInterrupted",
            Self::Expired => "expired",
            Self::ConnectionChanged => "connectionChanged",
            Self::TableChanged => "tableChanged",
        }
    }
}

/// What an audit entry says about undoing its write. The reason is text, so
/// an entry with a reason from a newer build stays readable.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoInfo {
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl UndoInfo {
    pub fn available() -> Self {
        Self {
            available: true,
            reason: None,
        }
    }

    pub fn unavailable(reason: NoUndo) -> Self {
        Self {
            available: false,
            reason: Some(reason.as_str().to_string()),
        }
    }
}

/// The values of one row as PostgreSQL text, in the order of
/// [`Table::columns`]. `None` is NULL.
pub type Row = Vec<Option<String>>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Column {
    pub name: String,
    pub type_schema: String,
    pub type_name: String,
    pub type_modifier: i32,
    pub generated: bool,
    /// Position in the primary key.
    pub key: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Table {
    pub oid: u32,
    /// The database the connection was in.
    pub database: String,
    pub schema: String,
    pub name: String,
    pub columns: Vec<Column>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Change {
    /// The assigned columns, and the rows as the write left them.
    Update {
        assigned: Vec<String>,
        after: Vec<Row>,
    },
    Delete,
}

/// The rows a committed write changed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Captured {
    pub table: Table,
    /// Session settings the values were read with; the undo reads and writes
    /// them with the same ones.
    pub settings: BTreeMap<String, String>,
    pub change: Change,
    pub before: Vec<Row>,
}

/// The server a connection points at, to notice a connection that was edited
/// after the write.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Server {
    pub driver: String,
    pub host: Option<String>,
    pub port: Option<u16>,
    /// Digest of the way there: a tunnelled connection says `localhost`
    /// whatever is behind the tunnel.
    pub route: String,
}

impl Server {
    /// `saved` are the settings as saved. `resolved` are the ones the driver
    /// gets, which hold the current host of a shared SSH or Kubernetes profile.
    pub fn of(saved: &ConnectionParams, resolved: &ConnectionParams) -> Self {
        Self {
            driver: saved.driver.clone(),
            host: saved.host.clone(),
            port: saved.port,
            route: route(saved, resolved),
        }
    }
}

/// Holds addresses only, so a new password or key keeps the undo available.
fn route(saved: &ConnectionParams, resolved: &ConnectionParams) -> String {
    let ssh = crate::application::tunnels::uses_ssh_login(saved).then(|| {
        let hops: Vec<_> = resolved
            .ssh_jump_chain
            .iter()
            .map(|hop| (&hop.host, hop.port))
            .collect();
        json!([resolved.ssh_host, resolved.ssh_port, hops])
    });
    let k8s = saved.k8s_enabled.unwrap_or(false).then(|| {
        json!([
            resolved.k8s_context,
            resolved.k8s_namespace,
            resolved.k8s_resource_type,
            resolved.k8s_resource_name,
            resolved.k8s_port,
            resolved.k8s_kubeconfig_path,
        ])
    });
    let ssm = saved
        .ssm_enabled
        .unwrap_or(false)
        .then(|| json!([saved.ssm_target, saved.ssm_profile, saved.ssm_region]));
    let docker = json!([
        saved.docker_container,
        saved.docker_compose_project,
        saved.docker_compose_service,
        saved.docker_network,
    ]);
    let uri = resolved.connection_uri.as_deref().map(uri_address);
    let parts = json!([ssh, k8s, ssm, docker, saved.unix_socket_path(), uri]);
    format!("{:x}", Sha256::digest(parts.to_string().as_bytes()))
}

/// The hosts of a connection URI, without its login, path and options.
fn uri_address(uri: &str) -> &str {
    let rest = uri.split_once("://").map_or(uri, |(_, rest)| rest);
    let authority = rest.split(['/', '?']).next().unwrap_or(rest);
    authority.rsplit('@').next().unwrap_or(authority)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Recovery {
    pub version: u32,
    pub connection_id: String,
    pub server: Server,
    pub captured: Captured,
}

impl Recovery {
    pub fn new(connection_id: String, server: Server, captured: Captured) -> Self {
        Self {
            version: FILE_VERSION,
            connection_id,
            server,
            captured,
        }
    }
}

fn folder(log_dir: &Path) -> PathBuf {
    crate::storage_location::local_dir_for(log_dir).join(UNDO_DIR)
}

/// The path of an event's file. Event ids reach this from the UI, so only a
/// UUID becomes part of a path.
fn path_in(dir: &Path, event_id: &str, state: &str) -> Option<PathBuf> {
    let id = uuid::Uuid::parse_str(event_id).ok()?;
    Some(folder(dir).join(format!("{id}.{state}")))
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn save_in(dir: &Path, event_id: &str, recovery: &Recovery) -> Result<(), String> {
    save_capped_in(dir, event_id, recovery, MAX_TOTAL_BYTES)
}

fn save_capped_in(
    dir: &Path,
    event_id: &str,
    recovery: &Recovery,
    max_total: u64,
) -> Result<(), String> {
    let path = path_in(dir, event_id, AVAILABLE).ok_or("Invalid event id")?;
    let content = serde_json::to_vec(recovery).map_err(|e| e.to_string())?;
    let undo_dir = folder(dir);
    ensure_private_dir(&undo_dir)?;
    make_room(&undo_dir, content.len() as u64, max_total)?;
    // Written under another name first: a half-written file is never offered.
    let partial = path.with_extension(PARTIAL);
    write_private_file(&partial, content)
        .and_then(|()| fs::rename(&partial, &path).map_err(|e| e.to_string()))
        .inspect_err(|_| {
            let _ = fs::remove_file(&partial);
        })
}

fn make_room(undo_dir: &Path, needed: u64, max_total: u64) -> Result<(), String> {
    if needed > max_total {
        return Err("The recovery data is too large".to_string());
    }
    let mut files: Vec<(SystemTime, u64, PathBuf)> = fs::read_dir(undo_dir)
        .map_err(|e| e.to_string())?
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let metadata = entry.metadata().ok()?;
            // Left behind by a process that ended while it wrote the file.
            if entry
                .path()
                .extension()
                .is_some_and(|state| state == PARTIAL)
                && is_old(&metadata)
            {
                let _ = fs::remove_file(entry.path());
                return None;
            }
            Some((metadata.modified().ok()?, metadata.len(), entry.path()))
        })
        .collect();
    files.sort();
    let mut total: u64 = files.iter().map(|(_, size, _)| size).sum();
    for (_, size, path) in files {
        if total + needed <= max_total {
            break;
        }
        // An undo in progress still needs its file, and a marker is empty.
        if path.extension().is_some_and(|state| state == AVAILABLE) {
            fs::remove_file(&path).map_err(|e| e.to_string())?;
            total -= size;
        }
    }
    if total + needed > max_total {
        return Err("The recovery folder is full".to_string());
    }
    Ok(())
}

/// Why the write of an event cannot be undone now; `None` when it can.
pub fn blocked_in(dir: &Path, event_id: &str) -> Option<NoUndo> {
    let exists = |state| path_in(dir, event_id, state).is_some_and(|path| path.exists());
    if exists(UNDONE) {
        Some(NoUndo::Undone)
    } else if exists(CLAIMED) {
        Some(NoUndo::UndoInterrupted)
    } else if exists(AVAILABLE) {
        None
    } else {
        Some(NoUndo::Expired)
    }
}

/// Brings the undo state of logged entries up to date with their files.
pub fn refresh_in(dir: &Path, events: &mut [AiActivityEvent]) {
    for event in events {
        if event.undo.as_ref().is_some_and(|undo| undo.available) {
            if let Some(reason) = blocked_in(dir, &event.id) {
                event.undo = Some(UndoInfo::unavailable(reason));
            }
        }
    }
}

fn load(path: &Path) -> Result<Recovery, String> {
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    let recovery: Recovery = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    if recovery.version != FILE_VERSION {
        return Err("The recovery data was written by another version of Tabularis".to_string());
    }
    Ok(recovery)
}

/// Reads the recovery data without claiming it.
pub fn read_in(dir: &Path, event_id: &str) -> Result<Recovery, String> {
    load(&path_in(dir, event_id, AVAILABLE).ok_or("Invalid event id")?)
}

/// Takes the event's data for one undo. `Err` holds the state another caller
/// left it in.
pub fn claim_in(dir: &Path, event_id: &str) -> Result<(), NoUndo> {
    let rename = || {
        let from = path_in(dir, event_id, AVAILABLE)?;
        let to = path_in(dir, event_id, CLAIMED)?;
        fs::rename(from, to).ok()
    };
    rename().ok_or_else(|| blocked_in(dir, event_id).unwrap_or(NoUndo::Expired))
}

/// Offers the undo again after one that certainly changed nothing.
pub fn release_in(dir: &Path, event_id: &str) -> Result<(), String> {
    let from = path_in(dir, event_id, CLAIMED).ok_or("Invalid event id")?;
    let to = path_in(dir, event_id, AVAILABLE).ok_or("Invalid event id")?;
    fs::rename(from, to).map_err(|e| e.to_string())
}

/// Marks the write as undone and drops the saved rows.
pub fn finish_in(dir: &Path, event_id: &str) -> Result<(), String> {
    let from = path_in(dir, event_id, CLAIMED).ok_or("Invalid event id")?;
    let to = path_in(dir, event_id, UNDONE).ok_or("Invalid event id")?;
    fs::rename(from, &to).map_err(|e| e.to_string())?;
    write_private_file(&to, "")
}

/// Removes the files of events that left the log.
pub fn remove_in(dir: &Path, event_id: &str) {
    for state in [AVAILABLE, CLAIMED, UNDONE, PARTIAL] {
        if let Some(path) = path_in(dir, event_id, state) {
            let _ = fs::remove_file(path);
        }
    }
}

fn is_old(metadata: &fs::Metadata) -> bool {
    metadata.modified().is_ok_and(|modified| {
        SystemTime::now()
            .duration_since(modified)
            .is_ok_and(|age| age > ORPHAN_AGE)
    })
}

/// Removes old files that belong to none of `known` events.
pub fn remove_orphans_in(dir: &Path, known: &std::collections::HashSet<String>) {
    let Ok(entries) = fs::read_dir(folder(dir)) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let logged = path
            .file_stem()
            .is_some_and(|stem| known.contains(stem.to_string_lossy().as_ref()));
        let old = entry.metadata().is_ok_and(|metadata| is_old(&metadata));
        if !logged && old {
            let _ = fs::remove_file(path);
        }
    }
}

pub fn clear_in(dir: &Path) -> Result<(), String> {
    match fs::remove_dir_all(folder(dir)) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.to_string()),
        _ => Ok(()),
    }
}

#[cfg(test)]
#[path = "ai_undo_tests.rs"]
pub(crate) mod tests;
