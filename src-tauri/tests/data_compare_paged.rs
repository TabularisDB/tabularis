//! A plugin without `table_copy`, read a page at a time: SQLite under another
//! name. It has a process of its own: drivers are registered for the whole
//! process, and unit tests check which ones there are.

mod data_compare_support;

use data_compare_support::paged::{Asked, PagedDriver};
use data_compare_support::*;
use serde_json::json;
use tabularis_lib::data_compare::model::ScriptSupport;
use tabularis_lib::drivers::driver_trait::SqlDialect;
use tabularis_lib::drivers::registry::register_driver;
use tabularis_lib::drivers::sqlite::SqliteDriver;
use tabularis_lib::models::{ConnectionParams, DatabaseSelection};

const ID: &str = "compare_paged_double";

const ROWS: &str = "CREATE TABLE big (id INTEGER PRIMARY KEY, v TEXT, n DECIMAL(10,2), b BLOB);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2500)
    INSERT INTO big SELECT i, 'row ' || i, i / 4.0, zeroblob(i % 3) FROM n;
    UPDATE big SET b = zeroblob(20000) WHERE id = 1000;";

#[tokio::test]
async fn a_driver_without_table_copy_is_read_in_pages() {
    let asked = Asked::default();
    register_driver(SqliteDriver::new()).await;
    let paged = PagedDriver::new(ID, SqliteDriver::new(), asked.clone());
    let meanwhile = paged.meanwhile();
    register_driver(paged).await;
    let harness = Harness::new(Vec::new(), |_| {});
    // Each file twice: read by the app, and through the double.
    let mut connections = Vec::new();
    for name in ["left", "right"] {
        let file = harness.dir.path().join(name);
        std::fs::File::create(&file).unwrap();
        let params = sqlite_params(file);
        sqlite_execute(&params, ROWS).await;
        let paged = ConnectionParams {
            driver: ID.to_string(),
            ..params.clone()
        };
        connections.push(saved(name, params));
        connections.push(saved(&format!("paged-{name}"), paged));
    }
    harness.save(connections);
    let big = |connection: &str| Side::new(connection, "big");
    let all = json!({});

    // A copy is a copy, whichever way its sides are read.
    for (source, target, partial) in [
        ("left", "right", false),
        ("paged-left", "right", true),
        ("paged-left", "paged-right", true),
    ] {
        let what = format!("{source} and {target}");
        let (result, reference) = harness.compare(&big(source), &big(target), &all).await;
        harness.assert_identical(&what, &result, &reference);
        let codes: Vec<&str> = result.warnings.iter().map(|w| w.code).collect();
        assert_eq!(
            codes.contains(&"partialValues"),
            partial,
            "{what}: {codes:?}"
        );
    }
    let mut pages: Vec<u32> = Vec::new();
    for (sql, page) in asked.lock().unwrap().iter() {
        assert!(sql.trim_end().ends_with("ORDER BY \"id\""), "{sql}");
        pages.push(*page);
    }
    pages.sort_unstable();
    assert_eq!(pages, [1, 1, 1, 2, 2, 2, 3, 3, 3]);

    // The source has the part of row 1000 only, so nothing can be written
    // for it, while the rest is.
    let right = sqlite_params(harness.dir.path().join("right"));
    sqlite_execute(
        &right,
        "UPDATE big SET b = x'01' WHERE id IN (999, 1000); DELETE FROM big WHERE id = 2500;
         UPDATE big SET v = '' WHERE id = 1;",
    )
    .await;
    let (source, target) = (big("paged-left"), big("right"));
    let (result, reference) = harness.compare(&source, &target, &all).await;
    assert_eq!(differences(result.counts), (1, 3, 0));
    let script = harness.script(&reference).await;
    assert_eq!((script.inserts, script.updates, script.left_out), (1, 2, 1));
    sqlite_execute(&right, &script.sql).await;
    let (again, _) = harness.compare(&source, &target, &all).await;
    assert_eq!(differences(again.counts), (0, 1, 0));

    // Read whole, it can be written, and is then found to be the same.
    let (source, target) = (big("left"), big("paged-right"));
    let (_, reference) = harness.compare(&source, &target, &all).await;
    let script = harness.script(&reference).await;
    assert_eq!(script.left_out, 0);
    sqlite_execute(&right, &script.sql).await;
    let (again, reference) = harness.compare(&source, &target, &all).await;
    harness.assert_identical("after the script", &again, &reference);

    // Without row 5 the first page would end at row 1001, so no page has it:
    // it isn't missing, and deleting it would lose a row of the source.
    let deleted = "DELETE FROM big WHERE id = 5".to_string();
    *meanwhile.lock().unwrap() = Some(deleted);
    let (source, target) = (big("paged-left"), big("right"));
    let (result, _) = harness.compare(&source, &target, &all).await;
    assert_eq!(result.counts.source_rows, 2499);
    assert_eq!(differences(result.counts), (0, 0, 0));
    assert_eq!(result.counts.skipped, 1);
    // The next comparison sees what was deleted.
    let (again, _) = harness.compare(&source, &target, &all).await;
    assert_eq!(differences(again.counts), (0, 0, 1));
    assert_eq!(again.counts.skipped, 0);

    // Nobody knows what goes with a deleted row, or refers to a changed key.
    let mut unknown = PagedDriver::new(ID, SqliteDriver::new(), asked.clone());
    unknown.no_foreign_keys = true;
    register_driver(unknown).await;
    let fill = |name: &str, rows: &str| {
        let params = sqlite_params(harness.dir.path().join(name));
        let table = "CREATE TABLE codes (id INTEGER PRIMARY KEY, code TEXT, n INTEGER)";
        let sql = format!("{table}; INSERT INTO codes VALUES {rows}");
        async move { sqlite_execute(&params, &sql).await }
    };
    fill("left", "(1, 'a', 1), (2, 'b', 2)").await;
    fill("right", "(9, 'a', 1), (2, 'b', 0), (3, 'c', 3)").await;
    let codes = |connection: &str| Side::new(connection, "codes");
    let by_code = json!({"keyColumns": ["code"]});
    let (source, target) = (codes("left"), codes("paged-right"));
    let (result, reference) = harness.compare(&source, &target, &by_code).await;
    assert_eq!(differences(result.counts), (0, 2, 1));
    let warnings = result.warnings.iter();
    let warnings: Vec<_> = warnings.map(|w| (w.code, w.column.as_deref())).collect();
    assert_eq!(
        warnings,
        [
            ("deletesUnknown", None),
            ("updatesLeftOut", Some("id")),
            ("updatesUnknown", None)
        ]
    );
    let script = harness.script(&reference).await;
    assert_eq!((script.deletes, script.updates, script.left_out), (0, 1, 2));

    // With none selected a plugin reads the default one of the connection. The
    // result names it, since the default can be another one later.
    let file = |name: &str| harness.dir.path().join(name).to_string_lossy().into_owned();
    let default = |default_database| ConnectionParams {
        driver: ID.to_string(),
        database: DatabaseSelection::Single(String::new()),
        default_database,
        ..Default::default()
    };
    harness.save(vec![
        saved("left", sqlite_params(harness.dir.path().join("left"))),
        saved("default", default(Some(file("right")))),
    ]);
    let (source, target) = (codes("left"), codes("default"));
    let (result, reference) = harness.compare(&source, &target, &by_code).await;
    assert_eq!(result.counts.target_rows, 3);
    assert_eq!(reference.target_database, Some(file("right")));

    // A function in a filter could write where the driver has no protected
    // read. The user is told once, and only when there is a filter.
    let (source, target) = (codes("default"), codes("default").database(&file("left")));
    let filters = json!({"sourceFilter": "id > 0", "targetFilter": "id > 0"});
    let plan = harness.plan(&source, &target, &filters).await;
    assert!(plan.warnings.is_empty(), "{:?}", plan.warnings);
    let unprotected = PagedDriver::new(ID, SqliteDriver::new(), asked.clone()).unprotected();
    register_driver(unprotected).await;
    let plan = harness.plan(&source, &target, &json!({})).await;
    assert!(plan.warnings.is_empty(), "{:?}", plan.warnings);
    let plan = harness.plan(&source, &target, &filters).await;
    let warnings: Vec<_> = plan.warnings.iter().map(|w| w.code).collect();
    assert_eq!(warnings, ["filterCanWrite"]);
}

