//! Row transfer through a plugin driver that declares `table_copy`.
//!
//! The plugin reads and writes typed rows over `read_rows` / `insert_records`;
//! this module maps between that JSON and the transfer's [`TransferValue`], and
//! refuses every value the plugin cannot carry exactly, so nothing is written
//! in a changed form.

use crate::drivers::driver_trait::{CopyRows, DatabaseDriver};
use crate::models::{ConnectionParams, TableColumn};
use crate::table_transfer::{
    apply_conversion, ColumnBinding, ConflictMode, Conversion, ConversionRule, Op, OutKind,
    PgTarget, SourceKind, TargetType, TransferValue,
};
use base64::Engine;
use serde_json::{json, Map, Value};

pub(super) fn quote(identifier: &str) -> String {
    format!("\"{}\"", identifier.replace('"', "\"\""))
}

fn literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

pub(super) fn qualified(schema: &str, table: &str) -> String {
    format!("{}.{}", quote(schema), quote(table))
}

/// The `SELECT` a copy reads.
pub(super) fn select_sql(schema: &str, table: &str, bindings: &[ColumnBinding]) -> String {
    let columns: Vec<String> = bindings
        .iter()
        .map(|b| {
            let name = quote(&b.source_column);
            match b.source_kind {
                // `read_rows` returns `null` for a float NaN or Infinity and for a
                // date or time of `infinity` or `24:00:00`, and re-renders JSON; the
                // text form is exact, and `insert_records` accepts it back.
                SourceKind::Float
                | SourceKind::Json
                | SourceKind::Date
                | SourceKind::Time
                | SourceKind::Timestamp
                | SourceKind::TimestampTz => format!("{name}::text"),
                _ => name,
            }
        })
        .collect();
    format!(
        "SELECT {} FROM {}",
        columns.join(", "),
        qualified(schema, table)
    )
}

const WRONG_TYPE: &str = "A source column returned an unexpected type";

fn blob_bytes(text: &str) -> Option<Vec<u8>> {
    let rest = text.strip_prefix("BLOB:")?;
    let (_, after_size) = rest.split_once(':')?;
    let (_, data) = after_size.split_once(':')?;
    base64::engine::general_purpose::STANDARD.decode(data).ok()
}

fn parse_float(text: &str) -> Option<f64> {
    match text {
        "NaN" => Some(f64::NAN),
        "Infinity" => Some(f64::INFINITY),
        "-Infinity" => Some(f64::NEG_INFINITY),
        _ => text.parse().ok(),
    }
}

/// Reads one cell of a `read_rows` page as the value the source column holds.
pub(super) fn read_cell(cell: &Value, kind: SourceKind) -> Result<TransferValue, String> {
    let wrong = || WRONG_TYPE.to_string();
    if cell.is_null() {
        return Ok(TransferValue::Null);
    }
    match kind {
        SourceKind::Bool => cell.as_bool().map(TransferValue::Bool).ok_or_else(wrong),
        // The plugin sends an integer beyond 2^53 as a string.
        SourceKind::Int => match cell {
            Value::Number(n) => n.as_i64().map(TransferValue::Int).ok_or_else(wrong),
            Value::String(text) => text.parse().map(TransferValue::Int).map_err(|_| wrong()),
            _ => Err(wrong()),
        },
        SourceKind::Float => cell
            .as_str()
            .and_then(parse_float)
            .map(TransferValue::Float)
            .ok_or_else(wrong),
        SourceKind::Bytes => cell
            .as_str()
            .and_then(blob_bytes)
            .map(TransferValue::Bytes)
            .ok_or_else(wrong),
        _ => cell
            .as_str()
            .map(|text| TransferValue::Text(text.to_string()))
            .ok_or_else(wrong),
    }
}

/// Converts one page into target-ready rows, in the order of `bindings`.
pub(super) fn convert_page(
    page: &CopyRows,
    bindings: &[ColumnBinding],
    ordinal: &mut u64,
) -> Result<Vec<Vec<TransferValue>>, String> {
    let mut batch = Vec::with_capacity(page.rows.len());
    for row in &page.rows {
        *ordinal += 1;
        if row.len() != bindings.len() {
            return Err(WRONG_TYPE.to_string());
        }
        let mut converted = Vec::with_capacity(bindings.len());
        for (cell, binding) in row.iter().zip(bindings) {
            let value = read_cell(cell, binding.source_kind)?;
            let value = apply_conversion(&binding.conversion, value).map_err(|error| {
                format!(
                    "Source row {ordinal}, column \"{}\" was rejected ({}). Nothing from this batch was written",
                    binding.source_column,
                    error.code()
                )
            })?;
            converted.push(value);
        }
        batch.push(converted);
    }
    Ok(batch)
}

