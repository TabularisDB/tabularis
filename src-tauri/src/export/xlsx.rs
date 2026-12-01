use rust_xlsxwriter::{Format, Workbook, XlsxError};
use serde_json::{Number, Value};
use std::io::Write;

use super::sink::RowSink;

/// Rows in one Excel worksheet, the header row included.
pub const XLSX_MAX_ROWS_PER_SHEET: u32 = 1_048_576;

/// Columns in one Excel worksheet.
const XLSX_MAX_COLUMNS: usize = 16_384;

/// Characters (UTF-16 code units) one Excel cell can hold.
const XLSX_MAX_CELL_CHARS: usize = 32_767;

/// Largest integer an Excel cell (an IEEE 754 double) holds exactly: 2^53 - 1.
const MAX_EXACT_INTEGER: u64 = 9_007_199_254_740_991;

/// What one JSON value becomes in a worksheet cell.
#[derive(Debug, Clone, PartialEq)]
pub enum XlsxCell {
    /// NULL. Nothing is written, so the cell stays empty.
    Empty,
    Number(f64),
    Bool(bool),
    Text(String),
}

impl XlsxCell {
    /// Bytes the cell adds to the export's content budget.
    fn content_bytes(&self) -> usize {
        match self {
            Self::Empty => 0,
            Self::Number(_) | Self::Bool(_) => 8,
            Self::Text(text) => text.len(),
        }
    }
}

/// Maps a driver value to a typed cell.
///
/// - `null` becomes an empty cell.
/// - Booleans become boolean cells.
/// - Integers become numbers when a double holds them exactly (|n| <= 2^53 - 1)
///   and text otherwise, so no digit is lost.
/// - Floats become numbers: the driver already produced a double, so the cell
///   stores exactly that value.
/// - Strings stay text. The built-in drivers send DECIMAL/NUMERIC values and
///   integers beyond 2^53 as strings to keep their precision, and a sink cannot
///   tell them apart from a VARCHAR holding `"007"`, so none is converted.
/// - Arrays and objects are written as their JSON text, like the CSV export.
pub fn xlsx_cell(value: &Value) -> XlsxCell {
    match value {
        Value::Null => XlsxCell::Empty,
        Value::Bool(b) => XlsxCell::Bool(*b),
        Value::Number(n) => number_cell(n),
        Value::String(s) => XlsxCell::Text(s.clone()),
        other => XlsxCell::Text(other.to_string()),
    }
}

fn number_cell(n: &Number) -> XlsxCell {
    if let Some(i) = n.as_i64() {
        return if i.unsigned_abs() <= MAX_EXACT_INTEGER {
            XlsxCell::Number(i as f64)
        } else {
            XlsxCell::Text(i.to_string())
        };
    }
    if let Some(u) = n.as_u64() {
        return if u <= MAX_EXACT_INTEGER {
            XlsxCell::Number(u as f64)
        } else {
            XlsxCell::Text(u.to_string())
        };
    }
    match n.as_f64() {
        Some(f) if f.is_finite() => XlsxCell::Number(f),
        _ => XlsxCell::Text(n.to_string()),
    }
}

/// Streaming Excel (.xlsx) sink.
///
/// Worksheets use `rust_xlsxwriter`'s constant memory mode: each row is
/// flushed to a temporary file as soon as it is written, so memory does not
/// grow with the row count. The workbook is zipped into the writer on
/// `finish`.
///
/// Every sheet starts with a bold header row frozen at the top. A sheet holds
/// at most 1,048,575 data rows (Excel's 1,048,576-row limit minus the
/// header); the export then continues on a new sheet (`Sheet2`, `Sheet3`, ...)
/// that repeats the header. An empty stream yields a workbook with one empty
/// sheet, since no column names are known without a row.
///
/// The workbook is only zipped into the writer on `finish`, so a writer that
/// caps the output size cannot stop a large export early: the rows pile up in
/// the temp files first. `with_content_limit` closes that gap by failing as
/// soon as the cell text written so far exceeds the limit.
pub struct XlsxSink<W: Write + Send> {
    writer: W,
    workbook: Workbook,
    header_format: Format,
    rows_per_sheet: u32,
    /// Index of the sheet being written, once the first one exists.
    sheet: Option<usize>,
    /// Next row to write in the current sheet.
    next_row: u32,
    /// Data rows written so far, across sheets, for error messages.
    rows_written: u64,
    /// Upper bound for `content_bytes`, if any.
    content_limit: Option<u64>,
    /// Bytes of cell content written so far (text as UTF-8, numbers and
    /// booleans as 8 bytes), headers included.
    content_bytes: u64,
}

impl<W: Write + Send> XlsxSink<W> {
    pub fn new(writer: W) -> Self {
        Self::with_rows_per_sheet(writer, XLSX_MAX_ROWS_PER_SHEET)
    }

