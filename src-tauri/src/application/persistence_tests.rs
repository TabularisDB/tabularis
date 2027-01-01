use super::*;
use crate::runtime::events::NoopRuntimeEvents;
use crate::runtime::paths::FixedRuntimePaths;
use crate::runtime::secrets::KeyringRuntimeSecrets;
use std::sync::Arc;

#[test]
fn editor_whitespace_survives_partial_updates_and_config_reload() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    save_config(&runtime, AppConfig::default()).unwrap();
    assert!(load_config(&runtime).editor_render_whitespace.is_none());

    for mode in ["none", "selection", "all"] {
        save_config(
            &runtime,
            AppConfig {
                editor_render_whitespace: Some(mode.to_string()),
                editor_highlight_invisible_characters: Some(false),
                ..AppConfig::default()
            },
        )
        .unwrap();
        save_config(
            &runtime,
            AppConfig {
                font_size: Some(16),
                ..AppConfig::default()
            },
        )
        .unwrap();
        let reloaded = load_config(&runtime);
        assert_eq!(reloaded.editor_render_whitespace.as_deref(), Some(mode));
        assert_eq!(reloaded.editor_highlight_invisible_characters, Some(false));
        assert_eq!(reloaded.font_size, Some(16));
    }
}

#[test]
fn editor_minimap_survives_partial_updates_and_config_reload() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    let legacy: AppConfig =
        serde_json::from_str(r#"{"language":"en","editorFontSize":18}"#).unwrap();
    assert!(legacy.editor_minimap.is_none());
    save_config(&runtime, legacy).unwrap();

    for enabled in [true, false] {
        save_config(
            &runtime,
            serde_json::from_value(serde_json::json!({"editorMinimap": enabled})).unwrap(),
        )
        .unwrap();
        save_config(
            &runtime,
            serde_json::from_value(serde_json::json!({"fontSize": 16})).unwrap(),
        )
        .unwrap();
        let reloaded = load_config(&runtime);
        assert_eq!(reloaded.editor_minimap, Some(enabled));
        assert_eq!(reloaded.editor_font_size, Some(18));
        assert_eq!(reloaded.language.as_deref(), Some("en"));
        assert_eq!(reloaded.font_size, Some(16));
        assert_eq!(
            serde_json::to_value(reloaded).unwrap()["editorMinimap"],
            enabled
        );
    }
}

#[test]
fn cli_allowed_connections_survives_partial_updates_and_config_reload() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());

    save_config(
        &runtime,
        serde_json::from_value(serde_json::json!({"cliAllowedConnections": ["stage-1"]})).unwrap(),
    )
    .unwrap();
    assert_eq!(
        load_config(&runtime).cli_allowed_connections,
        Some(vec!["stage-1".to_string()])
    );

    // Revocation sends Some([]); merge_fields! must persist an empty list too.
    save_config(
        &runtime,
        serde_json::from_value(serde_json::json!({"cliAllowedConnections": []})).unwrap(),
    )
    .unwrap();
    let reloaded = load_config(&runtime);
    assert_eq!(reloaded.cli_allowed_connections, Some(vec![]));
    assert_eq!(
        serde_json::to_value(reloaded).unwrap()["cliAllowedConnections"],
        serde_json::json!([])
    );
}

#[test]
fn interface_scale_survives_partial_updates_and_config_reload() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    assert!(load_config(&runtime).interface_scale.is_none());

    save_config(
        &runtime,
        serde_json::from_value(serde_json::json!({"interfaceScale": 125})).unwrap(),
    )
    .unwrap();
    save_config(
        &runtime,
        serde_json::from_value(serde_json::json!({"fontSize": 16})).unwrap(),
    )
    .unwrap();

    let reloaded = load_config(&runtime);
    assert_eq!(reloaded.interface_scale, Some(125));
    assert_eq!(reloaded.font_size, Some(16));
}

#[test]
fn editor_statement_run_buttons_survives_partial_updates_and_config_reload() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    assert!(load_config(&runtime).editor_statement_run_buttons.is_none());

    for enabled in [false, true] {
        save_config(
            &runtime,
            serde_json::from_value(serde_json::json!({"editorStatementRunButtons": enabled}))
                .unwrap(),
        )
        .unwrap();
        save_config(
            &runtime,
            serde_json::from_value(serde_json::json!({"fontSize": 16})).unwrap(),
        )
        .unwrap();
        let reloaded = load_config(&runtime);
        assert_eq!(reloaded.editor_statement_run_buttons, Some(enabled));
        assert_eq!(
            serde_json::to_value(reloaded).unwrap()["editorStatementRunButtons"],
            enabled
        );
    }
}

