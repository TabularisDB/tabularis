//! Opt-in coverage of "Compare data" against a real MySQL/MariaDB server: two
//! tables are compared, the script is run on the target by a plain client
//! session, and a second comparison must find every row identical.
//!
//! Run against a disposable, TLS-enabled local MySQL/MariaDB server:
//! `cargo test --test mysql_data_compare -- --ignored --nocapture`
//! Set TABULARIS_TEST_MYSQL=1 and TABULARIS_TEST_MYSQL_HOST, _PORT, _USER,
//! and _PASSWORD explicitly. The account must be able to create databases,
//! functions and users. Each test creates two UUID-named databases (one also
//! a UUID-named user) and drops only those.

mod data_compare_support;

use data_compare_support::paged::{Asked, Meanwhile, PagedDriver};
use data_compare_support::*;
use futures::FutureExt;
use serde_json::{json, Value};
use sqlx::mysql::{MySqlConnectOptions, MySqlSslMode};
use sqlx::{Connection, Executor, MySqlConnection, Row};
use std::future::Future;
use std::net::IpAddr;
use std::panic::AssertUnwindSafe;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tabularis_lib::data_compare::model::{
    CompareCounts, CompareStatus, DataCompareResult, ScriptSupport,
};
use tabularis_lib::models::{ConnectionParams, DatabaseSelection};
use tabularis_lib::pool_manager::{close_pool, get_mysql_pool};

fn required_env(suffix: &str) -> String {
    let key = format!("TABULARIS_TEST_MYSQL{suffix}");
    std::env::var(&key).unwrap_or_else(|_| panic!("set {key} explicitly for the disposable server"))
}

fn quoted(identifier: &str) -> String {
    format!("`{}`", identifier.replace('`', "``"))
}

/// The session a client would open: none of the modes the app's own pool
/// adds, and a time zone that isn't UTC.
async fn connect(params: &ConnectionParams, database: Option<&str>) -> MySqlConnection {
    let mut options = MySqlConnectOptions::new()
        .host(params.host.as_deref().unwrap())
        .port(params.port.unwrap())
        .username(params.username.as_deref().unwrap())
        .ssl_mode(MySqlSslMode::Required)
        .pipes_as_concat(false)
        .no_engine_substitution(false)
        .timezone(Some("+05:30".to_string()));
    if let Some(password) = params.password.as_deref().filter(|p| !p.is_empty()) {
        options = options.password(password);
    }
    if let Some(database) = database {
        options = options.database(database);
    }
    tokio::time::timeout(
        Duration::from_secs(10),
        MySqlConnection::connect_with(&options),
    )
    .await
    .expect("test server connection timed out")
    .expect("cannot connect to the explicitly configured TLS test server")
}

async fn execute(connection: &mut MySqlConnection, sql: &str) {
    if let Err(error) = connection.execute(sqlx::raw_sql(sql)).await {
        let shown: String = sql.chars().take(2000).collect();
        panic!("SQL failed: {error}; SQL: {shown}");
    }
}

async fn text(connection: &mut MySqlConnection, sql: &str) -> Option<String> {
    let row = connection
        .fetch_one(sqlx::raw_sql(sql))
        .await
        .unwrap_or_else(|error| panic!("{error}; SQL: {sql}"));
    row.try_get::<Option<String>, _>(0).unwrap()
}

async fn number(connection: &mut MySqlConnection, sql: &str) -> i64 {
    text(connection, &format!("SELECT CAST(({sql}) AS CHAR)"))
        .await
        .unwrap()
        .parse()
        .unwrap()
}

/// Two databases on the test server, `a` for the source and `b` for the
/// target, and the saved connections `mysql`, `ro` (read-only) and `lite`.
struct Server {
    params: ConnectionParams,
    a: String,
    b: String,
    harness: Harness,
    /// The databases to drop at the end.
    created: Mutex<Vec<String>>,
}

impl Server {
    fn source(&self, table: &str) -> Side {
        Side::new("mysql", table).database(&self.a)
    }

    fn target(&self, table: &str) -> Side {
        Side::new("mysql", table).database(&self.b)
    }

    fn lite(&self) -> ConnectionParams {
        sqlite_params(self.harness.dir.path().join("lite.db"))
    }

    async fn admin(&self) -> MySqlConnection {
        let mut connection = connect(&self.params, None).await;
        // Zero dates, clipped values and a zero id are part of the fixtures.
        execute(&mut connection, "SET sql_mode = 'NO_AUTO_VALUE_ON_ZERO'").await;
        connection
    }

    async fn create_database(&self, name: &str) {
        // No IF NOT EXISTS: a collision must never grant ownership of
        // another database.
        let sql = format!("CREATE DATABASE {} CHARACTER SET utf8mb4", quoted(name));
        execute(&mut self.admin().await, &sql).await;
        self.created.lock().unwrap().push(name.to_string());
    }

    /// Runs `sql` with `{a}` and `{b}` standing for the two databases.
    async fn setup(&self, sql: &str) {
        let sql = sql
            .replace("{a}", &quoted(&self.a))
            .replace("{b}", &quoted(&self.b));
        execute(&mut self.admin().await, &sql).await;
    }

    /// Creates `table` in both databases and fills it: `rows` is the source,
    /// and the target starts as a copy of it, changed by `change`. Checks
    /// that the untouched copy has no difference first.
    async fn tables(&self, table: &str, columns: &str, rows: &str, change: &str) {
        let name = quoted(table);
        self.setup(&format!(
            "CREATE TABLE {{a}}.{name} {columns}; CREATE TABLE {{b}}.{name} LIKE {{a}}.{name}; \
             INSERT INTO {{a}}.{name} VALUES {rows}; \
             INSERT INTO {{b}}.{name} SELECT * FROM {{a}}.{name}"
        ))
        .await;
        let (result, reference) = self
            .harness
            .compare(&self.source(table), &self.target(table), &json!({}))
            .await;
        self.harness
            .assert_identical(&format!("a copy of {table}"), &result, &reference);
        if !change.is_empty() {
            let mut connection = self.admin().await;
            execute(&mut connection, &format!("USE {}", quoted(&self.b))).await;
            execute(&mut connection, change).await;
        }
    }

    /// Runs a script on the target the way a client does, and checks that
    /// the session is left as it was.
    async fn run_script(&self, sql: &str) {
        let mut connection = connect(&self.params, Some(&self.b)).await;
        let session = "SELECT CONCAT(@@session.time_zone, ' ', @@session.sql_mode)";
        let before = text(&mut connection, session).await;
        assert!(!sql.contains(['\r', '\0']), "clients change these: {sql}");
        execute(&mut connection, sql).await;
        assert_eq!(text(&mut connection, session).await, before);
    }

    /// Compares, runs the script and compares again. Returns the first
    /// counts and the script.
    async fn sync(&self, table: &str, extra: &Value) -> (CompareCounts, String) {
        let (source, target) = (self.source(table), self.target(table));
        let (result, reference) = self.harness.compare(&source, &target, extra).await;
        assert_eq!(result.script, ScriptSupport::Available);
        let script = self.harness.script(&reference).await;
        assert_eq!(script.left_out, 0, "{table}: {}", script.sql);
        self.run_script(&script.sql).await;
        let (again, reference) = self.harness.compare(&source, &target, extra).await;
        self.harness.assert_identical(table, &again, &reference);
        (result.counts, script.sql)
    }

    /// The server's own opinion on whether the two tables are the same.
    async fn assert_same_checksum(&self, table: &str) {
        let mut connection = self.admin().await;
        let name = quoted(table);
        let rows = connection
            .fetch_all(sqlx::raw_sql(&format!(
                "CHECKSUM TABLE {}.{name}, {}.{name} EXTENDED",
                quoted(&self.a),
                quoted(&self.b)
            )))
            .await
            .unwrap();
        let sums: Vec<Option<i64>> = rows.iter().map(|row| row.try_get(1).unwrap()).collect();
        assert!(sums[0].is_some(), "{table}: {sums:?}");
        assert_eq!(sums[0], sums[1], "{table}: CHECKSUM TABLE disagrees");
    }
}

