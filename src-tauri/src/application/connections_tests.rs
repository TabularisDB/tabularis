use super::*;
use crate::models::DatabaseSelection;
use crate::runtime::events::{NoopRuntimeEvents, RuntimeEvents};
use crate::runtime::paths::FixedRuntimePaths;
use crate::runtime::secrets::RuntimeSecrets;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Default)]
struct MemorySecrets {
    values: Mutex<HashMap<String, String>>,
}

#[derive(Default)]
struct RecordingEvents {
    values: Mutex<Vec<(String, Value)>>,
}

impl RuntimeEvents for RecordingEvents {
    fn emit(&self, event: &str, payload: Value) -> Result<(), String> {
        self.values
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .push((event.to_string(), payload));
        Ok(())
    }
}

impl RuntimeSecrets for MemorySecrets {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        Ok(self
            .values
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(account)
            .cloned())
    }

    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        self.values
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(account.to_string(), secret.to_string());
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        self.values
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(account);
        Ok(())
    }
}

fn fixture() -> (tempfile::TempDir, RuntimeContext, Arc<ApplicationState>) {
    let temp = tempfile::tempdir().unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().to_path_buf(),
            temp.path().to_path_buf(),
        )),
        Arc::new(NoopRuntimeEvents),
        Arc::new(MemorySecrets::default()),
    );
    (temp, runtime, Arc::new(ApplicationState::default()))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn connection_probes_overlap_without_releasing_the_provisioning_lock() {
    use crate::application::api::{
        ApplicationApi, ApplicationRequestContext, AuthorizationLevel, RuntimeApplicationApi,
    };
    use crate::drivers::registry::{register_driver, unregister_driver, REGISTRY_TEST_LOCK};
    use crate::plugins::driver::{test_driver_with_manifest, test_manifest};
    use serde_json::json;

    let _registry = REGISTRY_TEST_LOCK.lock().await;
    let (_temp, runtime, state) = fixture();
    let api = Arc::new(RuntimeApplicationApi::new(runtime, state.clone()));
    let slow = "provisioning-slow-probe-test";
    let healthy = "provisioning-healthy-probe-test";
    let (started_tx, started_rx) = mpsc::channel();
    let (finish_tx, finish_rx) = mpsc::channel::<()>();
    let mut manifest = test_manifest();
    manifest.id = slow.to_string();
    register_driver(test_driver_with_manifest(manifest, move |request| {
        assert_eq!(request.method, "test_connection");
        started_tx.send(()).unwrap();
        // Bound the fake's wait even when the regression test fails.
        finish_rx.recv_timeout(Duration::from_secs(15)).unwrap();
        Ok(json!({"success": true}))
    }))
    .await;
    let mut manifest = test_manifest();
    manifest.id = healthy.to_string();
    register_driver(test_driver_with_manifest(manifest, |request| {
        assert_eq!(request.method, "test_connection");
        Ok(json!({"success": true}))
    }))
    .await;

    let probe = |api: Arc<RuntimeApplicationApi>, driver: &str| {
        let command = ConnectionCommand::TestConnection {
            request: TestConnectionRequest {
                params: ConnectionParams {
                    driver: driver.to_string(),
                    host: Some("localhost".to_string()),
                    ..ConnectionParams::default()
                },
                connection_id: None,
                plugin_secret_changes: HashMap::new(),
                progress_id: None,
            },
        };
        async move {
            let context = ApplicationRequestContext {
                request_id: Uuid::new_v4().to_string(),
                deadline: Instant::now() + Duration::from_secs(15),
                cancellation_id: None,
                authorization: AuthorizationLevel::LocalAdmin,
                session_id: Some(Uuid::new_v4()),
                lease: Default::default(),
                principal: None,
                grant_epoch: None,
            };
            api.execute_connection_command(context, command).await
        }
    };

    let stalled = tokio::spawn(probe(api.clone(), slow));
    let started =
        tokio::task::spawn_blocking(move || started_rx.recv_timeout(Duration::from_secs(5)))
            .await
            .unwrap();
    let winner = tokio::time::timeout(Duration::from_secs(5), probe(api, healthy)).await;
    let writer_excluded = state.provisioning_lock.try_write().is_err();
    let _ = finish_tx.send(());
    let slow_result = stalled.await;
    unregister_driver(slow).await;
    unregister_driver(healthy).await;

    started.expect("the stalled probe reaches its driver first");
    assert_eq!(
        winner
            .expect("healthy probe must not wait for stalled probe")
            .unwrap(),
        json!("Connection successful!")
    );
    assert!(
        writer_excluded,
        "a probe must still exclude provisioning changes"
    );
    assert_eq!(
        slow_result.unwrap().unwrap(),
        json!("Connection successful!")
    );
}

#[test]
fn mcp_approval_overrides_survive_reload_and_can_be_cleared_independently() {
    use crate::models::McpApprovalMode::{All, Off, WritesOnly};

    let (dir, runtime, state) = fixture();
    let legacy_params = serde_json::json!({"driver": "sqlite", "database": "scratch.db"});
    let create = |name: &str, params: Value| {
        save_connection(
            &runtime,
            &state,
            name.into(),
            serde_json::from_value(params).unwrap(),
            Default::default(),
            None,
            None,
        )
        .unwrap()
    };
    let inherited = create("Inherited", legacy_params.clone());
    let overridden: Vec<_> = [("all", All), ("writes_only", WritesOnly), ("off", Off)]
        .into_iter()
        .map(|(value, mode)| {
            let mut params = legacy_params.clone();
            params["mcp_approval_mode"] = serde_json::json!(value);
            (create(value, params), mode)
        })
        .collect();

    let restarted = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(dir.path().into(), dir.path().into())),
        Arc::new(NoopRuntimeEvents),
        Arc::new(MemorySecrets::default()),
    );
    let file = load_file(&restarted).unwrap();
    assert!(find_connection(&file, &inherited.id)
        .unwrap()
        .params
        .mcp_approval_mode
        .is_none());
    for (connection, mode) in &overridden {
        let saved = find_connection(&file, &connection.id).unwrap();
        assert_eq!(saved.params.mcp_approval_mode, Some(Some(*mode)));
    }

    let (selected, _) = &overridden[2];
    let restarted_state = Arc::new(ApplicationState::default());
    let update = |params: Value| {
        update_connection(
            &restarted,
            &restarted_state,
            selected.id.clone(),
            None,
            "Renamed".into(),
            serde_json::from_value(params).unwrap(),
            Default::default(),
            None,
            None,
        )
        .unwrap()
    };
    assert_eq!(
        update(legacy_params.clone()).params.mcp_approval_mode,
        Some(Some(Off))
    );
    let mut clear = legacy_params;
    clear["mcp_approval_mode"] = Value::Null;
    assert!(update(clear).params.mcp_approval_mode.is_none());

    let file = load_file(&restarted).unwrap();
    let saved = &find_connection(&file, &selected.id).unwrap().params;
    assert!(serde_json::to_value(saved)
        .unwrap()
        .get("mcp_approval_mode")
        .is_none());
    assert_eq!(
        find_connection(&file, &overridden[0].0.id)
            .unwrap()
            .params
            .mcp_approval_mode,
        Some(Some(All))
    );
}

#[tokio::test]
async fn backup_approval_round_trip_canonicalizes_inheritance_and_keeps_overrides() {
    use crate::application::connection_files::{apply_export_payload, export_payload};
    use serde_json::json;

    for mode in [
        Value::Null,
        json!("all"),
        json!("writes_only"),
        json!("off"),
    ] {
        let (_temp, runtime, state) = fixture();
        let payload = serde_json::from_value(json!({
            "version": 1, "groups": [], "ssh_connections": [],
            "connections": [{"id":"original", "name":"DB", "params":{
                "driver":"sqlite", "database":"scratch.db", "mcp_approval_mode":mode
            }}]
        }))
        .unwrap();
        apply_export_payload(
            &runtime,
            &state.connection_cache,
            &state.credential_cache,
            payload,
            true,
        )
        .await
        .unwrap();
        let assert_modes = |file: Value, count: usize| {
            let rows = file["connections"].as_array().unwrap();
            assert_eq!(rows.len(), count);
            for row in rows {
                assert_eq!(
                    row["params"].get("mcp_approval_mode"),
                    (!mode.is_null()).then_some(&mode)
                );
            }
        };
        let disk = || {
            serde_json::from_slice(&std::fs::read(runtime.paths.connections_file()).unwrap())
                .unwrap()
        };
        assert_modes(disk(), 1);
        duplicate_connection(&runtime, &state, "original", true).unwrap();
        assert_modes(disk(), 2);
        let exported = export_payload(&runtime, false, None).await.unwrap();
        assert_modes(serde_json::to_value(exported).unwrap(), 2);
    }
}

fn connection_params(password: &str) -> ConnectionParams {
    ConnectionParams {
        driver: "postgres".to_string(),
        host: Some("127.0.0.1".to_string()),
        port: Some(5432),
        username: Some("browser-user".to_string()),
        password: Some(password.to_string()),
        database: DatabaseSelection::Single("browser-db".to_string()),
        save_in_keychain: Some(true),
        ..ConnectionParams::default()
    }
}

#[tokio::test]
async fn browser_connection_responses_keep_stored_secrets_write_only() {
    let (_temp, runtime, state) = fixture();
    let saved = execute(
        &runtime,
        &state,
        ConnectionCommand::SaveConnection {
            name: "Browser connection".to_string(),
            params: connection_params("stored-secret"),
            plugin_secret_changes: None,
            detect_json_in_text_columns: None,
            environment: Some("development".to_string()),
        },
    )
    .await
    .unwrap();

    assert!(saved["params"]["password"].is_null());
    let id = saved["id"].as_str().unwrap();
    assert_eq!(
        runtime.secrets.get(&format!("{id}:db")).unwrap().as_deref(),
        Some("stored-secret")
    );
    let persisted =
        crate::persistence::load_connections_file(&runtime.paths.connections_file()).unwrap();
    assert!(persisted.connections[0].params.password.is_none());

    let listed = execute(
        &runtime,
        &state,
        ConnectionCommand::GetConnectionsWithGroups,
    )
    .await
    .unwrap();
    assert!(listed["connections"][0]["params"]["password"].is_null());
}

/// The frontend derives delete dependents from exactly this payload, so the
/// redacted list must keep `credential_profile_id` while dropping the password.
#[tokio::test]
async fn get_connections_redacts_the_password_but_keeps_the_credential_profile_id() {
    let (_temp, runtime, state) = fixture();
    let profile = execute(
        &runtime,
        &state,
        ConnectionCommand::CreateCredentialProfile {
            name: "Shared".to_string(),
            username: "shared-user".to_string(),
            password: "profile-secret".to_string(),
        },
    )
    .await
    .unwrap();
    let profile_id = profile["id"].as_str().unwrap().to_string();

    let mut params = connection_params("inline-secret");
    params.credential_profile_id = Some(profile_id.clone());
    let saved = execute(
        &runtime,
        &state,
        ConnectionCommand::SaveConnection {
            name: "Linked".to_string(),
            params,
            plugin_secret_changes: None,
            detect_json_in_text_columns: None,
            environment: None,
        },
    )
    .await
    .unwrap();
    let connection_id = saved["id"].as_str().unwrap().to_string();

    let listed = execute(&runtime, &state, ConnectionCommand::GetConnections)
        .await
        .unwrap();
    let connection = listed
        .as_array()
        .unwrap()
        .iter()
        .find(|connection| connection["id"] == connection_id.as_str())
        .expect("the saved connection is listed");
    assert_eq!(
        connection["params"]["credential_profile_id"].as_str(),
        Some(profile_id.as_str())
    );
    assert!(connection["params"]["password"].is_null());
}

#[tokio::test]
async fn connection_groups_tags_ordering_and_duplication_share_one_service() {
    let (_temp, runtime, state) = fixture();
    let mut params = connection_params("plaintext-secret");
    params.save_in_keychain = Some(false);
    let saved = execute(
        &runtime,
        &state,
        ConnectionCommand::SaveConnection {
            name: "Original".to_string(),
            params,
            plugin_secret_changes: None,
            detect_json_in_text_columns: Some(true),
            environment: Some("staging".to_string()),
        },
    )
    .await
    .unwrap();
    let connection_id = saved["id"].as_str().unwrap().to_string();

    let group = execute(
        &runtime,
        &state,
        ConnectionCommand::CreateGroupPath {
            path: "Work/Reporting".to_string(),
            parent_id: None,
        },
    )
    .await
    .unwrap();
    let group_id = group["id"].as_str().unwrap().to_string();
    execute(
        &runtime,
        &state,
        ConnectionCommand::MoveConnectionToGroup {
            connection_id: connection_id.clone(),
            group_id: Some(group_id.clone()),
            sort_order: Some(4),
        },
    )
    .await
    .unwrap();

    let tag = execute(
        &runtime,
        &state,
        ConnectionCommand::CreateConnectionTag {
            name: "Reporting".to_string(),
            color: "#336699".to_string(),
        },
    )
    .await
    .unwrap();
    execute(
        &runtime,
        &state,
        ConnectionCommand::SetConnectionTags {
            connection_id: connection_id.clone(),
            tag_ids: vec![tag["id"].as_str().unwrap().to_string()],
        },
    )
    .await
    .unwrap();

    let duplicate = execute(
        &runtime,
        &state,
        ConnectionCommand::DuplicateConnection {
            id: connection_id.clone(),
            allow_approval_override: true,
        },
    )
    .await
    .unwrap();
    assert_eq!(duplicate["name"], "Original (Copy)");
    assert_eq!(duplicate["group_id"], group_id);
    assert!(duplicate["params"]["password"].is_null());

    let file =
        crate::persistence::load_connections_file(&runtime.paths.connections_file()).unwrap();
    assert_eq!(file.groups.len(), 2);
    assert_eq!(file.tags.len(), 1);
    assert_eq!(file.connections.len(), 2);
    assert_eq!(file.connections[0].sort_order, Some(4));
    assert_eq!(file.connections[0].tag_ids.as_ref().unwrap().len(), 1);

    execute(
        &runtime,
        &state,
        ConnectionCommand::DeleteConnection { id: connection_id },
    )
    .await
    .unwrap();
    let file =
        crate::persistence::load_connections_file(&runtime.paths.connections_file()).unwrap();
    assert_eq!(file.connections.len(), 1);
}

#[tokio::test]
async fn connection_test_failures_emit_correlated_progress() {
    let temp = tempfile::tempdir().unwrap();
    let events = Arc::new(RecordingEvents::default());
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().to_path_buf(),
            temp.path().to_path_buf(),
        )),
        events.clone(),
        Arc::new(MemorySecrets::default()),
    );
    let state = Arc::new(ApplicationState::default());
    let mut params = connection_params("");
    params.ssh_enabled = Some(true);

    let error = execute(
        &runtime,
        &state,
        ConnectionCommand::TestConnection {
            request: TestConnectionRequest {
                params,
                connection_id: None,
                plugin_secret_changes: Default::default(),
                progress_id: Some("progress-1".to_string()),
            },
        },
    )
    .await
    .unwrap_err();

    assert!(error.contains("Missing SSH Host"));
    let emitted = events
        .values
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    assert_eq!(emitted.len(), 2);
    assert_eq!(emitted[0].0, "connection-test-progress");
    assert_eq!(emitted[0].1["id"], "progress-1");
    assert_eq!(emitted[0].1["step"], "sshTunnel");
    assert_eq!(emitted[0].1["status"], "start");
    assert_eq!(emitted[1].1["step"], "sshTunnel");
    assert_eq!(emitted[1].1["status"], "error");
}

#[test]
fn tunnel_test_log_reports_the_socks5_listener_instead_of_the_database_port() {
    let mut resolved = connection_params("");
    resolved.port = Some(27017);
    assert_eq!(
        tunnel_endpoint_detail(&resolved).as_deref(),
        Some("127.0.0.1:27017")
    );

    resolved.socks5_proxy_host = Some("127.0.0.1".to_string());
    resolved.socks5_proxy_port = Some(40123);
    assert_eq!(
        tunnel_endpoint_detail(&resolved).as_deref(),
        Some("SOCKS5 127.0.0.1:40123")
    );
}

#[test]
fn test_log_host_port_keeps_url_hosts_and_named_ports() {
    assert_eq!(display_host_port("localhost", 5432), "localhost:5432");
    assert_eq!(display_host_port("192.168.1.10", 3306), "192.168.1.10:3306");
    assert_eq!(
        display_host_port("ws://127.0.0.1:8010", 8000),
        "ws://127.0.0.1:8010"
    );
    assert_eq!(
        display_host_port("wss://db.example.com", 8000),
        "wss://db.example.com"
    );
    assert_eq!(
        display_host_port("mongodb+srv://cluster.example.net", 27017),
        "mongodb+srv://cluster.example.net"
    );
    assert_eq!(
        display_host_port("db.example.com:5433", 5432),
        "db.example.com:5433"
    );
    assert_eq!(display_host_port("[::1]:5433", 5432), "[::1]:5433");
}

