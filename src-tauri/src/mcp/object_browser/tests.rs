//! The tools as a connected client sees them: requests go through
//! `handle_request` with the settings on disk.
//!
//! Storage is process-global, so each scenario runs in a child test process
//! pointed at a throwaway folder.

use super::super::{handle_request, paths};
use super::*;
use crate::ai_activity;
use crate::drivers::driver_trait::SqlDialect;
use crate::drivers::mysql::MysqlDriver;
use crate::drivers::registry::register_driver;
use crate::drivers::sqlite::SqliteDriver;
use crate::models::{ConnectionParams, DatabaseSelection};
use crate::plugins::driver::{test_driver_with_manifest, test_manifest};
use std::time::Duration;

const CHILD_ENV: &str = "TABULARIS_MCP_OBJECT_BROWSER_TEST_CHILD";
/// PostgreSQL dialect, with everything but materialized views.
const WAREHOUSE: &str = "test-mcp-browse-warehouse";
/// Neither schemas nor views nor routines. Its tables are named after the
/// database it is asked for.
const FLAT: &str = "test-mcp-browse-flat";
const DEFINITION: &str = "SELECT secret_logic";

async fn register_plugins() {
    let mut manifest = test_manifest();
    manifest.id = WAREHOUSE.to_string();
    manifest.engine = Some("postgres".to_string());
    manifest.capabilities.schemas = true;
    manifest.capabilities.views = true;
    manifest.capabilities.routines = true;
    manifest.capabilities.sql_dialect = Some(SqlDialect::Postgres);
    register_driver(test_driver_with_manifest(manifest, |rpc| {
        let schema = rpc.params["schema"].as_str().unwrap_or("none").to_string();
        let database = rpc.params["params"]["database"].as_str().unwrap_or("none");
        Ok(match (rpc.method.as_str(), schema.as_str()) {
            ("get_schemas", _) => json!(["reporting", "empty", "public"]),
            (_, "empty") => json!([]),
            ("get_tables", _) => json!([{ "name": format!("{database}_{schema}_table") }]),
            ("get_views", "public") => json!([{ "name": "revenue" }]),
            ("get_views", "reporting") => json!([
                { "name": "revenue", "definition": DEFINITION },
                { "name": "costs", "definition": DEFINITION },
                { "name": "Margin", "definition": DEFINITION }
            ]),
            ("get_routines", _) => json!([
                { "name": "total", "routine_type": "FUNCTION", "definition": DEFINITION, "identity_args": "a text" },
                { "name": "total", "routine_type": "FUNCTION", "definition": DEFINITION, "identity_args": "a integer" },
                { "name": "refresh", "routine_type": "PROCEDURE", "definition": DEFINITION }
            ]),
            (method, _) => return Err(format!("unexpected method {method}")),
        })
    }))
    .await;

    let mut manifest = test_manifest();
    manifest.id = FLAT.to_string();
    register_driver(test_driver_with_manifest(manifest, |rpc| {
        match rpc.method.as_str() {
            "get_tables" => Ok(match rpc.params["params"]["database"].as_str() {
                Some("app") => json!([]),
                database => json!([
                    { "name": format!("{}_a", database.unwrap_or("none")) },
                    { "name": format!("{}_b", database.unwrap_or("none")) }
                ]),
            }),
            method => Err(format!("unexpected method {method}")),
        }
    }))
    .await;
    register_driver(SqliteDriver::new()).await;
    register_driver(MysqlDriver::new()).await;
}

fn write(file: &str, content: &Value) {
    std::fs::write(paths::get_app_config_dir().join(file), content.to_string()).unwrap();
}

fn save_connections(flat_databases: &[&str]) {
    let sqlite = paths::get_app_config_dir().join("shop.sqlite");
    let multiple = DatabaseSelection::Multiple(vec!["app".into(), "archive".into()]);
    let connections: Vec<Value> = [
        ("warehouse", WAREHOUSE, multiple.clone()),
        ("flat", FLAT, DatabaseSelection::Single("app".into())),
        (
            "shop",
            "sqlite",
            DatabaseSelection::Single(sqlite.to_str().unwrap().into()),
        ),
        ("mysql", "mysql", multiple),
        (
            "flat-multiple",
            FLAT,
            DatabaseSelection::Multiple(flat_databases.iter().map(|d| d.to_string()).collect()),
        ),
    ]
    .into_iter()
    .map(|(id, driver, database)| {
        json!({
            "id": id,
            "name": id,
            "params": ConnectionParams {
                driver: driver.to_string(),
                host: Some("127.0.0.1".into()),
                port: Some(9),
                database,
                ..Default::default()
            }
        })
    })
    .collect();
    write("connections.json", &json!(connections));
}

