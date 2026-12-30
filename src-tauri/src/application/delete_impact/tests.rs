use super::plan::{
    count_sql, count_value, group_references, incoming, parse_action, NameRule, Reference,
};
use super::*;
use crate::drivers::driver_trait::{DriverCapabilities, SqlDialect};
use crate::drivers::sql_syntax::LiteralStyle;
use crate::drivers::sqlite::SqliteDriver;
use crate::models::{DatabaseSelection, ForeignKey};
use serde_json::{json, Value};
use std::collections::HashMap;

fn fk(
    name: &str,
    column: &str,
    ref_table: &str,
    ref_column: &str,
    seq: i32,
    on_delete: Option<&str>,
) -> ForeignKey {
    ForeignKey {
        name: name.to_string(),
        column_name: column.to_string(),
        ref_table: ref_table.to_string(),
        ref_column: ref_column.to_string(),
        ref_schema: None,
        on_delete: on_delete.map(str::to_string),
        on_update: None,
        seq_in_fk: Some(seq),
    }
}

fn sqlite_dialect() -> DumpDialect {
    DumpDialect::from_capabilities("sqlite", &SqliteDriver::new().manifest().capabilities)
}

/// A plugin speaking a MySQL-like dialect under its own id, with backtick quotes.
fn plugin_dialect() -> DumpDialect {
    let capabilities = DriverCapabilities {
        identifier_quote: "`".to_string(),
        sql_dialect: Some(SqlDialect::Mysql),
        ..DriverCapabilities::default()
    };
    DumpDialect::from_capabilities("acme-sql", &capabilities)
}

fn row(pairs: &[(&str, Value)]) -> RowIdentity {
    pairs
        .iter()
        .map(|(key, value)| (key.to_string(), value.clone()))
        .collect()
}

#[test]
fn reads_the_on_delete_rules_drivers_report() {
    assert_eq!(parse_action(Some("CASCADE")), DeleteAction::Cascade);
    assert_eq!(parse_action(Some("cascade")), DeleteAction::Cascade);
    assert_eq!(parse_action(Some("SET NULL")), DeleteAction::SetNull);
    assert_eq!(parse_action(Some("set_null")), DeleteAction::SetNull);
    assert_eq!(parse_action(Some("SET DEFAULT")), DeleteAction::SetDefault);
    assert_eq!(parse_action(Some("RESTRICT")), DeleteAction::Block);
    assert_eq!(parse_action(Some(" no  action ")), DeleteAction::Block);
    assert_eq!(parse_action(Some("NO_ACTION")), DeleteAction::Block);
    assert_eq!(parse_action(Some("SOMETHING")), DeleteAction::Unknown);
    assert_eq!(parse_action(None), DeleteAction::Unknown);
}

#[test]
fn groups_a_composite_key_into_one_reference_in_key_order() {
    let mut by_table = HashMap::new();
    by_table.insert(
        "lines".to_string(),
        vec![
            fk("fk_order", "order_no", "orders", "no", 2, Some("CASCADE")),
            fk(
                "fk_order",
                "order_year",
                "orders",
                "year",
                1,
                Some("CASCADE"),
            ),
            fk("fk_product", "product_id", "products", "id", 1, None),
        ],
    );
    let references = group_references(&by_table, Some("shop"));
    assert_eq!(references.len(), 2);
    let order = references
        .iter()
        .find(|r| r.constraint == "fk_order")
        .unwrap();
    assert_eq!(order.columns, vec!["order_year", "order_no"]);
    assert_eq!(order.ref_columns, vec!["year", "no"]);
    assert_eq!(order.schema.as_deref(), Some("shop"));
    assert_eq!(order.ref_schema.as_deref(), Some("shop"));
    assert!(order.reported);
    let product = references
        .iter()
        .find(|r| r.constraint == "fk_product")
        .unwrap();
    assert_eq!(product.action, DeleteAction::Unknown);
    assert!(!product.reported);

    assert_eq!(
        incoming(&references, "orders", Some("shop"), NameRule::Exact).len(),
        1
    );
    assert!(incoming(&references, "orders", Some("other"), NameRule::Exact).is_empty());
    assert!(incoming(&references, "lines", Some("shop"), NameRule::Exact).is_empty());
}

