//! What to do when a driver reports that a database is gone.
//!
//! This is the same split as a `DROP DATABASE` executed inside the app (#525):
//! one database of a multi-database session is pruned, and a session whose
//! only database is gone is torn down. The saved connection is left pointing
//! at that database, so recreating it later connects again unchanged.
//! "Disconnected" is the live session.

use super::connections::{
    disconnect_connection, remove_selected_database, saved_connection, RemovedDatabase,
};
use crate::models::DatabaseSelection;
use crate::runtime::{state::ApplicationState, RuntimeContext};
use once_cell::sync::Lazy;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use uuid::Uuid;

/// Soft cap on inactive tenant live-selection entries enforced on the prune
/// path (`prune_tenant_live_selection`). Direct `remember_live_selection` and
/// `restore_live_selection_if_absent` calls insert without evicting and remain
/// bounded by active session lifetime via `clear_live_selections_for_session`.
const MAX_TENANT_LIVE_SELECTIONS: usize = 256;

struct LiveSelectionEntry {
    selection: DatabaseSelection,
    tenant_id: Option<String>,
    connection_id: String,
    owner_sessions: HashSet<Uuid>,
    last_access: u64,
}

#[derive(Default)]
struct LiveSelectionStore {
    entries: HashMap<String, LiveSelectionEntry>,
    next_access: u64,
}

impl LiveSelectionStore {
    fn tick(&mut self) -> u64 {
        self.next_access = self.next_access.wrapping_add(1).max(1);
        self.next_access
    }
}

/// Reduced selection kept for the live session when pruning could not be
/// written (or in `--access-scope tenant`, where shared `connections.json` is
/// admin-managed and per-tenant live prunes are kept isolated in memory).
/// Keyed by connections file, optional tenant namespace, and connection id.
static LIVE_SELECTIONS: Lazy<Mutex<LiveSelectionStore>> =
    Lazy::new(|| Mutex::new(LiveSelectionStore::default()));

fn lock_live_selections(
    store: &Mutex<LiveSelectionStore>,
) -> std::sync::MutexGuard<'_, LiveSelectionStore> {
    store.lock().unwrap_or_else(|error| error.into_inner())
}

fn live_selections() -> std::sync::MutexGuard<'static, LiveSelectionStore> {
    lock_live_selections(&LIVE_SELECTIONS)
}

fn live_selection_key_for_tenant(
    runtime: &RuntimeContext,
    tenant_id: Option<&str>,
    connection_id: &str,
) -> String {
    let mut key = runtime
        .paths
        .connections_file()
        .to_string_lossy()
        .into_owned();
    key.push('\n');
    if let Some(tenant_id) = tenant_id {
        key.push_str(&crate::application::access_control::tenant_cache_namespace(
            tenant_id,
        ));
        key.push('\n');
    }
    key.push_str(connection_id);
    key
}

fn live_selection_key(runtime: &RuntimeContext, connection_id: &str) -> (String, Option<String>) {
    let tenant = crate::application::access_control::current_tenant_cache_scope();
    let key = live_selection_key_for_tenant(runtime, tenant.as_deref(), connection_id);
    (key, tenant)
}

fn current_owner_session(session_id: Option<Uuid>) -> Option<Uuid> {
    session_id.or_else(|| {
        crate::application::access_control::current_tenant_auth().and_then(|auth| auth.session_id)
    })
}

