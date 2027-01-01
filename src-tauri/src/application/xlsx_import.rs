use std::collections::{BTreeMap, HashSet};
use std::io::Cursor;
use std::path::PathBuf;

use calamine::{DataRef, Reader, SheetType, SheetVisible, Xlsx};
use chrono::{Datelike, NaiveTime, Timelike};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use unicode_normalization::char::is_combining_mark;
use uuid::Uuid;

use crate::application::file_transfers::FileTransferStore;
use crate::application::import_row_modes::RowMode;
use crate::clipboard_import::{ClipboardImportRequest, ClipboardImportResult, IfExistsStrategy};
use crate::models::ColumnDefinition;
use crate::runtime::RuntimeContext;

pub const DATA_IMPORT_UPLOAD_PURPOSE: &str = "data-import";
pub const MAX_XLSX_IMPORT_BYTES: u64 = 20 * 1024 * 1024;
pub const XLSX_PREVIEW_ROW_LIMIT: usize = 100;
pub const MAX_XLSX_COLUMNS: u32 = 1_024;
pub const MAX_XLSX_ROWS: usize = 500_000;
pub const MAX_XLSX_CELLS: usize = 2_000_000;
pub const MAX_XLSX_TEXT_BYTES: usize = 64 * 1024 * 1024;
// Twice MAX_XLSX_TEXT_BYTES, leaving room for the XML markup around the strings.
pub const MAX_XLSX_PART_BYTES: u64 = 128 * 1024 * 1024;
// Room for MAX_XLSX_CELLS with inline strings and XML markup without allowing multi-GB inflation.
pub const MAX_XLSX_WORKSHEET_PART_BYTES: u64 = 256 * 1024 * 1024;
// Excel supports serial values from 0 (epoch) up to 9999-12-31 23:59:59.999 (< 2,958,466).
const MAX_EXCEL_SERIAL_EXCLUSIVE: f64 = 2_958_466.0;
// Prefix of the error for a browser upload the server no longer holds; the UI uploads again.
pub const XLSX_UPLOAD_UNAVAILABLE: &str = "xlsx_upload_unavailable";
const MAX_REPORTED_FORMULA_ERRORS: usize = 5;
// Calamine reads these parts whole when it opens a workbook, before any sheet limit applies.
const WHOLE_READ_PARTS: [&str; 3] = ["sharedstrings.xml", "styles.xml", "workbook.xml"];

