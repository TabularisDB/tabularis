//! Opt-in coverage of long ids in text columns against a real server: an edit
//! or delete reaches the row it was made in, over both wire protocols.
//!
//! Run against a disposable, TLS-enabled local MySQL/MariaDB server:
//! `cargo test --test mysql_text_keys -- --ignored --nocapture`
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

/// The ids that are left, with the note of each.
async fn rows(params: &ConnectionParams) -> Vec<(String, String)> {
    let sql = "SELECT id, note FROM posts ORDER BY id";
    mysql::execute_query(params, sql, None, 1, None)
        .await
        .expect("read posts")
        .rows
        .iter()
        .map(|row| {
            let text = |i: usize| row[i].as_str().expect("text").to_string();
            (text(0), text(1))
        })
        .collect()
}

async fn exercise_text_keys(
    connection: &mut MySqlConnection,
    params: &ConnectionParams,
    schema: &str,
) {
    // As doubles, these are the same number.
    const IDS: [&str; 3] = [
        "844197938335842304",
        "844197938335842305",
        "844197938335842310",
    ];
    execute(connection, &format!("USE {}", quoted(schema))).await;
    execute(
        connection,
        "CREATE TABLE posts (id VARCHAR(30) PRIMARY KEY, note VARCHAR(30))",
    )
    .await;
    execute(
        connection,
        "CREATE TABLE numbered (id BIGINT PRIMARY KEY, total DECIMAL(30, 2), note VARCHAR(30))",
    )
    .await;
    for text_protocol in [false, true] {
        let params = ConnectionParams {
            enable_cleartext_plugin: Some(text_protocol),
            ..params.clone()
        };
        for target in IDS {
            execute(connection, "TRUNCATE TABLE posts").await;
            for id in IDS {
                let row = HashMap::from([
                    ("id".to_string(), json!(id)),
                    ("note".to_string(), json!("old")),
                ]);
                mysql::insert_record(&params, "posts", row, 1024)
                    .await
                    .expect("insert post");
            }
            let key = HashMap::from([("id".to_string(), json!(target))]);
            let expected = |note: Option<&str>| {
                let mut rows: Vec<(String, String)> = IDS
                    .iter()
                    .filter_map(|id| match note {
                        _ if *id != target => Some((id.to_string(), "old".to_string())),
                        note => note.map(|note| (id.to_string(), note.to_string())),
                    })
                    .collect();
                rows.sort();
                rows
            };

            let changed = mysql::update_record(&params, "posts", &key, "note", json!("new"), 1024)
                .await
                .expect("update by text key");
            assert_eq!(changed, 1);
            assert_eq!(rows(&params).await, expected(Some("new")));

            let deleted = mysql::delete_record(&params, "posts", &key)
                .await
                .expect("delete by text key");
            assert_eq!(deleted, 1);
            assert_eq!(rows(&params).await, expected(None));
        }

        // Codes are stored as they were typed, also after one that fits an integer.
        execute(connection, "TRUNCATE TABLE posts").await;
        for code in ["844197938335842304", "012345678901234567", "007"] {
            let row = HashMap::from([("id".to_string(), json!(code))]);
            mysql::insert_record(&params, "posts", row.clone(), 1024)
                .await
                .expect("insert code");
            mysql::update_record(&params, "posts", &row, "note", json!(code), 1024)
                .await
                .expect("update code");
        }
        let codes = ["007", "012345678901234567", "844197938335842304"];
        let same = |code: &str| (code.to_string(), code.to_string());
        assert_eq!(rows(&params).await, codes.map(same).to_vec());

        // Numeric columns still get the exact number.
        execute(connection, "TRUNCATE TABLE numbered").await;
        for (id, note) in [("844197938335842304", "a"), ("844197938335842305", "b")] {
            let row = HashMap::from([
                ("id".to_string(), json!(id)),
                ("total".to_string(), json!("1")),
                ("note".to_string(), json!(note)),
            ]);
            mysql::insert_record(&params, "numbered", row, 1024)
                .await
                .expect("insert numbered");
            let key = HashMap::from([("id".to_string(), json!(id))]);
            let changed = mysql::update_record(&params, "numbered", &key, "total", json!(id), 1024)
                .await
                .expect("update a DECIMAL");
            assert_eq!(changed, 1);
        }
        let key = HashMap::from([("id".to_string(), json!("844197938335842305"))]);
        let deleted = mysql::delete_record(&params, "numbered", &key)
            .await
            .expect("delete by integer key");
        assert_eq!(deleted, 1);
        let left = mysql::execute_query(
            &params,
            "SELECT CAST(id AS CHAR), CAST(total AS CHAR), note FROM numbered",
            None,
            1,
            None,
        )
        .await
        .expect("read numbered");
        assert_eq!(
            left.rows,
            vec![vec![
                json!("844197938335842304"),
                json!("844197938335842304.00"),
                json!("a")
            ]]
        );
    }
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn long_ids_in_text_columns_identify_one_row() {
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

    let schema = format!("tabularis_text_keys_{}", uuid::Uuid::new_v4().simple());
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
        exercise_text_keys(&mut connection, &params, &schema).await;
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
