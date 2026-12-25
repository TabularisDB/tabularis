//! Opt-in coverage that a `USE` run in the editor does not move the data grid
//! to another database, against a real server.
//!
//! Run against a disposable, TLS-enabled local MySQL/MariaDB server:
//! `cargo test --test mysql_use_database -- --ignored --test-threads=1`
//! Set TABULARIS_TEST_MYSQL=1 and TABULARIS_TEST_MYSQL_HOST, _PORT, _USER,
//! and _PASSWORD explicitly. The account must be able to create databases.
//! Each test creates two UUID-named databases and drops only those.

use futures::FutureExt;
use serde_json::{json, Value};
use sqlx::mysql::{MySqlConnectOptions, MySqlSslMode};
use sqlx::{Connection, Executor, MySqlConnection, Row};
use std::collections::HashMap;
use std::future::Future;
use std::net::IpAddr;
use std::panic::AssertUnwindSafe;
use std::time::Duration;
use tabularis_lib::commands::TransactionalCancelSignal;
use tabularis_lib::drivers::driver_trait::QuerySession;
use tabularis_lib::drivers::mysql::{self, tab_session};
use tabularis_lib::models::{ConnectionParams, DatabaseSelection};
use tabularis_lib::pool_manager::close_pool;

const ROWS: i64 = 20;

fn required_env(suffix: &str) -> String {
    let key = format!("TABULARIS_TEST_MYSQL{suffix}");
    std::env::var(&key).unwrap_or_else(|_| panic!("set {key} explicitly for the disposable server"))
}

/// Databases `own` (the connection's) and `other`, each with the same
/// `items` rows, and a connection of its own to look at them.
struct Fixture {
    params: ConnectionParams,
    observer: MySqlConnection,
    own: String,
    other: String,
}

impl Fixture {
    /// How many of the server's connections have `database` selected.
    async fn connections_on(&mut self, database: &str) -> i64 {
        let sql =
            format!("SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE DB = '{database}'");
        self.observer
            .fetch_one(sqlx::raw_sql(&sql))
            .await
            .expect("read the process list")
            .try_get(0)
            .expect("a count")
    }

    /// No connection stays on the other database. A closed one takes a
    /// moment to leave the process list.
    async fn assert_other_database_is_left(&mut self) {
        let other = self.other.clone();
        for _ in 0..40 {
            if self.connections_on(&other).await == 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("a pooled connection is still on the other database");
    }

    async fn rows(&mut self, database: &str) -> Vec<String> {
        let sql = format!("SELECT CONCAT(id, ':', name) FROM `{database}`.items ORDER BY id");
        self.observer
            .fetch_all(sqlx::raw_sql(&sql))
            .await
            .expect("read the rows")
            .iter()
            .map(|row| row.try_get_unchecked(0).expect("a value"))
            .collect()
    }
}

fn seeded_rows() -> Vec<String> {
    (1..=ROWS).map(|id| format!("{id}:seed")).collect()
}

/// Run one statement in an editor tab.
async fn editor(
    params: &ConnectionParams,
    sql: &str,
    session: QuerySession<'_>,
) -> Vec<Vec<Value>> {
    tab_session::execute_query_in_session(params, sql, None, 1, None, Some(session))
        .await
        .unwrap_or_else(|error| panic!("`{sql}` failed: {error}"))
        .0
        .rows
}

fn auto(id: &str) -> QuerySession<'_> {
    QuerySession::auto_commit(id)
}

fn values(pairs: &[(&str, Value)]) -> HashMap<String, Value> {
    pairs
        .iter()
        .map(|(column, value)| (column.to_string(), value.clone()))
        .collect()
}