#[test]
fn editor_vim_mode_survives_partial_updates_and_config_reload() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    assert!(load_config(&runtime).editor_vim_mode.is_none());
    for enabled in [true, false] {
        save_config(
            &runtime,
            serde_json::from_value(serde_json::json!({"editorVimMode": enabled})).unwrap(),
        )
        .unwrap();
        save_config(
            &runtime,
            AppConfig {
                font_size: Some(16),
                ..AppConfig::default()
            },
        )
        .unwrap();
        let reloaded = load_config(&runtime);
        assert_eq!(reloaded.editor_vim_mode, Some(enabled));
        assert_eq!(reloaded.font_size, Some(16));
        assert_eq!(
            serde_json::to_value(reloaded).unwrap()["editorVimMode"],
            enabled
        );
    }
}

fn runtime(root: &Path) -> RuntimeContext {
    // Theme storage refuses any path that passes through a symlink, and macOS
    // keeps temporary files under /var, a symlink to /private/var.
    let root = root.to_path_buf();
    #[cfg(unix)]
    let root = root.canonicalize().unwrap();
    RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(root.clone(), root)),
        Arc::new(NoopRuntimeEvents),
        Arc::new(KeyringRuntimeSecrets),
    )
}

fn editor_preferences(title: &str) -> EditorPreferences {
    EditorPreferences {
        tabs: vec![serde_json::json!({"id": "tab-1", "title": title})],
        active_tab_id: Some("tab-1".to_string()),
    }
}

fn custom_theme(id: &str) -> Value {
    serde_json::json!({
        "id": id,
        "name": "Custom",
        "isPreset": false,
        "isReadOnly": false,
        "colors": {
            "bg": {"base": "#000", "elevated": "#111", "overlay": "#222", "input": "#111", "tooltip": "#222"},
            "surface": {"primary": "#111", "secondary": "#222", "tertiary": "#333", "hover": "#444", "active": "#555", "disabled": "#666"},
            "text": {"primary": "#fff", "secondary": "#ddd", "muted": "#aaa", "disabled": "#777", "accent": "#09f", "inverse": "#000"},
            "accent": {"primary": "#09f", "secondary": "#08e", "success": "#0a0", "warning": "#fa0", "error": "#f00", "info": "#0af"},
            "border": {"subtle": "#222", "default": "#333", "strong": "#444", "focus": "#09f"},
            "semantic": {"string": "#f99", "number": "#9f9", "boolean": "#99f", "date": "#f9f", "null": "#999", "primaryKey": "#ff0", "foreignKey": "#0ff", "index": "#f0f", "connectionActive": "#0f0", "connectionInactive": "#999", "modified": "#fa0", "deleted": "#f00", "new": "#0f0"}
        },
        "typography": {
            "fontFamily": {"base": "sans-serif", "mono": "monospace"},
            "fontSize": {"xs": "10px", "sm": "12px", "base": "14px", "lg": "16px", "xl": "18px"}
        },
        "layout": {
            "borderRadius": {"sm": "2px", "base": "4px", "lg": "8px", "xl": "12px"},
            "spacing": {"xs": "2px", "sm": "4px", "base": "8px", "lg": "12px", "xl": "16px"}
        },
        "monacoTheme": {"base": "vs-dark", "inherit": true}
    })
}

#[tokio::test]
async fn browser_editor_and_connection_preferences_are_isolated_by_session() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    let state = ApplicationState::default();
    let session_a = Uuid::new_v4();
    let session_b = Uuid::new_v4();

    execute(
        &runtime,
        &state,
        Some(session_a),
        PersistenceCommand::SaveEditorPreferences(
            "connection-1".to_string(),
            editor_preferences("Session A"),
        ),
    )
    .await
    .unwrap();
    execute(
        &runtime,
        &state,
        Some(session_a),
        PersistenceCommand::SetLastOpenConnections(vec!["connection-1".to_string()]),
    )
    .await
    .unwrap();
    execute(
        &runtime,
        &state,
        Some(session_a),
        PersistenceCommand::SetLastActiveConnection(Some("connection-1".to_string())),
    )
    .await
    .unwrap();

    assert_eq!(
        execute(
            &runtime,
            &state,
            Some(session_a),
            PersistenceCommand::LoadEditorPreferences("connection-1".to_string()),
        )
        .await
        .unwrap(),
        serde_json::to_value(editor_preferences("Session A")).unwrap()
    );
    assert_eq!(
        execute(
            &runtime,
            &state,
            Some(session_b),
            PersistenceCommand::LoadEditorPreferences("connection-1".to_string()),
        )
        .await
        .unwrap(),
        Value::Null
    );
    assert_eq!(
        execute(
            &runtime,
            &state,
            Some(session_b),
            PersistenceCommand::GetLastOpenConnections,
        )
        .await
        .unwrap(),
        serde_json::json!([])
    );
    assert!(!temp.path().join(PREFERENCES_DIR).exists());
    assert!(!temp.path().join(CONFIG_FILE).exists());
}

