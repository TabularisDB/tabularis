use super::*;
use crate::drivers::driver_trait::{DriverCapabilities, NativeBackupCapability, SqlDialect};
use serde_json::json;
use std::io::Cursor;
use std::sync::Mutex as StdMutex;
use std::time::Duration;

#[test]
fn database_sql_capabilities_ignore_legacy_native_backup_boolean() {
    let capabilities: DatabaseSqlCapabilities = serde_json::from_value(json!({
        "format": "sql",
        "native_backup": true,
        "create_database": true,
        "requires_empty_target": true,
        "target_label": "Path"
    }))
    .unwrap();
    assert_eq!(capabilities.native_backup, None);

    let capabilities: DatabaseSqlCapabilities = serde_json::from_value(json!({
        "format": "sql",
        "native_backup": false,
        "create_database": false,
        "requires_empty_target": false,
        "target_label": "Path"
    }))
    .unwrap();
    assert_eq!(capabilities.native_backup, None);

    let capabilities: DatabaseSqlCapabilities = serde_json::from_value(json!({
        "format": "sql",
        "native_backup": {
            "format": "opaque",
            "extension": "bin",
            "label": "Opaque backup (.bin)"
        },
        "create_database": true,
        "requires_empty_target": true,
        "target_label": "Path"
    }))
    .unwrap();
    assert_eq!(
        capabilities
            .native_backup
            .as_ref()
            .map(|native| native.format.as_str()),
        Some("opaque")
    );
}

#[test]
fn native_backup_extension_rejects_path_components() {
    assert_eq!(file_extension("bin").unwrap(), "bin");
    assert_eq!(file_extension(".fbk").unwrap(), "fbk");
    assert_eq!(file_extension("  SQLITE3 ").unwrap(), "SQLITE3");
    for invalid in [
        "",
        ".",
        "..",
        "../x",
        "a/b",
        "a\\b",
        "foo.bar",
        "bin with space",
        "thisextensionistoolong",
    ] {
        assert!(file_extension(invalid).is_err(), "{invalid}");
    }
}

#[test]
fn resolve_dump_format_rejects_unsafe_native_extension() {
    let capabilities = DatabaseSqlCapabilities {
        format: "sql".into(),
        native_backup: Some(NativeBackupCapability {
            format: "opaque".into(),
            extension: "../evil".into(),
            label: "Opaque backup".into(),
            description: None,
        }),
        create_database: true,
        requires_empty_target: true,
        target_label: "Path".into(),
    };
    let options = DumpOptions {
        format: Some("opaque".into()),
        structure: true,
        data: true,
        tables: None,
    };
    assert!(resolve_dump_format(&options, Some(&capabilities))
        .unwrap_err()
        .contains("extension is invalid"));
}

#[tokio::test]
async fn native_backup_negotiates_support_and_transfers_binary_without_sql_fallback() {
    let _registry_guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    use crate::drivers::sqlite::SqliteDriver;
    let directory = tempfile::tempdir().unwrap();
    let supported = Arc::new(AtomicBool::new(true));
    let advertised = supported.clone();
    let mut manifest = SqliteDriver::new().manifest().clone();
    manifest.id = format!("native-backup-{}", Uuid::new_v4());
    manifest.is_builtin = false;
    let params = ConnectionParams {
        driver: manifest.id.clone(),
        ..Default::default()
    };
    let binary = [0, 2, 4, 255, 128, 0];
    let drv = crate::plugins::driver::test_driver_with_manifest(manifest, move |request| {
        match request.method.as_str() {
            "get_database_sql_capabilities" => Ok(json!({
                "format":"sql",
                "native_backup": advertised.load(Ordering::SeqCst).then_some(json!({
                    "format":"opaque",
                    "extension":"bin",
                    "label":"Opaque backup (.bin)"
                })),
                "create_database":true,
                "requires_empty_target":true,
                "target_label":"Path"
            })),
            "export_database_sql" => {
                assert_eq!(request.params["options"]["format"], "opaque");
                fs::write(request.params["file_path"].as_str().unwrap(), binary).unwrap();
                Ok(json!({"rows":0,"tables":0}))
            }
            "import_database_sql" => {
                assert_eq!(request.params["create_database"], true);
                assert_eq!(
                    fs::read(request.params["file_path"].as_str().unwrap()).unwrap(),
                    binary
                );
                Ok(json!({"statements":0}))
            }
            method => panic!("Native transfer must not fall through to {method}"),
        }
    });
    crate::drivers::registry::register_driver(drv).await;
    let runtime = RuntimeContext::new(
        Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            directory.path().into(),
            directory.path().into(),
        )),
        Arc::new(RecordingEvents::default()),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    );
    let path = directory.path().join("opaque-file.tmp");
    let options = DumpOptions {
        format: Some("opaque".into()),
        structure: true,
        data: true,
        tables: None,
    };
    write_dump(
        &runtime,
        None,
        "native",
        &path,
        &params,
        &params.driver,
        None,
        &options,
    )
    .await
    .unwrap();
    assert_eq!(fs::read(&path).unwrap(), binary);
    execute_import(
        &runtime,
        None,
        &path,
        "opaque-file.tmp",
        "native",
        &params,
        &params.driver,
        None,
        true,
    )
    .await
    .unwrap();
    supported.store(false, Ordering::SeqCst);
    assert!(write_dump(
        &runtime,
        None,
        "native",
        &path,
        &params,
        &params.driver,
        None,
        &options
    )
    .await
    .unwrap_err()
    .contains("does not support"));
    assert_eq!(fs::read(&path).unwrap(), binary);
    crate::drivers::registry::unregister_driver(&params.driver).await;
}

#[tokio::test]
async fn database_sql_plugin_transfers_whole_files_without_metadata_or_sql_splitting() {
    let _registry_guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    use crate::drivers::sqlite::SqliteDriver;
    let directory = tempfile::tempdir().unwrap();
    let failure = Arc::new(AtomicBool::new(false));
    let export_failure = failure.clone();
    let mut manifest = SqliteDriver::new().manifest().clone();
    manifest.id = format!("whole-database-{}", Uuid::new_v4());
    manifest.is_builtin = false;
    let params = ConnectionParams {
        driver: manifest.id.clone(),
        ..Default::default()
    };
    let drv = crate::plugins::driver::test_driver_with_manifest(manifest, move |request| {
        assert_eq!(
            request.params["params"]["driver"]
                .as_str()
                .unwrap()
                .starts_with("whole-database-"),
            true
        );
        let path = request.params["file_path"].as_str().unwrap();
        match request.method.as_str() {
            "export_database_sql" => {
                assert_eq!(request.params["options"]["structure"], true);
                fs::write(path, "CREATE PROCEDURE P AS BEGIN SUSPEND; END;\n").unwrap();
                if export_failure.load(Ordering::SeqCst) {
                    return Err("source snapshot failed".into());
                }
                Ok(json!({"rows": 12, "tables": 2}))
            }
            "import_database_sql" => {
                assert_eq!(request.params["create_database"], true);
                assert!(fs::read_to_string(path)
                    .unwrap()
                    .contains("BEGIN SUSPEND; END"));
                Ok(json!({"statements": 7}))
            }
            method => panic!("Whole-file transfer must not call {method}"),
        }
    });
    crate::drivers::registry::register_driver(drv).await;
    let runtime = RuntimeContext::new(
        Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            directory.path().into(),
            directory.path().into(),
        )),
        Arc::new(RecordingEvents::default()),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    );
    let path = directory.path().join("database.sql");
    let options = DumpOptions {
        format: None,
        structure: true,
        data: true,
        tables: None,
    };
    write_dump(
        &runtime,
        None,
        "test",
        &path,
        &params,
        &params.driver,
        None,
        &options,
    )
    .await
    .unwrap();
    let previous = fs::read(&path).unwrap();
    execute_import(
        &runtime,
        None,
        &path,
        "database.sql",
        "test",
        &params,
        &params.driver,
        None,
        true,
    )
    .await
    .unwrap();
    failure.store(true, Ordering::SeqCst);
    assert!(write_dump(
        &runtime,
        None,
        "test",
        &path,
        &params,
        &params.driver,
        None,
        &options
    )
    .await
    .unwrap_err()
    .contains("source snapshot failed"));
    assert_eq!(fs::read(&path).unwrap(), previous);
    assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    crate::drivers::registry::unregister_driver(&params.driver).await;
}

#[tokio::test]
async fn database_creation_never_falls_through_to_the_generic_importer() {
    let _registry_guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    use crate::drivers::sqlite::SqliteDriver;
    let directory = tempfile::tempdir().unwrap();
    let mut manifest = SqliteDriver::new().manifest().clone();
    manifest.id = format!("old-database-{}", Uuid::new_v4());
    manifest.is_builtin = false;
    let params = ConnectionParams {
        driver: manifest.id.clone(),
        ..Default::default()
    };
    let drv = crate::plugins::driver::test_driver_with_manifest(manifest, |request| {
        assert_eq!(request.method, "import_database_sql");
        Ok(serde_json::Value::Null)
    });
    crate::drivers::registry::register_driver(drv).await;
    let runtime = RuntimeContext::new(
        Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            directory.path().into(),
            directory.path().into(),
        )),
        Arc::new(RecordingEvents::default()),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    );
    let path = directory.path().join("ordinary.sql");
    fs::write(&path, "DROP TABLE existing_data;").unwrap();
    assert!(execute_import(
        &runtime,
        None,
        &path,
        "ordinary.sql",
        "test",
        &params,
        &params.driver,
        None,
        true
    )
    .await
    .unwrap_err()
    .contains("does not support creating"));
    crate::drivers::registry::unregister_driver(&params.driver).await;
}

