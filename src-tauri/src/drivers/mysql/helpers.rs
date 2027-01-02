use crate::drivers::common::full_type_if_distinct;
use sqlx::Row;

// Helper function to escape backticks in identifiers for MySQL
pub(super) fn escape_identifier(name: &str) -> String {
    name.replace('`', "``")
}

/// Quotes an object name, qualified with its database when one is given.
///
/// The pool's session database is the connection default, so on a connection
/// with several databases an unqualified name resolves in the wrong one.
pub(super) fn qualified_name(schema: Option<&str>, name: &str) -> String {
    match schema.filter(|s| !s.is_empty()) {
        Some(s) => format!("`{}`.`{}`", escape_identifier(s), escape_identifier(name)),
        None => format!("`{}`", escape_identifier(name)),
    }
}

/// Renders a `&str` as a quoted MySQL string literal for the text protocol.
///
/// Used when a query has to bypass the prepared-statement protocol (e.g.
/// behind a Warpgate-style bastion that rejects `COM_STMT_PREPARE`): the
/// value can no longer travel as a bind parameter, so it is inlined as an
/// escaped literal instead.
///
/// The escaping depends on the server's `sql_mode`: when `NO_BACKSLASH_ESCAPES`
/// is set (ANSI mode, some bastion targets) the backslash is an ordinary
/// character, so a value like `o\'brien` must close the quote by doubling it
/// (`''`) rather than `\'` — otherwise the literal is mis-parsed and user cell
/// values become an injection vector. Quote doubling is also valid in the
/// default mode, but backslash escaping is not portable, so callers must pass
/// the actual server setting via `no_backslash_escapes`.
pub(super) fn mysql_string_literal(s: &str, no_backslash_escapes: bool) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    if no_backslash_escapes {
        // Backslash is literal here; the single quote is the only metacharacter
        // inside the literal and is escaped by doubling it. Everything else
        // (including control bytes and backslashes) is emitted verbatim.
        for ch in s.chars() {
            if ch == '\'' {
                out.push_str("''");
            } else {
                out.push(ch);
            }
        }
    } else {
        // Default mode: mirror `mysql_real_escape_string` (backslash escapes on).
        for ch in s.chars() {
            match ch {
                '\0' => out.push_str("\\0"),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\\' => out.push_str("\\\\"),
                '\'' => out.push_str("\\'"),
                '"' => out.push_str("\\\""),
                '\u{1a}' => out.push_str("\\Z"),
                c => out.push(c),
            }
        }
    }
    out.push('\'');
    out
}

/// Renders raw bytes as a MySQL hexadecimal literal (`x'..'`) for the text
/// protocol — the inlined equivalent of binding a `Vec<u8>` blob parameter.
pub(super) fn mysql_bytes_literal(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2 + 3);
    out.push_str("x'");
    for b in bytes {
        let _ = write!(out, "{:02x}", b);
    }
    out.push('\'');
    out
}

/// Substitutes each `?` placeholder in `sql` with the next quoted string
/// literal from `binds`, in order. Used to turn a parameterised
/// introspection query into a text-protocol statement. Placeholders past
/// the end of `binds` (and `?` chars when `binds` is empty) are left as-is.
/// `no_backslash_escapes` is forwarded to [`mysql_string_literal`] so the
/// literals match the server's `sql_mode`.
///
/// # Safety
///
/// This treats every `?` as a bind placeholder, so it is only sound for the
/// driver's own hand-written introspection queries (whose `?` chars are
/// exclusively placeholders). It must never be used to render arbitrary user
/// SQL, where a `?` could appear inside a string literal.
pub(super) fn inline_str_placeholders(
    sql: &str,
    binds: &[&str],
    no_backslash_escapes: bool,
) -> String {
    let mut out = String::with_capacity(sql.len());
    let mut iter = binds.iter();
    for ch in sql.chars() {
        if ch == '?' {
            if let Some(b) = iter.next() {
                out.push_str(&mysql_string_literal(b, no_backslash_escapes));
                continue;
            }
        }
        out.push(ch);
    }
    out
}

