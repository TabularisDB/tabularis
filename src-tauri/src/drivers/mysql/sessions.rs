use std::collections::{BTreeSet, HashSet};
use std::time::Duration;

use sqlx::{Connection as _, Executor as _, MySqlConnection};

use crate::models::{
    BlockingWaitsStatus, ConnectionParams, ServerSession, ServerSessionWait,
    ServerSessionWaitsResult,
};
use crate::pool_manager::{get_mysql_pool, mysql_pool_session_ids, remove_mysql_pool_session_ids};

use super::helpers::{mysql_row_str, mysql_row_str_opt};

#[cfg(test)]
#[path = "sessions_tests.rs"]
mod tests;

const SESSION_OP_TIMEOUT: Duration = Duration::from_secs(10);

pub(super) const PROCESSLIST_SQL: &str = "SELECT CAST(ID AS CHAR) AS id, \
    COALESCE(USER, '') AS user, \
    HOST AS host, \
    DB AS db, \
    COMMAND AS command, \
    CAST(TIME AS CHAR) AS time_sec, \
    STATE AS state, \
    INFO AS info \
    FROM information_schema.PROCESSLIST \
    WHERE ID <> CONNECTION_ID() \
    ORDER BY TIME DESC, ID ASC";

/// MySQL 8.0+ wait relationships via `performance_schema.data_lock_waits`.
pub(super) const PERFORMANCE_SCHEMA_WAITS_SQL: &str = "SELECT \
    CAST(rt.PROCESSLIST_ID AS CHAR) AS waiting_id, \
    CAST(bt.PROCESSLIST_ID AS CHAR) AS blocking_id \
    FROM performance_schema.data_lock_waits dlw \
    JOIN performance_schema.threads rt ON rt.THREAD_ID = dlw.REQUESTING_THREAD_ID \
    JOIN performance_schema.threads bt ON bt.THREAD_ID = dlw.BLOCKING_THREAD_ID \
    WHERE rt.PROCESSLIST_ID IS NOT NULL AND bt.PROCESSLIST_ID IS NOT NULL";

/// MySQL 5.7 / MariaDB fallback via `information_schema.INNODB_LOCK_WAITS`.
pub(super) const INNODB_LOCK_WAITS_SQL: &str = "SELECT \
    CAST(r.trx_mysql_thread_id AS CHAR) AS waiting_id, \
    CAST(b.trx_mysql_thread_id AS CHAR) AS blocking_id \
    FROM information_schema.INNODB_LOCK_WAITS w \
    JOIN information_schema.INNODB_TRX r ON r.trx_id = w.requesting_trx_id \
    JOIN information_schema.INNODB_TRX b ON b.trx_id = w.blocking_trx_id \
    WHERE r.trx_mysql_thread_id IS NOT NULL AND b.trx_mysql_thread_id IS NOT NULL";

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

pub(super) fn non_empty_opt(value: Option<String>) -> Option<String> {
    value.and_then(|s| if s.is_empty() { None } else { Some(s) })
}

pub(super) fn finalize_sessions(
    rows: Vec<ServerSession>,
    observer_id: u64,
    own_session_ids: &HashSet<u64>,
) -> Vec<ServerSession> {
    rows.into_iter()
        .filter_map(|mut session| {
            let parsed_id = parse_mysql_session_id(&session.id).ok();
            if parsed_id == Some(observer_id) {
                return None;
            }
            session.is_current = parsed_id.is_some_and(|id| own_session_ids.contains(&id));
            Some(session)
        })
        .collect()
}