/// Evict at most one least-recently-used *inactive* tenant selection when
/// `store` has reached `max_entries`. Active tenant selections are
/// authoritative session state and are never silently evicted back to the
/// saved database list.
fn evict_inactive_tenant_selection_if_at_capacity(
    store_lock: &Mutex<LiveSelectionStore>,
    state: &ApplicationState,
    incoming_key: &str,
    max_entries: usize,
) {
    let mut candidates: Vec<(String, String, String, Vec<Uuid>, u64)> = {
        let store = lock_live_selections(store_lock);
        if store.entries.contains_key(incoming_key) {
            return;
        }
        let tenant_count = store
            .entries
            .values()
            .filter(|e| e.tenant_id.is_some())
            .count();
        if tenant_count < max_entries {
            return;
        }
        store
            .entries
            .iter()
            .filter_map(|(k, e)| {
                e.tenant_id.as_ref().map(|tid| {
                    (
                        k.clone(),
                        tid.clone(),
                        e.connection_id.clone(),
                        e.owner_sessions.iter().copied().collect(),
                        e.last_access,
                    )
                })
            })
            .collect()
    };
    candidates.sort_by_key(|(_, _, _, _, last_access)| *last_access);

    let active_tenant_connections: HashSet<(String, String)> = {
        let sessions = state
            .web_active_connections
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let session_tenants = state
            .web_session_tenants
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let mut active = HashSet::new();
        for (sid, conns) in sessions.iter() {
            if let Some(tid) = session_tenants.get(sid) {
                for cid in conns {
                    active.insert((tid.clone(), cid.clone()));
                }
            }
        }
        active
    };

    let victim = candidates
        .into_iter()
        .find(|(_, tid, cid, owners, _)| {
            let owned_by_active_conn =
                active_tenant_connections.contains(&(tid.clone(), cid.clone()));
            let has_active_task = state
                .access_grants
                .has_active_task_for_tenant_connection(tid, cid);
            let has_live_owner = owners
                .iter()
                .any(|sid| !state.access_grants.is_session_invalidated(*sid));
            !owned_by_active_conn && !has_active_task && !has_live_owner
        })
        .map(|(key, _, _, _, last_access)| (key, last_access));

    if let Some((victim_key, victim_last_access)) = victim {
        let mut store = lock_live_selections(store_lock);
        if store
            .entries
            .get(&victim_key)
            .is_some_and(|entry| entry.last_access == victim_last_access)
        {
            store.entries.remove(&victim_key);
        }
    }
}

pub(crate) fn remember_live_selection(
    runtime: &RuntimeContext,
    connection_id: &str,
    selection: DatabaseSelection,
) {
    let (key, tenant_id) = live_selection_key(runtime, connection_id);
    let owner = current_owner_session(None);
    let mut store = live_selections();
    let seq = store.tick();
    match store.entries.get_mut(&key) {
        Some(entry) => {
            entry.selection = selection;
            entry.last_access = seq;
            if let Some(sid) = owner {
                entry.owner_sessions.insert(sid);
            }
        }
        None => {
            let mut owner_sessions = HashSet::new();
            if let Some(sid) = owner {
                owner_sessions.insert(sid);
            }
            store.entries.insert(
                key,
                LiveSelectionEntry {
                    selection,
                    tenant_id,
                    connection_id: connection_id.to_string(),
                    owner_sessions,
                    last_access: seq,
                },
            );
        }
    }
}

pub(crate) fn clear_live_selection(runtime: &RuntimeContext, connection_id: &str) {
    let (key, _) = live_selection_key(runtime, connection_id);
    live_selections().entries.remove(&key);
}

pub(crate) fn clear_live_selection_for_tenant(
    runtime: &RuntimeContext,
    tenant_id: &str,
    connection_id: &str,
) {
    let key = live_selection_key_for_tenant(runtime, Some(tenant_id), connection_id);
    live_selections().entries.remove(&key);
}

/// Remove `session_id` from tenant live-selection ownership and drop entries
/// that no longer have any active owning session in that tenant.
pub(crate) fn clear_live_selections_for_session(
    runtime: &RuntimeContext,
    session_id: Uuid,
    tenant_id: Option<&str>,
    orphaned_connections: &[String],
    still_owned_in_tenant: &HashSet<String>,
) {
    let file_prefix = format!("{}\n", runtime.paths.connections_file().to_string_lossy());
    let mut store = live_selections();
    store.entries.retain(|key, entry| {
        if !key.starts_with(&file_prefix) {
            return true;
        }
        let Some(entry_tenant) = entry.tenant_id.as_deref() else {
            return true;
        };
        let removed_owner = entry.owner_sessions.remove(&session_id);
        let same_tenant = tenant_id == Some(entry_tenant);
        if removed_owner
            && entry.owner_sessions.is_empty()
            && !(same_tenant && still_owned_in_tenant.contains(&entry.connection_id))
        {
            return false;
        }
        if same_tenant
            && entry.owner_sessions.is_empty()
            && orphaned_connections
                .iter()
                .any(|cid| cid == &entry.connection_id)
        {
            return false;
        }
        true
    });
}

