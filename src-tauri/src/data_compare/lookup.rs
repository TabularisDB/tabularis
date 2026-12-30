//! Finds rows of a table again by their keys.
//!
//! A row the search misses counts as missing from the table, and may be deleted
//! from the other one. So there is a search only where `=` is sure to find every
//! row the comparison would match: never between two types, or for text whose
//! case is ignored.

use super::literal::{Literals, ScriptDialect};
use super::model::CompareOptions;
use super::rules::Kind;
use super::value::Cell;
use crate::drivers::driver_trait::SqlDialect;
use crate::dump_utils::DumpDialect;

pub struct KeyColumn {
    pub name: String,
    pub kind: Kind,
    /// What the column it is compared with holds.
    pub other: Kind,
}

pub struct KeyLookup {
    /// `None` for one whose literals aren't known.
    dialect: Option<ScriptDialect>,
    sql: DumpDialect,
    columns: Vec<KeyColumn>,
}

impl KeyLookup {
    /// `None` when a search by this key could miss a row.
    pub fn new(
        dialect: Option<SqlDialect>,
        both_sqlite: bool,
        sql: DumpDialect,
        columns: Vec<KeyColumn>,
        options: CompareOptions,
    ) -> Option<Self> {
        let dialect = ScriptDialect::new(dialect);
        // SQLite keeps dates and the like in whatever form they were written.
        let typed = match dialect {
            Some(ScriptDialect::Sqlite) => both_sqlite,
            dialect => dialect.is_some(),
        };
        let as_written = !options.ignore_case && !options.trim_whitespace;
        let finds = |column: &KeyColumn| match (column.kind, column.other) {
            (Kind::Number, Kind::Number) => true,
            (Kind::Text, Kind::Text) | (Kind::Char, Kind::Char) => as_written,
            (Kind::DateTime { zoned }, Kind::DateTime { zoned: other }) => typed && zoned == other,
            (Kind::Other, _) => false,
            (kind, other) => typed && kind == other,
        };
        (!columns.is_empty() && columns.iter().all(finds)).then_some(Self {
            dialect,
            sql,
            columns,
        })
    }

    /// The condition that finds the rows with one of `keys`, and maybe others.
    /// `None` when one of them can't be written.
    pub fn condition(&self, keys: &[Vec<Cell>]) -> Option<String> {
        let names: Vec<String> = self
            .columns
            .iter()
            .map(|column| self.sql.quote_identifier(&column.name))
            .collect();
        let keys = keys
            .iter()
            .map(|key| {
                let cells = key.iter().zip(&self.columns);
                cells
                    .map(|(cell, column)| self.literal(cell, column.kind))
                    .collect::<Option<Vec<_>>>()
            })
            .collect::<Option<Vec<_>>>()?;
        if let [name] = names.as_slice() {
            return Some(format!("{name} IN ({})", keys.concat().join(", ")));
        }
        let conditions: Vec<String> = keys
            .iter()
            .map(|key| {
                let parts = names.iter().zip(key);
                let parts: Vec<String> = parts.map(|(n, value)| format!("{n} = {value}")).collect();
                format!("({})", parts.join(" AND "))
            })
            .collect();
        Some(conditions.join(" OR "))
    }

    fn literal(&self, cell: &Cell, kind: Kind) -> Option<String> {
        if let Some(dialect) = self.dialect {
            let sql = &self.sql;
            return Literals { dialect, sql }.literal(cell, kind).ok();
        }
        match cell {
            Cell::Number(text) if text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'.' | b'-')) => {
                Some(text.to_string())
            }
            // The rest depends on the dialect: a backslash can be itself or
            // not, a letter can need a prefix, and Oracle has no empty text.
            Cell::Text(text)
                if !text.is_empty()
                    && text.bytes().all(|b| b != b'\\' && matches!(b, b' '..=b'~')) =>
            {
                Some(self.sql.escape_string(text))
            }
            _ => None,
        }
    }
}
