//! The order of the steps around a write, against a plugin that answers with
//! fixed rows. The SQL itself runs in `tests/postgres_plugin_write_undo.rs`.

use super::capture::{execute, WriteCall, Written};
use super::restore::{restore, UndoError, UndoOutcome};
use super::*;
use crate::ai_undo::{Captured, Change, Row};
use crate::plugins::driver::{test_driver_with_manifest, test_manifest, RpcDriver};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

/// The id of the plugin these tests answer as.
pub(crate) const DRIVER: &str = "postgresql";

pub(crate) const UPDATE: &str = "UPDATE items SET label = 'new' WHERE id < 3";
const DELETE: &str = "DELETE FROM items WHERE id < 3";
const ROLLED_BACK: &str =
    "\n\nThe transaction was rolled back (a statement in it failed with an error that aborted the transaction).";

pub(crate) type Steps = Arc<Mutex<Vec<&'static str>>>;

/// Names a request by what it is for.
fn step(method: &str, params: &Value) -> &'static str {
    let query = params["query"].as_str().unwrap_or_default();
    match method {
        "commit_session" => "commit",
        "rollback_session" => "rollback",
        "release_session" => "release",
        "execute_read_only_query" => "read only",
        "execute_query" if params.get("manual_commit").is_none() => "plain",
        "execute_query" if query.contains("json_build_object") => "layout",
        "execute_query" if query.contains("row_security_active") => "facts",
        "execute_query" if query.contains("TRUE AS ours") => "before",
        "execute_query" if query.contains("t.xmin") => "after",
        "execute_query" if query.contains("set_config") => "settings",
        "execute_query" if query.starts_with("SET CONSTRAINTS") => "constraints",
        "execute_query" if query.starts_with("WITH restored") => "insert",
        "execute_query" if query.starts_with("UPDATE \"public\"") => "update back",
        "execute_query" if query == UPDATE || query == DELETE => "write",
        other => panic!("unexpected {other}: {query}"),
    }
}

fn layout() -> Value {
    let column = |name: &str, type_name: &str, key: Value| {
        json!({"name": name, "typeSchema": "pg_catalog", "typeName": type_name,
            "typeModifier": -1, "generated": false, "key": key})
    };
    json!({
        "oid": 4242, "database": "app", "schema": "public", "name": "items", "kind": "r",
        "temporary": false, "children": 0, "foreignParts": false,
        "copiedTriggers": false, "cascadeDelete": false,
        "referenceable": ["id"], "uniques": [["id"]], "deferrableUnique": false,
        "cascadeUpdate": [], "isolation": "read committed",
        "columns": [column("id", "int4", json!(1)), column("label", "text", Value::Null)],
        "settings": {"DateStyle": "ISO, MDY", "IntervalStyle": "postgres", "TimeZone": "UTC",
            "bytea_output": "hex", "extra_float_digits": "1", "lc_monetary": "C",
            "search_path": "\"$user\", public"},
    })
}

fn result(rows: Value, affected: u64) -> Value {
    json!({"columns": [], "rows": rows, "affected_rows": affected})
}

/// The answer to a read of rows, `[id, label]` each.
pub(crate) fn read(rows: &[(&str, &str)], ours: bool) -> Value {
    if rows.is_empty() {
        return result(json!([[0, 0, 1, null]]), 0);
    }
    let rows: Vec<Value> = rows
        .iter()
        .map(|(id, label)| json!([rows.len(), "40", ours as u8, json!([id, label]).to_string()]))
        .collect();
    result(json!(rows), 0)
}

pub(crate) const OLD: [(&str, &str); 2] = [("1", "a"), ("2", "b")];
pub(crate) const NEW: [(&str, &str); 2] = [("1", "new"), ("2", "new")];

fn default_answer(step: &str) -> Value {
    match step {
        "layout" => result(json!([[layout().to_string()]]), 0),
        "facts" => result(json!([["r", 0, 0, null, 0]]), 0),
        "before" => read(&OLD, true),
        "after" => read(&NEW, true),
        "insert" => result(json!([["[\"1\"]"], ["[\"2\"]"]]), 0),
        "write" | "plain" | "update back" => result(json!([]), 2),
        _ => result(json!([]), 0),
    }
}

