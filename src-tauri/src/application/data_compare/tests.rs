//! Comparisons of real SQLite files, from the request to the script.

use super::store::{CompareStore, StoredCompare};
use super::*;
use crate::data_compare::engine::DiffRow;
use crate::data_compare::value::Cell;
use crate::models::{ConnectionsFile, SavedConnection};
use crate::pool_manager::get_sqlite_pool;
use crate::runtime::events::RuntimeEvents;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Mutex;

struct NoSecrets;

impl crate::runtime::secrets::RuntimeSecrets for NoSecrets {
    fn get(&self, _account: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    fn set(&self, _account: &str, _secret: &str) -> Result<(), String> {
        Ok(())
    }

    fn delete(&self, _account: &str) -> Result<(), String> {
        Ok(())
    }
}

fn params(dir: &Path, name: &str) -> ConnectionParams {
    ConnectionParams {
        driver: "sqlite".into(),
        database: DatabaseSelection::Single(dir.join(name).to_string_lossy().into()),
        ..Default::default()
    }
}

struct Fixture {
    dir: tempfile::TempDir,
    runtime: RuntimeContext,
    store: Arc<CompareStore>,
    ids: Mutex<u32>,
}

impl Fixture {
    /// Two SQLite files, `left` and `right`, with one script run on each.
    async fn new(left: &str, right: &str) -> Self {
        Self::with(
            left,
            right,
            Arc::new(crate::runtime::events::NoopRuntimeEvents),
            false,
        )
        .await
    }

    async fn with(
        left: &str,
        right: &str,
        events: Arc<dyn RuntimeEvents>,
        read_only_target: bool,
    ) -> Self {
        crate::drivers::registry::register_driver(crate::drivers::sqlite::SqliteDriver::new())
            .await;
        let dir = tempfile::tempdir().expect("a temp dir");
        let runtime = RuntimeContext::new(
            Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
                dir.path().to_path_buf(),
                dir.path().to_path_buf(),
            )),
            events,
            Arc::new(NoSecrets),
        );
        let saved = |id: &str, read_only: bool| SavedConnection {
            managed_by: None,
            id: id.to_string(),
            name: id.to_string(),
            params: ConnectionParams {
                read_only,
                ..params(dir.path(), id)
            },
            plugin_secret_keys: Vec::new(),
            group_id: None,
            sort_order: None,
            detect_json_in_text_columns: None,
            appearance: None,
            tag_ids: None,
            environment: None,
            managed: false,
        };
        let connections = vec![saved("left", false), saved("right", read_only_target)];
        for (name, sql) in [("left", left), ("right", right)] {
            std::fs::File::create(dir.path().join(name)).expect("an empty file");
            let pool = get_sqlite_pool(&params(dir.path(), name))
                .await
                .expect("a pool");
            sqlx::raw_sql(sql)
                .execute(&pool)
                .await
                .expect("fixture SQL");
        }
        crate::persistence::save_connections_file(
            &runtime.paths.connections_file(),
            &ConnectionsFile {
                connections,
                ..Default::default()
            },
        )
        .expect("saved connections");
        Self {
            dir,
            runtime,
            store: Arc::new(CompareStore::default()),
            ids: Mutex::new(0),
        }
    }

    async fn execute(&self, name: &str, sql: &str) {
        let pool = get_sqlite_pool(&params(self.dir.path(), name))
            .await
            .expect("a pool");
        sqlx::raw_sql(sql)
            .execute(&pool)
            .await
            .expect("the SQL runs");
    }

    fn request(&self, table: &str, extra: Value) -> DataCompareRequest {
        let mut ids = self.ids.lock().expect("the ids");
        *ids += 1;
        let mut request = json!({
            "sourceConnectionId": "left",
            "sourceTable": table,
            "targetConnectionId": "right",
            "targetTable": table,
            "compareId": format!("compare-{ids}"),
        });
        for (key, value) in extra.as_object().expect("an object") {
            request[key] = value.clone();
        }
        serde_json::from_value(request).expect("a request")
    }

    async fn compare(&self, table: &str, extra: Value) -> (DataCompareResult, CompareRef) {
        let request = self.request(table, extra);
        let result = run(&self.runtime, &self.store, None, request)
            .await
            .expect("the comparison ends");
        let reference = result.reference.clone();
        (result, reference)
    }

    async fn error(&self, table: &str, extra: Value) -> String {
        run(&self.runtime, &self.store, None, self.request(table, extra))
            .await
            .expect_err("the comparison is refused")
    }

    async fn plan(&self, table: &str, extra: Value) -> DataComparePlan {
        plan(&self.runtime, None, self.request(table, extra))
            .await
            .expect("a plan")
    }

    async fn script(&self, compare: &CompareRef) -> CompareScript {
        script(&self.store, None, script_request(compare, None))
            .await
            .expect("a script")
    }

    /// Runs the script for every difference and compares again.
    async fn sync(&self, table: &str, extra: Value) -> CompareCounts {
        let (_, reference) = self.compare(table, extra.clone()).await;
        let script = self.script(&reference).await;
        assert_eq!(script.left_out, 0);
        self.execute("right", &script.sql).await;
        self.compare(table, extra).await.0.counts
    }
}

fn script_request(compare: &CompareRef, max_bytes: Option<usize>) -> CompareScriptRequest {
    serde_json::from_value(json!({
        "compare": compare,
        "selection": {
            "insert": {"all": true},
            "update": {"all": true},
            "delete": {"all": true},
        },
        "transaction": true,
        "maxBytes": max_bytes,
    }))
    .expect("a request")
}

fn page(fixture: &Fixture, compare: &CompareRef, kinds: &[DiffKind]) -> CompareRowsPage {
    let request = CompareRowsRequest {
        compare: compare.clone(),
        kinds: kinds.to_vec(),
        offset: 0,
        limit: 100,
    };
    rows(&fixture.store, None, &request).expect("a page")
}

fn differences(counts: CompareCounts) -> (u64, u64, u64) {
    (counts.insert, counts.update, counts.delete)
}

const PEOPLE: &str = "CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT, age INTEGER);";

