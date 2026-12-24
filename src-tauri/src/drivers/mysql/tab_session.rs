//! Editor tab sessions for MySQL and MariaDB.
//!
//! Each run otherwise takes a pooled connection, so a `BEGIN` typed in one
//! run and the `COMMIT` typed in the next landed on different connections.
//! A tab that leaves a transaction open now keeps its connection until the
//! transaction ends (see [`crate::drivers::pinned_sessions`]).
//!
//! In Manual commit the tab's connection runs with `autocommit = 0`, as JDBC
//! does: the server opens a transaction at the first statement, and again
//! after a typed `COMMIT` or a DDL statement that commits implicitly. The
//! state reported is the server's own (`SERVER_STATUS_IN_TRANS`), not a
//! guess from the statement keywords. A connection goes back to the pool
//! with no transaction and with the autocommit it had when taken from it
//! (the pool's startup script may set it), or is closed.

use std::time::{Duration, Instant};

use sqlx::Executor as _;
use tokio::sync::{mpsc, watch, OwnedMutexGuard};

use super::cancel::{InFlight, CANCEL_GRACE};
use super::{acquire_mysql_conn, force_text_protocol, TextProto};
use crate::drivers::driver_trait::{BatchProgressFn, QuerySession};
use crate::drivers::pinned_sessions::{check_pinned_database, PinnedConnection, PinnedSessions};
use crate::models::{BatchStatementResult, ConnectionParams, QueryResult};

static SESSIONS: PinnedSessions<SessionConn> = PinnedSessions::new("MySQL");

/// How long a statement that only manages the session (`SET autocommit`,
/// `COMMIT`, `ROLLBACK`, `DO 0`) may go unanswered before the connection is
/// taken for lost. A dropped tunnel would otherwise hold the tab, or a
/// Disconnect, until the system's TCP timeout.
const CONTROL_TIMEOUT: Duration = Duration::from_secs(30);

/// Why a session statement did not succeed.
enum Failure {
    /// The server answered with an error.
    Rejected(String),
    /// No answer within [`CONTROL_TIMEOUT`]. The statement may still be
    /// running, so the connection can only be closed.
    NoAnswer,
}

impl Failure {
    fn describe(self, sql: &str) -> String {
        match self {
            Self::Rejected(error) => error,
            Self::NoAnswer => format!(
                "{sql} got no answer within {} s, so the connection was closed. \
                 The server rolls back what it had not committed.",
                CONTROL_TIMEOUT.as_secs()
            ),
        }
    }
}

/// What becomes of a run's connection once its statements are done.
#[derive(Debug, PartialEq)]
enum Handoff {
    /// Kept for the tab while its transaction is open.
    Pin,
    /// Rolled back first: no tab to keep it for, and the pool must not
    /// inherit the transaction.
    Discard,
    ReturnToPool,
    /// The connection no longer answers, which ended its transaction.
    Close,
}

fn handoff(in_transaction: Option<bool>, has_slot: bool) -> Handoff {
    match (in_transaction, has_slot) {
        (Some(true), true) => Handoff::Pin,
        (Some(true), false) => Handoff::Discard,
        (Some(false), _) => Handoff::ReturnToPool,
        (None, _) => Handoff::Close,
    }
}

/// The statement that puts the connection's autocommit back on `baseline`,
/// if the server reports it elsewhere.
fn restore_autocommit(baseline: bool, current: bool) -> Option<&'static str> {
    match (baseline, current) {
        (true, false) => Some("SET autocommit = 1"),
        (false, true) => Some("SET autocommit = 0"),
        _ => None,
    }
}

/// A connection a tab's run uses.
pub(super) struct SessionConn {
    run: InFlight,
    /// The autocommit the pool handed the connection out with, which its
    /// startup script may have set. The pool gets it back that way.
    baseline_autocommit: bool,
}

impl SessionConn {
    async fn acquire(params: &ConnectionParams, schema: Option<&str>) -> Result<Self, String> {
        let mut run = acquire_mysql_conn(params, schema).await?;
        let baseline_autocommit = run.conn().autocommit();
        Ok(Self {
            run,
            baseline_autocommit,
        })
    }

