//! Row modes for importing into an existing table (issue #1716): update the
//! rows whose key exists, upsert, or skip them, instead of only inserting.
//!
//! The statements follow the driver's declared `sql_dialect`: `ON CONFLICT`
//! for PostgreSQL and SQLite, `ON DUPLICATE KEY UPDATE` for MySQL upserts when
//! the key is the table's only unique key (MySQL skips insert each missing row
//! with `INSERT ... WHERE NOT EXISTS`), `MERGE` for SQL Server. Any other
//! driver, plugin drivers included, gets an `UPDATE` and an `INSERT ...
//! WHERE NOT EXISTS` per row, and so does an import that leaves a required
//! column out (see [`leaves_required_column_out`]). Each batch also starts
//! with a count of its rows whose key already exists, and runs in one
//! transaction, which gives exact inserted, updated and skipped counts without
//! relying on affected-row numbers.

use std::collections::{HashMap, HashSet};

use serde::Deserialize;

use crate::drivers::driver_trait::SqlDialect;
use crate::models::{Index, TableColumn};

/// What an import does with each row.
#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum RowMode {
    /// Insert every row (a key that exists fails the import).
    #[default]
    Insert,
    /// Update the rows whose key exists, ignore the others.
    Update,
    /// Update the rows whose key exists, insert the others.
    Upsert,
    /// Insert only the rows whose key does not exist.
    Skip,
}

/// How a batch is written in a mode other than [`RowMode::Insert`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Strategy {
    OnConflict,
    OnDuplicateKey,
    Merge,
    UpdateThenInsert,
}

/// The strategy for `dialect`. MySQL's `ON DUPLICATE KEY UPDATE` reacts to a
/// duplicate in any unique key, so it is only used when the import's key is
/// the table's only one.
///
/// PostgreSQL, SQLite and MySQL check `NOT NULL` on the proposed row before
/// they look for a conflict, so with `required_left_out` (see
/// [`leaves_required_column_out`]) their single statement fails even when every
/// row exists. The statements per row only insert the rows that are missing.
pub fn strategy(
    dialect: Option<SqlDialect>,
    key_is_only_unique: bool,
    required_left_out: bool,
) -> Strategy {
    match dialect {
        Some(SqlDialect::Postgres | SqlDialect::Sqlite | SqlDialect::Mysql)
            if required_left_out =>
        {
            Strategy::UpdateThenInsert
        }
        Some(SqlDialect::Postgres | SqlDialect::Sqlite) => Strategy::OnConflict,
        Some(SqlDialect::Mysql) if key_is_only_unique => Strategy::OnDuplicateKey,
        Some(SqlDialect::Mssql) => Strategy::Merge,
        _ => Strategy::UpdateThenInsert,
    }
}

/// Whether the import leaves out a column that a new row needs a value for:
/// `NOT NULL`, without a default, and not filled in by the database. A driver
/// that does not report one of those makes the import write row by row, which
/// is slower but writes the same rows.
pub fn leaves_required_column_out(columns: &[String], table_columns: &[TableColumn]) -> bool {
    table_columns.iter().any(|c| {
        !c.is_nullable
            && !c.is_auto_increment
            && !c.is_generated
            && c.default_value.is_none()
            && c.default_sql.is_none()
            && !columns.contains(&c.name)
    })
}

/// The table's unique keys: its primary key, then each unique index that
/// lists only columns and covers every row, each as its column names. A
/// partial index or a deferrable unique/primary-key constraint is left out
/// because `ON CONFLICT` cannot infer it without extra predicates or at all.
pub fn unique_keys(columns: &[TableColumn], indexes: &[Index]) -> Vec<Vec<String>> {
    let mut keys = Vec::new();
    let primary: Vec<String> = columns
        .iter()
        .filter(|c| c.is_pk)
        .map(|c| c.name.clone())
        .collect();
    let primary_index_ineligible = indexes.iter().any(|i| {
        i.is_primary
            && (i.is_expression || i.is_partial || i.is_deferrable || i.prefix_length.is_some())
    });
    if !primary.is_empty() && !primary_index_ineligible {
        keys.push(primary);
    }
    let mut names: Vec<&str> = Vec::new();
    for index in indexes {
        if (index.is_unique || index.is_primary) && !names.contains(&index.name.as_str()) {
            names.push(&index.name);
        }
    }
    for name in names {
        let mut parts: Vec<&Index> = indexes.iter().filter(|i| i.name == name).collect();
        if parts.iter().any(|i| {
            i.is_expression || i.is_partial || i.is_deferrable || i.prefix_length.is_some()
        }) {
            continue;
        }
        parts.sort_by_key(|i| i.seq_in_index);
        let key: Vec<String> = parts.iter().map(|i| i.column_name.clone()).collect();
        if !keys.iter().any(|k| same_names(k, &key)) {
            keys.push(key);
        }
    }
    keys
}

