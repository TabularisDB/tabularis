//! Results for the hidden `__output-fixture` command, so the subprocess tests
//! can check formats, exit codes and a closed pipe through the binary before
//! a data command exists. Only debug builds have it.

use super::{exit_code, print_table, OutputFormat};
use crate::application::output::OutputTable;
use crate::models::QueryResult;
use serde_json::{json, Value};

#[derive(Clone, Copy, Debug, Eq, PartialEq, clap::ValueEnum)]
pub enum Fixture {
    /// Duplicate `id`, NULL and empty text, Unicode, a large integer, quotes and newlines
    Mixed,
    /// Two `id` columns and no rows
    Empty,
    /// Three rows cut by a limit of two
    Truncated,
    /// Enough rows to fill a pipe
    Many,
}

/// Print the fixture and return the process exit code.
pub fn run(fixture: Fixture, format: OutputFormat) -> i32 {
    exit_code(print_table(&fixture_table(fixture), format))
}

fn fixture_table(fixture: Fixture) -> OutputTable {
    match fixture {
        Fixture::Mixed => table(&["id", "id", "note", "total"], mixed_rows(), Some(100)),
        Fixture::Empty => table(&["id", "id"], Vec::new(), Some(100)),
        Fixture::Truncated => table(&["id"], numbered(3), Some(2)),
        Fixture::Many => table(&["id"], numbered(200_000), None),
    }
}

fn mixed_rows() -> Vec<Vec<Value>> {
    vec![
        vec![json!(1), json!(2), json!(null), json!("9007199254740993")],
        vec![json!(3), json!(4), json!(""), json!(12.5)],
        vec![
            json!(5),
            json!(6),
            json!("say \"hi\", then\nbye"),
            json!(-7),
        ],
        vec![json!(7), json!(8), json!("héllo 😀"), json!(true)],
    ]
}

fn numbered(count: usize) -> Vec<Vec<Value>> {
    (1..=count).map(|id| vec![json!(id)]).collect()
}

fn table(columns: &[&str], rows: Vec<Vec<Value>>, limit: Option<u64>) -> OutputTable {
    let result = QueryResult {
        columns: columns.iter().map(|name| name.to_string()).collect(),
        rows,
        affected_rows: 0,
        truncated: false,
        pagination: None,
        additional_results: None,
        column_sources: None,
        server_time_ms: None,
        fetch_time_ms: None,
    };
    OutputTable::from_query_result(result, limit)
}