#[test]
fn a_reference_into_another_schema_is_not_incoming_here() {
    let mut by_table = HashMap::new();
    let mut cross = fk("fk_user", "user_id", "users", "id", 1, Some("CASCADE"));
    cross.ref_schema = Some("auth".to_string());
    by_table.insert("posts".to_string(), vec![cross]);
    let references = group_references(&by_table, Some("public"));
    assert!(incoming(&references, "users", Some("public"), NameRule::Exact).is_empty());
    assert_eq!(
        incoming(&references, "users", Some("auth"), NameRule::Exact).len(),
        1
    );
}

#[test]
fn table_names_are_matched_by_the_rules_of_the_driver() {
    let mut by_table = HashMap::new();
    by_table.insert(
        "children".to_string(),
        vec![fk(
            "fk_parent",
            "parent_id",
            "parents",
            "id",
            1,
            Some("CASCADE"),
        )],
    );
    let references = group_references(&by_table, None);
    // SQLite keeps the name as the REFERENCES clause wrote it and compares
    // names case-insensitively; PostgreSQL's quoted names are exact.
    assert_eq!(
        incoming(&references, "Parents", None, NameRule::AsciiCaseInsensitive).len(),
        1
    );
    assert!(incoming(&references, "Parents", None, NameRule::Exact).is_empty());
    assert_eq!(
        NameRule::for_dialect(Some(SqlDialect::Sqlite)),
        NameRule::AsciiCaseInsensitive
    );
    assert_eq!(
        NameRule::for_dialect(Some(SqlDialect::Postgres)),
        NameRule::Exact
    );
    assert!(!NameRule::AsciiCaseInsensitive.same("Straße", "STRASSE"));
}

fn reference(table: &str, columns: &[&str], ref_table: &str, ref_columns: &[&str]) -> Reference {
    Reference {
        table: table.to_string(),
        schema: None,
        constraint: format!("fk_{table}"),
        columns: columns.iter().map(|c| c.to_string()).collect(),
        ref_table: ref_table.to_string(),
        ref_schema: None,
        ref_columns: ref_columns.iter().map(|c| c.to_string()).collect(),
        action: DeleteAction::Cascade,
        on_update: DeleteAction::Block,
        reported: true,
    }
}

#[test]
fn renders_a_direct_count_with_an_in_list_for_a_single_key() {
    let books = reference("books", &["author_id"], "authors", &["id"]);
    let sql = count_sql(
        &sqlite_dialect(),
        None,
        "authors",
        &[row(&[("id", json!(1))]), row(&[("id", json!(2))])],
        &[&books],
        false,
    );
    assert_eq!(
        sql,
        "SELECT COUNT(*) FROM \"books\" t1 WHERE EXISTS (SELECT 1 FROM \"authors\" t0 WHERE t0.\"id\" = t1.\"author_id\" AND (t0.\"id\" IN (1, 2)))"
    );
}

#[test]
fn renders_composite_rows_nulls_and_quotes_in_literals() {
    let notes = reference("notes", &["a", "b"], "pairs", &["x", "y"]);
    let sql = count_sql(
        &sqlite_dialect(),
        None,
        "pairs",
        &[
            row(&[("x", json!("it's")), ("y", json!(null))]),
            row(&[("x", json!("b")), ("y", json!(3))]),
        ],
        &[&notes],
        false,
    );
    assert_eq!(
        sql,
        "SELECT COUNT(*) FROM \"notes\" t1 WHERE EXISTS (SELECT 1 FROM \"pairs\" t0 WHERE t0.\"x\" = t1.\"a\" AND t0.\"y\" = t1.\"b\" AND ((t0.\"x\" = 'it''s' AND t0.\"y\" IS NULL) OR (t0.\"x\" = 'b' AND t0.\"y\" = 3)))"
    );
}