/// Read a string from a MySQL row by index.
/// MySQL 8 information_schema returns VARBINARY/BLOB instead of VARCHAR,
/// so try_get::<String> fails silently. This falls back to reading raw bytes.
pub(super) fn mysql_row_str(row: &sqlx::mysql::MySqlRow, idx: usize) -> String {
    row.try_get::<String, _>(idx).unwrap_or_else(|_| {
        row.try_get::<Vec<u8>, _>(idx)
            .map(|bytes| String::from_utf8_lossy(&bytes).to_string())
            .unwrap_or_default()
    })
}

/// Optional string variant of mysql_row_str.
pub(super) fn mysql_row_str_opt(row: &sqlx::mysql::MySqlRow, idx: usize) -> Option<String> {
    match row.try_get::<Option<String>, _>(idx) {
        Ok(val) => val,
        Err(_) => row
            .try_get::<Option<Vec<u8>>, _>(idx)
            .ok()
            .flatten()
            .map(|bytes| String::from_utf8_lossy(&bytes).to_string()),
    }
}

/// Read CHARACTER_MAXIMUM_LENGTH, which the column queries cast to UNSIGNED:
/// MySQL 8 reports it as a signed BIGINT and 5.7 as BIGINT UNSIGNED, and sqlx
/// won't decode a signed column into `u64`. NULL means the column has no
/// character length; a value that still fails to decode is logged.
pub(super) fn mysql_row_max_length(
    row: &sqlx::mysql::MySqlRow,
    idx: usize,
    column: &str,
) -> Option<u64> {
    row.try_get::<Option<u64>, _>(idx).unwrap_or_else(|e| {
        log::warn!("MySQL: Could not read the maximum length of column `{column}`: {e}");
        None
    })
}

/// Checks if a string value looks like WKT (Well-Known Text) geometry format
pub(super) fn is_wkt_geometry(s: &str) -> bool {
    let s_upper = s.trim().to_uppercase();
    s_upper.starts_with("POINT(")
        || s_upper.starts_with("LINESTRING(")
        || s_upper.starts_with("POLYGON(")
        || s_upper.starts_with("MULTIPOINT(")
        || s_upper.starts_with("MULTILINESTRING(")
        || s_upper.starts_with("MULTIPOLYGON(")
        || s_upper.starts_with("GEOMETRYCOLLECTION(")
        || s_upper.starts_with("GEOMETRY(")
}

/// Checks if a string value is a raw SQL function call (e.g., ST_GeomFromText(...))
/// This is used to detect when user has entered a complete SQL function that should
/// be inserted directly into the query without parameter binding
pub(super) fn is_raw_sql_function(s: &str) -> bool {
    let trimmed = s.trim().to_uppercase();
    // Check for common SQL spatial function patterns
    // Functions starting with ST_ followed by parenthesis
    if trimmed.starts_with("ST_") {
        return trimmed.contains('(');
    }
    // Legacy function names
    trimmed.starts_with("GEOMFROMTEXT(")
        || trimmed.starts_with("GEOMFROMWKB(")
        || trimmed.starts_with("POINTFROMTEXT(")
        || trimmed.starts_with("POINTFROMWKB(")
}

/// Maps MySQL's `DATA_TYPE` / `COLUMN_TYPE` pair to the `(data_type, full_type)`
/// reported on a `TableColumn`.
///
/// For ENUM and SET, `DATA_TYPE` is only the base name (`enum`) while
/// `COLUMN_TYPE` carries the allowed values (`enum('pending','approved')`), so
/// `COLUMN_TYPE` becomes `data_type` and the UI can offer the values. Every
/// other type keeps the base name in `data_type`, which value handling and
/// SQL generation match on, and `COLUMN_TYPE` (`varchar(255)`,
/// `decimal(10,2)`, `tinyint(1)`, `int unsigned`) goes to `full_type` for
/// display (#1277).
pub(super) fn mysql_column_types(
    data_type: String,
    column_type: String,
) -> (String, Option<String>) {
    if data_type.eq_ignore_ascii_case("enum") || data_type.eq_ignore_ascii_case("set") {
        return (column_type, None);
    }
    let full_type = full_type_if_distinct(&data_type, Some(column_type));
    (data_type, full_type)
}

