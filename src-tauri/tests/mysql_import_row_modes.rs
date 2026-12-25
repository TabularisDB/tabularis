//! Importing into an existing table by key (issue #1716) against a real
//! MySQL/MariaDB server: the statements the import builds for MySQL run in one
//! transaction through the MySQL driver.
//!
//! Run against a disposable, TLS-enabled local MySQL/MariaDB server:
//! `cargo test --test mysql_import_row_modes -- --ignored --nocapture`
//! Set TABULARIS_TEST_MYSQL=1 and TABULARIS_TEST_MYSQL_HOST, _PORT, _USER,
//! and _PASSWORD explicitly. The account must be able to create databases and
//! triggers. Each test creates one UUID-named database and drops only that.

use futures::FutureExt;
use sqlx::mysql::{MySqlConnectOptions, MySqlSslMode};
use sqlx::{Connection, Executor, MySqlConnection, Row};
use std::net::IpAddr;
use std::panic::AssertUnwindSafe;
use std::time::Duration;
use tabularis_lib::application::import_row_modes::{
    count_existing, strategy, write_statements, Batch, RowMode, Strategy,
};
use tabularis_lib::drivers::driver_trait::{DatabaseDriver, SqlDialect};
use tabularis_lib::drivers::mysql::MysqlDriver;
use tabularis_lib::models::{ConnectionParams, DatabaseSelection};
use tabularis_lib::pool_manager::close_pool;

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

/// Writes `rows` (id, name literals) into `items` by its primary key in
/// `mode`, as the import does, and returns how many had a key that existed.
async fn import(
    params: &ConnectionParams,
    mode: RowMode,
    rows: &[[&str; 2]],
) -> Result<usize, String> {
    let strategy = strategy(Some(SqlDialect::Mysql), true, false);
    assert_eq!(strategy, Strategy::OnDuplicateKey);
    import_columns(params, mode, strategy, ["`id`", "`name`"], rows).await
}

/// [`import`] into `columns`, the first being the key.
async fn import_columns(
    params: &ConnectionParams,
    mode: RowMode,
    strategy: Strategy,
    columns: [&str; 2],
    rows: &[[&str; 2]],
) -> Result<usize, String> {
    let columns = columns.map(String::from).to_vec();
    let rows: Vec<Vec<String>> = rows
        .iter()
        .map(|r| r.iter().map(|v| v.to_string()).collect())
        .collect();
    let batch = Batch {
        table: "`items`",
        columns: &columns,
        key: &[0],
        rows: &rows,
    };
    let mut statements = vec![count_existing(&batch)];
    statements.extend(write_statements(
        mode,
        strategy,
        Some(SqlDialect::Mysql),
        &batch,
    ));
    let results = MysqlDriver::new()
        .execute_in_transaction(params, &statements, None)
        .await?;
    let count = results[0].rows[0][0].clone();
    Ok(match count {
        serde_json::Value::Number(n) => n.as_u64().unwrap() as usize,
        serde_json::Value::String(s) => s.parse().unwrap(),
        other => panic!("unexpected count {other}"),
    })
}

/// `id=name` of every item, and how many rows the AFTER UPDATE trigger wrote.
async fn read_back(connection: &mut MySqlConnection, database: &str) -> (Vec<String>, i64) {
    let items = connection
        .fetch_all(sqlx::raw_sql(&format!(
            "SELECT CONCAT(id, '=', name) FROM `{database}`.items ORDER BY id"
        )))
        .await
        .expect("read items")
        .iter()
        .map(|row| row.get::<String, _>(0))
        .collect();
    let audited = connection
        .fetch_one(sqlx::raw_sql(&format!(
            "SELECT COUNT(*) FROM `{database}`.audit"
        )))
        .await
        .expect("read audit")
        .get::<i64, _>(0);
    (items, audited)
}