#[tokio::test]
async fn database_dump_uses_plugin_renderer_and_preserves_previous_file_on_failure() {
    let _registry_guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    use crate::drivers::sqlite::SqliteDriver;
    let directory = tempfile::tempdir().unwrap();
    let failure = Arc::new(AtomicBool::new(false));
    let renderer_failure = failure.clone();
    let mut manifest = SqliteDriver::new().manifest().clone();
    manifest.id = format!("dump-renderer-{}", Uuid::new_v4());
    manifest.is_builtin = false;
    let params = ConnectionParams {
        driver: manifest.id.clone(),
        ..Default::default()
    };
    let drv = crate::plugins::driver::test_driver_with_manifest(manifest, move |request| {
        match request.method.as_str() {
            "export_database_sql" => Ok(serde_json::Value::Null),
            "get_tables" => Ok(json!([])),
            "execute_query" => Ok(
                json!({"columns":["payload"],"rows":[["BLOB:2:application/octet-stream:AP8="]],"affected_rows":0,"pagination":null}),
            ),
            "render_insert_statements" => {
                assert_eq!(request.params["columns"], json!(["payload"]));
                assert_eq!(
                    request.params["rows"][0][0],
                    "BLOB:2:application/octet-stream:AP8="
                );
                if renderer_failure.load(Ordering::SeqCst) {
                    return Err("renderer failed".into());
                }
                Ok(json!(["INSERT INTO items (payload) VALUES (x'00ff')"]))
            }
            method => panic!("unexpected method {method}"),
        }
    });
    crate::drivers::registry::register_driver(drv).await;
    let runtime = RuntimeContext::new(
        Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            directory.path().into(),
            directory.path().into(),
        )),
        Arc::new(RecordingEvents::default()),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    );
    let path = directory.path().join("dump.sql");
    fs::write(&path, "previous backup").unwrap();
    let options = DumpOptions {
        format: None,
        structure: false,
        data: true,
        tables: Some(vec!["items".into()]),
    };
    write_dump(
        &runtime,
        None,
        "test",
        &path,
        &params,
        &params.driver,
        None,
        &options,
    )
    .await
    .unwrap();
    let previous = fs::read_to_string(&path).unwrap();
    assert!(previous.contains("INSERT INTO items (payload) VALUES (x'00ff');"));
    assert!(!previous.contains("BLOB:"));
    failure.store(true, Ordering::SeqCst);
    let error = write_dump(
        &runtime,
        None,
        "test",
        &path,
        &params,
        &params.driver,
        None,
        &options,
    )
    .await
    .unwrap_err();
    assert!(error.contains("renderer failed"), "{error}");
    assert_eq!(fs::read_to_string(&path).unwrap(), previous);
    assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    crate::drivers::registry::unregister_driver(&params.driver).await;
}

#[tokio::test]
async fn database_dump_retains_fallback_when_plugin_has_no_renderer() {
    use crate::drivers::sqlite::SqliteDriver;
    let directory = tempfile::tempdir().unwrap();
    let mut manifest = SqliteDriver::new().manifest().clone();
    manifest.is_builtin = false;
    let drv: Arc<dyn DatabaseDriver> = Arc::new(crate::plugins::driver::test_driver_with_manifest(
        manifest,
        |request| match request.method.as_str() {
            "execute_query" => Ok(
                json!({"columns":["value"],"rows":[["O'Reilly"],[null]],"affected_rows":0,"pagination":null}),
            ),
            "get_columns" => Ok(json!([])),
            "render_insert_statements" => Err("Method not found (-32601)".into()),
            method => panic!("unexpected method {method}"),
        },
    ));
    let params = ConnectionParams::default();
    let dialect = DumpDialect::from_capabilities("test", &drv.manifest().capabilities);
    let path = directory.path().join("fallback.sql");
    let mut writer = BufWriter::new(File::create(&path).unwrap());
    export_table_data(&mut writer, &drv, &params, "test", &dialect, "items", None)
        .await
        .unwrap();
    writer.flush().unwrap();
    let sql = fs::read_to_string(path).unwrap();
    assert!(sql.contains("O''Reilly"), "{sql}");
    assert!(sql.contains("NULL"), "{sql}");
}

#[tokio::test]
async fn postgres_plugin_dump_reads_server_text_from_one_released_session() {
    use crate::drivers::sqlite::SqliteDriver;
    let directory = tempfile::tempdir().unwrap();
    let mut manifest = SqliteDriver::new().manifest().clone();
    manifest.is_builtin = false;
    manifest.capabilities.sql_dialect = Some(SqlDialect::Postgres);
    manifest.capabilities.table_copy = true;
    let calls = Arc::new(StdMutex::new(Vec::<(String, serde_json::Value)>::new()));
    let fail_second_page = Arc::new(AtomicBool::new(false));
    let (seen, failing) = (calls.clone(), fail_second_page.clone());
    let column = |name: &str, data_type: &str| {
        json!({"name": name, "data_type": data_type, "is_pk": false,
               "is_nullable": true, "is_auto_increment": false})
    };
    let columns = json!([column("tags", "ARRAY"), column("code", "character")]);
    let drv: Arc<dyn DatabaseDriver> = Arc::new(crate::plugins::driver::test_driver_with_manifest(
        manifest,
        move |request| {
            seen.lock()
                .unwrap()
                .push((request.method.clone(), request.params.clone()));
            match request.method.as_str() {
                "get_columns" => Ok(columns.clone()),
                "read_rows" if request.params["page"] == 1 => Ok(json!({
                    "columns": [], "rows": [["{1,NULL}", "a "]], "has_more": true
                })),
                "read_rows" if failing.load(Ordering::SeqCst) => Err("page lost".into()),
                "read_rows" => Ok(json!({
                    "columns": [], "rows": [[null, "O'Reilly"]], "has_more": false
                })),
                "release_session" => Ok(serde_json::Value::Null),
                method => panic!("unexpected method {method}"),
            }
        },
    ));
    let params = ConnectionParams::default();
    let dialect = DumpDialect::from_capabilities("test", &drv.manifest().capabilities);
    let path = directory.path().join("snapshot.sql");
    let released = || async {
        // The session is released from a spawned task.
        for _ in 0..100 {
            tokio::task::yield_now().await;
        }
        let calls = calls.lock().unwrap();
        calls
            .iter()
            .filter(|(method, _)| method == "release_session")
            .map(|(_, params)| params["session_id"].clone())
            .collect::<Vec<_>>()
    };

    let mut writer = BufWriter::new(File::create(&path).unwrap());
    export_table_data(&mut writer, &drv, &params, "test", &dialect, "items", None)
        .await
        .unwrap();
    writer.flush().unwrap();
    assert_eq!(
        fs::read_to_string(&path).unwrap().trim_end(),
        r#"INSERT INTO "items" ("tags", "code") VALUES ('{1,NULL}', 'a '), (NULL, 'O''Reilly');"#
    );
    let pages: Vec<serde_json::Value> = calls
        .lock()
        .unwrap()
        .iter()
        .filter(|(method, _)| method == "read_rows")
        .map(|(_, params)| params.clone())
        .collect();
    assert_eq!(
        pages[0]["query"],
        r#"SELECT "tags"::text, "code" FROM "items""#
    );
    assert_eq!(pages[0]["session_id"], pages[1]["session_id"]);
    assert_eq!(released().await, [pages[0]["session_id"].clone()]);

    fail_second_page.store(true, Ordering::SeqCst);
    let error = export_table_data(&mut writer, &drv, &params, "test", &dialect, "items", None)
        .await
        .unwrap_err();
    assert!(error.contains("page lost"), "{error}");
    assert_eq!(released().await.len(), 2);
}

#[derive(Default)]
struct RecordingEvents {
    scoped: StdMutex<Vec<(Uuid, String, serde_json::Value)>>,
}

impl crate::runtime::events::RuntimeEvents for RecordingEvents {
    fn emit(&self, _event: &str, _payload: serde_json::Value) -> Result<(), String> {
        Ok(())
    }

    fn emit_to(
        &self,
        session_id: Uuid,
        event: &str,
        payload: serde_json::Value,
    ) -> Result<(), String> {
        self.scoped
            .lock()
            .unwrap()
            .push((session_id, event.to_string(), payload));
        Ok(())
    }
}

fn dialect_rules(dialect: SqlDialect) -> SqlScanRules {
    let capabilities = DriverCapabilities {
        sql_dialect: Some(dialect),
        identifier_quote: if dialect == SqlDialect::Mysql {
            "`".into()
        } else {
            "\"".into()
        },
        ..Default::default()
    };
    SqlScanRules::new(
        &SqlSyntax::resolve(&capabilities),
        &DumpDialect::from_capabilities("test", &capabilities),
    )
}

fn split_script(script: &str, dialect: SqlDialect) -> Vec<String> {
    let mut stream =
        SqlStatementStream::new(Cursor::new(script.as_bytes()), dialect_rules(dialect));
    stream.delimiter_command = dialect == SqlDialect::Mysql;
    std::iter::from_fn(|| stream.next_statement().unwrap()).collect()
}

#[test]
fn reads_the_triggers_and_routines_of_a_mysqldump_file() {
    let trigger = "/*!50003 CREATE*/ /*!50017 DEFINER=`root`@`localhost`*/ /*!50003 TRIGGER `log_stock` AFTER UPDATE ON `products` FOR EACH ROW BEGIN\n  -- don't log the same value; it's noise\n\n  /* only changes; */\n  INSERT INTO log VALUES (OLD.id, 'was;;');\nEND */";
    let procedure =
        "CREATE DEFINER=`root`@`localhost` PROCEDURE `restock`(IN n INT)\nBEGIN\n  -- all of them\n\n  UPDATE products SET stock = stock + n;\nEND";
    let script = format!(
        "UNLOCK TABLES;\n/*!50003 SET sql_mode = '' */ ;\nDELIMITER ;;\n{trigger};;\nDELIMITER ;\n\n--\n-- Dumping routines\n--\nDELIMITER ;;\n{procedure} ;;\nDELIMITER ;\n/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;\n\n-- Dump completed\n"
    );
    assert_eq!(
        split_script(&script, SqlDialect::Mysql),
        [
            "UNLOCK TABLES;",
            "/*!50003 SET sql_mode = '' */ ;",
            trigger,
            procedure,
            "/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;",
        ]
    );
}