#[test]
fn nests_one_exists_per_reference_on_the_path_with_the_plugins_quote() {
    let books = reference("books", &["author_id"], "authors", &["id"]);
    let reviews = reference("reviews", &["book_id"], "books", &["id"]);
    let sql = count_sql(
        &plugin_dialect(),
        Some("ignored"),
        "authors",
        &[row(&[("id", json!(7))])],
        &[&books, &reviews],
        false,
    );
    assert_eq!(
        sql,
        "SELECT COUNT(*) FROM `reviews` t2 WHERE EXISTS (SELECT 1 FROM `books` t1 WHERE t1.`id` = t2.`book_id` AND (EXISTS (SELECT 1 FROM `authors` t0 WHERE t0.`id` = t1.`author_id` AND (t0.`id` IN (7)))))"
    );
}

#[test]
fn qualifies_tables_with_the_schema_where_the_driver_has_schemas() {
    let dialect = DumpDialect {
        identifier_quote: "\"".to_string(),
        schema_qualified: true,
        postgres: true,
        string_escape: LiteralStyle::Standard,
        boolean_keywords: true,
    };
    let mut books = reference("books", &["author_id"], "authors", &["id"]);
    books.schema = Some("lib".to_string());
    let sql = count_sql(
        &dialect,
        Some("lib"),
        "authors",
        &[row(&[("id", json!(true))])],
        &[&books],
        false,
    );
    assert!(
        sql.starts_with("SELECT COUNT(*) FROM \"lib\".\"books\" t1"),
        "{sql}"
    );
    assert!(sql.contains("FROM \"lib\".\"authors\" t0"), "{sql}");
    assert!(sql.ends_with("(t0.\"id\" IN (TRUE)))"), "{sql}");
}

#[test]
fn reads_counts_returned_as_numbers_or_strings() {
    assert_eq!(count_value(Some(&json!(3))), 3);
    assert_eq!(count_value(Some(&json!("42"))), 42);
    assert_eq!(count_value(Some(&json!(null))), 0);
    assert_eq!(count_value(None), 0);
}

// Live SQLite: the counts match what the delete then really does.

struct Db {
    _file: tempfile::NamedTempFile,
    params: ConnectionParams,
    driver: SqliteDriver,
}

impl Db {
    async fn new(ddl: &[&str]) -> Self {
        let file = tempfile::NamedTempFile::new().unwrap();
        let params = ConnectionParams {
            driver: "sqlite".to_string(),
            database: DatabaseSelection::Single(file.path().to_string_lossy().into_owned()),
            ..ConnectionParams::default()
        };
        let db = Self {
            _file: file,
            params,
            driver: SqliteDriver::new(),
        };
        for statement in ddl {
            db.exec(statement).await;
        }
        db
    }

    async fn exec(&self, sql: &str) {
        self.driver
            .execute_query(&self.params, sql, None, 1, None)
            .await
            .unwrap_or_else(|e| panic!("{sql}: {e}"));
    }

    async fn count(&self, table: &str) -> u64 {
        let result = self
            .driver
            .execute_query(
                &self.params,
                &format!("SELECT COUNT(*) FROM {table}"),
                None,
                1,
                None,
            )
            .await
            .unwrap();
        count_value(result.rows.first().and_then(|r| r.first()))
    }

    async fn check(&self, table: &str, ids: &[i64]) -> DeleteImpact {
        check_with_driver(&self.driver, &self.params, &request(table, ids))
            .await
            .unwrap()
    }

    async fn delete(&self, table: &str, ids: &[i64]) -> Result<(), String> {
        for id in ids {
            let pk: HashMap<String, Value> = [("id".to_string(), json!(id))].into();
            self.driver
                .delete_record(&self.params, table, &pk, None)
                .await?;
        }
        Ok(())
    }

