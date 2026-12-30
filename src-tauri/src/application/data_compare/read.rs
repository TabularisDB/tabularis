//! Reads one side of a comparison, row by row, with every value as exact as
//! the driver allows.
//!
//! - MySQL and SQLite are streamed from their own pools, read the way a table
//!   export reads them ([`ColumnRead`]).
//! - A plugin that declares `table_copy` is read through `read_rows`: one
//!   snapshot, no rounding.
//! - Any other SQL plugin is read in pages, ordered by the
//!   key. A large binary value may arrive in part ([`Cell::Partial`]), and a
//!   value the driver may have changed is marked ([`Cell::Inexact`]). The
//!   pages aren't one snapshot: a row deleted meanwhile moves the ones after it
//!   a place forward, and one of them is on no page. So can be one of two rows
//!   the server has no order for. Each key is then looked up ([`find`]) before
//!   its row counts as missing.
//!
//! These reads write nothing. MySQL and `table_copy` plugins are read inside a
//! read-only transaction, SQLite and other plugins through the protected query
//! the driver has. A plugin that declares neither `read_only_queries` nor
//! `readonly` has none and gets the same `SELECT` through `execute_query`: it
//! wouldn't stop a function in the user's own filter from writing. The plan
//! warns of that when there is a filter.

use super::Endpoint;
use crate::application::table_transfers::{read_expression, ColumnRead};
use crate::data_compare::engine::Row;
use crate::data_compare::rules::Kind;
use crate::data_compare::value::{
    blob_parts, is_zero_date, normalize_decimal, parse_datetime, Cell,
};
use crate::drivers::driver_trait::SqlDialect;
use crate::drivers::{mysql, sqlite};
use crate::pool_manager::{get_mysql_pool, get_sqlite_pool};
use futures::TryStreamExt;
use serde_json::Value;
use sqlx::mysql::MySqlRow;
use sqlx::{Executor, Row as _};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

/// Rows sent to the comparison at once, and their memory.
const CHUNK_ROWS: usize = 500;
const CHUNK_BYTES: usize = 1024 * 1024;
/// Rows per request to a plugin.
const PAGE_ROWS: u32 = 1000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Reader {
    Mysql,
    Sqlite,
    /// `read_rows` of a plugin.
    Copy,
    /// `execute_read_only_query` of a plugin, or its `execute_query`.
    Paged,
}

impl Reader {
    /// The order of the key is needed to page. The other readers follow one
    /// statement to its end, and only gain from it.
    pub fn needs_order(self) -> bool {
        self == Self::Paged
    }
}

/// A column to read.
#[derive(Clone, Debug)]
pub(super) struct ReadColumn {
    pub name: String,
    pub kind: Kind,
    pub read: ColumnRead,
    /// The type as the driver reports it.
    pub data_type: String,
    /// Digits after the decimal point, when the type says how many.
    pub scale: Option<usize>,
    pub nullable: bool,
}

impl ReadColumn {
    /// The `SELECT` item, with the value under the column's own name.
    pub fn expression(&self, endpoint: &Endpoint) -> String {
        let name = endpoint.sql.quote_identifier(&self.name);
        read_expression(&name, self.read, endpoint.sql.postgres)
    }

    /// Whether the value is `NULL`, as a column of its own. Drivers also send
    /// a JSON `null` for what they can't: NaN, infinity, a type they don't
    /// know.
    pub fn null_check(&self, endpoint: &Endpoint, index: usize) -> Option<String> {
        (endpoint.reader == Reader::Paged && self.nullable).then(|| {
            let name = endpoint.sql.quote_identifier(&self.name);
            format!("CASE WHEN {name} IS NULL THEN 1 ELSE 0 END AS tabularis_null_{index}")
        })
    }
}

/// How each reader asks for a column of this kind.
pub(super) fn column_read(endpoint: &Endpoint, kind: Kind, exported: ColumnRead) -> ColumnRead {
    let converts = matches!(
        endpoint.dialect,
        Some(SqlDialect::Postgres | SqlDialect::Mysql)
    );
    match (endpoint.reader, kind) {
        // Once parsed, a JSON `null` looks like an SQL `NULL`, and a string
        // that holds a document like the document.
        (Reader::Mysql, Kind::Json) => ColumnRead::Text,
        (Reader::Paged, Kind::Json) if converts => ColumnRead::Text,
        // As values these lose NaN and infinity.
        (Reader::Copy, Kind::Float { .. }) => ColumnRead::Text,
        (Reader::Copy | Reader::Paged, _) => ColumnRead::Value,
        _ => exported,
    }
}