/// A PostgreSQL plugin whose `special` answers replace the usual ones.
/// `Err` is a statement that failed and ended the transaction.
pub(crate) fn plugin<F>(mut special: F) -> (RpcDriver, Steps)
where
    F: FnMut(&'static str, usize) -> Option<Result<Value, String>> + Send + 'static,
{
    let steps = Steps::default();
    let log = steps.clone();
    let mut manifest = test_manifest();
    manifest.id = DRIVER.to_string();
    manifest.capabilities.sql_dialect = Some(SqlDialect::Postgres);
    manifest.capabilities.manual_commit = true;
    manifest.capabilities.write_undo = true;
    let driver = test_driver_with_manifest(manifest, move |rpc| {
        let step = step(&rpc.method, &rpc.params);
        let nth = {
            let mut log = log.lock().unwrap();
            log.push(step);
            log.iter().filter(|seen| **seen == step).count()
        };
        let answer = special(step, nth);
        match step {
            "commit" | "rollback" => answer.unwrap_or(Ok(json!({"in_transaction": false}))),
            "release" => Ok(json!({"released": true})),
            "plain" => answer.unwrap_or_else(|| Ok(default_answer(step))),
            _ => Ok(match answer.unwrap_or_else(|| Ok(default_answer(step))) {
                Ok(result) => json!({"result": result, "in_transaction": true}),
                Err(error) => json!({
                        "error": format!("{error}{ROLLED_BACK}"), "in_transaction": false}),
            }),
        }
    });
    (driver, steps)
}

async fn run(driver: &RpcDriver, sql: &str) -> Result<Written, String> {
    execute(WriteCall {
        driver,
        params: &ConnectionParams::default(),
        sql,
        kind: "write",
        limit: Some(100),
        capture: true,
    })
    .await
}

fn steps(log: &Steps) -> Vec<&'static str> {
    log.lock().unwrap().clone()
}

pub(crate) fn times(log: &Steps, step: &str) -> usize {
    steps(log).iter().filter(|seen| **seen == step).count()
}

fn rows(rows: &[(&str, &str)]) -> Vec<Row> {
    rows.iter()
        .map(|(id, label)| vec![Some(id.to_string()), Some(label.to_string())])
        .collect()
}

#[tokio::test]
async fn an_update_and_its_rows_share_one_transaction() {
    let (driver, log) = plugin(|_, _| None);
    let written = run(&driver, UPDATE).await.unwrap();
    assert_eq!(written.result.affected_rows, 2);
    let captured = written.undo.unwrap();
    assert_eq!(captured.before, rows(&OLD));
    assert_eq!(
        captured.change,
        Change::Update {
            assigned: vec!["label".to_string()],
            after: rows(&NEW),
        }
    );
    assert_eq!(
        steps(&log),
        ["layout", "facts", "before", "write", "after", "commit", "release"]
    );
}

#[tokio::test]
async fn a_delete_proves_that_the_rows_are_gone() {
    let (driver, _) = plugin(|step, _| (step == "after").then(|| Ok(read(&[], true))));
    let captured = run(&driver, DELETE).await.unwrap().undo.unwrap();
    assert_eq!(captured.change, Change::Delete);

    let (driver, log) = plugin(|step, _| (step == "after").then(|| Ok(read(&OLD[..1], false))));
    let written = run(&driver, DELETE).await.unwrap();
    assert_eq!(written.undo.unwrap_err(), NoUndo::MoreRowsChanged);
    assert_eq!(times(&log, "commit"), 1);
}