/// Whether the table has at most one primary or unique index, counting the
/// expression and partial ones that [`unique_keys`] leaves out: MySQL's
/// `ON DUPLICATE KEY UPDATE` reacts to a duplicate in any of them.
pub fn has_one_unique_index(columns: &[TableColumn], indexes: &[Index]) -> bool {
    let mut names: HashSet<&str> = indexes
        .iter()
        .filter(|i| i.is_unique || i.is_primary)
        .map(|i| i.name.as_str())
        .collect();
    if columns.iter().any(|c| c.is_pk) && !indexes.iter().any(|i| i.is_primary) {
        // A primary key the driver lists among the columns only.
        names.insert("");
    }
    names.len() <= 1
}

/// Whether `a` and `b` list the same column names, in any order. Names are
/// compared exactly: `"id"` and `"ID"` can be two columns of one table.
fn same_names(a: &[String], b: &[String]) -> bool {
    a.len() == b.len() && a.iter().all(|x| b.contains(x))
}

/// The one of `keys` that `requested` names: an exact match, or else the only
/// key that matches when case is ignored.
fn find_key<'a>(requested: &[String], keys: &'a [Vec<String>]) -> Option<&'a Vec<String>> {
    if let Some(key) = keys.iter().find(|k| same_names(k, requested)) {
        return Some(key);
    }
    let mut matching = keys.iter().filter(|k| {
        k.len() == requested.len()
            && requested
                .iter()
                .all(|x| k.iter().any(|y| x.eq_ignore_ascii_case(y)))
    });
    matching.next().filter(|_| matching.next().is_none())
}

/// Whether a column of `data_type` holds integers, so that the database treats
/// `1` and `01` as one value. Matches the type's name words, so `bigint
/// unsigned`, `int(11)` and SQLite's `UNSIGNED BIG INT` count while
/// `interval` or `point` do not.
pub fn is_integer_type(data_type: &str) -> bool {
    const INTEGER_TYPES: [&str; 15] = [
        "int",
        "integer",
        "int2",
        "int4",
        "int8",
        "smallint",
        "bigint",
        "tinyint",
        "mediumint",
        "serial",
        "serial2",
        "serial4",
        "serial8",
        "smallserial",
        "bigserial",
    ];
    data_type
        .to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|word| INTEGER_TYPES.contains(&word))
}

/// A key value as the duplicate check compares it: an integer literal of an
/// integer column in its canonical form (`01` and `+1` become `1`), anything
/// else unchanged, for the database to judge.
pub fn key_value(value: &str, is_integer: bool) -> String {
    match value.parse::<i128>() {
        Ok(n) if is_integer => n.to_string(),
        _ => value.to_string(),
    }
}