/// Whether `value` is a `CURRENT_TIMESTAMP`-style default (`CURRENT_TIMESTAMP`,
/// `current_timestamp(3)`, `now()`, `LOCALTIMESTAMP`), which MySQL accepts
/// after `DEFAULT` / `ON UPDATE` without parentheses.
fn is_current_timestamp_default(value: &str) -> bool {
    let lower = value.trim().to_ascii_lowercase();
    let (name, rest) = match lower.find('(') {
        Some(idx) => (&lower[..idx], &lower[idx..]),
        None => (lower.as_str(), ""),
    };
    let known = matches!(
        name.trim_end(),
        "current_timestamp" | "now" | "localtime" | "localtimestamp"
    );
    let args_ok = rest.is_empty()
        || (rest.starts_with('(')
            && rest.ends_with(')')
            && rest[1..rest.len() - 1]
                .trim()
                .chars()
                .all(|c| c.is_ascii_digit()));
    known && args_ok
}

/// The MySQL spatial types, the ones that can carry an SRID attribute.
///
/// MySQL 8 reports a geometry collection column as `geomcollection` in
/// `INFORMATION_SCHEMA.COLUMNS.DATA_TYPE` (WL#2388), next to the
/// `geometrycollection` spelling of the type itself, so both are listed here.
const MYSQL_SPATIAL_TYPES: [&str; 9] = [
    "point",
    "linestring",
    "polygon",
    "multipoint",
    "multilinestring",
    "multipolygon",
    "geometrycollection",
    "geomcollection",
    "geometry",
];

/// Whether the type is one of the MySQL spatial types.
fn is_mysql_spatial_type(data_type: &str) -> bool {
    MYSQL_SPATIAL_TYPES
        .iter()
        .any(|spatial| data_type.trim().eq_ignore_ascii_case(spatial))
}

/// The full type of a spatial column that declares a reference system:
/// `point SRID 4326`.
///
/// MySQL 8 keeps the reference system of a spatial column in an attribute of
/// the column definition, not in its type, so the type alone does not say
/// which reference system the column holds. The full type carries it, in the
/// form MySQL itself writes the column definition, so the DDL and the column
/// editor keep the attribute.
///
/// A column that declares no reference system at all is not the same as a
/// column that declares `SRID 0`: the first takes a value of any reference
/// system, the second only takes one of SRID 0. The attribute is written when
/// the column declares it, so `SRID 0` is kept as it is.
pub(super) fn mysql_spatial_srid_type(data_type: &str, srid: Option<u32>) -> Option<String> {
    let srid = srid?;
    if !is_mysql_spatial_type(data_type) {
        return None;
    }
    Some(format!("{} SRID {}", data_type.trim(), srid))
}

/// What the reference system lookup found for a table.
pub(super) enum SpatialSrsLookup {
    /// The server has no SRID attribute (MySQL 5.7, MariaDB): the columns keep
    /// their plain type.
    Unavailable,
    /// The lookup failed: the reference system of the spatial columns is
    /// unknown, so every spatial column is marked as such.
    Unknown,
    /// The reference system of the spatial columns, by column name.
    Known(std::collections::HashMap<String, u32>),
}

/// The state the lookup leaves the spatial columns in, given what the query
/// for their reference systems returned.
///
/// - A server without the attribute (MySQL 5.7, MariaDB) keeps the plain type.
/// - A query that failed leaves the reference system unknown, so every spatial
///   column is marked as such and nothing is written into it blind.
/// - A query that worked leaves the reference system of each column known.
pub(super) fn mysql_spatial_srs_lookup(
    supports_srs_id: bool,
    query: Result<std::collections::HashMap<String, u32>, String>,
) -> SpatialSrsLookup {
    if !supports_srs_id {
        return SpatialSrsLookup::Unavailable;
    }
    match query {
        Ok(ids) => SpatialSrsLookup::Known(ids),
        Err(_) => SpatialSrsLookup::Unknown,
    }
}

