//! Stops a running MySQL statement on the server, for the connection's query
//! timeout and for Stop. MySQL has no cancel message on the wire: the stop is
//! `KILL QUERY <id>` sent over a second connection.

use std::time::Duration;

use sqlx::pool::PoolConnection;
use sqlx::{
    Column as _, Connection as _, Executor as _, MySql, MySqlConnection, Pool, Row as _, Type,
};

use crate::commands::TransactionalCancelSignal;
use crate::drivers::cancellable::Cancellable;
use crate::models::{ConnectionParams, QueryResult};

use super::stmt_classify::may_switch_database;
use super::{exec_on_mysql_conn, TextProto};

#[cfg(test)]
mod tests;

fn parse_text_connection_id(value: &str) -> Result<u64, String> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("MySQL connection ID must contain only decimal digits".to_string());
    }
    value
        .parse()
        .map_err(|_| "MySQL connection ID exceeds the unsigned 64-bit range".to_string())
}

/// How long a stopped statement gets to end after `KILL QUERY`, and how long
/// the second connection that sends it may take.
pub(super) const CANCEL_GRACE: Duration = Duration::from_secs(5);

/// Starts the error of a statement the timeout stopped.
const STOPPED_PREFIX: &str = "Query stopped after ";

/// Whether `error` is the timeout stopping a statement.
pub(super) fn is_stopped(error: &str) -> bool {
    error.starts_with(STOPPED_PREFIX)
}

/// A pooled connection a run is using, with the server's id for it.
///
/// Call [`Self::release`] once the run is done to return the connection to
/// the pool. If the run is dropped first (Stop, or an error path), the server
/// is asked to stop the running statement and the connection is closed
/// rather than returned, so the next borrower never waits on the old statement.
pub(crate) struct InFlight {
    conn: Option<PoolConnection<MySql>>,
    killer: Killer,
    /// A `USE` may have run, so the connection may be on another database.
    switched_database: bool,
}

impl InFlight {
    /// Takes the connection's id from the handshake the server opened it
    /// with, so a run starts without asking for it.
    pub(crate) fn new(conn: PoolConnection<MySql>, pool: &Pool<MySql>) -> Self {
        let announced_id = conn.handshake_connection_id();
        Self {
            conn: Some(conn),
            switched_database: false,
            killer: Killer {
                pool: pool.clone(),
                announced_id,
            },
        }
    }

    pub(crate) fn conn(&mut self) -> &mut MySqlConnection {
        self.conn
            .as_mut()
            .expect("connection taken only by release or drop")
    }

    pub(super) fn killer(&self) -> Killer {
        self.killer.clone()
    }

    /// Gives the connection back to the pool. One that may have run `USE` is closed
    /// instead: whatever takes it next (a grid save) names tables without a
    /// database and would hit the one it was switched to.
    pub(super) fn release(mut self) {
        if let Some(mut conn) = self.conn.take() {
            if self.switched_database {
                conn.close_on_drop();
            }
        }
    }

    /// Ends a run whose statement is done, and closes the connection rather
    /// than returning it to the pool.
    pub(crate) fn close(mut self) {
        if let Some(mut conn) = self.conn.take() {
            conn.close_on_drop();
        }
    }

    /// Closes this connection immediately without returning it to the pool.
    pub(super) fn detach(mut self) {
        if let Some(conn) = self.conn.take() {
            drop(conn.detach());
        }
    }

    /// Runs one statement under the connection's query timeout. When it runs
    /// over, the server is asked to stop it and it fails with a
    /// "stopped after N s" error.
    ///
    /// The outer `Err` means the statement was still running after
    /// [`CANCEL_GRACE`]: drop this run without releasing it, so the
    /// connection is closed.
    pub(super) async fn exec_within_query_timeout(
        &mut self,
        params: &ConnectionParams,
        query: &str,
        limit: Option<u32>,
        page: u32,
        text: TextProto,
    ) -> Result<Result<QueryResult, String>, String> {
        let killer = self.killer.clone();
        // Before running, so a failed or stopped statement counts too.
        self.switched_database |= may_switch_database(query);
        let run = exec_on_mysql_conn(self.conn(), query, limit, page, text);
        within_query_timeout(params, killer, run).await
    }

