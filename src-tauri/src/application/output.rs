//! Format-neutral output of the CLI data commands (issue #2058).
//!
//! A command turns its result into an [`OutputTable`] and reports a
//! [`FailureKind`] when it fails; the CLI transport renders the table as
//! `table`, `json`, `jsonl` or `csv` and maps the kind to an exit code.

use crate::drivers::common::MAX_BLOB_PREVIEW_SIZE;
use crate::models::QueryResult;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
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
    /// The statement returned more result sets (a MySQL `CALL`); only the
    /// first is shown.
    ResultSets,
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
    /// A limit of 0 is no limit.
    pub fn from_query_result(result: QueryResult, limit: Option<u64>) -> Self {
        let limit = limit.filter(|&limit| limit > 0);
        let driver_has_more =
            result.truncated || result.pagination.is_some_and(|page| page.has_more);
        let more_result_sets = result
            .additional_results
            .is_some_and(|sets| !sets.is_empty());
        let (rows, cut_here) = keep_within_limit(result.rows, limit);
        let at_limit = limit.is_some_and(|limit| rows.len() as u64 >= limit);
        let cuts = Cuts {
            limit: cut_here || (driver_has_more && at_limit),
            driver: driver_has_more,
            result_sets: more_result_sets,
            value: rows.iter().flatten().any(is_blob_preview),
        };
        Self {
            columns: result
                .columns
                .into_iter()
                .map(|name| OutputColumn { name })
                .collect(),
            row_count: rows.len(),
            rows,
            limit,
            truncated_by: cuts.reason(),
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

/// Every way the output can be incomplete. More rows at the limit are a
/// limit cut; more rows below it, a driver cut.
struct Cuts {
    limit: bool,
    driver: bool,
    result_sets: bool,
    value: bool,
}

impl Cuts {
    /// One reason, by a fixed priority: limit, driver, result sets, value.
    fn reason(&self) -> Option<TruncationReason> {
        [
            (self.limit, TruncationReason::Limit),
            (self.driver, TruncationReason::Driver),
            (self.result_sets, TruncationReason::ResultSets),
            (self.value, TruncationReason::Value),
        ]
        .into_iter()
        .find_map(|(cut, reason)| cut.then_some(reason))
    }
}

/// Only the driver's preview format: `BLOB:<size>:<mime>:<base64>` with a
/// size above the preview and exactly the preview's bytes in the base64.
fn is_blob_preview(value: &Value) -> bool {
    let Some(rest) = value.as_str().and_then(|text| text.strip_prefix("BLOB:")) else {
        return false;
    };
    let mut parts = rest.splitn(3, ':');
    let (Some(size), Some(mime), Some(data)) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    size.parse::<usize>()
        .is_ok_and(|size| size > MAX_BLOB_PREVIEW_SIZE)
        && !mime.is_empty()
        && !mime.contains(char::is_whitespace)
        && STANDARD
            .decode(data)
            .is_ok_and(|bytes| bytes.len() == MAX_BLOB_PREVIEW_SIZE)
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
/// | 130 | `Interrupted` | Reserved for commands that can be interrupted (SIGINT); nothing returns it yet |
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