#[tokio::test]
async fn a_write_that_cannot_be_captured_runs_as_before() {
    let ddl = WriteCallKind("ddl", "DROP TABLE items");
    let insert = WriteCallKind("write", "INSERT INTO items VALUES (1)");
    let system = WriteCallKind("write", "UPDATE items SET label = 'new' WHERE xmax = 0");
    let several = WriteCallKind("write", "DELETE FROM items; DELETE FROM items");
    for (case, capture, reason) in [
        (WriteCallKind("write", UPDATE), false, NoUndo::Disabled),
        (ddl, true, NoUndo::Ddl),
        (insert, true, NoUndo::UnsupportedStatement),
        (several, true, NoUndo::MultipleStatements),
        (system, true, NoUndo::SystemColumn),
    ] {
        let (driver, log) = plugin(|_, _| None);
        let written = execute(WriteCall {
            driver: &driver,
            params: &ConnectionParams::default(),
            sql: case.1,
            kind: case.0,
            limit: Some(100),
            capture,
        })
        .await
        .unwrap();
        assert_eq!(written.undo.unwrap_err(), reason);
        assert_eq!(steps(&log), ["plain"]);
    }

    // No Manual commit, and no `write_undo`, whatever the plugin's id is.
    for (manual_commit, write_undo) in [(false, true), (true, false)] {
        let mut manifest = test_manifest();
        manifest.id = DRIVER.to_string();
        manifest.capabilities.sql_dialect = Some(SqlDialect::Postgres);
        manifest.capabilities.manual_commit = manual_commit;
        manifest.capabilities.write_undo = write_undo;
        let driver = test_driver_with_manifest(manifest, |rpc| {
            assert_eq!(step(&rpc.method, &rpc.params), "plain");
            Ok(default_answer("plain"))
        });
        let written = run(&driver, UPDATE).await.unwrap();
        assert_eq!(written.undo.unwrap_err(), NoUndo::UnsupportedDriver);
    }
}

struct WriteCallKind(&'static str, &'static str);

#[tokio::test]
async fn a_table_that_cannot_be_restored_names_the_reason_and_runs_plainly() {
    fn with(field: &'static str, value: Value) -> Value {
        let mut layout = layout();
        layout[field] = value;
        layout
    }
    let mut no_key = layout();
    no_key["columns"][0]["key"] = Value::Null;
    let mut key_assigned = layout();
    key_assigned["columns"][1]["key"] = json!(2);
    let mut renamed = layout();
    renamed["columns"][1]["name"] = json!("Label");
    let mut lossy = layout();
    lossy["settings"]["extra_float_digits"] = json!("0");
    let mut dates = layout();
    dates["settings"]["DateStyle"] = json!("German, DMY");
    let mut partitioned = with("cascadeDelete", json!(true));
    partitioned["kind"] = json!("p");

    let cases = [
        (UPDATE, with("kind", json!("v")), NoUndo::UnsupportedTable),
        (
            UPDATE,
            with("copiedTriggers", json!(true)),
            NoUndo::Triggers,
        ),
        (
            UPDATE,
            with("temporary", json!(true)),
            NoUndo::UnsupportedTable,
        ),
        (UPDATE, with("children", json!(1)), NoUndo::UnsupportedTable),
        (UPDATE, no_key, NoUndo::NoPrimaryKey),
        (UPDATE, key_assigned, NoUndo::KeyChanged),
        (UPDATE, renamed, NoUndo::UnknownColumn),
        (DELETE, with("cascadeDelete", json!(true)), NoUndo::Cascade),
        (
            DELETE,
            with("deferrableUnique", json!(true)),
            NoUndo::DeferrableUnique,
        ),
        (
            UPDATE,
            with("cascadeUpdate", json!(["label"])),
            NoUndo::Cascade,
        ),
        (UPDATE, partitioned, NoUndo::Cascade),
        (UPDATE, lossy, NoUndo::SessionSettings),
        (UPDATE, dates, NoUndo::SessionSettings),
        (
            UPDATE,
            with("isolation", json!("serializable")),
            NoUndo::SessionSettings,
        ),
    ];
    for (sql, layout, reason) in cases {
        let (driver, log) = plugin(move |step, _| {
            (step == "layout").then(|| Ok(result(json!([[layout.to_string()]]), 0)))
        });
        let written = run(&driver, sql).await.unwrap();
        assert_eq!(written.undo.unwrap_err(), reason);
        assert_eq!(steps(&log), ["layout", "rollback", "release", "plain"]);
    }

    let facts = [
        (json!(["r", 1, 0, null, 0]), NoUndo::Triggers),
        (json!(["r", 0, 1, null, 0]), NoUndo::Rules),
        (json!(["r", 0, 0, null, 1]), NoUndo::RowSecurity),
        (
            json!(["r", 0, 0, "label (citext)", 0]),
            NoUndo::UnsupportedColumnType,
        ),
    ];
    for (row, reason) in facts {
        let (driver, log) =
            plugin(move |step, _| (step == "facts").then(|| Ok(result(json!([row]), 0))));
        let written = run(&driver, UPDATE).await.unwrap();
        assert_eq!(written.undo.unwrap_err(), reason);
        assert_eq!(
            steps(&log),
            ["layout", "facts", "rollback", "release", "plain"]
        );
    }
}