    async fn finish(self) {
        crate::pool_manager::close_pools_for_connection_id("sqlite", "").await;
    }
}

fn request(table: &str, ids: &[i64]) -> DeleteImpactRequest {
    DeleteImpactRequest {
        connection_id: "test".to_string(),
        table: table.to_string(),
        schema: None,
        database: None,
        rows: ids.iter().map(|id| row(&[("id", json!(id))])).collect(),
        force: false,
    }
}

fn entry<'a>(impact: &'a DeleteImpact, table: &str) -> &'a ImpactEntry {
    impact
        .entries
        .iter()
        .find(|e| e.table == table)
        .unwrap_or_else(|| panic!("no entry for {table}: {:?}", impact.entries))
}

const LIBRARY: &[&str] = &[
    "CREATE TABLE authors (id INTEGER PRIMARY KEY, name TEXT)",
    "CREATE TABLE books (id INTEGER PRIMARY KEY, author_id INTEGER REFERENCES authors(id) ON DELETE CASCADE)",
    "CREATE TABLE reviews (id INTEGER PRIMARY KEY, book_id INTEGER REFERENCES books(id) ON DELETE CASCADE)",
    "CREATE TABLE fans (id INTEGER PRIMARY KEY, author_id INTEGER REFERENCES authors(id) ON DELETE SET NULL)",
    "INSERT INTO authors VALUES (1, 'a'), (2, 'b'), (3, 'c')",
    "INSERT INTO books VALUES (10, 1), (11, 1), (12, 2), (13, 3)",
    "INSERT INTO reviews VALUES (100, 10), (101, 10), (102, 11), (103, 12), (104, 13)",
    "INSERT INTO fans VALUES (1000, 1), (1001, 2), (1002, NULL)",
];

#[tokio::test]
async fn counts_cascades_and_set_null_that_match_the_real_delete() {
    let db = Db::new(LIBRARY).await;

    let impact = db.check("authors", &[1, 2]).await;
    assert_eq!(impact.status, DeleteImpactStatus::Checked);
    assert!(!impact.blocked);
    assert!(!impact.limit_reached);
    let books = entry(&impact, "books");
    assert_eq!(
        (books.action, books.rows, books.depth),
        (DeleteAction::Cascade, 3, 1)
    );
    assert_eq!(books.via, "authors");
    assert_eq!(books.columns, vec!["author_id"]);
    let reviews = entry(&impact, "reviews");
    assert_eq!(
        (reviews.action, reviews.rows, reviews.depth),
        (DeleteAction::Cascade, 4, 2)
    );
    assert_eq!(reviews.via, "books");
    let fans = entry(&impact, "fans");
    assert_eq!((fans.action, fans.rows), (DeleteAction::SetNull, 2));

    // Nothing was written by the check.
    assert_eq!(db.count("books").await, 4);
    assert_eq!(db.count("reviews").await, 5);

    db.delete("authors", &[1, 2]).await.unwrap();
    assert_eq!(db.count("books").await, 4 - 3);
    assert_eq!(db.count("reviews").await, 5 - 4);
    assert_eq!(db.count("fans WHERE author_id IS NULL").await, 1 + 2);
    db.finish().await;
}