#[test]
fn a_custom_delimiter_ends_statements_anywhere_on_a_line() {
    let script = "# Routines\n/* by hand */\ndelimiter //\nSELECT 1// SELECT '//;' // -- done\n//\nCREATE PROCEDURE p()\r\nBEGIN\r\n  SELECT 2;\r\nEND;\r\n//\r\nDELIMITER ;\r\nSELECT 3;\r\n";
    assert_eq!(
        split_script(script, SqlDialect::Mysql),
        [
            "SELECT 1",
            "SELECT '//;'",
            "CREATE PROCEDURE p()\r\nBEGIN\r\n  SELECT 2;\r\nEND;",
            "SELECT 3;",
        ]
    );
}

#[test]
fn a_custom_delimiter_may_be_quoted() {
    for quote in ["'", "\"", "`"] {
        let script = format!(
            "DELIMITER {quote}//{quote}\nSELECT 1; //\nDELIMITER {quote};{quote}\nSELECT 2;\nSELECT 3;\n"
        );
        assert_eq!(
            split_script(&script, SqlDialect::Mysql),
            ["SELECT 1;", "SELECT 2;", "SELECT 3;"],
            "{quote}"
        );
    }
}

#[test]
fn delimiter_is_a_command_only_between_statements_of_mysql_scripts() {
    let value = "INSERT INTO notes VALUES ('\nDELIMITER //\n');";
    assert_eq!(
        split_script(&format!("{value}\nSELECT 1;\n"), SqlDialect::Mysql),
        [value, "SELECT 1;"]
    );
    let column = "CREATE TABLE exports (\n  delimiter char(1)\n);";
    assert_eq!(split_script(column, SqlDialect::Mysql), [column]);
    assert_eq!(
        split_script("DELIMITER //\nSELECT 1;\n", SqlDialect::Postgres),
        ["DELIMITER //\nSELECT 1;"]
    );
}

#[test]
fn keeps_every_line_of_a_text_value() {
    let insert = "INSERT INTO posts VALUES (1, 'Hello,\r\n\r\nit''s closed;\n\n-- \nAnna;\n');";
    for dialect in [SqlDialect::Mysql, SqlDialect::Sqlite, SqlDialect::Postgres] {
        let script = format!("-- Data for table posts\n{insert}\n\nSELECT 1;\n");
        assert_eq!(
            split_script(&script, dialect),
            [insert, "SELECT 1;"],
            "{dialect:?}"
        );
    }
}

#[test]
fn reads_backslashes_in_values_as_the_dialect_does() {
    let mysql = "INSERT INTO t VALUES ('it\\'s;\n\n', 'C:\\\\');";
    assert_eq!(
        split_script(&format!("{mysql}\nSELECT 1;"), SqlDialect::Mysql),
        [mysql, "SELECT 1;"]
    );
    let sqlite = "INSERT INTO t VALUES ('C:\\');";
    assert_eq!(
        split_script(&format!("{sqlite}\nSELECT 1;"), SqlDialect::Sqlite),
        [sqlite, "SELECT 1;"]
    );
}

#[test]
fn comments_neither_open_a_value_nor_end_a_statement() {
    let script = "/* Don't edit;\n\n-- generated */\nCREATE TABLE t (\n  a INT, -- user's id;\n  -- it's skipped\n  b INT\n); -- isn't kept open\nSELECT 1;\n";
    assert_eq!(
        split_script(script, SqlDialect::Mysql),
        [
            "/* Don't edit;\n\n-- generated */\nCREATE TABLE t (\n  a INT, -- user's id;\n  b INT\n); -- isn't kept open",
            "SELECT 1;"
        ]
    );
}

#[test]
fn a_block_comment_after_the_semicolon_stays_with_its_statement() {
    let script = "SELECT 1; /* open;\n\ncomment */\nSELECT 2;\n";
    for dialect in [SqlDialect::Mysql, SqlDialect::Sqlite, SqlDialect::Postgres] {
        assert_eq!(
            split_script(script, dialect),
            ["SELECT 1; /* open;\n\ncomment */", "SELECT 2;"],
            "{dialect:?}"
        );
    }
}

#[test]
fn keeps_a_dollar_quoted_function_body_together() {
    let function = "CREATE FUNCTION f() RETURNS int AS $$\nBEGIN\n\n  -- it's one\n  RETURN 1;\nEND;\n$$ LANGUAGE plpgsql;";
    assert_eq!(
        split_script(&format!("{function}\nSELECT 1;\n"), SqlDialect::Postgres),
        [function, "SELECT 1;"]
    );
}

#[test]
fn keeps_the_body_of_a_sqlite_trigger_together() {
    let first = "CREATE TEMP TRIGGER \"a;\" AFTER UPDATE ON t WHEN new.a = 'END;'\n\
                 BEGIN\n\
                 -- two statements;\n\
                 \n\
                 UPDATE t SET b = CASE WHEN a > 0 THEN 1 ELSE 0 END;\n\
                 DELETE FROM \"end\";\n\
                 END -- done\n\
                 ;";
    let second = "create trigger b after insert on t begin select 1; end;";
    let table = "CREATE TABLE trigger_log (\"end\" TEXT);";
    let script = format!("{table}\n{first}\n{second}\n-- note\n{table}\nSELECT 1;\n");
    assert_eq!(
        split_script(&script, SqlDialect::Sqlite),
        [table, first, second, table, "SELECT 1;"]
    );
}

#[test]
fn streams_sql_statements_and_ignores_line_comments() {
    let input = Cursor::new(
        b"-- dump header\nCREATE TABLE users (id INTEGER);\n\nINSERT INTO users VALUES (1);\n"
            .to_vec(),
    );
    let mut stream =
        SqlStatementStream::new(BufReader::new(input), dialect_rules(SqlDialect::Sqlite));

    assert_eq!(
        stream.next_statement().unwrap().as_deref(),
        Some("CREATE TABLE users (id INTEGER);")
    );
    assert_eq!(
        stream.next_statement().unwrap().as_deref(),
        Some("INSERT INTO users VALUES (1);")
    );
    assert_eq!(stream.next_statement().unwrap(), None);
}

