use super::*;
use crate::application::cli_access::{ensure_cli_connection_allowed, resolve_cli_connection};
use crate::config::AppConfig;
use crate::models::{ConnectionParams, SavedConnection};

fn conn(id: &str, name: &str, driver: &str) -> SavedConnection {
    SavedConnection {
        id: id.to_string(),
        name: name.to_string(),
        params: ConnectionParams {
            driver: driver.to_string(),
            ..ConnectionParams::default()
        },
        plugin_secret_keys: Vec::new(),
        group_id: None,
        sort_order: None,
        detect_json_in_text_columns: None,
        appearance: None,
        tag_ids: None,
        environment: None,
        managed: false,
        managed_by: None,
    }
}

#[test]
fn connections_table_uses_the_shared_columns_rows_contract_and_sorted_order() {
    let a = conn("a", "Zebra", "sqlite");
    let b = conn("b", "Alpha", "mysql");
    let table = connections_table(&[&a, &b]);
    let names: Vec<&str> = table.columns.iter().map(|c| c.name.as_str()).collect();

    assert_eq!(names, ["id", "name", "driver"]);
    assert_eq!(
        table.rows[0],
        serde_json::json!(["b", "Alpha", "mysql"])
            .as_array()
            .unwrap()
            .clone()
    );
    assert_eq!(
        table.rows[1],
        serde_json::json!(["a", "Zebra", "sqlite"])
            .as_array()
            .unwrap()
            .clone()
    );
    assert_eq!(table.row_count, 2);
    assert!(table.limit.is_none());
    assert!(table.truncated_by.is_none());
}

#[test]
fn connections_table_has_a_stable_empty_shape() {
    let table = connections_table(&[]);
    assert_eq!(table.row_count, 0);
    assert!(table.rows.is_empty());
    assert_eq!(table.columns.len(), 3);
    assert!(table.truncated_by.is_none());
}

#[test]
fn connection_lookup_errors_map_to_the_documented_failure_kinds() {
    assert_eq!(
        connection_lookup_failure(&CliConnectionError::NotFound("x".into())),
        FailureKind::NotFoundOrDenied
    );
    assert_eq!(
        connection_lookup_failure(&CliConnectionError::Ambiguous {
            requested: "x".into(),
            candidates: vec!["a".into(), "b".into()],
        }),
        FailureKind::BadInput
    );
    assert_eq!(
        cli::exit_code(Err(connection_lookup_failure(
            &CliConnectionError::NotFound("x".into())
        ))),
        3
    );
    assert_eq!(
        cli::exit_code(Err(connection_lookup_failure(
            &CliConnectionError::Ambiguous {
                requested: "x".into(),
                candidates: vec![],
            }
        ))),
        2
    );
}

#[test]
fn a_revoked_connection_maps_to_not_found_denied_exit_code() {
    let all = vec![conn("a", "A", "sqlite")];
    let allowed = AppConfig {
        cli_allowed_connections: Some(vec!["a".to_string()]),
        ..AppConfig::default()
    };
    let visible = resolve_cli_connection(&all, &allowed, "a").unwrap();
    let revoked = AppConfig::default();
    let error = ensure_cli_connection_allowed(visible, &revoked).unwrap_err();

    assert_eq!(
        cli::exit_code(Err(connection_lookup_failure(&error))),
        cli::exit_code(Err(FailureKind::NotFoundOrDenied))
    );
    assert_eq!(cli::exit_code(Err(connection_lookup_failure(&error))), 3);
}

#[tokio::test]
async fn every_command_result_runs_cleanup_before_returning_the_code() {
    const CHILD_ENV: &str = "TABULARIS_CLI_CLEANUP_TEST_CHILD";
    if std::env::var_os(CHILD_ENV).is_none() {
        // The test drains process-global tunnel caches and stops external
        // drivers, so run it in its own test process like the isolated MCP
        // tunnel tests do. That keeps parallel K8s tunnel fixtures intact.
        let output = tokio::time::timeout(
            std::time::Duration::from_secs(30),
            tokio::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "transport::cli::commands::tests::every_command_result_runs_cleanup_before_returning_the_code",
                    "--nocapture",
                ])
                .env(CHILD_ENV, "1")
                .kill_on_drop(true)
                .output(),
        )
        .await
        .expect("isolated CLI cleanup test should finish promptly")
        .unwrap();
        assert!(
            output.status.success(),
            "isolated CLI cleanup test failed:\n{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        );
        let combined = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            combined.contains("1 passed"),
            "isolated cleanup filter did not run exactly one test:\n{combined}"
        );
        return;
    }

    // finish_command stops every external driver in the process-global
    // registry; serialise with plugin/registry tests that keep fixtures.
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;

    // A tracked helper that must actually be stopped by finish_command, not
    // merely counted as a cleanup invocation.
    let mut command = if cfg!(windows) {
        let mut command = std::process::Command::new("ping");
        command.args(["-n", "30", "127.0.0.1"]);
        command
    } else {
        let mut command = std::process::Command::new("sh");
        command.args(["-c", "exec sleep 30"]);
        command
    };
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let (starting, child) =
        crate::tunnel_processes::Starting::spawn(&mut command, crate::tunnel_processes::kill)
            .expect("test helper should spawn before shutdown");
    starting.started();
    assert!(crate::tunnel_processes::tracked_count_for_test() > 0);

    let before = CLEANUP_CALLS.load(std::sync::atomic::Ordering::Relaxed);
    assert_eq!(finish_command(7).await, 7);
    assert_eq!(
        CLEANUP_CALLS.load(std::sync::atomic::Ordering::Relaxed),
        before + 1
    );
    assert_eq!(crate::tunnel_processes::tracked_count_for_test(), 0);

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        if matches!(child.lock().unwrap().try_wait(), Ok(Some(_))) {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "finish_command left the tracked helper running"
        );
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}