/// The reference systems of the spatial columns, from the decoded rows.
///
/// Each row is the column and its reference system, or the error the decode
/// produced. MySQL reports a NULL `SRS_ID` for a nonspatial column and for a
/// spatial column with no SRID attribute, so the query that reads the
/// attribute keeps only the columns that have one; a row that still reports
/// no reference system is a guard against a server that reports it
/// differently.
///
/// A row that could not be read makes the whole lookup fail: a column whose
/// reference system is unknown must not pass as a column without one.
pub(super) fn mysql_spatial_srs_ids(
    rows: Vec<Result<(String, Option<u64>), String>>,
) -> Result<std::collections::HashMap<String, u32>, String> {
    let mut ids = std::collections::HashMap::new();
    for row in rows {
        let (column, srs_id) = row?;
        let srs_id = srs_id
            .ok_or_else(|| format!("the SRS_ID of the column `{column}` could not be read"))?;
        let srs_id = u32::try_from(srs_id)
            .map_err(|_| format!("the SRS_ID of the column `{column}` is out of range"))?;
        ids.insert(column, srs_id);
    }
    Ok(ids)
}

/// The full type of a spatial column whose reference system could not be
/// read: `point SRID unknown`.
///
/// The marker says the column may carry a reference system that is unknown,
/// so a typed value is refused for it instead of being written blind.
pub(super) fn mysql_spatial_srid_unknown_type(data_type: &str) -> Option<String> {
    if !is_mysql_spatial_type(data_type) {
        return None;
    }
    Some(format!(
        "{} {}",
        data_type.trim(),
        crate::drivers::common::SRID_UNKNOWN_MARKER
    ))
}

/// The full type of a spatial column, given what the reference system lookup
/// found.
///
/// - A column whose reference system was read keeps it: `point SRID 4326`.
/// - A column whose reference system could not be read is marked as unknown:
///   `point SRID unknown`. The marker is not a MySQL declaration, so it can
///   never be written back as one.
/// - A server without the attribute keeps the plain type.
pub(super) fn mysql_spatial_column_type(
    data_type: &str,
    column_name: &str,
    lookup: &SpatialSrsLookup,
) -> Option<String> {
    match lookup {
        SpatialSrsLookup::Unavailable => None,
        SpatialSrsLookup::Unknown => mysql_spatial_srid_unknown_type(data_type),
        SpatialSrsLookup::Known(ids) => {
            mysql_spatial_srid_type(data_type, ids.get(column_name).copied())
        }
    }
}

/// The statements for an ALTER of a spatial column whose reference system
/// could not be read.
///
/// The definition of such a column must not be restated: MySQL drops the
/// reference system attribute when the new definition does not carry it, so
/// the column would change silently. A rename does not restate the
/// definition, so it is the one ALTER that is allowed.
///
/// The rename only carries the name of the column, so every other part of the
/// definition has to stay as it is: a change of the type or of another
/// attribute is refused instead of being dropped.
///
/// The marker only exists on a server that knows the statement: the lookup
/// that produces it starts at MySQL 8.0.3, where `ALTER TABLE ... RENAME
/// COLUMN` arrived.
pub(super) fn mysql_alter_column_with_unknown_srid(
    table: &str,
    old_column: &crate::models::ColumnDefinition,
    new_column: &crate::models::ColumnDefinition,
) -> Result<Vec<String>, String> {
    if old_column.name == new_column.name {
        // The statement restates the definition, so the reference system the
        // column may have would be dropped.
        return Err(crate::drivers::common::unknown_srid_error());
    }
    if !mysql_column_type_unchanged(old_column, new_column) {
        // The rename statement does not carry the type of the column, so a
        // changed type would be dropped with the definition.
        return Err(crate::drivers::common::unknown_srid_error());
    }
    if !mysql_column_attributes_unchanged(old_column, new_column) {
        // The rename statement does not carry the other attributes of the
        // column, so they would be dropped with the definition.
        return Err(crate::drivers::common::unknown_srid_error());
    }
    Ok(vec![format!(
        "ALTER TABLE `{}` RENAME COLUMN `{}` TO `{}`",
        escape_identifier(table),
        escape_identifier(&old_column.name),
        escape_identifier(&new_column.name)
    )])
}

