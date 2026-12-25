//! The SQL that reads rows as text and writes them back.
//!
//! Functions and operators name `pg_catalog`, so the session's search path
//! cannot redirect them. Values are read through each type's output function
//! (`format('%s', ...)`) and never through a cast, which a user can define.

use super::super::dml_preview::number;
use super::super::dml_preview::render::quote;
use super::{Stop, MAX_BYTES, MAX_ROWS};
use crate::ai_undo::{Column, NoUndo, Row, Table};
use crate::models::QueryResult;

/// Safe with `standard_conforming_strings` on or off.
pub fn literal(value: &str) -> String {
    let quoted = value.replace('\'', "''");
    if quoted.contains('\\') {
        format!("E'{}'", quoted.replace('\\', "\\\\"))
    } else {
        format!("'{quoted}'")
    }
}

pub fn table_name(table: &Table) -> String {
    format!("{}.{}", quote(&table.schema), quote(&table.name))
}

/// One row as a JSON array of texts. `num_nulls` instead of `IS NULL`, which
/// is also true for a composite value whose fields are all NULL.
fn image(columns: &[&Column], range: &str) -> String {
    let values: Vec<String> = columns
        .iter()
        .map(|column| {
            let value = format!("{range}.{}", quote(&column.name));
            format!(
                "CASE WHEN pg_catalog.num_nulls({value}) OPERATOR(pg_catalog.=) 0 \
                 THEN pg_catalog.format('%s', {value}) END"
            )
        })
        .collect();
    format!(
        "pg_catalog.array_to_json(ARRAY[{}])::pg_catalog.text",
        values.join(", ")
    )
}

/// Wraps a `SELECT` of `image` and `ours` so that one answer holds the count,
/// the size and the rows, and so that too much never leaves the server.
fn capped(picked: &str) -> String {
    format!(
        "WITH picked AS ({picked}), \
         total AS (SELECT pg_catalog.count(*) AS n, \
         COALESCE(pg_catalog.sum(pg_catalog.octet_length(image)), 0) AS bytes, \
         COALESCE(pg_catalog.bool_and(ours), TRUE) AS ours FROM picked) \
         SELECT total.n::pg_catalog.int8, total.bytes::pg_catalog.int8, \
         total.ours::pg_catalog.int4, picked.image \
         FROM total LEFT JOIN picked ON total.n OPERATOR(pg_catalog.<=) {MAX_ROWS} \
         AND total.bytes OPERATOR(pg_catalog.<=) {MAX_BYTES}"
    )
}

pub struct Rows {
    pub rows: Vec<Row>,
    /// The current transaction wrote every one of them.
    pub ours: bool,
}

pub fn decode(result: &QueryResult) -> Result<Rows, Stop> {
    let unreadable = || Stop::Failed("The driver returned rows that cannot be read".to_string());
    let first = result.rows.first().ok_or_else(unreadable)?;
    let field = |at: usize| first.get(at).and_then(number).ok_or_else(unreadable);
    let (count, bytes, ours) = (field(0)? as usize, field(1)? as usize, field(2)? == 1);
    if count > MAX_ROWS || bytes > MAX_BYTES {
        return Err(NoUndo::TooLarge.into());
    }
    let mut rows = Vec::with_capacity(count);
    if count > 0 {
        for row in &result.rows {
            let image = row
                .get(3)
                .and_then(|value| value.as_str())
                .ok_or_else(unreadable)?;
            rows.push(serde_json::from_str(image).map_err(|_| unreadable())?);
        }
    }
    // A driver that cut the result short must not pass for fewer rows.
    if rows.len() != count {
        return Err(unreadable());
    }
    Ok(Rows { rows, ours })
}

/// Reads and locks the rows a statement is about to change. `source` is its
/// target and `WHERE`; `range` the name its columns are read from.
pub fn read_matching(table: &Table, source: &str, range: &str, lock: &str) -> String {
    let columns: Vec<&Column> = table.columns.iter().collect();
    capped(&format!(
        "SELECT {} AS image, TRUE AS ours FROM {source} LIMIT {} {lock}",
        image(&columns, range),
        MAX_ROWS + 1
    ))
}

/// Reads the rows of `table` that have the keys of `rows`.
pub fn read_by_key(table: &Table, rows: &[Row], lock: &str) -> String {
    let wanted: Vec<Row> = rows.iter().map(|row| key_of(table, row)).collect();
    read_by(table, &key_columns(table), &wanted, lock)
}

