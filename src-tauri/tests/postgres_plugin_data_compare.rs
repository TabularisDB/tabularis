//! Opt-in end-to-end coverage of "Compare data" through the real PostgreSQL
//! plugin, against a disposable local PostgreSQL: two tables are compared,
//! the script is run on the target by `psql`, and a second comparison must
//! find every row identical.
//!
//! Run with:
//! `TABULARIS_TEST_PG_PLUGIN_DIR=<dir holding .tabularium and the plugin binary> \
//!  cargo test --test postgres_plugin_data_compare -- --ignored --nocapture`
//! Optional: TABULARIS_TEST_PG_HOST (127.0.0.1), _PORT (54320), _USER (postgres),
//! _PASSWORD (password), _DATABASE (testdb). The role must be able to create
//! schemas and roles. Each test creates two UUID-named schemas (one also a
//! UUID-named role) and drops only those. TABULARIS_TEST_PSQL is the command
//! prefix of a `psql` that reads its standard input: `psql <url>`, or
//! `docker exec -i <container> psql -U postgres -d testdb`.
//!
//! The comparison with MySQL also needs the TABULARIS_TEST_MYSQL variables of
//! `mysql_data_compare`, and is skipped without them.

mod data_compare_support;

use data_compare_support::*;
use futures::FutureExt;
use serde_json::{json, Value};
use std::future::Future;
use std::io::Write;
use std::panic::AssertUnwindSafe;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tabularis_lib::data_compare::model::{CompareCounts, CompareStatus, ScriptSupport};
use tabularis_lib::models::{ConnectionParams, DatabaseSelection};
use tabularis_lib::runtime::bootstrap::{
    bootstrap_application, install_process_prerequisites, BootstrapOptions,
};

fn env(name: &str, default: &str) -> String {
    std::env::var(format!("TABULARIS_TEST_PG_{name}")).unwrap_or_else(|_| default.to_string())
}

/// Runs `sql` in a session of its own, in a time zone that isn't UTC.
fn try_psql(sql: &str) -> Result<String, String> {
    let prefix = std::env::var("TABULARIS_TEST_PSQL").unwrap_or_else(|_| {
        "podman exec -i pg-tabularis-test psql -U postgres -d testdb".to_string()
    });
    let mut parts = prefix.split_whitespace();
    let mut child = Command::new(parts.next().unwrap())
        .args(parts)
        .args([
            "-X",
            "-q",
            "-At",
            "-F",
            "|",
            "-v",
            "ON_ERROR_STOP=1",
            "-f",
            "-",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("run psql");
    let input = format!("SET TimeZone = 'Asia/Kolkata';\n{sql}\n");
    let mut stdin = child.stdin.take().unwrap();
    // psql stops reading at the first error, which its own message explains.
    let writer = std::thread::spawn(move || {
        let _ = stdin.write_all(input.as_bytes());
    });
    let output = child.wait_with_output().unwrap();
    writer.join().unwrap();
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).to_string())
    }
}

fn psql(sql: &str) -> String {
    try_psql(sql).unwrap_or_else(|error| {
        let shown: String = sql.chars().take(3000).collect();
        panic!("psql failed: {error}\nSQL: {shown}")
    })
}

fn pg_params() -> ConnectionParams {
    ConnectionParams {
        driver: "postgresql".to_string(),
        host: Some(env("HOST", "127.0.0.1")),
        port: Some(env("PORT", "54320").parse().unwrap()),
        username: Some(env("USER", "postgres")),
        password: Some(env("PASSWORD", "password")),
        database: DatabaseSelection::Single(env("DATABASE", "testdb")),
        ssl_mode: Some("disable".to_string()),
        ..Default::default()
    }
}

/// The MySQL server of `mysql_data_compare`, when its variables are set.
fn mysql_params() -> Option<ConnectionParams> {
    let var = |suffix: &str| std::env::var(format!("TABULARIS_TEST_MYSQL{suffix}")).ok();
    if var("").as_deref() != Some("1") {
        return None;
    }
    let host = var("_HOST")?;
    assert!(
        host == "localhost" || host == "127.0.0.1",
        "this destructive fixture only accepts a local disposable server"
    );
    Some(ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: var("_PORT")?.parse().ok(),
        username: var("_USER"),
        password: var("_PASSWORD"),
        database: DatabaseSelection::Single("mysql".into()),
        ssl_mode: Some("required".into()),
        ..Default::default()
    })
}

fn copy_plugin_into(plugins: &Path) {
    let source = std::env::var("TABULARIS_TEST_PG_PLUGIN_DIR")
        .expect("set TABULARIS_TEST_PG_PLUGIN_DIR to a directory with .tabularium and the binary");
    std::fs::create_dir_all(plugins).unwrap();
    for entry in std::fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_file() {
            std::fs::copy(entry.path(), plugins.join(entry.file_name())).unwrap();
        }
    }
}

/// The driver registry is process-wide, so the tests must not overlap.
static REGISTRY_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Two schemas, `a` for the source and `b` for the target, and the saved
/// connections `pg`, `ro` (read-only), `lite` and, with its server, `mysql`.
struct Server {
    a: String,
    b: String,
    harness: Harness,
}

impl Server {
    fn source(&self, table: &str) -> Side {
        Side::new("pg", table).schema(&self.a)
    }

    fn target(&self, table: &str) -> Side {
        Side::new("pg", table).schema(&self.b)
    }

    fn lite(&self) -> ConnectionParams {
        sqlite_params(self.harness.dir.path().join("lite.db"))
    }

    /// Runs `sql` with `{a}` and `{b}` standing for the two schemas.
    fn setup(&self, sql: &str) -> String {
        psql(&self.named(sql))
    }

    fn named(&self, sql: &str) -> String {
        sql.replace("{a}", &format!("\"{}\"", self.a))
            .replace("{b}", &format!("\"{}\"", self.b))
    }

    /// Creates `table` in both schemas and fills it: `rows` is the source,
    /// and the target starts as a copy of it, changed by `change`. Checks
    /// that the untouched copy has no difference first.
    async fn tables(&self, table: &str, columns: &str, rows: &str, change: &str) {
        self.setup(&format!(
            "CREATE TABLE {{a}}.{table} {columns}; CREATE TABLE {{b}}.{table} {columns}; \
             INSERT INTO {{a}}.{table} VALUES {rows}; \
             INSERT INTO {{b}}.{table} SELECT * FROM {{a}}.{table}"
        ));
        let (result, reference) = self
            .harness
            .compare(&self.source(table), &self.target(table), &json!({}))
            .await;
        self.harness
            .assert_identical(&format!("a copy of {table}"), &result, &reference);
        self.setup(&format!("SET search_path = {{b}}; {change}"));
    }

    /// Compares, runs the script and compares again. Returns the first
    /// counts and the script.
    async fn sync(&self, table: &str, extra: &Value) -> (CompareCounts, String) {
        let (source, target) = (self.source(table), self.target(table));
        let (result, reference) = self.harness.compare(&source, &target, extra).await;
        assert_eq!(result.script, ScriptSupport::Available);
        let script = self.harness.script(&reference).await;
        assert_eq!(script.left_out, 0, "{table}: {}", script.sql);
        assert!(
            !script.sql.contains('\r'),
            "clients change it: {}",
            script.sql
        );
        psql(&script.sql);
        let (again, reference) = self.harness.compare(&source, &target, extra).await;
        self.harness.assert_identical(table, &again, &reference);
        (result.counts, script.sql)
    }