/// Whether the type of the column stays as it is.
fn mysql_column_type_unchanged(
    old_column: &crate::models::ColumnDefinition,
    new_column: &crate::models::ColumnDefinition,
) -> bool {
    old_column
        .data_type
        .trim()
        .eq_ignore_ascii_case(new_column.data_type.trim())
}

/// Whether everything but the name and the type of the column stays as it is.
pub(super) fn mysql_column_attributes_unchanged(
    old_column: &crate::models::ColumnDefinition,
    new_column: &crate::models::ColumnDefinition,
) -> bool {
    old_column.is_nullable == new_column.is_nullable
        && old_column.is_auto_increment == new_column.is_auto_increment
        && old_column.default_value == new_column.default_value
        && old_column.comment == new_column.comment
        && old_column.on_update == new_column.on_update
}

/// Whether the server has the SRID attribute of a spatial column.
///
/// The attribute arrived with MySQL 8.0.0, but `ALTER TABLE ... RENAME
/// COLUMN` — the one statement that renames a column without restating its
/// definition — arrived with MySQL 8.0.3. A column whose reference system
/// could not be read may only be renamed without restating it, so the lookup
/// starts at 8.0.3: before that the columns keep their plain type, the way
/// they did before the attribute was read at all.
///
/// MySQL 5.7 and MariaDB do not have the column in `information_schema`, so
/// the lookup is skipped there too.
pub(super) fn mysql_supports_srs_lookup(version: &str) -> bool {
    let (is_mariadb, _) = mysql_server_flags(version, "");
    if is_mariadb {
        return false;
    }
    let mut parts = version
        .split(|c: char| !c.is_ascii_digit())
        .filter(|part| !part.is_empty())
        .map(|part| part.parse::<u32>().unwrap_or(0));
    let major = parts.next().unwrap_or(0);
    if major != 8 {
        // MySQL 9 and later know the statement, MySQL 5.7 and earlier do not
        // have the attribute at all.
        return major > 8;
    }
    let minor = parts.next().unwrap_or(0);
    if minor > 0 {
        return true;
    }
    // 8.0.x: the rename statement arrived with 8.0.3.
    parts.next().unwrap_or(0) >= 3
}

/// Turns the `COLUMN_DEFAULT` that `information_schema.columns` reports into
/// SQL that can follow `DEFAULT` when the column is restated with `CHANGE` or
/// `MODIFY` (#271).
///
/// - MySQL reports literals as raw text (`new`, `5`, `2020-01-02`): they are
///   quoted as string literals, as `SHOW CREATE TABLE` does. Bit literals
///   (`b'1'`) are kept as they are.
/// - MySQL 8.0+ reports a `BINARY`/`VARBINARY` literal as hex (`0x6162` for
///   `'ab'`), which is kept as a hex literal (`hex_binary_defaults`).
/// - Expression defaults are marked `DEFAULT_GENERATED` in `EXTRA` (MySQL
///   8.0.13+): `CURRENT_TIMESTAMP` style values stay bare, any other
///   expression (`uuid()`) is wrapped in parentheses. MySQL 5.7 has no marker,
///   so a `CURRENT_TIMESTAMP` default of a temporal column is kept bare too.
/// - MariaDB (10.2.7+) already reports the default as SQL (`'new'`,
///   `current_timestamp()`), with `NULL` for no default.
pub(super) fn mysql_default_sql(
    raw: Option<&str>,
    extra: &str,
    data_type: &str,
    is_mariadb: bool,
    no_backslash_escapes: bool,
    hex_binary_defaults: bool,
) -> Option<String> {
    let raw = raw?;
    if is_mariadb {
        return if raw.eq_ignore_ascii_case("null") {
            None
        } else {
            Some(raw.to_string())
        };
    }
    let data_type = data_type.to_ascii_lowercase();
    let generated = extra.to_ascii_lowercase().contains("default_generated");
    if generated {
        if is_current_timestamp_default(raw) {
            return Some(raw.to_string());
        }
        let expr = unescape_generated_default(raw);
        let expr = if no_backslash_escapes {
            standard_string_literals(&expr)
        } else {
            expr
        };
        return Some(format!("({expr})"));
    }
    let temporal = matches!(data_type.as_str(), "timestamp" | "datetime");
    if temporal && is_current_timestamp_default(raw) {
        return Some(raw.to_string());
    }
    if data_type == "bit" && raw.starts_with("b'") {
        return Some(raw.to_string());
    }
    if hex_binary_defaults && matches!(data_type.as_str(), "binary" | "varbinary") {
        if let Some(sql) = binary_hex_default_sql(raw) {
            return Some(sql);
        }
    }
    Some(mysql_string_literal(raw, no_backslash_escapes))
}

