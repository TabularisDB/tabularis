//! Opt-in coverage of "Export table to SQL" and "Import table from SQL"
//! (#709) against a real MySQL/MariaDB server: a table exported from one
//! database and imported into another comes back with the same values,
//! including binary columns past the read preview size, JSON, text with
//! quotes, backslashes and line breaks, a commented definition, and the
//! integer, decimal and floating-point extremes.
//!
//! Run against a disposable, TLS-enabled local MySQL/MariaDB server:
//! `cargo test --test mysql_table_transfer -- --ignored --nocapture`
//! Set TABULARIS_TEST_MYSQL=1 and TABULARIS_TEST_MYSQL_HOST, _PORT, _USER,
//! and _PASSWORD explicitly. The account must be able to create databases.
//! Each run creates two UUID-named databases and drops only those.

use futures::FutureExt;
use sqlx::mysql::{MySqlConnectOptions, MySqlSslMode};
use sqlx::{Connection, Executor, MySqlConnection, Row};
use std::net::IpAddr;
use std::panic::AssertUnwindSafe;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tabularis_lib::application::database_transfers::{
    cancel_job, dump_database, import_database, DumpCancellationState, DumpDestination,
    ImportSource, JobKind,
};
use tabularis_lib::application::table_transfers::{
    export_table, import_table, IfTableExists, TableExportDestination, TableExportOptions,
    TableImportOptions, TableImportSource,
};
use tabularis_lib::drivers::mysql;
use tabularis_lib::dump_commands::DumpOptions;
use tabularis_lib::export::ExportCancellationState;
use tabularis_lib::models::{
    ConnectionParams, ConnectionsFile, DatabaseSelection, SavedConnection,
};
use tabularis_lib::pool_manager::{close_pool, close_pool_with_id, get_mysql_pool};
use tabularis_lib::runtime::events::NoopRuntimeEvents;
use tabularis_lib::runtime::paths::FixedRuntimePaths;
use tabularis_lib::runtime::RuntimeContext;
use tabularis_lib::table_sql::TableSqlContent;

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

struct NoSecrets;

impl tabularis_lib::runtime::secrets::RuntimeSecrets for NoSecrets {
    fn get(&self, _account: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    fn set(&self, _account: &str, _value: &str) -> Result<(), String> {
        Ok(())
    }

    fn delete(&self, _account: &str) -> Result<(), String> {
        Ok(())
    }
}

/// A runtime whose only saved connection, `mysql`, is the test server.
fn runtime(dir: &Path, params: &ConnectionParams) -> RuntimeContext {
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(dir.to_path_buf(), dir.to_path_buf())),
        Arc::new(NoopRuntimeEvents),
        Arc::new(NoSecrets),
    );
    let connection = SavedConnection {
        managed_by: None,
        id: "mysql".to_string(),
        name: "mysql".to_string(),
        params: params.clone(),
        plugin_secret_keys: Vec::new(),
        group_id: None,
        sort_order: None,
        detect_json_in_text_columns: None,
        appearance: None,
        tag_ids: None,
        environment: None,
        managed: false,
    };
    tabularis_lib::persistence::save_connections_file(
        &runtime.paths.connections_file(),
        &ConnectionsFile {
            connections: vec![connection],
            ..Default::default()
        },
    )
    .expect("save the test connection");
    runtime
}

/// Every column as text, binary ones as hex, so the two tables compare exactly.
async fn rows(connection: &mut MySqlConnection, database: &str) -> Vec<Vec<Option<String>>> {
    let sql = format!(
        "SELECT CAST(id AS CHAR), note, CAST(price AS CHAR), CAST(paid AS CHAR), \
         CAST(at AS CHAR), CAST(meta AS CHAR), HEX(raw), CAST(raw IS NULL AS CHAR), kind, \
         CAST(f AS CHAR), v FROM {}.orders ORDER BY id",
        quoted(database)
    );
    text_rows(connection, &sql).await
}

/// The result of `sql`, every value as text.
async fn text_rows(connection: &mut MySqlConnection, sql: &str) -> Vec<Vec<Option<String>>> {
    connection
        .fetch_all(sqlx::raw_sql(sql))
        .await
        .expect("read the table back")
        .iter()
        .map(|row| {
            (0..row.len())
                .map(|index| row.try_get::<Option<String>, _>(index).unwrap())
                .collect()
        })
        .collect()
}

/// Exports `{source}.{table}` and imports it into `target`; the row counts.
async fn transfer(
    params: &ConnectionParams,
    table: &str,
    source: &str,
    target: &str,
) -> (u64, u64) {
    let (exported, imported, _) = transfer_file(params, table, source, target).await;
    (exported, imported)
}

/// [`transfer`], also returning the exported file.
async fn transfer_file(
    params: &ConnectionParams,
    table: &str,
    source: &str,
    target: &str,
) -> (u64, u64, String) {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path(), params);
    let path = temp.path().join(format!("{table}.sql"));
    let exported = export_table(
        &runtime,
        &ExportCancellationState::default(),
        None,
        "mysql".to_string(),
        TableExportOptions {
            table: table.to_string(),
            content: TableSqlContent::StructureAndData,
            schema: None,
            database: Some(source.to_string()),
        },
        TableExportDestination::ServerPath(path.clone()),
    )
    .await
    .expect("export");
    let file = std::fs::read_to_string(&path).expect("read the export");
    let imported = import_table(
        &runtime,
        &DumpCancellationState::default(),
        None,
        "mysql".to_string(),
        TableImportSource::ServerPath(path),
        TableImportOptions {
            if_exists: IfTableExists::Fail,
            schema: None,
            database: Some(target.to_string()),
        },
    )
    .await
    .expect("import");
    (exported.rows, imported.rows, file)
}

