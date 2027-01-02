use super::{
    alter_view, create_view, drop_view, get_all_columns_batch, get_columns, get_indexes,
    get_view_columns, get_view_definition, get_views, insert_record, parse_sqlite_index_columns,
    update_record,
};
use super::{sqlite_push_expected_where, sqlite_push_pk_where};
use crate::models::{ConnectionParams, DatabaseSelection};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use std::collections::HashMap;
use tempfile::NamedTempFile;

async fn setup_test_db() -> (ConnectionParams, NamedTempFile) {
    let file = NamedTempFile::new().expect("Failed to create temp file");
    let path = file
        .path()
        .to_str()
        .expect("temp path should be UTF-8")
        .to_string();

    let params = ConnectionParams {
        driver: "sqlite".to_string(),
        database: DatabaseSelection::Single(path.clone()),
        ..Default::default()
    };

    // Initialize DB with a table
    // Use .filename() to handle Windows paths correctly (avoids backslash issues in URLs)
    let options = SqliteConnectOptions::new()
        .filename(&path)
        .create_if_missing(true);

    let pool = SqlitePoolOptions::new()
        .connect_with(options)
        .await
        .expect("Failed to connect to test DB");

    sqlx::query("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)")
        .execute(&pool)
        .await
        .expect("Failed to create table");

    sqlx::query("INSERT INTO users (name) VALUES ('Alice'), ('Bob')")
        .execute(&pool)
        .await
        .expect("Failed to insert data");

    // Close this pool so the file isn't locked (though SQLite handles concurrent reads usually)
    pool.close().await;

    // We return the file handle too so it doesn't get deleted until the test ends
    (params, file)
}

#[tokio::test]
async fn metadata_names_cannot_execute_stacked_statements() {
    for operation in [
        "columns",
        "foreign_keys",
        "indexes",
        "batch_columns",
        "batch_foreign_keys",
        "view_columns",
    ] {
        for payload in [
            "nonexistent'); DROP TABLE users;--",
            "nonexistent'); PRAGMA user_version = 42;--",
        ] {
            let (params, _file) = setup_test_db().await;
            let pool = crate::pool_manager::get_sqlite_pool(&params).await.unwrap();

            let empty = match operation {
                "columns" => get_columns(&params, payload).await.unwrap().is_empty(),
                "foreign_keys" => super::get_foreign_keys(&params, payload)
                    .await
                    .unwrap()
                    .is_empty(),
                "indexes" => get_indexes(&params, payload).await.unwrap().is_empty(),
                "batch_columns" => get_all_columns_batch(&params, &[payload.to_string()])
                    .await
                    .unwrap()[payload]
                    .is_empty(),
                "batch_foreign_keys" => {
                    super::get_all_foreign_keys_batch(&params, &[payload.to_string()])
                        .await
                        .unwrap()[payload]
                        .is_empty()
                }
                "view_columns" => get_view_columns(&params, payload).await.unwrap().is_empty(),
                _ => unreachable!(),
            };
            assert!(empty, "{operation} should treat the entire name as data");
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
                .fetch_one(&pool)
                .await
                .unwrap_or_else(|error| panic!("{operation} executed {payload}: {error}"));
            assert_eq!(count, 2, "{operation} must preserve the original rows");
            let version: i64 = sqlx::query_scalar("PRAGMA user_version")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(version, 0, "{operation} must not execute {payload}");
        }
    }
}

#[tokio::test]
async fn metadata_supports_quoted_names_and_treats_index_names_as_data() {
    let (params, _file) = setup_test_db().await;
    let pool = crate::pool_manager::get_sqlite_pool(&params).await.unwrap();
    let table = "odd'table\";--";
    let view = "odd'view\";--";
    // Index names originate in sqlite_master, but must also be bound rather
    // than interpreted as SQL when their column metadata is fetched.
    let index = "idx'); DROP TABLE users;--";
    let quoted_table = super::escape_identifier(table);
    for statement in [
        format!("CREATE TABLE \"{quoted_table}\" (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id), label TEXT)"),
        format!("CREATE INDEX \"{}\" ON \"{quoted_table}\" (user_id, label)", super::escape_identifier(index)),
        format!("CREATE VIEW \"{}\" AS SELECT user_id, label FROM \"{quoted_table}\"", super::escape_identifier(view)),
    ] {
        sqlx::query(&statement).execute(&pool).await.unwrap();
    }

    let columns = get_columns(&params, table).await.unwrap();
    assert_eq!(
        columns
            .iter()
            .map(|column| column.name.as_str())
            .collect::<Vec<_>>(),
        ["id", "user_id", "label"]
    );
    assert!(columns[0].is_pk);
    let foreign_keys = super::get_foreign_keys(&params, table).await.unwrap();
    assert_eq!(foreign_keys.len(), 1);
    assert_eq!(foreign_keys[0].column_name, "user_id");
    assert_eq!(foreign_keys[0].ref_table, "users");
    assert_eq!(foreign_keys[0].ref_column, "id");

    let indexes = get_indexes(&params, table).await.unwrap();
    assert_eq!(indexes.len(), 2);
    for (position, column) in ["user_id", "label"].iter().enumerate() {
        let entry = indexes
            .iter()
            .find(|entry| entry.seq_in_index == position as i32)
            .unwrap();
        assert_eq!(entry.name, index);
        assert_eq!(entry.column_name, *column);
    }
    let batch_columns = get_all_columns_batch(&params, &[table.to_string()])
        .await
        .unwrap();
    assert_eq!(batch_columns[table].len(), 3);
    assert_eq!(batch_columns[table][1].name, "user_id");
    let batch_foreign_keys = super::get_all_foreign_keys_batch(&params, &[table.to_string()])
        .await
        .unwrap();
    assert_eq!(batch_foreign_keys[table].len(), 1);
    assert_eq!(batch_foreign_keys[table][0].ref_table, "users");
    let view_columns = get_view_columns(&params, view).await.unwrap();
    assert_eq!(
        view_columns
            .iter()
            .map(|column| column.name.as_str())
            .collect::<Vec<_>>(),
        ["user_id", "label"]
    );

    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(count, 2);
}

#[test]
fn test_parse_sqlite_index_columns() {
    assert_eq!(
        parse_sqlite_index_columns("CREATE INDEX i ON t (a, b, c)"),
        vec!["a", "b", "c"]
    );
    assert_eq!(
        parse_sqlite_index_columns("CREATE INDEX i ON t (lower(email))"),
        vec!["lower(email)"]
    );
    // Commas inside a function call are not split points.
    assert_eq!(
        parse_sqlite_index_columns("CREATE UNIQUE INDEX i ON t (id, coalesce(a, b), name)"),
        vec!["id", "coalesce(a, b)", "name"]
    );
    // A partial-index WHERE clause is not part of the column list.
    assert_eq!(
        parse_sqlite_index_columns("CREATE INDEX i ON t (a) WHERE a > 0"),
        vec!["a"]
    );
    // A parenthesis inside a quoted table name is not mistaken for the list.
    assert_eq!(
        parse_sqlite_index_columns("CREATE INDEX i ON \"weird(tbl\" (a, b)"),
        vec!["a", "b"]
    );
    assert!(parse_sqlite_index_columns("not an index statement").is_empty());
}

#[tokio::test]
async fn test_get_indexes_includes_expression_indexes() {
    let (params, _file) = setup_test_db().await;

    let path = params.database.primary().to_string();
    let options = SqliteConnectOptions::new().filename(&path);
    let pool = SqlitePoolOptions::new()
        .connect_with(options)
        .await
        .expect("connect to test DB");
    for stmt in [
        "CREATE INDEX idx_name ON users (name)",
        "CREATE INDEX idx_lower_name ON users (lower(name))",
        "CREATE INDEX idx_mixed ON users (id, lower(name))",
        "CREATE UNIQUE INDEX idx_partial_name ON users (name) WHERE id > 0",
    ] {
        sqlx::query(stmt)
            .execute(&pool)
            .await
            .expect("create index");
    }
    pool.close().await;

    let indexes = get_indexes(&params, "users")
        .await
        .expect("get_indexes should succeed");

    let find = |name: &str, seq: i32| {
        indexes
            .iter()
            .find(|i| i.name == name && i.seq_in_index == seq)
            .unwrap_or_else(|| panic!("missing index {name} at seq {seq}"))
    };

    // Plain column: rendered as its name, not flagged as an expression.
    let plain = find("idx_name", 0);
    assert_eq!(plain.column_name, "name");
    assert!(!plain.is_expression);

    // All-expression index is present with its expression text.
    let expr = find("idx_lower_name", 0);
    assert_eq!(expr.column_name, "lower(name)");
    assert!(expr.is_expression);

    // Mixed index keeps both the plain column and the expression column.
    let mixed_plain = find("idx_mixed", 0);
    assert_eq!(mixed_plain.column_name, "id");
    assert!(!mixed_plain.is_expression);
    let mixed_expr = find("idx_mixed", 1);
    assert_eq!(mixed_expr.column_name, "lower(name)");
    assert!(mixed_expr.is_expression);

    // A partial index is flagged; the others cover every row.
    assert!(find("idx_partial_name", 0).is_partial);
    assert!(!plain.is_partial && !expr.is_partial && !mixed_plain.is_partial);
}