    /// [`Self::exec_within_query_timeout`] that also ends when `cancel` is
    /// signalled, see [`until_cancelled`].
    pub(super) async fn exec_until_cancelled(
        &mut self,
        params: &ConnectionParams,
        query: &str,
        limit: Option<u32>,
        text: TextProto,
        cancel: &TransactionalCancelSignal,
    ) -> (Result<Cancellable<QueryResult>, String>, bool) {
        let killer = self.killer.clone();
        let run = self.exec_within_query_timeout(params, query, limit, 1, text);
        until_cancelled(cancel, killer, run).await
    }
}

/// Runs `run`, a statement on the connection `killer` stops, until it ends or
/// `cancel` is signalled. The server is then asked to stop it, and it gets
/// [`CANCEL_GRACE`] to end.
///
/// `run` answers as [`within_query_timeout`] does. The flag says whether the
/// statement has ended. If not, drop the run's [`InFlight`] without releasing
/// it, so the connection is closed.
pub(super) async fn until_cancelled<T>(
    cancel: &TransactionalCancelSignal,
    killer: Killer,
    run: impl std::future::Future<Output = Result<Result<T, String>, String>>,
) -> (Result<Cancellable<T>, String>, bool) {
    tokio::pin!(run);
    let ended = tokio::select! {
        biased;
        ended = &mut run => ended,
        _ = cancel.notified() => {
            killer.kill_query().await;
            match tokio::time::timeout(CANCEL_GRACE, run).await {
                // A result that arrives after the kill may have been cut short
                // by it: `SELECT SLEEP(n)` returns 1 instead of failing. The
                // statement has ended either way, so don't pass it on.
                Ok(Ok(Ok(_))) => return (Ok(Cancellable::Stopped), true),
                Ok(Ok(Err(e))) if is_query_interrupted(&e) => {
                    return (Ok(Cancellable::Stopped), true);
                }
                Ok(Err(e)) => return (Ok(Cancellable::Unconfirmed(e)), false),
                // Failed for its own reason before the kill landed.
                Ok(ended) => ended,
                Err(_) => {
                    let reason = format!(
                        "the server did not end the statement within {} s of KILL QUERY, so the connection was closed",
                        CANCEL_GRACE.as_secs()
                    );
                    return (Ok(Cancellable::Unconfirmed(reason)), false);
                }
            }
        }
    };
    match ended {
        Ok(outcome) => (outcome.map(Cancellable::Finished), true),
        Err(e) => (Err(e), false),
    }
}

/// Runs `run`, a statement on the connection `killer` stops, under the
/// connection's query timeout. When it runs over, the server is asked to stop
/// it and it fails with a "stopped after N s" error.
///
/// The outer `Err` means the statement was still running after
/// [`CANCEL_GRACE`]: drop the run's [`InFlight`] without releasing it, so the
/// connection is closed.
pub(super) async fn within_query_timeout<T>(
    params: &ConnectionParams,
    killer: Killer,
    run: impl std::future::Future<Output = Result<T, String>>,
) -> Result<Result<T, String>, String> {
    let Some(timeout) = crate::pool_manager::query_timeout(params) else {
        return Ok(run.await);
    };
    tokio::pin!(run);
    if let Ok(outcome) = tokio::time::timeout(timeout, &mut run).await {
        return Ok(outcome);
    }
    killer.kill_query().await;
    let stopped = format!(
        "{STOPPED_PREFIX}{} s by the connection's query timeout",
        timeout.as_secs()
    );
    match tokio::time::timeout(CANCEL_GRACE, run).await {
        // Finished between the timeout and the kill.
        Ok(Ok(result)) => Ok(Ok(result)),
        Ok(Err(e)) if is_query_interrupted(&e) => Ok(Err(stopped)),
        // Failed for its own reason before the kill landed.
        Ok(Err(e)) => Ok(Err(e)),
        Err(_) => Err(format!(
            "{stopped}. The server did not confirm the stop, so the connection was closed."
        )),
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        let Some(conn) = self.conn.take() else {
            return;
        };
        // Closing the connection alone does not stop the statement: the
        // server keeps running it until it next writes to the client.
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                runtime.spawn(self.killer.clone().kill_query());
            }
            Err(_) => log::warn!("MySQL: no runtime to send KILL QUERY from"),
        }
        drop(conn.detach());
    }
}

