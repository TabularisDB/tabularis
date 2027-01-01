//! Opt-in coverage of MySQL FLOAT display and row matching against a real
//! server: values read back as their shortest decimal, and UPDATE, DELETE and
//! blob fetch still find the row by that value over both wire protocols.
//!
//! Run against a disposable, TLS-enabled local MySQL/MariaDB server:
//! `cargo test --test mysql_float_precision -- --ignored --nocapture`
//! Set TABULARIS_TEST_MYSQL=1 and TABULARIS_TEST_MYSQL_HOST, _PORT, _USER,
//! and _PASSWORD explicitly. The account must be able to create databases.
//! Each run creates a UUID-named database and drops only the database it created.

use futures::FutureExt;
use sqlx::mysql::{MySqlConnectOptions, MySqlSslMode};
use sqlx::{Connection, Executor, MySqlConnection};
use std::net::IpAddr;
use std::panic::AssertUnwindSafe;
use std::time::Duration;
use tabularis_lib::drivers::mysql;
use tabularis_lib::models::{ConnectionParams, DatabaseSelection};
use tabularis_lib::pool_manager::close_pool;

fn required_env(suffix: &str) -> String {
    let key = format!("TABULARIS_TEST_MYSQL{suffix}");
    std::env::var(&key).unwrap_or_else(|_| panic!("set {key} explicitly for the disposable server"))
}

fn quoted(identifier: &str) -> String {
    format!("`{}`", identifier.replace('`', "``"))
}

async fn execute(connection: &mut MySqlConnection, sql: &str) {
    connection
        .execute(sqlx::raw_sql(sql))
        .await
        .unwrap_or_else(|error| panic!("fixture SQL failed: {error}; SQL: {sql}"));
}

async fn exercise_float_identity(connection: &mut MySqlConnection, params: &ConnectionParams) {
    execute(connection, "CREATE TABLE float_demo (price FLOAT, unsigned_price FLOAT UNSIGNED, precise DOUBLE, marker INT, payload BLOB)").await;
    execute(
        connection,
        "CREATE TABLE float_pk (price FLOAT PRIMARY KEY, marker INT)",
    )
    .await;
    for text_protocol in [false, true] {
        let params = ConnectionParams {
            enable_cleartext_plugin: Some(text_protocol),
            ..params.clone()
        };
        execute(connection, "TRUNCATE TABLE float_demo").await;
        execute(connection, "INSERT INTO float_demo VALUES (89.9,89.9,89.9000015258789,0,X'0102'),(89.9,89.9,89.9000015258789,0,X'0102'),(59.99,59.99,59.99,0,X'0102'),(29.5,29.5,29.5,0,X'0102')").await;
        let result = mysql::execute_query(
            &params,
            "SELECT price, unsigned_price, precise FROM float_demo ORDER BY price DESC",
            None,
            1,
            None,
        )
        .await
        .expect("read FLOAT values");
        assert_eq!(result.rows.len(), 4);
        for (row, expected) in result.rows.iter().zip([89.9, 89.9, 59.99, 29.5]) {
            assert_eq!(row[0], serde_json::json!(expected));
            assert_eq!(row[1], serde_json::json!(expected));
        }
        assert_eq!(result.rows[0][2], serde_json::json!(89.9000015258789));
        let columns = mysql::get_columns(&params, "float_demo", None)
            .await
            .expect("column types");
        assert_eq!(columns[0].data_type, "float");
        assert_eq!(columns[1].data_type, "float");
        for row in [&result.rows[0], &result.rows[2], &result.rows[3]] {
            let mut identity = std::collections::HashMap::from([
                ("price".to_string(), row[0].clone()),
                ("unsigned_price".to_string(), row[1].clone()),
                ("precise".to_string(), row[2].clone()),
                ("marker".to_string(), serde_json::json!(0)),
            ]);
            let blob =
                mysql::fetch_blob_column_as_data_url(&params, "float_demo", "payload", &identity)
                    .await
                    .expect("fetch blob by displayed FLOAT identity");
            assert!(blob.ends_with("AQI="));
            assert_eq!(
                mysql::update_record(
                    &params,
                    "float_demo",
                    &identity,
                    "marker",
                    serde_json::json!(1),
                    1024
                )
                .await
                .expect("update by displayed FLOAT identity"),
                1
            );
            identity.insert("marker".to_string(), serde_json::json!(1));
            assert_eq!(
                mysql::delete_record(&params, "float_demo", &identity)
                    .await
                    .expect("delete by displayed FLOAT identity"),
                1
            );
        }
        let remaining =
            mysql::execute_query(&params, "SELECT price FROM float_demo", None, 1, None)
                .await
                .expect("duplicate survives LIMIT 1");
        assert_eq!(remaining.rows, vec![vec![serde_json::json!(89.9)]]);

        execute(connection, "TRUNCATE TABLE float_pk").await;
        execute(connection, "INSERT INTO float_pk VALUES (89.9,0),(59.99,0)").await;
        let key = std::collections::HashMap::from([("price".to_string(), serde_json::json!(89.9))]);
        assert_eq!(
            mysql::update_record(
                &params,
                "float_pk",
                &key,
                "marker",
                serde_json::json!(1),
                1024
            )
            .await
            .expect("update by displayed FLOAT primary key"),
            1
        );
        assert_eq!(
            mysql::delete_record(&params, "float_pk", &key)
                .await
                .expect("delete by displayed FLOAT primary key"),
            1
        );
        close_pool(&params).await;
    }
}