/// Creates the databases, runs `test`, and drops them even when it fails.
async fn with_server<F: Future<Output = ()>>(test: impl FnOnce(Arc<Server>) -> F) {
    assert_eq!(required_env(""), "1", "set TABULARIS_TEST_MYSQL=1");
    let host = required_env("_HOST");
    assert!(
        host == "localhost" || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback()),
        "this destructive fixture only accepts a local disposable server"
    );
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(required_env("_PORT").parse().expect("a port")),
        username: Some(required_env("_USER")),
        password: Some(required_env("_PASSWORD")),
        database: DatabaseSelection::Single("mysql".into()),
        ssl_mode: Some("required".into()),
        ..Default::default()
    };
    let id = uuid::Uuid::new_v4().simple().to_string();
    // The name of the target needs quotes.
    let (a, b) = (
        format!("tabularis_compare_{id}"),
        format!("tabularis-compare b {id}"),
    );
    tabularis_lib::drivers::registry::register_driver(
        tabularis_lib::drivers::mysql::MysqlDriver::new(),
    )
    .await;
    tabularis_lib::drivers::registry::register_driver(
        tabularis_lib::drivers::sqlite::SqliteDriver::new(),
    )
    .await;
    let harness = Harness::new(Vec::new(), |dir| {
        std::fs::File::create(dir.join("lite.db")).unwrap();
    });
    let read_only = ConnectionParams {
        read_only: true,
        ..params.clone()
    };
    let connections = vec![
        saved("mysql", params.clone()),
        saved("ro", read_only),
        saved("lite", sqlite_params(harness.dir.path().join("lite.db"))),
    ];
    harness.save(connections);
    let server = Arc::new(Server {
        params,
        a,
        b,
        harness,
        created: Mutex::default(),
    });

    let outcome = AssertUnwindSafe(async {
        for database in [&server.a, &server.b] {
            server.create_database(database).await;
        }
        test(server.clone()).await;
    })
    .catch_unwind()
    .await;

    for connection in ["mysql", "ro"] {
        for database in [&server.a, &server.b] {
            close_pool(&ConnectionParams {
                database: DatabaseSelection::Single(database.clone()),
                read_only: connection == "ro",
                connection_id: Some(connection.to_string()),
                ..server.params.clone()
            })
            .await;
        }
    }
    let mut admin = connect(&server.params, None).await;
    // Also when keys of one lead to another.
    execute(&mut admin, "SET foreign_key_checks = 0").await;
    let created = std::mem::take(&mut *server.created.lock().unwrap());
    for database in &created {
        execute(&mut admin, &format!("DROP DATABASE {}", quoted(database))).await;
    }
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn every_type_survives_the_round_trip() {
    with_server(|server| async move {
        server
            .tables(
                "numbers",
                "(id bigint unsigned PRIMARY KEY, tiny tinyint, flag tinyint(1), \
                 big bigint, ubig bigint unsigned, exact decimal(30,10), wide decimal(65,30), \
                 d double, f float, b1 bit(1), b8 bit(8), b64 bit(64), y year)",
                "(1, 127, 1, 9223372036854775807, 18446744073709551615, 12345678901234567890.1234567890, \
                  12345678901234567890123456789012345.123456789012345678901234567890, \
                  1.7976931348623157e308, 3.40282e38, b'1', b'11111111', 18446744073709551615, 2155), \
                 (2, -128, 0, -9223372036854775808, 0, -0.0000000001, 0, 1e-320, 1.17549e-38, b'0', b'0', 0, 1901), \
                 (3, 0, 2, 9007199254740993, 9007199254740993, 0.1, 0.1, 0.1, 0.1, b'1', b'101', 9223372036854775808, 0), \
                 (4, 5, 1, 1, 1, 1, 1, 0.30000000000000004, 16777216, b'0', b'1', 1, 2026), \
                 (5, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL), \
                 (9223372036854775808, 1, 1, 1, 1, 1, 1, -1e300, -0.0, b'1', b'1', 1, 2000), \
                 (18446744073709551615, 1, 1, 1, 1, 1, 1, 1, 1, b'1', b'1', 1, 2000)",
                "UPDATE numbers SET tiny = 7, flag = 3, big = 9007199254740992, ubig = 9007199254740992, \
                 exact = exact + 0.0000000001, wide = 0.000000000000000000000000000001, d = 0.1000000000000001, \
                 f = 0.10000002, b1 = NOT IFNULL(b1, 0), b8 = 200, b64 = 9223372036854775807, y = 1999 \
                 WHERE id < 6; \
                 DELETE FROM numbers WHERE id IN (3, 18446744073709551615); \
                 INSERT INTO numbers (id, d) VALUES (18446744073709551614, 4)",
            )
            .await;
        let (counts, _) = server.sync("numbers", &json!({})).await;
        assert_eq!(differences(counts), (2, 4, 1));
        server.assert_same_checksum("numbers").await;

        server
            .tables(
                "moments",
                "(id int PRIMARY KEY, d date, dt datetime(6), ts timestamp(6) NULL, t time(6))",
                "(1, '1000-01-01', '1000-01-01 00:00:00', '1970-01-02 00:00:01.000001', '-838:59:59'), \
                 (2, '9999-12-31', '9999-12-31 23:59:59.999999', '2038-01-18 03:14:07.999999', '838:59:59'), \
                 (3, '2026-02-03', '2026-02-03 04:05:06.5', '2026-03-29 02:30:00', '-837:59:59.5'), \
                 (4, NULL, NULL, NULL, NULL), \
                 (5, '2026-02-03', '2026-02-03', '2026-03-29', '00:00:00.000001')",
                "UPDATE moments SET d = '2000-01-01', dt = '2026-02-03 04:05:06.500001', \
                 ts = '2026-03-29 02:30:00.000001', t = '-00:00:00.5'; \
                 DELETE FROM moments WHERE id = 5",
            )
            .await;
        let (counts, sql) = server.sync("moments", &json!({})).await;
        assert_eq!(differences(counts), (1, 4, 0));
        assert!(sql.contains("SET time_zone = '+00:00';"), "{sql}");
        server.assert_same_checksum("moments").await;

        // Dates only a session without NO_ZERO_DATE accepts.
        server
            .tables(
                "zeros",
                "(id int PRIMARY KEY, d date, dt datetime, ts timestamp NULL)",
                "(1, '0000-00-00', '0000-00-00 00:00:00', '0000-00-00 00:00:00'), \
                 (2, '2024-00-00', '2024-01-00 00:00:00', NULL), (3, '0000-00-00', NULL, NULL)",
                "UPDATE zeros SET d = '2024-01-01', dt = '2024-01-01'; DELETE FROM zeros WHERE id = 3",
            )
            .await;
        server.sync("zeros", &json!({})).await;
        server.assert_same_checksum("zeros").await;

        server
            .tables(
                "texts",
                "(id int PRIMARY KEY, v varchar(200), c char(10), t text, \
                 e enum('a', 'b''c', 'd\\\\e', ''), s set('x', 'y', 'z'), \
                 l varchar(200) CHARACTER SET latin1, n text CHARACTER SET utf8mb4)",
                "(1, 'O''Brien \\\\', 'ab', 'line\\nbreak\\r\\n\\ttab \\Z', 'b''c', 'x,z', 'caffè €', '🎉漢字é'), \
                 (2, '\\\\', ' ab', 'nul\\0nul', 'd\\\\e', '', '\\\\''', '\"`$$;--'), \
                 (3, '', '', '', '', '', '', ''), \
                 (4, NULL, NULL, NULL, NULL, NULL, NULL, NULL), \
                 (5, 'trailing  ', 'x', '/* c */ -- d', 'a', 'x', ' é', '%_?:name @x')",
                "UPDATE texts SET v = NULL, c = NULL, t = NULL, e = NULL, s = NULL, l = NULL, n = NULL \
                 WHERE id = 3; \
                 UPDATE texts SET v = '', c = '', t = '', e = 'a', s = '', l = '', n = '' WHERE id = 4; \
                 UPDATE texts SET v = 'O''BRIEN \\\\', c = 'AB', t = 'line', l = 'caffe €', n = '🎊漢字é' \
                 WHERE id = 1; \
                 DELETE FROM texts WHERE id = 2; UPDATE texts SET v = 'trailing' WHERE id = 5",
            )
            .await;
        let (counts, _) = server.sync("texts", &json!({})).await;
        assert_eq!(differences(counts), (1, 4, 0));
        server.assert_same_checksum("texts").await;

        server
            .tables(
                "blobs",
                "(id int PRIMARY KEY, b blob, lb longblob, vb varbinary(100), fixed binary(16), g geometry)",
                "(1, X'00FF5C270A0D1A22', REPEAT(X'00FF5C27', 50000), X'00', X'0102', \
                  ST_GeomFromText('POINT(1 2)')), \
                 (2, '', '', '', '', ST_GeomFromText('LINESTRING(0 0,1 1.5)', 4326)), \
                 (3, NULL, NULL, NULL, NULL, NULL), \
                 (4, 'text', 'NULL', 'x''', 'y', NULL)",
                "UPDATE blobs SET b = NULL, lb = NULL, vb = NULL, fixed = NULL WHERE id = 2; \
                 UPDATE blobs SET b = '', lb = '', vb = '', fixed = '' WHERE id = 3; \
                 UPDATE blobs SET lb = CONCAT(REPEAT(X'00FF5C27', 49999), X'00FF5C28'), \
                 g = ST_GeomFromText('POINT(2 1)') WHERE id = 1; \
                 DELETE FROM blobs WHERE id = 4",
            )
            .await;
        let (counts, _) = server.sync("blobs", &json!({})).await;
        assert_eq!(differences(counts), (1, 3, 0));
        server.assert_same_checksum("blobs").await;
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn json_is_compared_as_a_document() {
    with_server(|server| async move {
        let rows = "(1, '{\"b\": 1, \"a\": [1, 2.50, \"\\\\u00e9 \\\\n\"]}'), (2, 'null'), (3, NULL), \
                    (4, '\"text\"'), (5, '12345678901234567890'), (6, '{}'), (7, '[]'), (8, 'true')";
        server
            .tables(
                "docs",
                "(id int PRIMARY KEY, j json)",
                rows,
                "UPDATE docs SET j = NULL WHERE id = 2; UPDATE docs SET j = 'null' WHERE id = 3; \
                 UPDATE docs SET j = '\"other\"' WHERE id = 4; \
                 UPDATE docs SET j = '12345678901234567891' WHERE id = 5; \
                 DELETE FROM docs WHERE id = 8",
            )
            .await;
        let (counts, _) = server.sync("docs", &json!({})).await;
        assert_eq!(differences(counts), (1, 4, 0));

        // MySQL stores the document, MariaDB the text it was written as.
        server
            .setup("UPDATE {b}.docs SET j = '{\"a\":[1,2.5,\"é \\\\n\"],\"b\":1}' WHERE id = 1")
            .await;
        let (source, target) = (server.source("docs"), server.target("docs"));
        let (result, reference) = server.harness.compare(&source, &target, &json!({})).await;
        if result.columns[1].source_type == "json" {
            server
                .harness
                .assert_identical("another key order", &result, &reference);
        } else {
            assert_eq!(differences(result.counts), (0, 1, 0));
        }
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn rows_are_found_by_keys_of_any_type() {
    with_server(|server| async move {
        for (index, (kind, values)) in [
            (
                "decimal(20,5)",
                ["12345678901234.12345", "0.00001", "-1", "2"],
            ),
            (
                "date",
                [
                    "'1000-01-01'",
                    "'2024-02-29'",
                    "'9999-12-31'",
                    "'2024-01-01'",
                ],
            ),
            (
                "datetime(6)",
                [
                    "'2024-02-29 01:02:03.000001'",
                    "'2024-02-29'",
                    "'9999-12-31'",
                    "'2024-01-01'",
                ],
            ),
            (
                "timestamp(3) DEFAULT '2000-01-01 00:00:00'",
                [
                    "'2024-02-29 01:02:03.001'",
                    "'2024-02-29 01:02:03'",
                    "'2030-12-31'",
                    "'2024-01-01'",
                ],
            ),
            (
                "time(3)",
                ["'-10:00:00.5'", "'800:00:00'", "'00:00:00'", "'01:00:00'"],
            ),
            ("year", ["1901", "2155", "0", "2024"]),
            (
                "bit(64)",
                ["18446744073709551615", "0", "9223372036854775808", "1"],
            ),
            ("enum('b','a','c','d')", ["'a'", "'b'", "'c'", "'d'"]),
            ("char(5)", ["'a'", "'é'", "''", "'''\\\\'"]),
            (
                "varchar(20) CHARACTER SET latin1 COLLATE latin1_bin",
                ["'è'", "'e'", "'007'", "'7'"],
            ),
            (
                "binary(16)",
                [
                    "X'00'",
                    "X'FF00'",
                    "X'0102030405060708090A0B0C0D0E0F10'",
                    "'x'",
                ],
            ),
            ("varbinary(20)", ["X'00'", "X'0000'", "''", "'x'"]),
            ("tinyint(1)", ["1", "0", "2", "-1"]),
        ]
        .into_iter()
        .enumerate()
        {
            let table = format!("key_{index}");
            let [a, b, c, d] = values;
            server
                .tables(
                    &table,
                    &format!("(k {kind} PRIMARY KEY, n int)"),
                    &format!("({a}, 1), ({b}, 2), ({c}, 3)"),
                    &format!(
                        "UPDATE {table} SET n = 9 WHERE n <= 2; DELETE FROM {table} WHERE n = 3; \
                         INSERT INTO {table} VALUES ({d}, 4)"
                    ),
                )
                .await;
            let (counts, _) = server.sync(&table, &json!({})).await;
            assert_eq!(differences(counts), (1, 2, 1), "{kind}");
            server.assert_same_checksum(&table).await;
        }

        server
            .tables(
                "pairs",
                "(a int, b varchar(20), n int, PRIMARY KEY (a, b))",
                "(1, 'x', 1), (1, 'y', 2), (2, 'x', 3), (3, 'z', 4)",
                "UPDATE pairs SET n = 9 WHERE a = 1 AND b = 'y'; DELETE FROM pairs WHERE a = 2; \
                 INSERT INTO pairs VALUES (2, 'y', 1)",
            )
            .await;
        let (counts, _) = server.sync("pairs", &json!({})).await;
        assert_eq!(differences(counts), (1, 1, 1));
        server.assert_same_checksum("pairs").await;
    })
    .await;
}

/// The collation of the server says `a` and `A` are the same key, and so are
/// `a` and `a ` for some. The comparison tells them apart, and so must the
/// statements.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn keys_that_differ_only_in_case_or_trailing_spaces() {
    with_server(|server| async move {
        for collation in ["utf8mb4_general_ci", "utf8mb4_unicode_ci"] {
            let table = format!("primary_{collation}");
            server
                .tables(
                    &table,
                    &format!("(code varchar(20) COLLATE {collation} PRIMARY KEY, n int)"),
                    "('abc', 1), ('DEF', 2), ('same', 3), ('é', 4), ('x', 5)",
                    &format!(
                        "UPDATE {table} SET code = 'ABC' WHERE code = 'abc'; \
                         UPDATE {table} SET code = 'def' WHERE code = 'DEF'; \
                         UPDATE {table} SET code = 'e' WHERE code = 'é'; \
                         UPDATE {table} SET code = 'x ' WHERE code = 'x'; \
                         UPDATE {table} SET n = 9 WHERE code = 'same'"
                    ),
                )
                .await;
            let (counts, _) = server.sync(&table, &json!({})).await;
            assert_eq!(differences(counts), (4, 1, 4));
            server.assert_same_checksum(&table).await;

            // Not the primary key: rows whose keys the collation can't tell
            // apart live side by side.
            let table = format!("loose_{collation}");
            server
                .setup(&format!(
                    "CREATE TABLE {{a}}.{table} (code varchar(20) COLLATE {collation}, n int); \
                     CREATE TABLE {{b}}.{table} LIKE {{a}}.{table}; \
                     INSERT INTO {{a}}.{table} VALUES ('a', 1), ('A', 2), ('a ', 3), ('á', 4), ('b', 5); \
                     INSERT INTO {{b}}.{table} VALUES ('a', 10), ('A', 2), ('a ', 30), ('á', 40), ('B', 5)"
                ))
                .await;
            let (counts, _) = server.sync(&table, &json!({"keyColumns": ["code"]})).await;
            assert_eq!(differences(counts), (1, 3, 1));
            server.assert_same_checksum(&table).await;

            // A part of the primary key identifies the rows here, but not
            // for the collation.
            let table = format!("part_{collation}");
            server
                .tables(
                    &table,
                    &format!(
                        "(code varchar(20) COLLATE {collation}, lang int, n int, \
                         PRIMARY KEY (code, lang))"
                    ),
                    "('a', 1, 1), ('A', 2, 2), ('b', 1, 3)",
                    &format!("UPDATE {table} SET n = n * 10"),
                )
                .await;
            let (counts, _) = server.sync(&table, &json!({"keyColumns": ["code"]})).await;
            assert_eq!(differences(counts), (0, 3, 0));
            server.assert_same_checksum(&table).await;
        }
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn generated_columns_numbers_and_odd_names() {
    with_server(|server| async move {
        let columns = "(id int PRIMARY KEY, a int, twice int AS (a * 2) STORED, \
                       next int AS (a + 1) VIRTUAL)";
        server
            .setup(&format!(
                "CREATE TABLE {{a}}.gen {columns}; CREATE TABLE {{b}}.gen {columns}; \
                 INSERT INTO {{a}}.gen (id, a) VALUES (1, 1), (2, 2), (3, 3); \
                 INSERT INTO {{b}}.gen (id, a) VALUES (1, 1), (2, 5), (4, 4)"
            ))
            .await;
        let plan = server
            .harness
            .plan(&server.source("gen"), &server.target("gen"), &json!({}))
            .await;
        assert_eq!(plan.generated, ["twice", "next"]);
        let (counts, _) = server.sync("gen", &json!({})).await;
        assert_eq!(differences(counts), (1, 1, 1));
        server.assert_same_checksum("gen").await;

        // MySQL numbers a row given the id 0 by itself, unless told not to.
        server
            .tables(
                "auto",
                "(id int AUTO_INCREMENT PRIMARY KEY, v varchar(20) UNIQUE)",
                "(0, 'zero'), (5, 'five'), (7, 'seven')",
                "DELETE FROM auto WHERE id IN (0, 7); INSERT INTO auto VALUES (8, 'zero')",
            )
            .await;
        let (counts, _) = server.sync("auto", &json!({})).await;
        assert_eq!(differences(counts), (2, 0, 1));
        server.assert_same_checksum("auto").await;

        // An UPDATE of another column must not move a time that is the same
        // on both sides.
        server
            .tables(
                "stamped",
                "(id int PRIMARY KEY, v varchar(20), \
                 at timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, \
                 seen datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)",
                "(1, 'a', '2024-01-01', '2024-01-01'), (2, 'b', '2024-01-02', '2024-01-02'), \
                 (3, 'c', NULL, NULL)",
                "UPDATE stamped SET v = 'x', at = at, seen = seen; \
                 UPDATE stamped SET at = '2025-01-01', seen = seen WHERE id = 2",
            )
            .await;
        let (counts, _) = server.sync("stamped", &json!({})).await;
        assert_eq!(differences(counts), (0, 3, 0));
        server.assert_same_checksum("stamped").await;

        // A number of its own for the new row, when the id doesn't count.
        server
            .setup("INSERT INTO {a}.auto VALUES (100, 'hundred'); DELETE FROM {b}.auto WHERE id = 5")
            .await;
        let extra = json!({"keyColumns": ["v"], "ignoredColumns": ["id"]});
        let (counts, sql) = server.sync("auto", &extra).await;
        assert_eq!(differences(counts), (2, 0, 0));
        assert!(!sql.contains("`id`"), "{sql}");

        let table = "or`der ünï 名";
        server
            .tables(
                table,
                "(`select` int PRIMARY KEY, `a b` text, `c``d` int, `naïve` int, `q?` int, \
                 `100%` int, `x.y` int, `'` int, `\"` int, `\\\\` int, `Case` int)",
                "(1, 'x', 1, 1, 1, 1, 1, 1, 1, 1, 1), (2, 'y', 2, 2, 2, 2, 2, 2, 2, 2, 2)",
                "UPDATE `or``der ünï 名` SET `a b` = 'z', `c``d` = 0, `naïve` = 0, `q?` = 0, \
                 `100%` = 0, `x.y` = 0, `'` = 0, `\"` = 0, `\\\\` = 0, `Case` = 0 WHERE `select` = 1; \
                 DELETE FROM `or``der ünï 名` WHERE `select` = 2",
            )
            .await;
        let (counts, _) = server.sync(table, &json!({})).await;
        assert_eq!(differences(counts), (1, 1, 0));
        server.assert_same_checksum(table).await;
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn a_comparison_never_writes() {
    with_server(|server| async move {
        server
            .tables(
                "t",
                "(id int PRIMARY KEY, state varchar(20))",
                "(1, 'open'), (2, 'closed'), (3, 'open')",
                "DELETE FROM t WHERE id = 3; UPDATE t SET state = 'open' WHERE id = 2",
            )
            .await;
        server
            .setup(
                "CREATE VIEW {a}.v AS SELECT * FROM {a}.t; \
                 CREATE TABLE {a}.log (n int); CREATE TABLE {a}.old_log (n int) ENGINE = MyISAM; \
                 CREATE FUNCTION {a}.writes() RETURNS int DETERMINISTIC MODIFIES SQL DATA \
                 BEGIN INSERT INTO {a}.log VALUES (1); RETURN 1; END; \
                 CREATE FUNCTION {a}.writes_old() RETURNS int DETERMINISTIC MODIFIES SQL DATA \
                 BEGIN INSERT INTO {a}.old_log VALUES (1); RETURN 1; END",
            )
            .await;
        let harness = &server.harness;
        let (source, target) = (server.source("t"), server.target("t"));

        // Read-only connections, as either side.
        for (from, to, support) in [
            ("ro", "mysql", ScriptSupport::Available),
            ("mysql", "ro", ScriptSupport::ReadOnlyConnection),
            ("ro", "ro", ScriptSupport::ReadOnlyConnection),
        ] {
            let source = Side::new(from, "t").database(&server.a);
            let target = Side::new(to, "t").database(&server.b);
            let (result, reference) = harness.compare(&source, &target, &json!({})).await;
            assert_eq!(result.script, support);
            assert_eq!(differences(result.counts), (1, 1, 0));
            assert_eq!(harness.script(&reference).await.inserts, 1);
        }

        // A view has no key of its own: the target's is used.
        let (result, _) = harness
            .compare(&server.source("v"), &target, &json!({}))
            .await;
        assert_eq!(differences(result.counts), (1, 1, 0));

        for filter in [
            "writes() = 1",
            "writes_old() = 1",
            "id = (SELECT writes())",
            "1 = 1; DELETE FROM t",
            "1 = 1) OR (1 = 1",
            "1 = 1) UNION SELECT 1, 2 -- ",
            "/*! 1 = 1) INTO OUTFILE '/tmp/x' */ 1 = 1",
            "/*!50000 writes() = 1 */ OR 1 = 1",
            "/*M! writes() = 1 */ OR 1 = 1",
            "id = 'x",
            "id = 1 /* open",
            "no_such_column = 1",
        ] {
            for side in ["sourceFilter", "targetFilter"] {
                if side == "targetFilter" && filter.contains("writes") {
                    continue;
                }
                let error = harness
                    .error(&source, &target, &json!({ side: filter }))
                    .await;
                assert!(!error.is_empty(), "{filter}");
            }
        }
        let mut admin = server.admin().await;
        let a = quoted(&server.a);
        for table in ["log", "old_log"] {
            let count = number(&mut admin, &format!("SELECT COUNT(*) FROM {a}.{table}")).await;
            assert_eq!(count, 0, "a filter wrote to {table}");
        }

        // Comments MySQL ignores are fine, and so is a condition on both.
        let filters = json!({
            "sourceFilter": "WHERE state = 'open' # half of it",
            "targetFilter": "state = 'open' -- half of it",
        });
        let (result, _) = harness.compare(&source, &target, &filters).await;
        // Row 2 is on both sides, outside the filter of the source.
        assert_eq!(result.counts.outside_filter, 1);
        assert_eq!(differences(result.counts), (1, 0, 0));
    })
    .await;
}

/// How many statements containing `marker` other sessions are running.
async fn running(admin: &mut MySqlConnection, marker: &str) -> i64 {
    number(
        admin,
        &format!(
            "SELECT COUNT(*) FROM information_schema.PROCESSLIST \
             WHERE ID <> CONNECTION_ID() AND INFO LIKE '%{marker}%'"
        ),
    )
    .await
}

async fn wait_for_running(admin: &mut MySqlConnection, marker: &str, wanted: bool) {
    let started = Instant::now();
    while (running(admin, marker).await > 0) != wanted {
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "waited for a statement with {marker} to be running: {wanted}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

const DIGITS: &str = "(SELECT 0 AS d UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 \
    UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 \
    UNION ALL SELECT 8 UNION ALL SELECT 9)";

/// `count` rows (up to 100,000) with ids from 1.
fn many(table: &str, count: u32) -> String {
    format!(
        "CREATE TABLE {table} (id int PRIMARY KEY, v varchar(100)); \
         INSERT INTO {table} SELECT n, CONCAT('row ', n, REPEAT('x', 60)) FROM (SELECT \
         a.d + b.d * 10 + c.d * 100 + e.d * 1000 + f.d * 10000 + 1 AS n FROM {DIGITS} a, {DIGITS} b, \
         {DIGITS} c, {DIGITS} e, {DIGITS} f) numbers WHERE n <= {count}"
    )
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn a_cancelled_run_leaves_no_statement_behind() {
    with_server(|server| async move {
        server
            .setup(&format!(
                "{}; {}",
                many("{a}.big", 60_000),
                many("{b}.big", 60_000)
            ))
            .await;
        let harness = &server.harness;
        let (source, target) = (server.source("big"), server.target("big"));
        let mut admin = server.admin().await;

        // Rows are arriving.
        harness.cancel.arm(&harness.store);
        let (result, _) = harness
            .compare(
                &source,
                &target,
                &json!({"sourceFilter": "'cancel_me' <> ''"}),
            )
            .await;
        harness.cancel.disarm();
        assert_eq!(result.status, CompareStatus::Cancelled);
        wait_for_running(&mut admin, "cancel_me", false).await;

        // Nothing arrives: the server is still looking for a first row, too
        // busy to notice that its client has gone (`SLEEP` would).
        let request = harness.request(
            &source,
            &target,
            &json!({"sourceFilter": "BENCHMARK(200000, MD5(v)) + 1 = 'cancel_me'"}),
        );
        let id = request.compare_id.clone().unwrap();
        let (outcome, ()) = tokio::join!(
            tabularis_lib::application::data_compare::run(
                &harness.runtime,
                &harness.store,
                None,
                request
            ),
            async {
                wait_for_running(&mut admin, "cancel_me", true).await;
                harness.store.cancel(None, &id).unwrap();
            }
        );
        assert_eq!(outcome.unwrap().status, CompareStatus::Cancelled);
        wait_for_running(&mut admin, "cancel_me", false).await;

        // The pool still works, and the run can be repeated.
        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        harness.assert_identical("big", &result, &reference);
        assert_eq!(result.counts.identical, 60_000);
    })
    .await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn failures_say_which_table_and_why() {
    with_server(|server| async move {
        server
            .setup(&format!("{}; {}", many("{a}.big", 30_000), many("{b}.big", 30_000)))
            .await;
        let harness = &server.harness;
        let (source, target) = (server.source("big"), server.target("big"));
        let missing = harness.error(&server.source("nope"), &target, &json!({})).await;
        assert!(missing.contains("source table doesn't exist"), "{missing}");
        let missing = harness.error(&source, &server.target("nope"), &json!({})).await;
        assert!(missing.contains("target table doesn't exist"), "{missing}");

        // The connection is lost while the table is read.
        let mut admin = server.admin().await;
        let filter = json!({"targetFilter": "SLEEP(0.0005) <> 'kill_me'"});
        let (outcome, ()) = tokio::join!(harness.try_compare(&source, &target, &filter), async {
            wait_for_running(&mut admin, "kill_me", true).await;
            let id = number(
                &mut admin,
                "SELECT ID FROM information_schema.PROCESSLIST \
                 WHERE ID <> CONNECTION_ID() AND INFO LIKE '%kill_me%' LIMIT 1",
            )
            .await;
            execute(&mut admin, &format!("KILL {id}")).await;
        });
        let error = outcome.map(|(result, _)| result.counts).unwrap_err();
        assert!(error.contains("Reading the target table failed"), "{error}");
        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        harness.assert_identical("after a lost connection", &result, &reference);

        // An account that sees the table, but may not read it.
        let user = format!("tc_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
        let grants = AssertUnwindSafe(async {
            server
                .setup(&format!(
                    "CREATE USER '{user}'@'%' IDENTIFIED BY 'Throwaway-1'; \
                     GRANT SELECT ON {{a}}.* TO '{user}'@'%'; GRANT INSERT ON {{b}}.big TO '{user}'@'%'"
                ))
                .await;
            let limited = ConnectionParams {
                username: Some(user.clone()),
                password: Some("Throwaway-1".into()),
                database: DatabaseSelection::Single(server.a.clone()),
                ..server.params.clone()
            };
            let other = Harness::new(vec![saved("limited", limited.clone())], |_| {});
            let source = Side::new("limited", "big").database(&server.a);
            let target = Side::new("limited", "big").database(&server.b);
            let error = other.error(&source, &target, &json!({})).await;
            assert!(error.contains("Reading the target table failed"), "{error}");
            assert!(error.contains("denied"), "{error}");
            for database in [&server.a, &server.b] {
                close_pool(&ConnectionParams {
                    database: DatabaseSelection::Single(database.clone()),
                    connection_id: Some("limited".into()),
                    ..limited.clone()
                })
                .await;
            }
        })
        .catch_unwind()
        .await;
        execute(&mut admin, &format!("DROP USER IF EXISTS '{user}'@'%'")).await;
        if let Err(panic) = grants {
            std::panic::resume_unwind(panic);
        }
    })
    .await;
}

/// Two tables of one connection share its pool. With one connection left in
/// it, the second table can only start once the first is read.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn two_tables_of_one_connection_and_a_busy_pool() {
    with_server(|server| async move {
        server
            .setup(&format!(
                "{}; {}; UPDATE {{a}}.two SET v = 'other' WHERE id = 7",
                many("{a}.one", 50_000),
                many("{a}.two", 50_001)
            ))
            .await;
        let harness = &server.harness;
        let (source, target) = (server.source("one"), server.source("two"));
        let (result, _) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(differences(result.counts), (0, 1, 1));

        let pool = get_mysql_pool(&ConnectionParams {
            database: DatabaseSelection::Single(server.a.clone()),
            connection_id: Some("mysql".into()),
            ..server.params.clone()
        })
        .await
        .unwrap();
        let mut held = Vec::new();
        for _ in 0..pool.options().get_max_connections() - 1 {
            held.push(pool.acquire().await.unwrap());
        }
        let started = Instant::now();
        let (result, _) = tokio::time::timeout(
            Duration::from_secs(60),
            harness.compare(&source, &target, &json!({})),
        )
        .await
        .expect("a pool of one connection must not block the comparison");
        assert_eq!(differences(result.counts), (0, 1, 1));
        println!("with one free connection: {:?}", started.elapsed());
        drop(held);
    })
    .await;
}

/// With a table of the same name in each database of a connection, a script
/// run on the wrong one must still change the right table.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn a_script_names_the_database_unless_the_connection_has_only_that() {
    with_server(|server| async move {
        server
            .setup(
                "CREATE TABLE {a}.t (id int PRIMARY KEY, v text); CREATE TABLE {b}.t LIKE {a}.t; \
                 INSERT INTO {a}.t VALUES (1, 'new'), (2, 'b'); INSERT INTO {b}.t VALUES (1, 'old'), (3, 'c')",
            )
            .await;
        let on = |database| ConnectionParams {
            database,
            ..server.params.clone()
        };
        let both = DatabaseSelection::Multiple(vec![server.a.clone(), server.b.clone()]);
        let one = DatabaseSelection::Single(server.b.clone());
        server.harness.save(vec![
            saved("both", on(both)),
            saved("one", on(one)),
        ]);
        let source = Side::new("both", "t").database(&server.a);
        let script_for = |connection: &'static str| {
            let (server, source) = (server.clone(), source.clone());
            async move {
                let target = Side::new(connection, "t").database(&server.b);
                let harness = &server.harness;
                let (_, reference) = harness.compare(&source, &target, &json!({})).await;
                harness.script(&reference).await.sql
            }
        };

        let plain = script_for("one").await;
        assert!(plain.contains("UPDATE `t` SET"), "{plain}");
        let named = script_for("both").await;
        let table = format!("{}.`t`", quoted(&server.b));
        for start in ["DELETE FROM", "UPDATE", "INSERT INTO"] {
            assert!(named.contains(&format!("{start} {table} ")), "{named}");
        }

        let mut connection = connect(&server.params, Some(&server.a)).await;
        execute(&mut connection, &named).await;
        server.assert_same_checksum("t").await;
        assert_eq!(number(&mut connection, "SELECT COUNT(*) FROM t").await, 2);
        for id in ["both", "one"] {
            for database in [&server.a, &server.b] {
                close_pool(&ConnectionParams {
                    connection_id: Some(id.to_string()),
                    ..on(DatabaseSelection::Single(database.clone()))
                })
                .await;
            }
        }
    })
    .await;
}

const LITE_ITEMS: &str = "(id INTEGER PRIMARY KEY, flag BOOLEAN, big INTEGER, n DECIMAL(20,10), \
    r REAL, f REAL, t TEXT, c CHAR(5), d DATE, dt DATETIME, ts TIMESTAMP, tm TIME, j JSON, b BLOB, y INTEGER)";
const MYSQL_ITEMS: &str = "(id bigint PRIMARY KEY, flag tinyint(1), big bigint, n decimal(20,10), \
    r double, f float, t text, c char(5), d date, dt datetime(6), ts timestamp(6) NULL, tm time(6), \
    j json, b blob, y year)";

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn sqlite_and_mysql_agree_after_a_script() {
    with_server(|server| async move {
        let lite = server.lite();
        let harness = &server.harness;
        let rows = "(1, 1, 9223372036854775807, 0.1, 0.1, 0.1, 'O''Brien', 'ab', '2024-02-29', \
                     '2024-02-29 01:02:03.5', '2024-02-29 01:02:03.5', '01:02:03', '{\"b\":1,\"a\":[1,2.5]}', X'00FF', 2024), \
                    (2, 0, -9223372036854775807, 1234.5, 1e-320, 1.5, '', '', '1000-01-01', \
                     '9999-12-31 23:59:59', '2030-01-01 00:00:00', '-10:00:00.25', 'null', X'', 0), \
                    (3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL), \
                    (4, 1, 9007199254740993, -12345.6789, 0.3333333333333333, 0.33333334, '🎉 é \\n', 'é', \
                     '2024-01-01', '2024-01-01 00:00:00', '2024-01-01 00:00:00', '00:00:00', '[]', X'41', 1901)";
        sqlite_execute(
            &lite,
            &format!("CREATE TABLE items {LITE_ITEMS}; INSERT INTO items VALUES {rows}"),
        )
        .await;
        server
            .setup(&format!(
                "CREATE TABLE {{b}}.items {MYSQL_ITEMS}; \
                 INSERT INTO {{b}}.items (id, flag, t) VALUES (1, 0, 'x'), (2, 1, NULL), (9, 1, 'gone')"
            ))
            .await;
        let (source, target) = (Side::new("lite", "items"), server.target("items"));
        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(differences(result.counts), (2, 2, 1));
        let script = harness.script(&reference).await;
        assert_eq!(script.left_out, 0);
        server.run_script(&script.sql).await;
        let (again, reference) = harness.compare(&source, &target, &json!({})).await;
        harness.assert_identical("SQLite to MySQL", &again, &reference);

        // And back, into a table that holds other values.
        sqlite_execute(
            &lite,
            &format!(
                "CREATE TABLE back {LITE_ITEMS}; INSERT INTO back SELECT * FROM items WHERE id < 4; \
                 UPDATE back SET flag = 0, big = 1, n = 0, r = 0, f = 0, t = '', c = '', d = NULL, \
                 dt = NULL, ts = NULL, tm = NULL, j = NULL, b = NULL, y = 5; \
                 INSERT INTO back (id) VALUES (12)"
            ),
        )
        .await;
        let (source, target) = (server.target("items"), Side::new("lite", "back"));
        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(differences(result.counts), (1, 3, 1));
        let script = harness.script(&reference).await;
        assert_eq!(script.left_out, 0);
        sqlite_execute(&lite, &script.sql).await;
        let (again, reference) = harness.compare(&source, &target, &json!({})).await;
        harness.assert_identical("MySQL to SQLite", &again, &reference);
    })
    .await;
}

/// MySQL rounds what a column has no room for without an error, so such a row
/// is left out of the script.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn values_the_target_would_round_are_left_out() {
    with_server(|server| async move {
        server
            .setup(
                "CREATE TABLE {a}.r (id int PRIMARY KEY, n decimal(20,4), dt datetime(6), t time(3)); \
                 CREATE TABLE {b}.r (id int PRIMARY KEY, n decimal(20,2), dt datetime, t time); \
                 INSERT INTO {a}.r VALUES (1, 1.2500, '2024-01-01 10:00:00', '10:00:00'), \
                 (2, 1.2550, NULL, NULL), (3, NULL, '2024-01-01 10:00:00.5', NULL), \
                 (4, NULL, NULL, '10:00:00.001'), (5, 1.2550, NULL, NULL); \
                 INSERT INTO {b}.r VALUES (5, 1.25, NULL, NULL)",
            )
            .await;
        let harness = &server.harness;
        let (source, target) = (server.source("r"), server.target("r"));
        let (_, reference) = harness.compare(&source, &target, &json!({})).await;
        let script = harness.script(&reference).await;
        assert_eq!((script.inserts, script.updates, script.left_out), (1, 0, 4));
        server.run_script(&script.sql).await;
        let (again, _) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(again.counts.identical, 1);
    })
    .await;
}

/// A connection whose startup script turns backslash escapes off reads two
/// backslashes as two.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn a_session_without_backslash_escapes() {
    with_server(|server| async move {
        server
            .tables(
                "slashes",
                "(id int PRIMARY KEY, v varchar(50))",
                "(1, 'a\\\\b'), (2, '\\\\'), (3, 'it''s \\\\'), (4, 'a\\r\\n\\\\r\\0b')",
                "DELETE FROM slashes WHERE id > 1; UPDATE slashes SET v = '' WHERE id = 1",
            )
            .await;
        let mode = "SET SESSION sql_mode = CONCAT(@@session.sql_mode, ',NO_BACKSLASH_ESCAPES')";
        let startup = ConnectionParams {
            startup_script: Some(mode.into()),
            ..server.params.clone()
        };
        let harness = Harness::new(vec![saved("plain", startup.clone())], |_| {});
        let source = Side::new("plain", "slashes").database(&server.a);
        let target = Side::new("plain", "slashes").database(&server.b);
        let (_, reference) = harness.compare(&source, &target, &json!({})).await;
        let script = harness.script(&reference).await;
        assert_eq!(script.left_out, 0);
        let mut connection = connect(&server.params, Some(&server.b)).await;
        execute(&mut connection, mode).await;
        execute(&mut connection, &script.sql).await;
        let (again, reference) = harness.compare(&source, &target, &json!({})).await;
        harness.assert_identical("slashes", &again, &reference);
        server.assert_same_checksum("slashes").await;
        for database in [&server.a, &server.b] {
            close_pool(&ConnectionParams {
                database: DatabaseSelection::Single(database.clone()),
                connection_id: Some("plain".into()),
                ..startup.clone()
            })
            .await;
        }
    })
    .await;
}

/// SQLite holds no integer past 64 bits and no decimal past 15 digits: such
/// a value is left out of the script instead of being rounded.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn numbers_sqlite_would_round_are_left_out() {
    with_server(|server| async move {
        let lite = server.lite();
        let harness = &server.harness;
        server
            .setup(
                "CREATE TABLE {a}.big (id int PRIMARY KEY, u bigint unsigned, n decimal(30,10)); \
                 INSERT INTO {a}.big VALUES (1, 18446744073709551615, 1), (2, 1, 1234567890.1234567891), \
                 (3, 9223372036854775807, 0.5)",
            )
            .await;
        sqlite_execute(
            &lite,
            "CREATE TABLE big (id INTEGER PRIMARY KEY, u BIGINT, n DECIMAL(30,10)); \
             CREATE TABLE big_text (id INTEGER PRIMARY KEY, u TEXT, n TEXT)",
        )
        .await;
        let source = server.source("big");
        let target = Side::new("lite", "big");
        let (_, reference) = harness.compare(&source, &target, &json!({})).await;
        let script = harness.script(&reference).await;
        assert_eq!((script.inserts, script.left_out), (1, 2), "{}", script.sql);
        sqlite_execute(&lite, &script.sql).await;
        let (again, _) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(differences(again.counts), (2, 0, 0));

        // Text columns take them all.
        let target = Side::new("lite", "big_text");
        let (_, reference) = harness.compare(&source, &target, &json!({})).await;
        let script = harness.script(&reference).await;
        assert_eq!((script.inserts, script.left_out), (3, 0));
        sqlite_execute(&lite, &script.sql).await;
        let (again, reference) = harness.compare(&source, &target, &json!({})).await;
        harness.assert_identical("digits as text", &again, &reference);
    })
    .await;
}

/// The key isn't unique, and the filter of the target hides the other rows
/// that have it: a statement by that key would change them too.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn a_row_the_target_filter_hides_is_never_changed() {
    with_server(|server| async move {
        server
            .setup(
                "CREATE TABLE {a}.t (id int PRIMARY KEY, email varchar(50), active int, name varchar(50)); \
                 CREATE TABLE {b}.t LIKE {a}.t; \
                 INSERT INTO {a}.t VALUES (1, 'x@x', 1, 'new'), (5, 'v@v', 1, 'new'); \
                 INSERT INTO {b}.t VALUES (1, 'x@x', 1, 'old'), (2, 'x@x', 0, 'hidden'), \
                 (3, 'y@y', 1, 'gone'), (4, 'y@y', 0, 'hidden'), (5, 'v@v', 1, 'old'), (6, 'w@w', 1, 'gone')",
            )
            .await;
        let extra = json!({
            "keyColumns": ["email"], "ignoredColumns": ["id"], "targetFilter": "active = 1",
        });
        let (source, target) = (server.source("t"), server.target("t"));
        let (result, reference) = server.harness.compare(&source, &target, &extra).await;
        assert_eq!(differences(result.counts), (0, 1, 1));
        assert_eq!(result.counts.duplicate_keys, 2);
        let script = server.harness.script(&reference).await;
        server.run_script(&script.sql).await;
        let names = format!(
            "SELECT GROUP_CONCAT(id, name ORDER BY id) FROM {}.t",
            quoted(&server.b)
        );
        assert_eq!(
            text(&mut server.admin().await, &names).await.as_deref(),
            Some("1old,2hidden,3gone,4hidden,5new")
        );
    })
    .await;
}

/// Adds the saved connection `plugin`: the same server, read a page at a time
/// in the time zone `zone`.
async fn paged(server: &Server, zone: &str) -> Meanwhile {
    const ID: &str = "compare_paged_mysql";
    let driver = PagedDriver::new(
        ID,
        tabularis_lib::drivers::mysql::MysqlDriver::new(),
        Asked::default(),
    );
    let meanwhile = driver.meanwhile();
    tabularis_lib::drivers::registry::register_driver(driver).await;
    let plugin = ConnectionParams {
        driver: ID.into(),
        startup_script: Some(format!("SET time_zone = '{zone}'")),
        ..server.params.clone()
    };
    server.harness.save(vec![
        saved("mysql", server.params.clone()),
        saved("plugin", plugin),
    ]);
    meanwhile
}

async fn close_paged(server: &Server) {
    for database in [&server.a, &server.b] {
        close_pool(&ConnectionParams {
            database: DatabaseSelection::Single(database.clone()),
            connection_id: Some("plugin".into()),
            ..server.params.clone()
        })
        .await;
    }
}

/// A plugin that isn't read losslessly, on a server that isn't on UTC. What
/// it rounds or shifts is compared, with a warning, and never written.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn values_a_paged_driver_may_have_changed_are_left_out() {
    with_server(|server| async move {
        paged(&server, "+02:00").await;
        server
            .setup(
                "SET time_zone = '+00:00'; \
                 CREATE TABLE {a}.p (id int PRIMARY KEY, n decimal(38,18), price decimal(10,2), big bigint, \
                 ts timestamp(6) NULL, dt datetime, v varchar(20), f float, d double); \
                 CREATE TABLE {b}.p LIKE {a}.p; \
                 INSERT INTO {a}.p (id, n) VALUES (1, 12345678901234567890.123456789012345678); \
                 INSERT INTO {a}.p (id, ts) VALUES (2, '2024-05-01 10:00:00.123456'); \
                 INSERT INTO {a}.p (id, price, big, dt, v, d) \
                 VALUES (3, 9.99, 9007199254740993, '2024-05-01 10:00:00', '007', 0.30000000000000004)",
            )
            .await;
        let harness = &server.harness;
        let source = Side::new("plugin", "p").database(&server.a);
        let target = server.target("p");
        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(differences(result.counts), (3, 0, 0));
        let warnings: Vec<_> = result
            .warnings
            .iter()
            .map(|warning| (warning.code, warning.column.as_deref()))
            .collect();
        assert_eq!(warnings, [("inexactValues", Some("n, ts"))]);
        let script = harness.script(&reference).await;
        assert_eq!((script.inserts, script.left_out), (1, 2), "{}", script.sql);
        server.run_script(&script.sql).await;
        // The built-in driver reads both sides without a loss.
        let (again, reference) = harness
            .compare(&server.source("p"), &target, &json!({}))
            .await;
        assert_eq!(
            (again.counts.identical, differences(again.counts)),
            (1, (2, 0, 0))
        );
        let script = harness.script(&reference).await;
        assert_eq!((script.inserts, script.left_out), (2, 0));
        close_paged(&server).await;
    })
    .await;
}

/// Between columns of different types MySQL rounds, renumbers or re-reads a
/// value without an error.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn values_another_type_would_change_are_left_out() {
    with_server(|server| async move {
        // Per column: the types of both sides, values that can be written and
        // values that can't.
        let columns: &[(&str, &str, &[&str], &[&str])] = &[
            (
                "bigint",
                "double",
                &["9007199254740992"],
                &["9007199254740993"],
            ),
            (
                "decimal(30,20)",
                "double",
                &["0.1"],
                &["0.12345678901234567891"],
            ),
            (
                "double",
                "float",
                &["0.5", "0.1"],
                &["0.123456789012", "1e300"],
            ),
            ("bigint", "float", &["16777216"], &["16777217"]),
            ("double", "float(7,2)", &["1.25"], &["1.255"]),
            ("blob", "text", &["NULL"], &["X'4142'"]),
            ("blob", "int", &["NULL"], &["X'41'"]),
            ("varchar(20)", "int", &["'7'", "'007'"], &["'x'"]),
            ("varchar(20)", "blob", &["NULL"], &["'ab'"]),
            ("varchar(20)", "enum('a','2')", &["'a'", "'2'"], &["'1'"]),
            ("smallint", "year", &["1999", "0"], &["24"]),
            (
                "varchar(40)",
                "date",
                &["'2024-05-01'"],
                &["'24-05-01'", "'2024.05.01'"],
            ),
            (
                "varchar(40)",
                "time",
                &["'10:00:00'"],
                &["'1000'", "'10:00:00+02'"],
            ),
            ("bigint", "datetime", &["NULL"], &["20240501"]),
            (
                "longtext",
                "json",
                &["'{\"a\": 0.5}'"],
                &["'{\"a\":0.12345678901234567891}'", "'{\"a\":1,\"a\":2}'"],
            ),
        ];
        let (mut left, mut right, mut rows) = (String::new(), String::new(), Vec::new());
        let mut written = 0;
        for (index, (from, to, good, bad)) in columns.iter().enumerate() {
            left.push_str(&format!(", c{index} {from}"));
            right.push_str(&format!(", c{index} {to}"));
            for value in good.iter().chain(*bad) {
                rows.push(format!(
                    "INSERT INTO {{a}}.t (id, c{index}) VALUES ({}, {value})",
                    rows.len() + 1
                ));
            }
            written += good.len() as u64;
        }
        let left_out = rows.len() as u64 - written;
        server
            .setup(&format!(
                "CREATE TABLE {{a}}.t (id int PRIMARY KEY{left}); \
                 CREATE TABLE {{b}}.t (id int PRIMARY KEY{right}); {}",
                rows.join("; ")
            ))
            .await;
        let harness = &server.harness;
        let (source, target) = (server.source("t"), server.target("t"));
        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        let json = result.columns.last().unwrap();
        // MariaDB keeps JSON as the text it was written as, so nothing is lost.
        let kept = if json.target_type == "json" {
            0
        } else {
            columns.last().unwrap().3.len() as u64
        };
        let (written, left_out) = (written + kept, left_out - kept);
        let script = harness.script(&reference).await;
        assert_eq!(
            (script.inserts, script.left_out),
            (written, left_out),
            "{}",
            script.sql
        );
        server.run_script(&script.sql).await;
        let (again, _) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(
            (again.counts.identical, differences(again.counts)),
            (written, (left_out, 0, 0))
        );
    })
    .await;
}

/// SQLite gives a `STRING` or `UUID` column the affinity of a number.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn text_sqlite_would_turn_into_a_number_is_left_out() {
    with_server(|server| async move {
        let lite = server.lite();
        sqlite_execute(
            &lite,
            "CREATE TABLE s (id INTEGER PRIMARY KEY, code STRING, guid UUID)",
        )
        .await;
        server
            .setup(
                "CREATE TABLE {a}.s (id int PRIMARY KEY, code varchar(40), guid char(32)); \
                 INSERT INTO {a}.s VALUES (1, '007', NULL), (2, '12345678901234567890123', NULL), \
                 (3, NULL, '00000000000000000000000000000001'), \
                 (4, 'a-1', 'a0eebc999c0b4ef8bb6d6bb9bd380a11')",
            )
            .await;
        let (source, target) = (server.source("s"), Side::new("lite", "s"));
        let (_, reference) = server.harness.compare(&source, &target, &json!({})).await;
        let script = server.harness.script(&reference).await;
        assert_eq!((script.inserts, script.left_out), (1, 3), "{}", script.sql);
        sqlite_execute(&lite, &script.sql).await;
        let (again, _) = server.harness.compare(&source, &target, &json!({})).await;
        assert_eq!(
            (again.counts.identical, differences(again.counts)),
            (1, (3, 0, 0))
        );
    })
    .await;
}

/// A key that was shifted or rounded on its way finds another row, or none:
/// every row of the target could be one the script must not touch.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn an_inexact_key_gets_no_script() {
    with_server(|server| async move {
        paged(&server, "+02:00").await;
        server
            .setup(
                "SET time_zone = '+00:00'; \
                 CREATE TABLE {a}.moments (at timestamp PRIMARY KEY, v varchar(20)); \
                 CREATE TABLE {b}.moments LIKE {a}.moments; \
                 INSERT INTO {a}.moments VALUES ('2024-05-01 10:00:00', 'a'), ('2024-05-01 12:00:00', 'b'); \
                 INSERT INTO {b}.moments SELECT * FROM {a}.moments; \
                 CREATE TABLE {a}.numbers (n decimal(38,18) PRIMARY KEY, v varchar(20)); \
                 CREATE TABLE {b}.numbers LIKE {a}.numbers; \
                 INSERT INTO {a}.numbers VALUES (12345678901234567890.123456789012345678, 'exact'); \
                 INSERT INTO {b}.numbers VALUES (12345678901234567890.123456789012345678, 'exact'), \
                 (12345678901234567890.123456789, 'rounded')",
            )
            .await;
        for table in ["moments", "numbers"] {
            let source = Side::new("plugin", table).database(&server.a);
            let target = server.target(table);
            let (result, _) = server.harness.compare(&source, &target, &json!({})).await;
            assert_eq!(result.script, ScriptSupport::UncertainKey, "{table}");
            // Read by the built-in driver, the same tables have a script.
            let (result, _) = server
                .harness
                .compare(&server.source(table), &target, &json!({}))
                .await;
            assert_eq!(result.script, ScriptSupport::Available, "{table}");
        }
        close_paged(&server).await;
    })
    .await;
}

/// The server may return rows whose keys are equal for it in another order
/// for every page, so a page can repeat a row and another row is on none.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn rows_the_pages_lose_are_not_missing() {
    with_server(|server| async move {
        paged(&server, "+00:00").await;
        const ROWS: u32 = 3000;
        // Six rows per key, which differ in the case of `key` only.
        let code = |row: u32| {
            let place = row * 7919 % ROWS;
            let upper = |(at, letter): (usize, char)| match (place % 6) >> at & 1 {
                1 => letter.to_ascii_uppercase(),
                _ => letter,
            };
            let word: String = "key".chars().enumerate().map(upper).collect();
            format!("{word}{:04}", place / 6)
        };
        for (table, pad) in [("narrow", 0), ("wide", 200)] {
            let rows: Vec<String> = (0..ROWS)
                .map(|row| format!("('{}', '{}')", code(row), "x".repeat(pad)))
                .collect();
            server
                .setup(&format!(
                    "CREATE TABLE {{a}}.{table} (code varchar(50), pad varchar(300)); \
                     CREATE TABLE {{b}}.{table} LIKE {{a}}.{table}; \
                     INSERT INTO {{a}}.{table} VALUES {}; \
                     INSERT INTO {{b}}.{table} SELECT * FROM {{a}}.{table}",
                    rows.join(",")
                ))
                .await;
            let extra = json!({"keyColumns": ["code"]});
            let plugin = |database: &str| Side::new("plugin", table).database(database);
            for (source, target) in [
                (plugin(&server.a), server.target(table)),
                (server.source(table), plugin(&server.b)),
                (plugin(&server.a), plugin(&server.b)),
            ] {
                let (result, _) = server.harness.compare(&source, &target, &extra).await;
                let counts = result.counts;
                assert_eq!(differences(counts), (0, 0, 0), "{table}: {counts:?}");
            }
        }
        close_paged(&server).await;
    })
    .await;
}

/// The second row of a key is on no page, because a row before it was deleted
/// meanwhile: `WHERE email = ...` would change that row too.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn a_repeated_key_the_pages_lose_is_not_changed() {
    with_server(|server| async move {
        let meanwhile = paged(&server, "+00:00").await;
        let same: Vec<String> = (1..=999)
            .map(|id| format!("({id}, 'e{id:05}', 'v')"))
            .collect();
        let same = same.join(",");
        server
            .setup(&format!(
                "CREATE TABLE {{a}}.t (id int PRIMARY KEY, email varchar(50), v varchar(20), KEY (email)); \
                 CREATE TABLE {{b}}.t LIKE {{a}}.t; \
                 INSERT INTO {{a}}.t VALUES {same}, (5000, 'x@x', 'new'); \
                 INSERT INTO {{b}}.t VALUES {same}, (5000, 'x@x', 'old'), (5001, 'x@x', 'another row')"
            ))
            .await;
        *meanwhile.lock().unwrap() = Some("DELETE FROM t WHERE id = 5".into());
        let target = Side::new("plugin", "t").database(&server.b);
        let extra = json!({"keyColumns": ["email"], "ignoredColumns": ["id"]});
        let harness = &server.harness;
        let (result, reference) = harness.compare(&server.source("t"), &target, &extra).await;
        assert!(meanwhile.lock().unwrap().is_none(), "nothing was deleted");
        assert_eq!(result.counts.update, 0, "{:?}", result.counts);
        if result.script == ScriptSupport::Available {
            let script = harness.script(&reference).await;
            if !script.sql.is_empty() {
                server.run_script(&script.sql).await;
            }
        }
        let rows = format!(
            "SELECT GROUP_CONCAT(id, v ORDER BY id) FROM {}.t WHERE email = 'x@x'",
            quoted(&server.b)
        );
        assert_eq!(
            text(&mut server.admin().await, &rows).await.as_deref(),
            Some("5000old,5001another row")
        );
        close_paged(&server).await;
    })
    .await;
}

/// `NULL` asks an automatic number for the next one, and a `timestamp` for the
/// current time.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn a_null_the_target_would_replace_is_left_out() {
    with_server(|server| async move {
        server
            .setup(
                "CREATE TABLE {a}.numbered (code varchar(10) PRIMARY KEY, v int NULL); \
                 CREATE TABLE {b}.numbered (code varchar(10) PRIMARY KEY, v int NOT NULL AUTO_INCREMENT UNIQUE); \
                 INSERT INTO {a}.numbered VALUES ('a', NULL), ('b', 7); \
                 CREATE TABLE {a}.moments (code varchar(10) PRIMARY KEY, v timestamp NULL); \
                 CREATE TABLE {b}.moments (code varchar(10) PRIMARY KEY, \
                 v timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP); \
                 INSERT INTO {a}.moments VALUES ('a', NULL), ('b', '2024-05-01 10:00:00'), ('c', NULL); \
                 INSERT INTO {b}.moments VALUES ('c', '2020-01-01 00:00:00')",
            )
            .await;
        for (table, left_out, codes) in [("numbered", 1, "b"), ("moments", 2, "b,c")] {
            let (source, target) = (server.source(table), server.target(table));
            let harness = &server.harness;
            let (_, reference) = harness.compare(&source, &target, &json!({})).await;
            let script = harness.script(&reference).await;
            assert_eq!((script.inserts, script.left_out), (1, left_out), "{table}");
            server.run_script(&script.sql).await;
            let written = format!(
                "SELECT GROUP_CONCAT(code ORDER BY code) FROM {}.{table}",
                quoted(&server.b)
            );
            assert_eq!(
                text(&mut server.admin().await, &written).await.as_deref(),
                Some(codes)
            );
            let (again, _) = harness.compare(&source, &target, &json!({})).await;
            assert_eq!(again.counts.identical, 1, "{table}");
        }
    })
    .await;
}

/// Without a strict mode the server stores what fits of a value, and reports a
/// success.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn a_lenient_session_refuses_what_doesnt_fit() {
    with_server(|server| async move {
        let lenient = ConnectionParams {
            startup_script: Some("SET sql_mode = ''".into()),
            ..server.params.clone()
        };
        server.harness.save(vec![
            saved("mysql", server.params.clone()),
            saved("lenient", lenient.clone()),
        ]);
        for (table, engine) in [("t", "InnoDB"), ("old", "MyISAM")] {
            server
                .setup(&format!(
                    "CREATE TABLE {{a}}.{table} (id int PRIMARY KEY, v varchar(20) CHARACTER SET utf8mb4) \
                     ENGINE = {engine}; \
                     CREATE TABLE {{b}}.{table} (id int PRIMARY KEY, v varchar(20) CHARACTER SET latin1) \
                     ENGINE = {engine}; \
                     INSERT INTO {{a}}.{table} VALUES (1, 'caf\u{e9}'), (2, '\u{4e2d}')"
                ))
                .await;
            let target = Side::new("lenient", table).database(&server.b);
            let harness = &server.harness;
            for (filter, fits) in [("id = 1", true), ("id = 2", false)] {
                let extra = json!({"sourceFilter": filter, "targetFilter": filter});
                let (_, reference) = harness.compare(&server.source(table), &target, &extra).await;
                let script = harness.script(&reference).await;
                assert_eq!((script.inserts, script.left_out), (1, 0));
                let mut client = connect(&server.params, Some(&server.b)).await;
                execute(&mut client, "SET sql_mode = ''").await;
                let outcome = client.execute(sqlx::raw_sql(&script.sql)).await;
                assert_eq!(outcome.is_ok(), fits, "{table}, {filter}: {outcome:?}");
                if fits {
                    let mode = text(&mut client, "SELECT @@session.sql_mode").await;
                    assert_eq!(mode.as_deref(), Some(""));
                }
            }
            let written = format!("SELECT GROUP_CONCAT(v) FROM {}.{table}", quoted(&server.b));
            assert_eq!(
                text(&mut server.admin().await, &written).await.as_deref(),
                Some("caf\u{e9}")
            );
        }
        close_pool(&ConnectionParams {
            database: DatabaseSelection::Single(server.b.clone()),
            connection_id: Some("lenient".into()),
            ..lenient
        })
        .await;
    })
    .await;
}

/// Deleting a row takes the rows that refer to it along, and in the same table
/// those can be rows to keep: the script moves row 6 away from row 5 only after
/// the deletes.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn deletes_that_reach_other_rows_are_named_or_left_out() {
    with_server(|server| async move {
        for database in ["{a}", "{b}"] {
            server
                .setup(&format!(
                    "CREATE TABLE {database}.categories (id int PRIMARY KEY, parent int NULL, \
                     FOREIGN KEY (parent) REFERENCES {database}.categories (id) ON DELETE CASCADE); \
                     CREATE TABLE {database}.customers (id int PRIMARY KEY); \
                     CREATE TABLE {database}.orders (id int PRIMARY KEY, customer int, \
                     FOREIGN KEY (customer) REFERENCES {database}.customers (id) ON DELETE CASCADE)"
                ))
                .await;
        }
        server
            .setup(
                "INSERT INTO {a}.categories VALUES (1, NULL), (6, 1), (7, 6); \
                 INSERT INTO {b}.categories VALUES (1, NULL), (5, 1), (6, 5), (7, 6); \
                 INSERT INTO {a}.customers VALUES (1); INSERT INTO {b}.customers VALUES (1), (2)",
            )
            .await;
        let harness = &server.harness;
        let warnings = |result: &DataCompareResult| {
            let warnings = result.warnings.iter();
            warnings
                .map(|warning| (warning.code, warning.column.clone()))
                .collect::<Vec<_>>()
        };
        let (source, target) = (server.source("categories"), server.target("categories"));
        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(differences(result.counts), (0, 1, 1));
        assert_eq!(warnings(&result), [("deletesLeftOut", None)]);
        let script = harness.script(&reference).await;
        assert_eq!(
            (script.deletes, script.updates, script.left_out),
            (0, 1, 1)
        );
        server.run_script(&script.sql).await;
        let rows = format!(
            "SELECT GROUP_CONCAT(id, '<', IFNULL(parent, '') ORDER BY id) FROM {}.categories",
            quoted(&server.b)
        );
        assert_eq!(
            text(&mut server.admin().await, &rows).await.as_deref(),
            Some("1<,5<1,6<1,7<6")
        );

        let (source, target) = (server.source("customers"), server.target("customers"));
        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(
            warnings(&result),
            [("deletesReach", Some("orders".to_string()))]
        );
        let script = harness.script(&reference).await;
        assert_eq!((script.deletes, script.left_out), (1, 0));
    })
    .await;
}

