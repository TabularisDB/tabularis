//! Opt-in coverage of `mysql::execute_cancellable` against a real server: a
//! query is reported as stopped only when the server has ended it, and nothing
//! else on the server is stopped with it.
//!
//! Run against a disposable, TLS-enabled local MySQL/MariaDB server:
//! `cargo test --test mysql_cancellable_query -- --ignored --nocapture`
//! Set TABULARIS_TEST_MYSQL=1 and TABULARIS_TEST_MYSQL_HOST, _PORT, _USER,
//! and _PASSWORD explicitly. The account must be able to create databases.
//! Each run creates a UUID-named database and drops only the database it created.

use futures::FutureExt;
use sqlx::mysql::{MySqlConnectOptions, MySqlSslMode};
use sqlx::{Connection, Executor, MySqlConnection, Row};
use std::net::IpAddr;
use std::panic::AssertUnwindSafe;
use std::time::{Duration, Instant};
use tabularis_lib::commands::TransactionalCancelSignal;
use tabularis_lib::drivers::cancellable::{Cancellable, CancellableQuery};
use tabularis_lib::drivers::mysql;
use tabularis_lib::models::{ConnectionParams, DatabaseSelection, QueryResult};
use tabularis_lib::pool_manager::close_pool;

fn required_env(suffix: &str) -> String {
    let key = format!("TABULARIS_TEST_MYSQL{suffix}");
    std::env::var(&key).unwrap_or_else(|_| panic!("set {key} explicitly for the disposable server"))
}

async fn connect(options: &MySqlConnectOptions) -> MySqlConnection {
    tokio::time::timeout(
        Duration::from_secs(10),
        MySqlConnection::connect_with(options),
    )
    .await
    .expect("test server connection timed out")
    .expect("cannot connect to the explicitly configured TLS test server")
}

async fn execute(connection: &mut MySqlConnection, sql: &str) {
    connection
        .execute(sqlx::raw_sql(sql))
        .await
        .unwrap_or_else(|error| panic!("fixture SQL failed: {error}; SQL: {sql}"));
}

/// How many statements containing `marker` the server is running, not
/// counting the one that asks.
async fn running(admin: &mut MySqlConnection, marker: &str) -> i64 {
    let sql = format!(
        "SELECT COUNT(*) FROM information_schema.PROCESSLIST \
         WHERE ID <> CONNECTION_ID() AND INFO LIKE '%{marker}%'"
    );
    let row = admin.fetch_one(sqlx::raw_sql(&sql)).await.unwrap();
    row.try_get(0).unwrap()
}

async fn wait_until_running(admin: &mut MySqlConnection, marker: &str) {
    for _ in 0..100 {
        if running(admin, marker).await > 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the server never ran {marker}");
}

fn query<'a>(
    params: &'a ConnectionParams,
    query: &'a str,
    read_only: bool,
) -> CancellableQuery<'a> {
    CancellableQuery {
        params,
        query,
        limit: Some(10),
        schema: None,
        read_only,
    }
}

/// Starts `sql`, cancels it once the server runs it, and returns the outcome.
async fn cancel_running(
    admin: &mut MySqlConnection,
    params: &ConnectionParams,
    sql: &str,
    read_only: bool,
) -> Result<Cancellable<QueryResult>, String> {
    let cancel = TransactionalCancelSignal::new();
    let started = Instant::now();
    let (outcome, ()) = tokio::join!(
        mysql::execute_cancellable(query(params, sql, read_only), &cancel),
        async {
            wait_until_running(admin, "cancel_me").await;
            cancel.cancel();
        }
    );
    assert!(
        started.elapsed() < Duration::from_secs(20),
        "the statement ran to its end"
    );
    outcome
}

async fn exercise(options: &MySqlConnectOptions, params: &ConnectionParams, schema: &str) {
    let mut admin = connect(options).await;
    execute(
        &mut admin,
        &format!("CREATE TABLE `{schema}`.items (id INT)"),
    )
    .await;
    execute(
        &mut admin,
        &format!("INSERT INTO `{schema}`.items VALUES (1), (2)"),
    )
    .await;

    // Somebody else's statement, on a session of its own.
    let mut other = connect(options).await;
    let bystander = tokio::spawn(async move {
        let row = other
            .fetch_one(sqlx::raw_sql("SELECT SLEEP(8), 'bystander'"))
            .await
            .unwrap();
        row.try_get::<i64, _>(0).unwrap()
    });
    wait_until_running(&mut admin, "bystander").await;

    for (sql, read_only) in [
        ("SELECT 'cancel_me', SLEEP(60) FROM items", true),
        ("SELECT 'cancel_me', SLEEP(60) FROM items", false),
        // MySQL answers this one with a row when it is killed, not an error.
        ("SELECT SLEEP(60), 'cancel_me'", true),
    ] {
        let outcome = cancel_running(&mut admin, params, sql, read_only).await;
        assert!(
            matches!(outcome, Ok(Cancellable::Stopped)),
            "{sql}: {outcome:?}"
        );
        assert_eq!(
            running(&mut admin, "cancel_me").await,
            0,
            "{sql}: reported as stopped while the server still runs it"
        );

        // The connection went back to the pool without the kill, or the
        // read-only transaction, sticking to it.
        for _ in 0..6 {
            mysql::execute_query(params, "INSERT INTO items VALUES (3)", None, 1, None)
                .await
                .expect("writes still work after a cancelled read");
        }
    }

    assert_eq!(
        bystander.await.unwrap(),
        0,
        "another session's statement must run to its end"
    );

    let cancel = TransactionalCancelSignal::new();
    let finished = mysql::execute_cancellable(
        query(params, "SELECT id FROM items WHERE id < 3", true),
        &cancel,
    )
    .await;
    match finished.unwrap() {
        Cancellable::Finished(result) => assert_eq!(result.rows.len(), 2),
        other => panic!("{other:?}"),
    }
    let refused =
        mysql::execute_cancellable(query(params, "INSERT INTO items VALUES (4)", true), &cancel)
            .await;
    assert!(refused.is_err(), "the server must refuse a write");

    cancel.cancel();
    let never_sent = mysql::execute_cancellable(query(params, "SELECT nope", true), &cancel).await;
    assert!(matches!(never_sent, Ok(Cancellable::Stopped)));
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn a_cancelled_query_has_ended_on_the_server() {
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
    let schema = format!("tabularis_cancel_{}", uuid::Uuid::new_v4().simple());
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

    let mut admin = connect(&options).await;
    // No IF NOT EXISTS: an unexpected collision must never grant ownership of another database.
    execute(&mut admin, &format!("CREATE DATABASE `{schema}`")).await;
    let outcome = AssertUnwindSafe(exercise(&options, &params, &schema))
        .catch_unwind()
        .await;
    close_pool(&params).await;
    execute(&mut admin, &format!("DROP DATABASE `{schema}`")).await;
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}