#[derive(Debug, Clone)]
pub enum XlsxImportSource {
    FilePath(PathBuf),
    SessionUpload { owner: Uuid, token: String },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct XlsxInferredColumn {
    pub name: String,
    pub sql_type: String,
    pub nullable: bool,
    pub sample_values: Vec<String>,
    pub confidence: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct XlsxPreviewResult {
    pub sheets: Vec<String>,
    pub selected_sheet: String,
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub inferred_columns: Vec<XlsxInferredColumn>,
    pub row_count: usize,
    pub has_header_row: bool,
    pub warnings: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct ExecuteXlsxImportRequest {
    pub connection_id: String,
    pub table_name: String,
    pub schema: Option<String>,
    pub sheet_name: String,
    pub has_header_row: bool,
    pub column_indices: Vec<usize>,
    pub columns: Vec<ColumnDefinition>,
    pub create_table: bool,
    pub if_exists: IfExistsStrategy,
    #[serde(default)]
    pub add_columns: Vec<ColumnDefinition>,
    /// Passed through to [`ClipboardImportRequest::row_mode`].
    #[serde(default)]
    pub row_mode: RowMode,
    /// Passed through to [`ClipboardImportRequest::key_columns`].
    #[serde(default)]
    pub key_columns: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum CellKind {
    Empty,
    Integer,
    Real,
    Boolean,
    Date,
    DateTime,
    Text,
}

impl CellKind {
    fn as_sql_type(self) -> &'static str {
        match self {
            Self::Integer => "INTEGER",
            Self::Real => "REAL",
            Self::Boolean => "BOOLEAN",
            Self::Date => "DATE",
            Self::DateTime => "DATETIME",
            Self::Empty | Self::Text => "TEXT",
        }
    }
}

#[derive(Debug, Clone)]
struct ParsedCell {
    kind: CellKind,
    value: Option<String>,
}

impl ParsedCell {
    fn empty() -> Self {
        Self {
            kind: CellKind::Empty,
            value: None,
        }
    }
}

/// Convert 0-based `(row, col)` indices into Excel A1 notation (e.g. `(3, 2)` -> `"C4"`).
pub(crate) fn excel_cell_ref(row: u32, col: u32) -> String {
    let mut col_idx = col;
    let mut letters = Vec::new();
    loop {
        let rem = (col_idx % 26) as u8;
        letters.push((b'A' + rem) as char);
        if col_idx < 26 {
            break;
        }
        col_idx = col_idx / 26 - 1;
    }
    letters.reverse();
    let col_str: String = letters.into_iter().collect();
    format!("{col_str}{}", row + 1)
}

/// Column name for a header: letters, digits and combining marks of any script stay,
/// anything else becomes `_`. `sanitizeColumnName` in `clipboardParser.ts` does the same.
fn sanitize_column_name(raw: &str, index: usize) -> String {
    let mut cleaned = String::with_capacity(raw.len());
    let mut prev_underscore = false;
    for ch in raw.trim().to_lowercase().chars() {
        if ch.is_alphanumeric() || is_combining_mark(ch) || ch == '_' {
            cleaned.push(ch);
            prev_underscore = ch == '_';
        } else if !prev_underscore && !cleaned.is_empty() {
            cleaned.push('_');
            prev_underscore = true;
        }
    }
    let trimmed = cleaned.trim_matches('_').to_string();
    if trimmed.is_empty() {
        format!("col_{}", index + 1)
    } else {
        trimmed
    }
}

fn deduplicate_names(names: Vec<String>) -> Vec<String> {
    let mut used: HashSet<String> = HashSet::with_capacity(names.len());
    names
        .into_iter()
        .map(|name| {
            if used.insert(name.clone()) {
                return name;
            }
            let mut suffix = 1usize;
            loop {
                let candidate = format!("{name}_{suffix}");
                if used.insert(candidate.clone()) {
                    return candidate;
                }
                suffix += 1;
            }
        })
        .collect()
}

fn reserve_text_bytes(
    sheet_name: &str,
    retained_text_bytes: &mut usize,
    bytes: usize,
) -> Result<(), String> {
    let next = retained_text_bytes
        .checked_add(bytes)
        .filter(|&total| total <= MAX_XLSX_TEXT_BYTES)
        .ok_or_else(|| {
            format!(
                "Sheet \"{sheet_name}\" exceeds the maximum supported text size ({} MiB)",
                MAX_XLSX_TEXT_BYTES / (1024 * 1024)
            )
        })?;
    *retained_text_bytes = next;
    Ok(())
}

fn is_valid_excel_serial(serial: f64) -> bool {
    serial.is_finite() && (0.0..MAX_EXCEL_SERIAL_EXCLUSIVE).contains(&serial)
}

/// Format a time of day as `HH:MM:SS`, adding milliseconds only when present.
fn format_clock(time: NaiveTime) -> String {
    if time.nanosecond() == 0 {
        time.format("%H:%M:%S").to_string()
    } else {
        time.format("%H:%M:%S%.3f").to_string()
    }
}

/// Format elapsed time like Excel's `[h]:mm:ss`, with hours past 24 and an optional sign.
fn format_duration(duration: chrono::Duration) -> String {
    let millis = duration.num_milliseconds();
    let sign = if millis < 0 { "-" } else { "" };
    let millis = millis.unsigned_abs();
    let secs = millis / 1000;
    let clock = format!("{sign}{:02}:{:02}:{:02}", secs / 3600, secs / 60 % 60, secs % 60);
    match millis % 1000 {
        0 => clock,
        ms => format!("{clock}.{ms:03}"),
    }
}

fn parse_cell_ref(
    sheet_name: &str,
    row: u32,
    col: u32,
    cell: &DataRef<'_>,
    retained_text_bytes: &mut usize,
) -> Result<ParsedCell, String> {
    let cell_ref = || excel_cell_ref(row, col);
    match cell {
        DataRef::Empty => Ok(ParsedCell::empty()),
        DataRef::Int(n) => {
            let value = n.to_string();
            reserve_text_bytes(sheet_name, retained_text_bytes, value.len())?;
            Ok(ParsedCell {
                kind: CellKind::Integer,
                value: Some(value),
            })
        }
        DataRef::Float(f) => {
            if !f.is_finite() {
                return Err(format!(
                    "Sheet \"{sheet_name}\", cell {}: invalid numeric value",
                    cell_ref()
                ));
            }
            if f.fract() == 0.0 && *f >= (i64::MIN as f64) && *f < (i64::MAX as f64) {
                let n = if *f == 0.0 { 0i64 } else { *f as i64 };
                let value = n.to_string();
                reserve_text_bytes(sheet_name, retained_text_bytes, value.len())?;
                Ok(ParsedCell {
                    kind: CellKind::Integer,
                    value: Some(value),
                })
            } else {
                let value = f.to_string();
                reserve_text_bytes(sheet_name, retained_text_bytes, value.len())?;
                Ok(ParsedCell {
                    kind: CellKind::Real,
                    value: Some(value),
                })
            }
        }
        DataRef::Bool(b) => {
            let value = if *b { "true" } else { "false" };
            reserve_text_bytes(sheet_name, retained_text_bytes, value.len())?;
            Ok(ParsedCell {
                kind: CellKind::Boolean,
                value: Some(value.to_string()),
            })
        }
        DataRef::DateTime(dt) => {
            let serial = dt.as_f64();
            // Durations and serials below 1 are times, kept as text; without the number format a 1904-01-01 date reads as midnight.
            if dt.is_duration() || (0.0..1.0).contains(&serial) {
                let value = if !is_valid_excel_serial(serial) {
                    None
                } else if dt.is_duration() {
                    dt.as_duration().map(format_duration)
                } else {
                    dt.as_datetime().map(|ndt| format_clock(ndt.time()))
                };
                let Some(value) = value else {
                    return Err(format!(
                        "Sheet \"{sheet_name}\", cell {}: invalid time value",
                        cell_ref()
                    ));
                };
                reserve_text_bytes(sheet_name, retained_text_bytes, value.len())?;
                return Ok(ParsedCell {
                    kind: CellKind::Text,
                    value: Some(value),
                });
            }
            let ndt = if is_valid_excel_serial(serial) {
                dt.as_datetime()
                    .filter(|ndt| (1..=9999).contains(&ndt.year()))
            } else {
                None
            };
            let Some(ndt) = ndt else {
                return Err(format!(
                    "Sheet \"{sheet_name}\", cell {}: invalid date value",
                    cell_ref()
                ));
            };
            if ndt.time() == NaiveTime::MIN {
                let value = ndt.date().format("%Y-%m-%d").to_string();
                reserve_text_bytes(sheet_name, retained_text_bytes, value.len())?;
                Ok(ParsedCell {
                    kind: CellKind::Date,
                    value: Some(value),
                })
            } else {
                let formatted = if ndt.nanosecond() == 0 {
                    ndt.format("%Y-%m-%d %H:%M:%S").to_string()
                } else {
                    ndt.format("%Y-%m-%d %H:%M:%S%.3f").to_string()
                };
                reserve_text_bytes(sheet_name, retained_text_bytes, formatted.len())?;
                Ok(ParsedCell {
                    kind: CellKind::DateTime,
                    value: Some(formatted),
                })
            }
        }
        DataRef::DateTimeIso(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Ok(ParsedCell::empty());
            }
            reserve_text_bytes(sheet_name, retained_text_bytes, trimmed.len())?;
            let kind = if trimmed.len() == 10 && !trimmed.contains('T') && !trimmed.contains(' ') {
                CellKind::Date
            } else {
                CellKind::DateTime
            };
            Ok(ParsedCell {
                kind,
                value: Some(trimmed.to_string()),
            })
        }
        DataRef::DurationIso(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Ok(ParsedCell::empty())
            } else {
                reserve_text_bytes(sheet_name, retained_text_bytes, trimmed.len())?;
                Ok(ParsedCell {
                    kind: CellKind::Text,
                    value: Some(trimmed.to_string()),
                })
            }
        }
        DataRef::SharedString(s) => {
            if s.is_empty() {
                Ok(ParsedCell::empty())
            } else {
                reserve_text_bytes(sheet_name, retained_text_bytes, s.len())?;
                Ok(ParsedCell {
                    kind: CellKind::Text,
                    value: Some((*s).to_string()),
                })
            }
        }
        DataRef::String(s) => {
            if s.is_empty() {
                Ok(ParsedCell::empty())
            } else {
                reserve_text_bytes(sheet_name, retained_text_bytes, s.len())?;
                Ok(ParsedCell {
                    kind: CellKind::Text,
                    value: Some(s.clone()),
                })
            }
        }
        // read_sheet_rows reports formula errors before cells get here.
        DataRef::Error(_) => Ok(ParsedCell::empty()),
    }
}

struct SheetRows {
    rows: Vec<Vec<ParsedCell>>,
    skipped_empty: usize,
    formula_error_count: usize,
    // The first MAX_REPORTED_FORMULA_ERRORS of them, as `C3 #DIV/0!`.
    formula_errors: Vec<String>,
}

/// Stream cells from `sheet_name` without materializing an unbounded sparse rectangle.
fn read_sheet_rows(
    workbook: &mut Xlsx<Cursor<Vec<u8>>>,
    sheet_name: &str,
) -> Result<SheetRows, String> {
    let mut cells_reader = workbook
        .worksheet_cells_reader(sheet_name)
        .map_err(|err| format!("Failed to read sheet \"{sheet_name}\": {err}"))?;

    let mut sparse_rows: BTreeMap<u32, Vec<(u32, ParsedCell)>> = BTreeMap::new();
    let mut min_col: Option<u32> = None;
    let mut max_col: Option<u32> = None;
    let mut populated_cells: usize = 0;
    let mut retained_text_bytes: usize = 0;
    let mut formula_error_count: usize = 0;
    let mut formula_errors: Vec<String> = Vec::new();

    while let Some(cell) = cells_reader
        .next_cell()
        .map_err(|err| format!("Failed to read sheet \"{sheet_name}\": {err}"))?
    {
        let (row, col) = cell.get_position();
        // A formula error such as #N/A is the cell's computed value: keep its place as NULL and report it.
        let parsed = if let DataRef::Error(err) = cell.get_value() {
            formula_error_count += 1;
            if formula_errors.len() < MAX_REPORTED_FORMULA_ERRORS {
                formula_errors.push(format!("{} {err}", excel_cell_ref(row, col)));
            }
            ParsedCell::empty()
        } else {
            let parsed = parse_cell_ref(
                sheet_name,
                row,
                col,
                cell.get_value(),
                &mut retained_text_bytes,
            )?;
            if parsed.kind == CellKind::Empty {
                continue;
            }
            parsed
        };

        populated_cells += 1;
        if populated_cells > MAX_XLSX_CELLS {
            return Err(format!(
                "Sheet \"{sheet_name}\" exceeds the maximum supported size ({MAX_XLSX_CELLS} cells)"
            ));
        }

        let next_min = min_col.map_or(col, |c| c.min(col));
        let next_max = max_col.map_or(col, |c| c.max(col));
        let col_span = u64::from(next_max) - u64::from(next_min) + 1;
        if col_span > u64::from(MAX_XLSX_COLUMNS) {
            return Err(format!(
                "Sheet \"{sheet_name}\" exceeds the maximum supported width ({MAX_XLSX_COLUMNS} columns)"
            ));
        }
        min_col = Some(next_min);
        max_col = Some(next_max);

        sparse_rows.entry(row).or_default().push((col, parsed));
        if sparse_rows.len() > MAX_XLSX_ROWS {
            return Err(format!(
                "Sheet \"{sheet_name}\" exceeds the maximum supported height ({MAX_XLSX_ROWS} rows)"
            ));
        }
    }

    let (Some(start_col), Some(end_col)) = (min_col, max_col) else {
        return Ok(SheetRows {
            rows: Vec::new(),
            skipped_empty: 0,
            formula_error_count,
            formula_errors,
        });
    };

    let width = (end_col - start_col + 1) as usize;
    let dense_cells = (sparse_rows.len() as u64).saturating_mul(width as u64);
    if dense_cells > MAX_XLSX_CELLS as u64 {
        return Err(format!(
            "Sheet \"{sheet_name}\" exceeds the maximum supported size ({MAX_XLSX_CELLS} cells)"
        ));
    }

    let min_row = *sparse_rows.keys().next().unwrap();
    let max_row = *sparse_rows.keys().next_back().unwrap();
    let total_row_span = usize::try_from(u64::from(max_row) - u64::from(min_row) + 1).unwrap_or(usize::MAX);
    let skipped_empty = total_row_span.saturating_sub(sparse_rows.len());

    let mut rows = Vec::with_capacity(sparse_rows.len());
    for (_, cells) in sparse_rows {
        let mut dense_row = vec![ParsedCell::empty(); width];
        for (col, parsed) in cells {
            dense_row[(col - start_col) as usize] = parsed;
        }
        rows.push(dense_row);
    }

    Ok(SheetRows {
        rows,
        skipped_empty,
        formula_error_count,
        formula_errors,
    })
}

fn detect_header_row(rows: &[Vec<ParsedCell>]) -> bool {
    if rows.len() < 2 {
        return false;
    }
    let first = &rows[0];
    let mut has_text = false;
    for cell in first {
        match cell.kind {
            CellKind::Empty => {}
            CellKind::Text => has_text = true,
            _ => return false,
        }
    }
    has_text
}

fn infer_column(name: String, col_index: usize, data_rows: &[Vec<ParsedCell>]) -> XlsxInferredColumn {
    let mut kinds: HashSet<CellKind> = HashSet::new();
    let mut sample_values: Vec<String> = Vec::new();
    let mut nullable = false;

    // Scan all rows so late blanks or late type changes do not fail on full import.
    for row in data_rows {
        match row.get(col_index) {
            Some(cell) if cell.kind != CellKind::Empty => {
                kinds.insert(cell.kind);
                if sample_values.len() < 5 {
                    if let Some(value) = &cell.value {
                        sample_values.push(value.clone());
                    }
                }
            }
            _ => nullable = true,
        }
    }

    let (sql_type, confidence) = if kinds.is_empty() {
        ("TEXT", "low")
    } else if kinds.len() == 1 {
        let only = *kinds.iter().next().unwrap();
        (only.as_sql_type(), "high")
    } else if kinds.len() == 2
        && kinds.contains(&CellKind::Integer)
        && kinds.contains(&CellKind::Real)
    {
        ("REAL", "high")
    } else if kinds.len() == 2
        && kinds.contains(&CellKind::Date)
        && kinds.contains(&CellKind::DateTime)
    {
        ("DATETIME", "high")
    } else {
        ("TEXT", "low")
    };

    XlsxInferredColumn {
        name,
        sql_type: sql_type.to_string(),
        nullable,
        sample_values,
        confidence: confidence.to_string(),
    }
}

fn part_size_limit(name: &str, part_limit: u64, worksheet_limit: u64) -> u64 {
    let lowered = name.to_ascii_lowercase();
    if WHOLE_READ_PARTS.iter().any(|part| lowered.ends_with(part))
        || lowered.ends_with(".rels")
        || lowered.ends_with("[content_types].xml")
    {
        part_limit
    } else {
        worksheet_limit
    }
}

/// Reject a workbook whose parts inflate past the per-part or total size limits, counting real output.
fn ensure_parts_within(bytes: &[u8], part_limit: u64, worksheet_limit: u64) -> Result<(), String> {
    let unreadable = |err: zip::result::ZipError| format!("Failed to read XLSX workbook: {err}");
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(unreadable)?;
    let total_limit = part_limit.max(worksheet_limit).saturating_mul(4);
    let mut total_inflated: u64 = 0;
    for index in 0..archive.len() {
        let Some(name) = archive.name_for_index(index) else {
            continue;
        };
        if name.ends_with('/') {
            continue;
        }
        let limit = part_size_limit(name, part_limit, worksheet_limit);
        let remaining_total = total_limit.saturating_sub(total_inflated);
        let read_cap = limit.min(remaining_total).saturating_add(1);
        let name = name.to_string();
        let part = archive.by_index(index).map_err(unreadable)?;
        let mut bounded = std::io::Read::take(part, read_cap);
        let inflated = std::io::copy(&mut bounded, &mut std::io::sink())
            .map_err(|err| format!("Failed to read XLSX workbook: {err}"))?;
        if inflated > limit {
            return Err(format!(
                "Workbook part \"{name}\" exceeds the maximum supported size ({} MiB)",
                limit / (1024 * 1024)
            ));
        }
        total_inflated = total_inflated.saturating_add(inflated);
        if total_inflated > total_limit {
            return Err(format!(
                "Workbook exceeds the maximum supported uncompressed size ({} MiB)",
                total_limit / (1024 * 1024)
            ));
        }
    }
    Ok(())
}

fn open_workbook_bytes(bytes: Vec<u8>) -> Result<Xlsx<Cursor<Vec<u8>>>, String> {
    ensure_parts_within(&bytes, MAX_XLSX_PART_BYTES, MAX_XLSX_WORKSHEET_PART_BYTES)?;
    Xlsx::new(Cursor::new(bytes)).map_err(|err| format!("Failed to read XLSX workbook: {err}"))
}

pub(crate) fn preview_xlsx_bytes(
    bytes: Vec<u8>,
    sheet_name: Option<String>,
    has_header_row: Option<bool>,
) -> Result<XlsxPreviewResult, String> {
    let mut workbook = open_workbook_bytes(bytes)?;
    // Chart, dialog and macro sheets hold no cells to import.
    let worksheets: Vec<calamine::Sheet> = workbook
        .sheets_metadata()
        .iter()
        .filter(|sheet| sheet.typ == SheetType::WorkSheet)
        .cloned()
        .collect();
    let sheets: Vec<String> = worksheets.iter().map(|sheet| sheet.name.clone()).collect();
    if sheets.is_empty() {
        return Err("Workbook contains no worksheets".to_string());
    }

    let selected_sheet = match sheet_name {
        Some(requested) => {
            if !sheets.contains(&requested) {
                return Err(format!("Sheet \"{requested}\" not found in workbook"));
            }
            requested
        }
        // Open on the first visible worksheet; hidden ones stay in the list.
        None => worksheets
            .iter()
            .find(|sheet| sheet.visible == SheetVisible::Visible)
            .unwrap_or(&worksheets[0])
            .name
            .clone(),
    };

    let SheetRows {
        rows: parsed_rows,
        skipped_empty,
        formula_error_count,
        formula_errors,
    } = read_sheet_rows(&mut workbook, &selected_sheet)?;
    let mut warnings = Vec::new();
    if skipped_empty > 0 {
        warnings.push(format!("{skipped_empty} empty rows skipped"));
    }
    if formula_error_count > 0 {
        let more = if formula_error_count > formula_errors.len() { ", ..." } else { "" };
        warnings.push(format!(
            "Sheet \"{selected_sheet}\": {formula_error_count} formula error cells imported as NULL ({}{more})",
            formula_errors.join(", ")
        ));
    }

    if parsed_rows.is_empty() {
        return Ok(XlsxPreviewResult {
            sheets,
            selected_sheet,
            headers: Vec::new(),
            rows: Vec::new(),
            inferred_columns: Vec::new(),
            row_count: 0,
            has_header_row: has_header_row.unwrap_or(false),
            warnings,
        });
    }

    let col_count = parsed_rows.iter().map(Vec::len).max().unwrap_or(0);
    let resolved_has_header = has_header_row.unwrap_or_else(|| detect_header_row(&parsed_rows));

    let (headers, data_rows): (Vec<String>, &[Vec<ParsedCell>]) = if resolved_has_header {
        let raw_headers: Vec<String> = (0..col_count)
            .map(|i| {
                let raw = parsed_rows[0]
                    .get(i)
                    .and_then(|c| c.value.as_deref())
                    .unwrap_or("");
                sanitize_column_name(raw, i)
            })
            .collect();
        (deduplicate_names(raw_headers), &parsed_rows[1..])
    } else {
        let generated = (0..col_count).map(|i| format!("col_{}", i + 1)).collect();
        (generated, &parsed_rows[..])
    };

    let inferred_columns: Vec<XlsxInferredColumn> = headers
        .iter()
        .enumerate()
        .map(|(i, name)| infer_column(name.clone(), i, data_rows))
        .collect();

    let preview_rows: Vec<Vec<String>> = data_rows
        .iter()
        .take(XLSX_PREVIEW_ROW_LIMIT)
        .map(|row| {
            (0..col_count)
                .map(|i| {
                    row.get(i)
                        .and_then(|cell| cell.value.clone())
                        .unwrap_or_default()
                })
                .collect()
        })
        .collect();

    Ok(XlsxPreviewResult {
        sheets,
        selected_sheet,
        headers,
        rows: preview_rows,
        inferred_columns,
        row_count: data_rows.len(),
        has_header_row: resolved_has_header,
        warnings,
    })
}

pub(crate) fn extract_xlsx_import_rows(
    bytes: Vec<u8>,
    sheet_name: &str,
    has_header_row: bool,
    column_indices: &[usize],
) -> Result<Vec<Vec<Option<String>>>, String> {
    let mut workbook = open_workbook_bytes(bytes)?;
    let parsed_rows = read_sheet_rows(&mut workbook, sheet_name)?.rows;

    if parsed_rows.is_empty() {
        return Ok(Vec::new());
    }

    let data_rows = if has_header_row {
        &parsed_rows[1..]
    } else {
        &parsed_rows[..]
    };

    let projected = data_rows
        .iter()
        .map(|row| {
            column_indices
                .iter()
                .map(|&col_idx| row.get(col_idx).and_then(|cell| cell.value.clone()))
                .collect()
        })
        .collect();

    Ok(projected)
}

async fn read_bounded_bytes<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    (&mut reader)
        .take(MAX_XLSX_IMPORT_BYTES + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|err| format!("Failed to read XLSX file: {err}"))?;
    if bytes.len() as u64 > MAX_XLSX_IMPORT_BYTES {
        return Err("XLSX file exceeds the 20 MiB import limit".to_string());
    }
    Ok(bytes)
}

