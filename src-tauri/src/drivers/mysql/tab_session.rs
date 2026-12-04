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
//! with no transaction and with autocommit on, or is closed.

use sqlx::Executor as _;

use super::cancel::InFlight;
use super::{acquire_mysql_conn, force_text_protocol, TextProto};
use crate::drivers::driver_trait::{BatchProgressFn, QuerySession};
use crate::drivers::pinned_sessions::{check_pinned_database, PinnedConnection, PinnedSessions};
use crate::models::{BatchStatementResult, ConnectionParams, QueryResult};

static SESSIONS: PinnedSessions<SessionConn> = PinnedSessions::new("MySQL");

/// A connection a tab's run uses, and whether autocommit is off on it.
pub(super) struct SessionConn {
    run: InFlight,
    autocommit_off: bool,
}

impl SessionConn {
    async fn acquire(params: &ConnectionParams, schema: Option<&str>) -> Result<Self, String> {
        Ok(Self {
            run: acquire_mysql_conn(params, schema).await?,
            autocommit_off: false,
        })
    }

    /// The connection itself, for a read on a pinned session.
    pub(super) fn connection(&mut self) -> &mut sqlx::MySqlConnection {
        self.run.conn()
    }

    async fn execute(&mut self, sql: &str) -> Result<(), String> {
        self.run
            .conn()
            .execute(sqlx::raw_sql(sql))
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    /// Turn autocommit off for a Manual commit run.
    async fn start_manual_commit(&mut self) -> Result<(), String> {
        if !self.autocommit_off {
            self.execute("SET autocommit = 0").await?;
            self.autocommit_off = true;
        }
        Ok(())
    }

    /// Whether the connection is inside a transaction after a statement.
    /// An error packet carries no status, so after a failure the state is
    /// read again with a statement that changes nothing: a deadlock, for
    /// one, has rolled the transaction back. `None` when the connection no
    /// longer answers, which ended its transaction.
    async fn in_transaction_after(&mut self, succeeded: bool) -> Option<bool> {
        if !succeeded && self.execute("DO 0").await.is_err() {
            return None;
        }
        Some(self.run.conn().in_transaction())
    }

    /// Give the connection back to the pool with autocommit on. Called with
    /// no transaction open.
    async fn release(mut self) {
        if self.autocommit_off && self.execute("SET autocommit = 1").await.is_err() {
            self.run.detach();
            return;
        }
        self.run.release();
    }

    /// Hand the connection on as the transaction state says: pinned to the
    /// tab while a transaction is open, back to the pool otherwise.
    async fn settle(self, slot: Option<&mut Slot>, in_transaction: Option<bool>, database: String) {
        match (in_transaction, slot) {
            (Some(true), Some(slot)) => slot.pin(self, database),
            // No tab to keep it for: the pool must not inherit the transaction.
            (Some(true), None) => self.discard().await,
            (Some(false), _) => self.release().await,
            (None, _) => self.run.detach(),
        }
    }
}

impl PinnedConnection for SessionConn {
    async fn discard(mut self) {
        match self.execute("ROLLBACK").await {
            Ok(()) => self.release().await,
            Err(e) => {
                log::warn!("MySQL: ROLLBACK while releasing a pinned session failed: {e}");
                self.run.detach();
            }
        }
    }
}

pub(super) type Slot = crate::drivers::pinned_sessions::Slot<SessionConn>;

/// The database a run executes on: the schema override routes it to that
/// database's pool.
fn run_database<'a>(params: &'a ConnectionParams, schema: Option<&'a str>) -> &'a str {
    schema.unwrap_or_else(|| params.database.primary())
}

/// `execute_batch` with the tab's connection carried across runs. Returns
/// whether the tab is still inside a transaction afterwards.
pub async fn execute_batch_in_session(
    params: &ConnectionParams,
    queries: &[String],
    limit: Option<u32>,
    page: u32,
    schema: Option<&str>,
    session: Option<QuerySession<'_>>,
    on_progress: Option<&BatchProgressFn>,
) -> Result<(Vec<BatchStatementResult>, bool), String> {
    // Held for the whole run, so an overlapping run from the same tab waits its turn.
    let mut slot = match session {
        Some(session) => Some(SESSIONS.lock(session.id).await),
        None => None,
    };
    let database = run_database(params, schema).to_string();
    if let Some(slot) = slot.as_ref() {
        // Before taking the connection, so its transaction stays intact.
        check_pinned_database(slot.database(), &database, "run")?;
    }
    let mut conn = match slot.as_mut().and_then(|slot| slot.take()) {
        Some(conn) => conn,
        None => SessionConn::acquire(params, schema).await?,
    };
    if session.is_some_and(|session| session.manual_commit) {
        conn.start_manual_commit().await?;
    }
    let (results, in_transaction) =
        run_statements(&mut conn, params, queries, limit, page, on_progress).await?;
    conn.settle(slot.as_deref_mut(), in_transaction, database)
        .await;
    Ok((results, in_transaction == Some(true)))
}

/// Run `queries` in order on `conn`. A failed statement is reported in its
/// result and does not stop the batch. Returns the transaction state after
/// the last one.
async fn run_statements(
    conn: &mut SessionConn,
    params: &ConnectionParams,
    queries: &[String],
    limit: Option<u32>,
    page: u32,
    on_progress: Option<&BatchProgressFn>,
) -> Result<(Vec<BatchStatementResult>, Option<bool>), String> {
    let text = TextProto::protocol_only(force_text_protocol(params));
    let mut in_transaction = Some(conn.run.conn().in_transaction());
    let mut results = Vec::with_capacity(queries.len());
    for (index, query) in queries.iter().enumerate() {
        let start = std::time::Instant::now();
        let outcome = conn
            .run
            .exec_within_query_timeout(params, query, limit, page, text)
            .await?;
        in_transaction = conn.in_transaction_after(outcome.is_ok()).await;
        let result = BatchStatementResult::from_outcome(start, outcome);
        if let Some(callback) = on_progress {
            callback(index, &result);
        }
        results.push(result);
    }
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

/// Commit or roll back the transaction `session_id` holds, and give its
/// connection back to the pool. A tab with no transaction has nothing to
/// end. After a failure the connection stays pinned if the server still
/// reports the transaction open.
async fn end_transaction(session_id: &str, statement: &str) -> Result<(), String> {
    let mut slot = SESSIONS.lock(session_id).await;
    let database = slot.database().unwrap_or_default().to_string();
    let Some(mut conn) = slot.take() else {
        return Ok(());
    };
    let ended = conn.execute(statement).await;
    let in_transaction = conn.in_transaction_after(ended.is_ok()).await;
    conn.settle(Some(&mut *slot), in_transaction, database)
        .await;
    ended
}

pub async fn commit(session_id: &str) -> Result<(), String> {
    end_transaction(session_id, "COMMIT").await
}

pub async fn rollback(session_id: &str) -> Result<(), String> {
    end_transaction(session_id, "ROLLBACK").await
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

/// Lock `session_id`'s slot for a read on its pinned connection (an
/// export), so it sees the tab's uncommitted changes.
pub(super) async fn lock(session_id: &str) -> tokio::sync::OwnedMutexGuard<Slot> {
    SESSIONS.lock(session_id).await
}

#[cfg(test)]
#[path = "tab_session_tests.rs"]
mod tests;
