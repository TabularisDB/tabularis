//! Query execution tests.

use crate::helpers::{pg_params, pg_params_secondary};
use tabularis_lib::drivers::postgres;

#[tokio::test]
#[ignore]
async fn test_execute_query_basic_select() {
    require_pg!();
    let params = pg_params();

    let result = postgres::execute_query(
        &params,
        "SELECT id, col_text, col_int FROM test_schema.all_types ORDER BY id LIMIT 1",
        Some(100),
        1,
        None,
    )
    .await
    .expect("execute_query should succeed");

    assert_eq!(result.columns, vec!["id", "col_text", "col_int"]);
    assert!(!result.rows.is_empty(), "Should have at least one row");

    // First row should have id=1 from seed
    let first_row = &result.rows[0];
    assert_eq!(first_row[0], serde_json::json!(1)); // id
    assert_eq!(first_row[1], serde_json::json!("hello")); // col_text
    assert_eq!(first_row[2], serde_json::json!(42)); // col_int
}

#[tokio::test]
#[ignore]
async fn test_execute_query_with_pagination() {
    require_pg!();
    let params = pg_params();

    // Page 1 with limit 1
    let page1 = postgres::execute_query(
        &params,
        "SELECT id FROM test_schema.all_types ORDER BY id",
        Some(1),
        1,
        None,
    )
    .await
    .expect("page 1");

    assert_eq!(page1.rows.len(), 1);
    assert_eq!(page1.rows[0][0], serde_json::json!(1));
    assert!(
        page1.pagination.as_ref().map_or(false, |p| p.has_more),
        "Should have more pages"
    );

    // Page 2
    let page2 = postgres::execute_query(
        &params,
        "SELECT id FROM test_schema.all_types ORDER BY id",
        Some(1),
        2,
        None,
    )
    .await
    .expect("page 2");

    assert_eq!(page2.rows.len(), 1);
    assert_eq!(page2.rows[0][0], serde_json::json!(2));
}

#[tokio::test]
#[ignore]
async fn test_execute_query_all_types_roundtrip() {
    require_pg!();
    let params = pg_params();

    let result = postgres::execute_query(
        &params,
        "SELECT * FROM test_schema.all_types WHERE id = 1",
        None,
        1,
        None,
    )
    .await
    .expect("execute_query should succeed");

    assert_eq!(result.rows.len(), 1, "Expected exactly 1 row");
    let row = &result.rows[0];

    // Verify key type extractions produce valid JSON values (not null for seeded data)
    let col_idx = |name: &str| result.columns.iter().position(|c| c == name).unwrap();

    assert!(!row[col_idx("col_text")].is_null());
    assert!(!row[col_idx("col_int")].is_null());
    assert!(!row[col_idx("col_bool")].is_null());
    assert!(!row[col_idx("col_uuid")].is_null());
    assert!(!row[col_idx("col_jsonb")].is_null());
    assert!(!row[col_idx("col_int_array")].is_null());
    assert!(!row[col_idx("col_timestamptz")].is_null());
}

#[tokio::test]
#[ignore]
async fn test_execute_query_null_handling() {
    require_pg!();
    let params = pg_params();

    // Row 2 was seeded with only col_text (NULL) — most columns are null
    // except col_uuid which has DEFAULT gen_random_uuid()
    let result = postgres::execute_query(
        &params,
        "SELECT col_text, col_int, col_bool, col_bytea FROM test_schema.all_types WHERE id = 2",
        None,
        1,
        None,
    )
    .await
    .expect("execute_query should succeed");

    assert_eq!(result.rows.len(), 1);
    let row = &result.rows[0];
    // These columns have no default and weren't set — should be null
    for (i, val) in row.iter().enumerate() {
        assert!(
            val.is_null(),
            "Column {} expected null, got: {:?}",
            result.columns[i],
            val
        );
    }
}

