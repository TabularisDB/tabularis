use super::*;
use crate::drivers::driver_trait::SqlDialect;
use crate::runtime::{events::NoopRuntimeEvents, paths::FixedRuntimePaths};
use serde_json::json;
use std::sync::Arc;

fn capabilities() -> DriverCapabilities {
    DriverCapabilities {
        read_only_queries: true,
        sql_dialect: Some(SqlDialect::Sqlite),
        ..Default::default()
    }
}

#[test]
fn old_connections_remain_writable_and_the_policy_round_trips() {
    let legacy: ConnectionParams =
        serde_json::from_value(json!({"driver":"sqlite", "database":"test"})).unwrap();
    assert!(!legacy.read_only);
    assert!(serde_json::to_value(&legacy)
        .unwrap()
        .get("read_only")
        .is_none());
    let params = ConnectionParams {
        read_only: true,
        ..legacy
    };
    let restored: ConnectionParams =
        serde_json::from_value(serde_json::to_value(params).unwrap()).unwrap();
    assert!(restored.read_only);
}

/// A driver that reads SQL: it does not classify its own language, so asking
/// it to would fail the query, which these tests would see.
fn sql_driver() -> crate::plugins::driver::RpcDriver {
    let mut manifest = crate::plugins::driver::test_manifest();
    manifest.capabilities = capabilities();
    crate::plugins::driver::test_driver_with_manifest(manifest, |_| {
        Err("a SQL driver is never asked to classify".into())
    })
}

#[tokio::test]
async fn plugin_opt_in_is_required_and_sql_preflight_fails_closed() {
    let params = ConnectionParams {
        read_only: true,
        ..Default::default()
    };
    assert!(validate_support(&params, &DriverCapabilities::default()).is_err());
    assert!(validate_support(
        &params,
        &DriverCapabilities {
            readonly: true,
            ..Default::default()
        }
    )
    .is_ok());
    let driver = sql_driver();
    for sql in [
        "SELECT 1",
        "WITH x AS (SELECT 1) SELECT * FROM x",
        "PRAGMA table_info(items)",
    ] {
        assert!(validate_query(&driver, &params, sql).await.is_ok(), "{sql}");
    }
    for sql in [
        "DELETE FROM items",
        "SELECT 1; INSERT INTO items VALUES (2)",
        "PRAGMA query_only = OFF",
        "PRAGMA user_version(42)",
        "BEGIN",
        "COMMIT",
        "SET TRANSACTION READ WRITE",
        "EXPLAIN ANALYZE DELETE FROM items",
        "WITH x AS (DELETE FROM items RETURNING *) SELECT * FROM x",
    ] {
        assert!(
            validate_query(&driver, &params, sql).await.is_err(),
            "{sql}"
        );
    }
}

#[test]
fn trino_session_statements_require_one_literal_or_one_reset_name() {
    for sql in [
        "SET SESSION query_max_run_time = '7m'",
        "set\nsession tpch.example = true;",
        "SET SESSION example = -1.5e2",
        "SET SESSION example = 'two ''quoted''; values'",
        "RESET SESSION query_max_run_time",
        "reset session tpch.example;",
    ] {
        assert!(is_trino_session_statement(sql), "{sql}");
    }
    for sql in [
        "SET SESSION example = (SELECT 1)",
        "SET SESSION example = arbitrary_function()",
        "SET SESSION example = 'unclosed",
        "SET SESSION example = 'x'; DROP TABLE t; -- '",
        "SET SESSION example = 'x\\'; DROP TABLE t; -- '",
        "SET SESSION example = true; DELETE FROM t",
        "RESET SESSION example; DROP TABLE t",
        "RESET SESSION example other",
        "SET TRANSACTION READ WRITE",
        "SET ROLE admin",
        "DROP TABLE t",
    ] {
        assert!(!is_trino_session_statement(sql), "{sql}");
    }
}