#[tokio::test]
async fn a_restricting_reference_blocks_and_the_delete_really_fails() {
    let db = Db::new(&[
        "CREATE TABLE authors (id INTEGER PRIMARY KEY)",
        "CREATE TABLE books (id INTEGER PRIMARY KEY, author_id INTEGER REFERENCES authors(id) ON DELETE CASCADE)",
        "CREATE TABLE loans (id INTEGER PRIMARY KEY, book_id INTEGER REFERENCES books(id) ON DELETE RESTRICT)",
        "INSERT INTO authors VALUES (1), (2)",
        "INSERT INTO books VALUES (10, 1), (11, 2)",
        "INSERT INTO loans VALUES (5, 10)",
    ])
    .await;

    let impact = db.check("authors", &[1]).await;
    assert!(impact.blocked);
    let loans = entry(&impact, "loans");
    assert_eq!(
        (loans.action, loans.rows, loans.depth),
        (DeleteAction::Block, 1, 2)
    );
    assert!(db.delete("authors", &[1]).await.is_err());

    let free = db.check("authors", &[2]).await;
    assert!(!free.blocked);
    assert_eq!(entry(&free, "books").rows, 1);
    db.finish().await;
}

#[tokio::test]
async fn rows_nothing_references_have_no_entries() {
    let db = Db::new(LIBRARY).await;
    let impact = db.check("reviews", &[100]).await;
    assert_eq!(impact.status, DeleteImpactStatus::Checked);
    assert!(impact.entries.is_empty());
    let unreferenced = db.check("authors", &[99]).await;
    assert!(unreferenced.entries.is_empty());
    db.finish().await;
}

#[tokio::test]
async fn a_reference_that_names_the_table_in_another_case_is_counted() {
    let db = Db::new(&[
        "CREATE TABLE Parents (id INTEGER PRIMARY KEY)",
        "CREATE TABLE kids (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parents(id) ON DELETE CASCADE)",
        "CREATE TABLE toys (id INTEGER PRIMARY KEY, kid_id INTEGER REFERENCES KIDS(id) ON DELETE CASCADE)",
        "INSERT INTO Parents VALUES (1), (2)",
        "INSERT INTO kids VALUES (10, 1), (11, 1), (12, 2)",
        "INSERT INTO toys VALUES (100, 10), (101, 12)",
    ])
    .await;
    let impact = db.check("Parents", &[1]).await;
    assert_eq!(impact.status, DeleteImpactStatus::Checked);
    assert_eq!(entry(&impact, "kids").rows, 2);
    assert_eq!(entry(&impact, "toys").rows, 1);
    assert!(!entry(&impact, "kids").cycle);

    db.delete("Parents", &[1]).await.unwrap();
    assert_eq!(db.count("kids").await, 1);
    assert_eq!(db.count("toys").await, 1);
    db.finish().await;
}

#[tokio::test]
async fn cascades_stop_at_the_depth_limit_and_say_so() {
    let db = Db::new(&[
        "CREATE TABLE a (id INTEGER PRIMARY KEY)",
        "CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a(id) ON DELETE CASCADE)",
        "CREATE TABLE c (id INTEGER PRIMARY KEY, b_id INTEGER REFERENCES b(id) ON DELETE CASCADE)",
        "CREATE TABLE d (id INTEGER PRIMARY KEY, c_id INTEGER REFERENCES c(id) ON DELETE CASCADE)",
        "CREATE TABLE e (id INTEGER PRIMARY KEY, d_id INTEGER REFERENCES d(id) ON DELETE CASCADE)",
        "INSERT INTO a VALUES (1)",
        "INSERT INTO b VALUES (1, 1)",
        "INSERT INTO c VALUES (1, 1)",
        "INSERT INTO d VALUES (1, 1)",
        "INSERT INTO e VALUES (1, 1)",
    ])
    .await;
    let impact = db.check("a", &[1]).await;
    let tables: Vec<_> = impact
        .entries
        .iter()
        .map(|e| (e.table.as_str(), e.depth))
        .collect();
    assert_eq!(tables, vec![("b", 1), ("c", 2), ("d", 3)]);
    assert!(impact.limit_reached);
    assert_eq!(impact.max_depth, MAX_DEPTH);
    db.finish().await;
}

