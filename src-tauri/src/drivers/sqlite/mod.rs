pub mod export;
pub mod extract;
pub mod types;

mod cancel;
mod explain;
mod predicate;

#[cfg(test)]
mod tests;

use crate::commands::TransactionalCancelSignal;
use crate::drivers::cancellable::{Cancellable, CancellableQuery};
use crate::drivers::common::parse_unsafe_bigint_string;
use crate::models::{
    ConnectionParams, ForeignKey, Index, Pagination, QueryResult, RoutineInfo, RoutineParameter,
    TableColumn, TableInfo, TriggerInfo, ViewInfo,
};
use crate::pool_manager::get_sqlite_pool;
use extract::extract_value;
use predicate::{push_twin_eq, real_twin};
use sqlx::{Column, Row};

pub use explain::explain_query;

// Helper function to escape double quotes in identifiers for SQLite
fn escape_identifier(name: &str) -> String {
    name.replace('"', "\"\"")
}

fn sqlite_column_from_row(row: &sqlx::sqlite::SqliteRow) -> Option<TableColumn> {
    let pk: i32 = row.try_get("pk").unwrap_or(0);
    let notnull: i32 = row.try_get("notnull").unwrap_or(0);
    // PRAGMA table_xinfo returns NULL for a column without a default, but it
    // reaches us as an empty string. A real `DEFAULT ''` is reported quoted
    // (`''`), so an empty value always means "no default".
    let dflt_value: Option<String> = row
        .try_get::<Option<String>, _>("dflt_value")
        .ok()
        .flatten()
        .filter(|value| !value.is_empty());
    let hidden: i32 = row.try_get("hidden").unwrap_or(0);
    if hidden == 1 {
        return None;
    }

    Some(TableColumn {
        name: row.try_get("name").unwrap_or_default(),
        data_type: row.try_get("type").unwrap_or_default(),
        is_pk: pk > 0,
        is_nullable: notnull == 0,
        is_auto_increment: false,
        is_generated: hidden == 2 || hidden == 3,
        is_invisible: false,
        // PRAGMA reports the default as SQL already.
        default_sql: dflt_value.clone(),
        default_value: dflt_value,
        character_maximum_length: None,
        numeric_precision: None,
        numeric_scale: None,
        comment: None,
        // `type` from PRAGMA table_xinfo is already the declared type
        // (`VARCHAR(255)`, `DECIMAL(10,2)`), so there is nothing to add.
        full_type: None,
        on_update: None,
    })
}

async fn is_generated_column(
    params: &ConnectionParams,
    table: &str,
    column: &str,
) -> Result<bool, String> {
    Ok(get_columns(params, table)
        .await?
        .iter()
        .any(|col| col.name == column && col.is_generated))
}

pub async fn get_schemas(_params: &ConnectionParams) -> Result<Vec<String>, String> {
    Ok(vec![])
}

pub async fn get_databases(_params: &ConnectionParams) -> Result<Vec<String>, String> {
    // SQLite doesn't support multiple databases in the same connection
    Ok(vec![])
}

pub async fn get_tables(params: &ConnectionParams) -> Result<Vec<TableInfo>, String> {
    log::debug!("SQLite: Fetching tables for database: {}", params.database);
    let pool = get_sqlite_pool(params).await?;
    let rows = sqlx::query(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
    )
    .fetch_all(&pool)
    .await
    .map_err(|e| e.to_string())?;
    let tables: Vec<TableInfo> = rows
        .iter()
        .map(|r| TableInfo {
            name: r.try_get("name").unwrap_or_default(),
            comment: None,
        })
        .collect();
    log::debug!(
        "SQLite: Found {} tables in {}",
        tables.len(),
        params.database
    );
    Ok(tables)
}

pub async fn get_columns(
    params: &ConnectionParams,
    table_name: &str,
) -> Result<Vec<TableColumn>, String> {
    let pool = get_sqlite_pool(params).await?;

    // Table-valued PRAGMAs accept bound names, including quotes and semicolons,
    // without allowing them to become additional SQL statements.
    let rows = sqlx::query("SELECT * FROM pragma_table_xinfo(?1)")
        .bind(table_name)
        .fetch_all(&pool)
        .await
        .map_err(|e| e.to_string())?;

    Ok(rows.iter().filter_map(sqlite_column_from_row).collect())
}

pub async fn get_routines(_params: &ConnectionParams) -> Result<Vec<RoutineInfo>, String> {
    // SQLite does not support stored procedures
    Ok(vec![])
}

pub async fn get_routine_parameters(
    _params: &ConnectionParams,
    _routine_name: &str,
) -> Result<Vec<RoutineParameter>, String> {
    Ok(vec![])
}

pub async fn get_routine_definition(
    _params: &ConnectionParams,
    _routine_name: &str,
    _routine_type: &str,
) -> Result<String, String> {
    Err("SQLite does not support stored procedures".to_string())
}

pub async fn get_foreign_keys(
    params: &ConnectionParams,
    table_name: &str,
) -> Result<Vec<ForeignKey>, String> {
    let pool = get_sqlite_pool(params).await?;

    let rows = sqlx::query("SELECT * FROM pragma_foreign_key_list(?1)")
        .bind(table_name)
        .fetch_all(&pool)
        .await
        .map_err(|e| e.to_string())?;

    // id, seq, table, from, to, on_update, on_delete, match
    Ok(rows
        .iter()
        .map(|r| {
            let id: i32 = r.try_get("id").unwrap_or(0);
            // PRAGMA foreign_key_list "seq" is 0-based position within the FK;
            // store it 1-based to match the postgres/mysql ordinal convention (#840).
            let seq: i32 = r.try_get("seq").unwrap_or(0);
            ForeignKey {
                name: format!(
                    "fk_{}_{}",
                    id,
                    r.try_get::<String, _>("table").unwrap_or_default()
                ), // SQLite FKs don't always have named constraints exposed easily here, but we construct one
                column_name: r.try_get("from").unwrap_or_default(),
                ref_table: r.try_get("table").unwrap_or_default(),
                ref_column: r.try_get("to").unwrap_or_default(),
                ref_schema: None,
                on_update: r.try_get("on_update").ok(),
                on_delete: r.try_get("on_delete").ok(),
                seq_in_fk: Some(seq + 1),
            }
        })
        .collect())
}

// Batch function: Get all columns for all tables (SQLite must iterate but reuses connection)
pub async fn get_all_columns_batch(
    params: &ConnectionParams,
    table_names: &[String],
) -> Result<std::collections::HashMap<String, Vec<TableColumn>>, String> {
    use std::collections::HashMap;
    let pool = get_sqlite_pool(params).await?;
    let mut result: HashMap<String, Vec<TableColumn>> = HashMap::new();

    for table_name in table_names {
        let rows = sqlx::query("SELECT * FROM pragma_table_xinfo(?1)")
            .bind(table_name)
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;

        let columns: Vec<TableColumn> = rows.iter().filter_map(sqlite_column_from_row).collect();

        result.insert(table_name.clone(), columns);
    }

    Ok(result)
}