    async fn execute(&mut self, sql: &str) -> Result<(), Failure> {
        let run = self.run.conn().execute(sqlx::raw_sql(sql));
        match tokio::time::timeout(CONTROL_TIMEOUT, run).await {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(error)) => Err(Failure::Rejected(error.to_string())),
            Err(_) => Err(Failure::NoAnswer),
        }
    }

    /// Turn autocommit off for a Manual commit statement. Read from the
    /// server, so a typed `SET autocommit = 1` does not outlast its statement.
    async fn start_manual_commit(&mut self) -> Result<(), String> {
        if self.run.conn().autocommit() {
            let sql = "SET autocommit = 0";
            self.execute(sql)
                .await
                .map_err(|failure| failure.describe(sql))?;
        }
        Ok(())
    }

    /// Run one statement under the connection's query timeout. On Stop the
    /// server is asked to stop it, and the run waits for it to end: MySQL
    /// keeps the transaction after `KILL QUERY`, so the tab keeps its own.
    ///
    /// The outer `Err` means the statement did not end: drop the connection.
    async fn run_statement(
        &mut self,
        statement: &Statement<'_>,
        query: &str,
        stop: &mut Stop,
    ) -> Result<Result<QueryResult, String>, String> {
        let killer = self.run.killer();
        let Statement {
            params,
            limit,
            page,
            text,
        } = *statement;
        let run = self
            .run
            .exec_within_query_timeout(params, query, limit, page, text);
        tokio::pin!(run);
        tokio::select! {
            // The statement first, so a Stop never finds it unsent and then
            // lets the wait below run it.
            biased;
            outcome = &mut run => return outcome,
            () = stop.wait() => {}
        }
        killer.kill_query().await;
        tokio::time::timeout(CANCEL_GRACE, run)
            .await
            .unwrap_or_else(|_| {
                Err("The stopped statement did not end, so its connection was closed".to_string())
            })
    }

    /// Whether the connection is inside a transaction after a statement.
    /// An error packet carries no status, so after a failure the state is
    /// read again with a statement that changes nothing: a deadlock, for
    /// one, has rolled the transaction back. `None` when the connection no
    /// longer answers, which ended its transaction.
    async fn in_transaction_after(&mut self, succeeded: bool) -> Option<bool> {
        if !succeeded && !self.refresh_status().await {
            return None;
        }
        Some(self.run.conn().in_transaction())
    }

    /// Read the server status again. A read stopped midway still owes the
    /// rest of its answer, which the next statement reads first and which
    /// ends in the stop's error: only the try after it reads the status.
    async fn refresh_status(&mut self) -> bool {
        match self.execute("DO 0").await {
            Ok(()) => true,
            Err(Failure::Rejected(_)) => self.execute("DO 0").await.is_ok(),
            Err(Failure::NoAnswer) => false,
        }
    }

    /// Give the connection back to the pool with the autocommit it came with,
    /// as the server reports it. Called with no transaction open: on MariaDB,
    /// turning autocommit on commits an open one.
    async fn return_to_pool(mut self) {
        let current = self.run.conn().autocommit();
        if let Some(sql) = restore_autocommit(self.baseline_autocommit, current) {
            if self.execute(sql).await.is_err() {
                self.run.detach();
                return;
            }
        }
        self.run.release();
    }

    /// Hand the connection on as the transaction state says.
    async fn settle(self, slot: Option<&mut Slot>, in_transaction: Option<bool>, database: String) {
        match (handoff(in_transaction, slot.is_some()), slot) {
            (Handoff::Pin, Some(slot)) => slot.pin(self, database),
            (Handoff::Discard | Handoff::Pin, _) => self.discard().await,
            (Handoff::ReturnToPool, _) => self.return_to_pool().await,
            (Handoff::Close, _) => self.run.detach(),
        }
    }
}

impl PinnedConnection for SessionConn {
    async fn discard(mut self) {
        // Its transaction went with it.
        if self.hung_up() {
            self.run.detach();
            return;
        }
        let sql = ROLLBACK;
        match self.execute(sql).await {
            Ok(()) => self.return_to_pool().await,
            Err(failure) => {
                let error = failure.describe(sql);
                log::warn!("MySQL: ROLLBACK while releasing a pinned session failed: {error}");
                self.run.detach();
            }
        }
    }