/// Streams the rows of `sql` into `out`. Stops, without an error, when
/// `cancel` is set or nobody listens any more. Returns whether it took more
/// than one page, and so may have missed rows.
pub(super) async fn stream(
    endpoint: &Endpoint,
    sql: &str,
    columns: &[ReadColumn],
    cancel: &CancellationToken,
    out: mpsc::Sender<Vec<Row>>,
) -> Result<bool, String> {
    let one_statement = |()| false;
    match endpoint.reader {
        Reader::Mysql => stream_mysql(endpoint, sql, columns, cancel, out)
            .await
            .map(one_statement),
        Reader::Sqlite => stream_sqlite(endpoint, sql, columns, cancel, out)
            .await
            .map(one_statement),
        Reader::Copy => {
            let session = format!("tabularis_compare_{}", Uuid::new_v4().simple());
            let outcome = stream_copy(endpoint, sql, columns, cancel, out, &session).await;
            // Ends the pinned snapshot, cancelled or not.
            endpoint.drv.release_session(&session).await;
            outcome.map(one_statement)
        }
        Reader::Paged => stream_pages(endpoint, sql, columns, cancel, out).await,
    }
}

/// Sends full chunks; `false` once the comparison is over.
struct Chunks {
    out: mpsc::Sender<Vec<Row>>,
    rows: Vec<Row>,
    bytes: usize,
}

impl Chunks {
    fn new(out: mpsc::Sender<Vec<Row>>) -> Self {
        Self {
            out,
            rows: Vec::with_capacity(CHUNK_ROWS),
            bytes: 0,
        }
    }

    /// Says that this side has its connection, before a row arrives.
    async fn start(&self) {
        let _ = self.out.send(Vec::new()).await;
    }

    async fn push(&mut self, row: Row) -> bool {
        self.bytes += row.iter().map(Cell::size).sum::<usize>();
        self.rows.push(row);
        (self.rows.len() < CHUNK_ROWS && self.bytes < CHUNK_BYTES) || self.flush().await
    }

    async fn flush(&mut self) -> bool {
        self.bytes = 0;
        let rows = std::mem::replace(&mut self.rows, Vec::with_capacity(CHUNK_ROWS));
        rows.is_empty() || self.out.send(rows).await.is_ok()
    }
}

async fn stream_mysql(
    endpoint: &Endpoint,
    sql: &str,
    columns: &[ReadColumn],
    cancel: &CancellationToken,
    out: mpsc::Sender<Vec<Row>>,
) -> Result<(), String> {
    let pool = get_mysql_pool(&endpoint.params).await?;
    let connection = pool.acquire().await.map_err(|e| e.to_string())?;
    // Returning before the last row drops this, which also stops the
    // statement on the server.
    let mut run = mysql::InFlight::new(connection, &pool);
    let connection = run.conn();
    if columns
        .iter()
        .any(|column| column.kind == Kind::DateTime { zoned: true })
    {
        connection
            .execute(sqlx::raw_sql("SET time_zone = '+00:00'"))
            .await
            .map_err(|e| e.to_string())?;
    }
    connection
        .execute(sqlx::raw_sql("START TRANSACTION READ ONLY"))
        .await
        .map_err(|e| e.to_string())?;
    let mut rows = sqlx::query(sql).fetch(connection);
    let mut chunks = Chunks::new(out);
    chunks.start().await;
    loop {
        let row = tokio::select! {
            _ = cancel.cancelled() => return Ok(()),
            row = rows.try_next() => row.map_err(|e| e.to_string())?,
        };
        let Some(row) = row else { break };
        let cells = columns
            .iter()
            .enumerate()
            .map(|(index, column)| match known_mysql(&row, index, column) {
                Some(value) => decode_mysql(value, column),
                None => decode_mysql(mysql::extract::extract_value(&row, index, None), column),
            })
            .collect::<Result<Row, String>>()?;
        if !chunks.push(cells).await {
            return Ok(());
        }
    }
    drop(rows);
    // Its session settings and its transaction don't belong in the pool.
    run.close();
    chunks.flush().await;
    Ok(())
}