async fn exercise_wide_decimals(connection: &mut MySqlConnection, params: &ConnectionParams) {
    const FRACTION: &str = "0.123456789012345678901234567891";
    const INTEGER: &str = "-12345678901234567890123456789012345678901234567890123456789012345";
    execute(
        connection,
        "CREATE TABLE wide_decimals (fraction DECIMAL(65,30), whole DECIMAL(65,0), small DECIMAL(10,2), marker INT)",
    )
    .await;
    for text_protocol in [false, true] {
        let params = ConnectionParams {
            enable_cleartext_plugin: Some(text_protocol),
            ..params.clone()
        };
        execute(connection, "TRUNCATE TABLE wide_decimals").await;
        execute(
            connection,
            &format!("INSERT INTO wide_decimals VALUES ({FRACTION}, {INTEGER}, 1.10, 0), (NULL, NULL, NULL, 0)"),
        )
        .await;
        let result = mysql::execute_query(
            &params,
            "SELECT fraction, whole, small FROM wide_decimals ORDER BY small DESC",
            None,
            1,
            None,
        )
        .await
        .expect("read wide DECIMAL values");
        assert_eq!(
            result.rows[0],
            vec![
                serde_json::json!(FRACTION),
                serde_json::json!(INTEGER),
                serde_json::json!("1.10"),
            ]
        );
        assert_eq!(result.rows[1], vec![serde_json::Value::Null; 3]);

        // The displayed values still find their row in a table without a key.
        let identity = std::collections::HashMap::from([
            ("fraction".to_string(), result.rows[0][0].clone()),
            ("whole".to_string(), result.rows[0][1].clone()),
            ("small".to_string(), result.rows[0][2].clone()),
        ]);
        assert_eq!(
            mysql::update_record(
                &params,
                "wide_decimals",
                &identity,
                "marker",
                serde_json::json!(1),
                1024,
            )
            .await
            .expect("update by displayed DECIMAL identity"),
            1
        );
        close_pool(&params).await;
    }
}