#[test]
fn test_log_host_port_brackets_bare_ipv6_hosts() {
    assert_eq!(display_host_port("[::1]", 5432), "[::1]:5432");
    assert_eq!(display_host_port("::1", 5432), "[::1]:5432");
    assert_eq!(display_host_port("2001:db8::1", 5432), "[2001:db8::1]:5432");
}

#[tokio::test]
async fn browser_active_connections_are_isolated_by_session() {
    let (_temp, runtime, state) = fixture();
    let session_a = Uuid::new_v4();
    let session_b = Uuid::new_v4();

    execute_for_session(
        &runtime,
        &state,
        Some(session_a),
        ConnectionCommand::RegisterActiveConnection {
            connection_id: "connection-a".to_string(),
        },
    )
    .await
    .unwrap();
    execute_for_session(
        &runtime,
        &state,
        Some(session_b),
        ConnectionCommand::RegisterActiveConnection {
            connection_id: "connection-b".to_string(),
        },
    )
    .await
    .unwrap();

    let active_a = execute_for_session(
        &runtime,
        &state,
        Some(session_a),
        ConnectionCommand::GetActiveConnections,
    )
    .await
    .unwrap();
    let active_b = execute_for_session(
        &runtime,
        &state,
        Some(session_b),
        ConnectionCommand::GetActiveConnections,
    )
    .await
    .unwrap();
    assert_eq!(active_a, serde_json::json!(["connection-a"]));
    assert_eq!(active_b, serde_json::json!(["connection-b"]));

    register_active_connection(
        &runtime,
        Some(&state),
        Some(session_a),
        "shared-connection".to_string(),
    )
    .await;
    register_active_connection(
        &runtime,
        Some(&state),
        Some(session_b),
        "shared-connection".to_string(),
    )
    .await;
    disconnect_connection(&runtime, Some(&state), Some(session_a), "shared-connection")
        .await
        .unwrap();
    let session_b_connections = active_connections(&state, Some(session_b)).await;
    assert!(session_b_connections.contains(&"shared-connection".to_string()));
    assert!(crate::health_check::active_connections()
        .await
        .contains(&"shared-connection".to_string()));

    crate::health_check::unregister_connection("connection-a").await;
    crate::health_check::unregister_connection("connection-b").await;
    crate::health_check::unregister_connection("shared-connection").await;
}

#[tokio::test]
async fn icon_upload_tokens_are_bound_to_the_authenticated_session() {
    let (_temp, runtime, state) = fixture();
    let owner = Uuid::new_v4();
    let other = Uuid::new_v4();
    let token =
        store_icon_upload(runtime.paths.data_dir(), owner, &[0x89, b'P', b'N', b'G']).unwrap();

    let rejected = execute(
        &runtime,
        &state,
        ConnectionCommand::SaveConnectionIcon {
            connection_id: "connection-1".to_string(),
            upload_token: token.clone(),
            session_id: other,
        },
    )
    .await;
    assert_eq!(rejected.unwrap_err(), "Icon upload token not found");

    let stored = execute(
        &runtime,
        &state,
        ConnectionCommand::SaveConnectionIcon {
            connection_id: "connection-1".to_string(),
            upload_token: token,
            session_id: owner,
        },
    )
    .await
    .unwrap();
    assert!(stored.as_str().unwrap().starts_with("connection-icons/"));
}

struct FailingSecrets {
    memory: MemorySecrets,
    fail_suffix: Option<&'static str>,
    block_config: Mutex<Option<PathBuf>>,
}

impl RuntimeSecrets for FailingSecrets {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        self.memory.get(account)
    }
    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        if self
            .fail_suffix
            .is_some_and(|suffix| account.ends_with(suffix))
        {
            return Err("Keychain unavailable".into());
        }
        self.memory.set(account, secret)?;
        if let Some(path) = self.block_config.lock().unwrap().take() {
            if path.is_file() {
                std::fs::remove_file(&path).unwrap();
            }
            std::fs::create_dir(&path).unwrap();
        }
        Ok(())
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        self.memory.delete(account)
    }
}

#[test]
fn keychain_failure_persists_passwords_and_reports_fallback_without_exposing_them() {
    let (temp, _, state) = fixture();
    let secrets = Arc::new(FailingSecrets {
        memory: MemorySecrets::default(),
        fail_suffix: Some(":ssh"),
        block_config: Mutex::new(None),
    });
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().into(),
            temp.path().into(),
        )),
        Arc::new(NoopRuntimeEvents),
        secrets.clone(),
    );
    let mut params = connection_params("db-secret");
    params.ssh_enabled = Some(true);
    params.ssh_password = Some("ssh-secret".into());
    let saved = save_connection(
        &runtime,
        &state,
        "Fallback".into(),
        params,
        Default::default(),
        None,
        None,
    )
    .unwrap();
    assert_eq!(saved.params.save_in_keychain, Some(false));
    assert_eq!(saved.params.password, None);
    let persisted = find_connection(&load_file(&runtime).unwrap(), &saved.id).unwrap();
    assert_eq!(persisted.params.password.as_deref(), Some("db-secret"));
    assert_eq!(persisted.params.ssh_password.as_deref(), Some("ssh-secret"));
    assert!(secrets.memory.values.lock().unwrap().is_empty());
}

#[test]
fn failed_config_save_rolls_back_new_credentials() {
    let (temp, runtime, state) = fixture();
    let secrets = Arc::new(FailingSecrets {
        memory: MemorySecrets::default(),
        fail_suffix: None,
        block_config: Mutex::new(Some(runtime.paths.connections_file())),
    });
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().into(),
            temp.path().into(),
        )),
        Arc::new(NoopRuntimeEvents),
        secrets.clone(),
    );
    assert!(save_connection(
        &runtime,
        &state,
        "Failure".into(),
        connection_params("secret"),
        Default::default(),
        None,
        None
    )
    .is_err());
    assert!(secrets.memory.values.lock().unwrap().is_empty());
}

#[test]
fn duplicate_clears_a_missing_uri_marker() {
    let (_temp, runtime, state) = fixture();
    let mut params = connection_params("secret");
    params.connection_uri = Some("postgres://user:secret@localhost/db".into());
    let original = save_connection(
        &runtime,
        &state,
        "Original".into(),
        params,
        Default::default(),
        None,
        None,
    )
    .unwrap();
    runtime
        .secrets
        .delete(&secret_account(&original.id, CONNECTION_URI_SUFFIX))
        .unwrap();
    let duplicate = duplicate_connection(&runtime, &state, &original.id, true).unwrap();
    assert_eq!(duplicate.params.connection_uri_in_keychain, None);
}

#[test]
fn password_recovery_rejects_a_stale_snapshot_before_writing_secrets() {
    let (_temp, runtime, state) = fixture();
    let mut original = connection_params("");
    original.password = None;
    original.save_in_keychain = Some(false);
    let saved = save_connection(
        &runtime,
        &state,
        "Orders".into(),
        original.clone(),
        Default::default(),
        None,
        None,
    )
    .unwrap();
    let expected = json(&saved).unwrap();
    let mut edited = original;
    edited.host = Some("new.example".into());
    let current = update_connection(
        &runtime,
        &state,
        saved.id.clone(),
        None,
        "Orders".into(),
        edited.clone(),
        Default::default(),
        None,
        None,
    )
    .unwrap();
    let recover = |snapshot: &Value, mut params: ConnectionParams| {
        params.password = Some("new-secret".into());
        params.save_in_keychain = Some(true);
        update_connection(
            &runtime,
            &state,
            saved.id.clone(),
            Some(snapshot),
            "Orders".into(),
            params,
            Default::default(),
            None,
            None,
        )
    };
    assert!(recover(&expected, saved.params)
        .unwrap_err()
        .contains("connection changed"));
    let account = secret_account(&saved.id, DB_SECRET_SUFFIX);
    assert!(runtime.secrets.get(&account).unwrap().is_none());
    assert_eq!(
        find_connection(&load_file(&runtime).unwrap(), &saved.id)
            .unwrap()
            .params
            .host,
        edited.host
    );
    recover(&json(current).unwrap(), edited).unwrap();
    assert_eq!(
        runtime.secrets.get(&account).unwrap().as_deref(),
        Some("new-secret")
    );
}

#[test]
fn update_omitted_password_retains_the_secret_when_disabling_keychain() {
    let (_temp, runtime, state) = fixture();
    let saved = save_connection(
        &runtime,
        &state,
        "Original".into(),
        connection_params("secret"),
        Default::default(),
        None,
        None,
    )
    .unwrap();
    let mut params = saved.params;
    params.save_in_keychain = Some(false);
    update_connection(
        &runtime,
        &state,
        saved.id.clone(),
        None,
        "Edited".into(),
        params,
        Default::default(),
        None,
        None,
    )
    .unwrap();
    let persisted = find_connection(&load_file(&runtime).unwrap(), &saved.id).unwrap();
    assert_eq!(persisted.params.password.as_deref(), Some("secret"));
    assert_eq!(
        runtime
            .secrets
            .get(&secret_account(&saved.id, DB_SECRET_SUFFIX))
            .unwrap(),
        None
    );
}

#[tokio::test]
async fn switching_to_multiple_databases_backfills_saved_queries_and_history() {
    use super::super::productivity::{self, ProductivityCommand};
    let (_temp, runtime, state) = fixture();
    let saved = save_connection(
        &runtime,
        &state,
        "Original".into(),
        connection_params("secret"),
        Default::default(),
        None,
        None,
    )
    .unwrap();
    let config = runtime.paths.config_dir();
    productivity::execute(
        config,
        ProductivityCommand::SaveQuery {
            connection_id: saved.id.clone(),
            name: "Query".into(),
            sql: "SELECT 1".into(),
            database: None,
        },
    )
    .await
    .unwrap();
    productivity::execute(
        config,
        ProductivityCommand::AddQueryHistoryEntry {
            connection_id: saved.id.clone(),
            sql: "SELECT 1".into(),
            executed_at: "2026-10-15".into(),
            execution_time_ms: None,
            status: "success".into(),
            rows_affected: None,
            error: None,
            database: None,
        },
    )
    .await
    .unwrap();
    let mut params = saved.params;
    params.database = DatabaseSelection::Multiple(vec!["browser-db".into(), "other".into()]);
    update_connection(
        &runtime,
        &state,
        saved.id.clone(),
        None,
        "Edited".into(),
        params,
        Default::default(),
        None,
        None,
    )
    .unwrap();
    let queries = productivity::execute(
        config,
        ProductivityCommand::GetSavedQueries {
            connection_id: saved.id.clone(),
        },
    )
    .await
    .unwrap();
    let history = productivity::execute(
        config,
        ProductivityCommand::GetQueryHistory {
            connection_id: saved.id,
        },
    )
    .await
    .unwrap();
    assert_eq!(queries[0]["database"], "browser-db");
    assert_eq!(history["entries"][0]["database"], "browser-db");
}

#[test]
fn switching_driver_does_not_keep_the_previous_drivers_uri() {
    let (_temp, runtime, state) = fixture();
    let mut params = connection_params("secret");
    params.connection_uri = Some("postgres://user:secret@localhost/db".into());
    let saved = save_connection(
        &runtime,
        &state,
        "Original".into(),
        params,
        Default::default(),
        None,
        None,
    )
    .unwrap();
    let mut params = saved.params;
    params.driver = "mysql".into();
    let updated = update_connection(
        &runtime,
        &state,
        saved.id.clone(),
        None,
        "Edited".into(),
        params,
        Default::default(),
        None,
        None,
    )
    .unwrap();
    assert_eq!(updated.params.connection_uri_in_keychain, None);
    assert_eq!(
        runtime
            .secrets
            .get(&secret_account(&saved.id, CONNECTION_URI_SUFFIX))
            .unwrap(),
        None
    );
}

#[test]
fn unreadable_existing_secret_is_not_overwritten_or_deleted() {
    struct UnreadableSecrets(Mutex<Vec<String>>);
    impl RuntimeSecrets for UnreadableSecrets {
        fn get(&self, _account: &str) -> Result<Option<String>, String> {
            Err("Read denied".into())
        }
        fn set(&self, _account: &str, _secret: &str) -> Result<(), String> {
            self.0.lock().unwrap().push("set".into());
            Ok(())
        }
        fn delete(&self, _account: &str) -> Result<(), String> {
            self.0.lock().unwrap().push("delete".into());
            Ok(())
        }
    }
    let (temp, _, _) = fixture();
    let secrets = Arc::new(UnreadableSecrets(Mutex::new(Vec::new())));
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().into(),
            temp.path().into(),
        )),
        Arc::new(NoopRuntimeEvents),
        secrets.clone(),
    );
    let mut writes = SecretWrites::default();
    assert!(writes
        .set(&runtime, "existing:db".into(), "replacement")
        .is_err());
    writes.rollback(&runtime);
    assert!(secrets.0.lock().unwrap().is_empty());
}

#[test]
fn plugin_secrets_live_in_the_keychain_for_the_whole_connection_lifecycle() {
    let (_temp, runtime, state) = fixture();
    let mut params = connection_params("db-secret");
    params.driver = "test-plugin".to_string();
    params
        .extra
        .insert("token".to_string(), "inline-token".to_string());
    let changes = HashMap::from([("token".to_string(), Some("stored-token".to_string()))]);
    let saved = save_connection(
        &runtime,
        &state,
        "Plugin".into(),
        params,
        changes,
        None,
        None,
    )
    .unwrap();
    let account = |id: &str| format!("{id}:plugin:test-plugin:token");

    assert_eq!(saved.plugin_secret_keys, vec!["token"]);
    let persisted = find_connection(&load_file(&runtime).unwrap(), &saved.id).unwrap();
    assert!(!persisted.params.extra.contains_key("token"));
    assert_eq!(
        runtime.secrets.get(&account(&saved.id)).unwrap().as_deref(),
        Some("stored-token")
    );
    assert_eq!(
        load_plugin_secrets(&runtime, &persisted)
            .get("token")
            .map(String::as_str),
        Some("stored-token")
    );

    let duplicate = duplicate_connection(&runtime, &state, &saved.id, true).unwrap();
    assert_eq!(duplicate.plugin_secret_keys, vec!["token"]);
    assert_eq!(
        runtime
            .secrets
            .get(&account(&duplicate.id))
            .unwrap()
            .as_deref(),
        Some("stored-token")
    );

    let cleared = HashMap::from([("token".to_string(), None)]);
    let updated = update_connection(
        &runtime,
        &state,
        saved.id.clone(),
        None,
        "Plugin".into(),
        persisted.params,
        cleared,
        None,
        None,
    )
    .unwrap();
    assert!(updated.plugin_secret_keys.is_empty());
    assert_eq!(runtime.secrets.get(&account(&saved.id)).unwrap(), None);

    delete_connection(&runtime, &state, &duplicate.id).unwrap();
    assert_eq!(runtime.secrets.get(&account(&duplicate.id)).unwrap(), None);
}

#[test]
fn sql_builder_secrets_bind_stored_plugin_secrets_and_tolerate_missing_ones() {
    let (_temp, runtime, _state) = fixture();
    runtime
        .secrets
        .set("conn-1:plugin:test-plugin:credential", "stored-credential")
        .unwrap();
    let mut connection = SavedConnection {
        id: "conn-1".to_string(),
        name: "Plugin".to_string(),
        params: ConnectionParams {
            driver: "test-plugin".to_string(),
            host: Some("db.internal".to_string()),
            ssh_enabled: Some(true),
            ..ConnectionParams::default()
        },
        plugin_secret_keys: vec!["credential".to_string(), "missing".to_string()],
        group_id: None,
        sort_order: None,
        detect_json_in_text_columns: None,
        appearance: None,
        tag_ids: None,
        environment: None,
        managed: false,
        managed_by: None,
    };

    bind_sql_builder_secrets(&runtime, &mut connection).unwrap();
    let built = crate::commands::sql_builder_params(&connection, Some("analytics".into()));

    assert_eq!(
        built.extra.get("credential").map(String::as_str),
        Some("stored-credential")
    );
    assert!(!built.extra.contains_key("missing"));
    assert_eq!(built.host.as_deref(), Some("db.internal"));
    assert_eq!(
        built.database,
        DatabaseSelection::Single("analytics".to_string())
    );
}

fn fixture_with_secrets() -> (
    tempfile::TempDir,
    RuntimeContext,
    Arc<ApplicationState>,
    Arc<MemorySecrets>,
) {
    let temp = tempfile::tempdir().unwrap();
    let secrets = Arc::new(MemorySecrets::default());
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().to_path_buf(),
            temp.path().to_path_buf(),
        )),
        Arc::new(NoopRuntimeEvents),
        secrets.clone(),
    );
    (
        temp,
        runtime,
        Arc::new(ApplicationState::default()),
        secrets,
    )
}

