//! Opt-in coverage of `mysql::list_server_sessions` against a real server:
//! verifies that the dedicated observer connection is excluded, that `is_current`
//! marks only live Tabularis pooled connections, and that polling refreshes do not
//! replay side-effecting startup scripts.

use futures::FutureExt;
use sqlx::mysql::{MySqlConnectOptions, MySqlSslMode};
use sqlx::{Connection, Executor, MySqlConnection, Row};
use std::collections::HashSet;
use std::net::IpAddr;
use std::panic::AssertUnwindSafe;
use std::time::Duration;
use tabularis_lib::drivers::driver_trait::DatabaseDriver;
use tabularis_lib::drivers::mysql;
use tabularis_lib::models::{
    BlockingWaitsStatus, ConnectionParams, DatabaseSelection, ServerSessionWait,
};
use tabularis_lib::pool_manager::close_pool;

fn required_env(suffix: &str) -> String {
    let key = format!("TABULARIS_TEST_MYSQL{suffix}");
    std::env::var(&key).unwrap_or_else(|_| panic!("set {key} explicitly for the disposable server"))
}

fn quoted(identifier: &str) -> String {
    format!("`{}`", identifier.replace('`', "``"))
}

fn test_server_config() -> (String, u16, String, String, MySqlConnectOptions) {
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
    (host, port, username, password, options)
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn pagination_uses_the_connections_current_sql_mode() {
    let (host, port, username, password, _) = test_server_config();
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        database: DatabaseSelection::Single("information_schema".into()),
        ssl_mode: Some("required".into()),
        connection_id: Some(format!("test-pagination-{}", uuid::Uuid::new_v4().simple())),
        ..Default::default()
    };

    let outcome = AssertUnwindSafe(async {
        for (mode, query, length) in [
            ("NO_BACKSLASH_ESCAPES", r"SELECT LENGTH('a\') LIMIT 5", 2),
            ("", r"SELECT LENGTH('a\'b') LIMIT 5", 3),
        ] {
            // The batch uses one connection for SET and SELECT.
            let queries = [
                format!("SET SESSION sql_mode = '{mode}'"),
                query.to_string(),
            ];
            let results = mysql::execute_batch(&params, &queries, Some(100), 1, None, None)
                .await
                .expect("run the batch");
            assert!(results[0].error.is_none(), "{:?}", results[0].error);
            let result = results[1]
                .result
                .as_ref()
                .unwrap_or_else(|| panic!("{mode}: {:?}", results[1].error));
            assert_eq!(result.rows, vec![vec![serde_json::json!(length)]]);
            assert!(!result.pagination.as_ref().unwrap().has_more);
        }
    })
    .catch_unwind()
    .await;

    close_pool(&params).await;
    if let Err(payload) = outcome {
        std::panic::resume_unwind(payload);
    }
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn parenthesized_queries_return_their_rows() {
    let (host, port, username, password, _) = test_server_config();
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        database: DatabaseSelection::Single("information_schema".into()),
        ssl_mode: Some("required".into()),
        connection_id: Some(format!(
            "test-parenthesized-{}",
            uuid::Uuid::new_v4().simple()
        )),
        ..Default::default()
    };

    let outcome = AssertUnwindSafe(async {
        let numbers = "(SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4)";
        // Each branch keeps its own ORDER BY and LIMIT: the two lowest, then the highest.
        let union = format!(
            "(SELECT n FROM {numbers} AS a ORDER BY n LIMIT 2) \
             UNION ALL \
             (SELECT n FROM {numbers} AS b ORDER BY n DESC LIMIT 1) \
             ORDER BY n"
        );
        for (query, rows) in [
            ("(SELECT 7 AS n)", vec![7]),
            (union.as_str(), vec![1, 2, 4]),
        ] {
            let result = mysql::execute_query(&params, query, Some(100), 1, None)
                .await
                .unwrap_or_else(|error| panic!("{query}: {error}"));
            assert_eq!(result.columns, vec!["n".to_string()], "{query}");
            let expected: Vec<Vec<serde_json::Value>> = rows
                .into_iter()
                .map(|n| vec![serde_json::json!(n)])
                .collect();
            assert_eq!(result.rows, expected, "{query}");
            assert_eq!(result.affected_rows, 0, "{query}");
            assert!(!result.truncated, "{query}");
            // Like a WITH query, it is fetched up to the row limit and not paged.
            assert!(result.pagination.is_none(), "{query}");
        }
    })
    .catch_unwind()
    .await;

    close_pool(&params).await;
    if let Err(payload) = outcome {
        std::panic::resume_unwind(payload);
    }
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn list_sessions_excludes_observer_and_marks_live_pool_current() {
    let (host, port, username, password, options) = test_server_config();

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
        ..Default::default()
    };

    let outcome = AssertUnwindSafe(async {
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
    })
    .catch_unwind()
    .await;

    close_pool(&params).await;
    let _ = external_conn.close().await;

    if let Err(payload) = outcome {
        std::panic::resume_unwind(payload);
    }
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn list_sessions_does_not_replay_startup_script_writes_across_refreshes() {
    let (host, port, username, password, options) = test_server_config();

    let mut admin_conn = tokio::time::timeout(
        Duration::from_secs(10),
        MySqlConnection::connect_with(&options),
    )
    .await
    .expect("admin connection timed out")
    .expect("cannot connect to test server");

    let schema = format!("tabularis_sessions_{}", uuid::Uuid::new_v4().simple());
    let db = quoted(&schema);
    admin_conn
        .execute(sqlx::raw_sql(&format!("CREATE DATABASE {db}")))
        .await
        .expect("create temporary database");
    admin_conn
        .execute(sqlx::raw_sql(&format!(
            "CREATE TABLE {db}.startup_hits (id INT AUTO_INCREMENT PRIMARY KEY)"
        )))
        .await
        .expect("create startup_hits table");

    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        database: DatabaseSelection::Single(schema.clone()),
        ssl_mode: Some("required".into()),
        connection_id: Some(format!(
            "test-sessions-startup-{}",
            uuid::Uuid::new_v4().simple()
        )),
        startup_script: Some(format!("INSERT INTO {db}.startup_hits VALUES ()")),
        ..Default::default()
    };

    let outcome = AssertUnwindSafe(async {
        mysql::execute_query(&params, "SELECT 1", None, 1, None)
            .await
            .expect("initial pooled query should succeed");

        let count_sql = format!("SELECT COUNT(*) FROM {db}.startup_hits");
        let count_before: i64 = admin_conn
            .fetch_one(sqlx::raw_sql(&count_sql))
            .await
            .expect("count before refreshes")
            .try_get(0)
            .expect("i64 count");
        assert!(
            count_before >= 1,
            "pooled connection should have run the startup script at least once"
        );

        let driver = mysql::MysqlDriver::new();
        driver
            .list_server_sessions(&params)
            .await
            .expect("first session refresh should succeed");
        driver
            .list_server_sessions(&params)
            .await
            .expect("second session refresh should succeed");

        let count_after: i64 = admin_conn
            .fetch_one(sqlx::raw_sql(&count_sql))
            .await
            .expect("count after refreshes")
            .try_get(0)
            .expect("i64 count");
        assert_eq!(
            count_after, count_before,
            "session polling refreshes must not replay side-effecting startup scripts"
        );
    })
    .catch_unwind()
    .await;

    close_pool(&params).await;
    let _ = admin_conn
        .execute(sqlx::raw_sql(&format!("DROP DATABASE IF EXISTS {db}")))
        .await;
    let _ = admin_conn.close().await;

    if let Err(payload) = outcome {
        std::panic::resume_unwind(payload);
    }
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL 8+ server with TLS"]
async fn list_and_cancel_sessions_with_non_default_role_from_startup_script() {
    let (host, port, _username, _password, options) = test_server_config();

    let mut admin_conn = tokio::time::timeout(
        Duration::from_secs(10),
        MySqlConnection::connect_with(&options),
    )
    .await
    .expect("admin connection timed out")
    .expect("cannot connect to test server");

    let version: String = admin_conn
        .fetch_one(sqlx::raw_sql("SELECT VERSION()"))
        .await
        .expect("query server version")
        .try_get(0)
        .expect("version string");
    let major: u32 = version
        .split('.')
        .next()
        .and_then(|part| part.parse().ok())
        .unwrap_or(0);
    if major < 8 {
        let _ = admin_conn.close().await;
        return;
    }

    let suffix = &uuid::Uuid::new_v4().simple().to_string()[..8];
    let role_name = format!("r_sess_{suffix}");
    let op_user = format!("op_{suffix}");
    let wk_user = format!("wk_{suffix}");
    let user_pass = format!("Pass_{suffix}_1!");

    admin_conn
        .execute(sqlx::raw_sql(&format!("CREATE ROLE '{role_name}'")))
        .await
        .expect("create role");
    admin_conn
        .execute(sqlx::raw_sql(&format!(
            "GRANT PROCESS, CONNECTION_ADMIN ON *.* TO '{role_name}'"
        )))
        .await
        .expect("grant privileges to role");
    admin_conn
        .execute(sqlx::raw_sql(&format!(
            "CREATE USER '{op_user}'@'%' IDENTIFIED BY '{user_pass}'"
        )))
        .await
        .expect("create operator user");
    admin_conn
        .execute(sqlx::raw_sql(&format!(
            "GRANT '{role_name}' TO '{op_user}'@'%'"
        )))
        .await
        .expect("grant non-default role to operator");
    admin_conn
        .execute(sqlx::raw_sql(&format!(
            "CREATE USER '{wk_user}'@'%' IDENTIFIED BY '{user_pass}'"
        )))
        .await
        .expect("create worker user");

    let worker_options = MySqlConnectOptions::new()
        .host(&host)
        .port(port)
        .username(&wk_user)
        .password(&user_pass)
        .ssl_mode(MySqlSslMode::Required);

    let op_params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(op_user.clone()),
        password: Some(user_pass),
        database: DatabaseSelection::Single("information_schema".into()),
        ssl_mode: Some("required".into()),
        connection_id: Some(format!("test-sessions-role-{suffix}")),
        startup_script: Some(format!("SET /* retain session role */ ROLE '{role_name}'")),
        ..Default::default()
    };

    let outcome = AssertUnwindSafe(async {
        let mut worker_conn = tokio::time::timeout(
            Duration::from_secs(10),
            MySqlConnection::connect_with(&worker_options),
        )
        .await
        .expect("worker connection timed out")
        .expect("worker connect");
        let worker_id = u64::from(worker_conn.handshake_connection_id()).to_string();

        let worker_task = tokio::spawn(async move {
            let res = worker_conn
                .fetch_one(sqlx::raw_sql("SELECT SLEEP(30)"))
                .await;
            let _ = worker_conn.close().await;
            res
        });

        let driver = mysql::MysqlDriver::new();
        let mut saw_worker_query = false;
        for _ in 0..20 {
            let sessions = driver
                .list_server_sessions(&op_params)
                .await
                .expect("list_server_sessions with non-default role should succeed");
            if let Some(wk) = sessions.iter().find(|s| s.id == worker_id) {
                if wk
                    .query
                    .as_deref()
                    .is_some_and(|q| q.to_ascii_uppercase().contains("SLEEP"))
                {
                    saw_worker_query = true;
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(
            saw_worker_query,
            "operator with non-default PROCESS role should see worker's SLEEP query"
        );

        driver
            .cancel_server_session(&op_params, &worker_id)
            .await
            .expect("operator with non-default CONNECTION_ADMIN role should cancel worker query");

        let finished = tokio::time::timeout(Duration::from_secs(5), worker_task)
            .await
            .expect("worker query should end promptly after cancel");
        assert!(finished.is_ok(), "worker task should not panic");
    })
    .catch_unwind()
    .await;

    close_pool(&op_params).await;
    let _ = admin_conn
        .execute(sqlx::raw_sql(&format!(
            "DROP USER IF EXISTS '{wk_user}'@'%'"
        )))
        .await;
    let _ = admin_conn
        .execute(sqlx::raw_sql(&format!(
            "DROP USER IF EXISTS '{op_user}'@'%'"
        )))
        .await;
    let _ = admin_conn
        .execute(sqlx::raw_sql(&format!("DROP ROLE IF EXISTS '{role_name}'")))
        .await;
    let _ = admin_conn.close().await;

    if let Err(payload) = outcome {
        std::panic::resume_unwind(payload);
    }
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn transactional_batch_refuses_nontransactional_myisam_table_before_insert() {
    let (host, port, username, password, options) = test_server_config();
    let mut admin_conn = tokio::time::timeout(
        Duration::from_secs(10),
        MySqlConnection::connect_with(&options),
    )
    .await
    .expect("admin connection timed out")
    .expect("cannot connect to test server");

    let schema = format!("tabularis_tx_{}", uuid::Uuid::new_v4().simple());
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        database: DatabaseSelection::Single(schema.clone()),
        ssl_mode: Some("required".into()),
        connection_id: Some(format!("test-tx-{}", uuid::Uuid::new_v4().simple())),
        ..Default::default()
    };

    let mut created = false;
    let outcome = AssertUnwindSafe(async {
        admin_conn
            .execute(sqlx::raw_sql(&format!(
                "CREATE DATABASE {} CHARACTER SET utf8mb4",
                quoted(&schema)
            )))
            .await
            .expect("create schema");
        created = true;
        admin_conn
            .execute(sqlx::raw_sql(&format!("USE {}", quoted(&schema))))
            .await
            .expect("use schema");
        admin_conn
            .execute(sqlx::raw_sql(
                "CREATE TABLE myisam_items (id INT PRIMARY KEY, label VARCHAR(32)) ENGINE=MyISAM",
            ))
            .await
            .expect("create MyISAM table");

        let driver = mysql::MysqlDriver::new();
        let signal = tabularis_lib::commands::TransactionalCancelSignal::new();
        let err = driver
            .execute_transactional_batch(
                &params,
                &[
                    "INSERT INTO `myisam_items` (`id`, `label`) VALUES (1, 'first')".into(),
                    "INSERT INTO `myisam_items` (`id`, `label`) VALUES (1, 'dup')".into(),
                ],
                None,
                &signal,
                None,
            )
            .await
            .expect_err("MyISAM batch must be refused before any insert");
        assert!(
            err.contains("MyISAM") && err.contains("does not support transactions"),
            "unexpected error: {err}"
        );

        let count_row = admin_conn
            .fetch_one(sqlx::raw_sql(&format!(
                "SELECT COUNT(*) FROM {}.`myisam_items`",
                quoted(&schema)
            )))
            .await
            .expect("count MyISAM rows");
        let count: i64 = count_row.try_get(0).expect("count integer");
        assert_eq!(count, 0, "table must stay empty after MyISAM refusal");

        admin_conn
            .execute(sqlx::raw_sql(
                "CREATE TABLE innodb_items (id INT PRIMARY KEY, label VARCHAR(32)) ENGINE=InnoDB",
            ))
            .await
            .expect("create InnoDB table");
        let ddl_err = driver
            .execute_transactional_batch(
                &params,
                &[
                    "INSERT INTO `innodb_items` (`id`, `label`) VALUES (1, 'first')".into(),
                    "CREATE TABLE implicit_commit_side_effect (id INT)".into(),
                ],
                None,
                &signal,
                None,
            )
            .await
            .expect_err("implicit-commit DDL must be rejected before earlier inserts run");
        assert!(
            ddl_err.contains("implicit commit"),
            "unexpected DDL error: {ddl_err}"
        );
        let innodb_row = admin_conn
            .fetch_one(sqlx::raw_sql(&format!(
                "SELECT COUNT(*) FROM {}.`innodb_items`",
                quoted(&schema)
            )))
            .await
            .expect("count InnoDB rows");
        let innodb_count: i64 = innodb_row.try_get(0).expect("count integer");
        assert_eq!(
            innodb_count, 0,
            "earlier InnoDB insert must not run when batch contains implicit-commit DDL"
        );
    })
    .catch_unwind()
    .await;

    close_pool(&params).await;
    if created {
        let _ = admin_conn
            .execute(sqlx::raw_sql(&format!("DROP DATABASE {}", quoted(&schema))))
            .await;
    }
    let _ = admin_conn.close().await;

    if let Err(payload) = outcome {
        std::panic::resume_unwind(payload);
    }
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn list_server_session_waits_reports_active_row_lock_blocker() {
    let (host, port, username, password, options) = test_server_config();
    let schema = format!("tabularis_waits_{}", uuid::Uuid::new_v4().simple());

    let mut admin_conn = tokio::time::timeout(
        Duration::from_secs(10),
        MySqlConnection::connect_with(&options),
    )
    .await
    .expect("admin connection timed out")
    .expect("cannot connect admin");

    let mut created = false;
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        database: DatabaseSelection::Single(schema.clone()),
        ssl_mode: Some("required".into()),
        connection_id: Some(format!("test-waits-{}", uuid::Uuid::new_v4().simple())),
        ..Default::default()
    };

    let outcome = AssertUnwindSafe(async {
        admin_conn
            .execute(sqlx::raw_sql(&format!(
                "CREATE DATABASE {}",
                quoted(&schema)
            )))
            .await
            .expect("create disposable schema");
        created = true;

        admin_conn
            .execute(sqlx::raw_sql(&format!(
                "CREATE TABLE {}.`lock_items` (id INT PRIMARY KEY, v INT) ENGINE=InnoDB",
                quoted(&schema)
            )))
            .await
            .expect("create InnoDB lock table");
        admin_conn
            .execute(sqlx::raw_sql(&format!(
                "INSERT INTO {}.`lock_items` (id, v) VALUES (1, 1)",
                quoted(&schema)
            )))
            .await
            .expect("seed lock row");

        let mut blocker_conn = tokio::time::timeout(
            Duration::from_secs(10),
            MySqlConnection::connect_with(&options),
        )
        .await
        .expect("blocker connection timed out")
        .expect("connect blocker");
        let blocker_id = u64::from(blocker_conn.handshake_connection_id()).to_string();

        let mut waiter_conn = tokio::time::timeout(
            Duration::from_secs(10),
            MySqlConnection::connect_with(&options),
        )
        .await
        .expect("waiter connection timed out")
        .expect("connect waiter");
        let waiter_id = u64::from(waiter_conn.handshake_connection_id()).to_string();

        blocker_conn
            .execute(sqlx::raw_sql("BEGIN"))
            .await
            .expect("begin blocker tx");
        blocker_conn
            .fetch_one(sqlx::raw_sql(&format!(
                "SELECT v FROM {}.`lock_items` WHERE id = 1 FOR UPDATE",
                quoted(&schema)
            )))
            .await
            .expect("acquire row lock on blocker");

        waiter_conn
            .execute(sqlx::raw_sql("SET SESSION innodb_lock_wait_timeout = 30"))
            .await
            .expect("set waiter lock timeout");
        let waiter_sql = format!(
            "SELECT v FROM {}.`lock_items` WHERE id = 1 FOR UPDATE",
            quoted(&schema)
        );
        let waiter_handle = tokio::spawn(async move {
            let _ = waiter_conn.fetch_one(sqlx::raw_sql(&waiter_sql)).await;
            let _ = waiter_conn.close().await;
        });

        let ps_enabled: u64 = admin_conn
            .fetch_one(sqlx::raw_sql(
                "SELECT CAST(@@performance_schema AS UNSIGNED)",
            ))
            .await
            .expect("query @@performance_schema")
            .try_get(0)
            .expect("decode @@performance_schema as u64");
        let has_legacy_waits_table: i64 = admin_conn
            .fetch_one(sqlx::raw_sql(
                "SELECT COUNT(*) FROM information_schema.tables \
                 WHERE table_schema = 'information_schema' AND table_name = 'INNODB_LOCK_WAITS'",
            ))
            .await
            .expect("check INNODB_LOCK_WAITS availability")
            .try_get(0)
            .expect("decode table count");

        let driver = mysql::MysqlDriver::new();
        let expected = ServerSessionWait {
            waiting_session_id: waiter_id.clone(),
            blocking_session_id: blocker_id.clone(),
        };
        let mut observed = None;
        let expect_unavailable = ps_enabled == 0 && has_legacy_waits_table == 0;
        for _ in 0..50 {
            let res = driver
                .list_server_session_waits(&params)
                .await
                .expect("list_server_session_waits");
            if expect_unavailable {
                if res.status == BlockingWaitsStatus::Unavailable {
                    observed = Some(res);
                    break;
                }
            } else if res.status == BlockingWaitsStatus::Available && res.waits.contains(&expected)
            {
                observed = Some(res);
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }

        let _ = blocker_conn.execute(sqlx::raw_sql("ROLLBACK")).await;
        let _ = blocker_conn.close().await;
        let _ = tokio::time::timeout(Duration::from_secs(10), waiter_handle).await;

        if expect_unavailable {
            assert!(
                observed.is_some(),
                "expected Unavailable when performance_schema=OFF and INNODB_LOCK_WAITS is absent"
            );
        } else {
            assert!(
                observed.is_some(),
                "expected wait edge {waiter_id} -> {blocker_id} from list_server_session_waits"
            );
        }
    })
    .catch_unwind()
    .await;

    close_pool(&params).await;
    if created {
        let _ = admin_conn
            .execute(sqlx::raw_sql(&format!("DROP DATABASE {}", quoted(&schema))))
            .await;
    }
    let _ = admin_conn.close().await;

    if let Err(payload) = outcome {
        std::panic::resume_unwind(payload);
    }
}