#[test]
fn oracle_import_preserves_statement_boundaries() {
    let capabilities = DriverCapabilities {
        sql_dialect: Some(crate::drivers::driver_trait::SqlDialect::Oracle),
        ..Default::default()
    };
    let cases: &[(&str, &[&str])] = &[
        ("UPDATE t SET n = 8\n/\n2;", &["UPDATE t SET n = 8\n/\n2"]),
        (
            "UPDATE t SET n = 8\n/\ncall LOG ERRORS INTO err$_t REJECT LIMIT UNLIMITED;",
            &["UPDATE t SET n = 8\n/\ncall LOG ERRORS INTO err$_t REJECT LIMIT UNLIMITED"],
        ),
        (
            "UPDATE t SET n = 8\r\n/\r\nCALL /* divisor */\r\nLOG ERRORS;",
            &["UPDATE t SET n = 8\r\n/\r\nCALL /* divisor */\r\nLOG ERRORS"],
        ),
        (
            "SELECT 1 FROM dual\n/\nCALL log /* routine */\n(42);",
            &["SELECT 1 FROM dual", "CALL log /* routine */\n(42)"],
        ),
        (
            "SELECT 1 FROM dual\n/\nCALL pkg.proc();",
            &["SELECT 1 FROM dual", "CALL pkg.proc()"],
        ),
        ("UPDATE t SET n = 8\n/\ncommit", &["UPDATE t SET n = 8\n/\ncommit"]),
        (
            "UPDATE t SET n = 8\n/\ncommit\n/\n2;",
            &["UPDATE t SET n = 8\n/\ncommit\n/\n2"],
        ),
        (
            "UPDATE t SET n = 8\n/\ncall WHERE id = 1;",
            &["UPDATE t SET n = 8\n/\ncall WHERE id = 1"],
        ),
        (
            "UPDATE t SET n = 8\n/\ncommit;\n/\nCOMMIT;",
            &["UPDATE t SET n = 8\n/\ncommit", "COMMIT"],
        ),
        (
            "UPDATE t SET n = 1\n/\nANALYZE /* next\n*/ TABLE t COMPUTE STATISTICS;",
            &["UPDATE t SET n = 1", "ANALYZE /* next\n*/ TABLE t COMPUTE STATISTICS"],
        ),
        (
            "UPDATE t SET n = 1\n/\nANALYZE TABLE t COMPUTE STATISTICS;",
            &["UPDATE t SET n = 1", "ANALYZE TABLE t COMPUTE STATISTICS"],
        ),
        (
            "UPDATE t SET n = 8\n/\nmerge + 1;\nUPDATE t SET n = 8\n/\nrollback;",
            &["UPDATE t SET n = 8\n/\nmerge + 1", "UPDATE t SET n = 8\n/\nrollback"],
        ),
        (
            "SELECT 1 FROM dual\n/\nBEGIN NULL; END;\nSELECT 2 FROM dual;",
            &["SELECT 1 FROM dual", "BEGIN NULL; END;", "SELECT 2 FROM dual"],
        ),
        (
            "SELECT 1 FROM dual\n/\nAUDIT SELECT TABLE;\nNOAUDIT SELECT TABLE;\nSET TRANSACTION READ ONLY;",
            &["SELECT 1 FROM dual", "AUDIT SELECT TABLE", "NOAUDIT SELECT TABLE", "SET TRANSACTION READ ONLY"],
        ),
        ("SELECT a#b FROM t;", &["SELECT a#b FROM t"]),
        (
            "UPDATE t SET n = 8\n/\n-- divisor\nCASE WHEN n = 0 THEN 2 ELSE n END;",
            &["UPDATE t SET n = 8\n/\n-- divisor\nCASE WHEN n = 0 THEN 2 ELSE n END"],
        ),
        (
            "INSERT INTO t VALUES (1)\n / \n-- next\nINSERT INTO t VALUES (2)\r/\r",
            &["INSERT INTO t VALUES (1)", "-- next\nINSERT INTO t VALUES (2)"],
        ),
        (
            "INSERT INTO t VALUES (1)\n/\n/* next\n*/ INSERT INTO t VALUES (2);",
            &["INSERT INTO t VALUES (1)", "/* next\n*/ INSERT INTO t VALUES (2)"],
        ),
        (
            "CREATE AND COMPILE JAVA SOURCE NAMED \"Demo\" AS\npublic class Demo {}\n/\nSELECT 1 FROM dual;",
            &["CREATE AND COMPILE JAVA SOURCE NAMED \"Demo\" AS\npublic class Demo {}", "SELECT 1 FROM dual"],
        ),
        (
            "CREATE JAVA RESOURCE NAMED \"resource\" USING BFILE (dir, 'name')\n/\nANALYZE TABLE t COMPUTE STATISTICS;",
            &["CREATE JAVA RESOURCE NAMED \"resource\" USING BFILE (dir, 'name')", "ANALYZE TABLE t COMPUTE STATISTICS"],
        ),
        (
            "CREATE OR REPLACE AND RESOLVE JAVA CLASS USING BFILE (dir, 'Demo.class')\n/\nSELECT 1 FROM dual;",
            &["CREATE OR REPLACE AND RESOLVE JAVA CLASS USING BFILE (dir, 'Demo.class')", "SELECT 1 FROM dual"],
        ),
        (
            "DECLARE n NUMBER := CASE WHEN 1=1 THEN 1 ELSE 2 END; BEGIN NULL; END;\nBEGIN NULL; END;",
            &["DECLARE n NUMBER := CASE WHEN 1=1 THEN 1 ELSE 2 END; BEGIN NULL; END;", "BEGIN NULL; END;"],
        ),
        (
            "DECLARE PROCEDURE p IS BEGIN NULL; END; BEGIN p; END;\nBEGIN NULL; END;",
            &["DECLARE PROCEDURE p IS BEGIN NULL; END; BEGIN p; END;", "BEGIN NULL; END;"],
        ),
        (
            "<<outer_block>> DECLARE PROCEDURE p; PROCEDURE p IS FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END f; BEGIN IF f = 1 THEN NULL; END IF; END p; BEGIN p; END outer_block; SELECT 1 FROM dual;",
            &["<<outer_block>> DECLARE PROCEDURE p; PROCEDURE p IS FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END f; BEGIN IF f = 1 THEN NULL; END IF; END p; BEGIN p; END outer_block;", "SELECT 1 FROM dual"],
        ),
        (
            "BEGIN NULL; END;\nBEGIN NULL; END;",
            &["BEGIN NULL; END;", "BEGIN NULL; END;"],
        ),
        (
            "BEGIN\n  IF x = 1 THEN BEGIN NULL; END; END IF;\n  LOOP EXIT; END LOOP;\n  x := CASE WHEN x = 1 THEN 2 ELSE 3 END;\nEND;\nSELECT 1 FROM dual;",
            &[
                "BEGIN\n  IF x = 1 THEN BEGIN NULL; END; END IF;\n  LOOP EXIT; END LOOP;\n  x := CASE WHEN x = 1 THEN 2 ELSE 3 END;\nEND;",
                "SELECT 1 FROM dual",
            ],
        ),
        (
            "CREATE PACKAGE BODY p AS\n PROCEDURE f IS BEGIN NULL; END;\nEND p;\n/\nSELECT 1 FROM dual;",
            &["CREATE PACKAGE BODY p AS\n PROCEDURE f IS BEGIN NULL; END;\nEND p;", "SELECT 1 FROM dual"],
        ),
        (
            "BEGIN NULL; END;\r/\rBEGIN NULL; END;\r\n/\n",
            &["BEGIN NULL; END;", "BEGIN NULL; END;"],
        ),
        (
            "SELECT 1 FROM dual; -- note\rSELECT 2 FROM dual;",
            &["SELECT 1 FROM dual", "-- note\nSELECT 2 FROM dual"],
        ),
        (
            "SELECT q'[a\r/\rb]' FROM dual;\rSELECT 'x\ry' FROM dual;",
            &["SELECT q'[a\r/\rb]' FROM dual", "SELECT 'x\ry' FROM dual"],
        ),
        (
            "<<outer_block>> BEGIN NULL; END outer_block;\nBEGIN NULL; END;",
            &["<<outer_block>> BEGIN NULL; END outer_block;", "BEGIN NULL; END;"],
        ),
        (
            "DECLARE PROCEDURE p IS BEGIN NULL; END; BEGIN p; END;\n/\nSELECT 1 FROM dual;",
            &["DECLARE PROCEDURE p IS BEGIN NULL; END; BEGIN p; END;", "SELECT 1 FROM dual"],
        ),
    ];
    for (input, expected) in cases {
        let reader = BufReader::with_capacity(1, Cursor::new(input.as_bytes()));
        let mut stream = SqlStatementStream::new(reader, dialect_rules(SqlDialect::Oracle))
            .with_capabilities(&capabilities);
        for statement in *expected {
            assert_eq!(
                stream.next_statement().unwrap().as_deref(),
                Some(*statement),
                "{input:?}"
            );
        }
        assert_eq!(stream.next_statement().unwrap(), None, "{input:?}");
    }
}

#[test]
fn oracle_import_preserves_dump_escaping_and_identifier_quotes() {
    for (quote, table, value) in [("\"", "t", "it's;ok"), ("\x60", "a;b", "ok")] {
        let capabilities = DriverCapabilities {
            identifier_quote: quote.into(),
            sql_syntax: crate::drivers::sql_syntax::SqlSyntaxDescriptor::from_value(
                &json!({"extends": "oracle", "string_escape": "backslash"}),
            ),
            ..Default::default()
        };
        let dump = DumpDialect::from_capabilities("test", &capabilities);
        let rules = SqlScanRules::new(&SqlSyntax::resolve(&capabilities), &dump);
        let insert =
            dump.insert_into_statement(None, table, &format!("({})", dump.escape_string(value)));
        let script = format!("{insert}\nSELECT 1 FROM dual;");
        let mut stream =
            SqlStatementStream::new(Cursor::new(script), rules).with_capabilities(&capabilities);
        assert_eq!(
            stream.next_statement().unwrap().as_deref(),
            Some(insert.trim_end_matches(';'))
        );
        assert_eq!(
            stream.next_statement().unwrap().as_deref(),
            Some("SELECT 1 FROM dual")
        );
        assert_eq!(stream.next_statement().unwrap(), None);
    }
}

#[test]
fn oracle_import_respects_plugin_quote_and_comment_rules() {
    let capabilities = DriverCapabilities {
        sql_syntax: crate::drivers::sql_syntax::SqlSyntaxDescriptor::from_value(
            &serde_json::json!({
                "extends": "oracle",
                "quotes": [{"open": "`", "kind": "identifier"}, {"open": "'", "kind": "string", "escape": "backslash"}],
                "nested_block_comments": true,
                "hash_comments": true
            }),
        ),
        ..Default::default()
    };
    let first = "SELECT `semi;colon`, 'it\\'s;ok' /* outer /* inner */ ; */ FROM t";
    let input = format!("{first};\n# comment;\nSELECT 2;\nSELECT 1# note; text\nFROM dual;");
    let rules = SqlScanRules::new(
        &SqlSyntax::resolve(&capabilities),
        &DumpDialect::from_capabilities("test", &capabilities),
    );
    let mut stream =
        SqlStatementStream::new(Cursor::new(input), rules).with_capabilities(&capabilities);
    assert_eq!(stream.next_statement().unwrap().as_deref(), Some(first));
    assert_eq!(
        stream.next_statement().unwrap().as_deref(),
        Some("# comment;\nSELECT 2")
    );
    assert_eq!(
        stream.next_statement().unwrap().as_deref(),
        Some("SELECT 1# note; text\nFROM dual")
    );
    assert_eq!(stream.next_statement().unwrap(), None);
}

#[test]
fn streams_oracle_packages_and_mixed_sql_without_client_delimiters() {
    let capabilities = DriverCapabilities {
        sql_dialect: Some(crate::drivers::driver_trait::SqlDialect::Oracle),
        ..Default::default()
    };
    let package = "/* exported package */\r\nCREATE OR REPLACE\r\nPACKAGE p AS\r\n  FUNCTION f RETURN NUMBER;\r\nEND p;";
    let body = "CREATE OR REPLACE PACKAGE BODY p AS\n FUNCTION f RETURN NUMBER IS\n BEGIN\n  RETURN 42;\n END;\nEND p;";
    let anonymous = "<<last_block>>\nBEGIN NULL; END last_block;";
    let input = format!(
        "{package}\r\n / \r\n{body}\n/\nCREATE TABLE t (n NUMBER); INSERT INTO t VALUES (1);\n{anonymous}"
    );
    let mut stream = SqlStatementStream::new(Cursor::new(input), dialect_rules(SqlDialect::Oracle))
        .with_capabilities(&capabilities);

    for expected in [
        package,
        body,
        "CREATE TABLE t (n NUMBER)",
        "INSERT INTO t VALUES (1)",
        anonymous,
    ] {
        assert_eq!(stream.next_statement().unwrap().as_deref(), Some(expected));
    }
    assert_eq!(stream.next_statement().unwrap(), None);
}