fn stored_accounts(secrets: &MemorySecrets, connection_id: &str) -> Vec<String> {
    let mut accounts: Vec<String> = secrets
        .values
        .lock()
        .unwrap()
        .keys()
        .filter(|account| account.starts_with(connection_id))
        .cloned()
        .collect();
    accounts.sort();
    accounts
}

async fn add_history(runtime: &RuntimeContext, connection_id: &str) {
    use super::super::productivity::{self, ProductivityCommand};
    productivity::execute(
        runtime.paths.config_dir(),
        ProductivityCommand::AddQueryHistoryEntry {
            connection_id: connection_id.into(),
            sql: "SELECT 1".into(),
            executed_at: "2026-10-22".into(),
            execution_time_ms: None,
            status: "success".into(),
            rows_affected: None,
            error: None,
            database: None,
        },
    )
    .await
    .unwrap();
}

async fn history_len(runtime: &RuntimeContext, connection_id: &str) -> usize {
    use super::super::productivity::{self, ProductivityCommand};
    productivity::execute(
        runtime.paths.config_dir(),
        ProductivityCommand::GetQueryHistory {
            connection_id: connection_id.into(),
        },
    )
    .await
    .unwrap()["entries"]
        .as_array()
        .unwrap()
        .len()
}

#[tokio::test]
async fn deleting_a_connection_removes_its_secrets_and_history() {
    let (_temp, runtime, state, secrets) = fixture_with_secrets();
    let saved = save_connection(
        &runtime,
        &state,
        "Doomed".into(),
        connection_params("secret"),
        Default::default(),
        None,
        None,
    )
    .unwrap();
    add_history(&runtime, &saved.id).await;
    assert!(!stored_accounts(&secrets, &saved.id).is_empty());

    delete_connection(&runtime, &state, &saved.id).unwrap();

    assert!(stored_accounts(&secrets, &saved.id).is_empty());
    assert_eq!(history_len(&runtime, &saved.id).await, 0);
}

#[tokio::test]
async fn deleting_a_connection_removes_its_schema_notes() {
    use super::super::schema_notes;
    let (_temp, runtime, state, _secrets) = fixture_with_secrets();
    let saved = save_connection(
        &runtime,
        &state,
        "Documented".into(),
        connection_params("secret"),
        Default::default(),
        None,
        None,
    )
    .unwrap();
    let config_dir = runtime.paths.config_dir();
    schema_notes::set_note(config_dir, &saved.id, None, None, "Shop".into()).unwrap();
    let path = schema_notes::notes_path(config_dir, &saved.id).unwrap();
    assert!(path.exists());

    delete_connection(&runtime, &state, &saved.id).unwrap();

    assert!(!path.exists());
}

#[tokio::test]
async fn deleting_a_group_cleans_up_every_connection_in_it() {
    let (_temp, runtime, state, secrets) = fixture_with_secrets();
    let group = execute(
        &runtime,
        &state,
        ConnectionCommand::CreateConnectionGroup {
            name: "Doomed".into(),
            parent_id: None,
        },
    )
    .await
    .unwrap();
    let group_id = group["id"].as_str().unwrap().to_string();
    let saved = save_connection(
        &runtime,
        &state,
        "Grouped".into(),
        connection_params("secret"),
        Default::default(),
        None,
        None,
    )
    .unwrap();
    execute(
        &runtime,
        &state,
        ConnectionCommand::MoveConnectionToGroup {
            connection_id: saved.id.clone(),
            group_id: Some(group_id.clone()),
            sort_order: None,
        },
    )
    .await
    .unwrap();
    add_history(&runtime, &saved.id).await;

    execute(
        &runtime,
        &state,
        ConnectionCommand::DeleteConnectionGroup { id: group_id },
    )
    .await
    .unwrap();

    assert!(load_file(&runtime).unwrap().connections.is_empty());
    assert!(stored_accounts(&secrets, &saved.id).is_empty());
    assert_eq!(history_len(&runtime, &saved.id).await, 0);
}

#[test]
fn iam_guard_requires_a_token() {
    let error = require_iam_token(true, None).unwrap_err();
    assert!(error.contains("AWS IAM authentication is enabled"));
    assert!(error.contains("15 minutes"));
    assert!(require_iam_token(true, Some("")).is_err());
    require_iam_token(true, Some("token")).unwrap();
    require_iam_token(false, None).unwrap();
}

#[tokio::test]
async fn testing_an_iam_connection_never_uses_the_stored_password() {
    let (_temp, runtime, state, _secrets) = fixture_with_secrets();
    let mut params = connection_params("stale-token");
    params.use_iam_auth = Some(true);
    let saved = save_connection(
        &runtime,
        &state,
        "IAM".into(),
        params,
        Default::default(),
        None,
        None,
    )
    .unwrap();
    let mut request_params = saved.params.clone();
    request_params.password = None;
    let error = execute(
        &runtime,
        &state,
        ConnectionCommand::TestConnection {
            request: TestConnectionRequest {
                params: request_params,
                connection_id: Some(saved.id.clone()),
                progress_id: None,
                plugin_secret_changes: Default::default(),
            },
        },
    )
    .await
    .unwrap_err();
    assert!(
        error.contains("AWS IAM authentication is enabled"),
        "{error}"
    );

    let mut restored = saved.params.clone();
    restore_secrets(&runtime, &saved.id, &mut restored).unwrap();
    assert_eq!(restored.password, None);
}

#[test]
fn duplicating_an_iam_connection_does_not_copy_the_token() {
    let (_temp, runtime, state, secrets) = fixture_with_secrets();
    let mut params = connection_params("stale-token");
    params.use_iam_auth = Some(true);
    let saved = save_connection(
        &runtime,
        &state,
        "IAM".into(),
        params,
        Default::default(),
        None,
        None,
    )
    .unwrap();
    let copy = duplicate_connection(&runtime, &state, &saved.id, true).unwrap();
    assert!(!stored_accounts(&secrets, &copy.id).contains(&format!("{}:db", copy.id)));
}

#[test]
fn a_missing_keychain_uri_fails_the_connection_with_a_clear_message() {
    let (_temp, runtime, state, secrets) = fixture_with_secrets();
    let mut params = connection_params("secret");
    params.connection_uri = Some("postgres://user:secret@localhost/db".into());
    let saved = save_connection(
        &runtime,
        &state,
        "URI".into(),
        params,
        Default::default(),
        None,
        None,
    )
    .unwrap();
    secrets
        .values
        .lock()
        .unwrap()
        .remove(&format!("{}:connection_uri", saved.id));
    let error = resolve_saved_connection_params(&runtime, None, &saved.id).unwrap_err();
    assert_eq!(
        error,
        "Stored connection URI is unavailable in the OS keychain"
    );
}

#[test]
fn ssh_secrets_follow_the_tunnel_toggle() {
    let (_temp, runtime, state, secrets) = fixture_with_secrets();
    let mut params = connection_params("secret");
    params.ssh_password = Some("ssh-secret".into());
    let without_ssh = save_connection(
        &runtime,
        &state,
        "No tunnel".into(),
        params.clone(),
        Default::default(),
        None,
        None,
    )
    .unwrap();
    assert_eq!(
        stored_accounts(&secrets, &without_ssh.id),
        vec![format!("{}:db", without_ssh.id)]
    );

    params.ssh_enabled = Some(true);
    params.ssh_key_passphrase = Some("passphrase".into());
    let with_ssh = save_connection(
        &runtime,
        &state,
        "Tunnel".into(),
        params,
        Default::default(),
        None,
        None,
    )
    .unwrap();
    let ssh_password = format!("{}:ssh", with_ssh.id);
    let passphrase = format!("{}:ssh_passphrase", with_ssh.id);

    // An empty passphrase field keeps the stored one.
    let mut edit = with_ssh.params.clone();
    edit.ssh_key_passphrase = Some(" ".into());
    update_connection(
        &runtime,
        &state,
        with_ssh.id.clone(),
        None,
        "Tunnel".into(),
        edit.clone(),
        Default::default(),
        None,
        None,
    )
    .unwrap();
    assert!(stored_accounts(&secrets, &with_ssh.id).contains(&passphrase));

    // Turning the tunnel off drops its secrets.
    edit.ssh_enabled = Some(false);
    update_connection(
        &runtime,
        &state,
        with_ssh.id.clone(),
        None,
        "Tunnel".into(),
        edit,
        Default::default(),
        None,
        None,
    )
    .unwrap();
    let accounts = stored_accounts(&secrets, &with_ssh.id);
    assert!(!accounts.contains(&ssh_password));
    assert!(!accounts.contains(&passphrase));
    assert!(accounts.contains(&format!("{}:db", with_ssh.id)));
}

#[tokio::test]
async fn creating_a_sqlite_database_saves_a_connection_to_the_new_file() {
    let (temp, runtime, state) = fixture();
    let path = temp.path().join("inventory.sqlite");
    let created = execute(
        &runtime,
        &state,
        ConnectionCommand::CreateSqliteDatabase {
            path: path.to_string_lossy().into_owned(),
        },
    )
    .await
    .unwrap();
    assert!(path.is_file());
    assert_eq!(created["params"]["driver"], "sqlite");
    assert_eq!(load_file(&runtime).unwrap().connections.len(), 1);
}

fn credential_profile(id: &str, username: &str) -> CredentialProfile {
    CredentialProfile {
        id: id.to_string(),
        name: format!("{id} profile"),
        username: username.to_string(),
    }
}