/// Keys lead from one database to another, and back. MySQL has no schemas, so
/// nothing else says which other databases to look at.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn deletes_that_reach_other_databases_are_named_or_left_out() {
    with_server(|server| async move {
        server
            .setup(
                "CREATE TABLE {a}.customers (id int PRIMARY KEY, other int NULL); \
                 CREATE TABLE {b}.customers LIKE {a}.customers; \
                 CREATE TABLE {a}.orders (id int PRIMARY KEY, customer int NULL, \
                 FOREIGN KEY (customer) REFERENCES {b}.customers (id) ON DELETE CASCADE); \
                 INSERT INTO {a}.customers VALUES (1, NULL); \
                 INSERT INTO {b}.customers VALUES (1, NULL), (2, NULL)",
            )
            .await;
        let harness = &server.harness;
        let (source, target) = (server.source("customers"), server.target("customers"));
        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        let orders = format!("{}.orders", server.a);
        assert_eq!(named(&result), [format!("deletesReach {orders}")]);
        assert_eq!(harness.script(&reference).await.deletes, 1);

        server
            .setup(
                "ALTER TABLE {b}.customers ADD FOREIGN KEY (other) REFERENCES {a}.orders (id) \
                 ON DELETE SET NULL",
            )
            .await;
        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(named(&result), ["deletesLeftOut "]);
        let script = harness.script(&reference).await;
        assert_eq!((script.deletes, script.left_out), (0, 1));
    })
    .await;
}