/// Integer limits (signed and unsigned), `DECIMAL` with more digits than a
/// double holds, and the double and float extremes come back unchanged.
async fn exercise_numeric_extremes(
    connection: &mut MySqlConnection,
    params: &ConnectionParams,
    source: &str,
    target: &str,
) {
    execute(
        connection,
        &format!(
            "CREATE TABLE {}.numbers (id int PRIMARY KEY, tiny tinyint, small smallint, \
             big bigint, ubig bigint unsigned, uint int unsigned, exact decimal(65,30), \
             d double, f float, b bit(64))",
            quoted(source)
        ),
    )
    .await;
    execute(
        connection,
        &format!(
            "INSERT INTO {}.numbers VALUES \
             (1, 127, 32767, 9223372036854775807, 18446744073709551615, 4294967295, \
              '12345678901234567890123456789012345.123456789012345678901234567890', \
              1.7976931348623157e308, 3.40282e38, b'1111111111111111111111111111111111111111111111111111111111111111'), \
             (2, -128, -32768, -9223372036854775808, 0, 0, \
              '-12345678901234567890123456789012345.123456789012345678901234567890', \
              -1.7976931348623157e308, -3.40282e38, b'0'), \
             (3, 0, 0, 9007199254740993, 9007199254740993, 1, \
              '0.000000000000000000000000000001', 2.2250738585072014e-308, 1.17549e-38, NULL), \
             (4, NULL, NULL, -9007199254740993, NULL, NULL, NULL, -0.0, -0.0, NULL), \
             (5, 1, 1, 0, 1, 1, 0.1, 0.30000000000000004, 0.1, b'101')",
            quoted(source)
        ),
    )
    .await;

    // The export dialog's estimate, from the table statistics.
    execute(
        connection,
        &format!("ANALYZE TABLE {}.numbers", quoted(source)),
    )
    .await;
    assert_eq!(
        mysql::get_approximate_row_count(params, "numbers", Some(source)).await,
        Ok(Some(5))
    );
    assert_eq!(
        mysql::get_approximate_row_count(params, "missing", Some(source)).await,
        Ok(None)
    );

    assert_eq!(transfer(params, "numbers", source, target).await, (5, 5));
    let compare = |database: &str| {
        format!(
            "SELECT CAST(id AS CHAR), CAST(tiny AS CHAR), CAST(small AS CHAR), \
             CAST(big AS CHAR), CAST(ubig AS CHAR), CAST(uint AS CHAR), \
             CAST(exact AS CHAR), CAST(d AS CHAR), CAST(f AS CHAR), HEX(b) \
             FROM {}.numbers ORDER BY id",
            quoted(database)
        )
    };
    let target_rows = text_rows(connection, &compare(target)).await;
    let source_rows = text_rows(connection, &compare(source)).await;
    assert_eq!(target_rows, source_rows);
    assert_eq!(
        source_rows[0][4].as_deref(),
        Some("18446744073709551615"),
        "the unsigned maximum is in the source"
    );

    // Rows come out in key order, not in the order of the key's text (a
    // DECIMAL key is read as text).
    execute(
        connection,
        &format!(
            "CREATE TABLE {}.keyed (id decimal(5,0) PRIMARY KEY, v int)",
            quoted(source)
        ),
    )
    .await;
    let values = (1..=12)
        .rev()
        .map(|id| format!("({id}, {id})"))
        .collect::<Vec<_>>()
        .join(", ");
    execute(
        connection,
        &format!("INSERT INTO {}.keyed VALUES {values}", quoted(source)),
    )
    .await;
    let (_, imported, file) = transfer_file(params, "keyed", source, target).await;
    assert_eq!(imported, 12);
    let keys = file
        .lines()
        .filter_map(|line| line.strip_prefix('('))
        .map(|line| {
            line.split(',')
                .next()
                .unwrap()
                .trim_matches('\'')
                .to_string()
        })
        .collect::<Vec<_>>();
    assert_eq!(keys, (1..=12).map(|id| id.to_string()).collect::<Vec<_>>());

    // Dates and times at their limits and with fractional seconds.
    execute(
        connection,
        &format!(
            "CREATE TABLE {}.moments (id int PRIMARY KEY, d date, dt datetime(6), \
             ts timestamp(6) NULL, t time(6), y year)",
            quoted(source)
        ),
    )
    .await;
    execute(
        connection,
        &format!(
            "INSERT INTO {}.moments VALUES \
             (1, '1000-01-01', '1000-01-01 00:00:00.000000', '1970-01-01 00:00:01.000001', \
              '-838:59:59.000000', 1901), \
             (2, '9999-12-31', '9999-12-31 23:59:59.999999', '2038-01-19 03:14:07.999999', \
              '838:59:59.000000', 2155), \
             (3, '2026-02-03', '2026-02-03 04:05:06.123456', NULL, '-00:00:00.500000', 0)",
            quoted(source)
        ),
    )
    .await;
    assert_eq!(transfer(params, "moments", source, target).await, (3, 3));
    let compare = |database: &str| {
        format!(
            "SELECT CAST(id AS CHAR), CAST(d AS CHAR), CAST(dt AS CHAR), CAST(ts AS CHAR), \
             CAST(t AS CHAR), CAST(y AS CHAR) FROM {}.moments ORDER BY id",
            quoted(database)
        )
    };
    assert_eq!(
        text_rows(connection, &compare(target)).await,
        text_rows(connection, &compare(source)).await
    );

    // Spatial values with their SRID.
    execute(
        connection,
        &format!(
            "CREATE TABLE {}.shapes (id int PRIMARY KEY, g geometry, p point)",
            quoted(source)
        ),
    )
    .await;
    execute(
        connection,
        &format!(
            "INSERT INTO {}.shapes VALUES \
             (1, ST_GeomFromText('POLYGON((0 0, 1 0, 1 1, 0 0))', 4326), ST_GeomFromText('POINT(1.5 -2.25)')), \
             (2, NULL, NULL)",
            quoted(source)
        ),
    )
    .await;
    assert_eq!(transfer(params, "shapes", source, target).await, (2, 2));
    let compare = |database: &str| {
        format!(
            "SELECT CAST(id AS CHAR), HEX(g), HEX(p) FROM {}.shapes ORDER BY id",
            quoted(database)
        )
    };
    assert_eq!(
        text_rows(connection, &compare(target)).await,
        text_rows(connection, &compare(source)).await
    );
}

async fn exercise_round_trip(
    connection: &mut MySqlConnection,
    params: &ConnectionParams,
    source: &str,
    target: &str,
) {
    execute(
        connection,
        &format!(
            "CREATE TABLE {}.orders (id int AUTO_INCREMENT PRIMARY KEY, note text, \
             price decimal(10,2), paid tinyint(1), at datetime, meta json, raw blob, \
             kind enum('a','b'), f double, -- the user's comment; kept by SHOW CREATE\n \
             v varchar(20) DEFAULT 'x;y') COMMENT='orders; it''s'",
            quoted(source)
        ),
    )
    .await;
    execute(
        connection,
        &format!(
            "INSERT INTO {}.orders (note, price, paid, at, meta, raw, kind, f, v) VALUES \
             ('it''s; a \\\\ back\\nslash \"q\"', 12.50, 1, '2026-01-02 03:04:05', \
              '{{\"k\": [1, \"x\"]}}', X'DEADBEEF00', 'b', 1.5, 'q'), \
             (NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL), \
             ('', 0, NULL, NULL, '\"text\"', UNHEX(REPEAT('AB', 20000)), 'a', -0.25, ''), \
             ('empty blob', NULL, NULL, NULL, NULL, X'', NULL, NULL, NULL), \
             ('caf\u{e9} \u{1f600} \u{4e2d}\u{6587}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '\u{1f600}')",
            quoted(source)
        ),
    )
    .await;

    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path(), params);
    let path = temp.path().join("orders.sql");
    let exported = export_table(
        &runtime,
        &ExportCancellationState::default(),
        None,
        "mysql".to_string(),
        TableExportOptions {
            table: "orders".to_string(),
            content: TableSqlContent::StructureAndData,
            schema: None,
            database: Some(source.to_string()),
        },
        TableExportDestination::ServerPath(path.clone()),
    )
    .await
    .expect("export");
    assert_eq!(exported.rows, 5);
    let imported = import_table(
        &runtime,
        &DumpCancellationState::default(),
        None,
        "mysql".to_string(),
        TableImportSource::ServerPath(path),
        TableImportOptions {
            if_exists: IfTableExists::Fail,
            schema: None,
            database: Some(target.to_string()),
        },
    )
    .await
    .expect("import");
    assert_eq!(imported.rows, 5);
    assert_eq!(
        rows(connection, target).await,
        rows(connection, source).await
    );
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn table_round_trips_into_another_database() {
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

    tabularis_lib::drivers::registry::register_driver(mysql::MysqlDriver::new()).await;
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let source = format!("tabularis_table_src_{suffix}");
    let target = format!("tabularis_table_dst_{suffix}");
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        database: DatabaseSelection::Single(source.clone()),
        ssl_mode: Some("required".into()),
        ..Default::default()
    };
    let mut created = Vec::new();
    // Catch assertion/DDL failures so cleanup still runs. No IF NOT EXISTS:
    // an unexpected collision must never grant ownership of another database.
    let outcome = AssertUnwindSafe(async {
        for database in [&source, &target] {
            execute(
                &mut connection,
                &format!("CREATE DATABASE {} CHARACTER SET utf8mb4", quoted(database)),
            )
            .await;
            created.push(database.clone());
        }
        exercise_round_trip(&mut connection, &params, &source, &target).await;
        exercise_numeric_extremes(&mut connection, &params, &source, &target).await;
    })
    .catch_unwind()
    .await;

    close_pool(&params).await;
    close_pool(&ConnectionParams {
        database: DatabaseSelection::Single(target.clone()),
        ..params.clone()
    })
    .await;
    let mut cleanup_errors = Vec::new();
    for database in &created {
        let sql = format!("DROP DATABASE {}", quoted(database));
        if let Err(error) = connection.execute(sqlx::raw_sql(&sql)).await {
            cleanup_errors.push(error);
        }
    }
    if let Err(panic) = outcome {
        for error in &cleanup_errors {
            eprintln!("fixture cleanup failed: {error}");
        }
        std::panic::resume_unwind(panic);
    }
    assert!(
        cleanup_errors.is_empty(),
        "fixture cleanup failed: {cleanup_errors:?}"
    );
}