async fn exercise_decimal_expected_values(
    connection: &mut MySqlConnection,
    params: &ConnectionParams,
) {
    execute(
        connection,
        "CREATE TABLE decimal_expected_demo (id INT PRIMARY KEY, amount DECIMAL(20, 2), amount_num NUMERIC(20, 2), amount_big DECIMAL(60, 0), note VARCHAR(32))",
    )
    .await;
    for text_protocol in [false, true] {
        let params = ConnectionParams {
            enable_cleartext_plugin: Some(text_protocol),
            ..params.clone()
        };
        execute(connection, "TRUNCATE TABLE decimal_expected_demo").await;
        execute(
            connection,
            "INSERT INTO decimal_expected_demo VALUES (1, 9007199254740992.01, 9007199254740992.01, 1234567890123456789012345678901234567890, 'orig')",
        )
        .await;

        let pk = std::collections::HashMap::from([("id".to_string(), serde_json::json!(1))]);
        // One-cent difference above 2^53 would collide under DOUBLE coercion
        // and must return 0 affected rows on both DECIMAL and NUMERIC columns.
        let stale_expected = std::collections::HashMap::from([
            (
                "amount".to_string(),
                serde_json::json!("9007199254740992.00"),
            ),
            (
                "amount_num".to_string(),
                serde_json::json!("9007199254740992.00"),
            ),
        ]);
        assert_eq!(
            mysql::update_record_with_expected(
                &params,
                "decimal_expected_demo",
                &pk,
                "note",
                serde_json::json!("stale"),
                Some(&stale_expected),
                1024,
            )
            .await
            .expect("stale DECIMAL expected value check"),
            0
        );

        let exact_expected = std::collections::HashMap::from([
            (
                "amount".to_string(),
                serde_json::json!("9007199254740992.01"),
            ),
            (
                "amount_num".to_string(),
                serde_json::json!("9007199254740992.01"),
            ),
            (
                "amount_big".to_string(),
                serde_json::json!("1234567890123456789012345678901234567890"),
            ),
        ]);
        assert_eq!(
            mysql::update_record_with_expected(
                &params,
                "decimal_expected_demo",
                &pk,
                "note",
                serde_json::json!("updated"),
                Some(&exact_expected),
                1024,
            )
            .await
            .expect("exact DECIMAL expected value update"),
            1
        );

        let stale_big = std::collections::HashMap::from([(
            "amount_big".to_string(),
            serde_json::json!("1234567890123456789012345678901234567891"),
        )]);
        assert_eq!(
            mysql::update_record_with_expected(
                &params,
                "decimal_expected_demo",
                &pk,
                "note",
                serde_json::json!("stale-big"),
                Some(&stale_big),
                1024,
            )
            .await
            .expect("stale 40-digit DECIMAL(60,0) check"),
            0
        );
        close_pool(&params).await;
    }
}

async fn exercise_json_integers(connection: &mut MySqlConnection, params: &ConnectionParams) {
    const STORED: &str = r#"{"id":9007199254740993,"name":"a"}"#;
    execute(
        connection,
        "CREATE TABLE json_integers (id INT PRIMARY KEY, data JSON)",
    )
    .await;
    for text_protocol in [false, true] {
        let params = ConnectionParams {
            enable_cleartext_plugin: Some(text_protocol),
            ..params.clone()
        };
        execute(connection, "TRUNCATE TABLE json_integers").await;
        execute(
            connection,
            &format!("INSERT INTO json_integers VALUES (1, '{STORED}')"),
        )
        .await;
        let result = mysql::execute_query(&params, "SELECT data FROM json_integers", None, 1, None)
            .await
            .expect("read JSON with a large integer");
        // MySQL sends a parsed value, MariaDB text. MCP returns either as it is.
        let read = match &result.rows[0][0] {
            serde_json::Value::String(text) => text.clone(),
            value => value.to_string(),
        };
        assert_eq!(read, STORED);

        let edited = STORED.replace("\"a\"", "\"b\"");
        let pk = std::collections::HashMap::from([("id".to_string(), serde_json::json!(1))]);
        mysql::update_record(
            &params,
            "json_integers",
            &pk,
            "data",
            serde_json::json!(edited),
            1024,
        )
        .await
        .expect("save the edited JSON text");
        let stored: (i64, String) = sqlx::query_as(
            "SELECT CAST(JSON_EXTRACT(data, '$.id') AS SIGNED), CAST(JSON_UNQUOTE(JSON_EXTRACT(data, '$.name')) AS CHAR) FROM json_integers",
        )
        .fetch_one(&mut *connection)
        .await
        .expect("read the stored JSON fields");
        assert_eq!(stored, (9_007_199_254_740_993, "b".to_string()));
        close_pool(&params).await;
    }
}

