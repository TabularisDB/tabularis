//! What a declared column type holds, and how two columns are compared.

use crate::drivers::driver_trait::SqlDialect;
use crate::models::TableColumn;

/// What a column holds, from its declared type.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Bool,
    /// Integers and exact decimals.
    Number,
    /// `single`: four bytes, which hold fewer digits than a double.
    Float {
        single: bool,
    },
    Text,
    /// `CHAR(n)`: the server pads or strips it, so trailing spaces mean
    /// nothing.
    Char,
    Uuid,
    Date,
    Time,
    /// `zoned`: the type stores a moment, not a wall clock.
    DateTime {
        zoned: bool,
    },
    Json,
    Binary,
    /// PostgreSQL's `bit`: digits that aren't a decimal number.
    Bits,
    /// Compared by its text: arrays, ranges, network and other types.
    Other,
}

/// How the values of a pair of columns are compared.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rule {
    /// Same content. Numbers are equal by value.
    Exact,
    Text,
    /// Text without its trailing spaces.
    Char,
    Number,
    Float,
    /// In the precision of a four-byte float, which one of the columns is.
    Single,
    Bool,
    Date,
    DateTime,
    Time,
    Json,
    Uuid,
}

/// The type name without its length, precision and modifiers.
fn base_name(column: &TableColumn) -> String {
    let name = column.data_type.trim().to_ascii_lowercase();
    let name = name.split('(').next().unwrap_or_default().trim_end();
    name.to_string()
}

pub fn kind_of(column: &TableColumn, dialect: Option<SqlDialect>) -> Kind {
    let name = base_name(column);
    if dialect == Some(SqlDialect::Sqlite) {
        return sqlite_kind(&name);
    }
    let full = column.data_type.to_ascii_lowercase();
    if name.ends_with(']') || name.starts_with('_') || name == "array" || full.contains("[]") {
        return Kind::Other;
    }
    let first = name.split(' ').next().unwrap_or_default();
    match first {
        "bool" | "boolean" => Kind::Bool,
        "bit" if dialect == Some(SqlDialect::Postgres) => Kind::Bits,
        "bit" | "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint" | "hugeint"
        | "int2" | "int4" | "int8" | "serial" | "smallserial" | "bigserial" | "serial2"
        | "serial4" | "serial8" | "oid" | "year" | "numeric" | "decimal" | "dec" | "fixed"
        | "number" | "money" | "smallmoney" | "utinyint" | "usmallint" | "uinteger" | "ubigint"
        | "uhugeint" => Kind::Number,
        "real" | "float" | "float4" | "float8" | "double" | "binary_float" | "binary_double" => {
            Kind::Float {
                single: is_single(first, dialect),
            }
        }
        "char" | "character" | "nchar" | "bpchar" | "national" if !name.contains("var") => {
            Kind::Char
        }
        "character" | "varchar" | "varchar2" | "nvarchar" | "nvarchar2" | "national" | "text"
        | "ntext" | "tinytext" | "mediumtext" | "longtext" | "clob" | "nclob" | "string"
        | "name" | "citext" | "enum" | "set" => Kind::Text,
        "uuid" | "uniqueidentifier" => Kind::Uuid,
        "date" => Kind::Date,
        "time" | "timetz" => Kind::Time,
        "timestamptz" | "datetimeoffset" => Kind::DateTime { zoned: true },
        // A row version, not a time.
        "timestamp" if dialect == Some(SqlDialect::Mssql) => Kind::Binary,
        // MySQL stores a TIMESTAMP as UTC.
        "timestamp" => Kind::DateTime {
            zoned: dialect == Some(SqlDialect::Mysql)
                || (full.contains("with") && !full.contains("without")),
        },
        "datetime" | "datetime2" | "smalldatetime" => Kind::DateTime { zoned: false },
        "json" | "jsonb" => Kind::Json,
        "bytea" | "binary" | "varbinary" | "tinyblob" | "blob" | "mediumblob" | "longblob"
        | "image" | "raw" | "rowversion" => Kind::Binary,
        // MySQL sends these in its internal format, as bytes.
        "geometry" | "point" | "linestring" | "polygon" | "multipoint" | "multilinestring"
        | "multipolygon" | "geometrycollection" | "geomcollection"
            if dialect == Some(SqlDialect::Mysql) =>
        {
            Kind::Binary
        }
        _ => Kind::Other,
    }
}

/// Only where the name is known to mean four bytes: `real` and `float` are
/// doubles to some engines.
fn is_single(name: &str, dialect: Option<SqlDialect>) -> bool {
    matches!(
        (dialect, name),
        (Some(SqlDialect::Postgres), "real" | "float4")
            | (Some(SqlDialect::Mysql), "float")
            | (Some(SqlDialect::Mssql), "real")
            | (Some(SqlDialect::Oracle), "binary_float")
    )
}