    fn hung_up(&mut self) -> bool {
        self.run.conn().server_hung_up()
    }
}

pub(super) type Slot = crate::drivers::pinned_sessions::Slot<SessionConn>;

/// The database a run executes on: the schema override routes it to that
/// database's pool.
fn run_database<'a>(params: &'a ConnectionParams, schema: Option<&'a str>) -> &'a str {
    schema.unwrap_or_else(|| params.database.primary())
}

/// Tells a batch task that its caller was dropped: the user pressed Stop.
struct Stop(watch::Receiver<()>);

impl Stop {
    fn requested(&self) -> bool {
        self.0.has_changed().is_err()
    }

    /// Resolves once Stop is requested. Nothing is ever sent: the channel
    /// only closes.
    async fn wait(&mut self) {
        while self.0.changed().await.is_ok() {}
    }
}

/// What every statement of a batch runs with.
#[derive(Clone, Copy)]
struct Statement<'a> {
    params: &'a ConnectionParams,
    limit: Option<u32>,
    page: u32,
    text: TextProto,
}

/// A tab's batch, owned so it can run in a task of its own.
struct Batch {
    params: ConnectionParams,
    queries: Vec<String>,
    limit: Option<u32>,
    page: u32,
    schema: Option<String>,
    session_id: Option<String>,
    manual_commit: bool,
}

impl Batch {
    /// Run the batch, sending each statement's result as it ends. Returns
    /// whether the tab is still inside a transaction afterwards.
    async fn run(
        self,
        results: mpsc::UnboundedSender<BatchStatementResult>,
        mut stop: Stop,
    ) -> Result<bool, String> {
        // Held for the whole run, so an overlapping run from the same tab waits its turn.
        let mut slot = match self.session_id.as_deref() {
            Some(id) => Some(SESSIONS.lock(id).await),
            None => None,
        };
        let schema = self.schema.as_deref();
        let database = run_database(&self.params, schema).to_string();
        if let Some(slot) = slot.as_mut() {
            // Before taking the connection, so its transaction stays intact.
            check_pinned_database(slot.database(), &database, "run")?;
            // The run reports the tab's state afresh.
            slot.take_lost();
        }
        let mut conn = match slot.as_mut().and_then(|slot| slot.take()) {
            Some(conn) => conn,
            // A Stop must not wait for a busy pool with the tab's lock held.
            None => tokio::select! {
                biased;
                conn = SessionConn::acquire(&self.params, schema) => conn?,
                () = stop.wait() => return Ok(false),
            },
        };
        let (in_transaction, ran) = match self.run_statements(&mut conn, &results, &mut stop).await
        {
            Ok(outcome) => outcome,
            Err(error) => {
                // The connection is dropped, and the server rolls its transaction
                // back. A Stop leaves nobody to read the error, so the next Commit
                // is told instead.
                if let (Some(slot), true) = (slot.as_mut(), conn.run.conn().in_transaction()) {
                    slot.mark_lost(format!("The transaction was rolled back: {error}"));
                }
                return Err(error);
            }
        };
        conn.settle(slot.as_deref_mut(), in_transaction, database)
            .await;
        if in_transaction.is_none() && ran < self.queries.len() {
            return Err(format!(
                "The connection was lost after statement {ran}, so the remaining {} did not run. \
                 The server rolls back what it had not committed.",
                self.queries.len() - ran
            ));
        }
        Ok(in_transaction == Some(true))
    }

    /// Run the queries in order on `conn` until Stop. A failed statement is
    /// reported in its result and does not stop the batch. Returns the
    /// transaction state after the last one, and how many statements ran.
    async fn run_statements(
        &self,
        conn: &mut SessionConn,
        results: &mpsc::UnboundedSender<BatchStatementResult>,
        stop: &mut Stop,
    ) -> Result<(Option<bool>, usize), String> {
        let statement = Statement {
            params: &self.params,
            limit: self.limit,
            page: self.page,
            text: TextProto::protocol_only(force_text_protocol(&self.params)),
        };
        let mut in_transaction = Some(conn.run.conn().in_transaction());
        let mut ran = 0;
        for query in &self.queries {
            if self.manual_commit {
                conn.start_manual_commit().await?;
            }
            // After the setup, which a Stop may have arrived during.
            if stop.requested() {
                break;
            }
            let start = Instant::now();
            let outcome = conn.run_statement(&statement, query, stop).await?;
            in_transaction = conn.in_transaction_after(outcome.is_ok()).await;
            // After a Stop nobody is left to read it.
            let _ = results.send(BatchStatementResult::from_outcome(start, outcome));
            ran += 1;
            // The connection no longer answers: the rest cannot run on it.
            if in_transaction.is_none() {
                break;
            }
        }
        Ok((in_transaction, ran))
    }
}

