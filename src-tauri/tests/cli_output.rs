//! The CLI output contract through the binary (issue #2058): stdout holds
//! only data, notes go to stderr, and the exit status tells success, a cut
//! result and a closed pipe apart. Uses the debug-only `__output-fixture`
//! command until a data command exists.

// Release builds have no `__output-fixture` command.
#![cfg(debug_assertions)]

use serde_json::{json, Value};
use std::io::Read;
use std::process::{Command, Output, Stdio};

fn fixture_command(fixture: &str, format: &str) -> Command {
    let storage = std::env::temp_dir().join("tabularis-cli-output-test");
    let mut command = Command::new(env!("CARGO_BIN_EXE_tabularis"));
    command
        .args(["__output-fixture", fixture, "--format", format])
        .env("HOME", &storage)
        .env("TABULARIS_DATA_DIR", &storage)
        .env("XDG_DATA_HOME", storage.join("data"))
        .env_remove("RUST_LOG");
    command
}

fn run(fixture: &str, format: &str) -> Output {
    fixture_command(fixture, format).output().unwrap()
}

fn stdout(output: &Output) -> &str {
    std::str::from_utf8(&output.stdout).unwrap()
}

fn stderr(output: &Output) -> &str {
    std::str::from_utf8(&output.stderr).unwrap()
}

/// stderr without the logger's lines: the notes the CLI writes itself.
fn notes(output: &Output) -> String {
    stderr(output)
        .lines()
        .filter(|line| !line.starts_with("[Logger]") && !line.starts_with("[LOG]"))
        .map(|line| format!("{line}\n"))
        .collect()
}

fn json_stdout(output: &Output) -> Value {
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn json_keeps_duplicate_ids_null_empty_text_and_large_integers() {
    let output = run("mixed", "json");

    assert_eq!(output.status.code(), Some(0));
    assert_eq!(notes(&output), "");
    assert_eq!(
        json_stdout(&output),
        json!({
            "columns": [{ "name": "id" }, { "name": "id" }, { "name": "note" }, { "name": "total" }],
            "rows": [
                [1, 2, null, "9007199254740993"],
                [3, 4, "", 12.5],
                [5, 6, "say \"hi\", then\nbye", -7],
                [7, 8, "héllo 😀", true]
            ],
            "row_count": 4,
            "limit": 100,
            "truncated": false
        })
    );
}

#[test]
fn jsonl_writes_one_record_per_line() {
    let output = run("mixed", "jsonl");

    assert_eq!(output.status.code(), Some(0));
    assert_eq!(notes(&output), "");
    let lines: Vec<Value> = stdout(&output)
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(lines.len(), 6);
    assert_eq!(lines[0]["kind"], "header");
    assert_eq!(lines[0]["columns"][1], json!({ "name": "id" }));
    assert_eq!(lines[3], json!([5, 6, "say \"hi\", then\nbye", -7]));
    assert_eq!(
        lines[5],
        json!({ "kind": "end", "row_count": 4, "limit": 100, "truncated": false })
    );
}

#[test]
fn csv_quotes_fields_and_tells_null_from_empty_text() {
    let output = run("mixed", "csv");

    assert_eq!(output.status.code(), Some(0));
    assert_eq!(notes(&output), "");
    assert_eq!(
        stdout(&output),
        "id,id,note,total\n\
         1,2,,9007199254740993\n\
         3,4,\"\",12.5\n\
         5,6,\"say \"\"hi\"\", then\nbye\",-7\n\
         7,8,héllo 😀,true\n"
    );
}

#[test]
fn table_puts_the_footer_on_stderr() {
    let output = run("mixed", "table");

    assert_eq!(output.status.code(), Some(0));
    assert_eq!(notes(&output), "(4 rows)\n");
    assert!(stdout(&output).contains("| say \"hi\", then\\nbye |"));
    assert!(stdout(&output).contains("| id | id |"));
}

#[test]
fn zero_rows_keep_the_csv_header_and_an_empty_json_array() {
    let csv = run("empty", "csv");
    let json = run("empty", "json");

    assert_eq!((csv.status.code(), json.status.code()), (Some(0), Some(0)));
    assert_eq!(stdout(&csv), "id,id\n");
    assert_eq!(json_stdout(&json)["rows"], json!([]));
    assert_eq!(json_stdout(&json)["columns"].as_array().unwrap().len(), 2);
}

#[test]
fn a_truncated_result_exits_with_5_in_every_format() {
    let json = run("truncated", "json");
    let jsonl = run("truncated", "jsonl");
    let csv = run("truncated", "csv");

    for output in [&json, &jsonl, &csv] {
        assert_eq!(output.status.code(), Some(5));
    }
    let document = json_stdout(&json);
    assert_eq!(document["rows"], json!([[1], [2]]));
    assert_eq!(
        (
            document["truncated"].clone(),
            document["truncated_by"].clone()
        ),
        (json!(true), json!("limit"))
    );
    assert_eq!(notes(&json), "");
    let end = stdout(&jsonl).lines().last().unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(end).unwrap(),
        json!({ "kind": "end", "row_count": 2, "limit": 2, "truncated": true, "truncated_by": "limit" })
    );
    assert_eq!(stdout(&csv), "id\n1\n2\n");
    assert_eq!(
        notes(&csv),
        "Truncated: the output stops at the row limit of 2 rows.\n"
    );
}

#[test]
fn a_closed_pipe_exits_with_141_quietly() {
    let mut child = fixture_command("many", "csv")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    // Like `| head -c 3`: read a few bytes, then close the pipe.
    let mut stdout = child.stdout.take().unwrap();
    let mut first = [0; 3];
    stdout.read_exact(&mut first).unwrap();
    drop(stdout);
    let output = child.wait_with_output().unwrap();

    assert_eq!(output.status.code(), Some(141));
    assert_eq!(&first, b"id\n");
    let stderr = stderr(&output);
    assert!(!stderr.contains("panicked"), "{stderr}");
    assert!(!stderr.to_lowercase().contains("broken pipe"), "{stderr}");
}

#[test]
fn the_logger_banner_goes_to_stderr() {
    let output = run("mixed", "csv");

    assert!(
        stderr(&output).starts_with("[Logger]"),
        "{}",
        stderr(&output)
    );
    assert!(stdout(&output).starts_with("id,id,note,total\n"));
}

#[test]
fn debug_logs_stay_off_stdout() {
    let plain = run("mixed", "json");
    let debug = fixture_command("mixed", "json")
        .arg("--debug")
        .output()
        .unwrap();

    assert_eq!(debug.status.code(), Some(0));
    assert_eq!(debug.stdout, plain.stdout);
    assert!(
        stderr(&debug).contains("level: Debug"),
        "{}",
        stderr(&debug)
    );
}