/// Checks an import in `mode` against the table's unique keys and returns the
/// positions of the key columns among `columns`. The key has to be one of
/// `keys`, every key column has to be imported and filled in every row, no two
/// rows may share a key, and updating needs a column besides the key. Key
/// values of integer columns in `table_columns` are compared as numbers, the
/// way the database compares them.
pub fn check(
    mode: RowMode,
    key_columns: &[String],
    columns: &[String],
    keys: &[Vec<String>],
    table_columns: &[TableColumn],
    rows: &[Vec<Option<String>>],
) -> Result<Vec<usize>, String> {
    let Some(table_key) = find_key(key_columns, keys) else {
        return Err(format!(
            "The key ({}) is not a primary or unique key of the table",
            key_columns.join(", ")
        ));
    };
    let mut positions = Vec::with_capacity(key_columns.len());
    for key in key_columns {
        // Look the column up by the name the table gives it, so a column
        // that differs from it only in case is not taken for the key.
        let name = table_key
            .iter()
            .find(|c| *c == key)
            .or_else(|| table_key.iter().find(|c| c.eq_ignore_ascii_case(key)));
        let position = columns
            .iter()
            .position(|c| Some(c) == name)
            .ok_or_else(|| format!("The key column '{key}' is not mapped in the import"))?;
        positions.push(position);
    }
    if matches!(mode, RowMode::Update | RowMode::Upsert) && positions.len() == columns.len() {
        return Err("Map a column besides the key to update".to_string());
    }
    // The statements index every row by column position, so a row that is
    // shorter or longer than `columns` is refused before they are built.
    if let Some(n) = rows.iter().position(|row| row.len() != columns.len()) {
        return Err(format!(
            "Row {} has {} values for {} columns",
            n + 1,
            rows[n].len(),
            columns.len()
        ));
    }
    let integer_key: Vec<bool> = positions
        .iter()
        .map(|&position| {
            table_columns
                .iter()
                .find(|c| c.name == columns[position])
                .is_some_and(|c| is_integer_type(&c.data_type))
        })
        .collect();
    let mut seen: HashMap<Vec<String>, usize> = HashMap::with_capacity(rows.len());
    for (n, row) in rows.iter().enumerate() {
        let mut key = Vec::with_capacity(positions.len());
        for ((&position, name), &is_integer) in positions.iter().zip(key_columns).zip(&integer_key)
        {
            match row.get(position) {
                Some(Some(value)) if !value.is_empty() => key.push(key_value(value, is_integer)),
                _ => {
                    return Err(format!(
                        "Row {} has no value for the key column '{name}'",
                        n + 1
                    ))
                }
            }
        }
        if let Some(first) = seen.insert(key, n) {
            return Err(format!(
                "Row {} repeats the key of row {}",
                n + 1,
                first + 1
            ));
        }
    }
    Ok(positions)
}

/// One batch to write: the table and columns quoted, the positions of the
/// key columns, and the rows as SQL literals in column order.
pub struct Batch<'a> {
    pub table: &'a str,
    pub columns: &'a [String],
    pub key: &'a [usize],
    pub rows: &'a [Vec<String>],
}

impl Batch<'_> {
    fn key_matches(&self, row: &[String], table: &str) -> String {
        self.key
            .iter()
            .map(|&k| format!("{table}{} = {}", self.columns[k], row[k]))
            .collect::<Vec<_>>()
            .join(" AND ")
    }

    fn values(&self) -> String {
        self.rows
            .iter()
            .map(|row| format!("({})", row.join(", ")))
            .collect::<Vec<_>>()
            .join(", ")
    }

    fn column_list(&self) -> String {
        self.columns.join(", ")
    }

    fn non_key(&self) -> impl Iterator<Item = &String> {
        self.columns
            .iter()
            .enumerate()
            .filter(|(i, _)| !self.key.contains(i))
            .map(|(_, c)| c)
    }

    fn update(&self, row: &[String]) -> String {
        let set = self
            .columns
            .iter()
            .enumerate()
            .filter(|(i, _)| !self.key.contains(i))
            .map(|(i, c)| format!("{c} = {}", row[i]))
            .collect::<Vec<_>>()
            .join(", ");
        format!(
            "UPDATE {} SET {set} WHERE {}",
            self.table,
            self.key_matches(row, "")
        )
    }

    fn insert_if_missing(&self, row: &[String], dialect: Option<SqlDialect>) -> String {
        let from = match dialect {
            Some(SqlDialect::Mysql | SqlDialect::Oracle) => " FROM DUAL",
            _ => "",
        };
        format!(
            "INSERT INTO {} ({}) SELECT {}{from} WHERE NOT EXISTS (SELECT 1 FROM {} WHERE {})",
            self.table,
            self.column_list(),
            row.join(", "),
            self.table,
            self.key_matches(row, "")
        )
    }
}