fn strip_leading_sql_trivia(mut s: &str) -> &str {
    loop {
        s = s.trim_start();
        if let Some(rest) = s.strip_prefix("--") {
            let is_line_comment =
                rest.is_empty() || rest.starts_with(|c: char| c.is_ascii_whitespace());
            if is_line_comment {
                s = match rest.find('\n') {
                    Some(idx) => &rest[idx + 1..],
                    None => "",
                };
                continue;
            }
        }
        if let Some(rest) = s.strip_prefix('#') {
            s = match rest.find('\n') {
                Some(idx) => &rest[idx + 1..],
                None => "",
            };
            continue;
        }
        if let Some(rest) = s.strip_prefix("/*") {
            if !rest.starts_with('!') {
                if let Some(end) = rest.find("*/") {
                    s = &rest[end + 2..];
                    continue;
                }
                return "";
            }
        }
        return s;
    }
}

fn take_leading_sql_keyword(s: &str) -> Option<(&str, &str)> {
    let s = strip_leading_sql_trivia(s);
    let end = s
        .bytes()
        .position(|b| !(b.is_ascii_alphanumeric() || b == b'_'))
        .unwrap_or(s.len());
    if end == 0 {
        return None;
    }
    Some((&s[..end], &s[end..]))
}

fn is_set_role_statement(stmt: &str) -> bool {
    let Some((first, rest)) = take_leading_sql_keyword(stmt) else {
        return false;
    };
    if !first.eq_ignore_ascii_case("SET") {
        return false;
    }
    let Some((second, after_role)) = take_leading_sql_keyword(rest) else {
        return false;
    };
    if !second.eq_ignore_ascii_case("ROLE") {
        return false;
    }
    let after_role = strip_leading_sql_trivia(after_role);
    !after_role.is_empty() && !after_role.starts_with('=')
}

pub(super) fn extract_set_role_statements(script: &str) -> Vec<String> {
    let bytes = script.as_bytes();
    let mut statements = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;
    let mut quote: Option<u8> = None;
    let mut in_line_comment = false;
    let mut in_block_comment = false;

    while i < bytes.len() {
        let b = bytes[i];
        if in_line_comment {
            if b == b'\n' {
                in_line_comment = false;
            }
            i += 1;
            continue;
        }
        if in_block_comment {
            if b == b'*' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                in_block_comment = false;
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        if let Some(q) = quote {
            if b == b'\\' && q != b'`' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if b == q {
                if i + 1 < bytes.len() && bytes[i + 1] == q {
                    i += 2;
                    continue;
                }
                quote = None;
            }
            i += 1;
            continue;
        }

        if b == b'\'' || b == b'"' || b == b'`' {
            quote = Some(b);
            i += 1;
            continue;
        }
        if b == b'#' {
            in_line_comment = true;
            i += 1;
            continue;
        }
        if b == b'-'
            && i + 1 < bytes.len()
            && bytes[i + 1] == b'-'
            && (i + 2 == bytes.len() || bytes[i + 2].is_ascii_whitespace())
        {
            in_line_comment = true;
            i += 2;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            in_block_comment = true;
            i += 2;
            continue;
        }
        if b == b';' {
            let candidate = script[start..i].trim();
            if is_set_role_statement(candidate) {
                statements.push(candidate.to_string());
            }
            start = i + 1;
        }
        i += 1;
    }

    let tail = script[start..].trim();
    if is_set_role_statement(tail) {
        statements.push(tail.to_string());
    }
    statements
}

async fn connect_management(params: &ConnectionParams) -> Result<MySqlConnection, String> {
    let pool = get_mysql_pool(params).await?;
    let options = pool.connect_options();
    tokio::time::timeout(SESSION_OP_TIMEOUT, async {
        let mut conn = MySqlConnection::connect_with(&options)
            .await
            .map_err(|e| e.to_string())?;
        if params.read_only {
            if let Err(e) = conn.execute("SET SESSION TRANSACTION READ ONLY").await {
                let _ = conn.close().await;
                return Err(e.to_string());
            }
        } else if let Some(script) = params.startup_script.as_deref() {
            for stmt in extract_set_role_statements(script) {
                if let Err(e) = conn.execute(sqlx::raw_sql(&stmt)).await {
                    let _ = conn.close().await;
                    return Err(e.to_string());
                }
            }
        }
        Ok(conn)
    })
    .await
    .map_err(|_| "Timed out opening MySQL management connection".to_string())?
}

pub(super) fn stale_session_ids(
    known_before: &HashSet<u64>,
    live_ids: &HashSet<u64>,
) -> HashSet<u64> {
    known_before.difference(live_ids).copied().collect()
}

pub async fn list_server_sessions(params: &ConnectionParams) -> Result<Vec<ServerSession>, String> {
    let mut conn = connect_management(params).await?;
    let observer_id = u64::from(conn.handshake_connection_id());
    let known_before = mysql_pool_session_ids(params).await;
    let rows = tokio::time::timeout(
        SESSION_OP_TIMEOUT,
        conn.fetch_all(sqlx::raw_sql(PROCESSLIST_SQL)),
    )
    .await
    .map_err(|_| "Timed out listing MySQL server sessions".to_string())?
    .map_err(|e| e.to_string());
    let _ = conn.close().await;
    let rows = rows?;

    let sessions: Vec<ServerSession> = rows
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
            is_current: false,
        })
        .collect();

    let live_ids: HashSet<u64> = sessions
        .iter()
        .filter_map(|s| parse_mysql_session_id(&s.id).ok())
        .collect();
    let stale_ids = stale_session_ids(&known_before, &live_ids);
    remove_mysql_pool_session_ids(params, &stale_ids).await;
    let own_session_ids = mysql_pool_session_ids(params).await;

    Ok(finalize_sessions(sessions, observer_id, &own_session_ids))
}