#[tokio::test]
async fn finds_the_differences_and_a_script_that_removes_them() {
    let left = format!(
        "{PEOPLE} INSERT INTO people VALUES (1,'ada',36),(2,'bob',40),(3,'it''s \\ ;',NULL),(9223372036854775807,'max',1);"
    );
    let right = format!(
        "{PEOPLE} INSERT INTO people VALUES (1,'ada',36),(2,'bob',41),(7,'old',9),(9223372036854775806,'max',1);"
    );
    let fixture = Fixture::new(&left, &right).await;
    let (result, reference) = fixture.compare("people", json!({})).await;
    assert_eq!(result.status, CompareStatus::Completed);
    assert_eq!(result.script, ScriptSupport::Available);
    assert_eq!(result.kept, 5);
    assert_eq!(result.changed, [0, 0, 1]);
    assert_eq!(differences(result.counts), (2, 1, 2));
    assert_eq!(result.counts.identical, 1);

    let all = page(
        &fixture,
        &reference,
        &[DiffKind::Insert, DiffKind::Update, DiffKind::Delete],
    );
    let ids: Vec<&str> = all
        .rows
        .iter()
        .filter_map(|row| row.source.as_ref().or(row.target.as_ref()))
        .filter_map(|cells| cells[0].as_ref())
        .map(|value| value.text.as_str())
        .collect();
    assert_eq!(
        ids,
        ["2", "3", "7", "9223372036854775806", "9223372036854775807"]
    );
    let updates = page(&fixture, &reference, &[DiffKind::Update]);
    assert_eq!(
        (updates.total, updates.rows[0].changed.as_slice()),
        (1, [2].as_slice())
    );

    let counts = fixture.sync("people", json!({})).await;
    assert_eq!(differences(counts), (0, 0, 0));
    assert_eq!(counts.identical, 4);
}

#[tokio::test]
async fn every_sqlite_storage_class_survives_the_round_trip() {
    let table = "CREATE TABLE v (id INTEGER PRIMARY KEY, x);";
    let left = format!(
        "{table} INSERT INTO v VALUES (1, 1), (2, 1.0), (3, '1'), (4, X'31'), (5, NULL), \
         (6, ''), (7, 9e999), (8, -9e999), (9, 0.1), (10, 9007199254740993), (11, 'a' || char(0) || 'b' || char(13, 10) || '\\r'), \
         (12, CAST(X'FF' AS TEXT)), (13, X''), (14, 'O''Brien'), (15, 1e-320), (16, 'é漢字🎉');"
    );
    // The same values in another storage class: every row but the first differs.
    let right = format!(
        "{table} INSERT INTO v VALUES (1, 1), (2, 1), (3, 1), (4, '1'), (5, ''), (6, NULL), (7, 0), \
         (8, 0), (9, '0.1'), (10, 9007199254740992), (11, 'a'), (12, '?'), (13, NULL), (14, 'OBrien'), \
         (15, 0), (16, 'e');"
    );
    let fixture = Fixture::new(&left, &right).await;
    let (result, _) = fixture.compare("v", json!({})).await;
    // 1.0 and 1 are the same number.
    assert_eq!((result.counts.identical, result.counts.update), (2, 14));
    let counts = fixture.sync("v", json!({})).await;
    assert_eq!((counts.identical, counts.update), (16, 0));
}

#[tokio::test]
async fn keys_that_look_like_numbers_stay_text() {
    let table = "CREATE TABLE codes (code TEXT PRIMARY KEY, n INTEGER);";
    let fixture = Fixture::new(
        &format!("{table} INSERT INTO codes VALUES ('007', 1), ('7', 2);"),
        &format!("{table} INSERT INTO codes VALUES ('007', 9), ('7', 2), ('07', 3);"),
    )
    .await;
    let (result, reference) = fixture.compare("codes", json!({})).await;
    assert_eq!(differences(result.counts), (0, 1, 1));
    let script = fixture.script(&reference).await;
    assert!(
        script.sql.contains("WHERE \"code\" = '007';"),
        "{}",
        script.sql
    );
    assert_eq!(
        differences(fixture.sync("codes", json!({})).await),
        (0, 0, 0)
    );
}

#[tokio::test]
async fn a_table_without_a_primary_key_needs_a_chosen_one() {
    let table = "CREATE TABLE t (a TEXT, b TEXT, n INTEGER, r REAL);";
    let fixture = Fixture::new(
        &format!("{table} INSERT INTO t VALUES ('x','1',1,1),('x','2',2,1),(NULL,'3',3,1),('y','1',4,1),('y','1',5,1);"),
        &format!("{table} INSERT INTO t VALUES ('x','1',1,1),('X','2',2,1),('y','1',4,1);"),
    )
    .await;
    let plan = fixture.plan("t", json!({})).await;
    assert_eq!(plan.issues, [CompareIssue::new("noKey", None)]);
    assert!(!plan.columns.iter().any(|column| column.is_key));
    assert!(fixture
        .error("t", json!({}))
        .await
        .contains("Choose the columns"));
    let unsuitable = fixture.plan("t", json!({"keyColumns": ["r"]})).await;
    assert_eq!(
        unsuitable.issues[0],
        CompareIssue::new("unsuitableKey", Some("r"))
    );
    let missing = fixture.plan("t", json!({"keyColumns": ["zz"]})).await;
    assert_eq!(
        missing.issues[0],
        CompareIssue::new("keyColumnMissing", Some("zz"))
    );

    let (result, _) = fixture
        .compare("t", json!({"keyColumns": ["a", "b"]}))
        .await;
    let counts = result.counts;
    assert_eq!((counts.null_keys, counts.duplicate_keys), (1, 1));
    assert_eq!(
        result.duplicate_sample,
        Some(vec!["y".to_string(), "1".to_string()])
    );
    assert_eq!(differences(counts), (1, 0, 1));
    let folded = json!({"keyColumns": ["a", "b"], "options": {"ignoreCase": true}});
    assert_eq!(fixture.compare("t", folded).await.0.counts.identical, 2);
}