#[test]
fn oracle_stream_ignores_delimiters_inside_multiline_literals_and_comments() {
    let capabilities = DriverCapabilities {
        sql_dialect: Some(crate::drivers::driver_trait::SqlDialect::Oracle),
        ..Default::default()
    };
    let block = "BEGIN\n  /* comment;\n/\n  */ NULL;\n  p(nq'🦀It's text;\n/\n🦀', 'line one'';\n/\nline two');\nEND; -- finished";
    let query = "SELECT q'[;\n/\n-- text]' AS \"A;\" FROM dual";
    let with_routine =
        "WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END;\nSELECT f() FROM dual";
    let input = format!(
        "{block}\n/\n{query};\n/\n{with_routine}; -- trailing comment;\n/\n-- trailing line\n/* trailing block */\n/"
    );
    let mut stream = SqlStatementStream::new(Cursor::new(input), dialect_rules(SqlDialect::Oracle))
        .with_capabilities(&capabilities);

    for expected in [
        block,
        query,
        &format!("{with_routine} -- trailing comment;"),
    ] {
        assert_eq!(stream.next_statement().unwrap().as_deref(), Some(expected));
    }
    assert_eq!(stream.next_statement().unwrap(), None);
}

#[test]
fn finishing_a_statement_reuses_its_buffer() {
    let mut stream = SqlStatementStream::new(Cursor::new(b""), dialect_rules(SqlDialect::Sqlite));
    stream.current_statement = "\u{2003} SELECT 'é'; \n".to_owned();
    let old_buffer = stream.current_statement.as_ptr();

    let statement = stream.finish_statement().unwrap();
    assert_eq!(statement, "SELECT 'é';");
    assert_eq!(statement.as_ptr(), old_buffer);
}

#[test]
fn bounds_the_entire_oracle_unit_even_with_inner_semicolons() {
    let capabilities = DriverCapabilities {
        sql_dialect: Some(crate::drivers::driver_trait::SqlDialect::Oracle),
        ..Default::default()
    };
    let input = "BEGIN\n NULL;\n NULL;\nEND;\n/\n";
    let mut stream =
        SqlStatementStream::with_limit(Cursor::new(input), dialect_rules(SqlDialect::Oracle), 18)
            .with_capabilities(&capabilities);
    assert!(stream
        .next_statement()
        .unwrap_err()
        .contains("exceeds the 18 byte import limit"));
}

#[test]
fn bounds_each_statement_and_line_but_not_the_whole_script() {
    // Each statement is 10 bytes plus a newline; the script is far over the limit.
    let script = "SELECT 01;\n".repeat(50);
    let mut stream = SqlStatementStream::with_limit(
        BufReader::new(gzip_reader(Cursor::new(gzip(script.as_bytes())))),
        dialect_rules(SqlDialect::Sqlite),
        11,
    );
    let mut statements = 0;
    while let Some(statement) = stream.next_statement().unwrap() {
        assert_eq!(statement, "SELECT 01;");
        statements += 1;
    }
    assert_eq!(statements, 50);

    let too_long: [(&str, &[u8]); 4] = [
        ("comment without a newline", b"-- xxxxxxxxxxxxxxxxxxxx"),
        ("comment line", b"-- xxxxxxxxxxxxxxxxxxxx\nSELECT 1;\n"),
        ("one long line", b"SELECT 'xxxxxxxxxxxxxxxx';\n"),
        ("statement over several lines", b"SELECT\n1,\n2,\n3,\n4;\n"),
    ];
    for (label, input) in too_long {
        let mut stream = SqlStatementStream::with_limit(
            BufReader::new(gzip_reader(Cursor::new(gzip(input)))),
            dialect_rules(SqlDialect::Sqlite),
            11,
        );
        let error = loop {
            match stream.next_statement() {
                Ok(Some(_)) => continue,
                Ok(None) => panic!("{label}: no error"),
                Err(error) => break error,
            }
        };
        assert!(
            error.contains("exceeds the 11 byte import limit"),
            "{label}: {error}"
        );
    }

    let mut stream = SqlStatementStream::with_limit(
        Cursor::new(vec![b'S', 0xff, b';']),
        dialect_rules(SqlDialect::Sqlite),
        11,
    );
    assert_eq!(
        stream.next_statement().unwrap_err(),
        "stream did not contain valid UTF-8"
    );
}

#[test]
fn reads_the_first_sql_file_from_a_zip_upload() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("database.zip");
    let file = File::create(&path).unwrap();
    let mut zip = zip::ZipWriter::new(file);
    let options: zip::write::FileOptions<()> = zip::write::FileOptions::default();
    zip.start_file("README.txt", options).unwrap();
    zip.write_all(b"ignore").unwrap();
    zip.start_file("database.sql", options).unwrap();
    zip.write_all(b"SELECT 1;").unwrap();
    zip.finish().unwrap();

    let (mut reader, extracted) = create_sql_reader(
        File::open(path).unwrap(),
        ImportArchive::Zip,
        false,
        directory.path(),
    )
    .unwrap();
    assert!(extracted.is_some());
    let mut sql = String::new();
    reader.read_to_string(&mut sql).unwrap();
    assert_eq!(sql, "SELECT 1;");
}

fn gzip(bytes: &[u8]) -> Vec<u8> {
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    encoder.write_all(bytes).unwrap();
    encoder.finish().unwrap()
}

fn test_runtime(directory: &Path) -> RuntimeContext {
    RuntimeContext::new(
        Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            directory.into(),
            directory.into(),
        )),
        Arc::new(RecordingEvents::default()),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    )
}

fn sqlite_params(directory: &Path) -> ConnectionParams {
    File::create(directory.join("target.db")).unwrap();
    ConnectionParams {
        driver: "sqlite".into(),
        database: crate::models::DatabaseSelection::Single(
            directory.join("target.db").to_string_lossy().into_owned(),
        ),
        ..Default::default()
    }
}

async fn sqlite_tables(params: &ConnectionParams) -> Vec<String> {
    let pool = get_sqlite_pool(params).await.unwrap();
    sqlx::query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .fetch_all(&pool)
        .await
        .unwrap()
        .iter()
        .map(|row| row.get::<String, _>(0))
        .collect()
}

fn leftover_import_files(directory: &Path) -> usize {
    fs::read_dir(directory.join("database-import-jobs"))
        .map(|entries| entries.count())
        .unwrap_or(0)
}

const GZIP_SCRIPT: &[u8] = b"-- dump\nCREATE TABLE users (id INTEGER, name TEXT);\n\
INSERT INTO users VALUES (1, 'Ann');\nINSERT INTO users VALUES (2, 'Bo');\n";

#[tokio::test]
async fn imports_a_gzip_compressed_script_while_decompressing_it() {
    let _registry_guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    crate::drivers::registry::register_driver(crate::drivers::sqlite::SqliteDriver::new()).await;
    let directory = tempfile::tempdir().unwrap();
    let runtime = test_runtime(directory.path());
    let params = sqlite_params(directory.path());
    let path = directory.path().join("dump.SQL.GZ");
    fs::write(&path, gzip(GZIP_SCRIPT)).unwrap();

    execute_import(
        &runtime,
        None,
        &path,
        "dump.SQL.GZ",
        "test",
        &params,
        "sqlite",
        None,
        false,
    )
    .await
    .unwrap();

    let pool = get_sqlite_pool(&params).await.unwrap();
    let names: Vec<String> = sqlx::query("SELECT name FROM users ORDER BY id")
        .fetch_all(&pool)
        .await
        .unwrap()
        .iter()
        .map(|row| row.get::<String, _>(0))
        .collect();
    assert_eq!(names, ["Ann", "Bo"]);
    assert_eq!(leftover_import_files(directory.path()), 0);
}

#[test]
fn detects_gzip_by_extension_or_magic_bytes() {
    let directory = tempfile::tempdir().unwrap();
    let compressed = directory.path().join("upload-token");
    fs::write(&compressed, gzip(b"SELECT 1;")).unwrap();
    let plain = directory.path().join("plain");
    fs::write(&plain, b"SELECT 1;").unwrap();
    let empty = directory.path().join("empty");
    fs::write(&empty, b"").unwrap();
    let one_byte = directory.path().join("one-byte");
    fs::write(&one_byte, [0x1f]).unwrap();

    assert_eq!(
        detect_import_archive(&compressed, "dump.sql").unwrap(),
        ImportArchive::Gzip
    );
    assert_eq!(
        detect_import_archive(&plain, "dump.sql").unwrap(),
        ImportArchive::None
    );
    assert_eq!(
        detect_import_archive(&plain, "dump.sql.gz").unwrap(),
        ImportArchive::Gzip
    );
    assert_eq!(
        detect_import_archive(&plain, "Dump.ZIP").unwrap(),
        ImportArchive::Zip
    );
    assert_eq!(
        detect_import_archive(&empty, "empty.sql").unwrap(),
        ImportArchive::None
    );
    assert_eq!(
        detect_import_archive(&one_byte, "one.sql").unwrap(),
        ImportArchive::None
    );
}

