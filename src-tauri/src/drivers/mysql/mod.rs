pub mod export;
pub mod extract;
pub mod triggers;
pub mod types;

mod bit_values;
mod cancel;
mod explain;
mod helpers;
mod multi_result;
mod routines;
mod row_count;
mod row_identity;
mod sessions;
mod stmt_classify;
pub mod tab_session;
mod users;

#[cfg(test)]
mod bit_values_tests;
#[cfg(test)]
mod cancel_tests;
#[cfg(test)]
mod column_comment_tests;
#[cfg(test)]
mod row_count_tests;
#[cfg(test)]
mod stmt_classify_tests;

#[cfg(test)]
mod tests;

use crate::commands::TransactionalCancelSignal;
use crate::drivers::cancellable::{Cancellable, CancellableQuery};
use crate::drivers::common::parse_unsafe_bigint_string;
use crate::models::{
    ColumnSource, ConnectionParams, ForeignKey, Index, Pagination, QueryResult, RoutineInfo,
    RoutineParameter, TableColumn, TableInfo, TriggerInfo, ViewInfo,
};
use crate::pool_manager::get_mysql_pool;
use bit_values::{bit_number_for_column, bit_numbers_for_columns, typed_bit_number};
pub use explain::explain_query;
use extract::extract_value;
use helpers::{
    escape_identifier, inline_str_placeholders, is_raw_sql_function, is_wkt_geometry,
    mysql_alter_column_with_unknown_srid, mysql_bytes_literal, mysql_column_attributes_unchanged,
    mysql_column_types, mysql_default_sql, mysql_dump_sql_mode, mysql_is_generated,
    mysql_is_invisible, mysql_on_update, mysql_reports_hex_binary_defaults, mysql_row_max_length,
    mysql_row_str, mysql_row_str_opt, mysql_script_sql_mode, mysql_server_flags,
    mysql_spatial_column_type, mysql_spatial_srs_ids, mysql_spatial_srs_lookup,
    mysql_string_literal, mysql_supports_srs_lookup, qualified_name,
    sql_mode_has_no_backslash_escapes, SpatialSrsLookup,
};
use row_identity::get_where_column_types;
use sqlx::{Column, Row};
use stmt_classify::{
    extract_transactional_target_table, is_single_statement, is_text_protocol_stmt,
    validate_transactional_mysql_statements, HASH_COMMENTS,
};

/// Whether this connection must avoid the prepared-statement protocol.
///
/// Bastions like Warpgate proxy MySQL but do **not** implement
/// `COM_STMT_PREPARE`; any `sqlx::query()` (which always prepares) fails with
/// server error 1047 ("Not implemented"). The cleartext auth plugin is only
/// ever enabled to authenticate through such a bastion, so we treat it as the
/// signal to route every statement through the text protocol (`COM_QUERY` via
/// `sqlx::raw_sql`) instead. See [`crate::pool_manager::build_mysql_options`].
pub(super) fn force_text_protocol(params: &ConnectionParams) -> bool {
    params.enable_cleartext_plugin.unwrap_or(false)
}

/// How a single operation must render statements on the wire.
///
/// Resolved once per public driver call via [`resolve_text_proto`]. In the
/// normal case values are bound through the prepared-statement protocol; behind
/// a bastion (`enabled`) they are inlined as escaped literals, whose escaping
/// must match the server's `sql_mode` (`no_backslash_escapes`).
#[derive(Clone, Copy)]
pub(super) struct TextProto {
    /// Inline values as literals instead of binding them.
    enabled: bool,
    /// Server runs with `NO_BACKSLASH_ESCAPES`, so string literals double the
    /// quote (`''`) instead of backslash-escaping it.
    no_backslash_escapes: bool,
}

impl TextProto {
    /// Prepared-statement mode: bind everything, never inline.
    const PREPARED: TextProto = TextProto {
        enabled: false,
        no_backslash_escapes: false,
    };

    /// Protocol selection only, for paths that run SQL verbatim and never
    /// inline literals — so the `sql_mode`-dependent escaping is irrelevant and
    /// no `@@sql_mode` roundtrip is needed.
    const fn protocol_only(enabled: bool) -> TextProto {
        TextProto {
            enabled,
            no_backslash_escapes: false,
        }
    }
}

/// Resolves how to render statements for one operation. When the text protocol
/// is forced (bastion path) the server's `sql_mode` is queried once so inlined
/// literals are escaped correctly; otherwise no extra roundtrip is made.
async fn resolve_text_proto(
    pool: &sqlx::MySqlPool,
    params: &ConnectionParams,
) -> Result<TextProto, String> {
    if force_text_protocol(params) {
        Ok(TextProto {
            enabled: true,
            no_backslash_escapes: server_no_backslash_escapes(pool).await?,
        })
    } else {
        Ok(TextProto::PREPARED)
    }
}

/// Reads `@@sql_mode` from a pooled connection and reports `NO_BACKSLASH_ESCAPES`.
async fn server_no_backslash_escapes(pool: &sqlx::MySqlPool) -> Result<bool, String> {
    use sqlx::Executor;
    let row = pool
        .fetch_one(sqlx::raw_sql("SELECT @@sql_mode"))
        .await
        .map_err(|e| e.to_string())?;
    Ok(sql_mode_has_no_backslash_escapes(&mysql_row_str(&row, 0)))
}

/// The CHECK that MariaDB holds as part of a column's definition (its JSON
/// validation is one). MySQL turns column checks into table constraints, which
/// `CHANGE` and `MODIFY` leave alone.
async fn mariadb_column_check(
    pool: &sqlx::MySqlPool,
    text: TextProto,
    db_name: &str,
    table: &str,
    column: &str,
) -> Result<Option<String>, String> {
    use sqlx::Executor;
    let row = pool
        .fetch_one(sqlx::raw_sql("SELECT VERSION()"))
        .await
        .map_err(|e| e.to_string())?;
    if !mysql_server_flags(&mysql_row_str(&row, 0), "").0 {
        return Ok(None);
    }
    let query = r#"
        SELECT check_clause
        FROM information_schema.check_constraints
        WHERE constraint_schema = ? AND table_name = ? AND constraint_name = ? AND `level` = 'Column'
    "#;
    match fetch_all_rows(pool, text, query, &[db_name, table, column]).await {
        Ok(rows) => Ok(rows.first().map(|row| mysql_row_str(row, 0))),
        // Some older MariaDB servers (seen on 10.4) have no `level` column in
        // `check_constraints`. Their columns are altered without looking for
        // a check, so a column check is still lost there.
        Err(error) if error.contains("(42S22)") || error.contains("(42S02)") => Ok(None),
        Err(error) => Err(error),
    }
}

/// Reads `@@SESSION.sql_mode` from an already-acquired connection and reports `NO_BACKSLASH_ESCAPES`.
async fn conn_no_backslash_escapes(conn: &mut sqlx::MySqlConnection) -> Result<bool, String> {
    use sqlx::Executor;
    let row = conn
        .fetch_one(sqlx::raw_sql("SELECT @@SESSION.sql_mode"))
        .await
        .map_err(|e| e.to_string())?;
    Ok(sql_mode_has_no_backslash_escapes(&mysql_row_str(&row, 0)))
}