/// First plugin release whose `read_rows` rewinds its cursor correctly after
/// a page cut short by its response size budget. Earlier releases rewind one
/// row too far, so the next page repeats a row
/// (TabularisDB/tabularis-postgresql-plugin#220). Update this to the release
/// that carries the fix.
const PAGING_FIXED_IN: &str = "1.0.0-rc.16";

fn paging_is_safe(plugin_version: &str) -> bool {
    match (
        semver::Version::parse(plugin_version),
        semver::Version::parse(PAGING_FIXED_IN),
    ) {
        (Ok(have), Ok(fixed)) => have >= fixed,
        _ => false,
    }
}

/// A page shorter than requested that still reports `has_more` was cut by the
/// plugin's size budget. On a plugin that miscounts that rewind, continuing
/// would read a row twice, and the copy would write it twice (or fail on its
/// key), so the copy stops before writing the page.
pub(super) fn check_page_complete(
    page: &CopyRows,
    requested: u32,
    plugin_version: &str,
) -> Result<(), String> {
    if page.has_more
        && (page.rows.len() as u64) < u64::from(requested)
        && !paging_is_safe(plugin_version)
    {
        return Err(format!(
            "The plugin cut a page short because of its response size limit, and this plugin \
             release ({plugin_version}) can repeat rows after such a page. Nothing from that \
             page was written. Update the plugin to {PAGING_FIXED_IN} or later"
        ));
    }
    Ok(())
}

fn blob_shaped(text: &str) -> bool {
    blob_bytes(text).is_some()
}

/// True when the exact digits of every number in `text` survive being held as
/// an `f64`, the only number the plugin can pass on.
fn numbers_survive(text: &str) -> bool {
    let strict = Conversion {
        op: Op::DecimalToFloat {
            bits: 64,
            allow_non_finite: false,
        },
        out: OutKind::Float,
        rule: ConversionRule::Checked,
    };
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => {
                i += 1;
                while i < bytes.len() && bytes[i] != b'"' {
                    i += if bytes[i] == b'\\' { 2 } else { 1 };
                }
                i += 1;
            }
            b'-' | b'0'..=b'9' => {
                let start = i;
                while i < bytes.len()
                    && matches!(bytes[i], b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9')
                {
                    i += 1;
                }
                let token = &text[start..i];
                if apply_conversion(&strict, TransferValue::Text(token.to_string())).is_err() {
                    return false;
                }
            }
            _ => i += 1,
        }
    }
    true
}

fn without_whitespace(text: &str) -> String {
    let (mut out, mut in_string, mut escaped) = (String::with_capacity(text.len()), false, false);
    for c in text.chars() {
        if in_string {
            out.push(c);
            match (escaped, c) {
                (true, _) => escaped = false,
                (false, '\\') => escaped = true,
                (false, '"') => in_string = false,
                _ => {}
            }
        } else if c == '"' {
            in_string = true;
            out.push(c);
        } else if !c.is_whitespace() {
            out.push(c);
        }
    }
    out
}

/// A json/jsonb cell as the value the plugin writes. The plugin parses a JSON
/// string as text and a JSON `null` as SQL NULL, and holds every number as an
/// `f64`, so a cell that depends on any of those is refused. A `json` column
/// keeps its text as written, so it must also survive being re-serialized;
/// `jsonb` normalizes on its own.
fn json_cell(text: &str, keeps_text: bool) -> Result<Value, String> {
    let lossy = || "A JSON value cannot be written exactly (lossy)".to_string();
    let value: Value = serde_json::from_str(text).map_err(|_| lossy())?;
    if !matches!(
        value,
        Value::Object(_) | Value::Array(_) | Value::Number(_) | Value::Bool(_)
    ) || !numbers_survive(text)
    {
        return Err(lossy());
    }
    if keeps_text
        && without_whitespace(text) != serde_json::to_string(&value).map_err(|_| lossy())?
    {
        return Err(lossy());
    }
    Ok(value)
}