#[tokio::test]
#[ignore]
async fn test_execute_query_affected_rows_for_dml() {
    require_pg!();
    let params = pg_params();

    // Insert into scratch table
    let result = postgres::execute_query(
        &params,
        "INSERT INTO test_schema.crud_scratch (name, value) VALUES ('test', 1)",
        None,
        1,
        None,
    )
    .await
    .expect("INSERT should succeed");

    assert_eq!(result.affected_rows, 1);
    assert!(result.columns.is_empty(), "DML returns no columns");
    assert!(result.rows.is_empty(), "DML returns no rows");
}

#[tokio::test]
#[ignore]
async fn test_execute_batch_session_state() {
    require_pg!();
    let params = pg_params();

    // Batch with transaction + temp table — session state must persist
    let statements: Vec<String> = vec![
        "BEGIN".into(),
        "CREATE TEMP TABLE _batch_test (x INT)".into(),
        "INSERT INTO _batch_test VALUES (42)".into(),
        "SELECT x FROM _batch_test".into(),
        "COMMIT".into(),
    ];

    let results = postgres::execute_batch(&params, &statements, Some(100), 1, None, None)
        .await
        .expect("execute_batch should succeed");

    // The SELECT result (4th statement, index 3) should return the inserted value
    assert!(results.len() >= 4, "Expected at least 4 results");
    let select_result = results[3]
        .result
        .as_ref()
        .expect("SELECT should produce a result");
    assert_eq!(select_result.rows.len(), 1);
    assert_eq!(select_result.rows[0][0], serde_json::json!(42));
}

#[tokio::test]
#[ignore]
async fn test_pinned_session_rejects_database_mismatch() {
    // A transaction started on one database must not silently run on another
    // when the tab switches databases mid-transaction (#947).
    require_pg!();
    let primary = pg_params();
    let secondary = pg_params_secondary();
    let session = "test-pinned-session-db-mismatch";

    // Start a transaction on the primary database and leave it open.
    let (_results, pinned) = postgres::execute_batch_in_session(
        &primary,
        &["BEGIN".into()],
        None,
        1,
        None,
        Some(session),
        None,
    )
    .await
    .expect("BEGIN should succeed");
    assert!(pinned, "BEGIN should leave a pinned transaction");

    // The same session, now targeting the secondary database, must be rejected
    // rather than silently running on the primary connection.
    let err = postgres::execute_batch_in_session(
        &secondary,
        &["SELECT 1".into()],
        None,
        1,
        None,
        Some(session),
        None,
    )
    .await
    .expect_err("database mismatch should be rejected");
    assert!(
        err.contains("open transaction on database") && err.contains("testdb"),
        "error should name the pinned database, got: {err}"
    );
    assert!(
        err.contains("tabularis_test_secondary"),
        "error should name the requested database, got: {err}"
    );

    // Clean up: roll back the open transaction on the primary.
    postgres::execute_batch_in_session(
        &primary,
        &["ROLLBACK".into()],
        None,
        1,
        None,
        Some(session),
        None,
    )
    .await
    .expect("ROLLBACK should succeed");
}

#[tokio::test]
#[ignore]
async fn test_execute_query_reports_column_sources() {
    require_pg!();
    let params = pg_params();

    // A self-join with a label alias and a computed column: the origin is the
    // table column, not the label, and expressions have none.
    let result = postgres::execute_query(
        &params,
        "SELECT a.id, a.col_text AS label, a.id + 1 AS next_id \
         FROM test_schema.all_types a JOIN test_schema.all_types b ON a.id = b.id \
         ORDER BY a.id",
        Some(100),
        1,
        None,
    )
    .await
    .expect("execute_query should succeed");

    assert_eq!(result.columns, vec!["id", "label", "next_id"]);
    let sources = result.column_sources.expect("column_sources reported");
    assert_eq!(sources.len(), 3);
    let first = sources[0].as_ref().expect("id has an origin");
    assert_eq!(first.schema.as_deref(), Some("test_schema"));
    assert_eq!(first.table, "all_types");
    assert_eq!(first.column, "id");
    assert_eq!(first.table_alias, None);
    let label = sources[1].as_ref().expect("label has an origin");
    assert_eq!(label.column, "col_text");
    assert!(sources[2].is_none(), "a computed column has no origin");
}