#[test]
fn reads_concatenated_gzip_members_as_one_script() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("dump.sql.gz");
    let mut bytes = gzip(b"SELECT 1;\n");
    bytes.extend(gzip("SELECT 'é';\n".as_bytes()));
    fs::write(&path, bytes).unwrap();
    let (mut reader, extracted) = create_sql_reader(
        File::open(&path).unwrap(),
        ImportArchive::Gzip,
        false,
        directory.path(),
    )
    .unwrap();
    assert!(extracted.is_none());
    let mut sql = String::new();
    reader.read_to_string(&mut sql).unwrap();
    assert_eq!(sql, "SELECT 1;\nSELECT 'é';\n");
}

#[tokio::test]
async fn corrupt_or_truncated_gzip_fails_clearly_and_imports_nothing() {
    let _registry_guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    crate::drivers::registry::register_driver(crate::drivers::sqlite::SqliteDriver::new()).await;
    let directory = tempfile::tempdir().unwrap();
    let runtime = test_runtime(directory.path());
    let params = sqlite_params(directory.path());
    let full = gzip(GZIP_SCRIPT);
    let mut bad_checksum = full.clone();
    let crc = bad_checksum.len() - 8;
    bad_checksum[crc] ^= 0xff;
    let cases: [(&str, Vec<u8>); 4] = [
        (
            "not gzip at all",
            b"CREATE TABLE users (id INTEGER);".to_vec(),
        ),
        ("truncated", full[..full.len() - 12].to_vec()),
        ("header only", full[..10].to_vec()),
        ("bad checksum", bad_checksum),
    ];
    for (label, bytes) in cases {
        let path = directory.path().join("dump.sql.gz");
        fs::write(&path, bytes).unwrap();
        let error = execute_import(
            &runtime,
            None,
            &path,
            "dump.sql.gz",
            "test",
            &params,
            "sqlite",
            None,
            false,
        )
        .await
        .unwrap_err();
        assert!(
            error.contains("gzip archive is corrupt or truncated"),
            "{label}: {error}"
        );
        assert!(sqlite_tables(&params).await.is_empty(), "{label}");
        assert_eq!(leftover_import_files(directory.path()), 0, "{label}");
    }
}

#[tokio::test]
async fn plugin_whole_file_import_gets_the_decompressed_script_and_it_is_removed() {
    let _registry_guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    use crate::drivers::sqlite::SqliteDriver;
    let directory = tempfile::tempdir().unwrap();
    let seen = Arc::new(StdMutex::new(Vec::<(String, String)>::new()));
    let recorded = seen.clone();
    let mut manifest = SqliteDriver::new().manifest().clone();
    manifest.id = format!("gzip-plugin-{}", Uuid::new_v4());
    manifest.is_builtin = false;
    let params = ConnectionParams {
        driver: manifest.id.clone(),
        ..Default::default()
    };
    let drv = crate::plugins::driver::test_driver_with_manifest(manifest, move |request| {
        match request.method.as_str() {
            "get_database_sql_capabilities" => Ok(json!({
                "format": "sql",
                "native_backup": {"format": "packed", "extension": "pgz", "label": "Packed"},
                "create_database": true,
                "requires_empty_target": false,
                "target_label": "Path"
            })),
            "import_database_sql" => {
                let path = request.params["file_path"].as_str().unwrap().to_string();
                let contents = fs::read(&path).unwrap();
                recorded
                    .lock()
                    .unwrap()
                    .push((path, String::from_utf8_lossy(&contents).into_owned()));
                Ok(json!({"statements": 3}))
            }
            method => panic!("unexpected {method}"),
        }
    });
    crate::drivers::registry::register_driver(drv).await;
    let runtime = test_runtime(directory.path());

    let path = directory.path().join("dump.sql.gz");
    fs::write(&path, gzip(GZIP_SCRIPT)).unwrap();
    execute_import(
        &runtime,
        None,
        &path,
        "dump.sql.gz",
        "test",
        &params,
        &params.driver,
        None,
        true,
    )
    .await
    .unwrap();
    // A native backup whose own format is gzip-based reaches the plugin untouched.
    let native = directory.path().join("backup.pgz");
    let native_bytes = gzip(b"opaque");
    fs::write(&native, &native_bytes).unwrap();
    execute_import(
        &runtime,
        None,
        &native,
        "backup.pgz",
        "test",
        &params,
        &params.driver,
        None,
        true,
    )
    .await
    .unwrap();
    // A browser upload with a long name keeps its native extension, so the
    // backup still reaches the plugin as the original compressed file.
    let owner = Uuid::new_v4();
    let long_name = format!("{}.pgz", "b".repeat(128));
    let uploaded = super::super::file_transfers::FileTransferStore::new(directory.path())
        .store_upload(
            owner,
            DATABASE_IMPORT_PURPOSE,
            &long_name,
            None,
            futures::stream::iter([Ok::<_, std::io::Error>(bytes::Bytes::from(
                native_bytes.clone(),
            ))]),
        )
        .await
        .unwrap();
    assert!(
        uploaded.file_name.ends_with(".pgz"),
        "{}",
        uploaded.file_name
    );
    let (upload_path, upload_name, claimed) = resolve_import_source(
        &runtime,
        ImportSource::SessionUpload {
            owner,
            token: uploaded.token,
        },
    )
    .unwrap();
    execute_import(
        &runtime,
        None,
        &upload_path,
        &upload_name,
        "test",
        &params,
        &params.driver,
        None,
        true,
    )
    .await
    .unwrap();
    drop(claimed);
    // A truncated archive fails before the plugin is called and leaves nothing behind.
    let full = gzip(GZIP_SCRIPT);
    fs::write(&path, &full[..full.len() - 12]).unwrap();
    let error = execute_import(
        &runtime,
        None,
        &path,
        "dump.sql.gz",
        "test",
        &params,
        &params.driver,
        None,
        true,
    )
    .await
    .unwrap_err();
    crate::drivers::registry::unregister_driver(&params.driver).await;

    assert!(
        error.contains("gzip archive is corrupt or truncated"),
        "{error}"
    );
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 3);
    assert!(seen[0].0.ends_with(".sql"), "{}", seen[0].0);
    assert_eq!(seen[0].1, String::from_utf8_lossy(GZIP_SCRIPT));
    assert!(!Path::new(&seen[0].0).exists());
    assert_eq!(seen[1].0, native.to_string_lossy());
    assert_eq!(seen[2].1, String::from_utf8_lossy(&native_bytes));
    assert_eq!(leftover_import_files(directory.path()), 0);
}

#[tokio::test]
async fn plugin_without_whole_file_import_streams_gzip_without_extracting_it() {
    let _registry_guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    use crate::drivers::sqlite::SqliteDriver;
    let directory = tempfile::tempdir().unwrap();
    let jobs = directory.path().to_path_buf();
    let executed = Arc::new(StdMutex::new(Vec::<(String, usize)>::new()));
    let recorded = executed.clone();
    let mut manifest = SqliteDriver::new().manifest().clone();
    manifest.id = format!("streaming-plugin-{}", Uuid::new_v4());
    manifest.is_builtin = false;
    let params = ConnectionParams {
        driver: manifest.id.clone(),
        ..Default::default()
    };
    let drv = crate::plugins::driver::test_driver_with_manifest(manifest, move |request| {
        match request.method.as_str() {
            "get_database_sql_capabilities" => Ok(serde_json::Value::Null),
            "execute_query" => {
                let query = request.params["query"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string();
                recorded
                    .lock()
                    .unwrap()
                    .push((query, leftover_import_files(&jobs)));
                Ok(json!({"columns": [], "rows": [], "affected_rows": 1}))
            }
            method => panic!("a streamed gzip import must not call {method}"),
        }
    });
    crate::drivers::registry::register_driver(drv).await;
    let runtime = test_runtime(directory.path());
    let path = directory.path().join("dump.sql.gz");
    fs::write(&path, gzip(GZIP_SCRIPT)).unwrap();

    let result = execute_import(
        &runtime,
        None,
        &path,
        "dump.sql.gz",
        "test",
        &params,
        &params.driver,
        None,
        false,
    )
    .await;
    crate::drivers::registry::unregister_driver(&params.driver).await;

    result.unwrap();
    let executed = executed.lock().unwrap();
    assert_eq!(executed.len(), 3, "{executed:?}");
    assert!(
        executed[0].0.starts_with("CREATE TABLE users"),
        "{executed:?}"
    );
    assert!(
        executed.iter().all(|(_, files)| *files == 0),
        "{executed:?}"
    );
    assert_eq!(leftover_import_files(directory.path()), 0);
}

#[test]
fn progress_events_are_scoped_to_the_owning_browser_session() {
    let directory = tempfile::tempdir().unwrap();
    let events = Arc::new(RecordingEvents::default());
    let runtime = RuntimeContext::new(
        Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            directory.path().to_path_buf(),
            directory.path().to_path_buf(),
        )),
        events.clone(),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    );
    let owner = Uuid::new_v4();

    emit_progress(
        &runtime,
        Some(owner),
        "dump_progress",
        &DumpProgress {
            connection_id: "connection-1".to_string(),
            tables_processed: 1,
            total_tables: 2,
            percentage: 50.0,
            current_operation: "Dumped table users".to_string(),
        },
    );

    let recorded = events.scoped.lock().unwrap();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].0, owner);
    assert_eq!(recorded[0].1, "dump_progress");
    assert_eq!(recorded[0].2["connection_id"], "connection-1");
}

#[tokio::test]
async fn dropping_a_job_registration_aborts_and_unregisters_the_job() {
    let state = DumpCancellationState::default();
    let task = tokio::spawn(async {
        tokio::time::sleep(Duration::from_secs(60)).await;
    });
    let key = "web:test:dump:connection".to_string();
    let registration = JobRegistration::new(
        state.handles.clone(),
        key.clone(),
        Arc::new(task.abort_handle()),
    );
    assert!(state.handles.lock().unwrap().contains_key(&key));

    drop(registration);
    assert!(!state.handles.lock().unwrap().contains_key(&key));
    assert!(task.await.unwrap_err().is_cancelled());
}