/// `execute_batch` with the tab's connection carried across runs. Returns
/// whether the tab is still inside a transaction afterwards.
///
/// The batch runs in a task of its own. Stop drops this future, and the task
/// then stops the running statement and keeps the connection for the tab
/// instead of closing it, which would roll the transaction back.
pub async fn execute_batch_in_session(
    params: &ConnectionParams,
    queries: &[String],
    limit: Option<u32>,
    page: u32,
    schema: Option<&str>,
    session: Option<QuerySession<'_>>,
    on_progress: Option<&BatchProgressFn>,
) -> Result<(Vec<BatchStatementResult>, bool), String> {
    let batch = Batch {
        params: params.clone(),
        queries: queries.to_vec(),
        limit,
        page,
        schema: schema.map(str::to_owned),
        session_id: session.map(|session| session.id.to_owned()),
        manual_commit: session.is_some_and(|session| session.manual_commit),
    };
    let (sender, mut receiver) = mpsc::unbounded_channel();
    // Dropped with this future, which is how the task learns of a Stop.
    let (_running, stop) = watch::channel(());
    let task = tokio::spawn(batch.run(sender, Stop(stop)));
    let mut results = Vec::with_capacity(queries.len());
    while let Some(result) = receiver.recv().await {
        if let Some(callback) = on_progress {
            callback(results.len(), &result);
        }
        results.push(result);
    }
    let in_transaction = task
        .await
        .map_err(|error| format!("The MySQL session task failed: {error}"))??;
    Ok((results, in_transaction))
}

/// `execute_query` with the tab's connection carried across runs, as a
/// one-statement batch so there is a single session code path.
pub async fn execute_query_in_session(
    params: &ConnectionParams,
    query: &str,
    limit: Option<u32>,
    page: u32,
    schema: Option<&str>,
    session: Option<QuerySession<'_>>,
) -> Result<(QueryResult, bool), String> {
    let queries = [query.to_string()];
    let (mut results, in_transaction) =
        execute_batch_in_session(params, &queries, limit, page, schema, session, None).await?;
    let statement = results
        .pop()
        .ok_or_else(|| "The statement produced no result".to_string())?;
    match (statement.result, statement.error) {
        (Some(result), _) => Ok((result, in_transaction)),
        (None, Some(error)) => Err(error),
        (None, None) => Err("The statement produced no result".to_string()),
    }
}

/// Explicit about chaining, so a server's `completion_type` can neither open
/// a new transaction nor close the connection.
const ROLLBACK: &str = "ROLLBACK AND NO CHAIN NO RELEASE";

/// Commit or roll back the transaction `session_id` holds, and give its
/// connection back to the pool. A tab with no transaction has nothing to
/// end, but a Commit fails when the transaction was rolled back without the
/// tab being told.
/// After a failure the connection stays pinned if the server still reports
/// the transaction open.
async fn end_transaction(session_id: &str, statement: &str, commit: bool) -> Result<(), String> {
    let mut slot = SESSIONS.lock(session_id).await;
    let database = slot.database().unwrap_or_default().to_string();
    let Some(mut conn) = slot.take() else {
        return match slot.take_lost() {
            Some(reason) if commit => Err(reason),
            _ => Ok(()),
        };
    };
    let ended = conn.execute(statement).await;
    let in_transaction = match &ended {
        Err(Failure::NoAnswer) => None,
        _ => conn.in_transaction_after(ended.is_ok()).await,
    };
    conn.settle(Some(&mut *slot), in_transaction, database)
        .await;
    ended.map_err(|failure| failure.describe(statement))
}