/// A hex default as SQL: `0x6162` stays as is, a bare `0x` (empty) is `''`.
fn binary_hex_default_sql(raw: &str) -> Option<String> {
    let digits = raw.strip_prefix("0x")?;
    if !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(if digits.is_empty() {
        "''".to_string()
    } else {
        raw.to_string()
    })
}

/// Whether the server reports binary column defaults as hex: MySQL 8.0+ does,
/// MySQL 5.7 reports the raw bytes and MariaDB a quoted literal.
pub(super) fn mysql_reports_hex_binary_defaults(version: &str) -> bool {
    let (is_mariadb, _) = mysql_server_flags(version, "");
    let major = version
        .split('.')
        .next()
        .and_then(|m| m.parse::<u32>().ok());
    !is_mariadb && major.is_some_and(|m| m >= 8)
}

/// `information_schema.COLUMNS.COLUMN_DEFAULT` reports an expression default
/// with its quotes and backslashes escaped once more than in the expression
/// itself: `concat(_latin1\'a\',_latin1\'b\')` for
/// `concat(_latin1'a',_latin1'b')`. Undo that one level, the way
/// `SHOW CREATE TABLE` prints the expression.
fn unescape_generated_default(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some(next @ ('\'' | '\\')) => out.push(next),
            Some(next) => {
                out.push('\\');
                out.push(next);
            }
            None => out.push('\\'),
        }
    }
    out
}

/// MySQL keeps an expression default's string literals with backslash
/// escapes (`'it\'s'`) even when the session runs with
/// `NO_BACKSLASH_ESCAPES`, where a backslash is an ordinary character and
/// that literal would not end where it should. Rewrite the escapes inside
/// single-quoted literals into the form that mode reads: the character itself,
/// and `''` for a quote. Backquoted identifiers are copied unchanged.
fn standard_string_literals(expr: &str) -> String {
    let mut out = String::with_capacity(expr.len());
    let mut chars = expr.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '`' => {
                out.push(ch);
                for inner in chars.by_ref() {
                    out.push(inner);
                    if inner == '`' {
                        break;
                    }
                }
            }
            '\'' => {
                out.push(ch);
                while let Some(inner) = chars.next() {
                    match inner {
                        '\\' => match chars.next() {
                            Some('0') => out.push('\0'),
                            Some('\'') => out.push_str("''"),
                            Some('b') => out.push('\u{8}'),
                            Some('n') => out.push('\n'),
                            Some('r') => out.push('\r'),
                            Some('t') => out.push('\t'),
                            Some('Z') => out.push('\u{1a}'),
                            // `\%` and `\_` keep their backslash in MySQL.
                            Some(keep @ ('%' | '_')) => {
                                out.push('\\');
                                out.push(keep);
                            }
                            Some(other) => out.push(other),
                            None => out.push('\\'),
                        },
                        '\'' if chars.peek() == Some(&'\'') => {
                            chars.next();
                            out.push_str("''");
                        }
                        '\'' => {
                            out.push(inner);
                            break;
                        }
                        other => out.push(other),
                    }
                }
            }
            other => out.push(other),
        }
    }
    out
}

