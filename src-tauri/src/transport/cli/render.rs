//! Renders an [`OutputTable`] as an aligned table, JSON, JSON Lines or CSV.

use super::OutputFormat;
use crate::application::output::{OutputColumn, OutputTable, TruncationReason};
use serde::Serialize;
use serde_json::Value;
use std::borrow::Cow;
use std::io::{self, Write};

pub(super) fn render(
    table: &OutputTable,
    format: OutputFormat,
    out: &mut dyn Write,
) -> io::Result<()> {
    match format {
        OutputFormat::Table => write_text_table(table, out),
        OutputFormat::Json => write_json(table, out),
        OutputFormat::Jsonl => write_json_lines(table, out),
        OutputFormat::Csv => write_csv(table, out),
    }
}

/// Row count and truncation, shared by the JSON object and the JSONL end line.
#[derive(Serialize)]
struct Summary {
    row_count: usize,
    limit: Option<u64>,
    truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    truncated_by: Option<TruncationReason>,
}

impl Summary {
    fn of(table: &OutputTable) -> Self {
        Self {
            row_count: table.row_count,
            limit: table.limit,
            truncated: table.truncated_by.is_some(),
            truncated_by: table.truncated_by,
        }
    }
}

#[derive(Serialize)]
struct JsonDocument<'a> {
    columns: &'a [OutputColumn],
    rows: &'a [Vec<Value>],
    #[serde(flatten)]
    summary: Summary,
}

#[derive(Serialize)]
struct JsonLinesHeader<'a> {
    kind: &'static str,
    columns: &'a [OutputColumn],
}

#[derive(Serialize)]
struct JsonLinesEnd {
    kind: &'static str,
    #[serde(flatten)]
    summary: Summary,
}

fn write_json(table: &OutputTable, out: &mut dyn Write) -> io::Result<()> {
    let document = JsonDocument {
        columns: &table.columns,
        rows: &table.rows,
        summary: Summary::of(table),
    };
    write_json_line(out, &document)
}

/// A missing end line tells a reader that the output stopped early.
fn write_json_lines(table: &OutputTable, out: &mut dyn Write) -> io::Result<()> {
    let header = JsonLinesHeader {
        kind: "header",
        columns: &table.columns,
    };
    write_json_line(out, &header)?;
    for row in &table.rows {
        write_json_line(out, row)?;
    }
    let end = JsonLinesEnd {
        kind: "end",
        summary: Summary::of(table),
    };
    write_json_line(out, &end)
}

fn write_json_line(out: &mut dyn Write, value: &impl Serialize) -> io::Result<()> {
    serde_json::to_writer(&mut *out, value)?;
    out.write_all(b"\n")
}

/// The header is written even for zero rows, and duplicate names are kept.
/// Zero columns get only the (empty) header line: rows would be blank lines.
fn write_csv(table: &OutputTable, out: &mut dyn Write) -> io::Result<()> {
    let header = table.columns.iter().map(|column| quote_csv(&column.name));
    write_csv_record(out, header)?;
    if table.columns.is_empty() {
        return Ok(());
    }
    for row in &table.rows {
        write_csv_record(out, row.iter().map(csv_field))?;
    }
    Ok(())
}

fn write_csv_record<'a>(
    out: &mut dyn Write,
    fields: impl Iterator<Item = Cow<'a, str>>,
) -> io::Result<()> {
    let line = fields.collect::<Vec<_>>().join(",");
    writeln!(out, "{line}")
}

/// NULL is an empty field and an empty string is `""`, as in PostgreSQL
/// `COPY`. Numbers, booleans, arrays and objects are their JSON text.
fn csv_field(value: &Value) -> Cow<'_, str> {
    match value {
        Value::Null => Cow::Borrowed(""),
        Value::String(text) => quote_csv(text),
        other => Cow::Owned(quote_csv(&other.to_string()).into_owned()),
    }
}

/// RFC 4180: quote a field that is empty or holds a comma, quote, CR or LF,
/// and double its quotes.
fn quote_csv(text: &str) -> Cow<'_, str> {
    if !text.is_empty() && !text.contains([',', '"', '\r', '\n']) {
        return Cow::Borrowed(text);
    }
    Cow::Owned(format!("\"{}\"", text.replace('"', "\"\"")))
}

/// Zero columns print nothing; the row count still goes to stderr.
fn write_text_table(table: &OutputTable, out: &mut dyn Write) -> io::Result<()> {
    if table.columns.is_empty() {
        return Ok(());
    }
    let header: Vec<String> = table
        .columns
        .iter()
        .map(|column| sanitize_text(&column.name))
        .collect();
    let rows: Vec<Vec<String>> = table
        .rows
        .iter()
        .map(|row| {
            row.iter()
                .map(|value| sanitize_text(&cell_text(value)))
                .collect()
        })
        .collect();
    let widths = column_widths(&header, &rows);
    let border = border_line(&widths);

    writeln!(out, "{border}\n{}\n{border}", table_line(&header, &widths))?;
    for row in &rows {
        writeln!(out, "{}", table_line(row, &widths))?;
    }
    if !rows.is_empty() {
        writeln!(out, "{border}")?;
    }
    Ok(())
}

fn cell_text(value: &Value) -> Cow<'_, str> {
    match value {
        Value::Null => Cow::Borrowed("NULL"),
        Value::String(text) => Cow::Borrowed(text),
        other => Cow::Owned(other.to_string()),
    }
}

/// Escape every control character (C0 with ESC, DEL, C1), so a value cannot
/// move the cursor or send terminal escape sequences (from #313), and every
/// bidi or zero-width character, so a value cannot hide or reorder text.
pub(super) fn sanitize_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '\r' => out.push_str("\\r"),
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            c if c.is_control() || is_invisible_format(c) => out.extend(c.escape_unicode()),
            c => out.push(c),
        }
    }
    out
}

/// Bidi embeddings, overrides, isolates and marks (with the Arabic letter
/// mark), zero-width characters, the word joiner, the invisible operators and
/// the BOM.
fn is_invisible_format(c: char) -> bool {
    matches!(
        c,
        '\u{061c}'
            | '\u{180e}'
            | '\u{200b}'..='\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{2069}'
            | '\u{feff}'
    )
}

fn column_widths(header: &[String], rows: &[Vec<String>]) -> Vec<usize> {
    let mut widths: Vec<usize> = header.iter().map(|name| name.chars().count()).collect();
    for row in rows {
        for (width, cell) in widths.iter_mut().zip(row) {
            *width = (*width).max(cell.chars().count());
        }
    }
    widths
}

fn border_line(widths: &[usize]) -> String {
    let segments: Vec<String> = widths.iter().map(|width| "-".repeat(width + 2)).collect();
    format!("+{}+", segments.join("+"))
}

fn table_line(cells: &[String], widths: &[usize]) -> String {
    let padded: Vec<String> = widths
        .iter()
        .enumerate()
        .map(|(index, width)| {
            let cell = cells.get(index).map(String::as_str).unwrap_or("");
            format!(" {cell}{} ", " ".repeat(width - cell.chars().count()))
        })
        .collect();
    format!("|{}|", padded.join("|"))
}