/// Dumps `tables` of the source database into `path`.
async fn dump(runtime: &RuntimeContext, path: &Path, tables: &[&str]) {
    dump_database(
        runtime,
        &DumpCancellationState::default(),
        None,
        "mysql".to_string(),
        DumpDestination::ServerPath(path.to_path_buf()),
        DumpOptions {
            format: None,
            structure: true,
            data: true,
            tables: Some(tables.iter().map(|table| table.to_string()).collect()),
        },
        None,
        None,
    )
    .await
    .expect("dump");
}

/// "Run SQL File" with `path` on the `target` database.
async fn restore(runtime: &RuntimeContext, path: &Path, target: &str) -> Result<(), String> {
    import_database(
        runtime,
        &DumpCancellationState::default(),
        None,
        "mysql".to_string(),
        ImportSource::ServerPath(path.to_path_buf()),
        None,
        Some(target.to_string()),
        false,
    )
    .await
}

/// Routines and views from "Run SQL File" mean what they mean when the `mysql`
/// client loads the file: the app's `PIPES_AS_CONCAT` and `IGNORE_SPACE` do
/// not apply when they are created.
/// Expects a server whose global `sql_mode` has neither, as a default one does.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn sql_file_runs_in_the_server_sql_mode() {
    assert_eq!(required_env(""), "1", "set TABULARIS_TEST_MYSQL=1");
    let host = required_env("_HOST");
    let port: u16 = required_env("_PORT").parse().expect("valid MySQL port");
    let username = required_env("_USER");
    let password = required_env("_PASSWORD");
    let options = MySqlConnectOptions::new()
        .host(&host)
        .port(port)
        .username(&username)
        .password(&password)
        .ssl_mode(MySqlSslMode::Required);
    let mut connection = MySqlConnection::connect_with(&options)
        .await
        .expect("cannot connect to the explicitly configured TLS test server");

    tabularis_lib::drivers::registry::register_driver(mysql::MysqlDriver::new()).await;
    let target = format!("tabularis_sql_mode_{}", uuid::Uuid::new_v4().simple());
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        database: DatabaseSelection::Single(target.clone()),
        ssl_mode: Some("required".into()),
        ..Default::default()
    };
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path(), &params);
    let path = temp.path().join("routines.sql");
    std::fs::write(
        &path,
        "DELIMITER //\n\
         CREATE PROCEDURE p(IN n INT)\n\
         BEGIN\n\
         IF n = 1 || n = 2 THEN SELECT 'yes' AS r; ELSE SELECT 'no' AS r; END IF;\n\
         END//\n\
         DELIMITER ;\n\
         CREATE VIEW v AS SELECT 1 || 0 AS r;\n\
         CREATE TABLE count (id int);\n",
    )
    .unwrap();
    execute(
        &mut connection,
        &format!("CREATE DATABASE {}", quoted(&target)),
    )
    .await;

    let outcome = AssertUnwindSafe(async {
        restore(&runtime, &path, &target).await.expect("import");
        let database = quoted(&target);
        let called = text_rows(&mut connection, &format!("CALL {database}.p(1)")).await;
        assert_eq!(called, [[Some("yes".to_string())]]);
        let view = format!("SELECT CAST(r AS CHAR) FROM {database}.v");
        assert_eq!(
            text_rows(&mut connection, &view).await,
            [[Some("1".to_string())]]
        );
    })
    .catch_unwind()
    .await;

    close_pool(&ConnectionParams {
        connection_id: Some("mysql".into()),
        ..params.clone()
    })
    .await;
    execute(
        &mut connection,
        &format!("DROP DATABASE IF EXISTS {}", quoted(&target)),
    )
    .await;
    connection.close().await.expect("close fixture connection");
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

/// A database dump restores binary values, wide decimals and spatial values
/// byte for byte, and writes rows too large for one statement in several.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn database_dump_restores_binary_values_exactly() {
    assert_eq!(required_env(""), "1", "set TABULARIS_TEST_MYSQL=1");
    let host = required_env("_HOST");
    let port: u16 = required_env("_PORT").parse().expect("valid MySQL port");
    let username = required_env("_USER");
    let password = required_env("_PASSWORD");
    let options = MySqlConnectOptions::new()
        .host(&host)
        .port(port)
        .username(&username)
        .password(&password)
        .ssl_mode(MySqlSslMode::Required);
    let mut connection = MySqlConnection::connect_with(&options)
        .await
        .expect("cannot connect to the explicitly configured TLS test server");

    tabularis_lib::drivers::registry::register_driver(mysql::MysqlDriver::new()).await;
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let source = format!("tabularis_dump_src_{suffix}");
    let target = format!("tabularis_dump_dst_{suffix}");
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        database: DatabaseSelection::Single(source.clone()),
        ssl_mode: Some("required".into()),
        ..Default::default()
    };
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path(), &params);

    let outcome = AssertUnwindSafe(async {
        for database in [&source, &target] {
            execute(
                &mut connection,
                &format!("CREATE DATABASE {} CHARACTER SET utf8mb4", quoted(database)),
            )
            .await;
        }
        let src = quoted(&source);
        execute(
            &mut connection,
            &format!(
                "CREATE TABLE {src}.files (id binary(16) PRIMARY KEY, small blob, \
                 large mediumblob, short varbinary(8), few bit(3), many bit(64), \
                 fraction decimal(38,20), wide decimal(40,0), place point, meta json, \
                 span time, note varchar(40))"
            ),
        )
        .await;
        execute(
            &mut connection,
            &format!(
                "INSERT INTO {src}.files VALUES \
                 (X'F47AC10B58CC4372A5670E02B2C3D479', X'00FF10FE', REPEAT(X'AB', 20000), \
                  X'0001', b'101', \
                  b'1111111111111111111111111111111111111111111111111111111111111111', \
                  123456789012345678.12345678901234567890, \
                  1234567890123456789012345678901234567890, \
                  ST_GeomFromText('POINT(1 2)'), '{{\"a\": [1, \"x\"]}}', '-838:59:59', \
                  'it''s plain'), \
                 (X'00000000000000000000000000000001', '', '', '', b'0', b'0', 0, 0, NULL, \
                  NULL, NULL, ''), \
                 (X'00000000000000000000000000000002', NULL, NULL, NULL, NULL, NULL, NULL, \
                  NULL, NULL, NULL, NULL, NULL)"
            ),
        )
        .await;
        // 40 MiB of values: far more than one statement may hold.
        execute(
            &mut connection,
            &format!("CREATE TABLE {src}.bulk (id int PRIMARY KEY, data mediumblob)"),
        )
        .await;
        for id in 0..40 {
            execute(
                &mut connection,
                &format!("INSERT INTO {src}.bulk VALUES ({id}, REPEAT(X'CD', 1048576))"),
            )
            .await;
        }

        let path = temp.path().join("dump.sql");
        dump(&runtime, &path, &["files", "bulk"]).await;
        restore(&runtime, &path, &target).await.expect("restore");

        for read in [
            "SELECT HEX(id), HEX(small), CONCAT(LENGTH(large), ' ', MD5(large)), HEX(short), \
             HEX(few), HEX(many), CAST(fraction AS CHAR), CAST(wide AS CHAR), HEX(place), \
             CAST(meta AS CHAR), CAST(span AS CHAR), note FROM {db}.files ORDER BY id",
            "SELECT CAST(id AS CHAR), CONCAT(LENGTH(data), ' ', MD5(data)) FROM {db}.bulk \
             ORDER BY id",
        ] {
            let original =
                text_rows(&mut connection, &read.replace("{db}", &quoted(&source))).await;
            let restored =
                text_rows(&mut connection, &read.replace("{db}", &quoted(&target))).await;
            assert_eq!(restored, original);
        }

        // A zero date is written as it is, not turned into NULL.
        execute(&mut connection, "SET SESSION sql_mode = ''").await;
        execute(
            &mut connection,
            &format!("CREATE TABLE {src}.dates (d date)"),
        )
        .await;
        execute(
            &mut connection,
            &format!("INSERT INTO {src}.dates VALUES ('0000-00-00')"),
        )
        .await;
        let path = temp.path().join("dates.sql");
        dump(&runtime, &path, &["dates"]).await;
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("('0000-00-00')"));
        // MySQL's default mode rejects zero dates; MariaDB's takes them.
        if let Err(error) = restore(&runtime, &path, &target).await {
            assert!(error.contains("Incorrect date value"), "{error}");
        }
    })
    .catch_unwind()
    .await;

    for database in [&source, &target] {
        close_pool(&ConnectionParams {
            database: DatabaseSelection::Single(database.clone()),
            connection_id: Some("mysql".into()),
            ..params.clone()
        })
        .await;
        execute(
            &mut connection,
            &format!("DROP DATABASE IF EXISTS {}", quoted(database)),
        )
        .await;
    }
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