/// The `ON UPDATE` expression in a column's `EXTRA`
/// (`DEFAULT_GENERATED on update CURRENT_TIMESTAMP` → `CURRENT_TIMESTAMP`).
pub(super) fn mysql_on_update(extra: &str) -> Option<String> {
    const MARKER: &str = "on update ";
    let idx = extra.to_ascii_lowercase().find(MARKER)?;
    let expr = extra[idx + MARKER.len()..].trim();
    (!expr.is_empty()).then(|| expr.to_string())
}

/// Whether the `EXTRA` of a column marks it generated (MySQL 5.7+ reports
/// `VIRTUAL GENERATED` / `STORED GENERATED`, MariaDB 10.1 reports `VIRTUAL` /
/// `PERSISTENT`), unlike `DEFAULT_GENERATED`.
pub(super) fn mysql_is_generated(extra: &str) -> bool {
    extra.split_whitespace().any(|word| {
        word.eq_ignore_ascii_case("VIRTUAL")
            || word.eq_ignore_ascii_case("STORED")
            || word.eq_ignore_ascii_case("PERSISTENT")
    })
}

/// Whether the `EXTRA` of a column marks it `INVISIBLE` (MySQL 8.0.23+,
/// MariaDB 10.3+), such as `DEFAULT_GENERATED INVISIBLE`.
pub(super) fn mysql_is_invisible(extra: &str) -> bool {
    extra
        .split_whitespace()
        .any(|word| word.eq_ignore_ascii_case("INVISIBLE"))
}

/// Returns `true` when a MySQL `@@sql_mode` string includes `NO_BACKSLASH_ESCAPES`.
pub(super) fn sql_mode_has_no_backslash_escapes(mode: &str) -> bool {
    mode.split(',')
        .any(|m| m.trim().eq_ignore_ascii_case("NO_BACKSLASH_ESCAPES"))
}

/// The `sql_mode` for running a SQL file: the session's, without the
/// `PIPES_AS_CONCAT` and `IGNORE_SPACE` that the app's connections add on top
/// of the server's global mode. `None` when there is nothing to take out.
pub(super) fn mysql_script_sql_mode(session: &str, global: &str) -> Option<String> {
    let in_global = |mode: &str| global.split(',').any(|m| m.eq_ignore_ascii_case(mode));
    let added = |mode: &str| {
        ["PIPES_AS_CONCAT", "IGNORE_SPACE"]
            .iter()
            .any(|name| mode.eq_ignore_ascii_case(name))
            && !in_global(mode)
    };
    session.split(',').any(added).then(|| {
        session
            .split(',')
            .filter(|mode| !added(mode))
            .collect::<Vec<_>>()
            .join(",")
    })
}

/// The `sql_mode` for restoring a database dump: the session's, without the
/// modes that refuse a zero date the dumped table already held, as a value or
/// as a default. `None` when there is nothing to take out.
pub(super) fn mysql_dump_sql_mode(session: &str) -> Option<String> {
    let refuses = |mode: &str| {
        // `TRADITIONAL` turns the other two back on.
        ["NO_ZERO_DATE", "NO_ZERO_IN_DATE", "TRADITIONAL"]
            .iter()
            .any(|name| mode.eq_ignore_ascii_case(name))
    };
    session.split(',').any(refuses).then(|| {
        session
            .split(',')
            .filter(|mode| !refuses(mode))
            .collect::<Vec<_>>()
            .join(",")
    })
}

/// Whether `VERSION()` / `@@sql_mode`, read along with the column metadata,
/// say the server is MariaDB / runs with `NO_BACKSLASH_ESCAPES`.
pub(super) fn mysql_server_flags(version: &str, sql_mode: &str) -> (bool, bool) {
    let is_mariadb = version.to_ascii_lowercase().contains("mariadb");
    (is_mariadb, sql_mode_has_no_backslash_escapes(sql_mode))
}
