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

/// Upper bound of the `<c>` element rust_xlsxwriter writes around a cell
/// value, with the longest cell reference (`XFD1048576`) and a style index.
const CELL_TAG_BYTES: usize = 64;

/// Upper bound of a `<row …></row>` element around its cells.
const ROW_TAG_BYTES: usize = 64;

/// Upper bound of a worksheet's fixed XML (sheet view, frozen pane, sheet
/// data tags).
const SHEET_BYTES: usize = 2048;

impl XlsxCell {
    /// Upper bound of the worksheet XML this cell adds to the temp file.
    fn xml_bytes(&self) -> usize {
        match self {
            // Nothing is written for an empty cell.
            Self::Empty => 0,
            Self::Bool(_) => CELL_TAG_BYTES,
            // rust_xlsxwriter writes numbers with `Display`, which can be
            // hundreds of digits long (1e300).
            Self::Number(n) => CELL_TAG_BYTES + n.to_string().len(),
            Self::Text(text) => CELL_TAG_BYTES + escaped_len(text),
        }
    }
}

/// Upper bound of `text` once rust_xlsxwriter escapes it: `&` becomes
/// `&amp;`, `<` and `>` become `&lt;` and `&gt;`, control characters become
/// `_xHHHH_`, and a literal `_x` gets an escape prefix.
fn escaped_len(text: &str) -> usize {
    let mut len = text.len() + text.matches("_x").count() * 6;
    for c in text.chars() {
        match c {
            '&' => len += 4,
            '<' | '>' => len += 3,
            '\t' | '\n' => {}
            c if c.is_control() => len += 6,
            _ => {}
        }
    }
    len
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
/// sheet, since no column names are known without a row, unless they were
/// passed to `start_with_headers` first.
///
/// The workbook is only zipped into the writer on `finish`, so a writer that
/// caps the output size cannot stop a large export early: the rows pile up in
/// the temp files first. `with_byte_limit` closes that gap: it keeps an upper
/// bound of the worksheet XML written so far and fails as soon as that bound
/// exceeds the limit.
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
    /// Upper bound for `xml_bytes`, if any.
    byte_limit: Option<u64>,
    /// Upper bound of the worksheet XML written so far, headers included.
    xml_bytes: u64,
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
            byte_limit: None,
            xml_bytes: 0,
        }
    }

    /// Fails the export once the worksheet XML written so far may exceed
    /// `limit` bytes. Used for browser downloads, whose file size is capped:
    /// checking the uncompressed XML as rows arrive bounds the temp files
    /// too, instead of only the zipped workbook on `finish`.
    pub fn with_byte_limit(mut self, limit: Option<u64>) -> Self {
        self.byte_limit = limit;
        self
    }

    /// Starts the first sheet with `headers` when the column names are known
    /// up front, so that a result with no rows still gets its header row.
    pub fn start_with_headers(&mut self, headers: &[String]) -> Result<(), String> {
        if self.sheet.is_none() {
            self.start_sheet(headers)?;
        }
        Ok(())
    }

    /// Upper bound of the worksheet XML written so far.
    pub(crate) fn xml_bytes_written(&self) -> u64 {
        self.xml_bytes
    }

    fn add_xml_bytes(&mut self, bytes: usize) -> Result<(), String> {
        self.xml_bytes = self.xml_bytes.saturating_add(bytes as u64);
        match self.byte_limit {
            Some(limit) if self.xml_bytes > limit => Err(format!(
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
        let header_bytes: usize = headers
            .iter()
            .map(|name| CELL_TAG_BYTES + escaped_len(name))
            .sum();
        self.add_xml_bytes(SHEET_BYTES + ROW_TAG_BYTES + header_bytes)?;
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
        let row_bytes: usize = cells.iter().map(XlsxCell::xml_bytes).sum();
        self.add_xml_bytes(ROW_TAG_BYTES + row_bytes)?;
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
