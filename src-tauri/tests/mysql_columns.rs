//! Opt-in coverage of column metadata discovery against a real server.
//!
//! Run against a disposable, TLS-enabled local MySQL/MariaDB server:
//! `cargo test --test mysql_columns -- --ignored --nocapture`
//! Set TABULARIS_TEST_MYSQL=1 and TABULARIS_TEST_MYSQL_HOST, _PORT, _USER,
//! and _PASSWORD explicitly. The account must be able to create databases.
//! Each run creates a UUID-named database and drops only the database it created.
//!
//! The official `mysql` images enable TLS with auto-generated certificates.
//! Stock `mariadb` images do not: mount a CA, certificate and key and start the
//! server with `--ssl-ca`, `--ssl-cert` and `--ssl-key` before running this.
//! CI runs it against MySQL 8.4 and 5.7 in `.github/workflows/mysql-integration.yml`.

use futures::FutureExt;
use sqlx::mysql::{MySqlConnectOptions, MySqlSslMode};
use sqlx::{Connection, Executor, MySqlConnection};
use std::future::Future;
use std::net::IpAddr;
use std::panic::AssertUnwindSafe;
use std::time::Duration;
use tabularis_lib::drivers::driver_trait::DatabaseDriver;
use tabularis_lib::drivers::mysql;
use tabularis_lib::models::{ColumnDefinition, ConnectionParams, DatabaseSelection, TableColumn};
use tabularis_lib::pool_manager::close_pool;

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

fn params_for_protocol(params: &ConnectionParams, text_protocol: bool) -> ConnectionParams {
    let mut selected = params.clone();
    selected.enable_cleartext_plugin = Some(text_protocol);
    selected
}

async fn discover<T>(what: &str, discovery: impl Future<Output = Result<T, String>>) -> T {
    tokio::time::timeout(Duration::from_secs(30), discovery)
        .await
        .unwrap_or_else(|_| panic!("{what} timed out"))
        .unwrap_or_else(|error| panic!("{what} failed: {error}"))
}

/// Each column as `name length`, with `-` for columns that have no character length.
fn lengths(columns: &[TableColumn]) -> Vec<String> {
    columns
        .iter()
        .map(|column| match column.character_maximum_length {
            Some(length) => format!("{} {length}", column.name),
            None => format!("{} -", column.name),
        })
        .collect()
}

async fn exercise_column_lengths(
    connection: &mut MySqlConnection,
    params: &ConnectionParams,
    schema: &str,
) {
    let db = quoted(schema);
    execute(
        connection,
        &format!(
            "CREATE TABLE {db}.items (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL, \
             code CHAR(3), uid VARBINARY(16), note TEXT, qty INT)"
        ),
    )
    .await;
    execute(
        connection,
        &format!("CREATE VIEW {db}.item_names AS SELECT id, name, uid FROM {db}.items"),
    )
    .await;

    let table = [
        "id -",
        "name 100",
        "code 3",
        "uid 16",
        "note 65535",
        "qty -",
    ];
    for text_protocol in [false, true] {
        let selected = params_for_protocol(params, text_protocol);
        let columns = discover(
            "get_columns",
            mysql::get_columns(&selected, "items", Some(schema)),
        )
        .await;
        assert_eq!(
            lengths(&columns),
            table,
            "get_columns (text protocol: {text_protocol})"
        );
        let batch = discover(
            "get_all_columns_batch",
            mysql::get_all_columns_batch(&selected, Some(schema)),
        )
        .await;
        assert_eq!(
            lengths(&batch["items"]),
            table,
            "get_all_columns_batch (text protocol: {text_protocol})"
        );
        let view = discover(
            "get_view_columns",
            mysql::get_view_columns(&selected, "item_names", Some(schema)),
        )
        .await;
        assert_eq!(
            lengths(&view),
            ["id -", "name 100", "uid 16"],
            "get_view_columns (text protocol: {text_protocol})"
        );
    }
}

/// Each column as `name data_type full_type`, with `-` when there is no full type.
fn types(columns: &[TableColumn]) -> Vec<String> {
    columns
        .iter()
        .map(|column| {
            let full_type = column.full_type.as_deref().unwrap_or("-");
            format!("{} {} {full_type}", column.name, column.data_type)
        })
        .collect()
}