fn cell_json(
    value: &TransferValue,
    conversion: &Conversion,
    target: &TargetType,
) -> Result<Value, String> {
    let mismatch = || "A converted value does not match its bound type".to_string();
    Ok(match (conversion.out, value) {
        (_, TransferValue::Null) => Value::Null,
        (OutKind::Bool, TransferValue::Bool(v)) => Value::Bool(*v),
        (OutKind::Int, TransferValue::Int(v)) => json!(v),
        (OutKind::Float, TransferValue::Float(v)) => {
            if v.is_nan() {
                json!("NaN")
            } else if v.is_infinite() {
                json!(if *v > 0.0 { "Infinity" } else { "-Infinity" })
            } else {
                json!(v)
            }
        }
        (OutKind::Text, TransferValue::Text(text)) => match target {
            TargetType::Pg(PgTarget::Json) => json_cell(text, true)?,
            TargetType::Pg(PgTarget::Jsonb) => json_cell(text, false)?,
            // The plugin reads a text value shaped like a blob as bytes.
            _ if blob_shaped(text) => {
                return Err("A text value looks like a binary value (lossy)".to_string())
            }
            _ => Value::String(text.clone()),
        },
        (OutKind::Bytes, TransferValue::Bytes(bytes)) => {
            Value::String(crate::drivers::common::encode_blob_full(bytes))
        }
        _ => return Err(mismatch()),
    })
}

/// Names a refused cell without echoing its value.
fn rejected(error: &str, ordinal: usize, column: &str) -> String {
    format!(
        "Target row {ordinal}, column \"{column}\" cannot be written ({error}). Nothing from this batch was written"
    )
}

/// Builds the rows `insert_records` takes: one object per row, keyed by target
/// column.
pub(super) fn insert_rows(
    bindings: &[ColumnBinding],
    rows: &[Vec<TransferValue>],
) -> Result<Vec<Map<String, Value>>, String> {
    rows.iter()
        .enumerate()
        .map(|(index, row)| {
            let mut object = Map::with_capacity(bindings.len());
            for (value, binding) in row.iter().zip(bindings) {
                let cell = cell_json(value, &binding.conversion, &binding.target_type)
                    .map_err(|error| rejected(&error, index + 1, &binding.target_column))?;
                object.insert(binding.target_column.clone(), cell);
            }
            Ok(object)
        })
        .collect()
}

/// A plugin error that quotes the value it could not bind would put row data
/// in a progress message; keep only the part that names the problem.
pub(super) fn describe_error(message: &str) -> String {
    if message.contains("Cannot bind '") {
        "A value could not be bound to its target column type".to_string()
    } else {
        message.chars().take(500).collect()
    }
}

/// Writes one batch in one plugin transaction. Returns `(written, skipped)`.
pub(super) async fn write_batch(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    schema: &str,
    table: &str,
    bindings: &[ColumnBinding],
    rows: &[Vec<TransferValue>],
    conflict: ConflictMode,
) -> Result<(u64, u64), String> {
    let records = insert_rows(bindings, rows)?;
    let outcome = driver
        .insert_records(
            params,
            table,
            Some(schema),
            records,
            conflict == ConflictMode::Skip,
        )
        .await
        .map_err(|error| describe_error(&error))?;
    Ok((outcome.affected_rows, outcome.skipped))
}

