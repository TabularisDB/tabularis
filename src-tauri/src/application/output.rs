//! Format-neutral output of the CLI data commands (issue #2058).
//!
//! A command turns its result into an [`OutputTable`] and reports a
//! [`FailureKind`] when it fails; the CLI transport renders the table as
//! `table`, `json`, `jsonl` or `csv` and maps the kind to an exit code.

use crate::drivers::common::MAX_BLOB_PREVIEW_SIZE;
use crate::models::QueryResult;
use serde::Serialize;
use serde_json::Value;

#[cfg(test)]
mod tests;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct OutputColumn {
    pub name: String,
}

/// Why rows or values are missing from an [`OutputTable`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TruncationReason {
    /// The effective row limit stopped the result.
    Limit,
    /// The driver returned fewer rows than asked and reported more.
    Driver,
    /// A binary value is only its 10 KiB preview.
    Value,
}

/// Ordered columns and array rows, so duplicate column names keep both values.
#[derive(Clone, Debug, PartialEq)]
pub struct OutputTable {
    pub columns: Vec<OutputColumn>,
    /// Values as the drivers encode them: NULL is `null`, integers beyond
    /// ±(2^53 − 1) are decimal strings, binary is `BLOB:<size>:<mime>:<base64>`.
    pub rows: Vec<Vec<Value>>,
    pub row_count: usize,
    /// The effective row cap; `None` when there is none.
    pub limit: Option<u64>,
    pub truncated_by: Option<TruncationReason>,
}

impl OutputTable {
    /// Build the table from a driver result and the effective row limit.
    pub fn from_query_result(result: QueryResult, limit: Option<u64>) -> Self {
        let driver_has_more =
            result.truncated || result.pagination.is_some_and(|page| page.has_more);
        let (rows, cut_here) = keep_within_limit(result.rows, limit);
        let truncated_by = truncation_reason(&rows, limit, cut_here, driver_has_more);
        Self {
            columns: result
                .columns
                .into_iter()
                .map(|name| OutputColumn { name })
                .collect(),
            row_count: rows.len(),
            rows,
            limit,
            truncated_by,
        }
    }
}

/// Drop the rows beyond `limit`; also says whether any were dropped.
fn keep_within_limit(mut rows: Vec<Vec<Value>>, limit: Option<u64>) -> (Vec<Vec<Value>>, bool) {
    let limit = limit.map_or(usize::MAX, |limit| {
        usize::try_from(limit).unwrap_or(usize::MAX)
    });
    let cut = rows.len() > limit;
    rows.truncate(limit);
    (rows, cut)
}

/// More rows at the limit are a limit cut; more rows below it, a driver cut.
fn truncation_reason(
    rows: &[Vec<Value>],
    limit: Option<u64>,
    cut_here: bool,
    driver_has_more: bool,
) -> Option<TruncationReason> {
    let at_limit = limit.is_some_and(|limit| rows.len() as u64 >= limit);
    if cut_here || (driver_has_more && at_limit) {
        Some(TruncationReason::Limit)
    } else if driver_has_more {
        Some(TruncationReason::Driver)
    } else if rows.iter().flatten().any(is_blob_preview) {
        Some(TruncationReason::Value)
    } else {
        None
    }
}

/// A `BLOB:<size>:…` value larger than the preview holds only its first bytes.
fn is_blob_preview(value: &Value) -> bool {
    let Some(rest) = value.as_str().and_then(|text| text.strip_prefix("BLOB:")) else {
        return false;
    };
    rest.split_once(':')
        .and_then(|(size, _)| size.parse::<usize>().ok())
        .is_some_and(|size| size > MAX_BLOB_PREVIEW_SIZE)
}

/// Why a data command failed. The CLI exits with the code in this table:
///
/// | Code | Kind | Meaning |
/// |---|---|---|
/// | 0 | (none) | Success, including zero rows |
/// | 1 | `Internal` | Internal error (config, keychain, I/O) |
/// | 2 | `BadInput` | Bad input or usage (clap uses 2 as well) |
/// | 3 | `NotFoundOrDenied` | Connection not found or CLI access off, so a hidden connection looks missing |
/// | 4 | `ExecutionFailed` | Connection or query failed |
/// | 5 | `Incomplete` | What was written is valid, but rows or values were cut |
/// | 130 | `Interrupted` | Interrupted by SIGINT (128 + signal) |
/// | 141 | `BrokenPipe` | The reader closed stdout (EPIPE): stop quietly, as `cat` does |
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailureKind {
    Internal,
    BadInput,
    NotFoundOrDenied,
    ExecutionFailed,
    Incomplete,
    Interrupted,
    BrokenPipe,
}
