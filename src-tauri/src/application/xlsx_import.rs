use std::collections::{HashMap, HashSet};
use std::io::Cursor;
use std::path::PathBuf;

use calamine::{Data, Range, Reader, Xlsx};
use chrono::{NaiveTime, Timelike};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use uuid::Uuid;

use crate::application::file_transfers::FileTransferStore;
use crate::clipboard_import::{ClipboardImportRequest, ClipboardImportResult, IfExistsStrategy};
use crate::models::ColumnDefinition;
use crate::runtime::RuntimeContext;

pub const DATA_IMPORT_UPLOAD_PURPOSE: &str = "data-import";
pub const MAX_XLSX_IMPORT_BYTES: u64 = 20 * 1024 * 1024;
pub const XLSX_PREVIEW_ROW_LIMIT: usize = 100;
const TYPE_SAMPLE_ROWS: usize = 50;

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

fn sanitize_column_name(raw: &str, index: usize) -> String {
    let mut cleaned = String::with_capacity(raw.len());
    let mut prev_underscore = false;
    for ch in raw.trim().to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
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
    let mut seen: HashMap<String, usize> = HashMap::new();
    names
        .into_iter()
        .map(|name| {
            let count = seen.entry(name.clone()).or_insert(0);
            let current = *count;
            *count += 1;
            if current == 0 {
                name
            } else {
                format!("{name}_{current}")
            }
        })
        .collect()
}

fn parse_cell(sheet_name: &str, row: u32, col: u32, cell: &Data) -> Result<ParsedCell, String> {
    let cell_ref = || excel_cell_ref(row, col);
    match cell {
        Data::Empty => Ok(ParsedCell {
            kind: CellKind::Empty,
            value: None,
        }),
        Data::Int(n) => Ok(ParsedCell {
            kind: CellKind::Integer,
            value: Some(n.to_string()),
        }),
        Data::Float(f) => {
            if !f.is_finite() {
                return Err(format!(
                    "Sheet \"{sheet_name}\", cell {}: invalid numeric value",
                    cell_ref()
                ));
            }
            if f.fract() == 0.0 && *f >= (i64::MIN as f64) && *f < (i64::MAX as f64) {
                let n = if *f == 0.0 { 0i64 } else { *f as i64 };
                Ok(ParsedCell {
                    kind: CellKind::Integer,
                    value: Some(n.to_string()),
                })
            } else {
                Ok(ParsedCell {
                    kind: CellKind::Real,
                    value: Some(f.to_string()),
                })
            }
        }
        Data::Bool(b) => Ok(ParsedCell {
            kind: CellKind::Boolean,
            value: Some(if *b { "true" } else { "false" }.to_string()),
        }),
        Data::DateTime(dt) => {
            let Some(ndt) = dt.as_datetime() else {
                return Err(format!(
                    "Sheet \"{sheet_name}\", cell {}: invalid date value",
                    cell_ref()
                ));
            };
            if ndt.time() == NaiveTime::MIN {
                Ok(ParsedCell {
                    kind: CellKind::Date,
                    value: Some(ndt.date().format("%Y-%m-%d").to_string()),
                })
            } else {
                let formatted = if ndt.nanosecond() == 0 {
                    ndt.format("%Y-%m-%d %H:%M:%S").to_string()
                } else {
                    ndt.format("%Y-%m-%d %H:%M:%S%.3f").to_string()
                };
                Ok(ParsedCell {
                    kind: CellKind::DateTime,
                    value: Some(formatted),
                })
            }
        }
        Data::DateTimeIso(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Ok(ParsedCell {
                    kind: CellKind::Empty,
                    value: None,
                });
            }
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
        Data::DurationIso(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Ok(ParsedCell {
                    kind: CellKind::Empty,
                    value: None,
                })
            } else {
                Ok(ParsedCell {
                    kind: CellKind::Text,
                    value: Some(trimmed.to_string()),
                })
            }
        }
        Data::String(s) => {
            if s.is_empty() {
                Ok(ParsedCell {
                    kind: CellKind::Empty,
                    value: None,
                })
            } else {
                Ok(ParsedCell {
                    kind: CellKind::Text,
                    value: Some(s.clone()),
                })
            }
        }
        Data::Error(err) => Err(format!(
            "Sheet \"{sheet_name}\", cell {}: formula error {err}",
            cell_ref()
        )),
    }
}