/// The data grid's saves: update every row, delete half, add as many.
async fn grid_writes(params: &ConnectionParams) {
    for id in 1..=ROWS {
        let key = values(&[("id", json!(id))]);
        let expected = values(&[("name", json!("seed"))]);
        let updated = mysql::update_record_with_expected(
            params,
            "items",
            &key,
            "name",
            json!("edited"),
            Some(&expected),
            1024,
        )
        .await;
        assert_eq!(updated, Ok(1), "update {id}");
    }
    for id in 1..=ROWS / 2 {
        let key = values(&[("id", json!(id))]);
        assert_eq!(
            mysql::delete_record(params, "items", &key).await,
            Ok(1),
            "delete {id}"
        );
    }
    for id in ROWS + 1..=ROWS + ROWS / 2 {
        let row = values(&[("id", json!(id)), ("name", json!("added"))]);
        assert_eq!(
            mysql::insert_record(params, "items", row, 1024).await,
            Ok(1),
            "insert {id}"
        );
    }
}

fn rows_after_grid_writes() -> Vec<String> {
    (ROWS / 2 + 1..=ROWS)
        .map(|id| format!("{id}:edited"))
        .chain((ROWS + 1..=ROWS + ROWS / 2).map(|id| format!("{id}:added")))
        .collect()
}