    /// The server's own opinion on whether the two tables are the same.
    fn assert_same_text(&self, table: &str) {
        let rows = |schema: &str| {
            self.setup(&format!(
                "SELECT x::text FROM {schema}.{table} x ORDER BY x::text"
            ))
        };
        assert_eq!(rows("{b}"), rows("{a}"), "{table}");
    }
}

/// Starts the plugin, creates the schemas, runs `test`, and drops them even
/// when it fails.
async fn with_server<F: Future<Output = ()>>(config: Value, test: impl FnOnce(Arc<Server>) -> F) {
    let _serial = REGISTRY_LOCK.lock().await;
    // A plugin left registered by another test belongs to a finished runtime.
    tabularis_lib::drivers::registry::shutdown_external_drivers().await;
    let harness = Harness::new(Vec::new(), |dir| {
        copy_plugin_into(&dir.join("plugins").join("postgresql"));
        std::fs::File::create(dir.join("lite.db")).unwrap();
        std::fs::write(dir.join("config.json"), config.to_string()).unwrap();
    });
    let mut connections = vec![
        saved("pg", pg_params()),
        saved(
            "ro",
            ConnectionParams {
                read_only: true,
                ..pg_params()
            },
        ),
        saved("lite", sqlite_params(harness.dir.path().join("lite.db"))),
    ];
    connections.extend(mysql_params().map(|params| saved("mysql", params)));
    harness.save(connections);
    install_process_prerequisites();
    bootstrap_application(
        harness.runtime.clone(),
        BootstrapOptions {
            load_external_plugins: true,
            run_connection_migrations: false,
        },
    )
    .await
    .expect("bootstrap");

    let id = uuid::Uuid::new_v4().simple().to_string();
    // The name of the target needs quotes.
    let server = Arc::new(Server {
        a: format!("ca_{id}"),
        b: format!("Cb {id}"),
        harness,
    });
    server.setup("CREATE SCHEMA {a}; CREATE SCHEMA {b}");
    let outcome = AssertUnwindSafe(test(server.clone())).catch_unwind().await;
    tabularis_lib::drivers::registry::shutdown_external_drivers().await;
    let cleanup = try_psql(&server.named(
        "SET client_min_messages = warning; DROP SCHEMA {a} CASCADE; DROP SCHEMA {b} CASCADE",
    ));
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
    cleanup.expect("drop the schemas");
}

#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn every_type_survives_the_round_trip() {
    with_server(json!({}), |server| async move {
        server
            .tables(
                "numbers",
                "(id bigint PRIMARY KEY, small smallint, n numeric, exact numeric(40,20), r real, \
                 d double precision, m money, o oid)",
                "(9223372036854775807, 32767, 'NaN', 12345678901234567890.12345678901234567890, 0.1, 0.1, 12.34, 1), \
                 (-9223372036854775808, -32768, 'Infinity', -0.00000000000000000001, 'NaN', 'NaN', -1, 4294967295), \
                 (3, 0, '-Infinity', 1.50, 'Infinity', '-Infinity', 0, 2), \
                 (4, 1, 1e100, 1, 3.4028235e38, 1.7976931348623157e308, 1, 3), \
                 (5, NULL, NULL, NULL, NULL, NULL, NULL, NULL), \
                 (6, 2, 1.10, 2, 1e-45, 5e-324, 2, 4), (7, 3, 3, 3, 16777217, 0.30000000000000004, 3, 5), \
                 (8, 3, -1e-20, 3, -0.0, -0.0, 3, 5)",
                "UPDATE numbers SET small = 9, n = 9, exact = 9, r = 9, d = 9, m = 9, o = 9 WHERE id <> 3; \
                 DELETE FROM numbers WHERE id = 3; INSERT INTO numbers (id) VALUES (9)",
            )
            .await;
        let (counts, _) = server.sync("numbers", &json!({})).await;
        assert_eq!(differences(counts), (1, 7, 1));
        server.assert_same_text("numbers");

        server
            .tables(
                "moments",
                "(id uuid PRIMARY KEY, d date, t time, tz time with time zone, ts timestamp, \
                 at timestamptz, i interval)",
                "('00000000-0000-0000-0000-000000000001', '0044-03-15 BC', '24:00:00', '10:00:00.5+02', \
                  '0044-03-15 10:00:00.123456 BC', '0044-03-15 10:00:00.5+00 BC', '1 year 2 mons -3 days 04:05:06.7'), \
                 ('00000000-0000-0000-0000-000000000002', 'infinity', '00:00:00', '23:59:59.999999-12', \
                  '-infinity', 'infinity', '-00:00:00.000001'), \
                 ('00000000-0000-0000-0000-000000000003', '5874897-12-31', '01:02:03.4', '00:00+00', \
                  '294276-12-31 23:59:59.999999', '12026-01-01 00:00:00+00', '0'), \
                 ('00000000-0000-0000-0000-000000000004', '2024-02-29', '01:02:03', '01:02:03+05:30', \
                  '2024-03-31 02:30:00.000001', '2024-03-31 02:30:00.000001+02', '-1 days +02:03:00'), \
                 ('00000000-0000-0000-0000-000000000005', NULL, NULL, NULL, NULL, NULL, NULL)",
                "UPDATE moments SET d = '2024-02-28', t = '01:02:03.5', tz = '01:02:03+05', \
                 ts = '2024-03-31 02:30:00', at = '2024-03-31 02:30:00+02', i = '1 day'; \
                 DELETE FROM moments WHERE d IS NULL OR id::text LIKE '%3'",
            )
            .await;
        // The deleted rows come back with every value.
        let (counts, _) = server.sync("moments", &json!({})).await;
        assert_eq!(counts.insert + counts.update, 5);
        server.assert_same_text("moments");

        server.setup(
            "CREATE TYPE {a}.mood AS ENUM ('sad', 'so ''so'''); CREATE TYPE {b}.mood AS ENUM ('sad', 'so ''so'''); \
             CREATE DOMAIN {a}.code AS varchar(10) CHECK (VALUE <> ''); CREATE DOMAIN {b}.code AS varchar(10); \
             CREATE DOMAIN {a}.amount AS numeric(20,10); CREATE DOMAIN {b}.amount AS numeric(20,10); \
             CREATE TYPE {a}.pair AS (x int, y text); CREATE TYPE {b}.pair AS (x int, y text)",
        );
        for schema in ["{a}", "{b}"] {
            server.setup(&format!(
                "CREATE TABLE {schema}.others (id text PRIMARY KEY, c char(8), b bytea, flag boolean, \
                 mood {schema}.mood, code {schema}.code, amount {schema}.amount, pair {schema}.pair, \
                 ints int[], texts text[], floats real[], ip inet, net cidr, mac macaddr, bits bit(3), \
                 vbits varbit(9), span int4range, days daterange, x xml, search tsvector, p point, \
                 j json, jb jsonb)"
            ));
        }
        server.setup(
            "INSERT INTO {a}.others VALUES \
             ('it''s \\ \"q\"', 'ab', '\\x00ff5c27', true, 'so ''so''', 'x', 1234567890.0123456789, '(1,\"a,\"\"b\")', \
              '{1,NULL,3}', '{\"a,b\",\"NULL\",NULL,\"\\\\\\\\\",\"\\\"\"}', '{0.1,NaN}', '10.0.0.1/8', '10.0.0.0/8', \
              '08:00:2b:01:02:03', '101', '1', '[1,10)', '(,2024-01-01)', '<a>1</a>', 'a:1 b:2', '(1.5,2)', \
              '{\"b\": 1, \"a\": [1, 2.50]}', '{\"b\": 1, \"a\": [1, 2.50, \"\\u00e9\"]}'), \
             ('🎉漢字', '', '', false, 'sad', 'y', 0, '(,)', '{}', '{}', '{}', '::1', '::/0', NULL, '000', '', 'empty', \
              'empty', NULL, '', NULL, 'null', 'null'), \
             (E'line\\nbreak\\r\\n\\ttab', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, \
              NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL), \
             ('big', 'x', decode(repeat('00ff5c27', 50000), 'hex'), true, 'sad', 'z', 1, NULL, '{{1,2},{3,4}}', \
              '[0:1]={a,b}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '12345678901234567890', \
              '12345678901234567890.5'); \
             INSERT INTO {b}.others SELECT id, c, b, flag, mood::text::{b}.mood, code, amount, \
             pair::text::{b}.pair, ints, texts, floats, ip, net, mac, bits, vbits, span, days, x, search, p, j, jb \
             FROM {a}.others",
        );
        let (source, target) = (server.source("others"), server.target("others"));
        let (result, reference) = server.harness.compare(&source, &target, &json!({})).await;
        server
            .harness
            .assert_identical("a copy of others", &result, &reference);
        server.setup(
            "UPDATE {b}.others SET c = 'zz', b = NULL, flag = NOT flag, mood = NULL, code = 'q', amount = 5, \
             pair = NULL, ints = '{9}', texts = '{\"NULL\"}', floats = '{1}', ip = NULL, net = NULL, mac = NULL, \
             bits = '111', vbits = '1', span = NULL, days = NULL, x = NULL, search = NULL, p = '(0,0)', \
             j = '{\"b\": 2}', jb = NULL WHERE id <> 'big'; \
             UPDATE {b}.others SET b = decode(repeat('00ff5c27', 49999) || '00ff5c28', 'hex') WHERE id = 'big'",
        );
        let (counts, _) = server.sync("others", &json!({})).await;
        assert_eq!(differences(counts), (0, 4, 0));
        server.assert_same_text("others");

        // Another key order and spacing is the same document.
        server.setup("UPDATE {b}.others SET j = '{\"a\":[1,2.5],\"b\":1}' WHERE c = 'ab'");
        let (result, reference) = server.harness.compare(&source, &target, &json!({})).await;
        server
            .harness
            .assert_identical("another key order", &result, &reference);
    })
    .await;
}