async fn stream_sqlite(
    endpoint: &Endpoint,
    sql: &str,
    columns: &[ReadColumn],
    cancel: &CancellationToken,
    out: mpsc::Sender<Vec<Row>>,
) -> Result<(), String> {
    let pool = get_sqlite_pool(&endpoint.params).await?;
    let connection = pool.acquire().await.map_err(|e| e.to_string())?;
    // Returning before the last row drops this, which also interrupts the
    // statement.
    let mut run = sqlite::InFlight::new(connection).await?;
    let mut rows = sqlx::query(sql).fetch(run.conn());
    let mut chunks = Chunks::new(out);
    chunks.start().await;
    loop {
        let row = tokio::select! {
            _ = cancel.cancelled() => return Ok(()),
            row = rows.try_next() => row.map_err(|e| e.to_string())?,
        };
        let Some(row) = row else { break };
        let cells = (0..columns.len())
            .map(|index| {
                let value = crate::drivers::sqlite::extract::extract_value(&row, index, None);
                decode_sqlite(value)
            })
            .collect::<Row>();
        if !chunks.push(cells).await {
            return Ok(());
        }
    }
    drop(rows);
    run.release().await;
    chunks.flush().await;
    Ok(())
}

async fn stream_copy(
    endpoint: &Endpoint,
    sql: &str,
    columns: &[ReadColumn],
    cancel: &CancellationToken,
    out: mpsc::Sender<Vec<Row>>,
    session: &str,
) -> Result<(), String> {
    let mut chunks = Chunks::new(out);
    for page in 1u32.. {
        let read = endpoint
            .drv
            .read_rows(&endpoint.params, sql, PAGE_ROWS, page, None, session);
        let page = tokio::select! {
            _ = cancel.cancelled() => return Ok(()),
            page = read => page?,
        };
        crate::application::table_row_transfers::check_page_complete(
            &page,
            PAGE_ROWS,
            &endpoint.drv.manifest().version,
        )?;
        let more = page.has_more && !page.rows.is_empty();
        for row in page.rows {
            if !chunks.push(decode_row(row, columns)?).await {
                return Ok(());
            }
        }
        if !more {
            break;
        }
    }
    chunks.flush().await;
    Ok(())
}

async fn stream_pages(
    endpoint: &Endpoint,
    sql: &str,
    columns: &[ReadColumn],
    cancel: &CancellationToken,
    out: mpsc::Sender<Vec<Row>>,
) -> Result<bool, String> {
    let mut chunks = Chunks::new(out);
    for page in 1u32.. {
        let read = read_page(endpoint, sql, columns, page);
        let (rows, more) = tokio::select! {
            _ = cancel.cancelled() => return Ok(false),
            rows = read => rows?,
        };
        for row in rows {
            if !chunks.push(row).await {
                return Ok(false);
            }
        }
        if !more {
            chunks.flush().await;
            return Ok(page > 1);
        }
    }
    Ok(true)
}

/// One page, and whether there are more.
async fn read_page(
    endpoint: &Endpoint,
    sql: &str,
    columns: &[ReadColumn],
    page: u32,
) -> Result<(Vec<Row>, bool), String> {
    let result = endpoint
        .drv
        .execute_read_only_query(
            &endpoint.params,
            sql,
            Some(PAGE_ROWS),
            page,
            endpoint.schema_arg(),
        )
        .await?;
    let nullable = columns.iter().filter(|column| column.nullable).count();
    let fetched = result.rows.len() as u32;
    let more = fetched > 0
        && crate::application::database_transfers::plugin_dump_has_more(
            result.pagination,
            fetched,
            PAGE_ROWS,
        );
    let decode = |mut row: Vec<Value>| {
        check_width(&row, columns.len() + nullable)?;
        let mut checks = row.split_off(columns.len()).into_iter();
        let cells = row.into_iter().zip(columns).map(|(value, column)| {
            let is_null = column.nullable && checks.next().is_some_and(|check| is_one(&check));
            decode_paged(value, column, endpoint.dialect, is_null)
        });
        Ok(cells.collect())
    };
    let rows = result.rows.into_iter().map(decode);
    Ok((rows.collect::<Result<_, String>>()?, more))
}