#[tokio::test]
async fn a_capture_that_fails_before_the_write_sends_it_once() {
    for failing in ["layout", "facts", "before"] {
        let (driver, log) =
            plugin(move |step, _| (step == failing).then(|| Err("denied".to_string())));
        let written = run(&driver, UPDATE).await.unwrap();
        assert_eq!(written.undo.unwrap_err(), NoUndo::CaptureFailed);
        assert_eq!(times(&log, "write") + times(&log, "plain"), 1, "{failing}");
        assert_eq!(times(&log, "commit"), 0);
    }
}

#[tokio::test]
async fn too_many_rows_are_not_kept() {
    let (driver, log) =
        plugin(|step, _| (step == "before").then(|| Ok(result(json!([[10_001, 9, 1, null]]), 0))));
    let written = run(&driver, UPDATE).await.unwrap();
    assert_eq!(written.undo.unwrap_err(), NoUndo::TooLarge);
    assert_eq!(times(&log, "plain"), 1);

    // Known only after the write: it is committed all the same.
    let (driver, log) = plugin(|step, _| {
        (step == "after").then(|| Ok(result(json!([[2, 5_000_001, 1, null]]), 0)))
    });
    let written = run(&driver, UPDATE).await.unwrap();
    assert_eq!(written.undo.unwrap_err(), NoUndo::TooLarge);
    assert_eq!((times(&log, "commit"), times(&log, "plain")), (1, 0));
}

#[tokio::test]
async fn a_cut_short_answer_is_not_taken_for_fewer_rows() {
    let (driver, _) = plugin(|step, _| {
        (step == "before").then(|| Ok(result(json!([[2, 9, 1, "[\"1\",\"a\"]"]]), 0)))
    });
    let written = run(&driver, UPDATE).await.unwrap();
    assert_eq!(written.undo.unwrap_err(), NoUndo::CaptureFailed);
}

#[tokio::test]
async fn a_failed_write_keeps_its_own_error_and_is_not_sent_again() {
    let (driver, log) =
        plugin(|step, _| (step == "write").then(|| Err("ERROR: duplicate key".to_string())));
    let error = run(&driver, UPDATE).await.unwrap_err();
    assert_eq!(error, "ERROR: duplicate key");
    assert_eq!((times(&log, "write"), times(&log, "plain")), (1, 0));
    assert_eq!(times(&log, "commit"), 0);
}

#[tokio::test]
async fn a_commit_without_a_clear_answer_offers_no_undo_and_no_second_try() {
    let (driver, log) =
        plugin(|step, _| (step == "commit").then(|| Err("connection lost".to_string())));
    let error = run(&driver, UPDATE).await.unwrap_err();
    assert!(error.contains("connection lost"), "{error}");
    assert_eq!((times(&log, "write"), times(&log, "plain")), (1, 0));
}

#[tokio::test]
async fn rows_beyond_the_saved_ones_are_committed_without_undo() {
    let (driver, log) = plugin(|step, _| (step == "write").then(|| Ok(result(json!([]), 3))));
    let written = run(&driver, UPDATE).await.unwrap();
    assert_eq!(written.result.affected_rows, 3);
    assert_eq!(written.undo.unwrap_err(), NoUndo::MoreRowsChanged);
    assert_eq!((times(&log, "commit"), times(&log, "plain")), (1, 0));

    // As many rows, but not the same ones.
    let (driver, _) = plugin(|step, _| (step == "after").then(|| Ok(read(&NEW, false))));
    let written = run(&driver, UPDATE).await.unwrap();
    assert_eq!(written.undo.unwrap_err(), NoUndo::MoreRowsChanged);
}

#[tokio::test]
async fn a_write_that_missed_locked_rows_starts_over_without_a_capture() {
    let (driver, log) = plugin(|step, _| (step == "write").then(|| Ok(result(json!([]), 1))));
    let written = run(&driver, UPDATE).await.unwrap();
    assert_eq!(written.result.affected_rows, 2);
    assert_eq!(written.undo.unwrap_err(), NoUndo::CaptureFailed);
    assert_eq!(steps(&log)[3..], ["write", "rollback", "release", "plain"]);

    let (driver, log) = plugin(|step, _| match step {
        "write" => Some(Ok(result(json!([]), 1))),
        "rollback" => Some(Err("no answer".to_string())),
        _ => None,
    });
    assert!(run(&driver, UPDATE).await.is_err());
    assert_eq!(times(&log, "plain"), 0);
}