/// Where names have a case, `app` and `APP` are two databases, and some servers
/// report a key from one to the other as a key inside the first.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn a_database_that_differs_in_case_only_is_looked_at_too() {
    with_server(|server| async move {
        let mut admin = server.admin().await;
        let folds: i64 = sqlx::query_scalar("SELECT CAST(@@lower_case_table_names AS SIGNED)")
            .fetch_one(&mut admin)
            .await
            .unwrap();
        if folds != 0 {
            return;
        }
        let upper = server.b.to_uppercase();
        server.create_database(&upper).await;
        let upper = quoted(&upper);
        server
            .setup(&format!(
                "CREATE TABLE {{a}}.t (id int PRIMARY KEY, other int NULL); \
                 CREATE TABLE {{b}}.t LIKE {{a}}.t; \
                 CREATE TABLE {upper}.u (id int PRIMARY KEY, parent int, \
                 FOREIGN KEY (parent) REFERENCES {{b}}.t (id) ON DELETE CASCADE); \
                 ALTER TABLE {{b}}.t ADD FOREIGN KEY (other) REFERENCES {upper}.u (id) \
                 ON DELETE SET NULL; \
                 INSERT INTO {{a}}.t VALUES (2, NULL); \
                 INSERT INTO {{b}}.t VALUES (1, NULL), (2, NULL); \
                 INSERT INTO {upper}.u VALUES (10, 1)"
            ))
            .await;
        let harness = &server.harness;
        let (source, target) = (server.source("t"), server.target("t"));
        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(named(&result), ["deletesLeftOut "]);
        let script = harness.script(&reference).await;
        assert_eq!((script.deletes, script.left_out), (0, 1));
    })
    .await;
}

