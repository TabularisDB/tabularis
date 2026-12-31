//! Tests for the CLI per-connection access gate and capabilities report.

use super::cli_access::*;
use crate::config::{is_connection_cli_enabled, is_connection_mcp_enabled, AppConfig};
use crate::drivers::driver_trait::DriverCapabilities;
use crate::models::{ConnectionParams, SavedConnection};

fn conn(id: &str, name: &str) -> SavedConnection {
    SavedConnection {
        id: id.to_string(),
        name: name.to_string(),
        params: ConnectionParams {
            driver: "sqlite".to_string(),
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

fn config_enabling(ids: &[&str]) -> AppConfig {
    AppConfig {
        cli_allowed_connections: Some(ids.iter().map(|id| id.to_string()).collect()),
        ..AppConfig::default()
    }
}

#[test]
fn cli_access_is_off_by_default() {
    let all = vec![conn("a", "A"), conn("b", "B")];
    assert!(filter_cli_connections(&all, &AppConfig::default()).is_empty());
    assert!(matches!(
        resolve_cli_connection(&all, &AppConfig::default(), "a"),
        Err(CliConnectionError::NotFound(_))
    ));
}

#[test]
fn resolves_exact_id_or_name_among_enabled_connections() {
    let all = vec![conn("a", "Sales staging"), conn("b", "Warehouse")];
    let config = config_enabling(&["a"]);
    assert_eq!(resolve_cli_connection(&all, &config, "a").unwrap().id, "a");
    assert_eq!(
        resolve_cli_connection(&all, &config, "Sales staging")
            .unwrap()
            .id,
        "a"
    );
    assert!(matches!(
        resolve_cli_connection(&all, &config, "Warehouse"),
        Err(CliConnectionError::NotFound(_))
    ));
}

#[test]
fn visible_connection_does_not_become_ambiguous_with_hidden_same_name() {
    let all = vec![
        conn("visible", "Shared name"),
        conn("hidden", "Shared name"),
    ];
    let config = config_enabling(&["visible"]);
    assert_eq!(
        resolve_cli_connection(&all, &config, "Shared name")
            .unwrap()
            .id,
        "visible"
    );
    // Hidden connection stays missing when addressed by its own ID.
    assert!(matches!(
        resolve_cli_connection(&all, &config, "hidden"),
        Err(CliConnectionError::NotFound(_))
    ));
}

#[test]
fn ambiguous_visible_name_lists_only_visible_ids_and_points_at_id() {
    let all = vec![conn("a", "Same"), conn("b", "Same"), conn("c", "Same")];
    let config = config_enabling(&["a", "b"]);
    let error = resolve_cli_connection(&all, &config, "Same").unwrap_err();
    let message = error.to_string();
    assert!(message.contains("Use the connection ID"));
    assert!(message.contains("a"));
    assert!(message.contains("b"));
    assert!(!message.contains("c"));
}

#[test]
fn capabilities_follow_driver_capabilities() {
    let full = DriverCapabilities {
        schemas: true,
        views: true,
        read_only_queries: true,
        ..DriverCapabilities::default()
    };
    let ca = cli_capabilities(&conn("a", "A"), &full);
    assert_eq!(ca.connection_id, "a");
    assert_eq!(ca.connection_name, "A");
    assert_eq!(
        ca.operations,
        vec![
            "databases",
            "schemas",
            "tables",
            "views",
            "search",
            "describe",
            "query"
        ]
    );
    assert_eq!(ca.limits.max_rows, CLI_MAX_ROWS);
    assert_eq!(ca.limits.timeout_seconds, CLI_TIMEOUT_SECONDS);

    let none = DriverCapabilities::default();
    let ca = cli_capabilities(&conn("a", "A"), &none);
    assert_eq!(
        ca.operations,
        vec!["databases", "tables", "search", "describe"]
    );
}

#[test]
fn capabilities_json_has_stable_snake_case_fields_and_units() {
    let caps = DriverCapabilities {
        views: true,
        read_only_queries: true,
        ..DriverCapabilities::default()
    };
    let json = serde_json::to_value(cli_capabilities(&conn("a", "A"), &caps)).unwrap();
    assert_eq!(json["connection_id"], "a");
    assert_eq!(json["connection_name"], "A");
    assert_eq!(json["limits"]["max_rows"], 100);
    assert_eq!(json["limits"]["timeout_seconds"], 30);
    assert_eq!(json["operations"][0], "databases");
}

#[test]
fn cli_allow_list_does_not_change_mcp_access() {
    let mut config = AppConfig::default();
    assert!(is_connection_mcp_enabled(&config, "a"));
    config.cli_allowed_connections = Some(vec!["a".to_string()]);
    assert!(is_connection_mcp_enabled(&config, "a"));
    assert!(is_connection_cli_enabled(&config, "a"));
    config.cli_allowed_connections = Some(vec![]);
    assert!(!is_connection_cli_enabled(&config, "a"));
    assert!(is_connection_mcp_enabled(&config, "a"));
}

#[test]
fn cli_limits_take_the_connection_timeout_but_never_exceed_the_cli_ceiling() {
    let mut c = conn("a", "A");
    let mut capabilities = DriverCapabilities {
        query_timeout: true,
        ..DriverCapabilities::default()
    };
    c.params.query_timeout_secs = Some(10);
    assert_eq!(cli_limits(&c, &capabilities).timeout_seconds, 10);
    c.params.query_timeout_secs = Some(999);
    assert_eq!(
        cli_limits(&c, &capabilities).timeout_seconds,
        CLI_TIMEOUT_SECONDS
    );
    c.params.query_timeout_secs = Some(0);
    assert_eq!(
        cli_limits(&c, &capabilities).timeout_seconds,
        CLI_TIMEOUT_SECONDS
    );
    c.params.query_timeout_secs = None;
    assert_eq!(
        cli_limits(&c, &capabilities).timeout_seconds,
        CLI_TIMEOUT_SECONDS
    );
    assert_eq!(cli_limits(&c, &capabilities).max_rows, CLI_MAX_ROWS);

    // A driver that did not opt in to query_timeout does not get the saved value.
    c.params.query_timeout_secs = Some(10);
    capabilities.query_timeout = false;
    assert_eq!(
        cli_limits(&c, &capabilities).timeout_seconds,
        CLI_TIMEOUT_SECONDS
    );
}

#[test]
fn recheck_blocks_a_connection_after_cli_access_is_revoked() {
    let all = vec![conn("a", "A")];
    let allowed = config_enabling(&["a"]);
    let c = resolve_cli_connection(&all, &allowed, "a").unwrap();
    assert!(ensure_cli_connection_allowed(c, &allowed).is_ok());
    let revoked = AppConfig::default();
    assert!(matches!(
        ensure_cli_connection_allowed(c, &revoked),
        Err(CliConnectionError::NotFound(_))
    ));
}