/// A row with 0 in its AUTO_INCREMENT column keeps it, also between rows that
/// are already in the file, and later tables run in the mode from before.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn database_dump_keeps_an_auto_increment_id_of_zero() {
    assert_eq!(required_env(""), "1", "set TABULARIS_TEST_MYSQL=1");
    let host = required_env("_HOST");
    let port: u16 = required_env("_PORT").parse().expect("valid MySQL port");
    let username = required_env("_USER");
    let password = required_env("_PASSWORD");
    let options = MySqlConnectOptions::new()
        .host(&host)
        .port(port)
        .username(&username)
        .password(&password)
        .ssl_mode(MySqlSslMode::Required);
    let mut connection = MySqlConnection::connect_with(&options)
        .await
        .expect("cannot connect to the explicitly configured TLS test server");

    tabularis_lib::drivers::registry::register_driver(mysql::MysqlDriver::new()).await;
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let source = format!("tabularis_zero_src_{suffix}");
    let target = format!("tabularis_zero_dst_{suffix}");
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        database: DatabaseSelection::Single(source.clone()),
        ssl_mode: Some("required".into()),
        ..Default::default()
    };
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path(), &params);

    let outcome = AssertUnwindSafe(async {
        for database in [&source, &target] {
            execute(
                &mut connection,
                &format!("CREATE DATABASE {} CHARACTER SET utf8mb4", quoted(database)),
            )
            .await;
        }
        let src = quoted(&source);
        execute(
            &mut connection,
            "SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_AUTO_VALUE_ON_ZERO')",
        )
        .await;
        for sql in [
            format!("CREATE TABLE {src}.users (id int AUTO_INCREMENT PRIMARY KEY, name text)"),
            format!("INSERT INTO {src}.users VALUES (-1, 'system'), (0, 'guest'), (1, 'ann')"),
            format!("CREATE TABLE {src}.wide (n int, id bigint unsigned AUTO_INCREMENT UNIQUE)"),
            format!("INSERT INTO {src}.wide VALUES (5, 0), (0, 7)"),
            format!("CREATE TABLE {src}.zlast (id int AUTO_INCREMENT PRIMARY KEY, n int)"),
            format!("INSERT INTO {src}.zlast VALUES (3, 0)"),
        ] {
            execute(&mut connection, &sql).await;
        }

        let path = temp.path().join("dump.sql");
        dump(&runtime, &path, &["users", "wide", "zlast"]).await;
        let file = std::fs::read_to_string(&path).unwrap();
        let (_, last) = file
            .split_once("-- Data for table `zlast`")
            .expect("the last table is in the dump");
        assert!(!last.contains("sql_mode"), "only written when needed");
        restore(&runtime, &path, &target).await.expect("restore");

        for read in [
            "SELECT CAST(id AS CHAR), name FROM {db}.users ORDER BY id",
            "SELECT CAST(id AS CHAR), CAST(n AS CHAR) FROM {db}.wide ORDER BY id",
            "SELECT CAST(id AS CHAR), CAST(n AS CHAR) FROM {db}.zlast ORDER BY id",
        ] {
            let original =
                text_rows(&mut connection, &read.replace("{db}", &quoted(&source))).await;
            let restored =
                text_rows(&mut connection, &read.replace("{db}", &quoted(&target))).await;
            assert_eq!(restored, original);
        }
        // The mode from before is back after the rows.
        assert_eq!(
            file.matches("NO_AUTO_VALUE_ON_ZERO").count(),
            file.matches("SET SESSION sql_mode = @tabularis_zero_sql_mode;")
                .count()
        );
    })
    .catch_unwind()
    .await;

    for database in [&source, &target] {
        close_pool(&ConnectionParams {
            database: DatabaseSelection::Single(database.clone()),
            connection_id: Some("mysql".into()),
            ..params.clone()
        })
        .await;
        execute(
            &mut connection,
            &format!("DROP DATABASE IF EXISTS {}", quoted(database)),
        )
        .await;
    }
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

/// What mysqldump writes for a table, its trigger and a procedure, cut to the
/// statements that matter here. MySQL can't prepare LOCK TABLES, UNLOCK TABLES,
/// CREATE TRIGGER or the routine statements.
const MYSQLDUMP_FILE: &str = r"-- MySQL dump 10.13  Distrib 8.4.8, for Win64 (x86_64)

/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;

