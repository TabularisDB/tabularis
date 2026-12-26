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
use std::io::{Read as _, Seek as _, Write as _};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::ai_activity::AiActivityEvent;
use crate::models::ConnectionParams;
use crate::persistence::write_private_file;

pub const UNDO_DIR: &str = "ai_undo";
const HISTORY_FILENAME: &str = "ai_activity.id";
const LOCK_FILENAME: &str = "lock";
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
            saved.k8s_ssh_mode,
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

/// Where a connection URI leads: its hosts and the options that can change
/// them, without its login, path and other options.
fn uri_address(uri: &str) -> String {
    let rest = uri.split_once("://").map_or(uri, |(_, rest)| rest);
    let authority = rest.split(['/', '?']).next().unwrap_or(rest);
    let mut address = authority
        .rsplit('@')
        .next()
        .unwrap_or(authority)
        .to_string();
    let options = rest.split_once('?').map_or("", |(_, options)| options);
    for option in options.split('&') {
        let name = option.split('=').next().unwrap_or(option);
        if ["host", "hostaddr", "port", "service"].contains(&name) {
            address.push('&');
            address.push_str(option);
        }
    }
    address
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

/// Each activity history has its own folder, so clearing or rotating one can't
/// remove the rows of another, although all of them stay on this computer.
fn folder(log_dir: &Path) -> Result<PathBuf, String> {
    Ok(crate::storage_location::local_dir_for(log_dir)
        .join(UNDO_DIR)
        .join(history_id(log_dir)?))
}

/// Kept beside the log, so that it moves with it. No other folder stands in
/// when it can't be read: rows saved there would be lost once it can.
fn history_id(log_dir: &Path) -> Result<String, String> {
    fs::create_dir_all(log_dir)
        .and_then(|()| stored_history_id(&log_dir.join(HISTORY_FILENAME)))
        .map_err(|error| format!("Could not read the activity history id: {error}"))
}

/// Reads the id, or writes one, under a lock: nobody sees a half-written one.
fn stored_history_id(marker: &Path) -> std::io::Result<String> {
    // Reading an id that is already there needs no write access.
    match fs::File::open(marker) {
        Ok(mut file) => {
            fs2::FileExt::lock_shared(&file)?;
            if let Some(id) = read_history_id(&mut file)? {
                return Ok(id);
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let mut file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(marker)?;
    fs2::FileExt::lock_exclusive(&file)?;
    // Another caller may have written it in the meantime.
    if let Some(id) = read_history_id(&mut file)? {
        return Ok(id);
    }
    let id = uuid::Uuid::new_v4().to_string();
    file.set_len(0)?;
    file.rewind()?;
    file.write_all(id.as_bytes())?;
    Ok(id)
}

fn read_history_id(file: &mut fs::File) -> std::io::Result<Option<String>> {
    let mut stored = Vec::new();
    file.read_to_end(&mut stored)?;
    let id = uuid::Uuid::parse_str(String::from_utf8_lossy(&stored).trim());
    Ok(id.ok().map(|id| id.to_string()))
}

/// The path of an event's file. Event ids reach this from the UI, so only a
/// UUID becomes part of a path.
fn path_in(folder: &Path, event_id: &str, state: &str) -> Option<PathBuf> {
    let id = uuid::Uuid::parse_str(event_id).ok()?;
    Some(folder.join(format!("{id}.{state}")))
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    #[cfg(windows)]
    restrict_to_owner(dir)?;
    Ok(())
}

/// Replaces the inherited access rules of `dir` with one for its owner. The
/// files written into it take that rule over.
#[cfg(windows)]
fn restrict_to_owner(dir: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let system = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    let icacls = Path::new(&system).join("System32\\icacls.exe");
    // The reset drops rules set on the folder itself, which would otherwise stay.
    // `S-1-3-4` is "owner rights".
    let steps: [&[&str]; 2] = [
        &["/reset", "/q"],
        &["/inheritance:r", "/grant:r", "*S-1-3-4:(OI)(CI)F", "/q"],
    ];
    for args in steps {
        let status = std::process::Command::new(&icacls)
            .arg(dir)
            .args(args)
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map_err(|e| e.to_string())?;
        if !status.success() {
            return Err("The recovery folder could not be restricted to its owner".to_string());
        }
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
    let undo_dir = folder(dir)?;
    let path = path_in(&undo_dir, event_id, AVAILABLE).ok_or("Invalid event id")?;
    let content = serde_json::to_vec(recovery).map_err(|e| e.to_string())?;
    fs::create_dir_all(&undo_dir).map_err(|e| e.to_string())?;
    // Held until the file is in place, or two saves could both take the last room,
    // or one could write while the other is still changing the folder's access.
    let _lock = lock_folder(&undo_dir)?;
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

/// Held until the returned file is dropped.
fn lock_folder(undo_dir: &Path) -> Result<fs::File, String> {
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        // Windows can't lock a file that is only open for appending.
        .write(true)
        .open(undo_dir.join(LOCK_FILENAME))
        .map_err(|e| e.to_string())?;
    fs2::FileExt::lock_exclusive(&lock).map_err(|e| e.to_string())?;
    Ok(lock)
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
    // An unreadable history id blocks nothing here: reading the rows reports it.
    let folder = folder(dir).ok()?;
    let exists = |state| path_in(&folder, event_id, state).is_some_and(|path| path.exists());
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
    load(&path_in(&folder(dir)?, event_id, AVAILABLE).ok_or("Invalid event id")?)
}

/// Takes the event's data for one undo. `Err` holds the state another caller
/// left it in.
pub fn claim_in(dir: &Path, event_id: &str) -> Result<(), NoUndo> {
    let rename = || {
        // Windows lets several renames of one file succeed at the same time.
        let folder = folder(dir).ok()?;
        let _lock = lock_folder(&folder).ok()?;
        let from = path_in(&folder, event_id, AVAILABLE)?;
        let to = path_in(&folder, event_id, CLAIMED)?;
        fs::rename(from, to).ok()
    };
    rename().ok_or_else(|| blocked_in(dir, event_id).unwrap_or(NoUndo::Expired))
}

/// Offers the undo again after one that certainly changed nothing.
pub fn release_in(dir: &Path, event_id: &str) -> Result<(), String> {
    let folder = folder(dir)?;
    let from = path_in(&folder, event_id, CLAIMED).ok_or("Invalid event id")?;
    let to = path_in(&folder, event_id, AVAILABLE).ok_or("Invalid event id")?;
    fs::rename(from, to).map_err(|e| e.to_string())
}

/// Marks the write as undone and drops the saved rows.
pub fn finish_in(dir: &Path, event_id: &str) -> Result<(), String> {
    let folder = folder(dir)?;
    let from = path_in(&folder, event_id, CLAIMED).ok_or("Invalid event id")?;
    let to = path_in(&folder, event_id, UNDONE).ok_or("Invalid event id")?;
    fs::rename(from, &to).map_err(|e| e.to_string())?;
    write_private_file(&to, "")
}

/// Removes the files of events that left the log.
pub fn remove_in(dir: &Path, event_id: &str) {
    let Ok(folder) = folder(dir) else {
        return;
    };
    for state in [AVAILABLE, CLAIMED, UNDONE, PARTIAL] {
        if let Some(path) = path_in(&folder, event_id, state) {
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
    let Ok(entries) = folder(dir).and_then(|f| fs::read_dir(f).map_err(|e| e.to_string())) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.file_name().is_some_and(|name| name == LOCK_FILENAME) {
            continue;
        }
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
    let history = folder(dir)?;
    match fs::remove_dir_all(&history) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.to_string()),
        _ => {}
    }
    // Goes only when no other history has rows in it.
    if let Some(parent) = history.parent() {
        let _ = fs::remove_dir(parent);
    }
    Ok(())
}

#[cfg(test)]
#[path = "ai_undo_tests.rs"]
pub(crate) mod tests;