#[tokio::test]
async fn columns_are_paired_by_name() {
    let fixture = Fixture::new(
        "CREATE TABLE t (id INTEGER PRIMARY KEY, Name TEXT, extra TEXT, total INTEGER, \
         twice INTEGER GENERATED ALWAYS AS (total * 2)); INSERT INTO t (id, Name, total) VALUES (1, 'a', 5);",
        "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, total INTEGER, twice INTEGER, \
         owner TEXT NOT NULL); INSERT INTO t VALUES (1, 'b', 5, 0, 'me');",
    )
    .await;
    let plan = fixture
        .plan("t", json!({"ignoredColumns": ["total"]}))
        .await;
    let names: Vec<(&str, &str)> = plan
        .columns
        .iter()
        .map(|column| (column.source_name.as_str(), column.target_name.as_str()))
        .collect();
    assert_eq!(names, [("id", "id"), ("Name", "name"), ("total", "total")]);
    assert_eq!(plan.source_only, ["extra"]);
    assert_eq!(plan.target_only, ["owner"]);
    assert_eq!(plan.generated, ["twice"]);
    let keys: Vec<bool> = plan.columns.iter().map(|column| column.is_key).collect();
    assert_eq!(keys, [true, false, false]);
    assert_eq!(
        plan.warnings,
        [CompareIssue::new("requiredColumnMissing", Some("owner"))]
    );
    assert!(plan.columns[2].ignored);
    let (_, reference) = fixture.compare("t", json!({})).await;
    let sql = fixture.script(&reference).await.sql;
    assert!(
        sql.contains("SET \"name\" = 'a' WHERE \"id\" = 1;"),
        "{sql}"
    );
}

#[tokio::test]
async fn ignored_columns_are_still_written_in_new_rows() {
    let table = "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, seen TEXT);";
    let fixture = Fixture::new(
        &format!("{table} INSERT INTO t VALUES (1,'a','monday'),(2,'new','monday');"),
        &format!("{table} INSERT INTO t VALUES (1,'a','friday');"),
    )
    .await;
    let extra = json!({"ignoredColumns": ["seen"]});
    let (result, reference) = fixture.compare("t", extra).await;
    assert_eq!(differences(result.counts), (1, 0, 0));
    let sql = fixture.script(&reference).await.sql;
    assert!(sql.contains("(2, 'new', 'monday');"), "{sql}");
}

#[tokio::test]
async fn filters_limit_both_sides_without_false_differences() {
    let table = "CREATE TABLE t (id INTEGER PRIMARY KEY, state TEXT);";
    let fixture = Fixture::new(
        &format!("{table} INSERT INTO t VALUES (1,'open'),(2,'open'),(3,'closed'),(4,'open');"),
        &format!("{table} INSERT INTO t VALUES (1,'open'),(2,'closed'),(3,'open'),(5,'open');"),
    )
    .await;
    let extra =
        json!({"sourceFilter": "WHERE state = 'open'", "targetFilter": "state = 'open' -- x"});
    let (result, reference) = fixture.compare("t", extra).await;
    // 2 and 3 exist on both sides, outside one of the filters: inserting 2
    // would fail, and deleting 3 would lose a row the source has.
    assert_eq!(result.counts.outside_filter, 2);
    assert_eq!(differences(result.counts), (1, 0, 1));
    let script = fixture.script(&reference).await;
    assert!(
        script
            .sql
            .contains("DELETE FROM \"main\".\"t\" WHERE \"id\" = 5;")
            || script.sql.contains("DELETE FROM \"t\" WHERE \"id\" = 5;"),
        "{}",
        script.sql
    );
    fixture.execute("right", &script.sql).await;
    for filter in ["1; DROP TABLE t", "1) OR (1", "nope = 1"] {
        let error = fixture.error("t", json!({"sourceFilter": filter})).await;
        assert!(!error.is_empty(), "{filter}");
    }
    assert_eq!(
        fixture.compare("t", json!({})).await.0.counts.source_rows,
        4
    );
}

/// A filter hides rows, and the script finds its rows by the key alone.
#[tokio::test]
async fn a_row_the_target_filter_hides_is_never_changed() {
    let table = "CREATE TABLE t (id INTEGER PRIMARY KEY, email TEXT, active INTEGER, name TEXT);";
    let fixture = Fixture::new(
        &format!("{table} INSERT INTO t VALUES (1,'x',1,'new'),(5,'z',1,'same'),(8,'v',1,'new');"),
        &format!(
            "{table} INSERT INTO t VALUES (1,'x',1,'old'),(2,'x',0,'hidden'),(3,'y',1,'gone'), \
             (4,'y',0,'hidden'),(5,'z',1,'same'),(6,'z',0,'hidden'),(7,'w',1,'gone'),(8,'v',1,'old');"
        ),
    )
    .await;
    let extra = json!({
        "keyColumns": ["email"],
        "ignoredColumns": ["id"],
        "targetFilter": "active = 1",
    });
    let (result, reference) = fixture.compare("t", extra).await;
    let counts = result.counts;
    assert_eq!(differences(counts), (0, 1, 1));
    assert_eq!((counts.identical, counts.duplicate_keys), (1, 2));
    assert!(result.duplicate_sample.is_some());
    let script = fixture.script(&reference).await;
    assert_eq!((script.updates, script.deletes), (1, 1), "{}", script.sql);
    assert!(script.sql.contains("\"email\" = 'v'"), "{}", script.sql);
    assert!(script.sql.contains("\"email\" = 'w'"), "{}", script.sql);
}

/// SQLite turns text that looks like a number into one in a column whose
/// type name it doesn't know as text.
/// SQLite numbers a row itself when its `INTEGER PRIMARY KEY` is `NULL`.
#[tokio::test]
async fn a_null_that_would_become_a_number_is_left_out() {
    let fixture = Fixture::new(
        "CREATE TABLE t (code TEXT PRIMARY KEY, id INTEGER);
         INSERT INTO t VALUES ('a', NULL), ('b', 7);",
        "CREATE TABLE t (code TEXT, id INTEGER PRIMARY KEY);",
    )
    .await;
    let extra = json!({"keyColumns": ["code"]});
    let (_, reference) = fixture.compare("t", extra.clone()).await;
    let script = fixture.script(&reference).await;
    assert_eq!((script.inserts, script.left_out), (1, 1));
    fixture.execute("right", &script.sql).await;
    let (again, _) = fixture.compare("t", extra).await;
    assert_eq!(again.counts.identical, 1);
    assert_eq!(differences(again.counts), (1, 0, 0));
}