#[tokio::test]
async fn session_cleanup_only_aborts_jobs_owned_by_that_session() {
    let state = DumpCancellationState::default();
    let owner = Uuid::new_v4();
    let other = Uuid::new_v4();
    let owner_task = tokio::spawn(std::future::pending::<()>());
    let other_task = tokio::spawn(std::future::pending::<()>());
    register_abort_handle(
        &state.handles,
        job_key(Some(owner), JobKind::Import, "connection"),
        Arc::new(owner_task.abort_handle()),
    );
    register_abort_handle(
        &state.handles,
        job_key(Some(other), JobKind::Import, "connection"),
        Arc::new(other_task.abort_handle()),
    );

    cancel_session_jobs(&state, owner);

    assert!(owner_task.await.unwrap_err().is_cancelled());
    assert!(!other_task.is_finished());
    other_task.abort();
}

fn postgres_dialect() -> DumpDialect {
    let caps = crate::drivers::driver_trait::DriverCapabilities {
        sql_dialect: Some(crate::drivers::driver_trait::SqlDialect::Postgres),
        ..Default::default()
    };
    DumpDialect::from_capabilities("postgresql", &caps)
}

fn column(name: &str, data_type: &str) -> TableColumn {
    TableColumn {
        name: name.to_string(),
        data_type: data_type.to_string(),
        is_pk: false,
        is_nullable: true,
        is_auto_increment: false,
        is_generated: false,
        is_invisible: false,
        default_value: None,
        character_maximum_length: None,
        comment: None,
        numeric_precision: None,
        numeric_scale: None,
        full_type: None,
        default_sql: None,
        on_update: None,
    }
}

#[test]
fn test_json_column_names_matches_json_and_jsonb_case_insensitively() {
    let columns = vec![
        column("id", "integer"),
        column("payload", "jsonb"),
        column("meta", "JSON"),
        column("name", "text"),
    ];
    let json_cols = json_column_names(&columns);
    assert_eq!(json_cols.len(), 2);
    assert!(json_cols.contains("payload"));
    assert!(json_cols.contains("meta"));
    assert!(!json_cols.contains("id"));
    assert!(!json_cols.contains("name"));
}

#[test]
fn test_json_column_names_empty_for_no_json_columns() {
    let columns = vec![column("id", "integer"), column("name", "text")];
    assert!(json_column_names(&columns).is_empty());
}

#[test]
fn test_format_row_values_escapes_json_column_differently_from_plain_text() {
    // Same underlying serde_json::Value::String("hi") in two columns:
    // the plain text column keeps it literal, the JSON column re-encodes
    // it as a JSON string literal (surrounding quotes preserved) --
    // this is the whole reason json_column_names exists (#822 dump fix
    // for plugin-backed drivers: QueryResult only carries column names,
    // not types, so this can't be inferred from the value alone).
    let columns = vec!["name".to_string(), "payload".to_string()];
    let mut json_cols = HashSet::new();
    json_cols.insert("payload".to_string());

    let row = vec![json!("hi"), json!("hi")];
    assert_eq!(
        format_row_values(row, &columns, &json_cols, &postgres_dialect()),
        r#"('hi', '"hi"')"#
    );
}

#[test]
fn test_format_row_values_regression_json_object_and_null_round_trip() {
    let columns = vec!["id".to_string(), "payload".to_string(), "note".to_string()];
    let mut json_cols = HashSet::new();
    json_cols.insert("payload".to_string());

    let row = vec![json!(1), json!({"a": 1}), serde_json::Value::Null];
    assert_eq!(
        format_row_values(row, &columns, &json_cols, &postgres_dialect()),
        r#"(1, '{"a":1}', NULL)"#
    );
}

fn pagination(has_more: bool) -> Pagination {
    Pagination {
        page: 1,
        page_size: 1000,
        total_rows: None,
        has_more,
    }
}

#[test]
fn test_plugin_dump_has_more_trusts_real_pagination_over_the_fallback() {
    // A full page that the driver explicitly says is the last one must
    // not be reinterpreted as "more rows" just because it's full.
    assert!(!plugin_dump_has_more(Some(pagination(false)), 1000, 1000));
    // A short page the driver explicitly says has more must still be
    // honored, even though the fallback heuristic alone would say no.
    assert!(plugin_dump_has_more(Some(pagination(true)), 10, 1000));
}

#[test]
fn test_plugin_dump_has_more_regression_a_full_page_without_pagination_is_not_treated_as_the_end() {
    // Regression: a plugin's execute_query RPC that never populates
    // `pagination` used to default this to `false`, silently truncating
    // any table with more rows than one page.
    assert!(plugin_dump_has_more(None, 1000, 1000));
}

#[test]
fn test_plugin_dump_has_more_a_short_page_without_pagination_ends_the_fetch() {
    assert!(!plugin_dump_has_more(None, 10, 1000));
}

#[test]
fn test_plugin_dump_has_more_an_empty_page_without_pagination_ends_the_fetch() {
    assert!(!plugin_dump_has_more(None, 0, 1000));
}

#[tokio::test]
async fn sqlite_dump_restores_binary_and_other_values_exactly() {
    let _registry_guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    crate::drivers::registry::register_driver(crate::drivers::sqlite::SqliteDriver::new()).await;
    let source_dir = tempfile::tempdir().unwrap();
    let target_dir = tempfile::tempdir().unwrap();
    let runtime = test_runtime(source_dir.path());
    let source = sqlite_params(source_dir.path());
    let target = sqlite_params(target_dir.path());

    // The parent row is older than its child but sorts after it by key, so a
    // dump ordered by primary key would not restore.
    let pool = get_sqlite_pool(&source).await.unwrap();
    for sql in [
        "CREATE TABLE files (id TEXT PRIMARY KEY, parent TEXT REFERENCES files(id), \
         data BLOB, ratio REAL, big INTEGER)",
        "INSERT INTO files (id, parent, data, ratio, big) VALUES \
         ('z', NULL, X'00FF10FE', 0.30000000000000004, 9223372036854775807)",
        "INSERT INTO files (id, parent, data) VALUES ('a', 'z', zeroblob(20000))",
        "INSERT INTO files (id, data) VALUES ('empty', X''), ('none', NULL)",
    ] {
        sqlx::query(sql).execute(&pool).await.unwrap();
    }

    let path = source_dir.path().join("dump.sql");
    write_dump(
        &runtime,
        None,
        "source",
        &path,
        &source,
        "sqlite",
        None,
        &DumpOptions {
            format: None,
            structure: true,
            data: true,
            tables: None,
        },
    )
    .await
    .unwrap();
    execute_import(
        &runtime, None, &path, "dump.sql", "target", &target, "sqlite", None, false,
    )
    .await
    .unwrap();

    let read = "SELECT quote(id) || ' ' || quote(parent) || ' ' || typeof(data) || ' ' \
                || quote(data) || ' ' || quote(ratio) || ' ' || quote(big) FROM files ORDER BY id";
    let mut restored = Vec::new();
    for params in [&source, &target] {
        let pool = get_sqlite_pool(params).await.unwrap();
        let rows = sqlx::query(read).fetch_all(&pool).await.unwrap();
        restored.push(
            rows.iter()
                .map(|row| row.get::<String, _>(0))
                .collect::<Vec<_>>(),
        );
    }
    assert_eq!(restored[1], restored[0]);
}

#[tokio::test]
async fn sqlite_dump_leaves_generated_columns_out_of_the_insert() {
    let _registry_guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    crate::drivers::registry::register_driver(crate::drivers::sqlite::SqliteDriver::new()).await;
    let source_dir = tempfile::tempdir().unwrap();
    let target_dir = tempfile::tempdir().unwrap();
    let runtime = test_runtime(source_dir.path());
    let source = sqlite_params(source_dir.path());
    let target = sqlite_params(target_dir.path());

    let pool = get_sqlite_pool(&source).await.unwrap();
    for sql in [
        "CREATE TABLE prices (price INTEGER, total INTEGER GENERATED ALWAYS AS (price * 2) STORED)",
        "INSERT INTO prices (price) VALUES (21)",
    ] {
        sqlx::query(sql).execute(&pool).await.unwrap();
    }

    let path = source_dir.path().join("dump.sql");
    let options = DumpOptions {
        format: None,
        structure: true,
        data: true,
        tables: None,
    };
    write_dump(
        &runtime, None, "source", &path, &source, "sqlite", None, &options,
    )
    .await
    .unwrap();
    execute_import(
        &runtime, None, &path, "dump.sql", "target", &target, "sqlite", None, false,
    )
    .await
    .unwrap();

    let pool = get_sqlite_pool(&target).await.unwrap();
    let total: i64 = sqlx::query("SELECT total FROM prices")
        .fetch_one(&pool)
        .await
        .unwrap()
        .get(0);
    assert_eq!(total, 42);
}

