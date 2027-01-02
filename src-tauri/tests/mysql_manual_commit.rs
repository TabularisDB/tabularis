//! Opt-in coverage of MySQL tab sessions and Manual commit against a real
//! server: what the editor relies on when a tab holds a transaction.
//!
//! Run against a disposable, TLS-enabled local MySQL/MariaDB server:
//! `cargo test --test mysql_manual_commit -- --ignored --test-threads=1`
//! Set TABULARIS_TEST_MYSQL=1 and TABULARIS_TEST_MYSQL_HOST, _PORT, _USER,
//! and _PASSWORD explicitly. The account must be able to create databases.
//! Each test creates a UUID-named database and drops only the database it created.

use futures::FutureExt;
use serde_json::{json, Value};
use sqlx::mysql::{MySqlConnectOptions, MySqlSslMode};
use sqlx::{Connection, Executor, MySqlConnection, Row};
use std::future::Future;
use std::net::IpAddr;
use std::panic::AssertUnwindSafe;
use std::time::Duration;
use tabularis_lib::drivers::driver_trait::QuerySession;
use tabularis_lib::drivers::mysql::{self, tab_session};
use tabularis_lib::models::{ConnectionParams, DatabaseSelection};
use tabularis_lib::pool_manager::close_pool;

fn required_env(suffix: &str) -> String {
    let key = format!("TABULARIS_TEST_MYSQL{suffix}");
    std::env::var(&key).unwrap_or_else(|_| panic!("set {key} explicitly for the disposable server"))
}

fn quoted(identifier: &str) -> String {
    format!("`{}`", identifier.replace('`', "``"))
}

/// A UUID-named database with an `items (id INT PRIMARY KEY)` table, and a
/// connection of its own that sees only committed data.
struct Fixture {
    params: ConnectionParams,
    observer: MySqlConnection,
}

impl Fixture {
    /// Rows of `items` that other connections see.
    async fn committed_rows(&mut self) -> i64 {
        let table = format!("{}.items", quoted(self.params.database.primary()));
        let row = self
            .observer
            .fetch_one(sqlx::raw_sql(&format!("SELECT COUNT(*) FROM {table}")))
            .await
            .expect("count committed rows");
        row.try_get(0).expect("a count")
    }
}

fn manual(id: &str) -> Option<QuerySession<'_>> {
    Some(QuerySession {
        id,
        manual_commit: true,
    })
}

fn auto(id: &str) -> Option<QuerySession<'_>> {
    Some(QuerySession::auto_commit(id))
}

/// Run one statement in a tab, and return its result and whether the tab
/// is still inside a transaction.
async fn run(
    fixture: &Fixture,
    query: &str,
    session: Option<QuerySession<'_>>,
) -> Result<(Vec<Vec<Value>>, bool), String> {
    tab_session::execute_query_in_session(&fixture.params, query, None, 1, None, session)
        .await
        .map(|(result, in_transaction)| (result.rows, in_transaction))
}

/// The server's id for the connection pinned to `tab`.
async fn pinned_connection_id(fixture: &Fixture, tab: &str) -> u64 {
    let (rows, open) = run(fixture, "SELECT CONNECTION_ID()", manual(tab))
        .await
        .unwrap();
    assert!(open, "the tab holds a transaction");
    rows[0][0].as_u64().expect("a connection id")
}

async fn local_options() -> (MySqlConnectOptions, ConnectionParams) {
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
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        ssl_mode: Some("required".into()),
        ..Default::default()
    };
    (options, params)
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