/// Runs an import in `mode` against `items(1, 'Old')`, whose AFTER UPDATE
/// trigger writes an audit row, and returns the existing-key count, the items
/// and the audit row count.
async fn import_into_audited_table(mode: RowMode) -> (Result<usize, String>, Vec<String>, i64) {
    let database = format!("tabularis_row_modes_{}", uuid::Uuid::new_v4().simple());
    let (mut connection, params) = connect(&database).await;
    tabularis_lib::drivers::registry::register_driver(MysqlDriver::new()).await;
    // No IF NOT EXISTS: an unexpected collision must never grant ownership of
    // another database.
    execute(
        &mut connection,
        &format!("CREATE DATABASE `{database}` CHARACTER SET utf8mb4"),
    )
    .await;
    let outcome = AssertUnwindSafe(async {
        for sql in [
            format!("CREATE TABLE `{database}`.items (id INT PRIMARY KEY, name VARCHAR(50) NOT NULL)"),
            format!("CREATE TABLE `{database}`.audit (id INT AUTO_INCREMENT PRIMARY KEY, item INT NOT NULL)"),
            format!(
                "CREATE TRIGGER `{database}`.items_updated AFTER UPDATE ON `{database}`.items \
                 FOR EACH ROW INSERT INTO `{database}`.audit (item) VALUES (NEW.id)"
            ),
            format!("INSERT INTO `{database}`.items VALUES (1, 'Old')"),
        ] {
            execute(&mut connection, &sql).await;
        }
        let existing = import(&params, mode, &[["1", "'New 1'"], ["2", "'New 2'"]]).await;
        let (items, audited) = read_back(&mut connection, &database).await;
        (existing, items, audited)
    })
    .catch_unwind()
    .await;
    close_pool(&params).await;
    let dropped = connection
        .execute(sqlx::raw_sql(&format!("DROP DATABASE `{database}`")))
        .await;
    let outcome = outcome.unwrap_or_else(|panic| std::panic::resume_unwind(panic));
    dropped.expect("drop the test database");
    outcome
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn skip_leaves_existing_rows_and_their_update_triggers_alone() {
    let (existing, items, audited) = import_into_audited_table(RowMode::Skip).await;
    assert_eq!(existing, Ok(1));
    assert_eq!(items, vec!["1=Old", "2=New 2"]);
    assert_eq!(
        audited, 0,
        "Skip ran the UPDATE trigger of the existing row"
    );
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn upsert_updates_existing_rows_through_their_update_triggers() {
    let (existing, items, audited) = import_into_audited_table(RowMode::Upsert).await;
    assert_eq!(existing, Ok(1));
    assert_eq!(items, vec!["1=New 1", "2=New 2"]);
    assert_eq!(audited, 1);
}

/// A MyISAM table cannot roll back, so a keyed import into it is refused
/// before any write: otherwise a failure later in the batch would leave the
/// earlier rows of the batch updated while the import reports an error.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn update_refuses_a_table_without_transactions_before_writing() {
    let database = format!("tabularis_row_modes_{}", uuid::Uuid::new_v4().simple());
    let (mut connection, params) = connect(&database).await;
    tabularis_lib::drivers::registry::register_driver(MysqlDriver::new()).await;
    execute(
        &mut connection,
        &format!("CREATE DATABASE `{database}` CHARACTER SET utf8mb4"),
    )
    .await;
    let outcome = AssertUnwindSafe(async {
        for sql in [
            format!(
                "CREATE TABLE `{database}`.items (id INT PRIMARY KEY, name VARCHAR(50) NOT NULL UNIQUE) ENGINE=MyISAM"
            ),
            format!("INSERT INTO `{database}`.items VALUES (1, 'a'), (2, 'b')"),
        ] {
            execute(&mut connection, &sql).await;
        }
        // The second update breaks the unique name after the first applied.
        let existing = import(
            &params,
            RowMode::Update,
            &[["1", "'new-a'"], ["2", "'new-a'"]],
        )
        .await;
        let items: Vec<String> = connection
            .fetch_all(sqlx::raw_sql(&format!(
                "SELECT CONCAT(id, '=', name) FROM `{database}`.items ORDER BY id"
            )))
            .await
            .expect("read items")
            .iter()
            .map(|row| row.get::<String, _>(0))
            .collect();
        (existing, items)
    })
    .catch_unwind()
    .await;
    close_pool(&params).await;
    let dropped = connection
        .execute(sqlx::raw_sql(&format!("DROP DATABASE `{database}`")))
        .await;
    let (existing, items) = outcome.unwrap_or_else(|panic| std::panic::resume_unwind(panic));
    dropped.expect("drop the test database");
    let error = existing.expect_err("a MyISAM table was written to");
    assert!(
        error.contains("does not support transactions"),
        "unexpected error: {error}"
    );
    assert_eq!(items, vec!["1=a", "2=b"]);
}

/// `name` is NOT NULL without a default and the import leaves it out: rows
/// that exist are still updated or skipped, and only a new row fails (#1916).
/// MariaDB is left out: it checks the columns of an `INSERT ... SELECT` before
/// it reads a row, so there the statement fails even when it inserts nothing.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL server with TLS"]
async fn existing_rows_are_written_without_a_value_for_a_required_column() {
    let database = format!("tabularis_row_modes_{}", uuid::Uuid::new_v4().simple());
    let (mut connection, params) = connect(&database).await;
    let version: String = connection
        .fetch_one(sqlx::raw_sql("SELECT VERSION()"))
        .await
        .expect("read the server version")
        .get(0);
    if version.contains("MariaDB") {
        return;
    }
    tabularis_lib::drivers::registry::register_driver(MysqlDriver::new()).await;
    execute(
        &mut connection,
        &format!("CREATE DATABASE `{database}` CHARACTER SET utf8mb4"),
    )
    .await;
    let outcome = AssertUnwindSafe(async {
        for sql in [
            format!("CREATE TABLE `{database}`.items (id INT PRIMARY KEY, name VARCHAR(50) NOT NULL, price INT)"),
            format!("INSERT INTO `{database}`.items VALUES (1, 'Old', 1)"),
        ] {
            execute(&mut connection, &sql).await;
        }
        let strategy = strategy(Some(SqlDialect::Mysql), true, true);
        let columns = ["`id`", "`price`"];
        for (mode, want) in [(RowMode::Skip, "1=Old/1"), (RowMode::Upsert, "1=Old/5")] {
            let existing = import_columns(&params, mode, strategy, columns, &[["1", "5"]]).await;
            assert_eq!(existing, Ok(1), "{mode:?}");
            let new = import_columns(&params, mode, strategy, columns, &[["2", "5"]]).await;
            assert!(new.is_err(), "{mode:?}: a new row needs a name");
            let items: Vec<String> = connection
                .fetch_all(sqlx::raw_sql(&format!(
                    "SELECT CONCAT(id, '=', name, '/', price) FROM `{database}`.items ORDER BY id"
                )))
                .await
                .expect("read items")
                .iter()
                .map(|row| row.get::<String, _>(0))
                .collect();
            assert_eq!(items, vec![want], "{mode:?}");
        }
    })
    .catch_unwind()
    .await;
    close_pool(&params).await;
    let dropped = connection
        .execute(sqlx::raw_sql(&format!("DROP DATABASE `{database}`")))
        .await;
    outcome.unwrap_or_else(|panic| std::panic::resume_unwind(panic));
    dropped.expect("drop the test database");
}