#[test]
fn skipping_the_selected_row_itself_compares_every_identity_column() {
    let staff = reference("staff", &["manager_id"], "staff", &["id"]);
    let sql = count_sql(
        &sqlite_dialect(),
        None,
        "staff",
        &[row(&[("id", json!(1))])],
        &[&staff],
        true,
    );
    assert_eq!(
        sql,
        "SELECT COUNT(*) FROM \"staff\" t1 WHERE EXISTS (SELECT 1 FROM \"staff\" t0 WHERE t0.\"id\" = t1.\"manager_id\" AND (t1.\"id\" <> t0.\"id\" OR t1.\"id\" IS NULL) AND (t0.\"id\" IN (1)))"
    );
    // A keyless table's identity can hold NULL, which can't tell the rows
    // apart: every referencing row is counted.
    let keyless = count_sql(
        &sqlite_dialect(),
        None,
        "staff",
        &[row(&[("id", json!(1)), ("manager_id", json!(null))])],
        &[&staff],
        true,
    );
    assert!(!keyless.contains("<>"), "{keyless}");
}

const SELF_REFERENCE_NO_ACTION: &str = "CREATE TABLE staff (id INTEGER PRIMARY KEY, manager INTEGER REFERENCES staff(id) ON DELETE NO ACTION)";

#[tokio::test]
async fn a_row_that_only_references_itself_does_not_block_its_own_delete() {
    let db = Db::new(&[SELF_REFERENCE_NO_ACTION, "INSERT INTO staff VALUES (1, 1)"]).await;

    let impact = db.check("staff", &[1]).await;
    assert!(
        !impact.blocked,
        "the row's reference to itself disappears with it: {:?}",
        impact.entries
    );
    assert!(impact.entries.is_empty(), "{:?}", impact.entries);
    db.delete("staff", &[1]).await.unwrap();
    assert_eq!(db.count("staff").await, 0);
    db.finish().await;
}

#[tokio::test]
async fn a_surviving_row_that_references_the_selected_row_still_blocks() {
    let db = Db::new(&[
        SELF_REFERENCE_NO_ACTION,
        "INSERT INTO staff VALUES (1, 1), (2, 1)",
    ])
    .await;

    let impact = db.check("staff", &[1]).await;
    assert!(impact.blocked);
    let staff = entry(&impact, "staff");
    assert_eq!(
        (staff.action, staff.rows, staff.depth),
        (DeleteAction::Block, 1, 1),
        "only row 2 survives the delete and references row 1"
    );
    assert!(db.delete("staff", &[1]).await.is_err());
    db.finish().await;
}

#[tokio::test]
async fn a_self_reference_is_counted_once_marked_as_a_cycle_and_reported_incomplete() {
    let db = Db::new(&[
        "CREATE TABLE staff (id INTEGER PRIMARY KEY, manager_id INTEGER REFERENCES staff(id) ON DELETE CASCADE)",
        "INSERT INTO staff VALUES (1, NULL), (2, 1), (3, 1), (4, 2)",
    ])
    .await;
    let impact = db.check("staff", &[1]).await;
    assert_eq!(impact.entries.len(), 1);
    let reports = &impact.entries[0];
    assert_eq!((reports.rows, reports.depth), (2, 1));
    assert!(reports.cycle);
    // Row 4 (manager 2) is deleted too, but the cycle is not followed, so the
    // result says it is incomplete.
    assert!(impact.limit_reached);
    db.finish().await;
}

#[tokio::test]
async fn more_rows_than_the_cap_are_checked_only_when_asked() {
    let db = Db::new(LIBRARY).await;
    let ids: Vec<i64> = (0..=ROW_CAP as i64).collect();
    let capped = check_with_driver(&db.driver, &db.params, &request("authors", &ids))
        .await
        .unwrap();
    assert_eq!(capped.status, DeleteImpactStatus::TooManyRows);
    assert!(capped.entries.is_empty());

    let mut forced = request("authors", &ids);
    forced.force = true;
    let impact = check_with_driver(&db.driver, &db.params, &forced)
        .await
        .unwrap();
    assert_eq!(impact.status, DeleteImpactStatus::Checked);
    assert_eq!(entry(&impact, "books").rows, 4);
    db.finish().await;
}