/// The warnings of a comparison, with what they name.
fn named(result: &DataCompareResult) -> Vec<String> {
    let warnings = result.warnings.iter();
    warnings
        .map(|w| format!("{} {}", w.code, w.column.as_deref().unwrap_or_default()))
        .collect()
}

/// Rows of other tables follow a new value in a column they refer to.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn updates_that_reach_other_rows_are_named_or_left_out() {
    with_server(|server| async move {
        for database in ["{a}", "{b}"] {
            server
                .setup(&format!(
                    "CREATE TABLE {database}.t (id int PRIMARY KEY, code varchar(9) UNIQUE, \
                     name varchar(9) UNIQUE); \
                     CREATE TABLE {database}.u (id int PRIMARY KEY, t_name varchar(9) UNIQUE, \
                     FOREIGN KEY (t_name) REFERENCES {database}.t (name) ON UPDATE CASCADE)"
                ))
                .await;
        }
        server
            .setup(
                "INSERT INTO {a}.t VALUES (1, 'x', 'one'), (2, 'b', 'TWO'); \
                 INSERT INTO {b}.t VALUES (1, 'a', 'one'), (2, 'b', 'two'); \
                 INSERT INTO {b}.u VALUES (1, 'two')",
            )
            .await;
        let harness = &server.harness;
        let (source, target) = (server.source("t"), server.target("t"));
        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(named(&result), ["updatesReach u"]);
        assert_eq!(harness.script(&reference).await.updates, 2);

        // Another row of the target can follow it from there.
        server
            .setup(
                "UPDATE {b}.t SET code = 'two' WHERE id = 1; \
                 UPDATE {b}.t SET code = NULL WHERE id = 2; \
                 ALTER TABLE {b}.t ADD FOREIGN KEY (code) REFERENCES {b}.u (t_name) \
                 ON UPDATE CASCADE; \
                 UPDATE {a}.t SET code = NULL WHERE id = 2",
            )
            .await;
        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(named(&result), ["updatesLeftOut name"]);
        let script = harness.script(&reference).await;
        assert_eq!((script.updates, script.left_out), (1, 1), "{}", script.sql);
    })
    .await;
}