#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn rows_are_found_by_keys_of_any_type() {
    with_server(json!({}), |server| async move {
        for (index, (kind, values)) in [
            ("uuid", ["'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'", "'00000000-0000-0000-0000-000000000000'", "'ffffffff-ffff-ffff-ffff-ffffffffffff'", "'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a12'"]),
            ("numeric(20,5)", ["12345678901234.12345", "0.00001", "'NaN'", "2"]),
            ("date", ["'0044-03-15 BC'", "'infinity'", "'2024-02-29'", "'2024-01-01'"]),
            ("timestamptz", ["'2024-02-29 01:02:03.000001+00'", "'-infinity'", "'0044-03-15 10:00+00 BC'", "'2024-01-01 00:00+05'"]),
            ("timestamp(3)", ["'2024-02-29 01:02:03.001'", "'infinity'", "'9999-12-31'", "'2024-01-01'"]),
            ("timetz", ["'10:00+02'", "'08:00+00'", "'00:00+00'", "'01:00-03:30'"]),
            ("boolean", ["true", "NULL", "NULL", "false"]),
            ("bytea", ["'\\x00'", "'\\x'", "'\\x00ff'", "'\\x01'"]),
            ("char(5)", ["'a'", "'é'", "''", "'b\\'"]),
            ("text COLLATE \"C\"", ["'a'", "'a '", "'A'", "'007'"]),
            ("inet", ["'10.0.0.1'", "'10.0.0.1/8'", "'::1'", "'::2'"]),
            ("int[]", ["'{1,2}'", "'{}'", "'{NULL}'", "'{3}'"]),
            ("bit(3)", ["'101'", "'000'", "'111'", "'001'"]),
            ("interval", ["'1 day'", "'-1 mon 3 days'", "'00:00:00.5'", "'1 year'"]),
        ]
        .into_iter()
        .enumerate()
        {
            let table = format!("key_{index}");
            let [a, b, c, d] = values;
            // NULLs can't be in a primary key: those rows are left out.
            let rows: Vec<String> = [a, b, c]
                .iter()
                .enumerate()
                .filter(|(_, value)| **value != "NULL")
                .map(|(n, value)| format!("({value}, {})", n + 1))
                .collect();
            server
                .tables(
                    &table,
                    &format!("(k {kind} PRIMARY KEY, n int)"),
                    &rows.join(", "),
                    &format!(
                        "UPDATE {table} SET n = 9 WHERE n <= 2; DELETE FROM {table} WHERE n = 3; \
                         INSERT INTO {table} VALUES ({d}, 4)"
                    ),
                )
                .await;
            let (counts, _) = server.sync(&table, &json!({})).await;
            assert_eq!(counts.delete, 1, "{kind}");
            server.assert_same_text(&table);
        }

        // Keys the server calls equal, side by side.
        if try_psql("CREATE EXTENSION IF NOT EXISTS citext").is_ok() {
            server.setup(
                "CREATE TABLE {a}.loose (code public.citext, n int); CREATE TABLE {b}.loose (code public.citext, n int); \
                 INSERT INTO {a}.loose VALUES ('a', 1), ('A', 2), ('b', 3); \
                 INSERT INTO {b}.loose VALUES ('a', 10), ('A', 2), ('B', 3)",
            );
            let (counts, _) = server.sync("loose", &json!({"keyColumns": ["code"]})).await;
            assert_eq!(differences(counts), (1, 1, 1));
            server.assert_same_text("loose");
        } else {
            println!("citext isn't available: skipped");
        }
    })
    .await;
}