async fn load_xlsx_bytes(
    runtime: &RuntimeContext,
    source: XlsxImportSource,
) -> Result<Vec<u8>, String> {
    match source {
        XlsxImportSource::FilePath(path) => {
            let meta = tokio::fs::metadata(&path)
                .await
                .map_err(|err| format!("Failed to read {}: {err}", path.display()))?;
            if !meta.is_file() {
                return Err("Choose a regular file.".to_string());
            }
            if meta.len() > MAX_XLSX_IMPORT_BYTES {
                return Err("XLSX file exceeds the 20 MiB import limit".to_string());
            }
            let file = tokio::fs::File::open(&path)
                .await
                .map_err(|err| format!("Failed to open {}: {err}", path.display()))?;
            read_bounded_bytes(file).await
        }
        XlsxImportSource::SessionUpload { owner, token } => {
            let reader = FileTransferStore::new(runtime.paths.data_dir())
                .open_upload(owner, &token, DATA_IMPORT_UPLOAD_PURPOSE)
                .await
                .map_err(|err| format!("{XLSX_UPLOAD_UNAVAILABLE}: {err}"))?;
            if reader.metadata().size > MAX_XLSX_IMPORT_BYTES {
                return Err("XLSX file exceeds the 20 MiB import limit".to_string());
            }
            read_bounded_bytes(reader).await
        }
    }
}

