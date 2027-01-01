//! The CLI transport of the data commands (issue #2058): `--format`, the
//! renderers, exit codes and a stdout writer that stops quietly when the
//! reader closes the pipe. Notes and logs go to stderr, so stdout holds only
//! data.

pub mod commands;
#[cfg(debug_assertions)]
pub mod fixtures;
mod render;
#[cfg(test)]
mod tests;

use crate::application::output::{FailureKind, OutputTable, TruncationReason};
use std::io::{self, Write};

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, clap::ValueEnum)]
pub enum OutputFormat {
    /// Aligned text for terminals
    #[default]
    Table,
    /// One JSON object with columns, rows and truncation metadata
    Json,
    /// JSON Lines: a header, one array per row, then an end record
    Jsonl,
    /// CSV with a header row
    Csv,
}

/// Print `table` on stdout, then its notes on stderr. A truncated table is
/// `Incomplete` even when every row was written.
pub fn print_table(table: &OutputTable, format: OutputFormat) -> Result<(), FailureKind> {
    write_stdout(|out| render::render(table, format, out))?;
    if format == OutputFormat::Table {
        eprintln!("({})", rows_text(table.row_count));
    }
    if let Some(note) = truncation_note(format, table) {
        eprintln!("{note}");
    }
    completion(table)
}

/// Write to a locked, buffered stdout. A closed pipe is `BrokenPipe`, with
/// no message and no panic.
pub fn write_stdout(
    write: impl FnOnce(&mut dyn Write) -> io::Result<()>,
) -> Result<(), FailureKind> {
    let mut out = io::BufWriter::new(io::stdout().lock());
    write(&mut out)
        .and_then(|()| out.flush())
        .map_err(write_failure)
}

/// The process exit code for a command's outcome, as documented on
/// [`FailureKind`].
pub fn exit_code(outcome: Result<(), FailureKind>) -> i32 {
    match outcome {
        Ok(()) => 0,
        Err(FailureKind::Internal) => 1,
        Err(FailureKind::BadInput) => 2,
        Err(FailureKind::NotFoundOrDenied) => 3,
        Err(FailureKind::ExecutionFailed) => 4,
        Err(FailureKind::Incomplete) => 5,
        Err(FailureKind::Interrupted) => 130,
        Err(FailureKind::BrokenPipe) => 141,
    }
}

fn write_failure(error: io::Error) -> FailureKind {
    if error.kind() == io::ErrorKind::BrokenPipe {
        return FailureKind::BrokenPipe;
    }
    eprintln!("Error: cannot write the output: {error}");
    FailureKind::Internal
}

fn rows_text(count: usize) -> String {
    match count {
        1 => "1 row".to_string(),
        count => format!("{count} rows"),
    }
}

/// JSON and JSON Lines carry truncation in-band; table and CSV get one line.
fn truncation_note(format: OutputFormat, table: &OutputTable) -> Option<String> {
    if matches!(format, OutputFormat::Json | OutputFormat::Jsonl) {
        return None;
    }
    let note = match table.truncated_by? {
        TruncationReason::Limit => format!(
            "Truncated: the output stops at the row limit of {}.",
            rows_text(table.row_count)
        ),
        TruncationReason::Driver => {
            "Truncated: the driver returned only part of the result.".to_string()
        }
        TruncationReason::ResultSets => {
            "Truncated: the statement returned more result sets; only the first is shown."
                .to_string()
        }
        TruncationReason::Value => {
            "Truncated: a binary value is only its 10 KiB preview.".to_string()
        }
    };
    Some(note)
}

fn completion(table: &OutputTable) -> Result<(), FailureKind> {
    match table.truncated_by {
        Some(_) => Err(FailureKind::Incomplete),
        None => Ok(()),
    }
}
