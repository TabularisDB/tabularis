use super::render::{render, sanitize_text};
use super::*;
use crate::application::output::{OutputColumn, OutputTable, TruncationReason};
use serde_json::{json, Value};
use std::io;

fn table(columns: &[&str], rows: Vec<Vec<Value>>) -> OutputTable {
    OutputTable {
        columns: columns
            .iter()
            .map(|name| OutputColumn {
                name: name.to_string(),
            })
            .collect(),
        row_count: rows.len(),
        rows,
        limit: Some(100),
        truncated_by: None,
    }
}

fn rendered(table: &OutputTable, format: OutputFormat) -> String {
    let mut out = Vec::new();
    render(table, format, &mut out).unwrap();
    String::from_utf8(out).unwrap()
}

fn duplicate_ids() -> OutputTable {
    table(&["id", "id"], vec![vec![json!(1), json!(2)]])
}

#[test]
fn json_keeps_both_duplicate_ids() {
    let output = rendered(&duplicate_ids(), OutputFormat::Json);

    assert_eq!(
        output,
        "{\"columns\":[{\"name\":\"id\"},{\"name\":\"id\"}],\"rows\":[[1,2]],\
         \"row_count\":1,\"limit\":100,\"truncated\":false}\n"
    );
}

#[test]
fn json_names_the_truncation_reason() {
    let mut cut = duplicate_ids();
    cut.limit = None;
    cut.truncated_by = Some(TruncationReason::Driver);

    let output: Value = serde_json::from_str(&rendered(&cut, OutputFormat::Json)).unwrap();

    assert_eq!(output["limit"], Value::Null);
    assert_eq!(output["truncated"], true);
    assert_eq!(output["truncated_by"], "driver");
}

#[test]
fn json_keeps_null_empty_text_and_large_integers_apart() {
    let values = table(
        &["a", "b", "c"],
        vec![vec![json!(null), json!(""), json!("9007199254740993")]],
    );

    let output: Value = serde_json::from_str(&rendered(&values, OutputFormat::Json)).unwrap();

    assert_eq!(output["rows"], json!([[null, "", "9007199254740993"]]));
}

#[test]
fn jsonl_writes_header_rows_and_end() {
    let mut cut = duplicate_ids();
    cut.truncated_by = Some(TruncationReason::Limit);

    let output = rendered(&cut, OutputFormat::Jsonl);

    assert_eq!(
        output,
        "{\"kind\":\"header\",\"columns\":[{\"name\":\"id\"},{\"name\":\"id\"}]}\n\
         [1,2]\n\
         {\"kind\":\"end\",\"row_count\":1,\"limit\":100,\"truncated\":true,\"truncated_by\":\"limit\"}\n"
    );
}

#[test]
fn csv_writes_the_header_for_zero_rows() {
    let output = rendered(&table(&["id", "id"], Vec::new()), OutputFormat::Csv);

    assert_eq!(output, "id,id\n");
}

#[test]
fn csv_tells_null_from_empty_text() {
    let output = rendered(
        &table(&["a", "b"], vec![vec![json!(null), json!("")]]),
        OutputFormat::Csv,
    );

    assert_eq!(output, "a,b\n,\"\"\n");
}

#[test]
fn csv_quotes_commas_quotes_and_line_breaks() {
    let row = vec![
        json!("say \"hi\", then\nbye"),
        json!("a\rb"),
        json!("plain é😀"),
    ];

    let output = rendered(&table(&["x,y", "r", "u"], vec![row]), OutputFormat::Csv);

    assert_eq!(
        output,
        "\"x,y\",r,u\n\"say \"\"hi\"\", then\nbye\",\"a\rb\",plain é😀\n"
    );
}

#[test]
fn csv_writes_other_values_as_json_text() {
    let row = vec![
        json!(12.5),
        json!(true),
        json!({"a": 1, "b": [1, 2]}),
        json!("9007199254740993"),
    ];

    let output = rendered(
        &table(&["n", "b", "o", "big"], vec![row]),
        OutputFormat::Csv,
    );

    assert_eq!(
        output,
        "n,b,o,big\n12.5,true,\"{\"\"a\"\":1,\"\"b\"\":[1,2]}\",9007199254740993\n"
    );
}

#[test]
fn table_aligns_columns_and_shows_null() {
    let rows = vec![vec![json!(1), json!(null)], vec![json!(22), json!("é")]];

    let output = rendered(&table(&["id", "id"], rows), OutputFormat::Table);

    assert_eq!(
        output,
        "+----+------+\n\
         | id | id   |\n\
         +----+------+\n\
         | 1  | NULL |\n\
         | 22 | é    |\n\
         +----+------+\n"
    );
}

#[test]
fn table_escapes_control_characters() {
    let rows = vec![vec![json!("a\nb\t\u{1b}[31mred\u{9b}")]];

    let output = rendered(&table(&["c\r"], rows), OutputFormat::Table);

    assert!(!output.chars().any(|c| c.is_control() && c != '\n'));
    assert!(output.contains("| a\\nb\\t\\u{1b}[31mred\\u{9b} |"));
    assert!(output.contains("| c\\r "));
}

