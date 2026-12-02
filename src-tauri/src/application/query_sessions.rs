//! Database tab sessions are namespaced independently of authenticated browser sessions.
use crate::drivers::driver_trait::DatabaseDriver;
use crate::runtime::RuntimeContext;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;
use uuid::Uuid;

mod idle;
mod pending;
mod run;
pub use idle::MANUAL_COMMIT_IDLE_TIMEOUT;
pub use pending::{PendingChange, StatementOutcome};
pub use run::{manual_commit_run, SessionRun};

struct Session {
    owner: Option<Uuid>,
    connection_id: String,
    tab_id: String,
    driver: Arc<dyn DatabaseDriver>,
    active_runs: usize,
    saw_transaction: bool,
    /// The mode of the latest run. The editor only switches modes while no
    /// transaction is open.
    manual_commit: bool,
    in_transaction: bool,
    /// Statements of the open transaction that wait for a commit.
    pending_statements: usize,
    last_activity: Instant,
}

/// How the editor ends a tab's transaction.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransactionEnd {
    Commit,
    Rollback,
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
    manual_commit: bool,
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
        manual_commit,
        in_transaction: false,
        pending_statements: 0,
        last_activity: Instant::now(),
    });
    session.active_runs += 1;
    session.manual_commit = manual_commit;
    session.last_activity = Instant::now();
    key
}

pub fn report(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    connection_id: &str,
    tab_id: Option<&str>,
    in_transaction: bool,
    change: PendingChange,
) {
    let Some(tab_id) = tab_id else { return };
    let mut pending_statements = 0;
    let mut watch_idle = false;
    {
        let key = key(owner, connection_id, tab_id);
        let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(session) = sessions.get_mut(&key) {
            session.active_runs = session.active_runs.saturating_sub(1);
            session.pending_statements = change.apply(session.pending_statements, in_transaction);
            session.in_transaction = in_transaction;
            session.last_activity = Instant::now();
            pending_statements = session.pending_statements;
            watch_idle = session.manual_commit && in_transaction;
            // Parent tasks may report out of order after the driver releases its lock.
            // Retain tabs that used a transaction until explicit tab/session cleanup.
            session.saw_transaction |= in_transaction;
            if session.active_runs == 0 && !session.saw_transaction {
                sessions.remove(&key);
            }
        }
    }
    if watch_idle {
        idle::start_sweep(runtime);
    }
    let state = TabState {
        tab_id,
        connection_id,
        in_transaction,
        pending_statements,
    };
    emit_state(runtime, owner, state);
}

/// What the editor shows for a tab: its transaction and the statements
/// waiting for a commit. Sent as the `session-transaction-state` event.
#[derive(serde::Serialize)]
struct TabState<'a> {
    #[serde(rename = "session_id")]
    tab_id: &'a str,
    connection_id: &'a str,
    in_transaction: bool,
    pending_statements: usize,
}

impl<'a> TabState<'a> {
    /// A tab with no transaction left.
    fn closed(connection_id: &'a str, tab_id: &'a str) -> Self {
        Self {
            tab_id,
            connection_id,
            in_transaction: false,
            pending_statements: 0,
        }
    }
}

fn emit_state(runtime: &RuntimeContext, owner: Option<Uuid>, state: TabState<'_>) {
    let payload = serde_json::to_value(state).expect("tab state is serializable");
    emit(runtime, owner, "session-transaction-state", payload);
}

fn emit(runtime: &RuntimeContext, owner: Option<Uuid>, event: &str, payload: serde_json::Value) {
    let _ = match owner {
        Some(owner) => runtime.events.emit_to(owner, event, payload),
        None => runtime.events.emit(event, payload),
    };
}

/// Commit or roll back the transaction a tab holds, for the editor's buttons
/// and the question asked when a tab closes. A tab with no session has no
/// transaction, which is not an error.
///
/// After a failure the driver is asked for the real state, which the editor
/// is told before the error returns: a failed `COMMIT` may have ended the
/// transaction.
pub async fn end_transaction(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    connection_id: &str,
    tab_id: &str,
    end: TransactionEnd,
) -> Result<(), String> {
    let key = key(owner, connection_id, tab_id);
    let driver = sessions()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .map(|session| session.driver.clone());
    let Some(driver) = driver else {
        emit_state(runtime, owner, TabState::closed(connection_id, tab_id));
        return Ok(());
    };
    let outcome = match end {
        TransactionEnd::Commit => driver.commit_session(&key).await,
        TransactionEnd::Rollback => driver.rollback_session(&key).await,
    };
    let in_transaction = match &outcome {
        Ok(()) => false,
        Err(_) => driver.session_in_transaction(&key).await.unwrap_or(true),
    };
    let state = TabState {
        tab_id,
        connection_id,
        in_transaction,
        pending_statements: set_state(&key, in_transaction),
    };
    emit_state(runtime, owner, state);
    outcome
}

/// Record a state the host learned outside a run. Returns the pending count.
fn set_state(key: &str, in_transaction: bool) -> usize {
    let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let Some(session) = sessions.get_mut(key) else {
        return 0;
    };
    session.in_transaction = in_transaction;
    if !in_transaction {
        session.pending_statements = 0;
    }
    session.last_activity = Instant::now();
    session.pending_statements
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
    emit_state(runtime, owner, TabState::closed(connection_id, tab_id));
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

/// Returns how many tab sessions were released.
pub async fn release_connection(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    connection_id: &str,
) -> usize {
    let released = take_matching(owner, Some(connection_id));
    let count = released.len();
    for (key, session) in released {
        emit_state(
            runtime,
            owner,
            TabState::closed(connection_id, &session.tab_id),
        );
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
        emit_state(
            runtime,
            session.owner,
            TabState::closed(connection_id, &session.tab_id),
        );
    }
}