// Batch function: Get all foreign keys for all tables (SQLite must iterate but reuses connection)
pub async fn get_all_foreign_keys_batch(
    params: &ConnectionParams,
    table_names: &[String],
) -> Result<std::collections::HashMap<String, Vec<ForeignKey>>, String> {
    use std::collections::HashMap;
    let pool = get_sqlite_pool(params).await?;
    let mut result: HashMap<String, Vec<ForeignKey>> = HashMap::new();

    for table_name in table_names {
        let rows = sqlx::query("SELECT * FROM pragma_foreign_key_list(?1)")
            .bind(table_name)
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;

        let fks: Vec<ForeignKey> = rows
            .iter()
            .map(|r| {
                let id: i32 = r.try_get("id").unwrap_or(0);
                let seq: i32 = r.try_get("seq").unwrap_or(0);
                ForeignKey {
                    name: format!(
                        "fk_{}_{}",
                        id,
                        r.try_get::<String, _>("table").unwrap_or_default()
                    ),
                    column_name: r.try_get("from").unwrap_or_default(),
                    ref_table: r.try_get("table").unwrap_or_default(),
                    ref_column: r.try_get("to").unwrap_or_default(),
                    ref_schema: None,
                    on_update: r.try_get("on_update").ok(),
                    on_delete: r.try_get("on_delete").ok(),
                    seq_in_fk: Some(seq + 1),
                }
            })
            .collect();

        result.insert(table_name.clone(), fks);
    }

    Ok(result)
}

pub async fn get_indexes(
    params: &ConnectionParams,
    table_name: &str,
) -> Result<Vec<Index>, String> {
    let pool = get_sqlite_pool(params).await?;

    use std::collections::HashMap;

    let indexes = sqlx::query("SELECT * FROM pragma_index_list(?1)")
        .bind(table_name)
        .fetch_all(&pool)
        .await
        .map_err(|e| e.to_string())?;

    // Expression columns come back from PRAGMA index_info with a NULL name;
    // their text lives only in the CREATE INDEX DDL, so fetch it to recover them.
    let ddl_rows =
        sqlx::query("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ?1")
            .bind(table_name)
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;
    let mut index_sql: HashMap<String, String> = HashMap::new();
    for row in &ddl_rows {
        let name: String = row.try_get("name").unwrap_or_default();
        if let Ok(Some(sql)) = row.try_get::<Option<String>, _>("sql") {
            index_sql.insert(name, sql);
        }
    }

    let mut result = Vec::new();

    for idx_row in indexes {
        let name: String = idx_row.try_get("name").unwrap_or_default();
        let unique: i32 = idx_row.try_get("unique").unwrap_or(0);
        let origin: String = idx_row.try_get("origin").unwrap_or_default(); // pk for primary key
        let partial: i32 = idx_row.try_get("partial").unwrap_or(0);

        let info_rows = sqlx::query("SELECT * FROM pragma_index_info(?1)")
            .bind(&name)
            .fetch_all(&pool)
            .await
            .map_err(|e| e.to_string())?;

        let parsed_columns = index_sql
            .get(&name)
            .map(|sql| parse_sqlite_index_columns(sql));

        for info in info_rows {
            let seqno: i32 = info.try_get("seqno").unwrap_or(0);
            let col_name = info.try_get::<Option<String>, _>("name").ok().flatten();
            let is_expression = col_name.is_none();
            let column_name = if is_expression {
                parsed_columns
                    .as_ref()
                    .and_then(|cols| cols.get(seqno as usize))
                    .cloned()
                    .unwrap_or_default()
            } else {
                col_name.unwrap_or_default()
            };
            result.push(Index {
                name: name.clone(),
                column_name,
                is_unique: unique > 0,
                is_primary: origin == "pk",
                seq_in_index: seqno,
                is_expression,
                is_partial: partial > 0,
                is_deferrable: false,
                prefix_length: None,
            });
        }
    }

    Ok(result)
}

/// Extract top-level column/expression tokens from a `CREATE INDEX` column
/// list, e.g. `... ON t (a, lower(b))` -> `["a", "lower(b)"]`.
pub(super) fn parse_sqlite_index_columns(sql: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    let mut started = false;

    for ch in sql.chars() {
        if let Some(q) = quote {
            if started {
                current.push(ch);
            }
            if ch == q {
                quote = None;
            }
            continue;
        }
        match ch {
            '\'' | '"' | '`' => {
                quote = Some(ch);
                if started {
                    current.push(ch);
                }
            }
            '[' => {
                quote = Some(']');
                if started {
                    current.push(ch);
                }
            }
            '(' => {
                depth += 1;
                if depth == 1 {
                    started = true; // column list opens; skip the '(' itself
                } else {
                    current.push(ch);
                }
            }
            ')' => {
                depth -= 1;
                if depth == 0 {
                    let t = current.trim();
                    if !t.is_empty() {
                        tokens.push(t.to_string());
                    }
                    break;
                }
                current.push(ch);
            }
            ',' if depth == 1 => {
                let t = current.trim();
                if !t.is_empty() {
                    tokens.push(t.to_string());
                }
                current.clear();
            }
            _ => {
                if started {
                    current.push(ch);
                }
            }
        }
    }

    tokens
}

fn sqlite_push_pk_val(
    qb: &mut sqlx::QueryBuilder<sqlx::Sqlite>,
    val: &serde_json::Value,
) -> Result<(), String> {
    match val {
        serde_json::Value::Number(n) => {
            if n.is_i64() {
                qb.push_bind(n.as_i64());
            } else {
                qb.push_bind(n.as_f64());
            }
        }
        serde_json::Value::String(s) => {
            if let Some(n) = parse_unsafe_bigint_string(s) {
                qb.push_bind(n);
            } else {
                qb.push_bind(s.clone());
            }
        }
        serde_json::Value::Bool(b) => {
            qb.push_bind(*b);
        }
        _ => return Err("Unsupported PK type".into()),
    }
    Ok(())
}

fn sqlite_push_expected_where(
    qb: &mut sqlx::QueryBuilder<sqlx::Sqlite>,
    pk_map: &HashMap<String, serde_json::Value>,
    expected_values: &HashMap<String, serde_json::Value>,
) -> Result<(), String> {
    let mut pairs: Vec<(&String, &serde_json::Value)> = expected_values
        .iter()
        .filter(|(col, _)| !pk_map.contains_key(*col))
        .collect();
    pairs.sort_by_key(|(k, _)| k.as_str());
    for (col, val) in pairs {
        qb.push(" AND ");
        if val.is_null() {
            qb.push(format!("\"{}\" IS NULL", escape_identifier(col)));
        } else if let Some(real) = real_twin(val) {
            push_twin_eq(qb, col, val, real, " COLLATE BINARY");
        } else {
            qb.push(format!("\"{}\" = ", escape_identifier(col)));
            sqlite_push_pk_val(qb, val)?;
            // Expected text values must compare case-sensitively even when the
            // column is declared with a case-insensitive collation like NOCASE.
            if matches!(val, serde_json::Value::String(s) if parse_unsafe_bigint_string(s).is_none())
            {
                qb.push(" COLLATE BINARY");
            }
        }
    }
    Ok(())
}

fn sqlite_push_pk_where(
    qb: &mut sqlx::QueryBuilder<sqlx::Sqlite>,
    pk_map: &HashMap<String, serde_json::Value>,
) -> Result<(), String> {
    if pk_map.is_empty() {
        return Err("pk_map must not be empty".into());
    }
    let mut pairs: Vec<(&String, &serde_json::Value)> = pk_map.iter().collect();
    pairs.sort_by_key(|(k, _)| k.as_str());
    let mut first = true;
    for (col, val) in &pairs {
        if !first {
            qb.push(" AND ");
        }
        // Keyless tables identify rows by all comparable columns, so the map
        // may legitimately carry NULLs — `= NULL` never matches, use IS NULL.
        if val.is_null() {
            qb.push(format!("\"{}\" IS NULL", escape_identifier(col)));
        } else if let Some(real) = real_twin(val) {
            push_twin_eq(qb, col, val, real, "");
        } else {
            qb.push(format!("\"{}\" = ", escape_identifier(col)));
            sqlite_push_pk_val(qb, val)?;
        }
        first = false;
    }
    Ok(())
}