/// Deleting row 5 would take rows 6 and 7 along, which are rows to keep.
#[tokio::test]
async fn deletes_that_reach_other_rows_are_named_or_left_out() {
    const TABLES: &str = "
        CREATE TABLE categories (id INTEGER PRIMARY KEY,
            parent INTEGER REFERENCES categories (id) ON DELETE CASCADE);
        CREATE TABLE customers (id INTEGER PRIMARY KEY);
        CREATE TABLE orders (id INTEGER PRIMARY KEY,
            customer INTEGER REFERENCES customers (id) ON DELETE CASCADE);
        INSERT INTO categories VALUES (1, NULL);
        INSERT INTO customers VALUES (1);";
    let fixture = Fixture::new(
        &format!("{TABLES} INSERT INTO categories VALUES (6, 1), (7, 6);"),
        &format!(
            "{TABLES} INSERT INTO categories VALUES (5, 1), (6, 5), (7, 6);
             INSERT INTO customers VALUES (2);"
        ),
    )
    .await;
    let (result, reference) = fixture.compare("categories", json!({})).await;
    assert_eq!(differences(result.counts), (0, 1, 1));
    assert_eq!(warnings(&result), [("deletesLeftOut", None)]);
    let script = fixture.script(&reference).await;
    assert_eq!((script.updates, script.deletes), (1, 0));
    assert_eq!(script.left_out, 1);
    fixture.execute("right", &script.sql).await;
    let (again, _) = fixture.compare("categories", json!({})).await;
    assert_eq!(again.counts.identical, 3);
    assert_eq!(differences(again.counts), (0, 0, 1));

    let (result, reference) = fixture.compare("customers", json!({})).await;
    assert_eq!(warnings(&result), [("deletesReach", Some("orders"))]);
    assert_eq!(fixture.script(&reference).await.deletes, 1);
}

fn warnings(result: &DataCompareResult) -> Vec<(&'static str, Option<&str>)> {
    let warnings = result.warnings.iter();
    warnings.map(|w| (w.code, w.column.as_deref())).collect()
}

/// Row 1 goes, `b` gets a NULL for it, and row 2 of `t` follows `b`.
#[tokio::test]
async fn a_delete_can_come_back_through_a_key_that_is_emptied() {
    const TABLES: &str = "
        CREATE TABLE t (id INTEGER PRIMARY KEY, ref_b INTEGER REFERENCES b (id) ON UPDATE CASCADE);
        CREATE TABLE b (id INTEGER UNIQUE REFERENCES t (id) ON DELETE SET NULL);";
    const ROWS: &str = "INSERT INTO t VALUES (1, NULL), (2, NULL); INSERT INTO b VALUES (1);
        UPDATE t SET ref_b = 1 WHERE id = 2;";
    let left = format!("{TABLES} {ROWS} UPDATE t SET ref_b = NULL WHERE id = 2; DELETE FROM t WHERE id = 1; INSERT INTO b VALUES (2); UPDATE t SET ref_b = 2;");
    let fixture = Fixture::new(&left, &format!("{TABLES} {ROWS}")).await;
    let (result, reference) = fixture.compare("t", json!({})).await;
    assert_eq!(differences(result.counts), (0, 1, 1));
    assert_eq!(warnings(&result), [("deletesLeftOut", None)]);
    let script = fixture.script(&reference).await;
    assert_eq!((script.deletes, script.updates, script.left_out), (0, 1, 1));
}

/// Rows can refer to a column that isn't the key, and follow a new value.
#[tokio::test]
async fn updates_that_reach_other_rows_are_named_or_left_out() {
    const TABLES: &str = "
        CREATE TABLE t (id INTEGER PRIMARY KEY, code TEXT UNIQUE, name TEXT UNIQUE,
            parent TEXT REFERENCES t (code) ON UPDATE CASCADE);
        CREATE TABLE u (id INTEGER PRIMARY KEY,
            t_name TEXT REFERENCES t (name) ON UPDATE CASCADE);";
    let left = format!(
        "{TABLES} INSERT INTO t VALUES (1, 'x', 'one', NULL), (3, 'a', 'three', NULL),
         (2, 'b', 'two', 'a'), (4, 'd', 'FOUR', NULL);"
    );
    let right = format!(
        "{TABLES} INSERT INTO t VALUES (1, 'a', 'one', NULL), (2, 'b', 'two', 'a'),
         (4, 'd', 'four', NULL); INSERT INTO u VALUES (1, 'four');"
    );
    let fixture = Fixture::new(&left, &right).await;
    let (result, reference) = fixture.compare("t", json!({})).await;
    assert_eq!(differences(result.counts), (1, 2, 0));
    assert_eq!(
        warnings(&result),
        [
            ("updatesLeftOut", Some("code")),
            ("updatesReach", Some("u"))
        ]
    );
    let script = fixture.script(&reference).await;
    assert_eq!((script.updates, script.left_out), (1, 1), "{}", script.sql);
    // Row 2 is the same on both sides, and stays so.
    let extra = json!({"sourceFilter": "id IN (2, 4)", "targetFilter": "id IN (2, 4)"});
    let (_, reference) = fixture.compare("t", extra.clone()).await;
    let script = fixture.script(&reference).await;
    fixture.execute("right", &script.sql).await;
    assert_eq!(fixture.compare("t", extra).await.0.counts.identical, 2);
}

/// A later request names the databases that were read, whatever the default
/// of the connection is by then.
#[tokio::test]
async fn a_result_belongs_to_the_databases_that_were_read() {
    let left = format!("{PEOPLE} INSERT INTO people VALUES (1,'a',1);");
    let fixture = Fixture::new(&left, PEOPLE).await;
    let (_, reference) = fixture.compare("people", json!({})).await;
    let file = |name: &str| fixture.dir.path().join(name).to_string_lossy().into_owned();
    assert_eq!(reference.source_database, Some(file("left")));
    assert_eq!(reference.target_database, Some(file("right")));
    assert_eq!(page(&fixture, &reference, &[DiffKind::Insert]).total, 1);
    for other in [None, Some(file("right"))] {
        let asked = CompareRef {
            source_database: other,
            ..reference.clone()
        };
        let request = CompareRowsRequest {
            compare: asked.clone(),
            kinds: vec![DiffKind::Insert],
            offset: 0,
            limit: 1,
        };
        assert!(rows(&fixture.store, None, &request).is_err());
        let one = CompareRowRequest {
            compare: asked.clone(),
            id: 0,
        };
        assert!(row(&fixture.store, None, &one).is_err());
        assert!(script(&fixture.store, None, script_request(&asked, None))
            .await
            .is_err());
    }
}