pub(crate) fn clear_all_live_selections_for_connection(
    runtime: &RuntimeContext,
    connection_id: &str,
) {
    let file_prefix = format!("{}\n", runtime.paths.connections_file().to_string_lossy());
    let conn_suffix = format!("\n{connection_id}");
    live_selections().entries.retain(|key, _| {
        let Some(rest) = key.strip_prefix(&file_prefix) else {
            return true;
        };
        rest != connection_id && !rest.ends_with(&conn_suffix)
    });
}

pub(crate) fn take_live_selection(
    runtime: &RuntimeContext,
    connection_id: &str,
) -> Option<DatabaseSelection> {
    let (key, _) = live_selection_key(runtime, connection_id);
    live_selections().entries.remove(&key).map(|e| e.selection)
}

/// Put a selection back when the write that displaced it did not land, unless
/// a newer prune already recorded one.
pub(crate) fn restore_live_selection_if_absent(
    runtime: &RuntimeContext,
    connection_id: &str,
    selection: DatabaseSelection,
) {
    let (key, tenant_id) = live_selection_key(runtime, connection_id);
    let owner = current_owner_session(None);
    let mut store = live_selections();
    if !store.entries.contains_key(&key) {
        let seq = store.tick();
        let mut owner_sessions = HashSet::new();
        if let Some(sid) = owner {
            owner_sessions.insert(sid);
        }
        store.entries.insert(
            key,
            LiveSelectionEntry {
                selection,
                tenant_id,
                connection_id: connection_id.to_string(),
                owner_sessions,
                last_access: seq,
            },
        );
    }
}

/// Replace `database` with the raw reduced selection from a prune (used by
/// authorization admission so it sees the exact tenant live selection).
pub(crate) fn apply_live_selection_raw(
    runtime: &RuntimeContext,
    connection_id: &str,
    database: &mut DatabaseSelection,
) {
    apply_live_selection_raw_in(&LIVE_SELECTIONS, runtime, connection_id, database);
}

fn apply_live_selection_raw_in(
    store_lock: &Mutex<LiveSelectionStore>,
    runtime: &RuntimeContext,
    connection_id: &str,
    database: &mut DatabaseSelection,
) {
    let (key, _) = live_selection_key(runtime, connection_id);
    let mut store = lock_live_selections(store_lock);
    if store.entries.contains_key(&key) {
        let seq = store.tick();
        let entry = store.entries.get_mut(&key).expect("checked above");
        entry.last_access = seq;
        *database = entry.selection.clone();
    }
}