/// Digits after the decimal point the column keeps: it rounds the rest away
/// without an error. `None` when it has no such limit, or none is known.
pub fn scale_of(column: &TableColumn, dialect: Option<SqlDialect>) -> Option<usize> {
    if dialect == Some(SqlDialect::Sqlite) {
        return None;
    }
    let reported = column.numeric_scale.and_then(|n| usize::try_from(n).ok());
    let declared = column.full_type.as_deref().unwrap_or(&column.data_type);
    // Of `decimal(10,2)`, `datetime(6)`.
    let arguments: Option<Vec<usize>> = declared.split_once('(').and_then(|(_, rest)| {
        let arguments = rest.split(')').next()?.split(',');
        arguments.map(|n| n.trim().parse().ok()).collect()
    });
    let name = base_name(column);
    let name = name.split(' ').next().unwrap_or_default();
    match kind_of(column, dialect) {
        Kind::Number => match name {
            "numeric" | "decimal" | "dec" | "fixed" | "number" => reported
                .or_else(|| arguments.map(|n| n.get(1).copied().unwrap_or(0)))
                // MySQL has no decimal without a scale.
                .or_else(|| (dialect == Some(SqlDialect::Mysql)).then_some(0)),
            "money" | "smallmoney" if dialect == Some(SqlDialect::Postgres) => Some(2),
            "money" | "smallmoney" => Some(4),
            _ => Some(0),
        },
        // MySQL's `float(7,2)`.
        Kind::Float { .. } if dialect == Some(SqlDialect::Mysql) => reported,
        Kind::Time | Kind::DateTime { .. } => {
            arguments
                .and_then(|n| n.first().copied())
                .or(Some(match (dialect, name) {
                    (Some(SqlDialect::Mysql), _) | (_, "smalldatetime") => 0,
                    (Some(SqlDialect::Mssql), "datetime") => 3,
                    (Some(SqlDialect::Mssql), _) => 7,
                    _ => 6,
                }))
        }
        _ => None,
    }
}

/// Characters or bytes a column has room for: as the driver says, or as
/// `character varying(3)` does.
pub fn max_length_of(column: &TableColumn, dialect: Option<SqlDialect>) -> Option<u64> {
    let declared = column.full_type.as_deref().unwrap_or(&column.data_type);
    let sized = matches!(
        kind_of(column, dialect),
        Kind::Text | Kind::Char | Kind::Bits | Kind::Binary
    );
    column.character_maximum_length.or_else(|| {
        let (_, rest) = declared.split_once('(').filter(|_| sized)?;
        rest.split(')').next()?.trim().parse().ok()
    })
}

/// What a SQLite column turns the values it is given into.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Affinity {
    Text,
    /// Text that looks like a number becomes one.
    Numeric,
    /// The same, always as a double.
    Real,
    None,
}

/// SQLite's own rules, which don't know `STRING`, `UUID` or `JSON`.
pub fn sqlite_affinity(column: &TableColumn) -> Affinity {
    let name = column.data_type.to_ascii_lowercase();
    let has = |part: &str| name.contains(part);
    if has("int") {
        Affinity::Numeric
    } else if has("char") || has("clob") || has("text") {
        Affinity::Text
    } else if has("blob") || name.trim().is_empty() {
        Affinity::None
    } else if has("real") || has("floa") || has("doub") {
        Affinity::Real
    } else {
        Affinity::Numeric
    }
}

/// SQLite accepts any type name. Names that carry a meaning come first, then
/// its own affinity rules.
fn sqlite_kind(name: &str) -> Kind {
    let has = |part: &str| name.contains(part);
    if name.is_empty() {
        Kind::Other
    } else if has("bool") {
        Kind::Bool
    } else if has("json") {
        Kind::Json
    } else if has("uuid") || has("guid") {
        Kind::Uuid
    } else if has("datetime") || has("timestamp") {
        Kind::DateTime { zoned: false }
    } else if has("date") {
        Kind::Date
    } else if name == "time" {
        Kind::Time
    } else if has("int") {
        Kind::Number
    } else if has("char") || has("clob") || has("text") || has("string") {
        Kind::Text
    } else if has("blob") {
        Kind::Binary
    } else if has("real") || has("floa") || has("doub") {
        Kind::Float { single: false }
    } else {
        Kind::Number
    }
}

/// How a pair of columns is compared. Two SQLite columns are compared as
/// stored: SQLite keeps text and numbers apart in any column, and dates are
/// text to it.
pub fn rule_for(source: Kind, target: Kind, both_sqlite: bool) -> Rule {
    use Kind::*;
    if both_sqlite {
        return match (source, target) {
            (Text, Text) => Rule::Text,
            (Json, Json) => Rule::Json,
            _ => Rule::Exact,
        };
    }
    let loose = |kind: Kind| matches!(kind, Text | Char | Other);
    let single = |kind: Kind| kind == Float { single: true };
    match (source, target) {
        (Text, Text) => Rule::Text,
        (Char, Text | Char) | (Text, Char) => Rule::Char,
        (Bool, Bool | Number) | (Number, Bool) => Rule::Bool,
        (Bool, other) | (other, Bool) if loose(other) => Rule::Bool,
        (Float { .. }, Float { .. } | Number) | (Number, Float { .. }) => {
            if single(source) || single(target) {
                Rule::Single
            } else {
                Rule::Float
            }
        }
        (Number, Number) => Rule::Number,
        (Date, Date) => Rule::Date,
        (DateTime { .. }, Date | DateTime { .. }) | (Date, DateTime { .. }) => Rule::DateTime,
        (Time, Time) => Rule::Time,
        (Json, Json) => Rule::Json,
        (Uuid, Uuid) => Rule::Uuid,
        // One side has no type of its own for the value: SQLite `TEXT`
        // dates, MariaDB JSON (a `longtext`).
        (kind, other) | (other, kind) if loose(other) && !loose(kind) => match kind {
            Number => Rule::Number,
            Float { single: true } => Rule::Single,
            Float { single: false } => Rule::Float,
            Date => Rule::Date,
            DateTime { .. } => Rule::DateTime,
            Time => Rule::Time,
            Json => Rule::Json,
            Uuid => Rule::Uuid,
            _ => Rule::Exact,
        },
        _ => Rule::Exact,
    }
}

/// Whether equal values of this kind identify the same row on both sides and
/// can be found again with `=`.
pub fn can_be_key(kind: Kind) -> bool {
    !matches!(kind, Kind::Float { .. } | Kind::Json)
}