/// MySQL stores the members of a `SET` once, in the order of its type.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn members_a_set_would_reorder_are_left_out() {
    with_server(|server| async move {
        server
            .setup(
                "CREATE TABLE {a}.t (id int PRIMARY KEY, v varchar(9)); \
                 CREATE TABLE {b}.t (id int PRIMARY KEY, v set('a','b','c')); \
                 INSERT INTO {a}.t VALUES (1, 'a,c'), (2, 'b,a'), (3, 'a,a'), (4, ''), (5, 'c')",
            )
            .await;
        let harness = &server.harness;
        let (source, target) = (server.source("t"), server.target("t"));
        let (_, reference) = harness.compare(&source, &target, &json!({})).await;
        let script = harness.script(&reference).await;
        assert_eq!((script.inserts, script.left_out), (3, 2), "{}", script.sql);
        server.run_script(&script.sql).await;
        let (again, _) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(again.counts.identical, 3);
        assert_eq!(differences(again.counts), (2, 0, 0));
    })
    .await;
}

/// A plugin that parses documents sends a string without its quotes, and then
/// it can look like the document it holds.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn a_paged_json_string_is_not_the_document_in_it() {
    with_server(|server| async move {
        paged(&server, "+00:00").await;
        server
            .setup(
                r#"CREATE TABLE {a}.d (id int PRIMARY KEY, doc json);
                CREATE TABLE {b}.d LIKE {a}.d;
                INSERT INTO {a}.d VALUES (1, JSON_QUOTE('{"a": 1}')), (2, '{"a": 1}'),
                (3, '"x"'), (4, 'null'), (5, NULL), (6, '[0.1, 9007199254740993]');
                INSERT INTO {b}.d VALUES (1, '{"a": 1}')"#,
            )
            .await;
        let harness = &server.harness;
        let source = Side::new("plugin", "d").database(&server.a);
        let target = server.target("d");
        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(differences(result.counts), (5, 1, 0));
        let script = harness.script(&reference).await;
        assert_eq!(script.left_out, 0, "{}", script.sql);
        server.run_script(&script.sql).await;
        let source = server.source("d");
        let (again, reference) = harness.compare(&source, &target, &json!({})).await;
        harness.assert_identical("the documents", &again, &reference);
        close_paged(&server).await;
    })
    .await;
}
