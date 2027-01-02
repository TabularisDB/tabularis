mod format;
mod progress;
mod sink;
mod xlsx;

#[cfg(test)]
mod tests;

#[cfg(test)]
#[path = "export/binary_tests.rs"]
mod binary_tests;

#[cfg(test)]
#[path = "export/read_only_tests.rs"]
mod read_only_tests;

#[cfg(test)]
#[path = "export/xlsx_tests.rs"]
mod xlsx_tests;

pub use format::{parse_csv_delimiter, value_to_csv_string, ExportFormat, DEFAULT_CSV_DELIMITER};
pub use progress::{ProgressEmitter, DEFAULT_INTERVAL as DEFAULT_PROGRESS_INTERVAL};
pub use sink::{CsvSink, HtmlSink, JsonSink, MarkdownSink, NdjsonSink, RowSink};
pub use xlsx::{xlsx_cell, XlsxCell, XlsxSink, XLSX_MAX_ROWS_PER_SHEET};

use std::collections::HashMap;
use std::io::Write;
use std::sync::{Arc, Mutex};

use serde_json::Value;

use crate::commands::AbortHandleMap;
use crate::drivers::{mysql, sqlite};
use crate::models::ConnectionParams;

pub struct ExportCancellationState {
    pub handles: Arc<Mutex<AbortHandleMap>>,
}

