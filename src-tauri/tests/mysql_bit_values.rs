//! Opt-in coverage of BIT columns against a real server: a number typed into
//! a BIT cell is stored as that number, over both wire protocols.
//!
//! Run against a disposable, TLS-enabled local MySQL/MariaDB server:
//! `cargo test --test mysql_bit_values -- --ignored --nocapture`
//! Set TABULARIS_TEST_MYSQL=1 and TABULARIS_TEST_MYSQL_HOST, _PORT, _USER,
//! and _PASSWORD explicitly. The account must be able to create databases.
//! Each run creates a UUID-named database and drops only the database it created.

use futures::FutureExt;
use serde_json::json;
use sqlx::mysql::{MySqlConnectOptions, MySqlSslMode};
use sqlx::{Connection, Executor, MySqlConnection};
use std::collections::HashMap;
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

async fn stored_bits(params: &ConnectionParams) -> Vec<serde_json::Value> {
    mysql::execute_query(
        params,
        "SELECT CAST(flag + 0 AS CHAR), CAST(mode + 0 AS CHAR), CAST(mask + 0 AS CHAR), CAST(wide + 0 AS CHAR), code FROM bits WHERE id = 1",
        None,
        1,
        None,
    )
    .await
    .expect("read BIT values")
    .rows[0]
    .clone()
}

async fn exercise_bit_values(
    connection: &mut MySqlConnection,
    params: &ConnectionParams,
    schema: &str,
) {
    execute(connection, &format!("USE {}", quoted(schema))).await;
    execute(
        connection,
        "CREATE TABLE bits (id INT PRIMARY KEY, flag BIT(1), mode BIT(3), Mask BIT(8), wide BIT(64), code VARCHAR(10))",
    )
    .await;
    let pk = HashMap::from([("id".to_string(), json!(1))]);
    for text_protocol in [false, true] {
        let params = ConnectionParams {
            enable_cleartext_plugin: Some(text_protocol),
            ..params.clone()
        };
        execute(connection, "TRUNCATE TABLE bits").await;

        let typed_row = HashMap::from([
            ("id".to_string(), json!(1)),
            ("flag".to_string(), json!("1")),
            ("mode".to_string(), json!("5")),
            ("mask".to_string(), json!("3")),
            ("wide".to_string(), json!("18446744073709551615")),
            ("code".to_string(), json!("007")),
        ]);
        mysql::insert_record(&params, "bits", typed_row, 1024)
            .await
            .expect("insert typed BIT numbers");
        assert_eq!(
            stored_bits(&params).await,
            vec![
                json!("1"),
                json!("5"),
                json!("3"),
                json!("18446744073709551615"),
                json!("007")
            ]
        );

        for (column, value) in [
            ("mode", "6"),
            ("mask", "200"),
            ("wide", "9223372036854775808"),
        ] {
            mysql::update_record(&params, "bits", &pk, column, json!(value), 1024)
                .await
                .unwrap_or_else(|error| panic!("update {column} to {value}: {error}"));
        }
        mysql::update_record(&params, "bits", &pk, "code", json!("042"), 1024)
            .await
            .expect("update a text column with digits");
        assert_eq!(
            stored_bits(&params).await,
            vec![
                json!("1"),
                json!("6"),
                json!("200"),
                json!("9223372036854775808"),
                json!("042")
            ]
        );
    }
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn typed_numbers_are_stored_in_bit_columns() {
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

    let schema = format!("tabularis_bit_values_{}", uuid::Uuid::new_v4().simple());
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
        exercise_bit_values(&mut connection, &params, &schema).await;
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