#[tokio::test]
async fn only_opted_in_readonly_editor_sessions_can_change_session_properties() {
    let mut manifest = crate::plugins::driver::test_manifest();
    manifest.capabilities.readonly = true;
    let mut capabilities = serde_json::to_value(&manifest.capabilities).unwrap();
    assert!(capabilities.get("readonly_session_properties").is_none());
    let mut legacy_manifest = manifest.clone();
    legacy_manifest.capabilities = serde_json::from_value(capabilities.clone()).unwrap();
    assert!(!legacy_manifest.capabilities.readonly_session_properties);
    capabilities["readonly_session_properties"] = json!(true);
    manifest.capabilities = serde_json::from_value(capabilities).unwrap();
    let driver = crate::plugins::driver::test_driver_with_manifest(manifest, |_| {
        panic!("the policy check must not contact the plugin")
    });
    let legacy_driver = crate::plugins::driver::test_driver_with_manifest(legacy_manifest, |_| {
        panic!("the policy check must not contact the plugin")
    });
    let params = ConnectionParams::default();
    let explicit_read_only = ConnectionParams {
        read_only: true,
        ..Default::default()
    };
    for sql in [
        "SET SESSION query_max_run_time = '7m'",
        "RESET SESSION query_max_run_time",
    ] {
        assert!(validate_session_query(&driver, &params, sql, true)
            .await
            .is_ok());
        assert!(validate_session_query(&driver, &params, sql, false)
            .await
            .is_err());
        assert!(
            validate_session_query(&driver, &explicit_read_only, sql, true)
                .await
                .is_err()
        );
        assert!(validate_query(&driver, &params, sql).await.is_err());
        assert!(validate_session_query(&legacy_driver, &params, sql, true)
            .await
            .is_err());
        assert!(
            validate_session_query(&sql_driver(), &explicit_read_only, sql, true)
                .await
                .is_err()
        );
    }
    assert!(
        validate_session_query(&driver, &params, "INSERT INTO t VALUES (1)", true)
            .await
            .is_err()
    );
}

#[test]
fn startup_scripts_are_skipped_only_for_protected_connections() {
    let original = ConnectionParams {
        startup_script: Some("DELETE FROM items".into()),
        ..Default::default()
    };
    let mut ordinary = original.clone();
    prepare_params(&mut ordinary);
    assert_eq!(ordinary.startup_script, original.startup_script);
    ordinary.read_only = true;
    prepare_params(&mut ordinary);
    assert!(ordinary.startup_script.is_none());
    assert!(original.startup_script.is_some());
}

struct NoopSecrets;
impl crate::runtime::secrets::RuntimeSecrets for NoopSecrets {
    fn get(&self, _: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn set(&self, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn delete(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
}

/// Every fixture saves the same connection id, and the query session, pool and
/// write-grant registries are process-wide. Tests that run queries on
/// "protected" in parallel would make each other's connection look busy, so a
/// fixture holds this lock until its test ends.
static PROTECTED_CONNECTION_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn fixture() -> (
    tokio::sync::MutexGuard<'static, ()>,
    tempfile::TempDir,
    RuntimeContext,
    ConnectionParams,
) {
    let serial = PROTECTED_CONNECTION_LOCK.lock().await;
    let temp = tempfile::tempdir().unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().into(),
            temp.path().into(),
        )),
        Arc::new(NoopRuntimeEvents),
        Arc::new(NoopSecrets),
    );
    let params = ConnectionParams {
        driver: "sqlite".into(),
        database: crate::models::DatabaseSelection::Single(
            temp.path()
                .join("test.sqlite")
                .to_string_lossy()
                .into_owned(),
        ),
        ..Default::default()
    };
    std::fs::File::create(params.database.primary()).unwrap();
    let driver = crate::drivers::sqlite::SqliteDriver::new();
    driver
        .execute_query(&params, "CREATE TABLE items (id INTEGER)", None, 1, None)
        .await
        .unwrap();
    crate::drivers::registry::register_driver(driver).await;
    let mut saved: crate::models::SavedConnection = serde_json::from_value(json!({
        "id":"protected", "name":"Protected", "params":params,
    }))
    .unwrap();
    saved.params.read_only = true;
    saved.params.startup_script = Some("INSERT INTO items VALUES (99)".into());
    crate::persistence::save_connections_file(
        &runtime.paths.connections_file(),
        &crate::models::ConnectionsFile {
            connections: vec![saved],
            ..Default::default()
        },
    )
    .unwrap();
    (serial, temp, runtime, params)
}