DROP TABLE IF EXISTS `products`;
CREATE TABLE `products` (
  `id` int NOT NULL,
  `stock` int NOT NULL,
  `previous` int DEFAULT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB;

LOCK TABLES `products` WRITE;
/*!40000 ALTER TABLE `products` DISABLE KEYS */;
INSERT INTO `products` VALUES (1,5,NULL),(2,7,NULL);
/*!40000 ALTER TABLE `products` ENABLE KEYS */;
UNLOCK TABLES;
DELIMITER ;;
/*!50003 CREATE*/ /*!50003 TRIGGER `products_stock` BEFORE UPDATE ON `products` FOR EACH ROW BEGIN
  -- keep the last value; it's shown in the shop
  IF NEW.stock <> OLD.stock THEN
    SET NEW.previous = OLD.stock;
  END IF;
END */;;
DELIMITER ;

/*!50003 DROP PROCEDURE IF EXISTS `restock` */;
DELIMITER ;;
CREATE PROCEDURE `restock`(IN pid INT, IN n INT)
BEGIN
  -- called by the shop
  UPDATE products SET stock = stock + n WHERE id = pid;
END ;;
DELIMITER ;
/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;

-- Dump completed
";

/// "Run SQL File" restores a mysqldump file with its trigger and procedure.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn mysqldump_file_restores_triggers_and_routines() {
    assert_eq!(required_env(""), "1", "set TABULARIS_TEST_MYSQL=1");
    let host = required_env("_HOST");
    let port: u16 = required_env("_PORT").parse().expect("valid MySQL port");
    let username = required_env("_USER");
    let password = required_env("_PASSWORD");
    let options = MySqlConnectOptions::new()
        .host(&host)
        .port(port)
        .username(&username)
        .password(&password)
        .ssl_mode(MySqlSslMode::Required);
    let mut connection = MySqlConnection::connect_with(&options)
        .await
        .expect("cannot connect to the explicitly configured TLS test server");

    tabularis_lib::drivers::registry::register_driver(mysql::MysqlDriver::new()).await;
    let target = format!("tabularis_mysqldump_{}", uuid::Uuid::new_v4().simple());
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        database: DatabaseSelection::Single(target.clone()),
        ssl_mode: Some("required".into()),
        ..Default::default()
    };
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path(), &params);
    let path = temp.path().join("mysqldump.sql");
    std::fs::write(&path, MYSQLDUMP_FILE).unwrap();
    execute(
        &mut connection,
        &format!("CREATE DATABASE {}", quoted(&target)),
    )
    .await;

    let outcome = AssertUnwindSafe(async {
        restore(&runtime, &path, &target).await.expect("import");
        let database = quoted(&target);
        execute(&mut connection, &format!("CALL {database}.restock(1, 3)")).await;
        let products = text_rows(
            &mut connection,
            &format!(
                "SELECT CAST(id AS CHAR), CAST(stock AS CHAR), CAST(previous AS CHAR) \
                 FROM {database}.products ORDER BY id"
            ),
        )
        .await;
        let text = |value: &str| Some(value.to_string());
        assert_eq!(
            products,
            [
                vec![text("1"), text("8"), text("5")],
                vec![text("2"), text("7"), None],
            ]
        );
        let body = text_rows(
            &mut connection,
            &format!(
                "SELECT CAST(ROUTINE_DEFINITION AS CHAR) FROM information_schema.ROUTINES \
                 WHERE ROUTINE_SCHEMA = '{target}'"
            ),
        )
        .await[0][0]
            .clone()
            .unwrap();
        assert!(body.contains("-- called by the shop"), "{body}");

        // An import that fails inside LOCK TABLES leaves no table locked.
        let failing = temp.path().join("failing.sql");
        std::fs::write(
            &failing,
            "LOCK TABLES `products` WRITE;\nINSERT INTO `products` VALUES (1,1,NULL);\nUNLOCK TABLES;\n",
        )
        .unwrap();
        let error = restore(&runtime, &failing, &target).await.unwrap_err();
        assert!(error.contains("Duplicate entry"), "{error}");
        execute(&mut connection, "SET lock_wait_timeout = 5").await;
        let count = format!("SELECT CAST(COUNT(*) AS CHAR) FROM {database}.products");
        assert_eq!(text_rows(&mut connection, &count).await, [[text("2")]]);
    })
    .catch_unwind()
    .await;

    close_pool(&ConnectionParams {
        connection_id: Some("mysql".into()),
        ..params.clone()
    })
    .await;
    execute(
        &mut connection,
        &format!("DROP DATABASE IF EXISTS {}", quoted(&target)),
    )
    .await;
    connection.close().await.expect("close fixture connection");
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

/// Two triggers of one event that fire against their alphabetical order, the
/// first created in another `sql_mode`.
const TRIGGER_FIXTURE: [&str; 8] = [
    "CREATE TABLE orders (id INT PRIMARY KEY, note VARCHAR(50))",
    "INSERT INTO orders VALUES (1, 'a')",
    "SET sql_mode = 'ANSI_QUOTES,PIPES_AS_CONCAT'",
    "CREATE TRIGGER z_first BEFORE INSERT ON orders FOR EACH ROW \
     BEGIN SET NEW.note = NEW.\"note\" || ' first;;'; END",
    "SET sql_mode = DEFAULT",
    // A case-sensitive collation: a restore that ran under the session default
    // (a case-insensitive collation) would change how this body's literals
    // compare, so the dump has to keep `collation_connection`.
    "SET collation_connection = 'utf8mb4_bin'",
    "CREATE TRIGGER a_second BEFORE INSERT ON orders FOR EACH ROW BEGIN\n\
     -- after z_first\n\n  SET NEW.note = CONCAT(NEW.note, ' second');\nEND",
    "SET collation_connection = DEFAULT",
];

/// A dump holds the triggers of its tables, so restoring it over the source
/// does not remove them. They come back in the order they fire in and with the
/// `sql_mode` they were created with, and the restored rows do not fire them.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn database_dump_restores_triggers() {
    assert_eq!(required_env(""), "1", "set TABULARIS_TEST_MYSQL=1");
    let host = required_env("_HOST");
    let port: u16 = required_env("_PORT").parse().expect("valid MySQL port");
    let username = required_env("_USER");
    let password = required_env("_PASSWORD");
    let options = MySqlConnectOptions::new()
        .host(&host)
        .port(port)
        .username(&username)
        .password(&password)
        .ssl_mode(MySqlSslMode::Required);
    let mut connection = MySqlConnection::connect_with(&options)
        .await
        .expect("cannot connect to the explicitly configured TLS test server");

    tabularis_lib::drivers::registry::register_driver(mysql::MysqlDriver::new()).await;
    let source = format!("tabularis_triggers_{}", uuid::Uuid::new_v4().simple());
    let target = format!("{source}_copy");
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        database: DatabaseSelection::Single(source.clone()),
        ssl_mode: Some("required".into()),
        ..Default::default()
    };
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path(), &params);
    let path = temp.path().join("dump.sql");
    for database in [&source, &target] {
        let sql = format!("CREATE DATABASE {}", quoted(database));
        execute(&mut connection, &sql).await;
    }

    let outcome = AssertUnwindSafe(async {
        execute(&mut connection, &format!("USE {}", quoted(&source))).await;
        for sql in TRIGGER_FIXTURE {
            execute(&mut connection, sql).await;
        }
        let triggers = |database: &str| {
            format!(
                "SELECT TRIGGER_NAME, CAST(ACTION_STATEMENT AS CHAR), \
                 CAST(REPLACE(SQL_MODE, 'NO_AUTO_CREATE_USER,', '') AS CHAR), \
                 COLLATION_CONNECTION \
                 FROM information_schema.TRIGGERS \
                 WHERE TRIGGER_SCHEMA = '{database}' ORDER BY ACTION_ORDER"
            )
        };
        let expected = text_rows(&mut connection, &triggers(&source)).await;
        assert_eq!(expected.len(), 2);
        // The fixture created `a_second` under a case-sensitive collation.
        assert_eq!(expected[1][3].as_deref(), Some("utf8mb4_bin"));

        dump(&runtime, &path, &["orders"]).await;
        for database in [&source, &target] {
            restore(&runtime, &path, database).await.expect("import");
            assert_eq!(
                text_rows(&mut connection, &triggers(database)).await,
                expected
            );
            let orders = format!("{}.orders", quoted(database));
            let insert = format!("INSERT INTO {orders} VALUES (2, 'b')");
            execute(&mut connection, &insert).await;
            let notes = format!("SELECT note FROM {orders} ORDER BY id");
            assert_eq!(
                text_rows(&mut connection, &notes).await,
                [
                    [Some("a".to_string())],
                    [Some("b first;; second".to_string())]
                ]
            );
        }

        // With `lower_case_table_names` not 0 the server resolves a differently
        // cased table name, so a dump that requests `ORDERS` must still carry
        // the triggers of `orders`.
        let lower_case_names: i64 = text_rows(
            &mut connection,
            "SELECT CAST(@@lower_case_table_names AS CHAR)",
        )
        .await[0][0]
            .as_deref()
            .unwrap_or("0")
            .parse()
            .unwrap_or(0);
        if lower_case_names != 0 {
            let upper = temp.path().join("upper.sql");
            dump(&runtime, &upper, &["ORDERS"]).await;
            restore(&runtime, &upper, &target)
                .await
                .expect("import of a dump requested by a differently cased name");
            assert_eq!(
                text_rows(&mut connection, &triggers(&target)).await,
                expected
            );
        }
    })
    .catch_unwind()
    .await;

    for database in [&source, &target] {
        close_pool(&ConnectionParams {
            connection_id: Some("mysql".into()),
            database: DatabaseSelection::Single(database.clone()),
            ..params.clone()
        })
        .await;
        let sql = format!("DROP DATABASE IF EXISTS {}", quoted(database));
        execute(&mut connection, &sql).await;
    }
    connection.close().await.expect("close fixture connection");
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