#[tokio::test]
async fn desktop_preferences_keep_the_existing_disk_locations() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    let state = ApplicationState::default();
    let preferences = editor_preferences("Desktop");

    execute(
        &runtime,
        &state,
        None,
        PersistenceCommand::SaveEditorPreferences("connection-1".to_string(), preferences.clone()),
    )
    .await
    .unwrap();
    execute(
        &runtime,
        &state,
        None,
        PersistenceCommand::SetLastOpenConnections(vec!["connection-1".to_string()]),
    )
    .await
    .unwrap();
    execute(
        &runtime,
        &state,
        None,
        PersistenceCommand::SetLastActiveConnection(None),
    )
    .await
    .unwrap();

    assert_eq!(
        load_editor_preferences(&runtime, &state, None, "connection-1").unwrap(),
        Some(preferences)
    );
    let config = load_config(&runtime);
    assert_eq!(config.last_open_connection_ids.unwrap(), ["connection-1"]);
    assert!(config.last_active_connection_id.is_none());
}

#[tokio::test]
async fn runtime_api_clears_browser_preferences_when_a_session_ends() {
    use crate::application::{ApplicationApi, RuntimeApplicationApi};

    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    let state = Arc::new(ApplicationState::default());
    let session_id = Uuid::new_v4();
    state
        .web_preferences
        .lock()
        .unwrap()
        .insert(session_id, WebSessionPreferences::default());
    state
        .web_active_connections
        .lock()
        .unwrap()
        .insert(session_id, std::collections::HashSet::new());
    let query = tokio::spawn(std::future::pending::<()>());
    crate::commands::register_abort_handle(
        &state.query_cancellation.handles,
        format!("web-query:{session_id}:12:connection-1:request-1"),
        Arc::new(query.abort_handle()),
    );

    RuntimeApplicationApi::new(runtime, state.clone()).clear_session(session_id);

    assert!(!state
        .web_preferences
        .lock()
        .unwrap()
        .contains_key(&session_id));
    assert!(!state
        .web_active_connections
        .lock()
        .unwrap()
        .contains_key(&session_id));
    assert!(query.await.unwrap_err().is_cancelled());
    assert!(state.query_cancellation.handles.lock().unwrap().is_empty());
}

#[test]
fn config_updates_merge_without_clobbering_other_user_preferences() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());

    save_config(
        &runtime,
        AppConfig {
            language: Some("en".to_string()),
            theme: Some("tabularis-dark".to_string()),
            formatter_tab_width: Some(2),
            formatter_preset: Some("compact".to_string()),
            formatter_insert_semicolons: Some(true),
            formatter_qualify_identifiers: Some(false),
            formatter_expand_star: Some(true),
            ..Default::default()
        },
    )
    .unwrap();
    let config = save_config(
        &runtime,
        AppConfig {
            language: Some("it".to_string()),
            ..Default::default()
        },
    )
    .unwrap();

    assert_eq!(config.language.as_deref(), Some("it"));
    assert_eq!(config.theme.as_deref(), Some("tabularis-dark"));
    assert_eq!(config.formatter_tab_width, Some(2));
    assert_eq!(config.formatter_preset.as_deref(), Some("compact"));
    assert_eq!(config.formatter_insert_semicolons, Some(true));
    assert_eq!(config.formatter_qualify_identifiers, Some(false));
    assert_eq!(config.formatter_expand_star, Some(true));
}