fn profile_connection(
    id: &str,
    username: &str,
    password: Option<&str>,
    profile_id: Option<&str>,
) -> SavedConnection {
    SavedConnection {
        id: id.to_string(),
        name: id.to_string(),
        params: ConnectionParams {
            driver: "postgres".to_string(),
            host: Some("127.0.0.1".to_string()),
            port: Some(5432),
            username: Some(username.to_string()),
            password: password.map(str::to_string),
            database: DatabaseSelection::Single("browser-db".to_string()),
            save_in_keychain: Some(false),
            credential_profile_id: profile_id.map(str::to_string),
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

fn store_profile_fixture(
    runtime: &RuntimeContext,
    connections: Vec<SavedConnection>,
    profiles: Vec<CredentialProfile>,
) {
    crate::persistence::save_connections_file(
        &runtime.paths.connections_file(),
        &ConnectionsFile {
            connections,
            credential_profiles: profiles,
            ..ConnectionsFile::default()
        },
    )
    .unwrap();
}

fn load_profile_fixture_connection(runtime: &RuntimeContext, id: &str) -> SavedConnection {
    load_file(runtime)
        .unwrap()
        .connections
        .into_iter()
        .find(|connection| connection.id == id)
        .unwrap()
}

#[test]
fn two_connections_share_one_credential_profile() {
    let (_temp, runtime, _state, secrets) = fixture_with_secrets();
    secrets
        .set(
            &profile_db_secret_account("shared-profile"),
            "shared-password",
        )
        .unwrap();
    store_profile_fixture(
        &runtime,
        vec![
            profile_connection(
                "first",
                "first-inline",
                Some("first-inline-password"),
                Some("shared-profile"),
            ),
            profile_connection(
                "second",
                "second-inline",
                Some("second-inline-password"),
                Some("shared-profile"),
            ),
        ],
        vec![credential_profile("shared-profile", "shared-user")],
    );

    let (_, first) = resolve_saved_connection_params(&runtime, None, "first").unwrap();
    let (_, second) = resolve_saved_connection_params(&runtime, None, "second").unwrap();

    for resolved in [first, second] {
        assert_eq!(resolved.username.as_deref(), Some("shared-user"));
        assert_eq!(resolved.password.as_deref(), Some("shared-password"));
    }
}

#[test]
fn credential_profile_username_and_password_override_connection_credentials() {
    let (_temp, runtime, _state, secrets) = fixture_with_secrets();
    secrets
        .set(&profile_db_secret_account("profile-1"), "profile-password")
        .unwrap();
    store_profile_fixture(
        &runtime,
        vec![profile_connection(
            "conn-1",
            "inline-user",
            Some("inline-password"),
            Some("profile-1"),
        )],
        vec![credential_profile("profile-1", "profile-user")],
    );

    let (_, resolved) = resolve_saved_connection_params(&runtime, None, "conn-1").unwrap();

    assert_eq!(resolved.username.as_deref(), Some("profile-user"));
    assert_eq!(resolved.password.as_deref(), Some("profile-password"));
}

#[test]
fn missing_credential_profile_fails_closed_instead_of_using_the_connection_password() {
    let (_temp, runtime, _state, _secrets) = fixture_with_secrets();
    store_profile_fixture(
        &runtime,
        vec![profile_connection(
            "conn-1",
            "inline-user",
            Some("inline-password"),
            Some("missing-profile"),
        )],
        Vec::new(),
    );

    let error = resolve_saved_connection_params(&runtime, None, "conn-1").unwrap_err();

    assert!(
        error.contains("Credential profile 'missing-profile' not found"),
        "{error}"
    );
}

#[test]
fn credential_profile_without_a_stored_password_fails_closed() {
    let (_temp, runtime, _state, _secrets) = fixture_with_secrets();
    store_profile_fixture(
        &runtime,
        vec![profile_connection(
            "conn-1",
            "inline-user",
            Some("inline-password"),
            Some("profile-1"),
        )],
        vec![credential_profile("profile-1", "profile-user")],
    );

    let error = resolve_saved_connection_params(&runtime, None, "conn-1").unwrap_err();

    assert!(
        error.contains("Password for credential profile 'profile-1' is unavailable"),
        "{error}"
    );
}

#[test]
fn iam_and_legacy_connections_are_unchanged() {
    let (_temp, runtime, _state, secrets) = fixture_with_secrets();
    let mut iam = profile_connection("iam", "iam-user", Some("iam-token"), None);
    iam.params.use_iam_auth = Some(true);
    let mut legacy = profile_connection("legacy", "legacy-user", None, None);
    legacy.params.save_in_keychain = Some(true);
    store_profile_fixture(&runtime, vec![iam, legacy], Vec::new());
    secrets.set("legacy:db", "legacy-secret").unwrap();

    let (_, iam) = resolve_saved_connection_params(&runtime, None, "iam").unwrap();
    assert_eq!(iam.username.as_deref(), Some("iam-user"));
    assert_eq!(iam.password.as_deref(), Some("iam-token"));

    let (_, legacy) = resolve_saved_connection_params(&runtime, None, "legacy").unwrap();
    assert_eq!(legacy.username.as_deref(), Some("legacy-user"));
    assert_eq!(legacy.password.as_deref(), Some("legacy-secret"));
}

#[test]
fn sql_builder_uses_the_credential_profile_without_falling_back() {
    let (_temp, runtime, _state, secrets) = fixture_with_secrets();
    secrets
        .set(&profile_db_secret_account("profile-1"), "profile-password")
        .unwrap();
    secrets.set("conn-1:db", "connection-password").unwrap();
    let mut connection = profile_connection("conn-1", "inline-user", None, Some("profile-1"));
    connection.params.save_in_keychain = Some(true);
    store_profile_fixture(
        &runtime,
        vec![connection],
        vec![credential_profile("profile-1", "profile-user")],
    );

    let mut connection = load_profile_fixture_connection(&runtime, "conn-1");
    bind_sql_builder_secrets(&runtime, &mut connection).unwrap();

    assert_eq!(connection.params.username.as_deref(), Some("profile-user"));
    assert_eq!(
        connection.params.password.as_deref(),
        Some("profile-password")
    );
}

#[test]
fn sql_builder_fails_closed_when_credential_profile_is_missing() {
    let (_temp, runtime, _state, secrets) = fixture_with_secrets();
    let missing_profile = profile_connection(
        "conn-2",
        "inline-user",
        Some("inline-password"),
        Some("missing"),
    );
    store_profile_fixture(&runtime, vec![missing_profile], Vec::new());
    secrets.set("conn-2:db", "connection-password").unwrap();
    let mut connection = load_profile_fixture_connection(&runtime, "conn-2");

    let error = bind_sql_builder_secrets(&runtime, &mut connection).unwrap_err();

    assert!(error.contains("Credential profile 'missing' not found"));
    assert_eq!(connection.params.username.as_deref(), Some("inline-user"));
    assert_eq!(connection.params.password.as_deref(), None);
}

#[test]
fn sql_builder_fails_closed_when_credential_profile_password_is_missing() {
    let (_temp, runtime, _state, _secrets) = fixture_with_secrets();
    store_profile_fixture(
        &runtime,
        vec![profile_connection(
            "conn-1",
            "inline-user",
            Some("inline-password"),
            Some("profile-1"),
        )],
        vec![credential_profile("profile-1", "profile-user")],
    );
    let mut connection = load_profile_fixture_connection(&runtime, "conn-1");

    let error = bind_sql_builder_secrets(&runtime, &mut connection).unwrap_err();

    assert!(error.contains("Password for credential profile 'profile-1'"));
    assert_eq!(connection.params.username.as_deref(), Some("inline-user"));
    assert_eq!(connection.params.password.as_deref(), None);
}

#[test]
fn credential_profile_password_does_not_share_keychain_account_with_connection_id() {
    let (_temp, runtime, _state, secrets) = fixture_with_secrets();
    let shared_id = "shared-id";
    secrets
        .set(&format!("{shared_id}:db"), "connection-password")
        .unwrap();
    secrets
        .set(&profile_db_secret_account(shared_id), "profile-password")
        .unwrap();
    store_profile_fixture(
        &runtime,
        vec![profile_connection(
            shared_id,
            "inline-user",
            Some("inline-password"),
            Some(shared_id),
        )],
        vec![credential_profile(shared_id, "profile-user")],
    );

    let (_, resolved) = resolve_saved_connection_params(&runtime, None, shared_id).unwrap();
    assert_eq!(resolved.username.as_deref(), Some("profile-user"));
    assert_eq!(resolved.password.as_deref(), Some("profile-password"));

    secrets.delete(&format!("{shared_id}:db")).unwrap();
    let (_, without_connection_secret) =
        resolve_saved_connection_params(&runtime, None, shared_id).unwrap();
    assert_eq!(
        without_connection_secret.password.as_deref(),
        Some("profile-password")
    );
}

#[test]
fn connection_test_request_uses_the_credential_profile() {
    let (_temp, runtime, _state, secrets) = fixture_with_secrets();
    secrets
        .set(&profile_db_secret_account("profile-1"), "profile-password")
        .unwrap();
    store_profile_fixture(
        &runtime,
        vec![profile_connection(
            "conn-1",
            "inline-user",
            Some("inline-password"),
            Some("profile-1"),
        )],
        vec![credential_profile("profile-1", "profile-user")],
    );

    let connection = load_profile_fixture_connection(&runtime, "conn-1");
    let mut request = TestConnectionRequest {
        params: connection.params,
        connection_id: Some("conn-1".to_string()),
        plugin_secret_changes: std::collections::HashMap::new(),
        progress_id: None,
    };

    prepare_connection_request(&runtime, &mut request).unwrap();

    assert_eq!(request.params.username.as_deref(), Some("profile-user"));
    assert_eq!(request.params.password.as_deref(), Some("profile-password"));
}

#[tokio::test]
async fn credential_profile_create_list_and_update_never_expose_passwords() {
    let (_temp, runtime, state) = fixture();
    let created = execute(
        &runtime,
        &state,
        ConnectionCommand::CreateCredentialProfile {
            name: "Shared login".to_string(),
            username: "db-user".to_string(),
            password: "initial-password".to_string(),
        },
    )
    .await
    .unwrap();
    let profile_id = created["id"].as_str().unwrap().to_string();
    assert!(created.get("password").is_none());

    let listed = execute(&runtime, &state, ConnectionCommand::ListCredentialProfiles)
        .await
        .unwrap();
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert!(listed[0].get("password").is_none());

    execute(
        &runtime,
        &state,
        ConnectionCommand::UpdateCredentialProfile {
            id: profile_id.clone(),
            name: "Shared login".to_string(),
            username: "db-user-2".to_string(),
            password: Some("rotated-password".to_string()),
        },
    )
    .await
    .unwrap();

    let listed_after = execute(&runtime, &state, ConnectionCommand::ListCredentialProfiles)
        .await
        .unwrap();
    assert_eq!(listed_after[0]["username"], "db-user-2");
    assert_eq!(
        runtime
            .secrets
            .get(&profile_db_secret_account(&profile_id))
            .unwrap()
            .as_deref(),
        Some("rotated-password")
    );
}

#[tokio::test]
async fn rotating_a_credential_profile_password_updates_all_linked_connections() {
    let (_temp, runtime, state) = fixture();
    let profile = execute(
        &runtime,
        &state,
        ConnectionCommand::CreateCredentialProfile {
            name: "Shared".to_string(),
            username: "shared-user".to_string(),
            password: "password-v1".to_string(),
        },
    )
    .await
    .unwrap();
    let profile_id = profile["id"].as_str().unwrap().to_string();

    let mut params = connection_params("ignored-inline");
    params.credential_profile_id = Some(profile_id.clone());
    let mut connection_ids = Vec::new();
    for name in ["conn-a", "conn-b"] {
        let saved = execute(
            &runtime,
            &state,
            ConnectionCommand::SaveConnection {
                name: name.to_string(),
                params: params.clone(),
                plugin_secret_changes: None,
                detect_json_in_text_columns: None,
                environment: None,
            },
        )
        .await
        .unwrap();
        connection_ids.push(saved["id"].as_str().unwrap().to_string());
    }

    execute(
        &runtime,
        &state,
        ConnectionCommand::UpdateCredentialProfile {
            id: profile_id.clone(),
            name: "Shared".to_string(),
            username: "shared-user".to_string(),
            password: Some("password-v2".to_string()),
        },
    )
    .await
    .unwrap();

    for connection_id in connection_ids {
        let connection = load_profile_fixture_connection(&runtime, &connection_id);
        let mut request = TestConnectionRequest {
            params: connection.params,
            connection_id: Some(connection_id.to_string()),
            plugin_secret_changes: HashMap::new(),
            progress_id: None,
        };
        prepare_connection_request(&runtime, &mut request).unwrap();
        assert_eq!(request.params.password.as_deref(), Some("password-v2"));
    }
}

#[tokio::test]
async fn save_connection_with_profile_does_not_write_connection_db_secret() {
    let (_temp, runtime, state) = fixture();
    let profile = execute(
        &runtime,
        &state,
        ConnectionCommand::CreateCredentialProfile {
            name: "Shared".to_string(),
            username: "profile-user".to_string(),
            password: "profile-password".to_string(),
        },
    )
    .await
    .unwrap();
    let profile_id = profile["id"].as_str().unwrap().to_string();

    let mut params = connection_params("inline-should-not-persist");
    params.credential_profile_id = Some(profile_id.clone());
    let saved = execute(
        &runtime,
        &state,
        ConnectionCommand::SaveConnection {
            name: "Linked".to_string(),
            params,
            plugin_secret_changes: None,
            detect_json_in_text_columns: None,
            environment: None,
        },
    )
    .await
    .unwrap();
    let connection_id = saved["id"].as_str().unwrap();
    assert!(runtime
        .secrets
        .get(&format!("{connection_id}:db"))
        .unwrap()
        .is_none());
    assert_eq!(
        runtime
            .secrets
            .get(&profile_db_secret_account(&profile_id))
            .unwrap()
            .as_deref(),
        Some("profile-password")
    );
}

#[tokio::test]
async fn legacy_connection_save_without_profile_still_writes_connection_db_secret() {
    let (_temp, runtime, state) = fixture();
    let saved = execute(
        &runtime,
        &state,
        ConnectionCommand::SaveConnection {
            name: "Standalone".to_string(),
            params: connection_params("standalone-password"),
            plugin_secret_changes: None,
            detect_json_in_text_columns: None,
            environment: None,
        },
    )
    .await
    .unwrap();
    let connection_id = saved["id"].as_str().unwrap();
    assert_eq!(
        runtime
            .secrets
            .get(&format!("{connection_id}:db"))
            .unwrap()
            .as_deref(),
        Some("standalone-password")
    );
}

struct FailProfilePasswordSecrets {
    inner: MemorySecrets,
}

impl RuntimeSecrets for FailProfilePasswordSecrets {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        self.inner.get(account)
    }

    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        if account.ends_with(":profile:db") {
            return Err("simulated keychain failure".to_string());
        }
        self.inner.set(account, secret)
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        self.inner.delete(account)
    }
}

/// `get` fails for one profile password account and delegates every other call.
struct FailOneProfileReadSecrets {
    inner: Arc<MemorySecrets>,
    failing_account: String,
}

impl RuntimeSecrets for FailOneProfileReadSecrets {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        if account == self.failing_account {
            return Err("simulated keychain read failure".to_string());
        }
        self.inner.get(account)
    }

    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        self.inner.set(account, secret)
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        self.inner.delete(account)
    }
}

#[test]
fn collect_secret_values_keeps_other_passwords_when_one_profile_read_fails() {
    let (_temp, runtime, state, secrets) = fixture_with_secrets();
    let failing = create_credential_profile(
        &runtime,
        &state,
        "Hidden".to_string(),
        "hidden-user".to_string(),
        "failing-profile-secret".to_string(),
    )
    .unwrap();
    let readable = create_credential_profile(
        &runtime,
        &state,
        "Visible".to_string(),
        "visible-user".to_string(),
        "readable-profile-secret".to_string(),
    )
    .unwrap();
    save_connection(
        &runtime,
        &state,
        "Own password".into(),
        connection_params("connection-secret"),
        Default::default(),
        None,
        None,
    )
    .unwrap();
    let file = load_file(&runtime).unwrap();
    assert_eq!(file.credential_profiles[0].id, failing.id);
    assert_eq!(file.credential_profiles[1].id, readable.id);

    let runtime = RuntimeContext::new(
        runtime.paths.clone(),
        runtime.events.clone(),
        Arc::new(FailOneProfileReadSecrets {
            inner: secrets,
            failing_account: profile_db_secret_account(&failing.id),
        }),
    );
    let values = collect_secret_values(&runtime).unwrap();
    assert!(values
        .iter()
        .any(|value| value == "readable-profile-secret"));
    assert!(values.iter().any(|value| value == "connection-secret"));
    assert!(!values.iter().any(|value| value == "failing-profile-secret"));
}

#[tokio::test]
async fn create_credential_profile_rolls_back_when_keychain_write_fails() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().to_path_buf(),
            temp.path().to_path_buf(),
        )),
        Arc::new(NoopRuntimeEvents),
        Arc::new(FailProfilePasswordSecrets {
            inner: MemorySecrets::default(),
        }),
    );
    let state = Arc::new(ApplicationState::default());

    let error = execute(
        &runtime,
        &state,
        ConnectionCommand::CreateCredentialProfile {
            name: "Broken".to_string(),
            username: "user".to_string(),
            password: "secret".to_string(),
        },
    )
    .await
    .unwrap_err();
    assert!(error.contains("keychain"));

    let file =
        crate::persistence::load_connections_file(&runtime.paths.connections_file()).unwrap();
    assert!(file.credential_profiles.is_empty());
}

#[tokio::test]
async fn profile_linked_connection_with_save_in_keychain_false_does_not_persist_inline_password() {
    let (_temp, runtime, state) = fixture();
    let profile = execute(
        &runtime,
        &state,
        ConnectionCommand::CreateCredentialProfile {
            name: "Shared".to_string(),
            username: "profile-user".to_string(),
            password: "profile-password".to_string(),
        },
    )
    .await
    .unwrap();
    let profile_id = profile["id"].as_str().unwrap().to_string();

    let mut params = connection_params("inline-password-must-not-persist");
    params.save_in_keychain = Some(false);
    params.credential_profile_id = Some(profile_id);

    execute(
        &runtime,
        &state,
        ConnectionCommand::SaveConnection {
            name: "Linked without keychain".to_string(),
            params,
            plugin_secret_changes: None,
            detect_json_in_text_columns: None,
            environment: None,
        },
    )
    .await
    .unwrap();

    let json = std::fs::read_to_string(runtime.paths.connections_file()).unwrap();
    assert!(!json.contains("inline-password-must-not-persist"));
    let persisted =
        crate::persistence::load_connections_file(&runtime.paths.connections_file()).unwrap();
    assert!(persisted.connections[0].params.password.is_none());
}

#[tokio::test]
async fn linking_profile_abc_to_connection_abc_profile_is_rejected() {
    let (_temp, runtime, state) = fixture();
    store_profile_fixture(
        &runtime,
        vec![profile_connection(
            "abc:profile",
            "inline-user",
            Some("inline-password"),
            None,
        )],
        vec![credential_profile("abc", "profile-user")],
    );

    let existing = load_profile_fixture_connection(&runtime, "abc:profile");
    let mut params = existing.params.clone();
    params.credential_profile_id = Some("abc".to_string());

    let error = execute(
        &runtime,
        &state,
        ConnectionCommand::UpdateConnection {
            expected_connection: None,
            id: "abc:profile".to_string(),
            name: existing.name,
            params,
            plugin_secret_changes: None,
            detect_json_in_text_columns: None,
            environment: None,
        },
    )
    .await
    .unwrap_err();
    assert!(error.contains("keychain"));
}

#[test]
fn colliding_profile_keychain_account_is_not_cleared_as_connection_db_secret() {
    let (_temp, _runtime, _state, secrets) = fixture_with_secrets();
    let account = profile_db_secret_account("abc");
    secrets.set(&account, "profile-owned-secret").unwrap();

    assert!(
        crate::credential_profiles::connection_db_collides_with_profile_db("abc:profile", "abc",)
    );
    if !crate::credential_profiles::connection_db_collides_with_profile_db("abc:profile", "abc") {
        secrets.delete(&account).unwrap();
    }

    assert_eq!(
        secrets.get(&account).unwrap().as_deref(),
        Some("profile-owned-secret")
    );
}

#[tokio::test]
async fn delete_unused_credential_profile_removes_metadata_and_keychain_secret() {
    let (_temp, runtime, state) = fixture();
    let created = execute(
        &runtime,
        &state,
        ConnectionCommand::CreateCredentialProfile {
            name: "Disposable".to_string(),
            username: "user".to_string(),
            password: "profile-secret".to_string(),
        },
    )
    .await
    .unwrap();
    let profile_id = created["id"].as_str().unwrap().to_string();

    execute(
        &runtime,
        &state,
        ConnectionCommand::DeleteCredentialProfile {
            id: profile_id.clone(),
        },
    )
    .await
    .unwrap();

    let file =
        crate::persistence::load_connections_file(&runtime.paths.connections_file()).unwrap();
    assert!(file.credential_profiles.is_empty());
    assert!(runtime
        .secrets
        .get(&profile_db_secret_account(&profile_id))
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn delete_credential_profile_blocked_when_connections_reference_it() {
    let (_temp, runtime, state) = fixture();
    let profile = execute(
        &runtime,
        &state,
        ConnectionCommand::CreateCredentialProfile {
            name: "Shared".to_string(),
            username: "shared-user".to_string(),
            password: "profile-secret".to_string(),
        },
    )
    .await
    .unwrap();
    let profile_id = profile["id"].as_str().unwrap().to_string();

    let mut params = connection_params("ignored");
    params.credential_profile_id = Some(profile_id.clone());
    let saved = execute(
        &runtime,
        &state,
        ConnectionCommand::SaveConnection {
            name: "Linked".to_string(),
            params,
            plugin_secret_changes: None,
            detect_json_in_text_columns: None,
            environment: None,
        },
    )
    .await
    .unwrap();
    let connection_id = saved["id"].as_str().unwrap().to_string();

    let error = execute(
        &runtime,
        &state,
        ConnectionCommand::DeleteCredentialProfile {
            id: profile_id.clone(),
        },
    )
    .await
    .unwrap_err();
    let blocked: crate::credential_profiles::CredentialProfileDeleteBlockedError =
        serde_json::from_str(&error).unwrap();
    assert_eq!(
        blocked.code,
        crate::credential_profiles::CREDENTIAL_PROFILE_DELETE_BLOCKED_CODE
    );
    assert_eq!(blocked.connections.len(), 1);
    assert_eq!(blocked.connections[0].id, connection_id);
    assert_eq!(blocked.connections[0].name, "Linked");

    let file =
        crate::persistence::load_connections_file(&runtime.paths.connections_file()).unwrap();
    assert_eq!(file.credential_profiles.len(), 1);
    assert_eq!(
        runtime
            .secrets
            .get(&profile_db_secret_account(&profile_id))
            .unwrap()
            .as_deref(),
        Some("profile-secret")
    );
}

#[tokio::test]
async fn update_connection_unlinks_credential_profile_and_persists_inline_password() {
    let (_temp, runtime, state) = fixture();
    let profile = execute(
        &runtime,
        &state,
        ConnectionCommand::CreateCredentialProfile {
            name: "Shared".to_string(),
            username: "profile-user".to_string(),
            password: "profile-password".to_string(),
        },
    )
    .await
    .unwrap();
    let profile_id = profile["id"].as_str().unwrap().to_string();

    let mut params = connection_params("ignored-inline");
    params.credential_profile_id = Some(profile_id.clone());
    params.password = None;
    let saved = execute(
        &runtime,
        &state,
        ConnectionCommand::SaveConnection {
            name: "Linked".to_string(),
            params,
            plugin_secret_changes: None,
            detect_json_in_text_columns: None,
            environment: None,
        },
    )
    .await
    .unwrap();
    let connection_id = saved["id"].as_str().unwrap().to_string();

    let linked = load_profile_fixture_connection(&runtime, &connection_id);
    assert_eq!(
        linked.params.credential_profile_id.as_deref(),
        Some(profile_id.as_str())
    );

    let mut unlinked = linked.params.clone();
    unlinked.credential_profile_id = None;
    unlinked.username = Some("inline-user".to_string());
    unlinked.password = Some("inline-after-unlink".to_string());

    execute(
        &runtime,
        &state,
        ConnectionCommand::UpdateConnection {
            expected_connection: None,
            id: connection_id.clone(),
            name: "Linked".to_string(),
            params: unlinked,
            plugin_secret_changes: None,
            detect_json_in_text_columns: None,
            environment: None,
        },
    )
    .await
    .unwrap();

    let persisted = load_profile_fixture_connection(&runtime, &connection_id);
    assert!(persisted.params.credential_profile_id.is_none());
    assert_eq!(persisted.params.username.as_deref(), Some("inline-user"));

    let json = std::fs::read_to_string(runtime.paths.connections_file()).unwrap();
    assert!(!json.contains("credential_profile_id"));

    let mut request = TestConnectionRequest {
        params: persisted.params.clone(),
        connection_id: Some(connection_id),
        plugin_secret_changes: HashMap::new(),
        progress_id: None,
    };
    prepare_connection_request(&runtime, &mut request).unwrap();
    assert_eq!(
        request.params.password.as_deref(),
        Some("inline-after-unlink")
    );
    assert_eq!(
        runtime
            .secrets
            .get(&profile_db_secret_account(&profile_id))
            .unwrap()
            .as_deref(),
        Some("profile-password")
    );
}

#[tokio::test]
async fn delete_unknown_credential_profile_fails() {
    let (_temp, runtime, state) = fixture();
    let error = execute(
        &runtime,
        &state,
        ConnectionCommand::DeleteCredentialProfile {
            id: "missing-profile".to_string(),
        },
    )
    .await
    .unwrap_err();
    assert!(error.contains("not found"));
}

struct FailProfileDeleteSecrets {
    inner: MemorySecrets,
}

impl RuntimeSecrets for FailProfileDeleteSecrets {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        self.inner.get(account)
    }

    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        self.inner.set(account, secret)
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        if account.ends_with(":profile:db") {
            return Err("simulated keychain delete failure".to_string());
        }
        self.inner.delete(account)
    }
}