async fn with_fixture<F, Fut>(test: F)
where
    F: FnOnce(Fixture) -> Fut,
    Fut: Future<Output = ()>,
{
    assert_eq!(required_env(""), "1", "set TABULARIS_TEST_MYSQL=1");
    let host = required_env("_HOST");
    assert!(
        host == "localhost" || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback()),
        "this destructive fixture only accepts a local disposable server"
    );
    let port: u16 = required_env("_PORT").parse().expect("valid port");
    let username = required_env("_USER");
    let password = required_env("_PASSWORD");
    let options = MySqlConnectOptions::new()
        .host(&host)
        .port(port)
        .username(&username)
        .password(&password)
        .ssl_mode(MySqlSslMode::Required);
    let mut admin = MySqlConnection::connect_with(&options)
        .await
        .expect("connect to the test server");

    let unique = uuid::Uuid::new_v4().simple().to_string();
    let own = format!("tabularis_use_a_{unique}");
    let other = format!("tabularis_use_b_{unique}");
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        ssl_mode: Some("required".into()),
        database: DatabaseSelection::Single(own.clone()),
        ..Default::default()
    };
    let seed = (1..=ROWS)
        .map(|id| format!("({id}, 'seed')"))
        .collect::<Vec<_>>()
        .join(", ");
    for database in [&own, &other] {
        // No IF NOT EXISTS: a collision must never grant ownership of another database.
        let setup = format!(
            "CREATE DATABASE `{database}`; \
             CREATE TABLE `{database}`.items (id INT PRIMARY KEY, name VARCHAR(20)); \
             INSERT INTO `{database}`.items VALUES {seed}"
        );
        admin
            .execute(sqlx::raw_sql(&setup))
            .await
            .expect("create a fixture database");
    }
    let fixture = Fixture {
        params: params.clone(),
        observer: MySqlConnection::connect_with(&options)
            .await
            .expect("connect to the test server"),
        own: own.clone(),
        other: other.clone(),
    };

    let outcome = AssertUnwindSafe(test(fixture)).catch_unwind().await;

    tab_session::release_all().await;
    close_pool(&params).await;
    for database in [&own, &other] {
        admin
            .execute(sqlx::raw_sql(&format!("DROP DATABASE `{database}`")))
            .await
            .expect("drop a fixture database");
    }
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn grid_writes_without_use_change_the_connection_s_database() {
    with_fixture(|mut f| async move {
        editor(&f.params, "SELECT 1", auto("use-control")).await;
        grid_writes(&f.params).await;

        assert_eq!(f.rows(&f.own.clone()).await, rows_after_grid_writes());
        assert_eq!(f.rows(&f.other.clone()).await, seeded_rows());
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn grid_writes_after_use_change_the_connection_s_database() {
    with_fixture(|mut f| async move {
        editor(&f.params, &format!("USE `{}`", f.other), auto("use-tab")).await;
        grid_writes(&f.params).await;

        assert_eq!(f.rows(&f.own.clone()).await, rows_after_grid_writes());
        assert_eq!(f.rows(&f.other.clone()).await, seeded_rows());
    })
    .await;
}

fn use_other(f: &Fixture) -> Vec<String> {
    vec![format!("/* switch */ use `{}`", f.other)]
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn use_does_not_stay_after_a_query() {
    with_fixture(|mut f| async move {
        let sql = use_other(&f);
        mysql::execute_query(&f.params, &sql[0], None, 1, None)
            .await
            .expect("execute_query");
        f.assert_other_database_is_left().await;
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn use_does_not_stay_when_it_is_not_the_first_statement() {
    with_fixture(|mut f| async move {
        for sql in [
            format!("BEGIN; USE `{}`; COMMIT", f.other),
            format!("/*!50001 USE `{}` */", f.other),
        ] {
            mysql::execute_query(&f.params, &sql, None, 1, None)
                .await
                .unwrap_or_else(|error| panic!("`{sql}` failed: {error}"));
            f.assert_other_database_is_left().await;
        }
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn use_does_not_stay_after_a_script() {
    with_fixture(|mut f| async move {
        let sql = use_other(&f);
        mysql::execute_batch(&f.params, &sql, None, 1, None, None)
            .await
            .expect("execute_batch");
        f.assert_other_database_is_left().await;
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn use_does_not_stay_after_a_transaction() {
    with_fixture(|mut f| async move {
        let sql = use_other(&f);
        mysql::execute_in_transaction(&f.params, &sql, None)
            .await
            .expect("execute_in_transaction");
        f.assert_other_database_is_left().await;
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn use_does_not_stay_after_a_transactional_batch() {
    with_fixture(|mut f| async move {
        let sql = use_other(&f);
        let cancel = TransactionalCancelSignal::new();
        mysql::execute_transactional_batch(&f.params, &sql, None, &cancel, None)
            .await
            .expect("execute_transactional_batch");
        f.assert_other_database_is_left().await;
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn use_does_not_stay_after_an_editor_tab_run() {
    with_fixture(|mut f| async move {
        let sql = use_other(&f);
        editor(&f.params, &sql[0], auto("use-run")).await;
        f.assert_other_database_is_left().await;
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn use_still_applies_later_in_a_script() {
    with_fixture(|f| async move {
        let mut script = use_other(&f);
        script.push("SELECT DATABASE()".to_string());
        let results = mysql::execute_batch(&f.params, &script, None, 1, None, None)
            .await
            .expect("run the script");
        let selected = results[1].result.as_ref().expect("a result");
        assert_eq!(selected.rows[0][0], json!(f.other));
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn use_lasts_as_long_as_the_tab_s_transaction() {
    with_fixture(|mut f| async move {
        let tab = QuerySession {
            id: "use-transaction",
            manual_commit: false,
        };
        let sql = use_other(&f);
        editor(&f.params, "BEGIN", tab).await;
        editor(&f.params, &sql[0], tab).await;
        let rows = editor(&f.params, "SELECT DATABASE()", tab).await;
        assert_eq!(rows[0][0], json!(f.other), "later in the transaction");
        let other = f.other.clone();
        assert_eq!(f.connections_on(&other).await, 1, "only the tab's own");

        tab_session::commit(tab.id).await.expect("commit");
        f.assert_other_database_is_left().await;
    })
    .await;
}

/// A connection for all databases has none selected until the user picks one.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn use_does_not_stay_on_a_connection_without_a_database() {
    with_fixture(|mut f| async move {
        let mut params = f.params.clone();
        params.database = DatabaseSelection::Single(String::new());

        let sql = use_other(&f);
        editor(&params, &sql[0], auto("use-none")).await;
        f.assert_other_database_is_left().await;
        close_pool(&params).await;
    })
    .await;
}