#[tokio::test]
async fn test_view_lifecycle() {
    let (params, _file) = setup_test_db().await;

    // 1. Create View
    let view_name = "view_users";
    // Note: SQLite view definitions are stored as written
    let definition = "SELECT name FROM users";
    create_view(&params, view_name, definition)
        .await
        .expect("Failed to create view");

    // 2. Get Views
    let views = get_views(&params).await.expect("Failed to get views");
    assert_eq!(views.len(), 1);
    assert_eq!(views[0].name, view_name);

    // 3. Get View Definition
    let def = get_view_definition(&params, view_name)
        .await
        .expect("Failed to get definition");
    // SQLite stores the full "CREATE VIEW ..." statement in 'sql' column usually,
    // OR just the definition depending on normalization.
    // The get_view_definition implementation returns 'sql' column from sqlite_master.
    // It usually is "CREATE VIEW view_users AS SELECT name FROM users"
    assert!(def.to_uppercase().contains("CREATE VIEW"));
    assert!(def.to_uppercase().contains("SELECT NAME FROM USERS"));

    // 4. Get View Columns
    let cols = get_view_columns(&params, view_name)
        .await
        .expect("Failed to get columns");
    assert_eq!(cols.len(), 1);
    assert_eq!(cols[0].name, "name");

    // 5. Alter View (Drop & Recreate)
    let new_def = "SELECT id, name FROM users";
    alter_view(&params, view_name, new_def)
        .await
        .expect("Failed to alter view");

    let cols_after = get_view_columns(&params, view_name)
        .await
        .expect("Failed to get columns after alter");
    assert_eq!(cols_after.len(), 2);

    // 6. Drop View
    drop_view(&params, view_name)
        .await
        .expect("Failed to drop view");
    let views_final = get_views(&params).await.expect("Failed to get views final");
    assert_eq!(views_final.len(), 0);

    // Cleanup: Close the pool created by the functions (via pool_manager)
    crate::pool_manager::close_pool(&params).await;
}

#[tokio::test]
async fn test_get_columns_includes_generated_table_columns() {
    let (params, _file) = setup_test_db().await;

    let path = params.database.primary().to_string();
    let options = SqliteConnectOptions::new().filename(&path);
    let pool = SqlitePoolOptions::new()
        .connect_with(options)
        .await
        .expect("connect to test DB");

    sqlx::query(
        "CREATE TABLE generated_dates (
            udate INTEGER,
            display_date TEXT GENERATED ALWAYS AS (date(udate, 'unixepoch', '+12:00')) STORED
        )",
    )
    .execute(&pool)
    .await
    .expect("create generated column table");

    pool.close().await;

    let cols = get_columns(&params, "generated_dates")
        .await
        .expect("get table columns");

    let generated = cols
        .iter()
        .find(|col| col.name == "display_date")
        .expect("generated column should be visible through table metadata");
    assert_eq!(generated.data_type, "TEXT");
    assert!(generated.is_generated);

    let batch = get_all_columns_batch(&params, &["generated_dates".to_string()])
        .await
        .expect("get batch columns");
    let batch_generated = batch["generated_dates"]
        .iter()
        .find(|col| col.name == "display_date")
        .expect("generated column should be visible through batch metadata");
    assert!(batch_generated.is_generated);

    crate::pool_manager::close_pool(&params).await;
}

#[tokio::test]
async fn test_get_columns_excludes_hidden_virtual_table_columns() {
    let (params, _file) = setup_test_db().await;

    let path = params.database.primary().to_string();
    let options = SqliteConnectOptions::new().filename(&path);
    let pool = SqlitePoolOptions::new()
        .connect_with(options)
        .await
        .expect("connect to test DB");

    sqlx::query("CREATE VIRTUAL TABLE docs USING fts5(title, body)")
        .execute(&pool)
        .await
        .expect("create fts5 table");

    pool.close().await;

    let cols = get_columns(&params, "docs")
        .await
        .expect("get virtual table columns");
    let col_names: Vec<&str> = cols.iter().map(|col| col.name.as_str()).collect();
    assert_eq!(col_names, vec!["title", "body"]);

    let batch = get_all_columns_batch(&params, &["docs".to_string()])
        .await
        .expect("get batch columns");
    let batch_col_names: Vec<&str> = batch["docs"].iter().map(|col| col.name.as_str()).collect();
    assert_eq!(batch_col_names, vec!["title", "body"]);

    crate::pool_manager::close_pool(&params).await;
}

#[tokio::test]
async fn test_get_columns_reports_missing_default_as_none() {
    let (params, _file) = setup_test_db().await;

    let path = params.database.primary().to_string();
    let options = SqliteConnectOptions::new().filename(&path);
    let pool = SqlitePoolOptions::new()
        .connect_with(options)
        .await
        .expect("connect to test DB");

    sqlx::query(
        "CREATE TABLE defaults (
            plain TEXT,
            empty_text TEXT DEFAULT '',
            zero INTEGER DEFAULT 0,
            explicit_null TEXT DEFAULT NULL
        )",
    )
    .execute(&pool)
    .await
    .expect("create defaults table");

    pool.close().await;

    let expected = [
        ("plain", None),
        ("empty_text", Some("''")),
        ("zero", Some("0")),
        ("explicit_null", Some("NULL")),
    ];
    let cols = get_columns(&params, "defaults")
        .await
        .expect("get table columns");
    let batch = get_all_columns_batch(&params, &["defaults".to_string()])
        .await
        .expect("get batch columns");
    for columns in [&cols, &batch["defaults"]] {
        for (name, default) in expected {
            let col = columns
                .iter()
                .find(|col| col.name == name)
                .expect("column should be listed");
            assert_eq!(col.default_value.as_deref(), default, "{name}");
        }
    }

    crate::pool_manager::close_pool(&params).await;
}

#[tokio::test]
async fn test_generated_table_columns_are_not_inserted_or_updated() {
    let (params, _file) = setup_test_db().await;

    let path = params.database.primary().to_string();
    let options = SqliteConnectOptions::new().filename(&path);
    let pool = SqlitePoolOptions::new()
        .connect_with(options)
        .await
        .expect("connect to test DB");

    sqlx::query(
        "CREATE TABLE generated_dates (
            id INTEGER PRIMARY KEY,
            udate INTEGER,
            display_date TEXT GENERATED ALWAYS AS (date(udate, 'unixepoch', '+12:00')) STORED
        )",
    )
    .execute(&pool)
    .await
    .expect("create generated column table");

    sqlx::query("INSERT INTO generated_dates (id, udate) VALUES (1, 0)")
        .execute(&pool)
        .await
        .expect("insert base row");

    pool.close().await;

    let mut data = HashMap::new();
    data.insert("udate".to_string(), serde_json::json!(0));
    data.insert("display_date".to_string(), serde_json::json!("1970-01-01"));
    let insert_err = insert_record(&params, "generated_dates", data, 1024)
        .await
        .expect_err("generated columns should be rejected on insert");
    assert!(insert_err.contains("Cannot insert into generated column: display_date"));

    let mut pk_map = HashMap::new();
    pk_map.insert("id".to_string(), serde_json::json!(1));
    let update_err = update_record(
        &params,
        "generated_dates",
        &pk_map,
        "display_date",
        serde_json::json!("1970-01-01"),
        1024,
    )
    .await
    .expect_err("generated columns should be rejected on update");
    assert!(update_err.contains("Cannot update generated column: display_date"));

    crate::pool_manager::close_pool(&params).await;
}

