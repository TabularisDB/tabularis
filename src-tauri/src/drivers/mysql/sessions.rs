use sqlx::Executor as _;

use crate::models::{ConnectionParams, ServerSession};
use crate::pool_manager::get_mysql_pool;

use super::helpers::{mysql_row_str, mysql_row_str_opt};
use super::{fetch_all_rows, resolve_text_proto};

#[cfg(test)]
#[path = "sessions_tests.rs"]
mod tests;

pub(super) fn parse_mysql_session_id(value: &str) -> Result<u64, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err("Invalid MySQL session ID".to_string());
    }
    trimmed
        .parse::<u64>()
        .map_err(|_| "MySQL session ID exceeds the unsigned 64-bit range".to_string())
}

pub(super) fn seconds_str_to_duration_ms(raw: Option<&str>) -> Option<u64> {
    let parsed = raw?.trim().parse::<i64>().ok()?;
    if parsed < 0 {
        return Some(0);
    }
    (parsed as u64).checked_mul(1000)
}

pub(super) fn parse_is_current_flag(raw: Option<&str>) -> bool {
    matches!(raw.map(str::trim), Some("1" | "true" | "TRUE"))
}

pub(super) fn non_empty_opt(value: Option<String>) -> Option<String> {
    value.and_then(|s| if s.is_empty() { None } else { Some(s) })
}

pub async fn list_server_sessions(params: &ConnectionParams) -> Result<Vec<ServerSession>, String> {
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;
    let rows = fetch_all_rows(
        &pool,
        text,
        "SELECT CAST(ID AS CHAR) AS id, \
         COALESCE(USER, '') AS user, \
         HOST AS host, \
         DB AS db, \
         COMMAND AS command, \
         CAST(TIME AS CHAR) AS time_sec, \
         STATE AS state, \
         INFO AS info, \
         CAST(ID = CONNECTION_ID() AS CHAR) AS is_current \
         FROM information_schema.PROCESSLIST \
         ORDER BY TIME DESC, ID ASC",
        &[],
    )
    .await?;

    Ok(rows
        .iter()
        .map(|row| ServerSession {
            id: mysql_row_str(row, 0),
            user: mysql_row_str(row, 1),
            host: non_empty_opt(mysql_row_str_opt(row, 2)),
            database: non_empty_opt(mysql_row_str_opt(row, 3)),
            command: non_empty_opt(mysql_row_str_opt(row, 4)),
            duration_ms: seconds_str_to_duration_ms(mysql_row_str_opt(row, 5).as_deref()),
            state: non_empty_opt(mysql_row_str_opt(row, 6)),
            query: non_empty_opt(mysql_row_str_opt(row, 7)),
            is_current: parse_is_current_flag(mysql_row_str_opt(row, 8).as_deref()),
        })
        .collect())
}

pub async fn cancel_server_session(
    params: &ConnectionParams,
    session_id: &str,
) -> Result<(), String> {
    let id = parse_mysql_session_id(session_id)?;
    let pool = get_mysql_pool(params).await?;
    pool.execute(sqlx::raw_sql(&format!("KILL QUERY {id}")))
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
}

pub async fn terminate_server_session(
    params: &ConnectionParams,
    session_id: &str,
) -> Result<(), String> {
    let id = parse_mysql_session_id(session_id)?;
    let pool = get_mysql_pool(params).await?;
    pool.execute(sqlx::raw_sql(&format!("KILL CONNECTION {id}")))
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
}