/// Zero dates, as values and as a default.
const ZERO_DATE_FIXTURE: [&str; 3] = [
    "SET sql_mode = 'ALLOW_INVALID_DATES'",
    "CREATE TABLE posts (id INT PRIMARY KEY, title VARCHAR(50), \
     published DATETIME NOT NULL DEFAULT '0000-00-00 00:00:00', day DATE)",
    "INSERT INTO posts (id, title, day) VALUES \
     (1, 'first', '0000-00-00'), (2, 'it''s', '2024-00-00'), (3, NULL, NULL)",
];

/// A dump restores under a `sql_mode` that refuses zero dates, as MySQL's
/// default does. The rest of the mode stays: an invalid date the server allows
/// is kept, a value that does not fit is refused, and a script that is not a
/// dump runs in the mode it always did.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn database_dump_restores_zero_dates() {
    assert_eq!(required_env(""), "1", "set TABULARIS_TEST_MYSQL=1");
    let host = required_env("_HOST");
    let port: u16 = required_env("_PORT").parse().expect("valid MySQL port");
    let username = required_env("_USER");
    let password = required_env("_PASSWORD");
    let options = MySqlConnectOptions::new()
        .host(&host)
        .port(port)
        .username(&username)
        .password(&password)
        .ssl_mode(MySqlSslMode::Required);

    tabularis_lib::drivers::registry::register_driver(mysql::MysqlDriver::new()).await;
    for own_mode in [
        None,
        Some("TRADITIONAL"),
        Some("TRADITIONAL,ANSI_QUOTES"),
        Some("STRICT_TRANS_TABLES,NO_ZERO_DATE,NO_ZERO_IN_DATE,ALLOW_INVALID_DATES"),
    ] {
        let mut connection = MySqlConnection::connect_with(&options)
            .await
            .expect("cannot connect to the explicitly configured TLS test server");
        let source = format!("tabularis_zero_date_{}", uuid::Uuid::new_v4().simple());
        let target = format!("{source}_copy");
        let params = ConnectionParams {
            driver: "mysql".into(),
            host: Some(host.clone()),
            port: Some(port),
            username: Some(username.clone()),
            password: Some(password.clone()),
            database: DatabaseSelection::Single(source.clone()),
            ssl_mode: Some("required".into()),
            startup_script: own_mode.map(|mode| format!("SET SESSION sql_mode = '{mode}'")),
            ..Default::default()
        };
        let temp = tempfile::tempdir().unwrap();
        let runtime = runtime(temp.path(), &params);
        let path = temp.path().join("dump.sql");
        for database in [&source, &target] {
            let sql = format!("CREATE DATABASE {}", quoted(database));
            execute(&mut connection, &sql).await;
        }

        let outcome = AssertUnwindSafe(async {
            execute(&mut connection, &format!("USE {}", quoted(&source))).await;
            for sql in ZERO_DATE_FIXTURE {
                execute(&mut connection, sql).await;
            }
            if own_mode.is_some_and(|mode| mode.contains("ALLOW_INVALID_DATES")) {
                let sql = "INSERT INTO posts (id, day) VALUES (4, '2024-02-31')";
                execute(&mut connection, sql).await;
            }
            // The triggers of a dump switch modes as well.
            if own_mode.is_none() {
                let sql = "CREATE TRIGGER stamp BEFORE INSERT ON posts FOR EACH ROW \
                           SET NEW.title = TRIM(NEW.title)";
                execute(&mut connection, sql).await;
            }
            let contents = |database: &str| {
                let database = quoted(database);
                [
                    format!(
                        "SELECT CAST(id AS CHAR), title, CAST(published AS CHAR), \
                         CAST(day AS CHAR) FROM {database}.posts ORDER BY id"
                    ),
                    format!("SHOW CREATE TABLE {database}.posts"),
                ]
            };
            let mut expected = Vec::new();
            for sql in contents(&source) {
                expected.push(text_rows(&mut connection, &sql).await);
            }
            assert_eq!(expected[0][0][2].as_deref(), Some("0000-00-00 00:00:00"));

            dump(&runtime, &path, &["posts"]).await;
            for database in [&source, &target] {
                restore(&runtime, &path, database).await.expect("import");
                for (sql, expected) in contents(database).iter().zip(&expected) {
                    assert_eq!(&text_rows(&mut connection, sql).await, expected, "{sql}");
                }
            }

            // What a server's default refuses depends on the server.
            if own_mode.is_none() {
                return;
            }

            // The same rows into a column that is too short for them.
            let sql = format!(
                "ALTER TABLE {}.posts MODIFY title VARCHAR(2)",
                quoted(&target)
            );
            execute(
                &mut connection,
                &format!("DELETE FROM {}.posts", quoted(&target)),
            )
            .await;
            execute(&mut connection, &sql).await;
            let rows = std::fs::read_to_string(&path)
                .unwrap()
                .lines()
                .filter(|line| {
                    ["-- Tabularis Dump", "-- Database: ", "-- Date: ", "INSERT"]
                        .iter()
                        .any(|start| line.starts_with(start))
                })
                .collect::<Vec<_>>()
                .join("\n");
            let data_only = temp.path().join("data.sql");
            std::fs::write(&data_only, rows + "\n").unwrap();
            let error = restore(&runtime, &data_only, &target).await.unwrap_err();
            assert!(error.contains("1406"), "{error}");

            // Any other script keeps the mode it ran in, also when its first
            // comment reads like a dump's. A dump is one with Windows line
            // endings or compressed, too.
            let sql = "DROP TABLE IF EXISTS days;\n\
                       CREATE TABLE days (day DATE NOT NULL DEFAULT '0000-00-00');\n";
            let header = "-- Tabularis Dump\n-- Database: shop\n-- Date: 2026-12-01\n\n";
            let windows = header.replace('\n', "\r\n");
            for (header, gzip, is_dump) in [
                ("", false, false),
                ("-- Tabularis Dump of last year\n", false, false),
                ("-- Tabularis Dump\n-- Database: shop\n", false, false),
                (header, false, true),
                (windows.as_str(), false, true),
                (header, true, true),
            ] {
                let script = temp
                    .path()
                    .join(if gzip { "script.sql.gz" } else { "script.sql" });
                let contents = format!("{header}{sql}").into_bytes();
                let contents = if gzip {
                    let mut encoder =
                        flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
                    std::io::Write::write_all(&mut encoder, &contents).unwrap();
                    encoder.finish().unwrap()
                } else {
                    contents
                };
                std::fs::write(&script, contents).unwrap();
                let restored = restore(&runtime, &script, &target).await;
                match (is_dump, &restored) {
                    (true, Ok(())) => {}
                    (false, Err(error)) if error.contains("1067") => {}
                    _ => panic!("{header:?} gzip: {gzip}: {restored:?}"),
                }
            }
        })
        .catch_unwind()
        .await;

        for database in [&source, &target] {
            close_pool(&ConnectionParams {
                connection_id: Some("mysql".into()),
                database: DatabaseSelection::Single(database.clone()),
                ..params.clone()
            })
            .await;
            let sql = format!("DROP DATABASE IF EXISTS {}", quoted(database));
            execute(&mut connection, &sql).await;
        }
        connection.close().await.expect("close fixture connection");
        if let Err(panic) = outcome {
            eprintln!("own sql_mode: {own_mode:?}");
            std::panic::resume_unwind(panic);
        }
    }
}