pub async fn preview_xlsx_import(
    runtime: &RuntimeContext,
    source: XlsxImportSource,
    sheet_name: Option<String>,
    has_header_row: Option<bool>,
) -> Result<XlsxPreviewResult, String> {
    let bytes = load_xlsx_bytes(runtime, source).await?;
    tokio::task::spawn_blocking(move || preview_xlsx_bytes(bytes, sheet_name, has_header_row))
        .await
        .map_err(|err| format!("XLSX preview task failed: {err}"))?
}

pub async fn execute_xlsx_import(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    source: XlsxImportSource,
    req: ExecuteXlsxImportRequest,
) -> Result<ClipboardImportResult, String> {
    if req.columns.len() != req.column_indices.len() {
        return Err("Column definitions and column indices length mismatch".to_string());
    }
    // Refuse a read-only connection before reading and parsing the workbook.
    crate::application::read_only::ensure_writable(runtime, &req.connection_id)?;
    let bytes = load_xlsx_bytes(runtime, source).await?;
    let sheet_name = req.sheet_name.clone();
    let has_header_row = req.has_header_row;
    let column_indices = req.column_indices.clone();

    let rows = tokio::task::spawn_blocking(move || {
        extract_xlsx_import_rows(bytes, &sheet_name, has_header_row, &column_indices)
    })
    .await
    .map_err(|err| format!("XLSX parse task failed: {err}"))??;

    let clipboard_req = ClipboardImportRequest {
        connection_id: req.connection_id,
        table_name: req.table_name,
        schema: req.schema,
        columns: req.columns,
        rows,
        create_table: req.create_table,
        if_exists: req.if_exists,
        add_columns: req.add_columns,
        row_mode: req.row_mode,
        key_columns: req.key_columns,
    };

    crate::clipboard_import::import_with_runtime(runtime, session_id, clipboard_req).await
}

#[cfg(test)]
#[path = "xlsx_import_tests.rs"]
mod tests;
