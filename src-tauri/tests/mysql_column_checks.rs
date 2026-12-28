//! Editing a column must keep its CHECK: MariaDB holds it in the column
//! definition (its JSON type is a LONGTEXT with a `json_valid` check).
//!
//! Opt-in, like `mysql_columns.rs`: set TABULARIS_TEST_MYSQL=1 and
//! TABULARIS_TEST_MYSQL_HOST, _PORT, _USER and _PASSWORD for a disposable,
//! TLS-enabled local MySQL or MariaDB server.

use sqlx::mysql::{MySqlConnectOptions, MySqlSslMode};
use sqlx::{Connection, Executor, MySqlConnection};
use std::net::IpAddr;
use tabularis_lib::drivers::driver_trait::DatabaseDriver;
use tabularis_lib::drivers::mysql;
use tabularis_lib::models::{ColumnDefinition, ConnectionParams, DatabaseSelection, TableColumn};
use tabularis_lib::pool_manager::close_pool;

fn required_env(suffix: &str) -> String {
    let key = format!("TABULARIS_TEST_MYSQL{suffix}");
    std::env::var(&key).unwrap_or_else(|_| panic!("set {key} explicitly for the disposable server"))
}

fn as_definition(column: &TableColumn) -> ColumnDefinition {
    ColumnDefinition {
        name: column.name.clone(),
        data_type: column
            .full_type
            .clone()
            .unwrap_or_else(|| column.data_type.clone()),
        is_nullable: column.is_nullable,
        is_pk: column.is_pk,
        is_auto_increment: column.is_auto_increment,
        default_value: column.default_sql.clone(),
        comment: column.comment.clone(),
        on_update: column.on_update.clone(),
    }
}

/// Applies an edit of column `v` the way the Modify Column dialog does.
async fn edit(
    params: &ConnectionParams,
    table: &str,
    change: impl FnOnce(&mut ColumnDefinition),
) -> Vec<String> {
    let columns = mysql::get_columns(params, table, None).await.unwrap();
    let old = as_definition(columns.iter().find(|c| c.name == "v").unwrap());
    let mut new = old.clone();
    change(&mut new);
    let statements = mysql::MysqlDriver::new()
        .get_alter_column_sql_for_connection(params, table, old, new, None)
        .await
        .unwrap();
    for sql in &statements {
        mysql::execute_query(params, sql, None, 1, None)
            .await
            .unwrap_or_else(|error| panic!("{error}; SQL: {sql}"));
    }
    statements
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable local MySQL/MariaDB server with TLS"]
async fn column_checks_survive_edits() {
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
    let mut connection = MySqlConnection::connect_with(&options)
        .await
        .expect("cannot connect to the test server");
    let schema = format!("tabularis_checks_{}", uuid::Uuid::new_v4().simple());
    connection
        .execute(sqlx::raw_sql(&format!("CREATE DATABASE `{schema}`")))
        .await
        .unwrap();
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
    let version: String = sqlx::query_scalar("SELECT VERSION()")
        .fetch_one(&mut connection)
        .await
        .unwrap();

    let mariadb = version.contains("MariaDB");
    // MySQL 5.7 parses column checks and ignores them: nothing to keep.
    if !mariadb && version.starts_with("5.") {
        connection
            .execute(sqlx::raw_sql(&format!("DROP DATABASE `{schema}`")))
            .await
            .unwrap();
        return;
    }

    // (table, definition of `v`, a value the check refuses)
    let cases = [
        ("json_rename", "v JSON NULL", "'not json'"),
        ("json_comment", "v JSON NULL", "'not json'"),
        ("json_both", "v JSON NULL", "'not json'"),
        ("number", "v INT NULL CHECK (v > 0)", "-5"),
        (
            "quoted",
            "v VARCHAR(20) NULL CHECK (v <> 'it''s \\\\ no')",
            "'it''s \\\\ no'",
        ),
    ];
    for (table, definition, bad) in cases {
        // MySQL turns column checks into table constraints and refuses to
        // rename their column, so it only gets the edits that keep the name.
        connection
            .execute(sqlx::raw_sql(&format!(
                "CREATE TABLE `{schema}`.`{table}` (id INT AUTO_INCREMENT PRIMARY KEY, {definition})"
            )))
            .await
            .unwrap();
        let rename = mariadb && table != "json_comment";
        let comment = table != "json_rename";
        edit(&params, table, |column| {
            if rename {
                column.name = "v2".into();
            }
            if comment {
                column.comment = Some("note".into());
            }
        })
        .await;
        let name = if rename { "v2" } else { "v" };
        let columns = mysql::get_columns(&params, table, None).await.unwrap();
        let column = columns.iter().find(|c| c.name == name).unwrap();
        assert_eq!(
            column.comment.as_deref(),
            comment.then_some("note"),
            "{table}"
        );
        let insert = format!("INSERT INTO `{schema}`.`{table}` (`{name}`) VALUES ({bad})");
        assert!(
            connection.execute(sqlx::raw_sql(&insert)).await.is_err(),
            "{table}: the CHECK is gone"
        );
    }

    // A table CHECK that shares the column's name is not part of the column.
    connection
        .execute(sqlx::raw_sql(&format!(
            "CREATE TABLE `{schema}`.`plain` (v INT, w INT, CONSTRAINT v CHECK (w > 0))"
        )))
        .await
        .unwrap();
    let statements = edit(&params, "plain", |column| column.name = "v2".into()).await;
    assert_eq!(statements.len(), 1);
    assert!(
        statements[0].starts_with("ALTER TABLE `plain` CHANGE `v` `v2` ")
            && !statements[0].contains("CHECK"),
        "{statements:?}"
    );

    // ENUM members are values, so a change of their case is a change of type.
    if mariadb {
        connection
            .execute(sqlx::raw_sql(&format!(
                "CREATE TABLE `{schema}`.`members` (v ENUM('a') NULL CHECK (v <> ''))"
            )))
            .await
            .unwrap();
        edit(&params, "members", |column| {
            column.name = "v2".into();
            column.data_type = "enum('A')".into();
        })
        .await;
        let columns = mysql::get_columns(&params, "members", None).await.unwrap();
        let column = as_definition(columns.iter().find(|c| c.name == "v2").unwrap());
        assert_eq!(column.data_type, "enum('A')");
    }

    close_pool(&params).await;
    connection
        .execute(sqlx::raw_sql(&format!("DROP DATABASE `{schema}`")))
        .await
        .unwrap();
}