/// A trigger created with the database in its name (`CREATE TRIGGER src.trg ...
/// ON src.tbl`) restores into the database that receives the dump, not the
/// source. MySQL 5.7 and MariaDB keep that qualifier in `SHOW CREATE TRIGGER`,
/// so without the header rewrite the restore targets the source and the target
/// database ends up without the trigger (or the restore fails outright).
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn database_dump_restores_a_schema_qualified_trigger_into_another_database() {
    assert_eq!(required_env(""), "1", "set TABULARIS_TEST_MYSQL=1");
    let host = required_env("_HOST");
    let port: u16 = required_env("_PORT").parse().expect("valid MySQL port");
    let username = required_env("_USER");
    let password = required_env("_PASSWORD");
    let options = MySqlConnectOptions::new()
        .host(&host)
        .port(port)
        .username(&username)
        .password(&password)
        .ssl_mode(MySqlSslMode::Required);
    let mut connection = MySqlConnection::connect_with(&options)
        .await
        .expect("cannot connect to the explicitly configured TLS test server");

    tabularis_lib::drivers::registry::register_driver(mysql::MysqlDriver::new()).await;
    let source = format!("tabularis_qualified_{}", uuid::Uuid::new_v4().simple());
    let target = format!("{source}_copy");
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        database: DatabaseSelection::Single(source.clone()),
        ssl_mode: Some("required".into()),
        ..Default::default()
    };
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path(), &params);
    let path = temp.path().join("dump.sql");
    for database in [&source, &target] {
        let sql = format!("CREATE DATABASE {}", quoted(database));
        execute(&mut connection, &sql).await;
    }

    let outcome = AssertUnwindSafe(async {
        let src = quoted(&source);
        execute(&mut connection, &format!("USE {src}")).await;
        execute(&mut connection, "CREATE TABLE orders (id INT PRIMARY KEY)").await;
        execute(&mut connection, "INSERT INTO orders VALUES (1)").await;
        // Created with the database spelled into the name, as MySQL Workbench
        // writes it. On 5.7 and MariaDB `SHOW CREATE TRIGGER` keeps it.
        execute(
            &mut connection,
            &format!(
                "CREATE TRIGGER {src}.audit AFTER INSERT ON {src}.orders \
                 FOR EACH ROW SET @tabularis_test = 1"
            ),
        )
        .await;

        dump(&runtime, &path, &["orders"]).await;
        restore(&runtime, &path, &target)
            .await
            .expect("restore of a schema-qualified trigger into another database");

        let present = format!(
            "SELECT CAST(COUNT(*) AS CHAR) FROM information_schema.TRIGGERS \
             WHERE TRIGGER_SCHEMA = '{target}' AND TRIGGER_NAME = 'audit' \
             AND EVENT_OBJECT_TABLE = 'orders'"
        );
        assert_eq!(
            text_rows(&mut connection, &present).await,
            [[Some("1".to_string())]],
            "the trigger should belong to the target database"
        );
        // The source still has its own trigger, untouched.
        let source_still = format!(
            "SELECT CAST(COUNT(*) AS CHAR) FROM information_schema.TRIGGERS \
             WHERE TRIGGER_SCHEMA = '{source}' AND TRIGGER_NAME = 'audit'"
        );
        assert_eq!(
            text_rows(&mut connection, &source_still).await,
            [[Some("1".to_string())]]
        );
    })
    .catch_unwind()
    .await;

    for database in [&source, &target] {
        close_pool(&ConnectionParams {
            connection_id: Some("mysql".into()),
            database: DatabaseSelection::Single(database.clone()),
            ..params.clone()
        })
        .await;
        let sql = format!("DROP DATABASE IF EXISTS {}", quoted(database));
        execute(&mut connection, &sql).await;
    }
    connection.close().await.expect("close fixture connection");
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

/// A value whose `HEX()` is longer than `max_allowed_packet` is never written
/// as NULL: MySQL still returns it, and the dump fails where MariaDB does not.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn database_dump_never_writes_a_large_value_as_null() {
    assert_eq!(required_env(""), "1", "set TABULARIS_TEST_MYSQL=1");
    let host = required_env("_HOST");
    let port: u16 = required_env("_PORT").parse().expect("valid MySQL port");
    let username = required_env("_USER");
    let password = required_env("_PASSWORD");
    let options = MySqlConnectOptions::new()
        .host(&host)
        .port(port)
        .username(&username)
        .password(&password)
        .ssl_mode(MySqlSslMode::Required);
    let mut connection = MySqlConnection::connect_with(&options)
        .await
        .expect("cannot connect to the explicitly configured TLS test server");

    tabularis_lib::drivers::registry::register_driver(mysql::MysqlDriver::new()).await;
    let source = format!("tabularis_big_{}", uuid::Uuid::new_v4().simple());
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        database: DatabaseSelection::Single(source.clone()),
        ssl_mode: Some("required".into()),
        ..Default::default()
    };
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path(), &params);
    let limit = text_rows(
        &mut connection,
        "SELECT CAST(@@global.max_allowed_packet AS CHAR)",
    )
    .await[0][0]
        .clone()
        .unwrap();

    let version = text_rows(&mut connection, "SELECT VERSION()").await[0][0]
        .clone()
        .unwrap();
    let mariadb = version.contains("MariaDB");

    let outcome = AssertUnwindSafe(async {
        execute(
            &mut connection,
            &format!("CREATE DATABASE {}", quoted(&source)),
        )
        .await;
        // New connections, the dump's among them, get the small limit.
        execute(&mut connection, "SET GLOBAL max_allowed_packet = 4194304").await;
        let table = format!("{}.big", quoted(&source));
        execute(
            &mut connection,
            &format!("CREATE TABLE {table} (v mediumblob)"),
        )
        .await;
        execute(
            &mut connection,
            &format!("INSERT INTO {table} VALUES (REPEAT(X'AB', 3000000))"),
        )
        .await;

        let path = temp.path().join("big.sql");
        let result = dump_database(
            &runtime,
            &DumpCancellationState::default(),
            None,
            "mysql".to_string(),
            DumpDestination::ServerPath(path.clone()),
            DumpOptions {
                format: None,
                structure: true,
                data: true,
                tables: None,
            },
            None,
            None,
        )
        .await;
        match result {
            Ok(_) => {
                assert!(!mariadb, "MariaDB returns NULL for this HEX()");
                let file = std::fs::read_to_string(&path).expect("read the dump");
                assert!(
                    file.contains(&"AB".repeat(3_000_000)),
                    "the whole value is in the dump"
                );
            }
            Err(error) => {
                assert!(mariadb, "{error}");
                assert!(error.contains("max_allowed_packet"), "{error}");
                assert!(!path.exists(), "no partial dump is left");
            }
        }
    })
    .catch_unwind()
    .await;

    execute(
        &mut connection,
        &format!("SET GLOBAL max_allowed_packet = {limit}"),
    )
    .await;
    close_pool(&ConnectionParams {
        connection_id: Some("mysql".into()),
        ..params.clone()
    })
    .await;
    execute(
        &mut connection,
        &format!("DROP DATABASE IF EXISTS {}", quoted(&source)),
    )
    .await;
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