#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn identity_sequences_generated_columns_and_odd_names() {
    with_server(json!({}), |server| async move {
        for (table, id) in [
            ("always", "bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY"),
            ("by_default", "int GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY"),
            ("\"Serial 1\"", "serial PRIMARY KEY"),
        ] {
            server.setup(&format!(
                "CREATE TABLE {{a}}.{table} (id {id}, v text); CREATE TABLE {{b}}.{table} (id {id}, v text); \
                 INSERT INTO {{a}}.{table} (v) SELECT 'v' || i FROM generate_series(1, 5) i; \
                 INSERT INTO {{b}}.{table} (v) VALUES ('v1'), ('other')"
            ));
            let name = table.trim_matches('"');
            let (counts, sql) = server.sync(name, &json!({})).await;
            assert_eq!(differences(counts), (3, 1, 0));
            assert_eq!(sql.contains("OVERRIDING SYSTEM VALUE"), table == "always", "{sql}");
            server.assert_same_text(table);
            // The sequence is behind the new rows until the last line runs.
            let insert = format!("INSERT INTO {{b}}.{table} (v) VALUES ('next')");
            assert!(try_psql(&server.named(&insert)).is_err());
            let setval = sql
                .lines()
                .find_map(|line| line.strip_prefix("-- SELECT "))
                .unwrap_or_else(|| panic!("no setval line: {sql}"));
            assert_eq!(psql(&format!("SELECT {setval}")), "5");
            server.setup(&insert);
            assert_eq!(server.setup(&format!("SELECT max(id) FROM {{b}}.{table}")), "6");
        }

        // The number doesn't count: the target gives its own.
        server.setup("INSERT INTO {a}.always (v) VALUES ('extra')");
        let extra = json!({"keyColumns": ["v"], "ignoredColumns": ["id"]});
        let (counts, sql) = server.sync("always", &extra).await;
        assert_eq!(differences(counts), (1, 0, 1));
        assert!(!sql.contains("\"id\"") && !sql.contains("setval"), "{sql}");

        // PostgreSQL refuses to change such a number.
        let (_, reference) = server
            .harness
            .compare(
                &server.source("always"),
                &server.target("always"),
                &json!({"keyColumns": ["v"]}),
            )
            .await;
        let script = server.harness.script(&reference).await;
        assert_eq!((script.updates, script.left_out), (0, 1), "{}", script.sql);

        for schema in ["{a}", "{b}"] {
            server.setup(&format!(
                "CREATE TABLE {schema}.\"Or\"\"der Ünï 名\" (\"select\" int PRIMARY KEY, \"a b\" text, \
                 \"C\"\"d\" int, \"q?\" int, \"$1\" int, \"100%\" int, \"x.y\" int, \"Case\" int, \"case\" int, \
                 twice int GENERATED ALWAYS AS (\"q?\" * 2) STORED)"
            ));
        }
        server.setup(
            "INSERT INTO {a}.\"Or\"\"der Ünï 名\" VALUES (1, 'x', 1, 1, 1, 1, 1, 1, 2), (2, 'y', 2, 2, 2, 2, 2, 2, 3); \
             INSERT INTO {b}.\"Or\"\"der Ünï 名\" VALUES (1, 'z', 0, 0, 0, 0, 0, 0, 0), (3, 'y', 2, 2, 2, 2, 2, 2, 3)",
        );
        let name = "Or\"der Ünï 名";
        let plan = server
            .harness
            .plan(&server.source(name), &server.target(name), &json!({}))
            .await;
        assert_eq!(plan.generated, ["twice"]);
        let (counts, _) = server.sync(name, &json!({})).await;
        assert_eq!(differences(counts), (1, 1, 1));
        server.assert_same_text("\"Or\"\"der Ünï 名\"");

        // Views as the source, without a key of their own.
        server.setup(
            "CREATE VIEW {a}.v AS SELECT id, v FROM {a}.by_default; \
             CREATE MATERIALIZED VIEW {a}.mv AS SELECT id, v FROM {a}.by_default; \
             UPDATE {b}.by_default SET v = 'changed' WHERE id = 1",
        );
        for view in ["v", "mv"] {
            let (result, _) = server
                .harness
                .compare(&server.source(view), &server.target("by_default"), &json!({}))
                .await;
            assert_eq!(differences(result.counts), (0, 1, 1), "{view}");
        }
    })
    .await;
}

#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn a_comparison_never_writes() {
    with_server(json!({}), |server| async move {
        server
            .tables(
                "t",
                "(id int PRIMARY KEY, state text)",
                "(1, 'open'), (2, 'closed'), (3, 'open')",
                "DELETE FROM t WHERE id = 3; UPDATE t SET state = 'open' WHERE id = 2",
            )
            .await;
        server.setup(
            "CREATE TABLE {a}.log (n int); CREATE SEQUENCE {a}.counter; \
             CREATE FUNCTION {a}.writes() RETURNS int LANGUAGE plpgsql AS \
             $$ BEGIN INSERT INTO log VALUES (1); RETURN 1; END $$; \
             ALTER FUNCTION {a}.writes() SET search_path = {a}",
        );
        let harness = &server.harness;
        let (source, target) = (server.source("t"), server.target("t"));
        for (from, to, support) in [
            ("ro", "pg", ScriptSupport::Available),
            ("pg", "ro", ScriptSupport::ReadOnlyConnection),
            ("ro", "ro", ScriptSupport::ReadOnlyConnection),
        ] {
            let source = Side::new(from, "t").schema(&server.a);
            let target = Side::new(to, "t").schema(&server.b);
            let (result, reference) = harness.compare(&source, &target, &json!({})).await;
            assert_eq!(result.script, support);
            assert_eq!(differences(result.counts), (1, 1, 0));
            assert_eq!(harness.script(&reference).await.inserts, 1);
        }

        let writes = format!("\"{}\".writes()", server.a);
        let nextval = format!("nextval('{}.counter') > 0", server.a);
        for filter in [
            format!("{writes} = 1").as_str(),
            &format!("id = (SELECT {writes})"),
            &nextval,
            "1 = 1; DELETE FROM t",
            "1 = 1) OR (1 = 1",
            "1 = 1) UNION SELECT 1, 'x' -- ",
            "id = 'x",
            "id = 1 /* open /* nested */",
            "state = $x$ open",
            "no_such_column = 1",
        ] {
            let error = harness
                .error(&source, &target, &json!({"sourceFilter": filter}))
                .await;
            assert!(!error.is_empty(), "{filter}");
        }
        assert_eq!(server.setup("SELECT count(*) FROM {a}.log"), "0");
        assert_eq!(server.setup("SELECT is_called FROM {a}.counter"), "f");

        let filters = json!({
            "sourceFilter": "WHERE state = $$open$$ /* a /* nested */ comment */",
            "targetFilter": "state = E'op\\x65n' -- half of it",
        });
        let (result, _) = harness.compare(&source, &target, &filters).await;
        assert_eq!(result.counts.outside_filter, 1);
        assert_eq!(differences(result.counts), (1, 0, 0));
    })
    .await;
}

/// Backends waiting in `pg_sleep`, which only the filters here call. The
/// plugin reads through a cursor, so their query is a `FETCH`.
const SLEEPING: &str = "FROM pg_stat_activity WHERE wait_event = 'PgSleep' AND query LIKE 'FETCH%'";

fn sleeping() -> bool {
    psql(&format!("SELECT count(*) {SLEEPING}")) != "0"
}

/// Copy sessions still open, whatever they ran last.
fn open_transactions() -> i64 {
    psql(
        "SELECT count(*) FROM pg_stat_activity WHERE pid <> pg_backend_pid() \
         AND state LIKE 'idle in transaction%'",
    )
    .parse()
    .unwrap()
}

async fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
    let started = Instant::now();
    while !done() {
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "waited for {what}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

const MANY: &str = "CREATE TABLE {s}.big (id int PRIMARY KEY, v text); \
    INSERT INTO {s}.big SELECT i, 'row ' || i || repeat('x', 60) FROM generate_series(1, 60000) i;";

#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn cancelled_and_failed_runs_leave_no_session_behind() {
    with_server(json!({}), |server| async move {
        for schema in ["{a}", "{b}"] {
            server.setup(&MANY.replace("{s}", schema));
        }
        let harness = &server.harness;
        let (source, target) = (server.source("big"), server.target("big"));

        harness.cancel.arm(&harness.store);
        let (result, _) = harness.compare(&source, &target, &json!({})).await;
        harness.cancel.disarm();
        assert_eq!(result.status, CompareStatus::Cancelled);
        wait_until("the copy sessions to end", || open_transactions() == 0).await;

        // Nothing arrives: the server is still looking for a first row.
        let request = harness.request(
            &source,
            &target,
            &json!({"sourceFilter": "pg_sleep(0.01)::text = 'never'"}),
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
                wait_until("the slow statement", sleeping).await;
                harness.store.cancel(None, &id).unwrap();
            }
        );
        assert_eq!(outcome.unwrap().status, CompareStatus::Cancelled);
        // Between two rows the statement is awake: look more than once.
        wait_until("the slow statement to end", || {
            (0..3).all(|_| !sleeping()) && open_transactions() == 0
        })
        .await;

        // The connection is lost while the table is read.
        let filter = json!({"targetFilter": "pg_sleep(0.0005)::text <> 'never'"});
        let (outcome, ()) = tokio::join!(harness.try_compare(&source, &target, &filter), async {
            wait_until("the statement to kill", || {
                psql(&format!("SELECT pg_terminate_backend(pid) {SLEEPING}")) == "t"
            })
            .await;
        });
        let error = outcome.map(|(result, _)| result.counts).unwrap_err();
        assert!(error.contains("Reading the target table failed"), "{error}");

        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        harness.assert_identical("big", &result, &reference);
        wait_until("the copy sessions to end", || open_transactions() == 0).await;

        let missing = harness.error(&server.source("nope"), &target, &json!({})).await;
        assert!(missing.contains("source table doesn't exist"), "{missing}");

        // A role that sees the table, but may not read it.
        let role = format!("cr_{}", uuid::Uuid::new_v4().simple());
        server.setup(&format!(
            "CREATE ROLE {role} LOGIN PASSWORD 'throwaway'; GRANT USAGE ON SCHEMA {{a}}, {{b}} TO {role}; \
             GRANT SELECT ON {{a}}.big TO {role}; GRANT INSERT ON {{b}}.big TO {role}"
        ));
        harness.save(vec![saved(
            "limited",
            ConnectionParams {
                username: Some(role.clone()),
                password: Some("throwaway".into()),
                ..pg_params()
            },
        )]);
        let outcome = harness
            .try_compare(
                &Side::new("limited", "big").schema(&server.a),
                &Side::new("limited", "big").schema(&server.b),
                &json!({}),
            )
            .await;
        // Its connections must be gone before the role can be dropped.
        tabularis_lib::drivers::registry::shutdown_external_drivers().await;
        server.setup(&format!("DROP OWNED BY {role}; DROP ROLE {role}"));
        let error = outcome.map(|(result, _)| result.counts).unwrap_err();
        assert!(error.contains("Reading the target table failed"), "{error}");
        assert!(error.contains("permission denied"), "{error}");
    })
    .await;
}

/// With one connection in the plugin's pool, the second table can only start
/// once the first is read.
#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn a_pool_of_one_connection_does_not_block() {
    let config = json!({"plugins": {"postgresql": {"settings": {"poolMaxSize": 1}}}});
    with_server(config, |server| async move {
        for schema in ["{a}", "{b}"] {
            server.setup(&MANY.replace("{s}", schema));
        }
        server.setup("UPDATE {b}.big SET v = 'other' WHERE id = 7");
        let started = Instant::now();
        let (result, _) = tokio::time::timeout(
            Duration::from_secs(60),
            server
                .harness
                .compare(&server.source("big"), &server.target("big"), &json!({})),
        )
        .await
        .expect("a pool of one connection must not block the comparison");
        assert_eq!(differences(result.counts), (0, 1, 0));
        println!("with a pool of one connection: {:?}", started.elapsed());
    })
    .await;
}