impl Default for ExportCancellationState {
    fn default() -> Self {
        Self {
            handles: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

/// Writes rows already held in memory, such as the rows loaded in the result
/// grid, to an Excel workbook with the same cell rules as the streaming
/// export.
/// `byte_limit` caps the worksheet XML in bytes (see
/// `XlsxSink::with_byte_limit`).
pub fn write_rows_to_xlsx<W: Write + Send>(
    writer: W,
    columns: &[String],
    rows: &[Vec<Value>],
    byte_limit: Option<u64>,
) -> Result<(), String> {
    let mut sink = XlsxSink::new(writer).with_byte_limit(byte_limit);
    sink.start_with_headers(columns)?;
    for row in rows {
        sink.write_row(columns, row)?;
    }
    sink.finish()
}

/// Wires the driver stream, the row sink, and the progress emitter together.
#[allow(clippy::too_many_arguments)]
pub async fn run_export<W, F>(
    driver: &str,
    params: &ConnectionParams,
    query: &str,
    writer: W,
    format: ExportFormat,
    delimiter: u8,
    session_id: Option<&str>,
    on_progress: F,
) -> Result<(), String>
where
    W: Write + Send,
    F: FnMut(u64) + Send,
{
    run_export_with_limit(
        driver,
        params,
        query,
        writer,
        format,
        delimiter,
        session_id,
        None,
        on_progress,
    )
    .await
}

/// `run_export` with a cap on the export size, for browser downloads.
///
/// Text formats are capped by the caller's writer, which sees every byte as
/// it is written. An Excel workbook only reaches the writer when it is zipped
/// on `finish`, after its rows have piled up in temp files, so for `xlsx` the
/// same limit is also applied to the worksheet XML as rows arrive.
#[allow(clippy::too_many_arguments)]
pub async fn run_export_with_limit<W, F>(
    driver: &str,
    params: &ConnectionParams,
    query: &str,
    writer: W,
    format: ExportFormat,
    delimiter: u8,
    session_id: Option<&str>,
    byte_limit: Option<u64>,
    on_progress: F,
) -> Result<(), String>
where
    W: Write + Send,
    F: FnMut(u64) + Send,
{
    let mut progress = ProgressEmitter::new(DEFAULT_PROGRESS_INTERVAL, on_progress);
    // The other formats are made to be read, and an Excel cell holds at most
    // 32,767 characters, so they keep the grid's 10 KB preview.
    let full_binary = matches!(
        format,
        ExportFormat::Csv | ExportFormat::Json | ExportFormat::Ndjson
    );

    match format {
        ExportFormat::Csv => {
            let mut sink = CsvSink::new(writer, delimiter);
            stream_to_sink(
                driver,
                params,
                query,
                session_id,
                full_binary,
                &mut sink,
                &mut progress,
            )
            .await?;
            sink.finish()?;
        }
        ExportFormat::Json => {
            let mut sink = JsonSink::new(writer);
            stream_to_sink(
                driver,
                params,
                query,
                session_id,
                full_binary,
                &mut sink,
                &mut progress,
            )
            .await?;
            sink.finish()?;
        }
        ExportFormat::Markdown => {
            let mut sink = MarkdownSink::new(writer);
            stream_to_sink(
                driver,
                params,
                query,
                session_id,
                full_binary,
                &mut sink,
                &mut progress,
            )
            .await?;
            sink.finish()?;
        }
        ExportFormat::Ndjson => {
            let mut sink = NdjsonSink::new(writer);
            stream_to_sink(
                driver,
                params,
                query,
                session_id,
                full_binary,
                &mut sink,
                &mut progress,
            )
            .await?;
            sink.finish()?;
        }
        ExportFormat::Html => {
            let mut sink = HtmlSink::new(writer);
            stream_to_sink(
                driver,
                params,
                query,
                session_id,
                full_binary,
                &mut sink,
                &mut progress,
            )
            .await?;
            sink.finish()?;
        }
        ExportFormat::Xlsx => {
            let mut sink = XlsxSink::new(writer).with_byte_limit(byte_limit);
            stream_to_sink(
                driver,
                params,
                query,
                session_id,
                full_binary,
                &mut sink,
                &mut progress,
            )
            .await?;
            sink.finish()?;
        }
    }

    progress.finish();
    Ok(())
}

async fn stream_to_sink<S, F>(
    driver: &str,
    params: &ConnectionParams,
    query: &str,
    session_id: Option<&str>,
    full_binary: bool,
    sink: &mut S,
    progress: &mut ProgressEmitter<F>,
) -> Result<(), String>
where
    S: RowSink + Send,
    F: FnMut(u64) + Send,
{
    if params.read_only {
        let driver = crate::drivers::registry::get_connection_driver(params).await?;
        crate::application::read_only::validate_query(driver.as_ref(), params, query).await?;
    }
    // An editor session may still hold a writable transaction opened before
    // the policy changed. Protected exports must use the isolated pool/RPC.
    let session_id = if params.read_only { None } else { session_id };
    let mut on_row = |headers: &[String], values: &[Value]| -> Result<(), String> {
        sink.write_row(headers, values)?;
        progress.tick();
        Ok(())
    };

    // SQLite does not pin, so it receives no session.
    match driver {
        "mysql" => {
            mysql::export::stream_query(params, query, session_id, full_binary, &mut on_row).await
        }
        "sqlite" => sqlite::export::stream_query(params, query, full_binary, &mut on_row).await,
        other => stream_query_via_plugin(other, params, query, session_id, &mut on_row).await,
    }
}

/// Streams a query for an external plugin driver by repeatedly calling its
/// paginated execution API and forwarding each row to the export sink.
async fn stream_query_via_plugin<F>(
    driver_id: &str,
    params: &ConnectionParams,
    query: &str,
    session_id: Option<&str>,
    mut on_row: F,
) -> Result<(), String>
where
    F: FnMut(&[String], &[Value]) -> Result<(), String> + Send,
{
    const PAGE_SIZE: u32 = 1000;

    let driver = crate::drivers::registry::get_driver(driver_id)
        .await
        .ok_or_else(|| format!("Unsupported driver for export: {driver_id}"))?;
    let driver = driver.for_connection(params).await?.unwrap_or(driver);

    // Paging re-sends the query once per page, which is only safe for a read.
    // Anything else (`UPDATE ... RETURNING`, an unclassifiable statement) runs
    // exactly once with no row cap, so it neither repeats nor truncates. A
    // read-only connection was already restricted to reads above.
    let single_run = !params.read_only
        && crate::application::read_only::classify_query(driver.as_ref(), params, query).await
            != "select";
    let limit = if single_run { None } else { Some(PAGE_SIZE) };

    let mut page: u32 = 1;
    loop {
        let result = if params.read_only {
            crate::application::read_only::execute_query(
                driver.as_ref(),
                params,
                query,
                limit,
                page,
                None,
            )
            .await?
        } else {
            match session_id {
                Some(id) if single_run => {
                    crate::commands::write_in_open_transaction(
                        driver.as_ref(),
                        params,
                        query,
                        limit,
                        page,
                        None,
                        id,
                    )
                    .await?
                }
                Some(id) => {
                    crate::commands::read_in_open_transaction(
                        driver.as_ref(),
                        params,
                        query,
                        limit,
                        page,
                        None,
                        id,
                    )
                    .await?
                }
                None => {
                    driver
                        .execute_query(params, query, limit, page, None)
                        .await?
                }
            }
        };

        for row in &result.rows {
            on_row(&result.columns, row)?;
        }

        let fetched = result.rows.len() as u32;
        let has_more = result
            .pagination
            .as_ref()
            .map(|pagination| pagination.has_more)
            .unwrap_or(fetched >= PAGE_SIZE);

        if single_run || fetched == 0 || !has_more {
            break;
        }
        page += 1;
    }

    Ok(())
}
