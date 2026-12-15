use std::collections::HashSet;
use std::time::Duration;

use sqlx::{Connection as _, Executor as _, MySqlConnection};

use crate::models::{ConnectionParams, ServerSession};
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