/// The rows of a paged driver a search finds, in one statement. `None` when
/// they are more than a page holds.
pub(super) async fn find(
    endpoint: &Endpoint,
    sql: &str,
    columns: &[ReadColumn],
) -> Result<Option<Vec<Row>>, String> {
    let (rows, more) = read_page(endpoint, sql, columns, 1).await?;
    Ok((!more).then_some(rows))
}

fn check_width(row: &[Value], width: usize) -> Result<(), String> {
    if row.len() != width {
        return Err("The driver returned a different number of columns than asked".to_string());
    }
    Ok(())
}

fn decode_row(row: Vec<Value>, columns: &[ReadColumn]) -> Result<Row, String> {
    check_width(&row, columns.len())?;
    Ok(row
        .into_iter()
        .zip(columns)
        .map(|(value, column)| decode_driver(value, column.kind))
        .collect())
}

fn unhex(hex: &str) -> Option<Box<[u8]>> {
    if hex.len() % 2 == 1 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    (0..hex.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).ok())
        .collect()
}

/// A value read with [`ColumnRead::Quoted`]: SQLite's own literal, or text as
/// `T<encoding>:<hex>`.
pub(super) fn decode_sqlite(value: Value) -> Cell {
    match value {
        Value::Null => Cell::Null,
        Value::Number(number) => match number.as_i64() {
            Some(integer) => Cell::number(integer.to_string()),
            None => Cell::Real(number.as_f64().unwrap_or_default()),
        },
        Value::String(literal) => {
            if literal == "NULL" {
                return Cell::Null;
            }
            if let Some((encoding, hex)) = literal.strip_prefix('T').and_then(|t| t.split_once(':'))
            {
                if let Some(bytes) = unhex(hex) {
                    return decode_text(encoding, bytes);
                }
            }
            if let Some(bytes) = literal
                .strip_prefix("X'")
                .and_then(|t| t.strip_suffix('\''))
                .and_then(unhex)
            {
                return Cell::Bytes(bytes);
            }
            match literal.as_str() {
                "9e999" => Cell::Real(f64::INFINITY),
                "-9e999" => Cell::Real(f64::NEG_INFINITY),
                _ => Cell::number(literal),
            }
        }
        other => Cell::text(other.to_string()),
    }
}

fn decode_text(encoding: &str, bytes: Box<[u8]>) -> Cell {
    let utf16 = |unit: fn([u8; 2]) -> u16| {
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|pair| unit([pair[0], pair[1]]))
            .collect();
        (bytes.len() % 2 == 0)
            .then(|| String::from_utf16(&units).ok())
            .flatten()
    };
    let text = match encoding {
        "UTF-16le" => utf16(u16::from_le_bytes),
        "UTF-16be" => utf16(u16::from_be_bytes),
        _ => String::from_utf8(bytes.to_vec()).ok(),
    };
    match text {
        Some(text) => Cell::text(text),
        None => Cell::RawText(bytes),
    }
}

/// The value of a column whose type is known, in the form `extract_value`
/// gives it. That one tries a dozen types on each value, which takes longer
/// than everything else a comparison does. `None` leaves the value to it.
fn known_mysql(row: &MySqlRow, index: usize, column: &ReadColumn) -> Option<Value> {
    let value = match (column.read, column.kind) {
        (ColumnRead::Text | ColumnRead::Hex, _) | (_, Kind::Text | Kind::Char) => {
            row.try_get::<Option<&str>, _>(index).ok()?.map(Value::from)
        }
        (_, Kind::Number | Kind::Bool) => match row.try_get::<Option<i64>, _>(index) {
            Ok(value) => value.map(Value::from),
            Err(_) => row.try_get::<Option<u64>, _>(index).ok()?.map(Value::from),
        },
        (_, Kind::Float { single: false }) => {
            row.try_get::<Option<f64>, _>(index).ok()?.map(Value::from)
        }
        _ => return None,
    };
    Some(value.unwrap_or(Value::Null))
}