#[tokio::test]
async fn a_check_that_runs_past_the_timeout_reports_it() {
    let db = Db::new(LIBRARY).await;
    let impact = check_within(
        &db.driver,
        &db.params,
        &request("authors", &[1]),
        Duration::ZERO,
    )
    .await
    .unwrap();
    assert_eq!(impact.status, DeleteImpactStatus::TimedOut);
    assert!(impact.entries.is_empty());
    db.finish().await;
}

/// Several selected rows of a composite key: each row is one parenthesised
/// group, so a referencing row that matches only the second row's values is
/// counted once and a row matching neither is not counted.
#[tokio::test]
async fn composite_keys_of_several_rows_are_matched_row_by_row() {
    let db = Db::new(&[
        "CREATE TABLE orders (year INTEGER, no INTEGER, PRIMARY KEY (year, no))",
        "CREATE TABLE lines (id INTEGER PRIMARY KEY, order_year INTEGER, order_no INTEGER, FOREIGN KEY (order_year, order_no) REFERENCES orders(year, no) ON DELETE CASCADE)",
        "INSERT INTO orders VALUES (2025, 1), (2025, 2), (2026, 1), (2026, 2)",
        "INSERT INTO lines VALUES (1, 2025, 1), (2, 2025, 2), (3, 2026, 1), (4, 2026, 2), (5, 2026, 2)",
    ])
    .await;
    let rows = vec![
        row(&[("year", json!(2025)), ("no", json!(1))]),
        row(&[("year", json!(2026)), ("no", json!(2))]),
    ];
    let request = DeleteImpactRequest {
        rows: rows.clone(),
        ..request("orders", &[])
    };
    let impact = check_with_driver(&db.driver, &db.params, &request)
        .await
        .unwrap();
    let lines = entry(&impact, "lines");
    assert_eq!(lines.rows, 3);
    assert_eq!(lines.columns, vec!["order_year", "order_no"]);

    for pk in rows {
        db.driver
            .delete_record(&db.params, "orders", &pk, None)
            .await
            .unwrap();
    }
    assert_eq!(db.count("lines").await, 5 - 3);
    db.finish().await;
}

/// What a delete can change, following cascades without counting a row.
#[test]
fn the_reach_of_a_delete_follows_the_cascades() {
    let reach = |keys: &[(&str, &str, Option<&str>)]| {
        let mut by_table: HashMap<String, Vec<ForeignKey>> = HashMap::new();
        for (table, ref_table, action) in keys {
            let key = fk(&format!("to_{ref_table}"), "c", ref_table, "id", 1, *action);
            by_table.entry(table.to_string()).or_default().push(key);
        }
        let references = group_references(&by_table, None);
        let reach = reach_of(&references, "t", None, NameRule::Exact, Change::Delete);
        assert!(!reach.unknown);
        (reach.itself, reach.others.join(","))
    };
    let (cascade, set_null) = (Some("CASCADE"), Some("SET NULL"));
    let nothing = (false, String::new());
    assert_eq!(reach(&[]), nothing);
    assert_eq!(
        reach(&[("t", "t", Some("NO ACTION")), ("t", "u", cascade)]),
        nothing
    );
    assert_eq!(reach(&[("t", "t", cascade)]), (true, String::new()));
    assert_eq!(reach(&[("t", "t", set_null)]), (true, String::new()));
    // A row that is only emptied is where it ends.
    let keys = [
        ("b", "t", cascade),
        ("a", "b", set_null),
        ("c", "a", cascade),
    ];
    assert_eq!(reach(&keys), (false, "a,b".to_string()));
    // Back to the table through another one, and a cycle that isn't.
    assert_eq!(
        reach(&[("u", "t", cascade), ("t", "u", cascade)]),
        (true, "u".to_string())
    );
    let keys = [
        ("a", "t", cascade),
        ("a", "b", cascade),
        ("b", "a", cascade),
    ];
    assert_eq!(reach(&keys), (false, "a,b".to_string()));
}