pub async fn save_blob_column_to_file(
    params: &ConnectionParams,
    table: &str,
    col_name: &str,
    pk_map: &HashMap<String, serde_json::Value>,
    file_path: &str,
) -> Result<(), String> {
    let pool = get_sqlite_pool(params).await?;
    let mut qb = sqlx::QueryBuilder::<sqlx::Sqlite>::new(format!(
        "SELECT \"{}\" FROM \"{}\" WHERE ",
        escape_identifier(col_name),
        escape_identifier(table)
    ));
    sqlite_push_pk_where(&mut qb, pk_map)?;
    // One read transaction, so the row read is from the snapshot checked.
    let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
    predicate::reject_ambiguous(&mut tx, table, pk_map, None).await?;
    let row = qb
        .build()
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    tx.commit().await.map_err(|e| e.to_string())?;
    let bytes: Vec<u8> = row.try_get(0).map_err(|e| e.to_string())?;
    std::fs::write(file_path, bytes).map_err(|e| e.to_string())
}

pub async fn fetch_blob_column_as_data_url(
    params: &ConnectionParams,
    table: &str,
    col_name: &str,
    pk_map: &HashMap<String, serde_json::Value>,
) -> Result<String, String> {
    let pool = get_sqlite_pool(params).await?;
    let mut qb = sqlx::QueryBuilder::<sqlx::Sqlite>::new(format!(
        "SELECT \"{}\" FROM \"{}\" WHERE ",
        escape_identifier(col_name),
        escape_identifier(table)
    ));
    sqlite_push_pk_where(&mut qb, pk_map)?;
    // One read transaction, so the row read is from the snapshot checked.
    let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
    predicate::reject_ambiguous(&mut tx, table, pk_map, None).await?;
    let row = qb
        .build()
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    tx.commit().await.map_err(|e| e.to_string())?;
    let bytes: Vec<u8> = row.try_get(0).map_err(|e| e.to_string())?;
    Ok(crate::drivers::common::encode_blob_full(&bytes))
}

pub async fn delete_record(
    params: &ConnectionParams,
    table: &str,
    pk_map: &HashMap<String, serde_json::Value>,
) -> Result<u64, String> {
    let pool = get_sqlite_pool(params).await?;
    let mut qb = sqlx::QueryBuilder::<sqlx::Sqlite>::new(format!(
        "DELETE FROM \"{}\" WHERE ",
        escape_identifier(table)
    ));
    sqlite_push_pk_where(&mut qb, pk_map)?;
    predicate::execute_guarded(&pool, table, pk_map, None, qb).await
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
    if is_generated_column(params, table, col_name).await? {
        return Err(format!("Cannot update generated column: {col_name}"));
    }

    let pool = get_sqlite_pool(params).await?;

    let mut qb = sqlx::QueryBuilder::new(format!(
        "UPDATE \"{}\" SET \"{}\" = ",
        escape_identifier(table),
        escape_identifier(col_name)
    ));

    match new_val {
        serde_json::Value::Number(n) => {
            if n.is_i64() {
                qb.push_bind(n.as_i64());
            } else {
                qb.push_bind(n.as_f64());
            }
        }
        serde_json::Value::String(s) => {
            if s == "__USE_DEFAULT__" {
                qb.push("DEFAULT");
            } else if let Some(bytes) =
                crate::drivers::common::decode_blob_wire_format(&s, max_blob_size)
            {
                qb.push_bind(bytes);
            } else if let Some(n) = parse_unsafe_bigint_string(&s) {
                qb.push_bind(n);
            } else {
                qb.push_bind(s);
            }
        }
        serde_json::Value::Bool(b) => {
            qb.push_bind(b);
        }
        serde_json::Value::Null => {
            qb.push("NULL");
        }
        // SQLite has no JSON type: store the text, as the MySQL driver does.
        val @ (serde_json::Value::Object(_) | serde_json::Value::Array(_)) => {
            qb.push_bind(val.to_string());
        }
    }

    qb.push(" WHERE ");
    sqlite_push_pk_where(&mut qb, pk_map)?;
    if let Some(expected) = expected_values {
        sqlite_push_expected_where(&mut qb, pk_map, expected)?;
    }

    predicate::execute_guarded(&pool, table, pk_map, expected_values, qb).await
}

pub async fn insert_record(
    params: &ConnectionParams,
    table: &str,
    data: std::collections::HashMap<String, serde_json::Value>,
    max_blob_size: u64,
) -> Result<u64, String> {
    let pool = get_sqlite_pool(params).await?;
    let generated_columns: std::collections::HashSet<String> = get_columns(params, table)
        .await?
        .into_iter()
        .filter(|col| col.is_generated)
        .map(|col| col.name)
        .collect();

    let mut cols = Vec::new();
    let mut vals = Vec::new();

    for (k, v) in data {
        if generated_columns.contains(&k) {
            return Err(format!("Cannot insert into generated column: {k}"));
        }
        cols.push(format!("\"{}\"", k));
        vals.push(v);
    }

    // Allow empty inserts for auto-generated values (e.g., auto-increment PKs)
    let mut qb = if cols.is_empty() {
        sqlx::QueryBuilder::new(format!("INSERT INTO \"{}\" DEFAULT VALUES", table))
    } else {
        let mut qb = sqlx::QueryBuilder::new(format!(
            "INSERT INTO \"{}\" ({}) VALUES (",
            table,
            cols.join(", ")
        ));

        let mut separated = qb.separated(", ");
        for val in vals {
            match val {
                serde_json::Value::Number(n) => {
                    if n.is_i64() {
                        separated.push_bind(n.as_i64());
                    } else {
                        separated.push_bind(n.as_f64());
                    }
                }
                serde_json::Value::String(s) => {
                    if let Some(bytes) =
                        crate::drivers::common::decode_blob_wire_format(&s, max_blob_size)
                    {
                        // Blob wire format: decode to raw bytes so the DB stores binary data.
                        separated.push_bind(bytes);
                    } else if let Some(n) = parse_unsafe_bigint_string(&s) {
                        separated.push_bind(n);
                    } else {
                        separated.push_bind(s);
                    }
                }
                serde_json::Value::Bool(b) => {
                    separated.push_bind(b);
                }
                serde_json::Value::Null => {
                    separated.push("NULL");
                }
                // SQLite has no JSON type: store the text, as the MySQL driver does.
                val @ (serde_json::Value::Object(_) | serde_json::Value::Array(_)) => {
                    separated.push_bind(val.to_string());
                }
            }
        }
        separated.push_unseparated(")");
        qb
    };

    let query = qb.build();
    let result = query.execute(&pool).await.map_err(|e| e.to_string())?;
    Ok(result.rows_affected())
}

pub async fn get_table_ddl(params: &ConnectionParams, table_name: &str) -> Result<String, String> {
    let pool = get_sqlite_pool(params).await?;
    let query = "SELECT sql FROM sqlite_master WHERE type='table' AND name = ?";
    let row: (String,) = sqlx::query_as(query)
        .bind(table_name)
        .fetch_one(&pool)
        .await
        .map_err(|e| e.to_string())?;
    // The table's own indexes; those SQLite creates for PRIMARY KEY and
    // UNIQUE constraints have no SQL and come with the table.
    let indexes: Vec<(String,)> = sqlx::query_as(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name",
    )
    .bind(table_name)
    .fetch_all(&pool)
    .await
    .map_err(|e| e.to_string())?;
    let mut ddl = format!("{};", row.0);
    for (index,) in indexes {
        ddl.push_str(&format!("\n{index};"));
    }
    Ok(ddl)
}

