use crate::models::{
    ConnectionGroup, ConnectionParams, ConnectionsFile, K8sConnection, SavedConnection,
    SshConnection,
};
use once_cell::sync::Lazy;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Mutex;

static CONNECTIONS_FILE_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

/// Number of writes this process made to each of `connections.json`,
/// `ssh_connections.json` and `k8s_connections.json`, by path. Bumped while the
/// file's lock is held, so a reader holding the same lock can tell whether the
/// file changed since it last looked (the team share does, before writing a
/// sync result back; the connection cache does, before serving an entry).
static FILE_GENERATIONS: Lazy<Mutex<HashMap<PathBuf, u64>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// Writes made so far to the connection file at `path`.
pub fn file_generation(path: &Path) -> u64 {
    FILE_GENERATIONS
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .get(path)
        .copied()
        .unwrap_or(0)
}

fn bump_file_generation(path: &Path) {
    *FILE_GENERATIONS
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .entry(path.to_path_buf())
        .or_insert(0) += 1;
}

fn connections_file_lock() -> std::sync::MutexGuard<'static, ()> {
    CONNECTIONS_FILE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

/// Serializes the whole import merge, including deferred credential-profile
/// keychain writes and snapshot restore on failure, so recovery cannot clobber
/// a concurrent `connections.json` edit.
pub(crate) fn with_connections_file_exclusive<R>(
    operation: impl FnOnce() -> Result<R, String>,
) -> Result<R, String> {
    let _guard = connections_file_lock();
    operation()
}

/// Read, modify and write `connections.json` with the lock held across all
/// three steps, so a concurrent writer (a team share sync, another command)
/// can never land between the read and the write and be overwritten by a
/// stale copy. `modify` must not call [`load_connections_file`] or
/// [`save_connections_file`]: the lock is not reentrant.
pub fn update_connections_file<T>(
    path: &Path,
    modify: impl FnOnce(&mut ConnectionsFile) -> Result<T, String>,
) -> Result<T, String> {
    with_connections_file_exclusive(|| {
        let mut file = read_connections_file(path)?;
        let value = modify(&mut file)?;
        write_connections_file(path, &file)?;
        Ok(value)
    })
}

/// Parses connections file content already read from disk. Supports both
/// the old format (a bare array of connections) and the new format (an
/// object with groups/tags). Split out from `load_connections_file` so a
/// caller that already has the file's content in hand (e.g. to compare
/// against a later read, as `connection_migrations` does) can parse it
/// without triggering a second `fs::read_to_string`.
pub fn parse_connections_file(content: &str) -> Result<ConnectionsFile, String> {
    // Try parsing as the new format first
    if let Ok(file) = serde_json::from_str::<ConnectionsFile>(content) {
        return Ok(file);
    }

    // Fall back to old format (array of connections)
    let connections: Vec<SavedConnection> = serde_json::from_str(content)
        .map_err(|_| "Failed to parse connections file".to_string())?;

    Ok(ConnectionsFile {
        groups: Vec::new(),
        connections,
        tags: Vec::new(),
        credential_profiles: Vec::new(),
    })
}

/// Load connections file (raw, no keychain reads).
/// Supports both old format (array of connections) and new format (with groups).
/// Use `load_connections` or `load_connections_with_passwords` when passwords are needed.
pub fn load_connections_file(path: &Path) -> Result<ConnectionsFile, String> {
    let _guard = connections_file_lock();
    read_connections_file(path)
}

/// Reads `connections.json` without acquiring [`CONNECTIONS_FILE_LOCK`].
/// Call only while the lock is already held (for example inside
/// [`with_connections_file_exclusive`]).
pub(crate) fn read_connections_file(path: &Path) -> Result<ConnectionsFile, String> {
    if !path.exists() {
        return Ok(ConnectionsFile::default());
    }
    let content = fs::read_to_string(path).map_err(|e| e.to_string())?;
    parse_connections_file(&content)
}

/// Load connections list (raw, no keychain reads) — for listing UI.
pub fn load_connections(path: &Path) -> Result<Vec<SavedConnection>, String> {
    let file = load_connections_file(path)?;
    Ok(file.connections)
}

pub fn save_connections_file(path: &Path, file: &ConnectionsFile) -> Result<(), String> {
    let _guard = connections_file_lock();
    write_connections_file(path, file)
}