/// `(table, column, referenced table, its column, ON DELETE, ON UPDATE)`
type Key<'a> = (&'a str, &'a str, &'a str, &'a str, &'a str, &'a str);

fn keys(keys: &[Key]) -> Vec<Reference> {
    let mut by_table: HashMap<String, Vec<ForeignKey>> = HashMap::new();
    for (table, column, ref_table, ref_column, on_delete, on_update) in keys {
        let name = format!("{column}_to_{ref_table}");
        let key = ForeignKey {
            on_update: Some(on_update.to_string()).filter(|rule| !rule.is_empty()),
            ..fk(&name, column, ref_table, ref_column, 1, Some(on_delete))
        };
        by_table.entry(table.to_string()).or_default().push(key);
    }
    group_references(&by_table, None)
}

/// A row that is only emptied, or given another value, has columns that others
/// can refer to.
#[test]
fn the_reach_goes_on_through_changed_columns() {
    let rule = NameRule::Exact;
    let after = |found: &[Key], change: Change| {
        let reach = reach_of(&keys(found), "t", None, rule, change);
        (reach.itself, reach.others.join(","), reach.unknown)
    };
    let back = |on_delete, on_update| {
        let found = [
            ("b", "id", "t", "id", on_delete, "NO ACTION"),
            ("t", "ref", "b", "id", "NO ACTION", on_update),
        ];
        after(&found, Change::Delete)
    };
    let b = || "b".to_string();
    assert_eq!(back("SET NULL", "CASCADE"), (true, b(), false));
    assert_eq!(back("SET DEFAULT", "SET NULL"), (true, b(), false));
    assert_eq!(back("SET NULL", "RESTRICT"), (false, b(), false));
    // Not reported, so it may lead back.
    assert_eq!(back("SET NULL", ""), (false, b(), true));
    // The row of `b` is gone: its columns don't change.
    assert_eq!(back("CASCADE", "CASCADE"), (false, b(), false));

    let codes = [
        ("t", "parent", "t", "code", "NO ACTION", "CASCADE"),
        ("u", "t_name", "t", "name", "NO ACTION", "SET NULL"),
        ("v", "u_id", "u", "id", "CASCADE", "CASCADE"),
    ];
    let update = |columns: &[&str]| {
        let columns = columns.iter().map(|name| name.to_string()).collect();
        after(&codes, Change::Update(columns))
    };
    assert_eq!(update(&["code"]), (true, String::new(), false));
    assert_eq!(update(&["Name"]), (false, "u".to_string(), false));
    assert_eq!(update(&["other"]), (false, String::new(), false));
    // SQLite doesn't name the primary key a key refers to.
    let unnamed = [("u", "t_id", "t", "", "NO ACTION", "CASCADE")];
    let any = after(&unnamed, Change::Update(vec!["other".to_string()]));
    assert_eq!(any, (false, "u".to_string(), false));
}

#[test]
fn a_rule_that_isnt_known_leaves_the_reach_open() {
    let own = |table: &str| {
        let mut by_table = HashMap::new();
        by_table.insert(table.to_string(), vec![fk("k", "c", "t", "id", 1, None)]);
        let references = group_references(&by_table, None);
        reach_of(&references, "t", None, NameRule::Exact, Change::Delete)
    };
    assert!(own("t").unknown && own("u").unknown);
}

#[test]
fn a_table_of_another_schema_is_named_with_it() {
    let mut key = reference("orders", &["t_id"], "t", &["id"]);
    key.schema = Some("shop".to_string());
    key.ref_schema = Some("app".to_string());
    let reach = reach_of(&[key], "t", Some("app"), NameRule::Exact, Change::Delete);
    assert_eq!(reach.others, ["shop.orders"]);
}
