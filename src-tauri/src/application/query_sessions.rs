//! Database tab sessions are namespaced independently of authenticated browser sessions.
use crate::drivers::driver_trait::DatabaseDriver;
use crate::runtime::RuntimeContext;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;
use uuid::Uuid;

mod idle;
mod operation;
mod pending;
mod run;
pub use idle::{start_sweep as watch_idle_transactions, MANUAL_COMMIT_IDLE_TIMEOUT};
use operation::{OperationKind, Outcome, SessionState};
pub use operation::{
    SessionOperation, IDLE_ROLLBACK_IN_PROGRESS, SESSION_CLOSING, TRANSACTION_ENDING,
};
pub use pending::{PendingChange, StatementOutcome};
pub use run::{manual_commit_run, SessionRun};

struct Session {
    /// Tells this session apart from one created later under the same key.
    instance: u64,
    owner: Option<Uuid>,
    connection_id: String,
    tab_id: String,
    driver: Arc<dyn DatabaseDriver>,
    active_runs: usize,
    saw_transaction: bool,
    /// The mode the open transaction runs in, or of the latest run when none
    /// is open. A run that does not say Manual commit (a page fetch) joins an
    /// open or starting transaction without changing its mode.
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
    /// Runs in flight, in either mode. Reads are not counted.
    runs: usize,
    /// Manual commit runs in flight, which may open a transaction or write in
    /// it at any moment. Reads and auto-commit runs are not counted.
    manual_runs: usize,
    /// A Commit or a Rollback runs: new operations are refused.
    ending: bool,
    /// An idle rollback holds the session: new operations are refused.
    idle_rollback: bool,
    /// The tab went away while an operation used the session: it is released
    /// once the last one ends, and refuses new ones meanwhile.
    release_when_idle: bool,
    /// DDL ran inside a transaction that is still open, so `schema-changed`
    /// has not gone out yet (see `schema_changes::settle`).
    pending_schema_change: bool,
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
    let session = sessions
        .entry(key.clone())
        .or_insert_with(|| Session::new(owner, connection_id, tab_id, driver));
    let mode = session.mode_for(manual_commit);
    let kind = OperationKind::Run {
        manual_commit: mode,
    };
    let run = operation::start(&key, session, kind)?;
    session.manual_commit = mode;
    session.last_activity = Instant::now();
    Ok(run)
}

/// Hold a tab session for a read that runs inside it (a count), so an idle
/// rollback cannot end the transaction under it. A tab with no session has
/// nothing to hold.
pub fn hold_for_read(
    owner: Option<Uuid>,
    connection_id: &str,
    tab_id: &str,
) -> Result<Option<SessionOperation>, String> {
    let key = key(owner, connection_id, tab_id);
    let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let Some(session) = sessions.get_mut(&key) else {
        return Ok(None);
    };
    let read = operation::start(&key, session, OperationKind::Read)?;
    session.last_activity = Instant::now();
    Ok(Some(read))
}

impl Session {
    fn new(
        owner: Option<Uuid>,
        connection_id: &str,
        tab_id: &str,
        driver: Arc<dyn DatabaseDriver>,
    ) -> Self {
        static INSTANCES: AtomicU64 = AtomicU64::new(0);
        Self {
            instance: INSTANCES.fetch_add(1, Ordering::Relaxed),
            owner,
            connection_id: connection_id.to_string(),
            tab_id: tab_id.to_string(),
            driver,
            active_runs: 0,
            saw_transaction: false,
            manual_commit: false,
            in_transaction: false,
            pending_statements: 0,
            last_activity: Instant::now(),
            issued: 0,
            applied: 0,
            generation: 0,
            runs: 0,
            manual_runs: 0,
            ending: false,
            idle_rollback: false,
            release_when_idle: false,
            pending_schema_change: false,
        }
    }

    /// The mode a new run gives the session. While a transaction is open, or
    /// may be opening in a run still in flight, Manual commit sticks: a run
    /// that does not ask for it joins that transaction.
    fn mode_for(&self, manual_commit: bool) -> bool {
        let busy = self.in_transaction || self.active_runs > 0;
        manual_commit || (busy && self.manual_commit)
    }

    /// A Manual commit run in flight may open a transaction, or write in the
    /// open one, at any moment.
    fn manual_run_in_flight(&self) -> bool {
        self.manual_runs > 0
    }

    /// The statements to ask about before the tab goes away: a run in flight
    /// counts as one until it reports.
    fn pending_for_close(&self) -> usize {
        if self.manual_run_in_flight() {
            self.pending_statements.max(1)
        } else {
            self.pending_statements
        }
    }
}