#[tokio::test]
async fn update_record_with_expected_detects_conflicts_and_deletions() {
    let (params, _file) = setup_test_db().await;
    let path = params.database.primary().to_string();
    let pool = SqlitePoolOptions::new()
        .connect_with(SqliteConnectOptions::new().filename(&path))
        .await
        .expect("connect to test DB");

    sqlx::query("ALTER TABLE users ADD COLUMN note TEXT")
        .execute(&pool)
        .await
        .expect("add nullable note column");

    let mut pk_alice = HashMap::new();
    pk_alice.insert("id".to_string(), serde_json::json!(1));
    let expected_alice = HashMap::from([
        ("name".to_string(), serde_json::json!("Alice")),
        ("note".to_string(), serde_json::Value::Null),
    ]);

    // Non-conflicting update matching expected value and IS NULL succeeds with 1 row.
    let updated = super::update_record_with_expected(
        &params,
        "users",
        &pk_alice,
        "name",
        serde_json::json!("Alicia"),
        Some(&expected_alice),
        1024,
    )
    .await
    .expect("non-conflicting update should run");
    assert_eq!(updated, 1);

    // Stale expected value after server change returns 0 and leaves DB untouched.
    let conflict = super::update_record_with_expected(
        &params,
        "users",
        &pk_alice,
        "name",
        serde_json::json!("Alice-Overwrite"),
        Some(&HashMap::from([(
            "name".to_string(),
            serde_json::json!("Alice"),
        )])),
        1024,
    )
    .await
    .expect("conflicting update should not error");
    assert_eq!(conflict, 0);

    let persisted: (String,) = sqlx::query_as("SELECT name FROM users WHERE id = 1")
        .fetch_one(&pool)
        .await
        .expect("read user 1");
    assert_eq!(persisted.0, "Alicia");

    // Deleted row returns 0 affected rows.
    let deleted_pk = HashMap::from([("id".to_string(), serde_json::json!(999))]);
    let missing = super::update_record_with_expected(
        &params,
        "users",
        &deleted_pk,
        "name",
        serde_json::json!("Ghost"),
        Some(&HashMap::from([(
            "name".to_string(),
            serde_json::json!("Gone"),
        )])),
        1024,
    )
    .await
    .expect("missing row returns 0");
    assert_eq!(missing, 0);

    // Case-insensitive columns (`COLLATE NOCASE`): keep PK lookup semantics on
    // `pk_map`, but compare `expected_values` text case-sensitively (`COLLATE BINARY`).
    sqlx::query(
        "CREATE TABLE nocase_items (code TEXT PRIMARY KEY COLLATE NOCASE, note TEXT COLLATE NOCASE)",
    )
    .execute(&pool)
    .await
    .expect("create nocase_items");
    sqlx::query("INSERT INTO nocase_items (code, note) VALUES ('ABC', 'alice')")
        .execute(&pool)
        .await
        .expect("insert nocase item");

    let nocase_pk = HashMap::from([("code".to_string(), serde_json::json!("abc"))]);
    let case_conflict = super::update_record_with_expected(
        &params,
        "nocase_items",
        &nocase_pk,
        "note",
        serde_json::json!("Bob"),
        Some(&HashMap::from([(
            "note".to_string(),
            serde_json::json!("Alice"),
        )])),
        1024,
    )
    .await
    .expect("case-only expected drift must not error");
    assert_eq!(case_conflict, 0);

    let after_conflict: (String,) =
        sqlx::query_as("SELECT note FROM nocase_items WHERE code = 'ABC'")
            .fetch_one(&pool)
            .await
            .expect("read nocase note");
    assert_eq!(after_conflict.0, "alice");

    // Exact expected case matches while PK lookup keeps normal COLLATE NOCASE matching.
    let exact_update = super::update_record_with_expected(
        &params,
        "nocase_items",
        &nocase_pk,
        "note",
        serde_json::json!("Bob"),
        Some(&HashMap::from([(
            "note".to_string(),
            serde_json::json!("alice"),
        )])),
        1024,
    )
    .await
    .expect("exact expected case with NOCASE PK succeeds");
    assert_eq!(exact_update, 1);

    let after_update: (String,) =
        sqlx::query_as("SELECT note FROM nocase_items WHERE code = 'ABC'")
            .fetch_one(&pool)
            .await
            .expect("read updated nocase note");
    assert_eq!(after_update.0, "Bob");

    pool.close().await;
    crate::pool_manager::close_pool(&params).await;
}