/// Fills in what the plugin's `get_columns` leaves out and a copy needs to be
/// exact: the length of a `varchar`, the fractional-second precision of a time
/// or timestamp (a longer text or finer timestamp would be cut or rounded by
/// the server), and whether the server computes a column, which a copy must
/// not write.
pub(super) async fn enrich_columns(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    schema: &str,
    table: &str,
    columns: &mut [TableColumn],
) {
    if columns.is_empty() {
        return;
    }
    let sql = format!(
        "SELECT column_name, character_maximum_length, datetime_precision, \
         (is_generated = 'ALWAYS' OR identity_generation = 'ALWAYS')::text \
         FROM information_schema.columns WHERE table_schema = {} AND table_name = {}",
        literal(schema),
        literal(table)
    );
    let Ok(result) = driver
        .execute_query(params, &sql, None, 1, Some(schema))
        .await
    else {
        return;
    };
    let number = |cell: Option<&Value>| match cell {
        Some(Value::Number(n)) => n.as_u64(),
        Some(Value::String(text)) => text.parse().ok(),
        _ => None,
    };
    for row in &result.rows {
        let Some(name) = row.first().and_then(Value::as_str) else {
            continue;
        };
        let Some(column) = columns.iter_mut().find(|c| c.name == name) else {
            continue;
        };
        if let Some(length) = number(row.get(1)) {
            column.character_maximum_length = Some(length);
        }
        if row.get(3).and_then(Value::as_str) == Some("true") {
            column.is_generated = true;
        }
        if let Some(precision) = number(row.get(2)) {
            column.full_type = with_precision(&column.data_type, precision);
        }
    }
}

/// `timestamp without time zone` → `timestamp(3) without time zone`.
fn with_precision(data_type: &str, precision: u64) -> Option<String> {
    let (base, rest) = data_type.split_once(' ')?;
    matches!(base, "time" | "timestamp").then(|| format!("{base}({precision}) {rest}"))
}

pub(super) async fn estimate_rows(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    schema: &str,
    table: &str,
) -> Option<i64> {
    let sql = format!(
        "SELECT c.reltuples::bigint FROM pg_class c \
         JOIN pg_namespace n ON n.oid = c.relnamespace \
         WHERE n.nspname = {} AND c.relname = {}",
        literal(schema),
        literal(table)
    );
    let result = driver
        .execute_query(params, &sql, None, 1, None)
        .await
        .ok()?;
    let cell = result.rows.first()?.first()?;
    let estimate = match cell {
        Value::Number(n) => n.as_i64()?,
        Value::String(text) => text.parse().ok()?,
        _ => return None,
    };
    (estimate >= 0).then_some(estimate)
}

/// What the server says about itself. Host names are only labels: `localhost.`,
/// `127.0.0.1` and a DNS alias can all name one server, so the server's own
/// answer decides when the names do not already prove it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ServerIdentity {
    /// `pg_control_system().system_identifier`: unique per cluster, and the
    /// same whatever address or tunnel reached it. Not every role may read it.
    pub system_id: Option<String>,
    /// The server-side address and port of the session (NULL on a unix socket).
    pub address: Option<(String, i32)>,
    pub database: String,
}

fn is_loopback(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]")
}

/// Some(true) when both identities are the same database, Some(false) when
/// they provably differ, None when they cannot be told apart.
pub(super) fn compare_identities(a: &ServerIdentity, b: &ServerIdentity) -> Option<bool> {
    if a.database != b.database {
        return Some(false);
    }
    match (&a.system_id, &b.system_id) {
        (Some(x), Some(y)) => return Some(x == y),
        (None, None) => {}
        // One side is unreadable: the other cannot settle it.
        _ => return None,
    }
    match (&a.address, &b.address) {
        // Other differing addresses may still be one server (IPv4 vs IPv6).
        (Some((x, xp)), Some((y, yp)))
            if xp == yp && (x == y || (is_loopback(x) && is_loopback(y))) =>
        {
            Some(true)
        }
        _ => None,
    }
}

pub(super) async fn probe_identity(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
) -> Option<ServerIdentity> {
    let first = driver
        .execute_query(
            params,
            "SELECT current_database()::text, host(inet_server_addr()), inet_server_port()",
            None,
            1,
            None,
        )
        .await
        .ok()?;
    let row = first.rows.first()?;
    let database = row.first()?.as_str()?.to_string();
    let host = row.get(1).and_then(Value::as_str).map(str::to_string);
    let port = row.get(2).and_then(Value::as_i64).map(|p| p as i32);
    // A role that may not read the cluster id still gets the address check.
    let system_id = driver
        .execute_query(
            params,
            "SELECT system_identifier::text FROM pg_control_system()",
            None,
            1,
            None,
        )
        .await
        .ok()
        .and_then(|r| r.rows.first()?.first()?.as_str().map(str::to_string));
    Some(ServerIdentity {
        system_id,
        address: host.zip(port),
        database,
    })
}

#[cfg(test)]
#[path = "plugin_tests.rs"]
mod tests;
