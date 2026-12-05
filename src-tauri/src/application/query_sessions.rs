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
    in_transaction: bool,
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
        in_transaction: false,
    });
    session.active_runs += 1;
    key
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
            session.in_transaction = in_transaction;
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

/// A query is in flight, or the last report left a transaction open.
pub fn connection_busy(owner: Option<Uuid>, connection_id: &str) -> bool {
    sessions()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .values()
        .any(|session| {
            session.owner == owner
                && session.connection_id == connection_id
                && (session.active_runs > 0 || session.in_transaction)
        })
}

pub fn connection_has_active_run(owner: Option<Uuid>, connection_id: &str) -> bool {
    sessions()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .values()
        .any(|session| {
            session.owner == owner
                && session.connection_id == connection_id
                && session.active_runs > 0
        })
}

/// Roll back pinned sessions for one window and connection.
///
/// PostgreSQL `release_session` rolls the pinned transaction back. Drivers
/// without a pinned session no-op.
pub async fn rollback_connection(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    connection_id: &str,
) {
    let released = take_matching(owner, Some(connection_id));
    for (key, session) in released {
        emit_state(runtime, owner, &session.tab_id, false);
        session.driver.release_session(&key).await;
    }
}

/// Returns how many tab sessions were released.
pub async fn release_connection(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    connection_id: &str,
) -> usize {
    let released = take_matching(owner, Some(connection_id));
    let count = released.len();
    for (key, session) in released {
        emit_state(runtime, owner, &session.tab_id, false);
        tokio::spawn(async move {
            session.driver.release_session(&key).await;
        });
    }
    count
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