#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn sqlite_and_postgres_agree_after_a_script() {
    with_server(json!({}), |server| async move {
        const LITE: &str = "(id INTEGER PRIMARY KEY, flag BOOLEAN, big INTEGER, n DECIMAL(20,10), r REAL, \
            f REAL, t TEXT, c CHAR(5), d DATE, ts DATETIME, tz TIMESTAMP, tm TIME, j JSON, b BLOB, u UUID, i TEXT, a TEXT)";
        const PG: &str = "(id bigint PRIMARY KEY, flag boolean, big bigint, n numeric(20,10), \
            r double precision, f real, t text, c char(5), d date, ts timestamp, tz timestamptz, tm time, \
            j jsonb, b bytea, u uuid, i interval, a int[])";
        let lite = server.lite();
        let harness = &server.harness;
        sqlite_execute(
            &lite,
            &format!(
                "CREATE TABLE items {LITE}; INSERT INTO items VALUES \
                 (1, 1, 9223372036854775807, 0.1, 0.1, 0.1, 'O''Brien \\', 'ab', '2024-02-29', '2024-02-29 01:02:03.5', \
                  '2024-02-29T01:02:03.5Z', '01:02:03', '{{\"b\":1,\"a\":[1,2.5]}}', X'00FF', \
                  'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11', '1 day', '{{1,2}}'), \
                 (2, 0, -9223372036854775808, 1234.5, 1e-320, 9e999, '', '', '0001-01-01', '9999-12-31 23:59:59', \
                  '2024-02-29 01:02:03+05:30', '23:59:59.999999', 'null', X'', NULL, '00:00:00', '{{}}'), \
                 (3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL), \
                 (4, 1, 9007199254740993, -12345.6789, 0.3333333333333333, 0.33333334, '🎉 é', 'é', \
                  '2024-01-01', '2024-01-01', '2024-01-01', '00:00:00', '1.5', X'41', NULL, NULL, NULL)"
            ),
        )
        .await;
        server.setup(&format!(
            "CREATE TABLE {{b}}.items {PG}; INSERT INTO {{b}}.items (id, flag, t) VALUES (1, false, 'x'), \
             (2, true, NULL), (9, true, 'gone')"
        ));
        let (source, target) = (Side::new("lite", "items"), server.target("items"));
        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(differences(result.counts), (2, 2, 1));
        // PostgreSQL may write an interval and an array in a way of its own.
        let script = harness.script(&reference).await;
        assert_eq!((script.updates, script.left_out), (0, 2));
        let extra = json!({"ignoredColumns": ["i", "a"]});
        let (_, reference) = harness.compare(&source, &target, &extra).await;
        let script = harness.script(&reference).await;
        assert_eq!(script.left_out, 0);
        psql(&script.sql);
        server.setup(
            "UPDATE {b}.items SET i = '1 day', a = '{1,2}' WHERE id = 1; \
             UPDATE {b}.items SET i = '0', a = '{}' WHERE id = 2",
        );
        let (again, reference) = harness.compare(&source, &target, &json!({})).await;
        harness.assert_identical("SQLite to PostgreSQL", &again, &reference);

        sqlite_execute(
            &lite,
            &format!(
                "CREATE TABLE back {LITE}; INSERT INTO back SELECT * FROM items WHERE id < 4; \
                 UPDATE back SET flag = 0, big = 1, n = 0, r = 0, f = 0, t = '', c = 'z', d = NULL, ts = NULL, \
                 tz = NULL, tm = NULL, j = NULL, b = NULL, u = NULL, i = NULL, a = NULL; \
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
        harness.assert_identical("PostgreSQL to SQLite", &again, &reference);

        // SQLite has no NaN: the row is left out, not written as NULL.
        server.setup("INSERT INTO {b}.items (id, r) VALUES (20, 'NaN')");
        let (_, reference) = harness.compare(&source, &target, &json!({})).await;
        let script = harness.script(&reference).await;
        assert_eq!((script.inserts, script.left_out), (0, 1));
    })
    .await;
}

#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR, a disposable PostgreSQL and, not to be skipped, the MySQL server"]
async fn mysql_and_postgres_agree_after_a_script() {
    use sqlx::{Connection, Executor};
    let Some(mysql) = mysql_params() else {
        println!(
            "SKIPPED: set the TABULARIS_TEST_MYSQL variables to compare MySQL with PostgreSQL"
        );
        return;
    };
    with_server(json!({}), |server| async move {
        const MYSQL: &str = "(id bigint unsigned PRIMARY KEY, flag tinyint(1), big bigint, u bigint unsigned, \
            n decimal(30,10), r double, f float, v varchar(50), c char(5), e enum('a','b'), d date, dt datetime(6), \
            ts timestamp(6) NULL, tm time(6), j json, b blob, y year)";
        const PG: &str = "(id bigint PRIMARY KEY, flag boolean, big bigint, u numeric(20), n numeric(30,10), \
            r double precision, f real, v varchar(50), c char(5), e text, d date, dt timestamp, ts timestamptz, \
            tm time, j jsonb, b bytea, y int)";
        let options = sqlx::mysql::MySqlConnectOptions::new()
            .host(mysql.host.as_deref().unwrap())
            .port(mysql.port.unwrap())
            .username(mysql.username.as_deref().unwrap())
            .password(mysql.password.as_deref().unwrap_or_default())
            .ssl_mode(sqlx::mysql::MySqlSslMode::Required)
            .pipes_as_concat(false)
            .no_engine_substitution(false)
            .timezone(Some("+05:30".to_string()));
        let mut admin = sqlx::MySqlConnection::connect_with(&options).await.unwrap();
        let database = format!("tabularis_{}", server.a);
        admin
            .execute(sqlx::raw_sql(&format!(
                "CREATE DATABASE {database} CHARACTER SET utf8mb4; USE {database}"
            )))
            .await
            .unwrap();
        let outcome = AssertUnwindSafe(async {
            let fixture = format!(
                "CREATE TABLE items {MYSQL}; CREATE TABLE back {MYSQL}; INSERT INTO items VALUES \
                 (1, 1, 9223372036854775807, 18446744073709551615, 12345678901234567890.0123456789, 0.1, 0.1, \
                  'O''Brien \\\\', 'ab', 'a', '2024-02-29', '2024-02-29 01:02:03.5', '2024-02-29 01:02:03.5', '01:02:03.5', \
                  '{{\"b\": 1, \"a\": [1, 2.50]}}', X'00FF', 2024), \
                 (2, 0, -9223372036854775808, 0, -0.0000000001, 1e-320, 3.40282e38, '', '', 'b', '1000-01-01', \
                  '9999-12-31 23:59:59.999999', '2030-01-01 00:00:00', '23:59:59', 'null', X'', 1901), \
                 (3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL), \
                 (4, 1, 1, 1, 1.5, 0.3333333333333333, 0.3333333333333333, '🎉 é', 'é', 'a', '2024-01-01', '2024-01-01', \
                  '2024-01-01 00:00:00', '00:00:00', '[]', X'41', 2000); \
                 INSERT INTO back SELECT * FROM items WHERE id <> 4; \
                 UPDATE back SET flag = 0, big = 5, u = 5, n = 5, r = 5, f = 5, v = 'z', c = 'z', e = 'b', d = NULL, \
                 dt = NULL, ts = NULL, tm = NULL, j = NULL, b = NULL, y = NULL"
            );
            admin.execute(sqlx::raw_sql(&fixture)).await.unwrap();
            server.setup(&format!(
                "CREATE TABLE {{b}}.items {PG}; INSERT INTO {{b}}.items (id, flag, v) VALUES (1, false, 'x'), \
                 (2, true, NULL), (9, true, 'gone')"
            ));
            let harness = &server.harness;
            let source = Side::new("mysql", "items").database(&database);
            let target = server.target("items");
            let (result, reference) = harness.compare(&source, &target, &json!({})).await;
            assert_eq!(differences(result.counts), (2, 2, 1));
            let script = harness.script(&reference).await;
            assert_eq!(script.left_out, 0);
            psql(&script.sql);
            let (again, reference) = harness.compare(&source, &target, &json!({})).await;
            harness.assert_identical("MySQL to PostgreSQL", &again, &reference);

            let (source, target) = (
                server.target("items"),
                Side::new("mysql", "back").database(&database),
            );
            let (result, reference) = harness.compare(&source, &target, &json!({})).await;
            assert_eq!(differences(result.counts), (1, 3, 0));
            let script = harness.script(&reference).await;
            assert_eq!(script.left_out, 0);
            admin.execute(sqlx::raw_sql(&script.sql)).await.unwrap();
            let (again, reference) = harness.compare(&source, &target, &json!({})).await;
            harness.assert_identical("PostgreSQL to MySQL", &again, &reference);

            // Values the other server has no way to hold are left out.
            server.setup(
                "INSERT INTO {b}.items (id, r) VALUES (20, 'NaN'); \
                 INSERT INTO {b}.items (id, d) VALUES (21, 'infinity'); \
                 INSERT INTO {b}.items (id, dt) VALUES (22, '0044-03-15 BC')",
            );
            let (_, reference) = harness.compare(&source, &target, &json!({})).await;
            let script = harness.script(&reference).await;
            assert_eq!((script.inserts, script.left_out), (0, 3), "{}", script.sql);

            // A `tinyint(1)` holds more than a boolean, and zero dates are no
            // dates to PostgreSQL.
            admin
                .execute(sqlx::raw_sql(
                    "SET sql_mode = ''; INSERT INTO items (id, flag) VALUES (30, 2); \
                     INSERT INTO items (id, d) VALUES (31, '0000-00-00')",
                ))
                .await
                .unwrap();
            let source = Side::new("mysql", "items").database(&database);
            let (_, reference) = harness
                .compare(&source, &server.target("items"), &json!({}))
                .await;
            let script = harness.script(&reference).await;
            assert_eq!((script.inserts, script.left_out), (0, 2), "{}", script.sql);
        })
        .catch_unwind()
        .await;
        tabularis_lib::pool_manager::close_pool(&ConnectionParams {
            database: DatabaseSelection::Single(database.clone()),
            connection_id: Some("mysql".into()),
            ..mysql.clone()
        })
        .await;
        admin
            .execute(sqlx::raw_sql(&format!("DROP DATABASE {database}")))
            .await
            .unwrap();
        if let Err(panic) = outcome {
            std::panic::resume_unwind(panic);
        }
    })
    .await;
}

/// PostgreSQL rounds a fraction that is too long without an error, and
/// ignores the offset of a text meant for a `timestamp`.
#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn no_value_is_rounded_or_shifted_without_a_word() {
    with_server(json!({}), |server| async move {
        server.setup(
            "CREATE TABLE {a}.r (id int PRIMARY KEY, n numeric, ts timestamp, t time); \
             CREATE TABLE {b}.r (id int PRIMARY KEY, n numeric(20,2), ts timestamp(0), t time(3)); \
             INSERT INTO {a}.r VALUES (1, 1.2500, '2024-01-01 10:00:00', '10:00:00.001'), \
             (2, 1.255, NULL, NULL), (3, NULL, '2024-01-01 10:00:00.5', NULL), \
             (4, NULL, NULL, '10:00:00.0001')",
        );
        let harness = &server.harness;
        let (source, target) = (server.source("r"), server.target("r"));
        let (_, reference) = harness.compare(&source, &target, &json!({})).await;
        let script = harness.script(&reference).await;
        assert_eq!((script.inserts, script.left_out), (1, 3), "{}", script.sql);
        psql(&script.sql);
        let (again, _) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(again.counts.identical, 1);

        let lite = server.lite();
        sqlite_execute(
            &lite,
            "CREATE TABLE moments (id INTEGER PRIMARY KEY, plain TEXT, zoned TEXT, day TEXT, flag INTEGER); \
             INSERT INTO moments VALUES (1, '2024-05-01T10:00:00+02:00', '2024-05-01T10:00:00+02:00', \
             '2024-05-01', 1), (2, '2024-05-01 10:00:00', '2024-05-01 10:00:00', NULL, 0), \
             (3, NULL, NULL, '2024-05-01 10:00:00', NULL), (4, NULL, NULL, NULL, 2)",
        )
        .await;
        server.setup(
            "CREATE TABLE {b}.moments (id int PRIMARY KEY, plain timestamp, zoned timestamptz, day date, \
             flag boolean)",
        );
        let (source, target) = (Side::new("lite", "moments"), server.target("moments"));
        let (_, reference) = harness.compare(&source, &target, &json!({})).await;
        let script = harness.script(&reference).await;
        assert_eq!((script.inserts, script.left_out), (2, 2), "{}", script.sql);
        psql(&script.sql);
        let (again, _) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(again.counts.identical, 2);
    })
    .await;
}