#[tokio::test]
async fn a_write_without_rows_has_nothing_to_undo() {
    let (driver, _) = plugin(|step, _| match step {
        "before" => Some(Ok(read(&[], true))),
        "write" => Some(Ok(result(json!([]), 0))),
        _ => None,
    });
    let written = run(&driver, UPDATE).await.unwrap();
    assert_eq!(written.undo.unwrap_err(), NoUndo::NoRows);
}

#[tokio::test]
async fn a_failed_read_after_the_write_repeats_it_only_after_a_confirmed_rollback() {
    let (driver, log) = plugin(|step, _| (step == "after").then(|| Err("oops".to_string())));
    let written = run(&driver, UPDATE).await.unwrap();
    assert_eq!(written.undo.unwrap_err(), NoUndo::CaptureFailed);
    let steps = steps(&log);
    let rollback = steps.iter().position(|s| *s == "rollback").unwrap();
    let plain = steps.iter().position(|s| *s == "plain").unwrap();
    assert!(rollback < plain);
    assert_eq!(times(&log, "commit"), 0);

    let (driver, log) = plugin(|step, _| match step {
        "after" => Some(Err("oops".to_string())),
        "rollback" => Some(Err("no answer".to_string())),
        _ => None,
    });
    let error = run(&driver, UPDATE).await.unwrap_err();
    assert!(error.contains("not committed"), "{error}");
    assert_eq!(times(&log, "plain"), 0);
}

pub(crate) async fn captured(sql: &str) -> Captured {
    let deleted = sql == DELETE;
    let (driver, _) =
        plugin(move |step, _| (deleted && step == "after").then(|| Ok(read(&[], true))));
    *run(&driver, sql).await.unwrap().undo.unwrap()
}

async fn undo(driver: &RpcDriver, captured: &Captured) -> Result<UndoOutcome, UndoError> {
    restore(driver, &ConnectionParams::default(), captured).await
}

#[tokio::test]
async fn an_update_is_undone_after_its_rows_were_locked_and_compared() {
    let captured = captured(UPDATE).await;
    let (driver, log) = plugin(|step, nth| {
        (step == "after").then(|| {
            Ok(if nth == 1 {
                read(&NEW, false)
            } else {
                read(&OLD, true)
            })
        })
    });
    let outcome = undo(&driver, &captured).await.unwrap();
    assert_eq!(outcome, UndoOutcome::Undone { rows: 2 });
    assert_eq!(
        steps(&log),
        [
            "settings",
            "layout",
            "facts",
            "after",
            "update back",
            "after",
            "constraints",
            "commit",
            "release"
        ]
    );
}

#[tokio::test]
async fn changed_and_missing_rows_stop_the_whole_undo() {
    let captured = captured(UPDATE).await;
    let (driver, log) =
        plugin(|step, _| (step == "after").then(|| Ok(read(&[("1", "edited")], false))));
    assert_eq!(
        undo(&driver, &captured).await.unwrap(),
        UndoOutcome::Conflict {
            keys: vec!["id = 1".to_string(), "id = 2".to_string()],
            total: 2
        }
    );
    assert_eq!((times(&log, "update back"), times(&log, "commit")), (0, 0));
}

#[tokio::test]
async fn a_deleted_row_that_exists_again_is_named() {
    let captured = captured(DELETE).await;
    let (driver, log) =
        plugin(|step, _| (step == "insert").then(|| Ok(result(json!([["[\"1\"]"]]), 0))));
    assert_eq!(
        undo(&driver, &captured).await.unwrap(),
        UndoOutcome::Conflict {
            keys: vec!["id = 2".to_string()],
            total: 1
        }
    );
    assert_eq!((times(&log, "rollback"), times(&log, "commit")), (1, 0));
}

