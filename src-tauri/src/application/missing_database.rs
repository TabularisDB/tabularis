//! What to do when a driver reports that a database is gone.
//!
//! This is the same split as a `DROP DATABASE` executed inside the app (#525):
//! one database of a multi-database session is pruned, and a session whose
//! only database is gone is torn down. The saved connection is left pointing
//! at that database, so recreating it later connects again unchanged.
//! "Disconnected" is the live session.

use super::connections::{disconnect_connection, saved_connection, set_selected_databases};
use crate::models::DatabaseSelection;
use crate::runtime::{state::ApplicationState, RuntimeContext};
use std::sync::Arc;
use uuid::Uuid;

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

/// `missing` is compared to the saved selection, not to a live server list.
/// An incomplete privilege-limited catalog must not be what decides this.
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
    let Some(database) = named_database(runtime, connection_id, explicit_database, error) else {
        return;
    };
    note_missing_database(runtime, state, session_id, connection_id, &database).await;
}

fn named_database(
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
    if let Some(name) = database.filter(|name| !name.trim().is_empty()) {
        return Some(name);
    }
    if let Some(name) = explicit_database
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        return Some(name.to_string());
    }
    let name = saved.params.database.primary().trim().to_string();
    (!name.is_empty()).then_some(name)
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
    let action = missing_database_action(&saved.params.database, database);
    match &action {
        MissingDatabaseAction::Ignore => {}
        MissingDatabaseAction::Prune { remaining } => {
            let was_primary = saved.params.database.primary() == database.trim();
            let mut params = saved.params.clone();
            params.connection_id = Some(connection_id.to_string());
            let had_pool = pool_open(&params, database).await;
            crate::pool_manager::close_database_pool(&params, database.trim()).await;
            if let Err(error) =
                set_selected_databases(runtime, state, connection_id, remaining.clone()).await
            {
                log::warn!(
                    "Failed to persist pruned selection for {connection_id} after {database} disappeared: {error}"
                );
            }
            if was_primary && had_pool {
                // The query or ping that noticed the drop should not wait on a
                // fresh handshake. The next health check needs a pool for the
                // database that is still selected.
                let runtime = runtime.clone();
                let connection_id = connection_id.to_string();
                crate::async_rt::spawn(async move {
                    reopen_primary_pool(&runtime, &connection_id).await;
                });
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

async fn reopen_primary_pool(runtime: &RuntimeContext, connection_id: &str) {
    let Ok(saved) = saved_connection(runtime, connection_id) else {
        return;
    };
    let mut params = saved.params;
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