/// Reads the rows of `table` whose `by` columns hold one of `wanted`.
pub fn read_by(table: &Table, by: &[&Column], wanted: &[Row], lock: &str) -> String {
    let columns: Vec<&Column> = table.columns.iter().collect();
    let positions: Vec<usize> = (0..by.len()).collect();
    capped(&format!(
        "SELECT {} AS image, \
         ((t.xmin::pg_catalog.text)::pg_catalog.int8 OPERATOR(pg_catalog.=) \
         (pg_catalog.txid_current() OPERATOR(pg_catalog.%) 4294967296)) AS ours \
         FROM {} AS t JOIN {} ON {} {lock}",
        image(&columns, "t"),
        table_name(table),
        saved(wanted),
        same_key(by, &positions),
    ))
}

/// Writes the assigned columns of `rows` back.
pub fn update(table: &Table, assigned: &[String], rows: &[Row]) -> String {
    let set: Vec<String> = table
        .columns
        .iter()
        .enumerate()
        .filter(|(_, column)| assigned.contains(&column.name))
        .map(|(at, column)| format!("{} = {}", quote(&column.name), value(column, at)))
        .collect();
    let keys = key_columns(table);
    let positions: Vec<usize> = keys
        .iter()
        .filter_map(|key| table.columns.iter().position(|c| c.name == key.name))
        .collect();
    format!(
        "UPDATE {} AS t SET {} FROM {} WHERE {}",
        table_name(table),
        set.join(", "),
        saved(rows),
        same_key(&keys, &positions),
    )
}

/// Inserts `rows` again and answers with the keys that went in. A row that
/// meets an existing one is left out instead of failing, to name it. All rows
/// go in one statement: they can refer to each other.
pub fn insert(table: &Table, rows: &[Row]) -> String {
    let (names, values): (Vec<String>, Vec<String>) = table
        .columns
        .iter()
        .enumerate()
        // PostgreSQL computes these itself.
        .filter(|(_, column)| !column.generated)
        .map(|(at, column)| (quote(&column.name), value(column, at)))
        .unzip();
    let keys = key_columns(table);
    let returned: Vec<String> = keys.iter().map(|key| quote(&key.name)).collect();
    let inserted = format!(
        "INSERT INTO {} ({}) OVERRIDING SYSTEM VALUE SELECT {} FROM {} \
         ON CONFLICT DO NOTHING RETURNING {}",
        table_name(table),
        names.join(", "),
        values.join(", "),
        saved(rows),
        returned.join(", "),
    );
    format!(
        "WITH restored AS ({inserted}) SELECT {} FROM restored",
        image(&keys, "restored")
    )
}

/// `rows` as a range `saved` whose column `v` holds one row.
fn saved(rows: &[Row]) -> String {
    let json = serde_json::json!(rows).to_string();
    format!(
        "pg_catalog.jsonb_array_elements({}::pg_catalog.jsonb) AS saved(v)",
        literal(&json)
    )
}

/// Value `at` of a saved row, back in the column's own type.
fn value(column: &Column, at: usize) -> String {
    format!(
        "CAST(saved.v OPERATOR(pg_catalog.->>) {at} AS {}.{})",
        quote(&column.type_schema),
        quote(&column.type_name)
    )
}

fn same_key(keys: &[&Column], positions: &[usize]) -> String {
    let parts: Vec<String> = keys
        .iter()
        .zip(positions)
        .map(|(key, at)| {
            format!(
                "t.{} OPERATOR(pg_catalog.=) {}",
                quote(&key.name),
                value(key, *at)
            )
        })
        .collect();
    parts.join(" AND ")
}

/// The primary key, in its own order.
pub fn key_columns(table: &Table) -> Vec<&Column> {
    let mut keys: Vec<&Column> = table.columns.iter().filter(|c| c.key.is_some()).collect();
    keys.sort_by_key(|column| column.key);
    keys
}

pub fn key_of(table: &Table, row: &Row) -> Row {
    values_of(table, &key_columns(table), row)
}

pub fn columns_named<'a>(table: &'a Table, names: &[String]) -> Vec<&'a Column> {
    names
        .iter()
        .filter_map(|name| table.columns.iter().find(|c| c.name == *name))
        .collect()
}

/// The values of `columns` in a saved row.
pub fn values_of(table: &Table, columns: &[&Column], row: &Row) -> Row {
    columns
        .iter()
        .map(|key| {
            table
                .columns
                .iter()
                .position(|column| column.name == key.name)
                .and_then(|at| row.get(at).cloned().flatten())
        })
        .collect()
}