#[tokio::test]
async fn delete_credential_profile_restores_metadata_when_keychain_delete_fails() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().to_path_buf(),
            temp.path().to_path_buf(),
        )),
        Arc::new(NoopRuntimeEvents),
        Arc::new(FailProfileDeleteSecrets {
            inner: MemorySecrets::default(),
        }),
    );
    let state = Arc::new(ApplicationState::default());

    let created = execute(
        &runtime,
        &state,
        ConnectionCommand::CreateCredentialProfile {
            name: "Disposable".to_string(),
            username: "user".to_string(),
            password: "profile-secret".to_string(),
        },
    )
    .await
    .unwrap();
    let profile_id = created["id"].as_str().unwrap().to_string();

    let error = execute(
        &runtime,
        &state,
        ConnectionCommand::DeleteCredentialProfile {
            id: profile_id.clone(),
        },
    )
    .await
    .unwrap_err();
    assert!(error.contains("keychain"));

    let file =
        crate::persistence::load_connections_file(&runtime.paths.connections_file()).unwrap();
    assert_eq!(file.credential_profiles.len(), 1);
    assert_eq!(file.credential_profiles[0].id, profile_id);
    assert_eq!(
        runtime
            .secrets
            .get(&profile_db_secret_account(&profile_id))
            .unwrap()
            .as_deref(),
        Some("profile-secret")
    );
}

#[tokio::test]
async fn delete_credential_profile_does_not_remove_colliding_connection_db_secret() {
    let (_temp, runtime, state, secrets) = fixture_with_secrets();
    let account = profile_db_secret_account("abc");
    secrets.set(&account, "connection-owned-secret").unwrap();
    store_profile_fixture(
        &runtime,
        vec![profile_connection("abc:profile", "conn-user", None, None)],
        vec![credential_profile("abc", "profile-user")],
    );

    let error = execute(
        &runtime,
        &state,
        ConnectionCommand::DeleteCredentialProfile {
            id: "abc".to_string(),
        },
    )
    .await
    .unwrap_err();
    assert!(error.contains("abc:profile"));

    let file =
        crate::persistence::load_connections_file(&runtime.paths.connections_file()).unwrap();
    assert_eq!(file.credential_profiles.len(), 1);
    assert_eq!(
        secrets.get(&account).unwrap().as_deref(),
        Some("connection-owned-secret")
    );
}

/// Fires `on_set` once, before the secret is stored. Profile deletes record the
/// password that was present so a racing update can be checked afterwards.
struct HookOnSetSecrets {
    inner: Arc<MemorySecrets>,
    on_set: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    deleted_profile_secret: Mutex<Option<String>>,
}

impl RuntimeSecrets for HookOnSetSecrets {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        self.inner.get(account)
    }

    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        let hook = self.on_set.lock().unwrap().take();
        if let Some(hook) = hook {
            hook();
        }
        self.inner.set(account, secret)
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        if account.ends_with(":profile:db") {
            if let Some(secret) = self.inner.get(account)? {
                *self.deleted_profile_secret.lock().unwrap() = Some(secret);
            }
        }
        self.inner.delete(account)
    }
}

/// The competing writer sets `entered` immediately before the call that needs
/// the connections file. After it has been scheduled, give it time to block on
/// that lock, then require that it has not finished.
fn assert_writer_blocked_on_connections_file(entered: &AtomicBool, finished: &AtomicBool) {
    let started = Instant::now();
    while !entered.load(Ordering::SeqCst) {
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "competing writer did not start"
        );
        thread::yield_now();
    }
    thread::sleep(Duration::from_millis(200));
    assert!(
        !finished.load(Ordering::SeqCst),
        "competing writer finished while the connections file lock was still held"
    );
}

fn spawn_and_assert_blocked<T: Send + 'static>(
    entered: &Arc<AtomicBool>,
    finished: &Arc<AtomicBool>,
    done_tx: mpsc::Sender<T>,
    work: impl FnOnce() -> T + Send + 'static,
) {
    let entered_flag = Arc::clone(entered);
    let finished_flag = Arc::clone(finished);
    thread::spawn(move || {
        entered_flag.store(true, Ordering::SeqCst);
        let value = work();
        finished_flag.store(true, Ordering::SeqCst);
        done_tx.send(value).unwrap();
    });
    assert_writer_blocked_on_connections_file(entered, finished);
}

fn hook_runtime(
    runtime: &RuntimeContext,
    inner: Arc<MemorySecrets>,
) -> (RuntimeContext, Arc<HookOnSetSecrets>) {
    let secrets = Arc::new(HookOnSetSecrets {
        inner,
        on_set: Mutex::new(None),
        deleted_profile_secret: Mutex::new(None),
    });
    let hooked = RuntimeContext::new(
        runtime.paths.clone(),
        runtime.events.clone(),
        secrets.clone(),
    );
    (hooked, secrets)
}

#[test]
fn parallel_credential_profile_creates_keep_every_profile() {
    let (_temp, runtime, state) = fixture();
    let barrier = Arc::new(std::sync::Barrier::new(8));
    let mut handles = Vec::new();
    for index in 0..8 {
        let runtime = runtime.clone();
        let state = Arc::clone(&state);
        let barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            barrier.wait();
            create_credential_profile(
                &runtime,
                &state,
                format!("Profile {index}"),
                format!("user-{index}"),
                format!("password-{index}"),
            )
            .unwrap()
        }));
    }

    for handle in handles {
        handle.join().unwrap();
    }

    let file = load_file(&runtime).unwrap();
    assert_eq!(file.credential_profiles.len(), 8);
    let mut names: Vec<String> = file
        .credential_profiles
        .iter()
        .map(|profile| profile.name.clone())
        .collect();
    names.sort();
    assert_eq!(
        names,
        (0..8)
            .map(|index| format!("Profile {index}"))
            .collect::<Vec<_>>()
    );
    for profile in &file.credential_profiles {
        let index: usize = profile
            .name
            .strip_prefix("Profile ")
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(profile.username, format!("user-{index}"));
        assert_eq!(
            runtime
                .secrets
                .get(&profile_db_secret_account(&profile.id))
                .unwrap(),
            Some(format!("password-{index}"))
        );
    }
}

#[test]
fn plugin_service_bundles_are_removed_on_delete_or_connection_retargeting() {
    for action in ["delete", "driver", "host"] {
        let (_temp, runtime, state) = fixture();
        let mut params = connection_params("db-secret");
        params.driver = "test-plugin".into();
        let saved = save_connection(
            &runtime,
            &state,
            "Plugin".into(),
            params,
            Default::default(),
            None,
            None,
        )
        .unwrap();
        let key = crate::plugins::extension_policy::secret_key("test-plugin", &saved.id);
        runtime.secrets.set(&key, r#"{"TOKEN":"private"}"#).unwrap();
        if action == "delete" {
            delete_connection(&runtime, &state, &saved.id).unwrap();
        } else {
            let mut params = find_connection(&load_file(&runtime).unwrap(), &saved.id)
                .unwrap()
                .params;
            if action == "driver" {
                params.driver = "another-plugin".into();
            } else {
                params.host = Some("another-branch.example".into());
            }
            update_connection(
                &runtime,
                &state,
                saved.id.clone(),
                None,
                "Changed".into(),
                params,
                Default::default(),
                None,
                None,
            )
            .unwrap();
        }
        assert_eq!(
            runtime.secrets.get(&key).unwrap(),
            None,
            "service credentials survived {action}"
        );
    }
}

#[test]
fn delete_started_during_profile_update_keychain_write_waits() {
    let (_temp, runtime, state, secrets) = fixture_with_secrets();
    let profile = create_credential_profile(
        &runtime,
        &state,
        "Original".to_string(),
        "original-user".to_string(),
        "old-secret".to_string(),
    )
    .unwrap();
    let profile_id = profile.id.clone();

    let (done_tx, done_rx) = mpsc::channel();
    let entered = Arc::new(AtomicBool::new(false));
    let finished = Arc::new(AtomicBool::new(false));
    // The delete must use this runtime so its keychain read sees the update.
    let (runtime, hooked) = hook_runtime(&runtime, secrets);
    let on_set: Arc<dyn Fn() + Send + Sync> = {
        let runtime = runtime.clone();
        let state = Arc::clone(&state);
        let profile_id = profile_id.clone();
        let entered = Arc::clone(&entered);
        let finished = Arc::clone(&finished);
        Arc::new(move || {
            let runtime = runtime.clone();
            let state = Arc::clone(&state);
            let profile_id = profile_id.clone();
            spawn_and_assert_blocked(&entered, &finished, done_tx.clone(), move || {
                delete_credential_profile(&runtime, &state, profile_id)
            });
        })
    };
    *hooked.on_set.lock().unwrap() = Some(on_set);

    let update_result = update_credential_profile(
        &runtime,
        &state,
        profile_id.clone(),
        "Updated".to_string(),
        "updated-user".to_string(),
        Some("new-secret".to_string()),
    );
    let delete_result = done_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("delete should finish once the update releases the connections file lock");

    assert!(update_result.is_ok(), "{update_result:?}");
    assert!(delete_result.is_ok(), "{delete_result:?}");
    let file = load_file(&runtime).unwrap();
    assert!(file.credential_profiles.is_empty());
    assert!(file.connections.is_empty());
    assert!(runtime
        .secrets
        .get(&profile_db_secret_account(&profile_id))
        .unwrap()
        .is_none());
    assert_eq!(
        hooked.deleted_profile_secret.lock().unwrap().as_deref(),
        Some("new-secret")
    );
}

#[test]
fn credential_profile_create_interleaved_with_import_keeps_both_profiles() {
    let (_temp, runtime, state, secrets) = fixture_with_secrets();
    let (done_tx, done_rx) = mpsc::channel();
    let entered = Arc::new(AtomicBool::new(false));
    let finished = Arc::new(AtomicBool::new(false));
    let (runtime, hooked) = hook_runtime(&runtime, secrets.clone());
    let on_set: Arc<dyn Fn() + Send + Sync> = {
        let runtime = runtime.clone();
        let state = Arc::clone(&state);
        let entered = Arc::clone(&entered);
        let finished = Arc::clone(&finished);
        Arc::new(move || {
            let runtime = runtime.clone();
            let state = Arc::clone(&state);
            spawn_and_assert_blocked(&entered, &finished, done_tx.clone(), move || {
                tokio::runtime::Builder::new_current_thread()
                    .build()
                    .unwrap()
                    .block_on(super::super::connection_files::apply_export_payload(
                        &runtime,
                        &state.connection_cache,
                        &state.credential_cache,
                        imported_profile_payload(),
                        true,
                    ))
            });
        })
    };
    *hooked.on_set.lock().unwrap() = Some(on_set);

    let created = create_credential_profile(
        &runtime,
        &state,
        "Local".to_string(),
        "local-user".to_string(),
        "local-secret".to_string(),
    )
    .unwrap();
    let import_result = done_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("import should finish once profile create releases the connections file lock");
    assert!(import_result.is_ok(), "{import_result:?}");

    let file = load_file(&runtime).unwrap();
    assert_eq!(file.credential_profiles.len(), 2);
    let local = file
        .credential_profiles
        .iter()
        .find(|profile| profile.id == created.id)
        .expect("created profile");
    assert_eq!(local.name, "Local");
    assert_eq!(local.username, "local-user");
    let imported = file
        .credential_profiles
        .iter()
        .find(|profile| profile.id == "imported-profile")
        .expect("imported profile");
    assert_eq!(imported.name, "Imported");
    assert_eq!(imported.username, "imported-user");
    assert_eq!(
        secrets
            .get(&profile_db_secret_account(&created.id))
            .unwrap()
            .as_deref(),
        Some("local-secret")
    );
    assert_eq!(
        secrets
            .get(&profile_db_secret_account("imported-profile"))
            .unwrap()
            .as_deref(),
        Some("imported-secret")
    );
}

fn imported_profile_payload() -> crate::models::ExportPayload {
    crate::models::ExportPayload {
        version: 1,
        groups: Vec::new(),
        connections: vec![profile_connection(
            "imported-connection",
            "imported-user",
            Some("inline-password"),
            Some("imported-profile"),
        )],
        ssh_connections: Vec::new(),
        k8s_connections: Vec::new(),
        tags: Vec::new(),
        credential_profiles: vec![CredentialProfile {
            id: "imported-profile".to_string(),
            name: "Imported".to_string(),
            username: "imported-user".to_string(),
        }],
        credential_profile_secrets: HashMap::from([(
            "imported-profile".to_string(),
            "imported-secret".to_string(),
        )]),
        plugin_secrets: HashMap::new(),
    }
}

#[test]
fn save_connection_linking_profile_races_profile_delete_without_dangling_or_resurrection() {
    let (_temp, runtime, state, secrets) = fixture_with_secrets();
    let profile = create_credential_profile(
        &runtime,
        &state,
        "Shared".to_string(),
        "shared-user".to_string(),
        "profile-secret".to_string(),
    )
    .unwrap();
    let profile_id = profile.id.clone();

    let (done_tx, done_rx) = mpsc::channel();
    let entered = Arc::new(AtomicBool::new(false));
    let finished = Arc::new(AtomicBool::new(false));
    let (runtime, hooked) = hook_runtime(&runtime, secrets.clone());
    let on_set: Arc<dyn Fn() + Send + Sync> = {
        let runtime = runtime.clone();
        let state = Arc::clone(&state);
        let profile_id = profile_id.clone();
        let entered = Arc::clone(&entered);
        let finished = Arc::clone(&finished);
        Arc::new(move || {
            let runtime = runtime.clone();
            let state = Arc::clone(&state);
            let profile_id = profile_id.clone();
            spawn_and_assert_blocked(&entered, &finished, done_tx.clone(), move || {
                delete_credential_profile(&runtime, &state, profile_id)
            });
        })
    };
    *hooked.on_set.lock().unwrap() = Some(on_set);

    let mut params = connection_params("ignored-inline");
    params.credential_profile_id = Some(profile_id.clone());
    params.connection_uri = Some("postgresql://db.example/app".to_string());
    let saved = save_connection(
        &runtime,
        &state,
        "Linked".to_string(),
        params,
        PluginSecretChanges::default(),
        None,
        None,
    );
    let delete_result = done_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("delete should finish once save releases the connections file lock");

    assert!(saved.is_ok(), "{saved:?}");
    let delete_error = delete_result.expect_err("delete must see the new link and stop");
    assert!(delete_error.contains("credential_profile_delete_blocked"));

    let file = load_file(&runtime).unwrap();
    assert_eq!(file.credential_profiles.len(), 1);
    assert_eq!(file.credential_profiles[0].id, profile_id);
    assert_eq!(file.connections.len(), 1);
    assert_eq!(
        file.connections[0].params.credential_profile_id.as_deref(),
        Some(profile_id.as_str())
    );
    assert_eq!(
        secrets
            .get(&profile_db_secret_account(&profile_id))
            .unwrap()
            .as_deref(),
        Some("profile-secret")
    );
}

/// Import payload that re-adds one credential profile with a new password.
fn profile_reimport_payload(profile_id: &str, password: &str) -> crate::models::ExportPayload {
    crate::models::ExportPayload {
        version: 1,
        groups: Vec::new(),
        connections: Vec::new(),
        ssh_connections: Vec::new(),
        k8s_connections: Vec::new(),
        tags: Vec::new(),
        credential_profiles: vec![CredentialProfile {
            id: profile_id.to_string(),
            name: "Shared".to_string(),
            username: "imported-user".to_string(),
        }],
        credential_profile_secrets: HashMap::from([(profile_id.to_string(), password.to_string())]),
        plugin_secrets: HashMap::new(),
    }
}

/// Runs a Tabularis import of `payload` on a dedicated thread and sends the
/// result on `done_tx`. The import blocks on the connections-file lock until
/// the writer that started it releases it.
fn spawn_import(
    runtime: RuntimeContext,
    state: Arc<ApplicationState>,
    payload: crate::models::ExportPayload,
    done_tx: mpsc::Sender<Result<(), String>>,
) {
    thread::spawn(move || {
        let result = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(super::super::connection_files::apply_export_payload(
                &runtime,
                &state.connection_cache,
                &state.credential_cache,
                payload,
                true,
            ));
        done_tx.send(result).unwrap();
    });
}

struct StartImportOnProfileDelete {
    inner: Arc<MemorySecrets>,
    start: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl RuntimeSecrets for StartImportOnProfileDelete {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        self.inner.get(account)
    }

    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        self.inner.set(account, secret)
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        if account.ends_with(":profile:db") {
            if let Some(start) = self.start.lock().unwrap().take() {
                start();
            }
        }
        self.inner.delete(account)
    }
}