/// Records a finished run on its tab and says whether `schema-changed` is due.
/// A run that ended a transaction releases what the tab held, even when a new
/// transaction is already open.
///
/// A run without a tab session, or one whose session is gone, cannot be
/// inside a transaction we track, so its change is announced at once.
fn settle_schema_run(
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

/// End a run with the transaction state the driver reported (`None` when it
/// could not tell), settle its schema change, and tell the editor the
/// session's state.
pub(super) fn report(
    runtime: &RuntimeContext,
    run: SessionOperation,
    in_transaction: Option<bool>,
    change: PendingChange,
    schema: super::schema_changes::Run,
) {
    let (owner, connection_id) = (run.owner, run.connection_id.clone());
    let announce = settle_schema_run(
        owner,
        &connection_id,
        Some(&run.tab_id),
        schema,
        in_transaction.unwrap_or(false),
    );
    let outcome = Outcome {
        in_transaction,
        change,
        activity: true,
    };
    finish_and_publish(runtime, run, outcome, |state| {
        if state.manual_commit && state.in_transaction {
            idle::start_sweep(runtime);
        }
    });
    if announce {
        super::queries::emit_schema_changed(runtime, owner, &connection_id);
    }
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
        if state.schema_changed {
            super::queries::emit_schema_changed(runtime, owner, &connection_id);
        }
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
/// transaction. Refused while a statement runs in the tab: ending the
/// transaction under it would leave its effect on the wrong side.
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
            Some(session) => Some((start_end(&key, session)?, session.driver.clone())),
            None => None,
        }
    };
    let Some((ending, driver)) = started else {
        emit_state(runtime, owner, TabState::closed(connection_id, tab_id));
        return Ok(());
    };
    // Its own task: a caller that stops waiting (a web request past its
    // deadline) must not leave a commit that reached the driver unrecorded.
    let runtime = runtime.clone();
    tokio::spawn(async move {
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
            activity: true,
        };
        finish_and_publish(&runtime, ending, ended, |_| {});
        outcome
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Why a Commit or a Rollback is refused while the tab runs a statement.
pub const STATEMENT_RUNNING: &str =
    "A statement is still running in this tab. Wait for it to finish, then try again.";

fn start_end(key: &str, session: &mut Session) -> Result<SessionOperation, String> {
    if session.active_runs > 0 && !session.idle_rollback {
        return Err(STATEMENT_RUNNING.to_string());
    }
    operation::start(key, session, OperationKind::End)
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

/// The open transactions of `owner`'s tabs on a connection. A tab with a
/// Manual commit run in flight counts as open with at least one statement
/// pending, even before its first run reported: closing it must not skip
/// the question.
pub fn open_transactions(owner: Option<Uuid>, connection_id: &str) -> Vec<OpenTransaction> {
    let sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
    sessions
        .values()
        .filter(|session| {
            session.owner == owner
                && session.connection_id == connection_id
                && !session.release_when_idle
                && (session.in_transaction || session.manual_run_in_flight())
        })
        .map(|session| OpenTransaction {
            session_id: session.tab_id.clone(),
            connection_id: session.connection_id.clone(),
            in_transaction: true,
            pending_statements: session.pending_for_close(),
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
    let release = {
        let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
        let release = detach(&mut sessions, &key);
        // Told under the lock, while the key is still reserved: a session
        // created under it once the release ends must not be reported closed.
        emit_state(runtime, owner, TabState::closed(connection_id, tab_id));
        release
    };
    if let Some(release) = release {
        let _ = release.start().await;
    }
    Ok(())
}

/// A tab session taken away from its tab: released now, or marked to be
/// released when the operation still using it ends.
struct Detached {
    owner: Option<Uuid>,
    connection_id: String,
    tab_id: String,
    key: String,
    instance: u64,
    release: Option<Release>,
}

/// Releasing a session whose tab went away. The session stays in the table,
/// refusing new operations, until the driver released it: a new session
/// under the same key could otherwise reach the driver first and have its
/// transaction ended by this release.
struct Release {
    key: String,
    instance: u64,
    driver: Arc<dyn DatabaseDriver>,
}

impl Release {
    fn of(key: &str, session: &Session) -> Self {
        Self {
            key: key.to_string(),
            instance: session.instance,
            driver: session.driver.clone(),
        }
    }

    /// Run the release in its own task: a caller that stops waiting (a web
    /// request past its deadline) neither cancels it nor leaves the session
    /// reserved for good.
    fn start(self) -> tokio::task::JoinHandle<()> {
        tokio::spawn(self.run())
    }

    async fn run(self) {
        self.driver.release_session(&self.key).await;
        let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
        if sessions
            .get(&self.key)
            .is_some_and(|session| session.instance == self.instance)
        {
            sessions.remove(&self.key);
        }
        drop(sessions);
        released().notify_waiters();
    }
}

/// Signalled each time a release removed its session.
fn released() -> &'static tokio::sync::Notify {
    static RELEASED: OnceLock<tokio::sync::Notify> = OnceLock::new();
    RELEASED.get_or_init(tokio::sync::Notify::new)
}

/// Wait until the session `instance` of `key` left the table, released now
/// or once the operation still using it ended.
async fn wait_released(key: &str, instance: u64) {
    loop {
        let notified = released().notified();
        tokio::pin!(notified);
        // Registered before the check, so a release in between wakes it.
        notified.as_mut().enable();
        let gone = !sessions()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key)
            .is_some_and(|session| session.instance == instance);
        if gone {
            return;
        }
        notified.await;
    }
}

fn take_matching(
    owner: Option<Uuid>,
    connection_id: Option<&str>,
    announce: Option<&RuntimeContext>,
) -> Vec<Detached> {
    detach_where(
        |session| {
            session.owner == owner && connection_id.is_none_or(|id| session.connection_id == id)
        },
        announce,
    )
}

/// Detach every session `matches` selects, except those already being
/// released, and tell the editor through `announce` that their tabs are
/// closed.
fn detach_where(
    matches: impl Fn(&Session) -> bool,
    announce: Option<&RuntimeContext>,
) -> Vec<Detached> {
    detach_in(
        &mut sessions().lock().unwrap_or_else(|e| e.into_inner()),
        matches,
        announce,
    )
}

/// The closed state is published under the session lock, while each key is
/// still reserved: once the lock is released, a busy session can end, be
/// released, and its key be taken by a new session that the event would
/// then report closed.
fn detach_in(
    sessions: &mut HashMap<String, Session>,
    matches: impl Fn(&Session) -> bool,
    announce: Option<&RuntimeContext>,
) -> Vec<Detached> {
    let keys: Vec<_> = sessions
        .iter()
        .filter(|(_, session)| !session.release_when_idle && matches(session))
        .map(|(key, session)| {
            (
                key.clone(),
                session.instance,
                session.owner,
                session.connection_id.clone(),
                session.tab_id.clone(),
            )
        })
        .collect();
    keys.into_iter()
        .map(|(key, instance, owner, connection_id, tab_id)| {
            let detached = Detached {
                release: detach(sessions, &key),
                owner,
                connection_id,
                tab_id,
                key,
                instance,
            };
            if let Some(runtime) = announce {
                let closed = TabState::closed(&detached.connection_id, &detached.tab_id);
                emit_state(runtime, detached.owner, closed);
            }
            detached
        })
        .collect()
}

/// Mark a session whose tab goes away, and return its release when it can
/// run now. A session an operation still uses is released when the last one
/// ends; one already marked is being released.
fn detach(sessions: &mut HashMap<String, Session>, key: &str) -> Option<Release> {
    let session = sessions.get_mut(key)?;
    if session.release_when_idle {
        return None;
    }
    session.release_when_idle = true;
    (session.active_runs == 0).then(|| Release::of(key, session))
}

impl Detached {
    fn release_in_background(&mut self) {
        if let Some(release) = self.release.take() {
            release.start();
        }
    }
}

/// Returns how many tab sessions were released, or will be once the
/// operation still using them ends.
pub async fn release_connection(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    connection_id: &str,
) -> usize {
    let released = take_matching(owner, Some(connection_id), Some(runtime));
    let count = released.len();
    for mut detached in released {
        detached.release_in_background();
    }
    count
}

pub fn clear_owner(owner: Uuid) {
    for mut detached in take_matching(Some(owner), None, None) {
        detached.release_in_background();
    }
}

#[cfg(test)]
mod tests;

/// Release all browser and desktop tab sessions before a machine lifecycle
/// operation returns. A session an operation still uses is released when it
/// ends, like a closing tab, and this waits for that release too, as for a
/// release a closed tab already started. Every session stays reserved until
/// its release returned.
pub async fn release_provisioned_connection(runtime: &RuntimeContext, connection_id: &str) {
    let of_connection = |session: &Session| session.connection_id == connection_id;
    let (mut detached, closing) = {
        let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
        // Sessions a closing tab already releases are waited for, not
        // released again.
        let closing: Vec<_> = sessions
            .iter()
            .filter(|(_, session)| session.release_when_idle && of_connection(session))
            .map(|(key, session)| (key.clone(), session.instance))
            .collect();
        (
            detach_in(&mut sessions, of_connection, Some(runtime)),
            closing,
        )
    };
    for detached in &mut detached {
        detached.release_in_background();
    }
    let detached = detached
        .into_iter()
        .map(|detached| (detached.key, detached.instance));
    for (key, instance) in closing.into_iter().chain(detached) {
        wait_released(&key, instance).await;
    }
}