#[tokio::test]
async fn browser_config_writes_cannot_replace_desktop_restore_state() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    let state = ApplicationState::default();
    save_config(
        &runtime,
        AppConfig {
            last_active_connection_id: Some("desktop".to_string()),
            last_open_connection_ids: Some(vec!["desktop".to_string()]),
            ..Default::default()
        },
    )
    .unwrap();

    execute(
        &runtime,
        &state,
        Some(Uuid::new_v4()),
        PersistenceCommand::SaveConfig(AppConfig {
            language: Some("de".to_string()),
            last_active_connection_id: Some("browser".to_string()),
            last_open_connection_ids: Some(vec!["browser".to_string()]),
            ..Default::default()
        }),
    )
    .await
    .unwrap();

    let config = load_config(&runtime);
    assert_eq!(config.language.as_deref(), Some("de"));
    assert_eq!(config.last_active_connection_id.as_deref(), Some("desktop"));
    assert_eq!(config.last_open_connection_ids.unwrap(), ["desktop"]);
}

#[test]
fn persists_and_deletes_custom_themes_in_the_shared_config_directory() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    let theme = custom_theme("custom-test");

    save_custom_theme(&runtime, theme).unwrap();
    let themes = get_all_themes(&runtime).unwrap();
    assert_eq!(themes.len(), 1);
    assert_eq!(themes[0]["id"], "custom-test");
    delete_custom_theme(&runtime, "custom-test").unwrap();
    assert!(get_all_themes(&runtime).unwrap().is_empty());
}

#[test]
fn rejects_path_traversal_in_browser_controlled_storage_keys() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    let state = ApplicationState::default();

    assert!(save_editor_preferences(
        &runtime,
        &state,
        Some(Uuid::new_v4()),
        "../outside",
        editor_preferences("unsafe"),
    )
    .is_err());
    assert!(delete_custom_theme(&runtime, "../outside").is_err());
}

#[test]
fn config_merge_keeps_plugin_timeouts_and_query_notifications() {
    let mut config = AppConfig::default();
    merge_config(
        &mut config,
        AppConfig {
            plugin_call_timeout_seconds: Some(90),
            notify_long_queries: Some(true),
            notify_long_queries_threshold_sec: Some(30),
            sql_diagnostics_enabled: Some(true),
            sql_smells_enabled: Some(true),
            sql_smells_disabled_rules: Some(vec!["selectStar".to_string()]),
            ..Default::default()
        },
    );
    assert_eq!(config.plugin_call_timeout_seconds, Some(90));
    assert_eq!(config.notify_long_queries, Some(true));
    assert_eq!(config.notify_long_queries_threshold_sec, Some(30));
    assert_eq!(config.sql_diagnostics_enabled, Some(true));
    assert_eq!(config.sql_smells_enabled, Some(true));
    assert_eq!(
        config.sql_smells_disabled_rules,
        Some(vec!["selectStar".to_string()])
    );
}

#[test]
fn saves_all_grid_preferences_and_preserves_them_on_partial_updates() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    let preferences = serde_json::json!({
        "cellDoubleClickAction": "edit",
        "columnMaskingEnabled": false,
        "columnMaskingOverrides": {"connection.table": {"include": ["secret"]}},
        "columnMaskingPatterns": ["password"],
        "connectionColorBar": true,
        "nullDisplay": "emptySet",
        "tabLayout": "vertical",
        "resultZebraStripes": false,
        "resultGridDensity": "compact",
        "rowEditorFollowSelection": false,
        "scrollToClickedCell": false,
        "stickyColumnHeaders": false
    });
    save_config(
        &runtime,
        serde_json::from_value(preferences.clone()).unwrap(),
    )
    .unwrap();
    save_config(
        &runtime,
        serde_json::from_value(serde_json::json!({"language": "de"})).unwrap(),
    )
    .unwrap();
    let reloaded = serde_json::to_value(load_config(&runtime)).unwrap();
    for (key, expected) in preferences.as_object().unwrap() {
        assert_eq!(
            &reloaded[key], expected,
            "preference {key} must survive save and reload"
        );
    }
    assert_eq!(reloaded["language"], "de");
}