#[test]
fn columns_are_paired_by_their_exact_name_first() {
    let columns = |names: &[&str]| -> Vec<TableColumn> {
        let column = |name: &&str| {
            json!({"name": name, "data_type": "int", "is_pk": false, "is_nullable": true,
                   "is_auto_increment": false})
        };
        let columns = names.iter().map(column).collect();
        serde_json::from_value(Value::Array(columns)).expect("columns")
    };
    for (source, target, expected) in [
        (&["ID", "id"][..], &["id"][..], &[None, Some(0)][..]),
        (&["id", "ID"], &["id"], &[Some(0), None]),
        (&["ID", "id"], &["id", "Id"], &[Some(1), Some(0)]),
        (&["Name", "id"], &["ID", "name"], &[Some(1), Some(0)]),
        // Either could be the one.
        (&["Id"], &["ID", "id"], &[None]),
        (&["Id", "iD"], &["id"], &[None, None]),
        (&["a"], &["b"], &[None]),
    ] {
        assert_eq!(
            partners(&columns(source), &columns(target)),
            expected,
            "{source:?}"
        );
    }
}

#[tokio::test]
async fn sqlite_columns_that_would_change_a_value_leave_it_out() {
    let fixture = Fixture::new(
        "CREATE TABLE t (id INTEGER PRIMARY KEY, code TEXT, guid TEXT, big INTEGER, x);
         INSERT INTO t VALUES (1,'abc',NULL,NULL,NULL),(2,'007',NULL,NULL,NULL),
         (3,'12345678901234567890123',NULL,NULL,NULL),(4,' 7 ',NULL,NULL,NULL),
         (5,'1e5',NULL,NULL,NULL),(6,'1.50',NULL,NULL,NULL),(7,'',NULL,NULL,NULL),
         (8,NULL,'00000000000000000000000000000001',NULL,NULL),
         (9,NULL,'0000000000000000000000000000000f',NULL,NULL),
         (10,NULL,NULL,9007199254740993,NULL),(11,NULL,NULL,9007199254740992,NULL),
         (12,NULL,NULL,NULL,0.1),(13,NULL,NULL,NULL,'0.1'),(14,'1e',NULL,NULL,NULL);",
        "CREATE TABLE t (id INTEGER PRIMARY KEY, code STRING, guid UUID, big REAL, x TEXT);",
    )
    .await;
    let (_, reference) = fixture.compare("t", json!({})).await;
    let script = fixture.script(&reference).await;
    assert_eq!((script.inserts, script.left_out), (6, 8), "{}", script.sql);
    fixture.execute("right", &script.sql).await;
    // What was written is found to be the same.
    let (again, _) = fixture.compare("t", json!({})).await;
    assert_eq!((again.counts.identical, again.counts.insert), (6, 8));
    assert_eq!(again.counts.update, 0);
}

/// Parsed, compared, written and dropped without a stack frame per level.
#[tokio::test]
async fn json_of_any_depth() {
    let table = "CREATE TABLE t (id INTEGER PRIMARY KEY, doc JSON);";
    let nested = |depth: usize, inner: &str| {
        let (open, close) = ("[".repeat(depth), "]".repeat(depth));
        format!("'{open}{inner}{close}'")
    };
    let rows = |inner: &str| {
        let (some, many) = (nested(5_000, inner), nested(100_000, inner));
        format!("{table} INSERT INTO t VALUES (1, {some}), (2, {many});")
    };
    let fixture = Fixture::new(&rows("1"), &rows("2")).await;
    let (result, _) = fixture.compare("t", json!({})).await;
    assert_eq!(differences(result.counts), (0, 2, 0));
    assert_eq!(fixture.sync("t", json!({})).await.identical, 2);
}

/// The side read faster waits for the other one, however wide its rows are.
#[tokio::test]
async fn wide_rows_of_equal_tables_need_little_memory() {
    let table = "CREATE TABLE t (id INTEGER PRIMARY KEY, doc BLOB);
                 WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4000)
                 INSERT INTO t SELECT i, zeroblob(8000) FROM n;";
    let fixture = Fixture::new(table, table).await;
    let limits = Limits {
        bytes: 16 * 1024 * 1024,
        ..Limits::default()
    };
    let slow = json!({"targetFilter": "length(randomblob(300000)) > 0"});
    let request = fixture.request("t", slow);
    let result = run_within(&fixture.runtime, &fixture.store, None, request, limits)
        .await
        .expect("the tables are equal");
    assert_eq!(result.counts.identical, 4000);

    // Tables that share nothing still stop at the limit, and say why.
    let request = fixture.request(
        "t",
        json!({"sourceFilter": "id < 3000", "targetFilter": "id > 3000"}),
    );
    let error = run_within(&fixture.runtime, &fixture.store, None, request, limits)
        .await
        .expect_err("over the limit");
    assert!(error.contains("16 MB"), "{error}");
    assert!(!error.contains("key"), "{error}");
}

/// A part of a primary key isn't one.
#[tokio::test]
async fn no_key_is_suggested_when_a_column_of_it_is_unsuitable() {
    let table = "CREATE TABLE t (a INTEGER, r REAL, v TEXT, PRIMARY KEY (a, r));";
    let fixture = Fixture::new(table, table).await;
    let plan = fixture.plan("t", json!({})).await;
    assert_eq!(plan.issues, [CompareIssue::new("noKey", None)]);
    assert!(!plan.columns.iter().any(|column| column.is_key));
}

/// The web server checks access to the schema of a driver without schemas as
/// if it were a database. The comparison wouldn't read it.
#[tokio::test]
async fn a_schema_is_refused_by_a_driver_without_schemas() {
    let table = "CREATE TABLE t (id INTEGER PRIMARY KEY);";
    let fixture = Fixture::new(table, table).await;
    for side in ["sourceSchema", "targetSchema"] {
        let error = fixture.error("t", json!({side: "app_prod"})).await;
        assert!(error.contains("schema"), "{error}");
    }
    let blank = json!({"sourceSchema": "", "targetSchema": ""});
    assert_eq!(
        fixture.compare("t", blank).await.0.counts,
        CompareCounts::default()
    );
}