async fn execute_kill(params: &ConnectionParams, statement: String) -> Result<(), String> {
    let mut conn = connect_management(params).await?;
    let res = tokio::time::timeout(SESSION_OP_TIMEOUT, conn.execute(sqlx::raw_sql(&statement)))
        .await
        .map_err(|_| "Timed out sending MySQL session command".to_string())?
        .map(|_| ())
        .map_err(|e| e.to_string());
    let _ = conn.close().await;
    res
}

pub async fn cancel_server_session(
    params: &ConnectionParams,
    session_id: &str,
) -> Result<(), String> {
    let id = parse_mysql_session_id(session_id)?;
    execute_kill(params, format!("KILL QUERY {id}")).await
}

pub async fn terminate_server_session(
    params: &ConnectionParams,
    session_id: &str,
) -> Result<(), String> {
    let id = parse_mysql_session_id(session_id)?;
    execute_kill(params, format!("KILL CONNECTION {id}")).await
}

const PERFORMANCE_SCHEMA_ENABLED_SQL: &str = "SELECT CAST(@@performance_schema AS UNSIGNED)";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum WaitQueryFailure {
    InsufficientPrivileges,
    MissingMetadata,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum WaitQueryOutcome {
    Rows(Vec<(String, String)>),
    Disabled(String),
    TimedOut,
    Failed(WaitQueryFailure, String),
}

pub(super) fn classify_mysql_wait_error(
    number: Option<u16>,
    sql_state: Option<&str>,
    message: &str,
) -> WaitQueryFailure {
    if let Some(num) = number {
        if matches!(num, 1142 | 1044 | 1227) {
            return WaitQueryFailure::InsufficientPrivileges;
        }
        if matches!(num, 1109 | 1146 | 1049) {
            return WaitQueryFailure::MissingMetadata;
        }
    }
    if let Some(state) = sql_state {
        if state == "42S02" {
            return WaitQueryFailure::MissingMetadata;
        }
        if state == "42000" {
            let lower = message.to_ascii_lowercase();
            if lower.contains("command denied")
                || lower.contains("access denied")
                || lower.contains("privilege")
            {
                return WaitQueryFailure::InsufficientPrivileges;
            }
        }
    }
    let lower = message.to_ascii_lowercase();
    if lower.contains("command denied")
        || lower.contains("access denied")
        || lower.contains("insufficient privilege")
    {
        WaitQueryFailure::InsufficientPrivileges
    } else if lower.contains("doesn't exist")
        || lower.contains("unknown table")
        || lower.contains("unknown database")
    {
        WaitQueryFailure::MissingMetadata
    } else {
        WaitQueryFailure::Other
    }
}

fn classify_sqlx_wait_error(err: &sqlx::Error) -> WaitQueryFailure {
    match err {
        sqlx::Error::Database(db_err) => {
            let number = db_err
                .try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>()
                .map(sqlx::mysql::MySqlDatabaseError::number);
            classify_mysql_wait_error(number, db_err.code().as_deref(), db_err.message())
        }
        other => classify_mysql_wait_error(None, None, &other.to_string()),
    }
}

/// Normalize reported wait pairs: keep only valid non-observer, non-self MySQL
/// session IDs, deduplicated and ordered deterministically.
pub(super) fn finalize_waits(
    pairs: Vec<(String, String)>,
    observer_id: u64,
) -> Vec<ServerSessionWait> {
    let mut unique: BTreeSet<(u64, u64)> = BTreeSet::new();
    for (waiting_raw, blocking_raw) in pairs {
        let Ok(waiting) = parse_mysql_session_id(&waiting_raw) else {
            continue;
        };
        let Ok(blocking) = parse_mysql_session_id(&blocking_raw) else {
            continue;
        };
        if waiting == blocking || waiting == observer_id || blocking == observer_id {
            continue;
        }
        unique.insert((waiting, blocking));
    }
    unique
        .into_iter()
        .map(|(waiting, blocking)| ServerSessionWait {
            waiting_session_id: waiting.to_string(),
            blocking_session_id: blocking.to_string(),
        })
        .collect()
}

pub(super) fn resolve_wait_query_outcomes(
    primary: WaitQueryOutcome,
    fallback: Option<WaitQueryOutcome>,
    observer_id: u64,
) -> ServerSessionWaitsResult {
    const TIMEOUT_MSG: &str = "Timed out reading MySQL lock wait metadata";

    match primary {
        WaitQueryOutcome::Rows(pairs) => {
            ServerSessionWaitsResult::available(finalize_waits(pairs, observer_id))
        }
        WaitQueryOutcome::TimedOut => {
            ServerSessionWaitsResult::unavailable(Some(TIMEOUT_MSG.to_string()))
        }
        WaitQueryOutcome::Disabled(disabled_msg) => match fallback {
            Some(WaitQueryOutcome::Rows(pairs)) => {
                ServerSessionWaitsResult::available(finalize_waits(pairs, observer_id))
            }
            Some(WaitQueryOutcome::TimedOut) => {
                ServerSessionWaitsResult::unavailable(Some(TIMEOUT_MSG.to_string()))
            }
            Some(WaitQueryOutcome::Failed(WaitQueryFailure::InsufficientPrivileges, err)) => {
                ServerSessionWaitsResult::insufficient_privileges(Some(err))
            }
            Some(WaitQueryOutcome::Failed(
                WaitQueryFailure::MissingMetadata | WaitQueryFailure::Other,
                _,
            ))
            | Some(WaitQueryOutcome::Disabled(_))
            | None => ServerSessionWaitsResult::unavailable(Some(disabled_msg)),
        },
        WaitQueryOutcome::Failed(WaitQueryFailure::InsufficientPrivileges, primary_msg) => {
            match fallback {
                Some(WaitQueryOutcome::Rows(pairs)) => {
                    ServerSessionWaitsResult::available(finalize_waits(pairs, observer_id))
                }
                Some(WaitQueryOutcome::TimedOut) => {
                    ServerSessionWaitsResult::unavailable(Some(TIMEOUT_MSG.to_string()))
                }
                Some(WaitQueryOutcome::Failed(WaitQueryFailure::Other, fallback_msg)) => {
                    ServerSessionWaitsResult::unavailable(Some(fallback_msg))
                }
                Some(WaitQueryOutcome::Failed(
                    WaitQueryFailure::InsufficientPrivileges | WaitQueryFailure::MissingMetadata,
                    _,
                ))
                | Some(WaitQueryOutcome::Disabled(_))
                | None => ServerSessionWaitsResult::insufficient_privileges(Some(primary_msg)),
            }
        }
        WaitQueryOutcome::Failed(WaitQueryFailure::MissingMetadata, primary_msg) => {
            match fallback {
                Some(WaitQueryOutcome::Rows(pairs)) => {
                    ServerSessionWaitsResult::available(finalize_waits(pairs, observer_id))
                }
                Some(WaitQueryOutcome::TimedOut) => {
                    ServerSessionWaitsResult::unavailable(Some(TIMEOUT_MSG.to_string()))
                }
                Some(WaitQueryOutcome::Failed(
                    WaitQueryFailure::InsufficientPrivileges,
                    fallback_msg,
                )) => ServerSessionWaitsResult::insufficient_privileges(Some(fallback_msg)),
                Some(WaitQueryOutcome::Failed(
                    WaitQueryFailure::MissingMetadata | WaitQueryFailure::Other,
                    fallback_msg,
                )) => ServerSessionWaitsResult::unavailable(Some(fallback_msg)),
                Some(WaitQueryOutcome::Disabled(msg)) => {
                    ServerSessionWaitsResult::unavailable(Some(msg))
                }
                None => ServerSessionWaitsResult::unavailable(Some(primary_msg)),
            }
        }
        WaitQueryOutcome::Failed(WaitQueryFailure::Other, primary_msg) => {
            ServerSessionWaitsResult::unavailable(Some(primary_msg))
        }
    }
}

async fn run_wait_pairs_query(conn: &mut MySqlConnection, sql: &str) -> WaitQueryOutcome {
    match tokio::time::timeout(SESSION_OP_TIMEOUT, conn.fetch_all(sqlx::raw_sql(sql))).await {
        Err(_) => WaitQueryOutcome::TimedOut,
        Ok(Ok(rows)) => {
            let pairs = rows
                .iter()
                .map(|row| (mysql_row_str(row, 0), mysql_row_str(row, 1)))
                .collect();
            WaitQueryOutcome::Rows(pairs)
        }
        Ok(Err(err)) => WaitQueryOutcome::Failed(classify_sqlx_wait_error(&err), err.to_string()),
    }
}

pub async fn list_server_session_waits(
    params: &ConnectionParams,
) -> Result<ServerSessionWaitsResult, String> {
    let mut conn = connect_management(params).await?;
    let observer_id = u64::from(conn.handshake_connection_id());

    // When performance_schema is OFF, its tables still exist on MySQL 8+ but return
    // zero rows, which would falsely report "no blocking". Check @@performance_schema
    // first so we fall back to INNODB_LOCK_WAITS (5.7/MariaDB) or report unavailable.
    let ps_disabled = match tokio::time::timeout(
        SESSION_OP_TIMEOUT,
        conn.fetch_optional(sqlx::raw_sql(PERFORMANCE_SCHEMA_ENABLED_SQL)),
    )
    .await
    {
        Ok(Ok(Some(row))) => sqlx::Row::try_get::<u64, _>(&row, 0).ok() == Some(0),
        _ => false,
    };

    let primary = if ps_disabled {
        WaitQueryOutcome::Disabled(
            "performance_schema is disabled on this MySQL server".to_string(),
        )
    } else {
        run_wait_pairs_query(&mut conn, PERFORMANCE_SCHEMA_WAITS_SQL).await
    };

    let needs_fallback = matches!(
        primary,
        WaitQueryOutcome::Disabled(_)
            | WaitQueryOutcome::Failed(
                WaitQueryFailure::InsufficientPrivileges | WaitQueryFailure::MissingMetadata,
                _
            )
    );
    let fallback = if needs_fallback {
        Some(run_wait_pairs_query(&mut conn, INNODB_LOCK_WAITS_SQL).await)
    } else {
        None
    };

    let result = resolve_wait_query_outcomes(primary, fallback, observer_id);
    let _ = conn.close().await;
    Ok(result)
}