fn parse_sheet_rows(
    sheet_name: &str,
    range: &Range<Data>,
) -> Result<(Vec<Vec<ParsedCell>>, usize), String> {
    let (start_row, start_col) = range.start().unwrap_or((0, 0));
    let mut rows = Vec::new();
    let mut skipped_empty = 0usize;

    for (r_idx, raw_row) in range.rows().enumerate() {
        let excel_row = start_row + r_idx as u32;
        let mut parsed_row = Vec::with_capacity(raw_row.len());
        let mut has_non_empty = false;

        for (c_idx, cell) in raw_row.iter().enumerate() {
            let parsed = parse_cell(sheet_name, excel_row, start_col + c_idx as u32, cell)?;
            if parsed.kind != CellKind::Empty {
                has_non_empty = true;
            }
            parsed_row.push(parsed);
        }

        if has_non_empty {
            rows.push(parsed_row);
        } else {
            skipped_empty += 1;
        }
    }

    Ok((rows, skipped_empty))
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

fn infer_column(name: String, col_index: usize, sample_rows: &[Vec<ParsedCell>]) -> XlsxInferredColumn {
    let mut kinds: HashSet<CellKind> = HashSet::new();
    let mut sample_values: Vec<String> = Vec::new();
    let mut non_empty_count = 0usize;

    for row in sample_rows {
        if let Some(cell) = row.get(col_index) {
            if cell.kind != CellKind::Empty {
                non_empty_count += 1;
                kinds.insert(cell.kind);
                if sample_values.len() < 5 {
                    if let Some(value) = &cell.value {
                        sample_values.push(value.clone());
                    }
                }
            }
        }
    }

    let nullable = !sample_rows.is_empty() && non_empty_count < sample_rows.len();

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

fn open_workbook_bytes(bytes: Vec<u8>) -> Result<Xlsx<Cursor<Vec<u8>>>, String> {
    Xlsx::new(Cursor::new(bytes)).map_err(|err| format!("Failed to read XLSX workbook: {err}"))
}

pub(crate) fn preview_xlsx_bytes(
    bytes: Vec<u8>,
    sheet_name: Option<String>,
    has_header_row: Option<bool>,
) -> Result<XlsxPreviewResult, String> {
    let mut workbook = open_workbook_bytes(bytes)?;
    let sheets = workbook.sheet_names().to_vec();
    if sheets.is_empty() {
        return Err("Workbook contains no sheets".to_string());
    }

    let selected_sheet = match sheet_name {
        Some(requested) => {
            if !sheets.contains(&requested) {
                return Err(format!("Sheet \"{requested}\" not found in workbook"));
            }
            requested
        }
        None => sheets[0].clone(),
    };

    let range = workbook
        .worksheet_range(&selected_sheet)
        .map_err(|err| format!("Failed to read sheet \"{selected_sheet}\": {err}"))?;

    let (parsed_rows, skipped_empty) = parse_sheet_rows(&selected_sheet, &range)?;
    let mut warnings = Vec::new();
    if skipped_empty > 0 {
        warnings.push(format!("{skipped_empty} empty rows skipped"));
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

    let sample_end = data_rows.len().min(TYPE_SAMPLE_ROWS);
    let inferred_columns: Vec<XlsxInferredColumn> = headers
        .iter()
        .enumerate()
        .map(|(i, name)| infer_column(name.clone(), i, &data_rows[..sample_end]))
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
    let range = workbook
        .worksheet_range(sheet_name)
        .map_err(|err| format!("Failed to read sheet \"{sheet_name}\": {err}"))?;
    let (parsed_rows, _) = parse_sheet_rows(sheet_name, &range)?;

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
                .await?;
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
    };

    crate::clipboard_import::import_with_runtime(runtime, session_id, clipboard_req).await
}

#[cfg(test)]
#[path = "xlsx_import_tests.rs"]
mod tests;