#[tokio::test]
async fn refuses_what_cant_be_compared() {
    let table = "CREATE TABLE t (id INTEGER PRIMARY KEY); CREATE TABLE other (x TEXT);";
    let fixture = Fixture::new(table, table).await;
    let missing = fixture.plan("nope", json!({})).await;
    let codes: Vec<&str> = missing.issues.iter().map(|issue| issue.code).collect();
    assert_eq!(codes, ["sourceTableNotFound", "targetTableNotFound"]);
    let same = fixture
        .plan("t", json!({"targetConnectionId": "left"}))
        .await;
    assert_eq!(same.issues, [CompareIssue::new("sameTable", None)]);
    let apart = fixture.plan("t", json!({"targetTable": "other"})).await;
    assert_eq!(apart.issues, [CompareIssue::new("noCommonColumns", None)]);
    let unknown = fixture
        .error("t", json!({"targetConnectionId": "gone"}))
        .await;
    assert!(!unknown.is_empty());
    let mut no_id = fixture.request("t", json!({}));
    no_id.compare_id = None;
    assert!(run(&fixture.runtime, &fixture.store, None, no_id)
        .await
        .is_err());
}

#[tokio::test]
async fn two_tables_of_one_connection() {
    let left = "CREATE TABLE a (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE b (id INTEGER PRIMARY KEY, v TEXT);
                INSERT INTO a VALUES (1,'x'),(2,'y'); INSERT INTO b VALUES (1,'x'),(2,'z');";
    let fixture = Fixture::new(left, "").await;
    let extra = json!({"targetConnectionId": "left", "targetTable": "b"});
    let (result, _) = fixture.compare("a", extra).await;
    assert_eq!(differences(result.counts), (0, 1, 0));
}

#[tokio::test]
async fn a_read_only_target_still_gets_a_script() {
    let fixture = Fixture::with(
        &format!("{PEOPLE} INSERT INTO people VALUES (1,'a',1);"),
        PEOPLE,
        Arc::new(crate::runtime::events::NoopRuntimeEvents),
        true,
    )
    .await;
    let (result, reference) = fixture.compare("people", json!({})).await;
    assert_eq!(result.script, ScriptSupport::ReadOnlyConnection);
    assert_eq!(fixture.script(&reference).await.inserts, 1);
}

const MANY: &str = "CREATE TABLE big (id INTEGER PRIMARY KEY, name TEXT);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60000)
    INSERT INTO big SELECT i, 'row ' || i FROM n;";

/// Cancels the comparison as soon as rows arrive.
#[derive(Default)]
struct CancelOnRows {
    store: Mutex<Option<Arc<CompareStore>>>,
    seen: Mutex<Vec<Value>>,
}

impl RuntimeEvents for CancelOnRows {
    fn emit(&self, name: &str, payload: Value) -> Result<(), String> {
        assert_eq!(name, DATA_COMPARE_PROGRESS_EVENT);
        if payload["source_rows"].as_u64() > Some(0) {
            if let Some(store) = self.store.lock().expect("the store").as_ref() {
                let _ = store.cancel(None, payload["compare_id"].as_str().expect("an id"));
            }
        }
        self.seen.lock().expect("the events").push(payload);
        Ok(())
    }
}

#[tokio::test]
async fn a_cancelled_run_leaves_nothing_behind() {
    let events = Arc::new(CancelOnRows::default());
    let fixture = Fixture::with(MANY, MANY, events.clone(), false).await;
    *events.store.lock().expect("the store") = Some(fixture.store.clone());
    let (result, reference) = fixture.compare("big", json!({})).await;
    assert_eq!(result.status, CompareStatus::Cancelled);
    assert!(fixture.store.get(None, &reference).is_err());
    assert!(fixture.store.cancel(None, &reference.compare_id).is_err());
    // The same tables can be compared again right away.
    *events.store.lock().expect("the store") = None;
    let (again, _) = fixture.compare("big", json!({})).await;
    assert_eq!(again.counts.identical, 60_000);
    let seen = events.seen.lock().expect("the events");
    let last = seen.last().expect("progress");
    assert_eq!(
        (&last["source_rows"], &last["target_rows"]),
        (&json!(60_000), &json!(60_000))
    );
    assert_eq!(last["phase"], "reading");
}

/// A statement that sends no row never notices that nobody waits for it: it
/// has to be stopped, or it keeps one of the pool's connections.
#[tokio::test]
async fn a_cancelled_run_stops_a_statement_without_rows() {
    let fixture = Fixture::new(MANY, MANY).await;
    let endless = "id = (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) \
                   SELECT max(i) FROM n)";
    let request = fixture.request("big", json!({"sourceFilter": endless}));
    let id = request.compare_id.clone().expect("an id");
    let (result, ()) = tokio::join!(
        run(&fixture.runtime, &fixture.store, None, request),
        async {
            tokio::time::sleep(Duration::from_millis(500)).await;
            fixture.store.cancel(None, &id).expect("it is running");
        }
    );
    assert_eq!(result.expect("it ends").status, CompareStatus::Cancelled);
    let pool = get_sqlite_pool(&ConnectionParams {
        // The pool the comparison read from.
        connection_id: Some("left".into()),
        ..params(fixture.dir.path(), "left")
    })
    .await
    .expect("a pool");
    let mut all = Vec::new();
    for _ in 0..pool.options().get_max_connections() {
        let connection = tokio::time::timeout(Duration::from_secs(10), pool.acquire()).await;
        all.push(connection.expect("no connection is stuck").expect("open"));
    }
}

/// `NOCASE` calls `a` and `A` the same. Only the whole primary key is sure to
/// tell the rows apart.
#[tokio::test]
async fn a_key_that_is_a_part_of_the_primary_key() {
    let table = "CREATE TABLE codes (code TEXT COLLATE NOCASE, lang INTEGER, n INTEGER,
                 PRIMARY KEY (code, lang));";
    let left = format!("{table} INSERT INTO codes VALUES ('a',1,1),('A',2,2);");
    let right = format!("{table} INSERT INTO codes VALUES ('a',1,10),('A',2,20);");
    let fixture = Fixture::new(&left, &right).await;
    let counts = fixture.sync("codes", json!({"keyColumns": ["code"]})).await;
    assert_eq!((counts.identical, differences(counts)), (2, (0, 0, 0)));
}