#[derive(Clone)]
pub(super) struct Killer {
    pool: Pool<MySql>,
    /// The connection id from the handshake: 32 bits, which is the low half
    /// of the id on a server whose ids are wider. See [`full_connection_id`].
    announced_id: u32,
}

impl Killer {
    /// Sends `KILL QUERY` over a new connection built from the pool's options,
    /// so a full pool can't hold it up. Failures are logged: the caller closes
    /// the connection either way.
    pub(super) async fn kill_query(self) {
        let options = self.pool.connect_options();
        let announced_id = self.announced_id;
        let kill = async {
            let mut conn = MySqlConnection::connect_with(&options).await?;
            if let Some(id) = full_connection_id(&mut conn, announced_id).await {
                conn.execute(sqlx::raw_sql(&format!("KILL QUERY {id}")))
                    .await?;
            }
            conn.close().await
        };
        let sent = match tokio::time::timeout(CANCEL_GRACE, kill).await {
            Ok(sent) => sent.map_err(|e| e.to_string()),
            Err(_) => Err(format!("no answer within {} s", CANCEL_GRACE.as_secs())),
        };
        if let Err(e) = sent {
            log::warn!("MySQL: KILL QUERY {announced_id} failed: {e}");
        }
    }
}

/// The id to `KILL` for the connection whose handshake announced
/// `announced_id`, or `None` when no single connection can be told apart.
///
/// The handshake carries 32 bits. MariaDB, and MySQL before 5.7, count
/// connections in 64, so past 2^32 connections the announced id is the low
/// half of the real one and may equal the whole id of an older connection.
/// The process list names the real one: it always shows the user's own
/// connections, and this one is the user's.
///
/// A list that cannot be read, or that shows no match (a proxy answers it
/// from a backend, with other ids), leaves the announced id, which is what
/// the server then goes by.
async fn full_connection_id(conn: &mut MySqlConnection, announced_id: u32) -> Option<u64> {
    let lookup = format!(
        "SELECT CAST(ID AS UNSIGNED) FROM information_schema.PROCESSLIST \
         WHERE ID & 4294967295 = {announced_id}"
    );
    let ids: Vec<u64> = match conn.fetch_all(sqlx::raw_sql(&lookup)).await {
        Ok(rows) => {
            let mut ids = Vec::with_capacity(rows.len());
            for row in rows {
                let column = row.try_column(0).ok()?;
                let id = if <&str as Type<MySql>>::compatible(column.type_info()) {
                    parse_text_connection_id(row.try_get(0).ok()?).ok()?
                } else {
                    row.try_get(0).ok()?
                };
                ids.push(id);
            }
            ids
        }
        Err(e) => {
            log::debug!("MySQL: process list unreadable, using the announced id: {e}");
            return Some(u64::from(announced_id));
        }
    };
    pick_connection_id(&ids, announced_id)
}

/// Chooses among the process list's matches for `announced_id`. Two matches
/// cannot be told apart, and killing the wrong one would stop someone else's
/// statement.
pub(super) fn pick_connection_id(matches: &[u64], announced_id: u32) -> Option<u64> {
    match matches {
        [] => Some(u64::from(announced_id)),
        [id] => Some(*id),
        _ => {
            log::warn!(
                "MySQL: {} connections share the announced id {announced_id}; not sending KILL QUERY",
                matches.len()
            );
            None
        }
    }
}

/// Whether a statement error is the server's "Query execution was
/// interrupted" (error 1317), which `KILL QUERY` produces. The error arrives
/// as sqlx's display text: `error returned from database: 1317 (70100): ...`.
fn is_query_interrupted(error: &str) -> bool {
    error.contains("1317 (70100)")
}