/// Column names of a statement that returned no rows. `describe` prepares it
/// without the statement cache, which keeps the names from before an
/// `ALTER TABLE`. It steps only read-only statements, so no write runs twice.
async fn statement_column_names(conn: &mut sqlx::SqliteConnection, sql: &str) -> Vec<String> {
    use sqlx::Executor;
    match conn.describe(sql).await {
        Ok(described) => described
            .columns()
            .iter()
            .map(|c| c.name().to_string())
            .collect(),
        Err(_) => Vec::new(),
    }
}

/// The part of a dump that creates the triggers of `tables` again, or an
/// empty string if they have none.
pub async fn dump_triggers(params: &ConnectionParams, tables: &[String]) -> Result<String, String> {
    let pool = get_sqlite_pool(params).await?;
    let triggers: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT tbl_name, name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY rowid",
    )
    .fetch_all(&pool)
    .await
    .map_err(|e| e.to_string())?;
    // `tbl_name` is spelled as in the `CREATE TRIGGER`, not as the table is.
    Ok(triggers
        .into_iter()
        .filter(|(on, _, _)| tables.iter().any(|table| table.eq_ignore_ascii_case(on)))
        // A table renamed since the dump still has the trigger.
        .map(|(_, name, sql)| {
            let name = name.replace('"', "\"\"");
            format!("DROP TRIGGER IF EXISTS \"{name}\";\n{sql};\n")
        })
        .collect())
}

/// Executes one statement against an already-acquired SQLite connection.
/// Shared between `execute_query` and `execute_batch` so the latter can
/// keep a single connection open for transaction (`BEGIN`/`COMMIT`) and
/// temporary table continuity across statements.
async fn exec_on_sqlite_conn(
    conn: &mut sqlx::SqliteConnection,
    query: &str,
    limit: Option<u32>,
    page: u32,
) -> Result<QueryResult, String> {
    // INSERT/UPDATE/DELETE/DDL go through `execute()` so we report the
    // real `rows_affected`.
    if !crate::drivers::common::returns_result_set(query) {
        use sqlx::Executor;
        let exec_result = conn
            .execute(sqlx::query(query))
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

    let is_select = crate::drivers::common::is_select_query(query);
    let mut pagination: Option<Pagination> = None;
    let final_query: String;
    let mut manual_limit = limit;
    // Set when the page is taken while reading rows instead of by a page
    // clause: rows of earlier pages to skip, and rows to keep.
    let mut rows_to_skip = 0usize;
    let mut rows_to_keep: Option<usize> = None;

    if is_select && limit.is_some() {
        let l = limit.unwrap();
        let rules = crate::drivers::common::ScanRules {
            hash_comments: false,
            line_comment_requires_space: false,
            backslash_escapes: false,
            dollar_quoting: false,
            // `LIMIT -1 OFFSET <n>` skips rows without a cap.
            negative_limit_unbounded: true,
            // `[my name]` is a quoted name and `?1` a parameter.
            sqlite_syntax: true,
        };

        if crate::drivers::common::has_unread_row_limit(query, rules)
            || crate::drivers::common::ends_in_unclosed_block_comment(query, rules)
        {
            // `LIMIT 2+3`, `LIMIT 5 OFFSET 1+1`: SQLite takes any scalar
            // expression there, and a page clause after it would be a second
            // LIMIT. After a `/*` that is never closed the clause would be
            // part of the comment. The query runs as written, so its count,
            // offset and errors stay SQLite's own.
            final_query = query.to_string();
            rows_to_skip = crate::drivers::common::calculate_offset(page, l) as usize;
            // +1 for has_more detection, as in the page clause.
            rows_to_keep = Some(l as usize + 1);
        } else {
            final_query = crate::drivers::common::build_paginated_query_for(query, l, page, rules);
        }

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

    // Streaming: `fetch_many` handles both row-returning queries and CTE writes
    // (`WITH ... INSERT/UPDATE/DELETE`) routed here by `returns_result_set`.
    // Only record `Either::Left` `rows_affected()` for write queries so read
    // statements (`SELECT`, `WITH ... SELECT`) never surface stale `sqlite3_changes()`
    // left on the connection by an earlier statement.
    let tracks_affected_rows = crate::ai_activity::classify_query_kind_for_dialect(
        query,
        Some(crate::drivers::driver_trait::SqlDialect::Sqlite),
    ) == "write";
    let start_instant = std::time::Instant::now();
    let mut server_time_ms: Option<f64> = None;
    let mut columns: Vec<String> = Vec::new();
    let mut json_rows = Vec::new();
    let mut affected_rows: u64 = 0;
    let mut truncated = false;

    {
        use futures::stream::StreamExt;
        use sqlx::Executor;

        let mut rows_stream = (&mut *conn).fetch_many(sqlx::query(&final_query));

        while let Some(result) = rows_stream.next().await {
            if server_time_ms.is_none() {
                server_time_ms = Some(start_instant.elapsed().as_secs_f64() * 1000.0);
            }
            match result {
                Ok(sqlx::Either::Left(exec_result)) => {
                    if tracks_affected_rows {
                        affected_rows = affected_rows.saturating_add(exec_result.rows_affected());
                    }
                }
                Ok(sqlx::Either::Right(row)) => {
                    if columns.is_empty() {
                        columns = row.columns().iter().map(|c| c.name().to_string()).collect();
                    }

                    if rows_to_skip > 0 {
                        rows_to_skip -= 1;
                        continue;
                    }

                    if let Some(l) = manual_limit {
                        if json_rows.len() >= l as usize {
                            truncated = true;
                            break;
                        }
                    }

                    let mut json_row = Vec::new();
                    for (i, _) in row.columns().iter().enumerate() {
                        let val = extract_value(&row, i, None);
                        json_row.push(val);
                    }
                    json_rows.push(json_row);

                    if rows_to_keep.is_some_and(|keep| json_rows.len() >= keep) {
                        break;
                    }
                }
                Err(e) => return Err(e.to_string()),
            }
        }
    }

    let (server_time, fetch_time) =
        crate::drivers::common::calculate_query_timing_from_start(start_instant, server_time_ms);

    if columns.is_empty() {
        columns = statement_column_names(conn, &final_query).await;
    }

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
        affected_rows,
        truncated,
        pagination,
        additional_results: None,
        column_sources: None,
        server_time_ms: server_time,
        fetch_time_ms: fetch_time,
    })
}

/// Takes a pooled connection for one run, with the progress handler that
/// lets the query timeout and Stop interrupt it.
async fn acquire_sqlite_run(params: &ConnectionParams) -> Result<cancel::InFlight, String> {
    let pool = get_sqlite_pool(params).await?;
    let conn = pool.acquire().await.map_err(|e| e.to_string())?;
    cancel::InFlight::new(conn).await
}

pub async fn execute_query(
    params: &ConnectionParams,
    query: &str,
    limit: Option<u32>,
    page: u32,
) -> Result<QueryResult, String> {
    let mut run = acquire_sqlite_run(params).await?;
    let outcome = run
        .exec_within_query_timeout(params, query, limit, page)
        .await?;
    run.release().await;
    outcome
}