/// A MySQL value: hex for binary columns and `BIT`, its own text for decimals,
/// dates and JSON, a JSON value for the rest.
pub(super) fn decode_mysql(value: Value, column: &ReadColumn) -> Result<Cell, String> {
    if column.read != ColumnRead::Hex {
        return Ok(decode_driver(value, column.kind));
    }
    let hex = match value {
        Value::Null => return Ok(Cell::Null),
        Value::String(hex) => hex,
        other => return Ok(decode_driver(other, column.kind)),
    };
    // `HEX()` of a BIT is a number in base 16, without padding.
    if column.kind == Kind::Number {
        if let Ok(bits) = u64::from_str_radix(&hex, 16) {
            return Ok(Cell::number(bits.to_string()));
        }
    }
    unhex(&hex).map(Cell::Bytes).ok_or_else(|| {
        format!(
            "A binary value in column \"{}\" is too large to compare. Raise max_allowed_packet \
             on the server to more than twice the value's size, or leave the column out",
            column.name
        )
    })
}

/// A value in the JSON form drivers answer with.
pub(super) fn decode_driver(value: Value, kind: Kind) -> Cell {
    match value {
        Value::Null => Cell::Null,
        Value::Bool(value) => Cell::Bool(value),
        Value::Number(number) => {
            if number.is_f64() {
                Cell::Real(number.as_f64().unwrap_or_default())
            } else {
                Cell::number(number.to_string())
            }
        }
        Value::String(text) => match kind {
            Kind::Binary => decode_blob(text),
            // Integers past 2^53 and decimals are sent as text.
            Kind::Number if normalize_decimal(&text).is_some() => Cell::number(text),
            Kind::Char => Cell::text(text.trim_end_matches(' ')),
            Kind::Float { .. } => match text.as_str() {
                "NaN" => Cell::Real(f64::NAN),
                "Infinity" => Cell::Real(f64::INFINITY),
                "-Infinity" => Cell::Real(f64::NEG_INFINITY),
                _ => match text.parse() {
                    Ok(value) => Cell::Real(value),
                    Err(_) => Cell::text(text),
                },
            },
            _ => Cell::text(text),
        },
        // JSON columns and arrays.
        other => Cell::text(other.to_string()),
    }
}

/// `1`, in whatever form a driver sends it.
fn is_one(value: &Value) -> bool {
    match value {
        Value::Number(number) => number.as_f64() == Some(1.0),
        Value::String(text) => normalize_decimal(text).as_deref() == Some("1"),
        value => *value == Value::Bool(true),
    }
}

/// A value read in pages, marked unless it is known to be the one in the
/// table. `is_null` says whether that one is `NULL`.
pub(super) fn decode_paged(
    value: Value,
    column: &ReadColumn,
    dialect: Option<SqlDialect>,
    is_null: bool,
) -> Cell {
    let exact = if value.is_null() {
        is_null
    } else {
        is_exact(&value, column, dialect)
    };
    match decode_driver(value, column.kind) {
        cell @ Cell::Partial(_) => cell,
        cell if exact => cell,
        cell => Cell::Inexact(Box::new(cell)),
    }
}

/// Digits a decimal keeps on its way through a double.
const DOUBLE_DIGITS: usize = 15;