#[tokio::test]
async fn shared_execution_blocks_writes_and_keeps_normal_connections_writable() {
    use crate::application::queries::{
        execute_query, execute_query_batch, QueryRequestScope, QueryResponsePolicy,
    };
    let (_serial, _temp, runtime, params) = fixture().await;
    let cancellation = crate::commands::QueryCancellationState::default();
    let state = std::sync::Arc::new(crate::runtime::state::ApplicationState::default());
    let read = execute_query(
        &runtime,
        &state,
        &cancellation,
        QueryRequestScope::DESKTOP,
        QueryResponsePolicy::Unbounded,
        "protected".into(),
        "SELECT COUNT(*) FROM items".into(),
        None,
        None,
        None,
        None,
        false,
        None,
    )
    .await
    .unwrap();
    assert_eq!(read.rows[0][0], json!(0));
    for sql in [
        "INSERT INTO items VALUES (1)",
        "PRAGMA query_only = OFF; INSERT INTO items VALUES (2)",
    ] {
        assert!(execute_query(
            &runtime,
            &state,
            &cancellation,
            QueryRequestScope::DESKTOP,
            QueryResponsePolicy::Unbounded,
            "protected".into(),
            sql.into(),
            None,
            None,
            None,
            None,
            false,
            None
        )
        .await
        .unwrap_err()
        .contains("read-only"));
    }
    let batch = execute_query_batch(
        &runtime,
        &state,
        &cancellation,
        QueryRequestScope::DESKTOP,
        QueryResponsePolicy::Unbounded,
        "protected".into(),
        vec!["SELECT 1".into(), "SELECT 2".into()],
        None,
        None,
        None,
        None,
        false,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(batch.len(), 2);
    assert!(batch.iter().all(|result| result.error.is_none()));
    assert!(execute_query_batch(
        &runtime,
        &state,
        &cancellation,
        QueryRequestScope::DESKTOP,
        QueryResponsePolicy::Unbounded,
        "protected".into(),
        vec!["SELECT 1".into(), "DELETE FROM items".into()],
        None,
        None,
        None,
        None,
        false,
        None,
        None
    )
    .await
    .is_err());
    assert!(crate::application::records::delete_record(
        &runtime,
        None,
        "protected",
        "items".into(),
        Default::default(),
        None,
        None
    )
    .await
    .unwrap_err()
    .contains("read-only"));
    assert!(crate::application::database_objects::drop_view(
        &runtime,
        None,
        "protected",
        "v".into(),
        None,
        None
    )
    .await
    .unwrap_err()
    .contains("read-only"));
    // Imports must be rejected before even opening their source file.
    let imports = crate::application::database_transfers::DumpCancellationState::default();
    assert!(crate::application::database_transfers::import_database(
        &runtime,
        &imports,
        None,
        "protected".into(),
        crate::application::database_transfers::ImportSource::ServerPath("missing.sql".into()),
        None,
        None,
        false,
    )
    .await
    .unwrap_err()
    .contains("read-only"));
    assert!(crate::application::table_transfers::import_table(
        &runtime,
        &imports,
        None,
        "protected".into(),
        crate::application::table_transfers::TableImportSource::ServerPath("missing.sql".into()),
        crate::application::table_transfers::TableImportOptions {
            if_exists: crate::application::table_transfers::IfTableExists::Fail,
            schema: None,
            database: None,
        },
    )
    .await
    .unwrap_err()
    .contains("read-only"));
    // The same pool must remain usable for a separately configured writable connection.
    let driver = crate::drivers::sqlite::SqliteDriver::new();
    driver
        .execute_query(&params, "INSERT INTO items VALUES (3)", None, 1, None)
        .await
        .unwrap();
    let result = driver
        .execute_query(&params, "SELECT COUNT(*) FROM items", None, 1, None)
        .await
        .unwrap();
    assert_eq!(result.rows[0][0], json!(1));
}

#[tokio::test]
async fn read_only_table_export_keeps_rows_and_binary_values() {
    use crate::application::table_transfers::{
        export_table, TableExportDestination, TableExportOptions,
    };
    let (_serial, temp, runtime, params) = fixture().await;
    let driver = crate::drivers::sqlite::SqliteDriver::new();
    driver
        .execute_query(
            &params,
            "CREATE TABLE binary_items (id INTEGER, payload BLOB)",
            None,
            1,
            None,
        )
        .await
        .unwrap();
    driver
        .execute_query(
            &params,
            "INSERT INTO binary_items VALUES (7, X'00FF')",
            None,
            1,
            None,
        )
        .await
        .unwrap();
    let path = temp.path().join("export.sql");
    let exported = export_table(
        &runtime,
        &crate::export::ExportCancellationState::default(),
        None,
        "protected".into(),
        TableExportOptions {
            table: "binary_items".into(),
            content: crate::table_sql::TableSqlContent::StructureAndData,
            schema: None,
            database: None,
        },
        TableExportDestination::ServerPath(path.clone()),
    )
    .await
    .unwrap();
    assert_eq!(exported.rows, 1);
    let sql = std::fs::read_to_string(path).unwrap();
    assert!(sql.contains("INSERT INTO"));
    assert!(sql.to_lowercase().contains("00ff"));
}

#[tokio::test]
async fn read_only_native_dumps_match_writable_dumps_across_page_boundaries() {
    let (_serial, _temp, _runtime, params) = fixture().await;
    let driver: Arc<dyn DatabaseDriver> = Arc::new(crate::drivers::sqlite::SqliteDriver::new());
    driver.execute_query(&params, "CREATE TABLE dump_values (id INTEGER, label TEXT, document JSON, payload BLOB, optional TEXT)", None, 1, None).await.unwrap();
    driver.execute_query(&params, "WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM n WHERE id < 2105) INSERT INTO dump_values SELECT id, 'quote '' and unicode café', '{\"flag\":true}', X'00FF', NULL FROM n", None, 1, None).await.unwrap();
    let mut outputs = Vec::new();
    for read_only in [false, true] {
        let params = ConnectionParams {
            read_only,
            ..params.clone()
        };
        let mut output = Vec::new();
        crate::application::database_transfers::stream_sql_rows(
            &driver,
            &params,
            "sqlite",
            "SELECT * FROM dump_values ORDER BY id",
            "dump_values",
            None,
            |names, cells| {
                let cells = cells
                    .into_iter()
                    .map(|cell| {
                        json!({
                            "value":cell.value, "is_json":cell.is_json,
                        })
                    })
                    .collect::<Vec<_>>();
                output.push(json!({"columns":names,"cells":cells}));
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(output.len(), 2105);
        // Retain the exact SQL cell semantics, including the JSON/text distinction.
        outputs.push(output);
    }
    for (index, (writable, protected)) in outputs[0].iter().zip(&outputs[1]).enumerate() {
        assert_eq!(
            writable, protected,
            "export row {index} differs between policies"
        );
    }
}

#[tokio::test]
async fn temporary_write_grant_is_per_window_and_does_not_change_the_saved_connection() {
    use super::unlock::{self, Caller};
    use crate::application::queries::{execute_query, QueryRequestScope, QueryResponsePolicy};
    let (_serial, _temp, runtime, _params) = fixture().await;
    struct ResetClock;
    impl Drop for ResetClock {
        fn drop(&mut self) {
            unlock::clear_grants_for_test();
        }
    }
    let _reset = ResetClock;
    unlock::clear_grants_for_test();
    let cancellation = crate::commands::QueryCancellationState::default();
    let state = std::sync::Arc::new(crate::runtime::state::ApplicationState::default());
    let saved =
        crate::application::connections::load_connections(&runtime.paths.connections_file())
            .unwrap()
            .into_iter()
            .find(|connection| connection.id == "protected")
            .unwrap();
    assert!(saved.params.read_only);
    assert_eq!(
        saved.params.startup_script.as_deref(),
        Some("INSERT INTO items VALUES (99)")
    );

    let rejected = unlock::execute(
        &runtime,
        "protected",
        unlock::WriteUnlockCommand::Grant { minutes: 2 },
    )
    .await;
    assert!(rejected.is_err());

    unlock::scope(Caller::desktop("main"), async {
        assert!(unlock::execute(
            &runtime,
            "protected",
            unlock::WriteUnlockCommand::Grant { minutes: 2 },
        )
        .await
        .unwrap_err()
        .contains("1, 5 or 15"));

        let status = unlock::execute(
            &runtime,
            "protected",
            unlock::WriteUnlockCommand::Grant { minutes: 5 },
        )
        .await
        .unwrap();
        assert!(status.active);
        assert!(status.remaining_seconds > 4 * 60);

        execute_query(
            &runtime,
            &state,
            &cancellation,
            QueryRequestScope::DESKTOP,
            QueryResponsePolicy::Unbounded,
            "protected".into(),
            "INSERT INTO items VALUES (1)".into(),
            None,
            None,
            None,
            None,
            false,
            None,
        )
        .await
        .unwrap();
    })
    .await;

    let still_saved =
        crate::application::connections::load_connections(&runtime.paths.connections_file())
            .unwrap()
            .into_iter()
            .find(|connection| connection.id == "protected")
            .unwrap();
    assert!(still_saved.params.read_only);
    assert_eq!(
        still_saved.params.startup_script.as_deref(),
        Some("INSERT INTO items VALUES (99)")
    );

    unlock::scope(Caller::desktop("other"), async {
        let error = execute_query(
            &runtime,
            &state,
            &cancellation,
            QueryRequestScope::DESKTOP,
            QueryResponsePolicy::Unbounded,
            "protected".into(),
            "INSERT INTO items VALUES (2)".into(),
            None,
            None,
            None,
            None,
            false,
            None,
        )
        .await
        .unwrap_err();
        assert!(error.contains("read-only"), "{error}");
    })
    .await;

    unlock::scope(Caller::desktop("main"), async {
        unlock::set_now_for_test(Some(unlock::unix(1_000)));
        unlock::execute(
            &runtime,
            "protected",
            unlock::WriteUnlockCommand::Grant { minutes: 1 },
        )
        .await
        .unwrap();
        unlock::set_now_for_test(Some(unlock::unix(1_000 + 61)));
        let expired = unlock::execute(&runtime, "protected", unlock::WriteUnlockCommand::Status)
            .await
            .unwrap();
        assert!(!expired.active);
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }

        // A tab run leaves a transaction open, which holds the grant.
        let driver: std::sync::Arc<dyn crate::drivers::driver_trait::DatabaseDriver> =
            std::sync::Arc::new(crate::drivers::sqlite::SqliteDriver::new());
        report_tab_run(&runtime, driver.clone(), true);
        unlock::set_now_for_test(Some(unlock::unix(2_000)));
        unlock::execute(
            &runtime,
            "protected",
            unlock::WriteUnlockCommand::Grant { minutes: 1 },
        )
        .await
        .unwrap();
        unlock::set_now_for_test(Some(unlock::unix(2_000 + 120)));
        let held = unlock::execute(&runtime, "protected", unlock::WriteUnlockCommand::Status)
            .await
            .unwrap();
        assert!(held.active && held.held_for_transaction);
        execute_query(
            &runtime,
            &state,
            &cancellation,
            QueryRequestScope::DESKTOP,
            QueryResponsePolicy::Unbounded,
            "protected".into(),
            "INSERT INTO items VALUES (3)".into(),
            None,
            None,
            None,
            None,
            false,
            None,
        )
        .await
        .unwrap();
        let deferred = unlock::execute(
            &runtime,
            "protected",
            unlock::WriteUnlockCommand::Lock { rollback: false },
        )
        .await
        .unwrap();
        assert!(deferred.active && deferred.held_for_transaction);
        report_tab_run(&runtime, driver, false);
        let locked_after_query =
            unlock::execute(&runtime, "protected", unlock::WriteUnlockCommand::Status)
                .await
                .unwrap();
        assert!(!locked_after_query.active);
    })
    .await;

    unlock::clear_grants_for_test();
}

/// Run a statement in the `protected` connection's tab and report whether it
/// left a transaction open.
fn report_tab_run(
    runtime: &crate::runtime::RuntimeContext,
    driver: std::sync::Arc<dyn crate::drivers::driver_trait::DatabaseDriver>,
    in_transaction: bool,
) {
    let run = crate::application::query_sessions::register(None, "protected", "tab", driver, false)
        .unwrap();
    crate::application::query_sessions::report(
        runtime,
        run,
        Some(in_transaction),
        Default::default(),
        Default::default(),
    );
}