/// Apply the tenant's live selection and enforce that the resulting primary
/// database is authorized for the active tenant principal.
///
/// Unlike [`apply_live_selection`], this fails closed (`TENANT_ACCESS_DENIED`)
/// if neither the live selection's primary database nor an explicitly admitted
/// database override is authorized, preventing a concurrent live-selection prune
/// from falling back to an unauthorized saved primary database.
pub(crate) fn apply_live_selection_authorized(
    runtime: &RuntimeContext,
    connection_id: &str,
    database: &mut DatabaseSelection,
) -> Result<(), String> {
    apply_live_selection_raw(runtime, connection_id, database);
    let Some(auth) = crate::application::access_control::current_tenant_auth() else {
        return Ok(());
    };
    if auth
        .grants
        .authorize(&auth.principal, connection_id, Some(database.primary()))
    {
        return Ok(());
    }
    let db_scoped_targets: Vec<&crate::application::access_control::AdmittedConnectionTarget> =
        auth.admitted_targets
            .iter()
            .filter(|target| target.connection_id == connection_id && target.database_scoped)
            .collect();
    if !db_scoped_targets.is_empty()
        && db_scoped_targets.iter().all(|target| {
            !target.explicit_databases.is_empty()
                && target.explicit_databases.iter().all(|db| {
                    auth.grants
                        .authorize(&auth.principal, connection_id, Some(db))
                })
        })
    {
        if let Some(first_db) = db_scoped_targets[0].explicit_databases.first() {
            *database = DatabaseSelection::Single(first_db.trim().to_string());
            return Ok(());
        }
    }
    let is_connection_only = auth
        .admitted_targets
        .iter()
        .any(|target| target.connection_id == connection_id && !target.database_scoped);
    if is_connection_only {
        let authorized_from_selection: Vec<String> = database
            .as_vec()
            .into_iter()
            .filter(|db| {
                auth.grants
                    .authorize(&auth.principal, connection_id, Some(db))
            })
            .collect();
        if !authorized_from_selection.is_empty() {
            *database = if authorized_from_selection.len() == 1 {
                DatabaseSelection::Single(authorized_from_selection[0].clone())
            } else {
                DatabaseSelection::Multiple(authorized_from_selection)
            };
            return Ok(());
        }
        if let Some(Some(allowed)) = auth
            .grants
            .allowed_databases(&auth.principal, connection_id)
        {
            if let Some(first) = allowed.first() {
                *database = DatabaseSelection::Single(first.clone());
                return Ok(());
            }
        }
    }
    Err(crate::application::access_control::TENANT_ACCESS_DENIED.to_string())
}

/// Replace `database` with the reduced selection from a prune whose write
/// failed (or tenant-scoped in-memory prune). Inside a tenant-scoped RPC,
/// refuses to substitute a selection whose primary database is not authorized
/// for the current principal, closing any TOCTOU window between admission and
/// execution.
pub(crate) fn apply_live_selection(
    runtime: &RuntimeContext,
    connection_id: &str,
    database: &mut DatabaseSelection,
) {
    let (key, _) = live_selection_key(runtime, connection_id);
    let candidate = {
        let mut store = live_selections();
        if store.entries.contains_key(&key) {
            let seq = store.tick();
            let entry = store.entries.get_mut(&key).expect("checked above");
            entry.last_access = seq;
            Some(entry.selection.clone())
        } else {
            None
        }
    };
    if let Some(candidate) = candidate {
        if crate::application::access_control::is_current_tenant_database_authorized(
            connection_id,
            candidate.primary(),
        ) {
            *database = candidate;
        }
    }
}

/// Atomically prune `missing` from this tenant's in-memory live selection under
/// the live-selections lock so concurrent prunes cannot lose updates.
fn prune_tenant_live_selection(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    session_id: Option<Uuid>,
    connection_id: &str,
    saved_selection: &DatabaseSelection,
    missing: &str,
    is_schema_based: bool,
) -> RemovedDatabase {
    prune_tenant_live_selection_in(
        &LIVE_SELECTIONS,
        runtime,
        state,
        session_id,
        connection_id,
        saved_selection,
        missing,
        is_schema_based,
        MAX_TENANT_LIVE_SELECTIONS,
    )
}

