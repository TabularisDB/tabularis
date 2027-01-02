//! "Drop and recreate" in the import dialog against a real MySQL/MariaDB
//! server: an import that fails must leave the existing table alone.
//!
//! Run against a disposable, TLS-enabled local MySQL/MariaDB server:
//! `cargo test --test mysql_import_replace -- --ignored --nocapture`
//! Set TABULARIS_TEST_MYSQL=1 and TABULARIS_TEST_MYSQL_HOST, _PORT, _USER,
//! and _PASSWORD explicitly. The account must be able to create databases.
//! The test creates one UUID-named database and drops only that.

use futures::FutureExt;
use sqlx::mysql::{MySqlConnectOptions, MySqlSslMode};
use sqlx::{Connection, Executor, MySqlConnection};
use std::net::IpAddr;
use std::panic::AssertUnwindSafe;
use std::sync::Arc;
use std::time::Duration;
use tabularis_lib::clipboard_import::{
    import_with_runtime, ClipboardImportRequest, ClipboardImportResult,
};
use tabularis_lib::drivers::mysql::MysqlDriver;
use tabularis_lib::models::{ConnectionParams, DatabaseSelection};
use tabularis_lib::pool_manager::close_pool;
use tabularis_lib::runtime::{events, paths, secrets, RuntimeContext};

fn required_env(suffix: &str) -> String {
    let key = format!("TABULARIS_TEST_MYSQL{suffix}");
    std::env::var(&key).unwrap_or_else(|_| panic!("set {key} explicitly for the disposable server"))
}

async fn execute(connection: &mut MySqlConnection, sql: &str) {
    connection
        .execute(sqlx::raw_sql(sql))
        .await
        .unwrap_or_else(|error| panic!("fixture SQL failed: {error}; SQL: {sql}"));
}

/// The server's admin connection and the params of a new database on it.
async fn connect(database: &str) -> (MySqlConnection, ConnectionParams) {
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
    let connection = tokio::time::timeout(
        Duration::from_secs(10),
        MySqlConnection::connect_with(&options),
    )
    .await
    .expect("test server connection timed out")
    .expect("cannot connect to the explicitly configured TLS test server");
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        database: DatabaseSelection::Single(database.to_string()),
        ssl_mode: Some("required".into()),
        ..Default::default()
    };
    (connection, params)
}

struct NoSecrets;

impl secrets::RuntimeSecrets for NoSecrets {
    fn get(&self, _: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn set(&self, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn delete(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
}

/// Replaces `table` with one that has an INTEGER `id` and holds `ids`.
async fn replace(
    params: &ConnectionParams,
    table: &str,
    ids: &[&str],
) -> Result<ClipboardImportResult, String> {
    let dir = tempfile::tempdir().unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(paths::FixedRuntimePaths::new(
            dir.path().into(),
            dir.path().into(),
        )),
        Arc::new(events::NoopRuntimeEvents),
        Arc::new(NoSecrets),
    );
    std::fs::write(
        runtime.paths.connections_file(),
        serde_json::json!([{"id": "c1", "name": "Import", "params": params}]).to_string(),
    )
    .unwrap();
    let request: ClipboardImportRequest = serde_json::from_value(serde_json::json!({
        "connection_id": "c1",
        "table_name": table,
        "schema": null,
        "columns": [{
            "name": "id",
            "data_type": "INTEGER",
            "is_nullable": false,
            "is_pk": true,
            "is_auto_increment": false,
            "default_value": null,
        }],
        "rows": ids.iter().map(|id| [id]).collect::<Vec<_>>(),
        "create_table": true,
        "if_exists": "replace",
    }))
    .unwrap();
    import_with_runtime(&runtime, None, request).await
}

async fn tables(connection: &mut MySqlConnection, database: &str) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT CAST(table_name AS CHAR) FROM information_schema.tables \
         WHERE table_schema = ? ORDER BY 1",
    )
    .bind(database)
    .fetch_all(connection)
    .await
    .unwrap()
}

async fn ids(connection: &mut MySqlConnection, database: &str, table: &str) -> Vec<i64> {
    sqlx::query_scalar(&format!(
        "SELECT CAST(id AS SIGNED) FROM `{database}`.`{table}` ORDER BY 1"
    ))
    .fetch_all(connection)
    .await
    .unwrap()
}

#[tokio::test]
#[ignore = "needs a disposable MySQL server, see the module docs"]
async fn a_failed_replace_keeps_the_existing_table() {
    let database = format!("tabularis_replace_{}", uuid::Uuid::new_v4().simple());
    let (mut connection, params) = connect(&database).await;
    tabularis_lib::drivers::registry::register_driver(MysqlDriver::new()).await;
    execute(&mut connection, &format!("CREATE DATABASE `{database}`")).await;

    let outcome = AssertUnwindSafe(async {
        execute(
            &mut connection,
            &format!(
                "CREATE TABLE `{database}`.items (id INT PRIMARY KEY); \
                 INSERT INTO `{database}`.items VALUES (1), (2); \
                 CREATE TABLE `{database}`.parent (id INT PRIMARY KEY); \
                 INSERT INTO `{database}`.parent VALUES (1); \
                 CREATE TABLE `{database}`.child (id INT PRIMARY KEY, \
                 FOREIGN KEY (id) REFERENCES `{database}`.parent (id)); \
                 INSERT INTO `{database}`.child VALUES (1)"
            ),
        )
        .await;
        let all = ["child", "items", "parent"];

        // A value that doesn't fit the column type.
        let error = replace(&params, "items", &["7", "n/a"]).await.unwrap_err();
        assert!(error.ends_with("the existing table was kept"), "{error}");
        assert_eq!(tables(&mut connection, &database).await, all);
        assert_eq!(ids(&mut connection, &database, "items").await, [1, 2]);

        // A table that can't be dropped, because a foreign key points to it.
        let error = replace(&params, "parent", &["7"]).await.unwrap_err();
        assert!(error.ends_with("the existing table was kept"), "{error}");
        assert_eq!(tables(&mut connection, &database).await, all);
        assert_eq!(ids(&mut connection, &database, "parent").await, [1]);
        let orphan = format!("INSERT INTO `{database}`.child VALUES (9)");
        assert!(connection.execute(sqlx::raw_sql(&orphan)).await.is_err());

        let result = replace(&params, "items", &["7", "8"]).await.unwrap();
        assert_eq!((result.rows_inserted, result.table_created), (2, true));
        assert_eq!(tables(&mut connection, &database).await, all);
        assert_eq!(ids(&mut connection, &database, "items").await, [7, 8]);

        // Without a table to replace.
        replace(&params, "fresh", &["5"]).await.unwrap();
        assert_eq!(ids(&mut connection, &database, "fresh").await, [5]);
        assert_eq!(
            tables(&mut connection, &database).await,
            ["child", "fresh", "items", "parent"]
        );
    })
    .catch_unwind()
    .await;

    close_pool(&params).await;
    execute(&mut connection, &format!("DROP DATABASE `{database}`")).await;
    connection.close().await.unwrap();
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}