#[tokio::test]
async fn a_target_without_a_script_can_still_be_compared() {
    register_driver(SqliteDriver::new()).await;
    let double = |id: &str| PagedDriver::new(id, SqliteDriver::new(), Asked::default());
    let generic = double("compare_generic_double")
        .declaring(|capabilities| capabilities.sql_dialect = Some(SqlDialect::Generic));
    let readonly = double("compare_readonly_double").declaring(|capabilities| {
        capabilities.sql_dialect = Some(SqlDialect::Generic);
        capabilities.readonly = true;
    });
    register_driver(generic).await;
    register_driver(readonly).await;

    let harness = Harness::new(Vec::new(), |_| {});
    let file = |name: &str| sqlite_params(harness.dir.path().join(name));
    let table = "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)";
    for (name, rows) in [
        ("left", "(1, 'a'), (2, 'b')"),
        ("right", "(1, 'x'), (3, 'c')"),
    ] {
        std::fs::File::create(harness.dir.path().join(name)).unwrap();
        sqlite_execute(
            &file(name),
            &format!("{table}; INSERT INTO t VALUES {rows}"),
        )
        .await;
    }
    let target = |driver: &str| ConnectionParams {
        driver: driver.to_string(),
        ..file("right")
    };
    harness.save(vec![
        saved("left", file("left")),
        saved("generic", target("compare_generic_double")),
        saved("readonly", target("compare_readonly_double")),
    ]);

    let (left, all) = (Side::new("left", "t"), json!({}));
    // A driver that can't write says so first: another dialect wouldn't help.
    let plan = harness.plan(&left, &Side::new("readonly", "t"), &all).await;
    assert_eq!(plan.script, ScriptSupport::ReadOnlyDriver);
    assert!(plan.issues.is_empty());

    let (result, reference) = harness
        .compare(&left, &Side::new("generic", "t"), &all)
        .await;
    assert_eq!(result.script, ScriptSupport::UnsupportedDialect);
    assert_eq!(differences(result.counts), (1, 1, 1));
    let refused = harness.try_script(&reference).await.err();
    let reason = "No script can be written for this target";
    assert_eq!(refused.as_deref(), Some(reason));
}