async fn exercise_case_sensitive_text_expected_values(
    connection: &mut MySqlConnection,
    params: &ConnectionParams,
) {
    execute(
        connection,
        "CREATE TABLE text_expected_demo (\
            code VARCHAR(32) COLLATE utf8mb4_unicode_ci PRIMARY KEY, \
            note VARCHAR(64) COLLATE utf8mb4_unicode_ci, \
            legacy_note VARCHAR(64) CHARACTER SET latin1 COLLATE latin1_swedish_ci\
        )",
    )
    .await;
    for text_protocol in [false, true] {
        let params = ConnectionParams {
            enable_cleartext_plugin: Some(text_protocol),
            ..params.clone()
        };
        execute(connection, "TRUNCATE TABLE text_expected_demo").await;
        execute(
            connection,
            "INSERT INTO text_expected_demo VALUES ('ABC', 'alice', 'café')",
        )
        .await;

        let pk = std::collections::HashMap::from([("code".to_string(), serde_json::json!("abc"))]);
        // Expected text comparison must detect case-only drift even on
        // case-insensitive columns while PK lookup keeps normal collation.
        let case_stale = std::collections::HashMap::from([
            ("note".to_string(), serde_json::json!("Alice")),
            ("legacy_note".to_string(), serde_json::json!("café")),
        ]);
        assert_eq!(
            mysql::update_record_with_expected(
                &params,
                "text_expected_demo",
                &pk,
                "note",
                serde_json::json!("Bob"),
                Some(&case_stale),
                1024,
            )
            .await
            .expect("case-only expected drift check"),
            0
        );

        let latin1_stale = std::collections::HashMap::from([
            ("note".to_string(), serde_json::json!("alice")),
            ("legacy_note".to_string(), serde_json::json!("Café")),
        ]);
        assert_eq!(
            mysql::update_record_with_expected(
                &params,
                "text_expected_demo",
                &pk,
                "note",
                serde_json::json!("Bob"),
                Some(&latin1_stale),
                1024,
            )
            .await
            .expect("latin1 accent drift check"),
            0
        );

        let exact_expected = std::collections::HashMap::from([
            ("note".to_string(), serde_json::json!("alice")),
            ("legacy_note".to_string(), serde_json::json!("café")),
        ]);
        assert_eq!(
            mysql::update_record_with_expected(
                &params,
                "text_expected_demo",
                &pk,
                "note",
                serde_json::json!("Bob"),
                Some(&exact_expected),
                1024,
            )
            .await
            .expect("exact expected case and latin1 non-ASCII match succeeds"),
            1
        );

        let after = mysql::execute_query(
            &params,
            "SELECT note, legacy_note FROM text_expected_demo WHERE code = 'ABC'",
            None,
            1,
            None,
        )
        .await
        .expect("read updated note");
        assert_eq!(
            after.rows,
            vec![vec![serde_json::json!("Bob"), serde_json::json!("café")]]
        );
        close_pool(&params).await;
    }
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn float_display_and_row_identity() {
    assert_eq!(required_env(""), "1", "set TABULARIS_TEST_MYSQL=1");
    let host = required_env("_HOST");
    assert!(
        host == "localhost" || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback()),
        "this destructive fixture only accepts a local disposable server"
    );
    let port: u16 = required_env("_PORT")
        .parse()
        .expect("valid test server port");
    let username = required_env("_USER");
    let password = required_env("_PASSWORD");
    let mut options = MySqlConnectOptions::new()
        .host(&host)
        .port(port)
        .username(&username)
        .ssl_mode(MySqlSslMode::Required);
    if !password.is_empty() {
        options = options.password(&password);
    }
    let mut connection = tokio::time::timeout(
        Duration::from_secs(10),
        MySqlConnection::connect_with(&options),
    )
    .await
    .expect("test server connection timed out")
    .expect("cannot connect to the explicitly configured TLS test server");

    let schema = format!("tabularis_float_{}", uuid::Uuid::new_v4().simple());
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        database: DatabaseSelection::Single(schema.clone()),
        ssl_mode: Some("required".into()),
        ..Default::default()
    };
    let mut created = false;
    // Catch assertion/DDL failures so cleanup still runs. No IF NOT EXISTS:
    // an unexpected collision must never grant ownership of another database.
    let outcome = AssertUnwindSafe(async {
        execute(
            &mut connection,
            &format!("CREATE DATABASE {} CHARACTER SET utf8mb4", quoted(&schema)),
        )
        .await;
        created = true;
        execute(&mut connection, &format!("USE {}", quoted(&schema))).await;
        exercise_float_identity(&mut connection, &params).await;
        exercise_json_integers(&mut connection, &params).await;
        exercise_decimal_expected_values(&mut connection, &params).await;
        exercise_wide_decimals(&mut connection, &params).await;
        exercise_case_sensitive_text_expected_values(&mut connection, &params).await;
    })
    .catch_unwind()
    .await;

    close_pool(&params).await;
    let cleanup_error = if created {
        let sql = format!("DROP DATABASE {}", quoted(&schema));
        connection.execute(sqlx::raw_sql(&sql)).await.err()
    } else {
        None
    };
    if let Err(panic) = outcome {
        if let Some(error) = &cleanup_error {
            eprintln!("fixture cleanup failed: {error}");
        }
        std::panic::resume_unwind(panic);
    }
    assert!(
        cleanup_error.is_none(),
        "fixture cleanup failed: {cleanup_error:?}"
    );
}