/// Writes `connections.json` without acquiring [`CONNECTIONS_FILE_LOCK`].
/// Call only while the lock is already held.
pub(crate) fn write_connections_file(path: &Path, file: &ConnectionsFile) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.exists() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }

    // Create a copy to sanitize passwords before saving to JSON
    let mut connections_to_save = Vec::new();
    for conn in &file.connections {
        let mut c = conn.clone();
        c.params.normalize_saved_approval();
        for key in &c.plugin_secret_keys {
            c.params.extra.remove(key);
        }
        if c.is_managed() {
            // Credentials of a managed connection belong to its source only.
            // Stripped here so no code path can leak one into the file.
            crate::managed::strip_connection_secrets(&mut c.params);
        } else if c.params.save_in_keychain.unwrap_or(false)
            || c.params.credential_profile_id.is_some()
        {
            // Passwords live in the keychain (connection or shared profile), not JSON.
            c.params.password = None;
            if c.params.save_in_keychain.unwrap_or(false) {
                c.params.ssh_password = None;
            }
        }
        connections_to_save.push(c);
    }

    let to_save = ConnectionsFile {
        groups: file.groups.clone(),
        connections: connections_to_save,
        tags: file.tags.clone(),
        credential_profiles: file.credential_profiles.clone(),
    };

    let mut json = serde_json::to_value(&to_save).map_err(|e| e.to_string())?;
    preserve_unknown_fields(path, &mut json);
    let json = serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?;
    atomic_private_write(path, json.as_bytes())?;
    bump_file_generation(path);
    Ok(())
}

/// Load `ssh_connections.json`. A missing file is an empty list; an
/// unparseable one is an error, so a caller never writes an empty list over
/// profiles it could not read.
pub fn load_ssh_connections_file(path: &Path) -> Result<Vec<SshConnection>, String> {
    load_json_list(path)
}

/// Write `ssh_connections.json`, keeping the secrets of managed profiles out
/// of it: those belong to their source (see [`crate::managed`]). Call with
/// `application::tunnels::with_ssh_profiles_exclusive` held.
pub fn write_ssh_connections_file(path: &Path, profiles: &[SshConnection]) -> Result<(), String> {
    let to_save: Vec<SshConnection> = profiles
        .iter()
        .map(|profile| {
            let mut copy = profile.clone();
            if copy.is_managed() {
                crate::managed::strip_ssh_secrets(&mut copy);
            }
            copy
        })
        .collect();
    write_json_list(path, &to_save)?;
    bump_file_generation(path);
    Ok(())
}

/// Load `k8s_connections.json`, with the same rules as
/// [`load_ssh_connections_file`].
pub fn load_k8s_connections_file(path: &Path) -> Result<Vec<K8sConnection>, String> {
    load_json_list(path)
}

/// Write `k8s_connections.json`. Call with
/// `application::tunnels::with_k8s_profiles_exclusive` held.
pub fn write_k8s_connections_file(path: &Path, profiles: &[K8sConnection]) -> Result<(), String> {
    write_json_list(path, profiles)?;
    bump_file_generation(path);
    Ok(())
}

fn load_json_list<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Vec<T>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let content = fs::read_to_string(path).map_err(|error| error.to_string())?;
    serde_json::from_str(&content).map_err(|error| error.to_string())
}

fn write_json_list(path: &Path, values: &[impl serde::Serialize]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let content = serde_json::to_string_pretty(values).map_err(|error| error.to_string())?;
    write_private_file(path, content)
}

/// Writes `contents` so that, on Unix, the file is readable and writable only
/// by the current user (`0o600`). An existing file is tightened to that mode
/// as well. Other platforms fall back to a normal write.
pub fn write_private_file(path: &Path, contents: impl AsRef<[u8]>) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

        // `mode` only applies when the file is created, so tighten an existing
        // file before the new contents land in it.
        if path.exists() {
            fs::set_permissions(path, fs::Permissions::from_mode(0o600))
                .map_err(|e| e.to_string())?;
        }
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)
            .map_err(|e| e.to_string())?;
        file.write_all(contents.as_ref()).map_err(|e| e.to_string())
    }
    #[cfg(not(unix))]
    {
        fs::write(path, contents).map_err(|e| e.to_string())
    }
}

/// Opens `path` for appending, with the same mode as [`write_private_file`].
/// Tightening an existing file is best effort: a log must keep working on a
/// file system without modes.
pub fn open_private_append(path: &Path) -> Result<fs::File, String> {
    let mut options = fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(path).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if file
            .metadata()
            .is_ok_and(|metadata| metadata.permissions().mode() & 0o077 != 0)
        {
            let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
        }
    }
    Ok(file)
}

/// Tightens a file that is kept without being written again, such as a renamed
/// one, to the mode of [`write_private_file`]. Best effort.
pub fn restrict_to_current_user(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = path;
}

/// Keeps connection secrets out of the config file after a successful keychain
/// write. When the keychain is unavailable, the secrets stay on `params` and
/// `save_in_keychain` is cleared so the file is the source of truth and the
/// save can still succeed.
pub fn apply_secret_persistence(params: &mut ConnectionParams, keychain_stored: bool) {
    if params.credential_profile_id.is_some() {
        params.password = None;
    }
    if !params.save_in_keychain.unwrap_or(false) {
        return;
    }
    if keychain_stored {
        params.password = None;
        params.ssh_password = None;
        params.ssh_key_passphrase = None;
    } else {
        params.save_in_keychain = Some(false);
    }
}

