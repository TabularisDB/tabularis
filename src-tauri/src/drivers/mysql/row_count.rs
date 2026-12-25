//! Counts a result by reading it, for a query that `SELECT COUNT(*) FROM
//! (<query>)` cannot wrap: MySQL refuses a derived table whose columns repeat
//! a name (error 1060), as `SELECT a.id, b.id` or `SELECT *` over a JOIN do.

use futures::TryStreamExt as _;
use sqlx::mysql::MySqlDatabaseError;
use sqlx::{Executor as _, MySqlConnection};

use super::cancel::{is_stopped, within_query_timeout};
use super::stmt_classify::is_single_statement;
use super::tab_session::ROLLBACK;
use super::{acquire_mysql_conn, force_text_protocol};
use crate::drivers::common::build_count_query;
use crate::models::ConnectionParams;

/// MySQL's `ER_DUP_FIELDNAME`.
const DUPLICATE_COLUMN_NAME: u16 = 1060;

/// Counts the rows `query` returns when MySQL refuses its `COUNT(*)` wrapper
/// for repeated column names, on a pooled connection, under the query
/// timeout. `Ok(None)` otherwise, or when any step fails; `Err` when the
/// timeout stops it. On a failure that connection is closed rather than
/// returned to the pool.
pub async fn count_rows(
    params: &ConnectionParams,
    query: &str,
    schema: Option<&str>,
) -> Result<Option<u64>, String> {
    let Ok(mut run) = acquire_mysql_conn(params, schema).await else {
        return Ok(None);
    };
    let killer = run.killer();
    let counted = count_read_only(run.conn(), query, params);
    match within_query_timeout(params, killer, counted).await {
        Ok(Ok(count)) => {
            run.release();
            Ok(count)
        }
        Ok(Err(e)) | Err(e) => {
            log::warn!("MySQL: counting a result by reading it failed: {e}");
            run.detach();
            if is_stopped(&e) {
                Err(e)
            } else {
                Ok(None)
            }
        }
    }
}

/// [`count_rows`] on `conn`, inside `START TRANSACTION READ ONLY` then
/// rolled back: a function the query calls that writes is refused (1792).
/// The rollback names its chaining, so `completion_type` can neither open a
/// new read-only transaction nor close the connection.
async fn count_read_only(
    conn: &mut MySqlConnection,
    query: &str,
    params: &ConnectionParams,
) -> Result<Option<u64>, String> {
    run_sql(conn, "START TRANSACTION READ ONLY").await?;
    let mut count = None;
    if wrapper_repeats_a_column(conn, query).await? {
        count = Some(count_streamed_rows(conn, query, params).await?);
    }
    run_sql(conn, ROLLBACK).await?;
    Ok(count)
}

async fn run_sql(conn: &mut MySqlConnection, sql: &str) -> Result<(), String> {
    conn.execute(sqlx::raw_sql(sql))
        .await
        .map(drop)
        .map_err(|e| e.to_string())
}

/// Whether the server refuses `SELECT COUNT(*) FROM (<query>)` with error
/// 1060, read from its error number: the message can quote the query.
/// The server checks the derived table's names before running it. Any other
/// error is returned, so a timeout that stops the check reports itself.
async fn wrapper_repeats_a_column(conn: &mut MySqlConnection, query: &str) -> Result<bool, String> {
    let wrapped = build_count_query(query);
    match conn.execute(sqlx::raw_sql(&wrapped)).await {
        Ok(_) => Ok(false),
        Err(e) if is_duplicate_column_name(&e) => Ok(true),
        Err(e) => Err(e.to_string()),
    }
}

pub(super) fn is_duplicate_column_name(error: &sqlx::Error) -> bool {
    error
        .as_database_error()
        .and_then(|e| e.try_downcast_ref::<MySqlDatabaseError>())
        .is_some_and(|e| is_duplicate_column_number(e.number()))
}

/// Split out for tests: sqlx cannot build a `MySqlDatabaseError`.
pub(super) fn is_duplicate_column_number(number: u16) -> bool {
    number == DUPLICATE_COLUMN_NAME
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