#[tokio::test]
#[ignore]
async fn test_execute_query_capped_cte_reports_column_sources_promptly() {
    require_pg!();
    let params = pg_params();

    // `WITH ...` is not a plain SELECT, so the driver applies the row cap itself
    // and stops reading with unread rows left. The origin lookup that follows
    // must not wait behind them.
    let run = postgres::execute_query(
        &params,
        "WITH t AS (SELECT a.id, a.col_text FROM test_schema.all_types a \
                    CROSS JOIN generate_series(1, 20000) g) \
         SELECT id, col_text FROM t",
        Some(3),
        1,
        None,
    );
    let result = tokio::time::timeout(std::time::Duration::from_secs(20), run)
        .await
        .expect("a capped CTE must not stall on the origin lookup")
        .expect("execute_query should succeed");

    assert_eq!(result.rows.len(), 3);
    assert!(result.truncated);
    assert_eq!(result.columns, vec!["id", "col_text"]);
    let sources = result.column_sources.expect("column_sources reported");
    assert_eq!(sources.len(), 2);
    let id = sources[0].as_ref().expect("id has an origin");
    assert_eq!(id.schema.as_deref(), Some("test_schema"));
    assert_eq!(id.table, "all_types");
    assert_eq!(id.column, "id");
    assert_eq!(
        sources[1].as_ref().expect("col_text origin").column,
        "col_text"
    );
}

#[tokio::test]
#[ignore]
async fn test_origin_lookup_failure_does_not_abort_open_transaction() {
    require_pg!();
    use tabularis_lib::drivers::postgres::column_origins::resolve_origins_with_sql;

    let (client, connection) = tokio_postgres::connect(
        "host=127.0.0.1 port=54320 user=postgres password=password dbname=testdb",
        tokio_postgres::NoTls,
    )
    .await
    .expect("connect");
    tokio::spawn(connection);

    client.batch_execute("BEGIN").await.expect("begin");
    // A catalog query that fails on the server, like a cancel or timeout would.
    let failing = "SELECT 1 / 0 WHERE $1::oid[] IS NOT NULL AND $2::int2[] IS NOT NULL";
    let resolved = resolve_origins_with_sql(&client, failing, &[(1, 1)], true)
        .await
        .expect("a failed lookup recovers to the savepoint");
    assert!(resolved.is_empty());

    // The user's transaction must still be usable, and COMMIT must really commit.
    client
        .batch_execute("SELECT 1")
        .await
        .expect("transaction was aborted by the failed origin lookup");
    client.batch_execute("COMMIT").await.expect("commit");
}

#[tokio::test]
#[ignore]
async fn test_origin_lookup_reports_broken_savepoint_recovery() {
    require_pg!();
    use tabularis_lib::drivers::postgres::column_origins::resolve_origins_with_sql;

    let (client, connection) = tokio_postgres::connect(
        "host=127.0.0.1 port=54320 user=postgres password=password dbname=testdb",
        tokio_postgres::NoTls,
    )
    .await
    .expect("connect");
    tokio::spawn(connection);

    // Outside a transaction block SAVEPOINT is rejected by the server, so with
    // `in_transaction = true` the control command fails and must be reported.
    let resolved = resolve_origins_with_sql(&client, "SELECT 1 WHERE false", &[(1, 1)], true).await;
    assert!(
        resolved.is_err(),
        "a failed SAVEPOINT must not look like success"
    );

    // Outside a transaction a failing lookup stays optional.
    let failing = "SELECT 1 / 0 WHERE $1::oid[] IS NOT NULL AND $2::int2[] IS NOT NULL";
    let resolved = resolve_origins_with_sql(&client, failing, &[(1, 1)], false)
        .await
        .expect("autocommit lookup failure is not an error");
    assert!(resolved.is_empty());
}