/// `data_type` keeps the base name and `full_type` carries `COLUMN_TYPE` (#1277).
/// Only types whose `COLUMN_TYPE` is the same on MySQL 5.7 and 8.x are listed:
/// 8.0.19+ drops the display width of `int` (`int(11)` on 5.7), but keeps `tinyint(1)`.
async fn exercise_full_types(
    connection: &mut MySqlConnection,
    params: &ConnectionParams,
    schema: &str,
) {
    let db = quoted(schema);
    execute(
        connection,
        &format!(
            "CREATE TABLE {db}.typed (name VARCHAR(255), code CHAR(10), price DECIMAL(10,2), \
             flag TINYINT(1), status ENUM('pending','done'), note TEXT, born DATETIME(3))"
        ),
    )
    .await;
    execute(
        connection,
        &format!("CREATE VIEW {db}.typed_view AS SELECT name, price FROM {db}.typed"),
    )
    .await;

    let table = [
        "name varchar varchar(255)",
        "code char char(10)",
        "price decimal decimal(10,2)",
        "flag tinyint tinyint(1)",
        "status enum('pending','done') -",
        "note text -",
        "born datetime datetime(3)",
    ];
    for text_protocol in [false, true] {
        let selected = params_for_protocol(params, text_protocol);
        let columns = discover(
            "get_columns",
            mysql::get_columns(&selected, "typed", Some(schema)),
        )
        .await;
        assert_eq!(
            types(&columns),
            table,
            "get_columns (text protocol: {text_protocol})"
        );
        let batch = discover(
            "get_all_columns_batch",
            mysql::get_all_columns_batch(&selected, Some(schema)),
        )
        .await;
        assert_eq!(
            types(&batch["typed"]),
            table,
            "get_all_columns_batch (text protocol: {text_protocol})"
        );
        let view = discover(
            "get_view_columns",
            mysql::get_view_columns(&selected, "typed_view", Some(schema)),
        )
        .await;
        assert_eq!(
            types(&view),
            ["name varchar varchar(255)", "price decimal decimal(10,2)"],
            "get_view_columns (text protocol: {text_protocol})"
        );
    }
}

/// Each column as `name default on_update`, with `-` where there is none.
fn defaults(columns: &[TableColumn]) -> Vec<String> {
    columns
        .iter()
        .map(|column| {
            format!(
                "{} {} {}",
                column.name,
                column.default_sql.as_deref().unwrap_or("-"),
                column.on_update.as_deref().unwrap_or("-")
            )
        })
        .collect()
}

/// The column as the column editor sends it back for an ALTER.
fn as_definition(column: &TableColumn, name: &str) -> ColumnDefinition {
    ColumnDefinition {
        name: name.to_string(),
        data_type: column
            .full_type
            .clone()
            .unwrap_or_else(|| column.data_type.clone()),
        is_nullable: column.is_nullable,
        is_pk: column.is_pk,
        is_auto_increment: column.is_auto_increment,
        default_value: column.default_sql.clone(),
        comment: None,
        on_update: column.on_update.clone(),
    }
}

/// `default_sql` and `on_update` are SQL that `get_alter_column_sql` can
/// restate, so renaming a column keeps its default and ON UPDATE (#271).
/// Only defaults that MySQL 5.7 and 8.x both accept are used.
async fn exercise_defaults_survive_rename(
    connection: &mut MySqlConnection,
    params: &ConnectionParams,
    schema: &str,
) {
    rename_keeps_defaults(
        connection,
        params,
        schema,
        "defaults",
        "label VARCHAR(20) NOT NULL DEFAULT 'new', \
         qty INT DEFAULT 5, quote VARCHAR(20) DEFAULT 'it''s', \
         stamp TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, \
         phrase VARCHAR(20) DEFAULT 'CURRENT_TIMESTAMP', blank VARCHAR(5) NOT NULL DEFAULT '', \
         nothing VARCHAR(5) NULL",
        &[
            "label 'new' -",
            "qty '5' -",
            "quote 'it\\'s' -",
            "stamp CURRENT_TIMESTAMP CURRENT_TIMESTAMP",
            "phrase 'CURRENT_TIMESTAMP' -",
            "blank '' -",
            "nothing - -",
        ],
    )
    .await;

    // Expression defaults exist from MySQL 8.0.13. information_schema
    // reports their string literals with escaped quotes and backslashes.
    let version: String = sqlx::query_scalar("SELECT VERSION()")
        .fetch_one(&mut *connection)
        .await
        .expect("SELECT VERSION()");
    if !supports_expression_defaults(&version) {
        return;
    }
    rename_keeps_defaults(
        connection,
        params,
        schema,
        "expression_defaults",
        "pair VARCHAR(20) DEFAULT (concat('a','b')), \
         doc JSON DEFAULT (JSON_OBJECT('a','it''s')), \
         list JSON DEFAULT (JSON_ARRAY('x\\\\y')), \
         total INT DEFAULT (1 + 1)",
        &[
            "pair (concat(_utf8mb4'a',_utf8mb4'b')) -",
            "doc (json_object(_utf8mb4'a',_utf8mb4'it\\'s')) -",
            "list (json_array(_utf8mb4'x\\\\y')) -",
            "total ((1 + 1)) -",
        ],
    )
    .await;
}