/// `SELECT COUNT(*)` of the batch's rows whose key exists in the table.
pub fn count_existing(batch: &Batch) -> String {
    let matches = batch
        .rows
        .iter()
        .map(|row| format!("({})", batch.key_matches(row, "")))
        .collect::<Vec<_>>()
        .join(" OR ");
    format!("SELECT COUNT(*) FROM {} WHERE {matches}", batch.table)
}

/// The statements that write `batch` in `mode` (not [`RowMode::Insert`]).
pub fn write_statements(
    mode: RowMode,
    strategy: Strategy,
    dialect: Option<SqlDialect>,
    batch: &Batch,
) -> Vec<String> {
    if mode == RowMode::Update {
        return batch.rows.iter().map(|row| batch.update(row)).collect();
    }
    let insert = format!(
        "INSERT INTO {} ({}) VALUES {}",
        batch.table,
        batch.column_list(),
        batch.values()
    );
    let keys = batch
        .key
        .iter()
        .map(|&k| batch.columns[k].as_str())
        .collect::<Vec<_>>()
        .join(", ");
    match (strategy, mode) {
        (Strategy::OnConflict, RowMode::Upsert) => {
            let set = batch
                .non_key()
                .map(|c| format!("{c} = excluded.{c}"))
                .collect::<Vec<_>>()
                .join(", ");
            vec![format!("{insert} ON CONFLICT ({keys}) DO UPDATE SET {set}")]
        }
        (Strategy::OnConflict, _) => vec![format!("{insert} ON CONFLICT ({keys}) DO NOTHING")],
        (Strategy::OnDuplicateKey, RowMode::Upsert) => {
            let set = batch
                .non_key()
                .map(|c| format!("{c} = VALUES({c})"))
                .collect::<Vec<_>>()
                .join(", ");
            vec![format!("{insert} ON DUPLICATE KEY UPDATE {set}")]
        }
        // `ON DUPLICATE KEY UPDATE` with a no-op assignment still updates the
        // existing row as far as triggers go: its BEFORE and AFTER UPDATE
        // triggers run. `INSERT IGNORE` would also turn other errors into
        // warnings. So Skip inserts each missing row on its own.
        (Strategy::OnDuplicateKey, _) => batch
            .rows
            .iter()
            .map(|row| batch.insert_if_missing(row, dialect))
            .collect(),
        (Strategy::Merge, mode) => {
            let on = batch
                .key
                .iter()
                .map(|&k| format!("t.{0} = s.{0}", batch.columns[k]))
                .collect::<Vec<_>>()
                .join(" AND ");
            let matched = if mode == RowMode::Upsert {
                let set = batch
                    .non_key()
                    .map(|c| format!("t.{c} = s.{c}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                format!(" WHEN MATCHED THEN UPDATE SET {set}")
            } else {
                String::new()
            };
            let source = batch
                .columns
                .iter()
                .map(|c| format!("s.{c}"))
                .collect::<Vec<_>>()
                .join(", ");
            vec![format!(
                "MERGE INTO {} AS t USING (VALUES {}) AS s ({}) ON {on}{matched} WHEN NOT MATCHED THEN INSERT ({}) VALUES ({source});",
                batch.table,
                batch.values(),
                batch.column_list(),
                batch.column_list(),
            )]
        }
        (Strategy::UpdateThenInsert, mode) => batch
            .rows
            .iter()
            .flat_map(|row| {
                let update = (mode == RowMode::Upsert).then(|| batch.update(row));
                update
                    .into_iter()
                    .chain(std::iter::once(batch.insert_if_missing(row, dialect)))
            })
            .collect(),
    }
}

/// Inserted, updated and skipped counts of a batch of `rows` rows, `existing`
/// of which had a key that was already in the table.
pub fn counts(mode: RowMode, rows: usize, existing: usize) -> (usize, usize, usize) {
    let missing = rows.saturating_sub(existing);
    match mode {
        RowMode::Insert => (rows, 0, 0),
        RowMode::Update => (0, existing, missing),
        RowMode::Upsert => (missing, existing, 0),
        RowMode::Skip => (missing, 0, existing),
    }
}

#[cfg(test)]
#[path = "import_row_modes_tests.rs"]
mod tests;