/// Run `test` on a fresh database, and drop that database afterwards even
/// when the test fails.
async fn with_fixture<F, Fut>(test: F)
where
    F: FnOnce(Fixture) -> Fut,
    Fut: Future<Output = Fixture>,
{
    let (options, mut params) = local_options().await;
    let mut admin = connect(&options).await;
    let schema = format!("tabularis_manual_{}", uuid::Uuid::new_v4().simple());
    params.database = DatabaseSelection::Single(schema.clone());
    // No IF NOT EXISTS: an unexpected collision must never grant ownership of another database.
    admin
        .execute(sqlx::raw_sql(&format!(
            "CREATE DATABASE {}",
            quoted(&schema)
        )))
        .await
        .expect("create the fixture database");
    // From here the database is ours, so a failed setup drops it too.
    let outcome = AssertUnwindSafe(async {
        admin
            .execute(sqlx::raw_sql(&format!(
                "CREATE TABLE {}.items (id INT PRIMARY KEY)",
                quoted(&schema)
            )))
            .await
            .expect("create the fixture table");
        let fixture = Fixture {
            params: params.clone(),
            observer: connect(&options).await,
        };
        test(fixture).await
    })
    .catch_unwind()
    .await;

    // A failed test may leave a tab pinned: the pool would wait for its
    // connection, and the DROP for its transaction's locks.
    tab_session::release_all().await;
    close_pool(&params).await;
    let cleanup = admin
        .execute(sqlx::raw_sql(&format!("DROP DATABASE {}", quoted(&schema))))
        .await;
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
    cleanup.expect("drop the fixture database");
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn manual_commit_keeps_a_tab_s_statements_in_one_transaction() {
    with_fixture(|mut fixture| async move {
        let tab = "manual-one-transaction";
        let (_, open) = run(&fixture, "INSERT INTO items VALUES (1)", manual(tab))
            .await
            .unwrap();
        assert!(open, "the first statement opens the transaction");

        let (rows, open) = run(&fixture, "SELECT COUNT(*) FROM items", manual(tab))
            .await
            .unwrap();
        assert_eq!(rows[0][0], json!(1), "the tab sees its own change");
        assert!(open);
        assert_eq!(fixture.committed_rows().await, 0, "nobody else sees it");

        tab_session::rollback(tab).await.unwrap();
        assert!(!tab_session::in_transaction(tab).await);
        assert_eq!(fixture.committed_rows().await, 0, "Rollback undid it");

        run(&fixture, "INSERT INTO items VALUES (2)", manual(tab))
            .await
            .unwrap();
        tab_session::commit(tab).await.unwrap();
        assert!(!tab_session::in_transaction(tab).await);
        assert_eq!(
            fixture.committed_rows().await,
            1,
            "Commit made it permanent"
        );
        fixture
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn the_reported_state_follows_the_server_not_the_keywords() {
    with_fixture(|mut fixture| async move {
        let tab = "manual-server-state";
        run(&fixture, "INSERT INTO items VALUES (1)", manual(tab))
            .await
            .unwrap();

        let (_, open) = run(&fixture, "CREATE TABLE other (id INT)", manual(tab))
            .await
            .unwrap();
        assert!(!open, "DDL commits implicitly");
        assert_eq!(
            fixture.committed_rows().await,
            1,
            "and commits the insert with it"
        );

        let (_, open) = run(&fixture, "INSERT INTO items VALUES (2)", manual(tab))
            .await
            .unwrap();
        assert!(open, "the next statement opens a new transaction");
        let (_, open) = run(&fixture, "COMMIT", manual(tab)).await.unwrap();
        assert!(!open, "a typed COMMIT ends it");
        let (_, open) = run(&fixture, "INSERT INTO items VALUES (3)", manual(tab))
            .await
            .unwrap();
        assert!(
            open,
            "the statement after a typed COMMIT is not auto-committed"
        );

        let failed = run(&fixture, "INSERT INTO items VALUES (3)", manual(tab)).await;
        assert!(failed.is_err(), "duplicate key");
        assert!(
            tab_session::in_transaction(tab).await,
            "a failed statement leaves the transaction open"
        );
        tab_session::rollback(tab).await.unwrap();
        assert_eq!(fixture.committed_rows().await, 2);
        fixture
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn an_auto_commit_tab_keeps_a_transaction_it_opened_itself() {
    with_fixture(|mut fixture| async move {
        let tab = "auto-typed-begin";
        let (_, open) = run(&fixture, "INSERT INTO items VALUES (1)", auto(tab))
            .await
            .unwrap();
        assert!(!open, "auto-commit commits each statement");
        assert_eq!(fixture.committed_rows().await, 1);

        let (_, open) = run(&fixture, "BEGIN", auto(tab)).await.unwrap();
        assert!(open, "a typed BEGIN keeps the connection for the next run");
        run(&fixture, "INSERT INTO items VALUES (2)", auto(tab))
            .await
            .unwrap();
        assert_eq!(fixture.committed_rows().await, 1);
        let (_, open) = run(&fixture, "COMMIT", auto(tab)).await.unwrap();
        assert!(!open);
        assert_eq!(fixture.committed_rows().await, 2);
        fixture
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn closing_a_tab_rolls_back_and_hands_back_a_clean_connection() {
    with_fixture(|mut fixture| async move {
        let tab = "manual-closed";
        run(&fixture, "INSERT INTO items VALUES (1)", manual(tab))
            .await
            .unwrap();
        tab_session::release(tab).await;
        assert!(!tab_session::in_transaction(tab).await);
        assert_eq!(fixture.committed_rows().await, 0, "closing rolled back");

        // Whichever pooled connection it gets, a run without a session commits.
        for id in 10..15 {
            let insert = format!("INSERT INTO items VALUES ({id})");
            mysql::execute_query(&fixture.params, &insert, None, 1, None)
                .await
                .unwrap();
        }
        assert_eq!(
            fixture.committed_rows().await,
            5,
            "pooled connections run with autocommit on again"
        );
        fixture
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn an_export_in_the_tab_sees_its_uncommitted_rows() {
    with_fixture(|fixture| async move {
        let tab = "manual-export";
        run(&fixture, "INSERT INTO items VALUES (7)", manual(tab))
            .await
            .unwrap();

        let mut exported = Vec::new();
        mysql::export::stream_query(
            &fixture.params,
            "SELECT id FROM items",
            Some(tab),
            false,
            |_, row| {
                exported.push(row[0].clone());
                Ok(())
            },
        )
        .await
        .unwrap();

        assert_eq!(exported, vec![json!(7)]);
        assert!(
            tab_session::in_transaction(tab).await,
            "the export keeps the transaction"
        );
        tab_session::rollback(tab).await.unwrap();
        fixture
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn an_export_holds_binary_values_over_the_preview_size_in_full() {
    with_fixture(|fixture| async move {
        let mut lengths = Vec::new();
        for full_binary in [false, true] {
            mysql::export::stream_query(
                &fixture.params,
                "SELECT CAST(REPEAT(X'00FF', 15000) AS BINARY)",
                None,
                full_binary,
                |_, row| {
                    let base64 = row[0].as_str().unwrap().rsplit(':').next().unwrap();
                    lengths.push(base64.len());
                    Ok(())
                },
            )
            .await
            .unwrap();
        }
        // Base64 of the 10,240 byte preview, then of all 30,000 bytes.
        assert_eq!(lengths, vec![13_656, 40_000]);
        fixture
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn stop_keeps_the_tab_s_transaction() {
    with_fixture(|mut fixture| async move {
        let tab = "manual-stop";
        run(&fixture, "INSERT INTO items VALUES (1)", manual(tab))
            .await
            .unwrap();

        let params = fixture.params.clone();
        let slow = tokio::spawn(async move {
            tab_session::execute_query_in_session(
                &params,
                "SELECT SLEEP(30)",
                None,
                1,
                None,
                manual(tab),
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(500)).await;
        slow.abort();

        let open = tokio::time::timeout(Duration::from_secs(15), tab_session::in_transaction(tab))
            .await
            .expect("the stopped statement ends quickly");
        assert!(open, "Stop does not roll the transaction back");
        let (rows, _) = run(&fixture, "SELECT COUNT(*) FROM items", manual(tab))
            .await
            .unwrap();
        assert_eq!(rows[0][0], json!(1), "the earlier insert is still there");
        assert_eq!(fixture.committed_rows().await, 0);
        tab_session::rollback(tab).await.unwrap();
        fixture
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn a_batch_goes_on_after_a_failed_statement() {
    with_fixture(|mut fixture| async move {
        let tab = "manual-batch";
        let queries = [
            "INSERT INTO items VALUES (1)",
            "INSERT INTO items VALUES (1)",
            "INSERT INTO items VALUES (2)",
        ]
        .map(String::from);
        let (results, open) = tab_session::execute_batch_in_session(
            &fixture.params,
            &queries,
            None,
            1,
            None,
            manual(tab),
            None,
        )
        .await
        .unwrap();

        let failed: Vec<bool> = results.iter().map(|r| r.error.is_some()).collect();
        assert_eq!(failed, [false, true, false], "only the duplicate fails");
        assert!(open, "the batch stays in the tab's transaction");
        assert_eq!(fixture.committed_rows().await, 0);
        tab_session::commit(tab).await.unwrap();
        assert_eq!(fixture.committed_rows().await, 2);
        fixture
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn a_connection_the_server_closed_ends_the_transaction() {
    with_fixture(|mut fixture| async move {
        for tab in ["killed-then-read", "killed-then-commit"] {
            run(&fixture, "INSERT INTO items VALUES (1)", manual(tab))
                .await
                .unwrap();
            let id = pinned_connection_id(&fixture, tab).await;
            fixture
                .observer
                .execute(sqlx::raw_sql(&format!("KILL CONNECTION {id}")))
                .await
                .expect("kill the pinned connection");
            tokio::time::sleep(Duration::from_millis(300)).await;
        }

        assert!(
            !tab_session::in_transaction("killed-then-read").await,
            "a closed connection holds no transaction"
        );
        assert!(
            tab_session::commit("killed-then-commit").await.is_err(),
            "the commit cannot have gone through"
        );
        assert!(!tab_session::in_transaction("killed-then-commit").await);
        assert_eq!(fixture.committed_rows().await, 0);
        fixture
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn a_batch_reports_the_statements_a_lost_connection_skipped() {
    with_fixture(|mut fixture| async move {
        let tab = "manual-lost-mid-batch";
        run(&fixture, "INSERT INTO items VALUES (1)", manual(tab))
            .await
            .unwrap();
        let id = pinned_connection_id(&fixture, tab).await;
        let queries = [
            format!("KILL CONNECTION {id}"),
            "INSERT INTO items VALUES (2)".to_string(),
        ];

        let error = tab_session::execute_batch_in_session(
            &fixture.params,
            &queries,
            None,
            1,
            None,
            manual(tab),
            None,
        )
        .await
        .expect_err("the second statement could not run, which is not a success");

        assert!(error.contains("connection was lost"), "{error}");
        assert!(!tab_session::in_transaction(tab).await);
        assert_eq!(fixture.committed_rows().await, 0);
        fixture
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn an_interrupted_export_keeps_the_tab_s_transaction() {
    with_fixture(|mut fixture| async move {
        let tab = "manual-export-interrupted";
        for id in 1..=3 {
            run(
                &fixture,
                &format!("INSERT INTO items VALUES ({id})"),
                manual(tab),
            )
            .await
            .unwrap();
        }

        let failed = mysql::export::stream_query(
            &fixture.params,
            "SELECT id FROM items",
            Some(tab),
            false,
            |_, _| Err("disk full".to_string()),
        )
        .await;
        assert!(failed.is_err());
        assert!(tab_session::in_transaction(tab).await, "a failed sink");

        let params = fixture.params.clone();
        let slow = tokio::spawn(async move {
            mysql::export::stream_query(
                &params,
                "SELECT id, SLEEP(10) FROM items",
                Some(tab),
                false,
                |_, _| Ok(()),
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(500)).await;
        slow.abort();
        let open = tokio::time::timeout(Duration::from_secs(15), tab_session::in_transaction(tab))
            .await
            .expect("the cancelled export stops quickly");
        assert!(open, "a cancelled export");

        // Stopped on the server: the tab's next statement does not wait for it.
        let count = run(&fixture, "SELECT COUNT(*) FROM items", manual(tab));
        let (rows, _) = tokio::time::timeout(Duration::from_secs(5), count)
            .await
            .expect("the cancelled export no longer holds the connection")
            .unwrap();
        assert_eq!(rows[0][0], json!(3));
        assert_eq!(fixture.committed_rows().await, 0);
        tab_session::rollback(tab).await.unwrap();
        fixture
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn a_typed_autocommit_setting_does_not_outlast_its_statement() {
    with_fixture(|mut fixture| async move {
        let (_, open) = run(&fixture, "SET autocommit = 0", auto("auto-typed-off"))
            .await
            .unwrap();
        assert!(!open, "no transaction yet, so the connection goes back");
        for id in 10..15 {
            let insert = format!("INSERT INTO items VALUES ({id})");
            mysql::execute_query(&fixture.params, &insert, None, 1, None)
                .await
                .unwrap();
        }
        assert_eq!(
            fixture.committed_rows().await,
            5,
            "the pool got it back with autocommit on"
        );

        let tab = "manual-typed-on";
        run(&fixture, "SET autocommit = 1", manual(tab))
            .await
            .unwrap();
        let (_, open) = run(&fixture, "INSERT INTO items VALUES (1)", manual(tab))
            .await
            .unwrap();
        assert!(open, "the next statement runs in Manual commit again");
        assert_eq!(fixture.committed_rows().await, 5);
        tab_session::rollback(tab).await.unwrap();
        fixture
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn commit_ends_the_transaction_whatever_the_completion_type() {
    with_fixture(|mut fixture| async move {
        let tab = "manual-chain";
        run(&fixture, "SET SESSION completion_type = CHAIN", manual(tab))
            .await
            .unwrap();
        run(&fixture, "INSERT INTO items VALUES (1)", manual(tab))
            .await
            .unwrap();

        tab_session::commit(tab).await.unwrap();

        assert!(
            !tab_session::in_transaction(tab).await,
            "Commit does not chain a new transaction"
        );
        assert_eq!(fixture.committed_rows().await, 1);
        fixture
    })
    .await;
}