#[test]
fn christmas_mode_opt_out_survives_partial_config_updates() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    assert_eq!(load_config(&runtime).christmas_mode, None);
    save_config(
        &runtime,
        serde_json::from_value(serde_json::json!({"christmasMode": false})).unwrap(),
    )
    .unwrap();
    save_config(
        &runtime,
        AppConfig {
            language: Some("it".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(load_config(&runtime).christmas_mode, Some(false));
}

#[test]
fn database_backup_plan_survives_unrelated_config_updates() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    let plan: crate::config::DatabaseBackupPlan = serde_json::from_value(serde_json::json!({
        "enabled": true, "connectionId": "sqlite-review", "time": "03:15", "timezone": "UTC",
        "destinationDirectory": "/backups", "retention": 3,
        "includeStructure": true, "includeData": true
    }))
    .unwrap();
    save_config(
        &runtime,
        AppConfig {
            database_backup_plan: Some(plan.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    save_config(
        &runtime,
        AppConfig {
            language: Some("de".to_string()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(load_config(&runtime).database_backup_plan, Some(plan));
}

#[test]
fn switching_mcp_off_and_on_keeps_the_access_rules() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    let rules = serde_json::json!({
        "mcpDisabledDefault": true,
        "mcpDisabledConnections": ["prod"],
        "mcpAllowedConnections": ["staging"],
        "mcpReadonlyDefault": true,
        "mcpReadonlyConnections": ["local"],
        "mcpApprovalMode": "all",
    });
    save_config(&runtime, serde_json::from_value(rules.clone()).unwrap()).unwrap();
    assert_eq!(load_config(&runtime).mcp_enabled, None);

    for enabled in [false, true] {
        save_config(
            &runtime,
            AppConfig {
                mcp_enabled: Some(enabled),
                ..Default::default()
            },
        )
        .unwrap();
        let saved = serde_json::to_value(load_config(&runtime)).unwrap();
        assert_eq!(saved["mcpEnabled"], enabled);
        for (key, value) in rules.as_object().unwrap() {
            assert_eq!(&saved[key], value, "{key}");
        }
    }
}

#[test]
fn save_config_rejects_malformed_config_without_overwriting_restrictions() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    let config_path = temp.path().join(CONFIG_FILE);
    let malformed = "{ \"mcpDisabledConnections\": [\"prod\"], broken";
    std::fs::write(&config_path, malformed).unwrap();

    let result = save_config(
        &runtime,
        AppConfig {
            language: Some("fr".to_string()),
            ..Default::default()
        },
    );

    assert!(result.is_err());
    assert_eq!(std::fs::read_to_string(&config_path).unwrap(), malformed);
}

#[test]
fn set_last_active_connection_for_desktop_rejects_malformed_config() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    let config_path = temp.path().join(CONFIG_FILE);
    let malformed = "{ \"mcpDisabledConnections\": [\"prod\"], broken";
    std::fs::write(&config_path, malformed).unwrap();

    let result = set_last_active_connection_for_desktop(&runtime, Some("conn-1".to_string()));

    assert!(result.is_err());
    assert_eq!(std::fs::read_to_string(&config_path).unwrap(), malformed);
}

#[test]
fn set_cli_connection_access_updates_one_id_atomically() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());

    let granted = set_cli_connection_access(&runtime, "prod-1", true).unwrap();
    assert_eq!(granted, vec!["prod-1".to_string()]);
    assert_eq!(
        load_config(&runtime).cli_allowed_connections,
        Some(vec!["prod-1".to_string()])
    );

    let granted = set_cli_connection_access(&runtime, "stage-1", true).unwrap();
    assert_eq!(granted, vec!["prod-1".to_string(), "stage-1".to_string()]);

    let revoked = set_cli_connection_access(&runtime, "prod-1", false).unwrap();
    assert_eq!(revoked, vec!["stage-1".to_string()]);
    assert_eq!(
        load_config(&runtime).cli_allowed_connections,
        Some(vec!["stage-1".to_string()])
    );

    // Granting an existing id again does not duplicate it.
    let unchanged = set_cli_connection_access(&runtime, "stage-1", true).unwrap();
    assert_eq!(unchanged, vec!["stage-1".to_string()]);
}

#[test]
fn config_file_lock_serializes_holders() {
    use std::sync::{mpsc, Arc, Barrier};
    use std::time::Duration;

    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join(CONFIG_FILE);
    let held = ConfigFileLock::acquire(&path).unwrap();

    let (tx, rx) = mpsc::channel();
    let barrier = Arc::new(Barrier::new(2));
    let thread_barrier = Arc::clone(&barrier);
    let thread_path = path.clone();
    let waiter = std::thread::spawn(move || {
        thread_barrier.wait();
        let _guard = ConfigFileLock::acquire(&thread_path).unwrap();
        tx.send(()).unwrap();
    });
    barrier.wait();

    assert!(rx.recv_timeout(Duration::from_millis(200)).is_err());
    drop(held);
    rx.recv_timeout(Duration::from_secs(5))
        .expect("the second holder must acquire after the first releases");
    waiter.join().unwrap();
}
