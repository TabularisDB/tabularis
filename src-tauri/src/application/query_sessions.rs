//! Database tab sessions are namespaced independently of authenticated browser sessions.
use crate::drivers::driver_trait::DatabaseDriver;
use crate::runtime::RuntimeContext;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use uuid::Uuid;

struct Session {
    owner: Option<Uuid>,
    connection_id: String,
    tab_id: String,
    driver: Arc<dyn DatabaseDriver>,
    active_runs: usize,
    saw_transaction: bool,
    /// DDL ran inside a transaction that is still open, so `schema-changed`
    /// has not gone out yet (see `schema_changes::settle`).
    pending_schema_change: bool,
}

fn sessions() -> &'static Mutex<HashMap<String, Session>> {
    static SESSIONS: OnceLock<Mutex<HashMap<String, Session>>> = OnceLock::new();
    SESSIONS.get_or_init(Default::default)
}

pub fn key(owner: Option<Uuid>, connection_id: &str, tab_id: &str) -> String {
    serde_json::to_string(&(owner, connection_id, tab_id)).expect("session key is serializable")
}

pub fn register(
    owner: Option<Uuid>,
    connection_id: &str,
    tab_id: &str,
    driver: Arc<dyn DatabaseDriver>,
) -> String {
    let key = key(owner, connection_id, tab_id);
    let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let session = sessions.entry(key.clone()).or_insert_with(|| Session {
        owner,
        connection_id: connection_id.to_string(),
        tab_id: tab_id.to_string(),
        driver,
        active_runs: 0,
        saw_transaction: false,
        pending_schema_change: false,
    });
    session.active_runs += 1;
    key
}

/// Records a finished run on its tab and says whether `schema-changed` is due.
///
/// Call it before [`report`], which may drop a tab that never used a
/// transaction. A run without a tab session, or one whose session is gone,
/// cannot be inside a transaction we track, so its change is announced at once.
pub fn settle_schema_change(
    owner: Option<Uuid>,
    connection_id: &str,
    tab_id: Option<&str>,
    ran_ddl: bool,
    in_transaction: bool,
) -> bool {
    settle_schema_run(
        owner,
        connection_id,
        tab_id,
        super::schema_changes::Run::changed(ran_ddl),
        in_transaction,
    )
}

/// [`settle_schema_change`] for a run that may have ended a transaction, which
/// releases what the tab held even when a new transaction is already open.
pub(super) fn settle_schema_run(
    owner: Option<Uuid>,
    connection_id: &str,
    tab_id: Option<&str>,
    run: super::schema_changes::Run,
    in_transaction: bool,
) -> bool {
    let Some(tab_id) = tab_id else {
        return run.changed || run.changed_before_boundary;
    };
    let key = key(owner, connection_id, tab_id);
    let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let Some(session) = sessions.get_mut(&key) else {
        return run.changed || run.changed_before_boundary;
    };
    let settled =
        super::schema_changes::settle_run(session.pending_schema_change, run, in_transaction);
    session.pending_schema_change = settled.pending;
    settled.emit
}

pub fn report(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    connection_id: &str,
    tab_id: Option<&str>,
    in_transaction: bool,
) {
    let Some(tab_id) = tab_id else { return };
    {
        let key = key(owner, connection_id, tab_id);
        let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(session) = sessions.get_mut(&key) {
            session.active_runs = session.active_runs.saturating_sub(1);
            // Parent tasks may report out of order after the driver releases its lock.
            // Retain tabs that used a transaction until explicit tab/session cleanup.
            session.saw_transaction |= in_transaction;
            if session.active_runs == 0 && !session.saw_transaction {
                sessions.remove(&key);
            }
        }
    }
    emit_state(runtime, owner, tab_id, in_transaction);
}

fn emit_state(runtime: &RuntimeContext, owner: Option<Uuid>, tab_id: &str, in_transaction: bool) {
    let payload = serde_json::json!({"session_id": tab_id, "in_transaction": in_transaction});
    let _ = match owner {
        Some(owner) => runtime
            .events
            .emit_to(owner, "session-transaction-state", payload),
        None => runtime.events.emit("session-transaction-state", payload),
    };
}

pub async fn release(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    connection_id: &str,
    tab_id: &str,
) -> Result<(), String> {
    let key = key(owner, connection_id, tab_id);
    let session = sessions()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&key);
    if let Some(session) = session {
        session.driver.release_session(&key).await;
    }
    emit_state(runtime, owner, tab_id, false);
    Ok(())
}

fn take_matching(owner: Option<Uuid>, connection_id: Option<&str>) -> Vec<(String, Session)> {
    let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let keys: Vec<_> = sessions
        .iter()
        .filter(|(_, session)| {
            session.owner == owner && connection_id.is_none_or(|id| session.connection_id == id)
        })
        .map(|(key, _)| key.clone())
        .collect();
    keys.into_iter()
        .filter_map(|key| sessions.remove(&key).map(|session| (key, session)))
        .collect()
}

/// Tab sessions taken out of the registry by [`take_connection`], to be
/// released by [`release_taken`]. A tab session registered after the take is
/// not among them.
pub struct TakenTabSessions(Vec<(String, Session)>);

/// Take the tab sessions of `owners` on `connection_id` out of the registry
/// without releasing them. Synchronous, so it can run under another lock.
pub fn take_connection(owners: &[Option<Uuid>], connection_id: &str) -> TakenTabSessions {
    TakenTabSessions(
        owners
            .iter()
            .flat_map(|owner| take_matching(*owner, Some(connection_id)))
            .collect(),
    )
}

/// Release tab sessions taken by [`take_connection`]. Returns how many there were.
pub fn release_taken(runtime: &RuntimeContext, taken: TakenTabSessions) -> usize {
    let count = taken.0.len();
    for (key, session) in taken.0 {
        emit_state(runtime, session.owner, &session.tab_id, false);
        tokio::spawn(async move {
            session.driver.release_session(&key).await;
        });
    }
    count
}

#[cfg(test)]
pub(crate) fn is_registered(owner: Option<Uuid>, connection_id: &str, tab_id: &str) -> bool {
    sessions()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains_key(&key(owner, connection_id, tab_id))
}

/// Returns how many tab sessions were released.
pub async fn release_connection(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    connection_id: &str,
) -> usize {
    release_taken(runtime, take_connection(&[owner], connection_id))
}

pub fn clear_owner(owner: Uuid) {
    for (key, session) in take_matching(Some(owner), None) {
        tokio::spawn(async move {
            session.driver.release_session(&key).await;
        });
    }
}

#[cfg(test)]
mod tests;

/// Release all browser and desktop tab sessions before a machine lifecycle
/// operation returns. Existing database operations may finish first.
pub async fn release_provisioned_connection(runtime: &RuntimeContext, connection_id: &str) {
    let removed = {
        let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
        let keys: Vec<_> = sessions
            .iter()
            .filter(|(_, s)| s.connection_id == connection_id)
            .map(|(k, _)| k.clone())
            .collect();
        keys.into_iter()
            .filter_map(|k| sessions.remove(&k).map(|s| (k, s)))
            .collect::<Vec<_>>()
    };
    for (key, session) in removed {
        session.driver.release_session(&key).await;
        emit_state(runtime, session.owner, &session.tab_id, false);
    }
}