/// Fields of `raw` the current binary's structs do not know: anything present
/// on disk but absent from the round-trip of the typed parse, which is exactly
/// what a save would have dropped. Aliases resolve to their renamed spelling
/// during the round-trip, so they never register as unknown.
fn unknown_fields<'a>(
    raw: &'a Map<String, Value>,
    roundtripped: &Value,
    aliases: &[&str],
) -> Vec<(&'a str, &'a Value)> {
    let Some(known) = roundtripped.as_object() else {
        return Vec::new();
    };
    raw.iter()
        .filter(|(key, _)| !known.contains_key(key.as_str()) && !aliases.contains(&key.as_str()))
        .map(|(key, value)| (key.as_str(), value))
        .collect()
}

/// Copies fields the current binary's structs do not know from the previous
/// on-disk content into the value about to be written, so a save no longer
/// silently drops them (#668: the GUI and an older `--mcp` binary are
/// independent writers of the same file). Matching is by connection id and
/// covers the top level, each connection, and each connection's params. Known
/// fields keep their in-memory value: something this save deliberately
/// dropped (an optional cleared, a connection deleted) is not resurrected.
/// The previous content is re-read here, not passed in, so whichever process
/// wrote last still wins for the fields it knows.
fn preserve_unknown_fields(path: &Path, next: &mut Value) {
    let Ok(content) = fs::read_to_string(path) else {
        return;
    };
    let Ok(prev_raw) = serde_json::from_str::<Value>(&content) else {
        return;
    };
    let Ok(prev_typed) = parse_connections_file(&content) else {
        return;
    };
    let Ok(prev_roundtrip) = serde_json::to_value(&prev_typed) else {
        return;
    };

    // Connections to compare against: the new format stores them under
    // "connections", the old format is the bare array itself. The round-trip
    // of a typed parse is always the new format.
    let prev_conns_raw: &[Value] = match &prev_raw {
        Value::Array(a) => a,
        Value::Object(o) => o
            .get("connections")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]),
        _ => &[],
    };
    let prev_rt_conns: &[Value] = prev_roundtrip
        .get("connections")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let raw_conn_by_id: HashMap<&str, &Value> = prev_conns_raw
        .iter()
        .filter_map(|c| c.get("id").and_then(Value::as_str).map(|id| (id, c)))
        .collect();
    let rt_conn_by_id: HashMap<&str, &Value> = prev_rt_conns
        .iter()
        .filter_map(|c| c.get("id").and_then(Value::as_str).map(|id| (id, c)))
        .collect();

    let Some(next_root) = next.as_object_mut() else {
        return;
    };

    if let Value::Object(prev_root) = &prev_raw {
        for (key, val) in unknown_fields(prev_root, &prev_roundtrip, &[]) {
            if !next_root.contains_key(key) {
                next_root.insert(key.to_string(), val.clone());
            }
        }
    }

    let Some(next_conns) = next_root
        .get_mut("connections")
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    for conn in next_conns.iter_mut() {
        let Some(obj) = conn.as_object_mut() else {
            continue;
        };
        let Some(id) = obj.get("id").and_then(Value::as_str) else {
            continue;
        };
        let (Some(raw_conn), Some(rt_conn)) = (raw_conn_by_id.get(id), rt_conn_by_id.get(id))
        else {
            continue;
        };
        let Some(raw_conn) = raw_conn.as_object() else {
            continue;
        };
        for (key, val) in unknown_fields(raw_conn, rt_conn, &[]) {
            if !obj.contains_key(key) {
                obj.insert(key.to_string(), val.clone());
            }
        }
        if let (Some(raw_params), Some(next_params), Some(rt_params)) = (
            raw_conn.get("params").and_then(Value::as_object),
            obj.get_mut("params").and_then(Value::as_object_mut),
            rt_conn.get("params"),
        ) {
            for (key, val) in unknown_fields(
                raw_params,
                rt_params,
                &["connectionUri", "connectionUriInKeychain"],
            ) {
                if !next_params.contains_key(key) {
                    next_params.insert(key.to_string(), val.clone());
                }
            }
        }
    }
}

/// Legacy function for backward compatibility - saves using new format
pub fn save_connections(path: &Path, connections: &[SavedConnection]) -> Result<(), String> {
    with_connections_file_exclusive(|| {
        let existing = read_connections_file(path).unwrap_or_default();
        let file = ConnectionsFile {
            groups: existing.groups,
            connections: connections.to_vec(),
            tags: existing.tags,
            credential_profiles: existing.credential_profiles,
        };
        write_connections_file(path, &file)
    })
}

pub fn load_groups(path: &Path) -> Result<Vec<ConnectionGroup>, String> {
    let file = load_connections_file(path)?;
    Ok(file.groups)
}

pub fn save_groups(path: &Path, groups: &[ConnectionGroup]) -> Result<(), String> {
    with_connections_file_exclusive(|| {
        let mut file = read_connections_file(path).unwrap_or_default();
        file.groups = groups.to_vec();
        write_connections_file(path, &file)
    })
}

/// Replace the connection snapshot only after the complete private file has
/// reached disk. A failed write must leave the previous snapshot readable.
fn atomic_private_write(path: &Path, contents: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    file.write_all(contents).map_err(|e| e.to_string())?;
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    file.persist(path).map_err(|e| e.error.to_string())?;
    Ok(())
}

#[cfg(test)]
#[path = "persistence_atomic_tests.rs"]
mod tests;