/// Whether a driver that promises nothing about its values can't have changed
/// this one. Many turn a number into a double, a moment into the time zone of
/// the session or without its microseconds, and a document into objects.
fn is_exact(value: &Value, column: &ReadColumn, dialect: Option<SqlDialect>) -> bool {
    use Value::*;
    let mysql = dialect == Some(SqlDialect::Mysql);
    if dialect == Some(SqlDialect::Sqlite) {
        // It has 64-bit integers, doubles, text and bytes, and no more.
        return match value {
            Number(number) => number.is_f64() || is_safe_integer(number),
            String(text) => column.kind == Kind::Binary || blob_parts(text).is_none(),
            _ => false,
        };
    }
    match (column.kind, value) {
        (Kind::Number, Number(number)) => match column.scale {
            Some(0) => is_safe_integer(number),
            // With all its decimals it has at most 15 digits.
            Some(scale) => number
                .as_f64()
                .is_some_and(|value| value.abs() < 10f64.powi(DOUBLE_DIGITS as i32 - scale as i32)),
            None => false,
        },
        // Cut to a number of digits, unless it has all its decimals.
        (Kind::Number, String(text)) => {
            let decimals = text.split_once('.').map_or(0, |(_, rest)| rest.len());
            significant_digits(text) <= DOUBLE_DIGITS
                || column.scale.is_none_or(|scale| decimals >= scale)
        }
        // MySQL's `tinyint(1)` holds more than two values.
        (Kind::Number, Bool(value)) => !(mysql && *value),
        (Kind::Bool, Bool(_) | Number(_) | String(_)) | (Kind::Other, Bool(_)) => true,
        // MySQL prints six digits of a `float`, whatever it holds.
        (Kind::Float { single }, Number(number)) => {
            !(mysql && single) || significant_digits(&number.to_string()) > 6
        }
        (Kind::Float { single }, String(text)) => {
            !(mysql && single) || significant_digits(text) > 6
        }
        (Kind::Text | Kind::Char | Kind::Uuid | Kind::Bits | Kind::Other, String(text)) => {
            blob_parts(text).is_none()
        }
        (Kind::Binary, String(text)) => blob_parts(text).is_some(),
        (Kind::Date, String(text)) => !has_offset(text),
        (Kind::Time, String(text)) => has_decimals(text, column.scale),
        (Kind::DateTime { zoned }, String(text)) => {
            let is_moment = parse_datetime(text).is_some() || text.contains(':');
            is_zero_date(text)
                || !is_moment
                || (has_offset(text) == zoned && has_decimals(text, column.scale))
        }
        // A plugin that isn't asked for text could send a document that is a
        // string without its quotes.
        (Kind::Json, String(text)) => {
            column.read == ColumnRead::Text || text.trim_start().starts_with(['{', '['])
        }
        (Kind::Json, Number(_) | Array(_) | Object(_)) => {
            // PostgreSQL's `json` keeps a repeated key, an object doesn't.
            (mysql || !column.data_type.eq_ignore_ascii_case("json"))
                && has_exact_numbers(value, mysql)
        }
        _ => false,
    }
}

fn significant_digits(number: &str) -> usize {
    let digits = normalize_decimal(number)
        .unwrap_or_default()
        .replace(['-', '.'], "");
    digits.trim_matches('0').len()
}

/// Below 2^53, where a double holds every integer.
fn is_safe_integer(number: &serde_json::Number) -> bool {
    number
        .as_f64()
        .is_some_and(|value| value.abs() < (1u64 << 53) as f64 && value.fract() == 0.0)
}

/// Whether no number of a document can have been rounded. MySQL has doubles
/// for the fractions, other engines decimals.
fn has_exact_numbers(value: &Value, doubles: bool) -> bool {
    match value {
        Value::Number(number) => is_safe_integer(number) || (doubles && number.is_f64()),
        Value::Array(items) => items.iter().all(|item| has_exact_numbers(item, doubles)),
        Value::Object(fields) => fields.values().all(|item| has_exact_numbers(item, doubles)),
        _ => true,
    }
}

/// `…T10:00:00Z`, `… 10:00:00.5+02:00`.
fn has_offset(text: &str) -> bool {
    text.split_once([' ', 'T'])
        .is_some_and(|(_, clock)| clock.contains(['+', '-', 'Z', 'z']))
}

/// Whether a time has as many decimals as its column keeps. With fewer, the
/// driver may have dropped the rest.
fn has_decimals(text: &str, scale: Option<usize>) -> bool {
    let decimals = text.split_once('.').map_or(0, |(_, rest)| {
        rest.bytes().take_while(u8::is_ascii_digit).count()
    });
    scale.is_some_and(|scale| decimals >= scale)
}

/// A binary value, whole or only its beginning.
fn decode_blob(text: String) -> Cell {
    match blob_parts(&text) {
        Some((size, bytes)) if bytes.len() == size => Cell::Bytes(bytes.into()),
        Some(_) => Cell::Partial(text.into()),
        None => Cell::text(text),
    }
}
