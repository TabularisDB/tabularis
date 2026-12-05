//! Database tab sessions are namespaced independently of authenticated browser sessions.
use crate::drivers::driver_trait::DatabaseDriver;
use crate::runtime::RuntimeContext;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use uuid::Uuid;

struct Session {
    owner: Option<Uuid>,
    connection_id: String,
    /// Window scope the run started in, when one was active.
    /// Rollback filters a `web:` key to that window. Desktop stays shared.
    caller_key: Option<String>,
    tab_id: String,
    driver: Arc<dyn DatabaseDriver>,
    active_runs: usize,
    saw_transaction: bool,
    in_transaction: bool,
    /// Set when the driver recorded transaction state while its session lock was held.
    observed: bool,
}

/// Decrements the session's active-run count when the request ends, including
/// when the request is cancelled before it can report.
pub struct SessionRun {
    key: String,
}

fn connection_runs() -> &'static Mutex<HashMap<(Option<Uuid>, String), usize>> {
    static RUNS: OnceLock<Mutex<HashMap<(Option<Uuid>, String), usize>>> = OnceLock::new();
    RUNS.get_or_init(Default::default)
}

/// Counts a query that has no tab session, so expiry can see it.
pub struct ConnectionRun {
    owner: Option<Uuid>,
    connection_id: String,
}

pub fn begin_connection_run(owner: Option<Uuid>, connection_id: &str) -> ConnectionRun {
    let key = (owner, connection_id.to_string());
    let mut runs = connection_runs()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    *runs.entry(key).or_insert(0) += 1;
    ConnectionRun {
        owner,
        connection_id: connection_id.to_string(),
    }
}

impl Drop for ConnectionRun {
    fn drop(&mut self) {
        let key = (self.owner, self.connection_id.clone());
        let mut runs = connection_runs()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let Some(count) = runs.get_mut(&key) else {
            return;
        };
        *count = count.saturating_sub(1);
        if *count == 0 {
            runs.remove(&key);
        }
    }
}

fn install_transaction_observer() {
    static INSTALLED: OnceLock<()> = OnceLock::new();
    let _ = INSTALLED.get_or_init(|| {
        crate::drivers::postgres::session::set_transaction_observer(note_transaction);
    });
}

fn note_transaction(session_key: &str, in_transaction: bool) {
    let mut sessions = sessions().lock().unwrap_or_else(|error| error.into_inner());
    let Some(session) = sessions.get_mut(session_key) else {
        return;
    };
    session.in_transaction = in_transaction;
    session.saw_transaction |= in_transaction;
    session.observed = true;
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
) -> SessionRun {
    install_transaction_observer();
    let key = key(owner, connection_id, tab_id);
    let caller_key =
        crate::application::read_only::current_caller().map(|caller| caller.key().to_string());
    let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let session = sessions.entry(key.clone()).or_insert_with(|| Session {
        owner,
        connection_id: connection_id.to_string(),
        caller_key: caller_key.clone(),
        tab_id: tab_id.to_string(),
        driver,
        active_runs: 0,
        saw_transaction: false,
        in_transaction: false,
        observed: false,
    });
    // A session created by another window keeps that window's key. Overwriting
    // it would point roll back at the new window and leave the window that
    // still holds the grant unable to reach the transaction. The browser keeps
    // its window id for the page session, so a reload of that window still matches.
    if session.caller_key.is_none() {
        session.caller_key = caller_key;
    }
    session.active_runs += 1;
    SessionRun { key }
}

impl SessionRun {
    pub fn key(&self) -> &str {
        &self.key
    }
}

impl Drop for SessionRun {
    fn drop(&mut self) {
        let mut sessions = sessions().lock().unwrap_or_else(|error| error.into_inner());
        let Some(session) = sessions.get_mut(&self.key) else {
            return;
        };
        session.active_runs = session.active_runs.saturating_sub(1);
        if session.active_runs == 0 && !session.saw_transaction && !session.in_transaction {
            sessions.remove(&self.key);
        }
    }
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
        let outcome = sessions.get_mut(&key).map(|session| {
            // A driver observation was recorded under the session lock. A report
            // that arrives late must not replace it with an older flag.
            // The active-run count belongs to `SessionRun`, so cancellation
            // still clears it when this report never runs.
            if !session.observed {
                session.in_transaction = in_transaction;
                session.saw_transaction |= in_transaction;
            }
            session.in_transaction
        });
        drop(sessions);
        let Some(visible) = outcome else {
            emit_state(runtime, owner, tab_id, in_transaction);
            return;
        };
        emit_state(runtime, owner, tab_id, visible);
        return;
    }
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
    take_matching_filtered(owner, connection_id, None)
}

fn take_matching_filtered(
    owner: Option<Uuid>,
    connection_id: Option<&str>,
    caller_key: Option<&str>,
) -> Vec<(String, Session)> {
    let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let keys: Vec<_> = sessions
        .iter()
        .filter(|(_, session)| {
            session.owner == owner
                && connection_id.is_none_or(|id| session.connection_id == id)
                && caller_key.is_none_or(|key| session.caller_key.as_deref() == Some(key))
        })
        .map(|(key, _)| key.clone())
        .collect();
    keys.into_iter()
        .filter_map(|key| sessions.remove(&key).map(|session| (key, session)))
        .collect()
}

fn connection_run_active(owner: Option<Uuid>, connection_id: &str) -> bool {
    connection_runs()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .get(&(owner, connection_id.to_string()))
        .is_some_and(|count| *count > 0)
}

/// A query is in flight, or the last report left a transaction open.
pub fn connection_busy(owner: Option<Uuid>, connection_id: &str) -> bool {
    let session_busy = sessions()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .values()
        .any(|session| {
            session.owner == owner
                && session.connection_id == connection_id
                && (session.active_runs > 0 || session.in_transaction)
        });
    session_busy || connection_run_active(owner, connection_id)
}

pub fn connection_has_active_run(owner: Option<Uuid>, connection_id: &str) -> bool {
    let session_busy = sessions()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .values()
        .any(|session| {
            session.owner == owner
                && session.connection_id == connection_id
                && session.active_runs > 0
        });
    session_busy || connection_run_active(owner, connection_id)
}

/// Roll back pinned sessions for one window and connection.
///
/// PostgreSQL `release_session` rolls the pinned transaction back. Drivers
/// without a pinned session no-op.
pub struct DetachedSessions {
    owner: Option<Uuid>,
    items: Vec<(String, Session)>,
}

impl DetachedSessions {
    pub async fn rollback(self, runtime: &RuntimeContext) {
        for (key, session) in self.items {
            emit_state(runtime, self.owner, &session.tab_id, false);
            session.driver.release_session(&key).await;
        }
    }
}

/// Remove matching sessions now, so the caller can hold another lock across
/// the decision and the selection. [`DetachedSessions::rollback`] does the I/O.
pub fn detach_matching(
    owner: Option<Uuid>,
    connection_id: &str,
    caller_key: Option<&str>,
) -> DetachedSessions {
    // Web windows share an authenticated session id. Roll back only the window
    // that asked. Desktop windows share `owner == None` and stay together.
    let items = if caller_key.is_some_and(|key| key.starts_with("web:")) {
        take_matching_filtered(owner, Some(connection_id), caller_key)
    } else {
        take_matching(owner, Some(connection_id))
    };
    DetachedSessions { owner, items }
}

pub async fn rollback_connection(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    connection_id: &str,
    caller_key: Option<&str>,
) {
    detach_matching(owner, connection_id, caller_key)
        .rollback(runtime)
        .await;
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