#[tokio::test]
async fn an_undo_checks_the_table_again() {
    let captured = captured(UPDATE).await;
    let mut widened = layout();
    widened["columns"][1]["typeName"] = json!("varchar");
    let mut dropped = layout();
    dropped["kind"] = json!("v");
    for changed in [widened, dropped] {
        let (driver, log) = plugin(move |step, _| {
            (step == "layout").then(|| Ok(result(json!([[changed.to_string()]]), 0)))
        });
        assert_eq!(
            undo(&driver, &captured).await.unwrap(),
            UndoOutcome::Refused {
                reason: NoUndo::TableChanged
            }
        );
        assert_eq!(times(&log, "commit"), 0);
    }
    let (driver, _) =
        plugin(|step, _| (step == "facts").then(|| Ok(result(json!([["r", 1, 0, null, 0]]), 0))));
    assert_eq!(
        undo(&driver, &captured).await.unwrap(),
        UndoOutcome::Refused {
            reason: NoUndo::Triggers
        }
    );
}

#[tokio::test]
async fn values_that_come_back_different_are_not_committed() {
    let captured = captured(UPDATE).await;
    let (driver, log) = plugin(|step, _| (step == "after").then(|| Ok(read(&NEW, true))));
    let error = undo(&driver, &captured).await.unwrap_err();
    assert!(!error.uncertain);
    assert_eq!(times(&log, "commit"), 0);
}

#[tokio::test]
async fn only_a_commit_without_an_answer_leaves_an_undo_uncertain() {
    let captured = captured(DELETE).await;
    let failing = |failing: &'static str| {
        plugin(move |step, _| match step {
            "after" => Some(Ok(read(&OLD, true))),
            step if step == failing => Some(Err("lost".to_string())),
            _ => None,
        })
        .0
    };
    let error = undo(&failing("insert"), &captured).await.unwrap_err();
    assert_eq!((error.message.as_str(), error.uncertain), ("lost", false));
    let error = undo(&failing("commit"), &captured).await.unwrap_err();
    assert!(error.uncertain);
}

#[tokio::test]
async fn an_undo_the_database_refused_to_commit_is_not_uncertain() {
    let captured = captured(DELETE).await;
    let (driver, _) = plugin(|step, _| match step {
        "after" => Some(Ok(read(&OLD, true))),
        "commit" => Some(Err("ERROR: could not serialize access".to_string())),
        _ => None,
    });
    let error = undo(&driver, &captured).await.unwrap_err();
    assert_eq!(
        (error.message.as_str(), error.uncertain),
        ("ERROR: could not serialize access", false)
    );
}

#[test]
fn literals_survive_both_string_settings() {
    assert_eq!(sql::literal("it's"), "'it''s'");
    assert_eq!(sql::literal(r"a\'b"), r"E'a\\''b'");
    // The table name the capture looks up inside its write transaction.
    let query = crate::application::dml_preview::render::target_facts_query(r"a\'b", &[]);
    assert!(query.contains(r"to_regclass(E'a\\''b')"), "{query}");
}

#[tokio::test]
async fn the_write_does_not_run_while_the_capture_may_still_hold_its_locks() {
    let mut layout = layout();
    layout["kind"] = json!("v");
    let (driver, log) = plugin(move |step, _| match step {
        "layout" => Some(Ok(result(json!([[layout.to_string()]]), 0))),
        "rollback" => Some(Err("no answer".to_string())),
        _ => None,
    });
    let error = run(&driver, UPDATE).await.unwrap_err();
    assert!(error.contains("did not run"), "{error}");
    assert_eq!(times(&log, "plain"), 0);
}

#[tokio::test]
async fn an_unconfirmed_commit_warns_that_the_write_may_have_happened() {
    let (driver, log) = plugin(|step, _| (step == "commit").then(|| Err("no answer".to_string())));
    let error = run(&driver, UPDATE).await.unwrap_err();
    assert!(error.contains("may already be committed"), "{error}");
    assert!(error.contains("no answer"), "{error}");
    assert_eq!(times(&log, "plain"), 0);
}

#[tokio::test]
async fn a_commit_that_the_database_refused_keeps_its_message() {
    let (driver, _) =
        plugin(|step, _| (step == "commit").then(|| Err("ERROR: duplicate key value".to_string())));
    let error = run(&driver, UPDATE).await.unwrap_err();
    assert_eq!(error, "ERROR: duplicate key value");
}