/// Holds every connection the pool can hand out and writes one row through
/// each. Returns what is wrong, if anything, and then drops the pool so that
/// the next check starts clean.
async fn pool_leftovers(
    params: &ConnectionParams,
    observer: &mut MySqlConnection,
    database: &str,
    sql_mode: &str,
) -> Vec<String> {
    execute(observer, &format!("DELETE FROM {}.edits", quoted(database))).await;
    let pool = get_mysql_pool(params).await.expect("pool");
    let mut held = Vec::new();
    for _ in 0..pool.options().get_max_connections() {
        held.push(pool.acquire().await.expect("acquire"));
    }
    let mut leftovers = Vec::new();
    for (id, connection) in held.iter_mut().enumerate() {
        let flags: (i64, i64, i64, i64, String) = sqlx::query_as(
            "SELECT CAST(@@autocommit AS SIGNED), CAST(@@foreign_key_checks AS SIGNED), \
             CAST(@@unique_checks AS SIGNED), CAST(@from_file IS NULL AS SIGNED), \
             @@SESSION.sql_mode",
        )
        .fetch_one(&mut **connection)
        .await
        .expect("read the session");
        if flags != (1, 1, 1, 1, sql_mode.to_string()) {
            leftovers.push(format!(
                "autocommit={} foreign_key_checks={} unique_checks={} file_variable_unset={} \
                 sql_mode={}",
                flags.0, flags.1, flags.2, flags.3, flags.4
            ));
        }
        sqlx::query(&format!("INSERT INTO edits VALUES ({id})"))
            .execute(&mut **connection)
            .await
            .expect("insert");
    }
    let sql = format!(
        "SELECT CAST(COUNT(*) AS CHAR) FROM {}.edits",
        quoted(database)
    );
    let saved = text_rows(observer, &sql).await[0][0].clone().unwrap();
    if saved != held.len().to_string() {
        leftovers.push(format!("{saved} of {} rows saved", held.len()));
    }
    drop(held);
    close_pool_with_id(params, Some("mysql")).await;
    leftovers
}

/// "Run SQL File" changes session settings. None of them may stay on a pooled
/// connection, whether the import fails, is cancelled or succeeds.
#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn database_import_leaves_no_session_state_in_the_pool() {
    assert_eq!(required_env(""), "1", "set TABULARIS_TEST_MYSQL=1");
    let host = required_env("_HOST");
    let port: u16 = required_env("_PORT").parse().expect("valid MySQL port");
    let username = required_env("_USER");
    let password = required_env("_PASSWORD");
    let options = MySqlConnectOptions::new()
        .host(&host)
        .port(port)
        .username(&username)
        .password(&password)
        .ssl_mode(MySqlSslMode::Required);
    let mut observer = MySqlConnection::connect_with(&options)
        .await
        .expect("cannot connect to the explicitly configured TLS test server");

    tabularis_lib::drivers::registry::register_driver(mysql::MysqlDriver::new()).await;
    let database = format!("tabularis_import_{}", uuid::Uuid::new_v4().simple());
    execute(
        &mut observer,
        &format!("CREATE DATABASE {}", quoted(&database)),
    )
    .await;
    let mut params = ConnectionParams {
        driver: "mysql".into(),
        host: Some(host),
        port: Some(port),
        username: Some(username),
        password: Some(password),
        database: DatabaseSelection::Single(database.clone()),
        ssl_mode: Some("required".into()),
        ..Default::default()
    };
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path(), &params);
    // The import keys its pool by the saved connection; so must the checks.
    params.connection_id = Some("mysql".into());

    let outcome = AssertUnwindSafe(async {
        execute(
            &mut observer,
            &format!(
                "CREATE TABLE {}.edits (id int PRIMARY KEY)",
                quoted(&database)
            ),
        )
        .await;
        let sql_mode: String = sqlx::query_scalar("SELECT @@SESSION.sql_mode")
            .fetch_one(&get_mysql_pool(&params).await.expect("pool"))
            .await
            .expect("read the mode");
        let state = DumpCancellationState::default();
        let import = |name: &str, sql: &str| {
            let path = temp.path().join(name);
            std::fs::write(&path, sql).unwrap();
            import_database(
                &runtime,
                &state,
                None,
                "mysql".to_string(),
                ImportSource::ServerPath(path),
                None,
                None,
                false,
            )
        };

        let failed = import(
            "failed.sql",
            "-- Tabularis Dump\n-- Database: x\n-- Date: x\nSET @from_file = 1;\nSELECT * FROM table_that_does_not_exist;\n",
        )
        .await;
        assert!(failed.is_err());
        let after_failure = pool_leftovers(&params, &mut observer, &database, &sql_mode).await;

        let cancel = async {
            let sql = format!(
                "SELECT CAST(COUNT(*) AS CHAR) FROM information_schema.processlist \
                 WHERE db = '{database}' AND info LIKE 'SELECT SLEEP%'"
            );
            let mut watcher = MySqlConnection::connect_with(&options)
                .await
                .expect("connect the watcher");
            tokio::time::timeout(Duration::from_secs(30), async {
                while text_rows(&mut watcher, &sql).await[0][0].as_deref() != Some("1") {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            })
            .await
            .expect("the import never reached the slow statement");
            cancel_job(&state, None, JobKind::Import, "mysql").expect("cancel");
        };
        let (cancelled, ()) = tokio::join!(
            import(
                "cancelled.sql",
                "-- Tabularis Dump\n-- Database: x\n-- Date: x\nSET @from_file = 1;\nSELECT SLEEP(3);\n",
            ),
            cancel
        );
        assert_eq!(cancelled, Err("Import cancelled".to_string()));
        let after_cancel = pool_leftovers(&params, &mut observer, &database, &sql_mode).await;

        import("ok.sql", "-- Tabularis Dump\n-- Database: x\n-- Date: x\nSET @from_file = 1;\n")
            .await
            .expect("import");
        let after_success = pool_leftovers(&params, &mut observer, &database, &sql_mode).await;

        let none = Vec::<String>::new();
        assert_eq!(
            (after_failure, after_cancel, after_success),
            (none.clone(), none.clone(), none),
            "left = (after a failed, a cancelled and a successful import)"
        );
    })
    .catch_unwind()
    .await;

    close_pool_with_id(&params, Some("mysql")).await;
    execute(
        &mut observer,
        &format!("DROP DATABASE {}", quoted(&database)),
    )
    .await;
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}