#[tokio::test]
async fn keyless_rows_match_full_precision_real_values_from_json() {
    let (params, _file) = setup_test_db().await;
    let path = params.database.primary().to_string();
    let pool = SqlitePoolOptions::new()
        .connect_with(SqliteConnectOptions::new().filename(&path))
        .await
        .expect("connect to test DB");

    // Rows that differ only in a REAL value, as in a table without a
    // primary key, where the grid identifies a row by all of its values.
    sqlx::query("CREATE TABLE readings (sensor TEXT, value REAL)")
        .execute(&pool)
        .await
        .expect("create readings");
    let large = 1_766_966_400_123_456_768_f64;
    for value in [
        985.690_694_632_869_5,
        large,
        4_611_686_018_427_387_904.0,
        20.5,
    ] {
        sqlx::query("INSERT INTO readings VALUES ('t1', ?)")
            .bind(value)
            .execute(&pool)
            .await
            .expect("insert reading");
    }

    // The identity arrives as JSON text, with the shortest decimal the grid
    // received. It must parse back to the stored double, or `=` finds no row.
    // A whole number typed into the grid stays text until it is saved.
    for value in [
        "985.6906946328695",
        "1766966400123456800",
        r#""4611686018427388000""#,
    ] {
        let identity = |sensor: &str| -> HashMap<String, serde_json::Value> {
            serde_json::from_str(&format!(r#"{{"sensor":"{sensor}","value":{value}}}"#)).unwrap()
        };
        let updated = super::update_record(
            &params,
            "readings",
            &identity("t1"),
            "sensor",
            serde_json::json!("t2"),
            1024,
        )
        .await
        .expect("update by full identity");
        assert_eq!(updated, 1, "update {value}");

        let deleted = super::delete_record(&params, "readings", &identity("t2"))
            .await
            .expect("delete by full identity");
        assert_eq!(deleted, 1, "delete {value}");
    }

    let left: Vec<(String, f64)> = sqlx::query_as("SELECT sensor, value FROM readings")
        .fetch_all(&pool)
        .await
        .expect("read readings");
    assert_eq!(left, vec![("t1".to_string(), 20.5)]);
}

#[tokio::test]
async fn long_codes_with_leading_zeros_stay_text() {
    let (params, _file) = setup_test_db().await;
    let pool = SqlitePoolOptions::new()
        .connect_with(SqliteConnectOptions::new().filename(params.database.primary()))
        .await
        .expect("connect to test DB");
    sqlx::query("CREATE TABLE parcels (code TEXT PRIMARY KEY, old_code TEXT)")
        .execute(&pool)
        .await
        .expect("create parcels");

    let code = "012345678901234567";
    let row = HashMap::from([("code".to_string(), serde_json::json!(code))]);
    super::insert_record(&params, "parcels", row.clone(), 1024)
        .await
        .expect("insert parcel");
    super::update_record(
        &params,
        "parcels",
        &row,
        "old_code",
        serde_json::json!(code),
        1024,
    )
    .await
    .expect("update parcel");

    let stored: Vec<(String, String)> = sqlx::query_as("SELECT code, old_code FROM parcels")
        .fetch_all(&pool)
        .await
        .expect("read parcels");
    assert_eq!(stored, vec![(code.to_string(), code.to_string())]);
}

#[tokio::test]
async fn keyless_rows_match_infinite_real_values_and_the_same_word_as_text() {
    let (params, _file) = setup_test_db().await;
    let path = params.database.primary().to_string();
    let pool = SqlitePoolOptions::new()
        .connect_with(SqliteConnectOptions::new().filename(&path))
        .await
        .expect("connect to test DB");

    // Infinities reach the grid as "Infinity"; untyped `any_value` holds the
    // word or the double; a TEXT column counts "Inf" equal to infinity.
    sqlx::query("CREATE TABLE readings (sensor TEXT, value REAL, any_value, label TEXT)")
        .execute(&pool)
        .await
        .expect("create readings");
    sqlx::query(
        "INSERT INTO readings VALUES \
         ('t1', 9e999, 'Infinity', 'Infinity'), \
         ('t1', -9e999, 9e999, 'Infinity'), \
         ('t1', 1.5, 'Inf', 'Inf')",
    )
    .execute(&pool)
    .await
    .expect("insert readings");
    let identity = |values: [&str; 4]| -> HashMap<String, serde_json::Value> {
        ["sensor", "value", "any_value", "label"]
            .iter()
            .zip(values)
            .map(|(col, v)| (col.to_string(), serde_json::json!(v)))
            .collect()
    };

    // Each row is found by its own values.
    let row1 = identity(["t1", "Infinity", "Infinity", "Infinity"]);
    let updated = super::update_record(
        &params,
        "readings",
        &row1,
        "sensor",
        serde_json::json!("t2"),
        1024,
    )
    .await
    .expect("update the +Infinity row");
    assert_eq!(updated, 1);

    // Row 2's real infinity in `any_value` goes through the expected-value
    // check, which must also catch a stale value.
    let mut row2 = identity(["t1", "-Infinity", "Infinity", "Infinity"]);
    row2.remove("any_value");
    for (expected, changed) in [("-Infinity", 0), ("Infinity", 1)] {
        let expected = HashMap::from([("any_value".to_string(), serde_json::json!(expected))]);
        let updated = super::update_record_with_expected(
            &params,
            "readings",
            &row2,
            "sensor",
            serde_json::json!("t3"),
            Some(&expected),
            1024,
        )
        .await
        .expect("update the -Infinity row");
        assert_eq!(updated, changed, "expected {expected:?}");
    }

    // The text "Inf" in a TEXT column is not the word "Infinity".
    let deleted = super::delete_record(
        &params,
        "readings",
        &identity(["t1", "1.5", "Inf", "Infinity"]),
    )
    .await
    .expect("delete by a wrong word");
    assert_eq!(deleted, 0);

    let deleted = super::delete_record(
        &params,
        "readings",
        &identity(["t2", "Infinity", "Infinity", "Infinity"]),
    )
    .await
    .expect("delete the +Infinity row");
    assert_eq!(deleted, 1);

    let left: Vec<(String, String)> =
        sqlx::query_as("SELECT sensor, label FROM readings ORDER BY sensor")
            .fetch_all(&pool)
            .await
            .expect("read readings");
    assert_eq!(
        left,
        vec![
            ("t1".to_string(), "Inf".to_string()),
            ("t3".to_string(), "Infinity".to_string()),
        ]
    );
}

#[tokio::test]
async fn an_infinity_word_matching_both_kinds_of_row_changes_nothing() {
    let (params, _file) = setup_test_db().await;
    let path = params.database.primary().to_string();
    let pool = SqlitePoolOptions::new()
        .connect_with(SqliteConnectOptions::new().filename(&path))
        .await
        .expect("connect to test DB");

    // A REAL primary key can hold the word and the double as two rows.
    sqlx::query("CREATE TABLE keyed (k REAL PRIMARY KEY, n INTEGER, v BLOB)")
        .execute(&pool)
        .await
        .expect("create keyed");
    sqlx::query("INSERT INTO keyed VALUES ('Infinity', 1, x'01'), (9e999, 2, x'02')")
        .execute(&pool)
        .await
        .expect("insert keys");
    let key = HashMap::from([("k".to_string(), serde_json::json!("Infinity"))]);

    let deleted = super::delete_record(&params, "keyed", &key).await;
    assert!(deleted.unwrap_err().contains("stored differently"));
    let updated =
        super::update_record(&params, "keyed", &key, "n", serde_json::json!(3), 1024).await;
    assert!(updated.unwrap_err().contains("stored differently"));

    let blob = super::fetch_blob_column_as_data_url(&params, "keyed", "v", &key).await;
    assert!(blob.unwrap_err().contains("stored differently"));

    // A twin among the expected values is checked too.
    sqlx::query("CREATE TABLE notes (k TEXT, v)")
        .execute(&pool)
        .await
        .expect("create notes");
    sqlx::query("INSERT INTO notes VALUES ('a', 'Infinity'), ('a', 9e999)")
        .execute(&pool)
        .await
        .expect("insert notes");
    let by_k = HashMap::from([("k".to_string(), serde_json::json!("a"))]);
    let by_v = HashMap::from([("v".to_string(), serde_json::json!("Infinity"))]);
    let updated = super::update_record_with_expected(
        &params,
        "notes",
        &by_k,
        "k",
        serde_json::json!("b"),
        Some(&by_v),
        1024,
    )
    .await;
    assert!(updated.unwrap_err().contains("stored differently"));

    // An expected value that narrows it to one row lets the change through.
    let expected = HashMap::from([("n".to_string(), serde_json::json!(2))]);
    let updated = super::update_record_with_expected(
        &params,
        "keyed",
        &key,
        "n",
        serde_json::json!(3),
        Some(&expected),
        1024,
    )
    .await;
    assert_eq!(updated, Ok(1));

    let left: Vec<(i64,)> = sqlx::query_as("SELECT n FROM keyed ORDER BY n")
        .fetch_all(&pool)
        .await
        .expect("read keyed");
    assert_eq!(left, vec![(1,), (3,)]);
}

#[tokio::test]
async fn integer_keys_past_two_to_the_53_change_only_the_requested_row() {
    let (params, _file) = setup_test_db().await;
    let path = params.database.primary().to_string();
    let pool = SqlitePoolOptions::new()
        .connect_with(SqliteConnectOptions::new().filename(&path))
        .await
        .expect("connect to test DB");

    // Both keys round to the same double, 9007199254740992.0.
    sqlx::query("CREATE TABLE big_keys (k INTEGER PRIMARY KEY, n INTEGER)")
        .execute(&pool)
        .await
        .expect("create big_keys");
    sqlx::query("INSERT INTO big_keys VALUES (9007199254740992, 1), (9007199254740993, 2)")
        .execute(&pool)
        .await
        .expect("insert keys");

    // A raw JSON number, as an RPC or MCP client may send it.
    let key = HashMap::from([(
        "k".to_string(),
        serde_json::json!(9_007_199_254_740_993_i64),
    )]);
    let updated = super::update_record(&params, "big_keys", &key, "n", serde_json::json!(3), 1024)
        .await
        .expect("update by raw number");
    assert_eq!(updated, 1);
    // The text form, as the grid sends it.
    let key = HashMap::from([("k".to_string(), serde_json::json!("9007199254740992"))]);
    let deleted = super::delete_record(&params, "big_keys", &key)
        .await
        .expect("delete by text");
    assert_eq!(deleted, 1);

    let left: Vec<(i64, i64)> = sqlx::query_as("SELECT k, n FROM big_keys")
        .fetch_all(&pool)
        .await
        .expect("read big_keys");
    assert_eq!(left, vec![(9_007_199_254_740_993, 3)]);

    // In an untyped column, a REAL cell near that integer would be shown as
    // "9007199254740992", so it is no candidate for "9007199254740993".
    sqlx::query("CREATE TABLE loose (x, y)")
        .execute(&pool)
        .await
        .expect("create loose");
    sqlx::query(
        "INSERT INTO loose VALUES (9007199254740993, 'same'), (9007199254740992.0, 'same')",
    )
    .execute(&pool)
    .await
    .expect("insert loose");
    let row = HashMap::from([
        ("x".to_string(), serde_json::json!("9007199254740993")),
        ("y".to_string(), serde_json::json!("same")),
    ]);
    let updated = super::update_record(
        &params,
        "loose",
        &row,
        "y",
        serde_json::json!("changed"),
        1024,
    )
    .await
    .expect("update the integer row");
    assert_eq!(updated, 1);
    let rows: Vec<(String,)> = sqlx::query_as("SELECT y FROM loose ORDER BY typeof(x)")
        .fetch_all(&pool)
        .await
        .expect("read loose");
    assert_eq!(rows, vec![("changed".to_string(),), ("same".to_string(),)]);
}

mod sqlite_push_pk_where_tests {
    use super::*;

    #[test]
    fn single_column_generates_correct_predicate() {
        let mut pk_map = HashMap::new();
        pk_map.insert("id".to_string(), serde_json::json!(42));
        let mut qb = sqlx::QueryBuilder::<sqlx::Sqlite>::new("");
        sqlite_push_pk_where(&mut qb, &pk_map).unwrap();
        assert_eq!(qb.sql(), "\"id\" = ?");
    }

    #[test]
    fn composite_pk_columns_are_sorted_alphabetically() {
        let mut pk_map = HashMap::new();
        pk_map.insert("z_col".to_string(), serde_json::json!(1));
        pk_map.insert("a_col".to_string(), serde_json::json!(2));
        let mut qb = sqlx::QueryBuilder::<sqlx::Sqlite>::new("");
        sqlite_push_pk_where(&mut qb, &pk_map).unwrap();
        assert_eq!(qb.sql(), "\"a_col\" = ? AND \"z_col\" = ?");
    }

    #[test]
    fn empty_pk_map_is_rejected() {
        let pk_map: HashMap<String, serde_json::Value> = HashMap::new();
        let mut qb = sqlx::QueryBuilder::<sqlx::Sqlite>::new("");
        assert!(sqlite_push_pk_where(&mut qb, &pk_map).is_err());
    }

    // Keyless tables (#598) identify rows by all comparable columns, so a
    // pk_map entry may legitimately be NULL and must render as IS NULL.
    #[test]
    fn null_value_renders_is_null_without_binding() {
        let mut pk_map = HashMap::new();
        pk_map.insert("a_col".to_string(), serde_json::Value::Null);
        pk_map.insert("b_col".to_string(), serde_json::json!("alice"));
        let mut qb = sqlx::QueryBuilder::<sqlx::Sqlite>::new("");
        sqlite_push_pk_where(&mut qb, &pk_map).unwrap();
        assert_eq!(qb.sql(), "\"a_col\" IS NULL AND \"b_col\" = ?");
    }

    #[test]
    fn bool_value_binds_with_equality() {
        let mut pk_map = HashMap::new();
        pk_map.insert("flag".to_string(), serde_json::json!(true));
        let mut qb = sqlx::QueryBuilder::<sqlx::Sqlite>::new("");
        sqlite_push_pk_where(&mut qb, &pk_map).unwrap();
        assert_eq!(qb.sql(), "\"flag\" = ?");
    }

    #[test]
    fn double_quote_in_column_name_is_escaped() {
        let mut pk_map = HashMap::new();
        pk_map.insert("a\"b".to_string(), serde_json::json!(1));
        let mut qb = sqlx::QueryBuilder::<sqlx::Sqlite>::new("");
        sqlite_push_pk_where(&mut qb, &pk_map).unwrap();
        assert_eq!(qb.sql(), "\"a\"\"b\" = ?");
    }

    #[test]
    fn expected_text_predicate_appends_collate_binary_and_keeps_pk_normal() {
        let pk_map = HashMap::from([("code".to_string(), serde_json::json!("abc"))]);
        let expected = HashMap::from([
            ("code".to_string(), serde_json::json!("abc")),
            ("note".to_string(), serde_json::json!("Alice")),
            ("empty".to_string(), serde_json::Value::Null),
        ]);
        let mut qb = sqlx::QueryBuilder::<sqlx::Sqlite>::new("");
        sqlite_push_pk_where(&mut qb, &pk_map).unwrap();
        sqlite_push_expected_where(&mut qb, &pk_map, &expected).unwrap();
        assert_eq!(
            qb.sql(),
            "\"code\" = ? AND \"empty\" IS NULL AND \"note\" = ? COLLATE BINARY"
        );
    }
}

#[tokio::test]
async fn read_only_query_returns_rows() {
    let (params, _file) = setup_test_db().await;
    let result =
        super::execute_read_only_query(&params, "SELECT name FROM users ORDER BY id", None, 1)
            .await
            .expect("a read runs in read-only mode");
    assert_eq!(result.rows.len(), 2);
}

#[tokio::test]
async fn read_only_query_rejects_writes() {
    let (params, _file) = setup_test_db().await;
    for write in [
        "INSERT INTO users (name) VALUES ('Mallory')",
        "UPDATE users SET name = 'x' WHERE id = 2",
        "CREATE TABLE stolen (id INTEGER)",
        "PRAGMA user_version = 42",
    ] {
        assert!(
            super::execute_read_only_query(&params, write, None, 1)
                .await
                .is_err(),
            "{write} must be rejected"
        );
    }
    let users = super::execute_query(&params, "SELECT COUNT(*) FROM users", None, 1)
        .await
        .expect("count users");
    assert_eq!(users.rows[0][0], serde_json::json!(2));
    let version = super::execute_query(&params, "PRAGMA user_version", None, 1)
        .await
        .expect("read user_version");
    assert_eq!(version.rows[0][0], serde_json::json!(0));
}

#[tokio::test]
async fn read_only_query_does_not_leak_into_the_pool() {
    let (params, _file) = setup_test_db().await;
    // Fail once and succeed once, then make sure ordinary writes still work
    // on whatever pooled connection comes next.
    let _ = super::execute_read_only_query(&params, "DELETE FROM users", None, 1).await;
    let _ = super::execute_read_only_query(&params, "SELECT 1", None, 1).await;
    for _ in 0..3 {
        super::execute_query(
            &params,
            "INSERT INTO users (name) VALUES ('Carol')",
            None,
            1,
        )
        .await
        .expect("writes still work after a read-only query");
    }
}

#[tokio::test]
async fn bundled_sqlite_is_at_least_3_54() {
    let (params, _file) = setup_test_db().await;
    let result = super::execute_query(&params, "SELECT sqlite_version()", None, 1)
        .await
        .expect("read sqlite_version()");
    let version = result.rows[0][0]
        .as_str()
        .expect("sqlite_version() returns text")
        .to_string();
    let parts: Vec<u32> = version
        .split('.')
        .map(|part| part.parse().expect("numeric version part"))
        .collect();
    assert!(
        parts[..] >= [3, 54, 0][..],
        "bundled SQLite {version} predates the date \"end of\" modifier (3.54.0)"
    );
}

#[tokio::test]
async fn date_end_of_modifier() {
    let (params, _file) = setup_test_db().await;
    for (sql, expected) in [
        (
            "SELECT date('2026-06-15', 'end of year')",
            serde_json::json!("2026-12-31"),
        ),
        (
            "SELECT date('2026-06-15', 'end of month')",
            serde_json::json!("2026-06-30"),
        ),
    ] {
        let result = super::execute_query(&params, sql, None, 1)
            .await
            .unwrap_or_else(|e| panic!("{sql} failed: {e}"));
        assert_eq!(result.rows[0][0], expected, "{sql}");
    }
}

#[tokio::test]
async fn if_function_accepts_multiple_branches() {
    let (params, _file) = setup_test_db().await;
    for (sql, expected) in [
        ("SELECT if(1, 1, 0, 1, 0)", serde_json::json!(1)),
        ("SELECT if(0, 1, 0, 2, 9)", serde_json::json!(9)),
        ("SELECT iif(0, 'a')", serde_json::Value::Null),
        ("SELECT iif(1, 'a', 'b')", serde_json::json!("a")),
    ] {
        let result = super::execute_query(&params, sql, None, 1)
            .await
            .unwrap_or_else(|e| panic!("{sql} failed: {e}"));
        assert_eq!(result.rows[0][0], expected, "{sql}");
    }
}

#[tokio::test]
async fn pages_a_query_whose_limit_or_offset_is_an_expression() {
    // SQLite takes any scalar expression as the LIMIT count or the OFFSET. The
    // page clause used to be appended after such a clause, and two LIMITs are
    // a syntax error.
    let (params, _file) = setup_test_db().await;
    const NUMBERS: &str = "SELECT value AS n FROM json_each('[1,2,3,4,5,6,7]') ORDER BY n";
    for (clause, rows) in [
        // A plain number, which the page clause replaces.
        ("LIMIT 5", &[1, 2, 3, 4, 5][..]),
        ("LIMIT 2+3", &[1, 2, 3, 4, 5]),
        ("LIMIT 5 OFFSET 1+1", &[3, 4, 5, 6, 7]),
        ("LIMIT (SELECT count(*) + 1 FROM users)", &[1, 2, 3]),
        // The offset is a number and the count is not.
        ("LIMIT 2*2 OFFSET 1", &[2, 3, 4, 5]),
        // The offset, count form.
        ("LIMIT 1+1, 2+3", &[3, 4, 5, 6, 7]),
        // A sign against the keyword: no limit, from the sixth row.
        ("LIMIT-1 OFFSET 5", &[6, 7]),
        // A statement terminator and a comment after the clause.
        ("LIMIT 2+3;\n-- five", &[1, 2, 3, 4, 5]),
    ] {
        let sql = format!("{NUMBERS} {clause}");
        for page in 1..=3u32 {
            let result = super::execute_query(&params, &sql, Some(2), page)
                .await
                .unwrap_or_else(|e| panic!("{sql}, page {page}: {e}"));
            let start = ((page - 1) * 2) as usize;
            let expected: Vec<_> = rows
                .iter()
                .skip(start)
                .take(2)
                .map(|n| serde_json::json!(n))
                .collect();
            let got: Vec<_> = result.rows.iter().map(|row| row[0].clone()).collect();
            assert_eq!(got, expected, "{sql}, page {page}");
            let pagination = result.pagination.expect("a paged result");
            assert_eq!(
                pagination.has_more,
                rows.len() > start + 2,
                "{sql}, page {page}"
            );
        }
    }
}

#[tokio::test]
async fn an_expression_limit_keeps_the_column_names_of_the_query() {
    // The query runs as written: SQLite names `ID` and `u.Name` after the
    // table's columns and leaves the repeated one alone.
    let (params, _file) = setup_test_db().await;
    let plain = "SELECT ID, u.Name, id FROM users u ORDER BY id LIMIT 2";
    let computed = "SELECT ID, u.Name, id FROM users u ORDER BY id LIMIT 1+1";
    let expected = super::execute_query(&params, plain, Some(5), 1)
        .await
        .expect("a plain LIMIT");
    let result = super::execute_query(&params, computed, Some(5), 1)
        .await
        .unwrap_or_else(|e| panic!("{computed} failed: {e}"));
    assert_eq!(result.columns, ["id", "name", "id"]);
    assert_eq!(result.columns, expected.columns);
    assert_eq!(result.rows, expected.rows);
}

#[tokio::test]
async fn an_expression_limit_keeps_the_error_sqlite_gives_it() {
    let (params, _file) = setup_test_db().await;
    let err = super::execute_query(&params, "SELECT id FROM users LIMIT 'two'", Some(5), 1)
        .await
        .expect_err("a LIMIT that is not an integer");
    assert!(err.contains("datatype mismatch"), "{err}");
}

/// Pages `sql` two rows at a time and checks that the pages, and `has_more`
/// on each, walk exactly `rows`.
async fn assert_pages_of_two(params: &ConnectionParams, sql: &str, rows: &[i64]) {
    for page in 1..=rows.len().div_ceil(2) as u32 {
        let result = super::execute_query(params, sql, Some(2), page)
            .await
            .unwrap_or_else(|e| panic!("{sql}, page {page}: {e}"));
        let start = (page as usize - 1) * 2;
        let expected: Vec<_> = rows
            .iter()
            .skip(start)
            .take(2)
            .map(|n| serde_json::json!(n))
            .collect();
        let got: Vec<_> = result.rows.iter().map(|row| row[0].clone()).collect();
        assert_eq!(got, expected, "{sql}, page {page}");
        assert_eq!(
            result.pagination.expect("a paged result").has_more,
            rows.len() > start + 2,
            "{sql}, page {page}"
        );
    }
}

#[tokio::test]
async fn pages_a_union_whose_limit_is_an_expression() {
    let (params, _file) = setup_test_db().await;
    let sql = "SELECT value AS n FROM json_each('[1,2,3]') \
               UNION SELECT value FROM json_each('[4,5,6,7]') ORDER BY n LIMIT 2+3";
    assert_pages_of_two(&params, sql, &[1, 2, 3, 4, 5]).await;
}

#[tokio::test]
async fn pages_a_limit_glued_to_a_leading_dot_number() {
    // SQLite ends the keyword at the first character that cannot be part of
    // a name: `LIMIT.5*10` is a limit of five rows.
    let (params, _file) = setup_test_db().await;
    let sql = "SELECT value AS n FROM json_each('[1,2,3,4,5,6,7]') ORDER BY n LIMIT.5*10";
    assert_pages_of_two(&params, sql, &[1, 2, 3, 4, 5]).await;
}

#[tokio::test]
async fn a_limit_glued_to_a_bind_parameter_keeps_the_error_sqlite_gives_it() {
    // Nothing is bound, so `?1` is NULL and SQLite rejects the count.
    let (params, _file) = setup_test_db().await;
    let err = super::execute_query(&params, "SELECT id FROM users LIMIT?1", Some(5), 1)
        .await
        .expect_err("an unbound LIMIT");
    assert!(err.contains("datatype mismatch"), "{err}");
}

#[tokio::test]
async fn pages_a_query_with_a_quote_in_a_bracket_quoted_name() {
    // SQLite reads `[...]` as a quoted name, so the apostrophe is part of it:
    // the LIMIT after the name is the query's own, and a comment after it is
    // still a comment.
    let (params, _file) = setup_test_db().await;
    const NUMBERS: &str = "SELECT value AS [it's] FROM json_each('[1,2,3,4,5,6,7]') ORDER BY 1";
    assert_pages_of_two(&params, &format!("{NUMBERS} LIMIT 5"), &[1, 2, 3, 4, 5]).await;
    assert_pages_of_two(
        &params,
        &format!("{NUMBERS} -- every row"),
        &[1, 2, 3, 4, 5, 6, 7],
    )
    .await;
    // The same with a parenthesis in the name, inside a subquery.
    let nested = "SELECT * FROM (SELECT value AS [a(b] FROM json_each('[1,2,3,4,5,6,7]')) \
                  ORDER BY 1 LIMIT 3";
    assert_pages_of_two(&params, nested, &[1, 2, 3]).await;
}

#[tokio::test]
async fn pages_a_limit_written_after_a_parameter() {
    // Nothing is bound, so `?` is NULL. The LIMIT written against it is the
    // query's own.
    let (params, _file) = setup_test_db().await;
    let sql = "SELECT value AS n FROM json_each('[1,2,3,4,5,6,7]') ORDER BY n, ?LIMIT 5";
    assert_pages_of_two(&params, sql, &[1, 2, 3, 4, 5]).await;
}

#[tokio::test]
async fn pages_a_query_that_ends_in_an_unclosed_block_comment() {
    // SQLite reads a `/*` that is never closed as a comment up to the end of
    // the statement, so a page clause appended after it is never read.
    let (params, _file) = setup_test_db().await;
    let sql = "SELECT value AS n FROM json_each('[1,2,3,4,5,6,7]') ORDER BY n /* every row";
    assert_pages_of_two(&params, sql, &[1, 2, 3, 4, 5, 6, 7]).await;
}

#[tokio::test]
async fn an_unclosed_block_comment_keeps_the_pages_that_were_right() {
    // These paged before the comment was looked for: the first ran as
    // written because of the word in its name, the second has its own LIMIT.
    let (params, _file) = setup_test_db().await;
    let named = "SELECT value AS [my limit x] FROM json_each('[1,2,3,4,5,6,7]') ORDER BY 1 \
                 /* every row";
    assert_pages_of_two(&params, named, &[1, 2, 3, 4, 5, 6, 7]).await;
    let limited = "SELECT value AS n FROM json_each('[1,2,3,4,5,6,7]') ORDER BY n LIMIT 5 \
                   /* five rows";
    assert_pages_of_two(&params, limited, &[1, 2, 3, 4, 5]).await;
}

#[tokio::test]
async fn pages_a_query_with_a_bracket_in_a_parameter_suffix() {
    // SQLite reads `$1([)` as one parameter, unbound here and so NULL. The
    // `[` in its suffix does not start a name, and a quote does not start a
    // string.
    let (params, _file) = setup_test_db().await;
    const NUMBERS: &str = "SELECT value AS n FROM json_each('[1,2,3,4,5,6,7]') ORDER BY n, $1([)";
    assert_pages_of_two(&params, &format!("{NUMBERS} LIMIT 5"), &[1, 2, 3, 4, 5]).await;
    assert_pages_of_two(
        &params,
        &format!("{NUMBERS} -- every row"),
        &[1, 2, 3, 4, 5, 6, 7],
    )
    .await;
    let quoted = "SELECT value AS n FROM json_each('[1,2,3,4,5,6,7]') ORDER BY n, $1(') LIMIT 5";
    assert_pages_of_two(&params, quoted, &[1, 2, 3, 4, 5]).await;
}

mod query_timeout {
    use super::setup_test_db;
    use std::time::{Duration, Instant};

    /// Counts to a few hundred million: tens of seconds of pure VM work, so a
    /// stop that never lands shows as a timeout here rather than a hang.
    const SLOW_COUNT: &str = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 300000000) SELECT count(*) FROM c";

    /// The same count inside an INSERT, which holds the write lock while it runs.
    const SLOW_WRITE: &str = "INSERT INTO users (name) SELECT 'Zed' WHERE (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 300000000) SELECT count(*) FROM c) > 0";

    const STOPPED: &str = "Query stopped after 1 s by the connection's query timeout";
    const NOT_RUN: &str = "Not run: an earlier statement was stopped by the query timeout";

    #[test]
    fn the_driver_offers_the_query_timeout_field() {
        use crate::drivers::driver_trait::DatabaseDriver as _;
        let driver = super::super::SqliteDriver::new();
        assert!(driver.manifest().capabilities.query_timeout);
    }

    #[tokio::test]
    async fn stops_a_statement_that_runs_past_the_timeout() {
        let (mut params, _file) = setup_test_db().await;
        params.query_timeout_secs = Some(1);

        let started = Instant::now();
        let err = super::super::execute_query(&params, SLOW_COUNT, None, 1)
            .await
            .expect_err("the count runs past the timeout");

        assert_eq!(err, STOPPED);
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "{:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn a_stopped_write_leaves_nothing_behind() {
        let (mut params, _file) = setup_test_db().await;
        params.query_timeout_secs = Some(1);

        let err = super::super::execute_query(&params, SLOW_WRITE, None, 1)
            .await
            .expect_err("the insert runs past the timeout");
        assert_eq!(err, STOPPED);

        let users = super::super::execute_query(&params, "SELECT COUNT(*) FROM users", None, 1)
            .await
            .expect("count users");
        assert_eq!(users.rows[0][0], serde_json::json!(2));
    }

    #[tokio::test]
    async fn a_batch_stops_after_a_statement_is_stopped() {
        let (mut params, _file) = setup_test_db().await;
        params.query_timeout_secs = Some(1);
        let queries = [
            SLOW_COUNT.to_string(),
            "SELECT COUNT(*) FROM users".to_string(),
        ];

        let results = super::super::execute_batch(&params, &queries, None, 1, None)
            .await
            .expect("batch runs");

        assert_eq!(results.len(), 2);
        assert_eq!(results[0].error.as_deref(), Some(STOPPED));
        assert_eq!(results[1].error.as_deref(), Some(NOT_RUN));
        assert!(results[1].result.is_none());
    }

    #[tokio::test]
    async fn a_stopped_write_in_a_transaction_does_not_leave_later_writes_committed() {
        let (mut params, _file) = setup_test_db().await;
        params.query_timeout_secs = Some(1);
        let queries = [
            "BEGIN".to_string(),
            "INSERT INTO users (name) VALUES ('A')".to_string(),
            SLOW_WRITE.to_string(),
            "INSERT INTO users (name) VALUES ('B')".to_string(),
            "COMMIT".to_string(),
        ];

        let results = super::super::execute_batch(&params, &queries, None, 1, None)
            .await
            .expect("batch runs");

        assert_eq!(results.len(), 5);
        assert_eq!(results[2].error.as_deref(), Some(STOPPED));
        assert_eq!(results[3].error.as_deref(), Some(NOT_RUN));
        assert_eq!(results[4].error.as_deref(), Some(NOT_RUN));

        let names = super::super::execute_query(
            &params,
            "SELECT COUNT(*) FROM users WHERE name IN ('A', 'B')",
            None,
            1,
        )
        .await
        .expect("count");
        assert_eq!(names.rows[0][0], serde_json::json!(0));
    }

    /// A read stopped after a write inside the batch's transaction leaves
    /// the transaction open, and the batch never reaches its COMMIT. The
    /// connection must not go back to the pool holding the write lock.
    #[tokio::test]
    async fn a_stopped_read_after_a_write_rolls_back_the_open_transaction() {
        use sqlx::Connection as _;
        let (mut params, _file) = setup_test_db().await;
        params.query_timeout_secs = Some(1);
        let queries = [
            "BEGIN".to_string(),
            "INSERT INTO users (name) VALUES ('A')".to_string(),
            SLOW_COUNT.to_string(),
            "COMMIT".to_string(),
        ];

        let results = super::super::execute_batch(&params, &queries, None, 1, None)
            .await
            .expect("batch runs");
        assert_eq!(results[2].error.as_deref(), Some(STOPPED));
        assert_eq!(results[3].error.as_deref(), Some(NOT_RUN));

        let path = match &params.database {
            super::DatabaseSelection::Single(path) => path.clone(),
            other => panic!("unexpected database selection: {other:?}"),
        };
        let mut fresh = sqlx::SqliteConnection::connect_with(
            &super::SqliteConnectOptions::new()
                .filename(&path)
                .busy_timeout(Duration::from_secs(1)),
        )
        .await
        .expect("open a fresh connection");
        sqlx::query("INSERT INTO users (name) VALUES ('Carol')")
            .execute(&mut fresh)
            .await
            .expect("a fresh connection can write");
        fresh.close().await.expect("close the fresh connection");

        let rows = super::super::execute_query(
            &params,
            "SELECT COUNT(*) FROM users WHERE name = 'A'",
            None,
            1,
        )
        .await
        .expect("count");
        assert_eq!(rows.rows[0][0], serde_json::json!(0));
    }

    #[tokio::test]
    async fn stops_a_read_only_query_and_keeps_the_pool_writable() {
        let (mut params, _file) = setup_test_db().await;
        params.query_timeout_secs = Some(1);

        let err = super::super::execute_read_only_query(&params, SLOW_COUNT, None, 1)
            .await
            .expect_err("the count runs past the timeout");
        assert_eq!(err, STOPPED);

        for _ in 0..6 {
            super::super::execute_query(
                &params,
                "INSERT INTO users (name) VALUES ('Carol')",
                None,
                1,
            )
            .await
            .expect("writes still work after a stopped read-only query");
        }
    }

    #[tokio::test]
    async fn a_fast_statement_is_not_touched_by_the_timeout() {
        let (mut params, _file) = setup_test_db().await;
        params.query_timeout_secs = Some(1);

        for _ in 0..8 {
            let users =
                super::super::execute_query(&params, "SELECT name FROM users ORDER BY id", None, 1)
                    .await
                    .expect("a fast query runs");
            assert_eq!(users.rows.len(), 2);
        }
    }

    /// Stop drops the run's future. The statement behind it must end too:
    /// otherwise the INSERT keeps the write lock and the next write waits
    /// out the busy timeout and fails with "database is locked".
    #[tokio::test]
    async fn stop_ends_the_statement_and_frees_the_write_lock() {
        let (params, _file) = setup_test_db().await;

        let running = {
            let params = params.clone();
            tokio::spawn(
                async move { super::super::execute_query(&params, SLOW_WRITE, None, 1).await },
            )
        };
        tokio::time::sleep(Duration::from_millis(500)).await;
        running.abort();
        let _ = running.await;

        let write = tokio::time::timeout(
            Duration::from_secs(3),
            super::super::execute_query(
                &params,
                "INSERT INTO users (name) VALUES ('Carol')",
                None,
                1,
            ),
        )
        .await
        .expect("the write does not wait on the stopped statement");
        write.expect("the write succeeds");
    }

    #[tokio::test]
    async fn transactional_batch_rolls_back_all_batches_on_error() {
        let (params, _file) = setup_test_db().await;
        let signal = crate::commands::TransactionalCancelSignal::new();

        // Force a SQL failure in batch 2 after batch 1 inserts two rows.
        let batches = vec![
            "INSERT INTO users (id, name) VALUES (10, 'First'), (11, 'Second')".to_string(),
            "INSERT INTO users (id, name) VALUES (10, 'DuplicateId')".to_string(),
        ];

        let err = super::super::execute_transactional_batch(&params, &batches, &signal, None)
            .await
            .unwrap_err();
        assert!(
            err.to_lowercase().contains("unique") || err.to_lowercase().contains("constraint"),
            "unexpected error: {err}"
        );

        let rows = super::super::execute_query(&params, "SELECT COUNT(*) FROM users", None, 1)
            .await
            .expect("count query succeeds after rollback");
        assert_eq!(rows.rows[0][0], serde_json::json!(2));
    }

    #[tokio::test]
    async fn transactional_batch_cancels_after_first_batch_and_concurrent_query_survives() {
        let (params, _file) = setup_test_db().await;
        let signal = std::sync::Arc::new(crate::commands::TransactionalCancelSignal::new());
        let first_batch_done = std::sync::Arc::new(tokio::sync::Notify::new());
        let progress_notify = first_batch_done.clone();

        let progress: Box<crate::drivers::driver_trait::TransactionalProgressFn> =
            Box::new(move |completed, _total| {
                if completed == 1 {
                    progress_notify.notify_one();
                }
            });

        let batches = vec![
            "INSERT INTO users (name) VALUES ('Temp1'), ('Temp2')".to_string(),
            SLOW_WRITE.to_string(),
        ];

        let tx_params = params.clone();
        let tx_signal = signal.clone();
        let tx_task = tokio::spawn(async move {
            super::super::execute_transactional_batch(
                &tx_params,
                &batches,
                &tx_signal,
                Some(&*progress),
            )
            .await
        });

        first_batch_done.notified().await;

        // Run a concurrent read on the same database simulating a second tab query.
        let concurrent_params = params.clone();
        let concurrent_query = tokio::spawn(async move {
            super::super::execute_query(
                &concurrent_params,
                "SELECT name FROM users ORDER BY id",
                None,
                1,
            )
            .await
        });

        // Cancel only the generator's transactional signal after batch 1 finished.
        tokio::time::sleep(Duration::from_millis(100)).await;
        signal.cancel();

        let tx_outcome = tx_task
            .await
            .expect("tx task joins")
            .expect("rollback completes cleanly without error");
        assert!(tx_outcome.cancelled);
        assert_eq!(tx_outcome.rollback_error, None);

        let concurrent_res = concurrent_query
            .await
            .expect("concurrent query task joins")
            .expect("second-tab query survives generator cancel");
        assert_eq!(concurrent_res.rows.len(), 2);

        let count_res = super::super::execute_query(&params, "SELECT COUNT(*) FROM users", None, 1)
            .await
            .expect("count succeeds");
        assert_eq!(count_res.rows[0][0], serde_json::json!(2));
    }

    #[tokio::test]
    async fn transactional_batch_reports_actual_affected_rows_for_on_conflict_ignore() {
        let (params, _file) = setup_test_db().await;
        super::super::execute_query(
            &params,
            "CREATE TABLE uniq_items (id INTEGER PRIMARY KEY, code TEXT UNIQUE ON CONFLICT IGNORE)",
            None,
            1,
        )
        .await
        .expect("create uniq_items");

        let signal = crate::commands::TransactionalCancelSignal::new();
        let batches =
            vec!["INSERT INTO uniq_items (code) VALUES ('dup'), ('dup'), ('fresh')".to_string()];
        let result = super::super::execute_transactional_batch(&params, &batches, &signal, None)
            .await
            .expect("batch succeeds");
        assert!(!result.cancelled);
        assert_eq!(result.completed_batches, 1);
        assert_eq!(result.affected_rows, Some(2));
    }

    #[tokio::test]
    async fn transactional_batch_reports_actual_affected_rows_for_cte_inserts() {
        let (params, _file) = setup_test_db().await;
        super::super::execute_query(
            &params,
            "CREATE TABLE cte_items (id INTEGER PRIMARY KEY, code TEXT UNIQUE ON CONFLICT IGNORE)",
            None,
            1,
        )
        .await
        .expect("create cte_items");

        let signal = crate::commands::TransactionalCancelSignal::new();
        // Mix a CTE write, a zero-row read/CTE select, and an ignored CTE insert
        // so both genuine CTE write counts and zero-row ignored inserts are verified
        // against the persisted row count.
        let batches = vec![
            "WITH src(code) AS (VALUES ('alpha'), ('beta'), ('alpha')) INSERT INTO cte_items (code) SELECT code FROM src".to_string(),
            "WITH noop AS (SELECT 1) SELECT * FROM noop".to_string(),
            "SELECT * FROM cte_items WHERE 1 = 0".to_string(),
            "WITH dup(code) AS (VALUES ('alpha'), ('beta')) INSERT OR IGNORE INTO cte_items (code) SELECT code FROM dup".to_string(),
        ];
        let result = super::super::execute_transactional_batch(&params, &batches, &signal, None)
            .await
            .expect("cte batch succeeds");
        assert!(!result.cancelled);
        assert_eq!(result.completed_batches, 4);

        let count_res =
            super::super::execute_query(&params, "SELECT COUNT(*) FROM cte_items", None, 1)
                .await
                .expect("count cte_items");
        assert_eq!(count_res.rows[0][0], serde_json::json!(2));
        assert_eq!(result.affected_rows, Some(2));

        // A standalone ignored WITH ... INSERT must genuinely report 0 rows.
        let ignored_only = vec![
            "WITH dup(code) AS (VALUES ('alpha')) INSERT OR IGNORE INTO cte_items (code) SELECT code FROM dup".to_string(),
        ];
        let ignored_res =
            super::super::execute_transactional_batch(&params, &ignored_only, &signal, None)
                .await
                .expect("ignored cte batch succeeds");
        assert_eq!(ignored_res.affected_rows, Some(0));
    }
}

/// `~` follows `HOME` on Unix. The check runs in a subprocess so the shared
/// test process keeps its own home directory. Windows resolves `~` from the
/// profile folder instead, and the injected-home unit tests cover that path.
#[cfg(unix)]
#[test]
fn ping_stats_a_home_relative_path_after_expanding_it() {
    let home = tempfile::tempdir().expect("home");
    std::fs::File::create(home.path().join("db.sqlite")).expect("create database file");
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "drivers::sqlite::tests::ping_stats_a_home_relative_path_child",
            "--nocapture",
        ])
        .env("HOME", home.path())
        .env("TABULARIS_SQLITE_PING_HOME", "1")
        .output()
        .expect("re-run the ping test");
    assert!(
        output.status.success(),
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[cfg(unix)]
#[tokio::test]
async fn ping_stats_a_home_relative_path_child() {
    if std::env::var_os("TABULARIS_SQLITE_PING_HOME").is_none() {
        return;
    }
    use crate::drivers::driver_trait::DatabaseDriver as _;
    use crate::pool_manager::{close_pools_for_connection_id, get_sqlite_pool_with_id};

    let home = std::env::var("HOME").expect("HOME");
    let expanded = std::path::Path::new(&home).join("db.sqlite");
    let conn_id = format!("tilde-ping-{}", ulid::Ulid::new());
    let params = ConnectionParams {
        driver: "sqlite".to_string(),
        database: DatabaseSelection::Single("~/db.sqlite".to_string()),
        connection_id: Some(conn_id.clone()),
        ..Default::default()
    };
    get_sqlite_pool_with_id(&params, Some(&conn_id))
        .await
        .expect("pool opens the expanded path");
    assert!(expanded.is_file(), "pool opened {}", expanded.display());

    let driver = super::SqliteDriver::new();
    driver
        .ping(&params)
        .await
        .expect("ping stats the expanded file");

    std::fs::remove_file(&expanded).expect("remove database file");
    let err = driver.ping(&params).await.expect_err("file is gone");
    assert!(err.contains("unable to open database file"), "{err}");

    close_pools_for_connection_id("sqlite", &conn_id).await;
}

async fn count_users(params: &ConnectionParams) -> i64 {
    let pool = crate::pool_manager::get_sqlite_pool(params).await.unwrap();
    sqlx::query_scalar("SELECT COUNT(*) FROM users")
        .fetch_one(&pool)
        .await
        .unwrap()
}

/// SQLite runs every statement of a string, so the `EXPLAIN QUERY PLAN`
/// prefix must never be glued to a payload with a second statement: the tail
/// would run, and commit, as itself. The MCP pre-flight calls this before the
/// user has approved anything.
#[tokio::test]
async fn explain_never_runs_a_trailing_statement() {
    let (params, _file) = setup_test_db().await;

    for payload in [
        "SELECT 1; DELETE FROM users",
        "SELECT * FROM users;DELETE FROM users;",
        "SELECT 1 -- comment\n; DROP TABLE users",
        "DELETE FROM users WHERE id = 1; DELETE FROM users",
    ] {
        let result = super::explain::explain_query(&params, payload).await;
        assert!(result.is_err(), "{payload:?} must be refused");
        assert_eq!(count_users(&params).await, 2, "{payload:?} ran a statement");
    }
}

#[tokio::test]
async fn explain_still_plans_a_single_statement() {
    let (params, _file) = setup_test_db().await;

    for query in [
        "SELECT * FROM users",
        "SELECT * FROM users;",
        "DELETE FROM users WHERE id = 1",
        "-- note\nUPDATE users SET name = 'x'",
    ] {
        let result = super::explain::explain_query(&params, query).await;
        assert!(result.is_ok(), "{query:?}: {:?}", result.err());
    }
    // A planned DELETE/UPDATE is not executed.
    assert_eq!(count_users(&params).await, 2);
}

mod cancellable_query {
    use super::setup_test_db;
    use crate::commands::TransactionalCancelSignal;
    use crate::drivers::cancellable::{Cancellable, CancellableQuery};
    use crate::models::{ConnectionParams, QueryResult};
    use std::time::Duration;

    const SLOW_COUNT: &str = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 300000000) SELECT count(*) FROM c";

    async fn run(
        params: &ConnectionParams,
        query: &str,
        read_only: bool,
        cancel: &TransactionalCancelSignal,
    ) -> Result<Cancellable<QueryResult>, String> {
        let query = CancellableQuery {
            params,
            query,
            limit: Some(10),
            schema: None,
            read_only,
        };
        tokio::time::timeout(
            Duration::from_secs(5),
            super::super::execute_cancellable(query, cancel),
        )
        .await
        .expect("the query ends")
    }

    #[tokio::test]
    async fn a_stopped_query_leaves_a_usable_connection() {
        let (params, _file) = setup_test_db().await;
        for read_only in [true, false] {
            let cancel = TransactionalCancelSignal::new();
            let (outcome, ()) = tokio::join!(run(&params, SLOW_COUNT, read_only, &cancel), async {
                tokio::time::sleep(Duration::from_millis(300)).await;
                cancel.cancel();
            });
            assert!(matches!(outcome, Ok(Cancellable::Stopped)), "{outcome:?}");
            for _ in 0..6 {
                super::super::execute_query(
                    &params,
                    "INSERT INTO users (name) VALUES ('Carol')",
                    None,
                    1,
                )
                .await
                .expect("the pool still takes writes");
            }
        }
    }

    /// `LIMIT 2+1` is run as written, so reading stops at the limit of the
    /// call while SQLite goes on to the third row, which takes long.
    #[tokio::test]
    async fn a_result_does_not_wait_for_the_row_after_the_limit() {
        let (params, _file) = setup_test_db().await;
        let query = format!(
            "SELECT x FROM (SELECT 1 AS x UNION ALL SELECT 2 UNION ALL SELECT ({SLOW_COUNT})) LIMIT 2+1"
        );
        for read_only in [true, false] {
            let query = CancellableQuery {
                params: &params,
                query: &query,
                limit: Some(1),
                schema: None,
                read_only,
            };
            let cancel = TransactionalCancelSignal::new();
            let (outcome, ()) = tokio::join!(
                tokio::time::timeout(
                    Duration::from_secs(5),
                    super::super::execute_cancellable(query, &cancel),
                ),
                async {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    cancel.cancel();
                }
            );
            let outcome = outcome.expect("neither the limit nor the cancel ended the statement");
            match outcome.unwrap() {
                Cancellable::Finished(result) => {
                    assert_eq!(result.rows, [[serde_json::json!(1)]]);
                    assert!(result.truncated);
                }
                other => panic!("{other:?}"),
            }
            super::super::execute_query(
                &params,
                "INSERT INTO users (name) VALUES ('Carol')",
                None,
                1,
            )
            .await
            .expect("the connection still takes writes");
        }
    }

    #[tokio::test]
    async fn a_query_cancelled_before_it_starts_is_stopped() {
        let (params, _file) = setup_test_db().await;
        let cancel = TransactionalCancelSignal::new();
        cancel.cancel();
        let outcome = run(&params, "SELECT * FROM missing", true, &cancel).await;
        assert!(matches!(outcome, Ok(Cancellable::Stopped)), "{outcome:?}");
    }

    #[tokio::test]
    async fn a_query_left_alone_returns_its_rows_or_its_error() {
        let (params, _file) = setup_test_db().await;
        let cancel = TransactionalCancelSignal::new();
        let outcome = run(&params, "SELECT name FROM users", true, &cancel).await;
        match outcome.unwrap() {
            Cancellable::Finished(result) => assert_eq!(result.rows.len(), 2),
            other => panic!("{other:?}"),
        }
        let error = run(&params, "SELECT * FROM missing", true, &cancel).await;
        assert!(error.unwrap_err().contains("no such table"));

        // Read-only is enforced by SQLite, not only by who calls this.
        let write = "INSERT INTO users (name) VALUES ('Dave') RETURNING id";
        let refused = run(&params, write, true, &cancel).await;
        assert!(refused.unwrap_err().contains("readonly"));
    }
}