#[allow(clippy::too_many_arguments)]
fn prune_tenant_live_selection_in(
    store_lock: &Mutex<LiveSelectionStore>,
    runtime: &RuntimeContext,
    state: &ApplicationState,
    session_id: Option<Uuid>,
    connection_id: &str,
    saved_selection: &DatabaseSelection,
    missing: &str,
    is_schema_based: bool,
    max_entries: usize,
) -> RemovedDatabase {
    let missing = missing.trim();
    if missing.is_empty() {
        return RemovedDatabase::AlreadyAbsent;
    }
    let (key, tenant_id) = live_selection_key(runtime, connection_id);
    let owner = current_owner_session(session_id);
    if tenant_id.is_some() {
        evict_inactive_tenant_selection_if_at_capacity(store_lock, state, &key, max_entries);
    }
    let mut store = lock_live_selections(store_lock);
    let current = store
        .entries
        .get(&key)
        .map(|entry| entry.selection.clone())
        .unwrap_or_else(|| saved_selection.clone());
    let selected = current.as_vec();
    if !selected.iter().any(|name| name == missing) {
        return RemovedDatabase::AlreadyAbsent;
    }
    let removed_was_primary = current.primary() == missing;
    let remaining: Vec<String> = selected
        .into_iter()
        .filter(|name| name != missing)
        .collect();
    if remaining.is_empty() {
        // Leave any existing reduced selection intact until the ownership-aware
        // disconnect path clears it once no tenant session owns the connection.
        return RemovedDatabase::Emptied;
    }
    let next_selection =
        crate::application::connections::database_selection_from_names(remaining, is_schema_based);
    let seq = store.tick();
    match store.entries.get_mut(&key) {
        Some(entry) => {
            entry.selection = next_selection;
            entry.last_access = seq;
            if let Some(sid) = owner {
                entry.owner_sessions.insert(sid);
            }
        }
        None => {
            let mut owner_sessions = HashSet::new();
            if let Some(sid) = owner {
                owner_sessions.insert(sid);
            }
            store.entries.insert(
                key,
                LiveSelectionEntry {
                    selection: next_selection,
                    tenant_id,
                    connection_id: connection_id.to_string(),
                    owner_sessions,
                    last_access: seq,
                },
            );
        }
    }
    RemovedDatabase::Applied {
        removed_was_primary,
        persisted: false,
        error: None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MissingDatabaseAction {
    /// The name is not part of this session's selection (a typo, or a
    /// database the user never selected).
    Ignore,
    /// Drop it from a multi-database selection and keep the session.
    Prune { remaining: Vec<String> },
    /// The session's only database is gone. Close the session.
    TearDownSession,
}

/// `missing` is compared to the session selection, not to a live server list.
/// An incomplete privilege-limited catalog must not be what decides this.
/// The session selection is the reduced one kept after a failed persist, when
/// that exists, and the saved record otherwise.
pub fn missing_database_action(
    selection: &DatabaseSelection,
    missing: &str,
) -> MissingDatabaseAction {
    let missing = missing.trim();
    if missing.is_empty() {
        return MissingDatabaseAction::Ignore;
    }
    let selected = selection.as_vec();
    if !selected.iter().any(|name| name == missing) {
        return MissingDatabaseAction::Ignore;
    }
    let remaining: Vec<String> = selected
        .into_iter()
        .filter(|name| name != missing)
        .collect();
    if remaining.is_empty() {
        MissingDatabaseAction::TearDownSession
    } else {
        MissingDatabaseAction::Prune { remaining }
    }
}

/// React to a driver error string. A message that is not "database not found"
/// is ignored. The original error is still returned to the caller.
pub async fn note_driver_failure(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
    explicit_database: Option<&str>,
    error: &str,
) {
    let Some(database) = named_database(runtime, connection_id, explicit_database, error).await
    else {
        return;
    };
    note_missing_database(runtime, state, session_id, connection_id, &database).await;
}

/// The saved driver is read from `connections.json` under a blocking mutex.
/// That lookup runs off the async worker, then classification uses it.
async fn named_database(
    runtime: &RuntimeContext,
    connection_id: &str,
    explicit_database: Option<&str>,
    error: &str,
) -> Option<String> {
    let runtime = runtime.clone();
    let connection_label = connection_id.to_string();
    let connection_id = connection_label.clone();
    let explicit_database = explicit_database.map(str::to_string);
    let error = error.to_string();
    match crate::application::access_control::spawn_blocking_in_tenant_scope(move || {
        named_database_blocking(
            &runtime,
            &connection_id,
            explicit_database.as_deref(),
            &error,
        )
    })
    .await
    {
        Ok(database) => database,
        Err(error) => {
            log::warn!("Could not classify a driver error for {connection_label}: {error}");
            None
        }
    }
}

fn named_database_blocking(
    runtime: &RuntimeContext,
    connection_id: &str,
    explicit_database: Option<&str>,
    error: &str,
) -> Option<String> {
    let saved = match saved_connection(runtime, connection_id) {
        Ok(saved) => saved,
        Err(error) => {
            log::warn!(
                "Could not read connection {connection_id} to classify a driver error: {error}"
            );
            return None;
        }
    };
    let class = crate::drivers::db_error::classify_message(&saved.params.driver, error);
    let crate::drivers::db_error::DbErrorClass::DatabaseNotFound { database } = class else {
        return None;
    };
    let mut selection = saved.params.database.clone();
    apply_live_selection_raw(runtime, connection_id, &mut selection);
    let name = if let Some(name) = database.filter(|name| !name.trim().is_empty()) {
        name
    } else if let Some(name) = explicit_database
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        name.to_string()
    } else {
        let name = selection.primary().trim().to_string();
        if name.is_empty() {
            return None;
        }
        name
    };
    // SQLite result code 14 means some file could not be opened. ATTACH and
    // VACUUM INTO report it for a path that is not this session's database,
    // and the message does not name the session file. Only treat it as a
    // missing database when that file is actually gone, the same path the
    // ping stats.
    if sqlite_session_file_is_still_there(&saved.params.driver, &selection) {
        return None;
    }
    Some(name)
}

fn sqlite_session_file_is_still_there(
    driver: &str,
    selection: &crate::models::DatabaseSelection,
) -> bool {
    if !driver.trim().eq_ignore_ascii_case("sqlite") {
        return false;
    }
    let session = selection.primary().trim();
    match crate::drivers::db_error::sqlite_ping_path(session) {
        Some(path) => path.exists(),
        // In-memory databases and `file:` URIs are not a plain path. Code 14
        // on those sessions is about another file, not a deleted session file.
        None => true,
    }
}

/// Prune or tear down, then tell the UI with `database-dropped`. The UI
/// applies the same split to its in-memory selection (including all-databases
/// mode, which is not stored on the saved connection).
pub async fn note_missing_database(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
    database: &str,
) {
    let saved = match saved_connection(runtime, connection_id) {
        Ok(saved) => saved,
        Err(error) => {
            log::warn!(
                "Missing database {database} on {connection_id} has no saved connection: {error}"
            );
            emit_database_dropped(runtime, session_id, connection_id, database);
            return;
        }
    };
    let mut selection = saved.params.database.clone();
    apply_live_selection_raw(runtime, connection_id, &mut selection);
    let action = missing_database_action(&selection, database);
    // Tests park here so two prunes can both snapshot the selection before
    // either one writes it.
    #[cfg(test)]
    tests::wait_for_concurrent_snapshots(connection_id).await;
    match &action {
        MissingDatabaseAction::Ignore => {}
        MissingDatabaseAction::Prune { .. } => {
            let mut params = saved.params.clone();
            params.connection_id = Some(connection_id.to_string());
            let had_pool = pool_open(&params, database).await;
            crate::pool_manager::close_database_pool(&params, database.trim()).await;
            if crate::application::access_control::current_tenant_cache_scope().is_some() {
                // In tenant mode `connections.json` is admin-managed and shared
                // across tenants; atomically update this tenant's in-memory
                // live selection under the store lock instead of mutating disk.
                let is_schema_based =
                    crate::application::connections::schema_based_driver(runtime, connection_id)
                        .await
                        .unwrap_or(false);
                match prune_tenant_live_selection(
                    runtime,
                    state,
                    session_id,
                    connection_id,
                    &saved.params.database,
                    database,
                    is_schema_based,
                ) {
                    RemovedDatabase::Applied {
                        removed_was_primary,
                        ..
                    } => {
                        if removed_was_primary && had_pool {
                            spawn_reopen(runtime, session_id, connection_id);
                        }
                    }
                    RemovedDatabase::Emptied => {
                        if let Err(error) =
                            disconnect_connection(runtime, Some(state), session_id, connection_id)
                                .await
                        {
                            log::warn!(
                                "Failed to tear down session {connection_id} after {database} disappeared: {error}"
                            );
                        }
                    }
                    RemovedDatabase::AlreadyAbsent => {}
                }
            } else {
                match remove_selected_database(runtime, state, connection_id, database).await {
                    Ok(RemovedDatabase::Applied {
                        removed_was_primary,
                        persisted: false,
                        error,
                    }) => {
                        let detail = error.unwrap_or_else(|| "unknown error".to_string());
                        log::warn!(
                            "Failed to persist pruned selection for {connection_id} after {database} disappeared: {detail}"
                        );
                        if removed_was_primary && had_pool {
                            spawn_reopen(runtime, session_id, connection_id);
                        }
                    }
                    Ok(RemovedDatabase::Applied {
                        removed_was_primary,
                        persisted: true,
                        ..
                    }) => {
                        if removed_was_primary && had_pool {
                            spawn_reopen(runtime, session_id, connection_id);
                        }
                    }
                    Ok(RemovedDatabase::Emptied) => {
                        // A concurrent prune already removed every other database.
                        // The session's last name is gone; close it without
                        // rewriting the saved connection.
                        if let Err(error) =
                            disconnect_connection(runtime, Some(state), session_id, connection_id)
                                .await
                        {
                            log::warn!(
                                "Failed to tear down session {connection_id} after {database} disappeared: {error}"
                            );
                        }
                    }
                    Ok(RemovedDatabase::AlreadyAbsent) => {}
                    Err(error) => {
                        log::warn!(
                            "Failed to persist pruned selection for {connection_id} after {database} disappeared: {error}"
                        );
                    }
                }
            }
        }
        MissingDatabaseAction::TearDownSession => {
            // Closes every pool and unregisters the health check. The saved
            // database name is not rewritten.
            if let Err(error) =
                disconnect_connection(runtime, Some(state), session_id, connection_id).await
            {
                log::warn!(
                    "Failed to tear down session {connection_id} after {database} disappeared: {error}"
                );
            }
        }
    }
    log::info!(
        "Database {database} on {connection_id} is gone ({action:?}); the saved connection was not deleted"
    );
    emit_database_dropped(runtime, session_id, connection_id, database);
}

async fn pool_open(params: &crate::models::ConnectionParams, database: &str) -> bool {
    let id = params.connection_id.as_deref();
    crate::pool_manager::has_pool(params, id).await
        || crate::pool_manager::has_pool_for_database(params, Some(database), id).await
}

fn spawn_reopen(runtime: &RuntimeContext, session_id: Option<Uuid>, connection_id: &str) {
    // The query or ping that noticed the drop should not wait on a fresh
    // handshake. In tenant mode, recovery is registered under the originating
    // session in `AccessGrantStore` so session rotation and grant revocation
    // cancel it and prevent a delayed handshake from repopulating pools after
    // teardown.
    let runtime = runtime.clone();
    let connection_id = connection_id.to_string();
    #[cfg(test)]
    let completion_guard = tests::take_recovery_completion_guard(&connection_id);

    if let Some(auth) = crate::application::access_control::current_tenant_auth() {
        let Some(effective_session_id) = session_id.or(auth.session_id) else {
            #[cfg(test)]
            drop(completion_guard);
            return;
        };
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let grants = auth.grants.clone();
        let principal = auth.principal.clone();
        let conn_for_task = connection_id.clone();
        let join_handle = crate::application::access_control::spawn_in_tenant_scope(async move {
            #[cfg(test)]
            let _done = completion_guard;
            let Ok(registration) = ready_rx.await else {
                return;
            };
            reopen_tenant_primary_pool(
                &runtime,
                effective_session_id,
                &conn_for_task,
                &grants,
                &principal,
                &registration,
            )
            .await;
        });
        let Some(registration) = auth.grants.register_task(
            effective_session_id,
            auth.principal,
            vec![connection_id],
            join_handle.abort_handle(),
        ) else {
            join_handle.abort();
            drop(ready_tx);
            return;
        };
        let _ = ready_tx.send(registration);
        return;
    }

    crate::application::access_control::spawn_in_tenant_scope(async move {
        #[cfg(test)]
        let _done = completion_guard;
        reopen_primary_pool(&runtime, &connection_id).await;
    });
}

async fn reopen_tenant_primary_pool(
    runtime: &RuntimeContext,
    session_id: Uuid,
    connection_id: &str,
    grants: &crate::application::access_control::AccessGrantStore,
    principal: &crate::application::AuthenticatedPrincipal,
    registration: &crate::application::access_control::TaskRegistration,
) {
    let Ok(saved) = saved_connection(runtime, connection_id) else {
        return;
    };
    let mut database = saved.params.database;
    apply_live_selection_raw(runtime, connection_id, &mut database);
    let primary = database.primary().trim();
    let effective_db = (!primary.is_empty()).then(|| primary.to_string());
    let target = crate::application::ConnectionAccessTarget {
        connection_id: connection_id.to_string(),
        database_check: crate::application::DatabaseCheck::EffectiveDatabase(effective_db),
    };
    if grants
        .admit_task(registration, principal, std::slice::from_ref(&target))
        .is_none()
    {
        return;
    }
    let runtime_for_resolve = runtime.clone();
    let conn_id_owned = connection_id.to_string();
    let resolved = tokio::task::spawn_blocking(move || {
        crate::application::connections::resolve_saved_connection_params_for_recovery(
            &runtime_for_resolve,
            Some(session_id),
            &conn_id_owned,
        )
    })
    .await;
    let mut params = match resolved {
        Ok(Ok((_, params))) => params,
        Ok(Err(error)) => {
            log::warn!(
                "No replacement pool for {connection_id} after its current database disappeared: {error}"
            );
            return;
        }
        Err(error) => {
            log::warn!(
                "No replacement pool for {connection_id} after its current database disappeared: {error}"
            );
            return;
        }
    };
    params.database = database;
    params.connection_id = Some(connection_id.to_string());
    let allow_publish =
        || grants.check_result_for_task(registration, principal, std::slice::from_ref(&target));
    let opened = match params.driver.as_str() {
        "mysql" => crate::pool_manager::reopen_mysql_pool_if_allowed(
            &params,
            Some(connection_id),
            allow_publish,
        )
        .await
        .map(|_| ()),
        "sqlite" => crate::pool_manager::reopen_sqlite_pool_if_allowed(
            &params,
            Some(connection_id),
            allow_publish,
        )
        .await
        .map(|_| ()),
        _ => return,
    };
    if let Err(error) = opened {
        log::warn!(
            "No replacement pool for {connection_id} after its current database disappeared: {error}"
        );
    }
}

async fn reopen_primary_pool(runtime: &RuntimeContext, connection_id: &str) {
    let Ok(saved) = saved_connection(runtime, connection_id) else {
        return;
    };
    let mut params = saved.params;
    apply_live_selection_raw(runtime, connection_id, &mut params.database);
    params.connection_id = Some(connection_id.to_string());
    let opened = match params.driver.as_str() {
        "mysql" => crate::pool_manager::get_mysql_pool_with_id(&params, Some(connection_id))
            .await
            .map(|_| ()),
        "sqlite" => crate::pool_manager::get_sqlite_pool_with_id(&params, Some(connection_id))
            .await
            .map(|_| ()),
        _ => return,
    };
    if let Err(error) = opened {
        log::warn!(
            "No replacement pool for {connection_id} after its current database disappeared: {error}"
        );
    }
}

fn emit_database_dropped(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_id: &str,
    database: &str,
) {
    let payload = serde_json::json!({
        "connectionId": connection_id,
        "database": database,
    });
    let result = if let Some(session_id) = session_id {
        runtime
            .events
            .emit_to(session_id, "database-dropped", payload)
    } else {
        runtime.events.emit("database-dropped", payload)
    };
    if let Err(error) = result {
        log::warn!("Failed to emit database-dropped for {connection_id}: {error}");
    }
}

#[cfg(test)]
#[path = "missing_database_tests.rs"]
mod tests;
