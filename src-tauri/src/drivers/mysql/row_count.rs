//! Counts a result by reading it, for a query that `SELECT COUNT(*) FROM
//! (<query>)` cannot wrap: MySQL refuses a derived table whose columns repeat
//! a name (error 1060), as `SELECT a.id, b.id` or `SELECT *` over a JOIN do.

use futures::TryStreamExt as _;
use sqlx::mysql::MySqlDatabaseError;
use sqlx::{Executor as _, MySqlConnection};

use super::cancel::{within_query_timeout, InFlight};
use super::stmt_classify::is_single_statement;
use super::{acquire_mysql_conn, force_text_protocol, tab_session};
use crate::drivers::common::build_count_query;
use crate::models::ConnectionParams;

/// MySQL's `ER_DUP_FIELDNAME`.
const DUPLICATE_COLUMN_NAME: u16 = 1060;

/// Counts the rows `query` returns when MySQL refuses its `COUNT(*)` wrapper
/// for repeated column names; `None` when the wrapper fails for another
/// reason. Runs in the tab's open transaction when `session_id` holds one,
/// else read-only on a pooled connection. Under the query timeout.
pub async fn count_rows(
    params: &ConnectionParams,
    query: &str,
    schema: Option<&str>,
    session_id: Option<&str>,
) -> Result<Option<u64>, String> {
    if let Some(id) = session_id {
        let database = schema.unwrap_or_else(|| params.database.primary());
        let mut read = tab_session::read(id, database).await?;
        if let Some(run) = read.run() {
            let counted = count_in_savepoint(run, params, query).await;
            read.finish(counted.is_ok()).await;
            return counted;
        }
    }
    count_read_only(params, query, schema).await
}

/// Counts on a pooled connection inside `START TRANSACTION READ ONLY`, even
/// on a writable connection: the refused wrapper never ran the query, so a
/// function it calls that writes is refused here too, rather than committed.
async fn count_read_only(
    params: &ConnectionParams,
    query: &str,
    schema: Option<&str>,
) -> Result<Option<u64>, String> {
    let mut run = acquire_mysql_conn(params, schema).await?;
    run.conn()
        .execute(sqlx::raw_sql("START TRANSACTION READ ONLY"))
        .await
        .map_err(|e| e.to_string())?;
    let counted = run.count_within_query_timeout(params, query).await?;
    // Not released on failure, so the connection is closed instead of pooled.
    if let Err(e) = run.conn().execute(sqlx::raw_sql("ROLLBACK")).await {
        log::warn!("MySQL: ROLLBACK after a read-only count failed: {e}");
        return counted;
    }
    run.release();
    counted
}

/// Counts inside a savepoint that is rolled back, as a read in an open
/// transaction runs, so a write the query makes is undone. Savepoint errors
/// are ignored there too: the count still runs.
async fn count_in_savepoint(
    run: &mut InFlight,
    params: &ConnectionParams,
    query: &str,
) -> Result<Option<u64>, String> {
    run_savepoint_sql(run, params, "SAVEPOINT tabularis_read").await?;
    let counted = run.count_within_query_timeout(params, query).await?;
    for sql in [
        "ROLLBACK TO SAVEPOINT tabularis_read",
        "RELEASE SAVEPOINT tabularis_read",
    ] {
        run_savepoint_sql(run, params, sql).await?;
    }
    counted
}

/// Runs one savepoint statement under the query timeout, as a batch runs it,
/// so a server that stops answering does not hold the tab. Its own error is
/// ignored; `Err` means it did not end, so the connection must be closed.
async fn run_savepoint_sql(
    run: &mut InFlight,
    params: &ConnectionParams,
    sql: &str,
) -> Result<(), String> {
    let killer = run.killer();
    let exec = async {
        let executed = run.conn().execute(sqlx::raw_sql(sql)).await;
        executed.map(drop).map_err(|e| e.to_string())
    };
    within_query_timeout(params, killer, exec).await.map(drop)
}

/// [`count_rows`] on `conn`: streams `query` only once the server refused
/// its wrapper with error 1060.
pub(super) async fn count_on_mysql_conn(
    conn: &mut MySqlConnection,
    query: &str,
    params: &ConnectionParams,
) -> Result<Option<u64>, String> {
    if !wrapper_repeats_a_column(conn, query).await {
        return Ok(None);
    }
    count_streamed_rows(conn, query, params).await.map(Some)
}

/// Whether the server refuses `SELECT COUNT(*) FROM (<query>)` with error
/// 1060, read from its error number: the message can quote the query.
/// The server checks the derived table's names before running it.
async fn wrapper_repeats_a_column(conn: &mut MySqlConnection, query: &str) -> bool {
    let wrapped = build_count_query(query);
    match conn.execute(sqlx::raw_sql(&wrapped)).await {
        Err(sqlx::Error::Database(e)) => e
            .try_downcast_ref::<MySqlDatabaseError>()
            .is_some_and(|e| e.number() == DUPLICATE_COLUMN_NAME),
        _ => false,
    }
}

/// Counts the rows `query` streams back. Each row is dropped as it arrives,
/// undecoded, so memory stays flat however many there are.
async fn count_streamed_rows(
    conn: &mut MySqlConnection,
    query: &str,
    params: &ConnectionParams,
) -> Result<u64, String> {
    // Same protocol choice as `exec_on_mysql_conn`.
    let rows = if force_text_protocol(params) || is_single_statement(query) {
        sqlx::raw_sql(query).fetch(conn)
    } else {
        sqlx::query(query).fetch(conn)
    };
    rows.try_fold(0, |count, _row| async move { Ok(count + 1) })
        .await
        .map_err(|e| e.to_string())
}