pub async fn commit(session_id: &str) -> Result<(), String> {
    end_transaction(session_id, "COMMIT AND NO CHAIN NO RELEASE", true).await
}

pub async fn rollback(session_id: &str) -> Result<(), String> {
    end_transaction(session_id, ROLLBACK, false).await
}

/// Roll back and release the connection pinned to `session_id`, when its
/// tab closes.
pub async fn release(session_id: &str) {
    SESSIONS.release(session_id).await;
}

/// Roll back and release every pinned connection, on shutdown.
pub async fn release_all() {
    SESSIONS.release_all().await;
}

/// A tab pins its connection exactly while its transaction is open.
pub async fn in_transaction(session_id: &str) -> bool {
    SESSIONS.is_pinned(session_id).await
}

/// A read (an export) on the connection pinned to a tab, so it sees the
/// tab's uncommitted changes. It holds the tab's lock until it ends.
///
/// Dropped before [`PinnedRead::finish`], when the export is cancelled, it
/// stops the statement in the background and keeps the transaction, as Stop
/// does for a run.
pub(super) struct PinnedRead(Option<OwnedMutexGuard<Slot>>);

/// Lock `session_id`'s slot for a read on `database`.
pub(super) async fn read(session_id: &str, database: &str) -> Result<PinnedRead, String> {
    let slot = SESSIONS.lock(session_id).await;
    // Before reading, so a tab that switched databases mid-transaction does
    // not export the old database's rows.
    check_pinned_database(slot.database(), database, "export")?;
    Ok(PinnedRead(Some(slot)))
}

impl PinnedRead {
    /// The pinned connection, or `None` when the tab holds no transaction.
    pub(super) fn connection(&mut self) -> Option<&mut sqlx::MySqlConnection> {
        Some(self.run()?.conn())
    }

    /// The pinned connection's run, which can stop its statement.
    pub(super) fn run(&mut self) -> Option<&mut InFlight> {
        Some(&mut self.0.as_mut()?.conn_mut()?.run)
    }

    /// End the read. `completed` is whether every row was read. The
    /// settling runs in a task of its own, so cancelling the export while it
    /// waits cannot drop the connection and its transaction.
    pub(super) async fn finish(mut self, completed: bool) {
        if let Some(slot) = self.0.take() {
            if let Err(error) = tokio::spawn(settle_read(slot, completed)).await {
                log::warn!("MySQL: settling the tab after an export failed: {error}");
            }
        }
    }
}

impl Drop for PinnedRead {
    fn drop(&mut self) {
        let Some(slot) = self.0.take() else {
            return;
        };
        if slot.database().is_none() {
            return;
        }
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                runtime.spawn(settle_read(slot, false));
            }
            // The next use of the connection reads the rest of the rows.
            Err(_) => log::warn!("MySQL: no runtime to stop a cancelled export from"),
        }
    }
}

/// Leave the tab's connection as a read left it, pinned while its
/// transaction is open. The exported SQL may have ended the transaction
/// itself (a procedure that commits). A read that stopped early (an error,
/// a full disk, a cancelled export) may still have rows on the way: the
/// statement is stopped and the rest read off first.
async fn settle_read(mut slot: OwnedMutexGuard<Slot>, completed: bool) {
    let database = slot.database().unwrap_or_default().to_string();
    let Some(mut conn) = slot.take() else {
        return;
    };
    if !completed {
        conn.run.killer().kill_query().await;
    }
    let had_transaction = conn.run.conn().in_transaction();
    let in_transaction = conn.in_transaction_after(completed).await;
    note_lost_transaction(&mut slot, had_transaction, in_transaction);
    conn.settle(Some(&mut *slot), in_transaction, database)
        .await;
}

/// Tells the next Commit that the transaction is gone when the connection
/// stopped answering with it open (`in_transaction` is `None`), as a run does.
fn note_lost_transaction(slot: &mut Slot, had_transaction: bool, in_transaction: Option<bool>) {
    if had_transaction && in_transaction.is_none() {
        slot.mark_lost(
            "The transaction was rolled back: the connection stopped answering during a read"
                .to_string(),
        );
    }
}

#[cfg(test)]
#[path = "tab_session_tests.rs"]
mod tests;