#[tokio::test]
async fn limits_stop_the_run_with_a_reason() {
    let fixture = Fixture::new(MANY, MANY).await;
    let request = fixture.request("big", json!({}));
    let limits = Limits {
        rows: 1000,
        ..Limits::default()
    };
    let error = run_within(&fixture.runtime, &fixture.store, None, request, limits)
        .await
        .expect_err("over the limit");
    assert!(error.contains("more than 1000 rows"), "{error}");
}

#[tokio::test]
async fn a_long_script_is_previewed() {
    let empty = "CREATE TABLE big (id INTEGER PRIMARY KEY, name TEXT);";
    let fixture = Fixture::new(MANY, empty).await;
    let (_, reference) = fixture.compare("big", json!({})).await;
    let preview = script(&fixture.store, None, script_request(&reference, Some(2000)))
        .await
        .expect("a preview");
    assert!(preview.cut && preview.sql.len() <= 2001);
    assert_eq!(preview.inserts, 60_000);
    let whole = fixture.script(&reference).await;
    assert_eq!(whole.sql.len(), whole.total_bytes);
    fixture.execute("right", &whole.sql).await;
    assert_eq!(
        fixture.compare("big", json!({})).await.0.counts.identical,
        60_000
    );
}

fn stored(id: &str, bytes: usize) -> StoredCompare {
    let request: DataCompareRequest = serde_json::from_value(json!({
        "sourceConnectionId": "left",
        "sourceTable": "t",
        "targetConnectionId": "right",
        "targetTable": "t",
    }))
    .expect("a request");
    StoredCompare {
        reference: request.reference(id),
        rows: vec![DiffRow {
            kind: DiffKind::Insert,
            source: Some(vec![Cell::text("x".repeat(bytes))].into()),
            target: None,
            changed: Box::default(),
        }],
        script: None,
    }
}

/// Keeps a result the way a run does.
fn keep(store: &Arc<CompareStore>, session: Option<Uuid>, id: &str, bytes: usize) {
    let running = store.start(session, id).expect("a run");
    assert!(store.keep_within(&running, stored(id, bytes), 2500, 3));
}

#[test]
fn the_store_drops_the_oldest_and_keeps_the_newest() {
    let store = Arc::new(CompareStore::default());
    let has = |id: &str| store.get(None, &stored(id, 0).reference).is_ok();
    for id in ["a", "b", "c"] {
        keep(&store, None, id, 1000);
    }
    assert_eq!((has("a"), has("b")), (false, true));
    // One result larger than the budget is still kept, alone.
    keep(&store, None, "d", 10_000);
    assert_eq!((has("c"), has("d")), (false, true));
    store.release(None, "d");
    assert!(!has("d"));
    store.release(None, "d");
    for id in ["e", "f", "g", "h"] {
        keep(&store, None, id, 0);
    }
    assert_eq!((has("e"), has("f"), has("h")), (false, true, true));
}

/// What a session keeps is taken from its own results first.
#[test]
fn a_session_doesnt_push_out_the_results_of_others() {
    let store = Arc::new(CompareStore::default());
    let (mine, other) = (Some(Uuid::new_v4()), Some(Uuid::new_v4()));
    let has = |session, id: &str| store.get(session, &stored(id, 0).reference).is_ok();
    keep(&store, mine, "old", 500);
    for id in ["a", "b", "c", "d"] {
        keep(&store, other, id, 900);
    }
    assert!(has(mine, "old"));
    assert_eq!((has(other, "b"), has(other, "d")), (false, true));
    // Nor by their number.
    for id in ["e", "f", "g", "h", "i"] {
        keep(&store, other, id, 0);
    }
    assert!(has(mine, "old"));
    assert_eq!((has(other, "f"), has(other, "g")), (false, true));
}

#[test]
fn a_run_that_ends_after_its_session_keeps_nothing() {
    let store = Arc::new(CompareStore::default());
    let session = Uuid::new_v4();
    let running = store.start(Some(session), "a").expect("a run");
    store.end_session(session);
    assert!(!store.keep(&running, stored("a", 10)));
    let reference = stored("a", 10).reference;
    assert!(store.get(Some(session), &reference).is_err());
}

#[test]
fn a_session_sees_only_its_own_comparisons() {
    let store = Arc::new(CompareStore::default());
    let (mine, other) = (Uuid::new_v4(), Uuid::new_v4());
    keep(&store, Some(mine), "a", 10);
    let reference = stored("a", 10).reference;
    assert!(store.get(Some(mine), &reference).is_ok());
    assert!(store.get(Some(other), &reference).is_err());
    assert!(store.get(None, &reference).is_err());
    // Other connections than the ones compared, which may not be allowed.
    let swapped = CompareRef {
        source_connection_id: "right".to_string(),
        ..reference.clone()
    };
    assert!(store.get(Some(mine), &swapped).is_err());
    let running = store.start(Some(mine), "b").expect("a run");
    assert!(store.start(Some(mine), "b").is_err());
    assert!(store.cancel(Some(other), "b").is_err());
    store.end_session(other);
    assert!(!running.cancel.is_cancelled());
    store.end_session(mine);
    assert!(running.cancel.is_cancelled());
    assert!(store.get(Some(mine), &reference).is_err());
    drop(running);
    assert!(store.start(Some(mine), "b").is_ok());
}

