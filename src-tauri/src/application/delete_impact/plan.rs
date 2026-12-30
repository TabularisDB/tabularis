//! Pure helpers for the delete impact check: grouping foreign keys into
//! references, reading their `ON DELETE` action, and rendering the read-only
//! `COUNT(*)` query for one path of references.

use std::collections::{BTreeMap, HashMap};

use serde::Serialize;
use serde_json::Value;

use crate::drivers::driver_trait::SqlDialect;
use crate::dump_utils::DumpDialect;
use crate::models::ForeignKey;

/// What the database does with a referencing row when the row it references
/// is deleted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DeleteAction {
    /// `CASCADE`: the referencing row is deleted too.
    Cascade,
    /// `SET NULL`: the referencing columns are set to `NULL`.
    SetNull,
    /// `SET DEFAULT`: the referencing columns are set to their default.
    SetDefault,
    /// `RESTRICT` or `NO ACTION`: the delete fails while the row exists.
    Block,
    /// The driver did not report the action, or reported one this check
    /// does not know.
    Unknown,
}

/// Reads an `ON DELETE` rule as drivers report it (`CASCADE`, `SET NULL`,
/// `set_null`, `NO ACTION`, ...), case-insensitively.
pub fn parse_action(on_delete: Option<&str>) -> DeleteAction {
    let Some(rule) = on_delete else {
        return DeleteAction::Unknown;
    };
    let normalized: String = rule
        .trim()
        .to_ascii_uppercase()
        .chars()
        .map(|c| if c == '_' { ' ' } else { c })
        .collect();
    match normalized
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .as_str()
    {
        "CASCADE" => DeleteAction::Cascade,
        "SET NULL" => DeleteAction::SetNull,
        "SET DEFAULT" => DeleteAction::SetDefault,
        "RESTRICT" | "NO ACTION" => DeleteAction::Block,
        _ => DeleteAction::Unknown,
    }
}

/// One foreign key constraint, with its columns in key order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reference {
    /// The referencing table.
    pub table: String,
    pub schema: Option<String>,
    pub constraint: String,
    /// Columns of `table`, in key order.
    pub columns: Vec<String>,
    /// The referenced table.
    pub ref_table: String,
    pub ref_schema: Option<String>,
    /// Columns of `ref_table`, in the same order as `columns`.
    pub ref_columns: Vec<String>,
    pub action: DeleteAction,
    /// What happens when the referenced columns change instead: `ON UPDATE`.
    pub on_update: DeleteAction,
    /// The driver reported an `ON DELETE` rule for this constraint.
    pub reported: bool,
}

/// Groups the per-column rows of `get_all_foreign_keys_batch` into one
/// reference per constraint, so a composite key stays one reference. Tables
/// come from `schema`; a reference without `ref_schema` points into it too.
pub fn group_references(
    fks_by_table: &HashMap<String, Vec<ForeignKey>>,
    schema: Option<&str>,
) -> Vec<Reference> {
    let mut grouped: BTreeMap<(String, String), Vec<&ForeignKey>> = BTreeMap::new();
    for (table, fks) in fks_by_table {
        for fk in fks {
            grouped
                .entry((table.clone(), fk.name.clone()))
                .or_default()
                .push(fk);
        }
    }
    grouped
        .into_iter()
        .map(|((table, constraint), mut fks)| {
            fks.sort_by_key(|fk| fk.seq_in_fk.unwrap_or(i32::MAX));
            let first = fks[0];
            Reference {
                table,
                schema: schema.map(str::to_string),
                constraint,
                columns: fks.iter().map(|fk| fk.column_name.clone()).collect(),
                ref_table: first.ref_table.clone(),
                ref_schema: first
                    .ref_schema
                    .clone()
                    .or_else(|| schema.map(str::to_string)),
                ref_columns: fks.iter().map(|fk| fk.ref_column.clone()).collect(),
                action: parse_action(first.on_delete.as_deref()),
                on_update: parse_action(first.on_update.as_deref()),
                reported: first.on_delete.is_some(),
            }
        })
        .collect()
}

/// How a driver compares table and schema names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NameRule {
    /// Names are equal only as written: PostgreSQL's catalog holds quoted
    /// names as they are, so `"Parents"` and `parents` are two tables.
    Exact,
    /// ASCII letters match in either case, as SQLite compares identifiers.
    /// SQLite reports the referenced table as the `REFERENCES` clause wrote
    /// it, which need not be the case of `CREATE TABLE`.
    AsciiCaseInsensitive,
}

impl NameRule {
    /// The rule of a driver's SQL dialect. Only SQLite folds case: the
    /// catalogs of the other dialects report names as stored.
    pub fn for_dialect(dialect: Option<SqlDialect>) -> Self {
        match dialect {
            Some(SqlDialect::Sqlite) => Self::AsciiCaseInsensitive,
            _ => Self::Exact,
        }
    }

    pub fn same(self, a: &str, b: &str) -> bool {
        match self {
            Self::Exact => a == b,
            Self::AsciiCaseInsensitive => a.eq_ignore_ascii_case(b),
        }
    }

    /// Whether two schemas name the same one. `None` stands for the
    /// connection's default schema, which matches any name: drivers without
    /// schemas report none, and a PostgreSQL tab always names its schema.
    pub fn same_schema(self, a: Option<&str>, b: Option<&str>) -> bool {
        match (a, b) {
            (Some(a), Some(b)) => self.same(a, b),
            _ => true,
        }
    }
}

/// The references that point at `table`, its name compared by `rule`.
pub fn incoming<'a>(
    references: &'a [Reference],
    table: &str,
    schema: Option<&str>,
    rule: NameRule,
) -> Vec<&'a Reference> {
    references
        .iter()
        .filter(|r| {
            rule.same(&r.ref_table, table) && rule.same_schema(r.ref_schema.as_deref(), schema)
        })
        .collect()
}