#[tokio::test]
async fn json_objects_and_arrays_are_saved_as_text() {
    let (params, file) = setup_test_db().await;
    let options = SqliteConnectOptions::new().filename(file.path());
    let pool = SqlitePoolOptions::new()
        .connect_with(options)
        .await
        .unwrap();
    sqlx::query("CREATE TABLE docs (id INTEGER PRIMARY KEY, body JSON)")
        .execute(&pool)
        .await
        .unwrap();

    let data = HashMap::from([
        ("id".to_string(), serde_json::json!(1)),
        ("body".to_string(), serde_json::json!({ "a": 1 })),
    ]);
    assert_eq!(insert_record(&params, "docs", data, 1024).await, Ok(1));
    let read = "SELECT body FROM docs WHERE id = 1";
    let stored: String = sqlx::query_scalar(read).fetch_one(&pool).await.unwrap();
    assert_eq!(stored, r#"{"a":1}"#);

    let pk = HashMap::from([("id".to_string(), serde_json::json!(1))]);
    let value = serde_json::json!([1, "two"]);
    let updated = update_record(&params, "docs", &pk, "body", value, 1024).await;
    assert_eq!(updated, Ok(1));
    let stored: String = sqlx::query_scalar(read).fetch_one(&pool).await.unwrap();
    assert_eq!(stored, r#"[1,"two"]"#);
    pool.close().await;
}

/// A query that matches no rows still reports its column names, also on a page
/// past the end and for repeated names (#2058).
#[tokio::test]
async fn empty_result_keeps_column_names() {
    let (params, _file) = setup_test_db().await;
    for (sql, limit, page, columns) in [
        (
            "SELECT id, name FROM users WHERE id = 0",
            None,
            1,
            vec!["id", "name"],
        ),
        (
            "SELECT id, name FROM users WHERE false",
            Some(100),
            1,
            vec!["id", "name"],
        ),
        (
            "SELECT id, name FROM users",
            Some(100),
            5,
            vec!["id", "name"],
        ),
        (
            "SELECT * FROM users LIMIT 1+1",
            Some(100),
            5,
            vec!["id", "name"],
        ),
        (
            "SELECT 1 AS id, 2 AS id WHERE 1 = 0",
            None,
            1,
            vec!["id", "id"],
        ),
    ] {
        let result = super::execute_query(&params, sql, limit, page)
            .await
            .expect("query runs");
        assert!(result.rows.is_empty(), "{sql}");
        assert_eq!(result.columns, columns, "{sql}");
    }
}

/// On one connection, the same empty query reports the columns after an
/// `ALTER TABLE`, not the names cached when it first ran. Reading the names
/// does not run a write again.
#[tokio::test]
async fn empty_result_columns_follow_schema_changes() {
    let (params, _file) = setup_test_db().await;
    let queries = [
        "CREATE TABLE s (a INTEGER)",
        "SELECT * FROM s",
        "ALTER TABLE s ADD COLUMN b INTEGER",
        "SELECT * FROM s",
        "ALTER TABLE s RENAME COLUMN a TO c",
        "SELECT * FROM s",
        "WITH one AS (SELECT 1) INSERT INTO s (c) SELECT * FROM one",
        "SELECT COUNT(*) AS n FROM s",
    ]
    .map(String::from);

    let results = super::execute_batch(&params, &queries, Some(100), 1, None)
        .await
        .expect("batch runs");

    let columns = |i: usize| results[i].result.as_ref().expect("result").columns.clone();
    assert_eq!(columns(1), ["a"]);
    assert_eq!(columns(3), ["a", "b"]);
    assert_eq!(columns(5), ["c", "b"]);
    let count = &results[7].result.as_ref().expect("count").rows[0][0];
    assert_eq!(count, &serde_json::json!(1));
}