#[test]
fn import_started_during_profile_delete_keychain_write_keeps_its_password() {
    let (_temp, runtime, state, secrets) = fixture_with_secrets();
    let profile = create_credential_profile(
        &runtime,
        &state,
        "Shared".to_string(),
        "shared-user".to_string(),
        "old-secret".to_string(),
    )
    .unwrap();
    let profile_id = profile.id.clone();

    let hooked = Arc::new(StartImportOnProfileDelete {
        inner: secrets.clone(),
        start: Mutex::new(None),
    });
    let hooked_runtime = RuntimeContext::new(
        runtime.paths.clone(),
        runtime.events.clone(),
        hooked.clone(),
    );

    let (done_tx, done_rx) = mpsc::channel();
    *hooked.start.lock().unwrap() = Some(Box::new({
        let hooked_runtime = hooked_runtime.clone();
        let state = Arc::clone(&state);
        let profile_id = profile_id.clone();
        move || {
            spawn_import(
                hooked_runtime,
                state,
                profile_reimport_payload(&profile_id, "imported-secret"),
                done_tx,
            );
            // The import needs the connections-file lock. While the delete
            // still holds it, the import cannot have finished yet; on the
            // pre-fix code the lock was already released, so give the import
            // this window to complete.
            thread::sleep(Duration::from_secs(2));
        }
    }));

    let delete_result = delete_credential_profile(&hooked_runtime, &state, profile_id.clone());
    let import_result = done_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("import finishes once the delete releases the connections file lock");

    assert!(delete_result.is_ok(), "{delete_result:?}");
    assert!(import_result.is_ok(), "{import_result:?}");
    let file = load_file(&hooked_runtime).unwrap();
    assert!(file
        .credential_profiles
        .iter()
        .any(|profile| profile.id == profile_id));
    // Pre-fix the delete removed the imported password after the import
    // re-imported it.
    assert_eq!(
        secrets
            .get(&profile_db_secret_account(&profile_id))
            .unwrap()
            .as_deref(),
        Some("imported-secret")
    );
}

/// Fires the queued hooks in order on keychain `set` calls. The update arms
/// two: one for its own password write, one for the rollback's restore write.
struct QueuedSetHooks {
    inner: Arc<MemorySecrets>,
    on_set: Mutex<Vec<Box<dyn FnOnce() + Send>>>,
}

impl RuntimeSecrets for QueuedSetHooks {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        self.inner.get(account)
    }

    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        let hook = {
            let mut hooks = self
                .on_set
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            (!hooks.is_empty()).then(|| hooks.remove(0))
        };
        if let Some(hook) = hook {
            hook();
        }
        self.inner.set(account, secret)
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        self.inner.delete(account)
    }
}

#[test]
fn update_file_write_failure_rolls_back_under_lock_and_import_keeps_password() {
    let (_temp, runtime, state, secrets) = fixture_with_secrets();
    let profile = create_credential_profile(
        &runtime,
        &state,
        "Shared".to_string(),
        "shared-user".to_string(),
        "old-secret".to_string(),
    )
    .unwrap();
    let profile_id = profile.id.clone();
    let path = runtime.paths.connections_file();
    let original = std::fs::read_to_string(&path).unwrap();

    let hooked = Arc::new(QueuedSetHooks {
        inner: secrets.clone(),
        on_set: Mutex::new(Vec::new()),
    });
    let hooked_runtime = RuntimeContext::new(
        runtime.paths.clone(),
        runtime.events.clone(),
        hooked.clone(),
    );

    // The import signals completion separately from its result: the rollback
    // hook only needs to know when it is done, the test needs the result.
    let import_finished: Arc<Mutex<Option<mpsc::Receiver<()>>>> = Arc::new(Mutex::new(None));
    let (result_tx, result_rx) = mpsc::channel();

    let make_write_fail_and_start_import: Box<dyn FnOnce() + Send> = {
        let hooked_runtime = hooked_runtime.clone();
        let state = Arc::clone(&state);
        let profile_id = profile_id.clone();
        let path = path.clone();
        let original = original.clone();
        let import_finished = Arc::clone(&import_finished);
        Box::new(move || {
            // The update has already read connections.json; replace it with a
            // directory so the upcoming file write fails (same trick as
            // `FailingSecrets::block_config`).
            std::fs::remove_file(&path).unwrap();
            std::fs::create_dir(&path).unwrap();
            let (finished_tx, finished_rx) = mpsc::channel();
            *import_finished.lock().unwrap() = Some(finished_rx);
            let runtime = hooked_runtime;
            thread::spawn(move || {
                let result = (|| -> Result<(), String> {
                    // The failed update left a directory in place of the file;
                    // put the file back before importing.
                    crate::persistence::with_connections_file_exclusive(|| {
                        std::fs::remove_dir(&path).map_err(|error| error.to_string())?;
                        crate::persistence::write_private_file(&path, original.as_bytes())
                    })?;
                    Ok(tokio::runtime::Builder::new_current_thread()
                        .build()
                        .unwrap()
                        .block_on(super::super::connection_files::apply_export_payload(
                            &runtime,
                            &state.connection_cache,
                            &state.credential_cache,
                            profile_reimport_payload(&profile_id, "imported-secret"),
                            true,
                        ))?)
                })();
                let _ = finished_tx.send(());
                result_tx.send(result).unwrap();
            });
        })
    };

    let wait_for_import_before_rollback: Box<dyn FnOnce() + Send> = {
        let import_finished = Arc::clone(&import_finished);
        Box::new(move || {
            // This is the rollback's restore write. Pre-fix it runs after the
            // connections-file lock was released, so an import started by the
            // update can finish (and be clobbered) right here; post-fix the
            // lock is still held and the import cannot have finished yet.
            let finished = import_finished
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .take();
            if let Some(finished) = finished {
                let _ = finished.recv_timeout(Duration::from_secs(2));
            }
        })
    };
    *hooked.on_set.lock().unwrap() = vec![
        make_write_fail_and_start_import,
        wait_for_import_before_rollback,
    ];

    assert!(update_credential_profile(
        &hooked_runtime,
        &state,
        profile_id.clone(),
        "Shared".to_string(),
        "shared-user".to_string(),
        Some("new-secret".to_string()),
    )
    .is_err());
    let import_result = result_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("import finishes once the failed update releases the connections file lock");
    assert!(import_result.is_ok(), "{import_result:?}");

    let file = load_file(&hooked_runtime).unwrap();
    assert!(file
        .credential_profiles
        .iter()
        .any(|profile| profile.id == profile_id));
    // Pre-fix the rollback restored the old password after the import had
    // written the imported one.
    assert_eq!(
        secrets
            .get(&profile_db_secret_account(&profile_id))
            .unwrap()
            .as_deref(),
        Some("imported-secret")
    );
}

struct ObserveFileOnFailedProfileDelete {
    inner: Arc<MemorySecrets>,
    path: PathBuf,
    profile_id: String,
    profile_present_at_delete: Mutex<Option<bool>>,
}

impl RuntimeSecrets for ObserveFileOnFailedProfileDelete {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        self.inner.get(account)
    }

    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        self.inner.set(account, secret)
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        if account == profile_db_secret_account(&self.profile_id) {
            // Runs inside the connections-file lock on the fixed delete; the
            // metadata removal must not have been written yet.
            let file = crate::persistence::read_connections_file(&self.path)?;
            *self
                .profile_present_at_delete
                .lock()
                .unwrap_or_else(|error| error.into_inner()) = Some(
                file.credential_profiles
                    .iter()
                    .any(|profile| profile.id == self.profile_id),
            );
            return Err("simulated keychain delete failure".to_string());
        }
        self.inner.delete(account)
    }
}

#[test]
fn failed_profile_delete_leaves_the_connections_file_untouched() {
    let (_temp, runtime, state, secrets) = fixture_with_secrets();
    let profile = create_credential_profile(
        &runtime,
        &state,
        "Shared".to_string(),
        "shared-user".to_string(),
        "profile-secret".to_string(),
    )
    .unwrap();
    let profile_id = profile.id.clone();

    let hooked = Arc::new(ObserveFileOnFailedProfileDelete {
        inner: secrets.clone(),
        path: runtime.paths.connections_file(),
        profile_id: profile_id.clone(),
        profile_present_at_delete: Mutex::new(None),
    });
    let runtime = RuntimeContext::new(
        runtime.paths.clone(),
        runtime.events.clone(),
        hooked.clone(),
    );

    let error = delete_credential_profile(&runtime, &state, profile_id.clone()).unwrap_err();
    assert!(error.contains("keychain"));
    assert_eq!(
        *hooked
            .profile_present_at_delete
            .lock()
            .unwrap_or_else(|error| error.into_inner()),
        Some(true),
        "the failed delete must not have written the metadata removal"
    );

    let file = load_file(&runtime).unwrap();
    assert!(file
        .credential_profiles
        .iter()
        .any(|profile| profile.id == profile_id));
    assert_eq!(
        secrets
            .get(&profile_db_secret_account(&profile_id))
            .unwrap()
            .as_deref(),
        Some("profile-secret")
    );
}

/// The failed profile delete must not clobber an unrelated connection edit that
/// was waiting on the connections-file lock. The keychain-delete hook starts
/// the competing writer, then the delete fails. Both file helpers take the
/// lock, so the writer can only run once the failed delete releases it.
struct RenameUnrelatedOnProfileDelete {
    inner: Arc<MemorySecrets>,
    profile_id: String,
    unrelated_id: String,
    path: PathBuf,
    started: Mutex<Option<thread::JoinHandle<()>>>,
}

impl RuntimeSecrets for RenameUnrelatedOnProfileDelete {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        self.inner.get(account)
    }

    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        self.inner.set(account, secret)
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        if account == profile_db_secret_account(&self.profile_id) {
            let path = self.path.clone();
            let unrelated_id = self.unrelated_id.clone();
            let handle = thread::spawn(move || {
                let mut file = crate::persistence::load_connections_file(&path).unwrap();
                let connection = file
                    .connections
                    .iter_mut()
                    .find(|connection| connection.id == unrelated_id)
                    .expect("the unrelated connection is still saved");
                connection.name = "Renamed after the failed delete".to_string();
                crate::persistence::save_connections_file(&path, &file).unwrap();
            });
            *self
                .started
                .lock()
                .unwrap_or_else(|error| error.into_inner()) = Some(handle);
            return Err("simulated keychain delete failure".to_string());
        }
        self.inner.delete(account)
    }
}

#[test]
fn failed_profile_delete_keeps_an_unrelated_connection_edit() {
    let (_temp, runtime, state, secrets) = fixture_with_secrets();
    let profile = create_credential_profile(
        &runtime,
        &state,
        "Shared".to_string(),
        "shared-user".to_string(),
        "profile-secret".to_string(),
    )
    .unwrap();
    let profile_id = profile.id.clone();
    let unrelated = save_connection(
        &runtime,
        &state,
        "Unrelated".to_string(),
        connection_params("unrelated-secret"),
        PluginSecretChanges::default(),
        None,
        None,
    )
    .unwrap();

    let hooked = Arc::new(RenameUnrelatedOnProfileDelete {
        inner: secrets.clone(),
        profile_id: profile_id.clone(),
        unrelated_id: unrelated.id.clone(),
        path: runtime.paths.connections_file(),
        started: Mutex::new(None),
    });
    let runtime = RuntimeContext::new(
        runtime.paths.clone(),
        runtime.events.clone(),
        hooked.clone(),
    );

    let error = delete_credential_profile(&runtime, &state, profile_id.clone()).unwrap_err();
    assert!(error.contains("keychain"), "{error}");

    let handle = hooked
        .started
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take()
        .expect("the keychain-delete hook started the competing rename");
    handle.join().unwrap();

    let file = load_file(&runtime).unwrap();
    let saved_profile = file
        .credential_profiles
        .iter()
        .find(|saved| saved.id == profile_id)
        .expect("the failed delete must keep the profile");
    assert_eq!(saved_profile.username, "shared-user");
    assert_eq!(
        runtime
            .secrets
            .get(&profile_db_secret_account(&profile_id))
            .unwrap()
            .as_deref(),
        Some("profile-secret")
    );
    let renamed = file
        .connections
        .iter()
        .find(|connection| connection.id == unrelated.id)
        .expect("the unrelated connection survives");
    assert_eq!(renamed.name, "Renamed after the failed delete");
}

#[tokio::test]
async fn opening_data_files_saves_one_workspace_connection_and_reuses_it() {
    // The driver is looked up in the process-wide registry.
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let (temp, runtime, state) = fixture();
    let mut manifest = crate::plugins::driver::test_manifest();
    manifest.id = "data-file-workspace-test".to_string();
    manifest.capabilities.file_based = true;
    manifest.capabilities.data_files = vec!["parquet".to_string()];
    crate::drivers::registry::register_driver(crate::plugins::driver::test_driver_with_manifest(
        manifest,
        |_| Ok(Value::Null),
    ))
    .await;
    let open = |file_name: &'static str, workspace_name: &'static str| {
        let path = temp.path().join(file_name);
        fs::write(&path, b"PAR1").unwrap();
        execute(
            &runtime,
            &state,
            ConnectionCommand::OpenDataFile {
                source: crate::application::data_files::DataFileSource::ServerPath(path),
                workspace_name: workspace_name.to_string(),
            },
        )
    };

    let first = open("metrics.parquet", "Data files").await.unwrap();
    let second = open("events.parquet", "Renamed later").await.unwrap();
    let unnamed_reuse = open("more.parquet", " ").await.unwrap();

    let connections = load_file(&runtime).unwrap().connections;
    assert_eq!(connections.len(), 1);
    assert_eq!(connections[0].name, "Data files");
    assert_eq!(connections[0].params.driver, "data-file-workspace-test");
    assert_eq!(first["connectionId"], connections[0].id);
    assert_eq!(first["driver"], "data-file-workspace-test");
    assert_eq!(first["table"], "metrics");
    assert_eq!(first["format"], "parquet");
    assert_eq!(second["connectionId"], first["connectionId"]);
    assert_eq!(second["table"], "events");
    assert_eq!(unnamed_reuse["connectionId"], first["connectionId"]);

    let unsupported = temp.path().join("report.xlsx");
    fs::write(&unsupported, b"PK").unwrap();
    let error = execute(
        &runtime,
        &state,
        ConnectionCommand::OpenDataFile {
            source: crate::application::data_files::DataFileSource::ServerPath(unsupported),
            workspace_name: "Data files".to_string(),
        },
    )
    .await
    .unwrap_err();
    assert_eq!(error, "No installed driver can open xlsx data files");

    crate::drivers::registry::unregister_driver("data-file-workspace-test").await;
}