/// Runs the calling test again in a child process with its own storage.
/// `true` in that child, which then plays the scenario.
async fn isolated(test: &str) -> bool {
    if std::env::var_os(CHILD_ENV).is_some() {
        register_plugins().await;
        save_connections(&["sales", "archive"]);
        write("config.json", &json!({}));
        return true;
    }
    let storage = tempfile::tempdir().unwrap();
    let name = format!("mcp::object_browser::tests::{test}");
    let output = tokio::time::timeout(
        Duration::from_secs(60),
        tokio::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &name, "--nocapture"])
            .env(CHILD_ENV, "1")
            .env(crate::storage_location::ENV_VAR, storage.path())
            .current_dir(storage.path())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .expect("the isolated scenario must finish promptly")
    .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "{test} failed:\n{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    false
}

/// Calls a tool and returns the text of its result, or its error.
async fn call(tool: &str, arguments: Value) -> Result<String, (i64, String)> {
    let request = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": { "name": tool, "arguments": arguments }
    });
    let response = handle_request(serde_json::from_value(request).unwrap()).await;
    let response = serde_json::to_value(response.unwrap()).unwrap();
    match response["error"]["message"].as_str() {
        Some(message) => Err((
            response["error"]["code"].as_i64().unwrap(),
            message.to_string(),
        )),
        None => Ok(response["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .to_string()),
    }
}

async fn read(tool: &str, arguments: Value) -> Value {
    serde_json::from_str(&call(tool, arguments).await.unwrap()).unwrap()
}

/// Asserts that the arguments are refused, with `expected` in the message.
async fn refused(tool: &str, arguments: Value, expected: &str) {
    let (code, message) = call(tool, arguments.clone()).await.unwrap_err();
    assert_eq!(code, -32602, "{arguments}: {message}");
    assert!(message.contains(expected), "{arguments}: {message}");
}

fn names(reply: &Value) -> Vec<&str> {
    let objects = reply["objects"].as_array().unwrap();
    objects
        .iter()
        .map(|object| object["name"].as_str().unwrap())
        .collect()
}

#[tokio::test]
async fn schemas_and_kinds_are_discovered() {
    if !isolated("schemas_and_kinds_are_discovered").await {
        return;
    }
    assert_eq!(
        read(SCHEMAS_TOOL, json!({ "connection_id": "warehouse" })).await,
        json!({
            "supports_schemas": true,
            "object_kinds": ["table", "view", "routine"],
            "schemas": ["empty", "public", "reporting"],
            "total": 3,
            "next_cursor": null
        })
    );
    // The plugin fails on get_schemas: it must not be asked.
    assert_eq!(
        read(SCHEMAS_TOOL, json!({ "connection_id": "flat" })).await,
        json!({
            "supports_schemas": false,
            "object_kinds": ["table"],
            "schemas": [],
            "total": 0,
            "next_cursor": null
        })
    );

    let first = read(
        SCHEMAS_TOOL,
        json!({ "connection_id": "warehouse", "page_size": 2 }),
    )
    .await;
    assert_eq!(first["schemas"], json!(["empty", "public"]));
    let second = read(
        SCHEMAS_TOOL,
        json!({ "connection_id": "warehouse", "page_size": 2, "cursor": first["next_cursor"] }),
    )
    .await;
    assert_eq!(second["schemas"], json!(["reporting"]));
    assert_eq!(second["next_cursor"], Value::Null);
}

#[tokio::test]
async fn objects_are_listed_by_schema_and_kind() {
    if !isolated("objects_are_listed_by_schema_and_kind").await {
        return;
    }
    let view =
        |schema: &str| json!({ "connection_id": "warehouse", "kind": "view", "schema": schema });
    let reporting = call(OBJECTS_TOOL, view("reporting")).await.unwrap();
    assert!(!reporting.contains(DEFINITION));
    let reporting: Value = serde_json::from_str(&reporting).unwrap();
    assert_eq!(names(&reporting), ["Margin", "costs", "revenue"]);
    assert_eq!(
        reporting["objects"][2],
        json!({
            "name": "revenue",
            "qualified_name": "\"reporting\".\"revenue\"",
            "kind": "view"
        })
    );

    // The same name in another schema is another object, and `public` is the
    // default.
    let public = read(
        OBJECTS_TOOL,
        json!({ "connection_id": "warehouse", "kind": "view" }),
    )
    .await;
    assert_eq!(public["schema"], "public");
    assert_eq!(
        public["objects"][0]["qualified_name"],
        "\"public\".\"revenue\""
    );

    let empty = read(OBJECTS_TOOL, view("empty")).await;
    assert_eq!(empty["objects"], json!([]));
    assert_eq!(empty["next_cursor"], Value::Null);

    let archive = json!({ "connection_id": "warehouse", "kind": "table", "database": "archive" });
    let archive = read(OBJECTS_TOOL, archive).await;
    assert_eq!(names(&archive), ["archive_public_table"]);

    let toon = json!({ "connection_id": "warehouse", "kind": "view", "output_format": "toon" });
    let toon = call(OBJECTS_TOOL, toon).await.unwrap();
    assert!(toon.contains("objects[1]"), "{toon}");

    let events = ai_activity::read_events(&Default::default()).unwrap();
    let event = events
        .iter()
        .find(|event| event.database.as_deref() == Some("archive"))
        .unwrap();
    assert_eq!(event.tool, OBJECTS_TOOL);
    assert_eq!(event.connection_name.as_deref(), Some("warehouse"));
    assert_eq!(event.rows, Some(1));
}

#[tokio::test]
async fn overloaded_routines_are_paged_one_by_one() {
    if !isolated("overloaded_routines_are_paged_one_by_one").await {
        return;
    }
    let mut routines = Vec::new();
    let mut cursor = Value::Null;
    loop {
        let page = read(
            OBJECTS_TOOL,
            json!({ "connection_id": "warehouse", "kind": "routine", "page_size": 1, "cursor": cursor }),
        )
        .await;
        assert_eq!(page["total"], 3);
        let object = &page["objects"][0];
        routines.push(json!([
            object["name"],
            object["routine_type"],
            object["signature"]
        ]));
        cursor = page["next_cursor"].clone();
        if cursor.is_null() {
            break;
        }
    }
    assert_eq!(
        routines,
        [
            json!(["refresh", "PROCEDURE", null]),
            json!(["total", "FUNCTION", "a integer"]),
            json!(["total", "FUNCTION", "a text"]),
        ]
    );
}

#[tokio::test]
async fn what_cannot_be_listed_is_an_error() {
    if !isolated("what_cannot_be_listed_is_an_error").await {
        return;
    }
    let first = read(
        OBJECTS_TOOL,
        json!({ "connection_id": "warehouse", "kind": "view", "schema": "reporting", "page_size": 1 }),
    )
    .await;
    let cursor = &first["next_cursor"];
    for (arguments, expected) in [
        (json!({ "connection_id": "warehouse" }), "Missing kind"),
        (json!({ "kind": "table" }), "Missing connection_id"),
        (
            json!({ "connection_id": "warehouse", "kind": "trigger" }),
            "Invalid kind",
        ),
        (
            json!({ "connection_id": "warehouse", "kind": "materialized_view" }),
            "Supported kinds: table, view, routine",
        ),
        (
            json!({ "connection_id": "flat", "kind": "view" }),
            "Supported kinds: table",
        ),
        (
            json!({ "connection_id": "warehouse", "kind": "view", "schema": "Reporting" }),
            "was not found",
        ),
        (
            json!({ "connection_id": "warehouse", "kind": "view", "schema": 1 }),
            "Invalid schema",
        ),
        (
            json!({ "connection_id": "warehouse", "kind": "view", "database": "other" }),
            "not in the configured database selection",
        ),
        (
            json!({ "connection_id": "warehouse", "kind": "view", "database": ["app"] }),
            "Invalid database",
        ),
        // The MySQL driver would read this schema as a database that the
        // connection does not select.
        (
            json!({ "connection_id": "mysql", "kind": "table", "schema": "payroll" }),
            "use 'database' to pick a database",
        ),
        (
            json!({ "connection_id": "warehouse", "kind": "view", "page_size": 0 }),
            "Invalid page_size",
        ),
        (
            json!({ "connection_id": "warehouse", "kind": "view", "page_size": 501 }),
            "Invalid page_size",
        ),
        (
            json!({ "connection_id": "warehouse", "kind": "view", "cursor": "abc" }),
            "Invalid cursor",
        ),
        (
            json!({ "connection_id": "warehouse", "kind": "view", "cursor": cursor }),
            "another list",
        ),
        (
            json!({ "connection_id": "warehouse", "kind": "routine", "schema": "reporting", "cursor": cursor }),
            "another list",
        ),
    ] {
        refused(OBJECTS_TOOL, arguments, expected).await;
    }
    refused(
        SCHEMAS_TOOL,
        json!({ "connection_id": "warehouse", "database": "other" }),
        "not in the configured database selection",
    )
    .await;
}

#[tokio::test]
async fn an_error_suggests_a_database_only_where_one_is_accepted() {
    if !isolated("an_error_suggests_a_database_only_where_one_is_accepted").await {
        return;
    }
    let (_, message) = call(
        OBJECTS_TOOL,
        json!({ "connection_id": "shop", "kind": "table", "schema": "main" }),
    )
    .await
    .unwrap_err();
    assert_eq!(
        message,
        "This connection has no named schemas. Leave out 'schema'."
    );

    let connection = |id: &str, uri: Option<&str>| {
        json!({
            "id": id,
            "name": id,
            "params": ConnectionParams {
                driver: "mysql".to_string(),
                host: Some("127.0.0.1".into()),
                port: Some(9),
                connection_uri: uri.map(str::to_string),
                ..Default::default()
            }
        })
    };
    write(
        "connections.json",
        &json!([
            connection("all", None),
            connection("uri", Some("mysql://127.0.0.1:9"))
        ]),
    );
    for (id, suggested) in [("all", true), ("uri", false)] {
        let (code, message) = call(
            OBJECTS_TOOL,
            json!({ "connection_id": id, "kind": "table" }),
        )
        .await
        .unwrap_err();
        assert_eq!(code, -32000, "{id}: {message}");
        assert!(message.contains("no database selected"), "{id}: {message}");
        assert_eq!(
            message.contains("Pass 'database'"),
            suggested,
            "{id}: {message}"
        );
    }
}

#[tokio::test]
async fn a_cursor_does_not_outlive_access_to_the_connection() {
    if !isolated("a_cursor_does_not_outlive_access_to_the_connection").await {
        return;
    }
    let mut arguments = json!({ "connection_id": "warehouse", "kind": "view", "schema": "reporting", "page_size": 1 });
    let first = read(OBJECTS_TOOL, arguments.clone()).await;
    arguments["cursor"] = first["next_cursor"].clone();
    assert_eq!(
        names(&read(OBJECTS_TOOL, arguments.clone()).await),
        ["costs"]
    );

    write(
        "config.json",
        &json!({ "mcpDisabledConnections": ["warehouse"] }),
    );
    for tool in [SCHEMAS_TOOL, OBJECTS_TOOL] {
        let (_, message) = call(tool, arguments.clone()).await.unwrap_err();
        assert!(message.contains("Connection not found"), "{message}");
    }
}

#[tokio::test]
async fn the_first_selected_database_is_the_default() {
    if !isolated("the_first_selected_database_is_the_default").await {
        return;
    }
    let mut arguments =
        json!({ "connection_id": "flat-multiple", "kind": "table", "page_size": 1 });
    let first = read(OBJECTS_TOOL, arguments.clone()).await;
    assert_eq!(names(&first), ["sales_a"]);

    // Naming the default database continues the same list.
    arguments["cursor"] = first["next_cursor"].clone();
    assert_eq!(
        names(&read(OBJECTS_TOOL, arguments.clone()).await),
        ["sales_b"]
    );
    arguments["database"] = json!("sales");
    assert_eq!(
        names(&read(OBJECTS_TOOL, arguments.clone()).await),
        ["sales_b"]
    );
    arguments["database"] = json!("archive");
    refused(OBJECTS_TOOL, arguments.clone(), "another list").await;

    // Another database becomes the default between two pages.
    save_connections(&["archive", "sales"]);
    arguments["database"] = Value::Null;
    refused(OBJECTS_TOOL, arguments.clone(), "another list").await;
    arguments["cursor"] = Value::Null;
    assert_eq!(names(&read(OBJECTS_TOOL, arguments).await), ["archive_a"]);
}

#[tokio::test]
async fn a_cursor_belongs_to_the_default_database_when_none_is_selected() {
    if !isolated("a_cursor_belongs_to_the_default_database_when_none_is_selected").await {
        return;
    }
    let save = |default_database: &str| {
        let connection = |id: &str, driver: &str| {
            json!({
                "id": id,
                "name": id,
                "params": ConnectionParams {
                    driver: driver.to_string(),
                    database: DatabaseSelection::Single(String::new()),
                    default_database: Some(default_database.to_string()),
                    ..Default::default()
                }
            })
        };
        write(
            "connections.json",
            &json!([connection("flat", FLAT), connection("warehouse", WAREHOUSE)]),
        );
    };
    save("sales");
    let mut objects = json!({ "connection_id": "flat", "kind": "table", "page_size": 1 });
    let mut schemas = json!({ "connection_id": "warehouse", "page_size": 1 });
    let first = read(OBJECTS_TOOL, objects.clone()).await;
    assert_eq!(names(&first), ["sales_a"]);
    objects["cursor"] = first["next_cursor"].clone();
    schemas["cursor"] = read(SCHEMAS_TOOL, schemas.clone()).await["next_cursor"].clone();

    // The same database continues the list, however it is written.
    save(" sales ");
    assert_eq!(
        names(&read(OBJECTS_TOOL, objects.clone()).await),
        ["sales_b"]
    );
    read(SCHEMAS_TOOL, schemas.clone()).await;

    save("archive");
    refused(OBJECTS_TOOL, objects, "another list").await;
    refused(SCHEMAS_TOOL, schemas.clone(), "another list").await;

    // A blank default is the maintenance database on a PostgreSQL engine.
    save("");
    schemas["cursor"] = Value::Null;
    schemas["cursor"] = read(SCHEMAS_TOOL, schemas.clone()).await["next_cursor"].clone();
    save("postgres");
    read(SCHEMAS_TOOL, schemas).await;
}

#[tokio::test]
async fn a_cursor_of_another_list_is_refused_before_the_driver_reads() {
    if !isolated("a_cursor_of_another_list_is_refused_before_the_driver_reads").await {
        return;
    }
    let schemas = read(
        SCHEMAS_TOOL,
        json!({ "connection_id": "warehouse", "page_size": 1 }),
    )
    .await;
    // Reading an unknown schema would give a catalog error instead.
    refused(
        OBJECTS_TOOL,
        json!({ "connection_id": "warehouse", "kind": "view", "schema": "missing", "cursor": schemas["next_cursor"] }),
        "another list",
    )
    .await;

    let objects = read(
        OBJECTS_TOOL,
        json!({ "connection_id": "warehouse", "kind": "view", "schema": "reporting", "page_size": 1 }),
    )
    .await;
    // Every read of this plugin fails.
    let mut manifest = test_manifest();
    manifest.id = WAREHOUSE.to_string();
    manifest.capabilities.schemas = true;
    register_driver(test_driver_with_manifest(manifest, |_| {
        Err("the driver was read".to_string())
    }))
    .await;
    refused(
        SCHEMAS_TOOL,
        json!({ "connection_id": "warehouse", "cursor": objects["next_cursor"] }),
        "another list",
    )
    .await;
}

#[tokio::test]
async fn a_sqlite_file_is_browsed_without_a_schema() {
    if !isolated("a_sqlite_file_is_browsed_without_a_schema").await {
        return;
    }
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(paths::get_app_config_dir().join("shop.sqlite"))
                .create_if_missing(true),
        )
        .await
        .unwrap();
    for sql in [
        "CREATE TABLE orders (id INTEGER)",
        "CREATE VIEW \"open orders\" AS SELECT id FROM orders",
    ] {
        sqlx::query(sql).execute(&pool).await.unwrap();
    }
    pool.close().await;

    let schemas = read(SCHEMAS_TOOL, json!({ "connection_id": "shop" })).await;
    assert_eq!(schemas["supports_schemas"], false);
    assert_eq!(schemas["object_kinds"], json!(["table", "view"]));
    let views = read(
        OBJECTS_TOOL,
        json!({ "connection_id": "shop", "kind": "view" }),
    )
    .await;
    assert_eq!(views["schema"], Value::Null);
    assert_eq!(views["objects"][0]["qualified_name"], "\"open orders\"");
}