/// Bidi overrides, isolates and marks, zero-width and invisible operator characters.
const INVISIBLE: [char; 22] = [
    '\u{061c}', '\u{180e}', '\u{200b}', '\u{200c}', '\u{200d}', '\u{200e}', '\u{200f}', '\u{202a}',
    '\u{202b}', '\u{202c}', '\u{202d}', '\u{202e}', '\u{2060}', '\u{2061}', '\u{2062}', '\u{2063}',
    '\u{2064}', '\u{2066}', '\u{2067}', '\u{2068}', '\u{2069}', '\u{feff}',
];

#[test]
fn table_escapes_bidi_and_zero_width_characters() {
    let text: String = INVISIBLE.iter().collect();

    let output = rendered(&table(&["c"], vec![vec![json!(text)]]), OutputFormat::Table);

    assert!(!output.contains(INVISIBLE), "{output:?}");
    assert!(output.contains("\\u{202e}\\u{2060}"));
    assert!(output.contains("\\u{200b}"));
    assert!(output.contains("\\u{feff}"));
    assert!(output.contains("\\u{61c}\\u{180e}"));
    assert!(output.contains("\\u{2060}\\u{2061}\\u{2062}\\u{2063}\\u{2064}"));
}

#[test]
fn json_and_csv_keep_bidi_and_zero_width_characters() {
    let text: String = INVISIBLE.iter().collect();
    let values = table(&["c"], vec![vec![json!(text)]]);

    let json: Value = serde_json::from_str(&rendered(&values, OutputFormat::Json)).unwrap();
    let csv = rendered(&values, OutputFormat::Csv);

    assert_eq!(json["rows"][0][0], json!(text));
    assert_eq!(csv, format!("c\n{text}\n"));
}

#[test]
fn csv_writes_a_one_column_null_as_an_empty_line() {
    let output = rendered(
        &table(&["a"], vec![vec![json!(null)], vec![json!("")]]),
        OutputFormat::Csv,
    );

    assert_eq!(output, "a\n\n\"\"\n");
}

#[test]
fn zero_columns_write_no_row_lines() {
    let rows = vec![Vec::new(), Vec::new()];
    let no_columns = table(&[], rows);

    assert_eq!(rendered(&no_columns, OutputFormat::Csv), "\n");
    assert_eq!(rendered(&no_columns, OutputFormat::Table), "");
}

#[test]
fn sanitize_text_leaves_plain_text_alone() {
    assert_eq!(sanitize_text("héllo 😀"), "héllo 😀");
}

#[test]
fn exit_codes_follow_the_documented_table() {
    let codes = [
        (FailureKind::Internal, 1),
        (FailureKind::BadInput, 2),
        (FailureKind::NotFoundOrDenied, 3),
        (FailureKind::ExecutionFailed, 4),
        (FailureKind::Incomplete, 5),
        (FailureKind::Interrupted, 130),
        (FailureKind::BrokenPipe, 141),
    ];

    for (kind, code) in codes {
        assert_eq!(exit_code(Err(kind)), code, "{kind:?}");
    }
    assert_eq!(exit_code(Ok(())), 0);
}

#[test]
fn a_closed_pipe_is_its_own_failure_kind() {
    let closed = io::Error::from(io::ErrorKind::BrokenPipe);
    let full = io::Error::other("disk full");

    assert_eq!(write_failure(closed), FailureKind::BrokenPipe);
    assert_eq!(write_failure(full), FailureKind::Internal);
}

#[test]
fn only_table_and_csv_note_truncation_on_stderr() {
    let complete = duplicate_ids();
    let mut cut = duplicate_ids();
    cut.truncated_by = Some(TruncationReason::Limit);

    assert_eq!(
        truncation_note(OutputFormat::Csv, &cut).as_deref(),
        Some("Truncated: the output stops at the row limit of 1 row.")
    );
    assert!(truncation_note(OutputFormat::Table, &cut).is_some());
    assert_eq!(truncation_note(OutputFormat::Json, &cut), None);
    assert_eq!(truncation_note(OutputFormat::Jsonl, &cut), None);
    assert_eq!(truncation_note(OutputFormat::Csv, &complete), None);
}

#[test]
fn csv_notes_further_result_sets() {
    let mut cut = duplicate_ids();
    cut.truncated_by = Some(TruncationReason::ResultSets);

    assert_eq!(
        truncation_note(OutputFormat::Csv, &cut).as_deref(),
        Some("Truncated: the statement returned more result sets; only the first is shown.")
    );
    assert_eq!(completion(&cut), Err(FailureKind::Incomplete));
}

#[test]
fn a_truncated_table_is_incomplete() {
    let mut cut = duplicate_ids();
    assert_eq!(completion(&cut), Ok(()));

    cut.truncated_by = Some(TruncationReason::Value);
    assert_eq!(completion(&cut), Err(FailureKind::Incomplete));
}