/// The rows being deleted: each map holds the values of the row's identity
/// columns (its primary key, or every column for a table without one).
pub type RowIdentity = HashMap<String, Value>;

fn alias(level: usize) -> String {
    format!("t{level}")
}

fn column(dialect: &DumpDialect, level: usize, name: &str) -> String {
    format!("{}.{}", alias(level), dialect.quote_identifier(name))
}

/// `t0` matches one of `rows`. A single identity column becomes an `IN`
/// list; otherwise each row is an `AND` of its columns. A `NULL` value is
/// matched with `IS NULL`, as a keyless table's identity can hold one.
fn selected(dialect: &DumpDialect, rows: &[RowIdentity]) -> String {
    if rows.is_empty() {
        return "1 = 0".to_string();
    }
    let single_key = rows
        .iter()
        .all(|row| row.len() == 1 && !row.values().next().is_some_and(Value::is_null))
        && rows.iter().all(|row| row.keys().eq(rows[0].keys()));
    if single_key {
        let key = rows[0].keys().next().cloned().unwrap_or_default();
        let values: Vec<String> = rows
            .iter()
            .map(|row| dialect.escape_value(row[&key].clone()))
            .collect();
        return format!("{} IN ({})", column(dialect, 0, &key), values.join(", "));
    }
    let conditions: Vec<String> = rows
        .iter()
        .map(|row| {
            let mut keys: Vec<&String> = row.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .map(|key| match &row[key] {
                    Value::Null => format!("{} IS NULL", column(dialect, 0, key)),
                    value => format!(
                        "{} = {}",
                        column(dialect, 0, key),
                        dialect.escape_value(value.clone())
                    ),
                })
                .collect();
            if parts.is_empty() {
                "1 = 0".to_string()
            } else {
                format!("({})", parts.join(" AND "))
            }
        })
        .collect();
    conditions.join(" OR ")
}

/// The identity columns of `rows` when every row names the same ones and
/// none of its values is `NULL`, as for a primary key. `None` otherwise, for
/// example for a keyless table whose identity is every column.
fn non_null_identity(rows: &[RowIdentity]) -> Option<Vec<&String>> {
    let first = rows.first()?;
    let mut keys: Vec<&String> = first.keys().collect();
    keys.sort();
    let same = rows.iter().all(|row| {
        row.len() == keys.len()
            && keys
                .iter()
                .all(|key| row.get(*key).is_some_and(|value| !value.is_null()))
    });
    (same && !keys.is_empty()).then_some(keys)
}

/// The read-only query that counts the rows of the last table in `path`
/// that reference, through every reference of `path` in turn, the selected
/// rows of `target`. `path[0]` references `target`, and `path[i]` references
/// the table of `path[i - 1]`. Each step is a correlated `EXISTS`, so the
/// query is plain SQL every dialect accepts.
///
/// With `skip_self`, for a `path` of one reference from `target` to itself, a
/// row that only references itself is not counted: it is the selected row,
/// deleted by the same statement. It is honoured only when the selected rows
/// have a non-`NULL` identity (see [`non_null_identity`]).
pub fn count_sql(
    dialect: &DumpDialect,
    target_schema: Option<&str>,
    target: &str,
    rows: &[RowIdentity],
    path: &[&Reference],
    skip_self: bool,
) -> String {
    // Level 0 is the target, level i the table of path[i - 1].
    let table_at = |level: usize| {
        let (schema, table) = match level {
            0 => (target_schema, target),
            _ => (
                path[level - 1].schema.as_deref(),
                path[level - 1].table.as_str(),
            ),
        };
        dialect.table_ref(dialect.scoped_schema(schema), table)
    };
    let mut condition = selected(dialect, rows);
    let other_row = match non_null_identity(rows) {
        Some(keys) if skip_self && path.len() == 1 => {
            // The referencing row is another row than the selected one: some
            // identity column differs (or is NULL in the referencing row).
            let differs: Vec<String> = keys
                .into_iter()
                .map(|key| {
                    format!(
                        "{1} <> {0} OR {1} IS NULL",
                        column(dialect, 0, key),
                        column(dialect, 1, key)
                    )
                })
                .collect();
            format!(" AND ({})", differs.join(" OR "))
        }
        _ => String::new(),
    };
    for level in 1..=path.len() {
        let extra = if level == 1 { other_row.as_str() } else { "" };
        condition = format!(
            "EXISTS (SELECT 1 FROM {} {} WHERE {}{extra} AND ({condition}))",
            table_at(level - 1),
            alias(level - 1),
            join(dialect, path[level - 1], level - 1, level),
        );
    }
    format!(
        "SELECT COUNT(*) FROM {} {} WHERE {condition}",
        table_at(path.len()),
        alias(path.len())
    )
}

/// `parent.ref_column = child.column` for every column of `reference`.
fn join(dialect: &DumpDialect, reference: &Reference, parent: usize, child: usize) -> String {
    reference
        .columns
        .iter()
        .zip(&reference.ref_columns)
        .map(|(column_name, ref_column)| {
            format!(
                "{} = {}",
                column(dialect, parent, ref_column),
                column(dialect, child, column_name)
            )
        })
        .collect::<Vec<_>>()
        .join(" AND ")
}

/// Reads the single `COUNT(*)` value of a result row, which drivers return
/// as a number or as a string.
pub fn count_value(value: Option<&Value>) -> u64 {
    match value {
        Some(Value::Number(n)) => n.as_u64().unwrap_or(0),
        Some(Value::String(s)) => s.trim().parse().unwrap_or(0),
        _ => 0,
    }
}
