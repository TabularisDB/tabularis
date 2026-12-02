//! Opt-in coverage of `mysql::list_server_sessions` against a real server:
//! verifies that the dedicated observer connection is excluded and that `is_current`
//! marks only live Tabularis pooled connections.

use sqlx::mysql::{MySqlConnectOptions, MySqlSslMode};
use sqlx::{Connection, Executor, MySqlConnection, Row};
use std::collections::HashSet;
use std::net::IpAddr;
use std::time::Duration;
use tabularis_lib::drivers::driver_trait::DatabaseDriver;
use tabularis_lib::drivers::mysql;
use tabularis_lib::models::{ConnectionParams, DatabaseSelection};
use tabularis_lib::pool_manager::close_pool;

fn required_env(suffix: &str) -> String {
    let key = format!("TABULARIS_TEST_MYSQL{suffix}");
    std::env::var(&key).unwrap_or_else(|_| panic!("set {key} explicitly for the disposable server"))
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn list_sessions_excludes_observer_and_marks_live_pool_current() {
    assert_eq!(required_env(""), "1", "set TABULARIS_TEST_MYSQL=1");
    let host = required_env("_HOST");
    assert!(
        host == "localhost" || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback()),
        "this fixture only accepts a local disposable server"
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

    let mut external_conn = tokio::time::timeout(
        Duration::from_secs(10),
        MySqlConnection::connect_with(&options),
    )
    .await
    .expect("external connection timed out")
    .expect("cannot connect to test server");
    let external_id = u64::from(external_conn.handshake_connection_id()).to_string();

    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        database: DatabaseSelection::Single("information_schema".into()),
        ssl_mode: Some("required".into()),
        connection_id: Some(format!("test-sessions-{}", uuid::Uuid::new_v4().simple())),
        startup_script: Some("SET @tabularis_sessions_test = 1".into()),
        ..Default::default()
    };

    let query_res = mysql::execute_query(
        &params,
        "SELECT CAST(CONNECTION_ID() AS CHAR) AS cid",
        None,
        1,
        None,
    )
    .await
    .expect("pooled query should succeed");
    let pool_session_id = query_res.rows[0][0]
        .as_str()
        .expect("CONNECTION_ID() as string")
        .to_string();

    let sessions = mysql::MysqlDriver::new()
        .list_server_sessions(&params)
        .await
        .expect("list_server_sessions should succeed");

    let pool_row = sessions
        .iter()
        .find(|s| s.id == pool_session_id)
        .expect("live Tabularis pooled connection should appear in session list");
    assert!(
        pool_row.is_current,
        "live Tabularis pooled connection must be marked current"
    );

    let external_row = sessions
        .iter()
        .find(|s| s.id == external_id)
        .expect("separate external connection should appear in session list");
    assert!(
        !external_row.is_current,
        "separate external connection must not be marked current"
    );

    assert!(
        sessions.iter().all(|s| {
            !s.query
                .as_deref()
                .unwrap_or("")
                .contains("information_schema.PROCESSLIST")
        }),
        "observer connection must be excluded from session list"
    );

    let live_ids: HashSet<String> = external_conn
        .fetch_all(sqlx::raw_sql(
            "SELECT CAST(ID AS CHAR) FROM information_schema.PROCESSLIST",
        ))
        .await
        .expect("external PROCESSLIST query")
        .into_iter()
        .filter_map(|row| row.try_get::<String, _>(0).ok())
        .collect();

    for session in sessions.iter().filter(|s| s.is_current) {
        assert!(
            live_ids.contains(&session.id),
            "session {} marked current is no longer alive on the server",
            session.id
        );
    }

    close_pool(&params).await;
    let _ = external_conn.close().await;
}