/// Makes a connection run a SQL file in the server's `sql_mode`, as the
/// `mysql` client does: routines keep the mode they are created with and views
/// are parsed under it, so `||` in them must not turn into concatenation.
pub(crate) async fn use_script_sql_mode(conn: &mut sqlx::MySqlConnection) -> Result<(), String> {
    use sqlx::Executor;
    let row = conn
        .fetch_one(sqlx::raw_sql(
            "SELECT @@SESSION.sql_mode, @@GLOBAL.sql_mode",
        ))
        .await
        .map_err(|e| e.to_string())?;
    if let Some(mode) = mysql_script_sql_mode(&mysql_row_str(&row, 0), &mysql_row_str(&row, 1)) {
        let sql = format!(
            "SET SESSION sql_mode = {}",
            mysql_string_literal(&mode, false)
        );
        conn.execute(sqlx::raw_sql(&sql))
            .await
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Makes a connection accept the zero dates of a database dump, which its
/// tables held before. Everything else its `sql_mode` refuses stays refused.
pub(crate) async fn use_dump_sql_mode(conn: &mut sqlx::MySqlConnection) -> Result<(), String> {
    use sqlx::Executor;
    let row = conn
        .fetch_one(sqlx::raw_sql("SELECT @@SESSION.sql_mode"))
        .await
        .map_err(|e| e.to_string())?;
    if let Some(mode) = mysql_dump_sql_mode(&mysql_row_str(&row, 0)) {
        let sql = format!(
            "SET SESSION sql_mode = {}",
            mysql_string_literal(&mode, false)
        );
        conn.execute(sqlx::raw_sql(&sql))
            .await
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The SRID attribute of the spatial columns of a table.
///
/// MySQL 8 keeps the reference system of a spatial column in
/// `information_schema.columns.SRS_ID`, not in its type, so the type alone
/// does not say which reference system the column holds. MySQL 5.7 and MariaDB
/// do not have that column, so the lookup is skipped there and the columns
/// keep their plain type.
async fn fetch_spatial_srs_ids(
    pool: &sqlx::MySqlPool,
    text: TextProto,
    db_name: &str,
    table_name: &str,
    version: &str,
) -> SpatialSrsLookup {
    let supports_srs_id = mysql_supports_srs_lookup(version);
    if !supports_srs_id {
        return mysql_spatial_srs_lookup(false, Ok(std::collections::HashMap::new()));
    }
    let query = "SELECT column_name, srs_id FROM information_schema.columns \
WHERE table_schema = ? AND table_name = ? AND srs_id IS NOT NULL";
    let found = match fetch_all_rows(pool, text, query, &[db_name, table_name]).await {
        Ok(rows) => mysql_spatial_srs_ids(mysql_spatial_srs_rows(&rows)),
        Err(err) => Err(err),
    };
    if let Err(err) = &found {
        log::debug!(
            "MySQL: Could not read the SRS_ID of the spatial columns of {}.{}: {}",
            db_name,
            table_name,
            err
        );
    }
    // The reference system of the spatial columns is unknown when the query
    // failed, so they are marked as such instead of being reported as columns
    // without a reference system.
    mysql_spatial_srs_lookup(supports_srs_id, found)
}

/// The decoded rows of the reference system query: the column and its
/// reference system, or the error the decode produced.
///
/// A row that cannot be decoded is kept as its error: the decision about the
/// lookup belongs to [`mysql_spatial_srs_ids`], which is pure.
fn mysql_spatial_srs_rows(
    rows: &[sqlx::mysql::MySqlRow],
) -> Vec<Result<(String, Option<u64>), String>> {
    rows.iter()
        .map(|row| {
            let column: Result<String, String> = row.try_get(0).map_err(|e| e.to_string());
            let srs_id: Result<Option<u64>, String> = row.try_get(1).map_err(|e| e.to_string());
            match (column, srs_id) {
                (Ok(column), Ok(srs_id)) => Ok((column, srs_id)),
                (Err(err), _) | (_, Err(err)) => Err(err),
            }
        })
        .collect()
}

/// Whether an introspection statement goes over the text protocol: always
/// behind a bastion, and otherwise when it has nothing to bind and is
/// provably one statement. Preparing such a statement costs a round trip of
/// its own the first time a connection runs it, and gives nothing back.
fn sends_as_text(text: TextProto, sql: &str, binds: &[&str]) -> bool {
    text.enabled || (binds.is_empty() && is_single_statement(sql))
}

/// Runs a `SELECT` and returns all rows, choosing the wire protocol from
/// `text`. In text mode the `?` placeholders are inlined as escaped string
/// literals (see [`inline_str_placeholders`]); otherwise they are bound
/// through the normal prepared-statement path. `binds` are always string
/// parameters — the only kind the introspection queries use.
async fn fetch_all_rows(
    pool: &sqlx::MySqlPool,
    text: TextProto,
    sql: &str,
    binds: &[&str],
) -> Result<Vec<sqlx::mysql::MySqlRow>, String> {
    use sqlx::Executor;
    if sends_as_text(text, sql, binds) {
        let rendered = inline_str_placeholders(sql, binds, text.no_backslash_escapes);
        pool.fetch_all(sqlx::raw_sql(&rendered))
            .await
            .map_err(|e| e.to_string())
    } else {
        let mut q = sqlx::query(sql);
        for b in binds {
            q = q.bind(*b);
        }
        pool.fetch_all(q).await.map_err(|e| e.to_string())
    }
}

/// `fetch_one` variant of [`fetch_all_rows`].
async fn fetch_one_row(
    pool: &sqlx::MySqlPool,
    text: TextProto,
    sql: &str,
    binds: &[&str],
) -> Result<sqlx::mysql::MySqlRow, String> {
    use sqlx::Executor;
    if sends_as_text(text, sql, binds) {
        let rendered = inline_str_placeholders(sql, binds, text.no_backslash_escapes);
        pool.fetch_one(sqlx::raw_sql(&rendered))
            .await
            .map_err(|e| e.to_string())
    } else {
        let mut q = sqlx::query(sql);
        for b in binds {
            q = q.bind(*b);
        }
        pool.fetch_one(q).await.map_err(|e| e.to_string())
    }
}

/// `fetch_optional` variant of [`fetch_all_rows`].
async fn fetch_optional_row(
    pool: &sqlx::MySqlPool,
    text: TextProto,
    sql: &str,
    binds: &[&str],
) -> Result<Option<sqlx::mysql::MySqlRow>, String> {
    use sqlx::Executor;
    if sends_as_text(text, sql, binds) {
        let rendered = inline_str_placeholders(sql, binds, text.no_backslash_escapes);
        pool.fetch_optional(sqlx::raw_sql(&rendered))
            .await
            .map_err(|e| e.to_string())
    } else {
        let mut q = sqlx::query(sql);
        for b in binds {
            q = q.bind(*b);
        }
        pool.fetch_optional(q).await.map_err(|e| e.to_string())
    }
}

/// Executes a statement that returns no result set (DDL), choosing the wire
/// protocol from `text`. Used for the bind-free `CREATE/ALTER/DROP` helpers.
async fn exec_stmt(
    pool: &sqlx::MySqlPool,
    text: TextProto,
    sql: &str,
) -> Result<sqlx::mysql::MySqlQueryResult, String> {
    use sqlx::Executor;
    if text.enabled {
        pool.execute(sqlx::raw_sql(sql))
            .await
            .map_err(|e| e.to_string())
    } else {
        pool.execute(sqlx::query(sql))
            .await
            .map_err(|e| e.to_string())
    }
}

/// Appends a primary-key comparison value to a `QueryBuilder`, choosing between
/// the prepared-statement (`push_bind`) and text (`push` an inlined literal)
/// protocols based on `text`. Centralises the value rendering shared by
/// [`mysql_fetch_one_with_pk`], [`mysql_execute_with_pk`] and `update_record`'s
/// `WHERE` clause so the bastion (text) path stays consistent with the bound path.
fn push_pk_value(
    qb: &mut sqlx::QueryBuilder<'_, sqlx::MySql>,
    val: &serde_json::Value,
    text: TextProto,
) -> Result<(), String> {
    match val {
        serde_json::Value::Number(n) => {
            if text.enabled {
                qb.push(n.to_string());
            } else if n.is_i64() {
                qb.push_bind(n.as_i64());
            } else if n.is_f64() {
                qb.push_bind(n.as_f64());
            } else {
                qb.push_bind(n.to_string());
            }
        }
        serde_json::Value::String(s) => {
            if let Some(bytes) = crate::drivers::common::decode_blob_wire_format(
                s,
                crate::drivers::common::DEFAULT_MAX_BLOB_SIZE,
            ) {
                if text.enabled {
                    qb.push(mysql_bytes_literal(&bytes));
                } else {
                    qb.push_bind(bytes);
                }
            } else if let Some(n) = parse_unsafe_bigint_string(s) {
                if text.enabled {
                    qb.push(n.to_string());
                } else {
                    qb.push_bind(n);
                }
            } else if text.enabled {
                qb.push(mysql_string_literal(s, text.no_backslash_escapes));
            } else {
                qb.push_bind(s.clone());
            }
        }
        serde_json::Value::Bool(b) => {
            if text.enabled {
                qb.push(if *b { "TRUE" } else { "FALSE" });
            } else {
                qb.push_bind(*b);
            }
        }
        _ => return Err("Unsupported PK type".into()),
    }
    Ok(())
}

/// Appends a full `col = <val>` (or `col IS NULL`) comparison for one pk_map
/// entry. Keyless tables identify rows by all comparable columns, so the map
/// may legitimately carry NULLs — `= NULL` never matches, hence IS NULL.
/// DECIMAL/NUMERIC expected values are cast using the column's declared
/// precision and scale so string binding/inlining never triggers lossy MySQL
/// DOUBLE coercion or out-of-range integer truncation.
fn push_pk_condition(
    qb: &mut sqlx::QueryBuilder<'_, sqlx::MySql>,
    col: &str,
    val: &serde_json::Value,
    text: TextProto,
    decimal_precision: Option<row_identity::DecimalPrecision>,
) -> Result<(), String> {
    if val.is_null() {
        qb.push(format!("`{}` IS NULL", escape_identifier(col)));
    } else {
        qb.push(format!("`{}` = ", escape_identifier(col)));
        if let Some(row_identity::DecimalPrecision { precision, scale }) = decimal_precision {
            qb.push("CAST(");
            push_pk_value(qb, val, text)?;
            qb.push(format!(" AS DECIMAL({precision},{scale}))"));
        } else {
            push_pk_value(qb, val, text)?;
        }
    }
    Ok(())
}

/// [`push_pk_condition`] for a column whose type is known. MySQL compares a text
/// column with an integer as doubles, which cannot tell long ids apart, so text
/// columns get the text itself.
fn push_row_condition(
    qb: &mut sqlx::QueryBuilder<'_, sqlx::MySql>,
    col: &str,
    val: &serde_json::Value,
    text: TextProto,
    col_types: &row_identity::WhereColumnTypes,
) -> Result<(), String> {
    if let serde_json::Value::String(s) = val {
        if col_types.text_columns.contains(col) && parse_unsafe_bigint_string(s).is_some() {
            qb.push(format!("`{}` = ", escape_identifier(col)));
            if text.enabled {
                qb.push(mysql_string_literal(s, text.no_backslash_escapes));
            } else {
                qb.push_bind(s.clone());
            }
            return Ok(());
        }
    }
    push_pk_condition(
        qb,
        col,
        val,
        text,
        col_types.decimal_columns.get(col).copied(),
    )
}

fn push_expected_condition(
    qb: &mut sqlx::QueryBuilder<'_, sqlx::MySql>,
    col: &str,
    val: &serde_json::Value,
    text: TextProto,
    col_types: &row_identity::WhereColumnTypes,
) -> Result<(), String> {
    if !val.is_null() && col_types.text_columns.contains(col) {
        if let serde_json::Value::String(s) = val {
            if crate::drivers::common::decode_blob_wire_format(
                s,
                crate::drivers::common::DEFAULT_MAX_BLOB_SIZE,
            )
            .is_none()
            {
                // Transcode to utf8mb4 before casting to BINARY so non-utf8mb4
                // columns (e.g. latin1) compare non-ASCII bytes identically to
                // the utf8mb4 connection parameter rather than their raw encoding.
                qb.push(format!(
                    "CAST(CONVERT(`{}` USING utf8mb4) AS BINARY) = CAST(",
                    escape_identifier(col)
                ));
                if text.enabled {
                    qb.push(mysql_string_literal(s, text.no_backslash_escapes));
                } else {
                    qb.push_bind(s.clone());
                }
                qb.push(" AS BINARY)");
                return Ok(());
            }
        }
    }
    push_pk_condition(
        qb,
        col,
        val,
        text,
        col_types.decimal_columns.get(col).copied(),
    )
}

pub async fn get_schemas(_params: &ConnectionParams) -> Result<Vec<String>, String> {
    Ok(vec![])
}

pub async fn get_databases(params: &ConnectionParams) -> Result<Vec<String>, String> {
    // Ad-hoc discovery with an auto-generated IAM token uses a one-shot
    // connection so throwaway token digests never accumulate in `MYSQL_POOLS`.
    if params.connection_id.is_none() && crate::rds_iam_auth::is_auto_generate_enabled(params) {
        use sqlx::Connection as _;
        let options = crate::pool_manager::build_mysql_options(params, None)?;
        let timeout = crate::pool_manager::mysql_connect_timeout(params);
        let mut conn = tokio::time::timeout(timeout, sqlx::MySqlConnection::connect_with(&options))
            .await
            .map_err(|_| {
                format!(
                    "Timed out connecting to MySQL after {} ms",
                    timeout.as_millis()
                )
            })?
            .map_err(|e| e.to_string())?;
        let rows = sqlx::Executor::fetch_all(&mut conn, sqlx::raw_sql("SHOW DATABASES"))
            .await
            .map_err(|e| e.to_string())?;
        let _ = conn.close().await;
        return Ok(rows.iter().map(|r| mysql_row_str(r, 0)).collect());
    }
    let pool = get_mysql_pool(params).await?;
    // Some MySQL-compatible servers reject SHOW DATABASES as a prepared statement.
    let rows = sqlx::raw_sql("SHOW DATABASES")
        .fetch_all(&pool)
        .await
        .map_err(|e| e.to_string())?;
    Ok(rows.iter().map(|r| mysql_row_str(r, 0)).collect())
}

pub async fn get_tables(
    params: &ConnectionParams,
    schema: Option<&str>,
) -> Result<Vec<TableInfo>, String> {
    let db_name = schema.unwrap_or_else(|| params.database.primary());
    log::debug!("MySQL: Fetching tables for database: {}", db_name);
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;
    let rows = fetch_all_rows(
        &pool,
        text,
        // MariaDB reports tables created WITH SYSTEM VERSIONING as table_type
        // 'SYSTEM VERSIONED' rather than 'BASE TABLE', so they must be included
        // explicitly or they silently vanish from the table list.
        "SELECT table_name AS name, NULLIF(table_comment, '') AS comment FROM information_schema.tables WHERE table_schema = ? AND table_type IN ('BASE TABLE', 'SYSTEM VERSIONED') ORDER BY table_name ASC",
        &[db_name],
    )
    .await?;
    let tables: Vec<TableInfo> = rows
        .iter()
        .map(|r| TableInfo {
            name: mysql_row_str(r, 0),
            comment: mysql_row_str_opt(r, 1),
        })
        .collect();
    log::debug!("MySQL: Found {} tables in {}", tables.len(), db_name);
    Ok(tables)
}

pub async fn get_columns(
    params: &ConnectionParams,
    table_name: &str,
    schema: Option<&str>,
) -> Result<Vec<TableColumn>, String> {
    let db_name = schema.unwrap_or_else(|| params.database.primary());
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;

    let query = r#"
        SELECT column_name, data_type, column_type, column_key, is_nullable, extra, column_default, CAST(character_maximum_length AS UNSIGNED), NULLIF(column_comment, ''), CAST(numeric_precision AS SIGNED), CAST(numeric_scale AS SIGNED), VERSION(), @@sql_mode
        FROM information_schema.columns
        WHERE table_schema = ? AND table_name = ?
        ORDER BY ordinal_position
    "#;

    let rows = fetch_all_rows(&pool, text, query, &[db_name, table_name]).await?;
    // The server version comes with the rows: the SRID attribute of a spatial
    // column exists from MySQL 8 on.
    let version = rows
        .first()
        .map(|row| mysql_row_str(row, 11))
        .unwrap_or_default();
    let srs_ids = fetch_spatial_srs_ids(&pool, text, db_name, table_name, &version).await;

    Ok(rows
        .iter()
        .map(|r| {
            let column_name = mysql_row_str(r, 0);
            let raw_data_type = mysql_row_str(r, 1);
            let column_type = mysql_row_str(r, 2);
            let key = mysql_row_str(r, 3);
            let null_str = mysql_row_str(r, 4);
            let extra = mysql_row_str(r, 5);
            let default_val = mysql_row_str_opt(r, 6);
            let character_maximum_length = mysql_row_max_length(r, 7, &column_name);
            let numeric_precision: Option<i32> = r
                .try_get::<Option<i64>, _>(9)
                .ok()
                .flatten()
                .and_then(|v| i32::try_from(v).ok());
            let numeric_scale: Option<i32> = r
                .try_get::<Option<i64>, _>(10)
                .ok()
                .flatten()
                .and_then(|v| i32::try_from(v).ok());

            let (data_type, full_type) = mysql_column_types(raw_data_type, column_type);
            // A spatial column that declares a reference system keeps it in
            // its full type, the way MySQL writes the column definition. A
            // column whose reference system could not be read is marked as
            // unknown, so nothing is written into it blind.
            let full_type =
                mysql_spatial_column_type(&data_type, &column_name, &srs_ids).or(full_type);

            let is_auto_increment = extra.contains("auto_increment");

            let (is_mariadb, no_backslash_escapes) =
                mysql_server_flags(&mysql_row_str(r, 11), &mysql_row_str(r, 12));
            let default_sql = if !is_auto_increment {
                mysql_default_sql(
                    default_val.as_deref(),
                    &extra,
                    &data_type,
                    is_mariadb,
                    no_backslash_escapes,
                    mysql_reports_hex_binary_defaults(&mysql_row_str(r, 11)),
                )
            } else {
                None
            };
            let on_update = mysql_on_update(&extra);

            let default_value = if !is_auto_increment {
                match default_val {
                    Some(val) if !val.is_empty() && !val.eq_ignore_ascii_case("null") => Some(val),
                    _ => None,
                }
            } else {
                None
            };

            TableColumn {
                name: column_name,
                data_type,
                is_pk: key == "PRI",
                is_nullable: null_str == "YES",
                is_auto_increment,
                is_generated: mysql_is_generated(&extra),
                is_invisible: mysql_is_invisible(&extra),
                default_value,
                character_maximum_length,
                numeric_precision,
                numeric_scale,
                comment: mysql_row_str_opt(r, 8),
                full_type,
                default_sql,
                on_update,
            }
        })
        .collect())
}

pub async fn get_foreign_keys(
    params: &ConnectionParams,
    table_name: &str,
    schema: Option<&str>,
) -> Result<Vec<ForeignKey>, String> {
    let db_name = schema.unwrap_or_else(|| params.database.primary());
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;

    // Scope both metadata views independently so MySQL 5.7 can prune table
    // discovery on both sides. A schema-to-schema join can cause the optimizer
    // to discard the constant constraint-schema filter. KCU's constraint schema
    // is its table schema; binding the same database and table on both sides
    // also keeps table-scoped constraint names (MariaDB 12.1+) separate.
    let query = r#"
        SELECT
            kcu.CONSTRAINT_NAME,
            kcu.COLUMN_NAME,
            kcu.REFERENCED_TABLE_NAME,
            kcu.REFERENCED_COLUMN_NAME,
            rc.UPDATE_RULE,
            rc.DELETE_RULE,
            CAST(kcu.ORDINAL_POSITION AS SIGNED),
            -- Only another database; the server applies its own name case rule.
            NULLIF(kcu.REFERENCED_TABLE_SCHEMA, kcu.TABLE_SCHEMA)
        FROM information_schema.KEY_COLUMN_USAGE kcu
        JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
        ON kcu.CONSTRAINT_NAME = rc.CONSTRAINT_NAME
        WHERE kcu.TABLE_SCHEMA = ?
        AND kcu.TABLE_NAME = ?
        AND rc.CONSTRAINT_SCHEMA = ?
        AND rc.TABLE_NAME = ?
        AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
        ORDER BY kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION
    "#;

    let rows = fetch_all_rows(
        &pool,
        text,
        query,
        &[db_name, table_name, db_name, table_name],
    )
    .await?;

    Ok(rows
        .iter()
        .map(|r| ForeignKey {
            name: mysql_row_str(r, 0),
            column_name: mysql_row_str(r, 1),
            ref_table: mysql_row_str(r, 2),
            ref_column: mysql_row_str(r, 3),
            ref_schema: mysql_row_str_opt(r, 7),
            on_update: mysql_row_str_opt(r, 4),
            on_delete: mysql_row_str_opt(r, 5),
            // ORDINAL_POSITION is 1-based position within the key (#840).
            // CAST AS SIGNED so sqlx decodes it as i64 (the column is bigint
            // unsigned in information_schema).
            seq_in_fk: r
                .try_get::<Option<i64>, _>(6)
                .ok()
                .flatten()
                .and_then(|v| i32::try_from(v).ok()),
        })
        .collect())
}

// Batch function: Get all columns for all tables in one query
pub async fn get_all_columns_batch(
    params: &ConnectionParams,
    schema: Option<&str>,
) -> Result<std::collections::HashMap<String, Vec<TableColumn>>, String> {
    use std::collections::HashMap;
    let db_name = schema.unwrap_or_else(|| params.database.primary());
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;

    let query = r#"
        SELECT table_name, column_name, data_type, column_type, column_key, is_nullable, extra, column_default, CAST(character_maximum_length AS UNSIGNED), NULLIF(column_comment, ''), CAST(numeric_precision AS SIGNED), CAST(numeric_scale AS SIGNED), VERSION(), @@sql_mode
        FROM information_schema.columns
        WHERE table_schema = ?
        ORDER BY table_name, ordinal_position
    "#;

    let rows = fetch_all_rows(&pool, text, query, &[db_name]).await?;

    let mut result: HashMap<String, Vec<TableColumn>> = HashMap::new();

    for row in &rows {
        let table_name = mysql_row_str(row, 0);
        let column_name = mysql_row_str(row, 1);
        let raw_data_type = mysql_row_str(row, 2);
        let column_type = mysql_row_str(row, 3);
        let key = mysql_row_str(row, 4);
        let null_str = mysql_row_str(row, 5);
        let extra = mysql_row_str(row, 6);
        let default_val = mysql_row_str_opt(row, 7);
        let character_maximum_length = mysql_row_max_length(row, 8, &column_name);
        let numeric_precision: Option<i32> = row
            .try_get::<Option<i64>, _>(10)
            .ok()
            .flatten()
            .and_then(|v| i32::try_from(v).ok());
        let numeric_scale: Option<i32> = row
            .try_get::<Option<i64>, _>(11)
            .ok()
            .flatten()
            .and_then(|v| i32::try_from(v).ok());

        let (data_type, full_type) = mysql_column_types(raw_data_type, column_type);

        let is_auto_increment = extra.contains("auto_increment");

        let (is_mariadb, no_backslash_escapes) =
            mysql_server_flags(&mysql_row_str(row, 12), &mysql_row_str(row, 13));
        let default_sql = if !is_auto_increment {
            mysql_default_sql(
                default_val.as_deref(),
                &extra,
                &data_type,
                is_mariadb,
                no_backslash_escapes,
                mysql_reports_hex_binary_defaults(&mysql_row_str(row, 12)),
            )
        } else {
            None
        };
        let on_update = mysql_on_update(&extra);

        let default_value = if !is_auto_increment {
            match default_val {
                Some(val) if !val.is_empty() && !val.eq_ignore_ascii_case("null") => Some(val),
                _ => None,
            }
        } else {
            None
        };

        let column = TableColumn {
            name: column_name,
            data_type,
            is_pk: key == "PRI",
            is_nullable: null_str == "YES",
            is_auto_increment,
            is_generated: mysql_is_generated(&extra),
            is_invisible: mysql_is_invisible(&extra),
            default_value,
            character_maximum_length,
            numeric_precision,
            numeric_scale,
            comment: mysql_row_str_opt(row, 9),
            full_type,
            default_sql,
            on_update,
        };

        result
            .entry(table_name)
            .or_insert_with(Vec::new)
            .push(column);
    }

    Ok(result)
}

// Batch function: Get all foreign keys for all tables in one query
pub async fn get_all_foreign_keys_batch(
    params: &ConnectionParams,
    schema: Option<&str>,
) -> Result<std::collections::HashMap<String, Vec<ForeignKey>>, String> {
    use std::collections::HashMap;
    let db_name = schema.unwrap_or_else(|| params.database.primary());
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;

    let query = r#"
        SELECT
            kcu.TABLE_NAME,
            kcu.CONSTRAINT_NAME,
            kcu.COLUMN_NAME,
            kcu.REFERENCED_TABLE_NAME,
            kcu.REFERENCED_COLUMN_NAME,
            rc.UPDATE_RULE,
            rc.DELETE_RULE,
            CAST(kcu.ORDINAL_POSITION AS SIGNED),
            -- Only another database; the server applies its own name case rule.
            NULLIF(kcu.REFERENCED_TABLE_SCHEMA, kcu.TABLE_SCHEMA)
        FROM information_schema.KEY_COLUMN_USAGE kcu
        JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
        ON kcu.CONSTRAINT_NAME = rc.CONSTRAINT_NAME
        AND kcu.CONSTRAINT_SCHEMA = rc.CONSTRAINT_SCHEMA
        AND kcu.TABLE_NAME = rc.TABLE_NAME
        WHERE kcu.TABLE_SCHEMA = ?
        AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
        ORDER BY kcu.TABLE_NAME, kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION
    "#;

    let rows = fetch_all_rows(&pool, text, query, &[db_name]).await?;

    let mut result: HashMap<String, Vec<ForeignKey>> = HashMap::new();

    for row in &rows {
        let table_name = mysql_row_str(row, 0);

        let fk = ForeignKey {
            name: mysql_row_str(row, 1),
            column_name: mysql_row_str(row, 2),
            ref_table: mysql_row_str(row, 3),
            ref_column: mysql_row_str(row, 4),
            ref_schema: mysql_row_str_opt(row, 8),
            on_update: mysql_row_str_opt(row, 5),
            on_delete: mysql_row_str_opt(row, 6),
            seq_in_fk: row
                .try_get::<Option<i64>, _>(7)
                .ok()
                .flatten()
                .and_then(|v| i32::try_from(v).ok()),
        };

        result.entry(table_name).or_insert_with(Vec::new).push(fk);
    }

    Ok(result)
}

pub async fn get_indexes(
    params: &ConnectionParams,
    table_name: &str,
    schema: Option<&str>,
) -> Result<Vec<Index>, String> {
    let db_name = schema.unwrap_or_else(|| params.database.primary());
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;

    // MySQL 8.0.13+ exposes functional-index text in STATISTICS.EXPRESSION;
    // older MySQL and MariaDB lack the column, so probe before selecting it.
    let has_expression = {
        let probe = r#"
            SELECT COUNT(*)
            FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = 'information_schema'
            AND TABLE_NAME = 'STATISTICS'
            AND COLUMN_NAME = 'EXPRESSION'
        "#;
        match fetch_one_row(&pool, text, probe, &[]).await {
            Ok(row) => r_count(&row) > 0,
            Err(_) => false,
        }
    };

    // SEQ_IN_INDEX is INT UNSIGNED on MySQL 8 (a signed BIGINT on 5.7) and sqlx
    // won't decode an unsigned column into a signed integer, so cast it to read
    // the same way on both.
    let query = if has_expression {
        r#"
        SELECT
            INDEX_NAME,
            COLUMN_NAME,
            NON_UNIQUE,
            CAST(SEQ_IN_INDEX AS SIGNED),
            CAST(SUB_PART AS SIGNED),
            EXPRESSION
        FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = ?
        AND TABLE_NAME = ?
        ORDER BY INDEX_NAME, SEQ_IN_INDEX
    "#
    } else {
        r#"
        SELECT
            INDEX_NAME,
            COLUMN_NAME,
            NON_UNIQUE,
            CAST(SEQ_IN_INDEX AS SIGNED),
            CAST(SUB_PART AS SIGNED)
        FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = ?
        AND TABLE_NAME = ?
        ORDER BY INDEX_NAME, SEQ_IN_INDEX
    "#
    };

    let rows = fetch_all_rows(&pool, text, query, &[db_name, table_name]).await?;

    Ok(rows
        .iter()
        .map(|r| {
            let index_name = mysql_row_str(r, 0);
            let column_name = mysql_row_str_opt(r, 1);
            let non_unique: i64 = r.try_get(2).unwrap_or(1);
            let prefix_length = r
                .try_get::<Option<i64>, _>(4)
                .ok()
                .flatten()
                .filter(|&v| v > 0)
                .map(|v| v as i32);
            let expression = if has_expression {
                mysql_row_str_opt(r, 5)
            } else {
                None
            };
            let is_expression = column_name.is_none() && expression.is_some();
            Index {
                name: index_name.clone(),
                column_name: if is_expression {
                    expression.unwrap_or_default()
                } else {
                    column_name.unwrap_or_default()
                },
                is_unique: non_unique == 0,
                is_primary: index_name == "PRIMARY",
                seq_in_index: r.try_get::<i64, _>(3).unwrap_or_else(|e| {
                    log::warn!(
                        "MySQL: Could not read the column position in index `{index_name}`: {e}"
                    );
                    0
                }) as i32,
                is_expression,
                is_partial: false,
                is_deferrable: false,
                prefix_length,
            }
        })
        .collect())
}

/// Read a `COUNT(*)` scalar, tolerating text-protocol (byte string) decoding.
fn r_count(row: &sqlx::mysql::MySqlRow) -> i64 {
    row.try_get::<i64, _>(0)
        .unwrap_or_else(|_| mysql_row_str(row, 0).trim().parse::<i64>().unwrap_or(0))
}

fn normalize_mysql_where_pairs<'a>(
    entries: impl Iterator<Item = (&'a String, &'a serde_json::Value)>,
    float_columns: &std::collections::HashSet<String>,
) -> Vec<(String, serde_json::Value)> {
    let mut pairs: Vec<(String, serde_json::Value)> = entries
        .map(|(k, v)| {
            let value = if float_columns.contains(k) {
                // MySQL compares FLOAT as DOUBLE, so the shortest decimal misses the
                // stored value. CAST(? AS FLOAT) needs MySQL 8.0.17+.
                v.as_f64()
                    .and_then(|value| serde_json::Number::from_f64(f64::from(value as f32)))
                    .map(serde_json::Value::Number)
                    .unwrap_or_else(|| v.clone())
            } else {
                v.clone()
            };
            (k.clone(), value)
        })
        .collect();
    pairs.sort_by(|a, b| a.0.cmp(&b.0));
    pairs
}

/// Sort the pk_map into a deterministic (col, val) vec for use with QueryBuilder.
fn build_mysql_pk_where(
    pk_map: &HashMap<String, serde_json::Value>,
    float_columns: &std::collections::HashSet<String>,
) -> Result<Vec<(String, serde_json::Value)>, String> {
    if pk_map.is_empty() {
        return Err("pk_map must not be empty".into());
    }
    Ok(normalize_mysql_where_pairs(pk_map.iter(), float_columns))
}

pub async fn save_blob_column_to_file(
    params: &ConnectionParams,
    table: &str,
    col_name: &str,
    pk_map: &HashMap<String, serde_json::Value>,
    file_path: &str,
) -> Result<(), String> {
    let row = mysql_fetch_one_with_pk(
        params,
        table,
        &format!(
            "SELECT `{}` FROM `{}`",
            escape_identifier(col_name),
            escape_identifier(table)
        ),
        pk_map,
    )
    .await?;
    let bytes: Vec<u8> = row.try_get(0).map_err(|e| e.to_string())?;
    std::fs::write(file_path, bytes).map_err(|e| e.to_string())
}

pub async fn fetch_blob_column_as_data_url(
    params: &ConnectionParams,
    table: &str,
    col_name: &str,
    pk_map: &HashMap<String, serde_json::Value>,
) -> Result<String, String> {
    let row = mysql_fetch_one_with_pk(
        params,
        table,
        &format!(
            "SELECT `{}` FROM `{}`",
            escape_identifier(col_name),
            escape_identifier(table)
        ),
        pk_map,
    )
    .await?;
    let bytes: Vec<u8> = row.try_get(0).map_err(|e| e.to_string())?;
    Ok(crate::drivers::common::encode_blob_full(&bytes))
}

/// Execute a SELECT query appending a WHERE clause built from pk_map and return the first row.
async fn mysql_fetch_one_with_pk(
    params: &ConnectionParams,
    table: &str,
    select_from: &str,
    pk_map: &HashMap<String, serde_json::Value>,
) -> Result<sqlx::mysql::MySqlRow, String> {
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;
    let col_types = get_where_column_types(&pool, text, table, pk_map, None, false).await?;
    let pairs = build_mysql_pk_where(pk_map, &col_types.float_columns)?;
    let mut first = true;
    let mut qb3 = sqlx::QueryBuilder::<sqlx::MySql>::new(format!("{} WHERE ", select_from));
    for (col, val) in &pairs {
        if !first {
            qb3.push(" AND ");
        }
        push_row_condition(&mut qb3, col, val, text, &col_types)?;
        first = false;
    }
    if text.enabled {
        use sqlx::Executor;
        pool.fetch_one(sqlx::raw_sql(&qb3.into_sql()))
            .await
            .map_err(|e| e.to_string())
    } else {
        qb3.build()
            .fetch_one(&pool)
            .await
            .map_err(|e| e.to_string())
    }
}

/// Execute a DELETE/UPDATE query appending a WHERE clause from pk_map.
/// Returns the number of affected rows.
async fn mysql_execute_with_pk(
    params: &ConnectionParams,
    table: &str,
    prefix: &str,
    pk_map: &HashMap<String, serde_json::Value>,
) -> Result<u64, String> {
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;
    let col_types = get_where_column_types(&pool, text, table, pk_map, None, false).await?;
    let pairs = build_mysql_pk_where(pk_map, &col_types.float_columns)?;
    let mut qb = sqlx::QueryBuilder::<sqlx::MySql>::new(format!("{} WHERE ", prefix));
    let mut first = true;
    for (col, val) in &pairs {
        if !first {
            qb.push(" AND ");
        }
        push_row_condition(&mut qb, col, val, text, &col_types)?;
        first = false;
    }
    // With a real primary key the WHERE already matches at most one row; for
    // keyless tables (all-columns identity) LIMIT 1 keeps duplicate rows from
    // being swept by the same statement.
    qb.push(" LIMIT 1");
    let result = if text.enabled {
        exec_stmt(&pool, text, &qb.into_sql()).await?
    } else {
        qb.build().execute(&pool).await.map_err(|e| e.to_string())?
    };
    Ok(result.rows_affected())
}

pub async fn delete_record(
    params: &ConnectionParams,
    table: &str,
    pk_map: &HashMap<String, serde_json::Value>,
) -> Result<u64, String> {
    mysql_execute_with_pk(
        params,
        table,
        &format!("DELETE FROM `{}`", escape_identifier(table)),
        pk_map,
    )
    .await
}

fn push_mysql_update_value(
    qb: &mut sqlx::QueryBuilder<'_, sqlx::MySql>,
    new_val: &serde_json::Value,
    text: TextProto,
    max_blob_size: u64,
) -> Result<(), String> {
    match new_val {
        serde_json::Value::Number(n) => {
            if n.is_i64() {
                if text.enabled {
                    qb.push(n.to_string());
                } else {
                    qb.push_bind(n.as_i64());
                }
            } else if text.enabled {
                qb.push(n.to_string());
            } else if let Some(unsigned) = n.as_u64() {
                qb.push_bind(unsigned);
            } else {
                qb.push_bind(n.as_f64());
            }
        }
        serde_json::Value::String(s) => {
            if s == "__USE_DEFAULT__" {
                qb.push("DEFAULT");
            } else if let Some(bytes) =
                crate::drivers::common::decode_blob_wire_format(s, max_blob_size)
            {
                // Blob wire format: decode to raw bytes so the DB stores binary data,
                // not the internal wire format string.
                if text.enabled {
                    qb.push(mysql_bytes_literal(&bytes));
                } else {
                    qb.push_bind(bytes);
                }
            } else if is_raw_sql_function(s) {
                qb.push(s);
            } else if is_wkt_geometry(s) {
                qb.push("ST_GeomFromText(");
                if text.enabled {
                    qb.push(mysql_string_literal(s, text.no_backslash_escapes));
                } else {
                    qb.push_bind(s.clone());
                }
                qb.push(")");
            } else if text.enabled {
                // Also for bigints outside JS safe range, which come back from the
                // UI as strings (see drivers::common::i64_to_json): BIGINT columns
                // read them exactly. A bound integer would stay the type of this
                // cached statement, and MySQL 8 would turn later text into one.
                qb.push(mysql_string_literal(s, text.no_backslash_escapes));
            } else {
                qb.push_bind(s.clone());
            }
        }
        serde_json::Value::Bool(b) => {
            if text.enabled {
                qb.push(if *b { "1" } else { "0" });
            } else {
                qb.push_bind(*b);
            }
        }
        serde_json::Value::Null => {
            qb.push("NULL");
        }
        serde_json::Value::Object(_) | serde_json::Value::Array(_) => {
            let json_str = serde_json::to_string(new_val).map_err(|e| e.to_string())?;
            if text.enabled {
                qb.push(mysql_string_literal(&json_str, text.no_backslash_escapes));
            } else {
                qb.push_bind(json_str);
            }
        }
    }

    Ok(())
}

pub async fn update_record(
    params: &ConnectionParams,
    table: &str,
    pk_map: &HashMap<String, serde_json::Value>,
    col_name: &str,
    new_val: serde_json::Value,
    max_blob_size: u64,
) -> Result<u64, String> {
    update_record_with_expected(
        params,
        table,
        pk_map,
        col_name,
        new_val,
        None,
        max_blob_size,
    )
    .await
}

pub async fn update_record_with_expected(
    params: &ConnectionParams,
    table: &str,
    pk_map: &HashMap<String, serde_json::Value>,
    col_name: &str,
    new_val: serde_json::Value,
    expected_values: Option<&HashMap<String, serde_json::Value>>,
    max_blob_size: u64,
) -> Result<u64, String> {
    if pk_map.is_empty() {
        return Err("pk_map must not be empty".into());
    }
    let pool = get_mysql_pool(params).await?;
    // Behind a prepared-statement-less bastion every value is inlined as an
    // escaped literal instead of bound (see `force_text_protocol`).
    let text = resolve_text_proto(&pool, params).await?;
    let writes_bit_number = typed_bit_number(&new_val).is_some();
    let col_types = get_where_column_types(
        &pool,
        text,
        table,
        pk_map,
        expected_values,
        writes_bit_number,
    )
    .await?;
    let new_val = bit_number_for_column(&col_types.bit_columns, col_name, new_val);
    let pk_pairs = build_mysql_pk_where(pk_map, &col_types.float_columns)?;
    let expected_pairs = expected_values
        .map(|expected| {
            normalize_mysql_where_pairs(
                expected
                    .iter()
                    .filter(|(col, _)| !pk_map.contains_key(*col)),
                &col_types.float_columns,
            )
        })
        .unwrap_or_default();

    let mut qb = sqlx::QueryBuilder::new(format!(
        "UPDATE `{}` SET `{}` = ",
        escape_identifier(table),
        escape_identifier(col_name)
    ));

    push_mysql_update_value(&mut qb, &new_val, text, max_blob_size)?;

    qb.push(" WHERE ");
    let mut first = true;
    for (col, val) in &pk_pairs {
        if !first {
            qb.push(" AND ");
        }
        push_row_condition(&mut qb, col, val, text, &col_types)?;
        first = false;
    }
    for (col, val) in &expected_pairs {
        qb.push(" AND ");
        push_expected_condition(&mut qb, col, val, text, &col_types)?;
    }
    // With a real primary key the WHERE already matches at most one row; for
    // keyless tables (all-columns identity) LIMIT 1 keeps duplicate rows from
    // being swept by the same statement.
    qb.push(" LIMIT 1");

    let result = if text.enabled {
        exec_stmt(&pool, text, &qb.into_sql()).await?
    } else {
        qb.build().execute(&pool).await.map_err(|e| e.to_string())?
    };
    Ok(result.rows_affected())
}

pub async fn insert_record(
    params: &ConnectionParams,
    table: &str,
    data: std::collections::HashMap<String, serde_json::Value>,
    max_blob_size: u64,
) -> Result<u64, String> {
    let pool = get_mysql_pool(params).await?;
    // Behind a prepared-statement-less bastion every value is inlined as an
    // escaped literal instead of bound (see `force_text_protocol`).
    let text = resolve_text_proto(&pool, params).await?;
    let data = bit_numbers_for_columns(&pool, text, table, data).await?;

    let mut cols = Vec::new();
    let mut vals = Vec::new();

    for (k, v) in data {
        cols.push(format!("`{}`", k));
        vals.push(v);
    }

    // Allow empty inserts for auto-generated values (e.g., auto-increment PKs)
    let mut qb = if cols.is_empty() {
        sqlx::QueryBuilder::new(format!("INSERT INTO `{}` () VALUES ()", table))
    } else {
        let mut qb = sqlx::QueryBuilder::new(format!(
            "INSERT INTO `{}` ({}) VALUES (",
            table,
            cols.join(", ")
        ));

        let mut separated = qb.separated(", ");
        for val in vals {
            match val {
                serde_json::Value::Number(n) => {
                    if n.is_i64() {
                        if text.enabled {
                            separated.push(n.to_string());
                        } else {
                            separated.push_bind(n.as_i64());
                        }
                    } else if text.enabled {
                        separated.push(n.to_string());
                    } else if let Some(unsigned) = n.as_u64() {
                        separated.push_bind(unsigned);
                    } else {
                        separated.push_bind(n.as_f64());
                    }
                }
                serde_json::Value::String(s) => {
                    if let Some(bytes) =
                        crate::drivers::common::decode_blob_wire_format(&s, max_blob_size)
                    {
                        // Blob wire format: decode to raw bytes so the DB stores binary data,
                        // not the internal wire format string.
                        if text.enabled {
                            separated.push(mysql_bytes_literal(&bytes));
                        } else {
                            separated.push_bind(bytes);
                        }
                    } else if is_raw_sql_function(&s) {
                        // If it's a raw SQL function (e.g., ST_GeomFromText('POINT(1 2)', 4326))
                        // insert it directly without parameter binding
                        separated.push_unseparated(&s);
                    } else if is_wkt_geometry(&s) {
                        // If it's WKT geometry format, wrap with ST_GeomFromText
                        separated.push_unseparated("ST_GeomFromText(");
                        if text.enabled {
                            separated.push_unseparated(mysql_string_literal(
                                &s,
                                text.no_backslash_escapes,
                            ));
                        } else {
                            separated.push_bind_unseparated(s);
                        }
                        separated.push_unseparated(")");
                    } else if text.enabled {
                        separated.push(mysql_string_literal(&s, text.no_backslash_escapes));
                    } else {
                        separated.push_bind(s);
                    }
                }
                serde_json::Value::Bool(b) => {
                    if text.enabled {
                        separated.push(if b { "1" } else { "0" });
                    } else {
                        separated.push_bind(b);
                    }
                }
                serde_json::Value::Null => {
                    separated.push("NULL");
                }
                serde_json::Value::Object(_) | serde_json::Value::Array(_) => {
                    let json_str = serde_json::to_string(&val).map_err(|e| e.to_string())?;
                    separated.push_unseparated("CAST(");
                    if text.enabled {
                        separated.push_unseparated(mysql_string_literal(
                            &json_str,
                            text.no_backslash_escapes,
                        ));
                    } else {
                        separated.push_bind_unseparated(json_str);
                    }
                    separated.push_unseparated(" AS JSON)");
                }
            }
        }
        separated.push_unseparated(")");
        qb
    };

    let result = if text.enabled {
        exec_stmt(&pool, text, &qb.into_sql()).await?
    } else {
        qb.build().execute(&pool).await.map_err(|e| e.to_string())?
    };
    Ok(result.rows_affected())
}

pub async fn get_table_ddl(params: &ConnectionParams, table_name: &str) -> Result<String, String> {
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;
    let query = format!("SHOW CREATE TABLE `{}`", table_name);
    let row = fetch_one_row(&pool, text, &query, &[]).await?;

    let create_sql = mysql_row_str(&row, 1);
    Ok(format!("{};", create_sql))
}

/// `information_schema.TABLES.TABLE_ROWS`: exact for MyISAM, an estimate
/// for InnoDB.
pub async fn get_approximate_row_count(
    params: &ConnectionParams,
    table_name: &str,
    schema: Option<&str>,
) -> Result<Option<u64>, String> {
    let db_name = schema.unwrap_or_else(|| params.database.primary());
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;
    let rows = fetch_all_rows(
        &pool,
        text,
        "SELECT CAST(table_rows AS CHAR) FROM information_schema.tables WHERE table_schema = ? AND table_name = ?",
        &[db_name, table_name],
    )
    .await?;
    Ok(rows
        .first()
        .and_then(|row| mysql_row_str_opt(row, 0))
        .and_then(|rows| rows.parse().ok()))
}

pub async fn get_views(
    params: &ConnectionParams,
    schema: Option<&str>,
) -> Result<Vec<ViewInfo>, String> {
    let db_name = schema.unwrap_or_else(|| params.database.primary());
    log::debug!("MySQL: Fetching views for database: {}", db_name);
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;
    let rows = fetch_all_rows(
        &pool,
        text,
        "SELECT table_name as name FROM information_schema.views WHERE table_schema = ? ORDER BY table_name ASC",
        &[db_name],
    )
    .await?;
    let views: Vec<ViewInfo> = rows
        .iter()
        .map(|r| ViewInfo {
            name: mysql_row_str(r, 0),
            definition: None,
        })
        .collect();
    log::debug!("MySQL: Found {} views in {}", views.len(), db_name);
    Ok(views)
}

/// Pool whose session database is `schema` when one is given, so unqualified
/// names in a statement resolve there and not in the connection's default
/// database (same routing as `acquire_mysql_conn`).
async fn get_mysql_pool_in(
    params: &ConnectionParams,
    schema: Option<&str>,
) -> Result<sqlx::MySqlPool, String> {
    match schema.filter(|s| !s.is_empty()) {
        Some(db) => {
            let mut p = params.clone();
            p.database = crate::models::DatabaseSelection::Single(db.to_string());
            get_mysql_pool(&p).await
        }
        None => get_mysql_pool(params).await,
    }
}

pub async fn get_view_definition(
    params: &ConnectionParams,
    view_name: &str,
    schema: Option<&str>,
) -> Result<String, String> {
    use sqlx::Executor;
    let pool = get_mysql_pool(params).await?;
    let query = format!("SHOW CREATE VIEW {}", qualified_name(schema, view_name));
    // Always the text protocol: MySQL 5.7 keeps returning the old definition
    // when a cached prepared `SHOW CREATE VIEW` is re-executed after another
    // connection altered the view (create/alter run on the view database's
    // pool, so the next Edit View would show the SQL from before the save).
    let row = pool
        .fetch_one(sqlx::raw_sql(&query))
        .await
        .map_err(|e| format!("Failed to get view definition: {}", e))?;
    let definition = mysql_row_str(&row, 1);

    Ok(definition)
}

pub async fn create_view(
    params: &ConnectionParams,
    view_name: &str,
    definition: &str,
    schema: Option<&str>,
) -> Result<(), String> {
    let pool = get_mysql_pool_in(params, schema).await?;
    let query = format!(
        "CREATE VIEW {} AS {}",
        qualified_name(schema, view_name),
        definition
    );
    sqlx::raw_sql(&query)
        .execute(&pool)
        .await
        .map_err(|e| format!("Failed to create view: {}", e))?;
    Ok(())
}

pub async fn alter_view(
    params: &ConnectionParams,
    view_name: &str,
    definition: &str,
    schema: Option<&str>,
) -> Result<(), String> {
    let pool = get_mysql_pool_in(params, schema).await?;
    let query = format!(
        "ALTER VIEW {} AS {}",
        qualified_name(schema, view_name),
        definition
    );
    // `ALTER VIEW` is not supported by MySQL's prepared-statement protocol
    // (server error 1295), so it must go through `raw_sql()` (text protocol)
    // rather than `sqlx::query()`. See `is_text_protocol_stmt` for context.
    sqlx::raw_sql(&query)
        .execute(&pool)
        .await
        .map_err(|e| format!("Failed to alter view: {}", e))?;
    Ok(())
}

pub async fn drop_view(
    params: &ConnectionParams,
    view_name: &str,
    schema: Option<&str>,
) -> Result<(), String> {
    let pool = get_mysql_pool(params).await?;
    let query = format!("DROP VIEW IF EXISTS {}", qualified_name(schema, view_name));
    // Routed through `raw_sql()` (text protocol) for consistency with
    // create/alter view, which the prepared-statement protocol rejects
    // with server error 1295.
    sqlx::raw_sql(&query)
        .execute(&pool)
        .await
        .map_err(|e| format!("Failed to drop view: {}", e))?;
    Ok(())
}

pub async fn get_view_columns(
    params: &ConnectionParams,
    view_name: &str,
    schema: Option<&str>,
) -> Result<Vec<TableColumn>, String> {
    let db_name = schema.unwrap_or_else(|| params.database.primary());
    // Views in MySQL can be queried like tables for column info
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;

    let query = r#"
            SELECT column_name, data_type, column_type, column_key, is_nullable, extra, column_default, CAST(character_maximum_length AS UNSIGNED), CAST(numeric_precision AS SIGNED), CAST(numeric_scale AS SIGNED)
            FROM information_schema.columns
            WHERE table_schema = ? AND table_name = ?
            ORDER BY ordinal_position
        "#;

    let rows = fetch_all_rows(&pool, text, query, &[db_name, view_name]).await?;

    Ok(rows
        .iter()
        .map(|r| {
            let column_name = mysql_row_str(r, 0);
            let raw_data_type = mysql_row_str(r, 1);
            let column_type = mysql_row_str(r, 2);
            let key = mysql_row_str(r, 3);
            let null_str = mysql_row_str(r, 4);
            let extra = mysql_row_str(r, 5);
            let default_val = mysql_row_str_opt(r, 6);
            let character_maximum_length = mysql_row_max_length(r, 7, &column_name);
            let numeric_precision: Option<i32> = r
                .try_get::<Option<i64>, _>(8)
                .ok()
                .flatten()
                .and_then(|v| i32::try_from(v).ok());
            let numeric_scale: Option<i32> = r
                .try_get::<Option<i64>, _>(9)
                .ok()
                .flatten()
                .and_then(|v| i32::try_from(v).ok());

            let (data_type, full_type) = mysql_column_types(raw_data_type, column_type);

            let is_auto_increment = extra.contains("auto_increment");

            let default_value = if !is_auto_increment {
                match default_val {
                    Some(val) if !val.is_empty() && !val.eq_ignore_ascii_case("null") => Some(val),
                    _ => None,
                }
            } else {
                None
            };

            TableColumn {
                name: column_name,
                data_type,
                is_pk: key == "PRI",
                is_nullable: null_str == "YES",
                is_auto_increment,
                is_generated: false,
                is_invisible: false,
                default_value,
                character_maximum_length,
                numeric_precision,
                numeric_scale,
                comment: None,
                full_type,
                // View columns can't be altered, so no DDL default is needed.
                default_sql: None,
                on_update: None,
            }
        })
        .collect())
}

pub async fn get_routines(
    params: &ConnectionParams,
    schema: Option<&str>,
) -> Result<Vec<RoutineInfo>, String> {
    let db_name = schema.unwrap_or_else(|| params.database.primary());
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;
    let query = r#"
            SELECT routine_name, routine_type, routine_definition
            FROM information_schema.routines
            WHERE routine_schema = ?
            ORDER BY routine_name
        "#;

    let rows = fetch_all_rows(&pool, text, query, &[db_name]).await?;

    Ok(rows
        .iter()
        .map(|r| RoutineInfo {
            name: mysql_row_str(r, 0),
            routine_type: mysql_row_str(r, 1),
            definition: mysql_row_str_opt(r, 2),
            /* MySQL cannot overload: a schema and a name identify one routine */
            identity_args: None,
        })
        .collect())
}

pub async fn get_routine_parameters(
    params: &ConnectionParams,
    routine_name: &str,
    schema: Option<&str>,
) -> Result<Vec<RoutineParameter>, String> {
    let db_name = schema.unwrap_or_else(|| params.database.primary());
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;

    // 1. Get return type for functions from routines table
    let return_type_query = r#"
            SELECT DATA_TYPE, ROUTINE_TYPE
            FROM information_schema.routines
            WHERE ROUTINE_SCHEMA = ? AND ROUTINE_NAME = ?
        "#;

    let routine_info =
        fetch_optional_row(&pool, text, return_type_query, &[db_name, routine_name]).await?;

    let mut parameters = Vec::new();

    if let Some(info) = routine_info {
        let data_type = mysql_row_str(&info, 0);
        let routine_type = mysql_row_str(&info, 1);
        if routine_type == "FUNCTION" {
            if !data_type.is_empty() {
                parameters.push(RoutineParameter {
                    name: "".to_string(), // Empty name for return value
                    data_type,
                    mode: "OUT".to_string(),
                    ordinal_position: 0,
                });
            }
        }
    }

    // 2. Get parameters. Position 0 is the function's return value, which
    // MySQL also exposes here (NULL name / NULL mode) — step 1 already
    // reported it from information_schema.routines, so skip it to avoid a
    // duplicated return-value row. ORDINAL_POSITION is BIGINT UNSIGNED on
    // MySQL 8 (a signed INT on 5.7) and sqlx won't decode an unsigned column
    // into a signed integer, so cast it to read the same way on both.
    let query = r#"
            SELECT parameter_name, data_type, parameter_mode, CAST(ordinal_position AS SIGNED)
            FROM information_schema.parameters
            WHERE specific_schema = ? AND specific_name = ?
              AND ordinal_position >= 1
            ORDER BY ordinal_position
        "#;

    let rows = fetch_all_rows(&pool, text, query, &[db_name, routine_name]).await?;

    parameters.extend(rows.iter().map(|r| {
        let name = mysql_row_str(r, 0);
        let ordinal_position = r.try_get::<i64, _>(3).unwrap_or_else(|e| {
            log::warn!(
                "MySQL: Could not read the position of parameter `{name}` of `{routine_name}`: {e}"
            );
            0
        }) as i32;
        RoutineParameter {
            name,
            data_type: mysql_row_str(r, 1),
            mode: mysql_row_str(r, 2),
            ordinal_position,
        }
    }));

    Ok(parameters)
}

pub async fn get_routine_definition(
    params: &ConnectionParams,
    routine_name: &str,
    routine_type: &str,
    schema: Option<&str>,
) -> Result<String, String> {
    let db_name = schema.unwrap_or_else(|| params.database.primary());
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;
    let query = routines::show_create_routine_sql(db_name, routine_name, routine_type);

    let row = fetch_one_row(&pool, text, &query, &[]).await?;

    let definition = mysql_row_str(&row, 2);

    Ok(definition)
}

/// Acquires a single MySQL connection from the pool for a run, honouring the
/// optional schema override (which routes to a per-database pool to avoid
/// invalidating the prepared-statement cache via `USE`).
async fn acquire_mysql_conn(
    params: &ConnectionParams,
    schema: Option<&str>,
) -> Result<cancel::InFlight, String> {
    let pool = if let Some(db) = schema {
        let mut p = params.clone();
        p.database = crate::models::DatabaseSelection::Single(db.to_string());
        get_mysql_pool(&p).await?
    } else {
        get_mysql_pool(params).await?
    };
    let conn = pool.acquire().await.map_err(|e| e.to_string())?;
    Ok(cancel::InFlight::new(conn, &pool))
}

/// Column names and sources of a query that returned no rows: `sqlx` reads them
/// from the first row, so they come from describing the statement instead.
/// `describe` prepares without the statement cache, which would keep the names
/// from before an `ALTER TABLE`. Behind a bastion prepares are rejected, and
/// the names stay unknown.
async fn empty_result_columns(
    conn: &mut sqlx::MySqlConnection,
    sql: &str,
    text: TextProto,
) -> (Vec<String>, Vec<Option<ColumnSource>>) {
    use sqlx::Executor;
    if text.enabled {
        return Default::default();
    }
    match conn.describe(sql).await {
        Ok(described) => described
            .columns()
            .iter()
            .map(|c| {
                let source = c.source().map(multi_result::column_source_from_mysql);
                (c.name().to_string(), source)
            })
            .unzip(),
        Err(_) => Default::default(),
    }
}

/// Executes one statement on an already-acquired connection. Used by both
/// `execute_query` (one statement, one connection) and `execute_batch`
/// (many statements, one shared connection — required for session-local
/// state like `SET @var`, `LAST_INSERT_ID()`, transactions, temp tables).
async fn exec_on_mysql_conn(
    conn: &mut sqlx::MySqlConnection,
    query: &str,
    limit: Option<u32>,
    page: u32,
    text: TextProto,
) -> Result<QueryResult, String> {
    // Transaction-control statements have to bypass the prepared-statement
    // protocol — see `is_text_protocol_stmt`. They never return a result
    // set, so we can short-circuit with an empty `QueryResult`.
    if is_text_protocol_stmt(query) {
        use sqlx::Executor;
        let exec_result = conn
            .execute(sqlx::raw_sql(query))
            .await
            .map_err(|e| e.to_string())?;
        return Ok(QueryResult {
            columns: vec![],
            rows: vec![],
            affected_rows: exec_result.rows_affected(),
            truncated: false,
            pagination: None,
            additional_results: None,
            column_sources: None,
            server_time_ms: None,
            fetch_time_ms: None,
        });
    }

    // The statement runs as written, with no values to bind, so preparing it
    // buys nothing and costs a round trip of its own. It goes as text
    // (COM_QUERY) when it is provably one statement, which is what the
    // prepared protocol otherwise guarantees, and always behind a bastion,
    // which rejects prepares.
    let as_text = text.enabled || is_single_statement(query);

    // Non-result-set statements (INSERT / UPDATE / DELETE / DDL) go through
    // `execute()` so we can return the actual `rows_affected`.
    if !crate::drivers::common::returns_result_set_for(query, *HASH_COMMENTS) {
        use sqlx::Executor;
        let exec_result = if as_text {
            conn.execute(sqlx::raw_sql(query)).await
        } else {
            conn.execute(sqlx::query(query)).await
        }
        .map_err(|e| e.to_string())?;
        return Ok(QueryResult {
            columns: vec![],
            rows: vec![],
            affected_rows: exec_result.rows_affected(),
            truncated: false,
            pagination: None,
            additional_results: None,
            column_sources: None,
            server_time_ms: None,
            fetch_time_ms: None,
        });
    }

    let is_select = crate::drivers::common::is_select_query_for(query, *HASH_COMMENTS);
    let mut pagination: Option<Pagination> = None;
    let final_query: String;
    let mut manual_limit = limit;
    let mut truncated = false;

    if is_select && limit.is_some() {
        let l = limit.unwrap();

        use crate::drivers::common::{build_paginated_query_for, ScanRules};
        let rules = ScanRules {
            hash_comments: *HASH_COMMENTS,
            line_comment_requires_space: true,
            backslash_escapes: true,
            dollar_quoting: false,
            negative_limit_unbounded: false,
        };
        let mut paginated = build_paginated_query_for(query, l, page, rules);
        if query.contains('\\') {
            let without_escapes = build_paginated_query_for(
                query,
                l,
                page,
                ScanRules {
                    backslash_escapes: false,
                    ..rules
                },
            );
            // Check the session that will run the query only when the two
            // interpretations disagree on how to rewrite the page.
            if paginated != without_escapes && conn_no_backslash_escapes(conn).await? {
                paginated = without_escapes;
            }
        }
        final_query = paginated;

        pagination = Some(Pagination {
            page,
            page_size: l,
            total_rows: None,
            has_more: false, // will be updated after streaming
        });

        manual_limit = None;
    } else {
        final_query = query.to_string();
    }

    // A single statement may stream back several result sets (e.g. a `CALL`
    // whose procedure body holds multiple `SELECT`s), so `fetch_many` is used
    // instead of `fetch`: it interleaves rows with one `Either::Left`
    // terminator per result set, which the collector folds into discrete sets.
    let mut collector = multi_result::ResultSetCollector::new(manual_limit);

    let start_instant = std::time::Instant::now();
    let mut server_time_ms: Option<f64> = None;

    // Scope the stream so `conn` borrow is released before returning
    {
        use futures::stream::StreamExt;
        use sqlx::Executor;
        let mut event_stream = if as_text {
            (&mut *conn).fetch_many(sqlx::raw_sql(&final_query))
        } else {
            (&mut *conn).fetch_many(sqlx::query(&final_query))
        };

        while let Some(result) = event_stream.next().await {
            if server_time_ms.is_none() {
                server_time_ms = Some(start_instant.elapsed().as_secs_f64() * 1000.0);
            }
            match result {
                Ok(sqlx::Either::Left(_)) => collector.end_result_set(),
                Ok(sqlx::Either::Right(row)) => {
                    // Initialize columns from the first row of each result set
                    if collector.needs_columns() {
                        collector.set_columns(
                            row.columns().iter().map(|c| c.name().to_string()).collect(),
                        );
                        collector.set_column_sources(
                            row.columns()
                                .iter()
                                .map(|c| c.source().map(multi_result::column_source_from_mysql))
                                .collect(),
                        );
                    }

                    // Past the row cap the row is still consumed (the stream
                    // must drain to reach later result sets) but not decoded.
                    if collector.at_limit() {
                        collector.note_overflow_row();
                        continue;
                    }

                    // Map row using type extraction function
                    let mut json_row = Vec::new();
                    for (i, _) in row.columns().iter().enumerate() {
                        let val = extract_value(&row, i, None);
                        json_row.push(val);
                    }
                    collector.push_row(json_row);
                }
                Err(e) => return Err(e.to_string()),
            }
        }
    } // event_stream dropped here — conn borrow released

    let (server_time, fetch_time) =
        crate::drivers::common::calculate_query_timing_from_start(start_instant, server_time_ms);

    let mut result_sets = collector.finish();
    let primary = if result_sets.is_empty() {
        multi_result::ResultSetData::default()
    } else {
        result_sets.remove(0)
    };
    let (columns, column_sources) = if primary.columns.is_empty() && result_sets.is_empty() {
        empty_result_columns(conn, &final_query, text).await
    } else {
        (primary.columns, primary.column_sources)
    };
    let column_sources = Some(column_sources).filter(|s| !s.is_empty());
    let mut json_rows = primary.rows;
    if primary.truncated {
        truncated = true;
    }
    let additional_results = if result_sets.is_empty() {
        None
    } else {
        Some(
            result_sets
                .into_iter()
                .map(|set| QueryResult {
                    columns: set.columns,
                    rows: set.rows,
                    affected_rows: 0,
                    truncated: set.truncated,
                    pagination: None,
                    additional_results: None,
                    column_sources: Some(set.column_sources).filter(|s| !s.is_empty()),
                    server_time_ms: None,
                    fetch_time_ms: None,
                })
                .collect(),
        )
    };

    // Apply LIMIT +1 result: if we got page_size+1 rows, has_more=true
    if let Some(ref mut p) = pagination {
        let has_more = json_rows.len() > p.page_size as usize;
        if has_more {
            json_rows.truncate(p.page_size as usize);
        }
        p.has_more = has_more;
        truncated = has_more;
    }

    Ok(QueryResult {
        columns,
        rows: json_rows,
        affected_rows: 0,
        truncated,
        pagination,
        additional_results,
        column_sources,
        server_time_ms: server_time,
        fetch_time_ms: fetch_time,
    })
}

pub async fn execute_query(
    params: &ConnectionParams,
    query: &str,
    limit: Option<u32>,
    page: u32,
    schema: Option<&str>,
) -> Result<QueryResult, String> {
    let mut run = acquire_mysql_conn(params, schema).await?;
    // `exec_on_mysql_conn` runs the user's SQL verbatim (no literal inlining),
    // so it only needs to know whether to use the text protocol.
    let text = TextProto::protocol_only(force_text_protocol(params));
    let outcome = run
        .exec_within_query_timeout(params, query, limit, page, text)
        .await?;
    run.release();
    outcome
}

/// Runs one statement inside `START TRANSACTION READ ONLY` and always rolls
/// it back, so MySQL rejects any table write the statement attempts (for
/// example a stored function that modifies data). File writes such as
/// `INTO OUTFILE` are not table writes; the MCP classifier gates those.
///
/// If the rollback fails, or the run is dropped mid-flight, the connection is
/// closed instead of returned to the pool.
pub async fn execute_read_only_query(
    params: &ConnectionParams,
    query: &str,
    limit: Option<u32>,
    page: u32,
    schema: Option<&str>,
) -> Result<QueryResult, String> {
    let mut run = begin_read_only(params, schema).await?;
    let text = TextProto::protocol_only(force_text_protocol(params));
    let outcome = run
        .exec_within_query_timeout(params, query, limit, page, text)
        .await?;
    end_read_only(run).await;
    outcome
}

async fn begin_read_only(
    params: &ConnectionParams,
    schema: Option<&str>,
) -> Result<cancel::InFlight, String> {
    use sqlx::Executor as _;
    let mut run = acquire_mysql_conn(params, schema).await?;
    run.conn()
        .execute(sqlx::raw_sql("START TRANSACTION READ ONLY"))
        .await
        .map_err(|e| e.to_string())?;
    Ok(run)
}

/// Rolls back without chaining, so `completion_type` CHAIN can't hand the pool
/// a connection still inside a read-only transaction.
async fn end_read_only(mut run: cancel::InFlight) {
    use sqlx::Executor as _;
    match run
        .conn()
        .execute(sqlx::raw_sql(tab_session::ROLLBACK))
        .await
    {
        Ok(_) => run.release(),
        Err(e) => log::warn!("MySQL: ROLLBACK after a read-only query failed: {e}"),
    }
}

/// Runs a query until it ends or `cancel` is signalled. A stopped statement
/// is reported only once the server has ended it. The stop is a `KILL QUERY`
/// for the connection this query runs on, never for another session.
pub async fn execute_cancellable(
    query: CancellableQuery<'_>,
    cancel: &TransactionalCancelSignal,
) -> Result<Cancellable<QueryResult>, String> {
    let params = query.params;
    let start = async {
        if query.read_only {
            begin_read_only(params, query.schema).await
        } else {
            acquire_mysql_conn(params, query.schema).await
        }
    };
    let mut run = tokio::select! {
        biased;
        // The query has not been sent yet.
        _ = cancel.notified() => return Ok(Cancellable::Stopped),
        run = start => run?,
    };
    let text = TextProto::protocol_only(force_text_protocol(params));
    let (outcome, ended) = run
        .exec_until_cancelled(params, query.query, query.limit, text, cancel)
        .await;
    if ended {
        if query.read_only {
            end_read_only(run).await;
        } else {
            run.release();
        }
    }
    outcome
}

/// Runs a sequence of statements on a single pooled connection so that
/// session-local state (user variables, `LAST_INSERT_ID()`, transactions,
/// `TEMPORARY TABLE`, `PREPARE`/`EXECUTE`) is preserved across statements.
///
/// Statements run sequentially in input order. A failed statement is
/// reported in its `BatchStatementResult` slot but does NOT abort the batch
/// — later statements still run, mirroring MySQL CLI's `--force` behaviour.
/// When the script uses transactions, MySQL itself will refuse subsequent
/// statements inside the aborted transaction, surfacing the error.
pub async fn execute_batch(
    params: &ConnectionParams,
    queries: &[String],
    limit: Option<u32>,
    page: u32,
    schema: Option<&str>,
    on_progress: Option<&crate::drivers::driver_trait::BatchProgressFn>,
) -> Result<Vec<crate::models::BatchStatementResult>, String> {
    let mut run = acquire_mysql_conn(params, schema).await?;
    // See `execute_query`: statements run verbatim, so only the protocol flag
    // is needed here, not the literal-escaping mode.
    let text = TextProto::protocol_only(force_text_protocol(params));
    let mut results = Vec::with_capacity(queries.len());
    for (idx, q) in queries.iter().enumerate() {
        let start = std::time::Instant::now();
        let outcome = run
            .exec_within_query_timeout(params, q, limit, page, text)
            .await?;
        let res = crate::models::BatchStatementResult::from_outcome(start, outcome);
        if let Some(cb) = on_progress {
            cb(idx, &res);
        }
        results.push(res);
    }
    run.release();
    Ok(results)
}

/// Runs `queries` in one transaction on one connection. At the first failure
/// the transaction is rolled back and that error is returned; if the rollback
/// fails too, the connection is closed rather than pooled. A table the queries
/// write to whose storage engine has no transactions (MyISAM) is refused
/// before any of them runs, as in [`execute_transactional_batch`]: `ROLLBACK`
/// would not undo its earlier writes.
pub async fn execute_in_transaction(
    params: &ConnectionParams,
    queries: &[String],
    schema: Option<&str>,
) -> Result<Vec<QueryResult>, String> {
    let mut run = acquire_mysql_conn(params, schema).await?;
    let text = TextProto::protocol_only(force_text_protocol(params));
    // The preflight lookups run under the query timeout like the writes. An
    // outer `Err` drops `run` unreleased, which closes the connection.
    let mut preflight_text = text;
    if text.enabled {
        let killer = run.killer();
        match cancel::within_query_timeout(params, killer, conn_no_backslash_escapes(run.conn()))
            .await?
        {
            Ok(no_bs) => preflight_text.no_backslash_escapes = no_bs,
            Err(error) => {
                run.release();
                return Err(error);
            }
        }
    }
    let killer = run.killer();
    if let Err(error) = cancel::within_query_timeout(
        params,
        killer,
        ensure_transactional_mysql_engines(run.conn(), preflight_text, schema, queries),
    )
    .await?
    {
        run.release();
        return Err(error);
    }
    run.exec_within_query_timeout(params, "START TRANSACTION", None, 1, text)
        .await??;
    let mut results = Vec::with_capacity(queries.len());
    for query in queries {
        match run
            .exec_within_query_timeout(params, query, None, 1, text)
            .await
        {
            Ok(Ok(result)) => results.push(result),
            Ok(Err(error)) | Err(error) => {
                if let Ok(Ok(_)) = run
                    .exec_within_query_timeout(params, "ROLLBACK", None, 1, text)
                    .await
                {
                    run.release();
                }
                return Err(error);
            }
        }
    }
    run.exec_within_query_timeout(params, "COMMIT", None, 1, text)
        .await??;
    run.release();
    Ok(results)
}

async fn ensure_transactional_mysql_engines(
    conn: &mut sqlx::MySqlConnection,
    text: TextProto,
    schema: Option<&str>,
    queries: &[String],
) -> Result<(), String> {
    use sqlx::Executor;

    let mut targets = std::collections::BTreeSet::new();
    for query in queries {
        if let Some((explicit_schema, table)) = extract_transactional_target_table(query) {
            let effective_schema = explicit_schema
                .filter(|s| !s.is_empty())
                .or_else(|| schema.filter(|s| !s.is_empty()).map(str::to_string));
            targets.insert((effective_schema, table));
        }
    }

    for (target_schema, table) in targets {
        let rows = match target_schema.as_deref() {
            Some(db) => {
                let sql = "SELECT t.engine, COALESCE(e.transactions, 'NO') \
                     FROM information_schema.tables t \
                     LEFT JOIN information_schema.engines e ON UPPER(e.engine) = UPPER(t.engine) \
                     WHERE t.table_schema = ? AND t.table_name = ? AND t.engine IS NOT NULL \
                     LIMIT 1";
                let binds = [db, table.as_str()];
                if sends_as_text(text, sql, &binds) {
                    let rendered = inline_str_placeholders(sql, &binds, text.no_backslash_escapes);
                    conn.fetch_all(sqlx::raw_sql(&rendered)).await
                } else {
                    conn.fetch_all(sqlx::query(sql).bind(db).bind(table.as_str()))
                        .await
                }
            }
            None => {
                let sql = "SELECT t.engine, COALESCE(e.transactions, 'NO') \
                     FROM information_schema.tables t \
                     LEFT JOIN information_schema.engines e ON UPPER(e.engine) = UPPER(t.engine) \
                     WHERE t.table_schema = DATABASE() AND t.table_name = ? AND t.engine IS NOT NULL \
                     LIMIT 1";
                let binds = [table.as_str()];
                if sends_as_text(text, sql, &binds) {
                    let rendered = inline_str_placeholders(sql, &binds, text.no_backslash_escapes);
                    conn.fetch_all(sqlx::raw_sql(&rendered)).await
                } else {
                    conn.fetch_all(sqlx::query(sql).bind(table.as_str())).await
                }
            }
        }
        .map_err(|e| format!("Failed to inspect storage engine for `{table}`: {e}"))?;

        if let Some(row) = rows.first() {
            let engine = mysql_row_str(row, 0);
            let transactions = mysql_row_str(row, 1);
            if !transactions.eq_ignore_ascii_case("YES") {
                return Err(format!(
                    "Table `{table}` uses storage engine `{engine}`, which does not support transactions and cannot guarantee rollback"
                ));
            }
        }
    }
    Ok(())
}

async fn run_cancellable_mysql_startup<T, Fut>(
    cancel: &crate::commands::TransactionalCancelSignal,
    killer: cancel::Killer,
    timeout_msg: &str,
    fut: Fut,
) -> Result<Result<T, String>, (bool, Option<String>)>
where
    Fut: std::future::Future<Output = Result<T, String>>,
{
    tokio::pin!(fut);
    tokio::select! {
        biased;
        res = &mut fut => Ok(res),
        _ = cancel.notified() => {
            killer.kill_query().await;
            match tokio::time::timeout(cancel::CANCEL_GRACE, &mut fut).await {
                Ok(_) => Err((false, None)),
                Err(_) => Err((true, Some(timeout_msg.to_string()))),
            }
        }
    }
}

/// Runs `queries` sequentially inside one MySQL transaction on a single
/// pooled connection, with cooperative `KILL QUERY` cancellation and explicit
/// rollback error reporting.
pub async fn execute_transactional_batch(
    params: &ConnectionParams,
    queries: &[String],
    schema: Option<&str>,
    cancel: &crate::commands::TransactionalCancelSignal,
    on_progress: Option<&crate::drivers::driver_trait::TransactionalProgressFn>,
) -> Result<crate::models::TransactionalBatchResult, String> {
    let total_batches = queries.len();
    if total_batches == 0 {
        return Ok(crate::models::TransactionalBatchResult {
            completed_batches: 0,
            total_batches: 0,
            cancelled: false,
            rollback_error: None,
            affected_rows: Some(0),
        });
    }
    validate_transactional_mysql_statements(queries)?;
    if cancel.is_cancelled() {
        return Ok(crate::models::TransactionalBatchResult {
            completed_batches: 0,
            total_batches,
            cancelled: true,
            rollback_error: None,
            affected_rows: None,
        });
    }

    let mut run = tokio::select! {
        biased;
        _ = cancel.notified() => {
            return Ok(crate::models::TransactionalBatchResult {
                completed_batches: 0,
                total_batches,
                cancelled: true,
                rollback_error: None,
                affected_rows: None,
            });
        }
        res = acquire_mysql_conn(params, schema) => res?,
    };
    let mut text = TextProto::protocol_only(force_text_protocol(params));
    if text.enabled {
        let killer = run.killer();
        let no_bs = match run_cancellable_mysql_startup(
            cancel,
            killer,
            "MySQL did not confirm sql_mode preflight stop after cancel; the connection was closed.",
            conn_no_backslash_escapes(run.conn()),
        )
        .await
        {
            Ok(res) => match res {
                Ok(flag) => flag,
                Err(err) => {
                    run.release();
                    return Err(err);
                }
            },
            Err((detach, rollback_error)) => {
                if detach {
                    run.detach();
                } else {
                    run.release();
                }
                return Ok(crate::models::TransactionalBatchResult {
                    completed_batches: 0,
                    total_batches,
                    cancelled: true,
                    rollback_error,
                    affected_rows: None,
                });
            }
        };
        text.no_backslash_escapes = no_bs;
    }

    let killer = run.killer();
    match run_cancellable_mysql_startup(
        cancel,
        killer,
        "MySQL did not confirm storage-engine preflight stop after cancel; the connection was closed.",
        ensure_transactional_mysql_engines(run.conn(), text, schema, queries),
    )
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            run.release();
            return Err(err);
        }
        Err((detach, rollback_error)) => {
            if detach {
                run.detach();
            } else {
                run.release();
            }
            return Ok(crate::models::TransactionalBatchResult {
                completed_batches: 0,
                total_batches,
                cancelled: true,
                rollback_error,
                affected_rows: None,
            });
        }
    }

    let killer = run.killer();
    match run_cancellable_mysql_startup(
        cancel,
        killer,
        "MySQL did not confirm transaction start stop after cancel; the connection was closed.",
        async {
            exec_on_mysql_conn(run.conn(), "START TRANSACTION", None, 1, text)
                .await
                .map_err(|err| format!("Failed to start transaction: {err}"))
        },
    )
    .await
    {
        Ok(Ok(_)) => {}
        Ok(Err(err)) => {
            run.release();
            return Err(err);
        }
        Err((true, rollback_error)) => {
            run.detach();
            return Ok(crate::models::TransactionalBatchResult {
                completed_batches: 0,
                total_batches,
                cancelled: true,
                rollback_error,
                affected_rows: None,
            });
        }
        Err((false, _)) => {
            // `START TRANSACTION` may have succeeded before cancellation settled;
            // roll back defensively so the pooled connection stays clean.
            let rollback_error =
                match exec_on_mysql_conn(run.conn(), "ROLLBACK", None, 1, text).await {
                    Ok(_) => None,
                    Err(err) => Some(format!("Failed to roll back after cancel: {err}")),
                };
            run.release();
            return Ok(crate::models::TransactionalBatchResult {
                completed_batches: 0,
                total_batches,
                cancelled: true,
                rollback_error,
                affected_rows: None,
            });
        }
    }

    enum StepOutcome {
        Ok(u64),
        SqlErr(String),
        Cancelled,
        FatalDetach { cancelled: bool, err: String },
    }

    let mut completed_batches = 0usize;
    let mut affected_rows = 0u64;
    let mut was_cancelled = false;
    let mut stmt_error: Option<String> = None;

    for (idx, q) in queries.iter().enumerate() {
        if cancel.is_cancelled() {
            was_cancelled = true;
            break;
        }
        let step = {
            let killer = run.killer();
            let stmt = run.exec_within_query_timeout(params, q, None, 1, text);
            tokio::pin!(stmt);
            tokio::select! {
                res = &mut stmt => match res {
                    Ok(Ok(qr)) => StepOutcome::Ok(qr.affected_rows),
                    Ok(Err(err)) => StepOutcome::SqlErr(err),
                    Err(outer_err) => StepOutcome::FatalDetach { cancelled: false, err: outer_err },
                },
                _ = cancel.notified() => {
                    killer.kill_query().await;
                    match tokio::time::timeout(cancel::CANCEL_GRACE, &mut stmt).await {
                        Ok(Ok(_)) => StepOutcome::Cancelled,
                        Ok(Err(outer_err)) => StepOutcome::FatalDetach { cancelled: true, err: outer_err },
                        Err(_) => StepOutcome::FatalDetach {
                            cancelled: true,
                            err: "MySQL did not confirm statement stop after cancel; the connection was closed and transaction state may be incomplete.".to_string(),
                        },
                    }
                }
            }
        };

        match step {
            StepOutcome::Ok(rows) => {
                affected_rows = affected_rows.saturating_add(rows);
                completed_batches = idx + 1;
                if let Some(cb) = on_progress {
                    cb(completed_batches, total_batches);
                }
            }
            StepOutcome::SqlErr(err) => {
                stmt_error = Some(err);
                break;
            }
            StepOutcome::Cancelled => {
                was_cancelled = true;
                break;
            }
            StepOutcome::FatalDetach { cancelled, err } => {
                run.detach();
                if cancelled {
                    return Ok(crate::models::TransactionalBatchResult {
                        completed_batches,
                        total_batches,
                        cancelled: true,
                        rollback_error: Some(err),
                        affected_rows: None,
                    });
                }
                return Err(err);
            }
        }
    }

    if was_cancelled || cancel.is_cancelled() {
        return match exec_on_mysql_conn(run.conn(), "ROLLBACK", None, 1, text).await {
            Ok(_) => {
                run.release();
                Ok(crate::models::TransactionalBatchResult {
                    completed_batches,
                    total_batches,
                    cancelled: true,
                    rollback_error: None,
                    affected_rows: None,
                })
            }
            Err(rb_err) => {
                run.detach();
                Ok(crate::models::TransactionalBatchResult {
                    completed_batches,
                    total_batches,
                    cancelled: true,
                    rollback_error: Some(rb_err),
                    affected_rows: None,
                })
            }
        };
    }

    if let Some(err) = stmt_error {
        return match exec_on_mysql_conn(run.conn(), "ROLLBACK", None, 1, text).await {
            Ok(_) => {
                run.release();
                Err(err)
            }
            Err(rb_err) => {
                run.detach();
                Err(format!("{err} (Rollback also failed: {rb_err})"))
            }
        };
    }

    match exec_on_mysql_conn(run.conn(), "COMMIT", None, 1, text).await {
        Ok(_) => {
            run.release();
            Ok(crate::models::TransactionalBatchResult {
                completed_batches,
                total_batches,
                cancelled: false,
                rollback_error: None,
                affected_rows: Some(affected_rows),
            })
        }
        Err(commit_err) => match exec_on_mysql_conn(run.conn(), "ROLLBACK", None, 1, text).await {
            Ok(_) => {
                run.release();
                Err(format!("Failed to commit transaction: {commit_err}"))
            }
            Err(rb_err) => {
                run.detach();
                Err(format!(
                    "Failed to commit transaction: {commit_err} (Rollback also failed: {rb_err})"
                ))
            }
        },
    }
}

pub async fn get_triggers(
    params: &ConnectionParams,
    schema: Option<&str>,
) -> Result<Vec<TriggerInfo>, String> {
    let db_name = schema.unwrap_or_else(|| params.database.primary());
    log::debug!("MySQL: Fetching triggers for database: {}", db_name);
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;
    let query = r#"
        SELECT trigger_name, event_object_table, event_manipulation, action_timing
        FROM information_schema.triggers
        WHERE trigger_schema = ?
        ORDER BY trigger_name ASC
    "#;
    let rows = fetch_all_rows(&pool, text, query, &[db_name]).await?;
    let triggers: Vec<TriggerInfo> = rows
        .iter()
        .map(|r| TriggerInfo {
            name: mysql_row_str(r, 0),
            table_name: mysql_row_str(r, 1),
            event: mysql_row_str(r, 2),
            timing: mysql_row_str(r, 3),
            definition: None,
        })
        .collect();
    log::debug!("MySQL: Found {} triggers in {}", triggers.len(), db_name);
    Ok(triggers)
}

// --- User management ---------------------------------------------------

pub async fn get_db_users(
    params: &ConnectionParams,
) -> Result<Vec<crate::models::DbUserInfo>, String> {
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;
    // `account_locked` exists on MySQL 5.7+ / MariaDB 10.4+; older servers
    // (and MariaDB < 10.4) miss the column, so fall back to user/host only.
    let with_lock = fetch_all_rows(
        &pool,
        text,
        "SELECT user, host, account_locked FROM mysql.user ORDER BY user, host",
        &[],
    )
    .await;
    let (rows, has_lock) = match with_lock {
        Ok(rows) => (rows, true),
        Err(_) => {
            match fetch_all_rows(
                &pool,
                text,
                "SELECT user, host FROM mysql.user ORDER BY user, host",
                &[],
            )
            .await
            {
                Ok(rows) => (rows, false),
                // No SELECT privilege on mysql.user: degrade to the connected
                // account only — everyone may run SHOW GRANTS on themselves.
                Err(_) => {
                    let row = fetch_one_row(&pool, text, "SELECT CURRENT_USER()", &[]).await?;
                    let current = mysql_row_str(&row, 0);
                    let (user, host) = current.rsplit_once('@').unwrap_or((current.as_str(), "%"));
                    return Ok(vec![crate::models::DbUserInfo {
                        user: user.to_string(),
                        host: host.to_string(),
                        locked: false,
                        can_login: None,
                        is_superuser: None,
                    }]);
                }
            }
        }
    };
    Ok(rows
        .iter()
        .map(|r| crate::models::DbUserInfo {
            user: mysql_row_str(r, 0),
            host: mysql_row_str(r, 1),
            locked: has_lock && mysql_row_str(r, 2).eq_ignore_ascii_case("Y"),
            can_login: None,
            is_superuser: None,
        })
        .collect())
}

pub async fn get_db_user_grants(
    params: &ConnectionParams,
    user: &str,
    host: &str,
) -> Result<Vec<String>, String> {
    let pool = get_mysql_pool(params).await?;
    // Account names are always inlined as literals (SHOW GRANTS cannot take
    // bind parameters), so the server's escaping mode is always needed.
    let nbe = server_no_backslash_escapes(&pool).await?;
    let sql = users::show_grants_sql(user, host, nbe)?;
    let rows = fetch_all_rows(&pool, TextProto::protocol_only(true), &sql, &[]).await?;
    Ok(rows.iter().map(|r| mysql_row_str(r, 0)).collect())
}

/// Shared executor for the account-management DDL: builds the statement with
/// the server's real escaping mode (literals are always inlined — account
/// statements cannot use bind parameters) and runs it through the text
/// protocol, since some servers refuse to prepare account statements.
async fn exec_user_stmt(
    params: &ConnectionParams,
    build: impl FnOnce(bool) -> Result<String, String>,
) -> Result<(), String> {
    let pool = get_mysql_pool(params).await?;
    let nbe = server_no_backslash_escapes(&pool).await?;
    let sql = build(nbe)?;
    exec_stmt(&pool, TextProto::protocol_only(true), &sql).await?;
    Ok(())
}

pub async fn create_db_user(
    params: &ConnectionParams,
    user: &str,
    host: &str,
    password: &str,
) -> Result<(), String> {
    exec_user_stmt(params, |nbe| {
        users::create_user_sql(user, host, password, nbe)
    })
    .await
}

pub async fn drop_db_user(params: &ConnectionParams, user: &str, host: &str) -> Result<(), String> {
    exec_user_stmt(params, |nbe| users::drop_user_sql(user, host, nbe)).await
}

pub async fn set_db_user_password(
    params: &ConnectionParams,
    user: &str,
    host: &str,
    password: &str,
) -> Result<(), String> {
    exec_user_stmt(params, |nbe| {
        users::set_password_sql(user, host, password, nbe)
    })
    .await
}

pub async fn get_db_user_privileges(
    params: &ConnectionParams,
    user: &str,
    host: &str,
) -> Result<Vec<crate::models::DbUserGrantSet>, String> {
    let lines = get_db_user_grants(params, user, host).await?;
    Ok(users::parse_grants(&lines))
}

pub async fn apply_db_user_privileges(
    params: &ConnectionParams,
    user: &str,
    host: &str,
    database: Option<&str>,
    table: Option<&str>,
    privileges: &[String],
    grant: bool,
) -> Result<(), String> {
    exec_user_stmt(params, |nbe| {
        users::apply_privileges_sql(user, host, database, table, privileges, grant, nbe)
    })
    .await
}

pub async fn get_trigger_definition(
    params: &ConnectionParams,
    trigger_name: &str,
    schema: Option<&str>,
) -> Result<String, String> {
    let pool = get_mysql_pool(params).await?;
    let qualified = match schema {
        Some(s) => format!(
            "`{}`.`{}`",
            escape_identifier(s),
            escape_identifier(trigger_name)
        ),
        None => format!("`{}`", escape_identifier(trigger_name)),
    };
    let query = format!("SHOW CREATE TRIGGER {}", qualified);
    let text = resolve_text_proto(&pool, params).await?;
    let row = fetch_one_row(&pool, text, &query, &[])
        .await
        .map_err(|e| format!("Failed to get trigger definition: {}", e))?;
    // SHOW CREATE TRIGGER returns: Trigger, sql_mode, SQL Original Statement, ...
    Ok(mysql_row_str(&row, 2))
}

pub async fn create_trigger(
    params: &ConnectionParams,
    trigger_sql: &str,
    schema: Option<&str>,
) -> Result<(), String> {
    let effective_params;
    let use_params = if let Some(s) = schema {
        effective_params = ConnectionParams {
            database: crate::models::DatabaseSelection::Single(s.to_string()),
            ..params.clone()
        };
        &effective_params
    } else {
        params
    };
    let pool = get_mysql_pool(use_params).await?;
    sqlx::raw_sql(trigger_sql)
        .execute(&pool)
        .await
        .map_err(|e| format!("Failed to create trigger: {}", e))?;
    Ok(())
}

pub async fn drop_trigger(
    params: &ConnectionParams,
    trigger_name: &str,
    schema: Option<&str>,
) -> Result<(), String> {
    let pool = get_mysql_pool(params).await?;
    let qualified = match schema {
        Some(s) => format!(
            "`{}`.`{}`",
            escape_identifier(s),
            escape_identifier(trigger_name)
        ),
        None => format!("`{}`", escape_identifier(trigger_name)),
    };
    let query = format!("DROP TRIGGER IF EXISTS {}", qualified);
    sqlx::raw_sql(&query)
        .execute(&pool)
        .await
        .map_err(|e| format!("Failed to drop trigger: {}", e))?;
    Ok(())
}

// ============================================================
// Plugin wrapper
// ============================================================

use crate::drivers::driver_trait::{
    DatabaseDriver, DriverCapabilities, PluginManifest, PluginSettingDefinition, SqlDialect,
};
use async_trait::async_trait;
use std::collections::HashMap;

const DEFAULT_MYSQL_MAX_ALLOWED_PACKET: u64 = 1_073_741_824;
const DEFAULT_MYSQL_SOCKET_TIMEOUT_MS: u64 = 600_000;
const DEFAULT_MYSQL_CONNECT_TIMEOUT_MS: u64 = 60_000;

fn mysql_setting_value(key: &str) -> Option<serde_json::Value> {
    crate::config::get_cached_config()
        .plugins
        .and_then(|plugins| plugins.get("mysql").cloned())
        .and_then(|plugin| plugin.settings.get(key).cloned())
}

fn mysql_numeric_setting(key: &str, default: u64) -> u64 {
    mysql_setting_value(key)
        .and_then(|value| {
            value
                .as_u64()
                .or_else(|| value.as_i64().and_then(|item| u64::try_from(item).ok()))
                .or_else(|| value.as_str().and_then(|item| item.parse::<u64>().ok()))
        })
        .unwrap_or(default)
}

pub struct MysqlDriver {
    manifest: PluginManifest,
    no_backslash_escapes: bool,
}

impl MysqlDriver {
    pub fn new() -> Self {
        Self {
            no_backslash_escapes: false,
            manifest: PluginManifest {
                id: "mysql".to_string(),
                name: "MySQL".to_string(),
                version: "1.0.0".to_string(),
                description: "MySQL and MariaDB databases".to_string(),
                default_port: Some(3306),
                capabilities: DriverCapabilities {
                    schemas: false,
                    single_database: false,
                    views: true,
                    materialized_views: false,
                    routines: true,
                    routine_management: true,
                    routine_debug: None,
                    file_based: false,
                    folder_based: false,
                    in_memory: false,
                    data_files: Vec::new(),
                    connection_string: true,
                    connection_string_example: "mysql://user:pass@localhost:3306/db".into(),
                    connection_string_examples: Vec::new(),
                    connection_uri: false,
                    connection_uri_schemes: Vec::new(),
                    socks5_proxy: false,
                    identifier_quote: "`".into(),
                    alter_primary_key: true,
                    auto_increment_keyword: "AUTO_INCREMENT".into(),
                    serial_type: String::new(),
                    inline_pk: false,
                    table_query_templates: false,
                    query_documents: false,
                    column_comments: true,
                    drop_table_sql: false,
                    column_stats: false,
                    query_classification: false,
                    query_timeout: true,
                    optimistic_concurrency: true,
                    alter_column: true,
                    create_foreign_keys: true,
                    no_connection_required: false,
                    manage_tables: true,
                    explain: true,
                    readonly: false,
                    read_only_queries: true,
                    readonly_session_properties: false,
                    manual_commit: true,
                    write_undo: false,
                    table_copy: false,
                    transactional_batch: true,
                    table_export: None,
                    table_import: None,
                    triggers: true,
                    user_management: true,
                    server_sessions: true,
                    server_session_cancel: true,
                    server_session_blocking_chains: true,
                    supports_ssl: true,
                    ssl_modes: None,
                    unix_socket: true,
                    sql_dialect: Some(SqlDialect::Mysql),
                    sql_syntax: None,
                },
                is_builtin: true,
                engine: Some("mysql".to_string()),
                paradigms: vec!["sql".to_string()],
                default_username: "root".to_string(),
                color: "#f97316".to_string(),
                icon: "mysql".to_string(),
                settings: vec![
                    PluginSettingDefinition {
                        key: "maxAllowedPacket".to_string(),
                        label: "Max Allowed Packet".to_string(),
                        setting_type: "number".to_string(),
                        default: Some(serde_json::json!(DEFAULT_MYSQL_MAX_ALLOWED_PACKET)),
                        description: Some(
                            "Maximum packet size used by the MySQL connector.".to_string(),
                        ),
                        required: false,
                        options: vec![],
                    },
                    PluginSettingDefinition {
                        key: "socketTimeout".to_string(),
                        label: "Socket Timeout".to_string(),
                        setting_type: "number".to_string(),
                        default: Some(serde_json::json!(DEFAULT_MYSQL_SOCKET_TIMEOUT_MS)),
                        description: Some("Socket timeout in milliseconds.".to_string()),
                        required: false,
                        options: vec![],
                    },
                    PluginSettingDefinition {
                        key: "connectTimeout".to_string(),
                        label: "Connect Timeout".to_string(),
                        setting_type: "number".to_string(),
                        default: Some(serde_json::json!(DEFAULT_MYSQL_CONNECT_TIMEOUT_MS)),
                        description: Some("Connection timeout in milliseconds.".to_string()),
                        required: false,
                        options: vec![],
                    },
                    PluginSettingDefinition {
                        key: "timezone".to_string(),
                        label: "Timezone".to_string(),
                        setting_type: "string".to_string(),
                        default: None,
                        description: Some(
                            "Session timezone sent to MySQL after connect. Leave empty to use the server's default."
                                .to_string(),
                        ),
                        required: false,
                        options: vec![],
                    },
                ],
                ui_extensions: None,
                explain_parsers: None,
                connection_fields: None,
                type_mappings: std::collections::HashMap::new(),
                deprecated: None,
            },
        }
    }
}

#[async_trait]
impl DatabaseDriver for MysqlDriver {
    fn manifest(&self) -> &PluginManifest {
        &self.manifest
    }

    fn get_data_types(&self) -> Vec<crate::models::DataTypeInfo> {
        types::get_data_types()
    }

    fn map_inferred_type(&self, kind: &str) -> String {
        match kind {
            "REAL" => "DOUBLE".to_string(),
            other => other.to_string(),
        }
    }

    fn build_connection_url(
        &self,
        params: &crate::models::ConnectionParams,
    ) -> Result<String, String> {
        use urlencoding::encode;
        let user = encode(params.username.as_deref().unwrap_or_default());
        let raw_pass = params.password.as_deref().unwrap_or_default();
        let credentials = if raw_pass.is_empty() {
            user.into_owned()
        } else {
            format!("{}:{}", user, encode(raw_pass))
        };
        let max_allowed_packet =
            mysql_numeric_setting("maxAllowedPacket", DEFAULT_MYSQL_MAX_ALLOWED_PACKET);
        let socket_timeout =
            mysql_numeric_setting("socketTimeout", DEFAULT_MYSQL_SOCKET_TIMEOUT_MS);
        let connect_timeout = crate::pool_manager::mysql_connect_timeout(params).as_millis();
        let timezone = crate::pool_manager::mysql_timezone_setting()
            .map(|timezone| format!("&timezone={}", encode(&timezone)))
            .unwrap_or_default();
        let ssl_mode = match params.ssl_mode.as_deref() {
            Some("disabled") | Some("disable") => "disabled",
            Some("preferred") | Some("prefer") => "preferred",
            Some("required") | Some("require") => "required",
            Some("verify_ca") => "verify_ca",
            Some("verify_identity") => "verify_identity",
            _ => "required",
        };
        Ok(format!(
            "mysql://{}@{}:{}/{}?maxAllowedPacket={}&socketTimeout={}&connectTimeout={}{}&ssl-mode={}",
            credentials,
            params.host.as_deref().unwrap_or("localhost"),
            params.port.unwrap_or(3306),
            params.database,
            max_allowed_packet,
            socket_timeout,
            connect_timeout,
            timezone,
            ssl_mode,
        ))
    }

    async fn test_connection(
        &self,
        params: &crate::models::ConnectionParams,
    ) -> Result<(), String> {
        use sqlx::{ConnectOptions, Connection};
        // Route through `build_mysql_options` rather than the connection URL so
        // MySQL-specific flags are honored: the sqlx URL parser silently ignores
        // unknown query parameters, which would let a Vitess/PlanetScale
        // connection pass the test but fail at pool time. Going through the
        // builder also applies the cleartext plugin gating (mysql_clear_password
        // requires an enforced TLS mode) to the test, exactly as for the live pool.
        crate::pool_manager::with_connect_timeout(params, async {
            let options = crate::pool_manager::build_mysql_options(params, None)?;
            match options.connect().await {
                // The handshake and the session's `SET` have just been
                // answered: a ping would ask the same thing again.
                Ok(conn) => {
                    let _ = conn.close().await;
                    Ok(())
                }
                // Mirror the pool's auto-fallback: in auto mode (`pipes_as_concat`
                // unset), retry without the forced sql_mode so a PlanetScale/Vitess
                // connection that the pool will accept also passes the test.
                Err(e) => {
                    let e = e.to_string();
                    if params.pipes_as_concat.is_none()
                        && crate::pool_manager::is_pipes_as_concat_unsupported(&e)
                    {
                        let mut fallback = params.clone();
                        fallback.pipes_as_concat = Some(false);
                        let options = crate::pool_manager::build_mysql_options(&fallback, None)?;
                        let conn = options.connect().await.map_err(|e| e.to_string())?;
                        let _ = conn.close().await;
                        Ok(())
                    } else {
                        Err(e)
                    }
                }
            }
        })
        .await
    }

    async fn ping(&self, params: &crate::models::ConnectionParams) -> Result<(), String> {
        let conn_id = params.connection_id.as_deref();
        if !crate::pool_manager::has_pool(params, conn_id).await {
            return Err("No active connection pool".into());
        }
        let pool = crate::pool_manager::get_mysql_pool_with_id(params, conn_id).await?;
        // COM_PING does not touch the current schema, so it still succeeds
        // after that database has been dropped. `USE` fails with errno 1049
        // when the schema is gone and is a no-op when it is still selected.
        // MySQL rejects `USE` in the prepared-statement protocol (server
        // error 1295), the same constraint as `ALTER VIEW` / `DROP VIEW`,
        // so this goes through the text protocol.
        let database = params.database.primary();
        if database.is_empty() {
            let mut conn = pool.acquire().await.map_err(|e| e.to_string())?;
            sqlx::Connection::ping(&mut *conn)
                .await
                .map_err(|e| e.to_string())
        } else {
            let sql = format!("USE `{}`", escape_identifier(database));
            sqlx::raw_sql(&sql)
                .execute(&pool)
                .await
                .map(|_| ())
                .map_err(|e| e.to_string())
        }
    }

    async fn get_databases(
        &self,
        params: &crate::models::ConnectionParams,
    ) -> Result<Vec<String>, String> {
        // MySQL requires connecting to information_schema to list databases
        let mut p = params.clone();
        p.database = crate::models::DatabaseSelection::Single("information_schema".to_string());
        p.connection_id = None; // avoid caching under the real connection key
        get_databases(&p).await
    }

    async fn get_schemas(
        &self,
        params: &crate::models::ConnectionParams,
    ) -> Result<Vec<String>, String> {
        get_schemas(params).await
    }

    async fn get_tables(
        &self,
        params: &crate::models::ConnectionParams,
        schema: Option<&str>,
    ) -> Result<Vec<crate::models::TableInfo>, String> {
        get_tables(params, schema).await
    }

    async fn get_columns(
        &self,
        params: &crate::models::ConnectionParams,
        table: &str,
        schema: Option<&str>,
    ) -> Result<Vec<crate::models::TableColumn>, String> {
        get_columns(params, table, schema).await
    }

    async fn get_foreign_keys(
        &self,
        params: &crate::models::ConnectionParams,
        table: &str,
        schema: Option<&str>,
    ) -> Result<Vec<crate::models::ForeignKey>, String> {
        get_foreign_keys(params, table, schema).await
    }

    async fn get_indexes(
        &self,
        params: &crate::models::ConnectionParams,
        table: &str,
        schema: Option<&str>,
    ) -> Result<Vec<crate::models::Index>, String> {
        get_indexes(params, table, schema).await
    }

    async fn get_views(
        &self,
        params: &crate::models::ConnectionParams,
        schema: Option<&str>,
    ) -> Result<Vec<crate::models::ViewInfo>, String> {
        get_views(params, schema).await
    }

    async fn get_view_definition(
        &self,
        params: &crate::models::ConnectionParams,
        view_name: &str,
        schema: Option<&str>,
    ) -> Result<String, String> {
        get_view_definition(params, view_name, schema).await
    }

    async fn get_view_columns(
        &self,
        params: &crate::models::ConnectionParams,
        view_name: &str,
        schema: Option<&str>,
    ) -> Result<Vec<crate::models::TableColumn>, String> {
        get_view_columns(params, view_name, schema).await
    }

    async fn create_view(
        &self,
        params: &crate::models::ConnectionParams,
        view_name: &str,
        definition: &str,
        schema: Option<&str>,
    ) -> Result<(), String> {
        create_view(params, view_name, definition, schema).await
    }

    async fn alter_view(
        &self,
        params: &crate::models::ConnectionParams,
        view_name: &str,
        definition: &str,
        schema: Option<&str>,
    ) -> Result<(), String> {
        alter_view(params, view_name, definition, schema).await
    }

    async fn drop_view(
        &self,
        params: &crate::models::ConnectionParams,
        view_name: &str,
        schema: Option<&str>,
    ) -> Result<(), String> {
        drop_view(params, view_name, schema).await
    }

    async fn get_routines(
        &self,
        params: &crate::models::ConnectionParams,
        schema: Option<&str>,
    ) -> Result<Vec<crate::models::RoutineInfo>, String> {
        get_routines(params, schema).await
    }

    async fn get_routine_parameters(
        &self,
        params: &crate::models::ConnectionParams,
        routine_name: &str,
        schema: Option<&str>,
        /* MySQL cannot overload: a schema and a name identify one routine */
        _identity_args: Option<&str>,
    ) -> Result<Vec<crate::models::RoutineParameter>, String> {
        get_routine_parameters(params, routine_name, schema).await
    }

    async fn get_routine_definition(
        &self,
        params: &crate::models::ConnectionParams,
        routine_name: &str,
        routine_type: &str,
        schema: Option<&str>,
        /* MySQL cannot overload: a schema and a name identify one routine */
        _identity_args: Option<&str>,
    ) -> Result<String, String> {
        get_routine_definition(params, routine_name, routine_type, schema).await
    }

    async fn get_db_privilege_catalog(&self) -> Result<crate::models::DbPrivilegeCatalog, String> {
        Ok(users::privilege_catalog())
    }

    async fn get_db_users(
        &self,
        params: &crate::models::ConnectionParams,
    ) -> Result<Vec<crate::models::DbUserInfo>, String> {
        get_db_users(params).await
    }

    async fn list_server_sessions(
        &self,
        params: &crate::models::ConnectionParams,
    ) -> Result<Vec<crate::models::ServerSession>, String> {
        sessions::list_server_sessions(params).await
    }

    async fn list_server_session_waits(
        &self,
        params: &crate::models::ConnectionParams,
    ) -> Result<crate::models::ServerSessionWaitsResult, String> {
        sessions::list_server_session_waits(params).await
    }

    async fn cancel_server_session(
        &self,
        params: &crate::models::ConnectionParams,
        session_id: &str,
    ) -> Result<(), String> {
        sessions::cancel_server_session(params, session_id).await
    }

    async fn terminate_server_session(
        &self,
        params: &crate::models::ConnectionParams,
        session_id: &str,
    ) -> Result<(), String> {
        sessions::terminate_server_session(params, session_id).await
    }

    async fn get_db_user_grants(
        &self,
        params: &crate::models::ConnectionParams,
        user: &str,
        host: &str,
    ) -> Result<Vec<String>, String> {
        get_db_user_grants(params, user, host).await
    }

    async fn create_db_user(
        &self,
        params: &crate::models::ConnectionParams,
        user: &str,
        host: &str,
        password: &str,
        _login: Option<bool>,
    ) -> Result<(), String> {
        create_db_user(params, user, host, password).await
    }

    async fn drop_db_user(
        &self,
        params: &crate::models::ConnectionParams,
        user: &str,
        host: &str,
    ) -> Result<(), String> {
        drop_db_user(params, user, host).await
    }

    async fn set_db_user_password(
        &self,
        params: &crate::models::ConnectionParams,
        user: &str,
        host: &str,
        password: &str,
    ) -> Result<(), String> {
        set_db_user_password(params, user, host, password).await
    }

    async fn get_db_user_privileges(
        &self,
        params: &crate::models::ConnectionParams,
        user: &str,
        host: &str,
    ) -> Result<Vec<crate::models::DbUserGrantSet>, String> {
        get_db_user_privileges(params, user, host).await
    }

    async fn apply_db_user_privileges(
        &self,
        params: &crate::models::ConnectionParams,
        user: &str,
        host: &str,
        database: Option<&str>,
        schema: Option<&str>,
        table: Option<&str>,
        privileges: &[String],
        grant: bool,
    ) -> Result<(), String> {
        if schema.is_some_and(|s| !s.trim().is_empty()) {
            return Err("Schema-scoped privileges are not supported by MySQL".to_string());
        }
        apply_db_user_privileges(params, user, host, database, table, privileges, grant).await
    }

    async fn get_triggers(
        &self,
        params: &crate::models::ConnectionParams,
        schema: Option<&str>,
    ) -> Result<Vec<crate::models::TriggerInfo>, String> {
        get_triggers(params, schema).await
    }

    async fn get_trigger_definition(
        &self,
        params: &crate::models::ConnectionParams,
        trigger_name: &str,
        _table_name: &str,
        schema: Option<&str>,
    ) -> Result<String, String> {
        get_trigger_definition(params, trigger_name, schema).await
    }

    async fn build_routine_call_sql(
        &self,
        _params: &crate::models::ConnectionParams,
        routine_name: &str,
        routine_type: &str,
        args: &[crate::models::RoutineCallArg],
        _schema: Option<&str>,
        _identity_args: Option<&str>,
    ) -> Result<String, String> {
        Ok(routines::routine_call_sql(routine_name, routine_type, args))
    }

    async fn routine_create_template(
        &self,
        routine_type: &str,
        _schema: Option<&str>,
    ) -> Result<String, String> {
        Ok(routines::routine_create_template(routine_type))
    }

    async fn get_routine_edit_script(
        &self,
        params: &crate::models::ConnectionParams,
        routine_name: &str,
        routine_type: &str,
        schema: Option<&str>,
        /* MySQL cannot overload: a schema and a name identify one routine */
        _identity_args: Option<&str>,
    ) -> Result<String, String> {
        let definition = get_routine_definition(params, routine_name, routine_type, schema).await?;
        Ok(routines::routine_edit_script(
            routine_name,
            routine_type,
            &definition,
        ))
    }

    async fn drop_routine(
        &self,
        params: &crate::models::ConnectionParams,
        routine_name: &str,
        routine_type: &str,
        schema: Option<&str>,
        /* MySQL cannot overload: a schema and a name identify one routine */
        _identity_args: Option<&str>,
    ) -> Result<(), String> {
        let sql = routines::drop_routine_sql(routine_name, routine_type);
        execute_query(params, &sql, None, 1, schema)
            .await
            .map(|_| ())
    }

    async fn create_trigger(
        &self,
        params: &crate::models::ConnectionParams,
        trigger_sql: &str,
        schema: Option<&str>,
    ) -> Result<(), String> {
        create_trigger(params, trigger_sql, schema).await
    }

    async fn drop_trigger(
        &self,
        params: &crate::models::ConnectionParams,
        trigger_name: &str,
        _table_name: &str,
        schema: Option<&str>,
    ) -> Result<(), String> {
        drop_trigger(params, trigger_name, schema).await
    }

    async fn execute_query(
        &self,
        params: &crate::models::ConnectionParams,
        query: &str,
        limit: Option<u32>,
        page: u32,
        schema: Option<&str>,
    ) -> Result<crate::models::QueryResult, String> {
        execute_query(params, query, limit, page, schema).await
    }

    async fn execute_read_only_query(
        &self,
        params: &crate::models::ConnectionParams,
        query: &str,
        limit: Option<u32>,
        page: u32,
        schema: Option<&str>,
    ) -> Result<crate::models::QueryResult, String> {
        execute_read_only_query(params, query, limit, page, schema).await
    }

    async fn execute_cancellable(
        &self,
        query: CancellableQuery<'_>,
        cancel: &TransactionalCancelSignal,
    ) -> Result<Cancellable<QueryResult>, String> {
        execute_cancellable(query, cancel).await
    }

    async fn count_rows_by_reading(
        &self,
        params: &crate::models::ConnectionParams,
        query: &str,
        schema: Option<&str>,
    ) -> Result<Option<u64>, String> {
        row_count::count_rows(params, query, schema).await
    }

    async fn execute_batch(
        &self,
        params: &crate::models::ConnectionParams,
        queries: &[String],
        limit: Option<u32>,
        page: u32,
        schema: Option<&str>,
        on_progress: Option<&crate::drivers::driver_trait::BatchProgressFn>,
    ) -> Result<Vec<crate::models::BatchStatementResult>, String> {
        execute_batch(params, queries, limit, page, schema, on_progress).await
    }

    async fn execute_in_transaction(
        &self,
        params: &crate::models::ConnectionParams,
        queries: &[String],
        schema: Option<&str>,
    ) -> Result<Vec<crate::models::QueryResult>, String> {
        execute_in_transaction(params, queries, schema).await
    }

    async fn execute_transactional_batch(
        &self,
        params: &crate::models::ConnectionParams,
        queries: &[String],
        schema: Option<&str>,
        cancel: &crate::commands::TransactionalCancelSignal,
        on_progress: Option<&crate::drivers::driver_trait::TransactionalProgressFn>,
    ) -> Result<crate::models::TransactionalBatchResult, String> {
        execute_transactional_batch(params, queries, schema, cancel, on_progress).await
    }

    async fn execute_query_in_session(
        &self,
        params: &crate::models::ConnectionParams,
        query: &str,
        limit: Option<u32>,
        page: u32,
        schema: Option<&str>,
        session: Option<crate::drivers::driver_trait::QuerySession<'_>>,
    ) -> Result<(crate::models::QueryResult, bool), String> {
        tab_session::execute_query_in_session(params, query, limit, page, schema, session).await
    }

    async fn execute_batch_in_session(
        &self,
        params: &crate::models::ConnectionParams,
        queries: &[String],
        limit: Option<u32>,
        page: u32,
        schema: Option<&str>,
        session: Option<crate::drivers::driver_trait::QuerySession<'_>>,
        on_progress: Option<&crate::drivers::driver_trait::BatchProgressFn>,
    ) -> Result<(Vec<crate::models::BatchStatementResult>, bool), String> {
        tab_session::execute_batch_in_session(
            params,
            queries,
            limit,
            page,
            schema,
            session,
            on_progress,
        )
        .await
    }

    async fn release_session(&self, session_id: &str) {
        tab_session::release(session_id).await;
    }

    async fn commit_session(&self, session_id: &str) -> Result<(), String> {
        tab_session::commit(session_id).await
    }

    async fn rollback_session(&self, session_id: &str) -> Result<(), String> {
        tab_session::rollback(session_id).await
    }

    async fn session_in_transaction(&self, session_id: &str) -> Option<bool> {
        Some(tab_session::in_transaction(session_id).await)
    }

    async fn explain_query(
        &self,
        params: &crate::models::ConnectionParams,
        query: &str,
        analyze: bool,
        schema: Option<&str>,
    ) -> Result<crate::models::ExplainQueryOutput, String> {
        explain_query(params, query, analyze, schema).await
    }

    async fn insert_record(
        &self,
        params: &crate::models::ConnectionParams,
        table: &str,
        data: std::collections::HashMap<String, serde_json::Value>,
        _schema: Option<&str>,
        max_blob_size: u64,
    ) -> Result<u64, String> {
        insert_record(params, table, data, max_blob_size).await
    }

    async fn update_record(
        &self,
        params: &crate::models::ConnectionParams,
        table: &str,
        pk_map: &std::collections::HashMap<String, serde_json::Value>,
        col_name: &str,
        new_val: serde_json::Value,
        _schema: Option<&str>,
        max_blob_size: u64,
    ) -> Result<u64, String> {
        update_record(params, table, pk_map, col_name, new_val, max_blob_size).await
    }

    async fn update_record_with_expected(
        &self,
        params: &crate::models::ConnectionParams,
        table: &str,
        pk_map: &std::collections::HashMap<String, serde_json::Value>,
        col_name: &str,
        new_val: serde_json::Value,
        expected_values: Option<&std::collections::HashMap<String, serde_json::Value>>,
        _schema: Option<&str>,
        max_blob_size: u64,
    ) -> Result<u64, String> {
        update_record_with_expected(
            params,
            table,
            pk_map,
            col_name,
            new_val,
            expected_values,
            max_blob_size,
        )
        .await
    }

    async fn delete_record(
        &self,
        params: &crate::models::ConnectionParams,
        table: &str,
        pk_map: &std::collections::HashMap<String, serde_json::Value>,
        _schema: Option<&str>,
    ) -> Result<u64, String> {
        delete_record(params, table, pk_map).await
    }

    async fn save_blob_to_file(
        &self,
        params: &crate::models::ConnectionParams,
        table: &str,
        col_name: &str,
        pk_map: &std::collections::HashMap<String, serde_json::Value>,
        _schema: Option<&str>,
        file_path: &str,
    ) -> Result<(), String> {
        save_blob_column_to_file(params, table, col_name, pk_map, file_path).await
    }

    async fn fetch_blob_as_data_url(
        &self,
        params: &crate::models::ConnectionParams,
        table: &str,
        col_name: &str,
        pk_map: &std::collections::HashMap<String, serde_json::Value>,
        _schema: Option<&str>,
    ) -> Result<String, String> {
        fetch_blob_column_as_data_url(params, table, col_name, pk_map).await
    }

    async fn get_create_table_sql(
        &self,
        table_name: &str,
        columns: Vec<crate::models::ColumnDefinition>,
        _schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let mut col_defs = Vec::new();
        let mut pk_cols = Vec::new();
        for col in &columns {
            let mut def = format!("`{}` {}", escape_identifier(&col.name), col.data_type);
            if !col.is_nullable {
                def.push_str(" NOT NULL");
            }
            if col.is_auto_increment {
                def.push_str(" AUTO_INCREMENT");
            }
            if let Some(default) = &col.default_value {
                def.push_str(&format!(" DEFAULT {}", default));
            }
            col_defs.push(def);
            if col.is_pk {
                pk_cols.push(format!("`{}`", escape_identifier(&col.name)));
            }
        }
        if !pk_cols.is_empty() {
            col_defs.push(format!("PRIMARY KEY ({})", pk_cols.join(", ")));
        }
        Ok(vec![format!(
            "CREATE TABLE `{}` (\n  {}\n)",
            escape_identifier(table_name),
            col_defs.join(",\n  ")
        )])
    }

    async fn get_add_column_sql(
        &self,
        table: &str,
        column: crate::models::ColumnDefinition,
        _schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let mut def = format!(
            "ALTER TABLE `{}` ADD COLUMN `{}` {}",
            escape_identifier(table),
            escape_identifier(&column.name),
            column.data_type
        );
        if !column.is_nullable {
            def.push_str(" NOT NULL");
        } else {
            def.push_str(" NULL");
        }
        if column.is_auto_increment {
            def.push_str(" AUTO_INCREMENT");
        }
        if let Some(default) = &column.default_value {
            def.push_str(&format!(" DEFAULT {}", default));
        }
        if column.is_pk {
            def.push_str(" PRIMARY KEY");
        }
        if let Some(comment) = &column.comment {
            def.push_str(&format!(
                " COMMENT {}",
                mysql_string_literal(comment, self.no_backslash_escapes)
            ));
        }
        Ok(vec![def])
    }

    async fn get_alter_column_sql(
        &self,
        table: &str,
        old_column: crate::models::ColumnDefinition,
        new_column: crate::models::ColumnDefinition,
        _schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        // A spatial column whose reference system could not be read carries
        // the marker in its type. Restating the definition would drop the
        // reference system the column may have, so only a rename, which does
        // not restate the definition, is allowed.
        if crate::drivers::common::contains_unknown_srid(&old_column.data_type)
            || crate::drivers::common::contains_unknown_srid(&new_column.data_type)
        {
            return mysql_alter_column_with_unknown_srid(table, &old_column, &new_column);
        }
        let mut def = String::new();
        if old_column.name != new_column.name {
            def.push_str(&format!(
                "ALTER TABLE `{}` CHANGE `{}` `{}` {}",
                escape_identifier(table),
                escape_identifier(&old_column.name),
                escape_identifier(&new_column.name),
                new_column.data_type
            ));
        } else {
            def.push_str(&format!(
                "ALTER TABLE `{}` MODIFY COLUMN `{}` {}",
                escape_identifier(table),
                escape_identifier(&new_column.name),
                new_column.data_type
            ));
        }
        if !new_column.is_nullable {
            def.push_str(" NOT NULL");
        } else {
            def.push_str(" NULL");
        }
        if new_column.is_auto_increment {
            def.push_str(" AUTO_INCREMENT");
        }
        if let Some(default) = &new_column.default_value {
            def.push_str(&format!(" DEFAULT {}", default));
        }
        // CHANGE / MODIFY restate the whole column, so keep its ON UPDATE.
        if let Some(on_update) = &new_column.on_update {
            def.push_str(&format!(" ON UPDATE {}", on_update));
        }
        // MODIFY/CHANGE restates the definition, so retain unchanged comments too.
        if new_column.comment.is_some() || old_column.comment.is_some() {
            def.push_str(&format!(
                " COMMENT {}",
                mysql_string_literal(
                    new_column.comment.as_deref().unwrap_or(""),
                    self.no_backslash_escapes
                )
            ));
        }
        Ok(vec![def])
    }

    async fn get_add_column_sql_for_connection(
        &self,
        params: &ConnectionParams,
        table: &str,
        column: crate::models::ColumnDefinition,
        schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        if column.comment.as_deref().unwrap_or("").is_empty() {
            return self.get_add_column_sql(table, column, schema).await;
        }
        let pool = get_mysql_pool(params).await?;
        let mut driver = Self::new();
        driver.no_backslash_escapes = server_no_backslash_escapes(&pool).await?;
        driver.get_add_column_sql(table, column, schema).await
    }

    async fn get_alter_column_sql_for_connection(
        &self,
        params: &ConnectionParams,
        table: &str,
        old_column: crate::models::ColumnDefinition,
        new_column: crate::models::ColumnDefinition,
        schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let pool = get_mysql_pool(params).await?;
        let mut driver = Self::new();
        driver.no_backslash_escapes = server_no_backslash_escapes(&pool).await?;
        let db_name = schema.unwrap_or_else(|| params.database.primary());
        let text = resolve_text_proto(&pool, params).await?;
        let Some(check) =
            mariadb_column_check(&pool, text, db_name, table, &old_column.name).await?
        else {
            return driver
                .get_alter_column_sql(table, old_column, new_column, schema)
                .await;
        };

        // MariaDB keeps a column CHECK in the column definition, so CHANGE and
        // MODIFY drop it unless it is restated. It names the column, so a
        // rename has to be a separate RENAME COLUMN, which carries it along.
        let rename = (old_column.name != new_column.name).then(|| {
            format!(
                "ALTER TABLE `{}` RENAME COLUMN `{}` TO `{}`",
                escape_identifier(table),
                escape_identifier(&old_column.name),
                escape_identifier(&new_column.name)
            )
        });
        if rename.is_some()
            // Compared exactly: ENUM members differ by case.
            && old_column.data_type == new_column.data_type
            && mysql_column_attributes_unchanged(&old_column, &new_column)
        {
            return Ok(rename.into_iter().collect());
        }
        let mut in_place = new_column;
        in_place.name = old_column.name.clone();
        let mut statements: Vec<String> = driver
            .get_alter_column_sql(table, old_column, in_place, schema)
            .await?
            .into_iter()
            .map(|statement| format!("{statement} CHECK ({check})"))
            .collect();
        statements.extend(rename);
        Ok(statements)
    }

    async fn get_create_index_sql(
        &self,
        table: &str,
        index_name: &str,
        columns: Vec<String>,
        is_unique: bool,
        _schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let unique = if is_unique { "UNIQUE " } else { "" };
        let cols: Vec<String> = columns
            .iter()
            .map(|c| format!("`{}`", escape_identifier(c)))
            .collect();
        Ok(vec![format!(
            "CREATE {}INDEX `{}` ON `{}` ({})",
            unique,
            escape_identifier(index_name),
            escape_identifier(table),
            cols.join(", ")
        )])
    }

    async fn get_create_foreign_key_sql(
        &self,
        _params: &crate::models::ConnectionParams,
        table: &str,
        fk_name: &str,
        column: &str,
        ref_table: &str,
        ref_column: &str,
        on_delete: Option<&str>,
        on_update: Option<&str>,
        _schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let mut sql = format!(
            "ALTER TABLE `{}` ADD CONSTRAINT `{}` FOREIGN KEY (`{}`) REFERENCES `{}` (`{}`)",
            escape_identifier(table),
            escape_identifier(fk_name),
            escape_identifier(column),
            escape_identifier(ref_table),
            escape_identifier(ref_column)
        );
        if let Some(action) = on_delete {
            sql.push_str(&format!(" ON DELETE {}", action));
        }
        if let Some(action) = on_update {
            sql.push_str(&format!(" ON UPDATE {}", action));
        }
        Ok(vec![sql])
    }

    async fn get_table_ddl(
        &self,
        params: &crate::models::ConnectionParams,
        table: &str,
        _schema: Option<&str>,
    ) -> Result<String, String> {
        get_table_ddl(params, table).await
    }

    async fn get_approximate_row_count(
        &self,
        params: &crate::models::ConnectionParams,
        table: &str,
        schema: Option<&str>,
    ) -> Result<Option<u64>, String> {
        get_approximate_row_count(params, table, schema).await
    }

    async fn drop_index(
        &self,
        params: &crate::models::ConnectionParams,
        table: &str,
        index_name: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        let sql = format!(
            "DROP INDEX `{}` ON `{}`",
            escape_identifier(index_name),
            escape_identifier(table)
        );
        execute_query(params, &sql, None, 1, None).await?;
        Ok(())
    }

    async fn drop_foreign_key(
        &self,
        params: &crate::models::ConnectionParams,
        table: &str,
        fk_name: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        let sql = format!(
            "ALTER TABLE `{}` DROP FOREIGN KEY `{}`",
            escape_identifier(table),
            escape_identifier(fk_name)
        );
        execute_query(params, &sql, None, 1, None).await?;
        Ok(())
    }

    async fn get_all_columns_batch(
        &self,
        params: &crate::models::ConnectionParams,
        schema: Option<&str>,
    ) -> Result<HashMap<String, Vec<crate::models::TableColumn>>, String> {
        get_all_columns_batch(params, schema).await
    }

    async fn get_all_foreign_keys_batch(
        &self,
        params: &crate::models::ConnectionParams,
        schema: Option<&str>,
    ) -> Result<HashMap<String, Vec<crate::models::ForeignKey>>, String> {
        get_all_foreign_keys_batch(params, schema).await
    }

    async fn get_schema_snapshot(
        &self,
        params: &crate::models::ConnectionParams,
        schema: Option<&str>,
    ) -> Result<Vec<crate::models::TableSchema>, String> {
        let tables = self.get_tables(params, schema).await?;
        let mut columns_map = self.get_all_columns_batch(params, schema).await?;
        let mut fks_map = self.get_all_foreign_keys_batch(params, schema).await?;
        Ok(tables
            .into_iter()
            .map(|t| crate::models::TableSchema {
                name: t.name.clone(),
                columns: columns_map.remove(&t.name).unwrap_or_default(),
                foreign_keys: fks_map.remove(&t.name).unwrap_or_default(),
            })
            .collect())
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