fn supports_expression_defaults(version: &str) -> bool {
    if version.to_ascii_lowercase().contains("mariadb") {
        return false;
    }
    let mut parts = version
        .split(|c: char| !c.is_ascii_digit())
        .map(|part| part.parse::<u32>().unwrap_or(0));
    let (major, minor, patch) = (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    );
    (major, minor, patch) >= (8, 0, 13)
}

async fn rename_keeps_defaults(
    connection: &mut MySqlConnection,
    params: &ConnectionParams,
    schema: &str,
    table: &str,
    columns_sql: &str,
    expected: &[&str],
) {
    let db = quoted(schema);
    execute(
        connection,
        &format!("CREATE TABLE {db}.{} ({columns_sql})", quoted(table)),
    )
    .await;
    for text_protocol in [false, true] {
        let selected = params_for_protocol(params, text_protocol);
        let columns = discover(
            "get_columns",
            mysql::get_columns(&selected, table, Some(schema)),
        )
        .await;
        assert_eq!(
            defaults(&columns),
            expected,
            "{table}: get_columns (text protocol: {text_protocol})"
        );
        let batch = discover(
            "get_all_columns_batch",
            mysql::get_all_columns_batch(&selected, Some(schema)),
        )
        .await;
        assert_eq!(
            defaults(&batch[table]),
            expected,
            "{table}: get_all_columns_batch (text protocol: {text_protocol})"
        );
    }

    let columns = discover(
        "get_columns",
        mysql::get_columns(params, table, Some(schema)),
    )
    .await;
    let driver = mysql::MysqlDriver::new();
    for column in &columns {
        let renamed = format!("{}_renamed", column.name);
        let statements = driver
            .get_alter_column_sql(
                table,
                as_definition(column, &column.name),
                as_definition(column, &renamed),
                None,
            )
            .await
            .expect("get_alter_column_sql");
        for sql in statements {
            execute(connection, &format!("USE {db}; {sql}")).await;
        }
    }
    let renamed = discover(
        "get_columns",
        mysql::get_columns(params, table, Some(schema)),
    )
    .await;
    let expected_renamed: Vec<String> = expected
        .iter()
        .map(|line| {
            let (name, rest) = line.split_once(' ').unwrap();
            format!("{name}_renamed {rest}")
        })
        .collect();
    assert_eq!(
        defaults(&renamed),
        expected_renamed,
        "{table}: after renaming"
    );
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn column_lengths_are_reported() {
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

    let schema = format!("tabularis_columns_{}", uuid::Uuid::new_v4().simple());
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
    let mut created = false;
    // Catch assertion/DDL failures so cleanup still runs. No IF NOT EXISTS:
    // an unexpected collision must never grant ownership of another database.
    let outcome = AssertUnwindSafe(async {
        execute(
            &mut connection,
            &format!("CREATE DATABASE {} CHARACTER SET utf8mb4", quoted(&schema)),
        )
        .await;
        created = true;
        exercise_column_lengths(&mut connection, &params, &schema).await;
        exercise_full_types(&mut connection, &params, &schema).await;
        exercise_defaults_survive_rename(&mut connection, &params, &schema).await;
        exercise_column_comments(&mut connection, &params, &schema).await;
        exercise_column_sources(&mut connection, &params, &schema).await;
        exercise_empty_result_columns(&mut connection, &params, &schema).await;
        exercise_empty_result_after_alter(&params, &schema).await;
        exercise_non_utf8_metadata(&mut connection, &schema).await;
    })
    .catch_unwind()
    .await;

    for text_protocol in [false, true] {
        close_pool(&params_for_protocol(&params, text_protocol)).await;
    }
    let cleanup_error = if created {
        let sql = format!("DROP DATABASE {}", quoted(&schema));
        connection.execute(sqlx::raw_sql(&sql)).await.err()
    } else {
        None
    };
    if let Err(panic) = outcome {
        if let Some(error) = &cleanup_error {
            eprintln!("fixture cleanup failed: {error}");
        }
        std::panic::resume_unwind(panic);
    }
    assert!(
        cleanup_error.is_none(),
        "fixture cleanup failed: {cleanup_error:?}"
    );
}

/// Column metadata that is not valid UTF-8 must not fail or hang the query: the
/// column just has no source (#690). `character_set_results = latin1` makes the
/// server send the `café` table name in latin1.
async fn exercise_non_utf8_metadata(connection: &mut MySqlConnection, schema: &str) {
    let db = quoted(schema);
    execute(
        connection,
        &format!("CREATE TABLE {db}.`café` (id INT PRIMARY KEY, n INT)"),
    )
    .await;
    execute(
        connection,
        &format!("INSERT INTO {db}.`café` VALUES (1, 2)"),
    )
    .await;
    let rows = tokio::time::timeout(
        Duration::from_secs(30),
        sqlx::raw_sql(&format!(
            "SET character_set_results = latin1; SELECT id, n FROM {db}.`café`"
        ))
        .fetch_all(&mut *connection),
    )
    .await
    .expect("query must not hang on non-UTF-8 column metadata")
    .expect("query must succeed");
    assert_eq!(rows.len(), 1);
}

/// `execute_query` reports where each result column comes from (#690): the
/// original table and column even through aliases, both sides of a self-join
/// with their aliases, and `None` for computed columns.
async fn exercise_column_sources(
    connection: &mut MySqlConnection,
    params: &ConnectionParams,
    schema: &str,
) {
    let db = quoted(schema);
    execute(
        connection,
        &format!("CREATE TABLE {db}.src_customers (id INT PRIMARY KEY, name VARCHAR(20))"),
    )
    .await;
    execute(
        connection,
        &format!("CREATE TABLE {db}.src_orders (id INT PRIMARY KEY, customer_id INT, total INT)"),
    )
    .await;
    execute(
        connection,
        &format!("INSERT INTO {db}.src_customers VALUES (1, 'Ada')"),
    )
    .await;
    execute(
        connection,
        &format!("INSERT INTO {db}.src_orders VALUES (10, 1, 5)"),
    )
    .await;

    let source = |table: &str, column: &str, alias: &str| {
        Some(tabularis_lib::models::ColumnSource {
            schema: Some(schema.to_string()),
            table: table.to_string(),
            column: column.to_string(),
            table_alias: Some(alias.to_string()),
        })
    };
    for text_protocol in [false, true] {
        let selected = params_for_protocol(params, text_protocol);
        let result = mysql::execute_query(
            &selected,
            "SELECT o.id AS order_id, c.name, o.total + 1 AS bumped, 'x' AS lit \
             FROM src_orders o JOIN src_customers c ON c.id = o.customer_id",
            Some(100),
            1,
            Some(schema),
        )
        .await
        .expect("join query");
        assert_eq!(
            result.columns,
            ["order_id", "name", "bumped", "lit"],
            "text protocol: {text_protocol}"
        );
        assert_eq!(
            result.column_sources,
            Some(vec![
                source("src_orders", "id", "o"),
                source("src_customers", "name", "c"),
                None,
                None,
            ]),
            "text protocol: {text_protocol}"
        );

        let result = mysql::execute_query(
            &selected,
            "SELECT a.id, b.id FROM src_customers a JOIN src_customers b ON a.id = b.id",
            None,
            1,
            Some(schema),
        )
        .await
        .expect("self-join query");
        assert_eq!(
            result.column_sources,
            Some(vec![
                source("src_customers", "id", "a"),
                source("src_customers", "id", "b"),
            ]),
            "text protocol: {text_protocol}"
        );
    }
}

/// A query that matches no rows still reports its column names (#2058). Behind a
/// bastion (text protocol) prepares are rejected, so the names stay unknown.
async fn exercise_empty_result_columns(
    connection: &mut MySqlConnection,
    params: &ConnectionParams,
    schema: &str,
) {
    let db = quoted(schema);
    execute(
        connection,
        &format!("CREATE TABLE {db}.probe_orders (id INT PRIMARY KEY, total INT)"),
    )
    .await;
    execute(
        connection,
        &format!("INSERT INTO {db}.probe_orders VALUES (1, 5)"),
    )
    .await;

    for text_protocol in [false, true] {
        let selected = params_for_protocol(params, text_protocol);
        for (sql, limit, page, columns) in [
            (
                "SELECT id, total FROM probe_orders WHERE id = 0",
                None,
                1,
                vec!["id", "total"],
            ),
            (
                "SELECT * FROM probe_orders WHERE false",
                Some(100),
                1,
                vec!["id", "total"],
            ),
            (
                "SELECT id, total FROM probe_orders",
                Some(100),
                5,
                vec!["id", "total"],
            ),
            (
                "SELECT 1 AS id, 2 AS id FROM DUAL WHERE 1 = 0",
                None,
                1,
                vec!["id", "id"],
            ),
        ] {
            let result = mysql::execute_query(&selected, sql, limit, page, Some(schema))
                .await
                .expect("empty query");
            let expected: Vec<&str> = if text_protocol { vec![] } else { columns };
            assert!(result.rows.is_empty(), "{sql}");
            assert_eq!(
                result.columns, expected,
                "{sql} (text protocol: {text_protocol})"
            );
        }
    }
}

/// On one connection, the same empty query reports the columns after an
/// `ALTER TABLE`, not the names cached when it first ran.
async fn exercise_empty_result_after_alter(params: &ConnectionParams, schema: &str) {
    let queries = [
        "CREATE TABLE probe_alter (a INT)",
        "SELECT * FROM probe_alter",
        "ALTER TABLE probe_alter ADD COLUMN b INT",
        "SELECT * FROM probe_alter",
        "ALTER TABLE probe_alter CHANGE a c INT",
        "SELECT * FROM probe_alter",
    ]
    .map(String::from);
    for text_protocol in [false, true] {
        let selected = params_for_protocol(params, text_protocol);
        let results = mysql::execute_batch(&selected, &queries, Some(100), 1, Some(schema), None)
            .await
            .expect("batch runs");
        let columns = |i: usize| results[i].result.as_ref().expect("result").columns.clone();
        let expected: [Vec<&str>; 3] = if text_protocol {
            Default::default()
        } else {
            [vec!["a"], vec!["a", "b"], vec!["c", "b"]]
        };
        assert_eq!(
            [columns(1), columns(3), columns(5)],
            expected,
            "text protocol: {text_protocol}"
        );
        let drop = ["DROP TABLE probe_alter".to_string()];
        mysql::execute_batch(&selected, &drop, None, 1, Some(schema), None)
            .await
            .expect("drop runs");
    }
}

async fn exercise_column_comments(
    connection: &mut MySqlConnection,
    params: &ConnectionParams,
    schema: &str,
) {
    let driver = mysql::MysqlDriver::new();
    for no_backslash in [false, true] {
        let table = if no_backslash {
            "comments_ansi"
        } else {
            "comments_default"
        };
        execute(connection, &format!("CREATE TABLE {}.{} (id INT PRIMARY KEY, stamp TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)", quoted(schema), quoted(table))).await;
        let mut selected = params.clone();
        selected.startup_script = Some(format!(
            "SET SESSION sql_mode = '{}'",
            if no_backslash {
                "NO_BACKSLASH_ESCAPES"
            } else {
                ""
            }
        ));
        let before = mysql::get_columns(&selected, table, Some(schema))
            .await
            .unwrap();
        let original = as_definition(before.iter().find(|c| c.name == "stamp").unwrap(), "stamp");
        let mut previous = original.clone();
        for text in [
            Some("Customer's note\\path\n日本語"),
            Some("replacement"),
            None,
        ] {
            let mut new = original.clone();
            new.comment = text.map(str::to_string);
            for sql in driver
                .get_alter_column_sql_for_connection(
                    &selected,
                    table,
                    previous,
                    new.clone(),
                    Some(schema),
                )
                .await
                .unwrap()
            {
                mysql::execute_query(&selected, &sql, None, 1, Some(schema))
                    .await
                    .unwrap();
            }
            let mut columns = mysql::get_columns(&selected, table, Some(schema))
                .await
                .unwrap();
            let actual = columns.iter_mut().find(|c| c.name == "stamp").unwrap();
            assert_eq!(actual.comment.as_deref(), text);
            actual.comment = None;
            assert_eq!(
                serde_json::to_value(&columns).unwrap(),
                serde_json::to_value(&before).unwrap()
            );
            previous = new;
        }
        let added = ColumnDefinition {
            name: "notes".into(),
            data_type: "TEXT".into(),
            is_nullable: true,
            default_value: None,
            on_update: None,
            comment: Some("New column's note\\path".into()),
            ..original
        };
        for sql in driver
            .get_add_column_sql_for_connection(&selected, table, added, Some(schema))
            .await
            .unwrap()
        {
            mysql::execute_query(&selected, &sql, None, 1, Some(schema))
                .await
                .unwrap();
        }
        let columns = mysql::get_columns(&selected, table, Some(schema))
            .await
            .unwrap();
        assert_eq!(
            columns
                .iter()
                .find(|c| c.name == "notes")
                .unwrap()
                .comment
                .as_deref(),
            Some("New column's note\\path")
        );
        close_pool(&selected).await;
    }
}