#[test]
fn collected_secrets_cover_keychain_inline_plugin_and_ssh_profile_values() {
    let (_temp, runtime, state) = fixture();
    let mut params = connection_params("keychain-db-secret");
    params.driver = "test-plugin".to_string();
    params.connection_uri = Some("pg://user:uri-secret@host/db".to_string());
    let changes = HashMap::from([("token".to_string(), Some("plugin-secret".to_string()))]);
    save_connection(
        &runtime,
        &state,
        "Secrets".into(),
        params,
        changes,
        None,
        None,
    )
    .unwrap();

    let values = collect_secret_values(&runtime).unwrap();
    assert!(values.contains(&"keychain-db-secret".to_string()));
    assert!(values.contains(&"plugin-secret".to_string()));
    assert!(values.iter().all(|value| !value.is_empty()));
}

#[test]
fn redacted_connections_drop_every_credential_field() {
    let mut params = connection_params("db-secret");
    params.connection_uri = Some("uri-secret".to_string());
    params.ssh_password = Some("ssh-secret".to_string());
    params.ssh_key_passphrase = Some("passphrase-secret".to_string());
    params.socks5_proxy_username = Some("socks-user".to_string());
    params.socks5_proxy_password = Some("socks-secret".to_string());
    params.proxy = Some(crate::proxy::ProxyOverride {
        mode: crate::proxy::ProxyMode::Custom,
        endpoint: Some(crate::proxy::ProxyEndpoint {
            protocol: Default::default(),
            host: "proxy.internal".to_string(),
            port: 3128,
            username: Some("proxy-user".to_string()),
            password: Some("proxy-secret".to_string()),
        }),
    });
    let connection = SavedConnection {
        id: "c".into(),
        name: "c".into(),
        params,
        plugin_secret_keys: Vec::new(),
        group_id: None,
        sort_order: None,
        detect_json_in_text_columns: None,
        appearance: None,
        tag_ids: None,
        environment: None,
        managed: true,
        managed_by: None,
    };

    let redacted = redact_connection(connection);
    assert!(redacted.params.has_inline_password);
    let json = serde_json::to_string(&redacted).unwrap();
    let round_trip: SavedConnection = serde_json::from_str(&json).unwrap();
    assert!(!round_trip.params.has_inline_password);
    assert!(!redact_connection(round_trip).params.has_inline_password);
    for secret in [
        "db-secret",
        "uri-secret",
        "ssh-secret",
        "passphrase-secret",
        "socks-secret",
        "proxy-secret",
    ] {
        assert!(!json.contains(secret), "{secret} leaked");
    }
}

#[test]
fn updating_and_duplicating_never_clear_or_copy_the_managed_marker() {
    let (_temp, runtime, state) = fixture();
    let saved = save_connection(
        &runtime,
        &state,
        "Marked".into(),
        connection_params("db-secret"),
        HashMap::new(),
        None,
        None,
    )
    .unwrap();
    assert!(!saved.managed);

    let mut file = load_file(&runtime).unwrap();
    file.connections[0].managed = true;
    crate::persistence::save_connections_file(&runtime.paths.connections_file(), &file).unwrap();
    state.connection_cache.invalidate();

    let updated = update_connection(
        &runtime,
        &state,
        saved.id.clone(),
        None,
        "Renamed".into(),
        connection_params("db-secret"),
        HashMap::new(),
        None,
        None,
    )
    .unwrap();
    assert!(updated.managed);

    let duplicate = duplicate_connection(&runtime, &state, &saved.id, true).unwrap();
    assert!(!duplicate.managed);
}

#[tokio::test]
async fn opening_a_saved_connection_validates_its_stored_parameters_by_id() {
    let (_temp, runtime, state, _secrets) = fixture_with_secrets();
    let mut params = connection_params("stored-password");
    params.use_iam_auth = Some(true);
    let saved = save_connection(
        &runtime,
        &state,
        "IAM".into(),
        params,
        Default::default(),
        None,
        None,
    )
    .unwrap();

    // The stored IAM flag and (absent) token decide the outcome, so the check
    // ran against the saved parameters rather than anything the caller sent.
    let error = execute(
        &runtime,
        &state,
        ConnectionCommand::OpenSavedConnection {
            connection_id: saved.id.clone(),
        },
    )
    .await
    .unwrap_err();
    assert!(
        error.contains("AWS IAM authentication is enabled"),
        "{error}"
    );
}

#[tokio::test]
async fn opening_an_unknown_saved_connection_fails() {
    let (_temp, runtime, state) = fixture();
    let error = execute(
        &runtime,
        &state,
        ConnectionCommand::OpenSavedConnection {
            connection_id: "missing".to_string(),
        },
    )
    .await
    .unwrap_err();
    assert_eq!(error, "Connection not found");
}

#[test]
fn collected_secrets_include_credential_profile_passwords() {
    let (_temp, runtime, state) = fixture();
    let profile = create_credential_profile(
        &runtime,
        &state,
        "Shared".to_string(),
        "profile-user".to_string(),
        "profile-secret-value".to_string(),
    )
    .unwrap();
    let mut params = connection_params("inline-should-not-be-stored");
    params.credential_profile_id = Some(profile.id.clone());
    save_connection(
        &runtime,
        &state,
        "Linked".into(),
        params,
        Default::default(),
        None,
        None,
    )
    .unwrap();

    let values = collect_secret_values(&runtime).unwrap();
    assert!(values.iter().any(|value| value == "profile-secret-value"));
    assert!(!values
        .iter()
        .any(|value| value == "inline-should-not-be-stored"));
}

#[test]
fn retargeting_a_profile_linked_connection_drops_service_secrets_and_keeps_the_profile() {
    let (_temp, runtime, state) = fixture();
    let profile = create_credential_profile(
        &runtime,
        &state,
        "Shared".to_string(),
        "profile-user".to_string(),
        "profile-secret".to_string(),
    )
    .unwrap();
    let mut params = connection_params("inline-secret");
    params.driver = "test-plugin".into();
    params.credential_profile_id = Some(profile.id.clone());
    let saved = save_connection(
        &runtime,
        &state,
        "Plugin".into(),
        params,
        Default::default(),
        None,
        None,
    )
    .unwrap();
    let key = crate::plugins::extension_policy::secret_key("test-plugin", &saved.id);
    runtime.secrets.set(&key, r#"{"TOKEN":"private"}"#).unwrap();

    let mut params = find_connection(&load_file(&runtime).unwrap(), &saved.id)
        .unwrap()
        .params;
    params.host = Some("other.example".into());
    params.password = Some("should-not-stick".into());
    let updated = update_connection(
        &runtime,
        &state,
        saved.id.clone(),
        None,
        "Changed".into(),
        params,
        Default::default(),
        None,
        None,
    )
    .unwrap();

    assert_eq!(
        updated.params.credential_profile_id.as_deref(),
        Some(profile.id.as_str())
    );
    assert!(updated.params.password.is_none());
    assert!(runtime.secrets.get(&key).unwrap().is_none());
    assert!(runtime
        .secrets
        .get(&format!("{}:db", saved.id))
        .unwrap()
        .is_none());
    assert_eq!(
        runtime
            .secrets
            .get(&profile_db_secret_account(&profile.id))
            .unwrap()
            .as_deref(),
        Some("profile-secret")
    );
}

async fn register_profile_provision_driver() {
    let mut manifest = crate::plugins::driver::test_manifest();
    manifest.id = "profile-provision-driver".to_string();
    crate::drivers::registry::register_driver(crate::plugins::driver::test_driver_with_manifest(
        manifest,
        |_| Ok(Value::Null),
    ))
    .await;
}

fn profile_linked_params(profile_id: &str, password: &str) -> ConnectionParams {
    let mut params = connection_params(password);
    params.driver = "profile-provision-driver".into();
    params.credential_profile_id = Some(profile_id.to_string());
    params
}

/// Profile-linked saves store no database password, so the keychain `set` the
/// race hook listens for is this tunnel secret. It is written while the
/// connections-file lock is held.
fn profile_linked_params_with_ssh_secret(profile_id: &str) -> ConnectionParams {
    let mut params = profile_linked_params(profile_id, "should-not-be-stored");
    params.ssh_enabled = Some(true);
    params.ssh_password = Some("tunnel-secret".to_string());
    params
}

#[tokio::test]
async fn provisioning_a_profile_linked_connection_stores_no_connection_password() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    register_profile_provision_driver().await;
    let (_temp, runtime, state) = fixture();
    let profile = create_credential_profile(
        &runtime,
        &state,
        "Shared".to_string(),
        "profile-user".to_string(),
        "profile-secret".to_string(),
    )
    .unwrap();
    let created = provisioning::execute(
        &runtime,
        &state,
        crate::application::provisioning::ProvisionCommand::Put(
            "app-db".into(),
            crate::application::provisioning::ProvisionConnection {
                name: "Managed".into(),
                params: profile_linked_params(&profile.id, "should-not-be-stored"),
                plugin_secret_changes: Default::default(),
            },
        ),
    )
    .await
    .unwrap();
    assert_eq!(created["id"], "provisioned-app-db");
    assert_eq!(created["managed"], true);

    let file = load_file(&runtime).unwrap();
    let connection = file
        .connections
        .iter()
        .find(|connection| connection.id == "provisioned-app-db")
        .unwrap();
    assert!(connection.managed);
    assert_eq!(
        connection.params.credential_profile_id.as_deref(),
        Some(profile.id.as_str())
    );
    assert!(connection.params.password.is_none());
    assert!(runtime
        .secrets
        .get("provisioned-app-db:db")
        .unwrap()
        .is_none());
    assert_eq!(
        runtime
            .secrets
            .get(&profile_db_secret_account(&profile.id))
            .unwrap()
            .as_deref(),
        Some("profile-secret")
    );
    let mut resolved = connection.params.clone();
    resolve_credential_profile(&mut resolved, &file.credential_profiles, |profile_id| {
        runtime.secrets.get(&profile_db_secret_account(profile_id))
    })
    .unwrap();
    assert_eq!(resolved.username.as_deref(), Some("profile-user"));
    assert_eq!(resolved.password.as_deref(), Some("profile-secret"));

    provisioning::execute(
        &runtime,
        &state,
        crate::application::provisioning::ProvisionCommand::Delete("app-db".into()),
    )
    .await
    .unwrap();
    let file = load_file(&runtime).unwrap();
    assert!(file.connections.is_empty());
    assert_eq!(file.credential_profiles.len(), 1);
    assert_eq!(
        runtime
            .secrets
            .get(&profile_db_secret_account(&profile.id))
            .unwrap()
            .as_deref(),
        Some("profile-secret")
    );
    crate::drivers::registry::unregister_driver("profile-provision-driver").await;
}

#[tokio::test]
async fn provisioning_rejects_an_unknown_credential_profile_before_writing() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    register_profile_provision_driver().await;
    let (_temp, runtime, state) = fixture();
    let error = provisioning::execute(
        &runtime,
        &state,
        crate::application::provisioning::ProvisionCommand::Put(
            "missing-db".into(),
            crate::application::provisioning::ProvisionConnection {
                name: "Managed".into(),
                params: profile_linked_params("missing-profile", "should-not-be-stored"),
                plugin_secret_changes: Default::default(),
            },
        ),
    )
    .await
    .unwrap_err();
    assert_eq!(error, "invalid_connection");
    assert!(load_file(&runtime).unwrap().connections.is_empty());
    assert!(runtime
        .secrets
        .get("provisioned-missing-db:db")
        .unwrap()
        .is_none());
    crate::drivers::registry::unregister_driver("profile-provision-driver").await;
}

#[test]
fn provider_save_uses_a_credential_profile_without_storing_the_connection_password() {
    let (_temp, runtime, state) = fixture();
    let profile = create_credential_profile(
        &runtime,
        &state,
        "Shared".to_string(),
        "profile-user".to_string(),
        "profile-secret".to_string(),
    )
    .unwrap();
    let saved = save_provider_connection(
        &runtime,
        &state,
        "Imported".into(),
        profile_linked_params(&profile.id, "provider-secret"),
        Value::Null,
    )
    .unwrap();
    assert!(saved.params.password.is_none());
    assert_eq!(
        saved.params.credential_profile_id.as_deref(),
        Some(profile.id.as_str())
    );
    assert!(!saved.managed);
    let stored = find_connection(&load_file(&runtime).unwrap(), &saved.id).unwrap();
    assert!(stored.params.password.is_none());
    assert!(runtime
        .secrets
        .get(&format!("{}:db", saved.id))
        .unwrap()
        .is_none());
    assert_eq!(
        runtime
            .secrets
            .get(&profile_db_secret_account(&profile.id))
            .unwrap()
            .as_deref(),
        Some("profile-secret")
    );
    let mut resolved = stored.params.clone();
    resolve_credential_profile(
        &mut resolved,
        &load_file(&runtime).unwrap().credential_profiles,
        |profile_id| runtime.secrets.get(&profile_db_secret_account(profile_id)),
    )
    .unwrap();
    assert_eq!(resolved.username.as_deref(), Some("profile-user"));
    assert_eq!(resolved.password.as_deref(), Some("profile-secret"));
}

#[test]
fn provider_save_rejects_an_unknown_credential_profile_without_writing() {
    let (_temp, runtime, state) = fixture();
    let error = save_provider_connection(
        &runtime,
        &state,
        "Imported".into(),
        profile_linked_params("missing-profile", "provider-secret"),
        Value::Null,
    )
    .unwrap_err();
    assert!(
        error.contains("Credential profile 'missing-profile' not found"),
        "{error}"
    );
    assert!(load_file(&runtime).unwrap().connections.is_empty());
}

fn assert_profile_link_survives_racing_delete(
    runtime: &RuntimeContext,
    profile_id: &str,
    save_result: Result<(), String>,
    delete_result: Result<(), String>,
) {
    assert!(save_result.is_ok(), "{save_result:?}");
    let delete_error = delete_result.expect_err("profile delete should wait, then lose");
    assert!(
        delete_error.contains(profile_id),
        "delete should report the profile is still in use: {delete_error}"
    );
    let file = load_file(runtime).unwrap();
    assert_eq!(file.credential_profiles.len(), 1);
    assert_eq!(file.credential_profiles[0].id, profile_id);
    assert_eq!(file.connections.len(), 1);
    assert_eq!(
        file.connections[0].params.credential_profile_id.as_deref(),
        Some(profile_id)
    );
    assert_eq!(
        runtime
            .secrets
            .get(&profile_db_secret_account(profile_id))
            .unwrap()
            .as_deref(),
        Some("profile-secret")
    );
}

fn assert_writer_and_profile_delete_both_apply(
    runtime: &RuntimeContext,
    profile_id: &str,
    writer_result: Result<(), String>,
    delete_result: Result<(), String>,
    assert_file: impl FnOnce(&ConnectionsFile),
) {
    assert!(writer_result.is_ok(), "{writer_result:?}");
    assert!(delete_result.is_ok(), "{delete_result:?}");
    let file = load_file(runtime).unwrap();
    assert!(
        !file
            .credential_profiles
            .iter()
            .any(|profile| profile.id == profile_id),
        "profile delete must not be overwritten by a competing writer"
    );
    assert_file(&file);
}

/// Writer reads `connections.json`, the after-read hook starts profile delete on
/// another thread, then the writer finishes. The delete must stay blocked on the
/// file lock until the writer is done.
fn run_profile_delete_after_writer_read(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    profile_id: String,
    writer: impl FnOnce() -> Result<(), String>,
) -> (Result<(), String>, Result<(), String>) {
    let (delete_tx, delete_rx) = mpsc::channel();
    let delete_entered = Arc::new(AtomicBool::new(false));
    let delete_finished = Arc::new(AtomicBool::new(false));
    let runtime_for_delete = runtime.clone();
    let state_for_delete = Arc::clone(state);
    let profile_id_for_delete = profile_id;
    let entered_for_delete = Arc::clone(&delete_entered);
    let finished_for_delete = Arc::clone(&delete_finished);
    connections_file_read_hooks::arm_after_connections_read_hook(Box::new(move || {
        let runtime = runtime_for_delete.clone();
        let state = Arc::clone(&state_for_delete);
        let profile_id = profile_id_for_delete.clone();
        let entered = Arc::clone(&entered_for_delete);
        let finished = Arc::clone(&finished_for_delete);
        thread::spawn(move || {
            entered.store(true, Ordering::SeqCst);
            let result = delete_credential_profile(&runtime, &state, profile_id).map(|_| ());
            finished.store(true, Ordering::SeqCst);
            let _ = delete_tx.send(result);
        });
        assert_writer_blocked_on_connections_file(&entered_for_delete, &finished_for_delete);
    }));
    let writer_result = writer();
    let delete_result = delete_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("profile delete finishes after the writer releases the connections file lock");
    (writer_result, delete_result)
}