    /// Lets tests exercise the sheet roll-over without writing a million rows.
    /// `rows_per_sheet` counts the header row and is clamped to 2..=1,048,576.
    pub(crate) fn with_rows_per_sheet(writer: W, rows_per_sheet: u32) -> Self {
        Self {
            writer,
            workbook: Workbook::new(),
            header_format: Format::new().set_bold(),
            rows_per_sheet: rows_per_sheet.clamp(2, XLSX_MAX_ROWS_PER_SHEET),
            sheet: None,
            next_row: 0,
            rows_written: 0,
            content_limit: None,
            content_bytes: 0,
        }
    }

    /// Fails the export once the cell content written so far exceeds `limit`
    /// bytes. Used for browser downloads, whose file size is capped: the
    /// uncompressed content is checked as rows arrive, which bounds the temp
    /// files too, instead of only the zipped workbook on `finish`.
    pub fn with_content_limit(mut self, limit: Option<u64>) -> Self {
        self.content_limit = limit;
        self
    }

    fn add_content(&mut self, bytes: usize) -> Result<(), String> {
        self.content_bytes = self.content_bytes.saturating_add(bytes as u64);
        match self.content_limit {
            Some(limit) if self.content_bytes > limit => Err(format!(
                "Export exceeds the {limit} byte browser download limit"
            )),
            _ => Ok(()),
        }
    }

    fn start_sheet(&mut self, headers: &[String]) -> Result<(), String> {
        if headers.len() > XLSX_MAX_COLUMNS {
            return Err(format!(
                "The result has {} columns, more than the {} an Excel sheet can hold",
                headers.len(),
                XLSX_MAX_COLUMNS
            ));
        }
        self.add_content(headers.iter().map(String::len).sum())?;
        let header_format = self.header_format.clone();
        let worksheet = self
            .workbook
            .add_worksheet_with_constant_memory()
            .map_err(xlsx_error)?;
        worksheet.set_freeze_panes(1, 0).map_err(xlsx_error)?;
        for (col, name) in headers.iter().enumerate() {
            check_cell_length(name, 0, name)?;
            worksheet
                .write_string_with_format(0, col as u16, name.as_str(), &header_format)
                .map_err(xlsx_error)?;
        }
        self.sheet = Some(self.sheet.map_or(0, |index| index + 1));
        self.next_row = 1;
        Ok(())
    }
}

fn xlsx_error(error: XlsxError) -> String {
    format!("Excel export failed: {error}")
}

fn check_cell_length(text: &str, row: u64, column: &str) -> Result<(), String> {
    let length = text.encode_utf16().count();
    if length > XLSX_MAX_CELL_CHARS {
        let location = if row == 0 {
            "The header".to_string()
        } else {
            format!("Row {row}")
        };
        return Err(format!(
            "{location} of column \"{column}\" holds {length} characters, more than the {XLSX_MAX_CELL_CHARS} an Excel cell can hold"
        ));
    }
    Ok(())
}

impl<W: Write + Send> RowSink for XlsxSink<W> {
    fn write_row(&mut self, headers: &[String], values: &[Value]) -> Result<(), String> {
        if self.sheet.is_none() || self.next_row >= self.rows_per_sheet {
            self.start_sheet(headers)?;
        }
        let sheet = self.sheet.unwrap_or_default();
        let row = self.next_row;
        let data_row = self.rows_written + 1;
        let cells: Vec<XlsxCell> = values
            .iter()
            .take(XLSX_MAX_COLUMNS)
            .map(xlsx_cell)
            .collect();
        self.add_content(cells.iter().map(XlsxCell::content_bytes).sum())?;
        let worksheet = self
            .workbook
            .worksheet_from_index(sheet)
            .map_err(xlsx_error)?;

        for (col, cell) in cells.into_iter().enumerate() {
            let col_num = col as u16;
            match cell {
                XlsxCell::Empty => {}
                XlsxCell::Number(n) => {
                    worksheet
                        .write_number(row, col_num, n)
                        .map_err(xlsx_error)?;
                }
                XlsxCell::Bool(b) => {
                    worksheet
                        .write_boolean(row, col_num, b)
                        .map_err(xlsx_error)?;
                }
                XlsxCell::Text(text) => {
                    let column = headers.get(col).map(String::as_str).unwrap_or("");
                    check_cell_length(&text, data_row, column)?;
                    worksheet
                        .write_string(row, col_num, text)
                        .map_err(xlsx_error)?;
                }
            }
        }

        self.next_row += 1;
        self.rows_written = data_row;
        Ok(())
    }

    fn finish(&mut self) -> Result<(), String> {
        if self.sheet.is_none() {
            self.start_sheet(&[])?;
        }
        self.workbook
            .save_to_writer(&mut self.writer)
            .map_err(xlsx_error)?;
        self.writer.flush().map_err(|e| e.to_string())
    }
}