/// What a driver that promises nothing says about a value, by the dialect and
/// type of its column.
#[test]
fn values_read_in_pages_are_marked_unless_known_to_be_exact() {
    use SqlDialect::*;
    let exact_as = |dialect: SqlDialect, declared: &str, value: Value, read: ColumnRead| {
        let (data_type, _) = declared.split_once('(').unwrap_or((declared, ""));
        let column: TableColumn = serde_json::from_value(json!({
            "name": "c", "data_type": data_type, "full_type": declared, "is_pk": false,
            "is_nullable": true, "is_auto_increment": false,
        }))
        .expect("a column");
        let read = ReadColumn {
            name: "c".into(),
            kind: kind_of(&column, Some(dialect)),
            read,
            data_type: column.data_type.clone(),
            scale: scale_of(&column, Some(dialect)),
            nullable: true,
        };
        let cell = read::decode_paged(value, &read, Some(dialect), false);
        !matches!(cell, Cell::Inexact(_))
    };
    let exact = |dialect: SqlDialect, declared: &str, value: Value| {
        exact_as(dialect, declared, value, ColumnRead::Value)
    };
    // Asked for as text, so a string in quotes isn't the document in it.
    assert!(exact_as(
        Postgres,
        "jsonb",
        json!("\"a\""),
        ColumnRead::Text
    ));
    assert!(exact_as(Mysql, "json", json!("null"), ColumnRead::Text));
    let known = [
        (Mysql, "int", json!(7)),
        (Mysql, "bigint", json!(9007199254740991_i64)),
        (Mysql, "bigint", json!("9007199254740993")),
        (Mysql, "decimal(10,2)", json!(9.99)),
        (Mysql, "decimal(38,18)", json!("0.123456789012345678")),
        (Mysql, "decimal(38,18)", json!("1.5")),
        (Postgres, "numeric", json!("0.1234567890123456789")),
        (Mysql, "tinyint(1)", json!(false)),
        (Postgres, "boolean", json!(true)),
        (Postgres, "double precision", json!(0.30000000000000004)),
        (Mysql, "float", json!(0.33333334)),
        (Mysql, "varchar(9)", json!("007")),
        (Mysql, "datetime", json!("2024-05-01 10:00:00")),
        (Mysql, "timestamp", json!("2024-05-01T10:00:00Z")),
        (Mysql, "timestamp", json!("0000-00-00 00:00:00")),
        (
            Postgres,
            "timestamptz",
            json!("2024-05-01 10:00:00.123456+02"),
        ),
        (Postgres, "timestamptz", json!("infinity")),
        (Mysql, "date", json!("2024-05-01")),
        (Mysql, "json", json!({"a": [1, 0.1, null, "x"]})),
        (Postgres, "jsonb", json!({"a": 1})),
        (Postgres, "json", json!("{\"a\":1,\"a\":2}")),
        (Mysql, "blob", json!("BLOB:1:application/octet-stream:QQ==")),
        (Sqlite, "DECIMAL(10,2)", json!(0.1)),
        (Sqlite, "TEXT", json!("x")),
    ];
    for (dialect, declared, value) in known {
        assert!(
            exact(dialect, declared, value.clone()),
            "{declared} {value}"
        );
    }
    let unknown = [
        (Mysql, "bigint", json!(9007199254740992_i64)),
        (Mysql, "decimal(38,18)", json!(0.1)),
        (
            Mysql,
            "decimal(38,18)",
            json!("12345678901234567890.123456789"),
        ),
        (Mysql, "decimal(20,2)", json!(12345678901234.5)),
        (Postgres, "numeric", json!(0.1)),
        // `true` for a 2 as well.
        (Mysql, "tinyint(1)", json!(true)),
        // Printed with six digits.
        (Mysql, "float", json!(0.333333)),
        (Mysql, "varchar(9)", json!(7)),
        // The session's time zone, or none.
        (Mysql, "timestamp", json!("2024-05-01 10:00:00")),
        (Mysql, "datetime", json!("2024-05-01T10:00:00Z")),
        (Mysql, "datetime", json!(1714557600)),
        (Postgres, "timestamptz", json!("2024-05-01 10:00:00.123456")),
        // Microseconds that may have been dropped.
        (Postgres, "timestamp", json!("2024-05-01 10:00:00.123")),
        (Mysql, "date", json!("2024-05-01T00:00:00Z")),
        (Postgres, "jsonb", json!({"a": [0.1]})),
        (Mysql, "json", json!({"a": 9007199254740993_i64})),
        (Postgres, "json", json!({"a": 1})),
        (Postgres, "jsonb", json!("a")),
        (Mysql, "blob", json!("QQ==")),
        (
            Mysql,
            "varchar(99)",
            json!("BLOB:1:application/octet-stream:QQ=="),
        ),
        (Postgres, "integer[]", json!([1, 2])),
        (Sqlite, "INTEGER", json!(9007199254740992_i64)),
        (Sqlite, "BLOB", json!([65])),
        // NaN, or anything the driver can't send.
        (Postgres, "double precision", Value::Null),
    ];
    for (dialect, declared, value) in unknown {
        assert!(
            !exact(dialect, declared, value.clone()),
            "{declared} {value}"
        );
    }
}

/// Drivers send a double with the digits that read back as the same one.
#[test]
fn doubles_survive_the_json_of_a_driver() {
    for text in [
        "0.30000000000000004",
        "1.7976931348623157e308",
        "2.2250738585072014e-308",
        "8.41e21",
        "5e-324",
        "9.5367431640625e-7",
        "123456.78901234567",
        "7.038531e-26",
    ] {
        let value: Value = serde_json::from_str(text).expect("a number");
        assert_eq!(value.as_f64(), text.parse().ok(), "{text}");
    }
    let mut seed: u64 = 1;
    for _ in 0..20_000 {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        let double = f64::from_bits(seed);
        if double.is_finite() {
            let text = format!("{double:e}");
            let value: Value = serde_json::from_str(&text).expect("a number");
            assert_eq!(value.as_f64(), Some(double), "{text}");
        }
    }
}

#[test]
fn a_mysql_script_names_the_database_unless_the_connection_has_only_that() {
    let named = |saved: DatabaseSelection, compared, sql_dialect, schemas| {
        let capabilities = DriverCapabilities {
            sql_dialect: Some(sql_dialect),
            schemas,
            ..Default::default()
        };
        database_to_name(&saved, compared, &capabilities)
    };
    let one = |name: &str| DatabaseSelection::Single(name.into());
    let both = DatabaseSelection::Multiple(vec!["a".into(), "b".into()]);
    let mysql = SqlDialect::Mysql;
    assert_eq!(named(one("b"), Some("b"), mysql, false), None);
    assert_eq!(named(one("b"), None, mysql, false), None);
    assert_eq!(
        named(both.clone(), Some("b"), mysql, false).as_deref(),
        Some("b")
    );
    // The connection shows every database.
    assert_eq!(
        named(one(""), Some("b"), mysql, false).as_deref(),
        Some("b")
    );
    // Read from the first of them, without being asked for it.
    assert_eq!(
        named(both.clone(), Some(both.primary()), mysql, false).as_deref(),
        Some("a")
    );
    // PostgreSQL can't reach another database, and the schema is named.
    assert_eq!(
        named(both.clone(), Some("b"), SqlDialect::Postgres, true),
        None
    );
}