#[test]
fn update_group_racing_profile_delete_does_not_resurrect_the_profile() {
    let (_temp, runtime, state, _secrets) = fixture_with_secrets();
    let profile = create_credential_profile(
        &runtime,
        &state,
        "Shared".to_string(),
        "profile-user".to_string(),
        "profile-secret".to_string(),
    )
    .unwrap();
    let group = create_group(&runtime, &state, "Projects".to_string(), None).unwrap();
    let group_id = group.id.clone();
    let renamed_group_id = group_id.clone();
    let writer_runtime = runtime.clone();
    let writer_state = Arc::clone(&state);
    let (writer_result, delete_result) =
        run_profile_delete_after_writer_read(&runtime, &state, profile.id.clone(), move || {
            update_group(
                &writer_runtime,
                &writer_state,
                &group_id,
                Some("Renamed group".to_string()),
                None,
                None,
            )
            .map(|_| ())
        });
    assert_writer_and_profile_delete_both_apply(
        &runtime,
        &profile.id,
        writer_result,
        delete_result,
        move |file| {
            let group = file
                .groups
                .iter()
                .find(|group| group.id == renamed_group_id)
                .expect("group edit must persist");
            assert_eq!(group.name, "Renamed group");
        },
    );
}

#[test]
fn update_connection_tag_racing_profile_delete_does_not_resurrect_the_profile() {
    let (_temp, runtime, state, _secrets) = fixture_with_secrets();
    let profile = create_credential_profile(
        &runtime,
        &state,
        "Shared".to_string(),
        "profile-user".to_string(),
        "profile-secret".to_string(),
    )
    .unwrap();
    let tag = create_connection_tag(
        &runtime,
        &state,
        "Production".to_string(),
        "#ff0000".to_string(),
    )
    .unwrap();
    let tag_id = tag.id.clone();
    let edited_tag_id = tag_id.clone();
    let writer_runtime = runtime.clone();
    let writer_state = Arc::clone(&state);
    let (writer_result, delete_result) =
        run_profile_delete_after_writer_read(&runtime, &state, profile.id.clone(), move || {
            update_connection_tag(
                &writer_runtime,
                &writer_state,
                &tag_id,
                "Staging".to_string(),
                "#00ff00".to_string(),
            )
        });
    assert_writer_and_profile_delete_both_apply(
        &runtime,
        &profile.id,
        writer_result,
        delete_result,
        move |file| {
            let tag = file
                .tags
                .iter()
                .find(|tag| tag.id == edited_tag_id)
                .expect("tag edit must persist");
            assert_eq!(tag.name, "Staging");
            assert_eq!(tag.color, "#00ff00");
        },
    );
}

#[test]
fn set_selected_databases_racing_profile_delete_does_not_resurrect_the_profile() {
    let (_temp, runtime, state, _secrets) = fixture_with_secrets();
    let profile = create_credential_profile(
        &runtime,
        &state,
        "Shared".to_string(),
        "profile-user".to_string(),
        "profile-secret".to_string(),
    )
    .unwrap();
    let saved = save_connection(
        &runtime,
        &state,
        "Multi-db".to_string(),
        connection_params("stored-secret"),
        PluginSecretChanges::default(),
        None,
        None,
    )
    .unwrap();
    let connection_id = saved.id.clone();
    let selected_connection_id = connection_id.clone();
    let writer_runtime = runtime.clone();
    let writer_state = Arc::clone(&state);
    let (writer_result, delete_result) =
        run_profile_delete_after_writer_read(&runtime, &state, profile.id.clone(), move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(set_selected_databases(
                    &writer_runtime,
                    &writer_state,
                    &connection_id,
                    vec!["analytics".to_string(), "warehouse".to_string()],
                ))
        });
    assert_writer_and_profile_delete_both_apply(
        &runtime,
        &profile.id,
        writer_result,
        delete_result,
        move |file| {
            let connection = file
                .connections
                .iter()
                .find(|connection| connection.id == selected_connection_id)
                .expect("database selection must persist");
            assert_eq!(
                connection.params.database,
                DatabaseSelection::Multiple(vec!["analytics".to_string(), "warehouse".to_string()])
            );
        },
    );
}

#[test]
fn delete_connection_racing_profile_delete_does_not_resurrect_the_profile() {
    let (_temp, runtime, state, _secrets) = fixture_with_secrets();
    let profile = create_credential_profile(
        &runtime,
        &state,
        "Shared".to_string(),
        "profile-user".to_string(),
        "profile-secret".to_string(),
    )
    .unwrap();
    let saved = save_connection(
        &runtime,
        &state,
        "Disposable".to_string(),
        connection_params("stored-secret"),
        PluginSecretChanges::default(),
        None,
        None,
    )
    .unwrap();
    let connection_id = saved.id.clone();
    let deleted_connection_id = connection_id.clone();
    let writer_runtime = runtime.clone();
    let writer_state = Arc::clone(&state);
    let (writer_result, delete_result) =
        run_profile_delete_after_writer_read(&runtime, &state, profile.id.clone(), move || {
            delete_connection(&writer_runtime, &writer_state, &connection_id)
        });
    assert_writer_and_profile_delete_both_apply(
        &runtime,
        &profile.id,
        writer_result,
        delete_result,
        move |file| {
            assert!(
                !file
                    .connections
                    .iter()
                    .any(|connection| connection.id == deleted_connection_id),
                "connection delete must persist"
            );
        },
    );
}

#[tokio::test]
async fn provisioning_create_racing_a_profile_delete_keeps_the_link() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    register_profile_provision_driver().await;
    let (_temp, runtime, state, secrets) = fixture_with_secrets();
    let profile = create_credential_profile(
        &runtime,
        &state,
        "Shared".to_string(),
        "profile-user".to_string(),
        "profile-secret".to_string(),
    )
    .unwrap();
    let (done_tx, done_rx) = mpsc::channel();
    let entered = Arc::new(AtomicBool::new(false));
    let finished = Arc::new(AtomicBool::new(false));
    let (runtime, hooked) = hook_runtime(&runtime, secrets);
    let on_set: Arc<dyn Fn() + Send + Sync> = {
        let runtime = runtime.clone();
        let state = Arc::clone(&state);
        let profile_id = profile.id.clone();
        let entered = Arc::clone(&entered);
        let finished = Arc::clone(&finished);
        Arc::new(move || {
            let runtime = runtime.clone();
            let state = Arc::clone(&state);
            let profile_id = profile_id.clone();
            spawn_and_assert_blocked(&entered, &finished, done_tx.clone(), move || {
                delete_credential_profile(&runtime, &state, profile_id)
            });
        })
    };
    *hooked.on_set.lock().unwrap() = Some(on_set);

    let save_result = provisioning::execute(
        &runtime,
        &state,
        crate::application::provisioning::ProvisionCommand::Put(
            "app-db".into(),
            crate::application::provisioning::ProvisionConnection {
                name: "Managed".into(),
                params: profile_linked_params_with_ssh_secret(&profile.id),
                plugin_secret_changes: Default::default(),
            },
        ),
    )
    .await
    .map(|_| ());
    let delete_result = done_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("delete should finish once provisioning releases the connections file lock");
    assert_profile_link_survives_racing_delete(&runtime, &profile.id, save_result, delete_result);
    crate::drivers::registry::unregister_driver("profile-provision-driver").await;
}

#[test]
fn provider_save_racing_a_profile_delete_keeps_the_link() {
    let (_temp, runtime, state, secrets) = fixture_with_secrets();
    let profile = create_credential_profile(
        &runtime,
        &state,
        "Shared".to_string(),
        "profile-user".to_string(),
        "profile-secret".to_string(),
    )
    .unwrap();
    let (done_tx, done_rx) = mpsc::channel();
    let entered = Arc::new(AtomicBool::new(false));
    let finished = Arc::new(AtomicBool::new(false));
    let (runtime, hooked) = hook_runtime(&runtime, secrets);
    let on_set: Arc<dyn Fn() + Send + Sync> = {
        let runtime = runtime.clone();
        let state = Arc::clone(&state);
        let profile_id = profile.id.clone();
        let entered = Arc::clone(&entered);
        let finished = Arc::clone(&finished);
        Arc::new(move || {
            let runtime = runtime.clone();
            let state = Arc::clone(&state);
            let profile_id = profile_id.clone();
            spawn_and_assert_blocked(&entered, &finished, done_tx.clone(), move || {
                delete_credential_profile(&runtime, &state, profile_id)
            });
        })
    };
    *hooked.on_set.lock().unwrap() = Some(on_set);

    let save_result = save_provider_connection(
        &runtime,
        &state,
        "Imported".into(),
        profile_linked_params_with_ssh_secret(&profile.id),
        Value::Null,
    )
    .map(|_| ());
    let delete_result = done_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("delete should finish once the provider save releases the connections file lock");
    assert_profile_link_survives_racing_delete(&runtime, &profile.id, save_result, delete_result);
}

#[test]
fn filter_connections_file_for_principal_filters_groups_tags_and_credential_profiles() {
    use crate::application::{
        AccessGrant, AccessGrantStore, AuthenticatedPrincipal, GrantSubjectType,
    };
    use crate::models::{ConnectionGroup, ConnectionTag, CredentialProfile};

    let temp = tempfile::tempdir().unwrap();
    let store = AccessGrantStore::empty();
    store
        .commit_upsert(
            temp.path(),
            AccessGrant {
                tenant_id: "tenant-a".into(),
                subject_type: GrantSubjectType::User,
                subject_id: "alice".into(),
                connection_id: "conn-a".into(),
                allowed_databases: Some(vec!["app_prod".into()]),
            },
        )
        .unwrap();

    let mut params_a = connection_params("secret-a");
    params_a.credential_profile_id = Some("prof-a".into());
    params_a.database = DatabaseSelection::Multiple(vec!["app_prod".into(), "reporting".into()]);
    let mut params_b = connection_params("secret-b");
    params_b.credential_profile_id = Some("prof-b".into());

    let mut file = ConnectionsFile {
        connections: vec![
            SavedConnection {
                id: "conn-a".into(),
                name: "Conn A".into(),
                params: params_a,
                plugin_secret_keys: Vec::new(),
                managed: true,
                managed_by: None,
                group_id: Some("grp-child".into()),
                sort_order: None,
                detect_json_in_text_columns: None,
                appearance: None,
                tag_ids: Some(vec!["tag-a".into()]),
                environment: None,
            },
            SavedConnection {
                id: "conn-b".into(),
                name: "Conn B".into(),
                params: params_b,
                plugin_secret_keys: Vec::new(),
                managed: true,
                managed_by: None,
                group_id: Some("grp-bob".into()),
                sort_order: None,
                detect_json_in_text_columns: None,
                appearance: None,
                tag_ids: Some(vec!["tag-b".into()]),
                environment: None,
            },
        ],
        groups: vec![
            ConnectionGroup {
                id: "grp-root".into(),
                name: "Root".into(),
                parent_id: None,
                sort_order: 0,
                collapsed: false,
            },
            ConnectionGroup {
                id: "grp-child".into(),
                name: "Child".into(),
                parent_id: Some("grp-root".into()),
                sort_order: 1,
                collapsed: false,
            },
            ConnectionGroup {
                id: "grp-bob".into(),
                name: "Bob".into(),
                parent_id: None,
                sort_order: 2,
                collapsed: false,
            },
        ],
        tags: vec![
            ConnectionTag {
                id: "tag-a".into(),
                name: "Tag A".into(),
                color: "#111111".into(),
            },
            ConnectionTag {
                id: "tag-b".into(),
                name: "Tag B".into(),
                color: "#222222".into(),
            },
        ],
        credential_profiles: vec![
            CredentialProfile {
                id: "prof-a".into(),
                name: "Alice Profile".into(),
                username: "alice_db".into(),
            },
            CredentialProfile {
                id: "prof-b".into(),
                name: "Bob Profile".into(),
                username: "bob_db".into(),
            },
        ],
    };

    let alice = AuthenticatedPrincipal::new("tenant-a", "alice").unwrap();
    filter_connections_file_for_principal(&store, &alice, &mut file);

    assert_eq!(file.connections.len(), 1);
    assert_eq!(file.connections[0].id, "conn-a");
    assert_eq!(
        file.connections[0].params.database,
        DatabaseSelection::Single("app_prod".into())
    );
    let group_ids: Vec<&str> = file.groups.iter().map(|g| g.id.as_str()).collect();
    assert_eq!(group_ids, vec!["grp-root", "grp-child"]);
    let tag_ids: Vec<&str> = file.tags.iter().map(|t| t.id.as_str()).collect();
    assert_eq!(tag_ids, vec!["tag-a"]);
    let profile_ids: Vec<&str> = file
        .credential_profiles
        .iter()
        .map(|p| p.id.as_str())
        .collect();
    assert_eq!(profile_ids, vec!["prof-a"]);
}

#[test]
fn updating_credential_profile_username_evicts_dependent_auto_iam_tokens() {
    let (_temp, runtime, state) = fixture();
    let profile = create_credential_profile(
        &runtime,
        &state,
        "RDS Shared".to_string(),
        "iam-user-a".to_string(),
        "unused".to_string(),
    )
    .unwrap();

    let saved = save_connection(
        &runtime,
        &state,
        "RDS MySQL".to_string(),
        ConnectionParams {
            driver: "mysql".to_string(),
            host: Some("mydb.rds.amazonaws.com".to_string()),
            port: Some(3306),
            database: DatabaseSelection::Single("app".to_string()),
            credential_profile_id: Some(profile.id.clone()),
            use_iam_auth: Some(true),
            iam_auto_generate_token: Some(true),
            iam_aws_region: Some("eu-central-1".to_string()),
            ..Default::default()
        },
        HashMap::new(),
        None,
        None,
    )
    .unwrap();

    let cache = crate::rds_iam_auth::global_cache();
    cache.set(None, &saved.id, "tok-user-a".to_string());

    // Renaming the profile without changing the username preserves the cached IAM token.
    let affected = update_credential_profile(
        &runtime,
        &state,
        profile.id.clone(),
        "RDS Shared Renamed".to_string(),
        "iam-user-a".to_string(),
        None,
    )
    .unwrap();
    assert!(affected.is_empty());
    assert_eq!(cache.get(None, &saved.id).as_deref(), Some("tok-user-a"));

    // Changing the username evicts the cached IAM token and reports the connection for pool close.
    let affected = update_credential_profile(
        &runtime,
        &state,
        profile.id.clone(),
        "RDS Shared Renamed".to_string(),
        "iam-user-b".to_string(),
        None,
    )
    .unwrap();
    assert_eq!(affected, vec![(saved.id.clone(), "mysql".to_string())]);
    assert_eq!(cache.get(None, &saved.id), None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_database_listing_holds_its_relay_lease_until_it_finishes() {
    // The driver is looked up in the process-wide registry.
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let (_temp, runtime, _state) = fixture();
    let target = crate::ssh_docker::DockerTarget {
        container: Some("tbx-listing-lease-db".to_string()),
        compose_project: None,
        compose_service: None,
        network: None,
        port: 5432,
    };
    let stopped = crate::docker_relay::cache_for_tests(
        &target,
        crate::docker_relay::RelayMode::Exec,
        &["tbx-listing-lease-saved"],
    );
    // A connection test holds a lease while the saved connection disconnects,
    // so the relay is only marked released.
    let test_params = ConnectionParams {
        driver: "relay-listing-test".to_string(),
        docker_container: target.container.clone(),
        port: Some(target.port),
        ..ConnectionParams::default()
    };
    let (_, test_lease) = crate::application::tunnels::resolve_connection_params_with_lease(
        &runtime,
        &test_params,
        None,
    )
    .unwrap();
    crate::docker_relay::release_relays("tbx-listing-lease-saved");

    let mut manifest = crate::plugins::driver::test_manifest();
    manifest.id = "relay-listing-test".to_string();
    let (dialed_tx, dialed_rx) = mpsc::channel::<()>();
    let (finish_tx, finish_rx) = mpsc::channel::<()>();
    let finish_rx = Mutex::new(finish_rx);
    crate::drivers::registry::register_driver(crate::plugins::driver::test_driver_with_manifest(
        manifest,
        move |request| {
            assert_eq!(request.method, "get_databases");
            dialed_tx.send(()).unwrap();
            finish_rx.lock().unwrap().recv().unwrap();
            Ok(serde_json::json!(["app"]))
        },
    ))
    .await;

    let listing = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            list_databases(
                &runtime,
                None,
                TestConnectionRequest {
                    params: test_params,
                    connection_id: None,
                    plugin_secret_changes: HashMap::new(),
                    progress_id: None,
                },
            )
            .await
        }
    });
    tokio::task::spawn_blocking(move || dialed_rx.recv_timeout(Duration::from_secs(10)))
        .await
        .unwrap()
        .expect("the listing reaches the driver");
    // The test finishes while the listing is still dialing.
    drop(test_lease);
    assert!(
        !stopped.load(Ordering::SeqCst),
        "the relay stopped while the listing was using it"
    );
    finish_tx.send(()).unwrap();
    assert_eq!(listing.await.unwrap().unwrap(), vec!["app".to_string()]);
    crate::drivers::registry::unregister_driver("relay-listing-test").await;
    assert!(
        stopped.load(Ordering::SeqCst),
        "the released relay stayed up after the listing finished"
    );
}