/// Runs one statement with `PRAGMA query_only` on, inside a transaction that
/// is always rolled back, so SQLite rejects any write the statement attempts.
///
/// The connection goes back to the pool only once the transaction is closed
/// and `query_only` is off again; otherwise it is closed.
pub async fn execute_read_only_query(
    params: &ConnectionParams,
    query: &str,
    limit: Option<u32>,
    page: u32,
) -> Result<QueryResult, String> {
    let mut run = begin_read_only(params).await?;
    let outcome = run
        .exec_within_query_timeout(params, query, limit, page)
        .await?;
    end_read_only(run, params).await;
    outcome
}

async fn begin_read_only(params: &ConnectionParams) -> Result<cancel::InFlight, String> {
    use sqlx::Executor as _;
    let mut run = acquire_sqlite_run(params).await?;
    run.conn()
        .execute(sqlx::raw_sql("PRAGMA query_only = ON; BEGIN"))
        .await
        .map_err(|e| e.to_string())?;
    Ok(run)
}

async fn end_read_only(mut run: cancel::InFlight, params: &ConnectionParams) {
    use sqlx::Executor as _;
    let cleanup = if params.read_only {
        "ROLLBACK"
    } else {
        "ROLLBACK; PRAGMA query_only = OFF"
    };
    match run.conn().execute(sqlx::raw_sql(cleanup)).await {
        Ok(_) => run.release().await,
        Err(e) => log::warn!("SQLite: resetting after a read-only query failed: {e}"),
    }
}

/// Runs a query until it ends or `cancel` is signalled. A stopped statement
/// is reported only once SQLite has ended it.
pub async fn execute_cancellable(
    query: CancellableQuery<'_>,
    cancel: &TransactionalCancelSignal,
) -> Result<Cancellable<QueryResult>, String> {
    let params = query.params;
    let start = async {
        if query.read_only {
            begin_read_only(params).await
        } else {
            acquire_sqlite_run(params).await
        }
    };
    let mut run = tokio::select! {
        biased;
        // The query has not been sent yet.
        _ = cancel.notified() => return Ok(Cancellable::Stopped),
        run = start => run?,
    };
    let (outcome, ended) = run
        .exec_until_cancelled(params, query.query, query.limit, cancel)
        .await;
    if ended {
        if query.read_only {
            end_read_only(run, params).await;
        } else {
            run.release().await;
        }
    }
    outcome
}

/// Runs a sequence of statements on a single pooled connection so
/// `BEGIN`/`COMMIT` and temporary-table visibility survive across
/// statements. SQLite has no user variables, but transactions and temp
/// tables still require a stable connection.
///
/// The query timeout applies to each statement on its own.
pub async fn execute_batch(
    params: &ConnectionParams,
    queries: &[String],
    limit: Option<u32>,
    page: u32,
    on_progress: Option<&crate::drivers::driver_trait::BatchProgressFn>,
) -> Result<Vec<crate::models::BatchStatementResult>, String> {
    let mut run = acquire_sqlite_run(params).await?;
    let mut results = Vec::with_capacity(queries.len());
    let mut stopped = false;
    for (idx, q) in queries.iter().enumerate() {
        let start = std::time::Instant::now();
        let outcome = run
            .exec_within_query_timeout(params, q, limit, page)
            .await?;
        stopped = matches!(&outcome, Err(e) if cancel::is_stopped(e));
        let res = crate::models::BatchStatementResult::from_outcome(start, outcome);
        if let Some(cb) = on_progress {
            cb(idx, &res);
        }
        results.push(res);
        if stopped {
            // SQLite rolls back an open transaction when it stops a write, so
            // running on would continue in autocommit.
            for idx in idx + 1..queries.len() {
                let res = crate::models::BatchStatementResult::from_outcome(
                    std::time::Instant::now(),
                    Err("Not run: an earlier statement was stopped by the query timeout".into()),
                );
                if let Some(cb) = on_progress {
                    cb(idx, &res);
                }
                results.push(res);
            }
            break;
        }
    }
    if stopped {
        // A stopped read can leave the batch's transaction open, and its
        // COMMIT never ran. Roll it back rather than pool a connection that
        // holds the write lock; close the connection if that fails.
        use sqlx::Executor as _;
        match run.conn().execute(sqlx::raw_sql("ROLLBACK")).await {
            Ok(_) => {}
            Err(e) if e.to_string().contains("no transaction is active") => {}
            Err(e) => {
                log::warn!("SQLite: rolling back after a stopped batch failed: {e}");
                return Ok(results);
            }
        }
    }
    run.release().await;
    Ok(results)
}

/// Runs `queries` in one transaction on one connection. At the first failure
/// the transaction is rolled back and that error is returned; if the rollback
/// fails too, the connection is closed rather than pooled.
pub async fn execute_in_transaction(
    params: &ConnectionParams,
    queries: &[String],
) -> Result<Vec<crate::models::QueryResult>, String> {
    let mut run = acquire_sqlite_run(params).await?;
    run.exec_within_query_timeout(params, "BEGIN", None, 1)
        .await??;
    let mut results = Vec::with_capacity(queries.len());
    for query in queries {
        match run.exec_within_query_timeout(params, query, None, 1).await {
            Ok(Ok(result)) => results.push(result),
            Ok(Err(error)) | Err(error) => {
                if let Ok(Ok(_)) = run
                    .exec_within_query_timeout(params, "ROLLBACK", None, 1)
                    .await
                {
                    run.release().await;
                }
                return Err(error);
            }
        }
    }
    run.exec_within_query_timeout(params, "COMMIT", None, 1)
        .await??;
    run.release().await;
    Ok(results)
}