/// `=` calls more values the same than the comparison does: a collation can
/// ignore case, and `1 day` equals `24:00:00`.
#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn a_script_finds_a_row_by_its_exact_key() {
    with_server(json!({}), |server| async move {
        server.setup(
            "CREATE COLLATION {b}.ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false); \
             CREATE TABLE {a}.k (id int PRIMARY KEY, name text, span interval, v text); \
             CREATE TABLE {b}.k (id int PRIMARY KEY, name text COLLATE {b}.ci, span interval, v text); \
             INSERT INTO {a}.k VALUES (1, 'abc', '1 day', 'NEW'), (2, 'ABC', '24:00:00', 'keep'), \
             (3, 'xyz', '2 days', 'one'); \
             INSERT INTO {b}.k VALUES (1, 'abc', '1 day', 'old'), (2, 'ABC', '24:00:00', 'keep'), \
             (3, 'xyz', '2 days', 'one'), (4, 'XYZ', '48:00:00', 'two')",
        );
        for key in ["name", "span"] {
            server.setup(
                "CREATE TABLE {b}.saved AS TABLE {b}.k",
            );
            let ignored = if key == "name" { "span" } else { "name" };
            let extra = json!({"keyColumns": [key], "ignoredColumns": ["id", ignored]});
            let (counts, sql) = server.sync("k", &extra).await;
            assert_eq!(differences(counts), (0, 1, 1), "{sql}");
            assert_eq!(
                server.setup("SELECT string_agg(id || v, ',' ORDER BY id) FROM {b}.k").trim(),
                "1NEW,2keep,3one",
                "{sql}"
            );
            server.setup(
                "TRUNCATE {b}.k; INSERT INTO {b}.k TABLE {b}.saved; DROP TABLE {b}.saved",
            );
        }
    })
    .await;
}

/// Between columns of different types PostgreSQL rounds or re-reads a value
/// without an error.
#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn values_another_type_would_change_are_left_out() {
    with_server(json!({}), |server| async move {
        // Per column: the types of both sides, values that can be written and
        // values that can't.
        let columns: &[(&str, &str, &[&str], &[&str])] = &[
            (
                "bigint",
                "double precision",
                &["9007199254740992"],
                &["9007199254740993"],
            ),
            (
                "double precision",
                "real",
                &["0.5", "0.1", "'NaN'"],
                &["0.123456789012", "1e300"],
            ),
            ("numeric", "real", &["16777216"], &["16777217"]),
            ("numeric", "money", &["1.25"], &["1.255"]),
            ("bytea", "text", &["NULL"], &["'\\x4142'"]),
            ("text", "bytea", &["NULL"], &["'ab'"]),
            ("text", "int", &["'7'", "'007'"], &["'x'"]),
            ("text", "boolean", &["'t'", "'false'"], &["'yes'"]),
            (
                "text",
                "date",
                &["'2024-05-01'"],
                &["'today'", "'05/01/2024'"],
            ),
            ("text", "time", &["'10:00:00'"], &["'10:00:00+02'", "'now'"]),
            ("time", "timetz", &["NULL"], &["'10:00:00'"]),
            ("timetz", "timetz", &["'10:00:00+02'"], &[]),
            (
                "timestamptz",
                "timestamptz",
                &[
                    "'infinity'",
                    "'10000-01-01 00:00:00+00'",
                    "'0044-03-15 10:00:00+00 BC'",
                ],
                &[],
            ),
            (
                "timestamp",
                "timestamptz",
                &["'2024-05-01 10:00:00'"],
                &["'10000-01-01 00:00:00'"],
            ),
            ("bit(3)", "int", &["NULL"], &["'101'"]),
            ("interval", "interval(0)", &["NULL"], &["'1.6 s'"]),
            ("numeric[]", "numeric(10,2)[]", &["NULL"], &["'{1.239}'"]),
            (
                "timestamp[]",
                "timestamp(0)[]",
                &["NULL"],
                &["'{2024-05-01 10:00:00.6}'"],
            ),
            ("text", "varchar(3)", &["'abc'"], &["'ab     '"]),
            ("text", "interval", &["NULL"], &["'90 minutes'"]),
            ("text", "tsvector", &["NULL"], &["'the Fat the'"]),
            ("text", "inet", &["NULL"], &["'10.1.1.1/32'"]),
            ("json", "json", &["'{\"a\":1,\"a\":2}'"], &[]),
            (
                "json",
                "jsonb",
                &["'{\"a\":0.12345678901234567891}'"],
                &["'{\"a\":1,\"a\":2}'"],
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
        server.setup(&format!(
            "SET timezone = 'UTC'; CREATE TABLE {{a}}.t (id int PRIMARY KEY{left}); \
             CREATE TABLE {{b}}.t (id int PRIMARY KEY{right}); {}",
            rows.join("; ")
        ));
        let harness = &server.harness;
        let (source, target) = (server.source("t"), server.target("t"));
        let (_, reference) = harness.compare(&source, &target, &json!({})).await;
        let script = harness.script(&reference).await;
        assert_eq!(
            (script.inserts, script.left_out),
            (written, left_out),
            "{}",
            script.sql
        );
        psql(&script.sql);
        let (again, _) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(
            (again.counts.identical, differences(again.counts)),
            (written, (left_out, 0, 0))
        );
    })
    .await;
}

/// PostgreSQL stores documents nested thousands of levels deep.
#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn a_document_nested_very_deep_does_no_harm() {
    with_server(json!({}), |server| async move {
        let nested = |inner: u8| format!("(repeat('[', 5000) || {inner} || repeat(']', 5000))");
        let (one, two) = (nested(1), nested(2));
        server.setup(&format!(
            "CREATE TABLE {{a}}.deep (id int PRIMARY KEY, doc jsonb, raw json); \
             CREATE TABLE {{b}}.deep (id int PRIMARY KEY, doc jsonb, raw json); \
             INSERT INTO {{a}}.deep VALUES (1, {one}::jsonb, {one}::json), (2, NULL, {one}::json); \
             INSERT INTO {{b}}.deep VALUES (1, {one}::jsonb, {one}::json), (2, NULL, {two}::json)"
        ));
        let (counts, _) = server.sync("deep", &json!({})).await;
        assert_eq!((counts.identical, differences(counts)), (1, (0, 1, 0)));
    })
    .await;
}

