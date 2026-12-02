//! Database tab sessions are namespaced independently of authenticated browser sessions.
use crate::drivers::driver_trait::DatabaseDriver;
use crate::runtime::RuntimeContext;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;
use uuid::Uuid;

mod idle;
mod operation;
mod pending;
mod run;
pub use idle::MANUAL_COMMIT_IDLE_TIMEOUT;
use operation::{Outcome, SessionState};
pub use operation::{SessionOperation, IDLE_ROLLBACK_IN_PROGRESS};
pub use pending::{PendingChange, StatementOutcome};
pub use run::{manual_commit_run, SessionRun};

struct Session {
    owner: Option<Uuid>,
    connection_id: String,
    tab_id: String,
    driver: Arc<dyn DatabaseDriver>,
    active_runs: usize,
    saw_transaction: bool,
    /// The mode the open transaction runs in, or of the latest run when none
    /// is open. A run that does not say Manual commit (a page fetch, a count)
    /// joins an open transaction without changing its mode.
    manual_commit: bool,
    in_transaction: bool,
    /// Statements of the open transaction that wait for a commit.
    pending_statements: usize,
    last_activity: Instant,
    /// Tickets of the operations started on this session, and of the latest
    /// one whose outcome is the session's state (see `operation`).
    issued: u64,
    applied: u64,
    /// Changes each time a transaction of this session ends.
    generation: u64,
    /// An idle rollback holds the session: new operations are refused.
    idle_rollback: bool,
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

/// Start a run in a tab session. Refused while an idle rollback holds the
/// session, so the rollback never discards a statement that just ran.
pub fn register(
    owner: Option<Uuid>,
    connection_id: &str,
    tab_id: &str,
    driver: Arc<dyn DatabaseDriver>,
    manual_commit: bool,
) -> Result<SessionOperation, String> {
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
        issued: 0,
        applied: 0,
        generation: 0,
        idle_rollback: false,
    });
    let run = operation::start(&key, session)?;
    if !session.in_transaction {
        session.manual_commit = manual_commit;
    }
    session.last_activity = Instant::now();
    Ok(run)
}

/// End a run with the transaction state the driver reported (`None` when it
/// could not tell), and tell the editor the session's state.
pub fn report(
    runtime: &RuntimeContext,
    run: SessionOperation,
    in_transaction: Option<bool>,
    change: PendingChange,
) {
    let outcome = Outcome {
        in_transaction,
        change,
    };
    finish_and_publish(runtime, run, outcome, |state| {
        if state.manual_commit && state.in_transaction {
            idle::start_sweep(runtime);
        }
    });
}

/// End `operation` with `outcome` and send the editor the resulting state.
/// `also` runs with that state, under the session lock like the event.
fn finish_and_publish(
    runtime: &RuntimeContext,
    operation: SessionOperation,
    outcome: Outcome,
    also: impl FnOnce(SessionState),
) {
    let owner = operation.owner;
    let (connection_id, tab_id) = (operation.connection_id.clone(), operation.tab_id.clone());
    operation::finish(operation, outcome, |state| {
        emit_state(runtime, owner, TabState::of(&connection_id, &tab_id, state));
        also(state);
    });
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
    fn of(connection_id: &'a str, tab_id: &'a str, state: SessionState) -> Self {
        Self {
            tab_id,
            connection_id,
            in_transaction: state.in_transaction,
            pending_statements: state.pending_statements,
        }
    }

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
    let started = {
        let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
        match sessions.get_mut(&key) {
            Some(session) => Some((operation::start(&key, session)?, session.driver.clone())),
            None => None,
        }
    };
    let Some((ending, driver)) = started else {
        emit_state(runtime, owner, TabState::closed(connection_id, tab_id));
        return Ok(());
    };
    let outcome = match end {
        TransactionEnd::Commit => driver.commit_session(&key).await,
        TransactionEnd::Rollback => driver.rollback_session(&key).await,
    };
    let in_transaction_after = match &outcome {
        Ok(()) => Some(false),
        Err(_) => driver.session_in_transaction(&key).await,
    };
    let ended = Outcome {
        in_transaction: in_transaction_after,
        change: PendingChange::default(),
    };
    finish_and_publish(runtime, ending, ended, |_| {});
    outcome
}

/// A tab transaction as the editor shows it, for a client that lost track of
/// the `session-transaction-state` events (a reconnect, a page reload).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct OpenTransaction {
    pub session_id: String,
    pub connection_id: String,
    pub in_transaction: bool,
    pub pending_statements: usize,
}

/// The open transactions of `owner`'s tabs on a connection.
pub fn open_transactions(owner: Option<Uuid>, connection_id: &str) -> Vec<OpenTransaction> {
    let sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
    sessions
        .values()
        .filter(|session| {
            session.owner == owner
                && session.connection_id == connection_id
                && session.in_transaction
        })
        .map(|session| OpenTransaction {
            session_id: session.tab_id.clone(),
            connection_id: session.connection_id.clone(),
            in_transaction: true,
            pending_statements: session.pending_statements,
        })
        .collect()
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