#[tokio::test]
async fn sqlite_dump_keeps_table_order_when_an_index_covers_the_columns() {
    let _registry_guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    crate::drivers::registry::register_driver(crate::drivers::sqlite::SqliteDriver::new()).await;
    let source_dir = tempfile::tempdir().unwrap();
    let target_dir = tempfile::tempdir().unwrap();
    let runtime = test_runtime(source_dir.path());
    let source = sqlite_params(source_dir.path());
    let target = sqlite_params(target_dir.path());

    // The children sort before their parent in the index and fill the first
    // INSERT, so reading through the index would break the foreign key.
    let pool = get_sqlite_pool(&source).await.unwrap();
    for sql in [
        "CREATE TABLE files (id TEXT PRIMARY KEY, parent TEXT REFERENCES files(id), \
         size INTEGER GENERATED ALWAYS AS (length(id)) STORED)",
        "CREATE INDEX files_parent ON files (id, parent)",
        "INSERT INTO files (id) VALUES ('z')",
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 150) \
         INSERT INTO files (id, parent) SELECT printf('a%03d', i), 'z' FROM n",
    ] {
        sqlx::query(sql).execute(&pool).await.unwrap();
    }

    let path = source_dir.path().join("dump.sql");
    let options = DumpOptions {
        format: None,
        structure: true,
        data: true,
        tables: None,
    };
    write_dump(
        &runtime, None, "source", &path, &source, "sqlite", None, &options,
    )
    .await
    .unwrap();
    execute_import(
        &runtime, None, &path, "dump.sql", "target", &target, "sqlite", None, false,
    )
    .await
    .unwrap();

    let pool = get_sqlite_pool(&target).await.unwrap();
    let count: i64 = sqlx::query("SELECT COUNT(*) FROM files")
        .fetch_one(&pool)
        .await
        .unwrap()
        .get(0);
    assert_eq!(count, 151);
}

#[test]
fn a_row_that_would_pass_the_size_limit_starts_a_new_insert() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("dump.sql");
    let dialect = postgres_dialect();
    let mut writer = std::io::BufWriter::new(std::fs::File::create(&path).unwrap());
    let mut batch = Vec::new();
    for length in [100, MAX_INSERT_BYTES - 50] {
        let values = vec!["1".repeat(length)];
        write_insert_batch(
            &mut writer,
            &dialect,
            None,
            "t",
            Some("v"),
            &mut batch,
            values,
        )
        .unwrap();
    }
    flush_insert_batch(&mut writer, &dialect, None, "t", Some("v"), &mut batch).unwrap();
    drop(writer);

    let dump = std::fs::read_to_string(&path).unwrap();
    assert_eq!(dump.matches("INSERT INTO").count(), 2);
}

async fn run_sqlite(params: &ConnectionParams, statements: &[&str]) {
    let pool = get_sqlite_pool(params).await.unwrap();
    for sql in statements {
        sqlx::query(sql).execute(&pool).await.unwrap();
    }
}

async fn sqlite_text(params: &ConnectionParams, sql: &str) -> String {
    let pool = get_sqlite_pool(params).await.unwrap();
    sqlx::query(sql).fetch_one(&pool).await.unwrap().get(0)
}

/// Dumps `tables` (all of them if `None`) of `source` and restores the file
/// into `target`.
async fn restore_sqlite_dump(
    directory: &Path,
    source: &ConnectionParams,
    tables: Option<Vec<String>>,
    target: &ConnectionParams,
) -> Result<(), String> {
    let runtime = test_runtime(directory);
    let path = directory.join("dump.sql");
    let options = DumpOptions {
        format: None,
        structure: true,
        data: true,
        tables,
    };
    write_dump(
        &runtime, None, "source", &path, source, "sqlite", None, &options,
    )
    .await?;
    execute_import(
        &runtime, None, &path, "dump.sql", "target", target, "sqlite", None, false,
    )
    .await
}

const SHOP: [&str; 4] = [
    "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)",
    "CREATE TABLE orders (id INTEGER PRIMARY KEY, \
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE)",
    "INSERT INTO users VALUES (1, 'Ada'), (2, 'Bob')",
    "INSERT INTO orders VALUES (10, 1), (11, 2)",
];
const SHOP_ROWS: &str = "SELECT (SELECT group_concat(id || ':' || name) FROM users) || ' ' || \
                         (SELECT group_concat(id || ':' || user_id) FROM orders)";

#[tokio::test]
async fn sqlite_dump_restores_a_table_that_sorts_before_the_one_it_references() {
    let _registry_guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    crate::drivers::registry::register_driver(crate::drivers::sqlite::SqliteDriver::new()).await;
    let source_dir = tempfile::tempdir().unwrap();
    let target_dir = tempfile::tempdir().unwrap();
    let source = sqlite_params(source_dir.path());
    let target = sqlite_params(target_dir.path());
    run_sqlite(&source, &SHOP).await;

    // The second restore replaces the tables of the first.
    for _ in 0..2 {
        restore_sqlite_dump(source_dir.path(), &source, None, &target)
            .await
            .unwrap();
        assert_eq!(
            sqlite_text(&target, SHOP_ROWS).await,
            "1:Ada,2:Bob 10:1,11:2"
        );
    }

    // Later statements are checked again.
    let pool = get_sqlite_pool(&target).await.unwrap();
    let error = sqlx::query("INSERT INTO orders VALUES (12, 99)")
        .execute(&pool)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("FOREIGN KEY"), "{error}");
}

#[tokio::test]
async fn sqlite_restore_over_the_same_database_keeps_rows_that_reference_a_table() {
    let _registry_guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    crate::drivers::registry::register_driver(crate::drivers::sqlite::SqliteDriver::new()).await;
    let directory = tempfile::tempdir().unwrap();
    let params = sqlite_params(directory.path());
    run_sqlite(&params, &SHOP).await;

    for tables in [None, Some(vec!["users".to_string()])] {
        restore_sqlite_dump(directory.path(), &params, tables, &params)
            .await
            .unwrap();
        assert_eq!(
            sqlite_text(&params, SHOP_ROWS).await,
            "1:Ada,2:Bob 10:1,11:2"
        );
    }
}

const AUDITED: [&str; 6] = [
    "CREATE TABLE orders (id INTEGER PRIMARY KEY, total REAL)",
    "CREATE TABLE audit (order_id INTEGER, note TEXT)",
    "INSERT INTO orders VALUES (1, 10), (2, 20)",
    // SQLite keeps the table name as it is spelled here.
    "CREATE TRIGGER orders_ins AFTER INSERT ON ORDERS\nBEGIN\n  \
     INSERT INTO audit VALUES (new.id, 'added;');\n\n  -- keep\n  \
     DELETE FROM audit WHERE order_id < 0;\nEND",
    "CREATE TRIGGER orders_del AFTER DELETE ON orders BEGIN \
     INSERT INTO audit VALUES (old.id, 'removed'); END",
    "CREATE TRIGGER audit_del BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'no'); END",
];
const TRIGGERS: &str =
    "SELECT group_concat(sql, '|') FROM (SELECT sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name)";

#[tokio::test]
async fn sqlite_dump_restores_the_triggers_of_its_tables() {
    let _registry_guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    crate::drivers::registry::register_driver(crate::drivers::sqlite::SqliteDriver::new()).await;
    let source_dir = tempfile::tempdir().unwrap();
    let target_dir = tempfile::tempdir().unwrap();
    let source = sqlite_params(source_dir.path());
    let target = sqlite_params(target_dir.path());
    run_sqlite(&source, &AUDITED).await;
    let triggers = sqlite_text(&source, TRIGGERS).await;

    // Into an empty database, over the source, and one table over the source.
    let one_table = Some(vec!["orders".to_string()]);
    for (tables, restored) in [(None, &target), (None, &source), (one_table, &source)] {
        restore_sqlite_dump(source_dir.path(), &source, tables, restored)
            .await
            .unwrap();
        assert_eq!(sqlite_text(restored, TRIGGERS).await, triggers);
        // The restored rows did not fire them.
        let count = "SELECT CAST(COUNT(*) AS TEXT) FROM audit";
        assert_eq!(sqlite_text(restored, count).await, "0");
    }

    // The trigger went along with a table that was renamed after the dump.
    run_sqlite(&source, &["ALTER TABLE orders RENAME TO orders_old"]).await;
    execute_import(
        &test_runtime(source_dir.path()),
        None,
        &source_dir.path().join("dump.sql"),
        "dump.sql",
        "target",
        &source,
        "sqlite",
        None,
        false,
    )
    .await
    .unwrap();
    assert_eq!(sqlite_text(&source, TRIGGERS).await, triggers);

    run_sqlite(&source, &["INSERT INTO orders VALUES (3, 30)"]).await;
    let audit = "SELECT group_concat(order_id || note) FROM audit";
    assert_eq!(sqlite_text(&source, audit).await, "3added;");
}

#[tokio::test]
async fn a_dump_without_the_structure_has_no_triggers() {
    let _registry_guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    crate::drivers::registry::register_driver(crate::drivers::sqlite::SqliteDriver::new()).await;
    let directory = tempfile::tempdir().unwrap();
    let params = sqlite_params(directory.path());
    run_sqlite(&params, &AUDITED).await;
    let path = directory.path().join("dump.sql");
    let options = DumpOptions {
        format: None,
        structure: false,
        data: true,
        tables: None,
    };
    let runtime = test_runtime(directory.path());
    write_dump(
        &runtime, None, "source", &path, &params, "sqlite", None, &options,
    )
    .await
    .unwrap();
    let dump = fs::read_to_string(&path).unwrap();
    assert!(!dump.contains("TRIGGER"), "{dump}");
}

#[tokio::test]
async fn sqlite_script_that_is_not_a_dump_keeps_foreign_key_actions() {
    let _registry_guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    crate::drivers::registry::register_driver(crate::drivers::sqlite::SqliteDriver::new()).await;
    let directory = tempfile::tempdir().unwrap();
    let params = sqlite_params(directory.path());
    let runtime = test_runtime(directory.path());
    run_sqlite(&params, &SHOP).await;

    let path = directory.path().join("script.sql");
    fs::write(&path, "DELETE FROM users WHERE id = 1;\n").unwrap();
    execute_import(
        &runtime,
        None,
        &path,
        "script.sql",
        "target",
        &params,
        "sqlite",
        None,
        false,
    )
    .await
    .unwrap();

    assert_eq!(sqlite_text(&params, SHOP_ROWS).await, "2:Bob 11:2");
}