/// The primary key of a table says nothing about the tables that inherit from
/// it, whose rows are read and changed along with its own.
#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn an_inherited_row_the_filter_hides_is_never_changed() {
    with_server(json!({}), |server| async move {
        for schema in ["{a}", "{b}"] {
            server.setup(&format!(
                "CREATE TABLE {schema}.t (id int PRIMARY KEY, active int, v text); \
                 CREATE TABLE {schema}.child () INHERITS ({schema}.t)"
            ));
        }
        server.setup(
            "INSERT INTO {a}.t VALUES (1, 1, 'new'), (2, 1, 'new'); \
             INSERT INTO {b}.t VALUES (1, 1, 'old'), (2, 1, 'old'), (3, 1, 'old'); \
             INSERT INTO {b}.child VALUES (1, 0, 'hidden'), (3, 0, 'hidden')",
        );
        let harness = &server.harness;
        let extra = json!({"targetFilter": "active = 1"});
        let (source, target) = (server.source("t"), server.target("t"));
        let (result, reference) = harness.compare(&source, &target, &extra).await;
        assert_eq!(differences(result.counts), (0, 1, 0));
        assert_eq!(result.counts.duplicate_keys, 2);
        psql(&harness.script(&reference).await.sql);
        assert_eq!(
            server.setup("SELECT id, v FROM {b}.t ORDER BY id, v"),
            "1|hidden\n1|old\n2|new\n3|hidden\n3|old"
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn a_line_break_in_a_name_runs_nothing() {
    with_server(json!({}), |server| async move {
        const NAME: &str = "t\nDROP TABLE victim; --";
        for schema in ["{a}", "{b}"] {
            server.setup(&format!(
                "CREATE TABLE {schema}.\"{NAME}\" (id serial PRIMARY KEY, v text); \
                 CREATE TABLE {schema}.victim (id int)"
            ));
        }
        server.setup(&format!("INSERT INTO {{a}}.\"{NAME}\" VALUES (1, 'a')"));
        let harness = &server.harness;
        let (source, target) = (server.source(NAME), server.target(NAME));
        let (_, reference) = harness.compare(&source, &target, &json!({})).await;
        let script = harness.script(&reference).await;
        assert_eq!((script.inserts, script.left_out), (1, 0));
        server.setup(&format!("SET search_path = {{b}}; {}", script.sql));
        let (again, reference) = harness.compare(&source, &target, &json!({})).await;
        harness.assert_identical("a name of two lines", &again, &reference);
        assert_eq!(server.setup("SELECT count(*) FROM {b}.victim"), "0");
    })
    .await;
}

/// Deleting row 5 would take rows 6 and 7 along, which are rows to keep.
#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn deletes_that_reach_other_rows_are_named_or_left_out() {
    with_server(json!({}), |server| async move {
        for schema in ["{a}", "{b}"] {
            server.setup(&format!(
                "CREATE TABLE {schema}.categories (id int PRIMARY KEY, \
                 parent int REFERENCES {schema}.categories ON DELETE CASCADE); \
                 CREATE TABLE {schema}.customers (id int PRIMARY KEY); \
                 CREATE TABLE {schema}.orders (id int PRIMARY KEY, \
                 customer int REFERENCES {schema}.customers ON DELETE CASCADE)"
            ));
        }
        server.setup(
            "INSERT INTO {a}.categories VALUES (1, NULL), (6, 1), (7, 6); \
             INSERT INTO {b}.categories VALUES (1, NULL), (5, 1), (6, 5), (7, 6); \
             INSERT INTO {a}.customers VALUES (1); INSERT INTO {b}.customers VALUES (1), (2)",
        );
        let harness = &server.harness;
        let (source, target) = (server.source("categories"), server.target("categories"));
        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(differences(result.counts), (0, 1, 1));
        let warnings: Vec<_> = result.warnings.iter().map(|w| w.code).collect();
        assert_eq!(warnings, ["deletesLeftOut"]);
        let script = harness.script(&reference).await;
        assert_eq!((script.deletes, script.left_out), (0, 1));
        psql(&script.sql);
        assert_eq!(
            server.setup("SELECT id, parent FROM {b}.categories ORDER BY id"),
            "1|\n5|1\n6|1\n7|6"
        );

        let (source, target) = (server.source("customers"), server.target("customers"));
        let (result, _) = harness.compare(&source, &target, &json!({})).await;
        let warnings = result.warnings.iter();
        let warnings: Vec<_> = warnings.map(|w| (w.code, w.column.as_deref())).collect();
        assert_eq!(warnings, [("deletesReach", Some("orders"))]);
    })
    .await;
}

/// The script runs in a session with settings of its own, and a plain string
/// with a backslash means something else in this one.
#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn a_backslash_is_the_same_in_every_session() {
    with_server(json!({}), |server| async move {
        for schema in ["{a}", "{b}"] {
            server.setup(&format!(
                "CREATE TABLE {schema}.t (code text PRIMARY KEY, v text, b bytea, l text[])"
            ));
        }
        server.setup(
            r"INSERT INTO {a}.t VALUES ('a\n', 'C:\new\''s', '\x00ff', ARRAY['x\y', 'z']);
            INSERT INTO {a}.t VALUES ('b\', NULL, NULL, NULL);
            INSERT INTO {b}.t VALUES ('b\', 'x', NULL, NULL), ('c\t', NULL, NULL, NULL)",
        );
        let harness = &server.harness;
        let (source, target) = (server.source("t"), server.target("t"));
        let (_, reference) = harness.compare(&source, &target, &json!({})).await;
        let script = harness.script(&reference).await;
        assert_eq!(script.left_out, 0);
        psql(&format!(
            "SET standard_conforming_strings = off; {}",
            script.sql
        ));
        let (again, reference) = harness.compare(&source, &target, &json!({})).await;
        harness.assert_identical("the backslashes", &again, &reference);
    })
    .await;
}

/// Row 2 refers to the code of row 1 and is the same on both sides. A new
/// code for row 1 would change it.
#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn updates_that_reach_other_rows_are_named_or_left_out() {
    with_server(json!({}), |server| async move {
        for schema in ["{a}", "{b}"] {
            server.setup(&format!(
                "CREATE TABLE {schema}.t (id int PRIMARY KEY, code text UNIQUE, name text UNIQUE, \
                 parent text REFERENCES {schema}.t (code) ON UPDATE CASCADE)"
            ));
        }
        // Another schema refers to the target too.
        server.setup(
            "CREATE TABLE {a}.u (t_name text REFERENCES {b}.t (name) ON UPDATE CASCADE); \
             INSERT INTO {a}.t VALUES (1, 'x', 'one', NULL), (3, 'a', 'three', NULL), \
             (2, 'b', 'two', 'a'), (4, 'd', 'FOUR', NULL); \
             INSERT INTO {b}.t VALUES (1, 'a', 'one', NULL), (2, 'b', 'two', 'a'), \
             (4, 'd', 'four', NULL); INSERT INTO {a}.u VALUES ('four')",
        );
        let harness = &server.harness;
        let (source, target) = (server.source("t"), server.target("t"));
        let (result, reference) = harness.compare(&source, &target, &json!({})).await;
        assert_eq!(differences(result.counts), (1, 2, 0));
        let warnings = result.warnings.iter();
        let warnings: Vec<_> = warnings.map(|w| (w.code, w.column.clone())).collect();
        assert_eq!(
            warnings,
            [
                ("updatesLeftOut", Some("code".to_string())),
                ("updatesReach", Some(format!("{}.u", server.a)))
            ]
        );
        let script = harness.script(&reference).await;
        assert_eq!((script.updates, script.left_out), (1, 1), "{}", script.sql);
        server.setup("DROP TABLE {a}.u");
    })
    .await;
}