/// Runs `queries` sequentially inside a single SQLite transaction on one
/// pooled connection, with cooperative cancellation and explicit rollback error
/// reporting (never returning a dirty connection to the pool on rollback error).
pub async fn execute_transactional_batch(
    params: &ConnectionParams,
    queries: &[String],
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
    if cancel.is_cancelled() {
        return Ok(crate::models::TransactionalBatchResult {
            completed_batches: 0,
            total_batches,
            cancelled: true,
            rollback_error: None,
            affected_rows: None,
        });
    }

    let mut run = acquire_sqlite_run(params).await?;
    if let Err(err) = exec_on_sqlite_conn(run.conn(), "BEGIN", None, 1).await {
        run.release().await;
        return Err(format!("Failed to start transaction: {err}"));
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
            let stop_flag = run.stop_flag();
            let stmt = run.exec_within_query_timeout(params, q, None, 1);
            tokio::pin!(stmt);
            tokio::select! {
                res = &mut stmt => match res {
                    Ok(Ok(qr)) => StepOutcome::Ok(qr.affected_rows),
                    Ok(Err(err)) => StepOutcome::SqlErr(err),
                    Err(outer_err) => StepOutcome::FatalDetach { cancelled: false, err: outer_err },
                },
                _ = cancel.notified() => {
                    stop_flag.store(true, std::sync::atomic::Ordering::Relaxed);
                    match tokio::time::timeout(cancel::CANCEL_GRACE, &mut stmt).await {
                        Ok(Ok(_)) => {
                            stop_flag.store(false, std::sync::atomic::Ordering::Relaxed);
                            StepOutcome::Cancelled
                        }
                        Ok(Err(outer_err)) => StepOutcome::FatalDetach { cancelled: true, err: outer_err },
                        Err(_) => StepOutcome::FatalDetach {
                            cancelled: true,
                            err: "SQLite did not stop the active statement after cancel; the connection was closed and transaction state may be incomplete.".to_string(),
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

    async fn rollback_sqlite_conn(conn: &mut sqlx::SqliteConnection) -> Result<(), String> {
        match exec_on_sqlite_conn(conn, "ROLLBACK", None, 1).await {
            Ok(_) => Ok(()),
            Err(e) if e.contains("no transaction is active") => Ok(()),
            Err(e) => Err(e),
        }
    }

    if was_cancelled || cancel.is_cancelled() {
        return match rollback_sqlite_conn(run.conn()).await {
            Ok(()) => {
                run.release().await;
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
        return match rollback_sqlite_conn(run.conn()).await {
            Ok(()) => {
                run.release().await;
                Err(err)
            }
            Err(rb_err) => {
                run.detach();
                Err(format!("{err} (Rollback also failed: {rb_err})"))
            }
        };
    }

    match exec_on_sqlite_conn(run.conn(), "COMMIT", None, 1).await {
        Ok(_) => {
            run.release().await;
            Ok(crate::models::TransactionalBatchResult {
                completed_batches,
                total_batches,
                cancelled: false,
                rollback_error: None,
                affected_rows: Some(affected_rows),
            })
        }
        Err(commit_err) => match rollback_sqlite_conn(run.conn()).await {
            Ok(()) => {
                run.release().await;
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

pub async fn get_views(params: &ConnectionParams) -> Result<Vec<ViewInfo>, String> {
    log::debug!("SQLite: Fetching views for database: {}", params.database);
    let pool = get_sqlite_pool(params).await?;
    let rows = sqlx::query("SELECT name FROM sqlite_master WHERE type='view' ORDER BY name ASC")
        .fetch_all(&pool)
        .await
        .map_err(|e| e.to_string())?;
    let views: Vec<ViewInfo> = rows
        .iter()
        .map(|r| ViewInfo {
            name: r.try_get("name").unwrap_or_default(),
            definition: None,
        })
        .collect();
    log::debug!("SQLite: Found {} views in {}", views.len(), params.database);
    Ok(views)
}

pub async fn get_view_definition(
    params: &ConnectionParams,
    view_name: &str,
) -> Result<String, String> {
    let pool = get_sqlite_pool(params).await?;
    let query = "SELECT sql FROM sqlite_master WHERE type='view' AND name = ?";
    let row = sqlx::query(query)
        .bind(view_name)
        .fetch_one(&pool)
        .await
        .map_err(|e| format!("Failed to get view definition: {}", e))?;

    let definition: String = row.try_get("sql").unwrap_or_default();
    Ok(definition)
}

pub async fn create_view(
    params: &ConnectionParams,
    view_name: &str,
    definition: &str,
) -> Result<(), String> {
    let pool = get_sqlite_pool(params).await?;
    let escaped_name = escape_identifier(view_name);
    let query = format!("CREATE VIEW \"{}\" AS {}", escaped_name, definition);
    sqlx::query(&query)
        .execute(&pool)
        .await
        .map_err(|e| format!("Failed to create view: {}", e))?;
    Ok(())
}

pub async fn alter_view(
    params: &ConnectionParams,
    view_name: &str,
    definition: &str,
) -> Result<(), String> {
    let pool = get_sqlite_pool(params).await?;
    // SQLite does not support ALTER VIEW, so we must drop and recreate
    let escaped_name = escape_identifier(view_name);
    let drop_query = format!("DROP VIEW IF EXISTS \"{}\"", escaped_name);
    sqlx::query(&drop_query)
        .execute(&pool)
        .await
        .map_err(|e| format!("Failed to drop view: {}", e))?;

    let create_query = format!("CREATE VIEW \"{}\" AS {}", escaped_name, definition);
    sqlx::query(&create_query)
        .execute(&pool)
        .await
        .map_err(|e| format!("Failed to create view: {}", e))?;

    Ok(())
}

pub async fn drop_view(params: &ConnectionParams, view_name: &str) -> Result<(), String> {
    let pool = get_sqlite_pool(params).await?;
    let escaped_name = escape_identifier(view_name);
    let query = format!("DROP VIEW IF EXISTS \"{}\"", escaped_name);
    sqlx::query(&query)
        .execute(&pool)
        .await
        .map_err(|e| format!("Failed to drop view: {}", e))?;
    Ok(())
}

pub async fn get_view_columns(
    params: &ConnectionParams,
    view_name: &str,
) -> Result<Vec<TableColumn>, String> {
    let pool = get_sqlite_pool(params).await?;

    let rows = sqlx::query("SELECT * FROM pragma_table_xinfo(?1)")
        .bind(view_name)
        .fetch_all(&pool)
        .await
        .map_err(|e| e.to_string())?;

    Ok(rows.iter().filter_map(sqlite_column_from_row).collect())
}

pub async fn get_triggers(params: &ConnectionParams) -> Result<Vec<TriggerInfo>, String> {
    log::debug!(
        "SQLite: Fetching triggers for database: {}",
        params.database
    );
    let pool = get_sqlite_pool(params).await?;
    let rows = sqlx::query(
        "SELECT name, tbl_name, sql FROM sqlite_master WHERE type='trigger' ORDER BY name ASC",
    )
    .fetch_all(&pool)
    .await
    .map_err(|e| e.to_string())?;

    let triggers: Vec<TriggerInfo> = rows
        .iter()
        .map(|r| {
            let name: String = r.try_get("name").unwrap_or_default();
            let table_name: String = r.try_get("tbl_name").unwrap_or_default();
            let sql: String = r.try_get("sql").unwrap_or_default();
            let (timing, event) = parse_sqlite_trigger_timing_event(&sql);
            TriggerInfo {
                name,
                table_name,
                event,
                timing,
                definition: Some(sql),
            }
        })
        .collect();

    log::debug!("SQLite: Found {} triggers", triggers.len());
    Ok(triggers)
}

fn parse_sqlite_trigger_timing_event(sql: &str) -> (String, String) {
    let upper = sql.to_uppercase();
    let timing = if upper.contains("INSTEAD OF") {
        "INSTEAD OF"
    } else if upper.contains("BEFORE") {
        "BEFORE"
    } else if upper.contains("AFTER") {
        "AFTER"
    } else {
        ""
    };
    let event = if upper.contains("INSERT") {
        "INSERT"
    } else if upper.contains("UPDATE") {
        "UPDATE"
    } else if upper.contains("DELETE") {
        "DELETE"
    } else {
        ""
    };
    (timing.to_string(), event.to_string())
}

pub async fn get_trigger_definition(
    params: &ConnectionParams,
    trigger_name: &str,
) -> Result<String, String> {
    let pool = get_sqlite_pool(params).await?;
    let row = sqlx::query("SELECT sql FROM sqlite_master WHERE type='trigger' AND name = ?")
        .bind(trigger_name)
        .fetch_one(&pool)
        .await
        .map_err(|e| format!("Failed to get trigger definition: {}", e))?;
    let sql: String = row.try_get("sql").unwrap_or_default();
    Ok(sql)
}

pub async fn create_trigger(params: &ConnectionParams, trigger_sql: &str) -> Result<(), String> {
    let pool = get_sqlite_pool(params).await?;
    sqlx::query(trigger_sql)
        .execute(&pool)
        .await
        .map_err(|e| format!("Failed to create trigger: {}", e))?;
    Ok(())
}

pub async fn drop_trigger(params: &ConnectionParams, trigger_name: &str) -> Result<(), String> {
    let pool = get_sqlite_pool(params).await?;
    let sql = format!(
        "DROP TRIGGER IF EXISTS \"{}\"",
        escape_identifier(trigger_name)
    );
    sqlx::query(&sql)
        .execute(&pool)
        .await
        .map_err(|e| format!("Failed to drop trigger: {}", e))?;
    Ok(())
}

// ============================================================
// Plugin wrapper
// ============================================================

use crate::drivers::driver_trait::{
    DatabaseDriver, DriverCapabilities, PluginManifest, SqlDialect,
};
use async_trait::async_trait;
use std::collections::HashMap;

pub struct SqliteDriver {
    manifest: PluginManifest,
}

impl SqliteDriver {
    pub fn new() -> Self {
        Self {
            manifest: PluginManifest {
                id: "sqlite".to_string(),
                name: "SQLite".to_string(),
                version: "1.0.0".to_string(),
                description: "SQLite file-based databases".to_string(),
                default_port: None,
                capabilities: DriverCapabilities {
                    schemas: false,
                    single_database: false,
                    views: true,
                    materialized_views: false,
                    routines: false,
                    routine_management: false,
                    routine_debug: None,
                    file_based: true,
                    folder_based: false,
                    // sqlx pools several connections; each would get its own `:memory:` database.
                    in_memory: false,
                    data_files: Vec::new(),
                    connection_string: false,
                    connection_string_example: String::new(),
                    connection_string_examples: Vec::new(),
                    connection_uri: false,
                    connection_uri_schemes: Vec::new(),
                    socks5_proxy: false,
                    identifier_quote: "\"".into(),
                    alter_primary_key: true,
                    auto_increment_keyword: "AUTOINCREMENT".into(),
                    serial_type: String::new(),
                    inline_pk: true,
                    table_query_templates: false,
                    query_documents: false,
                    column_comments: false,
                    drop_table_sql: false,
                    column_stats: false,
                    query_classification: false,
                    query_timeout: true,
                    optimistic_concurrency: true,
                    alter_column: false,
                    create_foreign_keys: false,
                    no_connection_required: false,
                    manage_tables: true,
                    explain: true,
                    readonly: false,
                    read_only_queries: true,
                    readonly_session_properties: false,
                    // Comes with tab sessions for this driver (#1745).
                    manual_commit: false,
                    write_undo: false,
                    table_copy: false,
                    transactional_batch: true,
                    table_export: None,
                    table_import: None,
                    triggers: true,
                    supports_ssl: false,
                    ssl_modes: None,
                    user_management: false,
                    server_sessions: false,
                    server_session_cancel: false,
                    server_session_blocking_chains: false,
                    unix_socket: false,
                    sql_dialect: Some(SqlDialect::Sqlite),
                    sql_syntax: None,
                },
                is_builtin: true,
                engine: Some("sqlite".to_string()),
                paradigms: vec!["sql".to_string()],
                default_username: String::new(),
                color: "#06b6d4".to_string(),
                icon: "sqlite".to_string(),
                settings: vec![],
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
impl DatabaseDriver for SqliteDriver {
    fn manifest(&self) -> &PluginManifest {
        &self.manifest
    }

    fn get_data_types(&self) -> Vec<crate::models::DataTypeInfo> {
        types::get_data_types()
    }

    fn map_inferred_type(&self, kind: &str) -> String {
        match kind {
            "JSON" => "TEXT".to_string(),
            other => other.to_string(),
        }
    }

    fn build_connection_url(
        &self,
        params: &crate::models::ConnectionParams,
    ) -> Result<String, String> {
        // Normalize path separators for URL format (Windows backslashes → forward slashes)
        let path = params.database.to_string().replace('\\', "/");
        // Windows absolute paths (e.g. C:/path/file) need sqlite:///C:/... (3 slashes = empty authority + abs path)
        // Unix absolute paths already start with / so sqlite:// + /path = sqlite:///path
        if path.len() >= 2 && path.chars().nth(1) == Some(':') {
            Ok(format!("sqlite:///{}", path))
        } else {
            Ok(format!("sqlite://{}", path))
        }
    }

    async fn ping(&self, params: &crate::models::ConnectionParams) -> Result<(), String> {
        let conn_id = params.connection_id.as_deref();
        if !crate::pool_manager::has_pool(params, conn_id).await {
            return Err("No active connection pool".into());
        }
        // The worker answers a ping through the handle it already holds, which
        // stays valid on Unix after the file is unlinked. Stat the same path
        // the pool opened, including a leading `~/`.
        if let Some(path) = crate::drivers::db_error::sqlite_ping_path(&params.database.to_string())
        {
            if !path.exists() {
                return Err("unable to open database file".into());
            }
        }
        let pool = crate::pool_manager::get_sqlite_pool_with_id(params, conn_id).await?;
        let mut conn = pool.acquire().await.map_err(|e| e.to_string())?;
        sqlx::Connection::ping(&mut *conn)
            .await
            .map_err(|e| e.to_string())
    }

    async fn test_connection(
        &self,
        params: &crate::models::ConnectionParams,
    ) -> Result<(), String> {
        // Use pool manager directly to avoid URL formatting issues with Windows paths
        crate::pool_manager::get_sqlite_pool(params).await?;
        Ok(())
    }

    async fn get_databases(
        &self,
        params: &crate::models::ConnectionParams,
    ) -> Result<Vec<String>, String> {
        get_databases(params).await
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
        _schema: Option<&str>,
    ) -> Result<Vec<crate::models::TableInfo>, String> {
        get_tables(params).await
    }

    async fn get_columns(
        &self,
        params: &crate::models::ConnectionParams,
        table: &str,
        _schema: Option<&str>,
    ) -> Result<Vec<crate::models::TableColumn>, String> {
        get_columns(params, table).await
    }

    async fn get_foreign_keys(
        &self,
        params: &crate::models::ConnectionParams,
        table: &str,
        _schema: Option<&str>,
    ) -> Result<Vec<crate::models::ForeignKey>, String> {
        get_foreign_keys(params, table).await
    }

    async fn get_indexes(
        &self,
        params: &crate::models::ConnectionParams,
        table: &str,
        _schema: Option<&str>,
    ) -> Result<Vec<crate::models::Index>, String> {
        get_indexes(params, table).await
    }

    async fn get_views(
        &self,
        params: &crate::models::ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<Vec<crate::models::ViewInfo>, String> {
        get_views(params).await
    }

    async fn get_view_definition(
        &self,
        params: &crate::models::ConnectionParams,
        view_name: &str,
        _schema: Option<&str>,
    ) -> Result<String, String> {
        get_view_definition(params, view_name).await
    }

    async fn get_view_columns(
        &self,
        params: &crate::models::ConnectionParams,
        view_name: &str,
        _schema: Option<&str>,
    ) -> Result<Vec<crate::models::TableColumn>, String> {
        get_view_columns(params, view_name).await
    }

    async fn create_view(
        &self,
        params: &crate::models::ConnectionParams,
        view_name: &str,
        definition: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        create_view(params, view_name, definition).await
    }

    async fn alter_view(
        &self,
        params: &crate::models::ConnectionParams,
        view_name: &str,
        definition: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        alter_view(params, view_name, definition).await
    }

    async fn drop_view(
        &self,
        params: &crate::models::ConnectionParams,
        view_name: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        drop_view(params, view_name).await
    }

    async fn get_routines(
        &self,
        params: &crate::models::ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<Vec<crate::models::RoutineInfo>, String> {
        get_routines(params).await
    }

    async fn get_routine_parameters(
        &self,
        params: &crate::models::ConnectionParams,
        routine_name: &str,
        _schema: Option<&str>,
        /* SQLite has no stored routines at all, let alone overloaded ones */
        _identity_args: Option<&str>,
    ) -> Result<Vec<crate::models::RoutineParameter>, String> {
        get_routine_parameters(params, routine_name).await
    }

    async fn get_routine_definition(
        &self,
        params: &crate::models::ConnectionParams,
        routine_name: &str,
        routine_type: &str,
        _schema: Option<&str>,
        _identity_args: Option<&str>,
    ) -> Result<String, String> {
        get_routine_definition(params, routine_name, routine_type).await
    }

    async fn get_triggers(
        &self,
        params: &crate::models::ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<Vec<crate::models::TriggerInfo>, String> {
        get_triggers(params).await
    }

    async fn get_trigger_definition(
        &self,
        params: &crate::models::ConnectionParams,
        trigger_name: &str,
        _table_name: &str,
        _schema: Option<&str>,
    ) -> Result<String, String> {
        get_trigger_definition(params, trigger_name).await
    }

    async fn create_trigger(
        &self,
        params: &crate::models::ConnectionParams,
        trigger_sql: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        create_trigger(params, trigger_sql).await
    }

    async fn drop_trigger(
        &self,
        params: &crate::models::ConnectionParams,
        trigger_name: &str,
        _table_name: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        drop_trigger(params, trigger_name).await
    }

    async fn execute_query(
        &self,
        params: &crate::models::ConnectionParams,
        query: &str,
        limit: Option<u32>,
        page: u32,
        _schema: Option<&str>,
    ) -> Result<crate::models::QueryResult, String> {
        execute_query(params, query, limit, page).await
    }

    async fn execute_read_only_query(
        &self,
        params: &crate::models::ConnectionParams,
        query: &str,
        limit: Option<u32>,
        page: u32,
        _schema: Option<&str>,
    ) -> Result<crate::models::QueryResult, String> {
        execute_read_only_query(params, query, limit, page).await
    }

    async fn execute_cancellable(
        &self,
        query: CancellableQuery<'_>,
        cancel: &TransactionalCancelSignal,
    ) -> Result<Cancellable<QueryResult>, String> {
        execute_cancellable(query, cancel).await
    }

    async fn execute_batch(
        &self,
        params: &crate::models::ConnectionParams,
        queries: &[String],
        limit: Option<u32>,
        page: u32,
        _schema: Option<&str>,
        on_progress: Option<&crate::drivers::driver_trait::BatchProgressFn>,
    ) -> Result<Vec<crate::models::BatchStatementResult>, String> {
        execute_batch(params, queries, limit, page, on_progress).await
    }

    async fn execute_in_transaction(
        &self,
        params: &crate::models::ConnectionParams,
        queries: &[String],
        _schema: Option<&str>,
    ) -> Result<Vec<crate::models::QueryResult>, String> {
        execute_in_transaction(params, queries).await
    }

    async fn execute_transactional_batch(
        &self,
        params: &crate::models::ConnectionParams,
        queries: &[String],
        _schema: Option<&str>,
        cancel: &crate::commands::TransactionalCancelSignal,
        on_progress: Option<&crate::drivers::driver_trait::TransactionalProgressFn>,
    ) -> Result<crate::models::TransactionalBatchResult, String> {
        execute_transactional_batch(params, queries, cancel, on_progress).await
    }

    async fn explain_query(
        &self,
        params: &crate::models::ConnectionParams,
        query: &str,
        _analyze: bool,
        _schema: Option<&str>,
    ) -> Result<crate::models::ExplainQueryOutput, String> {
        explain_query(params, query).await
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
        let single_pk = columns.iter().filter(|c| c.is_pk).count() == 1;
        for col in &columns {
            let mut def = format!("\"{}\" {}", col.name.replace('"', "\"\""), col.data_type);
            if col.is_pk && single_pk {
                def.push_str(" PRIMARY KEY");
                if col.is_auto_increment {
                    def.push_str(" AUTOINCREMENT");
                }
            }
            if !col.is_nullable && !(col.is_pk && single_pk) {
                def.push_str(" NOT NULL");
            }
            if let Some(default) = &col.default_value {
                def.push_str(&format!(" DEFAULT {}", default));
            }
            col_defs.push(def);
            if col.is_pk && !single_pk {
                pk_cols.push(format!("\"{}\"", col.name.replace('"', "\"\"")));
            }
        }
        if !pk_cols.is_empty() {
            col_defs.push(format!("PRIMARY KEY ({})", pk_cols.join(", ")));
        }
        Ok(vec![format!(
            "CREATE TABLE \"{}\" (\n  {}\n)",
            table_name.replace('"', "\"\""),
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
            "ALTER TABLE \"{}\" ADD COLUMN \"{}\" {}",
            table.replace('"', "\"\""),
            column.name.replace('"', "\"\""),
            column.data_type
        );
        if !column.is_nullable {
            def.push_str(" NOT NULL");
        }
        if let Some(default) = &column.default_value {
            def.push_str(&format!(" DEFAULT {}", default));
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
        if old_column.name != new_column.name {
            return Ok(vec![format!(
                "ALTER TABLE \"{}\" RENAME COLUMN \"{}\" TO \"{}\"",
                table.replace('"', "\"\""),
                old_column.name.replace('"', "\"\""),
                new_column.name.replace('"', "\"\"")
            )]);
        }
        Err("SQLite only supports renaming columns. Other column modifications require recreating the table.".into())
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
            .map(|c| format!("\"{}\"", c.replace('"', "\"\"")))
            .collect();
        Ok(vec![format!(
            "CREATE {}INDEX \"{}\" ON \"{}\" ({})",
            unique,
            index_name.replace('"', "\"\""),
            table.replace('"', "\"\""),
            cols.join(", ")
        )])
    }

    async fn get_create_foreign_key_sql(
        &self,
        _params: &crate::models::ConnectionParams,
        _table: &str,
        _fk_name: &str,
        _column: &str,
        _ref_table: &str,
        _ref_column: &str,
        _on_delete: Option<&str>,
        _on_update: Option<&str>,
        _schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        Err("SQLite does not support adding foreign keys to existing tables. Foreign keys must be defined at table creation time.".into())
    }

    async fn get_table_ddl(
        &self,
        params: &crate::models::ConnectionParams,
        table: &str,
        _schema: Option<&str>,
    ) -> Result<String, String> {
        get_table_ddl(params, table).await
    }

    async fn drop_index(
        &self,
        params: &crate::models::ConnectionParams,
        _table: &str,
        index_name: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        let sql = format!("DROP INDEX \"{}\"", index_name.replace('"', "\"\""));
        execute_query(params, &sql, None, 1).await?;
        Ok(())
    }

    async fn drop_foreign_key(
        &self,
        _params: &crate::models::ConnectionParams,
        _table: &str,
        _fk_name: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        Err("SQLite does not support dropping foreign keys".into())
    }

    async fn get_all_columns_batch(
        &self,
        params: &crate::models::ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<HashMap<String, Vec<crate::models::TableColumn>>, String> {
        let tables = get_tables(params).await?;
        let names: Vec<String> = tables.into_iter().map(|t| t.name).collect();
        get_all_columns_batch(params, &names).await
    }

    async fn get_all_foreign_keys_batch(
        &self,
        params: &crate::models::ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<HashMap<String, Vec<crate::models::ForeignKey>>, String> {
        let tables = get_tables(params).await?;
        let names: Vec<String> = tables.into_iter().map(|t| t.name).collect();
        get_all_foreign_keys_batch(params, &names).await
    }

    async fn get_schema_snapshot(
        &self,
        params: &crate::models::ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<Vec<crate::models::TableSchema>, String> {
        let tables = get_tables(params).await?;
        let names: Vec<String> = tables.iter().map(|t| t.name.clone()).collect();
        let mut columns_map = get_all_columns_batch(params, &names).await?;
        let mut fks_map = get_all_foreign_keys_batch(params, &names).await?;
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
